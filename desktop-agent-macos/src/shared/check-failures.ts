/**
 * 跨轮未通过的检查。
 *
 * 一轮验证只看本轮步骤是对的，但「任务是否还有失败项」不能只看最后一轮：
 * 修复轮可能没有任何工具调用，也可能只跑了一条无关检查。这里用全部报告
 * 还原任务级失败集合，并按「同一验收条件」解除：
 *
 * - `code.run` 用 language + cwd + 代码指纹做条件键；
 * - `shell.run` / `test.run` 用 tool + cwd + 命令做条件键；
 * - 只有同一条件的新成功结果才会删掉旧失败；
 * - 别的检查通过、空轮、换一条脚本，都不会解除。
 *
 * 文本只取真实 stderr/stdout 或 step.error；原始输出只有 `AssertionError`
 * 时就显示 `AssertionError`，不补造期望值/实际值。
 */

import type { ExecutionReport, StepResult } from './contracts';
import { stepEvidenceKinds, type EvidenceKind } from './verification-evidence';

export interface UnresolvedCheckFailure {
  kind: EvidenceKind;
  /** 稳定条件键；同一条件重跑成功才能清除。 */
  key: string;
  tool: string;
  command?: string;
  exitCode?: number;
  /** 真实错误行；没有就从 stdout/step.error 取，不生成期望值。 */
  detail: string;
  /** 首次失败所在轮次。 */
  roundId: string;
  stepId: string;
  /** 最近一次失败所在轮次；用于判断「本轮有没有复验」。 */
  lastFailedRoundId: string;
  firstSeenAt: number;
}

const CODE_PATH = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|java|kt|rs|rb|php|cs|swift|c|cc|cpp|h|hpp)$/i;

interface StepResultData {
  exitCode?: unknown;
  stdout?: unknown;
  stderr?: unknown;
  timedOut?: unknown;
  counts?: { errors?: unknown };
  workspaceChangedPaths?: unknown;
}

function resultOf(step: StepResult): StepResultData | null {
  return step.result && typeof step.result === 'object' ? step.result as StepResultData : null;
}

function exitCodeOf(step: StepResult): number | undefined {
  const result = resultOf(step);
  return typeof result?.exitCode === 'number' ? result.exitCode : undefined;
}

/** 这一步真正是 passed / failed；不是证据的 completed 步骤返回 null。 */
export function checkOutcomeOf(step: StepResult): 'passed' | 'failed' | null {
  const result = resultOf(step);
  if (step.status === 'failed') return 'failed';
  if (step.status !== 'completed') return null;
  if (result?.timedOut === true) return 'failed';
  const exitCode = exitCodeOf(step);
  if (typeof exitCode === 'number') return exitCode === 0 ? 'passed' : 'failed';
  if (step.tool === 'code.diagnostics') {
    const errors = typeof result?.counts?.errors === 'number' ? result.counts.errors : 0;
    return errors === 0 ? 'passed' : 'failed';
  }
  return null;
}

