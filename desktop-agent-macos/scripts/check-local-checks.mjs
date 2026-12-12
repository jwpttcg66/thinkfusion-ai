/**
 * 本地直接执行检查：从组合 shell 里认出测试命令，真实结果由本地运行时给。
 * Run: npm run test:local-checks
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { extractLocalChecks, hasLocalCheck } from '../out-test/shared/local-checks.js';
import { verifyExecution } from '../out-test/agent/verification.js';

const step = (tool, status, result = null, args = undefined) => ({ stepId: tool, tool, status, result, durationMs: 1, ...(args ? { args } : {}) });

test('组合命令里认出测试命令：回显、管道、cd 子目录', () => {
  assert.deepEqual(extractLocalChecks('out=$(npm test 2>&1); code=$?; echo "EXIT_CODE=$code"').map(c => c.command), ['npm test']);
  assert.deepEqual(extractLocalChecks('npm test | cat').map(c => c.command), ['npm test']);
  assert.deepEqual(extractLocalChecks('cd app && npm test -- --runInBand').map(c => c.command), ['npm test -- --runInBand']);
  assert.deepEqual(extractLocalChecks('cd app && npm test')[0].cwd, 'app');
  assert.equal(hasLocalCheck('pnpm test'), true);
  assert.equal(hasLocalCheck('echo hello'), false);
});

test('本地执行结果覆盖被外壳掩盖的失败：不能判通过', () => {
  const outcome = verifyExecution([
    step('shell.run', 'completed', { exitCode: 0, stdout: 'EXIT_CODE=0' }, { command: 'out=$(npm test 2>&1); code=$?; echo "EXIT_CODE=$code"' }),
    step('test.run', 'failed', { exitCode: 1, source: 'local-runtime', cwd: '/ws', roundId: 'r1' }, { command: 'npm test', cwd: '/ws' })
  ]);
  assert.equal(outcome.checks.tests.status, 'failed');
  assert.equal(outcome.verified, false);
});

test('本地执行通过后，修复轮的旧失败被覆盖', () => {
  const previous = {
    roundId: 'r1', createdAt: 1,
    results: [step('test.run', 'failed', { exitCode: 1 }, { command: 'npm test' })]
  };
  const outcome = verifyExecution([
    step('fs.edit', 'completed', { path: 'a.ts' }, { path: 'a.ts' }),
    step('test.run', 'completed', { exitCode: 0, source: 'local-runtime' }, { command: 'npm test' })
  ], { previousReports: [previous], currentRoundId: 'r2' });
  assert.equal(outcome.checks.tests.status, 'passed');
  assert.equal(outcome.unresolvedChecks.length, 0);
});

test('本地检查超时/信号：失败保留，不冒充通过', () => {
  const outcome = verifyExecution([
    step('test.run', 'failed', { exitCode: null, timedOut: true, source: 'local-runtime' }, { command: 'npm test' })
  ]);
  assert.equal(outcome.checks.tests.status, 'failed');
});
