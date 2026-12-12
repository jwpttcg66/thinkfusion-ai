/**
 * P1：原生任务在首次派发前绑定已确认目标与工作项，并能在改目标时重绑。
 * Run: npm run test:goal-binding
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AgentStore } from '../out-test/main/store.js';
import { TaskManager } from '../out-test/main/task-manager.js';
import { AgentOrchestrator } from '../out-test/main/orchestrator.js';
import { rebuildWorkTasksFromEvents } from '../out-test/shared/task-decomposition.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-goal-binding-'));
const workspace = path.join(dir, 'ws');
fs.mkdirSync(workspace, { recursive: true });
const store = new AgentStore(path.join(dir, 'agent-store.json'));
const events = [];
let seq = 0;
function emit(event) {
  events.push(event);
  if (event.taskId) {
    store.appendEvent({ ...event, eventId: `ev_${String(++seq)}`, runId: event.taskId });
  }
}
const tasks = new TaskManager(store, emit);

function planner() {
  return {
    siteLabel: 'fake',
    cancelWait: () => {},
    getStatus: async () => ({ loggedIn: true, pageReady: true, generating: false }),
    runToolSession: async () => '完成'
  };
}

function orchestrator() {
  const adapter = planner();
  return new AgentOrchestrator({
    tasks,
    store,
    adapter: () => adapter,
    emit,
    dbPath: () => path.join(dir, 'journal.json')
  });
}

function conversationPlan() {
  return {
    planId: 'plan-1',
    version: 1,
    conversationId: 'conv-1',
    turnId: 'turn-1',
    status: 'ready',
    goal: '读取数据并生成报告',
    scope: '只生成报告文件',
    steps: [
      { id: 'step-1', title: '读取数据', changeTargets: ['data.csv'], verification: ['文件存在'] },
      { id: 'step-2', title: '生成报告', changeTargets: ['report.json'], verification: ['report.json 可解析'] }
    ],
    risks: [],
    acceptance: ['报告为 JSON 且包含 name/score'],
    rollback: [],
    evidenceRefs: [],
    createdAt: Date.now()
  };
}

test('已确认目标的原生任务：首次派发前建立 v1 契约与工作项', async () => {
  store.upsertGoal({
    goalId: 'goal:p1',
    title: '报表任务',
    version: 1,
    criteria: ['报告按目标要求的格式输出'],
    updatedAt: Date.now()
  });
  const orch = orchestrator();
  const task = await orch.submit({
    prompt: '读取数据并生成报告',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    goalId: 'goal:p1',
    acceptedConversationPlan: conversationPlan(),
    planners: [{ id: 'fake:planner', label: 'fake', adapter: planner() }]
  });

  assert.equal(task.goalVersion, 1);
  assert.ok(task.goalContract, '必须有 v1 契约');
  assert.equal(task.goalContract.goalVersion, 1);
  assert.ok(task.goalContract.criteria.length >= 1, '目标标准必须落进契约');

  const taskEvents = store.listEvents(task.taskId);
  assert.ok(taskEvents.some(event => event.type === 'goal.contract.updated'), '契约要落事件');
  assert.ok(taskEvents.some(event => event.type === 'work.breakdown.created'), '必须建立工作项');
  const workTasks = [...rebuildWorkTasksFromEvents(task.taskId, taskEvents).values()];
  assert.ok(workTasks.length >= conversationPlan().steps.length + 2, '根/组/子任务/步骤都要在');
  assert.equal(workTasks.filter(item => item.planStepId).length, conversationPlan().steps.length);
});

test('改目标：未确认时 v1 不变；确认后抬到 v2 并重绑受影响工作项', async () => {
  const orch = orchestrator();
  const task = await orch.submit({
    prompt: '读取数据并生成报告',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    goalId: 'goal:p1',
    acceptedConversationPlan: conversationPlan(),
    planners: [{ id: 'fake:planner', label: 'fake', adapter: planner() }]
  });
  const before = store.listEvents(task.taskId);
  const beforeWork = [...rebuildWorkTasksFromEvents(task.taskId, before).values()];
  const versionBefore = tasks.get(task.taskId).goalVersion;

  const pending = await orch.reviseGoal(task.taskId, {
    nextCriteria: ['报告改为 CSV 输出'],
    userConfirmedChange: false
  });
  assert.equal(pending.requiresUserConfirmation, true, '重大变更必须先确认');
  assert.equal(tasks.get(task.taskId).goalVersion, versionBefore, '确认前不得抬版本');
  assert.equal(tasks.get(task.taskId).goalContract?.goalVersion, versionBefore, '确认前契约版本不变');
  assert.ok(store.listEvents(task.taskId).some(event => event.type === 'goal.revision.pending'));

  const applied = await orch.reviseGoal(task.taskId, {
    nextCriteria: ['报告改为 CSV 输出'],
    userConfirmedChange: true
  });
  assert.equal(applied.versionChanged, true);
  const after = tasks.get(task.taskId);
  assert.equal(after.goalVersion, versionBefore + 1);
  assert.equal(after.goalContract?.goalVersion, after.goalVersion);
  assert.deepEqual(after.goalCriteria, ['报告改为 CSV 输出']);

  const afterEvents = store.listEvents(task.taskId);
  assert.ok(afterEvents.some(event => event.type === 'work.breakdown.replanned'), '要记录重规划影响面');
  const afterWork = [...rebuildWorkTasksFromEvents(task.taskId, afterEvents).values()];
  const impacted = applied.impactedTaskIds;
  assert.ok(impacted.length > 0, '必须指出受影响工作项');
  for (const item of afterWork.filter(work => impacted.includes(work.workTaskId))) {
    assert.equal(item.goalVersion, after.goalVersion, '受影响工作项要抬到 v2');
  }
  const untouched = afterWork.filter(work => !impacted.includes(work.workTaskId));
  assert.ok(untouched.every(item => item.goalVersion <= versionBefore), '未受影响的工作项保留 v1');
  assert.ok(beforeWork.length > 0);
});

test('原生调用按产物与通过的检查归到计划工作项，不按运行时 callId 猜', async () => {
  const ws = path.join(dir, 'native-ws');
  fs.mkdirSync(ws, { recursive: true });
  store.upsertGoal({
    goalId: 'goal:native', title: '解析任务', version: 1,
    criteria: ['生成 parsed.json 并通过校验'], updatedAt: Date.now()
  });
  const adapter = {
    siteLabel: 'scripted-native',
    concurrent: true,
    sourceType: 'cloud',
    contextMeta: { providerId: 'scripted', modelId: 'm1' },
    async getStatus() { return { loggedIn: true, pageReady: true, generating: false }; },
    async runToolSession(session) {
      session.modelStarted('model-call-9', 'm1');
      await session.execute('fs_writeFile', { path: 'parsed.json', content: '[{"name":"alice","score":10}]' }, 'call-runtime-9');
      await session.execute('code_run', { language: 'node', code: 'process.exit(0)' }, 'call-runtime-10');
      session.saveHistory([{ role: 'user', content: session.question }, { role: 'assistant', content: '已生成并校验 parsed.json' }]);
      session.output('已生成并校验 parsed.json', '', 'm1');
      session.modelFinished('model-call-9', {});
      return '已生成并校验 parsed.json';
    },
    cancelWait() {}
  };
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => adapter,
    emit,
    dbPath: () => path.join(dir, 'native-journal.json'),
    runTool: async input => {
      if (input.tool === 'fs.writeFile') {
        const file = path.join(input.grant.rootDir, String(input.args.path));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, String(input.args.content), 'utf8');
        return { ok: true, status: 'completed', verified: true, result: { path: input.args.path, bytes: Buffer.byteLength(String(input.args.content)) } };
      }
      if (input.tool === 'code.run') {
        return { ok: true, status: 'completed', verified: true, result: { exitCode: 0, stdout: 'ok' } };
      }
      return { ok: false, status: 'rejected', error: `测试没有实现 ${input.tool}` };
    }
  });
  const plan = conversationPlan();
  plan.steps = [{ id: 'parse', title: '解析数据', changeTargets: ['parsed.json'], verification: ['parsed.json 可解析'] }];
  const task = await orchestrator.submit({
    prompt: '解析数据并生成 parsed.json',
    permissionPreset: 'workspace-write',
    workspaceRoot: ws,
    goalId: 'goal:native',
    acceptedConversationPlan: { ...plan, acceptance: ['parsed.json 存在且通过校验'] },
    planners: [{ id: 'fake:native', label: 'fake', adapter }]
  });
  for (let i = 0; i < 120; i += 1) {
    const current = tasks.get(task.taskId);
    const reported = store.listEvents(task.taskId).some(event => event.type === 'report.ready');
    if (reported && ['completed', 'failed', 'report_pending', 'awaiting_next_round', 'blocked'].includes(current.status)) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const workTasks = [...rebuildWorkTasksFromEvents(task.taskId, store.listEvents(task.taskId)).values()];
  const parse = workTasks.find(item => item.workTaskId === 'wt-parse');
  assert.ok(parse, '计划步骤要有对应工作项');
  assert.equal(parse.status, 'completed', '工具成功后计划工作项必须完成');
  assert.ok(parse.evidence.some(item => item.kind === 'execution_report' && /parsed\.json/.test(item.detail)));
});

test('终态任务不能直接改目标：不产生 v2 假通过', async () => {
  const orch = orchestrator();
  const task = tasks.create({
    prompt: '已完成的任务',
    permissionPreset: 'workspace-write',
    executionEngine: 'single-tool-loop/v1',
    goalVersion: 1,
    goalCriteria: ['旧标准']
  });
  // 测试只需要一个终态样本；状态机路径在 check-native-task-lifecycle 覆盖。
  tasks.patch(task.taskId, { status: 'completed' });
  await assert.rejects(
    () => orch.reviseGoal(task.taskId, { nextCriteria: ['新标准'], userConfirmedChange: true }),
    /已结束|新建任务/
  );
  assert.equal(tasks.get(task.taskId).goalVersion, 1);
  assert.deepEqual(tasks.get(task.taskId).goalCriteria, ['旧标准']);
});

test('改版后受影响工作项的期望产物随新标准更新，继承项保持旧产物', async () => {
  store.upsertGoal({
    goalId: 'goal:p1-targets', title: '目标产物', version: 1,
    criteria: ['生成数据与报告'], updatedAt: Date.now()
  });
  const orch = orchestrator();
  const task = await orch.submit({
    prompt: '读取数据并生成报告',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    goalId: 'goal:p1-targets',
    acceptedConversationPlan: conversationPlan(),
    planners: [{ id: 'fake:planner', label: 'fake', adapter: planner() }]
  });
  // 先让解析步骤完成（带证据），改版时应被继承。
  const events = store.listEvents(task.taskId);
  const parse = rebuildWorkTasksFromEvents(task.taskId, events).get('wt-step-1');
  assert.ok(parse?.targetPaths?.includes('data.csv'));
  emit({
    type: 'work.task.status', at: Date.now(), taskId: task.taskId, workId: task.taskId,
    workTaskId: 'wt-step-1', status: 'running', expectedRevision: parse.revision
  });
  emit({
    type: 'work.task.status', at: Date.now(), taskId: task.taskId, workId: task.taskId,
    workTaskId: 'wt-step-1', status: 'completed', expectedRevision: parse.revision + 1,
    evidence: [{ kind: 'note', detail: 'parsed data' }]
  });
  await orch.reviseGoal(task.taskId, {
    nextCriteria: ['报告改为 report.json：对象数组'],
    userConfirmedChange: true
  });
  const after = rebuildWorkTasksFromEvents(task.taskId, store.listEvents(task.taskId));
  const output = after.get('wt-step-2');
  assert.ok(output?.targetPaths?.includes('report.json'), '输出项期望产物要跟随 v2');
  assert.equal(output.goalVersion, 2);
  const inherited = after.get('wt-step-1');
  assert.equal(inherited?.goalVersion, 1, '继承的解析项保持 v1');
  assert.ok(inherited?.targetPaths?.includes('data.csv'), '继承项不改成新产物');
});

test('目标理解：首次执行前产出摘要，验收标准进契约并作为对话第一段', async () => {
  const summary = {
    goal: '把 data.txt 转成 JSON 报告',
    deliverables: ['report.json'],
    acceptance: ['report.json 可被 JSON.parse 解析', '包含两条 name/score 记录'],
    pending: []
  };
  const seenTools = [];
  const adapter = {
    siteLabel: 'scripted-native',
    concurrent: true,
    sourceType: 'cloud',
    contextMeta: { providerId: 'scripted', modelId: 'm1' },
    async getStatus() { return { loggedIn: true, pageReady: true, generating: false }; },
    async runToolSession(session) {
      seenTools.push(session.tools.length);
      if (session.tools.length === 0) return `这是我的理解：\n${'```json'}\n${JSON.stringify(summary)}\n${'```'}`;
      return '执行完成';
    },
    cancelWait() {}
  };
  const orch = new AgentOrchestrator({
    tasks, store, adapter: () => adapter, emit,
    dbPath: () => path.join(dir, 'understanding-journal.json')
  });
  const task = await orch.submit({
    prompt: '把 data.txt 转成 JSON 报告',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    planners: [{ id: 'fake:planner', label: 'fake', adapter }]
  });
  await new Promise(resolve => setTimeout(resolve, 300));
  const events = store.listEvents(task.taskId);
  const understanding = events.find(event => event.type === 'goal.understanding.created');
  assert.ok(understanding, '要落目标理解事件');
  assert.deepEqual(understanding.deliverables, ['report.json']);
  const contract = tasks.get(task.taskId).goalContract;
  assert.ok(contract, '目标理解要能建立契约');
  const sources = contract.criteria.map(item => item.source);
  assert.ok(contract.criteria.some(item => item.description.includes('report.json 可被 JSON.parse 解析')));
  assert.ok(sources.every(source => source === 'MODEL_INFERRED'), '只有模型推断的标准');
  assert.ok(events.some(event => event.type === 'work.breakdown.created'), '没有已确认计划也要建工作项');
  // 第一次调用不暴露工具，之后才是真实执行。
  assert.equal(seenTools[0], 0);
  assert.ok(seenTools.slice(1).every(count => count > 0));

  const { buildTaskConversation } = await import('../out-test/shared/task-conversation.js');
  const entries = buildTaskConversation(events, { status: 'executing' });
  const noteIndex = entries.findIndex(entry => entry.kind === 'note' && entry.subtype === 'goal_understanding');
  assert.ok(noteIndex >= 0, '主对话要有目标理解这一段');
  const firstExecution = entries.findIndex(entry => entry.subtype === 'decision' || entry.kind === 'step' || entry.kind === 'tool');
  assert.ok(noteIndex >= 0 && (firstExecution === -1 || noteIndex < firstExecution), '要在执行内容之前');
});

test('目标理解：模型没给出可解析摘要时只记日志，任务照常继续', async () => {
  let calls = 0;
  const adapter = {
    siteLabel: 'scripted-native', concurrent: true, sourceType: 'cloud',
    contextMeta: { providerId: 'scripted', modelId: 'm1' },
    async getStatus() { return { loggedIn: true, pageReady: true, generating: false }; },
    async runToolSession(session) {
      calls += 1;
      if (session.tools.length === 0) return '我理解这是一个代码任务。';
      return '执行完成';
    },
    cancelWait() {}
  };
  const orch = new AgentOrchestrator({ tasks, store, adapter: () => adapter, emit, dbPath: () => path.join(dir, 'understanding-fail.json') });
  const task = await orch.submit({
    prompt: '随便做点什么',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    planners: [{ id: 'fake:planner', label: 'fake', adapter }]
  });
  for (let i = 0; i < 100 && calls < 2; i += 1) await new Promise(resolve => setTimeout(resolve, 50));
  const events = store.listEvents(task.taskId);
  assert.ok(!events.some(event => event.type === 'goal.understanding.created'), '不补造摘要');
  assert.ok(events.some(event => event.type === 'log' && /目标理解没有返回可解析的摘要/.test(event.message)));
  assert.ok(calls >= 2, '理解失败后仍然执行任务');
  assert.equal(tasks.get(task.taskId).goalContract, undefined);
});

test('多轮：按新方案继续时，对新指令再做一次目标理解', async () => {
  const summaries = [];
  const adapter = {
    siteLabel: 'scripted-native', concurrent: true, sourceType: 'cloud',
    contextMeta: { providerId: 'scripted', modelId: 'm1' },
    async getStatus() { return { loggedIn: true, pageReady: true, generating: false }; },
    async runToolSession(session) {
      if (session.tools.length === 0) {
        summaries.push(session.question);
        return JSON.stringify({ goal: '改为 JSON 输出', deliverables: ['report.json'], acceptance: ['report.json 可解析'], pending: [] });
      }
      return '执行完成';
    },
    cancelWait() {}
  };
  const orch = new AgentOrchestrator({ tasks, store, adapter: () => adapter, emit, dbPath: () => path.join(dir, 'multi-round.json') });
  const task = tasks.create({
    prompt: '生成 CSV 报告',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1',
    goalVersion: 1
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'interrupted');
  await orch.resumeWithInstruction(task.taskId, '改成 JSON 输出，并保留原解析结果');
  await new Promise(resolve => setTimeout(resolve, 300));
  const events = store.listEvents(task.taskId).filter(event => event.type === 'goal.understanding.created');
  assert.equal(events.length, 1, '新指令要再思考一次');
  assert.equal(events[0].question, '改成 JSON 输出，并保留原解析结果');
  assert.ok(summaries.some(text => text.includes('改成 JSON 输出')));
});
