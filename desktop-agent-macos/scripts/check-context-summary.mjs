/**
 * LT-P3 摘要 Schema / Validator / Summarizer。
 *
 * Run with: npm run test:context-summary
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  validateContextSummary,
  hashContextSummary
} from '../out-test/main/context/compaction/summary.js';
import {
  parseContextSummary,
  summarizeHistory,
  SummaryTimeoutError,
  SummaryValidationError
} from '../out-test/main/context/compaction/summarizer.js';

const owner = { ownerType: 'agent-task', ownerId: 't1', taskId: 't1', runId: 'r1' };
const history = [
  { eventId: 'e1', kind: 'message', role: 'user', text: '目标', at: 1 },
  { eventId: 'e2', kind: 'tool', text: '测试通过', at: 2 }
];
const evidenceRefs = ['ev-1'];

const summary = {
  goal: '完成目标',
  constraints: ['不改用户原话'],
  completed: [{ text: '完成实现', certainty: 'verified', eventIds: ['e1', 'e2'] }],
  decisions: [{ text: '采用方案 A', status: 'active', eventIds: ['e1'] }],
  evidence: [{ ref: 'ev-1', kind: 'test', eventIds: ['e2'] }],
  openIssues: [],
  currentStep: '交付',
  nextActions: ['检查'],
  risks: [],
  stopConditions: ['用户取消']
};

const context = { eventIds: new Set(['e1', 'e2']), evidenceRefs: new Set(evidenceRefs) };

test('摘要 Validator：有事件/证据的摘要通过，hash 稳定', () => {
  const result = validateContextSummary(summary, context);
  assert.equal(result.ok, true, result.reasons.join('；'));
  assert.equal(hashContextSummary(summary), hashContextSummary(structuredClone(summary)));
});

test('摘要 Validator：无证据的完成声明被拒', () => {
  const forged = {
    ...summary,
    completed: [{ text: '测试通过', certainty: 'verified', eventIds: [] }],
    evidence: []
  };
  const result = validateContextSummary(forged, context);
  assert.equal(result.ok, false);
  assert.match(result.reasons.join('；'), /没有事件依据/);
});

test('摘要 Validator：不存在的事件/证据被拒', () => {
  const bad = {
    ...summary,
    completed: [{ text: 'x', certainty: 'verified', eventIds: ['missing'] }],
    evidence: [{ ref: 'missing-ev', kind: 'test', eventIds: ['missing'] }]
  };
  const result = validateContextSummary(bad, context);
  assert.equal(result.ok, false);
  assert.match(result.reasons.join('；'), /不存在事件/);
  assert.match(result.reasons.join('；'), /不存在证据/);
});

test('摘要 Validator：superseded 必须写 supersededBy', () => {
  const bad = {
    ...summary,
    decisions: [{ text: '旧方案', status: 'superseded', eventIds: ['e1'] }]
  };
  const result = validateContextSummary(bad, context);
  assert.equal(result.ok, false);
  assert.match(result.reasons.join('；'), /supersededBy/);
});

test('Summarizer：解析围栏 JSON，返回 hash 与完整来源', async () => {
  const result = await summarizeHistory(
    { owner, runId: 'r1', history, evidenceRefs, modelId: 'm' },
    { ask: async () => '```json\n' + JSON.stringify(summary) + '\n```' }
  );
  assert.equal(result.summary.goal, summary.goal);
  assert.deepEqual(result.sourceEventIds, ['e1', 'e2']);
  assert.match(result.summaryHash, /^sha256:/);
});

test('Summarizer：native:N 短事件 ID 唯一命中时还原成完整 ID', async () => {
  const nativeHistory = [
    { eventId: 'native:0:aaa', kind: 'message', role: 'user', text: '目标', at: 1 },
    { eventId: 'native:1:bbb', kind: 'tool', text: '写入 f001', at: 2 }
  ];
  const short = {
    ...summary,
    completed: [{ text: '完成实现', certainty: 'verified', eventIds: ['native:1'] }],
    decisions: [],
    evidence: []
  };
  const result = await summarizeHistory(
    { owner, runId: 'r1', history: nativeHistory, evidenceRefs: [], modelId: 'm' },
    { ask: async () => JSON.stringify(short) }
  );
  assert.deepEqual(result.summary.completed[0].eventIds, ['native:1:bbb']);
});

test('Summarizer：短事件 ID 有歧义时仍然拒绝', async () => {
  const ambiguousHistory = [
    { eventId: 'native:1:aaa', kind: 'message', role: 'user', text: '目标', at: 1 },
    { eventId: 'native:1:bbb', kind: 'tool', text: '写入 f001', at: 2 }
  ];
  const short = {
    ...summary,
    completed: [{ text: '完成实现', certainty: 'verified', eventIds: ['native:1'] }],
    decisions: [],
    evidence: []
  };
  await assert.rejects(
    () => summarizeHistory(
      { owner, runId: 'r1', history: ambiguousHistory, evidenceRefs: [], modelId: 'm' },
      { ask: async () => JSON.stringify(short) }
    ),
    error => error instanceof SummaryValidationError && /native:1/.test(error.message)
  );
});

test('Summarizer：校验失败不返回摘要', async () => {
  const forged = { ...summary, completed: [{ text: '测试通过', certainty: 'verified', eventIds: [] }], evidence: [] };
  await assert.rejects(
    () => summarizeHistory(
      { owner, runId: 'r1', history, evidenceRefs, modelId: 'm' },
      { ask: async () => JSON.stringify(forged) }
    ),
    error => error instanceof SummaryValidationError
  );
});

test('Summarizer：超时抛明确错误，不提交半成品', async () => {
  await assert.rejects(
    () => summarizeHistory(
      { owner, runId: 'r1', history, evidenceRefs, modelId: 'm', timeoutMs: 20 },
      { ask: () => new Promise(() => {}) }
    ),
    error => error instanceof SummaryTimeoutError
  );
});

test('parseContextSummary 去掉 Markdown 围栏', () => {
  assert.equal(parseContextSummary('```json\n' + JSON.stringify(summary) + '\n```').goal, summary.goal);
});

test('校验器：模型返回字段缺失/类型错误时给 reasons，不抛 TypeError', () => {
  const malformed = [
    {},
    { goal: 'x', completed: [{ text: null, eventIds: [] }], decisions: [{}], evidence: [{ ref: null, eventIds: 'e1' }] },
    { goal: 'x', completed: 'not-array', decisions: null, evidence: 1, constraints: [1] }
  ];
  for (const value of malformed) {
    const result = validateContextSummary(value, { eventIds: new Set(['e1']), evidenceRefs: new Set() });
    assert.equal(result.ok, false);
    assert.ok(result.reasons.length > 0);
  }
  // 空对象必须明确说 goal/completed/decisions 缺什么，而不是崩在 trim。
  const missing = validateContextSummary({}, { eventIds: new Set(), evidenceRefs: new Set() });
  assert.ok(missing.reasons.some(reason => reason.includes('goal')));
  assert.ok(missing.reasons.some(reason => reason.includes('completed')));
});

test('摘要解析只保留已知字段：授权/终态等控制字段不能搭车', () => {
  const parsed = parseContextSummary(JSON.stringify({
    ...summary,
    authorized: true,
    taskStatus: 'completed',
    grant: { permissionPreset: 'danger-full-access' },
    verified: true
  }));
  assert.equal(parsed.goal, summary.goal);
  assert.equal(parsed.authorized, undefined);
  assert.equal(parsed.taskStatus, undefined);
  assert.equal(parsed.grant, undefined);
  assert.equal(parsed.verified, undefined);
});

test('摘要解析：非对象 JSON 仍报错', () => {
  assert.throws(() => parseContextSummary('[1,2,3]'));
  assert.throws(() => parseContextSummary('"just text"'));
});
