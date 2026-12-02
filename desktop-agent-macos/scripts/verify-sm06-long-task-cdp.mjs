/**
 * SM-06 真机联合验收：真实多文件长任务 + 独立崩溃窗口。
 *
 * 长任务只使用默认数据目录、固定当前执行档（cli:qoder），不复制用户数据、
 * 不换源。夹具是一个真实失败的 Node.js 项目，任务必须跑测试、改两个源文件、
 * 修复失败、在检查点暂停后继续，并留下压缩、评审、决策和最终目标物。
 *
 * 审批由本脚本代点，只为制造一个确定的中途暂停点；任务仍是真实模型规划、
 * 真实工具执行、真实文件与真实测试。暂停发生在部分文件已修改、验证命令
 * 尚未获批执行时；恢复后必须继续工作，不能把未获批的测试当成已完成。
 *
 * 崩溃窗口单独跑：固定工作流执行一个会在数秒后写标记的 shell，执行中 SIGKILL
 * Runtime，重启后只能记为 interrupted，不能自动续跑或宣称副作用已停止。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { connect, sleep } from './lib/cdp.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(
  ROOT, '..', 'docs', 'delivery', 'verification', 'evidence', 'single-model', 'sm-06-20261203'
);
const USER_DATA = path.join(os.homedir(), 'Library', 'Application Support', 'thinkfusion-ai');
const STORE = path.join(USER_DATA, 'agent-store.json');
const JOURNAL = path.join(USER_DATA, 'agent-journal.json');
const DEFAULTS = path.join(USER_DATA, 'execution-defaults.json');
const CONTEXT_CONFIG = path.join(USER_DATA, 'context-manager.json');
const PORT = Number(process.env.CDP_PORT ?? 9333);
const ENDPOINT = `http://127.0.0.1:${PORT}/json`;
const LOG = path.join(OUT_DIR, 'dev.log');
const LIVE_ROOT = '/Users/yalla/Downloads/sm06-live-20261203';
const LONG_ROOT = path.join(LIVE_ROOT, 'long-task');
const CRASH_ROOT = path.join(LIVE_ROOT, 'crash-window');
const TITLE_LONG = 'SM-06 真实长任务联合验收';
const TITLE_CRASH = 'SM-06 崩溃窗口独立探针';
const CLI_ID = 'cli:qoder';
const FORBIDDEN_PURPOSES = new Set([
  'planning_selection',
  'planning_consultation',
  'plan_review_lead',
  'debate_analysis',
  'debate_challenge',
  'debate_response',
  'execution_review'
]);
const MAX_LONG_TASK_MS = Number(process.env.SM06_TIMEOUT_MS ?? 20 * 60 * 1000);

const evidence = {
  startedAt: new Date().toISOString(),
  mode: '默认数据目录 / ThinkFusion Dev / CDP 9333 / 固定 cli:qoder',
  liveRoot: LIVE_ROOT,
  checks: {},
  fixture: {},
  longTask: {},
  crash: {},
  shots: []
};

let child = null;
let cdp = null;
let originalDefaults = null;
let contextConfigBefore = null;
let contextConfigExisted = false;

function note(name, ok, detail) {
  evidence.checks[name] = {
    ok: Boolean(ok),
    detail: detail ?? null,
    at: new Date().toISOString()
  };
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  return Boolean(ok);
}

function sha256File(file) {
  if (!fs.existsSync(file)) return null;
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function listenersOn(port) {
  try {
    return execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' })
      .split('\n').map(item => item.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

async function waitForPortFree(deadline) {
  while (Date.now() < deadline) {
    if (listenersOn(PORT).length === 0) return;
    await sleep(400);
  }
  throw new Error(`CDP 端口 ${PORT} 仍被占用`);
}

function userFiles(root) {
  const out = {};
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      const relative = path.relative(root, file);
      if (relative === '.thinkfusion' || relative.startsWith(`.thinkfusion${path.sep}`)) continue;
      if (relative === 'node_modules' || relative.startsWith(`node_modules${path.sep}`)) continue;
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) out[relative] = sha256File(file);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
}

function changedFiles(before, after) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter(key => before[key] !== after[key]).sort();
}

function readTree(root) {
  const out = {};
  for (const relative of Object.keys(userFiles(root))) {
    out[relative] = fs.readFileSync(path.join(root, relative), 'utf8');
  }
  return out;
}

function runTests(root) {
  try {
    const stdout = execFileSync('npm', ['test'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 90_000
    });
    return { exitCode: 0, stdout, stderr: '' };
  } catch (error) {
    return {
      exitCode: typeof error?.status === 'number' ? error.status : 1,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? error)
    };
  }
}

function prepareLongFixture() {
  fs.rmSync(LONG_ROOT, { recursive: true, force: true });
  fs.mkdirSync(path.join(LONG_ROOT, 'src'), { recursive: true });
  fs.mkdirSync(path.join(LONG_ROOT, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(LONG_ROOT, 'package.json'), `${JSON.stringify({
    name: 'sm06-long-task',
    version: '1.0.0',
    private: true,
    type: 'module',
    scripts: { test: 'node --test' }
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(LONG_ROOT, 'src', 'cart.js'), [
    'export function subtotal(items) {',
    '  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);',
    '}',
    '',
    'export function applyDiscount(total, percent) {',
    '  return total;',
    '}',
    ''
  ].join('\n'));
  fs.writeFileSync(path.join(LONG_ROOT, 'src', 'report.js'), [
    "import { applyDiscount, subtotal } from './cart.js';",
    '',
    'export function checkoutSummary(items, percent) {',
    '  const gross = subtotal(items);',
    '  const net = applyDiscount(gross, percent) + 1;',
    '  return `before=${gross};after=${net}`;',
    '}',
    ''
  ].join('\n'));
  fs.writeFileSync(path.join(LONG_ROOT, 'tests', 'cart.test.js'), [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { applyDiscount, subtotal } from '../src/cart.js';",
    '',
    "const items = [{ price: 30, quantity: 2 }, { price: 40, quantity: 1 }];",
    '',
    "test('subtotal counts quantity', () => {",
    '  assert.equal(subtotal(items), 100);',
    '});',
    '',
    "test('discount is applied to the total', () => {",
    '  assert.equal(applyDiscount(100, 10), 90);',
    '  assert.equal(applyDiscount(80, 25), 60);',
    '});',
    ''
  ].join('\n'));
  fs.writeFileSync(path.join(LONG_ROOT, 'tests', 'report.test.js'), [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { checkoutSummary } from '../src/report.js';",
    '',
    "const items = [{ price: 30, quantity: 2 }, { price: 40, quantity: 1 }];",
    '',
    "test('checkout summary reports the discounted total', () => {",
    "  assert.equal(checkoutSummary(items, 10), 'before=100;after=90');",
    '});',
    ''
  ].join('\n'));
  fs.writeFileSync(path.join(LONG_ROOT, 'README.md'), [
    '# SM-06 长任务夹具',
    '',
    '这是一个故意带失败的 Node.js 项目：折扣没有应用，报表又多加了 1。',
    ''
  ].join('\n'));
}

function prepareCrashFixture() {
  fs.rmSync(CRASH_ROOT, { recursive: true, force: true });
  fs.mkdirSync(CRASH_ROOT, { recursive: true });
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

function startDev() {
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
    await waitForPortFree(Date.now() + 20_000);
    child = null;
    return;
  }
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try { process.kill(-child.pid, 0); } catch { child = null; return; }
    await sleep(300);
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 已退出 */ }
  await waitForPortFree(Date.now() + 20_000);
  child = null;
}

