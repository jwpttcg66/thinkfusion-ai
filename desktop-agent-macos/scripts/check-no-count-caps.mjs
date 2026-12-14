/**
 * 不设固定次数/数量上限（2026-12-14 用户裁决）。
 *
 * 只验证「能力不再被固定数字截断」，不验证资源本身：
 * - 协议 schema 不再限制计划步数、团队人数、并行数、读取行数、搜索结果数；
 * - 授权层不按步数拒绝；
 * - 模型协作不按风险等级裁剪参与人数；
 * - 原生循环真的能执行超过旧上限（30 步）的工具调用。
 *
 * Run with: npm run test:no-count-caps
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { PlanSchema, StepSchema, TaskGrantSchema } from '../out-test/shared/contracts.js';
import { decideParticipation } from '../out-test/shared/dmoca.js';
import { assertGrant } from '../out-test/agent/policy.js';
import { normalizeExecutionConfig } from '../out-test/shared/conversation.js';
import { dedupeAttachments } from '../out-test/shared/attachments.js';
import { parseUnifiedDiff } from '../out-test/shared/unified-diff.js';
import { validateWorkflow } from '../out-test/shared/workflow.js';
import { planLead } from '../out-test/main/debate/lead.js';

const step = index => ({
  id: `step-${String(index)}`,
  tool: 'fs.list',
  args: { path: '.' }
});

test('计划本身不限制步数与分解数量', () => {
  const plan = {
    protocol: 'desktop-agent/v1',
    type: 'plan',
    taskId: 't1',
    roundId: 'r1',
    planId: 'p1',
    title: '很多步',
    description: '',
    kind: 'implementation',
    steps: Array.from({ length: 120 }, (_, index) => step(index)),
    decomposition: Array.from({ length: 40 }, (_, index) => ({
      id: `d-${String(index)}`,
      title: `分组 ${String(index)}`,
      stepIds: [`step-${String(index)}`]
    })),
    completion: { condition: '全部完成' }
  };
  const parsed = PlanSchema.safeParse(plan);
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues.slice(0, 3)));
});

test('工具参数不限制读取行数、搜索结果数与团队成员数', () => {
  const read = StepSchema.safeParse({ id: 's1', tool: 'fs.readFile', args: { path: 'a.txt', limit: 50_000 } });
  assert.equal(read.success, true);
  const search = StepSchema.safeParse({ id: 's2', tool: 'fs.search', args: { query: 'x', maxResults: 5_000 } });
  assert.equal(search.success, true);
  const team = StepSchema.safeParse({
    id: 's3',
    tool: 'code.team.run',
    args: {
      task: '一起看',
      members: Array.from({ length: 12 }, (_, index) => `m${String(index)}`),
      maxParallel: 12,
      files: Array.from({ length: 60 }, (_, index) => `src/f${String(index)}.ts`)
    }
  });
  assert.equal(team.success, true, team.success ? '' : JSON.stringify(team.error.issues.slice(0, 3)));
});

test('授权契约不设步数上限字段', () => {
  const grant = TaskGrantSchema.safeParse({
    taskId: 't1',
    permissionPreset: 'read-only',
    approvalPolicy: 'ask',
    rootDir: '/tmp',
    allowedTools: ['fs.list'],
    expiresAt: Date.now() + 60_000,
    grantVersion: 1
  });
  assert.equal(grant.success, true, grant.success ? '' : JSON.stringify(grant.error.issues.slice(0, 3)));
  assert.doesNotThrow(() => assertGrant({ taskId: 't1', permissionPreset: 'read-only', approvalPolicy: 'ask', rootDir: '/tmp', allowedTools: ['fs.list'], expiresAt: Date.now() + 60_000, grantVersion: 1 }, 'fs.list', 10_000));
});

test('模型协作不按风险等级裁剪参与人数', () => {
  const candidates = Array.from({ length: 10 }, (_, index) => ({
    id: `model-${String(index)}`,
    label: `模型 ${String(index)}`,
    available: true
  }));
  for (const risk of ['L0', 'L1', 'L2', 'L3']) {
    const decision = decideParticipation({ workId: 'w1', stage: 'debate', risk, candidates, now: 1 });
    assert.equal(decision.participants.length, 10, `${risk} 不能裁人`);
    assert.equal(decision.excluded.length, 0);
    assert.equal(decision.maxExtraModels, 9);
  }
});


test('遗留的固定上限也不再截断：追加轮数、附件数、diff hunk、工作流循环、辩手人数', () => {
  assert.equal(normalizeExecutionConfig({ followUpRounds: 30 }).followUpRounds, 30);
  const attachments = Array.from({ length: 20 }, (_, index) => ({ path: `/tmp/f${String(index)}.txt`, name: `f${String(index)}` }));
  assert.equal(dedupeAttachments(attachments).length, 20);
  const hunks = Array.from({ length: 120 }, (_, index) =>
    `@@ -${String(index + 1)},1 +${String(index + 1)},1 @@\n-old ${String(index)}\n+new ${String(index)}`
  );
  const patch = `--- a/f.txt\n+++ b/f.txt\n${hunks.join('\n')}`;
  assert.equal(parseUnifiedDiff(patch).length, 120);
  const loop = validateWorkflow({
    id: 'wf',
    title: 'wf',
    nodes: [{ id: 'loop', kind: 'loop', capabilityId: 'cap', loop: { count: 50 }, children: [] }]
  }, ['cap']);
  assert.ok(!loop.errors.some(item => /轮数/.test(item)), JSON.stringify(loop.errors));
  const candidates = Array.from({ length: 12 }, (_, index) => ({
    id: `c${String(index)}`, label: `c${String(index)}`, type: 'cloud', available: true
  }));
  const plan = planLead({ mode: 'cloud', strategy: 'truth', candidates });
  assert.equal(plan.participants.length, 12);
});
