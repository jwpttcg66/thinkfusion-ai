/**
 * E1/E4 共享应用服务与对外 MCP 协议回归：
 * - 重复 idempotencyKey 只产生一个 taskId；同键不同内容明确冲突；
 * - 事件按 sequence 游标补读；
 * - 交付文件来自全部轮次；
 * - 两级客户端范围：只读不能提交、不能控制别人的任务；
 * - 无 token、danger-full-access 被拒绝。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AgentStore } from '../out-test/main/store.js';
import { TaskManager } from '../out-test/main/task-manager.js';
import { RuntimeApi, desktopCaller } from '../out-test/main/runtime-api.js';
import { McpAccessStore } from '../out-test/main/mcp/access.js';
import { McpServerSession } from '../out-test/main/mcp/server.js';

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-runtime-'));
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const emit = event => events.push(event);
  const tasks = new TaskManager(store, emit);
  const submitted = [];
  const runtime = new RuntimeApi({
    store,
    submitTask: async (input, origin) => {
      submitted.push({ input, origin });
      const task = tasks.create({
        prompt: input.prompt,
        permissionPreset: input.permissionPreset,
        ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
        executionEngine: 'single-tool-loop/v1',
        origin
      });
      tasks.patch(task.taskId, { status: 'completed', nativeHistory: [{ role: 'user', content: 'SECRET_NATIVE_HISTORY' }] });
      store.appendEvent({
        type: 'log', at: Date.now(), taskId: task.taskId, level: 'info',
        message: '第一段', sequence: store.nextSequence(task.taskId)
      });
      store.appendEvent({
        type: 'log', at: Date.now(), taskId: task.taskId, level: 'info',
        message: '第二段', sequence: store.nextSequence(task.taskId)
      });
      store.insertReport({
        protocol: 'v1',
        type: 'execution_report',
        taskId: task.taskId,
        roundId: 'round-1',
        planId: 'plan-1',
        status: 'completed',
        results: [],
        errors: [],
        nextAction: 'complete',
        createdAt: Date.now(),
        verification: { verified: true, reasons: [], changedFiles: 1, changedPaths: [path.join(workspace, 'a.ts')] }
      });
      store.insertReport({
        protocol: 'v1',
        type: 'execution_report',
        taskId: task.taskId,
        roundId: 'round-2',
        planId: 'plan-2',
        status: 'completed',
        results: [{
          stepId: 's1', tool: 'fs.writeFile', status: 'completed', verified: true, durationMs: 1,
          args: {}, result: { path: path.join(workspace, 'b.ts') }
        }],
        errors: [],
        nextAction: 'complete',
        createdAt: Date.now() + 1,
        verification: { verified: true, reasons: [], changedFiles: 0, changedPaths: [] }
      });
      store.insertReport({
        protocol: 'v1',
        type: 'execution_report',
        taskId: task.taskId,
        roundId: 'round-3',
        planId: 'plan-3',
        status: 'completed',
        results: [{
          stepId: 's2', tool: 'fs.readFile', status: 'completed', verified: true, durationMs: 1,
          args: {}, result: { path: path.join(workspace, 'input.txt'), bytes: 1 }
        }],
        errors: [],
        nextAction: 'complete',
        createdAt: Date.now() + 2,
        verification: { verified: true, reasons: [], changedFiles: 0, changedPaths: [] }
      });
      return store.getTask(task.taskId);
    },
    controls: {
      pause: async () => undefined,
      resume: async () => undefined,
      cancel: async () => undefined,
      approvePlan: async () => undefined,
      approveStep: async () => undefined,
      rejectStep: async () => undefined
    },
    dataDir: path.join(dir, 'mcp')
  });
  return { dir, workspace, store, tasks, runtime, submitted };
}

function callerFor(access, id, overrides = {}) {
  const token = access.addClient({
    id,
    label: id,
    allowedWorkspaces: overrides.allowedWorkspaces ?? [overrides.workspace ?? os.homedir()],
    maxPermissionPreset: overrides.maxPermissionPreset ?? 'workspace-write',
    canSubmit: overrides.canSubmit ?? true,
    canControl: overrides.canControl ?? true,
    canApprove: overrides.canApprove ?? overrides.canControl ?? true
  }).token;
  return { token, caller: access.resolve(token) };
}

function rpc(session, method, params, id = 1) {
  return session.handle({ jsonrpc: '2.0', id, method, params });
}

test('Runtime API：幂等、游标、交付并集与权限范围', async () => {
  const { dir, workspace, store, runtime } = harness();
  const access = new McpAccessStore(path.join(dir, 'mcp'));
  const writer = callerFor(access, 'writer-client', { workspace, canControl: true });

  const first = await runtime.submitTask(writer.caller, {
    prompt: '修一个 bug',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    idempotencyKey: 'req-1'
  });
  const replay = await runtime.submitTask(writer.caller, {
    prompt: '修一个 bug',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    idempotencyKey: 'req-1'
  });
  assert.equal(first.idempotentReplay, false);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(first.task.taskId, replay.task.taskId);
  assert.equal(store.listTasks().length, 1, '重复提交不能产生第二个任务');

  await assert.rejects(
    runtime.submitTask(writer.caller, {
      prompt: '换一个内容',
      permissionPreset: 'workspace-write',
      workspaceRoot: workspace,
      idempotencyKey: 'req-1'
    }),
    /不同内容/
  );

  const page = runtime.listEvents(writer.caller, first.task.taskId, 0, 1);
  assert.equal(page.events.length, 1);
  assert.equal(page.nextCursor, 1);
  const next = runtime.listEvents(writer.caller, first.task.taskId, page.nextCursor, 10);
  assert.equal(next.events.length, 1);
  assert.equal(next.events[0].sequence, 2);

  const deliverables = runtime.listDeliverables(writer.caller, first.task.taskId);
  assert.deepEqual(deliverables.map(item => path.basename(item.path)).sort(), ['a.ts', 'b.ts']);
  assert.equal(deliverables.some(item => item.path.endsWith('input.txt')), false, '读取到的输入文件不是交付物');

  // 停/取消与审批分开：能控制不等于能替用户批准写盘。
  await runtime.pauseTask(writer.caller, first.task.taskId);
  await assert.rejects(
    runtime.approveStep({ ...writer.caller, canApprove: false }, { taskId: first.task.taskId, stepId: 'step-1' }),
    /没有审批权限/
  );
  await runtime.approveStep({ ...writer.caller, canApprove: true }, { taskId: first.task.taskId, stepId: 'step-1' });

  const waited = await runtime.waitTask(writer.caller, first.task.taskId, { afterSequence: 0, timeoutMs: 100 });
  assert.equal(waited.task.terminal, true);
  assert.ok(waited.events.events.length >= 1);

  // 桌面看到同一条任务。
  assert.equal(runtime.getTask(desktopCaller(), first.task.taskId).taskId, first.task.taskId);

  const reader = callerFor(access, 'reader-client', { workspace, canSubmit: false, canControl: false, maxPermissionPreset: 'read-only' });
  assert.equal(runtime.getTask(reader.caller, first.task.taskId).taskId, first.task.taskId, '授权工作区内可读');
  await assert.rejects(
    runtime.submitTask(reader.caller, {
      prompt: '只读客户端', permissionPreset: 'read-only', workspaceRoot: workspace, idempotencyKey: 'r-1'
    }),
    /没有提交任务权限/
  );
  await assert.rejects(runtime.cancelTask(reader.caller, first.task.taskId), /没有任务控制权限/);

  const outsider = callerFor(access, 'outsider', { workspace: path.join(dir, 'other') });
  assert.throws(
    () => runtime.getTask(outsider.caller, first.task.taskId),
    /无权访问任务/
  );
});

test('对外 MCP：握手、工具、资源、越权与权限档', async () => {
  const { dir, workspace, runtime } = harness();
  const access = new McpAccessStore(path.join(dir, 'mcp'));
  const writer = callerFor(access, 'writer-client', { workspace });
  const reader = callerFor(access, 'reader-client', { workspace, canSubmit: false, canControl: false, maxPermissionPreset: 'read-only' });

  const noToken = new McpServerSession({ runtime, resolveCaller: token => access.resolve(token) });
  const denied = await rpc(noToken, 'initialize', { protocolVersion: '2025-06-18' });
  assert.equal(denied.error.code, -32001);

  const session = new McpServerSession({ runtime, resolveCaller: token => access.resolve(token) });
  const init = await rpc(session, 'initialize', {
    protocolVersion: '2025-06-18',
    clientInfo: { name: 'test-client', version: '1.0.0' },
    _meta: { thinkfusion: { token: writer.token } }
  });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.name, 'thinkfusion');

  const tools = await rpc(session, 'tools/list', {}, 2);
  const names = tools.result.tools.map(tool => tool.name);
  assert.ok(names.includes('thinkfusion_submit_task'));
  assert.ok(names.includes('thinkfusion_list_events'));

  const submitted = await session.handle({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: {
      name: 'thinkfusion_submit_task',
      arguments: {
        prompt: '通过 MCP 提交',
        permissionPreset: 'workspace-write',
        workspaceRoot: workspace,
        idempotencyKey: 'mcp-1'
      }
    }
  });
  assert.equal(submitted.result.isError, undefined);
  const taskId = submitted.result.structuredContent.task.taskId;
  assert.ok(taskId);

  const again = await session.handle({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: {
      name: 'thinkfusion_submit_task',
      arguments: {
        prompt: '通过 MCP 提交',
        permissionPreset: 'workspace-write',
        workspaceRoot: workspace,
        idempotencyKey: 'mcp-1'
      }
    }
  });
  assert.equal(again.result.structuredContent.task.taskId, taskId);
  assert.equal(again.result.structuredContent.idempotentReplay, true);

  const events = await session.handle({
    jsonrpc: '2.0', id: 10, method: 'tools/call',
    params: { name: 'thinkfusion_list_events', arguments: { taskId, afterSequence: 0, limit: 200 } }
  });
  assert.equal(events.result.isError, undefined);
  assert.equal(events.result.content[0].text.includes('SECRET_NATIVE_HISTORY'), false, '对外事件不能带 nativeHistory');

  const danger = await session.handle({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: {
      name: 'thinkfusion_submit_task',
      arguments: {
        prompt: '越权', permissionPreset: 'danger-full-access',
        workspaceRoot: workspace, idempotencyKey: 'mcp-danger'
      }
    }
  });
  assert.equal(danger.error.code, -32602);
  assert.match(danger.error.message, /danger-full-access/);

  const resources = await rpc(session, 'resources/list', {}, 6);
  assert.ok(resources.result.resources.some(item => item.uri === `thinkfusion://tasks/${taskId}`));
  const read = await rpc(session, 'resources/read', { uri: `thinkfusion://tasks/${taskId}/deliverables` }, 7);
  assert.deepEqual(
    JSON.parse(read.result.contents[0].text).map(item => path.basename(item.path)).sort(),
    ['a.ts', 'b.ts']
  );

  // 只读客户端：能看到工具，但提交被拒；也不能取消 writer 的任务。
  const readSession = new McpServerSession({ runtime, resolveCaller: token => access.resolve(token) });
  await rpc(readSession, 'initialize', {
    protocolVersion: '2025-06-18',
    _meta: { thinkfusion: { token: reader.token } }
  });
  const readSubmit = await readSession.handle({
    jsonrpc: '2.0', id: 8, method: 'tools/call',
    params: {
      name: 'thinkfusion_submit_task',
      arguments: {
        prompt: '只读', permissionPreset: 'read-only',
        workspaceRoot: workspace, idempotencyKey: 'mcp-read'
      }
    }
  });
  assert.equal(readSubmit.result.isError, true);
  assert.match(readSubmit.result.content[0].text, /没有提交任务权限/);

  const crossControl = await readSession.handle({
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: { name: 'thinkfusion_cancel_task', arguments: { taskId } }
  });
  assert.equal(crossControl.result.isError, true);
  assert.match(crossControl.result.content[0].text, /没有任务控制权限/);
});
