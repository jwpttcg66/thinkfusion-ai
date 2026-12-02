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
import type { AgentEvent, ExecutionReport, StepResult } from '../../../shared/contracts';
import type {
  SideEffectCheck,
  SideEffectEntry,
  SideEffectLedger
} from '../../../shared/context';
import type { AgentJournalStep } from './agent-journal';
import {
  checksForTool,
  OPAQUE_WRITE_TOOLS,
  PATH_WRITE_TOOLS,
  pathsFromArgs,
  sideEffectKey
} from './side-effect-expectations';

export { sideEffectKey } from './side-effect-expectations';

function pathsOf(result: StepResult): string[] {
  return pathsFromArgs(result.args ?? {});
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
    if (!PATH_WRITE_TOOLS.has(tool) && !OPAQUE_WRITE_TOOLS.has(tool)) continue;
    started.set(keyOf(event), {
      stepId: event.stepId,
      roundId: event.roundId ?? '',
      tool,
      args: event.args ?? {},
      paths: pathsFromArgs(event.args)
    });
  }

  const reportedKeys = new Set((reported ?? []).map(sideEffectKey));

  return [...started.values()]
    .filter(item => !reportedKeys.has(sideEffectKey(item)))
    .map(item => ({
      stepId: item.stepId,
      ...(item.roundId ? { roundId: item.roundId } : {}),
      tool: item.tool,
      paths: item.paths,
      ...(checksForTool(item.tool, item.args).length > 0
        ? { checks: checksForTool(item.tool, item.args) }
        : {}),
      status: 'needs_reconciliation' as const,
      intent: false,
      detail: item.paths.length > 0
        ? '暂停或中断时这一步在途、报告未落；它记录的路径必须人工核对'
        : '暂停或中断时这一步在途、报告未落，也没有可核对路径'
    }));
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
  /**
   * Runtime journal 里的派发意图/失败行。只补主事件流看不到的窗口：
   * 同一 roundId+stepId 已经有报告或 step.started 时以主 Journal 为准。
   */
  journalSteps?: readonly AgentJournalStep[];
}): SideEffectEntry[] {
  const entries = collectSideEffects(input.reports);
  const merged = [...entries, ...collectInFlightSideEffects(input.events, entries)];
  if (!input.journalSteps || input.journalSteps.length === 0) return merged;
  const known = new Set(merged.map(sideEffectKey));
  const fromJournal = collectJournalSideEffects(input.journalSteps)
    .filter(entry => !known.has(sideEffectKey(entry)));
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
    .filter(step => step.status !== 'COMPLETED')
    .map(step => {
      const paths = pathsFromArgs(step.args);
      const checks = checksForTool(step.tool, step.args, step.result);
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

/** 从全部轮次报告提取待核对项；同一 step 只保留一条。 */
export function collectSideEffects(reports: readonly ExecutionReport[]): SideEffectEntry[] {
  const entries = new Map<string, SideEffectEntry>();
  const reportPaths = new Set<string>();

  for (const report of reports) {
    for (const result of report.results) {
      const tool = String(result.tool);
      const paths = pathsOf(result);
      const writes = PATH_WRITE_TOOLS.has(tool);
      const opaque = OPAQUE_WRITE_TOOLS.has(tool);
      for (const file of paths) reportPaths.add(file);
      // 只读工具即使带 path 也不是副作用；把 fs.readFile 当写操作会让
      // 恢复报告凭空多出 missing。
      if (!writes && !opaque) continue;
      // 暂停/取消时没轮到的步骤会以 skipped + 原参数落进报告（见 agent 主循环）。
      // 这一步本轮没动过手，把它的目标路径当成「记录过的改动已消失」判成 missing，
      // 等于用一份根本没执行的清单挡住续跑——M2-2 真机上「暂停→重启」必然重规划。
      // 带 reusedFrom 的 skipped 是「上一轮真写过、本轮不再重跑」，路径要照常核对。
      if (result.status === 'skipped' && !result.reusedFrom) continue;

      const key = `${report.roundId}:${result.stepId}`;
      // 已报告完成/复用的步骤按路径核对即可：后续步骤可能合法地改同一个文件，
      // 拿它当时的 hash 对最终工作区会把「已完成」误判成「写坏了」。
      // 结果未知的失败/在途步骤才需要内容 hash 核对。
      const withContentHash = result.status !== 'completed' && result.status !== 'skipped';
      const checks = checksForTool(
        tool,
        result.args ?? {},
        withContentHash ? result.result : undefined,
        { contentHash: withContentHash }
      );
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

    const changed = report.verification?.changedPaths ?? [];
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
  /** 测试注入；默认读取文件系统。 */
  exists?: (absolutePath: string) => Promise<boolean>;
  /** 测试注入；默认读取文件并算 sha256。读不到返回 null。 */
  hashOf?: (absolutePath: string) => Promise<string | null>;
}

function resolvePath(workspaceRoot: string | undefined, file: string): string {
  return path.isAbsolute(file) || !workspaceRoot ? file : path.join(workspaceRoot, file);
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
  for (const entry of entries) {
    const checks = checksOf(entry);
    if (checks.length === 0) {
      checked.push({ ...entry, status: 'needs_reconciliation' });
      continue;
    }

    let expectedMissing = false;
    let absentButPresent = false;
    let hashMismatch = false;
    let hashExpected = 0;
    let hashChecked = 0;
    let uncheckedPresent = false;
    let observedSha256: string | undefined;
    let retrySafe = entry.retrySafe === true;
    let onlyAbsentChecks = true;

    for (const check of checks) {
      const absolute = resolvePath(options.workspaceRoot, check.path);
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
        if (actual && actual === check.sha256) hashChecked += 1;
        else hashMismatch = true;
      } else if (check.previousSha256) {
        const actual = await hashOf(absolute);
        if (actual) observedSha256 = actual;
        if (actual && actual === check.previousSha256) {
          // 文件仍是写前版本：这一步没有改动它。只有派发意图能据此判定可重试；
          // 报告/事件已经说明工具跑过，不能拿写前 hash 反推「没执行」。
          if (entry.intent) retrySafe = true;
          else uncheckedPresent = true;
        } else {
          hashMismatch = true;
        }
      } else {
        uncheckedPresent = true;
      }
    }

    const contentChecked = hashExpected > 0 && hashChecked === hashExpected;
    let status: SideEffectEntry['status'];
    let detail: string;
    let nextRetrySafe = retrySafe;

    if (hashMismatch || absentButPresent) {
      status = 'needs_reconciliation';
      nextRetrySafe = false;
      detail = hashMismatch
        ? '路径存在但内容 hash 与记录不一致；不能视为已完成写入'
        : '记录为应当删除的路径仍然存在；不能视为已完成删除';
    } else if (expectedMissing) {
      status = 'missing';
      if (entry.intent) {
        nextRetrySafe = true;
        detail = '派发意图已落库，但目标路径不存在；未发现写入，可安全重试';
      } else {
        detail = '记录过的路径在恢复时不存在；不能视为已完成写入';
      }
    } else if (entry.intent && retrySafe) {
      status = 'needs_reconciliation';
      detail = '文件仍是派发前读取的版本，未发现写入；可安全重试';
    } else if (entry.intent && onlyAbsentChecks) {
      status = 'needs_reconciliation';
      nextRetrySafe = false;
      detail = '删除意图与现状一致，但无法证明是该步骤删除的；需人工核对';
    } else if (entry.intent && !contentChecked && uncheckedPresent) {
      status = 'needs_reconciliation';
      nextRetrySafe = false;
      detail = '目标路径存在，但派发意图没有内容 hash；不能按路径存在认定写入完成';
    } else {
      status = 'applied';
      detail = contentChecked
        ? '文件内容 hash 与记录一致'
        : '路径存在；未记录内容 hash，不能声称内容一致';
    }

    checked.push({
      ...entry,
      status,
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
    checkedAt: Date.now()
  };
}