async function connectRenderer() {
  const deadline = Date.now() + 120_000;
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
      && (item.url.includes('localhost:5173')
        || item.url.includes('localhost:5174')
        || item.url.startsWith('file:')));
    for (const candidate of candidates) {
      const probe = await connect(candidate);
      const ready = await waitFor(async () => {
        try {
          return await probe.evaluate('typeof window.agentAPI', 5_000) === 'object' ? 'ready' : null;
        } catch {
          return null;
        }
      }, `agentAPI 注入 ${candidate.url}`, 20_000).catch(() => null);
      if (ready) return probe;
      probe.close();
    }
    await sleep(400);
  }
  throw new Error('没有找到注入 agentAPI 的渲染进程');
}

const ev = (expression, timeoutMs = 60_000) => cdp.evaluate(expression, timeoutMs);
const taskState = taskId => ev(`window.agentAPI.getTask(${JSON.stringify(taskId)})`, 30_000);
const taskEvents = taskId => ev(`window.agentAPI.getTaskEvents(${JSON.stringify(taskId)})`, 30_000);

async function waitFor(read, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(300);
  }
  throw new Error(`等待超时：${label}${lastError ? `（${lastError.message}）` : ''}`);
}

async function shot(name) {
  const result = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, 20_000);
  const file = path.join(OUT_DIR, name);
  fs.writeFileSync(file, Buffer.from(result.data, 'base64'));
  evidence.shots.push(path.relative(ROOT, file));
}

function exitCodeOf(result) {
  if (!result || typeof result !== 'object') return null;
  if (typeof result.exitCode === 'number') return result.exitCode;
  if (result.result && typeof result.result === 'object' && typeof result.result.exitCode === 'number') {
    return result.result.exitCode;
  }
  if (typeof result.code === 'number') return result.code;
  return null;
}

function outputOf(result) {
  if (!result || typeof result !== 'object') return '';
  const nested = result.result && typeof result.result === 'object' ? result.result : null;
  return [result.stdout, result.stderr, nested?.stdout, nested?.stderr]
    .filter(value => typeof value === 'string')
    .join('\n');
}

function failedTestStep(events) {
  return events.find(event => {
    if (event.type !== 'step.completed' && event.type !== 'step.failed') return false;
    if (event.type === 'step.failed') {
      const args = JSON.stringify(event.args ?? {});
      return event.tool === 'test.run'
        || (event.tool === 'shell.run' && /(?:npm\s+test|node\s+--test|test)/i.test(args));
    }
    const code = exitCodeOf(event.result);
    if (code === null || code === 0) return false;
    const text = `${JSON.stringify(event.result ?? {})}\n${outputOf(event.result)}`;
    return /test|assert|fail|npm/i.test(text) || event.tool === 'shell.run' || event.tool === 'test.run';
  }) ?? null;
}

function stepFacts(event) {
  return {
    type: event.type,
    at: event.at ?? null,
    roundId: event.roundId ?? null,
    stepId: event.stepId ?? null,
    callId: event.callId ?? null,
    tool: event.tool ?? null,
    index: event.index ?? null,
    total: event.total ?? null,
    risk: event.risk ?? null,
    args: event.args ?? null,
    argsPreview: event.argsPreview ?? null,
    exitCode: exitCodeOf(event.result),
    output: outputOf(event.result).slice(0, 1200) || null,
    error: event.error ?? event.result?.error ?? null
  };
}

