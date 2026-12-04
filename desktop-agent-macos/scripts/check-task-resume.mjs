/**
 * 暂停/继续、恢复保护与检查点续跑（LT-P5-02/05 + V4 P1 M2-2）。
 *
 * - 等待态暂停→继续回到原等待状态，不重开一轮；
 * - 检查点 stale 时继续失败，任务留在 interrupted；
 * - 同一任务同时只允许一个恢复流程；
 * - M2-2：检查点 fresh 且副作用账本无未知缺口 → 直达执行（不建新一轮）；
 *   有未知缺口 / 回退开关关闭 → 仍走重规划，两条路都必须留事件。
 *
 * Run with: npm run test:task-resume
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AgentStore } from '../out-test/main/store.js';
import { TaskManager } from '../out-test/main/task-manager.js';
import { AgentOrchestrator, hashPlan } from '../out-test/main/orchestrator.js';
import {
  collectCompletedSteps,
  decideContinuation,
  mergeReusedResults
} from '../out-test/main/context/recovery/continuation.js';
import {
  collectReportedAndInFlightSideEffects,
  reconcileSideEffects
} from '../out-test/main/context/recovery/side-effects.js';
import {
  completedFromJournal,
  normalizeAgentJournalSteps
} from '../out-test/main/context/recovery/agent-journal.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-resume-'));
const workspace = path.join(dir, 'ws');
fs.mkdirSync(workspace, { recursive: true });
const store = new AgentStore(path.join(dir, 'agent-store.json'));
const events = [];
let journalSeq = 0;
// 与主进程同口径：转发给界面的事件同时进 Journal。续跑判定读的是
// `store.listEvents()`（步骤结局、版本链），只留内存数组就测不到真路径。
function emit(event) {
  events.push(event);
  if (event.taskId) {
    store.appendEvent({ ...event, eventId: `ev_${String(++journalSeq)}`, runId: event.taskId });
  }
}
const tasks = new TaskManager(store, emit);

function orchestrator(overrides = {}) {
  return new AgentOrchestrator({
    tasks,
    store,
    adapter: () => ({ cancelWait: () => {} }),
    emit: event => events.push(event),
    dbPath: () => path.join(dir, 'journal.json'),
    ...overrides
  });
}

test('任务记录了模型成员但重建失败时，不得退回网页 adapter', () => {
  const task = tasks.create({
    prompt: '恢复源选择',
    permissionPreset: 'workspace-write',
    debateAgentIds: ['cloud:missing']
  });
  const web = { siteLabel: '网页', cancelWait: () => {} };
  const orch = orchestrator({
    adapter: () => web,
    memberAdapter: () => null
  });
  assert.throws(() => orch.adapterFor(task.taskId), /Planner 不可用|无法重建/);
});
test('等待态暂停后继续：回到原状态，不重开一轮', async () => {
  const task = tasks.create({
    prompt: '等待补充的任务',
    permissionPreset: 'workspace-write',
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'awaiting_clarification');
  const roundsBefore = tasks.listRounds(task.taskId).length;

  const orch = orchestrator();
  await orch.pause(task.taskId);
  assert.equal(tasks.get(task.taskId).status, 'paused');
  assert.equal(tasks.get(task.taskId).resumeStatus, 'awaiting_clarification');

  await orch.resume(task.taskId);
  assert.equal(tasks.get(task.taskId).status, 'awaiting_clarification');
  assert.equal(tasks.listRounds(task.taskId).length, roundsBefore);
});

test('检查点 stale：继续失败，任务保持 interrupted', async () => {
  const task = tasks.create({
    prompt: '中断任务',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'interrupted');
  const orch = orchestrator({
    contextRecovery: async () => ({ status: 'stale', reason: '来源归档 hash 不匹配' })
  });

  await assert.rejects(() => orch.resume(task.taskId), /检查点不可用/);
  assert.equal(tasks.get(task.taskId).status, 'interrupted');
  assert.ok(events.some(event =>
    event.type === 'context.event' &&
    event.event === 'context.compaction.stale' &&
    event.taskId === task.taskId
  ));
});

test('旧执行引擎任务只能查看：继续被明确拒绝，不重放旧计划', async () => {
  const task = tasks.create({
    prompt: '旧引擎任务',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'interrupted');
  const orch = orchestrator();
  await assert.rejects(() => orch.resume(task.taskId), /旧执行引擎.*只能查看/);
  assert.equal(tasks.get(task.taskId).status, 'interrupted', '拒绝恢复不能改变任务状态');
});

test('恢复失败不改原权限：只读任务继续被挡后仍是只读，不自动加权', async () => {
  const task = tasks.create({
    prompt: '只读暂停任务',
    permissionPreset: 'read-only',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'interrupted');
  const orch = orchestrator({
    contextRecovery: async () => ({ status: 'stale', reason: '检查点 hash 不匹配' })
  });
  await assert.rejects(() => orch.resume(task.taskId), /检查点不可用/);
  const after = tasks.get(task.taskId);
  assert.equal(after.permissionPreset, 'read-only', '恢复不得自动提升权限');
  assert.equal(after.status, 'interrupted');
});

test('并发恢复保护：同一任务第二次继续被拒绝', async () => {
  const task = tasks.create({
    prompt: '并发恢复',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'interrupted');

  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const orch = orchestrator({
    contextRecovery: async () => {
      await gate;
      return { status: 'stale', reason: '测试用 stale' };
    }
  });

  const first = orch.resume(task.taskId);
  await assert.rejects(() => orch.resume(task.taskId), /正在执行或恢复中/);
  release();
  await assert.rejects(() => first, /检查点不可用/);
  assert.equal(tasks.get(task.taskId).status, 'interrupted');
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

// 旧 `adapterWithContext` 的两条用例随「整份计划 + ContextManager 注入提示」
// 一起退役。原生会话把历史与真实工具结果直接交给 runToolSession；同源、历史、
// session 连续性的替代覆盖见 check-native-task-production.mjs。

// --- M2-2 检查点续跑 -------------------------------------------------------

const writeStep = () => ({ id: 'step-1', tool: 'fs.writeFile', args: { path: 'note.txt', content: 'hello' }, description: '写 note.txt' });
const testStep = () => ({ id: 'step-2', tool: 'test.run', args: { command: 'npm test' }, description: '跑测试' });
const shellStep = () => ({ id: 'step-3', tool: 'shell.run', args: { command: 'echo hi' }, description: '没有路径可核对的写' });

/** 走到「已批准计划被中断」这个真机形态：有轮次、有 approved 计划、状态 interrupted。 */
function interruptedWithPlan(name, steps, overrides = {}) {
  const task = tasks.create({ prompt: name, permissionPreset: 'workspace-write', workspaceRoot: workspace });
  tasks.transition(task.taskId, 'planning');
  const round = tasks.createRound({ taskId: task.taskId, inputType: 'user_prompt', requestText: '' });
  const plan = {
    protocol: 'desktop-agent/v1', type: 'plan', taskId: task.taskId, roundId: round.roundId,
    planId: `plan-${round.roundId}`, title: '写文件并验证', description: '两步', kind: 'implementation',
    steps, completion: { condition: '文件存在且测试通过' }
  };
  store.insertPlan({
    planId: plan.planId, taskId: task.taskId, roundId: round.roundId, plan,
    contentHash: hashPlan(plan), approvalStatus: overrides.approvalStatus ?? 'approved',
    createdAt: overrides.createdAt ?? Date.now()
  });
  tasks.patch(task.taskId, { currentPlanId: plan.planId });
  tasks.transition(task.taskId, 'plan_ready');
  tasks.transition(task.taskId, 'awaiting_approval');
  tasks.transition(task.taskId, 'interrupted');
  return { taskId: task.taskId, roundId: round.roundId, stored: store.getPlan(plan.planId) };
}

