/**
 * 恢复前的工具副作用核对（LT-P5-04，M2-2 收口）。
 *
 * 只从已落库的事实取：
 * - 报告记录过 `changedPaths` 且仍存在 → applied；
 * - 报告记录过但已消失 → missing；
 * - 写工具执行过但没有可核对路径、或起了但报告未落 → needs_reconciliation。
 *
 * 暂停与恢复必须共用 `collectReportedAndInFlightSideEffects`：两侧算出的
 * needs_reconciliation 不一样时，检查点写着「有缺口」、续跑门槛却按「无缺口」放行。
 *
 * 报告/事件/journal 只要带了目标内容 hash，恢复时就必须核对真实文件内容；
 * 没有 hash 的条目可以按路径核对，但 `contentChecked=false`，不声称内容一致。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  MUTATING_TOOLS,
  type AgentEvent,
  type ExecutionReport,
  type StepResult
} from '../../../shared/contracts';
import type {
  SideEffectCheck,
  SideEffectEntry,
  SideEffectLedger
} from '../../../shared/context';
import type { AgentJournalStep } from './agent-journal';
import {
  checksForTool,
  PATH_WRITE_TOOLS,
  pathsFromArgs,
  sideEffectKey
} from './side-effect-expectations';

export { sideEffectKey } from './side-effect-expectations';

/**
 * `MUTATING_TOOLS` 是审批与 Runtime 共用的副作用全集。恢复不能只认识
 * `PATH_WRITE_TOOLS`/`OPAQUE_WRITE_TOOLS`：`computer.click`、`mcp.call`、
 * `app.open` 等没有工作区文件路径，却同样可能改变外部世界，未核对时
 * 绝不能放行自动重试。
 */
const MUTATING_TOOL_SET = new Set<string>(MUTATING_TOOLS);

/**
 * 后台作业是“可追踪的进程副作用”，不是“结果未知的文件写入”。
 *
 * `shell.run background=true`、`job.output`/`job.list` 和已确认停止的
 * `job.kill` 都没有工作区路径，但它们的真实状态由 job store 按 job id
 * 记录。恢复时把它们当成无路径未知副作用，会把一个仍在运行的作业挡在
 * “继续任务”之外——2026-12-13 真机重启验收正是这样卡住的。
 *
 * 未确认停止的 `job.kill` 仍保留在账本里：那一步可能已经发出信号，
 * 不能用“工具名可追踪”推断结果。
 */
