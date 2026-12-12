/** 工程任务视图投影：Renderer 只读这一份派生结果，不自行拼业务状态。 */
import type { AgentEvent, ModelCallPurpose, PlanPreview } from './contracts';
import {
  EMPTY_TASK_STREAM,
  reduceTaskMembers,
  reduceTaskStream,
  type TaskMemberStream,
  type TaskStreamState
} from './task-stream';
import type { TaskEventEnvelope } from './task-events';
import type { UnresolvedCheckFailure } from './check-failures';

export type TaskDiagnosticCard = {
  path: string;
  source: string;
  errors: number;
  warnings: number;
  issues: Array<{ line: number; column: number; message: string }>;
};

export interface TaskView {
  plan: PlanPreview | null;
  questions: string[];
  answer: string;
  /** 流式进度：只含轮次和字符数，不展示 reasoning 原文。 */
  live: TaskStreamState;
  /**
   * V2.1：这一轮每个成员各自的输出。单成员任务时长度为 1 或 0
   * （旧事件没有 participantId 时为空，界面退回 `live` 一路显示）。
   */
  members: TaskMemberStream[];
  review: {
    reviewer: string;
    backend: 'model' | 'rules';
    verdict: string;
    rawVerdict?: string;
    issues: string[];
    issueDetails?: import('./contracts').ReviewIssueDetail[];
    needsFix: boolean;
  } | null;
  verification: {
    verified: boolean;
    /** 代码改动时，编译/运行/测试/诊断四项都通过；旧报告缺失时回退现算。 */
    fullyVerified?: boolean;
    /** 本轮计划明确要求的检查类别；跨轮收口时只让这些类别的过期证据阻断。 */
    plannedKinds?: Array<'compile' | 'run' | 'tests' | 'diagnostics'>;
    reasons: string[];
    changedFiles: number;
    changedPaths?: string[];
    checks?: {
      compile: { status: 'passed' | 'failed' | 'skipped'; exitCode?: number; command?: string; detail?: string; output?: string; stale?: boolean };
      /** 程序真的跑起来了吗（V1.3）。老报告没有这一项。 */
      run?: { status: 'passed' | 'failed' | 'skipped'; exitCode?: number; command?: string; detail?: string; output?: string; stale?: boolean };
      tests: { status: 'passed' | 'failed' | 'skipped'; exitCode?: number; command?: string; detail?: string; output?: string; stale?: boolean };
      diagnostics: { status: 'passed' | 'failed' | 'skipped'; errors: number; warnings: number; source?: string; detail?: string; stale?: boolean };
    };
    /** 任务级仍未通过的检查；后面的空轮只记「本轮未复验」。 */
    unresolvedChecks?: UnresolvedCheckFailure[];
  } | null;
  /** 按逻辑调用保存模型思考/输出历史；同一轮的目标理解与计划生成各自一条。 */
  modelTrace: Array<{ roundId: string; callId?: string; purpose?: ModelCallPurpose; reasoning: string; text: string }>;
  diagnostics: TaskDiagnosticCard[];
  /**
   * 改动文件。没有 before/after 的（fs.writeFile 只回路径+字节）也要留下来：
   * 「改动 3 个文件」却一个路径都列不出来，就是用户看到的「产物没有保存」。
   */
  changes: Array<{
    path: string;
    before?: string;
    after?: string;
    patch?: string;
    created?: boolean;
    replaced?: boolean;
    bytes?: number;
  }>;
  /** 构建产物：编译/运行命令真实打印出来的 .class / .jar 等文件。 */
  artifacts: Array<{ path: string; source: string; command?: string; output?: string }>;
}

export const EMPTY_TASK_VIEW: TaskView = {
  plan: null,
  questions: [],
  answer: '',
  live: EMPTY_TASK_STREAM,
  members: [],
  modelTrace: [],
  review: null,
  verification: null,
  diagnostics: [],
  changes: [],
  artifacts: []
};

/**
 * 多轮报告累加改动与产物。
 *
 * 最后一轮常常是「再读一次 / 再跑一次验证」，本身没有写文件；如果直接
 * 用 reportView 覆盖，前面轮次真实产出的文件会在最终交付里消失。
 * 同一路径以新报告为准，但新报告没带 created/bytes 时保留旧值。
 */
function mergeChanges(
  previous: TaskView['changes'],
  next: TaskView['changes']
): TaskView['changes'] {
  const byPath = new Map(previous.map(item => [item.path, item]));
  for (const item of next) {
    const old = byPath.get(item.path);
    if (!old) {
      byPath.set(item.path, item);
      continue;
    }
    byPath.set(item.path, {
      ...old,
      ...item,
      ...(item.before === undefined && old.before !== undefined
        ? { before: old.before, after: old.after }
        : {}),
      ...(item.created === undefined && old.created !== undefined ? { created: old.created } : {}),
      ...(item.replaced === undefined && old.replaced !== undefined ? { replaced: old.replaced } : {}),
      ...(item.bytes === undefined && old.bytes !== undefined ? { bytes: old.bytes } : {})
    });
  }
  return [...byPath.values()];
}

