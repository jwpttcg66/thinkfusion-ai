/**
 * 单模型收口：下一动作身份、原子准备与重启恢复。
 *
 * 这些用例只验证协调器自己的事实：动作记录、指令消费、轮次创建和恢复
 * 决策。真实执行器在恢复用例里被替换成 Spy，确保“可能已派发”的窗口
 * 不会被第二次调用。
 *
 * Run: npm run test:native-action-recovery
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AgentStore } from '../out-test/main/store.js';
import { TaskManager } from '../out-test/main/task-manager.js';
import { AgentOrchestrator } from '../out-test/main/orchestrator.js';
import { activeNativeAction } from '../out-test/shared/native-action.js';

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-native-action-'));
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const storeFile = path.join(dir, 'agent-store.json');
  const store = new AgentStore(storeFile);
  const events = [];
  const tasks = new TaskManager(store, event => {
    events.push(event);
    if (event.taskId) {
      store.appendEvent({ ...event, eventId: `ev_${String(events.length)}`, runId: event.taskId });
    }
  });
  const adapter = {
    siteLabel: 'scripted-native',
    concurrent: true,
    sourceType: 'cloud',
    contextMeta: { providerId: 'scripted', modelId: 'm1' },
    async getStatus() {
      return { loggedIn: true, pageReady: true, generating: false };
    },
    async runToolSession() {
      return '';
    },
    cancelWait() {}
  };
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => adapter,
    emit: event => events.push(event),
    dbPath: () => path.join(dir, 'agent-journal.json')
  });
  return { dir, workspace, storeFile, store, events, tasks, adapter, orchestrator };
}

function createTask(env, overrides = {}) {
  const task = env.tasks.create({
    prompt: '把结果写到 note.txt 并回读',
    permissionPreset: 'workspace-write',
    workspaceRoot: env.workspace,
    executionEngine: 'single-tool-loop/v1',
    ...overrides
  });
  env.tasks.transition(task.taskId, 'planning');
  return task;
}

function prepare(env, task, trigger = { kind: 'resume', id: 'resume-1', at: 1 }) {
  return env.tasks.prepareNativeAction({
    taskId: task.taskId,
    trigger,
    inputType: 'user_prompt',
    requestText: task.userPrompt,
    permissionPreset: task.permissionPreset
  });
}

test('同一触发只准备一次；指令消费、轮次和动作一起落盘', () => {
  const env = harness();
  const task = createTask(env);
  env.tasks.patch(task.taskId, {
    pendingInstruction: { id: 'instruction-1', text: '换一个做法', at: 10 }
  });

  const first = env.tasks.prepareNativeAction({
    taskId: task.taskId,
    trigger: { kind: 'user_instruction', id: 'instruction-1', at: 10 },
    inputType: 'user_continue',
    requestText: '换一个做法',
    instruction: { id: 'instruction-1', text: '换一个做法', at: 10 },
    consumeInstruction: true
  });
  const second = env.tasks.prepareNativeAction({
    taskId: task.taskId,
    trigger: { kind: 'user_instruction', id: 'instruction-1', at: 10 },
    inputType: 'user_continue',
    requestText: '换一个做法',
    instruction: { id: 'instruction-1', text: '换一个做法', at: 10 },
    consumeInstruction: true
  });

  assert.equal(first.created, true);
  assert.equal(second.created, false, '重复触发必须复用同一个动作');
  assert.equal(second.action.actionId, first.action.actionId);
  assert.equal(env.tasks.listRounds(task.taskId).length, 1);
  assert.equal(env.tasks.get(task.taskId).pendingInstruction, undefined);
  assert.equal(env.tasks.get(task.taskId).nativeActions.length, 1);

  // 重启后同一份 journal 仍能找到动作；指令不会因为没有内存队列而复活或丢失。
  const reloaded = new AgentStore(env.storeFile);
  const stored = reloaded.getTask(task.taskId);
  assert.equal(stored.pendingInstruction, undefined);
  assert.equal(stored.nativeActions.length, 1);
  assert.equal(stored.nativeActions[0].actionId, first.action.actionId);
  assert.equal(stored.nativeActions[0].state, 'prepared');
  const reloadedTasks = new TaskManager(reloaded, () => {});
  assert.equal(reloadedTasks.getNativeAction(task.taskId, first.action.actionId).roundId, first.round.roundId);
});

test('恢复已准备动作：复用原轮次直接续派，不另建一轮', async () => {
  const env = harness();
  const task = createTask(env);
  const prepared = prepare(env, task);
  env.tasks.transition(task.taskId, 'interrupted');

  const launched = [];
  env.orchestrator.runNativeRound = async input => {
    launched.push(input);
  };

  await env.orchestrator.resume(task.taskId);

  assert.equal(launched.length, 1);
  assert.equal(launched[0].actionId, prepared.action.actionId, '必须续派同一个动作');
  assert.equal(launched[0].roundId, prepared.round.roundId, '不能另建轮次');
  assert.equal(env.tasks.listRounds(task.taskId).length, 1);
  assert.equal(env.tasks.get(task.taskId).status, 'planning');
});

test('恢复已派发动作：找到报告就结算原动作，绝不再次调用执行器', async () => {
  const env = harness();
  const task = createTask(env);
  const prepared = prepare(env, task);
  assert.ok(env.tasks.beginNativeActionDispatch(task.taskId, prepared.action.actionId));
  env.store.insertReport({
    protocol: 'desktop-agent/v1',
    type: 'execution_report',
    taskId: task.taskId,
    roundId: prepared.round.roundId,
    planId: `native-${prepared.round.roundId}`,
    status: 'completed',
    results: [],
    errors: [],
    nextAction: 'complete',
    createdAt: Date.now()
  });
  env.tasks.transition(task.taskId, 'interrupted');

  const resumed = [];
  env.orchestrator.runNativeRound = async input => {
    resumed.push(input);
  };
  env.orchestrator.continueAfterReport = async (taskId, report) => {
    resumed.push({ taskId, reportRoundId: report.roundId });
  };

  await env.orchestrator.resume(task.taskId);

  const action = env.tasks.getNativeAction(task.taskId, prepared.action.actionId);
  assert.equal(action.state, 'settled');
  assert.equal(action.settlement.reportRoundId, prepared.round.roundId);
  assert.equal(env.tasks.get(task.taskId).status, 'report_pending');
  assert.equal(env.tasks.listRounds(task.taskId).length, 1);
  assert.deepEqual(resumed, [{ taskId: task.taskId, reportRoundId: prepared.round.roundId }]);
});

test('有派发意图但没有报告：停在结果未知，不重复调用执行器', async () => {
  const env = harness();
  const task = createTask(env);
  const prepared = prepare(env, task);
  assert.ok(env.tasks.beginNativeActionDispatch(task.taskId, prepared.action.actionId));
  env.tasks.transition(task.taskId, 'interrupted');

  let calls = 0;
  env.orchestrator.runNativeRound = async () => {
    calls += 1;
  };

  await assert.rejects(() => env.orchestrator.resume(task.taskId), /可能已经派发/);
  assert.equal(calls, 0, '结果未知时不能再调用执行器');
  const action = env.tasks.getNativeAction(task.taskId, prepared.action.actionId);
  assert.equal(action.state, 'unknown');
  assert.equal(env.tasks.listRounds(task.taskId).length, 1);
  assert.equal(env.tasks.get(task.taskId).status, 'interrupted');
});

test('用户明确给出新方案：旧动作结算或取代，新尝试另起动作', async () => {
  const env = harness();
  const task = createTask(env);
  const prepared = prepare(env, task);
  assert.ok(env.tasks.beginNativeActionDispatch(task.taskId, prepared.action.actionId));
  env.tasks.transition(task.taskId, 'interrupted');
  assert.equal(activeNativeAction(env.tasks.get(task.taskId).nativeActions)?.state, 'dispatching');

  const launched = [];
  env.orchestrator.runNativeRound = async input => {
    launched.push(input);
  };

  await env.orchestrator.resumeWithInstruction(task.taskId, '改用只读方式核对，不要再写文件');

  const actions = env.tasks.get(task.taskId).nativeActions;
  const oldAction = actions.find(item => item.actionId === prepared.action.actionId);
  const nextAction = activeNativeAction(actions);
  assert.equal(oldAction.state, 'superseded');
  assert.ok(nextAction && nextAction.actionId !== oldAction.actionId);
  assert.equal(nextAction.trigger.kind, 'resume');
  assert.equal(nextAction.state, 'prepared');
  assert.equal(env.tasks.listRounds(task.taskId).length, 2);
  assert.equal(launched.length, 1);
  assert.equal(launched[0].actionId, nextAction.actionId);
});

test('迟到报告：结果未知的动作在报告落盘后只结算一次，不重新派发', async () => {
  const env = harness();
  const task = createTask(env);
  const prepared = prepare(env, task);
  assert.ok(env.tasks.beginNativeActionDispatch(task.taskId, prepared.action.actionId));
  env.tasks.transition(task.taskId, 'interrupted');

  let calls = 0;
  env.orchestrator.runNativeRound = async () => { calls += 1; };
  await assert.rejects(() => env.orchestrator.resume(task.taskId), /可能已经派发/);
  assert.equal(env.tasks.getNativeAction(task.taskId, prepared.action.actionId).state, 'unknown');

  // 执行其实已经产生结果，只是报告晚到。
  env.store.insertReport({
    protocol: 'desktop-agent/v1',
    type: 'execution_report',
    taskId: task.taskId,
    roundId: prepared.round.roundId,
    planId: `native-${prepared.round.roundId}`,
    status: 'completed',
    results: [],
    errors: [],
    nextAction: 'complete',
    createdAt: Date.now()
  });
  const continued = [];
  env.orchestrator.continueAfterReport = async (taskId, report) => {
    continued.push({ taskId, roundId: report.roundId });
  };

  await env.orchestrator.resume(task.taskId);
  const action = env.tasks.getNativeAction(task.taskId, prepared.action.actionId);
  assert.equal(action.state, 'settled');
  assert.equal(action.settlement.reportRoundId, prepared.round.roundId);
  assert.equal(calls, 0, '迟到报告只能结算，不能再调执行器');
  assert.deepEqual(continued, [{ taskId: task.taskId, roundId: prepared.round.roundId }]);
  assert.equal(env.tasks.listRounds(task.taskId).length, 1);
});

test('动作级取消时间线：请求与确认分开记录，已结算动作不参与', () => {
  const env = harness();
  const task = createTask(env);
  const prepared = prepare(env, task);
  assert.ok(env.tasks.beginNativeActionDispatch(task.taskId, prepared.action.actionId));

  assert.equal(env.tasks.recordNativeActionCancel(task.taskId, { phase: 'requested', at: 100 }), 1);
  env.tasks.supersedeOpenNativeActions(task.taskId, '取消');
  env.tasks.recordNativeActionCancel(task.taskId, { phase: 'confirmed', at: 200, confirmed: false });
  const action = env.tasks.getNativeAction(task.taskId, prepared.action.actionId);
  assert.equal(action.cancelRequestedAt, 100);
  assert.equal(action.cancelConfirmedAt, 200);
  assert.equal(action.cancelOutcome, 'unconfirmed');
  assert.equal(action.state, 'superseded');

  // 已关闭（superseded/settled）的动作不再接受新的取消请求。
  const second = createTask(env);
  const prepared2 = prepare(env, second);
  env.tasks.beginNativeActionDispatch(second.taskId, prepared2.action.actionId);
  env.tasks.supersedeOpenNativeActions(second.taskId, '已结束');
  env.tasks.recordNativeActionCancel(second.taskId, { phase: 'requested', at: 300 });
  assert.equal(env.tasks.getNativeAction(second.taskId, prepared2.action.actionId).cancelRequestedAt, undefined);
});
