/** P1：任务级模型调用/Token 账本，不限制输出。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AgentStore } from '../out-test/main/store.js';
import { TaskManager } from '../out-test/main/task-manager.js';
import { recordModelCall } from '../out-test/main/model-call-accounting.js';

import { aggregateModelCallUsage } from '../out-test/shared/model-call-accounting.js';

const started = (callId, over = {}) => ({
  type: 'task.model.call.started',
  at: 1,
  taskId: 't1',
  callId,
  requestId: callId,
  purpose: 'planning',
  sourceType: 'cloud',
  ...over
});
const finished = (callId, over = {}) => ({
  type: 'task.model.call.finished',
  at: 2,
  taskId: 't1',
  callId,
  requestId: callId,
  purpose: 'planning',
  sourceType: 'cloud',
  status: 'completed',
  ...over
});

test('新任务没有调用时是 0；老任务没有账本时保持未知', () => {
  assert.deepEqual(aggregateModelCallUsage([], 1), {
    modelCalls: 0, tokens: 0, knownCalls: 0, unknownCalls: 0, interruptedCalls: 0
  });
  assert.deepEqual(aggregateModelCallUsage([], undefined), {
    modelCalls: null, tokens: null, knownCalls: 0, unknownCalls: 0, interruptedCalls: 0
  });
});

test('按 callId 去重，失败/超时也计调用，Token 只累加真实已知值', () => {
  const result = aggregateModelCallUsage([
    started('c1'),
    finished('c1', { usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30 } }),
    finished('c1', { usage: { inputTokens: 999, outputTokens: 999 } }),
    started('c2'),
    finished('c2', { status: 'timeout', usage: { inputTokens: 50, outputTokens: null } }),
    started('c3'),
    finished('c3', { status: 'failed', usage: { inputTokens: 10, outputTokens: 5 } })
  ], 1);
  assert.equal(result.modelCalls, 3);
  assert.equal(result.tokens, null);
  assert.equal(result.knownCalls, 2);
  assert.equal(result.unknownCalls, 1);
  assert.equal(result.interruptedCalls, 0);
});

test('全部已知时汇总 input+output，不重复累加 cache token', () => {
  const result = aggregateModelCallUsage([
    started('c1'),
    finished('c1', { usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 10 } }),
    started('c2'),
    finished('c2', { usage: { inputTokens: 40, outputTokens: 10 } })
  ], 1);
  assert.equal(result.modelCalls, 2);
  assert.equal(result.tokens, 170);
  assert.equal(result.knownCalls, 2);
  assert.equal(result.unknownCalls, 0);
});

test('TaskManager.budgetView 使用原始调用事件，不再硬编码 null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-model-accounting-'));
  try {
    const store = new AgentStore(path.join(dir, 'agent-store.json'));
    const tasks = new TaskManager(store, () => {});
    const task = tasks.create({ prompt: '记账', permissionPreset: 'read-only' });
    assert.equal(task.modelCallAccountingVersion, 1);
    assert.equal(tasks.budgetView(task.taskId).state.usage.modelCalls, 0);
    store.appendEvent({ ...started('c1'), taskId: task.taskId });
    store.appendEvent({
      ...finished('c1', { usage: { inputTokens: 100, outputTokens: 20 } }),
      taskId: task.taskId
    });
    const view = tasks.budgetView(task.taskId);
    assert.equal(view.state.usage.modelCalls, 1);
    assert.equal(view.state.usage.tokens, 120);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('调用账本可跨重启重放，且不会被普通事件裁剪掉', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-model-accounting-replay-'));
  const file = path.join(dir, 'agent-store.json');
  try {
    const store = new AgentStore(file);
    const tasks = new TaskManager(store, () => {});
    const task = tasks.create({ prompt: '重放', permissionPreset: 'read-only' });
    store.appendEvent({ ...started('persist-call'), taskId: task.taskId });
    store.appendEvent({
      ...finished('persist-call', { usage: { inputTokens: 9, outputTokens: 4 } }),
      taskId: task.taskId
    });
    for (let index = 0; index < 810; index += 1) {
      store.appendEvent({ type: 'log', at: index + 10, taskId: task.taskId, level: 'info', message: `log-${String(index)}` });
    }
    const reopened = new AgentStore(file);
    const restoredTasks = new TaskManager(reopened, () => {});
    const view = restoredTasks.budgetView(task.taskId);
    assert.equal(view.state.usage.modelCalls, 1);
    assert.equal(view.state.usage.tokens, 13);
    assert.ok(reopened.listEvents(task.taskId).some(event => event.type === 'task.model.call.started'));
    assert.ok(reopened.listEvents(task.taskId).some(event => event.type === 'task.model.call.finished'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('老任务没有账本版本时仍显示未知，不假装 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-model-accounting-old-'));
  try {
    const store = new AgentStore(path.join(dir, 'agent-store.json'));
    const tasks = new TaskManager(store, () => {});
    const task = tasks.create({ prompt: '老任务', permissionPreset: 'read-only' });
    store.upsertTask({ ...task, modelCallAccountingVersion: undefined });
    store.appendEvent({ ...started('new-call'), taskId: task.taskId });
    store.appendEvent({
      ...finished('new-call', { usage: { inputTokens: 3, outputTokens: 4 } }),
      taskId: task.taskId
    });
    const view = tasks.budgetView(task.taskId);
    assert.equal(view.state.usage.modelCalls, null);
    assert.equal(view.state.usage.tokens, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recordModelCall 成功时原样返回值，并记一次完整用量', async () => {
  const events = [];
  const value = await recordModelCall(events.push.bind(events), {
    taskId: 't1', roundId: 'r1', callId: 'c1', requestId: 'req1',
    purpose: 'execution_review', sourceType: 'cloud', providerId: 'cloud', modelId: 'glm-test'
  }, async () => ({ text: '通过', reasoning: '核对', usage: { inputTokens: 5, outputTokens: 3 } }), {
    describe: answer => ({
      usage: answer.usage,
      outputChars: answer.text.length,
      reasoningChars: answer.reasoning.length
    })
  });
  assert.equal(value.text, '通过');
  assert.deepEqual(events.map(event => event.type), ['task.model.call.started', 'task.model.call.finished']);
  assert.equal(events[1].status, 'completed');
  assert.equal(events[1].outputChars, 2);
  assert.equal(events[1].reasoningChars, 2);
  assert.deepEqual(events[1].usage, { inputTokens: 5, outputTokens: 3 });
});

test('recordModelCall 失败也收口，并按调用方判定超时后原样抛出', async () => {
  const events = [];
  const error = new Error('评审超时');
  await assert.rejects(
    () => recordModelCall(events.push.bind(events), {
      taskId: 't1', callId: 'c2', requestId: 'req2',
      purpose: 'execution_review', sourceType: 'cli'
    }, async () => { throw error; }, { statusOf: () => 'timeout' }),
    caught => caught === error
  );
  assert.deepEqual(events.map(event => event.type), ['task.model.call.started', 'task.model.call.finished']);
  assert.equal(events[1].status, 'timeout');
  assert.equal(events[1].error, '评审超时');
  assert.equal(events[1].usage, null);
});

test('started 观察者异常不能阻止模型执行，也不能阻止 completed 收口', async () => {
  const events = [];
  let calls = 0;
  const value = await recordModelCall(event => {
    events.push(event.type);
    if (event.type === 'task.model.call.started') throw new Error('observer boom');
  }, {
    taskId: 't1', callId: 'c-observer-start', requestId: 'req',
    purpose: 'planning', sourceType: 'cloud'
  }, async () => { calls += 1; return 'answer'; });
  assert.equal(value, 'answer');
  assert.equal(calls, 1);
  assert.deepEqual(events, ['task.model.call.started', 'task.model.call.finished']);
});

test('finished 观察者异常不能改写成功结果，也不能再发一条 failed', async () => {
  const events = [];
  const value = await recordModelCall(event => {
    events.push(event);
    if (event.type === 'task.model.call.finished') throw new Error('observer boom');
  }, {
    taskId: 't1', callId: 'c-observer-finish', requestId: 'req',
    purpose: 'planning', sourceType: 'cloud'
  }, async () => 'answer');
  assert.equal(value, 'answer');
  assert.deepEqual(events.map(event => event.type), ['task.model.call.started', 'task.model.call.finished']);
  assert.equal(events[1].status, 'completed');
});

test('只有 totalTokens 不能证明 input/output 已知；started 无 finished 计 interrupted', () => {
  const result = aggregateModelCallUsage([
    started('c1'),
    finished('c1', { usage: { totalTokens: 77 } }),
    started('c2')
  ], 1);
  assert.equal(result.modelCalls, 2);
  assert.equal(result.tokens, null);
  assert.equal(result.knownCalls, 0);
  assert.equal(result.unknownCalls, 2);
  assert.equal(result.interruptedCalls, 1);
});

test('显式 interrupted 终态也计入 interruptedCalls', () => {
  const result = aggregateModelCallUsage([
    started('c1'),
    finished('c1', { status: 'interrupted', usage: { inputTokens: 3, outputTokens: 4 } })
  ], 1);
  assert.equal(result.modelCalls, 1);
  assert.equal(result.tokens, 7);
  assert.equal(result.interruptedCalls, 1);
});
