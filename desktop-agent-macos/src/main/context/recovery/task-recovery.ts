/**
 * 任务恢复（LT-P5-03/04）。
 *
 * 只按 Journal 活动指针恢复；摘要只作为数据交给下一轮，不当作执行事实。
 * 来源归档缺失/hash 不匹配 → stale，任务留在 interrupted 等人处理。
 */

import type { AgentEvent, AgentTask, ExecutionReport } from '../../../shared/contracts';
import { ecoCompatibilityFromEvents, parseEcoEvidenceRef, type EcoCheckpointRef } from '../../../shared/eco';
import type {
  ContextCheckpoint,
  ContextCompactionStatus,
  ContextOwner,
  ContextSummary,
  SideEffectLedger
} from '../../../shared/context';
import {
  ContextCheckpointStaleError,
  recoverContext
} from '../checkpoint/commit';
import type { ContextArchiveStore } from '../checkpoint/archive';
import type { ContextCheckpointStore } from '../checkpoint/store';
import {
  collectReportedAndInFlightSideEffects,
  reconcileSideEffects
} from './side-effects';
import {
  completedFromJournal,
  journalAuthorizationMismatch,
  selectJournalStepsForTask,
  type AgentJournalSnapshot,
  type AgentJournalStep,
  type JournalCompletedStep
} from './agent-journal';

/**
 * 恢复结论。
 *
 * 「检查点有效」不等于「上下文仍然成立」：目标、任务结构、ECO 版本、
 * 贡献快照任何一个变了，都不能拿旧结论继续做正式决策。所以把恢复拆成
 * 可判定的几档，而不是一个 recovered 通吃。
 */
export type TaskRecoveryStatus =
  | 'none'
  | 'recovered'
  /** 检查点能读，但工程上下文已过期：必须重新采集后才能正式裁决。 */
  | 'needs_context_refresh'
  /** 目标或任务结构发生实质变化：要局部重规划，不能接着跑旧步骤。 */
  | 'needs_replan'
  | 'stale'
  | 'blocked';

export interface TaskRecoveryResult {
  status: TaskRecoveryStatus;
  /** 检查点钉住的 ECO 是否仍兼容；缺省表示没有 ECO 引用可核对。 */
  eco?: { ok: boolean; reason: string };
  /** 检查点里钉住的 ECO 引用原文；调用方可以据此做版本链核对（P1-05）。 */
  ecoRef?: EcoCheckpointRef;
  /** 目标/任务版本兼容性；缺省表示检查点里没有对应引用。 */
  goal?: { ok: boolean; reason: string };
  /** 派发时的源/权限/工作目录是否仍与当前任务一致。 */
  authorization?: { ok: boolean; reason: string };
  /** 这次恢复用的指针来自任务字段还是事件流重放；M2-1 要求路径可观测。 */
  pointerSource?: TaskPointerSource;
  checkpointId?: string;
  contextId?: string;
  compactionStatus?: ContextCompactionStatus;
  summary?: ContextSummary;
  ledger?: SideEffectLedger;
  /** Runtime journal 的步骤证据；恢复判定靠它补主事件流看不到的窗口。 */
  journal?: {
    steps: AgentJournalStep[];
    completed: JournalCompletedStep[];
  };
  reason?: string;
}

export interface RecoverTaskDeps {
  store: ContextCheckpointStore;
  archive: ContextArchiveStore;
  /** 读任务事件流：ECO 兼容性靠重放最后的 eco.context.prepared 得到。 */
  eventsForTask?: (taskId: string) => readonly AgentEvent[];
  /** 读 Runtime 自己的步骤流水；缺省表示宿主没注入，只按主 Journal 恢复。 */
  agentJournal?: () => Promise<AgentJournalSnapshot>;
}

export function taskContextOwner(task: AgentTask): ContextOwner {
  const runId = task.runId ?? task.taskId;
  return { ownerType: 'agent-task', ownerId: task.taskId, taskId: task.taskId, runId };
}

export type TaskPointerSource = 'task-fields' | 'events-replay';

/** Journal 活动指针（来自任务字段或事件流重放）+ 来源标记。 */
export interface ResolvedTaskPointer {
  contextId: string;
  checkpointId: string;
  activeRunId: string;
  source: TaskPointerSource;
}