function journalStep(event) {
  store.appendEvent({ ...event, eventId: `jc_${String(++journalSeq)}`, runId: event.taskId, at: event.at ?? Date.now() });
}

/** 上轮真跑完的一步：`step.started` 带 args，`step.completed` 带结果——没有执行报告。 */
function journalCompletedStep(input) {
  const at = Date.now();
  journalStep({
    type: 'step.started', taskId: input.taskId, roundId: input.roundId,
    stepId: input.stepId, tool: input.tool, args: input.args, at: at - 30
  });
  journalStep({
    type: 'step.completed', taskId: input.taskId, roundId: input.roundId,
    stepId: input.stepId, tool: input.tool, result: input.result, durationMs: 12, at
  });
  return at;
}

function journalStartedStep(input) {
  journalStep({
    type: 'step.started', taskId: input.taskId, roundId: input.roundId,
    stepId: input.stepId, tool: input.tool, args: input.args, at: Date.now()
  });
}

/** 按主进程口径算账本：报告 + 在途事件 → 路径核对。测试不手抄缺口。 */
async function realLedger(taskId) {
  const entries = collectReportedAndInFlightSideEffects({
    reports: store.allReportsFor(taskId),
    events: store.listEvents(taskId)
  });
  return reconcileSideEffects(entries, { workspaceRoot: workspace });
}

