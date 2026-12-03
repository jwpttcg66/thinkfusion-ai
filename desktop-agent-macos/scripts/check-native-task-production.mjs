/**
 * 生产协调链回归：submit 只进入原生工具循环，不再生成/解析 AgentPlan。
 *
 * 源适配器用脚本化 runToolSession 代替真实 Provider/CLI；Runtime 用测试注入
 * 的单次执行函数代替 UtilityProcess。断言点是应用自己的事实：工具真实执行、
 * 报告来自结果、任务进入终态且没有出现 plan.ready/旧协议解析。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AgentStore } from '../out-test/main/store.js';
import { TaskManager } from '../out-test/main/task-manager.js';
import { AgentOrchestrator } from '../out-test/main/orchestrator.js';

const sha = value => createHash('sha256').update(value).digest('hex');

test('submit 直接走原生工具循环，报告与交付文件来自真实执行', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-native-production-'));
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const emit = event => events.push(event);
  const tasks = new TaskManager(store, emit);

  const adapter = {
    siteLabel: 'scripted-native',
    concurrent: true,
    sourceType: 'cloud',
    contextMeta: { providerId: 'scripted', modelId: 'm1' },
    async getStatus() {
      return { loggedIn: true, pageReady: true, generating: false };
    },
    async runToolSession(session) {
      const call = 'model-call-1';
      session.modelStarted(call, 'm1');
      const write = await session.execute('fs_writeFile', {
        path: 'note.txt',
        content: 'native loop ok'
      }, 'source-write-1');
      assert.equal(write.path, 'note.txt');
      const read = await session.execute('fs_readFile', { path: 'note.txt' }, 'source-read-1');
      assert.equal(read.content, 'native loop ok');
      session.saveHistory([
        { role: 'user', content: session.question },
        { role: 'assistant', content: '已写入并回读 note.txt' }
      ]);
      session.output('已写入并回读 note.txt', '真实工具结果已落盘', 'm1');
      session.modelFinished(call, { inputTokens: 10, outputTokens: 5 });
      return '已写入并回读 note.txt';
    },
    cancelWait() {}
  };

  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => adapter,
    emit,
    dbPath: () => path.join(dir, 'agent-journal.json'),
    runTool: async input => {
      if (input.tool === 'fs.writeFile') {
        const file = path.join(input.grant.rootDir, String(input.args.path));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, String(input.args.content), 'utf8');
        return {
          ok: true,
          status: 'completed',
          verified: true,
          result: {
            path: input.args.path,
            bytes: Buffer.byteLength(String(input.args.content)),
            sha256: sha(String(input.args.content))
          }
        };
      }
      if (input.tool === 'fs.readFile') {
        const file = path.join(input.grant.rootDir, String(input.args.path));
        const content = fs.readFileSync(file, 'utf8');
        return {
          ok: true,
          status: 'completed',
          verified: true,
          result: { path: input.args.path, content, sha256: sha(content), lines: 1 }
        };
      }
      return { ok: false, status: 'rejected', error: `测试没有实现 ${input.tool}` };
    }
  });

  const task = await orchestrator.submit({
    prompt: '在 note.txt 写入 native loop ok，然后回读确认。',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    planners: [{ id: 'scripted', label: 'scripted', adapter }]
  });

  const deadline = Date.now() + 5000;
  let current = tasks.get(task.taskId);
  while (!['completed', 'failed', 'cancelled', 'report_pending', 'blocked', 'interrupted'].includes(current.status)) {
    if (Date.now() > deadline) throw new Error(`任务没有收敛：${current.status}`);
    await new Promise(resolve => setTimeout(resolve, 20));
    current = tasks.get(task.taskId);
  }

  assert.equal(
    fs.existsSync(path.join(workspace, 'note.txt')) && fs.readFileSync(path.join(workspace, 'note.txt'), 'utf8'),
    'native loop ok',
    JSON.stringify({
      status: current.status,
      error: current.error,
      events: events
        .filter(event => ['log', 'task.failed', 'step.failed', 'report.ready'].includes(event.type))
        .map(event => ({ type: event.type, message: event.message, error: event.error }))
    })
  );
  assert.equal(current.executionEngine, 'single-tool-loop/v1');
  assert.ok(current.nativeHistory?.length >= 2, '原生历史必须落库，供同源恢复核对');
  assert.equal(events.some(event => event.type === 'plan.ready'), false, '新主链不能生成模型计划');

  const report = store.reportFor(task.taskId);
  assert.ok(report, '必须落真实执行报告');
  assert.deepEqual(report.verification.changedPaths, ['note.txt']);
  assert.equal(report.results.length, 2);
  assert.equal(report.results[0].tool, 'fs.writeFile');
  assert.equal(report.results[0].status, 'completed');
  assert.equal(report.results[1].tool, 'fs.readFile');
  assert.equal(report.verification.verified, true);

  const answer = events.find(event => event.type === 'round.answer' && event.purpose === 'tool_loop');
  assert.ok(answer, '模型正文必须作为回答事件显示，但不参与执行控制');
  assert.equal(answer.text, '已写入并回读 note.txt');
  assert.ok(events.some(event => event.type === 'task.model.call.started' && event.purpose === 'tool_loop'));
});

function nativeResumeHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-native-resume-'));
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const emit = event => events.push(event);
  const tasks = new TaskManager(store, emit);
  return { dir, workspace, store, tasks, events, emit };
}

function nativeTask(tasks, workspace, history = []) {
  const task = tasks.create({
    prompt: '恢复原生工具会话',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.patch(task.taskId, {
    nativeHistory: history,
    nativeSessionId: 'session-1'
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'interrupted');
  return task;
}

test('旧执行引擎任务只能查看历史，不能恢复重放', async () => {
  const { workspace, store, tasks, emit } = nativeResumeHarness();
  const task = tasks.create({
    prompt: '旧任务',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'interrupted');
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => ({ cancelWait() {} }),
    emit,
    dbPath: () => path.join(os.tmpdir(), 'unused-journal.json')
  });

  await assert.rejects(() => orchestrator.resume(task.taskId), /旧执行引擎.*只能查看历史/);
  assert.equal(tasks.get(task.taskId).status, 'interrupted');
});

test('原生恢复沿用同一来源、原生历史与会话，不重放已完成调用', async () => {
  const { workspace, store, tasks, events, emit } = nativeResumeHarness();
  const history = [
    { role: 'user', content: '先写入旧文件' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{
        id: 'old-call',
        type: 'function',
        function: { name: 'fs_writeFile', arguments: '{"path":"old.txt","content":"old"}' }
      }]
    },
    { role: 'tool', tool_call_id: 'old-call', content: '{"path":"old.txt","bytes":3}' }
  ];
  const task = nativeTask(tasks, workspace, history);
  const seen = [];
  const adapter = {
    siteLabel: 'same-source',
    concurrent: true,
    sourceType: 'cloud',
    contextMeta: { providerId: 'provider-a', modelId: 'model-a' },
    async getStatus() {
      return { loggedIn: true, pageReady: true, generating: false };
    },
    async runToolSession(session) {
      seen.push({ history: structuredClone(session.history), sessionId: session.sessionId });
      const result = await session.execute('fs_writeFile', { path: 'resume.txt', content: 'resumed' }, 'new-call');
      assert.equal(result.path, 'resume.txt');
      session.saveHistory([
        ...session.history,
        { role: 'assistant', content: '恢复后写入 resume.txt' }
      ]);
      return '恢复后写入 resume.txt';
    },
    cancelWait() {}
  };
  const toolCalls = [];
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => adapter,
    emit,
    dbPath: () => path.join(os.tmpdir(), 'native-resume-journal.json'),
    contextRecovery: async () => ({
      status: 'recovered',
      pointerSource: 'task-fields',
      checkpointId: 'cp-1',
      contextId: 'ctx-1',
      ledger: { entries: [], applied: 0, missing: 0, needsReconciliation: 0, checkedAt: Date.now() }
    }),
    runTool: async input => {
      toolCalls.push(input);
      fs.writeFileSync(path.join(input.grant.rootDir, String(input.args.path)), String(input.args.content));
      return {
        ok: true,
        status: 'completed',
        verified: true,
        result: {
          path: input.args.path,
          bytes: Buffer.byteLength(String(input.args.content)),
          sha256: sha(String(input.args.content))
        }
      };
    }
  });

  await orchestrator.resume(task.taskId);
  const deadline = Date.now() + 5000;
  while (!['completed', 'failed', 'report_pending', 'blocked'].includes(tasks.get(task.taskId).status)) {
    if (Date.now() > deadline) throw new Error(`原生恢复没有收敛：${tasks.get(task.taskId).status}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }

  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].history, history, '恢复必须把已落库的原生调用/结果原样交给同一来源');
  assert.equal(seen[0].sessionId, 'session-1');
  assert.equal(toolCalls.length, 1, '旧调用不能重放，只执行恢复后新发出的工具调用');
  assert.equal(toolCalls[0].tool, 'fs.writeFile');
  assert.ok(events.some(event =>
    event.type === 'context.event' && event.event === 'context.recovered' &&
    event.taskId === task.taskId
  ));
  assert.equal(events.some(event => event.type === 'plan.ready'), false);
});

test('原生恢复遇到 stale 检查点：停住且不调用来源', async () => {
  const { workspace, store, tasks, emit } = nativeResumeHarness();
  const task = nativeTask(tasks, workspace);
  let calls = 0;
  const adapter = {
    siteLabel: 'must-not-run',
    concurrent: true,
    async getStatus() {
      return { loggedIn: true, pageReady: true, generating: false };
    },
    async runToolSession() {
      calls += 1;
      return '不该执行';
    },
    cancelWait() {}
  };
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => adapter,
    emit,
    dbPath: () => path.join(os.tmpdir(), 'native-resume-stale-journal.json'),
    contextRecovery: async () => ({ status: 'stale', reason: '归档 hash 不匹配' })
  });

  await assert.rejects(() => orchestrator.resume(task.taskId), /检查点不可用/);
  assert.equal(tasks.get(task.taskId).status, 'interrupted');
  assert.equal(calls, 0);
});