function mergeArtifacts(
  previous: TaskView['artifacts'],
  next: TaskView['artifacts']
): TaskView['artifacts'] {
  const byPath = new Map(previous.map(item => [item.path, item]));
  for (const item of next) byPath.set(item.path, item);
  return [...byPath.values()];
}

/**
 * 单个事件落到视图上（增量路径）。
 *
 * 全量 `projectTaskView` 也走这一支：两处各写一遍「round.started 要清空什么」，
 * 迟早会变成「刷新后和在线时显示不一样」。恢复与实时必须同源。
 */
export function applyTaskViewEvent(view: TaskView, event: AgentEvent): TaskView {
  const live = reduceTaskStream(view.live, event);
  const members = reduceTaskMembers(view.members, event);
  if (event.type === 'round.started') {
    /**
     * 只有「会重新出计划」的轮次才清掉旧计划。
     *
     * 报告轮（execution_report）和补充回答轮（clarification_answer）问的是**同一份**
     * 计划：清掉它，进度卡就从「3 / 3 步」退回「已执行 3 步」、计划预览整块消失，
     * 看起来像执行过的步骤没人认账。真正换了计划的轮次（user_prompt / plan_repair）
     * 照旧清空——新计划马上由 `plan.ready` 补上。
     * 老事件没有 `inputType` 时按「会重新出计划」处理，保持升级前的行为。
     */
    const replans = event.inputType !== 'execution_report' && event.inputType !== 'clarification_answer';
    return { ...view, live, members, questions: [], answer: '', plan: replans ? null : view.plan };
  }
  if (event.type === 'plan.ready') return { ...view, live, members, plan: event.plan };
  if (event.type === 'clarification.required') return { ...view, live, members, questions: event.questions };
  if (event.type === 'round.answer') return { ...view, live, members, answer: event.text };
  /**
   * 报告与评审也要走增量路径。
   *
   * 只写在 `projectTaskView` 里的话，运行中的任务永远看不到「验证」这一行：
   * 在线事件走的是这里，视图里 verification / review 一直是 null，直到用户
   * 重新点开这条任务（走全量重算）才出现——2026-11-22 真机就是这样：任务已经
   * 完成、验证也通过了，交付卡整块不渲染，用户只看到评审在说「无法验证」。
   */
  if (event.type === 'report.ready') {
    const report = reportView(event.report);
    // 报告轮是新增，不是替换：最终交付要能列出这个任务所有轮次真实产出的
    // 文件与产物，而不是只剩最后一轮验证读到的几个路径。
    return {
      ...view,
      live,
      members,
      verification: report.verification ?? view.verification,
      changes: mergeChanges(view.changes, report.changes),
      artifacts: mergeArtifacts(view.artifacts, report.artifacts),
      diagnostics: report.diagnostics.length > 0 ? report.diagnostics : view.diagnostics
    };
  }
  if (event.type === 'review.ready') {
    return {
      ...view,
      live,
      members,
      review: {
        reviewer: event.reviewer,
        backend: event.backend,
        verdict: event.verdict,
        ...(event.rawVerdict ? { rawVerdict: event.rawVerdict } : {}),
        issues: event.issues,
        ...(event.issueDetails ? { issueDetails: event.issueDetails } : {}),
        needsFix: event.needsFix
      }
    };
  }
  if (event.type === 'task.completed' || event.type === 'task.failed' || event.type === 'task.cancelled') {
    return { ...view, live, members, questions: [] };
  }
  return { ...view, live, members };
}