/**
 * 解析恢复用的活动指针。
 *
 * 优先任务字段：Journal 提交事务把 contextId/checkpointId/activeRunId 一次写全，
 * 这三项就是权威指针。字段缺（半套写入、事件落库后进程被杀）才退到事件流重放，
 * 取最后一条带完整 contextId+checkpointId 的检查点事件。activeRunId 只存在于任务
 * 字段里，事件带就用事件、不带就按当前 run 补，并在 source 上如实标记，
 * 让调用方知道这次靠的是重放而不是落库指针。
 */
export function resolveTaskPointer(
  task: AgentTask,
  eventsForTask: (taskId: string) => readonly AgentEvent[]
): ResolvedTaskPointer | null {
  const runId = task.runId ?? task.taskId;
  if (task.checkpointId && task.contextId) {
    return {
      contextId: task.contextId,
      checkpointId: task.checkpointId,
      activeRunId: task.activeRunId ?? runId,
      source: 'task-fields'
    };
  }
  const events = eventsForTask(task.taskId);
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    let contextId: string | null = null;
    let checkpointId: string | null = null;
    let eventRunId: string | null = null;
    if (event.type === 'context.checkpoint.paused' && event.taskId === task.taskId) {
      contextId = event.contextId ?? null;
      checkpointId = event.checkpointId ?? null;
      eventRunId = event.activeRunId ?? null;
    } else if (
      event.type === 'context.event' &&
      event.taskId === task.taskId &&
      event.event === 'context.compaction.committed'
    ) {
      contextId = event.context.contextId || null;
      checkpointId = event.context.checkpointId ?? null;
    }
    if (!contextId || !checkpointId) continue;
    return {
      contextId,
      checkpointId,
      activeRunId: eventRunId ?? runId,
      source: 'events-replay'
    };
  }
  return null;
}

/**
 * 恢复任务上下文。
 *
 * - 任务字段与事件流都拿不到指针：`none`，调用方保持原行为；
 * - 指针/hash/归档有效：`recovered`（来源见 pointerSource）；
 * - 检查点损坏或 runId 不一致：`stale`，不返回半可用摘要。
 */
