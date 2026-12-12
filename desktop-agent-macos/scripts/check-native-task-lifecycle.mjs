/**
 * 原生工具循环的任务生命周期。
 *
 * 旧 check-peer-settle 锁定的是“旁听收尾后再出模型计划”，该计划链已退役。
 * 这里改为验证新主链真正关心的事：没有原生工具能力必须明确拒绝；取消会
 * 中止来源；来源失败不会悄悄换源或回退协议。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AgentStore } from '../out-test/main/store.js';
import { TaskManager } from '../out-test/main/task-manager.js';
import { AgentOrchestrator } from '../out-test/main/orchestrator.js';

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-native-lifecycle-'));
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const emit = event => events.push(event);
  const tasks = new TaskManager(store, emit);
  return { dir, workspace, store, events, tasks, emit };
}

function shellOnlyAdapter(label) {
  return {
    siteLabel: label,
    concurrent: true,
    async getStatus() {
      return { loggedIn: true, pageReady: true, generating: false };
    },
    async sendMessage() {
      return { submitted: true, snapshotBefore: {}, method: 'stub', signals: [], waitedMs: 0 };
    },
    async waitForAnswer() {
      return '旧协议回答';
    },
    async newConversation() {
      return { ok: true, method: 'stub' };
    },
    cancelWait() {}
  };
}

test('只有回答能力的来源提交工程任务时明确拒绝，不回退旧协议', async () => {
  const { store, tasks, events, emit } = harness();
  const adapter = shellOnlyAdapter('answer-only');
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => adapter,
    emit,
    dbPath: () => path.join(os.tmpdir(), 'unused-native-lifecycle.json')
  });

  await assert.rejects(
    () => orchestrator.submit({
      prompt: '执行工程任务',
      permissionPreset: 'workspace-write',
      planners: [{ id: 'answer-only', label: 'answer-only', adapter }]
    }),
    /不允许回退到模型编写执行协议/
  );
  assert.equal(tasks.list().length, 0, '能力不足时不能先建任务再失败');
  assert.equal(events.some(event => event.type === 'plan.ready'), false);
});

test('取消原生任务会中止当前来源，并收敛为 cancelled', async () => {
  const { workspace, store, tasks, events, emit } = harness();
  let aborted = false;
  let started = false;
  const adapter = {
    siteLabel: 'cancellable',
    concurrent: true,
    sourceType: 'cloud',
    async getStatus() {
      return { loggedIn: true, pageReady: true, generating: false };
    },
    async runToolSession(session) {
      started = true;
      await new Promise((_, reject) => {
        session.signal.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('任务已停止'));
        }, { once: true });
      });
      return '不会返回';
    },
    cancelWait() {}
  };
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => adapter,
    emit,
    dbPath: () => path.join(os.tmpdir(), 'cancelled-native-lifecycle.json'),
    // 目标理解有超时上限；这里用短上限，验证它不会把 submit 卡在只等取消的来源上。
    goalUnderstandingTimeoutMs: 50
  });
  const task = await orchestrator.submit({
    prompt: '等待后取消',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    planners: [{ id: 'cancellable', label: 'cancellable', adapter }]
  });
  const deadline = Date.now() + 3000;
  while (!started) {
    if (Date.now() > deadline) throw new Error('来源没有进入原生工具循环');
    await new Promise(resolve => setTimeout(resolve, 10));
  }

  await orchestrator.cancel(task.taskId);
  assert.equal(aborted, true, '取消必须真的向当前来源发出 AbortSignal');
  assert.equal(tasks.get(task.taskId).status, 'cancelled');
  assert.ok(events.some(event => event.type === 'task.cancelled' && event.taskId === task.taskId));
});

test('原生来源失败时任务失败，不换源也不生成计划', async () => {
  const { workspace, store, tasks, events, emit } = harness();
  let fallbackCalls = 0;
  const adapter = {
    siteLabel: 'broken',
    concurrent: true,
    sourceType: 'cloud',
    async getStatus() {
      return { loggedIn: true, pageReady: true, generating: false };
    },
    async runToolSession() {
      throw new Error('来源连接中断');
    },
    cancelWait() {}
  };
  const fallback = shellOnlyAdapter('fallback');
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => {
      fallbackCalls += 1;
      return fallback;
    },
    emit,
    dbPath: () => path.join(os.tmpdir(), 'failed-native-lifecycle.json')
  });
  const task = await orchestrator.submit({
    prompt: '触发来源失败',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    planners: [{ id: 'broken', label: 'broken', adapter }]
  });
  const deadline = Date.now() + 3000;
  while (!['failed', 'cancelled'].includes(tasks.get(task.taskId).status)) {
    if (Date.now() > deadline) throw new Error(`任务没有失败：${tasks.get(task.taskId).status}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(tasks.get(task.taskId).status, 'failed');
  assert.match(tasks.get(task.taskId).error ?? '', /来源连接中断/);
  assert.equal(fallbackCalls, 0, '失败后不能构造默认 adapter 顶上');
  assert.equal(events.some(event => event.type === 'plan.ready'), false);
});
