/**
 * 步骤 6：验证、审核、验收与轮次决策共用同一份任务投影。
 *
 * Run with: npm run test:task-projection
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  issueIdOf,
  issueProgress,
  issuesFromAcceptance,
  issuesFromVerification,
  mergeIssues,
  projectTask
} from '../out-test/shared/task-projection.js';
import { emptyRetryState, planRetry } from '../out-test/shared/retry-budget.js';
import { ruleReview } from '../out-test/main/engineering/review.js';

const failedTestVerification = {
  verified: false,
  reasons: ['测试失败（npm test，退出码 1）'],
  checks: {
    compile: { status: 'skipped' },
    run: { status: 'skipped' },
    tests: { status: 'failed', exitCode: 1, command: 'npm test', detail: '1 test failed' },
    diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
    changedFiles: []
  }
};

const passedVerification = {
  verified: true,
  reasons: [],
  checks: {
    compile: { status: 'passed', exitCode: 0, command: 'npm run typecheck' },
    run: { status: 'skipped' },
    tests: { status: 'passed', exitCode: 0, command: 'npm test' },
    diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
    changedFiles: []
  }
};

test('同一失败在验证与审核里只产生一个问题 ID', () => {
  const verificationRecords = issuesFromVerification(failedTestVerification, 2);
  const reviewRecords = issuesFromVerification(failedTestVerification, 2)
    .map(record => ({ ...record, source: 'review' }));
  const merged = mergeIssues([...verificationRecords, ...reviewRecords]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].issueId, 'g2:-:tests-failed:tests:npm test');
  assert.equal(merged[0].references.length, 2);
  assert.deepEqual(new Set(merged[0].references.map(ref => ref.source)), new Set(['verification', 'review']));
});

test('issueId 跨轮稳定：同一条件重复出现不换身份', () => {
  const first = issueIdOf({ code: 'tests-failed', conditionKey: 'tests:npm test', goalVersion: 2 });
  const second = issueIdOf({ code: 'tests-failed', conditionKey: 'tests:npm test', goalVersion: 2 });
  assert.equal(first, second);
});

test('没跑要求的测试：补证而不是修复', () => {
  const projection = projectTask({
    goalVersion: 1,
    verification: {
      verified: false,
      plannedKinds: ['tests'],
      reasons: [],
      checks: {
        compile: { status: 'skipped' }, run: { status: 'skipped' },
        tests: { status: 'skipped' }, diagnostics: { status: 'skipped', errors: 0, warnings: 0 }
      }
    }
  });
  assert.equal(projection.verdict, 'supplement-evidence');
  assert.ok(projection.issues.some(issue => issue.code === 'tests-missing'));
});

test('真实失败优先修复；验收未满足也是修复', () => {
  const failed = projectTask({ verification: failedTestVerification });
  assert.equal(failed.verdict, 'repair');
  const unmet = projectTask({
    goalVersion: 3,
    verification: passedVerification,
    acceptance: {
      kind: 'needs-fix',
      items: [{ itemId: 'ac-9', status: 'unmet', reason: '迁移没有覆盖回滚路径', gaps: [] }]
    }
  });
  assert.equal(unmet.verdict, 'repair');
  assert.equal(unmet.issues[0].issueId, 'g3:ac-9:acceptance-unmet:item:ac-9');
});

test('验收证据不足：只补对应验证', () => {
  const projection = projectTask({
    verification: passedVerification,
    acceptance: {
      kind: 'needs-evidence',
      items: [{ itemId: 'ac-2', status: 'insufficient-evidence', reason: '缺兼容检查', gaps: ['运行旧数据读取测试'] }]
    }
  });
  assert.equal(projection.verdict, 'supplement-evidence');
  assert.match(projection.issues[0].detail, /运行旧数据读取测试/);
});

test('阶段通过继续下一轮；全部满足结束', () => {
  assert.equal(projectTask({ verification: passedVerification, stageComplete: true, goalFit: 'PARTIAL' }).verdict, 'continue');
  assert.equal(projectTask({
    verification: passedVerification,
    acceptance: { kind: 'accepted', items: [{ itemId: 'a', status: 'satisfied', reason: 'ok', gaps: [] }] },
    goalFit: 'MET'
  }).verdict, 'complete');
});

test('验收待确认与预算耗尽：不猜结论', () => {
  assert.equal(projectTask({ acceptance: { kind: 'pending', reason: 'invalid-output', items: [] } }).verdict, 'pending');
  assert.equal(projectTask({ verification: passedVerification, budgetExhausted: true }).verdict, 'stop');
});

test('审核产出的结构化记录与验证共享同一 ID', () => {
  const plan = { id: 'p1', title: 't', description: 'd', steps: [], completion: { condition: 'x' } };
  const report = {
    status: 'completed', results: [], errors: [], nextAction: 'continue',
    verification: failedTestVerification
  };
  const review = ruleReview(report, plan);
  assert.ok(Array.isArray(review.issueRecords));
  const reviewIds = review.issueRecords.map(issueIdOf);
  const verificationIds = issuesFromVerification(failedTestVerification).map(issueIdOf);
  assert.ok(verificationIds.every(id => reviewIds.includes(id)));
});

test('验收问题来自统一的结构化输入', () => {
  const records = issuesFromAcceptance({ kind: 'pending', reason: 'model-unavailable', items: [] }, 1);
  assert.equal(records.length, 1);
  assert.equal(records[0].code, 'acceptance-pending');
});

test('进展按 issueId 聚合：同一失败换说法不算进展', () => {
  const first = mergeIssues([{ source: 'verification', code: 'tests-failed', conditionKey: 'tests:npm test', detail: '失败' }]);
  const same = mergeIssues([{ source: 'review', code: 'tests-failed', conditionKey: 'tests:npm test', detail: '另一种说法' }]);
  assert.equal(issueProgress(first, same).advanced, false);
  const advanced = issueProgress(first, []);
  assert.deepEqual(advanced.resolved, [first[0].issueId]);
  assert.equal(advanced.advanced, true);
});

test('重试：只对暂态故障，有上限且计入预算', () => {
  const start = emptyRetryState();
  const first = planRetry({ key: 'src:op', kind: 'channel_timeout', state: start });
  assert.equal(first.action, 'retry');
  assert.equal(first.nextState.spent, 1);
  const second = planRetry({ key: 'src:op', kind: 'channel_timeout', state: first.nextState });
  assert.equal(second.action, 'retry');
  const third = planRetry({ key: 'src:op', kind: 'channel_timeout', state: second.nextState });
  assert.equal(third.action, 'stop');
  assert.match(third.reason, /上限/);
});

test('重试：预算耗尽、需用户处理、不可重试分别停下', () => {
  assert.equal(planRetry({ key: 'k', kind: 'channel_stall', state: emptyRetryState(), budgetRemaining: 0 }).action, 'stop');
  assert.equal(planRetry({ key: 'k', kind: 'source_disabled', state: emptyRetryState() }).action, 'wait-user');
  assert.equal(planRetry({ key: 'k', kind: 'task_fault', state: emptyRetryState() }).action, 'stop');
  assert.equal(planRetry({ key: 'k', kind: 'source_unavailable', state: emptyRetryState() }).action, 'retry');
});
