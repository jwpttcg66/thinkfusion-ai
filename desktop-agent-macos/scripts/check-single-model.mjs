/**
 * SM-01：单模型关闭配置与派发隔离。
 *
 * 这组测试刻意在 adapter/ask 口上计数：只断言界面隐藏或“选择结果”不能证明
 * 没有额外模型调用。规则审核、测试、权限与恢复门禁仍必须真实运行。
 *
 * Run with: npm run test:single-model
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import { AgentStore } from '../out-test/main/store.js';
import { TaskManager } from '../out-test/main/task-manager.js';
import { AgentOrchestrator, hashPlan } from '../out-test/main/orchestrator.js';
import { ConversationRunner } from '../out-test/main/conversation-runner.js';
import { reviewExecution } from '../out-test/main/engineering/review.js';
import { normalizeExecutionConfig } from '../out-test/shared/conversation.js';
import { projectEngineeringCollaborationResult } from '../out-test/shared/collaboration-result.js';
import { requiresMultiView } from '../out-test/shared/execution-policy.js';
import { buildTimeline } from '../out-test/shared/execution-timeline.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-single-model-'));
const workspace = path.join(dir, 'ws');
fs.mkdirSync(workspace, { recursive: true });

const policy = (profile = 'single-model', source = 'cli:qoder') => ({
  version: 1,
  profile,
  selectedSourceId: source,
  origin: 'submission'
});

function step(tool, args = {}, over = {}) {
  return {
    stepId: over.stepId ?? `${tool}-${String(Math.random())}`,
    tool,
    status: 'completed',
    verified: true,
    durationMs: 12,
    args,
    ...over
  };
}

function report(results, extra = {}) {
  return { status: 'completed', results, errors: [], nextAction: 'complete', ...extra };
}

function answer(text) {
  return {
    channelId: 'a',
    text,
    receivedAt: Date.now(),
    attribution: { requestId: 'r1', note: 'test' }
  };
}

const passedChecks = {
  verified: true,
  reasons: [],
  changedFiles: 0,
  checks: {
    compile: { status: 'passed' },
    run: { status: 'skipped' },
    tests: { status: 'passed' },
    diagnostics: { status: 'passed', errors: 0, warnings: 0 },
    changedFiles: []
  }
};

function plan(shape) {
  return {
    id: 'p1',
    title: '单模型验证',
    description: '验证派发隔离',
    completion: { condition: '测试通过' },
    ...shape
  };
}

const dangerPlan = plan({
  kind: 'implementation',
  steps: [
    { id: 's1', tool: 'fs.remove', args: { path: 'src/a.ts' } },
    { id: 's2', tool: 'test.run', args: { command: 'npm test' } }
  ]
});

const designPlan = plan({
  kind: 'design',
  steps: [{ id: 's1', tool: 'fs.readFile', args: { path: 'src/a.ts' } }],
  design: { document: '设计缓存一致性方案', viewpoints: ['强一致更安全', '最终一致成本更低'] }
});

function fakeAdapter(id, text = 'ok') {
  const calls = [];
  const adapter = {
    id,
    siteLabel: id,
    concurrent: true,
    calls,
    getStatus: async () => ({ loggedIn: true, pageReady: true, generating: false }),
    sendMessage: async prompt => {
      calls.push(prompt);
      return { submitted: true, snapshotBefore: {}, method: 'provider', signals: [], waitedMs: 0 };
    },
    waitForAnswer: async () => text,
    newConversation: async () => ({ ok: true }),
    cancelWait: () => {}
  };
  return adapter;
}

function planFromPrompt(prompt) {
  const taskId = /taskId：(\S+)/.exec(prompt)?.[1];
  const roundId = /roundId：(\S+)/.exec(prompt)?.[1];
  assert.ok(taskId && roundId, '计划 prompt 必须带 taskId/roundId');
  return '```json\n' + JSON.stringify({
    protocol: 'desktop-agent/v1',
    type: 'plan',
    taskId,
    roundId,
    title: '只读验证',
    description: '读取工程文件并核对结果。',
    kind: 'implementation',
    steps: [{ id: 's1', tool: 'fs.readFile', args: { path: 'README.md' }, description: '读取只读文件' }],
    completion: { condition: '完成读取' }
  }) + '\n```';
}

function dangerPlanFromPrompt(prompt) {
  const taskId = /taskId：(\S+)/.exec(prompt)?.[1];
  const roundId = /roundId：(\S+)/.exec(prompt)?.[1];
  assert.ok(taskId && roundId, '计划 prompt 必须带 taskId/roundId');
  return '```json\n' + JSON.stringify({
    protocol: 'desktop-agent/v1',
    type: 'plan',
    taskId,
    roundId,
    title: '删除编译产物',
    description: '删除构建产物，源文件保留。',
    kind: 'implementation',
    steps: [
      { id: 's1', tool: 'fs.remove', args: { path: 'LocalTimeDemo.class' }, description: '清理编译产物' },
      { id: 's2', tool: 'test.run', args: { command: 'npm test' }, description: '跑测试' }
    ],
    completion: { condition: '源文件仍存在' }
  }) + '\n```';
}

// 2026-12-03 真机原文：Qoder 的 thinking 完整，最终 text 只有 369 字符，
// 停在一句描述中间，但 stop_reason 仍是 end_turn。
const TRUNCATED_QODER_PLAN = `\`\`\`json
{
  "protocol": "desktop-agent/v1",
  "type": "plan",
  "taskId": "3b1dfed2-0de9-4202-88f5-587c81de5453",
  "roundId": "b872b698-b41e-4881-b3c4-7be2431579ac",
  "title": "在工作区写入 test.txt（Java Hello World 源码）并真实编译运行验证",
  "description": "在当前工作区根目录创建 test.txt，写入标准 Java Hello World 源码；随后回读确认内容落盘，并把同一份代码复制成 HelloWorld.java 用 javac 编译、java 运行，拿到真实的编译与输出证据。本机确实没有 J`;

function planningAdapter(id) {
  return {
    ...fakeAdapter(id),
    waitForAnswer: async (requestId, snapshot, timeoutMs, sentText = '') =>
      sentText.includes('desktop-agent/v1')
        ? planFromPrompt(sentText)
        : '目标理解：读取工程文件并返回事实。'
  };
}

function dangerPlanningAdapter(id) {
  return {
    ...fakeAdapter(id),
    waitForAnswer: async (requestId, snapshot, timeoutMs, sentText = '') =>
      sentText.includes('desktop-agent/v1')
        ? dangerPlanFromPrompt(sentText)
        : '目标理解：清理编译产物并保留源码。'
  };
}

async function waitForTaskStatus(tasks, taskId, statuses, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = tasks.get(taskId).status;
    if (statuses.includes(status)) return status;
    if (Date.now() > deadline) throw new Error(`task did not reach ${statuses.join('/')}: ${status}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function waitForTaskEvent(events, taskId, predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (events.some(event =>
      (event.taskId === taskId || event.task?.taskId === taskId) && predicate(event)
    )) return;
    if (Date.now() > deadline) throw new Error('task event did not arrive');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function setup(overrides = {}) {
  const file = path.join(dir, `store-${String(Math.random())}.json`);
  const store = new AgentStore(file);
  const events = [];
  const emit = event => events.push(event);
  const tasks = new TaskManager(store, emit);
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => fakeAdapter('fallback'),
    emit,
    dbPath: () => path.join(dir, 'journal.json'),
    ...overrides
  });
  return { file, store, events, tasks, orchestrator };
}

function conversationStore() {
  const conversations = new Map();
  const messages = [];
  return {
    listConversations: () => [...conversations.values()].sort((a, b) => b.updatedAt - a.updatedAt),
    getConversation: id => conversations.get(id) ?? null,
    listMessages: id => messages.filter(message => message.conversationId === id),
    upsertConversation: conversation => conversations.set(conversation.conversationId, conversation),
    appendMessage: message => messages.push(message),
    deleteConversation: id => {
      conversations.delete(id);
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (messages[index].conversationId === id) messages.splice(index, 1);
      }
    }
  };
}

function conversationChannel(id, behaviour) {
  return {
    id,
    label: id,
    identity: { id, label: id, kind: 'provider', role: `代表 ${id}` },
    async health() {
      return { id, label: id, available: true, loggedIn: true, pageReady: true, generating: false };
    },
    async ask(input) {
      const result = await behaviour(input, id);
      return { agentId: id, stage: input.stage, ...result };
    },
    cancel() {}
  };
}

function conversationRegistry(channels) {
  return {
    list: () => channels,
    all: async () => channels,
    available: async () => channels,
    get: id => channels.find(channel => channel.id === id),
    ask: async (id, input) => {
      const channel = channels.find(item => item.id === id);
      if (!channel) throw new Error(`没有 ${id}`);
      return channel.ask(input);
    },
    newConversation: async () => ({ ok: true }),
    deleteConversation: async () => ({ ok: true }),
    cancel() {},
    cancelAll() {}
  };
}

function conversationPool(channels) {
  return {
    all: async () => channels,
    available: async () => channels,
    ask: async (id, task) => {
      const channel = channels.find(item => item.id === id);
      if (!channel) throw new Error(`没有 ${id}`);
      return channel.ask(task);
    },
    newConversation: async () => ({ ok: true }),
    deleteConversation: async () => ({ ok: true }),
    cancel: () => {}
  };
}

function conversationRunner(channels, extra = {}) {
  const store = conversationStore();
  const events = [];
  const runner = new ConversationRunner({
    store,
    registry: conversationRegistry(channels),
    emit: event => events.push(event),
    budgetMs: 5000,
    submitWorkspace: async () => {
      throw new Error('unexpected workspace hand-off');
    },
    ...extra
  });
  return { runner, store, events };
}

async function settleConversation(runner, conversationId, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const conversation = runner.get(conversationId);
    if (conversation && ['answered', 'failed', 'cancelled'].includes(conversation.status)) return conversation;
    if (Date.now() > deadline) throw new Error(`conversation did not settle: ${conversation?.status}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('配置归一化：缺省保持旧行为，显式两种值可往返，非法值失败关闭', () => {
  assert.equal(normalizeExecutionConfig({}).collaborationProfile, undefined);
  assert.equal(normalizeExecutionConfig({ collaborationProfile: 'existing' }).collaborationProfile, 'existing');
  assert.equal(normalizeExecutionConfig({ collaborationProfile: 'single-model' }).collaborationProfile, 'single-model');
  const invalid = normalizeExecutionConfig({ collaborationProfile: 'oops' });
  assert.equal(invalid.collaborationProfile, 'single-model');
  assert.match(invalid.collaborationProfileDiagnostic ?? '', /非法/);
  const nullValue = normalizeExecutionConfig({ collaborationProfile: null });
  assert.equal(nullValue.collaborationProfile, 'single-model');
  assert.match(nullValue.collaborationProfileDiagnostic ?? '', /非法/);
});

test('任务持久化：策略与主源写盘并可重读，旧任务缺字段保持旧行为', () => {
  const file = path.join(dir, 'policy-store.json');
  const store = new AgentStore(file);
  const tasks = new TaskManager(store, () => {});
  const task = tasks.create({
    prompt: '单模型落盘',
    permissionPreset: 'workspace-write',
    executionPolicy: policy(),
    debateAgentIds: ['cli:qoder']
  });
  const legacy = tasks.create({ prompt: '旧任务', permissionPreset: 'workspace-write' });
  const reread = new AgentStore(file);
  assert.deepEqual(reread.getTask(task.taskId).executionPolicy, policy());
  assert.equal(reread.getTask(legacy.taskId).executionPolicy, undefined);
  assert.throws(
    () => tasks.create({
      prompt: '坏策略',
      permissionPreset: 'workspace-write',
      executionPolicy: { version: 1, profile: 'single-model', selectedSourceId: '', origin: 'submission' }
    }),
    /执行策略不合法/
  );
});

test('执行后审核关闭时 ask 为 0，规则审核仍执行；必需的独立审核留下缺口', async () => {
  let asked = 0;
  const verdict = await reviewExecution(
    report([step('fs.readFile', { path: 'src/a.ts' })], { verification: passedChecks }),
    designPlan,
    {
      modelReviewDisabledReason: '单模型执行关闭模型审核',
      ask: async () => {
        asked += 1;
        return '【结论】通过';
      }
    }
  );
  assert.equal(asked, 0, '策略关闭后不能碰审核 adapter');
  assert.equal(verdict.backend, 'rules');
  assert.equal(verdict.modelReview?.model, false);
  assert.equal(verdict.modelReviewRequired, true);
  assert.match(verdict.reviewSkippedReason ?? '', /模型审核未执行/);
  assert.match(verdict.reviewSkippedReason ?? '', /不得.*自动完成/);
});

test('低风险计划在单模型下仍返回规则结果，不伪造必需审核缺口', async () => {
  const verdict = await reviewExecution(
    report([step('fs.readFile', { path: 'src/a.ts' })], { verification: passedChecks }),
    plan({ kind: 'implementation', steps: [{ id: 's1', tool: 'fs.readFile', args: { path: 'src/a.ts' } }] }),
    { modelReviewDisabledReason: '单模型执行关闭模型审核' }
  );
  assert.equal(verdict.backend, 'rules');
  assert.equal(verdict.modelReviewRequired, undefined);
  assert.equal(verdict.needsFix, false);
});

test('单模型方案评审在 ECO/辩论之前跳过；现有模式仍能调用评审能力', async () => {
  const single = setup();
  let singleCalls = 0;
  const singleTask = single.tasks.create({
    prompt: '单模型评审',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    planDebate: 'on',
    executionPolicy: policy()
  });
  const singleDebate = await single.orchestrator.reviewPlanWithDebate(singleTask.taskId, 'r1', {
    planId: 'p1',
    taskId: singleTask.taskId,
    roundId: 'r1',
    plan: dangerPlan
  });
  assert.equal(singleDebate.status, 'skipped');
  assert.equal(singleDebate.requiredReviewMissing, true);
  assert.match(singleDebate.skippedReason ?? '', /单模型/);
  assert.equal(singleCalls, 0);
  assert.equal(single.events.some(event => event.type === 'eco.context.prepared'), false);

  const existing = setup({
    debatePlan: async input => {
      singleCalls += 1;
      return { status: 'completed', participants: ['m1'], topics: [], summary: '【结论】可以执行', at: Date.now() };
    }
  });
  const oldTask = existing.tasks.create({
    prompt: '现有协作评审',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    planDebate: 'on'
  });
  await existing.orchestrator.reviewPlanWithDebate(oldTask.taskId, 'r1', {
    planId: 'p1',
    taskId: oldTask.taskId,
    roundId: 'r1',
    plan: dangerPlan
  });
  assert.equal(singleCalls, 1, 'existing 模式不能被子模型门禁全局短路');
});

test('完全权限计划从 plan_ready 直达执行，不经过 awaiting_approval', async () => {
  const lead = planningAdapter('cli:qoder');
  const { tasks, events, orchestrator } = setup({
    adapter: () => lead,
    runPlan: async () => report([
      step('fs.readFile', { path: 'README.md' }, { stepId: 's1' })
    ], { verification: passedChecks })
  });
  const task = await orchestrator.submit({
    prompt: '读取 README 并确认内容',
    permissionPreset: 'danger-full-access',
    workspaceRoot: workspace,
    planDebate: 'off',
    planners: [{ id: 'cli:qoder', label: 'Qoder', adapter: lead }],
    executionPolicy: policy()
  });
  await waitForTaskEvent(events, task.taskId, event =>
    event.type === 'task.updated' && event.task.status === 'executing'
  );

  const statuses = events
    .filter(event => event.type === 'task.updated' && event.task?.taskId === task.taskId)
    .map(event => event.task.status);
  assert.ok(statuses.includes('plan_ready'), '计划必须先落到 plan_ready');
  assert.ok(statuses.includes('executing'), '完全权限必须自动开始执行');
  assert.equal(statuses.includes('awaiting_approval'), false, '完全权限不能暴露审批等待态');
  assert.ok(statuses.indexOf('executing') > statuses.indexOf('plan_ready'), '执行必须发生在计划之后');
  const current = tasks.get(task.taskId);
  if (!['completed', 'failed', 'cancelled'].includes(current.status)) {
    await orchestrator.cancel(task.taskId);
  }
});

test('规划回答被截断时标成截断并自动修正，不当成「没有协议块」', async () => {
  let planningCalls = 0;
  const lead = {
    ...fakeAdapter('cli:qoder'),
    waitForAnswer: async (requestId, snapshot, timeoutMs, sentText = '') => {
      if (sentText.includes('上一份计划没有通过本地校验')) return planFromPrompt(sentText);
      if (sentText.includes('desktop-agent/v1')) {
        planningCalls += 1;
        return TRUNCATED_QODER_PLAN;
      }
      return '目标理解：在工作区写入 Java Hello World。';
    }
  };
  const { tasks, events, orchestrator } = setup({
    adapter: () => lead,
    memberAdapter: id => (id === 'cli:qoder' ? lead : null),
    runPlan: async () => report([
      step('fs.readFile', { path: 'README.md' }, { stepId: 's1' })
    ], { verification: passedChecks })
  });
  const task = await orchestrator.submit({
    prompt: '写一个test.txt里面写出 java程序hello world',
    permissionPreset: 'danger-full-access',
    workspaceRoot: workspace,
    planDebate: 'off',
    planners: [{ id: 'cli:qoder', label: 'Qoder', adapter: lead }],
    executionPolicy: policy()
  });
  await waitForTaskEvent(events, task.taskId, event => event.type === 'plan.ready');

  const invalid = events.find(event => event.type === 'plan.invalid' && event.taskId === task.taskId);
  assert.ok(invalid, '第一次规划必须留下不可执行的决定');
  assert.equal(invalid.cause, 'truncated');
  assert.match(invalid.error, /计划输出被截断/);
  assert.doesNotMatch(invalid.error, /没有找到 desktop-agent\/v1 协议块/);
  assert.equal(planningCalls, 1, '截断只应重出一次计划，不应循环');
  assert.ok(events.some(event =>
    event.type === 'log' && /计划没通过校验/.test(event.message) && /截断/.test(event.message)
  ), '修正轮要把真实原因交给模型');

  const timeline = buildTimeline(events.filter(event => event.taskId === task.taskId));
  const milestone = timeline.find(item => item.kind === 'milestone' && /计划输出不完整/.test(item.text));
  assert.ok(milestone, '时间线必须说明输出不完整');
  assert.doesNotMatch(milestone.text, /计划被拒绝/);

  const current = tasks.get(task.taskId);
  if (!['completed', 'failed', 'cancelled'].includes(current.status)) {
    await orchestrator.cancel(task.taskId);
  }
});

test('单模型高风险计划不再直接 blocked：先人工确认，执行后审核缺口也不阻塞交付', async () => {
  const lead = dangerPlanningAdapter('cli:qoder');
  const { tasks, events, orchestrator } = setup({
    adapter: () => lead,
    runPlan: async () => report([
      step('fs.remove', { path: 'LocalTimeDemo.class' }, { stepId: 's1' }),
      step('test.run', { command: 'npm test' }, { stepId: 's2' })
    ], {
      verification: {
        ...passedChecks,
        // 本轮真的删掉了一个产物：不给 changedPaths 会被当成零改动基线，
        // 测试通过只算 UNKNOWN，任务会按目标缺口再开一轮而不是收尾。
        changedPaths: ['LocalTimeDemo.class']
      }
    }),
    review: async () => ({
      reviewer: '本机规则',
      backend: 'rules',
      verdict: '规则审核通过，未调用模型',
      issues: [],
      needsFix: false,
      modelReview: { model: false, reason: '单模型关闭模型审核', factors: ['risk=L3'] },
      modelReviewRequired: true,
      reviewSkippedReason: '模型审核未执行：单模型关闭模型审核',
      at: Date.now()
    })
  });
  const task = await orchestrator.submit({
    prompt: '删除编译产物并跑测试',
    permissionPreset: 'danger-full-access',
    workspaceRoot: workspace,
    planDebate: 'off',
    planners: [{ id: 'cli:qoder', label: 'Qoder', adapter: lead }],
    executionPolicy: policy()
  });
  assert.equal(
    await waitForTaskStatus(tasks, task.taskId, ['awaiting_approval', 'blocked', 'failed']),
    'awaiting_approval',
    '高风险计划必须停在人工确认，而不是直接 blocked'
  );
  assert.ok(events.some(event =>
    event.type === 'plan.debated' && event.debate.requiredReviewMissing === true
  ));

  const current = tasks.get(task.taskId);
  await orchestrator.approve({
    taskId: current.taskId,
    roundId: current.currentRoundId,
    planId: current.currentPlanId,
    approved: true
  });
  const finalStatus = await waitForTaskStatus(
    tasks,
    task.taskId,
    ['completed', 'failed', 'blocked'],
    5000
  );
  assert.notEqual(finalStatus, 'blocked', '执行后模型审核缺失不能再次把任务打回 blocked');
  assert.ok(events.some(event =>
    event.type === 'review.ready' && event.modelReviewRequired === true
  ), '缺口仍必须如实留在事件里');
  assert.ok(events.some(event =>
    event.type === 'log' && /高风险计划已在审批时由你确认/.test(event.message)
  ), '必须写清模型评审未执行，且不冒充审核通过');
});

test('停住的任务可按用户写下的方案重新规划，原话进入计划请求', async () => {
  const lead = planningAdapter('cli:qoder');
  const { tasks, orchestrator } = setup({
    adapter: () => lead,
    memberAdapter: id => (id === 'cli:qoder' ? lead : null)
  });
  const task = tasks.create({
    prompt: '原任务：写一个 Java 时间程序',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionPolicy: policy()
  });
  tasks.transition(task.taskId, 'blocked');
  const result = await orchestrator.resumeWithInstruction(task.taskId, '不要删除编译产物，保留 .class');
  assert.equal(result.fromStatus, 'blocked');
  assert.equal(tasks.get(task.taskId).status, 'planning');
  const roundId = tasks.get(task.taskId).currentRoundId;
  assert.ok(roundId);
  assert.match(tasks.getRound(roundId).requestText, /不要删除编译产物，保留 \.class/);
  await orchestrator.cancel(task.taskId);
});

test('长任务跨轮推进：A 已写入、B 失败后只修 B，最终交付保留 A 和 B', async () => {
  let planCalls = 0;
  const lead = {
    ...fakeAdapter('cli:qoder'),
    waitForAnswer: async (requestId, snapshot, timeoutMs, sentText = '') => {
      if (!sentText.includes('desktop-agent/v1')) return '目标理解：先写 A，再修 B。';
      planCalls += 1;
      const taskId = /taskId：(\S+)/.exec(sentText)?.[1];
      const roundId = /roundId：(\S+)/.exec(sentText)?.[1];
      assert.ok(taskId && roundId, '计划 prompt 必须带 taskId/roundId');
      const second = planCalls > 1;
      return '```json\n' + JSON.stringify({
        protocol: 'desktop-agent/v1',
        type: 'plan',
        taskId,
        roundId,
        title: second ? '只修复 B' : '先完成 A',
        description: second ? '只重做失败的 B，不重写 A。' : '写入 A 并跑测试。',
        kind: 'implementation',
        steps: [
          {
            id: 's1',
            tool: 'fs.writeFile',
            args: { path: second ? 'b.txt' : 'a.txt', content: second ? 'B' : 'A' },
            description: second ? '写入 B' : '写入 A'
          },
          { id: 's2', tool: 'test.run', args: { command: 'npm test' }, description: '跑测试' }
        ],
        completion: { condition: 'npm test 通过' }
      }) + '\n```';
    }
  };
  const executionPlans = [];
  const { tasks, events, orchestrator } = setup({
    adapter: () => lead,
    memberAdapter: id => (id === 'cli:qoder' ? lead : null),
    runPlan: async plan => {
      executionPlans.push(plan.title);
      const second = plan.title === '只修复 B';
      return report([
        step('fs.writeFile', { path: second ? 'b.txt' : 'a.txt', content: second ? 'B' : 'A' }, { stepId: 's1' }),
        step('test.run', { command: 'npm test' }, {
          stepId: 's2',
          ...(second ? {} : { status: 'failed', verified: false, exitCode: 1 })
        })
      ], {
        verification: second
          ? {
              ...passedChecks,
              changedPaths: ['b.txt'],
              checks: { ...passedChecks.checks, changedFiles: ['b.txt'] }
            }
          : {
              verified: false,
              reasons: ['npm test 失败'],
              changedFiles: 1,
              changedPaths: ['a.txt'],
              checks: {
                compile: { status: 'passed' },
                run: { status: 'skipped' },
                tests: { status: 'failed', exitCode: 1 },
                diagnostics: { status: 'passed', errors: 0, warnings: 0 },
                changedFiles: ['a.txt']
              }
            }
      });
    },
    review: async input => ({
      reviewer: '本机规则',
      backend: 'rules',
      verdict: input.report.verification?.checks?.tests?.status === 'passed' ? '规则审核通过' : '测试失败，需要修复',
      issues: input.report.verification?.checks?.tests?.status === 'passed' ? [] : ['npm test 失败'],
      needsFix: input.report.verification?.checks?.tests?.status !== 'passed',
      modelReview: { model: false, reason: '单模型关闭模型审核', factors: ['risk=L1'] },
      at: Date.now()
    })
  });
  const task = await orchestrator.submit({
    prompt: '先写 A，再修 B，最后 npm test 通过',
    permissionPreset: 'danger-full-access',
    workspaceRoot: workspace,
    planDebate: 'off',
    planners: [{ id: 'cli:qoder', label: 'Qoder', adapter: lead }],
    executionPolicy: policy()
  });
  const finalStatus = await waitForTaskStatus(tasks, task.taskId, ['completed', 'failed', 'blocked'], 10000);
  assert.equal(
    finalStatus,
    'completed',
    `修复轮通过后必须收尾，不能因第一轮失败永久停在目标缺口：${tasks.get(task.taskId).error ?? ''}`
  );
  assert.deepEqual(executionPlans, ['先完成 A', '只修复 B'], '失败修复只重做必要的一轮');
  const reports = events.filter(event => event.type === 'report.ready').map(event => event.report);
  assert.equal(reports.length, 2);
  const changed = new Set(reports.flatMap(item => item.verification?.changedPaths ?? []));
  assert.deepEqual([...changed].sort(), ['a.txt', 'b.txt'], '交付文件要覆盖全部轮次');
  const secondReport = reports[1];
  assert.equal(
    secondReport.results.some(item => item.tool === 'fs.writeFile' && item.args?.path === 'a.txt'),
    false,
    '修复轮不能重写已经完成的 A'
  );
});

test('非完全权限仍停在 awaiting_approval，等待人工确认', async () => {
  const lead = planningAdapter('cli:qoder');
  const { tasks, orchestrator } = setup({ adapter: () => lead });
  const task = await orchestrator.submit({
    prompt: '读取 README 并确认内容',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    planDebate: 'off',
    planners: [{ id: 'cli:qoder', label: 'Qoder', adapter: lead }],
    executionPolicy: policy()
  });
  assert.equal(
    await waitForTaskStatus(tasks, task.taskId, ['awaiting_approval', 'blocked', 'failed']),
    'awaiting_approval'
  );
});

test('完全权限自动启动失败时回到可见的人工审批态', async () => {
  const { tasks, store, events, orchestrator } = setup({
    worktree: async () => {
      throw new Error('worktree boom');
    }
  });
  const task = tasks.create({
    prompt: '自动启动失败兜底',
    permissionPreset: 'danger-full-access',
    workspaceRoot: workspace
  });
  tasks.transition(task.taskId, 'planning');
  const round = tasks.createRound({ taskId: task.taskId, inputType: 'user_prompt', requestText: '' });
  const storedPlan = {
    planId: 'plan-auto-fail',
    taskId: task.taskId,
    roundId: round.roundId,
    plan: {
      protocol: 'desktop-agent/v1',
      type: 'plan',
      taskId: task.taskId,
      roundId: round.roundId,
      title: '自动启动失败',
      description: '让 worktree 创建失败',
      kind: 'implementation',
      steps: [{ id: 's1', tool: 'agent.exec', args: { cli: 'qoder', task: '只读检查' } }],
      completion: { condition: '检查完成' }
    }
  };
  store.insertPlan({
    ...storedPlan,
    contentHash: hashPlan(storedPlan.plan),
    approvalStatus: 'pending',
    createdAt: Date.now()
  });
  tasks.updateRound(round.roundId, { status: 'plan_ready' });
  tasks.patch(task.taskId, { currentPlanId: storedPlan.planId });
  tasks.transition(task.taskId, 'plan_ready');

  orchestrator.autoApprovePlan(task.taskId, round.roundId, storedPlan.planId);
  assert.equal(
    await waitForTaskStatus(tasks, task.taskId, ['awaiting_approval', 'failed']),
    'awaiting_approval'
  );
  assert.ok(events.some(event =>
    event.type === 'log' && /自动批准没有成功/.test(event.message) && /worktree boom/.test(event.message)
  ));
});

test('单模型并行提问只调用主源；existing 模式仍会调用旁听成员', async () => {
  async function run(single) {
    const { tasks, orchestrator } = setup();
    const lead = fakeAdapter('cli:qoder');
    const peer = fakeAdapter('cli:other');
    const task = tasks.create({
      prompt: '并行旁听',
      permissionPreset: 'workspace-write',
      ...(single ? { executionPolicy: policy() } : {}),
      debateAgentIds: ['cli:qoder', 'cli:other']
    });
    tasks.transition(task.taskId, 'planning');
    const round = tasks.createRound({ taskId: task.taskId, inputType: 'user_prompt', requestText: 'q' });
    orchestrator.planningAdapters.set(task.taskId, lead);
    orchestrator.plannerMembers.set(task.taskId, [
      { id: 'cli:qoder', label: 'Qoder', adapter: lead },
      { id: 'cli:other', label: 'Other', adapter: peer }
    ]);
    const controller = new AbortController();
    const runState = {
      controller,
      signal: controller.signal,
      stopped: new Promise(() => {}),
      stop: () => {}
    };
    await orchestrator.askRound(task.taskId, round.roundId, '同一个问题', runState);
    return { lead: lead.calls.length, peer: peer.calls.length };
  }

  assert.deepEqual(await run(true), { lead: 1, peer: 0 });
  assert.deepEqual(await run(false), { lead: 1, peer: 1 });
});

test('恢复按策略主源重建；主源不可用时不退回网页或其他成员', () => {
  const { tasks, orchestrator } = setup({
    memberAdapter: id => id === 'cli:qoder' ? fakeAdapter(id) : null
  });
  const task = tasks.create({
    prompt: '恢复主源',
    permissionPreset: 'workspace-write',
    executionPolicy: policy(),
    debateAgentIds: ['cli:other', 'cli:qoder']
  });
  assert.equal(orchestrator.adapterFor(task.taskId).id, 'cli:qoder');

  const unavailable = setup({ memberAdapter: () => null });
  const missing = unavailable.tasks.create({
    prompt: '主源不可用',
    permissionPreset: 'workspace-write',
    executionPolicy: policy('single-model', 'cli:missing')
  });
  assert.throws(() => unavailable.orchestrator.adapterFor(missing.taskId), /cli:missing|无法重建|不会改用网页/);
});

test('策略任务没有实际规划成员时拒绝提交，不回退默认源', async () => {
  const { orchestrator } = setup();
  await assert.rejects(
    orchestrator.submit({
      prompt: '没有主成员',
      permissionPreset: 'workspace-write',
      executionPolicy: policy()
    }),
    /缺少实际规划成员|避免回退默认源/
  );
  await assert.rejects(
    orchestrator.submit({
      prompt: '主源与成员不一致',
      permissionPreset: 'workspace-write',
      planners: [{ id: 'cli:other', label: 'Other', adapter: fakeAdapter('cli:other') }],
      executionPolicy: policy()
    }),
    /不一致|避免静默换源/
  );
});

test('非单模型任务的计划级审核缺口仍不能 resume 自动放行', async () => {
  const { tasks, store, orchestrator } = setup();
  const task = tasks.create({
    prompt: '计划审核缺口',
    permissionPreset: 'workspace-write'
  });
  tasks.transition(task.taskId, 'blocked');
  store.appendEvent({
    type: 'plan.debated',
    at: Date.now(),
    taskId: task.taskId,
    roundId: 'r1',
    planId: 'p1',
    debate: {
      status: 'skipped',
      topics: [],
      participants: [],
      summary: '',
      requiredReviewMissing: true,
      skippedReason: '单模型关闭方案评审',
      at: Date.now()
    }
  });
  await assert.rejects(orchestrator.resume(task.taskId), /独立模型审核|不能切回协作补审/);
});

test('单模型计划级审核缺口在 resume 时恢复为同一份计划的人工审批', async () => {
  const { tasks, store, orchestrator } = setup();
  const task = tasks.create({
    prompt: '单模型高风险计划',
    permissionPreset: 'workspace-write',
    executionPolicy: policy()
  });
  tasks.transition(task.taskId, 'planning');
  const round = tasks.createRound({ taskId: task.taskId, inputType: 'user_prompt', requestText: '' });
  const storedPlan = {
    planId: 'plan-single-gap',
    taskId: task.taskId,
    roundId: round.roundId,
    plan: {
      protocol: 'desktop-agent/v1',
      type: 'plan',
      taskId: task.taskId,
      roundId: round.roundId,
      title: '清理编译产物',
      description: '删除构建产物并验证源文件仍在',
      kind: 'implementation',
      steps: [{ id: 's1', tool: 'fs.remove', args: { path: 'LocalTimeDemo.class' } }],
      completion: { condition: '源文件仍存在' }
    }
  };
  store.insertPlan({
    ...storedPlan,
    contentHash: hashPlan(storedPlan.plan),
    approvalStatus: 'pending',
    createdAt: Date.now()
  });
  tasks.patch(task.taskId, { currentPlanId: storedPlan.planId });
  tasks.updateRound(round.roundId, { status: 'plan_ready' });
  tasks.transition(task.taskId, 'plan_ready');
  tasks.transition(task.taskId, 'blocked');
  store.appendEvent({
    type: 'plan.debated',
    at: Date.now(),
    taskId: task.taskId,
    roundId: round.roundId,
    planId: storedPlan.planId,
    debate: {
      status: 'skipped',
      topics: [],
      participants: [],
      summary: '',
      requiredReviewMissing: true,
      skippedReason: '单模型关闭方案评审',
      at: Date.now()
    }
  });

  await orchestrator.resume(task.taskId);
  assert.equal(tasks.get(task.taskId).status, 'awaiting_approval');
  assert.equal(store.getPlan(storedPlan.planId).approvalStatus, 'pending');
});

test('非单模型任务的执行级审核缺口仍拦住接受未验证、继续修复、再来一轮和重判收尾', async () => {
  const { tasks, store, orchestrator } = setup();
  const task = tasks.create({
    prompt: '执行审核缺口',
    permissionPreset: 'workspace-write'
  });
  for (const status of ['planning', 'plan_ready', 'awaiting_approval', 'executing', 'verifying', 'report_pending']) {
    tasks.transition(task.taskId, status);
  }
  store.appendEvent({
    type: 'review.ready',
    at: Date.now(),
    taskId: task.taskId,
    roundId: 'r1',
    reviewer: 'rules',
    backend: 'rules',
    verdict: '规则审核通过，未调用模型',
    issues: [],
    needsFix: false,
    modelReview: { model: false, reason: '单模型关闭模型审核', factors: ['risk=L3'] },
    modelReviewRequired: true,
    reviewSkippedReason: '模型审核未执行：单模型关闭模型审核'
  });
  await assert.rejects(orchestrator.acceptUnverified(task.taskId), /独立模型审核|不能切回协作补审/);
  await assert.rejects(orchestrator.resumeRepair(task.taskId), /独立模型审核|不能切回协作补审/);
  await assert.rejects(orchestrator.continueWithUserInstruction(task.taskId, '继续'), /独立模型审核|不能切回协作补审/);
  await assert.rejects(orchestrator.recheckVerification(task.taskId), /独立模型审核|不能切回协作补审/);
});

test('单模型执行级审核缺口不再拦住接受未验证', async () => {
  const { tasks, store, orchestrator } = setup();
  const task = tasks.create({
    prompt: '单模型执行审核缺口',
    permissionPreset: 'workspace-write',
    executionPolicy: policy()
  });
  for (const status of ['planning', 'plan_ready', 'awaiting_approval', 'executing', 'verifying', 'report_pending']) {
    tasks.transition(task.taskId, status);
  }
  store.appendEvent({
    type: 'review.ready',
    at: Date.now(),
    taskId: task.taskId,
    roundId: 'r1',
    reviewer: 'rules',
    backend: 'rules',
    verdict: '规则审核通过，未调用模型',
    issues: [],
    needsFix: false,
    modelReview: { model: false, reason: '单模型关闭模型审核', factors: ['risk=L3'] },
    modelReviewRequired: true,
    reviewSkippedReason: '模型审核未执行：单模型关闭模型审核'
  });
  await orchestrator.acceptUnverified(task.taskId);
  assert.equal(tasks.get(task.taskId).status, 'completed');
});

test('历史投影保留必需审核缺口，不会显示成审核通过', () => {
  const taskId = 'task-history-gap';
  const result = projectEngineeringCollaborationResult({
    taskId,
    events: [{
      type: 'review.ready',
      at: Date.now(),
      taskId,
      roundId: 'r1',
      reviewer: 'rules',
      backend: 'rules',
      verdict: '规则审核通过，未调用模型',
      issues: [],
      needsFix: false,
      modelReview: { model: false, reason: '单模型关闭模型审核', factors: ['risk=L3'] },
      modelReviewRequired: true,
      reviewSkippedReason: '模型审核未执行：单模型关闭模型审核'
    }]
  });
  assert.equal(result.reviews[0].modelReviewRequired, true);
  assert.equal(result.reviews[0].modelReview?.model, false);
  assert.match(result.reviews[0].skippedReason ?? '', /模型审核未执行/);
});

test('显式多视角要求会被识别为单模型冲突，普通任务不误拦', () => {
  assert.equal(requiresMultiView('请用多个模型分别给出独立意见'), true);
  assert.equal(requiresMultiView('这个问题需要多视角比较'), true);
  assert.equal(requiresMultiView('找第二个模型复核一下'), true);
  assert.equal(requiresMultiView('帮我分析这个函数的性能瓶颈'), false);
  assert.equal(requiresMultiView('修复登录页的空指针并补测试'), false);
});

test('单模型会话不派发辩论和追加研究；现有模式仍会调用两者', async () => {
  const summary = '【结论】版本需要进一步确认\n【一致】都提到同一项目\n【分歧】版本号说法不同\n【存疑】缺少仓库标签\n【辩题】哪个版本才是当前发布版？\n【待补】具体版本号是多少？';

  async function run(profile) {
    const asked = [];
    let debateCalls = 0;
    const channels = [
      conversationChannel('a', input => {
        asked.push(input.question);
        return answer(summary);
      }),
      conversationChannel('b', input => {
        asked.push(input.question);
        return answer(summary);
      })
    ];
    const { runner } = conversationRunner(channels, {
      fusionEnabled: true,
      poolFor: () => conversationPool(channels),
      runDebate: async () => {
        debateCalls += 1;
        return { debateId: 'd1', status: 'completed', rounds: [] };
      }
    });
    const conversation = await runner.start({
      text: '帮我分析这两种方案哪种更稳妥，有哪些分歧',
      executionConfig: {
        executionMode: 'web',
        leadAgentId: 'a',
        debateMode: 'on',
        followUpRounds: 2,
        ...(profile ? { collaborationProfile: profile } : {})
      }
    });
    await settleConversation(runner, conversation.conversationId);
    return {
      debateCalls,
      followUpCalls: asked.filter(question => question.includes('请直接回答这几点')).length,
      totalAsks: asked.length
    };
  }

  const single = await run('single-model');
  assert.equal(single.debateCalls, 0, '单模型不得派发会话辩论');
  assert.equal(single.followUpCalls, 0, '单模型不得派发追加研究');

  const existing = await run(undefined);
  assert.equal(existing.debateCalls, 1, '现有协作模式仍应派发辩论，证明关闭门禁不是全局短路');
  assert.ok(existing.followUpCalls > 0, '现有协作模式仍应派发追加研究，证明单模型关闭的是真实调用');
  assert.ok(existing.totalAsks > single.totalAsks, '单模型的实际 adapter 调用应少于现有模式');
});

test('会话转交工程时传单模型策略并关闭方案辩论', async () => {
  const handed = [];
  const { runner } = conversationRunner([conversationChannel('a', () => answer('ok'))], {
    submitWorkspace: async input => {
      handed.push(input);
      return {
        taskId: 'task-single-model-handoff',
        prompt: input.prompt,
        permissionPreset: input.permissionPreset,
        status: 'planning',
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
    }
  });
  const conversation = await runner.start({
    text: '按这个方案修改实现并补测试',
    workspaceMode: 'engineering',
    workspaceRoot: workspace,
    permissionPreset: 'workspace-write',
    taskKindOverride: 'implement',
    executionConfig: {
      executionMode: 'web',
      leadAgentId: 'a',
      debateMode: 'on',
      collaborationProfile: 'single-model'
    }
  });
  await settleConversation(runner, conversation.conversationId);
  assert.equal(handed.length, 1);
  assert.equal(handed[0].executionConfig?.collaborationProfile, 'single-model');
  assert.equal(handed[0].planDebate, 'off');
  assert.equal(handed[0].collaborationPlan, undefined, '单模型不应生成协作规划建议');
});

test('两条工程入口与审核回调都在候选探活前读取同一策略', () => {
  const source = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');
  assert.ok(source.includes('effectivePolicyForTask('));
  assert.equal(
    (source.match(/requiresMultiView\(input\.prompt\)/g) ?? []).length,
    2,
    '独立提交与会话转交都必须拦下显式多视角冲突'
  );
  const reviewStart = source.indexOf('review: async (report, plan, task, taskSignal) => {');
  const singleBranch = source.indexOf('if (singleModelTask(task))', reviewStart);
  const probe = source.indexOf('await debateCandidates(', reviewStart);
  assert.ok(reviewStart >= 0 && singleBranch > reviewStart && probe > singleBranch,
    '单模型必须在审核候选探活之前分支');
  const conversation = readFileSync(new URL('../src/main/conversation-runner.ts', import.meta.url), 'utf8');
  assert.ok(conversation.includes("isSingleModelProfile(executionConfig.collaborationProfile)"));
});

