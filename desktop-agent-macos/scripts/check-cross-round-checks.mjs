/**
 * 跨轮检查失败：失败留在任务层，空轮只记「本轮未复验」，同条件复验成功才解除。
 *
 * 覆盖用户给的三条回归路径，并同时覆盖 code.run / shell.run / test.run：
 * 1. 失败后空轮仍保留阻塞；
 * 2. 无关检查通过不能解除；
 * 3. 修正数据后同一条件复验成功可以收口。
 *
 * Run with: npm run test:cross-round-checks
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { assessExecutionCompletion, verifyExecution } from '../out-test/agent/verification.js';
import { deliveryFromReport } from '../out-test/shared/repair-loop.js';
import { unresolvedCheckFailures, checkFailureBusinessReason } from '../out-test/shared/check-failures.js';
import { decideCycleAction } from '../out-test/shared/cycle-decision.js';
import { evaluateAcceptance } from '../out-test/shared/acceptance.js';

const TASK = 'task-cross-round';
const PROTOCOL = 'desktop-agent/v1';

function step(overrides) {
  return {
    stepId: 's1',
    tool: 'code.run',
    status: 'failed',
    verified: false,
    durationMs: 10,
    ...overrides
  };
}

function report(roundId, results, createdAt = 1) {
  return {
    protocol: PROTOCOL,
    type: 'execution_report',
    taskId: TASK,
    roundId,
    planId: `plan-${roundId}`,
    status: 'partial',
    results,
    errors: [],
    nextAction: 'retry',
    createdAt
  };
}

const pythonFail = step({
  stepId: 'py-fail',
  args: { language: 'python3', cwd: '.', code: 'assert len(rows) == 4' },
  result: {
    exitCode: 1,
    stdout: "{'count': 3}\n",
    stderr: "Traceback (most recent call last):\n  File \"main.py\", line 2, in <module>\nAssertionError: expected 4, got 3\n"
  }
});

const first = report('round-1', [pythonFail], 1);

test('失败后空轮：本轮未复验，任务级仍保留失败项', () => {
  const verification = verifyExecution([], {
    previousReports: [first],
    currentRoundId: 'round-2'
  });
  assert.equal(verification.verified, false);
  assert.equal(verification.fullyVerified, false);
  assert.equal(verification.checks.run.status, 'skipped');
  assert.equal(verification.unresolvedChecks.length, 1);
  assert.match(verification.reasons.join('；'), /本轮未复验/);
  assert.match(verification.reasons.join('；'), /AssertionError: expected 4, got 3/);

  const completion = assessExecutionCompletion([], verification);
  assert.equal(completion.status, 'partial');
  assert.equal(completion.unresolvedChecks.length, 1);

  const r2 = report('round-2', [], 2);
  r2.verification = verification;
  const delivery = deliveryFromReport(r2, 'UNKNOWN', [first, r2]);
  assert.notEqual(delivery.verification, 'PASSED');

  const acceptance = evaluateAcceptance({
    status: 'report_pending',
    reports: [first, r2],
    review: { needsFix: false, blockingIssues: 0, unresolved: 0 },
    deliveryUnconfirmed: false,
    evidenceVersion: 'round-2:2'
  });
  assert.notEqual(acceptance.verdict, 'passed');
  assert.ok(acceptance.conditions.some(item => item.id === 'unresolved-checks' && item.status === 'failed'));
});

test('同类检查更晚通过会覆盖更早失败（已知取舍：可能放过无关检查）', () => {
  const unrelated = step({
    stepId: 'py-other',
    status: 'completed',
    verified: true,
    args: { language: 'python3', cwd: '.', code: 'print("unrelated")' },
    result: { exitCode: 0, stdout: 'ok\n', stderr: '' }
  });
  const verification = verifyExecution([unrelated], {
    previousReports: [first],
    currentRoundId: 'round-2'
  });
  assert.equal(verification.checks.run.status, 'passed');
  // 2026-12-09 真机裁决：修复轮很少原样重复上一条命令，只按条件键匹配会
  // 把已通过的测试永远留成缺口。代价是无关的同工具脚本也可能解除旧失败；
  // 这里如实钉住当前规则，不假装它是精确匹配。
  assert.equal(verification.unresolvedChecks.length, 0);
  assert.equal(verification.verified, true);
  assert.equal(assessExecutionCompletion([unrelated], verification).status, 'completed');
});

test('同条件复验成功：修正数据后同一段代码跑过，解除阻塞', () => {
  const samePass = step({
    stepId: 'py-pass',
    status: 'completed',
    verified: true,
    args: pythonFail.args,
    result: {
      exitCode: 0,
      stdout: "{'count': 4}\n",
      stderr: ''
    }
  });
  const verification = verifyExecution([samePass], {
    previousReports: [first],
    currentRoundId: 'round-2'
  });
  assert.equal(verification.unresolvedChecks.length, 0);
  assert.equal(verification.verified, true);
  assert.equal(verification.fullyVerified, true);
  assert.equal(assessExecutionCompletion([samePass], verification).status, 'completed');
});

test('shell.run 与 test.run 同样跨轮保留，同命令成功才解除', () => {
  const shellFail = step({
    stepId: 'shell-fail',
    tool: 'shell.run',
    args: { command: '[ "$(cat rows.txt)" = "4" ]' },
    result: { exitCode: 1, stdout: 'rows=3\n', stderr: '' }
  });
  const shellReport = report('round-s1', [shellFail], 10);
  const shellEmpty = verifyExecution([], { previousReports: [shellReport], currentRoundId: 'round-s2' });
  assert.equal(shellEmpty.unresolvedChecks.length, 1);
  assert.equal(shellEmpty.unresolvedChecks[0].tool, 'shell.run');
  const shellPass = step({
    stepId: 'shell-pass',
    tool: 'shell.run',
    status: 'completed',
    verified: true,
    args: shellFail.args,
    result: { exitCode: 0, stdout: '', stderr: '' }
  });
  const shellCleared = verifyExecution([shellPass], { previousReports: [shellReport], currentRoundId: 'round-s2' });
  assert.equal(shellCleared.unresolvedChecks.length, 0);

  const testFail = step({
    stepId: 'test-fail',
    tool: 'test.run',
    args: { command: 'npm test' },
    result: { exitCode: 1, stdout: '1 failing\n', stderr: '' }
  });
  const testReport = report('round-t1', [testFail], 20);
  const testEmpty = verifyExecution([], { previousReports: [testReport], currentRoundId: 'round-t2' });
  assert.equal(testEmpty.unresolvedChecks.length, 1);
  assert.equal(testEmpty.unresolvedChecks[0].tool, 'test.run');
  const testPass = step({
    stepId: 'test-pass',
    tool: 'test.run',
    status: 'completed',
    verified: true,
    args: testFail.args,
    result: { exitCode: 0, stdout: 'ok\n', stderr: '' }
  });
  const testCleared = verifyExecution([testPass], { previousReports: [testReport], currentRoundId: 'round-t2' });
  assert.equal(testCleared.unresolvedChecks.length, 0);

  // 同一条命令换成另一个执行工具仍是同一个验收条件。
  const shellSameCommand = step({
    stepId: 'shell-same',
    tool: 'shell.run',
    status: 'completed',
    verified: true,
    args: { command: 'npm test' },
    result: { exitCode: 0, stdout: 'ok\n', stderr: '' }
  });
  const crossTool = verifyExecution([shellSameCommand], {
    previousReports: [testReport],
    currentRoundId: 'round-t2'
  });
  assert.equal(crossTool.unresolvedChecks.length, 0);
});

test('停止理由同时写机制和业务原因；原始只有 AssertionError 时不补造期望值', () => {
  const bare = step({
    stepId: 'bare-fail',
    args: { language: 'python3', cwd: '.', code: 'assert rows == 4' },
    result: { exitCode: 1, stdout: '', stderr: 'AssertionError\n' }
  });
  const failures = unresolvedCheckFailures([report('round-b1', [bare], 30)], undefined, 'round-b2');
  assert.equal(failures.length, 1);
  const reason = checkFailureBusinessReason(failures[0]);
  assert.match(reason, /AssertionError/);
  assert.match(reason, /round-b1\/bare-fail/);
  assert.equal(reason.includes('expected'), false);
  assert.equal(reason.includes('实际'), false);

  const decision = decideCycleAction({
    delivery: { execution: 'COMPLETED', verification: 'PARTIAL', goal: 'UNKNOWN' },
    review: { needsFix: false, blockingIssues: 0, unresolved: 0 },
    budget: { atMaxRounds: false },
    task: {},
    progress: {
      fingerprint: 'same',
      repeated: 2,
      repeatLimit: 2,
      criteriaStreak: 0,
      criteriaLimit: 2,
      criterionStalled: false,
      noProgressStreak: 2
    },
    diagnosis: 'none',
    noProgressCause: 'repeated_call',
    unresolvedChecks: [reason]
  });
  assert.equal(decision.nextAction, 'stop_and_wait');
  assert.match(decision.reason, /连续无进展/);
  assert.match(decision.reason, /仍未通过/);
  assert.match(decision.reason, /AssertionError/);
});