function recoveredRecovery(ledger, journal) {
  return {
    status: 'recovered', pointerSource: 'task-fields', checkpointId: 'cp-1', contextId: 'ctx-1',
    ledger, ...(journal ? { journal } : {}), summary: { constraints: [], openIssues: [], evidence: [] }
  };
}

// 旧 AgentPlan 的“直达续跑/重规划”用例已退役。新引擎恢复只沿用同一来源的
// 原生调用与结果历史；覆盖见 check-native-task-production.mjs。

test('F03 结果已落库：Runtime journal COMPLETED 没有主事件/报告，续跑仍复用', () => {
  const scenario = interruptedWithPlan('F03 journal 结果', [writeStep(), testStep()]);
  const journalSteps = normalizeAgentJournalSteps([{
    id: `${scenario.taskId}:step-1:u1`, task_id: scenario.taskId, step_id: 'step-1',
    round_id: scenario.roundId, plan_id: scenario.stored.planId,
    tool: 'fs.writeFile', args_json: JSON.stringify({ path: 'f03.txt', content: 'abc' }),
    status: 'COMPLETED', verified: true,
    result_json: JSON.stringify({ path: 'f03.txt', bytes: 3 }),
    started_at: Date.now() - 10, finished_at: Date.now()
  }]);
  const ledger = { entries: [], applied: 0, missing: 0, needsReconciliation: 0, checkedAt: 1 };
  const completed = completedFromJournal(journalSteps, ledger);
  assert.deepEqual(completed.map(item => item.stepId), ['step-1']);

  const verdict = decideContinuation({
    taskId: scenario.taskId,
    recovery: recoveredRecovery(ledger, { steps: journalSteps, completed }),
    enabled: true,
    plan: scenario.stored,
    planHashMatches: hashPlan(scenario.stored.plan) === scenario.stored.contentHash,
    reports: [],
    events: [],
    gateBlocks: false,
    requiresReplan: false
  });
  assert.equal(verdict.mode, 'continue');
  assert.deepEqual(verdict.reusedStepIds, ['step-1'], '结果已落库的步骤不能重放');
  assert.deepEqual(verdict.pendingStepIds, ['step-2']);
  assert.deepEqual(verdict.journalCompletedStepIds, ['step-1']);
  assert.equal(verdict.completed.get(`${scenario.roundId}:step-1`).source, 'journal');
});

test('F02 工具已执行但结果未落库：内容 hash 与意图一致 → 按完成复用', async () => {
  const scenario = interruptedWithPlan('F02 journal 内容一致', [writeStep(), testStep()]);
  fs.writeFileSync(path.join(workspace, 'f02-match.txt'), 'hello', 'utf8');
  const journalSteps = normalizeAgentJournalSteps([{
    id: `${scenario.taskId}:step-1:u2`, task_id: scenario.taskId, step_id: 'step-1',
    round_id: scenario.roundId, plan_id: scenario.stored.planId,
    tool: 'fs.writeFile',
    args_json: JSON.stringify({ path: 'f02-match.txt', content: 'hello' }),
    status: 'RUNNING', started_at: Date.now()
  }]);
  const ledger = await reconcileSideEffects(
    collectReportedAndInFlightSideEffects({ reports: [], events: [], journalSteps }),
    { workspaceRoot: workspace }
  );
  assert.equal(ledger.entries[0].status, 'applied');
  assert.equal(ledger.entries[0].contentChecked, true);

  const completed = completedFromJournal(journalSteps, ledger);
  assert.deepEqual(completed.map(item => item.stepId), ['step-1']);
  assert.equal(completed[0].result.verified, true);

  const verdict = decideContinuation({
    taskId: scenario.taskId,
    recovery: recoveredRecovery(ledger, { steps: journalSteps, completed }),
    enabled: true,
    plan: scenario.stored,
    planHashMatches: hashPlan(scenario.stored.plan) === scenario.stored.contentHash,
    reports: [],
    events: [],
    gateBlocks: false,
    requiresReplan: false
  });
  assert.equal(verdict.mode, 'continue');
  assert.deepEqual(verdict.reusedStepIds, ['step-1']);
  assert.deepEqual(verdict.pendingStepIds, ['step-2']);
});

