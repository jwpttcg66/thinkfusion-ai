/**
 * 步骤 7：规划、源路由与模型交互的来源绑定守卫。
 *
 * 断言三件事：
 * 1. 单轮来源覆盖只产生一类源，不跨类混合；
 * 2. 路由模型输出无效时返回 null，不悄悄换源或改用默认判定；
 * 3. 会话计划的身份（planId/version/status）由应用生成，模型正文不能指定。
 *
 * Run with: npm run test:source-binding
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { applyTurnSource } from '../out-test/main/execution/turn-source.js';
import { parseRoutingVerdict } from '../out-test/main/research/routing-classifier.js';
import { parseConversationPlan } from '../out-test/shared/conversation-plan.js';

const baseConfig = {
  executionMode: 'cloud',
  leadAgentId: 'old',
  selectedWebChannels: ['web-old'],
  selectedCliAgents: ['cli-old'],
  selectedCloudModels: ['cloud-old'],
  selectedLocalModels: ['local-old']
};

test('单轮来源只保留所选那一类，不跨类混合', () => {
  const web = applyTurnSource(baseConfig, { kind: 'web', id: 'chatgpt' });
  assert.deepEqual(web.selectedWebChannels, ['chatgpt']);
  assert.deepEqual(web.selectedCliAgents, []);
  assert.deepEqual(web.selectedCloudModels, []);
  assert.deepEqual(web.selectedLocalModels, []);

  const cli = applyTurnSource(baseConfig, { kind: 'cli', id: 'qoder' });
  assert.equal(cli.executionMode, 'cloud');
  assert.deepEqual(cli.selectedCliAgents, ['qoder']);
  assert.deepEqual(cli.selectedCloudModels, []);
  assert.deepEqual(cli.selectedWebChannels, []);

  const cloud = applyTurnSource(baseConfig, { kind: 'cloud', id: 'hy4' });
  assert.deepEqual(cloud.selectedCloudModels, ['hy4']);
  assert.deepEqual(cloud.selectedCliAgents, []);

  const local = applyTurnSource(baseConfig, { kind: 'local', id: 'qwen' });
  assert.equal(local.executionMode, 'local');
  assert.deepEqual(local.selectedLocalModels, ['qwen']);
  assert.deepEqual(local.selectedCloudModels, []);
});

test('路由输出无效：返回 null，不默认成分析或实施', () => {
  assert.equal(parseRoutingVerdict('我觉得应该分析一下'), null);
  assert.equal(parseRoutingVerdict('{"kind":"whatever"}'), null);
  assert.equal(parseRoutingVerdict('{"kind":"analysis"}').kind, 'analysis');
  assert.equal(parseRoutingVerdict('{"kind":"执行"}').kind, 'execution');
});

test('read_project 没答就是 null，不默认 false', () => {
  assert.equal(parseRoutingVerdict('{"kind":"analysis"}').readsProject, null);
  assert.equal(parseRoutingVerdict('{"kind":"analysis","read_project":"?"}').readsProject, null);
  assert.equal(parseRoutingVerdict('{"kind":"analysis","read_project":true}').readsProject, true);
});

test('会话计划身份由应用生成，模型不能指定 planId/version/status', () => {
  const parsed = parseConversationPlan(JSON.stringify({
    planId: 'model-chosen',
    version: 99,
    status: 'ready',
    goal: '修复迁移',
    steps: [{ id: '1', title: '改解析器', changeTargets: ['src/a.ts'], verification: ['npm test'] }]
  }));
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.plan.goal, '修复迁移');
  assert.equal(parsed.plan.steps.length, 1);
  assert.equal(parsed.plan.planId, undefined);
  assert.equal(parsed.plan.version, undefined);
  assert.equal(parsed.plan.status, undefined);
});

test('没有 steps 的散文不是计划', () => {
  const parsed = parseConversationPlan('我打算先分析再修改，应该没问题。');
  assert.equal(parsed.plan, undefined);
  assert.ok(parsed.error);
});