function isTrackedJobAction(
  tool: string,
  args: Record<string, unknown>,
  result: Record<string, unknown> | null
): boolean {
  if (tool === 'job.list' || tool === 'job.output') return true;
  if (tool === 'shell.run' && args.background === true) return true;
  if (tool === 'shell.run' && isRecord(result?.job) && typeof result.job.id === 'string') return true;
  return tool === 'job.kill' && result?.confirmedStopped === true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function eventAt(event: AgentEvent): number {
  return typeof event.at === 'number' && Number.isFinite(event.at) ? event.at : 0;
}

function stepKey(value: { roundId?: string; stepId: string }): string {
  return `${value.roundId ?? ''}:${value.stepId}`;
}

/**
 * 报告和事件合成时间线必须有同一个稳定排序。只按 `createdAt` 排序时，
 * 同一毫秒的多份报告会保留调用方顺序，逆序输入就会得到不同账本。
 */
function orderedReports(reports: readonly ExecutionReport[]): ExecutionReport[] {
  return [...reports].sort((left, right) =>
    left.createdAt - right.createdAt
    || left.roundId.localeCompare(right.roundId)
    || left.planId.localeCompare(right.planId)
  );
}

/**
 * 事件合成报告与真实执行报告必须分开处理：真实报告里的 completed 只按路径
 * 核对，避免后续步骤合法改同一文件；事件完成结果当时带着 sha256/previousSha256，
 * 恢复时必须保留这层内容证明，不能退化成“路径还在=写完了”。
 */
const eventDerivedReports = new WeakSet<ExecutionReport>();

/**
 * 把事件流里的完成/失败步骤还原成“报告形状”，供 collectSideEffects 使用。
 *
 * 生产事件里 `step.completed` 不重复携带 args，只有 `step.started` 有；若不
 * 配对，`fs.remove` 的完成事件会被误判成“没有路径、但做过写操作”。同时
 * 只有 started 的步骤仍会留给 collectInFlightSideEffects，不会丢在合成阶段。
 */
function reportsFromEvents(events: readonly AgentEvent[]): ExecutionReport[] {
  const started = new Map<string, { args: Record<string, unknown>; roundId: string }>();
  const orderedEvents = [...events]
    .map((event, index) => ({ event, index }))
    .sort((left, right) =>
      eventAt(left.event) - eventAt(right.event) || left.index - right.index
    )
    .map(item => item.event);

  for (const event of orderedEvents) {
    if (event.type !== 'step.started') continue;
    started.set(stepKey(event), {
      args: isRecord(event.args) ? event.args : {},
      roundId: event.roundId ?? ''
    });
  }

  const byRound = new Map<string, StepResult[]>();
  const lastAtByRound = new Map<string, number>();
  for (const event of orderedEvents) {
    if (event.type !== 'step.completed' && event.type !== 'step.failed') continue;
    const roundId = event.roundId ?? '';
    const raw = event as unknown as Record<string, unknown>;
    const paired = started.get(stepKey(event));
    const args = isRecord(raw.args)
      ? raw.args
      : paired?.args ?? {};
    const result = isRecord(raw.result) ? raw.result : {};
    // 没有 started 事件时，结果里的 path 仍是可核对的真实写入目标。尤其
    // fs.remove/fs.move 的“删除”语义不能只看 path 存在，而要看 absent。
    const effectiveArgs = { ...args };
    if (PATH_WRITE_TOOLS.has(event.tool) && pathsFromArgs(effectiveArgs).length === 0
      && typeof result.path === 'string' && result.path.trim()) {
      effectiveArgs.path = result.path;
    }
    const list = byRound.get(roundId) ?? [];
    list.push({
      stepId: event.stepId,
      tool: event.tool,
      status: event.type === 'step.completed' ? 'completed' : 'failed',
      verified: false,
      durationMs: typeof raw.durationMs === 'number' ? raw.durationMs : 0,
      args: effectiveArgs,
      ...(raw.result !== undefined ? { result: raw.result } : {}),
      ...(typeof raw.error === 'string' && raw.error ? { error: raw.error } : {})
    } as StepResult);
    byRound.set(roundId, list);
    lastAtByRound.set(roundId, Math.max(lastAtByRound.get(roundId) ?? 0, eventAt(event)));
  }

  return [...byRound].map(([roundId, results]) => {
    const report = {
      protocol: 'desktop-agent/v1',
      type: 'execution_report',
      taskId: 'events',
      roundId,
      planId: `events-${roundId}`,
      status: 'completed',
      results,
      errors: [],
      nextAction: 'continue',
      createdAt: lastAtByRound.get(roundId) ?? 0
    } as ExecutionReport;
    eventDerivedReports.add(report);
    return report;
  });
}

function pathsOf(result: StepResult): string[] {
  return pathsFromArgs(result.args ?? {});
}

/**
 * 同一工作区路径的身份。
 *
 * 报告、事件和快照可能一处写绝对路径、一处写工作区相对路径，这种同一文件
 * 必须能合并；但两个不同的相对路径（`src/tmp.txt` 与 `tmp.txt`）绝不能按
 * 后缀当成同一文件——否则删除 `tmp.txt` 会把 `src/tmp.txt` 的真实写入从
 * 恢复账本里抹掉。
 */
export function sameWorkspacePath(
  left: string,
  right: string,
  workspaceRoot?: string
): boolean {
  const normalize = (value: string): string => {
    const normalized = value.replace(/\\/g, '/').replace(/\/+/g, '/');
    const trimmed = path.posix.normalize(normalized).replace(/\/+$/, '').replace(/^\.\//, '');
    return trimmed === '.' ? '' : trimmed;
  };
  const a = normalize(left);
  const b = normalize(right);
  if (!a || !b) return a === b;
  const absolute = (value: string): boolean =>
    value.startsWith('/') || /^[A-Za-z]:\//.test(value);
  const root = workspaceRoot ? normalize(workspaceRoot) : '';
  if (root && absolute(root)) {
    const toRelative = (value: string): string | null => {
      if (!absolute(value)) {
        return value === '..' || value.startsWith('../') ? null : value;
      }
      if (value === root) return '';
      return value.startsWith(`${root}/`) ? value.slice(root.length + 1) : null;
    };
    const relativeLeft = toRelative(a);
    const relativeRight = toRelative(b);
    return relativeLeft !== null
      && relativeRight !== null
      && relativeLeft.length > 0
      && relativeLeft === relativeRight;
  }
  // 没有工作区根时只能认同一条规范化路径。不能靠后缀把任意绝对路径
  // 和工作区相对路径合并；那会把无关文件当成同一产物。
  return a === b;
}

/**
 * 暂停点可能还没有执行报告：`step.started` 已经落库，Runtime 还没把报告写回来。
 * 即便 `step.failed` 先到了，失败也不等于「没写过文件」。这类没有报告可核对的
 * 写操作必须进 needs_reconciliation，不能因为「报告还没落」就当成没有副作用。
 *
 * `reported` 是已经能从报告核对的步骤（collectSideEffects 的结果）：同一轮同一
 * stepId 报告都落了的步骤不该再被算成「在途」，否则一次正常暂停也会把每个已完成
 * 写步骤重新记成 needs_reconciliation，续跑门槛就永远过不去（M2-2 实测过这条）。
 * 去重必须按 roundId+stepId：模型每轮的步骤 id 都从 step-1 开始，按 stepId+tool
 * 去重会把第二轮真正在途的那一步误删。
 */
export function collectInFlightSideEffects(
  events: readonly AgentEvent[],
  reported?: readonly SideEffectEntry[]
): SideEffectEntry[] {
  const started = new Map<string, {
    stepId: string;
    roundId: string;
    tool: string;
    args: Record<string, unknown>;
    paths: string[];
  }>();
  const keyOf = (event: { roundId?: string; stepId: string }) => `${event.roundId ?? ''}:${event.stepId}`;

  for (const event of events) {
    if (event.type !== 'step.started') continue;
    const tool = String(event.tool);
    if (!MUTATING_TOOL_SET.has(tool)) continue;
    // 后台作业和作业查询由 job store 接管；真正无法接回时，
    // recoverDanglingNativeToolCall/后台作业身份核对会挡住，不在这里重复记缺口。
    if (isTrackedJobAction(tool, event.args ?? {}, null)) continue;
    const pathTool = PATH_WRITE_TOOLS.has(tool);
    started.set(keyOf(event), {
      stepId: event.stepId,
      roundId: event.roundId ?? '',
      tool,
      args: event.args ?? {},
      // 只有工作区路径工具才把 args.path 当文件目标；app.open、computer.*、
      // term.* 的 path/target 可能是应用、终端或任意外部对象，不能按工作区
      // 文件存在性判定副作用已完成。
      paths: pathTool ? pathsFromArgs(event.args) : []
    });
  }

  const reportedKeys = new Set((reported ?? []).map(sideEffectKey));
  // 已有 step.completed / step.failed 的调用不再算「在途」：它们由事件结果
  // 翻译成正常条目（collectEventSideEffects），这里只留真正没有结局的。
  const settled = new Set(
    events
      .filter(event => event.type === 'step.completed' || event.type === 'step.failed')
      .map(event => `${event.roundId ?? ''}:${event.stepId}`)
  );

  return [...started.values()]
    .filter(item => !reportedKeys.has(sideEffectKey(item)))
    .filter(item => !settled.has(`${item.roundId}:${item.stepId}`))
    .map(item => ({
      stepId: item.stepId,
      ...(item.roundId ? { roundId: item.roundId } : {}),
      tool: item.tool,
      paths: item.paths,
      ...(PATH_WRITE_TOOLS.has(item.tool) && checksForTool(item.tool, item.args).length > 0
        ? { checks: checksForTool(item.tool, item.args) }
        : {}),
      status: 'needs_reconciliation' as const,
      // `step.started` 只证明动作已派发，不证明工具成功落盘。恢复时按
      // “尚未见到成功结果的动作意图”处理：目标内容 hash 对上才算完成；
      // 仍是写前版本可安全重试；其余保持待核对。
      intent: true,
      detail: item.paths.length > 0
        ? '暂停或中断时这一步在途（已派发、结果未落）；它记录的路径必须核对内容后才能算完成'
        : '暂停或中断时这一步在途（已派发、结果未落），也没有可核对路径'
    }));
}

/**
 * 已落事件、但本轮报告还没落库的调用。
 *
 * 暂停常常发生在报告之前：`step.completed` 已经有真实结果（路径、sha256、
 * 退出码），只把这类调用当「在途未知」会制造假缺口（真机 2026-12-11：
 * 三个已完成的调用被列为待核对，继续被挡）。
 * 这里把它们翻译成和报告一样的条目：有明确空变更清单的完成步骤不产生条目，
 * 失败步骤保留待核对。已有报告条目的步骤以报告为准，不重复。
 */
export function collectEventSideEffects(
  events: readonly AgentEvent[],
  reported: readonly SideEffectEntry[] = [],
  reports: readonly ExecutionReport[] = [],
  workspaceRoot?: string
): SideEffectEntry[] {
  const synthetic = reportsFromEvents(events);
  if (synthetic.length === 0) return [];
  const known = new Set(reported.map(sideEffectKey));
  // 和报告放在同一条时间序列里再算「最后一次写入/删除」：只看事件自己的
  // 合成报告，会把「报告写了 A、随后事件里删掉 A」误判成缺失。这里不能
  // 把原报告条目再拼回来；combined 的最终状态就是唯一来源。
  return collectSideEffects([...reports, ...synthetic], workspaceRoot)
    .filter(entry => !known.has(sideEffectKey(entry)));
}

/**
 * 报告 + 事件流合并出一份待核对清单（暂停与恢复共用）。
 *
 * 两侧口径必须一致：暂停时按「报告+在途」写检查点，恢复时只按报告核对，
 * 会让同一件事在写和读两侧算出不同的 needs_reconciliation。
 */
export function collectReportedAndInFlightSideEffects(input: {
  reports: readonly ExecutionReport[];
  events: readonly AgentEvent[];
  workspaceRoot?: string;
  /**
   * Runtime journal 里的派发意图/失败行。只补主事件流看不到的窗口：
   * 同一 roundId+stepId 已经有报告或 step.started 时以主 Journal 为准。
   */
  journalSteps?: readonly AgentJournalStep[];
}): SideEffectEntry[] {
  const synthetic = reportsFromEvents(input.events);
  // 报告与事件必须先合并，再由 collectSideEffects 统一计算 supersession。
  // 旧实现先算报告条目、再过滤事件条目、最后把原报告条目拼回来，导致
  // 「报告写 -> 事件删」仍保留 missing 的旧写入。
  const combined = [...input.reports, ...synthetic];
  const entries = collectSideEffects(combined, input.workspaceRoot);
  const settledKeys = new Set<string>();
  for (const report of combined) {
    for (const result of report.results) {
      if (result.status === 'completed' || (result.status === 'skipped' && result.reusedFrom)) {
        settledKeys.add(stepKey({ roundId: report.roundId, stepId: result.stepId }));
      }
    }
  }
  for (const event of input.events) {
    if (event.type === 'step.completed') settledKeys.add(stepKey(event));
  }
  const merged = [...entries, ...collectInFlightSideEffects(input.events, entries)];
  if (!input.journalSteps || input.journalSteps.length === 0) return merged;
  const known = new Set(merged.map(sideEffectKey));
  const fromJournal = collectJournalSideEffects(input.journalSteps)
    // COMPLETED 事件即使明确 changedPaths=[]，也证明这一步已经结算；
    // 旧 journal 的 RUNNING 行不能再次变成在途缺口。
    .filter(entry => !known.has(sideEffectKey(entry)) && !settledKeys.has(sideEffectKey(entry)));
  return [...merged, ...fromJournal];
}

/**
 * Runtime journal 的 RUNNING/FAILED 行翻译成待核对项。
 *
 * COMPLETED 行是「结果已落库」的证据，不是缺口；它由 `completedFromJournal`
 * 采纳为完成步骤。RUNNING 行只记了意图和参数，恢复时能核对多少就说多少：
 * 内容 hash 一致才算内容已核对，路径仍不存在/仍是写前版本才可以安全重试。
 */
export function collectJournalSideEffects(
  steps: readonly AgentJournalStep[]
): SideEffectEntry[] {
  return steps
    .filter(step =>
      step.status !== 'COMPLETED'
      && MUTATING_TOOL_SET.has(step.tool)
      && !isTrackedJobAction(
        step.tool,
        step.args ?? {},
        isRecord(step.result) ? step.result : null
      )
    )
    .map(step => {
      const pathTool = PATH_WRITE_TOOLS.has(step.tool);
      const paths = pathTool ? pathsFromArgs(step.args) : [];
      const checks = pathTool ? checksForTool(step.tool, step.args, step.result) : [];
      return {
        stepId: step.stepId,
        ...(step.roundId ? { roundId: step.roundId } : {}),
        tool: step.tool,
        paths,
        ...(checks.length > 0 ? { checks } : {}),
        status: 'needs_reconciliation' as const,
        intent: true,
        detail: step.status === 'FAILED'
          ? 'Runtime 记录了失败；失败不等于没写过文件，恢复前核对路径与内容'
          : paths.length > 0
            ? 'Runtime 已落派发意图，但主进程没有收到结果；恢复时核对路径与内容'
            : 'Runtime 已落派发意图，但没有可核对路径；结果未知，需人工核对'
      };
    });
}

/**
 * 每条路径最后一次「写入」或「删除」发生在全序列的第几步。
 *
 * 用在恢复账本里区分：某条写入的路径后来被确认删除（不再算缺口），
 * 删除之后又重新创建（仍要核对）。只认 completed 的步骤；失败或未知不记事件，
 * 保持原来的待核对语义。
 */
export function lastPathEvents(reports: readonly ExecutionReport[]): Map<string, { kind: 'write' | 'delete'; order: number }> {
  const last = new Map<string, { kind: 'write' | 'delete'; order: number }>();
  const norm = (value: string): string => value.replace(/\\/g, '/');
  let order = 0;
  for (const report of orderedReports(reports)) {
    for (const result of report.results) {
      order += 1;
      if (result.status !== 'completed') continue;
      const tool = String(result.tool);
      const args = result.args && typeof result.args === 'object' ? result.args as Record<string, unknown> : {};
      const rawResult = result.result && typeof result.result === 'object'
        ? result.result as Record<string, unknown>
        : {};
      const pathOf = (key: string): string | null =>
        typeof args[key] === 'string' && args[key] ? norm(String(args[key])) : null;
      const mark = (file: string, kind: 'write' | 'delete') => last.set(file, { kind, order });
      if (tool === 'fs.remove') {
        const target = pathOf('path') ?? pathOf('file') ?? pathOf('filePath')
          ?? (typeof rawResult.path === 'string' && rawResult.path ? norm(rawResult.path) : null);
        if (target) mark(target, 'delete');
      } else if (tool === 'fs.move') {
        const from = pathOf('from') ?? pathOf('source') ?? pathOf('path');
        const to = pathOf('to') ?? pathOf('destination');
        if (from) mark(from, 'delete');
        if (to) mark(to, 'write');
      }
      if (Array.isArray(rawResult.removedPaths)) {
        for (const item of rawResult.removedPaths) {
          if (typeof item === 'string' && item) mark(norm(item), 'delete');
        }
      }
      if (PATH_WRITE_TOOLS.has(tool) && tool !== 'fs.remove') {
        for (const file of pathsOf(result)) mark(norm(file), 'write');
      }
      if (Array.isArray(rawResult.changedPaths)) {
        for (const item of rawResult.changedPaths) {
          if (typeof item === 'string' && item) mark(norm(item), 'write');
        }
      }
    }
  }
  return last;
}

/** 从全部轮次报告提取待核对项；同一 step 只保留一条。 */
export function collectSideEffects(
  reports: readonly ExecutionReport[],
  workspaceRoot?: string
): SideEffectEntry[] {
  const entries = new Map<string, SideEffectEntry>();
  const reportPaths = new Set<string>();
  const ordered = orderedReports(reports);
  // 某条路径的最后一次事件是「删除」时，早先的写入和报告里的路径不再算「缺失」；
  // 删除之后又重新创建的文件最后一次是「写入」，照常核对。
  const last = lastPathEvents(ordered);
  const superseded = (file: string, order: number): boolean => {
    let latest: { kind: 'write' | 'delete'; order: number } | null = null;
    for (const [eventPath, event] of last) {
      if (!sameWorkspacePath(eventPath, file, workspaceRoot)) continue;
      if (!latest || event.order > latest.order) latest = event;
    }
    // 后续写入同样会取代之前的删除：删除后重建的文件最终存在，旧删除
    // 条目若保留下来，reconcile 会拿 absent 去撞一个真实存在的文件。
    return Boolean(latest && latest.order > order);
  };
  let order = 0;

  for (const report of ordered) {
    // 报告级路径按本轮开始时的序号判：同一轮里的删除也能把它消掉。
    const reportOrder = order;
    for (const result of report.results) {
      order += 1;
      const stepOrder = order;
      const tool = String(result.tool);
      const rawResult = result.result && typeof result.result === 'object'
        ? result.result as Record<string, unknown>
        : null;
      const toolArgs = result.args && typeof result.args === 'object'
        ? result.args as Record<string, unknown>
        : {};
      // 后台作业/作业查询的真实状态在 job store；已完成的后台启动和
      // 已确认停止的 kill 都不应该把恢复账本变成未知副作用。
      if (isTrackedJobAction(tool, toolArgs, rawResult)) continue;
      // 结果里明确给出的变更清单也算这条步骤碰过的路径。
      const reportedChanges = Array.isArray(rawResult?.changedPaths)
        ? rawResult.changedPaths.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        : null;
      // 事件里的完成结果常常只有 result.path（没有 args）：它同样是写过的路径。
      const resultPath = typeof rawResult?.path === 'string' && rawResult.path ? [rawResult.path] : [];
      const pathMutating = PATH_WRITE_TOOLS.has(tool);
      const mutating = MUTATING_TOOL_SET.has(tool);
      // 不在 PATH_WRITE_TOOLS 的工具，args 里的 path 可能只是应用路径、
      // 终端目标或命令文本，不能拿它冒充工作区文件。只有执行结果明确给出
      // changedPaths 时，才把它绑定成可核对的路径。
      const allPaths = [...new Set([
        ...(pathMutating ? pathsOf(result) : []),
        ...(pathMutating ? resultPath : []),
        ...(reportedChanges ?? [])
      ])];
      const paths = allPaths.filter(file => !superseded(file, stepOrder));
      for (const file of paths) reportPaths.add(file);
      // 只读工具即使带 path 也不是副作用；把 fs.readFile 当写操作会让
      // 恢复报告凭空多出 missing。
      if (!mutating) continue;
      // 暂停/取消时没轮到的步骤会以 skipped + 原参数落进报告（见 agent 主循环）。
      // 这一步本轮没动过手，把它的目标路径当成「记录过的改动已消失」判成 missing，
      // 等于用一份根本没执行的清单挡住续跑——M2-2 真机上「暂停→重启」必然重规划。
      // 带 reusedFrom 的 skipped 是「上一轮真写过、本轮不再重跑」，路径要照常核对。
      if (result.status === 'skipped' && !result.reusedFrom) continue;
      // 完成步骤给出明确的空变更清单＝运行前后工作区没有变化，没有副作用可核对。
      // 没有这个字段时不推断，仍按待核对处理。
      if (result.status === 'completed' && reportedChanges !== null && paths.length === 0) continue;
      // 原来有路径、但都被后续确认的删除消掉了：这一步的产物已经不存在，不再制造缺口。
      if (allPaths.length > 0 && paths.length === 0) continue;

      const key = `${report.roundId}:${result.stepId}`;
      // 已报告完成/复用的步骤按路径核对即可：后续步骤可能合法地改同一个文件，
      // 拿它当时的 hash 对最终工作区会把「已完成」误判成「写坏了」。
      // 结果未知的失败/在途步骤才需要内容 hash 核对。
      const withContentHash = eventDerivedReports.has(report)
        || (result.status !== 'completed' && result.status !== 'skipped');
      const args = toolArgs;
      // 对只带 result.path 的旧事件/报告补上路径条件；否则 fs.remove
      // 会退化成“present”，把真实删除误报成 missing。
      const argsForChecks = { ...args };
      if (pathMutating && pathsFromArgs(argsForChecks).length === 0
        && typeof rawResult?.path === 'string' && rawResult.path) {
        argsForChecks.path = rawResult.path;
      }
      const checks = pathMutating
        ? checksForTool(
            tool,
            argsForChecks,
            withContentHash ? result.result : undefined,
            { contentHash: withContentHash }
          )
        : (reportedChanges ?? []).map(path => ({
            path,
            expectation: 'present' as const
          }));
      entries.set(key, {
        stepId: result.stepId,
        roundId: report.roundId,
        tool,
        paths,
        ...(checks.length > 0 ? { checks } : {}),
        // 报告只能说明「这一步写过这些路径」。结局未知的条目会带内容 hash；
        // 已完成条目只按路径核对，避免后续步骤改同一文件造成假缺口。
        // 初始一律 needs_reconciliation，由 reconcileSideEffects 落成 applied / missing。
        status: 'needs_reconciliation' as const,
        detail: paths.length > 0
          ? (result.status === 'completed'
              ? '报告记录了写入路径，恢复时核对文件是否仍在'
              : `写操作状态为 ${result.status}，恢复前必须人工核对`)
          : (result.status === 'completed'
              ? '这一步可能产生副作用，但报告没有记录具体路径'
              : `写操作状态为 ${result.status}，且没有路径可核对`)
      });
    }

    const changed = (report.verification?.changedPaths ?? [])
      .filter(file => !superseded(file, reportOrder));
    for (const file of changed) reportPaths.add(file);
    if (changed.length > 0) {
      const key = `${report.roundId}:report:${report.planId}`;
      entries.set(key, {
        stepId: report.roundId,
        roundId: report.roundId,
        tool: 'report',
        paths: [...new Set(changed)],
        checks: [...new Set(changed)].map(path => ({ path, expectation: 'present' as const })),
        status: 'needs_reconciliation',
        detail: '执行报告记录的改动文件，恢复时核对是否仍存在'
      });
    }
  }

  // 报告只给了 changedPaths、没有逐步路径时，上面的 report 条目负责兜底；
  // reportPaths 保留是为了将来按路径去重，当前不改写逐步条目。
  void reportPaths;
  return [...entries.values()];
}

export interface ReconcileSideEffectsOptions {
  workspaceRoot?: string;
  /**
   * 本轮开始以来工作区真实变化的路径（应用快照差集）。
   * 给了且为空时，没有路径记录的在途调用可以确认“没有发生写入”；
   * 非空时不推断是哪一步写的，仍保留待核对。
   */
  observedChanges?: readonly string[];
  /**
   * `observedChanges` 属于哪一轮。旧恢复只看最后一份暂停快照，却把它套到所有
   * 历史写操作上，后续轮次空快照会误清上一轮的真实未知副作用。
   * `undefined` 为旧调用兼容（不按轮次过滤）；`null` 表示无法确认轮次，
   * 此时不应用快照结论。
   */
  observedRoundId?: string | null;
  /** 测试注入；默认读取文件系统。 */
  exists?: (absolutePath: string) => Promise<boolean>;
  /** 测试注入；默认读取文件并算 sha256。读不到返回 null。 */
  hashOf?: (absolutePath: string) => Promise<string | null>;
}

function resolvePath(workspaceRoot: string | undefined, file: string): string | null {
  if (!workspaceRoot) return file;
  const root = path.resolve(workspaceRoot);
  const absolute = path.isAbsolute(file) ? path.resolve(file) : path.resolve(root, file);
  const relative = path.relative(root, absolute);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return null;
  }
  return absolute;
}

async function defaultExists(absolutePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(absolutePath);
    return stat.isFile() || stat.isDirectory();
  } catch {
    return false;
  }
}

