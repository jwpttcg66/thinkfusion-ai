/**
 * Context Manager 压缩接线（LT-P3/P5）。
 *
 * 验证：
 * - 历史超过阈值时调用摘要并在提交成功后只用摘要 + 最近事件；
 * - 摘要失败时保留未压缩历史，请求不被阻塞；
 * - 未配对工具调用不被压进摘要，保留在最近事件里。
 *
 * Run with: npm run test:context-compaction
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { DefaultContextManager } from '../out-test/main/context/manager.js';

const owner = { ownerType: 'agent-task', ownerId: 't1', taskId: 't1', runId: 'r1' };

function historyOf(count) {
  return Array.from({ length: count }, (_, index) => ({
    eventId: `e${index + 1}`,
    kind: 'message',
    role: index % 2 === 0 ? 'user' : 'assistant',
    // 太短的历史不该压缩：摘要本身会比原文长。这里用真实长度让“必须缩减”成立。
    text: `历史 ${index + 1} ${'x'.repeat(400)}`,
    at: index
  }));
}

const summary = {
  goal: '原话',
  constraints: [],
  completed: [{ text: '已完成 1', certainty: 'claim', eventIds: ['e1'] }],
  decisions: [],
  evidence: [],
  openIssues: [],
  currentStep: null,
  nextActions: [],
  risks: [],
  stopConditions: []
};

function input(history) {
  return {
    owner,
    runId: 'r1',
    question: '原话',
    context: [],
    system: ['S'],
    history,
    evidenceRefs: [],
    providerId: 'cloud',
    modelId: 'm'
  };
}

test('历史超过阈值：摘要 + 最近事件；检查点提交后状态 committed', async () => {
  const events = [];
  let summarized = null;
  let committed = null;
  const manager = new DefaultContextManager({
    onEvent: event => events.push(event.type),
    compaction: {
      triggerAfter: 10,
      retainRecent: 4,
      summarize: async value => {
        summarized = value;
        return {
          summary,
          summaryHash: 'hash-1',
          sourceEventIds: value.history.map(item => item.eventId),
          modelId: 'm'
        };
      },
      commit: async value => {
        committed = value;
        return { checkpointId: 'cp-1' };
      }
    }
  });

  const prepared = await manager.prepare(input(historyOf(12)));
  assert.equal(prepared.question, '原话');
  assert.equal(prepared.context.compactionStatus, 'committed');
  assert.equal(prepared.context.checkpointId, 'cp-1');
  assert.equal(summarized.history.length, 8);
  assert.deepEqual(committed.retainedEventIds, ['e9', 'e10', 'e11', 'e12']);
  assert.ok(prepared.contextLines.some(line => line.includes('[摘要]')));
  assert.ok(prepared.contextLines.filter(line => line.includes('历史')).length === 4);
  assert.ok(events.includes('context.compaction.started'));
  assert.ok(events.includes('context.compaction.summary.ready'));
  assert.ok(events.includes('context.compaction.committed'));
});

test('摘要失败：保留未压缩历史，标记 failed，不阻塞请求', async () => {
  const events = [];
  const manager = new DefaultContextManager({
    onEvent: event => events.push(event.type),
    compaction: {
      triggerAfter: 5,
      retainRecent: 2,
      summarize: async () => { throw new Error('摘要模型超时'); },
      commit: async () => { throw new Error('不应提交'); }
    }
  });

  const prepared = await manager.prepare(input(historyOf(10)));
  assert.equal(prepared.context.compactionStatus, 'failed');
  assert.equal(prepared.context.checkpointId, undefined);
  assert.equal(prepared.contextLines.filter(line => line.includes('历史')).length, 10);
  assert.ok(events.includes('context.compaction.failed'));
});

test('未配对工具调用不压缩：保留在最近事件里', async () => {
  const history = historyOf(8);
  history.splice(2, 0, { eventId: 'tool-unpaired', kind: 'tool', text: '结果未知', at: 2 });
  let summarized = null;
  const manager = new DefaultContextManager({
    compaction: {
      triggerAfter: 5,
      retainRecent: 2,
      summarize: async value => {
        summarized = value;
        return { summary, summaryHash: 'h', sourceEventIds: value.history.map(item => item.eventId), modelId: 'm' };
      },
      commit: async () => ({ checkpointId: 'cp-2' })
    }
  });
  const prepared = await manager.prepare(input(history));
  assert.ok(!summarized.history.some(item => item.eventId === 'tool-unpaired'));
  assert.ok(prepared.contextLines.some(line => line.includes('结果未知')));
});

test('摘要后仍超容量：只做一次确定性裁剪，缩减后继续', async () => {
  const history = [
    ...historyOf(9),
    {
      eventId: 'e10',
      kind: 'message',
      role: 'assistant',
      text: 'z'.repeat(40_000),
      at: 10
    }
  ];
  let committed = null;
  const manager = new DefaultContextManager({
    capabilityOf: () => ({
      providerId: 'p',
      modelId: 'm',
      contextTokens: 10_000,
      maxOutputTokens: 100,
      source: 'config'
    }),
    compaction: {
      triggerAfter: 5,
      retainRecent: 1,
      maxToolResultChars: 4_000,
      summarize: async value => ({
        summary,
        summaryHash: 'h',
        sourceEventIds: value.history.map(item => item.eventId),
        modelId: 'm'
      }),
      commit: async value => {
        committed = value;
        return { checkpointId: 'cp-retry' };
      }
    }
  });

  const prepared = await manager.prepare(input(history));
  assert.equal(prepared.context.compactionStatus, 'committed');
  assert.equal(prepared.context.overflow, undefined);
  assert.deepEqual(committed.retainedEventIds, ['e10']);
  assert.match(prepared.contextLines.join('\n'), /原始 40000 字符已裁剪/);
});

test('摘要失败且缩减后仍超容量：明确标记 overflow，不继续假装正常', async () => {
  const manager = new DefaultContextManager({
    capabilityOf: () => ({
      providerId: 'p',
      modelId: 'm',
      contextTokens: 10_000,
      maxOutputTokens: 100,
      source: 'config'
    }),
    compaction: {
      triggerAfter: 5,
      retainRecent: 1,
      summarize: async () => { throw new Error('摘要超时'); },
      commit: async () => { throw new Error('不应提交'); }
    }
  });
  const prepared = await manager.prepare({
    ...input(historyOf(9)),
    system: ['s'.repeat(40_000)]
  });
  assert.equal(prepared.context.compactionStatus, 'failed');
  assert.equal(prepared.context.overflow, true);
  assert.match(prepared.context.compactionFailure ?? '', /超容量|摘要超时/);
});

test('摘要比原文长：不提交检查点，不把压缩做成放大', async () => {
  const events = [];
  let commitCalls = 0;
  const short = Array.from({ length: 8 }, (_, index) => ({
    eventId: `s${index + 1}`,
    kind: 'message',
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `短 ${index + 1}`,
    at: index
  }));
  const manager = new DefaultContextManager({
    onEvent: event => events.push(event.type),
    compaction: {
      triggerAfter: 3,
      retainRecent: 2,
      summarize: async value => ({
        summary: {
          ...summary,
          goal: '一个很长很长的目标 '.repeat(40)
        },
        summaryHash: 'h',
        sourceEventIds: value.history.map(item => item.eventId),
        modelId: 'm'
      }),
      commit: async () => {
        commitCalls += 1;
        return { checkpointId: 'should-not' };
      }
    }
  });
  const prepared = await manager.prepare(input(short));
  assert.equal(commitCalls, 0);
  assert.equal(prepared.context.checkpointId, undefined);
  assert.equal(prepared.context.compactionStatus, 'failed');
  assert.equal(prepared.contextLines.filter(line => line.includes('短 ')).length, 8);
  assert.ok(events.includes('context.compaction.failed'));
});

test('上下文摘要调用必须进入任务级模型调用账本，不能只留一条摘要事件', () => {
  const source = fs.readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');
  const start = source.indexOf('async function summarizeContextHistory');
  const end = source.indexOf('function contextManagerFor', start);
  assert.ok(start >= 0 && end > start, '找不到 summarizeContextHistory');
  const body = source.slice(start, end);
  assert.match(body, /purpose:\s*'context_summary'/);
  assert.match(body, /recordModelCall\(/);
  assert.match(body, /ownerType\s*!==\s*'agent-task'/);
  assert.match(body, /statusOf:/);
});