test('F02 内容不一致：路径存在也不能算完成，挡住自动续跑', async () => {
  const scenario = interruptedWithPlan('F02 journal 内容不一致', [writeStep(), testStep()]);
  fs.writeFileSync(path.join(workspace, 'f02-tampered.txt'), 'tampered', 'utf8');
  const journalSteps = normalizeAgentJournalSteps([{
    id: `${scenario.taskId}:step-1:u3`, task_id: scenario.taskId, step_id: 'step-1',
    round_id: scenario.roundId, plan_id: scenario.stored.planId,
    tool: 'fs.writeFile',
    args_json: JSON.stringify({ path: 'f02-tampered.txt', content: 'hello' }),
    status: 'RUNNING', started_at: Date.now()
  }]);
  const ledger = await reconcileSideEffects(
    collectReportedAndInFlightSideEffects({ reports: [], events: [], journalSteps }),
    { workspaceRoot: workspace }
  );
  assert.equal(ledger.entries[0].status, 'needs_reconciliation');
  assert.notEqual(ledger.entries[0].contentChecked, true);
  assert.deepEqual(completedFromJournal(journalSteps, ledger), []);

  const verdict = decideContinuation({
    taskId: scenario.taskId,
    recovery: recoveredRecovery(ledger, { steps: journalSteps, completed: [] }),
    enabled: true,
    plan: scenario.stored,
    planHashMatches: hashPlan(scenario.stored.plan) === scenario.stored.contentHash,
    reports: [],
    events: [],
    gateBlocks: false,
    requiresReplan: false
  });
  assert.equal(verdict.mode, 'replan');
  assert.match(verdict.reasons.join('；'), /结局未核对/);
});

test('F01 派发前意图已落库、文件不存在：可安全重试，不挡住续跑', async () => {
  const scenario = interruptedWithPlan('F01 journal 未派发', [writeStep(), testStep()]);
  const journalSteps = normalizeAgentJournalSteps([{
    id: `${scenario.taskId}:step-1:u4`, task_id: scenario.taskId, step_id: 'step-1',
    round_id: scenario.roundId, plan_id: scenario.stored.planId,
    tool: 'fs.writeFile',
    args_json: JSON.stringify({ path: 'f01-missing.txt', content: 'hello' }),
    status: 'RUNNING', started_at: Date.now()
  }]);
  const ledger = await reconcileSideEffects(
    collectReportedAndInFlightSideEffects({ reports: [], events: [], journalSteps }),
    { workspaceRoot: workspace }
  );
  assert.equal(ledger.entries[0].status, 'missing');
  assert.equal(ledger.entries[0].retrySafe, true);

  const verdict = decideContinuation({
    taskId: scenario.taskId,
    recovery: recoveredRecovery(ledger, { steps: journalSteps, completed: [] }),
    enabled: true,
    plan: scenario.stored,
    planHashMatches: hashPlan(scenario.stored.plan) === scenario.stored.contentHash,
    reports: [],
    events: [],
    gateBlocks: false,
    requiresReplan: false
  });
  assert.equal(verdict.mode, 'continue', '未派发的意图可以重试，不应该被 missing 挡住');
  assert.deepEqual(verdict.reusedStepIds, []);
  assert.deepEqual(verdict.pendingStepIds, ['step-1', 'step-2']);
  assert.deepEqual(verdict.journalRetrySafeStepIds, ['step-1']);
});

