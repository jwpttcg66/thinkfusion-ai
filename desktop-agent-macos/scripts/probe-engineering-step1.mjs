/**
 * 步骤 1：编程 Agent 验收链最小复现探针。
 *
 * 只记录「今天代码会读出什么」，不做断言；步骤 2～6 迁移消费方后，
 * 再以此为对照检查行为是否按计划改变。
 *
 * Run with: npm run build:test && node scripts/probe-engineering-step1.mjs
 */
import {
  maskedExitCode,
  requestedEvidenceKinds,
  shellEvidenceKinds
} from '../out-test/shared/verification-evidence.js';
import { verifyExecution } from '../out-test/agent/verification.js';
import { ruleReview } from '../out-test/main/engineering/review.js';
import { commandOutcomes, evidenceFacts } from '../out-test/shared/repair-loop.js';

const step = (tool, status, result, args) => ({
  stepId: `${tool}-1`,
  tool,
  status,
  result,
  args,
  durationMs: 1
});

const samples = [];

// 1 · 只打印测试名：命令里出现 npm test，但没跑测试。
{
  const command = 'echo npm test';
  const outcome = verifyExecution([step('shell.run', 'completed', { exitCode: 0, stdout: 'npm test' }, { command })]);
  samples.push({
    id: 'print-only',
    input: { tool: 'shell.run', command, exitCode: 0, stdout: 'npm test' },
    today: {
      evidenceKinds: shellEvidenceKinds(command),
      checks: outcome.checks,
      verified: outcome.verified
    },
    expected: '没有测试证据：只是打印，模型应看到 tests 未提供'
  });
}

// 2 · 条件跳过：`true || npm test` 永远不会执行测试。
{
  const command = 'true || npm test';
  const outcome = verifyExecution([step('shell.run', 'completed', { exitCode: 0 }, { command })]);
  samples.push({
    id: 'short-circuit-skip',
    input: { tool: 'shell.run', command, exitCode: 0 },
    today: {
      evidenceKinds: shellEvidenceKinds(command),
      checks: outcome.checks,
      verified: outcome.verified
    },
    expected: '没有测试证据：短路后测试未执行'
  });
}

// 3 · 管道吞失败：npm test 失败，但外壳退出码是 tee 的 0。
{
  const command = 'npm test | tee test.log';
  const stdout = '1 test failed\n';
  const outcome = verifyExecution([step('shell.run', 'completed', { exitCode: 0, stdout }, { command })]);
  samples.push({
    id: 'pipe-masked-failure',
    input: { tool: 'shell.run', command, exitCode: 0, stdout },
    today: {
      maskedExitCode: maskedExitCode(command, stdout, ''),
      checks: outcome.checks,
      verified: outcome.verified
    },
    expected: '不按外壳 0 判通过；真实子命令失败可读时判失败，读不到时要求补证'
  });
}

// 4 · 测试通过但缺用户点名的业务覆盖检查。
{
  const prompt = '改完迁移逻辑后跑测试，并确认旧版本数据仍能读取';
  const outcome = verifyExecution([step('test.run', 'completed', { exitCode: 0 }, { command: 'npm test' })]);
  samples.push({
    id: 'tests-pass-missing-coverage',
    input: { prompt, tool: 'test.run', command: 'npm test', exitCode: 0 },
    today: {
      requestedEvidenceKinds: requestedEvidenceKinds(prompt),
      checks: outcome.checks,
      verified: outcome.verified,
      fullyVerified: outcome.fullyVerified
    },
    expected: '模型验收应指出「旧版本数据可读」这一业务项缺证据，应用只允许补对应验证'
  });
}

// 5 · 同一失败同时出现在验证与审核。
{
  const command = 'npm test';
  const results = [
    step('fs.edit', 'completed', { path: 'src/a.ts' }, { path: 'src/a.ts' }),
    step('test.run', 'failed', { exitCode: 1, stdout: '1 test failed\n' }, { command })
  ];
  const outcome = verifyExecution(results);
  const plan = { id: 'p1', title: '修 bug', description: '改 a.ts', steps: [{ id: '1', tool: 'test.run', args: { command } }], completion: { condition: 'npm test 通过' } };
  const report = {
    status: 'completed',
    results,
    errors: [],
    nextAction: 'continue',
    verification: outcome
  };
  const review = ruleReview(report, plan);
  samples.push({
    id: 'same-failure-verification-and-review',
    input: { command, exitCode: 1 },
    today: {
      verificationReasons: outcome.reasons,
      reviewIssues: review.issues,
      repairFacts: evidenceFacts(report),
      commandOutcomes: commandOutcomes(report)
    },
    expected: '同一失败只有一个问题 ID、一次修复派发'
  });
}

console.log(JSON.stringify(samples, null, 2));
