/**
 * 步骤 5：同一模型逐项验收的校验与投影。
 *
 * Run with: npm run test:goal-acceptance
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  acceptanceEvidence,
  acceptanceTrace,
  confirmedItems,
  suggestedAcceptanceItems,
  validateModelAcceptance
} from '../out-test/shared/goal-acceptance.js';
import { evaluateAcceptance } from '../out-test/shared/acceptance.js';

const context = {
  goalId: 'goal-1',
  goalVersion: 2,
  taskId: 'task-1',
  items: [
    { itemId: 'ac-1', goalId: 'goal-1', goalVersion: 2, requirement: '迁移逻辑正确', source: 'plan', userConfirmed: true, priority: 'MUST' },
    { itemId: 'ac-2', goalId: 'goal-1', goalVersion: 2, requirement: '旧版本数据仍能读取', source: 'user', userConfirmed: true, priority: 'MUST' }
  ],
  evidence: [
    { evidenceId: 'fact-pass', kind: 'fact', goalVersion: 2, taskId: 'task-1', summary: 'test.run executed exit=0' },
    { evidenceId: 'fact-fail', kind: 'fact', goalVersion: 2, taskId: 'task-1', summary: 'test.run executed exit=1' },
    { evidenceId: 'fact-old', kind: 'fact', goalVersion: 1, taskId: 'task-1', summary: '旧版本证据' },
    { evidenceId: 'fact-other-task', kind: 'fact', goalVersion: 2, taskId: 'task-2', summary: '别的任务' }
  ],
  facts: [
    { version: 1, factId: 'fact-pass', stepId: 's1', tool: 'test.run', outcome: 'executed', exitCode: 0 },
    { version: 1, factId: 'fact-fail', stepId: 's2', tool: 'test.run', outcome: 'executed', exitCode: 1 }
  ]
};

test('模型发现测试覆盖不足：保留为待补证，并给出具体补项', () => {
  const outcome = validateModelAcceptance({
    items: [
      { itemId: 'ac-1', status: 'satisfied', reason: '迁移测试通过', evidenceRefs: ['fact-pass'] },
      { itemId: 'ac-2', status: 'insufficient-evidence', reason: '没有旧版本数据的兼容检查', evidenceRefs: ['fact-pass'], gaps: ['运行旧数据读取的兼容测试'] }
    ]
  }, context);
  assert.equal(outcome.kind, 'needs-evidence');
  const trace = acceptanceTrace(outcome);
  assert.equal(trace.verdict, 'needs_evidence');
  assert.deepEqual(trace.items.find(item => item.itemId === 'ac-2').gaps, ['运行旧数据读取的兼容测试']);
});

test('引用不存在的证据：输出无效，不采纳', () => {
  const outcome = validateModelAcceptance({
    items: [
      { itemId: 'ac-1', status: 'satisfied', reason: 'ok', evidenceRefs: ['ghost'] },
      { itemId: 'ac-2', status: 'unmet', reason: '缺', evidenceRefs: [] }
    ]
  }, context);
  assert.equal(outcome.kind, 'pending');
  assert.equal(outcome.reason, 'invalid-output');
  const item = outcome.items.find(entry => entry.itemId === 'ac-1');
  assert.ok(item.issues.some(issue => issue.code === 'evidence-not-found'));
  assert.equal(item.status, 'insufficient-evidence');
});

test('引用旧目标版本或别的任务的证据：拒绝', () => {
  const stale = validateModelAcceptance({
    items: [
      { itemId: 'ac-1', status: 'satisfied', reason: 'ok', evidenceRefs: ['fact-old'] },
      { itemId: 'ac-2', status: 'unmet', reason: '缺', evidenceRefs: [] }
    ]
  }, context);
  assert.ok(stale.items.find(entry => entry.itemId === 'ac-1').issues.some(issue => issue.code === 'stale-evidence'));

  const foreign = validateModelAcceptance({
    items: [
      { itemId: 'ac-1', status: 'satisfied', reason: 'ok', evidenceRefs: ['fact-other-task'] },
      { itemId: 'ac-2', status: 'unmet', reason: '缺', evidenceRefs: [] }
    ]
  }, context);
  assert.ok(foreign.items.find(entry => entry.itemId === 'ac-1').issues.some(issue => issue.code === 'foreign-evidence'));
});

test('模型称已满足，但引用的测试退出码非零：拒绝收口', () => {
  const outcome = validateModelAcceptance({
    items: [
      { itemId: 'ac-1', status: 'satisfied', reason: '我觉得可以了', evidenceRefs: ['fact-fail'] },
      { itemId: 'ac-2', status: 'unmet', reason: '缺', evidenceRefs: [] }
    ]
  }, context);
  const item = outcome.items.find(entry => entry.itemId === 'ac-1');
  assert.equal(item.modelStatus, 'satisfied');
  assert.equal(item.status, 'insufficient-evidence');
  assert.ok(item.issues.some(issue => issue.code === 'claim-conflicts-with-facts'));
});

test('模型漏答、重复或未知验收项：整体待确认', () => {
  const missing = validateModelAcceptance({ items: [{ itemId: 'ac-1', status: 'satisfied', reason: 'ok', evidenceRefs: ['fact-pass'] }] }, context);
  assert.equal(missing.kind, 'pending');
  const duplicate = validateModelAcceptance({
    items: [
      { itemId: 'ac-1', status: 'satisfied', reason: 'ok', evidenceRefs: ['fact-pass'] },
      { itemId: 'ac-1', status: 'unmet', reason: 'x', evidenceRefs: [] },
      { itemId: 'ac-2', status: 'unmet', reason: '缺', evidenceRefs: [] }
    ]
  }, context);
  assert.ok(duplicate.items.some(item => item.issues.some(issue => issue.code === 'duplicate-item')));
  const unknown = validateModelAcceptance({
    items: [
      { itemId: 'ac-1', status: 'satisfied', reason: 'ok', evidenceRefs: ['fact-pass'] },
      { itemId: 'ac-2', status: 'unmet', reason: '缺', evidenceRefs: [] },
      { itemId: 'ac-9', status: 'satisfied', reason: 'ok', evidenceRefs: [] }
    ]
  }, context);
  assert.equal(unknown.kind, 'pending');
});

test('全部满足才 accepted；模型不可用记录待确认', () => {
  const accepted = validateModelAcceptance({
    items: [
      { itemId: 'ac-1', status: 'satisfied', reason: '迁移测试通过', evidenceRefs: ['fact-pass'] },
      { itemId: 'ac-2', status: 'satisfied', reason: '兼容检查通过', evidenceRefs: ['fact-pass'] }
    ]
  }, context);
  assert.equal(accepted.kind, 'accepted');
  assert.equal(validateModelAcceptance(null, context).reason, 'invalid-output');
});

test('模型建议默认未确认，不能扩大目标', () => {
  const suggestions = suggestedAcceptanceItems([{ requirement: '再跑一次压测' }], { goalId: 'goal-1', goalVersion: 2 });
  assert.equal(suggestions[0].userConfirmed, false);
  const items = [...context.items, ...suggestions];
  assert.equal(confirmedItems(items, []).length, 2, '未确认的建议不进入正式范围');
  assert.equal(confirmedItems(items, ['suggested-1']).length, 3, '用户确认后才加入');
});

test('统一验收投影读取同一份逐项结果', () => {
  const outcome = validateModelAcceptance({
    items: [
      { itemId: 'ac-1', status: 'satisfied', reason: '迁移测试通过', evidenceRefs: ['fact-pass'] },
      { itemId: 'ac-2', status: 'insufficient-evidence', reason: '缺兼容检查', evidenceRefs: ['fact-pass'], gaps: ['跑旧数据读取测试'] }
    ]
  }, context);
  const conclusion = evaluateAcceptance({
    status: 'running',
    reports: [{ taskId: 'task-1', roundId: 'r1', createdAt: 1, status: 'completed', results: [], errors: [], nextAction: 'continue', verification: { verified: true, reasons: [], changedFiles: 0, checks: { compile: { status: 'skipped' }, run: { status: 'skipped' }, tests: { status: 'passed' }, diagnostics: { status: 'skipped', errors: 0, warnings: 0 }, changedFiles: [] } } }],
    goalVersion: 2,
    modelAcceptance: outcome,
    modelAcceptanceLabels: { 'ac-1': '迁移逻辑正确', 'ac-2': '旧版本数据仍能读取' }
  });
  const labels = conclusion.conditions.map(condition => condition.label);
  assert.ok(labels.includes('迁移逻辑正确'));
  assert.ok(labels.includes('旧版本数据仍能读取'));
  assert.equal(conclusion.verdict, 'needs_evidence');
  const compat = conclusion.unmet.find(item => item.id === 'model-acceptance:ac-2');
  assert.match(compat.detail, /跑旧数据读取测试/);
});

test('证据清单只列当前版本、当前任务的真实引用', () => {
  const links = [
    { evidenceId: 'link-1', workId: 'w', cycleId: 'c', goalVersion: 2, evidenceType: 'TEST_RESULT', source: 'npm test', verificationStatus: 'PASSED', linkedAt: 1, workTaskId: 'task-1' },
    { evidenceId: 'link-old', workId: 'w', cycleId: 'c', goalVersion: 1, evidenceType: 'TEST_RESULT', source: 'old', verificationStatus: 'PASSED', linkedAt: 1 }
  ];
  const refs = acceptanceEvidence(links, context.facts, 2, 'task-1');
  assert.ok(refs.some(ref => ref.evidenceId === 'link-1'));
  assert.ok(!refs.some(ref => ref.evidenceId === 'link-old'));
  assert.ok(refs.some(ref => ref.evidenceId === 'fact-pass'));
});
