/**
 * V4 目标优先两阶段调用 + P1 模型调用/Token 记账真机验收（默认数据目录，CDP 9333）。
 *
 * 两条短探针：
 * - qoder：设计类任务，走 goal_analysis（用户原话）→ planning → 五段/辩论 → execution review；
 * - cloud：简单只读任务，走 goal_analysis → planning，验证两跳 Provider 真实 token 汇总。
 *
 * 不设置输出上限，不改提示词，不跑 2 小时长任务。脚本读取真实事件/预算/统计页，
 * 只保存判定汇总，不落原始事件或截图；跑完删除探针任务、会话与临时工作区。
 *
 * 先启动：npm run dev:local
 * 再运行：ACCOUNTING_MODE=qoder node scripts/verify-v4-p1-model-accounting-cdp.mjs
 *         ACCOUNTING_MODE=cloud node scripts/verify-v4-p1-model-accounting-cdp.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { connect, sleep } from './lib/cdp.mjs';
import { isLive, projectTaskMembers, taskMemberKey } from '../out/shared/task-stream.js';
import { projectTaskView } from '../out/shared/task-view.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENDPOINT = process.env.CDP_ENDPOINT ?? 'http://127.0.0.1:9333/json';
const MODE = process.env.ACCOUNTING_MODE ?? 'qoder';
const TIMEOUT_MS = Number(process.env.ACCOUNTING_TIMEOUT_MS ?? (MODE === 'qoder' ? 1_800_000 : 360_000));
const OUT_DIR = process.env.ACCOUNTING_OUT_DIR
  ?? path.join(ROOT, '..', 'docs', 'delivery', 'verification', 'evidence', 'v4-goal-first-flow-20261130', MODE);
const WORKSPACE = path.join(os.tmpdir(), `tf-goal-first-${MODE}-${String(Date.now())}`);
const TITLE = `V4 目标优先真机探针（${MODE}）`;

if (!['qoder', 'cloud'].includes(MODE)) throw new Error(`ACCOUNTING_MODE 只支持 qoder/cloud，收到 ${MODE}`);

const evidence = {
  startedAt: new Date().toISOString(),
  mode: MODE,
  endpoint: ENDPOINT,
  timeoutMs: TIMEOUT_MS,
  workspace: WORKSPACE,
  checks: {},
  events: [],
  budget: null,
  task: null,
  ui: null,
  cleanup: null,
  error: null
};
let cdp;
let taskId;
let conversationId;

function summary() {
  return {
    startedAt: evidence.startedAt,
    mode: evidence.mode,
    endpoint: evidence.endpoint,
    timeoutMs: evidence.timeoutMs,
    taskId: evidence.taskId ?? taskId ?? null,
    conversationId: evidence.conversationId ?? conversationId ?? null,
    stopReason: evidence.stopReason ?? null,
    taskStatus: evidence.task?.status ?? null,
    budget: evidence.budget ?? null,
    callDurations: evidence.callDurations ?? null,
    ui: evidence.ui ?? null,
    cleanup: evidence.cleanup ?? null,
    checks: evidence.checks,
    error: evidence.error
  };
}

function note(name, ok, detail) {
  evidence.checks[name] = { ok: Boolean(ok), detail: detail ?? null, at: new Date().toISOString() };
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function ev(expression, timeoutMs = 30_000) {
  return cdp.evaluate(expression, timeoutMs);
}

async function waitFor(read, label, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await read();
    if (last) return last;
    await sleep(1500);
  }
  throw new Error(`等待超时：${label}；最后读数 ${JSON.stringify(last).slice(0, 300)}`);
}

function makeWorkspace() {
  fs.rmSync(WORKSPACE, { recursive: true, force: true });
  fs.mkdirSync(path.join(WORKSPACE, 'src'), { recursive: true });
  fs.mkdirSync(path.join(WORKSPACE, 'test'), { recursive: true });
  fs.writeFileSync(path.join(WORKSPACE, 'package.json'), JSON.stringify({
    name: 'goal-first-fixture', private: true, type: 'module', scripts: { test: 'node --test' }
  }, null, 2) + '\n');
  fs.writeFileSync(path.join(WORKSPACE, 'src', 'str.js'), [
    'export function capitalize(text) {',
    '  return text.charAt(0).toUpperCase() + text.slice(1);',
    '}',
    ''
  ].join('\n'));
  fs.writeFileSync(path.join(WORKSPACE, 'README.md'), '# 记账验收夹具\n');
}

async function selectTaskAndReadBudget() {
  const selected = await waitFor(async () => ev(`(() => {
    const row = [...document.querySelectorAll('.task-item')].find(node =>
      (node.getAttribute('title') ?? '').includes(${JSON.stringify(taskId)}) ||
      (node.querySelector('.task-title')?.textContent ?? '').includes(${JSON.stringify(TITLE)}));
    if (!row) return null;
    row.click();
    return row.getAttribute('title') ?? row.textContent ?? '';
  })()`), '侧栏出现探针任务', 40_000).catch(() => null);
  if (!selected) return { selected: false };
  await sleep(800);
  const tabOpened = await ev(`(() => {
    const scope = document.querySelector('.wb-tabs') ?? document;
    const tab = [...scope.querySelectorAll('button[role="tab"]')].find(node => (node.textContent ?? '').trim() === '统计');
    if (!tab) return false;
    tab.click();
    return true;
  })()`);
  if (!tabOpened) return { selected: true, tabOpened: false };
  await sleep(1200);
  return ev(`(() => {
    const card = [...document.querySelectorAll('.task-stats .card')].find(node =>
      (node.querySelector('h2')?.textContent ?? '').trim() === '预算');
    if (!card) return { selected: true, tabOpened: true, cardFound: false };
    card.scrollIntoView({ block: 'center' });
    return {
      selected: true,
      tabOpened: true,
      cardFound: true,
      text: (card.innerText ?? '').replace(/\\s+/g, ' ').trim(),
      rows: [...card.querySelectorAll('.stats-grid > div')].map(node => (node.innerText ?? '').replace(/\\s+/g, ' ').trim())
    };
  })()`);
}

try {
  makeWorkspace();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const targets = await (await fetch(ENDPOINT)).json();
  const target = targets.find(item => item.type === 'page' && item.url.startsWith('file:')) ?? targets.find(item => item.type === 'page');
  assert.ok(target, '找不到 ThinkFusion 渲染进程');
  cdp = await connect(target);
  assert.equal(await ev(`typeof window.agentAPI?.submitConversation === 'function'`), true, 'agentAPI 未注入');

  const defaults = await ev('window.agentAPI.getExecutionDefaults()');
  const prompt = MODE === 'qoder'
    ? [
        `${TITLE}：为夹具工程设计「格式化导出」能力，本轮只要一份简短设计文档，不要改任何代码。`,
        '已知事实：src/str.js 只有 capitalize 函数；package.json 是 ESM、无 dependencies；仓库没有测试文件。',
        '请对比方案 A（在 src/str.js 内加 toCsv/toMarkdown）与方案 B（新建 src/exporters/ 目录），',
        '给出推荐、理由、风险与实施要点。计划最多 3 步：读取 README、写 docs/design.md、用 fs.stat 核验文档；',
        '不要修改 src，不要运行测试，不要做额外仓库调查。'
      ].join('')
    : `${TITLE}：只读列出这个工作区根目录下的文件名，给出简短执行计划；不要修改任何文件。`;

  let executionConfig;
  if (MODE === 'qoder') {
    executionConfig = {
      ...defaults,
      executionMode: 'cloud',
      leadAgentId: undefined,
      selectedCloudModels: [],
      selectedCliAgents: ['cli:qoder']
    };
  } else {
    const selected = (defaults?.selectedCloudModels ?? []).filter(id => typeof id === 'string' && id);
    assert.ok(selected.length > 0, 'getExecutionDefaults 没有勾选云端模型，无法采 Token 已知样本');
    executionConfig = {
      ...defaults,
      executionMode: 'cloud',
      leadAgentId: selected[0],
      selectedCloudModels: [selected[0]],
      selectedCliAgents: []
    };
  }
  evidence.executionConfig = executionConfig;
  evidence.prompt = prompt;
  const permissionPreset = MODE === 'qoder' ? 'workspace-write' : 'read-only';

  const submitted = await ev(`window.agentAPI.submitConversation(${JSON.stringify({
    text: prompt,
    permissionPreset,
    workspaceRoot: WORKSPACE,
    workspaceMode: 'engineering',
    executionConfig,
    taskKindOverride: 'execution'
  })})`, 60_000);
  taskId = submitted?.taskId;
  conversationId = submitted?.conversationId;
  assert.ok(taskId, `提交失败：${JSON.stringify(submitted).slice(0, 300)}`);
  evidence.taskId = taskId;
  evidence.conversationId = conversationId;
  console.log(`taskId=${taskId} mode=${MODE}`);

  const handled = new Set();
  const approved = new Set();
  const deadline = Date.now() + TIMEOUT_MS;
  let lastEvents = [];
  let lastStatus = '';
  let stopReason = '';
  while (Date.now() < deadline) {
    await sleep(2000);
    lastEvents = await ev(`window.agentAPI.getTaskEvents(${JSON.stringify(taskId)})`, 60_000) ?? [];
    for (const event of lastEvents) {
      if (event.type === 'step.approval' && !handled.has(`step:${event.stepId}`)) {
        handled.add(`step:${event.stepId}`);
        await ev(`window.agentAPI.approveStep(${JSON.stringify({ taskId, stepId: event.stepId, remember: true })}`).catch(() => null);
      }
      if (event.type === 'step.question' && !handled.has(`question:${event.stepId}`)) {
        handled.add(`question:${event.stepId}`);
        await ev(`window.agentAPI.answerStepQuestion(${JSON.stringify({
          taskId, stepId: event.stepId, answer: '按专业判断继续，并把取舍写进设计文档。'
        })}`).catch(() => null);
      }
    }
    const task = await ev(`window.agentAPI.getTask(${JSON.stringify(taskId)})`);
    if (task?.status !== lastStatus) {
      lastStatus = task?.status ?? 'missing';
      console.log(`  status=${lastStatus}`);
    }
    if (task?.status === 'awaiting_clarification' && !handled.has('clarification')) {
      handled.add('clarification');
      await ev(`window.agentAPI.answerClarification(${JSON.stringify({
        taskId, answer: '按夹具工程现状设计，缺的信息自行判断并在文档里说明。'
      })}`).catch(() => null);
    }
    if (MODE === 'qoder' && task?.status === 'awaiting_approval') {
      const plan = [...lastEvents].reverse().find(event => event.type === 'plan.ready' && event.plan?.planId);
      if (plan?.plan?.planId && !approved.has(plan.plan.planId)) {
        const ack = await ev(`(() => {
          const input = ${JSON.stringify({ taskId, roundId: plan.roundId, planId: plan.plan.planId, approved: true })};
          window.agentAPI.approvePlan(input).then(
            () => { window.__p1AccountingApproval = { sent: true, planId: input.planId }; },
            error => { window.__p1AccountingApproval = { sent: false, planId: input.planId, error: String(error) }; }
          );
          return { dispatched: true, planId: input.planId };
        })()`).catch(error => ({ dispatched: false, error: String(error) }));
        if (ack?.dispatched) {
          approved.add(plan.plan.planId);
          console.log(`  approval dispatched plan=${plan.plan.planId}`);
        } else {
          console.log(`  approval dispatch failed ${JSON.stringify(ack)}`);
        }
      }
    }
    if (MODE === 'cloud' && lastEvents.some(event => event.type === 'plan.ready')) {
      stopReason = 'plan.ready';
      break;
    }
    if (MODE === 'qoder' && lastEvents.some(event => event.type === 'review.ready')) {
      stopReason = 'review.ready';
      break;
    }
    if (task && ['completed', 'failed', 'cancelled'].includes(task.status)) {
      stopReason = task.status;
      break;
    }
  }
  if (!stopReason) stopReason = 'timeout';
  if (MODE === 'qoder' && stopReason === 'review.ready') {
    // 审核结论可能立刻触发修复规划。验收只认本次审核链，停掉后续轮并等在途调用
    // 收口，避免把刚刚 started 的新一轮误报成未结算。
    await ev(`window.agentAPI.cancelTask(${JSON.stringify(taskId)})`).catch(() => null);
    await waitFor(async () => {
      const task = await ev(`window.agentAPI.getTask(${JSON.stringify(taskId)})`);
      return task && ['cancelled', 'completed', 'failed'].includes(task.status) ? task.status : null;
    }, '审核后取消并收口在途调用', 60_000).catch(() => null);
    await sleep(1000);
  }

  evidence.events = await ev(`window.agentAPI.getTaskEvents(${JSON.stringify(taskId)})`, 60_000) ?? lastEvents;
  evidence.task = await ev(`window.agentAPI.getTask(${JSON.stringify(taskId)})`);
  evidence.budget = await ev(`window.agentAPI.getTaskBudget(${JSON.stringify(taskId)})`);
  evidence.stopReason = stopReason;
  evidence.ui = await selectTaskAndReadBudget();

  const started = evidence.events.filter(event => event.type === 'task.model.call.started');
  const finished = evidence.events.filter(event => event.type === 'task.model.call.finished');
  const startedIds = [...new Set(started.map(event => event.callId))];
  const finishedIds = [...new Set(finished.map(event => event.callId))];
  const unsettled = startedIds.filter(id => !finishedIds.includes(id));
  const expectedSource = MODE === 'qoder' ? 'cli' : 'cloud';
  const tokenSum = finished.reduce((sum, event) => {
    const usage = event.usage;
    if (typeof usage?.inputTokens === 'number' && typeof usage?.outputTokens === 'number') {
      return sum + usage.inputTokens + usage.outputTokens;
    }
    if (typeof usage?.totalTokens === 'number') return sum + usage.totalTokens;
    return sum;
  }, 0);
  evidence.callDurations = Object.fromEntries(startedIds.map(callId => {
    const start = started.find(event => event.callId === callId);
    const end = finished.find(event => event.callId === callId);
    return [callId, {
      purpose: start?.purpose ?? null,
      durationMs: start && end ? end.at - start.at : null
    }];
  }));

  const goalStarts = started.filter(event => event.purpose === 'goal_analysis');
  const expectedInputHash = createHash('sha256').update(prompt).digest('hex');
  note('goal-input-verbatim', goalStarts.length > 0 && goalStarts.every(event =>
    event.inputChars === prompt.length && event.inputHash === expectedInputHash),
  `chars=${String(prompt.length)} hash=${expectedInputHash} actual=${JSON.stringify(goalStarts.map(event => ({ chars: event.inputChars, hash: event.inputHash })))}`);
  note('goal-response-before-plan', (() => {
    const goal = finished.find(event => event.purpose === 'goal_analysis' && event.status === 'completed');
    const plan = started.find(event => event.purpose === 'planning');
    const answer = evidence.events.find(event => event.type === 'round.answer'
      && event.taskId === taskId && event.purpose === 'goal_analysis');
    const ready = evidence.events.find(event => event.type === 'plan.ready' && event.taskId === taskId);
    return Boolean(goal && plan && answer && ready && goal.at <= answer.at && answer.at <= plan.at && plan.at <= ready.at);
  })(), `calls=${JSON.stringify(evidence.callDurations)}`);
  note('plan-input-carries-goal-response', (() => {
    const roundId = goalStarts[0]?.roundId;
    const goalCall = finished.find(event => event.purpose === 'goal_analysis'
      && event.roundId === roundId && event.status === 'completed');
    const answer = evidence.events.find(event => event.type === 'round.answer'
      && event.taskId === taskId && event.roundId === roundId && event.purpose === 'goal_analysis');
    const planningStarts = started.filter(event => event.purpose === 'planning' && event.roundId === roundId);
    if (!goalCall || !answer) return false;
    const responseHash = createHash('sha256').update(answer.text).digest('hex');
    evidence.planResponseHash = responseHash;
    return answer.modelCallId === goalCall.callId
      && planningStarts.some(event => event.leadResponseHash === responseHash);
  })(), `responseHash=${evidence.planResponseHash ?? 'missing'} answerCall=${evidence.events.find(event => event.type === 'round.answer' && event.purpose === 'goal_analysis')?.modelCallId ?? 'missing'}`);
  note('two-stage-events-tagged', (() => {
    const roundId = goalStarts[0]?.roundId;
    const peers = evidence.events.filter(event => event.type === 'round.peer'
      && event.taskId === taskId && event.roundId === roundId && event.status === 'started');
    const answers = evidence.events.filter(event => event.type === 'round.answer'
      && event.taskId === taskId && event.roundId === roundId);
    return peers.some(event => event.purpose === 'goal_analysis')
      && peers.some(event => event.purpose === 'planning')
      && answers.length === 1 && answers[0].purpose === 'goal_analysis';
  })(), `round=${goalStarts[0]?.roundId ?? 'missing'}`);
  const taskEvents = evidence.events.filter(event => event.taskId === taskId);
  const firstRoundId = goalStarts[0]?.roundId;
  const firstRoundEvents = taskEvents.filter(event =>
    !('roundId' in event) || !event.roundId || event.roundId === firstRoundId);
  const projectedMembers = projectTaskMembers(firstRoundEvents);
  const goalCard = projectedMembers.find(member => member.roundId === firstRoundId && member.purpose === 'goal_analysis');
  const planCard = projectedMembers.find(member => member.roundId === firstRoundId && member.purpose === 'planning');
  const goalAnswer = taskEvents.find(event => event.type === 'round.answer' && event.roundId === firstRoundId && event.purpose === 'goal_analysis');
  note('member-cards-purpose-scoped', Boolean(goalCard && planCard
    && goalCard.status === 'completed' && planCard.status === 'completed'
    && goalCard.text === goalAnswer?.text
    && taskMemberKey(goalCard) !== taskMemberKey(planCard)),
  `cards=${JSON.stringify(projectedMembers.map(member => ({ purpose: member.purpose, status: member.status, chars: member.text.length })))}`);
  note('planning-live-settled', !isLive(projectTaskView(taskEvents).live), '第二跳 finished 后 live 必须收口');

  note('sample-reached-target', stopReason === (MODE === 'qoder' ? 'review.ready' : 'plan.ready'), `stop=${stopReason} status=${evidence.task?.status ?? 'unknown'}`);
  note('logical-calls-paired', startedIds.length > 0 && unsettled.length === 0 && startedIds.length === finishedIds.length,
    `started=${String(startedIds.length)} finished=${String(finishedIds.length)} unsettled=${JSON.stringify(unsettled)}`);
  note('budget-count-matches-events', evidence.budget?.state?.usage?.modelCalls === startedIds.length,
    `budget=${JSON.stringify(evidence.budget?.state?.usage ?? null)} events=${String(startedIds.length)}`);
  note('source-type-truthful', started.length > 0 && started.every(event => event.sourceType === expectedSource),
    `expected=${expectedSource} actual=${JSON.stringify([...new Set(started.map(event => event.sourceType))])}`);
  if (MODE === 'qoder') {
    const completedPurposes = new Set(finished.filter(event => event.status === 'completed').map(event => event.purpose));
    note('goal-planning-and-review-recorded', completedPurposes.has('goal_analysis') && completedPurposes.has('planning') && completedPurposes.has('execution_review'),
      `purposes=${JSON.stringify([...completedPurposes])}`);
    note('cli-token-unknown', evidence.budget?.state?.usage?.tokens === null,
      `tokens=${JSON.stringify(evidence.budget?.state?.usage?.tokens ?? null)}`);
  } else {
    const core = finished.filter(event => event.status === 'completed' && ['goal_analysis', 'planning'].includes(event.purpose));
    note('provider-token-known', core.length === 2 && core.every(event =>
      typeof event.usage?.inputTokens === 'number' && typeof event.usage?.outputTokens === 'number'),
      `usage=${JSON.stringify(core.map(event => ({ purpose: event.purpose, usage: event.usage })))}`);
    note('budget-token-sum-matches', evidence.budget?.state?.usage?.tokens === tokenSum,
      `budget=${JSON.stringify(evidence.budget?.state?.usage?.tokens ?? null)} sum=${String(tokenSum)}`);
  }
  note('stats-card-reads-authoritative-budget', evidence.ui?.cardFound === true
    && evidence.ui.rows.some(row => row.includes('模型调用') && row.includes(String(startedIds.length)))
    && evidence.ui.rows.some(row => row.includes('Token') && (MODE === 'qoder' ? row.includes('未记账') : row.includes(String(tokenSum)))),
    `ui=${JSON.stringify(evidence.ui).slice(0, 700)}`);
} catch (error) {
  evidence.error = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error(evidence.error);
  process.exitCode = 1;
} finally {
  let taskDeleted = taskId ? false : true;
  let conversationDeleted = conversationId ? false : true;
  if (cdp) {
    if (taskId) {
      await ev(`window.agentAPI.cancelTask(${JSON.stringify(taskId)})`).catch(() => null);
      await sleep(500);
      await ev(`window.agentAPI.deleteTask(${JSON.stringify(taskId)})`).catch(() => null);
      taskDeleted = !(await ev(`window.agentAPI.getTask(${JSON.stringify(taskId)})`).catch(() => null));
    }
    if (conversationId) {
      await ev(`window.agentAPI.deleteConversation(${JSON.stringify(conversationId)})`).catch(() => null);
      conversationDeleted = !(await ev(`window.agentAPI.getConversation(${JSON.stringify(conversationId)})`).catch(() => null));
    }
  }
  fs.rmSync(WORKSPACE, { recursive: true, force: true });
  const workspaceDeleted = !fs.existsSync(WORKSPACE);
  evidence.cleanup = { taskDeleted, conversationDeleted, workspaceDeleted };
  note('probe-cleaned', taskDeleted && conversationDeleted && workspaceDeleted,
    `task=${String(taskDeleted)} conversation=${String(conversationDeleted)} workspace=${String(workspaceDeleted)}`);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(summary(), null, 2));
  cdp?.close();
}

const failed = Object.values(evidence.checks).filter(check => !check.ok);
if (!evidence.error && failed.length > 0) {
  console.error(`\n${String(failed.length)} 项真机判定未通过；报告 ${OUT_DIR}`);
  process.exitCode = 1;
} else if (!evidence.error) {
  console.log(`\n真机记账验收通过；报告 ${OUT_DIR}`);
}
