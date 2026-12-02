/** 会话计划：解析、版本字段与提示词契约。 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildConversationPlanPrompt,
  formatConversationPlan,
  parseConversationPlan
} from '../out-test/shared/conversation-plan.js';

const PLAN = {
  goal: '把连接池接入配置',
  scope: '只改配置与初始化代码，不改协议',
  steps: [
    {
      id: '1',
      title: '定位配置入口',
      dependsOn: [],
      changeTargets: ['src/config.ts'],
      verification: ['配置项能被读取']
    },
    {
      id: '2',
      title: '接入连接池',
      dependsOn: ['1', 'missing', '2'],
      changeTargets: ['src/db.ts'],
      verification: ['测试通过']
    }
  ],
  risks: ['连接数上限'],
  acceptance: ['测试通过'],
  rollback: ['恢复旧配置']
};

test('解析带 fenced 代码块的计划 JSON', () => {
  const parsed = parseConversationPlan('这是计划：\n```json\n' + JSON.stringify(PLAN) + '\n```');
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.plan?.goal, PLAN.goal);
  assert.equal(parsed.plan?.steps.length, 2);
  assert.deepEqual(parsed.plan?.steps[1]?.dependsOn, ['1'], '丢掉不存在与自依赖');
});

test('解析裸 JSON，并保留缺失的 goal/scope 为空串', () => {
  const parsed = parseConversationPlan(JSON.stringify({
    steps: [{ title: '第一步', verification: ['核对'] }]
  }));
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.plan?.goal, '');
  assert.equal(parsed.plan?.scope, '');
  assert.equal(parsed.plan?.steps[0]?.id, '1');
});

test('重复步骤 id 自动去重，依赖仍指向第一次出现的步骤', () => {
  const parsed = parseConversationPlan(JSON.stringify({
    steps: [
      { id: '1', title: '第一步', verification: ['核对'] },
      { id: '1', title: '重复第一步', verification: ['核对'] },
      { id: '2', title: '第三步', dependsOn: ['1'], verification: ['核对'] }
    ]
  }));
  assert.deepEqual(parsed.plan?.steps.map(step => step.id), ['1', '1-2', '2']);
  assert.deepEqual(parsed.plan?.steps[2]?.dependsOn, ['1']);
});

test('去重后缀避开后面已经存在的 id，React 列表键不撞车', () => {
  const parsed = parseConversationPlan(JSON.stringify({
    steps: [
      { id: '1', title: 'A', verification: ['x'] },
      { id: '1', title: 'B', verification: ['x'] },
      { id: '1-2', title: 'C', verification: ['x'] }
    ]
  }));
  assert.deepEqual(parsed.plan?.steps.map(step => step.id), ['1', '1-3', '1-2']);
});

test('没有 steps 或只有散文时明确失败，不伪造计划', () => {
  assert.match(parseConversationPlan('先这样，再那样').error ?? '', /计划 JSON/);
  assert.match(parseConversationPlan(JSON.stringify({ steps: [] })).error ?? '', /没有可执行/);
});

test('计划提示词带用户原话与只读边界，材料只作为数据', () => {
  const prompt = buildConversationPlanPrompt({
    goal: '把连接池接入配置',
    scope: '项目目录：/tmp/demo',
    material: '只读材料：src/config.ts:1'
  });
  assert.match(prompt, /把连接池接入配置/);
  assert.match(prompt, /只生成计划/);
  assert.match(prompt, /不改文件/);
  assert.match(prompt, /只读材料/);
  assert.match(prompt, /"steps"/);
});

test('计划收口文案区分完成与失败', () => {
  const base = {
    planId: 'p1',
    version: 2,
    conversationId: 'c1',
    turnId: 'm1',
    goal: '目标',
    scope: '范围',
    steps: PLAN.steps.map(step => ({
      ...step,
      dependsOn: step.dependsOn?.filter(id => id === '1')
    })),
    risks: ['风险'],
    acceptance: ['验收'],
    rollback: ['回退'],
    evidenceRefs: ['file:src/config.ts'],
    createdAt: 1
  };
  const ready = formatConversationPlan({ ...base, status: 'ready' });
  assert.match(ready, /计划 v2 · 已完成，尚未实施/);
  assert.match(ready, /目标：目标/);
  assert.match(ready, /来源：file:src\/config.ts/);
  const failed = formatConversationPlan({
    ...base,
    status: 'failed',
    error: '解析失败'
  });
  assert.match(failed, /生成失败：解析失败/);
});
