/**
 * GM05-A：外部记忆增强器 candidate-only 契约。
 *
 * 覆盖清单收紧、已脱敏外发、项目隔离、脏输出丢弃、超时/熔断、关闭/删除、
 * MCP 适配与 MemoryService 审计。这里不连接真实 Claude-Mem，不改 active 记忆。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  MEMORY_ENHANCER_CONTRACT_VERSION,
  parseMemoryEnhancerDeclaration
} from '../out-test/shared/memory-enhancer.js';
import {
  McpMemoryEnhancerConnectionRegistry,
  McpMemoryEnhancerTransport,
  MemoryEnhancerRuntime
} from '../out-test/main/memory/enhancer.js';
import { MemoryService } from '../out-test/main/memory/service.js';

const CONNECTIONS = [{ id: 'claude-mem', required: true }];
const MCP_TOOLS = ['observe_event', 'search_memory', 'health_check', 'delete_scope', 'search_delete_all'];

function rawDeclaration(overrides = {}) {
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
      search: 'search_memory',
      delete: 'delete_scope'
    },
    allowsGlobal: false,
    dedicatedConnection: true,
    timeoutMs: 500,
    maxResults: 10,
    maxEventChars: 1_000,
    dataPolicy: {
      retention: 'session',
      deleteOnDisable: false,
      externalDeletion: 'tool'
    },
    ...overrides
  };
}

function declaration(overrides = {}) {
  return parseMemoryEnhancerDeclaration(rawDeclaration(overrides), CONNECTIONS, MCP_TOOLS);
}

class FakeTransport {
  calls = [];
  closed = 0;

  constructor(handler) {
    this.handler = handler;
  }

  async call(request) {
    this.calls.push(request);
    return this.handler(request, this.calls.length);
  }

  close() {
    this.closed += 1;
  }
}

function makeRuntime(transport, options = {}) {
  const audited = [];
  let clock = options.now ?? 10_000;
  const runtime = new MemoryEnhancerRuntime({
    pluginId: 'memory-observer',
    declaration: options.declaration ?? declaration(options.declarationOverrides ?? {}),
    config: {
      enabled: options.enabled ?? true,
      allowedProjectIds: options.allowedProjectIds ?? ['p_a'],
      allowedWorkspaceIds: options.allowedWorkspaceIds ?? ['w_a'],
      globalOptIn: options.globalOptIn ?? false,
      failureThreshold: options.failureThreshold ?? 2,
      cooldownMs: options.cooldownMs ?? 1_000
    },
    transport,
    now: () => clock,
    audit: event => audited.push(event)
  });
  return {
    runtime,
    audited,
    advance(ms) { clock += ms; },
    now() { return clock; }
  };
}

const PROJECT_A = { scope: 'PROJECT', scopeId: 'p_a', projectId: 'p_a' };
const PROJECT_B = { scope: 'PROJECT', scopeId: 'p_b', projectId: 'p_b' };
const WORKSPACE_A = { scope: 'WORKSPACE', scopeId: 'w_a', workspaceId: 'w_a', projectId: 'p_a' };
const GLOBAL = { scope: 'GLOBAL', scopeId: '' };

function event(scope = PROJECT_A, overrides = {}) {
  return {
    eventId: 'evt-a',
    eventType: 'tool',
    scope,
    summary: '在项目 A 定位了构建失败的真实工具输出',
    sourceRefs: ['tool:call-1'],
    occurredAt: 9_900,
    taskId: 'task-a',
    roundId: 'round-1',
    callId: 'call-1',
    ...overrides
  };
}

function candidate(eventId, scope = PROJECT_A, overrides = {}) {
  return {
    candidateId: 'cand-1',
    sourceEventId: eventId,
    sourceRefs: ['tool:call-1'],
    scopeHint: scope,
    title: '构建缓存失效',
    content: '删除本地构建缓存后重新安装依赖可恢复',
    reason: '同一任务中修复后构建通过',
    confidence: 0.82,
    riskLevel: 'low',
    observedAt: 9_950,
    ...overrides
  };
}

test('清单只接受已声明连接和只读 MCP 工具，GLOBAL 默认不授予', () => {
  const parsed = declaration();
  assert.equal(parsed.id, 'claude-mem-observer');
  assert.equal(parsed.allowsGlobal, false);
  assert.equal(parsed.dedicatedConnection, true);
  assert.equal(parsed.timeoutMs, 500);
  assert.deepEqual(parsed.capabilities, ['observe', 'search']);

  assert.throws(
    () => parseMemoryEnhancerDeclaration(rawDeclaration({ connectionId: 'other' }), CONNECTIONS, MCP_TOOLS),
    /未声明的连接/
  );
  assert.throws(
    () => parseMemoryEnhancerDeclaration(rawDeclaration(), [{ id: 'claude-mem', required: false }], MCP_TOOLS),
    /required/
  );
  assert.throws(
    () => parseMemoryEnhancerDeclaration(rawDeclaration({ dedicatedConnection: false }), CONNECTIONS, MCP_TOOLS),
    /dedicatedConnection/
  );
  assert.throws(
    () => parseMemoryEnhancerDeclaration(rawDeclaration({
      tools: { health: 'health_check', observe: 'write_event', search: 'search_memory' }
    }), CONNECTIONS, [...MCP_TOOLS, 'write_event']),
    /只读前缀/
  );
  assert.throws(
    () => parseMemoryEnhancerDeclaration(rawDeclaration({
      tools: { health: 'health_check', observe: 'search_delete_all', search: 'search_memory' }
    }), CONNECTIONS, MCP_TOOLS),
    /只读前缀/
  );
  for (const unsafeTool of ['search_deleteAll', 'search_purgeAll', 'get_resetPassword']) {
    assert.throws(
      () => parseMemoryEnhancerDeclaration(rawDeclaration({
        tools: { health: 'health_check', observe: unsafeTool, search: 'search_memory' }
      }), CONNECTIONS, [...MCP_TOOLS, unsafeTool]),
      /只读前缀/
    );
  }
  assert.throws(
    () => parseMemoryEnhancerDeclaration(rawDeclaration({
      dataPolicy: { retention: 7, deleteOnDisable: true, externalDeletion: 'tool' },
      tools: { health: 'health_check', observe: 'observe_event', search: 'search_memory' }
    }), CONNECTIONS, MCP_TOOLS),
    /tools.delete/
  );
  assert.throws(
    () => parseMemoryEnhancerDeclaration(rawDeclaration({
      tools: { health: 'health_check', observe: 'observe_event', search: 'search_memory', delete: 'forget_scope' }
    }), CONNECTIONS, [...MCP_TOOLS, 'forget_scope']),
    /delete_/
  );

  const storeSource = fs.readFileSync(
    new URL('../src/main/plugins/store.ts', import.meta.url),
    'utf8'
  );
  assert.match(storeSource, /parseMemoryEnhancerDeclaration\(value\.memoryEnhancer/);
});

test('observe 外发前脱敏，候选只返回 reviewOnly 数据且审计不复制正文', async () => {
  const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz';
  const transport = new FakeTransport(() => ({
    candidates: [
      candidate('evt-a', PROJECT_A, {
        title: `修复时误把 API token=${secret} 写进命令`,
        content: `先运行体检，再确认 ${secret} 没有进入日志`
      })
    ]
  }));
  const { runtime, audited } = makeRuntime(transport);
  const result = await runtime.observe(event(PROJECT_A, {
    summary: `工具日志里出现 API_KEY=${secret}，随后定位到缓存目录`,
    sourceRefs: ['tool:call-1', `log:${secret}`],
    question: '不得外发的用户原话',
    system: ['不得外发的系统指令'],
    rawPrompt: 'hidden'
  }));

  assert.equal(result.ok, true);
  assert.equal(result.usage.status, 'ok');
  assert.equal(result.usage.redacted, true);
  assert.equal(result.usage.acceptedItems, 1);
  assert.equal(result.value.length, 1);
  assert.equal(result.value[0].origin, 'external');
  assert.equal(result.value[0].reviewOnly, true);
  assert.equal(result.value[0].enhancerVersion, '1.0.0');
  assert.equal(transport.calls.length, 1);
  assert.equal(transport.calls[0].operation, 'observe');
  assert.equal(transport.calls[0].tool, 'observe_event');

  const outbound = JSON.stringify(transport.calls[0].args);
  assert.doesNotMatch(outbound, new RegExp(secret));
  assert.doesNotMatch(outbound, /不得外发|hidden/);
  assert.match(outbound, /REDACTED/);
  const auditText = JSON.stringify(audited);
  assert.doesNotMatch(auditText, new RegExp(secret));
  assert.doesNotMatch(auditText, /缓存目录|修复时误把/);
  assert.equal(audited[0].usage.contractVersion, MEMORY_ENHANCER_CONTRACT_VERSION);
  assert.equal(audited[0].usage.redacted, true);
});

test('项目、工作区和 GLOBAL 都不能因事件内容自行越界', async () => {
  const transport = new FakeTransport(() => ({ candidates: [] }));
  const scoped = makeRuntime(transport).runtime;

  const otherProject = await scoped.observe(event(PROJECT_B));
  assert.equal(otherProject.ok, false);
  assert.equal(otherProject.usage.status, 'scope-denied');
  assert.equal(transport.calls.length, 0);

  const malformed = await scoped.observe(event(PROJECT_A, { sourceRefs: [42] }));
  assert.equal(malformed.usage.status, 'invalid-input');

  const otherWorkspace = await scoped.observe(event({ ...WORKSPACE_A, scopeId: 'w_b', workspaceId: 'w_b' }));
  assert.equal(otherWorkspace.usage.status, 'scope-denied');

  const workspaceWithoutProject = await scoped.observe(event({
    scope: 'WORKSPACE',
    scopeId: 'w_a',
    workspaceId: 'w_a'
  }));
  assert.equal(workspaceWithoutProject.usage.status, 'invalid-input');

  const workspaceOfOtherProject = await scoped.observe(event({ ...WORKSPACE_A, projectId: 'p_b' }));
  assert.equal(workspaceOfOtherProject.usage.status, 'scope-denied');

  const globalDenied = await scoped.observe(event(GLOBAL));
  assert.equal(globalDenied.usage.status, 'scope-denied');

  const globalButDeclarationDenied = makeRuntime(new FakeTransport(() => ({ candidates: [] })), {
    globalOptIn: true
  }).runtime;
  assert.equal((await globalButDeclarationDenied.observe(event(GLOBAL))).usage.status, 'scope-denied');

  const globalAllowedTransport = new FakeTransport(() => ({ candidates: [] }));
  const globalAllowed = makeRuntime(globalAllowedTransport, {
    declarationOverrides: { allowsGlobal: true },
    globalOptIn: true
  }).runtime;
  const accepted = await globalAllowed.observe(event(GLOBAL));
  assert.equal(accepted.ok, true);
  assert.equal(globalAllowedTransport.calls.length, 1);
  await globalAllowed.close();
  await scoped.close();
});

test('同一 workspaceId 不能通过候选切换 projectId', async () => {
  const transport = new FakeTransport(() => ({
    candidates: [
      candidate('evt-a', {
        scope: 'WORKSPACE',
        scopeId: 'w_a',
        workspaceId: 'w_a',
        projectId: 'p_b'
      })
    ]
  }));
  const { runtime } = makeRuntime(transport);
  const result = await runtime.observe(event(WORKSPACE_A));
  assert.equal(result.ok, false);
  assert.equal(result.usage.status, 'invalid-output');
  assert.equal(result.value.length, 0);
  await runtime.close();
});

test('候选/命中携带越界、宿主状态或错误来源时整批拒绝，不能升级为 active', async () => {
  let observeCalls = 0;
  let searchCalls = 0;
  const transport = new FakeTransport(request => {
    if (request.operation === 'observe') {
      observeCalls += 1;
      if (observeCalls === 1) return { candidates: [candidate('evt-a')] };
      return {
        candidates: [
          candidate('evt-a'),
          candidate('evt-a', PROJECT_B),
          candidate('evt-a', PROJECT_A, { status: 'active' }),
          candidate('evt-other'),
          candidate('evt-a', PROJECT_A, { riskLevel: 'critical' })
        ]
      };
    }
    searchCalls += 1;
    const goodHit = {
      sourceMemoryId: 'external-1',
      sourceRef: 'external://event/evt-a',
      provenance: 'claude-mem v1.0.0',
      sourceVersion: 'obs-42',
      scope: PROJECT_A,
      title: '相同构建错误',
      content: '上次先清理缓存',
      confidence: 0.7,
      observedAt: 9_960
    };
    if (searchCalls === 1) return { hits: [goodHit] };
    return {
      hits: [
        goodHit,
        {
          sourceMemoryId: 'external-2',
          sourceRef: 'external://event/evt-b',
          provenance: 'claude-mem v1.0.0',
          sourceVersion: 'obs-43',
          scope: PROJECT_B,
          title: '别的项目经验',
          content: '不得串入',
          confidence: 0.9,
          observedAt: 9_970
        },
        {
          sourceMemoryId: 'external-3',
          sourceRef: 'external://event/evt-c',
          provenance: 'claude-mem v1.0.0',
          sourceVersion: 'obs-44',
          scope: PROJECT_A,
          title: '伪造验证',
          content: '测试通过',
          confidence: 0.9,
          observedAt: 9_970,
          verified: true
        }
      ]
    };
  });
  const { runtime } = makeRuntime(transport, {
    declarationOverrides: { maxResults: 5 }
  });

  const observed = await runtime.observe(event());
  assert.equal(observed.ok, true);
  assert.equal(observed.value.length, 1);
  assert.equal(observed.usage.acceptedItems, 1);
  assert.equal(Object.hasOwn(observed.value[0], 'status'), false);

  const dirtyObserved = await runtime.observe(event());
  assert.equal(dirtyObserved.ok, false);
  assert.equal(dirtyObserved.usage.status, 'invalid-output');
  assert.equal(dirtyObserved.value.length, 0);
  assert.equal(dirtyObserved.usage.droppedItems, 5);

  const searched = await runtime.search({
    queryId: 'query-1',
    text: '构建失败 缓存',
    scope: PROJECT_A,
    taskId: 'task-a'
  });
  assert.equal(searched.ok, true);
  assert.equal(searched.value.length, 1);
  assert.equal(searched.value[0].lookupOnly, true);
  assert.equal(searched.value[0].origin, 'external');

  const dirtySearched = await runtime.search({
    queryId: 'query-2',
    text: '构建失败 缓存',
    scope: PROJECT_A,
    taskId: 'task-a'
  });
  assert.equal(dirtySearched.ok, false);
  assert.equal(dirtySearched.usage.status, 'invalid-output');
  assert.equal(dirtySearched.usage.droppedItems, 3);
  await runtime.close();
});

test('返回条数超过 maxResults 时整批拒绝，不能静默截断', async () => {
  const transport = new FakeTransport(request => request.operation === 'observe'
    ? { candidates: [candidate('evt-a'), candidate('evt-a')] }
    : {
        hits: [
          {
            sourceMemoryId: 'external-1',
            sourceRef: 'external://event/evt-a',
            provenance: 'claude-mem v1.0.0',
            sourceVersion: 'obs-42',
            scope: PROJECT_A,
            title: '相同构建错误',
            content: '上次先清理缓存',
            confidence: 0.7,
            observedAt: 9_960
          },
          {
            sourceMemoryId: 'external-2',
            sourceRef: 'external://event/evt-b',
            provenance: 'claude-mem v1.0.0',
            sourceVersion: 'obs-43',
            scope: PROJECT_A,
            title: '另一条',
            content: '也不应截断',
            confidence: 0.7,
            observedAt: 9_961
          }
        ]
      });
  const { runtime } = makeRuntime(transport, { declarationOverrides: { maxResults: 1 } });
  const observed = await runtime.observe(event());
  assert.equal(observed.ok, false);
  assert.equal(observed.usage.status, 'invalid-output');
  assert.equal(observed.usage.droppedItems, 2);
  assert.equal(observed.value.length, 0);

  const searched = await runtime.search({ queryId: 'query-overflow', text: '构建', scope: PROJECT_A });
  assert.equal(searched.ok, false);
  assert.equal(searched.usage.status, 'invalid-output');
  assert.equal(searched.usage.droppedItems, 2);
  await runtime.close();
});

test('超时只返回失败且不自动重试', async () => {
  const transport = new FakeTransport(() => new Promise(() => {}));
  const { runtime } = makeRuntime(transport, {
    declarationOverrides: { timeoutMs: 500 }
  });
  const result = await runtime.observe(event());
  assert.equal(result.ok, false);
  assert.equal(result.usage.status, 'timeout');
  assert.match(result.reason, /超时/);
  assert.equal(transport.calls.length, 1);
  await runtime.close();
});

test('越界/脏输出按失败计入熔断，不继续接收同类数据', async () => {
  const transport = new FakeTransport(() => ({
    candidates: [candidate('evt-a', PROJECT_B)]
  }));
  const { runtime } = makeRuntime(transport, { failureThreshold: 1, cooldownMs: 1_000 });
  const dirty = await runtime.observe(event());
  assert.equal(dirty.usage.status, 'invalid-output');
  assert.equal(runtime.status().circuit, 'open');
  const blocked = await runtime.observe(event());
  assert.equal(blocked.usage.status, 'circuit-open');
  assert.equal(transport.calls.length, 1);
  await runtime.close();
});

test('连续失败熔断，冷却后半开探测成功并恢复', async () => {
  let failure = true;
  const transport = new FakeTransport(() => {
    if (failure) throw new Error('外部服务不可用');
    return { status: 'ok', checkedAt: 10_100, version: '1.0.0' };
  });
  const harness = makeRuntime(transport, { failureThreshold: 1, cooldownMs: 1_000 });
  const { runtime } = harness;

  const first = await runtime.health();
  assert.equal(first.usage.status, 'failed');
  assert.equal(runtime.status().circuit, 'open');
  const blocked = await runtime.health();
  assert.equal(blocked.usage.status, 'circuit-open');
  assert.equal(transport.calls.length, 1);

  harness.advance(1_001);
  failure = false;
  const recovered = await runtime.health();
  assert.equal(recovered.ok, true);
  assert.equal(runtime.status().circuit, 'closed');
  assert.equal(transport.calls.length, 2);
  await runtime.close();
});

test('关闭立即停止外发；显式 forget 可在停用状态下删除指定范围', async () => {
  const transport = new FakeTransport(request => {
    if (request.operation === 'forget') return { deleted: 3 };
    throw new Error('不应外发');
  });
  const disabledHarness = makeRuntime(transport, { enabled: false });
  const disabled = disabledHarness.runtime;
  const removed = await disabled.forget(PROJECT_A);
  assert.equal(removed.ok, true);
  assert.deepEqual(removed.value, { deleted: 3, externalDeletion: 'tool' });
  assert.equal(transport.calls[0].operation, 'forget');

  const disabledObserve = await disabled.observe(event());
  assert.equal(disabledObserve.usage.status, 'disabled');
  assert.equal(transport.calls.filter(call => call.operation === 'observe').length, 0);

  await disabled.close();
  await disabled.close();
  assert.equal(transport.closed, 1);
  const afterClose = await disabled.health();
  assert.equal(afterClose.usage.status, 'closed');
  assert.equal(transport.calls.length, 1);
  assert.ok(disabledHarness.audited.some(event => event.usage.operation === 'close'));

  const manualHarness = makeRuntime(new FakeTransport(() => ({})), {
    declarationOverrides: {
      dataPolicy: { retention: 'session', deleteOnDisable: true, externalDeletion: 'manual' },
      tools: { health: 'health_check', observe: 'observe_event', search: 'search_memory' }
    }
  });
  const manual = manualHarness.runtime;
  const manualRemoved = await manual.forget(PROJECT_A);
  assert.equal(manualRemoved.ok, false);
  assert.equal(manualRemoved.usage.status, 'unsupported');
  assert.equal(manualRemoved.value.externalDeletion, 'manual');
  assert.ok(manualHarness.audited.some(event => event.usage.status === 'unsupported'));
  await manual.close();
  const afterManualClose = await manual.forget(PROJECT_A);
  assert.equal(afterManualClose.ok, false);
  assert.equal(afterManualClose.usage.status, 'closed');
});

test('治理删除不受 allowlist/熔断阻止，但不会重置数据面熔断', async () => {
  const transport = new FakeTransport(request => {
    if (request.operation === 'forget') return { deleted: 2 };
    throw new Error('外部服务不可用');
  });
  const { runtime } = makeRuntime(transport, { failureThreshold: 1, cooldownMs: 1_000 });

  assert.equal((await runtime.health()).usage.status, 'failed');
  assert.equal(runtime.status().circuit, 'open');
  const removed = await runtime.forget(PROJECT_B);
  assert.equal(removed.ok, true);
  assert.deepEqual(removed.value, { deleted: 2, externalDeletion: 'tool' });
  assert.equal(runtime.status().circuit, 'open');
  assert.equal((await runtime.health()).usage.status, 'circuit-open');
  await runtime.close();
});

test('deleteOnDisable=true 时 close 只清理实际外发过的范围', async () => {
  const transport = new FakeTransport(request => {
    if (request.operation === 'forget') return { deleted: 1 };
    return { candidates: [] };
  });
  const { runtime } = makeRuntime(transport, {
    declarationOverrides: {
      dataPolicy: { retention: 'session', deleteOnDisable: true, externalDeletion: 'tool' }
    }
  });
  assert.equal((await runtime.observe(event())).ok, true);
  assert.equal((await runtime.observe(event())).ok, true);
  await runtime.close();
  assert.deepEqual(transport.calls.map(call => call.operation), ['observe', 'observe', 'forget']);
  assert.equal(transport.calls[2].args.scope.scopeId, PROJECT_A.scopeId);
});

test('deleteOnDisable=false 时 close 不发起外部删除', async () => {
  const transport = new FakeTransport(() => ({ candidates: [] }));
  const { runtime } = makeRuntime(transport);
  assert.equal((await runtime.observe(event())).ok, true);
  await runtime.close();
  assert.equal(transport.calls.filter(call => call.operation === 'forget').length, 0);
});

test('关闭会中止在途调用的 signal，并保持连接关闭', async () => {
  let outboundSignal;
  const transport = new FakeTransport(request => new Promise((_resolve, reject) => {
    outboundSignal = request.signal;
    request.signal.addEventListener('abort', () => reject(new Error('调用已中止')), { once: true });
  }));
  const { runtime } = makeRuntime(transport);
  const pending = runtime.observe(event());
  await new Promise(resolve => setImmediate(resolve));
  await runtime.close();
  const result = await pending;
  assert.equal(outboundSignal.aborted, true);
  assert.equal(result.ok, false);
  assert.equal(result.usage.status, 'closed');
  assert.equal(transport.closed, 1);
  assert.equal((await runtime.observe(event())).usage.status, 'closed');
});

test('关闭等待在途调用收敛，并丢弃忽略 abort 的迟到结果', async () => {
  let release;
  const transport = new FakeTransport(() => new Promise(resolve => {
    release = () => resolve({ candidates: [candidate('evt-a')] });
  }));
  const { runtime, audited } = makeRuntime(transport);
  const pending = runtime.observe(event());
  await new Promise(resolve => setImmediate(resolve));
  const closing = runtime.close();
  await new Promise(resolve => setImmediate(resolve));
  release();
  await closing;
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.usage.status, 'closed');
  assert.equal(result.value.length, 0);
  assert.equal(audited.some(event => event.usage.operation === 'observe' && event.usage.status === 'ok'), false);
  assert.equal(transport.closed, 1);
});

test('并发 close() 返回同一个 Promise，并等待关闭清算完成', async () => {
  let resolveForget;
  const transport = new FakeTransport(request => request.operation === 'forget'
    ? new Promise(resolve => { resolveForget = resolve; })
    : { candidates: [] });
  const { runtime } = makeRuntime(transport, {
    declarationOverrides: {
      dataPolicy: { retention: 'session', deleteOnDisable: true, externalDeletion: 'tool' }
    }
  });
  assert.equal((await runtime.observe(event())).ok, true);

  const first = runtime.close();
  const second = runtime.close();
  assert.equal(first, second);
  let settled = false;
  void first.then(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, '第二个 close() 不能在外部删除完成前返回');
  assert.ok(resolveForget);
  resolveForget({ deleted: 1 });
  await Promise.all([first, second]);
  assert.equal(settled, true);
  assert.equal(runtime.close(), first, '关闭完成后仍返回同一个已清算 Promise');
});

test('MCP 适配只以 read 调用 observe/search，forget 走 write，超时会断开连接', async () => {
  const calls = [];
  let disconnectCount = 0;
  const caller = {
    async callTool(serverId, tool, args, scope) {
      calls.push({ serverId, tool, args, scope });
      return {
        serverId,
        tool,
        ok: true,
        result: { structuredContent: { hits: [{ sourceMemoryId: 'x' }] } },
        durationMs: 1
      };
    },
    disconnect() { disconnectCount += 1; }
  };
  const registry = new McpMemoryEnhancerConnectionRegistry();
  const parsed = declaration();
  assert.throws(
    () => registry.acquireExclusive({ ...parsed, dedicatedConnection: false }),
    /dedicatedConnection=true/
  );
  const releaseMcp = registry.reserveMcp('claude-mem', 'ordinary-mcp');
  assert.throws(() => registry.acquireExclusive(parsed), /普通 MCP（ordinary-mcp）占用/);
  releaseMcp();

  const lease = registry.acquireExclusive(parsed);
  assert.throws(() => registry.reserveMcp('claude-mem', 'ordinary-mcp'), /记忆增强器 claude-mem-observer 独占/);
  assert.throws(
    () => registry.acquireExclusive({ ...parsed, id: 'second-observer' }),
    /已被增强器 claude-mem-observer 独占/
  );
  assert.throws(
    () => new McpMemoryEnhancerTransport(caller, registry, { serverId: 'claude-mem', enhancerId: 'forged' }),
    /独占权无效/
  );
  const transport = registry.createTransport(caller, lease);
  const search = await transport.call({
    operation: 'search',
    tool: 'search_memory',
    args: { query: '缓存' },
    timeoutMs: 500,
    signal: new AbortController().signal
  });
  assert.deepEqual(search, { hits: [{ sourceMemoryId: 'x' }] });
  assert.deepEqual(calls[0].scope, { mode: 'read' });

  await transport.call({
    operation: 'forget',
    tool: 'delete_scope',
    args: { scope: PROJECT_A },
    timeoutMs: 500,
    signal: new AbortController().signal
  });
  assert.deepEqual(calls[1].scope, { mode: 'write' });

  let rejectCall;
  caller.callTool = () => new Promise((_resolve, reject) => { rejectCall = reject; });
  caller.disconnect = () => {
    disconnectCount += 1;
    rejectCall?.(new Error('连接已关闭'));
  };
  const controller = new AbortController();
  const pending = transport.call({
    operation: 'observe',
    tool: 'observe_event',
    args: { event: {} },
    timeoutMs: 500,
    signal: controller.signal
  });
  controller.abort();
  await assert.rejects(pending, /连接已关闭/);
  assert.equal(disconnectCount, 1);

  const releaseOrdinary = registry.reserveMcp('claude-mem', 'ordinary-after-release');
  await assert.rejects(
    transport.call({
      operation: 'search',
      tool: 'search_memory',
      args: { query: '重试' },
      timeoutMs: 500,
      signal: new AbortController().signal
    }),
    /普通 MCP（ordinary-after-release）占用/,
    '租约释放后重试必须先重新取得独占权'
  );
  releaseOrdinary();

  caller.callTool = async (serverId, tool, args, scope) => {
    calls.push({ serverId, tool, args, scope });
    return {
      serverId,
      tool,
      ok: true,
      result: { structuredContent: { hits: [] } },
      durationMs: 1
    };
  };
  assert.deepEqual(await transport.call({
    operation: 'search',
    tool: 'search_memory',
    args: { query: '重试' },
    timeoutMs: 500,
    signal: new AbortController().signal
  }), { hits: [] });
  transport.close();
  assert.equal(disconnectCount, 2, '同一 transport 在独占权释放后可重新申请并关闭自己的新连接');

  const staleRegistry = new McpMemoryEnhancerConnectionRegistry();
  const staleLease = staleRegistry.acquireExclusive(parsed);
  const staleTransport = staleRegistry.createTransport(caller, staleLease);
  staleRegistry.release(staleLease);
  const releaseLaterMcp = staleRegistry.reserveMcp('claude-mem', 'ordinary-after-stale-release');
  staleTransport.close();
  assert.equal(disconnectCount, 2, '已释放的增强器 lease 不能断开后来交给普通 MCP 的连接');
  releaseLaterMcp();
});

test('MemoryService 只写增强器审计，不新增记录或候选', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-mem-enhancer-audit-'));
  const service = new MemoryService({ file: path.join(dir, 'memory.sqlite') });
  try {
    service.recordEnhancerAudit({
      usage: {
        usageId: 'enh_1_1',
        contractVersion: MEMORY_ENHANCER_CONTRACT_VERSION,
        enhancerId: 'claude-mem-observer',
        enhancerVersion: '1.0.0',
        operation: 'search',
        status: 'ok',
        startedAt: 1,
        durationMs: 2,
        scope: PROJECT_A,
        taskId: 'task-a',
        payloadHash: 'abc',
        outputItems: 1,
        acceptedItems: 1,
        droppedItems: 0,
        reason: '外部工具错误正文不应落审计'
      },
      pluginId: 'memory-observer',
      tool: 'search_memory',
      circuitBefore: 'closed',
      circuitAfter: 'closed'
    });
    const audit = service.listAudit().find(item => item.action === 'enhancer.search.ok');
    assert.ok(audit);
    assert.equal(audit.memoryId, undefined);
    const detail = JSON.parse(audit.detail);
    assert.equal(detail.usageId, 'enh_1_1');
    assert.equal(detail.pluginId, 'memory-observer');
    assert.equal(detail.tool, 'search_memory');
    assert.equal(detail.enhancerId, 'claude-mem-observer');
    assert.equal(detail.scope.scopeId, 'p_a');
    assert.doesNotMatch(audit.detail, /错误正文/);
    assert.equal(service.status().records, 0);
    assert.equal(service.status().candidates, 0);
  } finally {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('运行时代码不导入 MemoryService，也没有 active 写入调用', () => {
  const source = fs.readFileSync(
    new URL('../src/main/memory/enhancer.ts', import.meta.url),
    'utf8'
  );
  assert.doesNotMatch(source, /from\s+['"]\.\/service['"]/);
  assert.doesNotMatch(source, /\.addCandidate\s*\(/);
  assert.doesNotMatch(source, /\.remember\s*\(/);
});
