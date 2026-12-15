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
import { buildTaskConversation } from '../out-test/shared/task-conversation.js';
import { MemoryService } from '../out-test/main/memory/service.js';
import { setMemoryService } from '../out-test/main/memory/runtime.js';
import {
  MEMORY_BLOCK_PREFIX,
  systemHashFromMessages
} from '../out-test/shared/memory.js';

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

test('生产原生循环按真实模型调用落 task/round/call 记忆证据', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-native-memory-production-'));
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const emit = event => events.push(event);
  const tasks = new TaskManager(store, emit);
  const memory = new MemoryService({ file: path.join(dir, 'memory.sqlite') });
  memory.remember({
    kind: 'preference',
    scope: 'GLOBAL',
    title: '原生记忆生命周期验证',
    content: '原生记忆生命周期验证用于核对逐模型调用证据',
    status: 'active'
  });

  const adapter = {
    siteLabel: 'scripted-memory',
    concurrent: true,
    sourceType: 'cloud',
    contextMeta: { providerId: 'scripted', modelId: 'm1' },
    async getStatus() {
      return { loggedIn: true, pageReady: true, generating: false };
    },
    async runToolSession(session) {
      if (session.question.includes('执行前先核对理解')) {
        return JSON.stringify({
          goal: '核对原生记忆证据',
          deliverables: [],
          acceptance: ['返回核对结果'],
          pending: []
        });
      }
      const system = session.system ?? [];
      assert.ok(system.some(part => part.includes(MEMORY_BLOCK_PREFIX)), '生产原生循环必须收到记忆块');
      assert.equal(
        system[system.length - 1]?.includes(MEMORY_BLOCK_PREFIX),
        true,
        'Provider 合并 system 后，记忆块必须仍是最后一段'
      );
      const providerSystemHash = systemHashFromMessages([
        { role: 'system', content: system.join('\n\n') }
      ]);
      assert.ok(providerSystemHash);
      for (const callId of ['native-memory-call-1', 'native-memory-call-2']) {
        session.modelStarted(callId, 'm1');
        session.modelFinished(callId, { inputTokens: 3, outputTokens: 1 }, undefined, {
          providerId: 'scripted',
          modelId: 'm1',
          systemHash: providerSystemHash,
          supportsSystemHash: true
        });
      }
      session.saveHistory([
        { role: 'user', content: session.question },
        { role: 'assistant', content: '原生记忆证据已核对' }
      ]);
      return '原生记忆证据已核对';
    },
    cancelWait() {}
  };

  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => adapter,
    emit,
    dbPath: () => path.join(dir, 'agent-journal.json'),
    skillContext: () => ({ system: ['技能数据位于记忆之前'], missing: [] }),
    dynamicToolHints: () => ['动态提示位于记忆之前']
  });

  setMemoryService(memory);
  let task;
  try {
    task = await orchestrator.submit({
      prompt: '请核对原生记忆生命周期验证的逐调用证据。',
      permissionPreset: 'workspace-write',
      workspaceRoot: workspace,
      planners: [{ id: 'scripted', label: 'scripted', adapter }]
    });
    const deadline = Date.now() + 5000;
    while (!['completed', 'failed', 'cancelled', 'report_pending', 'blocked', 'interrupted'].includes(tasks.get(task.taskId).status)) {
      if (Date.now() > deadline) throw new Error(`任务没有收敛：${tasks.get(task.taskId).status}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  } finally {
    setMemoryService(null);
  }

  try {
    const rows = memory.rawStore().listUsage({ taskId: task.taskId });
    assert.equal(rows.length, 2, '每个真实模型回合都要单独落 usage');
    assert.deepEqual(rows.map(row => row.callId).sort(), ['native-memory-call-1', 'native-memory-call-2']);
    for (const row of rows) {
      assert.equal(row.roundId, tasks.get(task.taskId).currentRoundId);
      assert.equal(row.status, 'provider-confirmed');
      assert.equal(row.providerId, 'scripted');
      assert.equal(row.modelId, 'm1');
      assert.ok(row.memoryIds.length > 0);
    }
  } finally {
    memory.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('生产原生循环在首个模型回合前失败时只落一条轮级失败证据', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-native-memory-precall-'));
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const emit = event => events.push(event);
  const tasks = new TaskManager(store, emit);
  const memory = new MemoryService({ file: path.join(dir, 'memory.sqlite') });
  memory.remember({
    kind: 'preference',
    scope: 'GLOBAL',
    title: '原生调用前失败验证',
    content: '原生调用前失败验证必须保留轮级失败证据',
    status: 'active'
  });

  const adapter = {
    siteLabel: 'scripted-precall-failure',
    concurrent: true,
    sourceType: 'cloud',
    contextMeta: { providerId: 'scripted', modelId: 'm1' },
    async getStatus() {
      return { loggedIn: true, pageReady: true, generating: false };
    },
    async runToolSession(session) {
      if (session.question.includes('执行前先核对理解')) {
        return JSON.stringify({
          goal: '核对调用前失败证据',
          deliverables: [],
          acceptance: ['保留失败证据'],
          pending: []
        });
      }
      throw new Error('provider offline before model call');
    },
    cancelWait() {}
  };

  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => adapter,
    emit,
    dbPath: () => path.join(dir, 'agent-journal.json')
  });

  setMemoryService(memory);
  let task;
  try {
    task = await orchestrator.submit({
      prompt: '请核对原生调用前失败验证的轮级证据。',
      permissionPreset: 'workspace-write',
      workspaceRoot: workspace,
      planners: [{ id: 'scripted', label: 'scripted', adapter }]
    });
    const deadline = Date.now() + 5000;
    while (!['completed', 'failed', 'cancelled', 'report_pending', 'blocked', 'interrupted'].includes(tasks.get(task.taskId).status)) {
      if (Date.now() > deadline) throw new Error(`任务没有收敛：${tasks.get(task.taskId).status}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  } finally {
    setMemoryService(null);
  }

  try {
    const rows = memory.rawStore().listUsage({ taskId: task.taskId });
    assert.equal(rows.length, 1, '调用前失败只能有一条轮级证据，不能伪造模型调用');
    const [row] = rows;
    assert.equal(row.status, 'failed/provider-error');
    assert.equal(row.providerConfirmed, false);
    assert.equal(row.taskId, task.taskId);
    assert.ok(row.roundId, '轮级失败仍要保留真实轮次');
    assert.equal(row.callId, undefined, '没有 modelStarted 时不能伪造 callId');
    assert.ok(row.requestId.startsWith('req_'), '轮级失败沿用 attach 时的请求锚点');
    assert.equal(
      events.some(event => event.type === 'task.model.call.finished' && event.taskId === task.taskId),
      false,
      '模型回合没有开始，就不能写模型调用结束事件'
    );
  } finally {
    memory.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

test('崩溃在报告落盘、决策落盘之后、下一轮派发之前：恢复只派发一次', async () => {
  const { workspace, store, tasks, emit } = nativeResumeHarness();
  const history = [
    { role: 'user', content: '写 old.txt' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'old-call', type: 'function', function: { name: 'fs_writeFile', arguments: '{"path":"old.txt","content":"old"}' } }] },
    { role: 'tool', tool_call_id: 'old-call', content: '{"path":"old.txt","bytes":3}' }
  ];
  const task = nativeTask(tasks, workspace, history);
  // 上一轮已落库：报告 + 决策 + 一个已创建但从未派发的下一轮。
  const previousRound = tasks.createRound({ taskId: task.taskId, inputType: 'user_prompt', requestText: '第一轮' });
  store.insertReport({
    protocol: 'desktop-agent/v1', type: 'execution_report', taskId: task.taskId,
    roundId: previousRound.roundId, planId: `native-${previousRound.roundId}`, status: 'completed',
    nextAction: 'continue', errors: [], createdAt: Date.now() - 10,
    results: [{ stepId: 'old-call', tool: 'fs.writeFile', status: 'completed', verified: true, durationMs: 1, args: { path: 'old.txt' }, result: { path: 'old.txt' } }]
  });
  const pendingRound = tasks.createRound({ taskId: task.taskId, inputType: 'execution_report', requestText: '第二轮（未派发）' });

  const seen = [];
  const orchestrator = new AgentOrchestrator({
    tasks, store, emit,
    adapter: () => ({
      siteLabel: 'same-source', concurrent: true, sourceType: 'cloud',
      contextMeta: { providerId: 'provider-a', modelId: 'model-a' },
      async getStatus() { return { loggedIn: true, pageReady: true, generating: false }; },
      async runToolSession(session) {
        seen.push(session.question);
        session.saveHistory([...session.history, { role: 'assistant', content: '恢复后继续' }]);
        return '恢复后继续';
      },
      cancelWait() {}
    }),
    dbPath: () => path.join(os.tmpdir(), 'native-handoff-journal.json'),
    contextRecovery: async () => ({
      status: 'recovered', pointerSource: 'task-fields', checkpointId: 'cp-1', contextId: 'ctx-1',
      ledger: { entries: [], applied: 0, missing: 0, needsReconciliation: 0, checkedAt: Date.now() }
    })
  });

  await orchestrator.resume(task.taskId);
  const deadline = Date.now() + 5000;
  while (!['completed', 'failed', 'report_pending', 'blocked'].includes(tasks.get(task.taskId).status)) {
    if (Date.now() > deadline) throw new Error(`没有收敛：${tasks.get(task.taskId).status}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(seen.length, 1, '恢复后只派发一次，不补齐也不重复那个未派发的轮次');
  // 未派发的旧轮次保持原样，不被偷偷执行。
  const pendingCalls = store.listEvents(task.taskId).filter(event =>
    event.type === 'task.model.call.started' && event.roundId === pendingRound.roundId
  );
  assert.equal(pendingCalls.length, 0, '未派发的轮次不能被恢复流程补跑');
});

test('运行中排队的用户指令：本轮收口后作为下一轮要求执行，不切断当前步骤', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-native-queue-'));
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const emit = event => events.push(event);
  const tasks = new TaskManager(store, emit);
  const questions = [];
  let round = 0;

  const adapter = {
    siteLabel: 'scripted-queue',
    concurrent: true,
    sourceType: 'cloud',
    contextMeta: { providerId: 'scripted', modelId: 'm1' },
    async getStatus() {
      return { loggedIn: true, pageReady: true, generating: false };
    },
    async runToolSession(session) {
      questions.push(session.question);
      // 目标理解是不暴露工具的短调用：不能替它执行写操作。
      if (session.question.includes('执行前先核对理解')) {
        return '{"goal":"写两个文件并回读","deliverables":["first.txt","queued.txt"],"acceptance":["两个文件内容正确"],"pending":[]}';
      }
      round += 1;
      const call = `model-call-${String(round)}`;
      session.modelStarted(call, 'm1');
      // 第一轮先落一个文件；这一轮还没结束时用户排队的指令必须等到收口后。
      const queuedRound = session.question.includes('queued.txt');
      const target = queuedRound ? 'queued.txt' : 'first.txt';
      await new Promise(resolve => setTimeout(resolve, 40));
      await session.execute('fs_writeFile', { path: target, content: queuedRound ? 'round 2' : 'round 1' }, `write-${String(round)}`);
      await session.execute('fs_readFile', { path: target }, `read-${String(round)}`);
      session.saveHistory([
        { role: 'user', content: session.question },
        { role: 'assistant', content: `完成 ${target}` }
      ]);
      session.output(`完成 ${target}`, '', 'm1');
      session.modelFinished(call, { inputTokens: 10, outputTokens: 5 });
      return `完成 ${target}`;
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
          result: { path: input.args.path, content, sha256: sha(content), lines: 1 }
        };
      }
      return { ok: false, status: 'rejected', error: `测试没有实现 ${input.tool}` };
    }
  });

  const task = await orchestrator.submit({
    prompt: '第一轮写 first.txt，然后回读确认。',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    planners: [{ id: 'scripted', label: 'scripted', adapter }]
  });

  // 任务还在 planning / executing：这一句排队，不能打断第一轮。
  const queued = orchestrator.queueInstruction(task.taskId, '再写 queued.txt，并回读确认。');
  assert.equal(queued.queued, true);
  assert.equal(queued.replaced, false);
  assert.equal(tasks.get(task.taskId).pendingInstruction?.text, '再写 queued.txt，并回读确认。');

  const deadline = Date.now() + 8000;
  let current = tasks.get(task.taskId);
  while (!['completed', 'failed', 'cancelled', 'report_pending', 'blocked', 'interrupted'].includes(current.status)) {
    if (Date.now() > deadline) throw new Error(`任务没有收敛：${current.status}`);
    await new Promise(resolve => setTimeout(resolve, 20));
    current = tasks.get(task.taskId);
  }

  assert.ok(['completed', 'report_pending'].includes(current.status), JSON.stringify({
    status: current.status,
    error: current.error,
    questions,
    logs: events.filter(event => event.type === 'log').map(event => event.message)
  }));
  assert.equal(fs.readFileSync(path.join(workspace, 'first.txt'), 'utf8'), 'round 1', '第一轮的活没被丢掉');
  assert.equal(fs.readFileSync(path.join(workspace, 'queued.txt'), 'utf8'), 'round 2', '排队的指令真的执行了');
  assert.equal(tasks.listRounds(task.taskId).length, 2);
  const handedOff = questions.find(item => item.startsWith('再写 queued.txt，并回读确认。\n\n接着当前任务'));
  assert.ok(handedOff, `第二轮必须带排队的指令：${JSON.stringify(questions)}`);
  assert.doesNotMatch(handedOff, /^第一轮写 first\.txt/, '不重发整段原任务');
  assert.equal(current.pendingInstruction, undefined, '执行后清掉排队，避免下一轮重复');
  assert.ok(events.some(event => event.type === 'task.instruction.queued' && event.taskId === task.taskId));
  assert.ok(events.some(event => event.type === 'task.instruction.consumed' && event.taskId === task.taskId));
});

test('排队指令只接受运行中的任务；停在待确认时明确拒绝', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-native-queue-reject-'));
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const tasks = new TaskManager(store, event => events.push(event));
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => ({ cancelWait() {} }),
    emit: event => events.push(event),
    dbPath: () => path.join(dir, 'agent-journal.json')
  });
  const task = tasks.create({
    prompt: '停着的任务',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'executing');
  tasks.transition(task.taskId, 'verifying');
  tasks.transition(task.taskId, 'report_pending');
  assert.throws(() => orchestrator.queueInstruction(task.taskId, '再做一点'), /只有正在执行的任务才能排队输入/);
  assert.equal(tasks.get(task.taskId).pendingInstruction, undefined);
});

test('运行中插入指令：中止当前模型回合，按新指令重新执行，不新建任务', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-native-steer-'));
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const emit = event => {
    events.push(event);
    if (event.taskId) store.appendEvent({ ...event, eventId: event.eventId ?? `ev_${String(events.length)}`, runId: event.runId ?? event.taskId });
  };
  const tasks = new TaskManager(store, emit);
  let round = 0;
  const questions = [];
  const adapter = {
    siteLabel: 'scripted-steer',
    concurrent: true,
    sourceType: 'cloud',
    contextMeta: { providerId: 'scripted', modelId: 'm1' },
    async getStatus() {
      return { loggedIn: true, pageReady: true, generating: false };
    },
    async runToolSession(session) {
      if (session.question.includes('执行前先核对理解')) {
        return '{"goal":"写两个文件","deliverables":["first.txt","queued.txt"],"acceptance":["两个文件都在"],"pending":[]}';
      }
      round += 1;
      questions.push(session.question);
      session.modelStarted(`call-${String(round)}`, 'm1');
      if (round === 1) {
        session.saveHistory([
          { role: 'user', content: session.question },
          { role: 'assistant', content: '开始第一轮' }
        ]);
        await new Promise(resolve => setTimeout(resolve, 250));
        // 真 Provider 在插入指令时会收到中止；脚本适配器照同一事实抛错。
        if (session.signal.aborted) throw new Error('已取消');
        await session.execute('fs_writeFile', { path: 'first.txt', content: 'first' }, 'w1');
      } else {
        await session.execute('fs_writeFile', { path: 'queued.txt', content: 'second' }, 'w2');
        await session.execute('fs_readFile', { path: 'queued.txt' }, 'r2');
        session.saveHistory([
          { role: 'user', content: session.question },
          { role: 'assistant', content: '完成第二轮' }
        ]);
      }
      session.modelFinished(`call-${String(round)}`, { inputTokens: 5, outputTokens: 2 });
      return `round ${String(round)}`;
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
      const file = path.join(input.grant.rootDir, String(input.args.path));
      if (input.tool === 'fs.writeFile') {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, String(input.args.content), 'utf8');
        return { ok: true, status: 'completed', verified: true, result: { path: input.args.path, bytes: 1 } };
      }
      if (input.tool === 'fs.readFile') {
        const content = fs.readFileSync(file, 'utf8');
        return { ok: true, status: 'completed', verified: true, result: { path: input.args.path, content, lines: 1 } };
      }
      return { ok: false, status: 'rejected', error: 'unsupported' };
    }
  });
  const task = await orchestrator.submit({
    prompt: '写 first.txt。',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    planners: [{ id: 'scripted', label: 'scripted', adapter }]
  });
  const waitFor = async check => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('等待超时');
  };
  await waitFor(() => tasks.get(task.taskId).status === 'executing');
  const queued = orchestrator.queueInstruction(task.taskId, '改成写 queued.txt 并回读。');
  assert.equal(queued.interrupting, true, '运行中插入要中止当前回合');

  const deadline = Date.now() + 10000;
  let current = tasks.get(task.taskId);
  while (!['completed', 'failed', 'cancelled', 'report_pending', 'blocked', 'interrupted'].includes(current.status)) {
    if (Date.now() > deadline) throw new Error(`任务没有收敛：${current.status} / ${current.error ?? ''}`);
    await new Promise(resolve => setTimeout(resolve, 20));
    current = tasks.get(task.taskId);
  }
  const queuedEvents = events.filter(event => event.type === 'task.instruction.queued');
  assert.equal(queuedEvents.length, 1);
  assert.equal(queuedEvents[0].interrupting, true);
  assert.equal(events.filter(event => event.type === 'task.instruction.consumed').length, 1, '指令只消费一次');
  const rounds = store.listRounds(task.taskId);
  assert.equal(rounds.length, 2, JSON.stringify(rounds.map(item => item.requestText.slice(0, 30))));
  assert.match(rounds[1].requestText, /^改成写 queued\.txt/);
  assert.match(questions.at(-1) ?? '', /^改成写 queued\.txt/, '新一轮以用户新指令开头');
  assert.equal(store.listTasks().filter(item => item.taskId === task.taskId).length, 1, '不能新建任务');
  assert.ok(fs.existsSync(path.join(workspace, 'queued.txt')), '新指令真的执行了');
  assert.ok(!fs.existsSync(path.join(workspace, 'first.txt')), '中止后不再执行旧回合的工具');
});

test('远端上下文超限：同一会话内压缩历史后重试，不把任务判死', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-native-context-'));
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const emit = event => {
    events.push(event);
    if (event.taskId) store.appendEvent({ ...event, eventId: event.eventId ?? `ev_${String(events.length)}`, runId: event.runId ?? event.taskId });
  };
  const tasks = new TaskManager(store, emit);
  let attempts = 0;
  let historyBefore = 0;
  let historyAfter = 0;
  const adapter = {
    siteLabel: 'scripted-context',
    concurrent: true,
    sourceType: 'cloud',
    contextMeta: { providerId: 'scripted', modelId: 'm1' },
    async getStatus() {
      return { loggedIn: true, pageReady: true, generating: false };
    },
    async runToolSession(session) {
      if (session.question.includes('执行前先核对理解')) {
        return '{"goal":"写 out.txt","deliverables":["out.txt"],"acceptance":["out.txt 内容为 ok"],"pending":[]}';
      }
      attempts += 1;
      if (attempts === 1) {
        const big = '历史工具结果'.repeat(20_000);
        historyBefore = big.length;
        session.saveHistory([
          { role: 'user', content: session.question },
          { role: 'assistant', content: '读到一大段结果', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'fs_readFile', arguments: '{"path":"big.txt"}' } }] },
          { role: 'tool', tool_call_id: 'c1', name: 'fs_readFile', content: big }
        ]);
        throw new Error('云端说请求有问题（400）：{"error":{"message":"Your request resulted in more tokens than this model\'s maximum context length allows. Please reduce the length of the messages or run compaction."}}');
      }
      historyAfter = (tasks.get(session.taskId).nativeHistory ?? []).reduce((sum, message) => sum + message.content.length, 0);
      await session.execute('fs_writeFile', { path: 'out.txt', content: 'ok' }, 'w1');
      await session.execute('fs_readFile', { path: 'out.txt' }, 'r1');
      session.saveHistory([
        { role: 'user', content: session.question },
        { role: 'assistant', content: '完成' }
      ]);
      return '完成';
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
      const file = path.join(input.grant.rootDir, String(input.args.path));
      if (input.tool === 'fs.writeFile') {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, String(input.args.content), 'utf8');
        return { ok: true, status: 'completed', verified: true, result: { path: input.args.path, bytes: 2 } };
      }
      if (input.tool === 'fs.readFile') {
        const content = fs.readFileSync(file, 'utf8');
        return { ok: true, status: 'completed', verified: true, result: { path: input.args.path, content, lines: 1 } };
      }
      return { ok: false, status: 'rejected', error: 'unsupported' };
    }
  });
  const task = await orchestrator.submit({
    prompt: '写 out.txt 并回读。',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    planners: [{ id: 'scripted', label: 'scripted', adapter }]
  });
  const deadline = Date.now() + 8000;
  let current = tasks.get(task.taskId);
  while (!['completed', 'failed', 'cancelled', 'report_pending', 'blocked', 'interrupted'].includes(current.status)) {
    if (Date.now() > deadline) throw new Error(`任务没有收敛：${current.status} / ${current.error ?? ''}`);
    await new Promise(resolve => setTimeout(resolve, 20));
    current = tasks.get(task.taskId);
  }
  assert.equal(attempts, 2, '上下文错误后要在同一轮重试一次');
  assert.ok(historyAfter < historyBefore, `历史要被压缩：${String(historyBefore)} → ${String(historyAfter)}`);
  assert.ok(events.some(event => event.type === 'context.event' && event.event === 'context.compaction.started'));
  assert.equal(store.listRounds(task.taskId).length, 1, '重试不新建轮次');
  assert.notEqual(current.status, 'failed', JSON.stringify({ status: current.status, error: current.error }));
});

test('问题分析卡片：报告落库后持久化到任务并进事件，主对话可读', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-native-analysis-card-'));
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const emit = event => {
    events.push(event);
    if (event.taskId) store.appendEvent({ ...event, eventId: event.eventId ?? `ev_${String(events.length)}`, runId: event.runId ?? event.taskId });
  };
  const tasks = new TaskManager(store, emit);
  const adapter = {
    siteLabel: 'scripted-card',
    concurrent: true,
    sourceType: 'cloud',
    contextMeta: { providerId: 'scripted', modelId: 'm1' },
    async getStatus() {
      return { loggedIn: true, pageReady: true, generating: false };
    },
    async runToolSession(session) {
      if (session.question.includes('执行前先核对理解')) {
        return '{"goal":"写并回读 out.txt","deliverables":["out.txt"],"acceptance":["out.txt 内容为 ok"],"pending":[]}';
      }
      await session.execute('fs_writeFile', { path: 'out.txt', content: 'ok' }, 'w1');
      await session.execute('fs_readFile', { path: 'out.txt' }, 'r1');
      session.saveHistory([
        { role: 'user', content: session.question },
        { role: 'assistant', content: '完成' }
      ]);
      return '完成';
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
      const file = path.join(input.grant.rootDir, String(input.args.path));
      if (input.tool === 'fs.writeFile') {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, String(input.args.content), 'utf8');
        return { ok: true, status: 'completed', verified: true, result: { path: input.args.path, bytes: 2 } };
      }
      if (input.tool === 'fs.readFile') {
        const content = fs.readFileSync(file, 'utf8');
        return { ok: true, status: 'completed', verified: true, result: { path: input.args.path, content, lines: 1 } };
      }
      return { ok: false, status: 'rejected', error: 'unsupported' };
    }
  });
  const task = await orchestrator.submit({
    prompt: '把 ok 写进 out.txt 并回读。',
    permissionPreset: 'danger-full-access',
    workspaceRoot: workspace,
    planners: [{ id: 'scripted', label: 'scripted', adapter }]
  });
  const deadline = Date.now() + 8000;
  let current = tasks.get(task.taskId);
  while (!['completed', 'failed', 'cancelled', 'report_pending', 'blocked', 'interrupted'].includes(current.status)) {
    if (Date.now() > deadline) throw new Error(`任务没有收敛：${current.status}`);
    await new Promise(resolve => setTimeout(resolve, 20));
    current = tasks.get(task.taskId);
  }
  const created = events.find(event => event.type === 'analysis.card.created');
  assert.ok(created, JSON.stringify(events.filter(event => event.type === 'log').map(event => event.message).slice(-5)));
  assert.equal(created.card.ownership.taskId, task.taskId);
  assert.equal(created.card.ownership.roundId, current.currentRoundId);
  assert.ok(created.card.findings.some(item => item.text.includes('改动')), JSON.stringify(created.card.findings));
  assert.equal(tasks.get(task.taskId).analysisCards?.length, 1, '卡片持久化到任务');
  const conversation = buildTaskConversation(events, { prompt: '把 ok 写进 out.txt 并回读。', status: current.status });
  const note = conversation.find(entry => entry.kind === 'note' && entry.subtype === 'analysis_card');
  assert.ok(note, '主对话要能看到分析卡片');
  assert.match(note.text, /分析卡片/);
  assert.match(note.detail ?? '', /发现/);
});