test('暂停报告后到：本轮没跑过的 skipped 步骤不算副作用缺口', async () => {
  fs.writeFileSync(path.join(workspace, 'note.txt'), 'hello', 'utf8');
  const later = { id: 'step-2', tool: 'fs.writeFile', args: { path: 'later.txt', content: 'x' }, description: '还没轮到就停了' };
  const scenario = interruptedWithPlan('取消报告里的 skipped', [writeStep(), later]);
  // Runtime 收到停止请求后的收场报告：没轮到的步骤带**原参数**记成 skipped
  // （见 src/agent/index.ts 主循环）。按写操作核对会把这份「计划」当成已改过的文件，
  // 判成 missing，于是暂停后再也续不上——真机 M2-2 就是死在这里。
  store.insertReport({
    protocol: 'desktop-agent/v1', type: 'execution_report', taskId: scenario.taskId,
    roundId: scenario.roundId, planId: scenario.stored.planId, status: 'cancelled',
    nextAction: 'stop', errors: [], createdAt: Date.now(),
    results: [
      { stepId: 'step-1', tool: 'fs.writeFile', status: 'completed', verified: true, durationMs: 5, args: { path: 'note.txt', content: 'hello' }, result: { path: 'note.txt', bytes: 5 } },
      { stepId: 'step-2', tool: 'fs.writeFile', status: 'skipped', verified: false, durationMs: 0, error: '任务已取消', args: later.args }
    ]
  });

  const ledger = await realLedger(scenario.taskId);
  assert.equal(ledger.entries.some(item => item.stepId === 'step-2'), false, '这一步没动过手，不该进账本');
  assert.deepEqual(ledger.entries.map(item => item.stepId), ['step-1']);
  assert.equal(ledger.missing, 0);
  assert.equal(ledger.applied, 1);
});

test('复用步骤照旧算副作用：reusedFrom 的 skipped 路径消失要报 missing', async () => {
  const scenario = interruptedWithPlan('复用步的旧路径没了', [writeStep()]);
  store.insertReport({
    protocol: 'desktop-agent/v1', type: 'execution_report', taskId: scenario.taskId,
    roundId: scenario.roundId, planId: scenario.stored.planId, status: 'completed',
    nextAction: 'complete', errors: [], createdAt: Date.now(),
    results: [{
      stepId: 'step-1', tool: 'fs.writeFile', status: 'skipped', verified: false, durationMs: 0,
      args: { path: 'gone-after-reuse.txt' }, reusedFrom: { checkpointId: 'cp-1', executedAt: 1 }
    }]
  });

  const ledger = await realLedger(scenario.taskId);
  assert.equal(ledger.entries.length, 1, '带 reusedFrom 的 skipped 是上一轮真写过的路径，必须留在账本里');
  assert.equal(ledger.missing, 1);
});

test('判定函数：理由逐条列全，缺指针/未批准/hash 不符同时出现', () => {
  const scenario = interruptedWithPlan('多条拦路理由', [writeStep()]);
  const ledger = { entries: [], applied: 0, missing: 0, needsReconciliation: 0, checkedAt: Date.now() };
  const verdict = decideContinuation({
    taskId: scenario.taskId,
    recovery: { status: 'recovered', ledger },
    enabled: true,
    plan: { ...scenario.stored, approvalStatus: 'pending' },
    planHashMatches: false,
    reports: [],
    events: [],
    gateBlocks: true,
    requiresReplan: true
  });
  assert.equal(verdict.mode, 'replan');
  assert.ok(verdict.reasons.some(line => line.includes('未批准')));
  assert.ok(verdict.reasons.some(line => line.includes('hash 不一致')));
  assert.ok(verdict.reasons.some(line => line.includes('门禁未确认')));
  assert.ok(verdict.reasons.some(line => line.includes('版本链')));
  assert.equal(verdict.reasons.length, 4, '要一次列全部理由，界面才答得出「为什么没给我续跑」');
});

test('判定函数：无指针判 none、缺文件判 missing，都不放行续跑', () => {
  const scenario = interruptedWithPlan('无指针与缺文件', [writeStep()]);
  const noPointer = decideContinuation({
    taskId: scenario.taskId, recovery: null, enabled: true, plan: scenario.stored,
    planHashMatches: true, reports: [], events: [], gateBlocks: false, requiresReplan: false
  });
  assert.equal(noPointer.mode, 'replan');
  assert.match(noPointer.reasons[0], /未注入上下文恢复能力/);

  const staleLedger = {
    entries: [{ stepId: 'step-1', roundId: scenario.roundId, tool: 'fs.writeFile', paths: ['gone.txt'], status: 'missing', detail: '' }],
    applied: 0, missing: 1, needsReconciliation: 0, checkedAt: Date.now()
  };
  const fileGone = decideContinuation({
    taskId: scenario.taskId, recovery: recoveredRecovery(staleLedger), enabled: true,
    plan: scenario.stored, planHashMatches: true, reports: [], events: [], gateBlocks: false, requiresReplan: false
  });
  assert.equal(fileGone.mode, 'replan');
  assert.match(fileGone.reasons[0], /已不存在/);
});