export async function recoverTaskContext(
  task: AgentTask,
  reports: readonly ExecutionReport[],
  deps: RecoverTaskDeps
): Promise<TaskRecoveryResult> {
  // Runtime journal 补主事件流看不到的两个窗口：
  // 1) 意图已落库、step.started 还没发出（F01）；
  // 2) 文件已写、结果还没落库，或结果已落库、主完成游标没推进（F02/F03）。
  // 读坏了不能当成「什么都没发生」放行；文件不存在则是正常的新任务/未执行。
  const journalSnapshot = deps.agentJournal
    ? await deps.agentJournal()
    : { steps: [], reason: 'missing' as const };
  const journalSteps = selectJournalStepsForTask(journalSnapshot.steps, task);

  // 账本必须和暂停时同一套口径：只看报告会把「起了但没落报告」的写操作当成
  // 没有副作用。SIGKILL 恰好留的就是这种步骤，而 M2-2 的续跑门槛正是靠
  // needsReconciliation==0 放行——漏记就等于拿着一个假「无缺口」直接续跑。
  const taskEvents = deps.eventsForTask?.(task.taskId) ?? [];
  // 暂停时应用已算过本轮快照差并落进事件：恢复沿用同一份观测，
  // 不重新推断，也不因为进程重启而丢失。
  const observed = [...taskEvents].reverse().reduce<{
    roundId: string | null;
    changes: string[];
  } | undefined>((found, event) => {
    if (found) return found;
    if (event.type !== 'context.checkpoint.paused') return found;
    if (!Array.isArray(event.roundChangedPaths)) return found;
    return {
      roundId: event.roundId ?? null,
      changes: event.roundChangedPaths
    };
  }, undefined);
  const ledger = await reconcileSideEffects(
    collectReportedAndInFlightSideEffects({
      reports,
      events: taskEvents,
      journalSteps,
      workspaceRoot: task.workspaceRoot
    }),
    {
      workspaceRoot: task.workspaceRoot,
      ...(observed
        ? {
            observedChanges: observed.changes,
            observedRoundId: observed.roundId
          }
        : {})
    }
  );
  const journal = journalSteps.length > 0
    ? { steps: journalSteps, completed: completedFromJournal(journalSteps, ledger) }
    : undefined;
  const withJournal = journal ? { journal } : {};

  // journal 内容读坏了：保留一份显式缺口，不能让恢复把未知当成干净。
  if (journalSnapshot.reason === 'unreadable') {
    return {
      status: 'blocked',
      ledger: {
        ...ledger,
        entries: [
          ...ledger.entries,
          {
            stepId: 'journal',
            tool: 'agent-journal',
            paths: [],
            status: 'needs_reconciliation',
            detail: `Runtime 步骤流水无法读取：${journalSnapshot.error ?? '内容损坏'}`
          }
        ],
        needsReconciliation: ledger.needsReconciliation + 1
      },
      ...withJournal,
      reason: `Runtime 步骤流水无法读取：${journalSnapshot.error ?? '内容损坏'}`
    };
  }

  const owner = taskContextOwner(task);
  const pointer = resolveTaskPointer(task, taskId => deps.eventsForTask?.(taskId) ?? []);
  if (!pointer) return { status: 'none', ledger, ...withJournal, reason: '任务字段与事件流都没有检查点指针' };

  try {
    const prepared = await recoverContext(
      { owner, runId: owner.runId, pointer },
      deps
    );
    if (!prepared) {
      return {
        status: 'none',
        pointerSource: pointer.source,
        ledger,
        ...withJournal,
        reason: '检查点活动指针与当前 runId 不一致'
      };
    }
    const checkpoint = await deps.store.find(owner, pointer.checkpointId);
    const ecoRefs = (checkpoint?.evidenceRefs ?? [])
      .map(parseEcoEvidenceRef)
      .filter((item): item is EcoCheckpointRef => item !== null);
    const lastEco = ecoRefs.at(-1);
    // 目标版本变了：检查点本身没问题，但它描述的是一份旧目标下的任务，
    // 继续按旧步骤跑只会做错事。这一档必须大于「上下文刷新」——刷新上下文
    // 解决不了「要做的东西变了」。
    const taskGoalVersion = task.goalVersion;
    if (
      lastEco?.goalVersion !== undefined &&
      taskGoalVersion !== undefined &&
      lastEco.goalVersion !== taskGoalVersion
    ) {
      return {
        status: 'needs_replan',
        pointerSource: pointer.source,
        checkpointId: pointer.checkpointId,
        contextId: pointer.contextId,
        compactionStatus: prepared.compactionStatus,
        ...(checkpoint ? { summary: checkpoint.summary } : {}),
        ...(lastEco ? { ecoRef: lastEco } : {}),
        goal: {
          ok: false,
          reason: `检查点基于目标 v${String(lastEco.goalVersion)}，当前任务目标 v${String(taskGoalVersion)}`
        },
        ledger,
        ...withJournal,
        reason: '目标版本已变化：需要按当前目标重新规划，不能沿用旧分解与旧结论'
      };
    }
    // 源/权限/工作目录在派发之后被改过：旧步骤是在另一套授权下跑的，
    // 不能拿它继续写。目标版本检查优先；这一档落在 needs_replan，
    // 让调用方按当前任务重新规划，而不是直接续跑。
    const authorizationReason = journalAuthorizationMismatch(journalSteps, task);
    if (authorizationReason) {
      return {
        status: 'needs_replan',
        pointerSource: pointer.source,
        checkpointId: pointer.checkpointId,
        contextId: pointer.contextId,
        compactionStatus: prepared.compactionStatus,
        ...(checkpoint ? { summary: checkpoint.summary } : {}),
        ...(lastEco ? { ecoRef: lastEco } : {}),
        authorization: { ok: false, reason: authorizationReason },
        ledger,
        ...withJournal,
        reason: `派发时的授权/源与当前任务不一致：${authorizationReason}`
      };
    }
    const eco = lastEco && deps.eventsForTask
      ? ecoCompatibilityFromEvents({
          saved: lastEco,
          workId: task.taskId,
          events: deps.eventsForTask(task.taskId)
        })
      : null;
    // 检查点能读，但上下文过期：不假装 recovered。任务可以恢复，前提是
    // 先重新采集工程上下文；正式角色在这之前一律不派。
    if (eco && !eco.ok) {
      return {
        status: 'needs_context_refresh',
        pointerSource: pointer.source,
        checkpointId: pointer.checkpointId,
        contextId: pointer.contextId,
        compactionStatus: prepared.compactionStatus,
        ...(checkpoint ? { summary: checkpoint.summary } : {}),
        ...(lastEco ? { ecoRef: lastEco } : {}),
        eco: { ok: false, reason: eco.reason },
        ledger,
        ...withJournal,
        reason: `检查点有效，但工程上下文不兼容：${eco.reason}`
      };
    }
    return {
      status: 'recovered',
      pointerSource: pointer.source,
      checkpointId: pointer.checkpointId,
      contextId: pointer.contextId,
      compactionStatus: prepared.compactionStatus,
      ...(checkpoint ? { summary: checkpoint.summary } : {}),
      ...(lastEco ? { ecoRef: lastEco } : {}),
      ...(eco ? { eco: { ok: eco.ok, reason: eco.reason } } : {}),
      ledger,
      ...withJournal
    };
  } catch (error) {
    const reason = error instanceof ContextCheckpointStaleError
      ? error.message
      : error instanceof Error ? error.message : String(error);
    return {
      status: 'stale',
      pointerSource: pointer.source,
      checkpointId: pointer.checkpointId,
      contextId: pointer.contextId,
      ledger,
      ...withJournal,
      reason
    };
  }
}