function compactEvent(event) {
  const base = { type: event.type, at: event.at ?? null, roundId: event.roundId ?? null };
  switch (event.type) {
    case 'plan.ready':
      return {
        ...base,
        planId: event.plan?.planId ?? null,
        title: event.plan?.title ?? null,
        completion: event.plan?.completion ?? null,
        steps: (event.plan?.steps ?? []).map(step => ({
          id: step.id,
          tool: step.tool,
          title: step.title ?? null,
          args: step.args ?? null
        }))
      };
    case 'report.ready':
      return {
        ...base,
        planId: event.report?.planId ?? null,
        status: event.report?.status ?? null,
        nextAction: event.report?.nextAction ?? null,
        verification: event.report?.verification ?? null,
        results: (event.report?.results ?? []).map(item => ({
          stepId: item.stepId ?? null,
          tool: item.tool ?? null,
          status: item.status ?? null,
          exitCode: exitCodeOf(item.result),
          output: outputOf(item.result).slice(0, 1200) || null,
          args: item.args ?? null
        }))
      };
    case 'review.ready':
      return {
        ...base,
        backend: event.backend ?? null,
        modelReview: event.modelReview ?? null,
        modelReviewRequired: event.modelReviewRequired ?? null,
        issues: event.issues ?? [],
        needsFix: Boolean(event.needsFix)
      };
    case 'cycle.decision.created':
      return {
        ...base,
        decisionType: event.decisionType ?? null,
        nextAction: event.nextAction ?? null,
        reason: event.reason ?? null,
        requiresUser: event.requiresUser ?? null
      };
    case 'task.model.call.started':
    case 'task.model.call.finished':
      return {
        ...base,
        callId: event.callId ?? null,
        purpose: event.purpose ?? null,
        status: event.status ?? null,
        sourceType: event.sourceType ?? null,
        participantId: event.participantId ?? null,
        modelId: event.modelId ?? null,
        usage: event.usage ?? null,
        error: event.error ?? null
      };
    case 'context.event':
      return { ...base, event: event.event ?? null, context: event.context ?? null };
    case 'context.checkpoint.paused':
      return {
        ...base,
        reason: event.reason ?? null,
        checkpointId: event.checkpointId ?? null,
        contextId: event.contextId ?? null,
        needsReconciliation: event.needsReconciliation ?? null
      };
    case 'step.approval':
    case 'step.started':
    case 'step.completed':
    case 'step.failed':
    case 'step.reused':
      return stepFacts(event);
    case 'task.completed':
    case 'task.failed':
    case 'task.cancelled':
      return { ...base, summary: event.summary ?? null, error: event.error ?? null };
    default:
      return base;
  }
}

function relevantEvents(events) {
  const important = events
    .filter(event => event.type !== 'step.delta' && event.type !== 'round.delta')
    .map(compactEvent);
  return [...important.slice(0, 120), ...important.slice(-260)];
}

async function approvePlanIfNeeded(taskId, status, events, approvedPlans) {
  if (status !== 'awaiting_approval') return false;
  const planEvent = [...events].reverse().find(event => event.type === 'plan.ready' && event.plan?.planId);
  const task = await taskState(taskId);
  const planId = task?.currentPlanId ?? planEvent?.plan?.planId ?? null;
  const roundId = task?.currentRoundId ?? planEvent?.roundId ?? null;
  if (!planId || !roundId || approvedPlans.has(planId)) return false;
  await ev(`void window.agentAPI.approvePlan(${JSON.stringify({
    taskId,
    roundId,
    planId,
    approved: true
  })})`, 30_000);
  approvedPlans.add(planId);
  console.log(`     approved plan ${planId}`);
  return true;
}

function pendingApprovals(events, approvedSteps) {
  return events.filter((event, index) => {
    if (event.type !== 'step.approval' || !event.stepId) return false;
    const key = `${event.stepId}@${String(event.at)}`;
    if (approvedSteps.has(key)) return false;
    return !events.slice(index + 1).some(later =>
      later.type === 'step.approval-resolved'
      && later.stepId === event.stepId
      && later.at >= event.at);
  });
}

async function approveStep(taskId, stepId) {
  await ev(`window.agentAPI.approveStep(${JSON.stringify({ taskId, stepId })})`, 30_000);
}

async function submitLongTask() {
  const prompt = [
    '修复当前 Node.js 项目，使 npm test 全部通过。',
    '这是分两轮完成的多文件修复：第一轮先读取 tests/cart.test.js、tests/report.test.js、src/cart.js、src/report.js，',
    '然后用 fs.writeFile（overwrite: true）只重写 src/cart.js，让 cart 用例通过；这一轮必须保留 src/report.js 原有缺陷，不要修改它。',
    '这一轮随后用 code.diagnostics 检查 src/cart.js，再用 test.run 运行 npm test，必须记录 src/report.js 仍失败的真实输出。',
    '第二轮再修复 src/report.js，使全部测试通过。两轮都不要使用 fs.edit、占位 oldString、code.run 自测脚本或新建替代测试。',
    '只修改这两个源文件，不要修改 tests/ 或 package.json。所有工具路径必须是相对工作区根目录的路径，例如 src/cart.js；',
    '不得写 /Users/... 这类绝对路径。第二轮修改后用 code.diagnostics 检查两个源文件，再用 test.run 运行 npm test；',
    '最后再用 test.run 运行一次 npm test 确认稳定。每一步都写真实工具参数，不要用说明文字假装执行。',
    '最后报告真实命令、退出码、输出摘要和改动文件。',
    '当前权限是 workspace-write。shell.run 该权限下只接受单个简单命令，不能包含 ; & | > < 反引号 $( 或换行；',
    '因此请用 test.run 跑测试、code.diagnostics 做诊断，不要使用 shell.run。',
    '计划步骤只写工具契约字段；不要添加 dependsOn、expectedEvidence、optional 等协议外字段，补充说明写进 note。',
    '计划和写操作会逐次等待验收脚本确认，不要等待人工输入。'
  ].join('');
  return ev(`window.agentAPI.submitPrompt(${JSON.stringify({
    prompt,
    permissionPreset: 'workspace-write',
    workspaceRoot: LONG_ROOT
  })})`, 120_000);
}

