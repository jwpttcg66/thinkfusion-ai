/**
 * 记忆证据 UI 的纯函数守门：
 * - 失败事件绝不能和 Provider 确认混算；
 * - 工程查询按 taskId / roundId 防御性隔离；
 * - 上下文窗口未知时明确说「未知」，不把保守值冒充模型真实窗口。
 *
 * Run with: npm run test:memory-usage-view
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryStore } from '../out-test/main/memory/store.js';
import {
  formatContextWindow,
  isUsageDelivered,
  memoryUsageQueryFromUnknown,
  normalizeMemoryUsageQuery,
  sourceTypeLabel,
  summarizeMemoryUsage,
  usageMatchesQuery
} from '../out-test/shared/memory-usage-view.js';

function event(overrides = {}) {
  return {
    requestId: 'req_1_agent_1',
    conversationId: 'conv-1',
    taskId: 'task-1',
    roundId: 'round-1',
    callId: 'call-1',
    injectionPoint: 'native-tool-loop',
    memoryIds: ['m1'],
    contextHash: 'l1',
    submittedSystemHash: 'l2',
    providerSystemHash: 'l3',
    status: 'provider-confirmed',
    providerConfirmed: true,
    charCount: 20,
    contextWindow: 32768,
    contextWindowKnown: false,
    timestamp: 1,
    ...overrides
  };
}

test('normalizeMemoryUsageQuery 兼容旧字符串并限制条数', () => {
  assert.deepEqual(normalizeMemoryUsageQuery('conv-1'), { conversationId: 'conv-1' });
  assert.equal(normalizeMemoryUsageQuery(''), undefined);
  assert.equal(normalizeMemoryUsageQuery({}), undefined);
  assert.deepEqual(
    normalizeMemoryUsageQuery({ taskId: 'task-1', limit: 9999 }),
    { taskId: 'task-1', limit: 500 }
  );
  assert.deepEqual(
    normalizeMemoryUsageQuery({ roundId: 'round-1', limit: 0 }),
    { roundId: 'round-1', limit: 1 }
  );
  assert.deepEqual(
    memoryUsageQueryFromUnknown({ taskId: 'task-1', roundId: 7, limit: 12, extra: 'ignored' }),
    { taskId: 'task-1', limit: 12 }
  );
  assert.equal(memoryUsageQueryFromUnknown(['task-1']), undefined);
});

test('usageMatchesQuery 不让同会话另一任务的记录串入工程轨迹', () => {
  const query = normalizeMemoryUsageQuery({ conversationId: 'conv-1', taskId: 'task-1' });
  assert.equal(usageMatchesQuery(event(), query), true);
  assert.equal(usageMatchesQuery(event({ taskId: 'task-2' }), query), false);
  assert.equal(usageMatchesQuery(event({ roundId: 'round-2' }), { roundId: 'round-1' }), false);
});

test('汇总把 Provider 确认、已提交、跳过和失败分开，失败不冒充注入', () => {
  const summary = summarizeMemoryUsage([
    event(),
    event({ requestId: 'req-2', status: 'injected', providerConfirmed: false, memoryIds: ['m2'] }),
    event({ requestId: 'req-3', status: 'failed/provider-capability', providerConfirmed: false, memoryIds: ['m3'] }),
    event({
      requestId: 'req-4',
      status: 'skipped',
      providerConfirmed: false,
      memoryIds: [],
      omitted: [{ memoryId: 'm4', reason: 'scope' }]
    })
  ]);
  assert.deepEqual(summary, {
    total: 4,
    providerConfirmed: 1,
    submitted: 1,
    skipped: 1,
    failed: 1,
    hitIds: 3,
    omittedIds: 1
  });
  assert.equal(isUsageDelivered('provider-confirmed'), true);
  assert.equal(isUsageDelivered('injected'), true);
  assert.equal(isUsageDelivered('failed/hash-mismatch'), false);
  assert.equal(isUsageDelivered('skipped'), false);
});

test('上下文窗口未知时显示保守上限，不冒充真实模型窗口', () => {
  assert.equal(formatContextWindow({ contextWindow: 32768, contextWindowKnown: false }), '窗口未知（保守上限 32768）');
  assert.equal(formatContextWindow({ contextWindow: 64000, contextWindowKnown: true }), '窗口 64000 tokens');
  assert.equal(formatContextWindow({}), '窗口未知');
});

test('来源类别使用用户能理解的中文', () => {
  assert.equal(sourceTypeLabel('local'), '本地模型');
  assert.equal(sourceTypeLabel('cloud'), '云端模型');
  assert.equal(sourceTypeLabel('cli'), 'CLI');
  assert.equal(sourceTypeLabel(undefined), '来源未知');
});

test('usage 表按任务/轮次查询，并保留请求时快照与窗口未知标记', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-memory-view-'));
  const store = new MemoryStore(path.join(dir, 'memory.sqlite'));
  try {
    store.upsertUsage(event({
      memorySnapshot: [{
        memoryId: 'm1',
        title: '默认中文',
        scope: 'GLOBAL',
        scopeId: '',
        contentHash: 'abc123',
        sourceRefs: ['task:task-1'],
        score: 0.42,
        updatedAt: 5
      }],
      omitted: [{ memoryId: 'm9', reason: 'scope' }]
    }));
    store.upsertUsage(event({
      requestId: 'req-2',
      taskId: 'task-2',
      roundId: 'round-2',
      callId: 'call-2',
      timestamp: 2
    }));

    assert.deepEqual(store.listUsage({ taskId: 'task-1' }).map(item => item.requestId), ['req_1_agent_1']);
    assert.deepEqual(store.listUsage({ taskId: 'task-1', roundId: 'round-1' }).map(item => item.requestId), ['req_1_agent_1']);
    assert.equal(store.listUsage({ taskId: 'task-1', roundId: 'round-2' }).length, 0);

    const saved = store.getUsage('req_1_agent_1');
    assert.equal(saved.taskId, 'task-1');
    assert.equal(saved.roundId, 'round-1');
    assert.equal(saved.callId, 'call-1');
    assert.equal(saved.memorySnapshot[0].title, '默认中文');
    assert.equal(saved.memorySnapshot[0].contentHash, 'abc123');
    assert.equal(saved.omitted[0].reason, 'scope');
    assert.equal(saved.contextWindowKnown, false);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('任务切换时先清空旧事件，避免短暂显示另一个任务的证据', () => {
  const file = new URL('../src/renderer/src/components/MemoryTraceCard.tsx', import.meta.url);
  const source = fs.readFileSync(file, 'utf8');
  assert.match(source, /let alive = true;\s*setEvents\(\[\]\);\s*setError\(null\);\s*setLoading\(true\)/);
  assert.match(source, /case 'scope-precedence'/);
  assert.match(source, /case 'low-score'/);
});
