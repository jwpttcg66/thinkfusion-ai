/**
 * 执行事实：一次工具调用「到底发生了什么」的结构化记录。
 *
 * 与 `engineering-evidence.ts` 的分工：
 * - 证据账本（EvidenceRef）只回答「读到过 / 跑过 / 改过」，用于界面与评审的事实摘要；
 * - 执行事实（ExecutionFact）回答「谁在哪个目录、用哪个程序、以什么参数运行，
 *   退出码属于哪个进程或作业，结果是已执行 / 未执行 / 被拒绝 / 取消 / 超时 / 未知」。
 *
 * 消费者（验证、目标契约、审核、修复循环、轮次决策）应读这份记录，而不是从命令
 * 文本或日志再推断一次。旧报告没有这个字段时，`factsFromReport()` 按缺失字段推导，
 * 推导不出的保持 undefined，并标 `legacy: true`，由 `factVerifiability()` 判断能否
 * 进入当前验收。
 */

import type { ExecutionReport, StepResult } from './contracts';

export const EXECUTION_FACT_VERSION = 1 as const;

/**
 * 执行状态。与计划书一致：
 * - executed：真的执行了（退出码可能已知、也可能未知）；
 * - not-executed：没有执行（skipped / 未派发）；
 * - rejected：授权或策略拒绝，进程没有启动；
 * - cancelled：用户或系统取消；
 * - timed-out：超时被终止；
 * - unknown：有调用记录，但无法证明执行到哪一步。
 */
export type ExecutionOutcome =
  | 'executed'
  | 'not-executed'
  | 'rejected'
  | 'cancelled'
  | 'timed-out'
  | 'unknown';

/** 输出引用：只存大小 / 截断标记，不重复存正文。 */
export interface ExecutionOutputRef {
  chars?: number;
  truncated?: boolean;
  /** 报告、日志或产物里的引用路径。 */
  ref?: string;
}

/** 检查范围：退出事实之外的「覆盖结论」，与 exitCode 分开写入。 */
export interface ExecutionCheckScope {
  kind: 'full' | 'targeted' | 'unknown';
  suite?: string;
  detail?: string;
}

/**
 * 这步实际证明了哪类检查。由工具返回的结构化登记写入，不从命令文本推断；
 * 旧报告没有这个字段时保持缺失，由消费者按各自兼容口径处理。
 */
export type ExecutionEvidenceKind = 'compile' | 'tests' | 'run' | 'diagnostics';

/**
 * 一次工具调用内部真实启动的进程。诊断这类工具会依次跑多个检查器，
 * 每个检查器的程序、参数、退出码与超时状态必须分别可核对。
 */
export interface ExecutionRun {
  program: string;
  argv?: string[];
  exitCode?: number | null;
  timedOut?: boolean;
}

/** 退出码属于哪一个进程 / 外壳 / 后台作业。 */
export interface ExecutionExitOwner {
  kind: 'process' | 'shell' | 'job';
  id?: string;
  detail?: string;
}

export interface ExecutionFact {
  version: typeof EXECUTION_FACT_VERSION;
  /** 稳定身份：优先 callId（应用签发的动作身份），旧报告退回 stepId。 */
  factId: string;
  taskId?: string;
  roundId?: string;
  stepId: string;
  callId?: string;
  tool: string;
  /** 实际程序与参数（无 shell 的 argv 路径才有）。 */
  program?: string;
  argv?: string[];
  /** 实际执行的命令文本（shell 路径）。 */
  command?: string;
  cwd?: string;
  /** 工作区版本（提交 + 脏改动指纹）；未知时保持缺失。 */
  workspaceVersion?: string;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  outcome: ExecutionOutcome;
  /** 数值退出码；null 表示执行过但没有可用退出码（后台 / 超时 / 未知）。 */
  exitCode?: number | null;
  signal?: string | null;
  exitOf?: ExecutionExitOwner;
  stdout?: ExecutionOutputRef;
  stderr?: ExecutionOutputRef;
  artifacts?: string[];
  checkScope?: ExecutionCheckScope;
  evidenceKind?: ExecutionEvidenceKind;
  runs?: ExecutionRun[];
  reportRef?: string;
  /** 由旧报告推导：缺失字段保持缺失，不补默认值。 */
  legacy?: boolean;
  /** 同一身份出现互相矛盾的已结算结果时记录冲突，不覆盖第一次结算。 */
  conflicts?: string[];
}