async function defaultHashOf(absolutePath: string): Promise<string | null> {
  try {
    const buffer = await fs.readFile(absolutePath);
    return createHash('sha256').update(buffer).digest('hex');
  } catch {
    return null;
  }
}

function checksOf(entry: SideEffectEntry): SideEffectCheck[] {
  if (entry.checks && entry.checks.length > 0) return entry.checks;
  return entry.paths.map(path => ({ path, expectation: 'present' as const }));
}

/**
 * 按报告/事件/journal 核对副作用。不改文件、不重做写操作；失败也不抛给调用方，
 * 返回 `needs_reconciliation` 让恢复流程要求人工确认。
 *
 * 关键区别：
 * - 报告/事件里的写操作：路径存在即可 `applied`，没有 hash 就不声称内容一致；
 * - journal 意图：只有 hash 对上才算内容已核对；路径不存在/仍是写前版本才可安全重试；
 * - 删除：路径应当消失；删除意图与现状一致也不能直接当成「这一步删的」。
 */
export async function reconcileSideEffects(
  entries: readonly SideEffectEntry[],
  options: ReconcileSideEffectsOptions = {}
): Promise<SideEffectLedger> {
  const exists = options.exists ?? defaultExists;
  const hashOf = options.hashOf ?? defaultHashOf;
  const checked: SideEffectEntry[] = [];
  const observedRoundId = options.observedRoundId;
  const inObservedRound = (entry: SideEffectEntry): boolean => {
    if (observedRoundId === undefined) return true;
    return observedRoundId !== null && entry.roundId === observedRoundId;
  };
  // 有路径记录的条目能解释本轮观测到的改动；解释不了的才可能来自无路径调用。
  const knownPaths = entries
    .filter(inObservedRound)
    .flatMap(entry => checksOf(entry).map(check => check.path));
  const unexplained = (options.observedChanges ?? [])
    .filter(change => !knownPaths.some(known =>
      sameWorkspacePath(known, change, options.workspaceRoot)
    ));
  const noUnexplainedChange = options.observedChanges !== undefined && unexplained.length === 0;
  for (const entry of entries) {
    const checks = checksOf(entry);
    if (checks.length === 0) {
      // 无路径的副作用（点击、打开应用、MCP、终端、进程信号等）即使工作区
      // 快照为空也不能证明“没发生”。空快照只对工作区文件有解释力。
      if (MUTATING_TOOL_SET.has(entry.tool)) {
        const generic = '这一步可能改变工作区外的状态，但没有可核对路径；不能按空快照放行或自动重试';
        const source = entry.detail?.trim() ?? '';
        checked.push({
          ...entry,
          status: 'needs_reconciliation',
          resolution: 'unknown',
          retrySafe: false,
          // 保留来源说明，同时补上统一恢复口径：暂停时它可能是“在途、报告
          // 未落”，恢复时仍要知道为什么空快照不能证明没有副作用。
          detail: source && source !== generic ? `${source}；${generic}` : generic
        });
      } else if (noUnexplainedChange && inObservedRound(entry)) {
        checked.push({
          ...entry,
          status: 'applied',
          resolution: 'not_executed',
          retrySafe: false,
          detail: options.observedChanges!.length === 0
            ? '本轮工作区快照没有变化：这一步没有产生可观察的副作用'
            : '本轮观测到的改动都能归到其它已核对步骤：这一步没有产生额外副作用'
        });
      } else {
        checked.push({ ...entry, status: 'needs_reconciliation', resolution: 'unknown' });
      }
      continue;
    }

    let expectedMissing = false;
    let absentButPresent = false;
    let hashMismatch = false;
    let hashExpected = 0;
    let hashChecked = 0;
    let uncheckedPresent = false;
    let unprovenWrite = false;
    let unsafePath = false;
    let observedSha256: string | undefined;
    let retrySafe = entry.retrySafe === true;
    let onlyAbsentChecks = true;

    for (const check of checks) {
      const absolute = resolvePath(options.workspaceRoot, check.path);
      if (absolute === null) {
        unsafePath = true;
        continue;
      }
      const present = await exists(absolute);
      if (check.expectation === 'absent') {
        if (present) absentButPresent = true;
        continue;
      }
      onlyAbsentChecks = false;
      if (!present) {
        expectedMissing = true;
        continue;
      }
      if (check.sha256) {
        hashExpected += 1;
        const actual = await hashOf(absolute);
        if (actual) observedSha256 = actual;
        if (actual && actual === check.sha256) {
          if (check.previousSha256 && check.sha256 === check.previousSha256) {
            // 记录的“写后 hash”与写前相同：文件既没变，也不能证明编辑发生过。
            unprovenWrite = true;
            if (entry.intent) retrySafe = true;
          } else {
            hashChecked += 1;
          }
        } else if (actual && check.previousSha256 && actual === check.previousSha256) {
          // 文件仍是写前版本：不能证明写后内容，也不能算这次编辑已完成。
          unprovenWrite = true;
          if (entry.intent) retrySafe = true;
        } else {
          hashMismatch = true;
        }
      } else if (check.previousSha256) {
        const actual = await hashOf(absolute);
        if (actual) observedSha256 = actual;
        if (actual && actual === check.previousSha256) {
          // 文件仍是写前版本：既不能证明这一步执行过，也不能证明写后内容。
          // 派发意图可据此安全重试；已经声称跑过的记录仍必须待人工核对。
          unprovenWrite = true;
          if (entry.intent) retrySafe = true;
        } else {
          hashMismatch = true;
        }
      } else {
        uncheckedPresent = true;
      }
    }

    const contentChecked = hashExpected > 0 && hashChecked === hashExpected;
    let status: SideEffectEntry['status'];
    let resolution: SideEffectEntry['resolution'];
    let detail: string;
    let nextRetrySafe = retrySafe;

    if (unsafePath) {
      status = 'needs_reconciliation';
      resolution = 'conflict';
      nextRetrySafe = false;
      detail = '记录路径越出当前工作区，不能读取或重放该副作用';
    } else if (hashMismatch || absentButPresent) {
      status = 'needs_reconciliation';
      resolution = 'conflict';
      nextRetrySafe = false;
      detail = hashMismatch
        ? '路径存在但内容 hash 与记录不一致；不能视为已完成写入'
        : '记录为应当删除的路径仍然存在；不能视为已完成删除';
    } else if (expectedMissing) {
      status = 'missing';
      if (entry.intent) {
        resolution = 'not_executed';
        nextRetrySafe = true;
        detail = '派发意图已落库，但目标路径不存在；未发现写入，可安全重试';
      } else {
        resolution = 'conflict';
        detail = '记录过的路径在恢复时不存在；不能视为已完成写入';
      }
    } else if (entry.intent && retrySafe) {
      status = 'needs_reconciliation';
      resolution = 'not_executed';
      detail = '文件仍是派发前读取的版本，未发现写入；可安全重试';
    } else if (entry.intent && onlyAbsentChecks) {
      status = 'needs_reconciliation';
      resolution = 'unknown';
      nextRetrySafe = false;
      detail = '删除意图与现状一致，但无法证明是该步骤删除的；需人工核对';
    } else if (unprovenWrite) {
      status = 'needs_reconciliation';
      resolution = 'conflict';
      nextRetrySafe = false;
      detail = '文件仍是写前版本，不能证明该步骤已执行；需人工核对后再决定是否重试';
    } else if (entry.intent && !contentChecked && uncheckedPresent) {
      status = 'needs_reconciliation';
      resolution = 'unknown';
      nextRetrySafe = false;
      detail = '目标路径存在，但派发意图没有内容 hash；不能按路径存在认定写入完成';
    } else {
      status = 'applied';
      resolution = 'completed';
      detail = contentChecked
        ? '文件内容 hash 与记录一致'
        : '路径存在；未记录内容 hash，不能声称内容一致';
    }

    checked.push({
      ...entry,
      status,
      resolution,
      retrySafe: nextRetrySafe,
      ...(contentChecked ? { contentChecked: true } : {}),
      ...(observedSha256 ? { observedSha256 } : {}),
      detail
    });
  }

  return {
    entries: checked,
    applied: checked.filter(item => item.status === 'applied').length,
    missing: checked.filter(item => item.status === 'missing').length,
    needsReconciliation: checked.filter(item => item.status === 'needs_reconciliation').length,
    resolutions: {
      completed: checked.filter(item => item.resolution === 'completed').length,
      not_executed: checked.filter(item => item.resolution === 'not_executed').length,
      conflict: checked.filter(item => item.resolution === 'conflict').length,
      unknown: checked.filter(item => item.resolution === 'unknown').length
    },
    checkedAt: Date.now()
  };
}
