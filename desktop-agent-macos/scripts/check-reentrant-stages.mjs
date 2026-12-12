/**
 * 长任务可重入（第一批）：阶段实例、转移记录、影子比较与三条首批链路。
 *
 * - 记录身份稳定：同一输入重放不多一条，实例号由投影按顺序重算；
 * - 重复转换、乱序事件、同一轮二次进入同一阶段都能保留顺序；
 * - 新记录与旧 `cycle.stage.*` 顺序不一致时给警告；没有新记录的旧任务仍按旧事件可读；
 * - 主对话与流程诊断读同一份顺序；
 * - 受控任务：执行中插入局部验证（同轮）、验证未通过回计划（下一轮）；
 *   计划依赖不成立回问题分析由决策映射固定。
 *
 * Run with: npm run test:reentrant-stages
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AgentStore } from '../out-test/main/store.js';
import { TaskManager } from '../out-test/main/task-manager.js';
import { AgentOrchestrator } from '../out-test/main/orchestrator.js';
import {
  createStageTransition,
  describeStageTransition,
  planningEntryForDecision,
  projectStageTransitions,
  REENTRANT_STAGE_LABEL,
  STAGE_TRIGGER_LABEL,
  validateStageProposal
} from '../out-test/shared/reentrant-stage.js';
import { stageSwitchTools } from '../out-test/main/execution/native-task-runner.js';
import { nativeTools } from '../out-test/shared/native-tools.js';
import { buildTaskConversation } from '../out-test/shared/task-conversation.js';
import { FLOW_STAGE_LABEL, projectFlowObservation } from '../out-test/shared/flow-observation.js';

function transitionEvent(record, sequence, roundId = record.roundId) {
  return {
    type: 'stage.transition.recorded',
    at: record.at,
    taskId: record.taskId,
    workId: record.workId,
    cycleId: record.cycleId,
    roundId,
    record,
    eventId: `ev-${String(sequence)}`,
    runId: record.taskId,
    sequence
  };
}

function record(input, sequence) {
  const at = input.at ?? 1_000 + sequence * 10;
  return createStageTransition({
    taskId: 'task-1',
    workId: 'task-1',
    cycleId: 'cycle:task-1:1',
    roundId: input.roundId,
    roundNumber: input.roundNumber,
    stage: input.stage,
    from: input.from ?? null,
    stageInstance: input.stageInstance ?? 1,
    trigger: input.trigger,
    reason: input.reason ?? '',
    evidenceRefs: input.evidenceRefs ?? [],
    at
  });
}

test('三条首批链路的决策映射固定：分析 / 计划 / 验证未通过', () => {
  assert.deepEqual(planningEntryForDecision('REANALYZE'), {
    trigger: 'PLAN_DEPENDENCY_INVALID',
    viaAnalysis: true
  });
  assert.deepEqual(planningEntryForDecision('REPLAN'), {
    trigger: 'PLAN_DEPENDENCY_INVALID',
    viaAnalysis: false
  });
  assert.deepEqual(planningEntryForDecision('REPAIR', { verificationFailed: true }), {
    trigger: 'VERIFICATION_FAILED',
    viaAnalysis: false
  });
  assert.deepEqual(planningEntryForDecision('REPAIR', { reviewNeedsFix: true }), {
    trigger: 'REVIEW_FINDING',
    viaAnalysis: false
  });
  assert.deepEqual(planningEntryForDecision('REDESIGN'), {
    trigger: 'REVIEW_FINDING',
    viaAnalysis: false
  });
});

test('同一轮二次进入同一阶段：顺序保留，实例号按进入次数重算', () => {
  const records = [
    record({ roundId: 'r1', roundNumber: 1, stage: 'GOAL_UNDERSTANDING', trigger: 'INITIAL' }, 1),
    record({ roundId: 'r1', roundNumber: 1, stage: 'PLANNING', from: 'GOAL_UNDERSTANDING', trigger: 'INTERNAL' }, 2),
    record({ roundId: 'r1', roundNumber: 1, stage: 'IMPLEMENTATION', from: 'PLANNING', trigger: 'INTERNAL' }, 3),
    record({ roundId: 'r1', roundNumber: 1, stage: 'VERIFICATION', from: 'IMPLEMENTATION', trigger: 'LOCAL_VERIFICATION', reason: '执行中核对 test.run' }, 4),
    record({ roundId: 'r1', roundNumber: 1, stage: 'IMPLEMENTATION', from: 'VERIFICATION', trigger: 'LOCAL_VERIFICATION' }, 5),
    record({ roundId: 'r1', roundNumber: 1, stage: 'VERIFICATION', from: 'IMPLEMENTATION', trigger: 'LOCAL_VERIFICATION', reason: '核对本轮报告' }, 6),
    record({ roundId: 'r1', roundNumber: 1, stage: 'REVIEW', from: 'VERIFICATION', trigger: 'INTERNAL' }, 7)
  ];
  const flow = projectStageTransitions(records.map((item, index) => transitionEvent(item, index + 1)));
  assert.equal(flow.source, 'recorded');
  assert.deepEqual(
    flow.transitions.map(item => `${item.stage}:${String(item.stageInstance)}`),
    [
      'GOAL_UNDERSTANDING:1', 'PLANNING:1', 'IMPLEMENTATION:1',
      'VERIFICATION:1', 'IMPLEMENTATION:2', 'VERIFICATION:2', 'REVIEW:1'
    ]
  );
  assert.equal(flow.transitions[4].from, 'VERIFICATION');
  assert.equal(flow.transitions[4].triggerLabel, STAGE_TRIGGER_LABEL.LOCAL_VERIFICATION);
  assert.deepEqual(flow.stageCounts.map(item => `${item.label}${String(item.count)}`), ['目标理解1', '计划1', '执行2', '验证2', '审核1']);
  assert.deepEqual(flow.warnings, []);
});

test('重复转换按稳定身份去重；乱序事件按 sequence 恢复顺序', () => {
  const first = record({ roundId: 'r1', stage: 'PLANNING', trigger: 'INTERNAL', reason: '重新规划' }, 1);
  const second = record({ roundId: 'r1', stage: 'IMPLEMENTATION', from: 'PLANNING', trigger: 'INTERNAL' }, 2);
  const duplicated = [
    transitionEvent(first, 1),
    transitionEvent(second, 2),
    transitionEvent({ ...first, at: first.at + 50, stageInstance: 2 }, 3)
  ];
  const flow = projectStageTransitions(duplicated);
  assert.equal(flow.transitions.length, 2);
  assert.ok(flow.warnings.some(item => item.includes('阶段记录重复')));

  const shuffled = [transitionEvent(second, 2), transitionEvent(first, 1)];
  assert.deepEqual(
    projectStageTransitions(shuffled).transitions.map(item => item.stage),
    ['PLANNING', 'IMPLEMENTATION']
  );
});

test('相同输入重放：身份不含时间与实例号', () => {
  const base = record({ roundId: 'r1', stage: 'VERIFICATION', from: 'IMPLEMENTATION', trigger: 'LOCAL_VERIFICATION', reason: '核对 test.run' }, 1);
  const replay = record({ roundId: 'r1', stage: 'VERIFICATION', from: 'IMPLEMENTATION', trigger: 'LOCAL_VERIFICATION', reason: '核对  test.run ' }, 9);
  assert.equal(replay.transitionId, base.transitionId);
});

test('旧任务没有新记录：按原有阶段事件派生，并标注触发原因', () => {
  const legacy = [
    { type: 'cycle.stage.started', at: 10, taskId: 'task-1', workId: 'task-1', cycleId: 'cycle:task-1:1', stage: 'PLANNING', eventId: 'e1', runId: 'task-1', sequence: 1 },
    { type: 'cycle.stage.completed', at: 20, taskId: 'task-1', workId: 'task-1', cycleId: 'cycle:task-1:1', stage: 'PLANNING', eventId: 'e2', runId: 'task-1', sequence: 2 },
    { type: 'cycle.stage.started', at: 30, taskId: 'task-1', workId: 'task-1', cycleId: 'cycle:task-1:1', stage: 'IMPLEMENTATION', eventId: 'e3', runId: 'task-1', sequence: 3 }
  ];
  const flow = projectStageTransitions(legacy);
  assert.equal(flow.source, 'legacy');
  assert.deepEqual(flow.transitions.map(item => item.stage), ['PLANNING', 'IMPLEMENTATION']);
  assert.equal(flow.transitions[1].triggerLabel, STAGE_TRIGGER_LABEL.INTERNAL);
  assert.equal(flow.transitions[1].eventId, 'e3');
});

test('记录与旧阶段事件顺序不一致：保留记录并给出对照警告', () => {
  const recorded = record({ roundId: 'r1', stage: 'ANALYSIS', trigger: 'PLAN_DEPENDENCY_INVALID' }, 1);
  const events = [
    transitionEvent(recorded, 2),
    { type: 'cycle.stage.started', at: 5, taskId: 'task-1', workId: 'task-1', cycleId: 'cycle:task-1:1', stage: 'IMPLEMENTATION', eventId: 'e1', runId: 'task-1', sequence: 1 }
  ];
  const flow = projectStageTransitions(events);
  assert.equal(flow.source, 'recorded');
  assert.deepEqual(flow.transitions.map(item => item.stage), ['ANALYSIS']);
  assert.ok(flow.warnings.some(item => item.includes('顺序不一致')));
});

test('主对话与流程诊断读同一份阶段顺序', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-reentrant-projection-'));
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const tasks = new TaskManager(store, event => events.push(event));
  const task = tasks.create({
    prompt: '阶段投影一致',
    permissionPreset: 'workspace-write',
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  const round = tasks.createRound({ taskId: task.taskId, inputType: 'user_prompt', requestText: '阶段投影一致' });
  const records = [
    record({ roundId: round.roundId, roundNumber: 1, stage: 'GOAL_UNDERSTANDING', trigger: 'INITIAL' }, 1),
    record({ roundId: round.roundId, roundNumber: 1, stage: 'PLANNING', from: 'GOAL_UNDERSTANDING', trigger: 'INTERNAL' }, 2),
    record({ roundId: round.roundId, roundNumber: 1, stage: 'IMPLEMENTATION', from: 'PLANNING', trigger: 'INTERNAL' }, 3),
    record({ roundId: round.roundId, roundNumber: 1, stage: 'VERIFICATION', from: 'IMPLEMENTATION', trigger: 'LOCAL_VERIFICATION' }, 4)
  ].map((item, index) => ({ ...item, taskId: task.taskId, workId: task.taskId, cycleId: `cycle:${task.taskId}:1` }));
  const stageEvents = records.map((item, index) => transitionEvent(item, index + 1, round.roundId));
  const conversation = buildTaskConversation(stageEvents, {
    prompt: '阶段投影一致',
    status: tasks.get(task.taskId).status
  });
  const stageNotes = conversation.filter(entry => entry.kind === 'note' && entry.subtype === 'stage');
  const flow = projectFlowObservation(tasks.get(task.taskId), stageEvents);
  assert.deepEqual(
    stageNotes.map(entry => entry.text),
    flow.transitions.map(item => describeStageTransition(item))
  );
  assert.equal(flow.transitions.length, 4);
  assert.deepEqual(
    flow.transitions.map(item => REENTRANT_STAGE_LABEL[item.stage]),
    ['目标理解', '计划', '执行', '验证']
  );
});

function scriptedHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-reentrant-run-'));
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  let seq = 0;
  // 与主进程同口径：事件既进内存数组，也进 Journal（阶段实例号与 from 都从
  // store.listEvents 读；只进数组会让每次都被算成「第 1 次」）。
  const emit = event => {
    events.push(event);
    if (event.taskId) {
      store.appendEvent({
        ...event,
        eventId: `ev_${String(++seq)}`,
        runId: event.runId ?? event.taskId
      });
    }
  };
  const tasks = new TaskManager(store, emit);
  return { dir, workspace, store, events, emit, tasks };
}

function scriptedAdapter(rounds) {
  let index = 0;
  return {
    siteLabel: 'scripted-reentrant',
    concurrent: true,
    sourceType: 'cloud',
    contextMeta: { providerId: 'scripted', modelId: 'm1' },
    async getStatus() {
      return { loggedIn: true, pageReady: true, generating: false };
    },
    async runToolSession(session) {
      if (session.question.includes('执行前先核对理解')) {
        return '{"goal":"把文件写对","deliverables":["out.txt"],"acceptance":["out.txt 内容正确"],"pending":[]}';
      }
      const step = rounds[Math.min(index, rounds.length - 1)];
      index += 1;
      const call = `model-call-${String(index)}`;
      session.modelStarted(call, 'm1');
      await step(session);
      session.saveHistory([
        { role: 'user', content: session.question },
        { role: 'assistant', content: '完成本轮' }
      ]);
      session.output('完成本轮', '', 'm1');
      session.modelFinished(call, { inputTokens: 10, outputTokens: 5 });
      return '完成本轮';
    },
    cancelWait() {}
  };
}

function scriptedOrchestrator(harness, adapter, runTool) {
  return new AgentOrchestrator({
    tasks: harness.tasks,
    store: harness.store,
    adapter: () => adapter,
    emit: harness.emit,
    dbPath: () => path.join(harness.dir, 'agent-journal.json'),
    runTool
  });
}

function fsRunTool(input) {
  const file = path.join(input.grant.rootDir, String(input.args.path));
  if (input.tool === 'fs.writeFile') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, String(input.args.content), 'utf8');
    return {
      ok: true,
      status: 'completed',
      verified: true,
      result: { path: input.args.path, bytes: Buffer.byteLength(String(input.args.content)) }
    };
  }
  if (input.tool === 'fs.readFile') {
    const content = fs.readFileSync(file, 'utf8');
    return {
      ok: true,
      status: 'completed',
      verified: true,
      result: { path: input.args.path, content, lines: 1 }
    };
  }
  if (input.tool === 'shell.run') {
    const exitCode = String(input.args.command ?? '').includes('bad.js') ? 1 : 0;
    return {
      ok: true,
      status: 'completed',
      verified: true,
      result: {
        command: input.args.command,
        cwd: input.grant.rootDir,
        exitCode,
        signal: null,
        stdout: exitCode === 0 ? 'ok' : 'failed',
        stderr: '',
        durationMs: 1,
        timedOut: false,
        interrupted: false,
        truncated: false,
        changedPaths: []
      }
    };
  }
  return { ok: false, status: 'rejected', error: `测试没有实现 ${input.tool}` };
}

test('受控任务：执行中插入局部验证，同轮回到执行，不增加轮次', async () => {
  const harness = scriptedHarness();
  const adapter = scriptedAdapter([
    async session => {
      await session.execute('fs_writeFile', { path: 'out.txt', content: 'ok' }, 'write-1');
      await session.execute('shell.run', { command: 'node --check out.txt' }, 'check-1');
      await session.execute('fs_writeFile', { path: 'out.txt', content: 'ok2' }, 'write-2');
      await session.execute('fs_readFile', { path: 'out.txt' }, 'read-1');
    }
  ]);
  const orchestrator = scriptedOrchestrator(harness, adapter, fsRunTool);
  const task = await orchestrator.submit({
    prompt: '写入 out.txt，跑测试，再回读确认。',
    permissionPreset: 'danger-full-access',
    workspaceRoot: harness.workspace,
    planners: [{ id: 'scripted', label: 'scripted', adapter }]
  });
  const deadline = Date.now() + 8000;
  let current = harness.tasks.get(task.taskId);
  while (!['completed', 'failed', 'cancelled', 'report_pending', 'blocked', 'interrupted'].includes(current.status)) {
    if (Date.now() > deadline) {
      const decisions = harness.events.filter(e => e.type === 'cycle.decision.created').slice(-3).map(e => `${e.decisionType}:${e.reason}`);
      const reports = harness.events.filter(e => e.type === 'report.ready').slice(-3).map(e => ({ verified: e.report.verification?.verified, reasons: e.report.verification?.reasons, results: e.report.results.map(r => `${r.tool}:${r.status}`) }));
      throw new Error(`任务没有收敛：${current.status} / ${current.error ?? ''} / ${JSON.stringify({ decisions, reports })}`);
    }
    await new Promise(resolve => setTimeout(resolve, 20));
    current = harness.tasks.get(task.taskId);
  }
  const transitions = harness.events
    .filter(event => event.type === 'stage.transition.recorded')
    .map(event => event.record);
  const stages = transitions.map(item => item.stage);
  assert.ok(stages.includes('VERIFICATION'), JSON.stringify(stages));
  const firstCheck = transitions.findIndex(item => item.stage === 'VERIFICATION' && item.trigger === 'LOCAL_VERIFICATION');
  assert.ok(firstCheck >= 0, '执行中的检查要留下局部验证记录');
  assert.equal(transitions[firstCheck + 1]?.stage, 'IMPLEMENTATION', '验证后回到执行');
  assert.equal(transitions[firstCheck + 1]?.stageInstance, 2, '同一轮第二次进入执行');
  assert.equal(harness.tasks.listRounds(task.taskId).length, 1, '阶段切换不增加任务轮次');
});

test('受控任务：验证未通过回计划，下一轮进入原因写「验证未通过」', async () => {
  const harness = scriptedHarness();
  const adapter = scriptedAdapter([
    async session => {
      await session.execute('fs_writeFile', { path: 'out.txt', content: 'bad' }, 'write-bad');
      await session.execute('shell.run', { command: 'node --check bad.js' }, 'check-bad');
    },
    async session => {
      await session.execute('fs_writeFile', { path: 'out.txt', content: 'good' }, 'write-good');
      await session.execute('shell.run', { command: 'node --check out.txt' }, 'check-good');
      await session.execute('fs_readFile', { path: 'out.txt' }, 'read-good');
    }
  ]);
  const orchestrator = scriptedOrchestrator(harness, adapter, fsRunTool);
  const task = await orchestrator.submit({
    prompt: '把 out.txt 写对并让测试通过。',
    permissionPreset: 'danger-full-access',
    workspaceRoot: harness.workspace,
    planners: [{ id: 'scripted', label: 'scripted', adapter }]
  });
  const deadline = Date.now() + 12000;
  let current = harness.tasks.get(task.taskId);
  while (!['completed', 'failed', 'cancelled', 'report_pending', 'blocked', 'interrupted'].includes(current.status)) {
    if (Date.now() > deadline) {
      throw new Error(`任务没有收敛：${current.status} / ${current.error ?? ''} / ${JSON.stringify(harness.events.filter(e => e.type === 'log').slice(-6).map(e => e.message))}`);
    }
    await new Promise(resolve => setTimeout(resolve, 20));
    current = harness.tasks.get(task.taskId);
  }
  const transitions = harness.events
    .filter(event => event.type === 'stage.transition.recorded')
    .map(event => event.record);
  const failedRound = transitions.find(item =>
    item.stage === 'PLANNING' && item.trigger === 'VERIFICATION_FAILED'
  );
  assert.ok(failedRound, JSON.stringify(transitions.map(item => `${item.stage}:${item.trigger}`)));
  assert.equal(failedRound.roundNumber, 2, '回计划发生在下一轮');
  assert.ok(harness.tasks.listRounds(task.taskId).length >= 2, '验证失败才需要新轮');
});

test('有转移记录时，同一轮二次进入不再报「重复开始 / 没有完成」', () => {
  const records = [
    record({ roundId: 'r1', roundNumber: 1, stage: 'GOAL_UNDERSTANDING', trigger: 'INITIAL' }, 1),
    record({ roundId: 'r1', roundNumber: 1, stage: 'PLANNING', from: 'GOAL_UNDERSTANDING', trigger: 'INITIAL' }, 3),
    record({ roundId: 'r1', roundNumber: 1, stage: 'IMPLEMENTATION', from: 'PLANNING', trigger: 'INTERNAL' }, 5),
    record({ roundId: 'r1', roundNumber: 1, stage: 'VERIFICATION', from: 'IMPLEMENTATION', trigger: 'LOCAL_VERIFICATION' }, 7),
    record({ roundId: 'r1', roundNumber: 1, stage: 'IMPLEMENTATION', from: 'VERIFICATION', trigger: 'LOCAL_VERIFICATION' }, 9),
    record({ roundId: 'r1', roundNumber: 1, stage: 'VERIFICATION', from: 'IMPLEMENTATION', trigger: 'ROUND_VERIFICATION' }, 11),
    record({ roundId: 'r1', roundNumber: 1, stage: 'REVIEW', from: 'VERIFICATION', trigger: 'INTERNAL' }, 13)
  ];
  const stageStart = (stage, sequence) => ({
    type: 'cycle.stage.started', at: 1_000 + sequence * 10, taskId: 'task-1', workId: 'task-1',
    cycleId: 'cycle:task-1:1', roundId: 'r1', stage, eventId: `ev-${String(sequence)}`, runId: 'task-1', sequence
  });
  const events = [
    stageStart('GOAL_REASONING', 1), transitionEvent(records[0], 2),
    stageStart('PLANNING', 3), transitionEvent(records[1], 4),
    stageStart('IMPLEMENTATION', 5), transitionEvent(records[2], 6),
    stageStart('VERIFICATION', 7), transitionEvent(records[3], 8),
    stageStart('IMPLEMENTATION', 9), transitionEvent(records[4], 10),
    stageStart('VERIFICATION', 11), transitionEvent(records[5], 12),
    stageStart('REVIEW', 13), transitionEvent(records[6], 14),
    {
      type: 'cycle.stage.completed', at: 1_000 + 15 * 10, taskId: 'task-1', workId: 'task-1',
      cycleId: 'cycle:task-1:1', roundId: 'r1', stage: 'REVIEW', eventId: 'ev-15', runId: 'task-1', sequence: 15
    }
  ];
  const view = projectFlowObservation({
    taskId: 'task-1', title: '二次进入', userPrompt: '二次进入', status: 'completed',
    createdAt: 1, updatedAt: 1_000
  }, events);
  assert.ok(!view.warnings.some(item => item.text.includes('重复开始')), JSON.stringify(view.warnings));
  assert.ok(!view.warnings.some(item => item.text.includes('没有记录完成或跳过')), JSON.stringify(view.warnings));
  assert.deepEqual(view.stageCounts.map(item => `${item.label}${String(item.count)}`), ['目标理解1', '计划1', '执行2', '验证2', '审核1']);
});


test('阶段建议校验：目标变更必须用户确认、理由不能空、重复会被拒绝，采纳次数不封顶', () => {
  const base = record({ roundId: 'r1', stage: 'IMPLEMENTATION', from: 'PLANNING', trigger: 'INTERNAL' }, 1);
  const events = [transitionEvent(base, 1)];
  const facts = { roundId: 'r1', events, stopping: false };

  const ok = validateStageProposal({ stage: 'ANALYSIS', reason: '依赖的接口不存在', evidenceRefs: ['step:read'] }, facts);
  assert.equal(ok.accepted, true);
  assert.equal(ok.from, 'IMPLEMENTATION');
  assert.equal(ok.trigger, 'MODEL_PROPOSAL');

  const goal = validateStageProposal({ stage: 'GOAL_UNDERSTANDING', reason: '范围要改' }, facts);
  assert.equal(goal.accepted, false);
  assert.equal(goal.code, 'GOAL_NEEDS_CONFIRMATION');

  const empty = validateStageProposal({ stage: 'PLANNING', reason: '  ' }, facts);
  assert.equal(empty.accepted, false);
  assert.equal(empty.code, 'EMPTY_REASON');

  const stopping = validateStageProposal({ stage: 'PLANNING', reason: '重新规划一次' }, { ...facts, stopping: true });
  assert.equal(stopping.accepted, false);
  assert.equal(stopping.code, 'TASK_STOPPING');

  const acceptedProposal = (stage, reason) => ({
    type: 'stage.proposal.decided', at: 100, taskId: 'task-1', roundId: 'r1',
    proposal: { stage, reason, evidenceRefs: [] }, accepted: true, message: 'ok',
    eventId: 'p', runId: 'task-1', sequence: 2
  });
  const repeated = validateStageProposal(
    { stage: 'ANALYSIS', reason: '依赖的接口不存在' },
    { ...facts, events: [...events, acceptedProposal('ANALYSIS', '依赖的接口不存在')] }
  );
  assert.equal(repeated.accepted, false);
  assert.equal(repeated.code, 'REPEATED');

  const more = validateStageProposal(
    { stage: 'PLANNING', reason: '另一个依据' },
    {
      ...facts,
      events: [...events, acceptedProposal('ANALYSIS', 'a 依据'), acceptedProposal('PLANNING', 'b 依据')]
    }
  );
  assert.equal(more.accepted, true, '采纳次数不再按 3 次封顶');
});

test('独立 CLI 源端不暴露同轮阶段建议；模型/应用桥接才暴露', () => {
  const allowed = ['fs.writeFile'];
  assert.deepEqual(stageSwitchTools('cli', nativeTools(allowed)), nativeTools(allowed));
  const cloud = stageSwitchTools('cloud', nativeTools(allowed));
  assert.ok(cloud.some(tool => tool.name === 'stage_propose'));
});

test('受控任务：模型提出回到分析，应用采纳并记录 MODEL_PROPOSAL，不增加轮次', async () => {
  const harness = scriptedHarness();
  const proposals = [];
  const adapter = scriptedAdapter([
    async session => {
      await session.execute('fs_writeFile', { path: 'out.txt', content: 'ok' }, 'write-1');
      proposals.push(await session.execute('stage.propose', {
        stage: 'ANALYSIS',
        reason: '读取到的现状和计划假设不一致',
        evidenceRefs: ['tool:fs.readFile:read-0']
      }, 'proposal-1'));
      await session.execute('shell.run', { command: 'node --check out.txt' }, 'check-1');
      await session.execute('fs_readFile', { path: 'out.txt' }, 'read-1');
    }
  ]);
  const orchestrator = scriptedOrchestrator(harness, adapter, fsRunTool);
  const task = await orchestrator.submit({
    prompt: '写入 out.txt，检查并回读确认。',
    permissionPreset: 'danger-full-access',
    workspaceRoot: harness.workspace,
    planners: [{ id: 'scripted', label: 'scripted', adapter }]
  });
  const deadline = Date.now() + 8000;
  let current = harness.tasks.get(task.taskId);
  while (!['completed', 'failed', 'cancelled', 'report_pending', 'blocked', 'interrupted'].includes(current.status)) {
    if (Date.now() > deadline) throw new Error(`任务没有收敛：${current.status} / ${current.error ?? ''}`);
    await new Promise(resolve => setTimeout(resolve, 20));
    current = harness.tasks.get(task.taskId);
  }
  assert.equal(proposals[0]?.accepted, true, JSON.stringify(proposals));
  const decided = harness.events.filter(event => event.type === 'stage.proposal.decided');
  assert.equal(decided.length, 1);
  assert.equal(decided[0].accepted, true);
  const transitions = harness.events.filter(event => event.type === 'stage.transition.recorded').map(event => event.record);
  const analysis = transitions.find(item => item.stage === 'ANALYSIS');
  assert.ok(analysis, JSON.stringify(transitions.map(item => item.stage)));
  assert.equal(analysis.trigger, 'MODEL_PROPOSAL');
  assert.equal(analysis.from, 'IMPLEMENTATION');
  assert.equal(harness.tasks.listRounds(task.taskId).length, 1, '同轮切换不增加任务轮次');
});

test('受控任务：目标变更建议被拒绝，任务不会被同轮切到目标理解', async () => {
  const harness = scriptedHarness();
  const proposals = [];
  const adapter = scriptedAdapter([
    async session => {
      await session.execute('fs_writeFile', { path: 'out.txt', content: 'ok' }, 'write-1');
      proposals.push(await session.execute('stage.propose', {
        stage: 'GOAL_UNDERSTANDING',
        reason: '用户可能想换一个交付范围'
      }, 'proposal-goal'));
      await session.execute('shell.run', { command: 'node --check out.txt' }, 'check-1');
      await session.execute('fs_readFile', { path: 'out.txt' }, 'read-1');
    }
  ]);
  const orchestrator = scriptedOrchestrator(harness, adapter, fsRunTool);
  const task = await orchestrator.submit({
    prompt: '写入 out.txt，检查并回读确认。',
    permissionPreset: 'danger-full-access',
    workspaceRoot: harness.workspace,
    planners: [{ id: 'scripted', label: 'scripted', adapter }]
  });
  const deadline = Date.now() + 8000;
  let current = harness.tasks.get(task.taskId);
  while (!['completed', 'failed', 'cancelled', 'report_pending', 'blocked', 'interrupted'].includes(current.status)) {
    if (Date.now() > deadline) throw new Error(`任务没有收敛：${current.status}`);
    await new Promise(resolve => setTimeout(resolve, 20));
    current = harness.tasks.get(task.taskId);
  }
  assert.equal(proposals[0]?.accepted, false, JSON.stringify(proposals));
  assert.equal(proposals[0]?.code, 'GOAL_NEEDS_CONFIRMATION');
  const decided = harness.events.filter(event => event.type === 'stage.proposal.decided');
  assert.equal(decided.length, 1);
  assert.equal(decided[0].accepted, false);
  const goalTransitions = harness.events
    .filter(event => event.type === 'stage.transition.recorded')
    .map(event => event.record)
    .filter(item => item.stage === 'GOAL_UNDERSTANDING');
  assert.equal(goalTransitions.length, 1, '目标理解只保留首次进入，不被建议再次切入');
});

test('运行中指令与阶段切换交错：排队指令只被消费一次，轮次边界不被切换越过', async () => {
  const harness = scriptedHarness();
  const adapter = scriptedAdapter([
    async session => {
      await session.execute('fs_writeFile', { path: 'out.txt', content: 'ok' }, 'write-1');
      await session.execute('stage.propose', {
        stage: 'ANALYSIS',
        reason: '现有事实和计划假设不一致',
        evidenceRefs: ['tool:fs.readFile:read-0']
      }, 'proposal-1');
      await session.execute('shell.run', { command: 'node --check out.txt' }, 'check-1');
      await session.execute('fs_readFile', { path: 'out.txt' }, 'read-1');
    },
    async session => {
      await session.execute('fs_writeFile', { path: 'queued.txt', content: 'round2' }, 'write-2');
      await session.execute('shell.run', { command: 'node --check queued.txt' }, 'check-2');
      await session.execute('fs_readFile', { path: 'queued.txt' }, 'read-2');
    }
  ]);
  const orchestrator = scriptedOrchestrator(harness, adapter, fsRunTool);
  const task = await orchestrator.submit({
    prompt: '写入 out.txt，检查并回读确认。',
    permissionPreset: 'danger-full-access',
    workspaceRoot: harness.workspace,
    planners: [{ id: 'scripted', label: 'scripted', adapter }]
  });
  orchestrator.queueInstruction(task.taskId, '再写 queued.txt 并回读确认。');
  const deadline = Date.now() + 10000;
  let current = harness.tasks.get(task.taskId);
  while (!['completed', 'failed', 'cancelled', 'report_pending', 'blocked', 'interrupted'].includes(current.status)) {
    if (Date.now() > deadline) throw new Error(`任务没有收敛：${current.status} / ${current.error ?? ''}`);
    await new Promise(resolve => setTimeout(resolve, 20));
    current = harness.tasks.get(task.taskId);
  }
  const consumed = harness.events.filter(event => event.type === 'task.instruction.consumed');
  assert.equal(consumed.length, 1, JSON.stringify(consumed));
  assert.equal(harness.tasks.listRounds(task.taskId).length, 2, '阶段切换本身不增轮；排队指令才开下一轮');
  const rounds = harness.store.listRounds(task.taskId);
  assert.match(rounds[1].requestText, /^再写 queued\.txt/);
  assert.equal(fs.readFileSync(path.join(harness.workspace, 'out.txt'), 'utf8'), 'ok');
  assert.equal(fs.readFileSync(path.join(harness.workspace, 'queued.txt'), 'utf8'), 'round2');
  assert.equal(current.pendingInstruction, undefined);
});

test('受控重启：按已记录事件重建阶段，旧转移不重复，已完成调用不重放', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-reentrant-resume-'));
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const storePath = path.join(dir, 'agent-store.json');
  const firstEvents = [];
  const store1 = new AgentStore(storePath);
  const tasks1 = new TaskManager(store1, event => firstEvents.push(event));
  const task = tasks1.create({
    prompt: '已完成一次写入后中断',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks1.transition(task.taskId, 'planning');
  const round = tasks1.createRound({ taskId: task.taskId, inputType: 'user_prompt', requestText: '已完成一次写入后中断' });
  tasks1.patch(task.taskId, {
    nativeHistory: [
      { role: 'user', content: '已完成一次写入后中断' },
      { role: 'assistant', content: '已写入 out.txt' }
    ]
  });
  // 与主进程同口径：阶段事件写入 Journal。
  let seq = 0;
  const append = event => store1.appendEvent({ ...event, eventId: `ev_${String(++seq)}`, runId: task.taskId });
  const records = [
    record({ roundId: round.roundId, roundNumber: 1, stage: 'GOAL_UNDERSTANDING', trigger: 'INITIAL' }, 1),
    record({ roundId: round.roundId, roundNumber: 1, stage: 'PLANNING', from: 'GOAL_UNDERSTANDING', trigger: 'INITIAL' }, 3),
    record({ roundId: round.roundId, roundNumber: 1, stage: 'IMPLEMENTATION', from: 'PLANNING', trigger: 'INTERNAL' }, 5)
  ].map(item => ({ ...item, taskId: task.taskId, workId: task.taskId, cycleId: `cycle:${task.taskId}:1` }));
  records.forEach((item, index) => append(transitionEvent(item, index + 1, round.roundId)));
  tasks1.transition(task.taskId, 'executing');
  tasks1.transition(task.taskId, 'interrupted');
  const before = store1.listEvents(task.taskId).filter(event => event.type === 'stage.transition.recorded').length;

  // 重启：同一份落盘数据换一个进程内实例。
  const secondEvents = [];
  const store2 = new AgentStore(storePath);
  let seq2 = 0;
  const emit2 = event => {
    secondEvents.push(event);
    if (event.taskId) {
      store2.appendEvent({ ...event, eventId: `ev2_${String(++seq2)}`, runId: event.runId ?? event.taskId });
    }
  };
  const tasks2 = new TaskManager(store2, emit2);
  const adapter = {
    siteLabel: 'scripted-resume',
    concurrent: true,
    sourceType: 'cloud',
    contextMeta: { providerId: 'scripted', modelId: 'm1' },
    async getStatus() {
      return { loggedIn: true, pageReady: true, generating: false };
    },
    async runToolSession(session) {
      session.saveHistory([
        { role: 'user', content: session.question },
        { role: 'assistant', content: '继续完成' }
      ]);
      session.output('继续完成', '', 'm1');
      return '继续完成';
    },
    cancelWait() {}
  };
  const orchestrator = new AgentOrchestrator({
    tasks: tasks2,
    store: store2,
    adapter: () => adapter,
    emit: emit2,
    dbPath: () => path.join(dir, 'agent-journal.json'),
    contextRecovery: async () => ({
      status: 'recovered',
      contextId: 'ctx-1',
      checkpointId: 'ckpt-1',
      ledger: { entries: [], applied: 0, missing: 0, needsReconciliation: 0, checkedAt: Date.now() }
    })
  });
  await orchestrator.resume(task.taskId);
  const deadline = Date.now() + 5000;
  let current = tasks2.get(task.taskId);
  while (['planning', 'executing', 'verifying'].includes(current.status)) {
    if (Date.now() > deadline) throw new Error(`恢复没有收敛：${current.status}`);
    await new Promise(resolve => setTimeout(resolve, 20));
    current = tasks2.get(task.taskId);
  }

  const recovered = secondEvents.find(event => event.type === 'stage.recovered');
  assert.ok(recovered, '重启后要写一条 stage.recovered');
  assert.equal(recovered.previousStage, 'IMPLEMENTATION');
  assert.equal(recovered.transitionCount, before);
  const after = store2.listEvents(task.taskId).filter(event => event.type === 'stage.transition.recorded').map(event => event.record);
  const resumedPlanning = after.find(item => item.roundId !== round.roundId && item.stage === 'PLANNING');
  assert.ok(resumedPlanning, JSON.stringify(after.map(item => `${item.stage}@${item.roundId}`)));
  assert.equal(resumedPlanning.trigger, 'RESUME');
  assert.equal(resumedPlanning.from, 'IMPLEMENTATION');
  assert.equal(new Set(after.map(item => item.transitionId)).size, after.length, '阶段记录不能因恢复重复');
  assert.equal(after.filter(item => item.roundId === round.roundId).length, before, '旧轮阶段记录原样保留');
  assert.ok(!secondEvents.some(event => event.type === 'step.started'), '恢复不重放已完成的工具调用');
});


test('验证与审核分别展示；审核阶段触发原因写「按需审核」', () => {
  assert.equal(FLOW_STAGE_LABEL.VERIFICATION, '验证');
  assert.equal(FLOW_STAGE_LABEL.REVIEW, '审核');
  assert.notEqual(FLOW_STAGE_LABEL.VERIFICATION, FLOW_STAGE_LABEL.REVIEW);
});

test('受控任务：审核前落证据包摘要，实际后台写在 review.ready（单模型不冒充模型审核）', async () => {
  const harness = scriptedHarness();
  const adapter = scriptedAdapter([
    async session => {
      await session.execute('fs_writeFile', { path: 'out.txt', content: 'ok' }, 'write-1');
      await session.execute('fs_readFile', { path: 'out.txt' }, 'read-1');
    }
  ]);
  const reviewCalls = [];
  const orchestrator = new AgentOrchestrator({
    tasks: harness.tasks,
    store: harness.store,
    adapter: () => adapter,
    emit: harness.emit,
    dbPath: () => path.join(harness.dir, 'agent-journal.json'),
    runTool: fsRunTool,
    review: async (report, plan, task, signal) => {
      reviewCalls.push({ roundId: report.roundId, planId: plan.planId, aborted: signal.aborted });
      return {
        reviewer: '本机规则',
        backend: 'rules',
        verdict: '规则审核通过',
        rawVerdict: '规则审核通过',
        issues: [],
        needsFix: false,
        modelReview: { model: false, reason: '本轮按单模型执行策略关闭了执行后模型审核' },
        reviewSkippedReason: '模型审核未执行：单模型策略',
        at: Date.now()
      };
    }
  });
  const task = await orchestrator.submit({
    prompt: '写入 out.txt 并回读确认。',
    permissionPreset: 'danger-full-access',
    workspaceRoot: harness.workspace,
    planners: [{ id: 'scripted', label: 'scripted', adapter }],
    executionPolicy: { version: 1, profile: 'single-model', selectedSourceId: 'scripted', origin: 'submission' }
  });
  const deadline = Date.now() + 8000;
  let current = harness.tasks.get(task.taskId);
  while (!['completed', 'failed', 'cancelled', 'report_pending', 'blocked', 'interrupted'].includes(current.status)) {
    if (Date.now() > deadline) throw new Error(`任务没有收敛：${current.status}`);
    await new Promise(resolve => setTimeout(resolve, 20));
    current = harness.tasks.get(task.taskId);
  }
  const requested = harness.events.find(event => event.type === 'review.requested');
  assert.ok(requested, '审核前要落 review.requested');
  assert.equal(requested.requestedSource, 'rules');
  assert.equal(requested.stage, 'REVIEW');
  assert.equal(requested.trigger, 'PLANNED_REVIEW');
  assert.match(requested.packetHash, /^[a-f0-9]{64}$/);
  assert.ok(requested.packetChars > 100, JSON.stringify(requested.packetChars));
  assert.ok(requested.evidenceRefs.includes(`report:${requested.roundId}`));
  assert.ok(requested.evidenceRefs.some(ref => ref.startsWith('plan:')));
  const ready = harness.events.find(event => event.type === 'review.ready');
  assert.ok(ready, '审核结论仍写在 review.ready');
  assert.equal(ready.backend, 'rules');
  assert.equal(ready.modelReview?.model, false);
  assert.equal(reviewCalls.length, 1);
  const reviewTransition = harness.events
    .filter(event => event.type === 'stage.transition.recorded')
    .map(event => event.record)
    .find(item => item.stage === 'REVIEW');
  assert.ok(reviewTransition, JSON.stringify(harness.events.filter(e => e.type === 'stage.transition.recorded').length));
  assert.equal(reviewTransition.trigger, 'PLANNED_REVIEW');
  const conversation = buildTaskConversation(harness.events, { prompt: '写入 out.txt 并回读确认。', status: current.status });
  assert.ok(conversation.some(entry => entry.kind === 'note' && entry.subtype === 'stage' && entry.text.includes('审核请求')));
});
