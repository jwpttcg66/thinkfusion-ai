/**
 * SM-05 真机验收：Runtime 步骤流水的持久化与恢复。
 *
 * 默认数据目录（AGENTS.md §10.2），固定当前执行档（cli:qoder），不隔离数据、
 * 不换源。三段验收各自独立，不把多个故障塞进一次执行：
 *
 * A. 暂停在「下一步已派发审批、还没执行」的窗口：
 *    - Runtime journal 必须先落 RUNNING 意图（这里是审批拒绝后的 FAILED 行，
 *      参数仍保留），恢复时按内容 hash 证明目标文件未写入 → 可安全重试；
 *    - 已完成的 step-1 走 step.reused，不重跑；
 *    - 恢复事件带 journal.completedStepIds / retrySafeStepIds / intentStepIds。
 * B. 取消长命令：终态保持 cancelled，迟到报告落库但不改状态，标记文件不出现。
 * C. 强制退出：
 *    - C1 执行中 SIGKILL → 重启后 interrupted，journal 里有 RUNNING shell 意图；
 *      在途 shell 是独立进程组，Runtime 被强杀后可能继续跑完并写文件；系统不能
 *      声称副作用已停止，恢复只能把这一步当未知，不得直达续跑。
 *    - C2 暂停后 SIGKILL → 重启后仍是 paused，恢复走检查点续跑并复用 step-1。
 *
 * 审批卡片在 workspace-write 下由本脚本自动点击，不留给用户；这是为了得到
 * 一个确定的「意图已落库、工具未执行」边界，不是给用户加权限门槛。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { connect, sleep } from './lib/cdp.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(
  ROOT, '..', 'docs', 'delivery', 'verification', 'evidence', 'single-model', 'sm-05-20261203'
);
const USER_DATA = path.join(os.homedir(), 'Library', 'Application Support', 'thinkfusion-ai');
const STORE = path.join(USER_DATA, 'agent-store.json');
const JOURNAL = path.join(USER_DATA, 'agent-journal.json');
const DEFAULTS = path.join(USER_DATA, 'execution-defaults.json');
const PORT = Number(process.env.CDP_PORT ?? 9333);
const ENDPOINT = `http://127.0.0.1:${PORT}/json`;
const LOG = path.join(OUT_DIR, 'dev.log');
const LIVE_ROOT = '/Users/yalla/Downloads/sm05-live-20261203';
const A_ROOT = path.join(LIVE_ROOT, 'pause-resume');
const B_ROOT = path.join(LIVE_ROOT, 'cancel');
const C1_ROOT = path.join(LIVE_ROOT, 'interrupted');
const C2_ROOT = path.join(LIVE_ROOT, 'paused-restart');

const TITLE_A = 'SM-05 暂停恢复探针';
const TITLE_B = 'SM-05 取消迟到回包探针';
const TITLE_C1 = 'SM-05 强制退出探针';
const TITLE_C2 = 'SM-05 暂停后重启探针';
const PROBE_TITLES = [TITLE_A, TITLE_B, TITLE_C1, TITLE_C2];

const evidence = {
  startedAt: new Date().toISOString(),
  mode: '默认数据目录 / ThinkFusion Dev / CDP 9333 / 固定 cli:qoder',
  liveRoot: LIVE_ROOT,
  checks: {},
  tasks: {},
  statusSequences: {},
  journal: {},
  resumeEvents: {},
  reports: {},
  shots: []
};

let child = null;
let cdp = null;
let currentTaskId = null;

function note(name, ok, detail) {
  evidence.checks[name] = { ok: Boolean(ok), detail: detail ?? null, at: new Date().toISOString() };
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  return Boolean(ok);
}

function listenersOn(port) {
  try {
    return execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' })
      .split('\n').map(item => item.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function taskIds() {
  if (!fs.existsSync(STORE)) return [];
  return (JSON.parse(fs.readFileSync(STORE, 'utf8')).tasks ?? [])
    .map(task => task.taskId ?? task.id).filter(Boolean).sort();
}

function journalRows(taskId) {
  if (!fs.existsSync(JOURNAL)) return [];
  try {
    const state = JSON.parse(fs.readFileSync(JOURNAL, 'utf8'));
    return (state.steps ?? []).filter(row => row.task_id === taskId);
  } catch {
    return [];
  }
}

async function waitForEndpoint(deadline) {
  while (Date.now() < deadline) {
    try {
      const response = await fetch(ENDPOINT);
      if (response.ok) return await response.json();
    } catch { /* 还没起来 */ }
    await sleep(500);
  }
  throw new Error(`CDP ${ENDPOINT} 没有起来`);
}

async function waitForPortFree(deadline) {
  while (Date.now() < deadline) {
    if (listenersOn(PORT).length === 0) return;
    await sleep(400);
  }
  throw new Error(`CDP 端口 ${PORT} 仍被占用`);
}

async function waitFor(read, label, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(350);
  }
  throw new Error(`等待超时：${label}${lastError ? `（最后错误：${lastError.message}）` : ''}`);
}