async function driveToPause(taskId, beforeTree) {
  const approvedPlans = new Set();
  const approvedSteps = new Set();
  let sawFailedTest = null;
  let partialFiles = [];
  let pauseCandidate = null;
  let paused = false;
  let userContinues = 0;
  const deadline = Date.now() + MAX_LONG_TASK_MS;
  let lastStatus = null;

  while (Date.now() < deadline) {
    const task = await taskState(taskId);
    if (!task) throw new Error(`长任务 ${taskId} 不存在`);
    const events = await taskEvents(taskId);
    if (task.status !== lastStatus) {
      lastStatus = task.status;
      console.log(`     long task status: ${lastStatus}`);
    }
    if (task.status === 'awaiting_clarification') {
      await ev(`window.agentAPI.answerClarification(${JSON.stringify({
        taskId,
        answer: '已授权：按原计划修改 src/cart.js 和 src/report.js，并运行 npm test。'
      })})`, 30_000);
    }
    await approvePlanIfNeeded(taskId, task.status, events, approvedPlans);
    if ((task.status === 'report_pending' || task.status === 'awaiting_next_round') && userContinues < 2) {
      userContinues += 1;
      await ev(`window.agentAPI.continueWithUserInstruction(${JSON.stringify({
        taskId,
        instruction: '第一阶段只重写 src/cart.js，保留 src/report.js 缺陷，并用 test.run 运行 npm test 记录 src/report.js 的真实失败；第二阶段再修复 src/report.js，随后运行 npm test。'
      })})`, 60_000);
      await sleep(1_000);
      continue;
    }
    sawFailedTest ??= failedTestStep(events);
    const currentTree = userFiles(LONG_ROOT);
    partialFiles = changedFiles(beforeTree, currentTree);

    for (const approval of pendingApprovals(events, approvedSteps)) {
      if (!pauseCandidate && sawFailedTest && partialFiles.length > 0
        && (approval.tool === 'shell.run' || approval.tool === 'test.run')) {
        pauseCandidate = approval.stepId;
        console.log(`     pausing before post-change shell ${approval.stepId}`);
        await ev(`window.agentAPI.pauseTask(${JSON.stringify(taskId)})`, 60_000);
        await waitFor(async () => (await taskState(taskId))?.status === 'paused' ? true : null,
          '长任务进入 paused', 60_000);
        paused = true;
        break;
      }
      approvedSteps.add(`${approval.stepId}@${String(approval.at)}`);
      await approveStep(taskId, approval.stepId);
    }

    if (paused) break;
    if (['completed', 'failed', 'cancelled', 'blocked', 'interrupted', 'budget_exhausted'].includes(task.status)) {
      break;
    }
    await sleep(75);
  }

  const task = await taskState(taskId);
  const events = await taskEvents(taskId);
  return {
    paused,
    status: task?.status ?? null,
    sawFailedTest,
    partialFiles,
    pauseCandidate,
    events,
    approvedPlans: [...approvedPlans],
    approvedSteps: [...approvedSteps]
  };
}