test('判定函数：步骤全部跑完时不续跑，转重规划做校验收尾', () => {
  const scenario = interruptedWithPlan('都跑完了', [writeStep()]);
  journalCompletedStep({
    taskId: scenario.taskId, roundId: scenario.roundId, stepId: 'step-1',
    tool: 'fs.writeFile', args: { path: 'note.txt', content: 'hello' },
    result: { path: 'note.txt', bytes: 5 }
  });
  const ledger = {
    entries: [{ stepId: 'step-1', roundId: scenario.roundId, tool: 'fs.writeFile', paths: ['note.txt'], status: 'applied', detail: '' }],
    applied: 1, missing: 0, needsReconciliation: 0, checkedAt: Date.now()
  };
  const verdict = decideContinuation({
    taskId: scenario.taskId, recovery: recoveredRecovery(ledger), enabled: true,
    plan: scenario.stored, planHashMatches: true, reports: [],
    events: store.listEvents(scenario.taskId), gateBlocks: false, requiresReplan: false
  });
  assert.equal(verdict.mode, 'replan');
  assert.match(verdict.reasons[0], /都已执行完/);
});

test('步骤结局认定：只看同一轮的 started+completed，同名步骤不跨轮误认', () => {
  const scenario = interruptedWithPlan('跨轮同名步骤', [writeStep()]);
  // 上一轮跑过 step-1（计划已换到当前轮），本轮没跑——不能当成本轮已完成。
  journalCompletedStep({
    taskId: scenario.taskId, roundId: 'round-old', stepId: 'step-1',
    tool: 'fs.writeFile', args: { path: 'note.txt', content: 'hello' }, result: { path: 'note.txt', bytes: 5 }
  });
  const byEvents = collectCompletedSteps({
    plan: scenario.stored, reports: [], events: store.listEvents(scenario.taskId)
  });
  assert.equal(byEvents.size, 0);

  // started 之后没有 completed/failed：结局未知，同样不算完成。
  journalStep({
    type: 'step.started', taskId: scenario.taskId, roundId: scenario.roundId,
    stepId: 'step-1', tool: 'fs.writeFile', args: { path: 'note.txt' }
  });
  assert.equal(collectCompletedSteps({
    plan: scenario.stored, reports: [], events: store.listEvents(scenario.taskId)
  }).size, 0);

  // 完成事件之后又失败：不能只取 completed 那一条。
  journalStep({
    type: 'step.completed', taskId: scenario.taskId, roundId: scenario.roundId,
    stepId: 'step-1', tool: 'fs.writeFile', result: { path: 'note.txt', bytes: 5 }, durationMs: 3
  });
  journalStep({
    type: 'step.failed', taskId: scenario.taskId, roundId: scenario.roundId,
    stepId: 'step-1', tool: 'fs.writeFile', error: '写坏了'
  });
  assert.equal(collectCompletedSteps({
    plan: scenario.stored, reports: [], events: store.listEvents(scenario.taskId)
  }).size, 0);
});

test('收尾还原：没有证据的复用条目保留 skipped，缺口不能被判成已完成', () => {
  const report = {
    protocol: 'desktop-agent/v1', type: 'execution_report', taskId: 't1', roundId: 'r1', planId: 'p1',
    status: 'completed', nextAction: 'complete', errors: [], createdAt: Date.now(),
    results: [{ stepId: 'step-1', tool: 'fs.writeFile', status: 'skipped', verified: false, durationMs: 0, reusedFrom: { checkpointId: 'cp-1', executedAt: 1 } }]
  };
  const merged = mergeReusedResults(report, new Map());
  assert.equal(merged.results[0].status, 'skipped');
  assert.equal(mergeReusedResults(report, null).results[0].status, 'skipped');
});

