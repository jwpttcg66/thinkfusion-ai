/**
 * 阶段性全量测试失败。
 *
 * 长任务的目标可能明确要求「全量测试失败数逐步下降，最后一组降到 0」。
 * 在这种任务里，中间组的全量测试失败是计划内的事实，不是本轮实现缺陷；
 * 本轮模块的定向测试仍然必须通过。这里只识别这种可核对的组合，不按
 * 模型名、来源或任务标题做特判。
 */

import type { ExecutionReport, StepResult } from './contracts';

export interface StagedVerification {
  staged: true;
  /** 全量测试当前失败数；读不到时为 null，不补 0。 */
  failedCount: number | null;
  /** 本轮通过的定向测试命令。 */
  targetedCommands: string[];
  /** 本轮失败的全量测试命令。 */
  failedCommands: string[];
  reason: string;
}

const FULL_TEST_COMMAND =
  /(?:^|[\s;&|])(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+test(?:\s|$)|(?:^|[\s;&|])go\s+test\s+\.\/\.\.\.|(?:^|[\s;&|])cargo\s+test(?:\s|$)|(?:^|[\s;&|])pytest(?:\s|$)|(?:^|[\s;&|])(?:jest|vitest|mocha)(?:\s|$)/i;
const TEST_COMMAND =
  /(?:node\s+--test|npm(?:\s+run)?\s+test|pnpm(?:\s+run)?\s+test|yarn(?:\s+run)?\s+test|bun(?:\s+run)?\s+test|pytest|go\s+test|cargo\s+test|jest|vitest|mocha|phpunit|rspec)/i;
const TARGETED_TEST_COMMAND =
  /(?:node\s+--test|pytest|jest|vitest|mocha|phpunit|rspec)[^;&|\n]*(?:test|spec)[^;&|\n]*/i;
const STAGED_GOAL =
  /(?:全量|完整)[^。；\n]*(?:测试|npm\s+test)[^。；\n]*(?:失败|失败数)[^。；\n]*(?:下降|降低|减少|逐步|最后一组)|中间[^。；\n]*(?:可能|会|仍可能)[^。；\n]*失败[^。；\n]*(?:后续|尚未实现|最后一组)|最后一组[^。；\n]*(?:降到\s*0|通过|退出\s*0)/i;

function commandOf(step: StepResult): string {
  const args = step.args && typeof step.args === 'object' ? step.args as Record<string, unknown> : null;
  return typeof args?.command === 'string' ? args.command.trim() : '';
}

function exitCodeOf(step: StepResult): number | null {
  const result = step.result && typeof step.result === 'object'
    ? step.result as Record<string, unknown>
    : null;
  return typeof result?.exitCode === 'number' ? result.exitCode : null;
}

function failedCountOf(step: StepResult): number | null {
  const result = step.result && typeof step.result === 'object'
    ? step.result as Record<string, unknown>
    : null;
  const text = [result?.stdout, result?.stderr]
    .filter((value): value is string => typeof value === 'string')
    .join('\n');
  for (const pattern of [
    /(?:^|\n)\s*(?:ℹ|#)\s*fail\s+(\d+)\b/i,
    /(?:^|\n)\s*(\d+)\s+failing\b/i,
    /(?:^|\n)\s*failed\s+(\d+)\b/i
  ]) {
    const match = pattern.exec(text);
    if (match) {
      const value = Number(match[1]);
      if (Number.isInteger(value) && value >= 0) return value;
    }
  }
  return null;
}

function isFullTest(candidate: string): boolean {
  return TEST_COMMAND.test(candidate) && FULL_TEST_COMMAND.test(candidate);
}

function isTargetedTest(candidate: string): boolean {
  return TEST_COMMAND.test(candidate) && !isFullTest(candidate) && TARGETED_TEST_COMMAND.test(candidate);
}

export function expectsStagedFullTest(goalText: string): boolean {
  return STAGED_GOAL.test(goalText);
}

/**
 * 只在本轮满足以下全部条件时认定「阶段待续」：
 * - 目标文本明确允许中间全量测试失败；
 * - 报告是 partial（不是终态 completed/failed）；
 * - 本轮有失败的全量测试，且没有失败的定向测试；
 * - 本轮至少有一条通过的定向测试。
 */
export function stagedVerificationOf(
  report: ExecutionReport,
  goalText: string
): StagedVerification | null {
  if (!expectsStagedFullTest(goalText)) return null;
  if (report.status !== 'partial') return null;
  const steps = report.results ?? [];
  const failedFull = steps.filter(step =>
    step.status === 'failed' && isFullTest(commandOf(step))
  );
  const failedChecks = report.verification?.checks?.tests;
  const checkCommand = failedChecks?.command ?? '';
  const fullFailedByCheck = failedChecks?.status === 'failed' && isFullTest(checkCommand);
  if (failedFull.length === 0 && !fullFailedByCheck) return null;
  const targetedPassed = steps.filter(step =>
    step.status === 'completed'
    && exitCodeOf(step) === 0
    && isTargetedTest(commandOf(step))
  );
  if (targetedPassed.length === 0) return null;
  const targetedFailed = steps.filter(step =>
    step.status === 'failed' && isTargetedTest(commandOf(step))
  );
  if (targetedFailed.length > 0) return null;
  const failureSource = failedFull.at(-1);
  const failedCount = failureSource ? failedCountOf(failureSource) : null;
  const failedCommands = [...new Set([
    ...failedFull.map(commandOf),
    ...(fullFailedByCheck ? [checkCommand] : [])
  ].filter(Boolean))];
  const targetedCommands = [...new Set(targetedPassed.map(commandOf).filter(Boolean))];
  return {
    staged: true,
    failedCount,
    targetedCommands,
    failedCommands,
    reason:
      `全量测试仍有${failedCount === null ? '' : ` ${String(failedCount)} 个`}失败，` +
      '按目标约定属于阶段待续；本轮定向测试已通过'
  };
}

/** 某个失败步骤是否就是本轮被认定为阶段待续的全量测试。 */
export function isStagedFailureStep(
  step: StepResult,
  staged: StagedVerification | null | undefined
): boolean {
  if (!staged) return false;
  const command = commandOf(step);
  return Boolean(command) && staged.failedCommands.includes(command);
}