function startDev() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const log = fs.openSync(LOG, 'a');
  const env = { ...process.env };
  delete env.THINKFUSION_USER_DATA;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  child = spawn('npx', ['electron-vite', 'dev', '--noSandbox', '--remoteDebuggingPort', String(PORT)], {
    cwd: ROOT,
    env,
    detached: true,
    stdio: ['ignore', log, log]
  });
  child.unref();
}

async function killDev(signal = 'SIGTERM') {
  if (cdp) {
    try { cdp.close(); } catch { /* 已断开 */ }
    cdp = null;
  }
  if (!child?.pid) return;
  try { process.kill(-child.pid, signal); } catch { /* 已退出 */ }
  if (signal === 'SIGKILL') {
    await waitForPortFree(Date.now() + 20000);
    child = null;
    return;
  }
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try { process.kill(-child.pid, 0); } catch { child = null; return; }
    await sleep(300);
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 已退出 */ }
  await waitForPortFree(Date.now() + 20000);
  child = null;
}

async function connectRenderer() {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    let targets = [];
    try {
      const response = await fetch(ENDPOINT);
      if (response.ok) targets = await response.json();
    } catch {
      await sleep(400);
      continue;
    }
    const candidates = targets.filter(item => item.type === 'page'
      && (item.url.includes('localhost:5173') || item.url.includes('localhost:5174') || item.url.startsWith('file:')));
    for (const candidate of candidates) {
      const probe = await connect(candidate);
      const ready = await waitFor(async () => {
        try {
          return await probe.evaluate('typeof window.agentAPI', 5000) === 'object' ? 'ready' : null;
        } catch {
          return null;
        }
      }, `agentAPI 注入 ${candidate.url}`, 20000).catch(() => null);
      if (ready) return probe;
      probe.close();
    }
    await sleep(400);
  }
  throw new Error('没有找到注入 agentAPI 的渲染进程');
}

const ev = (expression, timeoutMs = 30000) => cdp.evaluate(expression, timeoutMs);
const state = (taskId = currentTaskId) =>
  taskId ? ev(`window.agentAPI.getTask(${JSON.stringify(taskId)})`, 20000) : null;
const events = (taskId = currentTaskId) =>
  taskId ? ev(`window.agentAPI.getTaskEvents(${JSON.stringify(taskId)})`, 30000) ?? [] : [];
const reportsOf = async (taskId = currentTaskId) => (await events(taskId))
  .filter(event => event.type === 'report.ready' && event.report)
  .map(event => event.report);

function statusSequence(all, taskId) {
  const raw = all
    .filter(event => event.type === 'task.updated' && event.task?.taskId === taskId)
    .map(event => event.task.status);
  return raw.filter((status, index) => index === 0 || status !== raw[index - 1]);
}

async function shot(name) {
  const buffer = Buffer.from(
    (await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, 20000)).data,
    'base64'
  );
  const file = path.join(OUT_DIR, name);
  fs.writeFileSync(file, buffer);
  evidence.shots.push(path.relative(ROOT, file));
}

async function selectProbe(title) {
  await waitFor(async () => ev(`(() => {
    const target = [...document.querySelectorAll('.task-item')]
      .find(node => (node.getAttribute('title') ?? '').includes(${JSON.stringify(title)}));
    return target ? (target.getAttribute('title') ?? '') : null;
  })()`), `侧栏出现 ${title}`, 15000);
  await ev(`(() => {
    const target = [...document.querySelectorAll('.task-item')]
      .find(node => (node.getAttribute('title') ?? '').includes(${JSON.stringify(title)}));
    if (!target) return false;
    target.click();
    return true;
  })()`);
  return waitFor(async () => ev(`(() => {
    const active = document.querySelector('.task-item.active');
    return active && (active.getAttribute('title') ?? '').includes(${JSON.stringify(title)})
      ? (active.getAttribute('title') ?? '')
      : null;
  })()`), `侧栏选中 ${title}`, 15000);
}

async function conversationTab() {
  await ev(`(() => {
    const tab = [...document.querySelectorAll('[role="tab"]')]
      .find(node => (node.textContent ?? '').trim() === '对话');
    if (!tab) return false;
    tab.click();
    return true;
  })()`);
  await sleep(300);
}

async function waitApprovalCard(total) {
  return waitFor(async () => ev(`(() => {
    const card = document.querySelector('.card.step-approval');
    const text = card ? (card.innerText ?? '') : '';
    return text.includes('需要确认：第 ') && text.includes('/${total} 步') ? text : null;
  })()`), `第 N/${total} 步审批卡片`, 45000);
}

async function approveStepWithRetry(taskId, stepId, timeoutMs = 45000) {
  return waitFor(async () => {
    try {
      await ev(`window.agentAPI.approveStep(${JSON.stringify({ taskId, stepId })})`, 20000);
      return true;
    } catch {
      return null;
    }
  }, `确认步骤 ${stepId}`, timeoutMs);
}

