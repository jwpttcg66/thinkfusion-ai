/**
 * 旁听收尾后才进入计划/评审（回归）。
 *
 * 真机问题：主导几秒就返回计划，方案评审立即开始，但旁听模型还在输出；
 * 界面同时显示「评审中」和「输出中」。这里锁定顺序：
 * 所有旁听先 answered/failed，再出现 plan.ready。
 *
 * Run with: npm run test:peer-settle
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { AgentStore } from '../out-test/main/store.js';
import { TaskManager } from '../out-test/main/task-manager.js';
import { AgentOrchestrator } from '../out-test/main/orchestrator.js';
import { ContextLimitError } from '../out-test/main/adapters/browser/page-driver.js';
import { SubAgentPlanningAdapter } from '../out-test/main/execution/subagent-planning-adapter.js';
import { isLive, projectTaskMembers } from '../out-test/shared/task-stream.js';
import { buildTaskConversation } from '../out-test/shared/task-conversation.js';
import { projectTaskView } from '../out-test/shared/task-view.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-peer-settle-'));
const store = new AgentStore(path.join(dir, 'agent-store.json'));
const events = [];
const tasks = new TaskManager(store, event => events.push(event));
const workspace = path.join(dir, 'workspace');
fs.mkdirSync(workspace, { recursive: true });

function snapshot() {
  return {
    messageCount: 0,
    lastText: '',
    url: 'stub://',
    capturedAt: Date.now(),
    conversationText: '',
    composerText: ''
  };
}

function planFromPrompt(prompt) {
  const taskId = /taskId：(\S+)/.exec(prompt)?.[1];
  const roundId = /roundId：(\S+)/.exec(prompt)?.[1];
  assert.ok(taskId && roundId, 'prompt 必须带 taskId/roundId');
  return '```json\n' + JSON.stringify({
    protocol: 'desktop-agent/v1',
    type: 'plan',
    taskId,
    roundId,
    title: '旁听收尾测试',
    description: '只读一个文件，不执行。',
    kind: 'implementation',
    steps: [{ id: 's1', tool: 'fs.readFile', args: { path: 'package.json' }, description: '读文件' }],
    completion: { condition: '读到文件' }
  }) + '\n```';
}

function adapter(label, delayMs, textOf) {
  return {
    siteLabel: label,
    concurrent: true,
    getStatus: async () => ({
      url: `stub://${label}`,
      pageReady: true,
      loggedIn: true,
      hasInput: true,
      hasSendButton: true,
      generating: false,
      messageCount: 0
    }),
    sendMessage: async (text, requestId, onDelta) => {
      onDelta?.({ text: '…', mode: 'snapshot' });
      return {
        submitted: true,
        snapshotBefore: snapshot(),
        method: 'stub',
        signals: [],
        waitedMs: 0
      };
    },
    waitForAnswer: async (requestId, snap, timeoutMs, sentText = '') => {
      await new Promise(resolve => setTimeout(resolve, delayMs));
      return sentText.includes('desktop-agent/v1') ? textOf(sentText) : `目标理解：${sentText}`;
    },
    newConversation: async () => ({ ok: true, method: 'stub' }),
    cancelWait: () => {}
  };
}

test('旁听未收尾时不进入 plan.ready', async () => {
  const lead = adapter('lead', 5, planFromPrompt);
  const peer = adapter('peer', 220, () => '旁听完成');
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => lead,
    emit: event => events.push(event),
    dbPath: () => path.join(dir, 'journal.json')
  });

  const task = await orchestrator.submit({
    prompt: '只看一下 package.json',
    permissionPreset: 'read-only',
    workspaceRoot: workspace,
    planDebate: 'off',
    planners: [
      { id: 'lead', label: '主导', adapter: lead },
      { id: 'peer', label: '旁听', adapter: peer }
    ]
  });

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const status = tasks.get(task.taskId).status;
    if (status === 'plan_ready' || status === 'awaiting_approval' || status === 'failed') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }

  assert.ok(['plan_ready', 'awaiting_approval'].includes(tasks.get(task.taskId).status));
  const peerAnswered = events.find(event =>
    event.type === 'round.peer' && event.memberId === 'peer' && event.status === 'answered'
  );
  const planReady = events.find(event => event.type === 'plan.ready' && event.taskId === task.taskId);
  assert.ok(peerAnswered, '旁听必须有 answered 事件');
  assert.ok(planReady, '必须生成计划');
  assert.ok(
    peerAnswered.at <= planReady.at,
    `旁听 answered(${peerAnswered.at}) 必须早于 plan.ready(${planReady.at})`
  );
  // 旁听在 220ms 后才回答；如果提前返回，plan.ready 会在 200ms 内出现。
  assert.ok(planReady.at - task.createdAt >= 150, 'plan.ready 不能早于旁听收尾');
});

test('网页规划的 onPartial 能重置看门狗，活跃长回答不会被误判静默', async () => {
  let partials = 0;
  const lead = {
    ...adapter('web', 0, planFromPrompt),
    sendMessage: async () => ({
      submitted: true,
      snapshotBefore: snapshot(),
      method: 'stub',
      signals: [],
      waitedMs: 0
    }),
    waitForAnswer: async (...args) => {
      const sentText = args[3] ?? '';
      const onPartial = args[5];
      for (let index = 0; index < 6; index += 1) {
        onPartial?.(`片段${String(index)}`);
        partials += 1;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      return sentText.includes('desktop-agent/v1') ? planFromPrompt(sentText) : `目标理解：${sentText}`;
    }
  };
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => lead,
    emit: event => events.push(event),
    dbPath: () => path.join(dir, 'journal.json'),
    planningIdleMs: 70
  });
  const task = await orchestrator.submit({
    prompt: '网页持续输出测试',
    permissionPreset: 'read-only',
    workspaceRoot: workspace,
    planDebate: 'off',
    planners: [{ id: 'web', label: '网页', adapter: lead }]
  });
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const status = tasks.get(task.taskId).status;
    if (['plan_ready', 'awaiting_approval', 'failed'].includes(status)) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(partials > 0, '编排器必须把 onPartial 传给网页适配器');
  assert.ok(['plan_ready', 'awaiting_approval'].includes(tasks.get(task.taskId).status));
});


function streamingAdapter(label, totalMs, textOf) {
  return {
    ...adapter(label, 0, textOf),
    streamIdleTimeout: true,
    sendMessage: async (text, requestId, onDelta) => {
      // 在 waitForAnswer 之前持续吐字；总时长远超 planningIdleMs。
      void (async () => {
        for (let index = 0; index < 8; index += 1) {
          onDelta?.({ text: `块${String(index)}`, mode: 'snapshot' });
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      })();
      return {
        submitted: true,
        snapshotBefore: snapshot(),
        method: 'stub',
        signals: [],
        waitedMs: 0
      };
    },
    waitForAnswer: async (requestId, snap, timeoutMs, sentText = '') => {
      await new Promise(resolve => setTimeout(resolve, totalMs));
      return sentText.includes('desktop-agent/v1') ? textOf(sentText) : `目标理解：${sentText}`;
    }
  };
}

test('网页 onPartial 重复同一文本不能无限重置规划看门狗', async () => {
  const lead = {
    ...adapter('web', 0, planFromPrompt),
    sendMessage: async () => ({
      submitted: true,
      snapshotBefore: snapshot(),
      method: 'stub',
      signals: [],
      waitedMs: 0
    }),
    waitForAnswer: async (...args) => {
      const onPartial = args[5];
      for (let index = 0; index < 10; index += 1) {
        onPartial?.('没有变化的同一段');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      return planFromPrompt(args[3] ?? '');
    }
  };
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => lead,
    emit: event => events.push(event),
    dbPath: () => path.join(dir, 'journal.json'),
    planningIdleMs: 70
  });
  const task = await orchestrator.submit({
    prompt: '网页静默测试',
    permissionPreset: 'read-only',
    workspaceRoot: workspace,
    planDebate: 'off',
    planners: [{ id: 'web', label: '网页', adapter: lead }]
  });
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const status = tasks.get(task.taskId).status;
    if (['plan_ready', 'awaiting_approval', 'failed'].includes(status)) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(tasks.get(task.taskId).status, 'interrupted');
  assert.match(tasks.get(task.taskId).error ?? '', /没有输出/);
  const finished = events.find(event => event.type === 'task.model.call.finished' && event.taskId === task.taskId);
  assert.equal(finished?.status, 'timeout');
  assert.match(finished?.error ?? '', /没有输出/);
});
test('规划看门狗按「无输出」计时：持续吐字时不因总时长被杀', async () => {
  const lead = streamingAdapter('lead', 180, planFromPrompt);
  const peer = streamingAdapter('peer', 180, () => '旁听完成');
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => lead,
    emit: event => events.push(event),
    dbPath: () => path.join(dir, 'journal.json'),
    planningIdleMs: 70
  });
  const task = await orchestrator.submit({
    prompt: '持续输出测试',
    permissionPreset: 'read-only',
    workspaceRoot: workspace,
    planDebate: 'off',
    planners: [
      { id: 'lead', label: '主导', adapter: lead },
      { id: 'peer', label: '旁听', adapter: peer }
    ]
  });
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const status = tasks.get(task.taskId).status;
    if (['plan_ready', 'awaiting_approval', 'failed'].includes(status)) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.notEqual(tasks.get(task.taskId).status, 'failed', '持续输出不应触发规划超时');
  assert.ok(['plan_ready', 'awaiting_approval'].includes(tasks.get(task.taskId).status));
});

test('声明自管超时的非流式适配器不再套外层静默看门狗', async () => {
  const lead = {
    ...adapter('cli', 180, planFromPrompt),
    streamIdleTimeout: true
  };
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => lead,
    emit: event => events.push(event),
    dbPath: () => path.join(dir, 'journal.json'),
    planningIdleMs: 70
  });
  const task = await orchestrator.submit({
    prompt: '非流式自管超时',
    permissionPreset: 'read-only',
    workspaceRoot: workspace,
    planDebate: 'off',
    planners: [{ id: 'cli', label: 'CLI', adapter: lead }]
  });
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const status = tasks.get(task.taskId).status;
    if (['plan_ready', 'awaiting_approval', 'failed', 'interrupted'].includes(status)) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(['plan_ready', 'awaiting_approval'].includes(tasks.get(task.taskId).status));
});

test('主导与旁听各记一次真实调用，已知与未知 Token 不混算', async () => {
  const lead = {
    ...adapter('cloud-lead', 0, planFromPrompt),
    sourceType: 'cloud',
    callMeta: () => ({
      usage: { inputTokens: 100, outputTokens: 20 },
      reasoning: '思考',
      providerId: 'cloud',
      modelId: 'glm-test'
    })
  };
  const peer = {
    ...adapter('cli-peer', 0, () => '旁听'),
    sourceType: 'cli',
    callMeta: () => ({ usage: null, reasoning: '过程' })
  };
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => lead,
    emit: event => {
      events.push(event);
      store.appendEvent(event);
    },
    dbPath: () => path.join(dir, 'journal.json')
  });
  const task = await orchestrator.submit({
    prompt: '调用记账测试',
    permissionPreset: 'read-only',
    workspaceRoot: workspace,
    planDebate: 'off',
    planners: [
      { id: 'lead', label: '主导', adapter: lead },
      { id: 'peer', label: '旁听', adapter: peer }
    ]
  });
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (['plan_ready', 'awaiting_approval', 'failed'].includes(tasks.get(task.taskId).status)) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const calls = store.listEvents(task.taskId).filter(event =>
    event.type === 'task.model.call.started' || event.type === 'task.model.call.finished'
  );
  assert.equal(calls.filter(event => event.type === 'task.model.call.started').length, 3);
  assert.equal(calls.filter(event => event.type === 'task.model.call.finished').length, 3);
  assert.deepEqual([...new Set(calls.map(event => event.purpose))].sort(), ['goal_analysis', 'planning']);
  assert.deepEqual(
    [...new Set(calls.map(event => event.participantId))].sort(),
    ['lead', 'peer']
  );
  const all = store.listEvents(task.taskId);
  const stageEvents = all.filter(event => event.type.startsWith('cycle.stage.'));
  assert.equal(stageEvents.filter(event => event.stage === 'GOAL_REASONING' && event.type === 'cycle.stage.completed').length, 1);
  assert.ok(stageEvents.some(event => event.stage === 'ANALYSIS' && event.type === 'cycle.stage.skipped' && event.reason));
  const planningStart = all.findIndex(event => event.type === 'cycle.stage.started' && event.stage === 'PLANNING');
  const planningCall = all.findIndex(event => event.type === 'task.model.call.started' && event.purpose === 'planning');
  assert.ok(planningStart >= 0 && planningStart < planningCall, '规划开始必须先于实际规划调用');
  const view = tasks.budgetView(task.taskId);
  assert.equal(view.state.usage.modelCalls, 3);
  assert.equal(view.state.usage.tokens, null);
});

test('排队中的规划超时后，队列释放也不得再发模型请求', async () => {
  const sentTaskIds = [];
  const shared = {
    ...adapter('shared-web', 0, planFromPrompt),
    concurrent: false,
    sendMessage: async (text, requestId) => {
      const taskId = /taskId：(\S+)/.exec(text)?.[1];
      sentTaskIds.push(taskId);
      return { submitted: true, snapshotBefore: snapshot(), method: 'stub', signals: [], waitedMs: 0 };
    },
    waitForAnswer: async (...args) => {
      const sentText = args[3] ?? '';
      const taskId = /taskId：(\S+)/.exec(sentText)?.[1];
      const onPartial = args[5];
      if (taskId === firstTaskId) {
        for (let index = 0; index < 12; index += 1) {
          onPartial?.(`active-${String(index)}`);
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      }
      return sentText.includes('desktop-agent/v1') ? planFromPrompt(sentText) : `目标理解：${sentText}`;
    },
    cancelWait: () => {}
  };
  let firstTaskId = '';
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => shared,
    emit: event => events.push(event),
    dbPath: () => path.join(dir, 'journal.json'),
    planningIdleMs: 80
  });
  const first = await orchestrator.submit({
    prompt: '排队超时：第一任务', permissionPreset: 'read-only', workspaceRoot: workspace,
    planDebate: 'off', planners: [{ id: 'web', label: '网页', adapter: shared }]
  });
  firstTaskId = first.taskId;
  const firstDeadline = Date.now() + 1000;
  while (Date.now() < firstDeadline && !sentTaskIds.includes(firstTaskId)) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(sentTaskIds.includes(firstTaskId), '第一任务必须进入页面队列');
  const second = await orchestrator.submit({
    prompt: '排队超时：第二任务', permissionPreset: 'read-only', workspaceRoot: workspace,
    planDebate: 'off', planners: [{ id: 'web', label: '网页', adapter: shared }]
  });
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && tasks.get(second.taskId).status !== 'interrupted') {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(tasks.get(second.taskId).status, 'interrupted');
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(sentTaskIds.includes(second.taskId), false, '排队超时后不得迟到发送');
  assert.equal(events.some(event => event.type === 'task.model.call.started' && event.taskId === second.taskId), false);
});

test('适配器忽略取消时，外层规划超时仍要有界发出 timeout 终态', async () => {
  const stuck = {
    ...adapter('stuck-web', 0, planFromPrompt),
    concurrent: false,
    waitForAnswer: async () => new Promise(() => {}),
    cancelWait: () => {}
  };
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => stuck,
    emit: event => events.push(event),
    dbPath: () => path.join(dir, 'journal.json'),
    planningIdleMs: 50
  });
  const task = await orchestrator.submit({
    prompt: '有界超时', permissionPreset: 'read-only', workspaceRoot: workspace,
    planDebate: 'off', planners: [{ id: 'web', label: '网页', adapter: stuck }]
  });
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline && tasks.get(task.taskId).status !== 'interrupted') {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(tasks.get(task.taskId).status, 'interrupted');
  const finished = events.find(event => event.type === 'task.model.call.finished' && event.taskId === task.taskId);
  assert.equal(finished?.status, 'timeout');
});

test('上下文重置不结算时，规划超时仍释放页面队列', async () => {
  const sentTaskIds = [];
  let hangReset = true;
  const shared = {
    ...adapter('reset-web', 0, planFromPrompt),
    concurrent: false,
    sendMessage: async (text, requestId) => {
      sentTaskIds.push(/taskId：(\S+)/.exec(text)?.[1]);
      return { submitted: true, snapshotBefore: snapshot(), method: 'stub', signals: [], waitedMs: 0 };
    },
    waitForAnswer: async (_requestId, _snap, _timeoutMs, sentText = '') => {
      if (hangReset) throw new ContextLimitError('reset-web');
      return sentText.includes('desktop-agent/v1') ? planFromPrompt(sentText) : `目标理解：${sentText}`;
    },
    newConversation: async () => hangReset
      ? new Promise(() => {})
      : { ok: true, method: 'stub' },
    cancelWait: () => {}
  };
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => shared,
    emit: event => events.push(event),
    dbPath: () => path.join(dir, 'journal.json'),
    planningIdleMs: 50
  });
  const first = await orchestrator.submit({
    prompt: '重置挂住：第一任务', permissionPreset: 'read-only', workspaceRoot: workspace,
    planDebate: 'off', planners: [{ id: 'web', label: '网页', adapter: shared }]
  });
  const firstDeadline = Date.now() + 1000;
  while (Date.now() < firstDeadline && tasks.get(first.taskId).status !== 'interrupted') {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(tasks.get(first.taskId).status, 'interrupted');
  hangReset = false;
  const second = await orchestrator.submit({
    prompt: '重置挂住：第二任务', permissionPreset: 'read-only', workspaceRoot: workspace,
    planDebate: 'off', planners: [{ id: 'web', label: '网页', adapter: shared }]
  });
  const secondDeadline = Date.now() + 1000;
  while (Date.now() < secondDeadline && !['plan_ready', 'awaiting_approval', 'failed'].includes(tasks.get(second.taskId).status)) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(sentTaskIds.includes(second.taskId), '页面队列必须释放，第二个任务要真正发送');
  assert.ok(['plan_ready', 'awaiting_approval'].includes(tasks.get(second.taskId).status));
});

test('取消适配器同步抛错不能阻止规划 timeout 收口', async () => {
  const stuck = {
    ...adapter('cancel-throws-web', 0, planFromPrompt),
    concurrent: false,
    waitForAnswer: async () => new Promise(() => {}),
    cancelWait: () => { throw new Error('cancel boom'); }
  };
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => stuck,
    emit: event => events.push(event),
    dbPath: () => path.join(dir, 'journal.json'),
    planningIdleMs: 50
  });
  const task = await orchestrator.submit({
    prompt: '取消抛错', permissionPreset: 'read-only', workspaceRoot: workspace,
    planDebate: 'off', planners: [{ id: 'web', label: '网页', adapter: stuck }]
  });
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline && tasks.get(task.taskId).status !== 'interrupted') {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(tasks.get(task.taskId).status, 'interrupted');
  const finished = events.find(event => event.type === 'task.model.call.finished' && event.taskId === task.taskId);
  assert.equal(finished?.status, 'timeout');
});

test('V4 目标优先：先把用户原话交给主导模型，再用真实回复生成计划', async () => {
  const question = '请分析这个工程并给出方案';
  const leadResponse = '主导模型回复：先读 README，再比较两种方案。';
  const calls = [];
  const lead = {
    ...adapter('goal-first-lead', 0, planFromPrompt),
    sendMessage: async (text, requestId) => {
      calls.push({ text, requestId });
      return { submitted: true, snapshotBefore: snapshot(), method: 'stub', signals: [], waitedMs: 0 };
    },
    waitForAnswer: async (...args) => {
      const text = args[3] ?? '';
      return text.includes('desktop-agent/v1') ? planFromPrompt(text) : leadResponse;
    }
  };
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => lead,
    emit: event => events.push(event),
    dbPath: () => path.join(dir, 'journal.json')
  });
  const task = await orchestrator.submit({
    prompt: question,
    permissionPreset: 'read-only',
    workspaceRoot: workspace,
    planDebate: 'off',
    planners: [{ id: 'lead', label: '主导', adapter: lead }]
  });
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !['plan_ready', 'awaiting_approval', 'failed'].includes(tasks.get(task.taskId).status)) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(['plan_ready', 'awaiting_approval'].includes(tasks.get(task.taskId).status));
  assert.equal(calls.length, 2, '目标理解与计划生成必须是两次真实调用');
  assert.equal(calls[0].text, question, '第一跳必须逐字发送用户原话');
  assert.doesNotMatch(calls[0].text, /desktop-agent\/v1|你是本地 ThinkFusion/);
  assert.match(calls[1].text, /desktop-agent\/v1/);
  assert.ok(calls[1].text.includes(leadResponse), '第二跳必须基于主导模型的真实回复');
  const started = events.filter(event => event.type === 'task.model.call.started' && event.taskId === task.taskId);
  assert.deepEqual(started.map(event => event.purpose), ['goal_analysis', 'planning']);
  assert.equal(started[0].inputChars, question.length);
  assert.equal(started[0].inputHash, createHash('sha256').update(question).digest('hex'));
  assert.equal(started[1].leadResponseHash, createHash('sha256').update(leadResponse).digest('hex'));
  const leadCard = projectTaskMembers(events.filter(event => event.taskId === task.taskId))
    .find(member => member.memberId === 'lead');
  assert.equal(leadCard?.status, 'completed', '两跳都结束后主导成员不能仍显示输出中');
  assert.equal(leadCard?.text, leadResponse, '成员卡保留主导模型对目标的回复，不把计划原文冒充回答');
  assert.equal(isLive(projectTaskView(events.filter(event => event.taskId === task.taskId)).live), false,
    '第二跳 finished 后 live 必须收口');
});

test('CLI 主导第一跳只收原话，第二跳才收计划契约与真实回复', async () => {
  const question = 'CLI 请先理解这个目标，再给出方案';
  const response = 'CLI 主导回复：先核对入口，再拆分实施。';
  const calls = [];
  const agent = {
    id: 'cli:qoder', label: 'Qoder CLI', sourceType: 'cli',
    health: async () => ({ available: true }),
    ask: async task => {
      calls.push(task);
      return {
        text: task.question.includes('desktop-agent/v1') ? planFromPrompt(task.question) : response,
        usage: null,
        reasoning: 'CLI 推理'
      };
    },
    cancel: () => {}
  };
  const lead = new SubAgentPlanningAdapter(agent);
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => lead,
    emit: event => events.push(event),
    dbPath: () => path.join(dir, 'journal.json')
  });
  const task = await orchestrator.submit({
    prompt: question,
    permissionPreset: 'read-only',
    workspaceRoot: workspace,
    planDebate: 'off',
    planners: [{ id: 'cli:qoder', label: 'Qoder CLI', adapter: lead }]
  });
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !['plan_ready', 'awaiting_approval', 'failed'].includes(tasks.get(task.taskId).status)) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(['plan_ready', 'awaiting_approval'].includes(tasks.get(task.taskId).status));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].question, question);
  assert.equal(calls[0].system, undefined);
  assert.equal(calls[0].context, undefined);
  assert.match(calls[1].question, /desktop-agent\/v1/);
  assert.ok(calls[1].question.includes(response));
});

test('Provider 第一跳不准备上下文，第二跳才注入系统与历史上下文', async () => {
  const question = 'Provider 请先理解目标';
  const response = 'Provider 主导回复：先读取相关文件。';
  const calls = [];
  const prepared = [];
  const base = {
    ...adapter('provider-goal', 0, planFromPrompt),
    waitForAnswer: async (...args) => {
      const text = args[3] ?? '';
      return text.includes('desktop-agent/v1') ? planFromPrompt(text) : response;
    }
  };
  const lead = {
    ...base,
    sourceType: 'cloud',
    contextMeta: { providerId: 'cloud', modelId: 'test-model' },
    sendMessage: async (text, requestId) => {
      calls.push({ text, context: undefined });
      return base.sendMessage(text, requestId);
    },
    withContext: context => {
      const wrapped = {
        ...base,
        sendMessage: async (text, requestId) => {
          calls.push({ text, context });
          return base.sendMessage(text, requestId);
        }
      };
      return wrapped;
    }
  };
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => lead,
    emit: event => events.push(event),
    dbPath: () => path.join(dir, 'journal.json'),
    contextManager: {
      prepare: async input => {
        prepared.push(input);
        return { systemLines: ['系统约束'], contextLines: ['历史上下文'] };
      }
    }
  });
  const task = await orchestrator.submit({
    prompt: question,
    permissionPreset: 'read-only',
    workspaceRoot: workspace,
    planDebate: 'off',
    planners: [{ id: 'cloud:test', label: 'Cloud', adapter: lead }]
  });
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !['plan_ready', 'awaiting_approval', 'failed'].includes(tasks.get(task.taskId).status)) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(['plan_ready', 'awaiting_approval'].includes(tasks.get(task.taskId).status));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].text, question);
  assert.equal(calls[0].context, undefined);
  assert.deepEqual(calls[1].context, { system: ['系统约束'], context: ['历史上下文'] });
  assert.equal(prepared.length, 1);
  assert.match(prepared[0].question, /desktop-agent\/v1/);
  assert.ok(prepared[0].question.includes(response));
});

test('主导第一跳空回复时明确失败，不发起计划调用', async () => {
  const calls = [];
  const lead = {
    ...adapter('empty-goal', 0, planFromPrompt),
    sendMessage: async text => {
      calls.push(text);
      return { submitted: true, snapshotBefore: snapshot(), method: 'stub', signals: [], waitedMs: 0 };
    },
    waitForAnswer: async () => ''
  };
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => lead,
    emit: event => events.push(event),
    dbPath: () => path.join(dir, 'journal.json')
  });
  const task = await orchestrator.submit({
    prompt: '空回复测试',
    permissionPreset: 'read-only',
    workspaceRoot: workspace,
    planDebate: 'off',
    planners: [{ id: 'lead', label: '主导', adapter: lead }]
  });
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && tasks.get(task.taskId).status !== 'failed') {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(tasks.get(task.taskId).status, 'failed');
  assert.equal(calls.length, 1);
  assert.deepEqual(events
    .filter(event => event.type === 'task.model.call.started' && event.taskId === task.taskId)
    .map(event => event.purpose), ['goal_analysis']);
  assert.ok(events.some(event => event.type === 'round.peer'
    && event.taskId === task.taskId
    && event.purpose === 'goal_analysis'
    && event.status === 'failed'), '空回复必须在目标理解成员卡上明确失败');
});

test('主导第一跳取消时不发起计划调用，并结算为 cancelled', async () => {
  const calls = [];
  const lead = {
    ...adapter('cancel-goal', 0, planFromPrompt),
    sendMessage: async text => {
      calls.push(text);
      return { submitted: true, snapshotBefore: snapshot(), method: 'stub', signals: [], waitedMs: 0 };
    },
    waitForAnswer: async () => new Promise(() => {}),
    cancelWait: () => {}
  };
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => lead,
    emit: event => events.push(event),
    dbPath: () => path.join(dir, 'journal.json')
  });
  const task = await orchestrator.submit({
    prompt: '取消测试',
    permissionPreset: 'read-only',
    workspaceRoot: workspace,
    planDebate: 'off',
    planners: [{ id: 'lead', label: '主导', adapter: lead }]
  });
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !events.some(event =>
    event.type === 'task.model.call.started' && event.taskId === task.taskId)) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  await orchestrator.cancel(task.taskId);
  assert.equal(tasks.get(task.taskId).status, 'cancelled');
  assert.equal(calls.length, 1);
  const finished = events.find(event => event.type === 'task.model.call.finished' && event.taskId === task.taskId);
  assert.equal(finished?.purpose, 'goal_analysis');
  assert.equal(finished?.status, 'cancelled');
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));



for (const candidateId of [null, 'peer', 'unselected']) {
  test(`主导选择协作后才派发：${candidateId}`, async () => {
    const calls = [];
    const question = '检查这个项目';
    const evidence = '独立证据：入口在 src/index.ts';
    const leadReply = prompt => {
      calls.push(['lead', prompt]);
      if (prompt === question) return '先判断是否需要额外的项目入口证据。';
      if (prompt.startsWith('{"operation":"select_planning_consultant"')) {
        return JSON.stringify({ candidateId, question: '工程入口在哪？', reason: '核对入口证据' });
      }
      return planFromPrompt(prompt);
    };
    const peerReply = prompt => {
      calls.push(['peer', prompt]);
      return evidence;
    };
    const lead = { ...adapter('lead', 0, leadReply), waitForAnswer: async (...args) => leadReply(args[3]) };
    const peer = { ...adapter('peer', 0, peerReply), waitForAnswer: async (...args) => peerReply(args[3]) };
    const orchestrator = new AgentOrchestrator({
      tasks, store, adapter: () => lead, emit: event => events.push(event),
      dbPath: () => path.join(dir, 'journal.json')
    });
    const task = await orchestrator.submit({
      prompt: question, permissionPreset: 'read-only', workspaceRoot: workspace, planDebate: 'off',
      planners: [{ id: 'lead', label: '主导', adapter: lead }],
      collaborationCandidates: [{ id: 'peer', label: '候选', adapter: peer }]
    });
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !['plan_ready', 'awaiting_approval', 'failed'].includes(tasks.get(task.taskId).status)) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(['plan_ready', 'awaiting_approval'].includes(tasks.get(task.taskId).status));
    assert.deepEqual(calls[0], ['lead', question]);
    assert.equal(JSON.parse(calls[1][1]).operation, 'select_planning_consultant');
    const taskEvents = events.filter(event => event.taskId === task.taskId);
    const planningStarted = taskEvents.findIndex(event =>
      event.type === 'task.model.call.started' && event.purpose === 'planning');
    assert.ok(planningStarted > 0);
    const duringPlanning = taskEvents.slice(0, planningStarted + 1);
    for (const entries of [buildTaskConversation(duringPlanning), projectTaskMembers(duringPlanning)]) {
      const selection = entries.find(entry => entry.purpose === 'planning_selection');
      const plan = entries.find(entry => entry.purpose === 'planning');
      assert.equal(selection?.status, 'completed');
      assert.equal(JSON.parse(selection.text).candidateId, candidateId);
      assert.ok(plan && ['streaming', 'preparing'].includes(plan.status));
      assert.equal(plan.text, '', '计划生成刚开始时不得沿用协作选择的 JSON');
    }

    if (candidateId === 'peer') {
      assert.deepEqual(calls.map(([id]) => id), ['lead', 'lead', 'peer', 'lead']);
      assert.deepEqual(calls[2], ['peer', '工程入口在哪？']);
      assert.ok(calls[3][1].includes(evidence));
    } else {
      assert.deepEqual(calls.map(([id]) => id), ['lead', 'lead', 'lead']);
      assert.ok(!calls[2][1].includes(evidence));
    }
  });
}