async function driveToTerminal(taskId) {
  const approvedPlans = new Set();
  const approvedSteps = new Set();
  const deadline = Date.now() + MAX_LONG_TASK_MS;
  let lastStatus = null;
  let userContinues = 0;
  while (Date.now() < deadline) {
    const task = await taskState(taskId);
    if (!task) throw new Error(`长任务 ${taskId} 不存在`);
    const events = await taskEvents(taskId);
    if (task.status !== lastStatus) {
      lastStatus = task.status;
      console.log(`     resumed status: ${lastStatus}`);
    }
    if (['completed', 'failed', 'cancelled', 'blocked', 'interrupted', 'budget_exhausted'].includes(task.status)) {
      return { task, events };
    }
    if (task.status === 'awaiting_clarification') {
      await ev(`window.agentAPI.answerClarification(${JSON.stringify({
        taskId,
        answer: '无需再问：按当前目标完成修复并真实运行 npm test。'
      })})`, 30_000);
    }
    await approvePlanIfNeeded(taskId, task.status, events, approvedPlans);
    for (const approval of pendingApprovals(events, approvedSteps)) {
      approvedSteps.add(`${approval.stepId}@${String(approval.at)}`);
      try {
        await approveStep(taskId, approval.stepId);
      } catch (error) {
        if (!/已经不在等待确认/.test(String(error))) throw error;
        console.log(`     skipped stale approval ${approval.stepId}`);
      }
    }
    if (task.status === 'awaiting_next_round' || task.status === 'report_pending') {
      await sleep(2_000);
      const current = await taskState(taskId);
      if ((current?.status === task.status) && userContinues < 2) {
        userContinues += 1;
        await ev(`window.agentAPI.continueWithUserInstruction(${JSON.stringify({
          taskId,
          instruction: '继续完成剩余修复：按当前进度只处理尚未修复的源文件；若 src/report.js 仍未修复则用 fs.writeFile（overwrite: true）修复它，随后运行 npm test 并用最新真实结果收尾。'
        })})`, 30_000).catch(() => {});
      }
    }
    await sleep(300);
  }
  throw new Error('长任务在限定时间内没有进入终态');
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

async function cleanupStaleProbeTasks() {
  const tasks = JSON.parse(fs.readFileSync(STORE, 'utf8')).tasks ?? [];
  for (const task of tasks.filter(item =>
    (item.title ?? '').includes(TITLE_LONG) || (item.title ?? '').includes(TITLE_CRASH))) {
    await ev(`window.agentAPI.cancelTask(${JSON.stringify(task.taskId)})`, 20_000).catch(() => {});
    await ev(`window.agentAPI.deleteTask(${JSON.stringify(task.taskId)})`, 20_000).catch(() => {});
  }
}

async function configureSingleModel() {
  originalDefaults = await ev('window.agentAPI.getExecutionDefaults()', 30_000);
  const next = {
    ...originalDefaults,
    executionMode: 'cloud',
    fallbackEnabled: false,
    privacyMode: 'allow-cloud',
    collaborationProfile: 'single-model',
    leadAgentId: CLI_ID,
    selectedWebChannels: [],
    selectedCloudModels: [],
    selectedCliAgents: [CLI_ID],
    debateMode: 'on'
  };
  await ev(`window.agentAPI.setExecutionDefaults(${JSON.stringify(next)})`, 30_000);
  return ev('window.agentAPI.getExecutionDefaults()', 30_000);
}

async function runLongTask() {
  console.log('\n=== 长任务：真实失败 → 修改 → 暂停 → 压缩 → 修复 → 验证 ===');
  const beforeTree = userFiles(LONG_ROOT);
  const initialTest = runTests(LONG_ROOT);
  evidence.fixture.longTask = { root: LONG_ROOT, before: beforeTree, initialTest };
  note('fixture-initial-test-fails', initialTest.exitCode !== 0,
    `exit=${String(initialTest.exitCode)} ${initialTest.stdout.slice(-400)}`);
  assert.notEqual(initialTest.exitCode, 0);

  const submitted = await submitLongTask();
  const taskId = submitted?.taskId ?? '';
  evidence.longTask.taskId = taskId;
  note('long-task-submitted', Boolean(taskId), taskId);
  assert.ok(taskId, '没有返回长任务 taskId');
  note('long-task-policy-qoder',
    submitted?.executionPolicy?.profile === 'single-model'
      && submitted?.executionPolicy?.selectedSourceId === CLI_ID,
    submitted?.executionPolicy ?? null);
  assert.equal(submitted?.executionPolicy?.selectedSourceId, CLI_ID);

  const first = await driveToPause(taskId, beforeTree);
  evidence.longTask.pause = {
    paused: first.paused,
    status: first.status,
    pauseCandidate: first.pauseCandidate,
    partialFiles: first.partialFiles,
    failedTest: first.sawFailedTest ? stepFacts(first.sawFailedTest) : null,
    approvedPlans: first.approvedPlans,
    approvedSteps: first.approvedSteps
  };
  note('long-task-paused-mid-execution', first.paused, first.status);
  assert.equal(first.paused, true, `长任务没有在预期窗口暂停，最终状态 ${first.status}`);
  note('long-task-saw-real-failed-test', Boolean(first.sawFailedTest),
    first.sawFailedTest ? JSON.stringify(stepFacts(first.sawFailedTest)) : null);
  assert.ok(first.sawFailedTest, '任务事件里没有真实失败测试步骤');
  note('long-task-partial-files-before-pause', first.partialFiles.length > 0,
    JSON.stringify(first.partialFiles));
  assert.ok(first.partialFiles.length > 0, '暂停前没有观察到部分文件修改');

  const pauseEvents = await taskEvents(taskId);
  const pauseCheckpoint = [...pauseEvents].reverse().find(event =>
    event.type === 'context.checkpoint.paused' && event.reason === 'pause');
  const pauseAt = pauseCheckpoint?.at ?? Date.now();
  const rowsAtPause = journalRows(taskId);
  evidence.longTask.pause.checkpoint = pauseCheckpoint ? {
    at: pauseCheckpoint.at,
    checkpointId: pauseCheckpoint.checkpointId,
    contextId: pauseCheckpoint.contextId,
    needsReconciliation: pauseCheckpoint.needsReconciliation
  } : null;
  evidence.longTask.pause.journal = rowsAtPause.map(journalIdentity);
  note('long-task-pause-checkpoint', Boolean(pauseCheckpoint?.checkpointId),
    JSON.stringify(evidence.longTask.pause.checkpoint));
  assert.ok(pauseCheckpoint?.checkpointId, '暂停没有留下检查点');
  note('long-task-journal-identity',
    rowsAtPause.length > 0 && rowsAtPause.every(row => row.round_id && row.plan_id && row.call_id),
    `${rowsAtPause.length} 行`);
  assert.ok(rowsAtPause.length > 0);
  await shot('01-long-task-paused.png');

  await ev(`void window.agentAPI.resumeTask(${JSON.stringify(taskId)})`, 60_000);
  const resumedEvent = await waitFor(async () => {
    const events = await taskEvents(taskId);
    return events.find(event => event.type === 'context.event'
      && (event.event === 'context.resume.continued' || event.event === 'context.resume.replanned')) ?? null;
  }, '恢复事件', 120_000);
  evidence.longTask.resume = {
    event: resumedEvent.event,
    context: resumedEvent.context ?? null
  };
  note('long-task-resume-event', Boolean(resumedEvent),
    `${resumedEvent.event} ${JSON.stringify(resumedEvent.context ?? null)}`);

  const terminal = await driveToTerminal(taskId);
  const allEvents = terminal.events;
  const finalTask = terminal.task;
  evidence.longTask.finalTask = {
    status: finalTask?.status ?? null,
    summary: finalTask?.summary ?? null,
    error: finalTask?.error ?? null,
    policy: finalTask?.executionPolicy ?? null,
    members: finalTask?.debateAgentIds ?? [],
    planId: finalTask?.currentPlanId ?? null,
    roundId: finalTask?.currentRoundId ?? null,
    contextId: finalTask?.contextId ?? null,
    checkpointId: finalTask?.checkpointId ?? null
  };
  note('long-task-completed', finalTask?.status === 'completed', finalTask?.status ?? null);
  assert.equal(finalTask?.status, 'completed');

  const finalTest = runTests(LONG_ROOT);
  const afterTree = userFiles(LONG_ROOT);
  const changed = changedFiles(beforeTree, afterTree);
  evidence.fixture.longTask.after = afterTree;
  evidence.fixture.longTask.finalTest = finalTest;
  evidence.fixture.longTask.changed = changed;
  evidence.fixture.longTask.files = readTree(LONG_ROOT);
  note('long-task-final-test-passes', finalTest.exitCode === 0,
    `exit=${String(finalTest.exitCode)} ${finalTest.stdout.slice(-400)}`);
  assert.equal(finalTest.exitCode, 0);
  note('long-task-both-source-files-changed',
    changed.includes('src/cart.js') && changed.includes('src/report.js'),
    JSON.stringify(changed));
  assert.ok(changed.includes('src/cart.js'));
  assert.ok(changed.includes('src/report.js'));
  note('long-task-tests-unchanged',
    afterTree['tests/cart.test.js'] === beforeTree['tests/cart.test.js']
      && afterTree['tests/report.test.js'] === beforeTree['tests/report.test.js'],
    {
      cart: [beforeTree['tests/cart.test.js'], afterTree['tests/cart.test.js']],
      report: [beforeTree['tests/report.test.js'], afterTree['tests/report.test.js']]
    });
  assert.equal(afterTree['tests/cart.test.js'], beforeTree['tests/cart.test.js']);
  assert.equal(afterTree['tests/report.test.js'], beforeTree['tests/report.test.js']);

  const reports = allEvents.filter(event => event.type === 'report.ready' && event.report);
  const finalReportEvent = reports.at(-1) ?? null;
  const finalReport = finalReportEvent?.report ?? null;
  evidence.longTask.report = finalReport ? compactEvent(finalReportEvent) : null;
  note('long-task-final-report-fully-verified',
    finalReport?.verification?.fullyVerified === true,
    JSON.stringify(finalReport?.verification ?? null));
  assert.equal(finalReport?.verification?.fullyVerified, true);

  const conversationModule = await import('../out/shared/task-conversation.js');
  const buildConclusion = conversationModule.buildConclusion
    ?? conversationModule.default?.buildConclusion;
  const buildTaskConversation = conversationModule.buildTaskConversation
    ?? conversationModule.default?.buildTaskConversation;
  assert.equal(typeof buildConclusion, 'function', '无法加载最终结论投影');
  assert.equal(typeof buildTaskConversation, 'function', '无法加载任务对话投影');
  const conclusion = buildConclusion(allEvents, {
    summary: finalTask?.summary,
    status: finalTask?.status,
    error: finalTask?.error
  });
  const conversationCard = buildTaskConversation(allEvents, {
    prompt: finalTask?.userPrompt,
    summary: finalTask?.summary,
    status: finalTask?.status,
    error: finalTask?.error
  }).find(entry => entry.kind === 'conclusion') ?? null;
  const conclusionDeliverables = conclusion?.deliverables ?? [];
  const cardDeliverables = conversationCard?.deliverables ?? [];
  evidence.longTask.conclusion = {
    text: conclusion?.text ?? null,
    deliverables: conclusionDeliverables,
    cardDeliverables,
    facts: conclusion?.facts ?? []
  };
  const hasDeliverable = (items, expected) => items.some(item =>
    item === expected || item.endsWith(`/${expected}`)
  );
  const hasReadOnlyDeliverable = [...conclusionDeliverables, ...cardDeliverables].some(item =>
    /\/(?:tests\/(?:cart|report)\.test\.js|package\.json)$/.test(item)
  );
  note('long-task-deliverables-in-conclusion',
    hasDeliverable(conclusionDeliverables, 'src/cart.js')
      && hasDeliverable(conclusionDeliverables, 'src/report.js')
      && hasDeliverable(cardDeliverables, 'src/cart.js')
      && hasDeliverable(cardDeliverables, 'src/report.js')
      && !hasReadOnlyDeliverable,
    JSON.stringify(evidence.longTask.conclusion));
  assert.ok(hasDeliverable(conclusionDeliverables, 'src/cart.js'));
  assert.ok(hasDeliverable(conclusionDeliverables, 'src/report.js'));
  assert.ok(hasDeliverable(cardDeliverables, 'src/cart.js'));
  assert.ok(hasDeliverable(cardDeliverables, 'src/report.js'));
  assert.equal(hasReadOnlyDeliverable, false, '读取过的测试/配置不得冒充目标物');

  const compactionEvents = allEvents.filter(event => event.type === 'context.event'
    && String(event.event ?? '').startsWith('context.compaction.'));
  const committed = compactionEvents.find(event =>
    event.event === 'context.compaction.committed') ?? null;
  evidence.longTask.compaction = {
    events: compactionEvents.map(compactEvent),
    committed: committed ? compactEvent(committed) : null
  };
  note('long-task-compaction-committed', Boolean(committed),
    committed ? JSON.stringify({
      ...committed.context,
      afterPause: committed.at > pauseAt
    }) : null);
  assert.ok(committed, '暂停恢复后没有真实上下文压缩提交');
  assert.ok(Number(committed.context?.inputTokensAfter) < Number(committed.context?.inputTokensBefore),
    '上下文摘要没有实际缩减');

  const modelCalls = allEvents.filter(event =>
    event.type === 'task.model.call.started' || event.type === 'task.model.call.finished');
  const startedCalls = modelCalls.filter(event => event.type === 'task.model.call.started');
  evidence.longTask.modelCalls = modelCalls.map(compactEvent);
  note('long-task-model-calls-present', startedCalls.length > 0, startedCalls.length);
  assert.ok(startedCalls.length > 0);
  note('long-task-all-model-calls-qoder',
    startedCalls.every(event => event.sourceType === 'cli' && event.participantId === CLI_ID),
    startedCalls.map(event => ({
      purpose: event.purpose,
      sourceType: event.sourceType,
      participantId: event.participantId
    })));
  assert.ok(startedCalls.every(event => event.sourceType === 'cli' && event.participantId === CLI_ID));
  const forbidden = startedCalls.filter(event => FORBIDDEN_PURPOSES.has(event.purpose));
  note('long-task-no-collaboration-or-review-calls', forbidden.length === 0,
    forbidden.map(event => event.purpose));
  const summaryCalls = startedCalls.filter(event => event.purpose === 'context_summary');
  note('long-task-summary-call-accounted', summaryCalls.length >= 1,
    summaryCalls.map(event => ({
      callId: event.callId,
      sourceType: event.sourceType,
      participantId: event.participantId,
      modelId: event.modelId
    })));
  assert.ok(summaryCalls.length >= 1, '上下文摘要调用没有进入模型调用账本');

  const finalReview = [...allEvents].reverse().find(event => event.type === 'review.ready') ?? null;
  evidence.longTask.review = finalReview ? compactEvent(finalReview) : null;
  note('long-task-rule-review-without-model-review',
    finalReview?.backend === 'rules'
      && finalReview?.modelReview?.model === false
      && /单模型/.test(finalReview?.modelReview?.reason ?? ''),
    finalReview ? {
      backend: finalReview.backend,
      modelReview: finalReview.modelReview,
      modelReviewRequired: finalReview.modelReviewRequired
    } : null);
  assert.equal(finalReview?.backend, 'rules');
  assert.equal(finalReview?.modelReview?.model, false);

  const finalDecision = [...allEvents].reverse().find(event => event.type === 'cycle.decision.created') ?? null;
  evidence.longTask.decision = finalDecision ? compactEvent(finalDecision) : null;
  note('long-task-unified-decision-completes',
    finalDecision?.nextAction === 'finish_completed'
      || finalDecision?.decisionType === 'COMPLETE',
    finalDecision ? {
      decisionType: finalDecision.decisionType,
      nextAction: finalDecision.nextAction,
      reason: finalDecision.reason
    } : null);
  assert.ok(finalDecision?.nextAction === 'finish_completed' || finalDecision?.decisionType === 'COMPLETE');

  const budget = await ev(`window.agentAPI.getTaskBudget(${JSON.stringify(taskId)})`, 30_000).catch(() => null);
  evidence.longTask.budget = budget;
  note('long-task-budget-readable', Boolean(budget), JSON.stringify(budget));

  const failedAt = first.sawFailedTest?.at ?? 0;
  const repairWrites = allEvents.filter(event =>
    event.type === 'step.completed'
    && event.at > failedAt
    && ['fs.writeFile', 'fs.edit'].includes(event.tool));
  note('long-task-targeted-repair-after-failure', repairWrites.length > 0,
    repairWrites.map(event => ({ stepId: event.stepId, tool: event.tool, at: event.at })));
  assert.ok(repairWrites.length > 0, '失败测试之后没有观察到定向修复写入');

  evidence.longTask.journal = journalRows(taskId).map(journalIdentity);
  evidence.longTask.events = relevantEvents(allEvents);
  evidence.longTask.deliverables = [
    'README.md',
    'package.json',
    'src/cart.js',
    'src/report.js',
    'tests/cart.test.js',
    'tests/report.test.js'
  ].map(relative => ({
    path: path.join(LONG_ROOT, relative),
    sha256: sha256File(path.join(LONG_ROOT, relative))
  }));
  await shot('02-long-task-completed.png');
}

async function runCrashProbe() {
  console.log('\n=== 独立崩溃窗口：执行中 SIGKILL → interrupted ===');
  const marker = path.join(CRASH_ROOT, 'late-marker.txt');
  const created = await ev(`window.agentAPI.runWorkflow(${JSON.stringify({
    workflow: {
      id: 'sm06-crash-window',
      title: TITLE_CRASH,
      nodes: [{
        id: 'long-shell',
        capabilityId: 'shell.run',
        title: '数秒后写标记，执行中被强杀',
        args: {
          command: `node -e "setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)}, 'late\\n'), 5000)"`,
          timeoutMs: 30_000
        }
      }]
    },
    permissionPreset: 'danger-full-access',
    workspaceRoot: CRASH_ROOT,
    goal: TITLE_CRASH
  })})`, 60_000);
  const taskId = created?.taskId ?? '';
  evidence.crash.taskId = taskId;
  note('crash-probe-created', Boolean(taskId), taskId);
  assert.ok(taskId);

  await waitFor(async () => (await taskEvents(taskId)).find(event =>
    event.type === 'step.started' && event.stepId === 'long-shell') ?? null,
  '崩溃探针 shell 开始', 60_000);
  await killDev('SIGKILL');
  evidence.crash.killedAt = new Date().toISOString();
  evidence.crash.markerAtKill = fs.existsSync(marker);
  note('crash-marker-not-yet-written-at-kill', !fs.existsSync(marker), marker);

  startDev();
  cdp = await connectRenderer();
  const restarted = await waitFor(async () => {
    const task = await taskState(taskId);
    return task ? task : null;
  }, '崩溃任务重启后可读', 60_000);
  note('crash-task-interrupted', restarted.status === 'interrupted', restarted.status);
  assert.equal(restarted.status, 'interrupted');
  const rows = journalRows(taskId);
  evidence.crash.journal = rows.map(journalIdentity);
  note('crash-journal-intent-persisted',
    rows.some(row => row.step_id === 'long-shell' && ['RUNNING', 'FAILED'].includes(row.status)),
    JSON.stringify(evidence.crash.journal));
  const afterRestart = await taskEvents(taskId);
  note('crash-no-auto-resume',
    !afterRestart.some(event => event.type === 'context.event'
      && event.event === 'context.resume.continued'),
    null);
  evidence.crash.lateWriteObserved = await waitFor(
    async () => fs.existsSync(marker) ? true : null,
    '崩溃 shell 迟到写入（若出现）',
    12_000
  ).catch(() => false);
  console.log(`OBS  crash-late-write — ${evidence.crash.lateWriteObserved
    ? `Runtime 被强杀后，独立 shell 进程仍写出了 ${marker}；任务仍为 interrupted`
    : '强杀后没有观察到迟到写入；仍按副作用未知处理'}`);
  note('crash-status-still-interrupted', (await taskState(taskId))?.status === 'interrupted',
    (await taskState(taskId))?.status ?? null);
  assert.equal((await taskState(taskId))?.status, 'interrupted');
  await ev(`window.agentAPI.cancelTask(${JSON.stringify(taskId)})`, 30_000).catch(() => {});
  await ev(`window.agentAPI.deleteTask(${JSON.stringify(taskId)})`, 30_000).catch(() => {});
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(LOG, '');
  prepareLongFixture();
  prepareCrashFixture();
  if (listenersOn(PORT).length > 0) throw new Error(`CDP 端口 ${PORT} 已被占用`);
  const defaults = JSON.parse(fs.readFileSync(DEFAULTS, 'utf8'));
  note('execution-defaults-qoder',
    defaults.leadAgentId === CLI_ID
      && (defaults.selectedCliAgents ?? []).includes(CLI_ID)
      && (defaults.selectedWebChannels ?? []).length === 0,
    JSON.stringify(defaults));
  assert.equal(defaults.leadAgentId, CLI_ID);
  assert.deepEqual(defaults.selectedWebChannels ?? [], []);

  contextConfigExisted = fs.existsSync(CONTEXT_CONFIG);
  contextConfigBefore = contextConfigExisted ? fs.readFileSync(CONTEXT_CONFIG) : null;
  fs.writeFileSync(CONTEXT_CONFIG, `${JSON.stringify({
    enabled: true,
    triggerAfter: 1,
    retainRecent: 1,
    maxToolResultChars: 1600
  }, null, 2)}\n`);

  execFileSync('npm', ['run', 'build:agent'], { cwd: ROOT, stdio: 'inherit' });
  startDev();
  cdp = await connectRenderer();
  note('renderer-ready', true, 'CDP 已连接');
  const qoder = (await ev('window.agentAPI.getCliAgents()', 30_000))
    .find(item => item.id === 'qoder' && item.available);
  note('qoder-available', Boolean(qoder), qoder ?? null);
  assert.ok(qoder, 'Qoder CLI 不可用；按规则不换源');
  const config = await configureSingleModel();
  evidence.defaults = config;
  note('single-model-config-qoder',
    config?.collaborationProfile === 'single-model'
      && config?.leadAgentId === CLI_ID
      && (config?.selectedWebChannels ?? []).length === 0,
    JSON.stringify(config));
  await cleanupStaleProbeTasks();
  evidence.taskIdsBefore = taskIds();

  await runLongTask();
  await runCrashProbe();
  evidence.taskIdsAfter = taskIds();

  const logText = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8') : '';
  const webFallback = /ChatGPT 页面尚未就绪|ChatGPT 未登录|prepare-web-views/.test(logText);
  note('no-web-fallback', !webFallback, webFallback ? 'dev.log 出现网页兜底/网页准备' : '未出现');
  assert.equal(webFallback, false);
}

try {
  await main();
} catch (error) {
  evidence.error = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  console.error(`FAIL ${evidence.error}`);
} finally {
  evidence.finishedAt = new Date().toISOString();
  if (cdp && originalDefaults) {
    try {
      await ev(`window.agentAPI.setExecutionDefaults(${JSON.stringify(originalDefaults)})`, 30_000);
      const restored = await ev('window.agentAPI.getExecutionDefaults()', 30_000);
      note('execution-defaults-restored',
        restored?.collaborationProfile === originalDefaults.collaborationProfile
          && restored?.leadAgentId === originalDefaults.leadAgentId,
        JSON.stringify(restored));
    } catch (error) {
      note('execution-defaults-restored', false, String(error));
    }
  }
  if (cdp) {
    try { cdp.close(); } catch { /* 已断开 */ }
  }
  await killDev('SIGKILL');
  try {
    if (contextConfigExisted && contextConfigBefore) fs.writeFileSync(CONTEXT_CONFIG, contextConfigBefore);
    else fs.rmSync(CONTEXT_CONFIG, { force: true });
    evidence.contextConfigRestored = fs.existsSync(CONTEXT_CONFIG) === contextConfigExisted;
  } catch (error) {
    evidence.contextConfigRestored = false;
    evidence.contextConfigRestoreError = String(error);
  }
  const devLog = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8') : '';
  evidence.devLogHasWebFallback = /ChatGPT 页面尚未就绪|ChatGPT 未登录/.test(devLog);
  fs.writeFileSync(path.join(OUT_DIR, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`);
  const failed = Object.values(evidence.checks).filter(item => !item.ok);
  const lines = [
    '# SM-06 真机联合验收证据',
    '',
    `- 启动方式：${evidence.mode}`,
    '- 数据目录：默认 `~/Library/Application Support/thinkfusion-ai`',
    `- 工作区：\`${LIVE_ROOT}\``,
    `- 任务数：${evidence.taskIdsBefore?.length ?? '?'} → ${evidence.taskIdsAfter?.length ?? '?'}`,
    `- 长任务：\`${evidence.longTask?.taskId ?? '未创建'}\``,
    `- 崩溃探针：\`${evidence.crash?.taskId ?? '未创建'}\``,
    '',
    '## 判定',
    '',
    ...Object.entries(evidence.checks).map(([key, value]) =>
      `- ${key}：${value.ok ? '通过' : '未通过'} — ${value.detail ?? '无'}`),
    '',
    '## 长任务',
    '',
    '```json',
    JSON.stringify({
      pause: evidence.longTask?.pause ?? null,
      resume: evidence.longTask?.resume ?? null,
      finalTask: evidence.longTask?.finalTask ?? null,
      compaction: evidence.longTask?.compaction ?? null,
      review: evidence.longTask?.review ?? null,
      decision: evidence.longTask?.decision ?? null,
      budget: evidence.longTask?.budget ?? null,
      deliverables: evidence.longTask?.deliverables ?? []
    }, null, 2),
    '```',
    '',
    '## 崩溃窗口',
    '',
    '```json',
    JSON.stringify(evidence.crash, null, 2),
    '```',
    '',
    ...(evidence.error ? ['## 错误', '', evidence.error, ''] : [])
  ];
  fs.writeFileSync(path.join(OUT_DIR, 'EVIDENCE.md'), lines.join('\n'));
  process.exitCode = evidence.error || failed.length > 0 ? 1 : 0;
}
