import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentStore } from '../out-test/main/store.js';
import { TaskManager } from '../out-test/main/task-manager.js';

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-task-'));
  return { dir, file: path.join(dir, 'agent-store.json') };
}

test('任务状态机拒绝终态回退，事件序号持久化后可恢复', () => {
  const { dir, file } = tempStore();
  const store = new AgentStore(file);
  const tasks = new TaskManager(store, () => {});
  const task = tasks.create({ prompt: 'p', permissionPreset: 'workspace-write', workspaceRoot: dir });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'plan_ready');
  tasks.transition(task.taskId, 'awaiting_approval');
  tasks.transition(task.taskId, 'executing');
  tasks.transition(task.taskId, 'verifying');
  tasks.transition(task.taskId, 'report_pending');
  tasks.transition(task.taskId, 'completed');
  assert.throws(() => tasks.transition(task.taskId, 'planning'), /非法状态转换/);

  const seq = store.nextSequence(task.taskId);
  store.appendEvent({
    type: 'task.updated', at: 1, task: tasks.get(task.taskId),
    eventId: 'e1', runId: task.taskId, sequence: seq, phase: 'delivery'
  });
  assert.equal(store.nextSequence(task.taskId), seq + 1);

  const interrupted = tasks.create({ prompt: 'i', permissionPreset: 'workspace-write', workspaceRoot: dir });
  tasks.transition(interrupted.taskId, 'planning');
  assert.equal(tasks.reconcileInterrupted(), 1);
  assert.equal(tasks.get(interrupted.taskId).status, 'interrupted');
  assert.match(tasks.get(interrupted.taskId).error, /中断/);

  const cancelling = tasks.create({ prompt: 'c', permissionPreset: 'workspace-write', workspaceRoot: dir });
  tasks.transition(cancelling.taskId, 'planning');
  tasks.transition(cancelling.taskId, 'cancel_requested');
  tasks.transition(cancelling.taskId, 'cancelling');
  assert.equal(tasks.reconcileInterrupted(), 1);
  assert.equal(tasks.get(cancelling.taskId).status, 'interrupted');
  assert.match(tasks.get(cancelling.taskId).error, /取消未确认/);
  assert.equal(tasks.get(cancelling.taskId).resumeStatus, 'executing');

  const reloaded = new AgentStore(file);
  assert.equal(reloaded.getTask(task.taskId)?.status, 'completed');
  assert.equal(reloaded.listEvents(task.taskId).length, 1);
  assert.equal(reloaded.listEvents(task.taskId)[0].eventId, 'e1');

  store.appendEvent({ type: 'task.updated', at: 2, task: tasks.get(interrupted.taskId), eventId: 'i1', runId: interrupted.taskId, sequence: 1, phase: 'terminal' });
  store.deleteTask(task.taskId);
  assert.equal(store.listEvents(task.taskId).length, 0, '删除任务必须清掉 task.updated');
  // 模拟删除后在途 Provider 又写回一条 delta；启动清理必须把它清掉。
  store.appendEvent({ type: 'round.delta', at: 3, taskId: task.taskId, roundId: 'r', eventId: 'late', runId: task.taskId, sequence: 9, phase: 'planning', text: 'late' });
  assert.equal(store.listEvents(task.taskId).length, 1);
  assert.equal(store.pruneOrphanEvents(), 1);
  assert.equal(store.listEvents(task.taskId).length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('任务快照落盘去掉 nativeHistory/nativeActions，并合并连续同状态', () => {
  const { dir, file } = tempStore();
  const store = new AgentStore(file);
  const tasks = new TaskManager(store, () => {});
  const task = tasks.create({ prompt: 'p', permissionPreset: 'workspace-write', workspaceRoot: dir });
  const base = tasks.get(task.taskId);
  const heavy = {
    ...base,
    nativeHistory: [{ role: 'tool', content: 'x'.repeat(200_000), tool_call_id: 'c1', name: 'shell_run' }],
    nativeActions: [{ actionId: 'a1', requestText: 'r'.repeat(20_000) }]
  };
  const append = (at, status, eventId) => store.appendEvent({
    type: 'task.updated',
    at,
    task: { ...heavy, status, updatedAt: at },
    eventId,
    runId: task.taskId,
    sequence: store.nextSequence(task.taskId),
    phase: 'understanding'
  });
  append(1, 'executing', 'u1');
  append(2, 'executing', 'u2');
  append(3, 'verifying', 'u3');
  append(4, 'executing', 'u4');

  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  const updates = stored.events.filter(event => event.type === 'task.updated');
  assert.deepEqual(updates.map(event => event.eventId), ['u2', 'u3', 'u4']);
  assert.equal(updates.every(event =>
    !('nativeHistory' in event.task) && !('nativeActions' in event.task)
  ), true);
  assert.ok(fs.statSync(file).size < 100_000, `journal 仍有 ${String(fs.statSync(file).size)} 字节`);

  const reloaded = new AgentStore(file);
  assert.deepEqual(
    reloaded.listEvents(task.taskId).filter(event => event.type === 'task.updated').map(event => event.eventId),
    ['u2', 'u3', 'u4']
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('旧 journal 加载时压缩重复任务快照，下一次持久化写回小文件', () => {
  const { dir, file } = tempStore();
  const task = {
    taskId: 'legacy-task',
    title: '旧任务',
    userPrompt: 'p',
    status: 'executing',
    permissionPreset: 'workspace-write',
    createdAt: 1,
    updatedAt: 2,
    nativeHistory: [{ role: 'tool', content: 'y'.repeat(100_000), tool_call_id: 'c1', name: 'shell_run' }],
    nativeActions: [{ actionId: 'a1', requestText: 'r'.repeat(10_000) }]
  };
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    tasks: [task],
    rounds: [],
    plans: [],
    reports: [],
    events: [
      { type: 'task.updated', at: 1, task: { ...task, status: 'planning' } },
      { type: 'task.updated', at: 2, task },
      { type: 'task.updated', at: 3, task: { ...task, updatedAt: 3 } }
    ],
    runEvents: [],
    conversations: [],
    messages: []
  }));
  const store = new AgentStore(file);
  const compacted = store.listEvents(task.taskId);
  assert.equal(compacted.length, 2);
  assert.equal(compacted.some(event => 'nativeHistory' in event.task), false);
  assert.equal(compacted.some(event => 'nativeActions' in event.task), false);
  store.appendEvent({ type: 'log', at: 4, taskId: task.taskId, level: 'info', message: 'flush' });
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.events.filter(event => event.type === 'task.updated').length, 2);
  // 任务表本身仍保留当前任务的完整历史；压缩的是三份重复事件快照。
  assert.ok(fs.statSync(file).size < 150_000, `旧 journal 压缩后仍有 ${String(fs.statSync(file).size)} 字节`);
  fs.rmSync(dir, { recursive: true, force: true });
});
