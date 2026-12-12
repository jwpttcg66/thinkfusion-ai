import assert from 'node:assert/strict';
import test from 'node:test';
import { filterDebateCandidates, selectPlanReviewCandidates } from '../out-test/main/engineering/plan-review.js';

const candidates = [
  { id: 'ollama:deepseek-r1:14b' },
  { id: 'ollama:gpt-oss:20b' },
  { id: 'opencode-go:deepseek-v4.1-flash' }
];

test('方案评审候选保留已勾选 CLI，只排除网页；空名单不补源', () => {
  const candidates = [
    { id: 'chatgpt', type: 'web' },
    { id: 'cloud:api', type: 'cloud' },
    { id: 'cli:qoder', type: 'cloud', cli: true }
  ];
  assert.deepEqual(
    selectPlanReviewCandidates(candidates, ['cloud:api', 'cli:qoder']).map(item => item.id),
    ['cloud:api', 'cli:qoder']
  );
  assert.deepEqual(selectPlanReviewCandidates(candidates, []), []);
});
test('用户选中一个模型时，方案评审只使用这个模型', () => {
  assert.deepEqual(filterDebateCandidates(candidates, ['opencode-go:deepseek-v4.1-flash']).map(item => item.id), ['opencode-go:deepseek-v4.1-flash']);
});

test('显式空选择表示不派任何模型，不能解释成使用全部候选', () => {
  assert.equal(filterDebateCandidates(candidates).length, 3, '未传选择时仍保留调用方候选');
  assert.deepEqual(filterDebateCandidates(candidates, []), [], '空名单必须保持为空');
});