async function approvePlan(taskId) {
  const task = await waitFor(async () => {
    const value = await state(taskId);
    return value?.status === 'awaiting_approval' && value.currentPlanId && value.currentRoundId ? value : null;
  }, '计划进入待审批', 45000);
  // approve IPC 会一直等到整份计划收尾；探针要在此期间继续点步骤审批，
  // 所以只发起请求，不把 Promise 挂在 CDP 上。
  await ev(`void window.agentAPI.approvePlan(${JSON.stringify({
    taskId,
    roundId: task.currentRoundId,
    planId: task.currentPlanId,
    approved: true
  })})`, 30000);
  return task;
}

async function resumeWithRetry(taskId, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      await ev(`void window.agentAPI.resumeTask(${JSON.stringify(taskId)})`, 30000);
      return true;
    } catch (error) {
      lastError = error;
      await sleep(500);
    }
  }
  throw new Error(`继续任务失败：${lastError?.message ?? '未知原因'}`);
}

async function createProbe({ id, title, nodes, permissionPreset, workspaceRoot }) {
  const stale = JSON.parse(fs.readFileSync(STORE, 'utf8')).tasks ?? [];
  for (const old of stale.filter(item => (item.title ?? '').includes(title))) {
    await ev(`window.agentAPI.deleteTask(${JSON.stringify(old.taskId)})`).catch(() => {});
  }
  fs.rmSync(workspaceRoot, { recursive: true, force: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const created = await ev(`window.agentAPI.runWorkflow(${JSON.stringify({
    workflow: { id, title, nodes },
    permissionPreset,
    workspaceRoot,
    goal: title
  })})`);
  assert.ok(created?.taskId, `探针任务没创建出来：${title}`);
  return created;
}

function journalIdentity(row) {
  return {
    status: row?.status ?? null,
    stepId: row?.step_id ?? null,
    roundId: row?.round_id ?? null,
    planId: row?.plan_id ?? null,
    callId: row?.call_id ?? null,
    tool: row?.tool ?? null,
    permissionPreset: row?.permission_preset ?? null,
    rootDir: row?.root_dir ?? null,
    grantVersion: row?.grant_version ?? null,
    approvalMode: row?.approval_mode ?? null,
    verified: row?.verified ?? null,
    hasArgs: typeof row?.args_json === 'string' && row.args_json.length > 2
  };
}

async function scenarioA() {
  console.log('\n=== A. 暂停在审批边界 → 检查点续跑 ===');
  const created = await createProbe({
    id: 'sm05-pause-resume',
    title: TITLE_A,
    workspaceRoot: A_ROOT,
    permissionPreset: 'workspace-write',
    nodes: [
      { id: 'step-1', capabilityId: 'fs.writeFile', title: '先写 a.txt', args: { path: 'a.txt', content: 'sm05-a\n' } },
      { id: 'step-2', capabilityId: 'fs.writeFile', title: '暂停前不得执行 b.txt', args: { path: 'b.txt', content: 'sm05-b\n' } },
      { id: 'step-3', capabilityId: 'fs.writeFile', title: '恢复后写 c.txt', args: { path: 'c.txt', content: 'sm05-c\n' } }
    ]
  });
  const taskId = created.taskId;
  evidence.tasks.A = taskId;
  const persisted = await waitFor(async () => {
    const value = await state(taskId);
    return value?.debateAgentIds?.length ? value : null;
  }, '任务记录规划成员', 15000);
  note('a-source-is-qoder', persisted.debateAgentIds.length === 1
    && persisted.debateAgentIds[0] === 'cli:qoder',
    JSON.stringify(persisted.debateAgentIds));
  assert.deepEqual(persisted.debateAgentIds, ['cli:qoder'],
    '单模型工作流只能记录用户选定的主源，不能带出第二个源');

  await selectProbe(TITLE_A);
  await conversationTab();
  await approvePlan(taskId);
  await waitFor(async () => (await state(taskId))?.status === 'executing' ? 'executing' : null,
    'A 进入执行态', 30000);

  await waitApprovalCard(3);
  await approveStepWithRetry(taskId, 'step-1');
  await waitFor(async () => (await events(taskId)).find(event =>
    event.type === 'step.completed' && event.stepId === 'step-1') ?? null, 'A step-1 完成', 30000);

  const secondCard = await waitApprovalCard(3);
  note('a-paused-before-step2-dispatch', secondCard.includes('第 2/3 步'), secondCard.split('\n')[0]);
  assert.ok(!fs.existsSync(path.join(A_ROOT, 'b.txt')), '暂停前 b.txt 不应存在');

  await ev(`window.agentAPI.pauseTask(${JSON.stringify(taskId)})`, 30000);
  await waitFor(async () => (await state(taskId))?.status === 'paused' ? 'paused' : null,
    'A 暂停完成', 30000);
  await sleep(900);

  const aEvents = await events(taskId);
  evidence.statusSequences.A = statusSequence(aEvents, taskId);
  const pauseEvent = aEvents.find(event => event.type === 'context.checkpoint.paused');
  note('a-checkpoint-event', Boolean(pauseEvent), JSON.stringify({
    reason: pauseEvent?.reason,
    needsReconciliation: pauseEvent?.needsReconciliation,
    checkpointId: pauseEvent?.checkpointId
  }));
  assert.ok(pauseEvent, '没有 context.checkpoint.paused 事件');
  assert.equal(pauseEvent.reason, 'pause');

  const rows = await waitFor(() => {
    const current = journalRows(taskId);
    return current.some(row => row.step_id === 'step-1' && row.status === 'COMPLETED')
      && current.some(row => row.step_id === 'step-2' && row.status === 'FAILED')
      ? current
      : null;
  }, 'A journal 记录 step-1 完成与 step-2 未执行意图', 10000);
  const row1 = rows.find(row => row.step_id === 'step-1');
  const row2 = rows.find(row => row.step_id === 'step-2');
  const identity1 = journalIdentity(row1);
  const identity2 = journalIdentity(row2);
  evidence.journal.A = { step1: identity1, step2: identity2 };
  note('a-journal-step1-completed', identity1.status === 'COMPLETED' && identity1.verified === true,
    JSON.stringify(identity1));
  note('a-journal-identity', Boolean(identity1.roundId && identity1.planId && identity1.callId === 'step-1'
    && identity2.roundId === identity1.roundId && identity2.planId === identity1.planId),
  JSON.stringify({ step1: identity1, step2: identity2 }));
  note('a-journal-grant', identity1.permissionPreset === 'workspace-write'
    && identity1.rootDir === A_ROOT && identity1.grantVersion === 1
    && identity1.approvalMode === 'mutating' && identity1.hasArgs,
  JSON.stringify(identity1));
  assert.equal(identity1.status, 'COMPLETED');
  assert.equal(identity1.verified, true);
  assert.ok(identity1.roundId && identity1.planId && identity1.callId);
  assert.equal(identity2.status, 'FAILED');
  assert.ok(identity2.hasArgs, 'step-2 被拒绝后没有留下参数，无法核对内容 hash');
  assert.equal(fs.existsSync(path.join(A_ROOT, 'b.txt')), false, 'step-2 没有执行却写出了 b.txt');

  const checkpointFile = path.join(USER_DATA, 'context-checkpoints', 'owners', 'agent-task', `${taskId}.json`);
  const ownerFile = JSON.parse(fs.readFileSync(checkpointFile, 'utf8'));
  const checkpoint = (ownerFile.checkpoints ?? []).find(item => item.checkpointId === pauseEvent.checkpointId);
  const openIssues = checkpoint?.summary?.openIssues ?? [];
  evidence.checks.aCheckpointRetrySafe = {
    ok: openIssues.some(line => line.includes('step-2') && line.includes('可安全重试')),
    detail: openIssues.join(' | '),
    at: new Date().toISOString()
  };
  console.log(`${evidence.checks.aCheckpointRetrySafe.ok ? 'OK  ' : 'WARN'} a-checkpoint-retry-safe — ${openIssues.join(' | ')}`);
  assert.ok(checkpoint, '检查点文件里没有对应 checkpointId');

  await shot('01-paused-before-step2.png');

  await waitFor(async () => {
    const value = await state(taskId);
    return value?.status === 'paused' ? 'paused' : null;
  }, 'A 恢复前仍是 paused', 5000);
  await resumeWithRetry(taskId);
  const resumed = await waitFor(async () => (await events(taskId)).find(event =>
    event.type === 'context.event' && event.event === 'context.resume.continued') ?? null,
    'A 走检查点续跑', 45000);
  evidence.resumeEvents.A = resumed.context?.resume ?? resumed.resume ?? null;
  const resume = evidence.resumeEvents.A ?? {};
  note('a-resume-continued', Boolean(resumed), JSON.stringify(resume));
  note('a-step1-reused', Array.isArray(resume.reusedStepIds) && resume.reusedStepIds.includes('step-1'),
    JSON.stringify(resume.reusedStepIds));
  note('a-journal-evidence-in-resume', Boolean(resume.journal)
    && Array.isArray(resume.journal.completedStepIds)
    && Array.isArray(resume.journal.retrySafeStepIds)
    && Array.isArray(resume.journal.intentStepIds)
    && resume.journal.retrySafeStepIds.includes('step-2'),
  JSON.stringify(resume.journal));
  assert.ok(Array.isArray(resume.reusedStepIds) && resume.reusedStepIds.includes('step-1'));
  assert.ok(resume.journal?.retrySafeStepIds?.includes('step-2'));

  const reusedEvent = await waitFor(async () => (await events(taskId)).find(event =>
    event.type === 'step.reused' && event.stepId === 'step-1') ?? null, 'A step.reused step-1', 30000);
  note('a-step-reused-event', Boolean(reusedEvent), JSON.stringify({
    roundId: reusedEvent.roundId,
    executedAt: reusedEvent.executedAt
  }));
  const startedAfterResume = (await events(taskId)).filter(event =>
    event.type === 'step.started' && event.stepId === 'step-1').length;
  note('a-step1-not-restarted', startedAfterResume === 1, `step-1 step.started 次数=${String(startedAfterResume)}`);
  assert.equal(startedAfterResume, 1);

  await approveStepWithRetry(taskId, 'step-2');
  await waitFor(async () => (await events(taskId)).find(event =>
    event.type === 'step.completed' && event.stepId === 'step-2') ?? null, 'A step-2 完成', 30000);
  await approveStepWithRetry(taskId, 'step-3');
  await waitFor(async () => (await events(taskId)).find(event =>
    event.type === 'step.completed' && event.stepId === 'step-3') ?? null, 'A step-3 完成', 30000);

  const report = await waitFor(async () => {
    const all = await reportsOf(taskId);
    return all.find(item => item.planId === resume.planId && item.status === 'completed') ?? null;
  }, 'A 续跑报告完成', 45000);
  evidence.reports.A = {
    status: report.status,
    planId: report.planId,
    results: report.results.map(item => ({
      stepId: item.stepId,
      status: item.status,
      reusedFrom: item.reusedFrom ?? null
    }))
  };
  note('a-report-completed', report.status === 'completed', JSON.stringify(evidence.reports.A));
  assert.equal(report.status, 'completed');
  assert.equal(fs.readFileSync(path.join(A_ROOT, 'a.txt'), 'utf8'), 'sm05-a\n');
  assert.equal(fs.readFileSync(path.join(A_ROOT, 'b.txt'), 'utf8'), 'sm05-b\n');
  assert.equal(fs.readFileSync(path.join(A_ROOT, 'c.txt'), 'utf8'), 'sm05-c\n');
  evidence.statusSequences.A = statusSequence(await events(taskId), taskId);
  await shot('02-resumed-and-completed.png');

  await ev(`window.agentAPI.deleteTask(${JSON.stringify(taskId)})`, 30000);
}

async function scenarioB() {
  console.log('\n=== B. 取消长命令 → 迟到报告不得改状态 ===');
  const marker = path.join(B_ROOT, 'late-marker.txt');
  const created = await createProbe({
    id: 'sm05-cancel',
    title: TITLE_B,
    workspaceRoot: B_ROOT,
    permissionPreset: 'danger-full-access',
    nodes: [
      {
        id: 'long-shell',
        capabilityId: 'shell.run',
        title: '长命令，取消后不得写标记',
        args: { command: `echo began; sleep 8; echo finished > ${JSON.stringify(marker)}`, timeoutMs: 30000 }
      },
      {
        id: 'after-cancel',
        capabilityId: 'fs.writeFile',
        title: '取消后不得执行',
        args: { path: 'after-cancel.txt', content: 'must-not-exist\n' }
      }
    ]
  });
  const taskId = created.taskId;
  evidence.tasks.B = taskId;
  await waitFor(async () => (await events(taskId)).find(event =>
    event.type === 'step.started' && event.stepId === 'long-shell') ?? null, 'B shell 步骤开始', 45000);

  await ev(`window.agentAPI.cancelTask(${JSON.stringify(taskId)})`, 30000);
  await waitFor(async () => (await state(taskId))?.status === 'cancelled' ? 'cancelled' : null,
    'B 取消完成', 30000);
  const report = await waitFor(async () => {
    const all = await reportsOf(taskId);
    // 取消中断的命令目前如实落成 failed + result.interrupted=true；状态机
    // 已由 cancel() 置为 cancelled，迟到报告不得再改它。
    return all.find(item => item.status === 'cancelled' || item.status === 'failed') ?? null;
  }, 'B 迟到报告落库', 30000);
  const shellResult = report.results.find(item => item.stepId === 'long-shell');
  evidence.reports.B = {
    status: report.status,
    interrupted: shellResult?.result?.interrupted ?? null,
    signal: shellResult?.result?.signal ?? null,
    results: report.results.map(item => ({ stepId: item.stepId, status: item.status }))
  };
  note('b-report-persisted-with-interrupt', true, JSON.stringify(evidence.reports.B));
  note('b-interrupt-evidence', shellResult?.result?.interrupted === true
    && shellResult?.result?.signal === 'SIGTERM',
  JSON.stringify({ interrupted: shellResult?.result?.interrupted, signal: shellResult?.result?.signal }));
  assert.equal(shellResult?.result?.interrupted, true);
  assert.equal(shellResult?.result?.signal, 'SIGTERM');
  note('b-marker-never-written', !fs.existsSync(marker), marker);
  note('b-next-step-never-ran', !fs.existsSync(path.join(B_ROOT, 'after-cancel.txt')),
    path.join(B_ROOT, 'after-cancel.txt'));
  assert.equal(fs.existsSync(marker), false);
  assert.equal(fs.existsSync(path.join(B_ROOT, 'after-cancel.txt')), false);

  await sleep(9000);
  const final = await state(taskId);
  const all = await events(taskId);
  evidence.statusSequences.B = statusSequence(all, taskId);
  note('b-status-stays-cancelled', final.status === 'cancelled', final.status);
  note('b-marker-absent-after-full-sleep', !fs.existsSync(marker), marker);
  note('b-no-auto-resume', !all.some(event =>
    event.type === 'context.event' && event.event === 'context.resume.continued'), null);
  assert.equal(final.status, 'cancelled');
  assert.equal(fs.existsSync(marker), false, '取消后 shell 仍跑完并写出了标记文件');

  const rows = await waitFor(() => {
    const shell = journalRows(taskId).find(row => row.step_id === 'long-shell');
    return shell ? journalRows(taskId) : null;
  }, 'B journal 记录 shell 步骤', 10000);
  const shell = rows.find(row => row.step_id === 'long-shell');
  evidence.journal.B = journalIdentity(shell);
  note('b-journal-identity', Boolean(evidence.journal.B.roundId && evidence.journal.B.planId
    && evidence.journal.B.callId === 'long-shell' && evidence.journal.B.permissionPreset === 'danger-full-access'),
  JSON.stringify(evidence.journal.B));

  await selectProbe(TITLE_B);
  await shot('03-cancelled-late-report.png');
  await ev(`window.agentAPI.deleteTask(${JSON.stringify(taskId)})`, 30000);
}

async function scenarioC1() {
  console.log('\n=== C1. 执行中强制退出 → interrupted ===');
  const marker = path.join(C1_ROOT, 'late-marker.txt');
  const created = await createProbe({
    id: 'sm05-interrupted',
    title: TITLE_C1,
    workspaceRoot: C1_ROOT,
    permissionPreset: 'danger-full-access',
    nodes: [
      {
        id: 'long-shell',
        capabilityId: 'shell.run',
        title: '长命令，强制退出后不得写标记',
        args: { command: `echo began; sleep 6; echo finished > ${JSON.stringify(marker)}`, timeoutMs: 30000 }
      }
    ]
  });
  const taskId = created.taskId;
  evidence.tasks.C1 = taskId;
  await waitFor(async () => (await events(taskId)).find(event =>
    event.type === 'step.started' && event.stepId === 'long-shell') ?? null, 'C1 shell 步骤开始', 45000);
  await killDev('SIGKILL');
  note('c1-forced-exit-at-kill', !fs.existsSync(marker), marker);

  startDev();
  cdp = await connectRenderer();
  note('c1-renderer-after-restart', true, 'CDP 已重新连接');
  await waitFor(async () => (await state(taskId))?.status === 'interrupted' ? 'interrupted' : null,
    'C1 重启后 interrupted', 45000);
  const rows = journalRows(taskId);
  const shell = rows.find(row => row.step_id === 'long-shell');
  evidence.journal.C1 = journalIdentity(shell);
  note('c1-journal-running-intent', shell?.status === 'RUNNING' || shell?.status === 'FAILED',
    JSON.stringify(evidence.journal.C1));
  note('c1-journal-identity', Boolean(evidence.journal.C1.roundId && evidence.journal.C1.planId
    && evidence.journal.C1.callId === 'long-shell' && evidence.journal.C1.hasArgs),
  JSON.stringify(evidence.journal.C1));
  assert.ok(shell && (shell.status === 'RUNNING' || shell.status === 'FAILED'));

  // 强杀 Runtime 不会自动杀掉独立进程组的 shell；等它跑完，把事实记下来。
  const orphanFinished = await waitFor(async () => fs.existsSync(marker) ? true : null,
    'C1 在途 shell 迟到写入（若出现）', 15000).catch(() => false);
  evidence.c1OrphanFinished = orphanFinished;
  console.log(`${orphanFinished ? 'OBS ' : 'OBS '} c1-orphan-side-effect — ${
    orphanFinished
      ? `在途 shell 在 Runtime 被强杀后仍写出了 ${marker}；任务保持 interrupted，恢复不得直达续跑`
      : '在途 shell 没有写出标记；仍按结果未知处理'
  }`);
  note('c1-task-stays-interrupted', (await state(taskId))?.status === 'interrupted', (await state(taskId))?.status);

  const all = await events(taskId);
  note('c1-no-auto-resume', !all.some(event =>
    event.type === 'context.event' && event.event === 'context.resume.continued'), null);
  await selectProbe(TITLE_C1);
  await shot('04-restarted-interrupted.png');

  await resumeWithRetry(taskId);
  const replanned = await waitFor(async () => (await events(taskId)).find(event =>
    event.type === 'context.event' && event.event === 'context.resume.replanned') ?? null,
    'C1 结果未知时只重规划', 30000);
  const replanReason = replanned.context?.reason ?? replanned.reason ?? '';
  const continued = (await events(taskId)).some(event =>
    event.type === 'context.event' && event.event === 'context.resume.continued');
  evidence.resumeEvents.C1 = {
    mode: 'replan',
    reason: replanReason,
    continued
  };
  note('c1-resume-does-not-continue', !continued, replanReason || JSON.stringify(replanned.context ?? null));
  assert.equal(continued, false, 'shell 结果未知时恢复仍然直达续跑');

  await ev(`window.agentAPI.cancelTask(${JSON.stringify(taskId)})`, 30000).catch(() => {});
  await sleep(600);
  await ev(`window.agentAPI.deleteTask(${JSON.stringify(taskId)})`, 30000);
}

async function scenarioC2() {
  console.log('\n=== C2. 暂停后强制退出 → paused 持久化并续跑 ===');
  const created = await createProbe({
    id: 'sm05-paused-restart',
    title: TITLE_C2,
    workspaceRoot: C2_ROOT,
    permissionPreset: 'workspace-write',
    nodes: [
      { id: 'step-1', capabilityId: 'fs.writeFile', title: '先写 a.txt', args: { path: 'a.txt', content: 'sm05-restart-a\n' } },
      { id: 'step-2', capabilityId: 'fs.writeFile', title: '重启后续跑 b.txt', args: { path: 'b.txt', content: 'sm05-restart-b\n' } }
    ]
  });
  const taskId = created.taskId;
  evidence.tasks.C2 = taskId;
  await selectProbe(TITLE_C2);
  await conversationTab();
  await approvePlan(taskId);
  await waitFor(async () => (await state(taskId))?.status === 'executing' ? 'executing' : null,
    'C2 进入执行态', 30000);
  await waitApprovalCard(2);
  await approveStepWithRetry(taskId, 'step-1');
  await waitFor(async () => (await events(taskId)).find(event =>
    event.type === 'step.completed' && event.stepId === 'step-1') ?? null, 'C2 step-1 完成', 30000);
  await waitApprovalCard(2);
  await ev(`window.agentAPI.pauseTask(${JSON.stringify(taskId)})`, 30000);
  await waitFor(async () => (await state(taskId))?.status === 'paused' ? 'paused' : null,
    'C2 暂停完成', 30000);
  await waitFor(() => {
    const rows = journalRows(taskId);
    return rows.some(row => row.step_id === 'step-1' && row.status === 'COMPLETED')
      && rows.some(row => row.step_id === 'step-2' && row.status === 'FAILED')
      ? rows
      : null;
  }, 'C2 journal 落库', 10000);
  const pauseEvent = (await events(taskId)).find(event => event.type === 'context.checkpoint.paused');
  note('c2-pause-checkpoint', Boolean(pauseEvent?.checkpointId), pauseEvent?.checkpointId ?? null);
  assert.ok(pauseEvent?.checkpointId, 'C2 暂停没有检查点');

  await killDev('SIGKILL');
  startDev();
  cdp = await connectRenderer();
  note('c2-renderer-after-restart', true, 'CDP 已重新连接');
  const restarted = await waitFor(async () => {
    const value = await state(taskId);
    return value ? value : null;
  }, 'C2 重启后任务可读', 45000);
  note('c2-still-paused-after-restart', restarted.status === 'paused', restarted.status);
  assert.equal(restarted.status, 'paused');
  const rows = journalRows(taskId);
  const row1 = rows.find(row => row.step_id === 'step-1');
  const row2 = rows.find(row => row.step_id === 'step-2');
  evidence.journal.C2 = { step1: journalIdentity(row1), step2: journalIdentity(row2) };
  note('c2-journal-survived-restart', evidence.journal.C2.step1.status === 'COMPLETED'
    && evidence.journal.C2.step1.verified === true && evidence.journal.C2.step2.status === 'FAILED',
  JSON.stringify(evidence.journal.C2));
  assert.equal(row1?.status, 'COMPLETED');
  assert.equal(row1?.verified, true);
  assert.equal(row2?.status, 'FAILED');

  await selectProbe(TITLE_C2);
  await shot('05-paused-after-restart.png');
  await resumeWithRetry(taskId);
  const resumed = await waitFor(async () => (await events(taskId)).find(event =>
    event.type === 'context.event' && event.event === 'context.resume.continued') ?? null,
    'C2 重启后续跑', 45000);
  const resume = resumed.context?.resume ?? resumed.resume ?? null;
  evidence.resumeEvents.C2 = resume;
  note('c2-resume-continued', Boolean(resume), JSON.stringify(resume));
  note('c2-step1-reused', Array.isArray(resume?.reusedStepIds) && resume.reusedStepIds.includes('step-1'),
    JSON.stringify(resume?.reusedStepIds));
  note('c2-journal-retry-safe', Array.isArray(resume?.journal?.retrySafeStepIds)
    && resume.journal.retrySafeStepIds.includes('step-2'), JSON.stringify(resume?.journal));
  assert.ok(resume?.reusedStepIds?.includes('step-1'));
  assert.ok(resume?.journal?.retrySafeStepIds?.includes('step-2'));

  await waitFor(async () => (await events(taskId)).find(event =>
    event.type === 'step.reused' && event.stepId === 'step-1') ?? null, 'C2 step.reused step-1', 30000);
  await approveStepWithRetry(taskId, 'step-2');
  await waitFor(async () => (await events(taskId)).find(event =>
    event.type === 'step.completed' && event.stepId === 'step-2') ?? null, 'C2 step-2 完成', 30000);
  const report = await waitFor(async () => {
    const all = await reportsOf(taskId);
    return all.find(item => item.planId === resume.planId && item.status === 'completed') ?? null;
  }, 'C2 报告完成', 45000);
  evidence.reports.C2 = {
    status: report.status,
    results: report.results.map(item => ({ stepId: item.stepId, status: item.status, reusedFrom: item.reusedFrom ?? null }))
  };
  note('c2-report-completed', report.status === 'completed', JSON.stringify(evidence.reports.C2));
  assert.equal(report.status, 'completed');
  assert.equal(fs.readFileSync(path.join(C2_ROOT, 'a.txt'), 'utf8'), 'sm05-restart-a\n');
  assert.equal(fs.readFileSync(path.join(C2_ROOT, 'b.txt'), 'utf8'), 'sm05-restart-b\n');
  await shot('06-paused-restart-resumed.png');

  await ev(`window.agentAPI.deleteTask(${JSON.stringify(taskId)})`, 30000);
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(LOG, '');
  if (listenersOn(PORT).length > 0) throw new Error(`CDP 端口 ${PORT} 已被占用`);
  note('default-store-readable', fs.existsSync(STORE), STORE);
  const defaults = JSON.parse(fs.readFileSync(DEFAULTS, 'utf8'));
  note('execution-defaults-qoder', defaults.leadAgentId === 'cli:qoder'
    && (defaults.selectedCliAgents ?? []).includes('cli:qoder')
    && (defaults.selectedWebChannels ?? []).length === 0,
  JSON.stringify(defaults));
  assert.equal(defaults.leadAgentId, 'cli:qoder');
  assert.deepEqual(defaults.selectedWebChannels, []);

  execFileSync('npm', ['run', 'build:agent'], { cwd: ROOT, stdio: 'inherit' });
  startDev();
  cdp = await connectRenderer();
  note('renderer-ready', true, 'CDP 已连接');

  const before = taskIds();
  evidence.taskIdsBefore = before;
  await scenarioA();
  await scenarioB();
  await scenarioC1();
  await scenarioC2();

  const after = taskIds();
  evidence.taskIdsAfter = after;
  const leftovers = (JSON.parse(fs.readFileSync(STORE, 'utf8')).tasks ?? [])
    .filter(task => PROBE_TITLES.some(title => (task.title ?? '').includes(title)));
  note('probe-tasks-cleaned', leftovers.length === 0,
    `leftovers=${JSON.stringify(leftovers.map(task => ({ taskId: task.taskId, title: task.title })))}`);
  assert.equal(leftovers.length, 0);

  const logText = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8') : '';
  const webFallback = logText.includes('ChatGPT 页面尚未就绪');
  note('no-web-fallback', !webFallback, webFallback ? 'dev.log 出现 ChatGPT 页面失败' : 'dev.log 未出现网页兜底');
  assert.equal(webFallback, false);
}

try {
  await main();
} catch (error) {
  evidence.error = error instanceof Error ? error.message : String(error);
  console.error(`FAIL ${evidence.error}`);
} finally {
  evidence.finishedAt = new Date().toISOString();
  if (cdp) {
    try { cdp.close(); } catch { /* 已断开 */ }
  }
  await killDev('SIGKILL');
  fs.writeFileSync(path.join(OUT_DIR, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`);
  const lines = [
    '# SM-05 真机验收：Runtime 步骤流水与恢复',
    '',
    `- 启动方式：${evidence.mode}`,
    '- 数据目录：默认 `~/Library/Application Support/thinkfusion-ai`',
    `- 工作区：\`${LIVE_ROOT}\`（探针任务与文件保留，便于复核）`,
    `- 任务数：${evidence.taskIdsBefore?.length ?? '?'} → ${evidence.taskIdsAfter?.length ?? '?'}`,
    '',
    '## 场景与结果',
    '',
    ...Object.entries(evidence.checks).map(([key, value]) =>
      `- ${key}：${value.ok ? '通过' : '未通过'} — ${value.detail ?? '无'}`),
    '',
    '## 状态序列',
    '',
    '```json',
    JSON.stringify(evidence.statusSequences, null, 2),
    '```',
    '',
    '## Runtime journal',
    '',
    '```json',
    JSON.stringify(evidence.journal, null, 2),
    '```',
    '',
    '## 恢复事件',
    '',
    '```json',
    JSON.stringify(evidence.resumeEvents, null, 2),
    '```',
    '',
    '## 执行报告',
    '',
    '```json',
    JSON.stringify(evidence.reports, null, 2),
    '```',
    '',
    ...(evidence.error ? ['## 错误', '', evidence.error, ''] : [])
  ];
  fs.writeFileSync(path.join(OUT_DIR, 'EVIDENCE.md'), lines.join('\n'));
  const failed = Object.values(evidence.checks).filter(item => !item.ok);
  process.exitCode = evidence.error || failed.length > 0 ? 1 : 0;
}
