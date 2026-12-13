/**
 * 转交工程探活：只探可能当主导的模型，并按 Provider 去重。
 *
 * Run with: npm run test:planning-health
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  planningHealthShortlist,
  probePlanningHealthWithRetry,
  uniqueByProvider
} from '../out-test/main/engineering/planning-health.js';

const agents = [
  { id: 'opencode-go:deepseek-v4.1-flash', sourceType: 'cloud', providerId: 'opencode-go' },
  { id: 'opencode-go:gpt-6-luna', sourceType: 'cloud', providerId: 'opencode-go' },
  { id: 'opencode-go:glm-5.3', sourceType: 'cloud', providerId: 'opencode-go' },
  { id: 'ollama:qwen', sourceType: 'local', providerId: 'ollama' },
  { id: 'web:deepseek', sourceType: 'web' }
];

test('指定主导时只探这一条，不扫 OpenCode 全量模型', () => {
  const shortlist = planningHealthShortlist(agents, {
    executionMode: 'cloud',
    plannerAgentId: 'opencode-go:deepseek-v4.1-flash',
    selectedCloudModels: ['opencode-go:deepseek-v4.1-flash', 'opencode-go:gpt-6-luna']
  });
  assert.deepEqual(shortlist.map(item => item.id), ['opencode-go:deepseek-v4.1-flash']);
  assert.equal(uniqueByProvider(shortlist).length, 1);
});

test('未指定主导时，只探已选云端模型，并按 Provider 去重探活', () => {
  const shortlist = planningHealthShortlist(agents, {
    executionMode: 'cloud',
    selectedCloudModels: ['opencode-go:deepseek-v4.1-flash', 'opencode-go:gpt-6-luna']
  });
  assert.equal(shortlist.length, 2);
  assert.equal(uniqueByProvider(shortlist).length, 1, '同一 OpenCode Provider 只探一次');
});

test('本地档不混入云端模型', () => {
  const shortlist = planningHealthShortlist(agents, { executionMode: 'local' });
  assert.deepEqual(shortlist.map(item => item.id), ['ollama:qwen']);
});

test('规划探活对瞬时失败做有限重试，恢复后不换源', async () => {
  let calls = 0;
  const delays = [];
  const result = await probePlanningHealthWithRetry(
    async () => {
      calls += 1;
      return { available: calls === 2, detail: calls === 1 ? '冷启动连接失败' : '可用' };
    },
    {
      attempts: 2,
      delayMs: 25,
      sleep: async ms => { delays.push(ms); }
    }
  );
  assert.equal(result.available, true);
  assert.equal(calls, 2);
  assert.deepEqual(delays, [25]);
});

test('规划探活持续失败时保持失败，不伪造可用', async () => {
  let calls = 0;
  const result = await probePlanningHealthWithRetry(
    async () => {
      calls += 1;
      return { available: false, detail: '仍不可用' };
    },
    { attempts: 3, delayMs: 1, sleep: async () => {} }
  );
  assert.equal(result.available, false);
  assert.equal(result.detail, '仍不可用');
  assert.equal(calls, 3);
});

test('规划探活超时按该次失败处理，并在有限次数后抛出', async () => {
  let calls = 0;
  await assert.rejects(
    () => probePlanningHealthWithRetry(
      async () => {
        calls += 1;
        return new Promise(() => {});
      },
      { attempts: 2, delayMs: 1, timeoutMs: 5, sleep: async () => {} }
    ),
    /超过 5ms/
  );
  assert.equal(calls, 2);
});