/** 恢复摘要只作为数据附在继续请求里；明确标注来源与 certainty 限制。 */
export function recoveryPromptData(result: TaskRecoveryResult): string {
  if (
    result.status !== 'recovered' &&
    result.status !== 'needs_context_refresh' &&
    result.status !== 'needs_replan'
  ) {
    return '';
  }
  const lines = [
    '上次上下文检查点（模型生成的摘要，不是执行事实；恢复以执行报告与工作区为准）：',
    JSON.stringify(result.summary ?? null, null, 2)
  ];
  if (result.pointerSource === 'events-replay') {
    lines.push(
      '',
      '指针来源：任务字段缺失，本次由事件流最后一条检查点事件重建。已落库事实以此为准，涉及目标版本与任务树 revision 时按当前任务记录重新核对。'
    );
  }
  if (result.status === 'needs_replan') {
    const label = result.goal ? '目标已变化' : '授权/源已变化';
    lines.push(
      '',
      `${label}（${result.goal?.reason ?? result.authorization?.reason ?? '版本不一致'}）：按当前目标重新规划，不得沿用旧分解、旧计划或旧结论；已经确认真实存在的产物可以作为现状，但要重新核验。`
    );
  }
  if (result.status === 'needs_context_refresh') {
    lines.push(
      '',
      `工程上下文已过期（${result.eco?.reason ?? 'ECO 版本不兼容'}）：先重新读取相关文件、依赖与配置，再规划；本次不得沿用旧上下文做正式设计或裁决。`
    );
  }
  const ledger = result.ledger;
  if (ledger) {
    lines.push(
      '',
      `副作用核对：仍存在 ${String(ledger.applied)}，缺失 ${String(ledger.missing)}，需人工核对 ${String(ledger.needsReconciliation)}。`
    );
    for (const entry of ledger.entries.slice(0, 20)) {
      lines.push(`- [${entry.status}] ${entry.stepId} ${entry.tool} ${entry.paths.join(', ')}`);
    }
  }
  const journal = result.journal;
  if (journal && journal.steps.length > 0) {
    lines.push(
      '',
      `Runtime 步骤流水：${String(journal.steps.length)} 条；已证明完成 ${String(journal.completed.length)} 条。`
    );
    for (const step of journal.steps.slice(0, 20)) {
      lines.push(`- [${step.status}] ${step.stepId} ${step.tool}`);
    }
  }
  return lines.join('\n');
}

export function checkpointOf(
  result: TaskRecoveryResult,
  store: ContextCheckpointStore,
  owner: ContextOwner
): Promise<ContextCheckpoint | null> {
  if (!result.checkpointId) return Promise.resolve(null);
  return store.find(owner, result.checkpointId);
}
