/**
 * E4 端到端：真实 Unix Socket + 生成的 stdio 代理。
 * 用一个独立 MCP 客户端进程完成 initialize → tools/list → submit → read。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { McpSocketServer } from '../out-test/main/mcp/socket-server.js';

function snapshot(task) {
  return {
    taskId: task.taskId,
    title: task.prompt.slice(0, 40),
    userPrompt: task.prompt,
    status: 'completed',
    permissionPreset: task.permissionPreset,
    workspaceRoot: task.workspaceRoot,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    skills: [],
    lastSequence: 1,
    terminal: true
  };
}

test('Unix Socket + stdio 代理：外部客户端提交并读取同一任务', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-mcp-socket-'));
  const workspace = path.join(root, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const tasks = new Map();
  const runtime = {
    async submitTask(caller, input) {
      tasks.set(input.idempotencyKey, {
        taskId: 'task-fixed-1',
        prompt: input.prompt,
        permissionPreset: input.permissionPreset,
        workspaceRoot: input.workspaceRoot
      });
      return { task: snapshot(tasks.get(input.idempotencyKey)), idempotentReplay: false };
    },
    getTask(caller, taskId) {
      const task = [...tasks.values()].find(item => item.taskId === taskId);
      if (!task) throw new Error('任务不存在');
      return snapshot(task);
    },
    listTasks() {
      return [...tasks.values()].map(snapshot);
    },
    listEvents() {
      return { taskId: 'task-fixed-1', cursor: 0, nextCursor: 0, events: [], truncated: false, oldestSequence: null, latestSequence: 0 };
    },
    async waitTask(caller, taskId) {
      return { task: this.getTask(caller, taskId), events: this.listEvents(), timedOut: false };
    },
    getReport() {
      return { taskId: 'task-fixed-1', latest: null, reports: [] };
    },
    listDeliverables() {
      return [{ path: path.join(workspace, 'result.ts'), kind: 'changed', rounds: ['r1'] }];
    },
    listSkills() {
      return [];
    },
    async pauseTask() { throw new Error('not used'); },
    async resumeTask() { throw new Error('not used'); },
    async cancelTask() { throw new Error('not used'); },
    async approveStep() { throw new Error('not used'); },
    async rejectStep() { throw new Error('not used'); },
    async approvePlan() { throw new Error('not used'); }
  };

  const server = new McpSocketServer({
    runtime,
    rootDir: path.join(root, 'mcp'),
    allowedWorkspaces: [root]
  });
  const info = await server.start();
  assert.ok(fs.existsSync(info.socketPath));
  assert.equal(fs.statSync(info.socketPath).mode & 0o777, 0o600, 'socket 只允许当前用户');
  assert.equal(fs.statSync(info.configPath).mode & 0o777, 0o600, '客户端配置含 token，必须 0600');

  const child = spawn(process.execPath, [info.proxyPath], {
    env: { ...process.env, THINKFUSION_USER_DATA: root },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let buffer = '';
  const pending = new Map();
  let nextId = 1;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });

  const request = (method, params = {}) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`客户端等待超时：${method}`));
      }, 15_000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  };

  try {
    const init = await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'independent-client', version: '1.0.0' }
    });
    assert.equal(init.result.serverInfo.name, 'thinkfusion');

    const tools = await request('tools/list');
    assert.ok(tools.result.tools.some(tool => tool.name === 'thinkfusion_submit_task'));

    const submitted = await request('tools/call', {
      name: 'thinkfusion_submit_task',
      arguments: {
        prompt: '从独立 MCP 客户端提交',
        permissionPreset: 'workspace-write',
        workspaceRoot: workspace,
        idempotencyKey: 'socket-1'
      }
    });
    assert.equal(submitted.result.isError, undefined);
    assert.equal(submitted.result.structuredContent.task.taskId, 'task-fixed-1');
    assert.equal(submitted.result.structuredContent.task.workspaceRoot, workspace);

    const read = await request('resources/read', { uri: 'thinkfusion://tasks/task-fixed-1/deliverables' });
    const deliverables = JSON.parse(read.result.contents[0].text);
    assert.equal(deliverables[0].path, path.join(workspace, 'result.ts'));
    assert.equal(stderr, '', `代理不应向 stderr 输出错误：${stderr}`);
  } finally {
    child.kill('SIGTERM');
    await server.stop();
  }
});
