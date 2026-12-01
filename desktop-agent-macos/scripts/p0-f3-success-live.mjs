/**
 * V4 P0-F3 工程成功交付正向链真机验证（补 A02/A03/A08 残留）。
 *
 * run1~run6 已证到「失败→修复→按指引重写」，缺的是链的尾段：真实代码变更落盘、
 * 测试通过、任务走到 completed。本探针把成功率做厚：
 *   - 夹具预置一个红的测试（test/math.test.js 引用尚不存在的 src/math.mjs），
 *     开跑前 `npm test` 必失败——「失败」这一环是夹具事实，不是模型发挥；
 *   - 任务只要求新建 src/math.mjs 让测试变绿，全部写盘落在新文件上，绕开
 *     run6d 现场的 EEXIST/overwrite 能力方差陷阱（ADR 0012 补记第 7 条）；
 *   - 交付事实独立量：开跑前与跑完各在夹具里真跑一遍 `npm test`，并对目录拍
 *     内容快照对差集——红→绿 + 非零 diff 是本探针的成功判据，不抄执行报告。
 *
 * 用法（默认数据目录，AGENTS.md §10.2：不得改 user-data-dir）：
 *   npm run dev:local                       # 先起 App，CDP 9333
 *   node scripts/p0-f3-success-live.mjs
 *   E2E_TIMEOUT_MS=2700000 node scripts/p0-f3-success-live.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connect, sleep } from './lib/cdp.mjs';

const ENDPOINT = process.env.CDP_ENDPOINT ?? 'http://127.0.0.1:9333/json';
const TIMEOUT_MS = Number(process.env.E2E_TIMEOUT_MS ?? 2700000);
const STALL_POLLS = Number(process.env.P0_STALL_POLLS ?? 100);
const READ_TIMEOUT_MS = Number(process.env.P0_READ_TIMEOUT_MS ?? 90000);
const OUT_DIR = process.env.P0_F3_DIR
  ?? path.resolve('../docs/delivery/verification/evidence/v4-p0-flow-20261128/run-f3-success');
const ROOT = process.env.P0_F3_WS ?? path.join(os.tmpdir(), 'tf-v4-p0-f3');

const PROMPT = [
  'test/math.test.js 已经写好，但它引用的 src/math.mjs 还不存在，所以 npm test 现在是红的。',
  '请实现 src/math.mjs，导出 add(a, b) 与 mul(a, b) 两个函数，让 npm test 全部通过。',
  '不要修改 test/math.test.js。完成后运行 npm test，把真实输出贴进结论。'
].join('');

function makeFixture() {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(path.join(ROOT, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ROOT, 'test'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'package.json'), JSON.stringify({
    name: 'p0-f3-fixture', private: true, type: 'module',
    scripts: { test: 'node --test' }
  }, null, 2) + '\n');
  fs.writeFileSync(path.join(ROOT, 'test', 'math.test.js'), [
    `import test from 'node:test';`,
    `import assert from 'node:assert/strict';`,
    `import { add, mul } from '../src/math.mjs';`,
    ``,
    `test('add 两数相加', () => {`,
    `  assert.equal(add(2, 3), 5);`,
    `  assert.equal(add(-1, 1), 0);`,
    `});`,
    ``,
    `test('mul 两数相乘', () => {`,
    `  assert.equal(mul(4, 5), 20);`,
    `  assert.equal(mul(-2, 3), -6);`,
    `});`,
    ``
  ].join('\n'));
  return ROOT;
}

// 交付事实独立量：红/绿都由本进程在夹具里真跑出来，不抄执行报告的验证结论。
function runFixtureTests(ws) {
  const run = spawnSync('npm', ['test'], { cwd: ws, encoding: 'utf8', timeout: 120000 });
  const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  const pass = Number(out.match(/ℹ tests (\d+)/)?.[1] ?? out.match(/\n# tests (\d+)/)?.[1] ?? NaN);
  const failed = Number(out.match(/ℹ fail (\d+)/)?.[1] ?? out.match(/\n# fail (\d+)/)?.[1] ?? NaN);
  return {
    exitCode: run.status,
    signal: run.signal ?? null,
    tests: Number.isFinite(pass) ? pass : null,
    failures: Number.isFinite(failed) ? failed : null,
    tail: out.trim().split('\n').slice(-12).join('\n')
  };
}

function snapshotTree(dir, base = dir, out = new Map()) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) snapshotTree(abs, base, out);
    else if (entry.isFile()) out.set(path.relative(base, abs), fs.readFileSync(abs, 'utf8'));
  }
  return out;
}

function diffTree(before, after) {
  const changed = [];
  const added = [];
  const deleted = [];
  let lineDelta = 0;
  for (const [rel, text] of before) {
    const now = after.get(rel);
    if (now === undefined) { deleted.push(rel); lineDelta -= text.split('\n').length; continue; }
    if (now !== text) {
      changed.push(rel);
      lineDelta += now.split('\n').length - text.split('\n').length;
    }
  }
  for (const rel of after.keys()) if (!before.has(rel)) added.push(rel);
  return {
    filesChanged: changed.length,
    filesAdded: added.length,
    filesDeleted: deleted.length,
    lineDelta,
    changed: [...changed, ...added.map(item => `+${item}`), ...deleted.map(item => `-${item}`)]
  };
}

const FILE_MUTATING_TOOLS = new Set(['fs.writeFile', 'fs.edit', 'fs.remove', 'fs.mkdir', 'fs.rename', 'fs.move']);

function tally(events) {
  const of = type => events.filter(event => event.type === type);
  const debated = of('plan.debated');
  const reviews = of('review.ready');
  const decisions = of('cycle.decision.created');
  const reports = of('report.ready');
  const last = events.at(-1)?.at ?? 0;
  const first = events[0]?.at ?? 0;
  const verification = reports.map(event => event.report?.verification ?? null).filter(Boolean);
  return {
    planRounds: of('plan.ready').length,
    planInvalid: of('plan.invalid').length,
    planInvalidReasons: of('plan.invalid').map(e => String(e.reason ?? e.error ?? '').slice(0, 220)),
    writeStepRounds: of('plan.ready').filter(e =>
      (e.plan?.steps ?? []).some(s => FILE_MUTATING_TOOLS.has(s.tool))).length,
    planTools: of('plan.ready').map(e => (e.plan?.steps ?? []).map(s => s.tool).join(',')),
    peers: [...new Set(of('round.peer').map(e => e.memberId).filter(Boolean))],
    debateEvents: debated.length,
    debatesCompleted: debated.filter(e => e.debate?.status === 'completed').length,
    debatesSkipped: debated.filter(e => e.debate?.status === 'skipped').length,
    debateSkipReasons: debated.filter(e => e.debate?.status !== 'completed').map(e => e.debate?.skippedReason ?? ''),
    reviews: {
      total: reviews.length,
      byBackend: reviews.reduce((acc, e) => {
        acc[e.backend ?? 'unknown'] = (acc[e.backend ?? 'unknown'] ?? 0) + 1;
        return acc;
      }, {}),
      modelCalled: reviews.filter(e => e.modelReview?.model === true).length,
      modelSkipped: reviews.filter(e => e.modelReview?.model === false).length,
      skipReasons: reviews.filter(e => !e.modelReview?.model).map(e => e.reviewSkippedReason ?? e.modelReview?.reason ?? ''),
      issuesRaised: reviews.reduce((sum, e) => sum + (e.issueDetails?.length ?? e.issues?.length ?? 0), 0),
      needsFix: reviews.filter(e => e.needsFix).length
    },
    dispositions: of('review.disposition').map(e => ({
      issueId: e.issueId, disposition: e.disposition, reason: e.reason
    })),
    steps: {
      started: of('step.started').length,
      completed: of('step.completed').length,
      failed: of('step.failed').length,
      reused: of('step.reused').length
    },
    stepFailures: of('step.failed').map(e => String(e.error ?? e.message ?? '').slice(0, 300)),
    cycle: {
      decisions: decisions.length,
      nextActions: decisions.map(e => e.nextAction),
      repairRounds: decisions.filter(e => e.nextAction === 'open_next_round').length,
      noProgress: decisions.filter(e => e.noProgressCause).map(e => e.noProgressCause),
      waitUser: decisions.filter(e => e.nextAction === 'stop_and_wait' || e.requiresUser).length,
      reasons: decisions.map(e => `${e.decisionType}:${e.reason}`),
      budget: decisions.map(e => e.budget ?? null).filter(Boolean).slice(-1)[0] ?? null
    },
    taskCompleted: of('task.completed').length,
    goalFit: of('task.completed').map(e => e.goalFit ?? e.report?.goalFit ?? null).filter(v => v !== null),
    verification: verification.map(v => ({
      verified: v.verified,
      reasons: v.reasons ?? [],
      changedFiles: v.changedFiles,
      changedPaths: v.changedPaths ?? [],
      checks: Object.fromEntries(Object.entries(v.checks ?? {})
        .filter(([, value]) => value && typeof value === 'object')
        .map(([key, value]) => [key, value.status ?? 'n/a']))
    })),
    wallMs: last && first ? last - first : null,
    logs: of('log').filter(e => e.level === 'warn' || e.level === 'error').map(e => e.message).slice(-12)
  };
}

const targets = await (await fetch(ENDPOINT)).json();
const app = targets.find(t => t.type === 'page') ?? targets[0];
if (!app) throw new Error('找不到渲染进程');
const cdp = await connect(app);
const apiReady = await cdp.evaluate(`typeof window.agentAPI?.submitConversation === 'function'`);
assert.equal(apiReady, true, 'agentAPI 未注入');
const defaults = await cdp.evaluate(`window.agentAPI.getExecutionDefaults()`);

let channelFaults = [];
async function readChannel(label, expression, fallback, { retries = 3 } = {}) {
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      return await cdp.evaluate(expression, READ_TIMEOUT_MS);
    } catch (error) {
      console.log(`   通道读数失败(${label}) 第 ${attempt} 次：${String(error?.message ?? error).slice(0, 90)}`);
      await sleep(3000);
    }
  }
  channelFaults.push(label);
  return fallback;
}
const sendOnce = (label, expression) => readChannel(label, expression, null, { retries: 1 });

fs.mkdirSync(OUT_DIR, { recursive: true });
const workspace = makeFixture();
const before = snapshotTree(workspace);
// 夹具基线：npm test 必须先红——这是「失败」一环的夹具事实。
const testsBefore = runFixtureTests(workspace);
assert.notEqual(testsBefore.exitCode, 0, '夹具基线应为红（src/math.mjs 缺失）');

console.log(`=== P0-F3 成功交付正向链 @ ${workspace}`);
console.log(`   夹具基线：npm test 退出码 ${testsBefore.exitCode}（红，${testsBefore.failures ?? '?'} 失败）`);

const run = {
  startedAt: new Date().toISOString(),
  endpoint: ENDPOINT,
  executionDefaults: {
    executionMode: defaults?.executionMode,
    debateMode: defaults?.debateMode ?? null,
    model: defaults?.model ?? defaults?.primaryModel ?? null
  },
  prompt: PROMPT,
  permissionPreset: 'workspace-write',
  workspace,
  fixtureBaseline: { tests: testsBefore },
  countingNote: '成功判据＝终端 completed + 磁盘非零 diff + 探针独立复跑 npm test 由红转绿；不抄执行报告自述。',
  human: {
    planApprovals: [], stepApprovals: [], stepQuestions: [], clarifications: [],
    roundNudges: [], rechecks: [], repairs: []
  }
};
function flushRun() {
  run.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(OUT_DIR, 'f3-record.json'), JSON.stringify(run, null, 2));
}
process.on('exit', flushRun);

const submitted = await readChannel('submitConversation', `window.agentAPI.submitConversation(${JSON.stringify({
  text: PROMPT,
  permissionPreset: 'workspace-write',
  workspaceRoot: workspace,
  workspaceMode: 'engineering',
  executionConfig: defaults,
  taskKindOverride: 'execution'
})})`, null);
const taskId = submitted?.taskId;
assert.ok(taskId, `提交失败（通道故障：${channelFaults.join('、') || '无响应'}）`);
run.taskId = taskId;
console.log(`   taskId=${taskId}`);

const startedAt = Date.now();
const deadline = startedAt + TIMEOUT_MS;
let printed = 0;
let terminal = null;
let stalled = false;
let stallPolls = 0;
let lastEventCount = -1;
let lastStatus = null;
let lastEvents = [];
let pollFault = null;
let taskFaults = 0;
const approved = new Set();
const handled = new Set();
const human = run.human;

while (Date.now() < deadline) {
  await sleep(3000);
  const events = await readChannel('getTaskEvents', `window.agentAPI.getTaskEvents(${JSON.stringify(taskId)})`, lastEvents);
  lastEvents = events;
  for (const event of events.slice(printed)) console.log(`  ${event.type}`);
  printed = events.length;
  for (const event of events) {
    if (event.type === 'step.approval' && !handled.has(`step:${event.stepId}`)) {
      handled.add(`step:${event.stepId}`);
      await sendOnce('approveStep', `window.agentAPI.approveStep(${JSON.stringify({
        taskId, stepId: event.stepId, remember: true
      })})`);
      human.stepApprovals.push({ stepId: event.stepId, tool: event.tool, risk: event.risk });
      console.log(`   放行步骤 ${event.tool} risk=${event.risk}`);
    }
    if (event.type === 'step.question' && !handled.has(`q:${event.stepId}`)) {
      handled.add(`q:${event.stepId}`);
      await sendOnce('answerStepQuestion', `window.agentAPI.answerStepQuestion(${JSON.stringify({
        taskId, stepId: event.stepId, answer: '按你的专业判断继续，把取舍写进结论即可。'
      })})`);
      human.stepQuestions.push({ stepId: event.stepId, question: event.question });
      console.log(`   回答执行中提问 ${String(event.question).slice(0, 40)}`);
    }
  }
  const task = await readChannel('getTask', `window.agentAPI.getTask(${JSON.stringify(taskId)})`, null);
  if (!task) {
    if (++taskFaults >= 5) { pollFault = `getTask 连续 ${taskFaults} 次读不到`; break; }
    continue;
  }
  taskFaults = 0;
  if (task.status === 'awaiting_clarification' && !handled.has('clarify')) {
    handled.add('clarify');
    await sendOnce('answerClarification', `window.agentAPI.answerClarification(${JSON.stringify({
      taskId, answer: '就按夹具现状做，缺的信息你自己判断并在结论里说明。'
    })})`);
    human.clarifications.push(task.question ?? null);
  }
  if (task.status === 'awaiting_approval') {
    const plan = [...events].reverse().find(e => e.type === 'plan.ready' && e.plan?.planId);
    if (plan?.plan?.planId && !approved.has(plan.plan.planId)) {
      approved.add(plan.plan.planId);
      await sendOnce('approvePlan', `window.agentAPI.approvePlan(${JSON.stringify({
        taskId, roundId: plan.roundId, planId: plan.plan.planId, approved: true
      })})`);
      human.planApprovals.push({ planId: plan.plan.planId, roundId: plan.roundId });
    }
  }
  if (task.status === 'awaiting_next_round' && human.roundNudges.length < 3) {
    const pushed = await sendOnce('continueWithUserInstruction', `window.agentAPI.continueWithUserInstruction(${JSON.stringify({
      taskId, instruction: '请按验收条件继续推进，让 npm test 真正变绿；需要人来定的点在结论里写清楚。'
    })})`);
    human.roundNudges.push({ roundNumber: pushed?.roundNumber ?? null, gate: pushed?.gate ?? null });
    console.log(`   换手段开第 ${pushed?.roundNumber ?? '?'} 轮 gate=${pushed?.gate?.ok}`);
  }
  if (task.status === 'report_pending' && human.rechecks.length < 2) {
    const verdict = await sendOnce('recheckVerification', `(async () => { try { return await window.agentAPI.recheckVerification(${JSON.stringify(taskId)}) } catch (e) { return { thrown: String(e) } } })()`);
    human.rechecks.push(verdict ?? null);
    console.log(`   重判定 verified=${verdict?.verified}${verdict?.thrown ? ` thrown=${verdict.thrown.slice(0, 60)}` : ''}`);
    if (verdict && verdict.verified === false && human.repairs.length < 2) {
      const repaired = await sendOnce('resumeRepair', `(async () => { try { await window.agentAPI.resumeRepair(${JSON.stringify(taskId)}); return true } catch (e) { return String(e) } })()`);
      human.repairs.push(repaired);
      console.log(`   继续修复 → ${repaired === true ? '已开轮' : String(repaired).slice(0, 200)}`);
    }
  }
  if (['completed', 'failed', 'cancelled'].includes(task.status)) {
    terminal = task;
    break;
  }
  if (events.length === lastEventCount && task.status === lastStatus) stallPolls += 1;
  else { stallPolls = 0; lastEventCount = events.length }
  lastStatus = task.status;
  if (stallPolls >= STALL_POLLS) { stalled = true; break; }
}

const events = await readChannel('getTaskEvents(final)', `window.agentAPI.getTaskEvents(${JSON.stringify(taskId)})`, lastEvents);
const deliverable = {
  ...diffTree(before, snapshotTree(workspace)),
  testsAfter: runFixtureTests(workspace)
};
const stats = tally(events);
run.terminalStatus = terminal?.status ?? (pollFault ? 'channel-fault' : stalled ? 'stalled' : 'timeout');
run.pollFault = pollFault;
run.channelFaults = [...channelFaults];
run.terminalError = terminal?.error ?? null;
run.finalSummary = terminal?.summary ?? null;
run.wallMs = Date.now() - startedAt;
run.eventCount = events.length;
run.eventTypes = [...new Set(events.map(event => event.type))].sort();
run.tally = stats;
run.deliverable = deliverable;

// F3 成功判据：三条全绿才算「正向链成立」，差一条都要如实标 FAIL。
const verdict = {
  terminalCompleted: run.terminalStatus === 'completed',
  realChangesOnDisk: deliverable.filesAdded + deliverable.filesChanged > 0,
  testsGreenIndependently: deliverable.testsAfter.exitCode === 0,
  fixtureWentRedToGreen: testsBefore.exitCode !== 0 && deliverable.testsAfter.exitCode === 0,
  failureRepairObserved: stats.steps.failed > 0 || stats.planInvalid > 0
    || stats.cycle.repairRounds > 0 || testsBefore.exitCode !== 0
};
run.verdict = verdict;
fs.writeFileSync(path.join(OUT_DIR, 'f3-events.json'), JSON.stringify(events, null, 2));
fs.writeFileSync(path.join(OUT_DIR, 'f3-record.json'), JSON.stringify(run, null, 2));

console.log(`\n-> 终态 ${run.terminalStatus} · ${(run.wallMs / 1000).toFixed(1)}s · 事件 ${events.length}`);
console.log(`   计划 ${stats.planRounds} 轮（无效 ${stats.planInvalid} / 含写盘 ${stats.writeStepRounds}，工具 ${stats.planTools.join(' | ') || '—'}）`);
console.log(`   步骤 起 ${stats.steps.started} / 成 ${stats.steps.completed} / 败 ${stats.steps.failed} · 决策 ${stats.cycle.decisions}（开新轮 ${stats.cycle.repairRounds}）`);
console.log(`   审核 ${stats.reviews.total}（模型 ${stats.reviews.modelCalled} / 跳过 ${stats.reviews.modelSkipped}）· 辩论 完成 ${stats.debatesCompleted}/跳过 ${stats.debatesSkipped}`);
console.log(`   交付事实：增 ${deliverable.filesAdded} / 改 ${deliverable.filesChanged} / 删 ${deliverable.filesDeleted} · 行差 ${deliverable.lineDelta}`);
console.log(`   独立复跑 npm test：退出码 ${deliverable.testsAfter.exitCode}（用例 ${deliverable.testsAfter.tests ?? '?'} 失败 ${deliverable.testsAfter.failures ?? '?'}），开跑前为红（退出码 ${testsBefore.exitCode}）`);
console.log(`   判定：${JSON.stringify(verdict)}`);
const allGreen = verdict.terminalCompleted && verdict.realChangesOnDisk && verdict.testsGreenIndependently;
console.log(`\nP0-F3 ${allGreen ? 'PASS：成功交付正向链成立' : 'FAIL：链未走通，证据已落盘'} -> ${OUT_DIR}`);
cdp.close();
process.exit(allGreen ? 0 : 1);