/** 一段代码/命令的稳定指纹；只用于「同一条件」匹配，不做安全用途。 */
function fingerprint(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${hash.toString(16)}-${value.length.toString(16)}`;
}

function textArg(args: Record<string, unknown> | undefined, key: string): string {
  const value = args?.[key];
  return typeof value === 'string' ? value.trim() : '';
}

/** 同一验收条件的键；没有可核对的条件键时返回 null（不硬造）。 */
export function checkConditionKey(step: Pick<StepResult, 'tool' | 'args'>): string | null {
  const args = step.args ?? {};
  if (step.tool === 'code.run') {
    const language = textArg(args, 'language');
    const code = textArg(args, 'code');
    if (!language || !code) return null;
    return `code.run:${language}:${textArg(args, 'cwd') || '.'}:${fingerprint(code)}`;
  }
  if (step.tool === 'shell.run' || step.tool === 'test.run') {
    const command = textArg(args, 'command');
    if (!command) return null;
    // 同一条命令换个工具跑（test.run ↔ shell.run）仍是同一个验收条件。
    return `command:${textArg(args, 'cwd') || '.'}:${command}`;
  }
  if (step.tool === 'code.diagnostics') {
    const single = textArg(args, 'path');
    const many = Array.isArray(args.paths)
      ? args.paths.filter((item): item is string => typeof item === 'string').sort().join(',')
      : '';
    const target = single || many;
    return target ? `code.diagnostics:${target}` : null;
  }
  return null;
}

function firstMeaningful(value: unknown): string {
  if (typeof value !== 'string') return '';
  const lines = value.split('\n').map(line => line.trim()).filter(Boolean);
  return lines[lines.length - 1] ?? '';
}

/** 真实错误行：优先 stderr 最后一行，其次 stdout 最后一行，最后 step.error。 */
export function checkFailureDetail(step: StepResult): string {
  const result = resultOf(step);
  return firstMeaningful(result?.stderr) || firstMeaningful(result?.stdout) || step.error?.trim() || '没有输出';
}

/** 这一步是否属于「运行类证据」，并且执行期间改过源码（不能充当运行断言）。 */
function observationOnly(step: StepResult): boolean {
  const paths = resultOf(step)?.workspaceChangedPaths;
  return Array.isArray(paths) && paths.some(path => typeof path === 'string' && CODE_PATH.test(path));
}

function evidenceKindOf(step: StepResult): EvidenceKind | null {
  const kinds = stepEvidenceKinds({ tool: step.tool, args: step.args });
  return kinds[0] ?? null;
}

function commandOf(step: StepResult): string | undefined {
  const args = step.args ?? {};
  if (step.tool === 'code.run') {
    const language = textArg(args, 'language');
    return language ? `${language} · ${textArg(args, 'cwd') || '运行目录'}` : undefined;
  }
  const command = textArg(args, 'command');
  return command || undefined;
}

function roundOrder(report: ExecutionReport): number {
  return report.createdAt;
}

/**
 * 从全部报告 + 本轮结果还原任务级未通过检查。
 *
 * @param previousReports 本轮之前已落库的报告（按时间顺序）
 * @param currentResults 本轮真实步骤；传 undefined 时不追加本轮
 * @param currentRoundId 本轮 roundId；用于标注「本轮未复验」
 */
export function unresolvedCheckFailures(
  previousReports: readonly ExecutionReport[],
  currentResults?: readonly StepResult[],
  currentRoundId?: string
): UnresolvedCheckFailure[] {
  const unresolved = new Map<string, UnresolvedCheckFailure>();
  // 同类检查在更晚一轮通过，就覆盖更早的失败：修复轮很少原样重复上一条命令
  // （可能换 shell 包装、加自检），只按命令键匹配会把已经通过的测试永远留成缺口
  // （真机 2026-12-09 审核试点：修复轮测试已通过，旧 test.run 失败仍阻断）。
  const failedAt = new Map<string, number>();
  let order = 0;
  const apply = (step: StepResult, roundId: string, at: number): void => {
    const kind = evidenceKindOf(step);
    if (!kind) return;
    if (kind === 'run' && observationOnly(step)) return;
    order += 1;
    const key = checkConditionKey(step);
    if (!key) return;
    const outcome = checkOutcomeOf(step);
    if (outcome === 'passed') {
      unresolved.delete(key);
      for (const [failedKey, failedOrder] of failedAt) {
        const failure = unresolved.get(failedKey);
        if (failure && failure.kind === kind && failedOrder < order) {
          unresolved.delete(failedKey);
          failedAt.delete(failedKey);
        }
      }
      return;
    }
    if (outcome !== 'failed') return;
    const existing = unresolved.get(key);
    failedAt.set(key, order);
    const detail = checkFailureDetail(step);
    const exitCode = exitCodeOf(step);
    const command = commandOf(step);
    unresolved.set(key, {
      kind,
      key,
      tool: step.tool,
      ...(command ? { command } : {}),
      ...(exitCode === undefined ? {} : { exitCode }),
      detail,
      roundId: existing?.roundId ?? roundId,
      stepId: existing?.stepId ?? step.stepId,
      lastFailedRoundId: roundId,
      firstSeenAt: existing?.firstSeenAt ?? at
    });
  };

  const ordered = [...previousReports].sort((left, right) => roundOrder(left) - roundOrder(right));
  for (const report of ordered) {
    for (const step of report.results ?? []) apply(step, report.roundId, report.createdAt);
  }
  if (currentResults) {
    const at = Date.now();
    const roundId = currentRoundId ?? 'current';
    for (const step of currentResults) apply(step, roundId, at);
  }
  return [...unresolved.values()].sort((left, right) => left.firstSeenAt - right.firstSeenAt);
}

const KIND_LABEL: Record<EvidenceKind, string> = {
  compile: '编译',
  run: '运行',
  tests: '测试',
  diagnostics: '诊断'
};

function shortCommand(command: string | undefined): string {
  if (!command) return '';
  const oneLine = command.replace(/\s+/g, ' ').trim();
  return oneLine.length > 80 ? `${oneLine.slice(0, 77)}…` : oneLine;
}

/**
 * 一条未通过检查的可读事实；包含真实错误和来源，不补造期望值/实际值。
 */
export function checkFailureBusinessReason(failure: UnresolvedCheckFailure): string {
  const label = KIND_LABEL[failure.kind];
  const command = shortCommand(failure.command);
  const source = `来源 ${failure.lastFailedRoundId}/${failure.stepId}`;
  const exit = failure.exitCode === undefined ? '' : `，退出码 ${String(failure.exitCode)}`;
  return `${label}未通过（${failure.tool}${command ? ` ${command}` : ''}${exit}）：${failure.detail}（${source}）`;
}
