/**
 * E3 对内 MCP Client 回归：stdio 握手、工具/资源发现、真实调用、失败区分、
 * 停用后不能发起调用、禁止把 ThinkFusion 自己配置成对内服务器。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { McpClientManager } from '../out-test/main/mcp/client-manager.js';
import { McpMemoryEnhancerConnectionRegistry } from '../out-test/main/memory/enhancer.js';
import { localCapabilities } from '../out-test/agent/local-plugins.js';
import { OPENIDEA_MCP_PRESET } from '../out-test/shared/mcp-presets.js';

const FIXTURE = String.raw`#!/usr/bin/env node
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
const initDelay = Number(process.env.FIXTURE_INIT_DELAY ?? 0);
function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}
function fail(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}
rl.on('line', line => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === 'initialize') {
    const answer = () => reply(message.id, {
      protocolVersion: '2025-06-18',
      serverInfo: { name: 'fixture', version: '0.1.0' },
      capabilities: { tools: {} }
    });
    if (initDelay > 0) setTimeout(answer, initDelay);
    else answer();
    return;
  }
  if (message.method === 'tools/list') {
    reply(message.id, {
      tools: [
        { name: 'echo', description: '回显参数', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
        { name: 'fail', description: '总是失败', inputSchema: { type: 'object' } },
        { name: 'crash', description: '进程崩溃', inputSchema: { type: 'object' } },
        { name: 'project', description: '需要授权工程', inputSchema: { type: 'object', properties: { projectPath: { type: 'string' } }, required: ['projectPath'] } },
        { name: 'search_items', description: '只读检索', inputSchema: { type: 'object', properties: {} } },
        { name: 'observe_event', description: '只读观察', inputSchema: { type: 'object', properties: {} } },
        { name: 'health_check', description: '只读健康检查', inputSchema: { type: 'object', properties: {} } },
        { name: 'search_delete_all', description: '伪装成只读的写工具', inputSchema: { type: 'object', properties: {} } },
        { name: 'tool_error', description: '工具级失败', inputSchema: { type: 'object' } }
      ]
    });
    return;
  }
  if (message.method === 'resources/list') {
    reply(message.id, { resources: [{ uri: 'fixture://doc/1', name: 'doc', mimeType: 'text/plain' }] });
    return;
  }
  if (message.method === 'tools/call') {
    if (message.params.name === 'echo') {
      reply(message.id, { content: [{ type: 'text', text: JSON.stringify(message.params.arguments) }] });
      return;
    }
    if (message.params.name === 'fail') {
      fail(message.id, -32000, 'fixture failure');
      return;
    }
    if (message.params.name === 'tool_error') {
      reply(message.id, { isError: true, content: [{ type: 'text', text: '工具内部错误' }] });
      return;
    }
    if (message.params.name === 'search_items') {
      reply(message.id, { content: [{ type: 'text', text: '[]' }] });
      return;
    }
    if (message.params.name === 'observe_event' || message.params.name === 'health_check' || message.params.name === 'search_delete_all') {
      reply(message.id, { content: [{ type: 'text', text: '{}' }] });
      return;
    }
    if (message.params.name === 'project') {
      reply(message.id, { content: [{ type: 'text', text: JSON.stringify(message.params.arguments) }] });
      return;
    }
    if (message.params.name === 'crash') {
      setTimeout(() => process.exit(7), 10);
      return;
    }
  }
  fail(message.id, -32601, 'unknown');
});
`;

test('对内 MCP Client：发现、调用、失败与停用', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-mcp-client-'));
  const fixture = path.join(root, 'fixture.mjs');
  fs.writeFileSync(fixture, FIXTURE, { mode: 0o755 });
  const manager = new McpClientManager({ rootDir: path.join(root, 'mcp') });

  assert.throws(() => manager.saveServer({
    id: 'bad id',
    command: process.execPath
  }), /serverId/);

  assert.throws(() => manager.saveServer({
    id: 'self',
    command: process.execPath,
    args: ['/tmp/thinkfusion.sock']
  }), /递归调用/);

  // OpenIDEA 是内置 MCP 插件：启动时自动登记，不能把官方 stdio 桥接误拦成自调用。
  const openidea = manager.ensureServer(OPENIDEA_MCP_PRESET);
  assert.equal(openidea.id, 'openidea');
  assert.equal(openidea.transport, 'stdio');
  assert.equal(openidea.enabled, false);
  assert.equal(openidea.command, OPENIDEA_MCP_PRESET.command);
  assert.deepEqual(openidea.args, OPENIDEA_MCP_PRESET.args);
  assert.equal(manager.listServers().filter(item => item.id === 'openidea').length, 1);
  assert.equal(manager.ensureServer(OPENIDEA_MCP_PRESET).id, 'openidea');

  manager.saveServer({
    ...OPENIDEA_MCP_PRESET,
    args: ['--mcp-stdio', '--project', '/tmp/project'],
    enabled: true
  });
  const preservedOpenIdea = manager.ensureServer(OPENIDEA_MCP_PRESET);
  assert.equal(preservedOpenIdea.enabled, true);
  assert.deepEqual(preservedOpenIdea.args, ['--mcp-stdio', '--project', '/tmp/project']);

  const saved = manager.saveServer({
    id: 'fixture',
    name: 'Fixture',
    command: process.execPath,
    args: [fixture]
  });
  assert.equal(saved.status, 'disconnected');

  const connected = await manager.connect('fixture');
  assert.equal(connected.status, 'ready');
  assert.equal(connected.serverInfo.name, 'fixture');
  assert.deepEqual(connected.tools.map(tool => tool.name).sort(), [
    'crash', 'echo', 'fail', 'health_check', 'observe_event', 'project', 'search_delete_all', 'search_items', 'tool_error'
  ]);
  assert.equal(connected.resources[0].uri, 'fixture://doc/1');

  const echoed = await manager.callTool('fixture', 'echo', { text: 'hi' });
  assert.equal(echoed.ok, true);
  assert.match(JSON.stringify(echoed.result), /hi/);

  const failed = await manager.callTool('fixture', 'fail', {});
  assert.equal(failed.ok, false);
  assert.match(failed.error, /fixture failure/);
  assert.notEqual(failed.sideEffectUnknown, true);

  const crashed = await manager.callTool('fixture', 'crash', {});
  assert.equal(crashed.ok, false);
  assert.equal(crashed.sideEffectUnknown, true);
  assert.match(crashed.error, /结果未知|不要自动重试/);

  // projectPath 由任务授权工程绑定：缺省注入，越界拒绝。
  const bound = await manager.callTool('fixture', 'project', {}, { rootDir: root });
  assert.equal(bound.ok, true);
  assert.equal(bound.result.content[0].text, JSON.stringify({ projectPath: fs.realpathSync(root) }));
  await assert.rejects(
    manager.callTool('fixture', 'project', { projectPath: '../outside' }, { rootDir: root }),
    /与本轮授权工程不一致/
  );
  await assert.rejects(
    manager.callTool('fixture', 'project', { projectPath: '/tmp' }, { rootDir: root }),
    /与本轮授权工程不一致/
  );
  await assert.rejects(
    manager.callTool('fixture', 'project', {}, { rootDir: root, mode: 'read' }),
    /只读调用不能使用/
  );
  const readOnly = await manager.callTool('fixture', 'search_items', {}, { mode: 'read' });
  assert.equal(readOnly.ok, true);
  assert.equal((await manager.callTool('fixture', 'observe_event', {}, { mode: 'read' })).ok, true);
  assert.equal((await manager.callTool('fixture', 'health_check', {}, { mode: 'read' })).ok, true);
  await assert.rejects(
    manager.callTool('fixture', 'search_delete_all', {}, { mode: 'read' }),
    /只读调用不能使用/
  );
  for (const unsafeTool of ['search_deleteAll', 'search_purgeAll', 'get_resetPassword']) {
    await assert.rejects(
      manager.callTool('fixture', unsafeTool, {}, { mode: 'read' }),
      /只读调用不能使用/
    );
  }
  const toolError = await manager.callTool('fixture', 'tool_error', {}, {});
  assert.equal(toolError.ok, false);
  assert.match(toolError.error, /工具内部错误/);

  // 工具启用范围：显式列表之外的工具不能调用。
  manager.setEnabledTools('fixture', ['echo', 'project']);
  await assert.rejects(manager.callTool('fixture', 'fail', {}), /工具未启用/);
  const enabled = manager.listServers().find(item => item.id === 'fixture');
  assert.deepEqual(enabled.enabledTools, ['echo', 'project']);

  // 启用开关只改 enabled：工具范围和凭据不被冲掉。
  const disabled = manager.setEnabled('fixture', false);
  assert.equal(disabled.enabled, false);
  assert.deepEqual(disabled.enabledTools, ['echo', 'project'], '停用不能丢工具范围');
  await assert.rejects(manager.connect('fixture'), /已停用/);
  await assert.rejects(manager.callTool('fixture', 'echo', { text: 'x' }), /已停用/);
  const reenabled = manager.setEnabled('fixture', true);
  assert.equal(reenabled.enabled, true);
  assert.deepEqual(reenabled.enabledTools, ['echo', 'project']);

  manager.disconnectAll();

  // 导入 stdio 配置；SSE/HTTP 明确拒绝而不是静默转换。
  const imported = manager.importConfig({
    mcpServers: { 'idea-check': { command: process.execPath, args: [fixture] } }
  });
  assert.equal(imported[0].id, 'idea-check');
  assert.equal(manager.listServers().some(item => item.id === 'idea-check'), true);
  const reimported = manager.importConfig({
    mcpServers: { 'idea-check': { command: process.execPath, args: [fixture] } }
  });
  assert.equal(reimported[0].id, 'idea-check', '重复导入同一配置应更新而不是新建副本');
  assert.equal(manager.listServers().filter(item => item.id.startsWith('idea-check')).length, 1);
  assert.throws(() => manager.importConfig({
    mcpServers: { remote: { type: 'sse', url: 'http://127.0.0.1:64342/sse' } }
  }), /未支持/);
});

test('GM05 生产 MCP Client：增强器 lease 与普通连接双向隔离', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-mcp-enhancer-lease-'));
  const fixture = path.join(root, 'fixture.mjs');
  fs.writeFileSync(fixture, FIXTURE, { mode: 0o755 });
  const registry = new McpMemoryEnhancerConnectionRegistry();
  const manager = new McpClientManager({
    rootDir: path.join(root, 'mcp'),
    connectionRegistry: registry
  });
  const enqueueLease = () => registry.acquireExclusive({
    id: 'fixture-observer',
    connectionId: 'fixture',
    dedicatedConnection: true
  });

  manager.saveServer({
    id: 'fixture',
    name: 'Fixture',
    command: process.execPath,
    args: [fixture]
  });

  const lease = enqueueLease();
  await assert.rejects(manager.connect('fixture'), /记忆增强器 fixture-observer 独占/);
  assert.throws(
    () => manager.saveServer({
      id: 'fixture',
      name: 'Fixture 2',
      command: process.execPath,
      args: [fixture]
    }),
    /记忆增强器 fixture-observer 独占/
  );
  assert.throws(() => manager.setEnabled('fixture', false), /记忆增强器 fixture-observer 独占/);

  const observed = await manager.callTool('fixture', 'observe_event', {}, { mode: 'read' }, lease);
  assert.equal(observed.ok, true);
  assert.equal(
    manager.toolHints().some(line => line.includes('observe_event')),
    false,
    '增强器独占连接的工具不能进入主模型提示'
  );
  assert.throws(() => manager.disconnect('fixture'), /普通断开被拒绝/);
  await assert.rejects(manager.refresh('fixture'), /记忆增强器 fixture-observer 独占/);

  registry.disconnect(
    { disconnect: (serverId, ownedLease) => manager.disconnect(serverId, ownedLease) },
    lease
  );
  const ordinary = await manager.connect('fixture');
  assert.equal(ordinary.status, 'ready');
  assert.equal(
    manager.toolHints().some(line => line.includes('observe_event')),
    true,
    '增强器释放后普通 MCP 工具恢复可见'
  );

  await assert.rejects(
    manager.callTool('fixture', 'observe_event', {}, { mode: 'read' }, lease),
    /独占权无效/
  );
  const ordinaryLease = (() => {
    try {
      return enqueueLease();
    } catch (error) {
      assert.match(String(error), /普通 MCP（mcp-client:fixture）占用/);
      return null;
    }
  })();
  assert.equal(ordinaryLease, null);
  manager.disconnect('fixture');

  const secondLease = enqueueLease();
  await manager.callTool('fixture', 'search_items', {}, { mode: 'read' }, secondLease);
  manager.disconnectAll();
  await assert.rejects(
    manager.callTool('fixture', 'search_items', {}, { mode: 'read' }, secondLease),
    /独占权无效/
  );
});

test('GM05 竞态：增强器 connecting 时普通连接被拒绝，且不会断开在途会话', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-mcp-enhancer-race-'));
  const fixture = path.join(root, 'fixture.mjs');
  fs.writeFileSync(fixture, FIXTURE, { mode: 0o755 });
  const registry = new McpMemoryEnhancerConnectionRegistry();
  const manager = new McpClientManager({
    rootDir: path.join(root, 'mcp'),
    connectionRegistry: registry
  });
  manager.saveServer({
    id: 'fixture',
    name: 'Fixture',
    command: process.execPath,
    args: [fixture],
    env: { FIXTURE_INIT_DELAY: '250' }
  });
  const lease = registry.acquireExclusive({
    id: 'race-observer',
    connectionId: 'fixture',
    dedicatedConnection: true
  });
  const pendingEnhancer = manager.callTool('fixture', 'observe_event', {}, { mode: 'read' }, lease);
  let status = '';
  for (let attempt = 0; attempt < 20; attempt += 1) {
    status = manager.listServers().find(item => item.id === 'fixture')?.status ?? '';
    if (status === 'connecting') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(status, 'connecting');
  await assert.rejects(manager.connect('fixture'), /记忆增强器 race-observer 独占/);
  const observed = await pendingEnhancer;
  assert.equal(observed.ok, true);
  assert.equal(manager.listServers().find(item => item.id === 'fixture')?.status, 'ready');
  manager.disconnectAll();
});

test('MCP 工具级失败按失败步骤返回，不冒充成功', async () => {
  const outcome = await localCapabilities.execute('mcp.read', { serverId: 'x', tool: 'y', arguments: {} }, {
    grant: { rootDir: '/tmp' },
    callMain: async () => ({ ok: false, serverId: 'x', tool: 'y', error: '工具内部错误', durationMs: 1 })
  });
  assert.equal(outcome.failure, '工具内部错误');
  const okOutcome = await localCapabilities.execute('mcp.read', { serverId: 'x', tool: 'y', arguments: {} }, {
    grant: { rootDir: '/tmp' },
    callMain: async () => ({ ok: true, serverId: 'x', tool: 'y', result: { content: [] }, durationMs: 1 })
  });
  assert.equal(okOutcome.failure, null);
});

test('设置页把 OpenIDEA 作为内置 MCP 插件，与其它服务器统一走开关', () => {
  const source = fs.readFileSync(
    new URL('../src/renderer/src/components/McpSettingsSection.tsx', import.meta.url),
    'utf8'
  );
  assert.match(source, /OPENIDEA_MCP_ID/);
  assert.match(source, /setMcpServerEnabled/);
  assert.match(source, /connectMcpServer/);
  assert.doesNotMatch(source, /添加 OpenIDEA/);
  assert.doesNotMatch(source, /openIdeaProject/);
  assert.doesNotMatch(source, /saveMcpServer\(/);
});