export interface FactContext {
  taskId?: string;
  roundId?: string;
  reportRef?: string;
  workspaceVersion?: string;
  at?: number;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function outputRef(value: unknown, truncated: unknown): ExecutionOutputRef | undefined {
  if (typeof value !== 'string') return undefined;
  return {
    chars: value.length,
    ...(truncated === true ? { truncated: true } : {})
  };
}

function exitOwnerOf(tool: string, command: string | undefined, program: string | undefined, result: Record<string, unknown> | null): ExecutionExitOwner | undefined {
  const jobId = str(result?.jobId) ?? str(record(result?.job)?.id);
  if (jobId) return { kind: 'job', id: jobId };
  if (result?.background === true) return { kind: 'job' };
  if (tool === 'shell.run' || tool === 'agent.exec') {
    return command ? { kind: 'shell', detail: command.slice(0, 200) } : { kind: 'shell' };
  }
  if (program || result?.argv !== undefined) return { kind: 'process', ...(program ? { detail: program } : {}) };
  if (tool === 'test.run' || tool === 'code.run') return { kind: 'process' };
  return undefined;
}

function checkScopeOf(tool: string, result: Record<string, unknown> | null): ExecutionCheckScope | undefined {
  const scope = record(result?.checkScope);
  const kind = scope?.kind;
  if (kind === 'full' || kind === 'targeted') {
    return {
      kind,
      ...(str(scope?.suite) ? { suite: str(scope?.suite) } : {}),
      ...(str(scope?.detail) ? { detail: str(scope?.detail) } : {})
    };
  }
  // 检查类工具执行过，但工具没有声明覆盖范围：结论是未知，不是全量。
  if (tool === 'test.run' || tool === 'shell.run' || tool === 'code.run' || tool === 'code.diagnostics') {
    return { kind: 'unknown' };
  }
  return undefined;
}

function evidenceKindOf(result: Record<string, unknown> | null): ExecutionEvidenceKind | undefined {
  const kind = result?.evidenceKind;
  return kind === 'compile' || kind === 'tests' || kind === 'run' || kind === 'diagnostics'
    ? kind
    : undefined;
}

function runsOf(result: Record<string, unknown> | null): ExecutionRun[] | undefined {
  if (!Array.isArray(result?.runs)) return undefined;
  const runs: ExecutionRun[] = [];
  for (const item of result.runs) {
    const entry = record(item);
    const program = str(entry?.program);
    if (!entry || !program) continue;
    runs.push({
      program,
      ...(Array.isArray(entry.argv)
        ? { argv: entry.argv.filter((value): value is string => typeof value === 'string') }
        : {}),
      ...(typeof entry.exitCode === 'number' || entry.exitCode === null ? { exitCode: entry.exitCode } : {}),
      ...(entry.timedOut === true ? { timedOut: true } : {})
    });
  }
  return runs.length > 0 ? runs : undefined;
}

function outcomeOfStep(step: StepResult, result: Record<string, unknown> | null): ExecutionOutcome {
  if (step.status === 'skipped') return 'not-executed';
  if (result?.timedOut === true) return 'timed-out';
  if (result?.cancelled === true || result?.aborted === true) return 'cancelled';
  if (result?.rejected === true) return 'rejected';
  if (step.status === 'completed') return 'executed';
  const exit = result?.exitCode;
  if (typeof exit === 'number' || exit === null) return 'executed';
  return 'unknown';
}

/** 从执行报告的一步生成事实。 */
export function factFromStep(step: StepResult, context: FactContext = {}): ExecutionFact {
  const args = record(step.args);
  const result = record(step.result);
  const argv = Array.isArray(result?.argv)
    ? result.argv.filter((item): item is string => typeof item === 'string')
    : Array.isArray(args?.argv)
      ? args.argv.filter((item): item is string => typeof item === 'string')
      : undefined;
  const program = str(result?.program) ?? str(args?.program) ?? argv?.[0];
  const command = str(result?.command) ?? str(args?.command);
  const exitCode = typeof result?.exitCode === 'number'
    ? result.exitCode
    : result?.exitCode === null ? null : undefined;
  const durationMs = num(step.durationMs);
  const endedAt = num(result?.endedAt) ?? context.at;
  const startedAt = num(result?.startedAt) ?? (endedAt !== undefined && durationMs !== undefined ? endedAt - durationMs : undefined);
  return {
    version: EXECUTION_FACT_VERSION,
    factId: step.stepId,
    ...(context.taskId ? { taskId: context.taskId } : {}),
    ...(context.roundId ? { roundId: context.roundId } : {}),
    stepId: step.stepId,
    tool: step.tool,
    ...(program ? { program } : {}),
    ...(argv ? { argv } : {}),
    ...(command ? { command } : {}),
    ...(str(result?.cwd) ?? str(args?.cwd) ?? str(args?.workdir)
      ? { cwd: str(result?.cwd) ?? str(args?.cwd) ?? str(args?.workdir) }
      : {}),
    ...(context.workspaceVersion ? { workspaceVersion: context.workspaceVersion } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    outcome: outcomeOfStep(step, result),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(typeof result?.signal === 'string' || result?.signal === null ? { signal: result.signal as string | null } : {}),
    ...(exitOwnerOf(step.tool, command, program, result) ? { exitOf: exitOwnerOf(step.tool, command, program, result) } : {}),
    ...(outputRef(result?.stdout, result?.truncated) ? { stdout: outputRef(result?.stdout, result?.truncated) } : {}),
    ...(outputRef(result?.stderr, result?.truncated) ? { stderr: outputRef(result?.stderr, result?.truncated) } : {}),
    ...(Array.isArray(result?.workspaceChangedPaths)
      ? { artifacts: result.workspaceChangedPaths.filter((item): item is string => typeof item === 'string') }
      : {}),
    ...(checkScopeOf(step.tool, result) ? { checkScope: checkScopeOf(step.tool, result) } : {}),
    ...(evidenceKindOf(result) ? { evidenceKind: evidenceKindOf(result) } : {}),
    ...(runsOf(result) ? { runs: runsOf(result) } : {}),
    ...(context.reportRef ? { reportRef: context.reportRef } : {})
  };
}

/** 从网关的调用结果生成事实（保留 rejected / cancelled 状态）。 */
export function factFromCall(
  call: {
    callId: string;
    tool: string;
    args?: unknown;
    status: 'completed' | 'failed' | 'rejected' | 'cancelled';
    result?: unknown;
    error?: string;
    errorCode?: string;
    durationMs?: number;
  },
  context: FactContext = {}
): ExecutionFact {
  const result = record(call.result);
  const step: StepResult = {
    stepId: call.callId,
    tool: call.tool as StepResult['tool'],
    status: call.status === 'completed' ? 'completed' : 'failed',
    verified: false,
    durationMs: call.durationMs ?? 0,
    ...(call.args !== undefined ? { args: call.args as Record<string, unknown> } : {}),
    ...(call.result !== undefined ? { result: call.result } : {})
  };
  const fact = factFromStep(step, context);
  if (call.status === 'rejected') return { ...fact, outcome: 'rejected' };
  if (call.status === 'cancelled') return { ...fact, outcome: 'cancelled' };
  return fact;
}

/** 稳定身份：同一个动作多次出现时用它聚合。 */
export function factKey(fact: ExecutionFact): string {
  return fact.callId ?? fact.factId;
}

/**
 * 合并同一身份的迟到 / 重复事实。
 *
 * - 已结算的结果只结算一次：不拿后到的 unknown 覆盖已知状态，也不拿
 *   不同的退出码改写第一次结算；
 * - 时间取最早开始、最晚结束；
 * - 缺失字段由后到的事实补齐。
 */
export function mergeFacts(existing: ExecutionFact, incoming: ExecutionFact): ExecutionFact {
  const merged: ExecutionFact = { ...existing };
  for (const key of Object.keys(incoming) as Array<keyof ExecutionFact>) {
    if (key === 'outcome' || key === 'exitCode' || key === 'startedAt' || key === 'endedAt' || key === 'conflicts') continue;
    if (merged[key] === undefined && incoming[key] !== undefined) {
      (merged as unknown as Record<string, unknown>)[key] = incoming[key];
    }
  }
  if (merged.outcome === 'unknown' && incoming.outcome !== 'unknown') merged.outcome = incoming.outcome;
  if (merged.exitCode === undefined && incoming.exitCode !== undefined) merged.exitCode = incoming.exitCode;
  else if (merged.exitCode !== undefined && incoming.exitCode !== undefined && merged.exitCode !== incoming.exitCode) {
    merged.conflicts = [...new Set([...(merged.conflicts ?? []), `exitCode:${String(merged.exitCode)}!=${String(incoming.exitCode)}`])];
  }
  if (existing.startedAt !== undefined || incoming.startedAt !== undefined) {
    merged.startedAt = Math.min(existing.startedAt ?? Number.POSITIVE_INFINITY, incoming.startedAt ?? Number.POSITIVE_INFINITY);
  }
  if (existing.endedAt !== undefined || incoming.endedAt !== undefined) {
    merged.endedAt = Math.max(existing.endedAt ?? 0, incoming.endedAt ?? 0);
  }
  return merged;
}

export function dedupeFacts(facts: readonly ExecutionFact[]): ExecutionFact[] {
  const byKey = new Map<string, ExecutionFact>();
  for (const fact of facts) {
    const key = factKey(fact);
    const existing = byKey.get(key);
    byKey.set(key, existing ? mergeFacts(existing, fact) : fact);
  }
  return [...byKey.values()];
}

/**
 * 从报告读事实：新报告直接读 `executionFacts`；旧报告按 results 推导。
 * 版本不认识时退回推导，并保留原始记录供界面查看。
 */
export function factsFromReport(report: ExecutionReport): ExecutionFact[] {
  const declared = report.executionFacts;
  if (Array.isArray(declared) && declared.length > 0) {
    const valid = declared.filter(fact => fact.version === EXECUTION_FACT_VERSION);
    if (valid.length === declared.length) return dedupeFacts(valid);
  }
  return dedupeFacts(
    report.results.map(step => factFromStep(step, {
      taskId: report.taskId,
      roundId: report.roundId,
      reportRef: `${report.taskId}/${report.roundId}`
    })).map(fact => ({ ...fact, legacy: true }))
  );
}

/**
 * 这条事实能否进入当前验收：
 * - verifiable：状态已知（含拒绝 / 取消 / 超时 / 未执行），或执行且有数值退出码；
 * - pending：执行过但没有退出码（后台作业、结果未回）；
 * - inconclusive：连执行状态都无法确定。
 */
export function factVerifiability(fact: ExecutionFact): 'verifiable' | 'pending' | 'inconclusive' {
  if (fact.outcome === 'unknown') return 'inconclusive';
  if (fact.outcome !== 'executed') return 'verifiable';
  return typeof fact.exitCode === 'number' ? 'verifiable' : 'pending';
}
