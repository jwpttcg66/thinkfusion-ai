import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { startCliToolBridge } from '../out-test/main/execution/cli-tool-bridge.js';
import { CliAnswerAgent } from '../out-test/main/execution/cli-answer-agent.js';

function rpcClient(command, args, env) {
  const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  let seq = 0;
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  });
  const send = (method, params) => new Promise(resolve => {
    const id = ++seq;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const notify = method => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  return { child, send, notify };
}

test('私有 MCP 桥只暴露业务工具，调用回主进程网关', async () => {
  const calls = [];
  const gateway = {
    async call(input) {
      calls.push(input);
      if (input.nativeName === 'fs_readFile') {
        return {
          call: { callId: 'c1', tool: 'fs.readFile', args: input.args },
          status: 'completed',
          result: { content: '真实内容', sha256: 'abc' },
          verified: true,
          durationMs: 1
        };
      }
      return {
        call: { callId: 'c2', tool: 'fs.writeFile', args: input.args },
        status: 'rejected',
        error: '未授权工具：fs.writeFile',
        errorCode: 'TOOL_NOT_ALLOWED',
        verified: false,
        durationMs: 0
      };
    }
  };
  const grant = { taskId: 't1', rootDir: '/tmp', allowedTools: ['fs.readFile', 'fs.writeFile'] };
  const bridge = await startCliToolBridge({ grant, gateway, allowedTools: ['fs.readFile', 'fs.writeFile'] });
  const config = JSON.parse(bridge.mcpConfig);
  const server = config.mcpServers.thinkfusion;
  const client = rpcClient(server.command, server.args, server.env);
  try {
    const init = await client.send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test' } });
    assert.equal(init.result.serverInfo.name, 'thinkfusion-tool-gateway');
    client.notify('notifications/initialized');

    const list = await client.send('tools/list', {});
    assert.deepEqual(list.result.tools.map(tool => tool.name), ['fs_readFile', 'fs_writeFile']);
    const leaked = JSON.stringify(list.result.tools);
    for (const key of ['taskId', 'runId', 'grantVersion', 'expectedHash']) assert.ok(!leaked.includes(key));

    const read = await client.send('tools/call', { name: 'fs_readFile', arguments: { path: 'a.txt' } });
    assert.equal(read.result.isError, false);
    assert.equal(JSON.parse(read.result.content[0].text).content, '真实内容');

    const write = await client.send('tools/call', { name: 'fs_writeFile', arguments: { path: 'a.txt', content: 'x' } });
    assert.equal(write.result.isError, true);
    assert.equal(JSON.parse(write.result.content[0].text).errorCode, 'TOOL_NOT_ALLOWED');
    assert.equal(calls.length, 2);
  } finally {
    client.child.kill('SIGTERM');
    await bridge.close();
  }
});

test('CLI 原生工具会话收到 abort 会终止实际进程', async () => {
  let cancelled = false;
  let finish;
  const agent = new CliAnswerAgent('qoder', {
    view: () => ({ id: 'cli:qoder', label: 'Qoder CLI', available: true }),
    run: async () => { throw new Error('不该走问答入口'); },
    cancel: () => {
      cancelled = true;
      finish();
      return true;
    },
    runToolSession: () => new Promise(resolve => {
      finish = () => resolve({
        text: '',
        exitCode: null,
        timedOut: false,
        cancelled: true,
        durationMs: 1,
        stderrTail: '',
        toolUses: 0,
        errorClassification: null
      });
    })
  });
  const controller = new AbortController();
  let finished = 0;
  const pending = agent.runToolSession({
    question: '写一个文件',
    rootDir: '/tmp',
    tools: [],
    signal: controller.signal,
    execute: async () => ({}),
    modelStarted: () => {},
    modelFinished: () => { finished += 1; },
    output: () => {},
    saveHistory: () => {},
    saveSession: () => {}
  });
  controller.abort();
  await assert.rejects(pending, /取消/);
  assert.equal(cancelled, true);
  assert.equal(finished, 1);
});