/** 从命令真实 stdout 里认构建产物；只认常见产物后缀，不把源码/日志当产物。 */
const ARTIFACT_SUFFIX = /\.(?:class|jar|war|exe|bin|so|dylib|dll|o|a|zip)$/i;
export function artifactPaths(output: string): string[] {
  const found = output.match(/[^\s'"`<>|;,]+\.(?:class|jar|war|exe|bin|so|dylib|dll|o|a|zip)/gi) ?? [];
  return [...new Set(found.filter(item => ARTIFACT_SUFFIX.test(item)))];
}

/** 执行报告 → 视图里的验证 / 改动 / 产物 / 诊断四块（全量与增量共用）。 */
function reportView(report: unknown): Pick<TaskView, 'verification' | 'changes' | 'artifacts' | 'diagnostics'> {
  type RawResult = {
    path?: string;
    before?: string;
    after?: string;
    patch?: string;
    created?: boolean;
    replaced?: boolean;
    bytes?: number;
    command?: string;
    cwd?: string;
    stdout?: string;
    stderr?: string;
    diagnostics?: {
      source?: string;
      path?: string;
      counts?: { errors?: number; warnings?: number };
      issues?: Array<{ line?: number; column?: number; message?: string }>;
    };
  };
  const typed = report as {
    verification?: {
      verified: boolean;
      fullyVerified?: boolean;
      reasons: string[];
      changedFiles: number;
      changedPaths?: string[];
      checks?: NonNullable<TaskView['verification']>['checks'];
    };
    results?: Array<{ tool?: string; result?: RawResult }>;
  } | null;
  const verification = typed?.verification ?? null;
  const results = typed?.results ?? [];

  const changes: TaskView['changes'] = [];
  const seen = new Set<string>();
  for (const item of results) {
    const result = item.result;
    if (!result) continue;
    const path = result.path;
    if (typeof path !== 'string' || seen.has(path)) continue;
    let change: TaskView['changes'][number] | null = null;
    if (typeof result.before === 'string' && typeof result.after === 'string') {
      change = { path, before: result.before, after: result.after };
    } else if (typeof result.patch === 'string') {
      change = { path, patch: result.patch };
    } else if (item.tool === 'fs.writeFile') {
      // 写文件工具只回 {path, created, replaced, bytes}。以前这里直接丢掉，
      // 于是「改动 3 个文件」的交付卡里一个路径都没有。
      change = {
        path,
        ...(result.created === true ? { created: true } : {}),
        ...(result.replaced === true ? { replaced: true } : {}),
        ...(typeof result.bytes === 'number' ? { bytes: result.bytes } : {})
      };
    }
    if (change) { seen.add(path); changes.push(change); }
  }
  // 验证器记录的 changedPaths 是相对路径，作为兜底补齐（写文件事件缺失的老报告）。
  for (const path of typed?.verification?.changedPaths ?? []) {
    if (seen.has(path) || [...seen].some(existing => existing.endsWith(`/${path}`) || path.endsWith(`/${existing}`))) continue;
    seen.add(path);
    changes.push({ path });
  }

  const artifacts: TaskView['artifacts'] = [];
  const seenArtifact = new Set<string>();
  const addArtifact = (path: string, source: string, command?: string) => {
    // 同一产物常被 shell 打印成绝对路径、被编译检查打印成相对路径。
    const duplicate = [...seenArtifact].some(existing =>
      existing === path || existing.endsWith(`/${path}`) || path.endsWith(`/${existing}`)
    );
    if (duplicate) return;
    seenArtifact.add(path);
    artifacts.push({ path, source, ...(command ? { command } : {}) });
  };
  for (const item of results) {
    const result = item.result;
    if (item.tool !== 'shell.run' || !result) continue;
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    for (const match of artifactPaths(output)) {
      const absolute = /^(\/|[A-Za-z]:[\\/])/.test(match)
        ? match
        : result.cwd ? `${result.cwd.replace(/\/$/, '')}/${match}` : match;
      addArtifact(absolute, 'shell.run', result.command);
    }
  }
  // 编译器自己打印的产物路径也算，避免 stdout 只列文件名时漏掉。
  for (const [source, rawCheck] of Object.entries(verification?.checks ?? {})) {
    const check = rawCheck as { output?: string };
    if (typeof check.output !== 'string' || !check.output) continue;
    for (const match of artifactPaths(check.output)) {
      addArtifact(match, `check.${source}`);
    }
  }

  const diagnostics = diagnosticsOfReport(report);
  return { verification, changes, artifacts, diagnostics };
}

/**
 * 执行报告里的诊断问题（`code.diagnostics` 的原始结果）。
 *
 * 对话时间线里每次验证都要带自己那一份诊断，不能只留最新一份；
 * `reportView` 与对话投影共用这一处，避免两边解释不同。
 */
export function diagnosticsOfReport(report: unknown): TaskView['diagnostics'] {
  const typed = report as {
    results?: Array<{
      result?: {
        diagnostics?: {
          source?: string;
          path?: string;
          counts?: { errors?: number; warnings?: number };
          issues?: Array<{ line?: number; column?: number; message?: string }>;
        };
      };
    }>;
  } | null;
  return (typed?.results ?? [])
    .map(item => item.result?.diagnostics)
    .filter((item): item is NonNullable<typeof item> => Boolean(item && item.path))
    .map(item => ({
      path: String(item.path),
      source: String(item.source ?? 'tsserver'),
      errors: Number(item.counts?.errors ?? 0),
      warnings: Number(item.counts?.warnings ?? 0),
      issues: (item.issues ?? []).slice(0, 10).map(issue => ({
        line: Number(issue.line ?? 0),
        column: Number(issue.column ?? 0),
        message: String(issue.message ?? '')
      }))
    }));
}

/**
 * 最终交付的「完成」口径：代码改动必须四项检查都通过。
 *
 * 旧报告没有 fullyVerified 字段，按 checks 现算；没有 checks 的旧记录退回
 * verified，避免翻旧账。非代码改动不要求编译器/运行器/测试/诊断同时存在。
 */
export function verificationIsComplete(verification: TaskView['verification']): boolean {
  if (!verification) return false;
  const staleChecks = verification.checks;
  const plannedKinds = verification.plannedKinds
    ? new Set(verification.plannedKinds)
    : null;
  // 证据过期（先跑检查、后改源代码）不能算通过：状态可能还是 passed，
  // 但它验的不是最终这一版（FV-02）。必须在读取 fullyVerified 之前判断。
  // 新报告带 plannedKinds 时，只拦计划要求的类别：辅助脚本（例如
  // record-checkpoint）被归成 run 后过期，不是用户要求的运行证据。
  if (staleChecks && (
    (staleChecks.compile?.stale && (!plannedKinds || plannedKinds.has('compile'))) ||
    (staleChecks.run?.stale && (!plannedKinds || plannedKinds.has('run'))) ||
    (staleChecks.tests?.stale && (!plannedKinds || plannedKinds.has('tests'))) ||
    (staleChecks.diagnostics?.stale && (!plannedKinds || plannedKinds.has('diagnostics')))
  )) {
    return false;
  }
  if (typeof verification.fullyVerified === 'boolean') return verification.fullyVerified;
  if (!verification.verified) return false;
  const codeChanged = verification.changedPaths && verification.changedPaths.length > 0
    ? verification.changedPaths.some(path => /\.(ts|tsx|js|jsx|mjs|cjs|py|go|java|kt|rs)$/i.test(path))
    : verification.changedFiles > 0;
  if (!codeChanged) return true;
  const checks = verification.checks;
  if (!checks) return false;
  return checks.compile.status === 'passed' &&
    checks.run?.status === 'passed' &&
    checks.tests.status === 'passed' &&
    checks.diagnostics?.status === 'passed';
}

export function projectTaskView(events: readonly AgentEvent[]): TaskView {
  let view: TaskView = EMPTY_TASK_VIEW;
  const trace = new Map<string, { roundId: string; callId?: string; purpose?: ModelCallPurpose; reasoning: string; text: string }>();
  const settledRounds = new Set<string>();
  const settledCalls = new Set<string>();

  for (const event of events) {
    view = applyTaskViewEvent(view, event);
    if (event.type === 'plan.debated' && view.plan && view.plan.planId === event.planId) {
      view = { ...view, plan: { ...view.plan, debate: event.debate } };
    }
    if (event.type === 'round.delta' && event.roundId) {
      const callId = event.modelCallId ?? event.streamId;
      if (!settledRounds.has(event.roundId) && !(callId && settledCalls.has(callId))) {
        const key = callId ?? event.roundId;
        const entry = trace.get(key) ?? {
          roundId: event.roundId,
          ...(callId ? { callId } : {}),
          ...(event.purpose ? { purpose: event.purpose } : {}),
          reasoning: '',
          text: ''
        };
        const mode = event.mode ?? 'snapshot';
        if (event.reasoning) entry.reasoning = mode === 'delta' ? entry.reasoning + event.reasoning : event.reasoning;
        if (event.text) entry.text = mode === 'delta' ? entry.text + event.text : event.text;
        trace.set(key, entry);
      }
    }
    if (event.type === 'round.answer') {
      const callId = event.modelCallId;
      if (callId) settledCalls.add(callId);
      else settledRounds.add(event.roundId);
    }
    if (event.type === 'task.model.call.finished') settledCalls.add(event.callId);
    // 报告与评审由 applyTaskViewEvent 统一处理：全量与增量同源，在线时也看得见。
  }

  return { ...view, modelTrace: [...trace.values()] };
}


/** General/Knowledge 会话的轻量视图投影：阶段、最后事件、事件数。 */
export interface RunView {
  phase: TaskEventEnvelope['phase'];
  count: number;
  lastType: string | null;
  lastAt: number | null;
}

export function projectRunView(events: readonly TaskEventEnvelope[]): RunView {
  const ordered = [...events].sort((a, b) => a.sequence - b.sequence);
  const last = ordered.at(-1) ?? null;
  return {
    phase: last?.phase ?? 'understanding',
    count: ordered.length,
    lastType: last?.type ?? null,
    lastAt: last?.occurredAt ?? null
  };
}
