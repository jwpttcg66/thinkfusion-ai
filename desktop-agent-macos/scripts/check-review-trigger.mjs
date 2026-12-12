/**
 * 方案评审触发纯函数。
 *
 * 旧版本通过 `AgentOrchestrator.reviewPlanWithDebate()` 驱动整份计划的评审/辩论。
 * 该流水线随旧计划执行链一起退役；原生实施入口不再有「先评审整份计划再执行」
 * 这一步（计划模式 TL-07 另行接回）。本文件保留仍然有效、且被计划模式将来复用的
 * 纯函数边界：该不该评审、评审到哪一级、评审材料里不能夹带指令。
 *
 * 退役替代：
 * - 执行后的规则/模型审核仍在 `check-exec-review.mjs`；
 * - 计划门禁与风险分级在 `check-plan-review.mjs`；
 * - 原生提交入口不调用方案评审，由 `check-tool-loop-guard.mjs` 与
 *   `check-plan-review.mjs` 的源码锁守住。
 *
 * Run with: npm run test:review-trigger
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assessCollaborationRisk,
  planReviewQuestion,
  planReviewRounds,
  shouldReviewPlan
} from '../out-test/main/engineering/plan-review.js';

function step(id, tool, args) {
  return { id, tool, args, description: `${tool} ${id}` };
}

const readOnly = {
  title: '读代码', description: '只看不改', kind: 'implementation',
  steps: [step('s1', 'fs.list', { path: '.' }), step('s2', 'fs.readFile', { path: 'src/a.ts' })],
  completion: { condition: '说明清楚' }
};

const writeWithTest = {
  title: '改一个文件', description: '写 src/a.ts 并跑测试', kind: 'implementation',
  steps: [
    step('s1', 'fs.writeFile', { path: 'src/a.ts', content: 'x' }),
    step('s2', 'test.run', { command: 'npm test' })
  ],
  completion: { condition: '测试通过' }
};

const multiWrite = {
  title: '改四个文件', description: '批量改造并验证', kind: 'implementation',
  steps: [
    step('s1', 'fs.writeFile', { path: 'src/a.ts', content: 'x' }),
    step('s2', 'fs.writeFile', { path: 'src/b.ts', content: 'x' }),
    step('s3', 'fs.writeFile', { path: 'src/c.ts', content: 'x' }),
    step('s4', 'fs.writeFile', { path: 'src/d.ts', content: 'x' }),
    step('s5', 'test.run', { command: 'npm test' })
  ],
  completion: { condition: '测试通过' }
};

const danger = {
  title: '删文件', description: '删除旧模块', kind: 'implementation',
  steps: [step('s1', 'fs.remove', { path: 'src/a.ts' }), step('s2', 'test.run', { command: 'npm test' })],
  completion: { condition: '文件已删除且测试通过' }
};

test('auto + L0：只读计划不进入方案评审，也不为评审读工程', () => {
  const decision = shouldReviewPlan('auto', readOnly);
  assert.equal(assessCollaborationRisk(readOnly).level, 'L0');
  assert.equal(decision.reviewRequired, false);
  assert.equal(decision.debateRequired, false);
  assert.match(decision.skippedReason ?? '', /没有为评审额外读取工程上下文/);
});

test('off：高风险也按用户设置关闭，并说明哪些检查没关', () => {
  const decision = shouldReviewPlan('off', danger);
  assert.equal(decision.reviewRequired, false);
  assert.equal(decision.debateRequired, false);
  assert.match(decision.skippedReason ?? '', /按设置关闭/);
  assert.match(decision.skippedReason ?? '', /权限检查、安全检查、计划校验/);
});

test('auto + L1 有验收条件：规则审核与执行验证足以收口', () => {
  const decision = shouldReviewPlan('auto', writeWithTest);
  assert.equal(assessCollaborationRisk(writeWithTest).level, 'L1');
  assert.equal(decision.reviewRequired, false);
  assert.equal(decision.debateRequired, false);
  assert.match(decision.skippedReason ?? '', /验收条件已写明/);
});

test('auto + L2：评审真的跑起来，且允许辩论', () => {
  const decision = shouldReviewPlan('auto', multiWrite);
  assert.equal(assessCollaborationRisk(multiWrite).level, 'L2');
  assert.equal(decision.reviewRequired, true);
  assert.equal(decision.debateRequired, true);
  assert.match(decision.reasons.join('\n'), /影响范围或判据缺口/);
});

test('on：用户意图优先，只读计划也评审；辩题仍由模型决定', () => {
  const decision = shouldReviewPlan('on', readOnly);
  assert.equal(decision.reviewRequired, true);
  assert.equal(decision.debateRequired, true);
  assert.match(decision.reasons.join('\n'), /辩题与是否辩论仍由模型决定/);
});

test('判定依据逐条回查：风险、复杂度、门禁、策略都进 evidenceRefs', () => {
  const decision = shouldReviewPlan('auto', multiWrite);
  for (const prefix of ['plan.kind=', 'plan.steps=', 'plan.completion=', 'risk=', 'complexity=', 'gate.family=', 'gate.missing=', 'policy.debate=', 'policy.modelReview=']) {
    assert.ok(decision.evidenceRefs.some(item => item.startsWith(prefix)), `evidenceRefs 缺 ${prefix}`);
  }
});

test('评审不再按风险收紧固定轮数，只保留收敛与时间预算', () => {
  assert.equal(planReviewRounds(readOnly, 1).rounds, null);
  assert.equal(planReviewRounds(multiWrite, 1).rounds, null);
  assert.equal(planReviewRounds(danger, 1).rounds, null);
  assert.match(planReviewRounds(multiWrite, 3).reason, /不设固定轮数/);
  assert.match(planReviewRounds(multiWrite, 3).reason, /无新争议\/无新证据提前结束/);
});

test('计划材料只有数据，没有「请判断/你的职责是」这类评审话术', () => {
  const text = planReviewQuestion(multiWrite);
  assert.match(text, /【工程计划】/);
  assert.match(text, /【步骤】/);
  assert.match(text, /【完成条件】/);
  assert.doesNotMatch(text, /请判断|你的职责|请指出/);
});
