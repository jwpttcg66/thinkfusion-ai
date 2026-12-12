/**
 * GM05 生产宿主回归：默认零外发、显式 opt-in、连接独占、插件升级重建、
 * 缺失连接降级，以及增强器不写 active Memory。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { McpMemoryEnhancerConnectionRegistry } from '../out-test/main/memory/enhancer.js';
import { MemoryEnhancerHost } from '../out-test/main/memory/enhancer-host.js';
import { MemoryService } from '../out-test/main/memory/service.js';

function declaration(overrides = {}) {
  return {
    schemaVersion: 1,
    id: 'claude-mem-observer',
    name: 'Claude-Mem Observer',
    version: '1.0.0',
    connectionId: 'claude-mem',
    capabilities: ['observe', 'search'],
    tools: {
      health: 'health_check',
      observe: 'observe_event',
      search: 'search_memory'
    },
    allowsGlobal: false,
    dedicatedConnection: true,
    timeoutMs: 500,
    maxResults: 10,
    maxEventChars: 1000,
    dataPolicy: {
      retention: 'session',
      deleteOnDisable: false,
      externalDeletion: 'manual'
    },
    ...overrides
  };
}

function plugin(id, options = {}) {
  return {
    id,
    enabled: options.enabled ?? true,
    uninstalled: false,
    needsPermissionReview: options.needsPermissionReview ?? false,
    current: {
      version: options.version ?? '1.0.0',
      manifest: {
        memoryEnhancer: declaration(options.declaration)
      }
    }
  };
}

function configEntry(overrides = {}) {
  return {
    enabled: true,
    allowedProjectIds: ['p_a'],
    allowedWorkspaceIds: [],
    globalOptIn: false,
    failureThreshold: 2,
    cooldownMs: 1000,
    ...overrides
  };
}

function writeConfig(file, entries) {
  fs.writeFileSync(file, JSON.stringify({ version: 1, enhancers: entries }, null, 2));
}

function reportObservation(scopeId = 'p_a') {
  return {
    eventId: `report:task-a:round-1:${scopeId}`,
    scope: { scope: 'PROJECT', scopeId, projectId: scopeId },
    occurredAt: 10_000,
    taskId: 'task-a',
    roundId: 'round-1',
    reportStatus: 'completed',
    verification: {
      verified: true,
      compile: 'passed',
      tests: 'passed',
      diagnostics: 'passed',
      changedFiles: 2
    },
    sourceRefs: ['task:task-a', 'round:round-1', 'report:native-round-1']
  };
}

function harness(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-mem-host-'));
  const memory = new MemoryService({ file: path.join(root, 'memory.sqlite') });
  const calls = [];
  let disconnects = 0;
  const caller = {
    async callTool(serverId, tool, args, scope, lease) {
      calls.push({ serverId, tool, args, scope, lease });
      return {
        serverId,
        tool,
        ok: true,
        result: { structuredContent: { candidates: [] } },
        durationMs: 1
      };
    },
    disconnect() {
      disconnects += 1;
    }
  };
  const registry = new McpMemoryEnhancerConnectionRegistry();
  const plugins = options.plugins ?? [plugin('memory-plugin')];
  const servers = options.servers ?? [{ id: 'claude-mem', enabled: true }];
  const host = new MemoryEnhancerHost({
    file: path.join(root, 'memory-enhancers.json'),
    plugins: () => plugins,
    server: id => servers.find(item => item.id === id) ?? null,
    registry,
    caller,
    audit: event => memory.recordEnhancerAudit(event),
    now: () => 10_000
  });
  t.after(async () => {
    await host.close();
    memory.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    memory,
    calls,
    registry,
    plugins,
    servers,
    host,
    disconnectCount: () => disconnects
  };
}

test('没有增强器配置时零连接、零外发，MCP 连接仍可供普通调用', async t => {
  const h = harness(t);
  await h.host.reconcile();
  assert.equal(h.host.statuses()[0].state, 'not-configured');
  assert.equal(h.calls.length, 0);
  const release = h.registry.reserveMcp('claude-mem', 'ordinary-mcp');
  release();
  assert.equal(h.memory.status().records, 0);
  assert.equal(h.memory.status().candidates, 0);
});

test('显式配置后才创建 runtime；报告观察不含问题正文且不写 active Memory', async t => {
  const h = harness(t);
  writeConfig(path.join(h.root, 'memory-enhancers.json'), {
    'memory-plugin': configEntry()
  });
  await h.host.reconcile();
  assert.equal(h.host.statuses()[0].state, 'active');
  assert.throws(
    () => h.registry.reserveMcp('claude-mem', 'ordinary-mcp'),
    /记忆增强器 claude-mem-observer 独占/
  );

  const results = await h.host.observeTaskReport(reportObservation());
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, true);
  assert.equal(h.calls.length, 1);
  const event = h.calls[0].args.event;
  assert.equal(event.summary.includes('工程报告 completed'), true);
  assert.equal(event.summary.includes('验证通过'), true);
  assert.equal(event.summary.includes('用户原话'), false);
  assert.equal(event.sourceRefs.includes('task:task-a'), true);
  assert.equal(h.memory.status().records, 0);
  assert.equal(h.memory.status().candidates, 0);
  assert.ok(h.memory.listAudit().some(item => item.action === 'enhancer.observe.ok'));

  await h.host.close();
  const release = h.registry.reserveMcp('claude-mem', 'ordinary-after-close');
  release();
});

test('范围外项目在宿主 runtime 层被拒绝，不产生外发调用', async t => {
  const h = harness(t);
  writeConfig(path.join(h.root, 'memory-enhancers.json'), {
    'memory-plugin': configEntry()
  });
  await h.host.reconcile();
  const results = await h.host.observeTaskReport(reportObservation('p_b'));
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].usage.status, 'scope-denied');
  assert.equal(h.calls.length, 0);
});

test('插件升级会先关闭旧 runtime，再按新版本重建', async t => {
  const h = harness(t);
  writeConfig(path.join(h.root, 'memory-enhancers.json'), {
    'memory-plugin': configEntry()
  });
  await h.host.reconcile();
  await h.host.observeTaskReport({ ...reportObservation(), eventId: 'report:task-a:round-1' });
  assert.equal(h.calls.length, 1);

  h.plugins[0] = plugin('memory-plugin', {
    version: '1.1.0',
    declaration: { version: '1.1.0' }
  });
  await h.host.reconcile();
  assert.equal(h.disconnectCount(), 1, '旧 runtime 的 transport 必须在重建前关闭');
  const results = await h.host.observeTaskReport({
    ...reportObservation(),
    eventId: 'report:task-a:round-2',
    roundId: 'round-2'
  });
  assert.equal(results[0].ok, true);
  assert.equal(h.calls.length, 2);
});

test('同一 MCP 连接被第二个增强器争用时明确冲突，缺失/停用连接不启动 runtime', async t => {
  const plugins = [
    plugin('a-plugin', { declaration: { id: 'observer-a' } }),
    plugin('b-plugin', { declaration: { id: 'observer-b' } })
  ];
  const h = harness(t, { plugins });
  writeConfig(path.join(h.root, 'memory-enhancers.json'), {
    'a-plugin': configEntry(),
    'b-plugin': configEntry()
  });
  await h.host.reconcile();
  const statuses = new Map(h.host.statuses().map(item => [item.pluginId, item]));
  assert.equal(statuses.get('a-plugin').state, 'active');
  assert.equal(statuses.get('b-plugin').state, 'connection-conflict');

  h.servers[0].enabled = false;
  await h.host.reconcile();
  assert.equal(h.host.statuses().find(item => item.pluginId === 'a-plugin').state, 'connection-disabled');

  h.servers.splice(0, 1);
  await h.host.reconcile();
  assert.equal(h.host.statuses().find(item => item.pluginId === 'a-plugin').state, 'missing-connection');
});

test('插件停用、权限复核和未配置默认都不创建 runtime', async t => {
  const plugins = [
    plugin('disabled-plugin', { enabled: false }),
    plugin('review-plugin', { needsPermissionReview: true }),
    plugin('configured-off')
  ];
  const h = harness(t, { plugins });
  writeConfig(path.join(h.root, 'memory-enhancers.json'), {
    'disabled-plugin': configEntry(),
    'review-plugin': configEntry(),
    'configured-off': configEntry({ enabled: false })
  });
  await h.host.reconcile();
  const statuses = new Map(h.host.statuses().map(item => [item.pluginId, item]));
  assert.equal(statuses.get('disabled-plugin').state, 'plugin-disabled');
  assert.equal(statuses.get('review-plugin').state, 'permission-review');
  assert.equal(statuses.get('configured-off').state, 'disabled');
  assert.equal(h.disconnectCount(), 0);
});

test('生产 UI 通过 saveConfigEntry 写入 allowlist，状态回传配置且非法 ID 被拒绝', async t => {
  const h = harness(t);
  await h.host.reconcile();
  const before = h.host.statuses()[0];
  assert.equal(before.state, 'not-configured');
  assert.equal(before.config, null);
  assert.equal(before.allowsGlobal, false);
  assert.deepEqual(before.capabilities, ['observe', 'search']);

  assert.throws(
    () => h.host.saveConfigEntry('memory-plugin', configEntry({ allowedProjectIds: ['../unsafe'] })),
    /不稳定 id/
  );

  h.host.saveConfigEntry('memory-plugin', configEntry({
    allowedProjectIds: ['p_a', 'p_a', 'p_b'],
    failureThreshold: 3,
    cooldownMs: 500
  }));
  await h.host.reconcile();
  const after = h.host.statuses()[0];
  assert.equal(after.state, 'active');
  assert.deepEqual(after.config.allowedProjectIds, ['p_a', 'p_b']);
  assert.equal(after.config.failureThreshold, 3);
  assert.equal(after.config.cooldownMs, 500);
  assert.equal(after.runtime.dataPolicy.retention, 'session');
});

test('设置页经 preload/IPC 消费增强器状态并保存 allowlist', () => {
  const panel = fs.readFileSync(
    new URL('../src/renderer/src/components/MemoryPanel.tsx', import.meta.url),
    'utf8'
  );
  const enhancerSettings = fs.readFileSync(
    new URL('../src/renderer/src/components/MemoryEnhancerSettings.tsx', import.meta.url),
    'utf8'
  );
  const pluginsPage = fs.readFileSync(
    new URL('../src/renderer/src/components/PluginsPage.tsx', import.meta.url),
    'utf8'
  );
  const preload = fs.readFileSync(
    new URL('../src/preload/index.ts', import.meta.url),
    'utf8'
  );
  const main = fs.readFileSync(
    new URL('../src/main/index.ts', import.meta.url),
    'utf8'
  );
  assert.match(panel, /listEnhancers\(\)/);
  assert.match(panel, /MemoryEnhancerCard/);
  assert.match(enhancerSettings, /listEnhancers\(\)/);
  assert.match(enhancerSettings, /saveEnhancerConfig\(/);
  assert.match(enhancerSettings, /允许外发跨项目 GLOBAL 数据/);
  assert.match(pluginsPage, /增强插件/);
  assert.match(pluginsPage, /MemoryEnhancerSettings/);
  assert.match(preload, /memory:enhancers:list/);
  assert.match(preload, /memory:enhancers:save-config/);
  assert.match(main, /memoryEnhancerHost\.saveConfigEntry/);
  assert.match(main, /await memoryEnhancerHost\.reconcile\(\)/);
});
