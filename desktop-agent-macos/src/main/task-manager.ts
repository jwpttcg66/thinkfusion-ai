import { randomUUID } from 'node:crypto';
import type {
  AgentEvent,
  AgentRound,
  AgentTask,
  PermissionPreset,
  TaskStatus
} from '../shared/contracts';
import { AgentStore } from './store';
import { codingStateFor } from '../shared/coding-workflow';
import { budgetStateOf, canOpenRound, extendTaskBudget, normalizeTaskBudget } from '../shared/task-budget';
import { autoContinueOf } from '../shared/task-continue';
import { aggregateModelCallUsage } from '../shared/model-call-accounting';
import type { BudgetState, TaskBudget } from '../shared/task-budget';
import { isEffectiveExecutionPolicy, type EffectiveExecutionPolicy } from '../shared/execution-policy';
import {
  nativeActionId,
  type NativeActionRecord,
  type NativeActionSettlement,
  type NativeActionState,
  type NativeActionTrigger,
  type NativeInstructionRecord
} from '../shared/native-action';

/** Transitions the spec allows. Anything else is a bug, not a warning. */
const ALLOWED: Record<TaskStatus, TaskStatus[]> = {
  created: ['planning', 'paused', 'interrupted', 'budget_exhausted', 'blocked', 'failed', 'cancelled'],
  // planning -> completed covers "planner says the task is already done" before
  // any local step ran; the orchestrator still checks for pending rounds first.
  // planning -> awaiting_clarification covers "the planner needs an answer";
  // nothing moves again until the user supplies one.
  planning: ['plan_ready', 'awaiting_clarification', 'executing', 'paused', 'interrupted', 'budget_exhausted', 'blocked', 'completed', 'failed', 'cancelled'],
  // Answering starts a new round, so it re-enters planning. There is no path
  // from here to anything else: a question that is not answered cannot be
  // executed, approved or skipped.
  awaiting_clarification: ['planning', 'paused', 'interrupted', 'blocked', 'failed', 'cancelled'],
  // 完全权限的计划由编排器直接批准执行，不经过 awaiting_approval；
  // 需要人确认的档位仍先到 awaiting_approval。
  plan_ready: ['awaiting_approval', 'executing', 'paused', 'interrupted', 'blocked', 'failed', 'cancelled'],
  awaiting_approval: ['executing', 'paused', 'interrupted', 'blocked', 'failed', 'cancelled'],
  executing: ['verifying', 'paused', 'interrupted', 'budget_exhausted', 'blocked', 'failed', 'cancelled'],
  verifying: ['report_pending', 'paused', 'interrupted', 'budget_exhausted', 'blocked', 'failed', 'cancelled'],
  report_pending: ['awaiting_next_round', 'paused', 'interrupted', 'budget_exhausted', 'blocked', 'completed', 'failed', 'cancelled'],
  // completed 这条是 M3-4 的用户出口：判定要开下一轮、但用户关了无人值守时，任务停在这里
  // 且手里已经有一份报告。缺这条边的话，「不再做一轮」只剩两条路——要么白烧一整轮模型
  // 去够 report_pending 的收口按钮，要么点取消把已交付的东西记成没交付。
  awaiting_next_round: ['planning', 'paused', 'interrupted', 'budget_exhausted', 'blocked', 'completed', 'failed', 'cancelled'],
  pause_requested: ['pausing', 'paused', 'interrupted', 'cancel_requested', 'cancelled', 'failed'],
  pausing: ['paused', 'interrupted', 'cancel_requested', 'cancelled', 'failed'],
  cancel_requested: ['cancelling', 'cancelled', 'interrupted', 'paused', 'failed'],
  cancelling: ['cancelled', 'interrupted', 'failed'],
  // paused/interrupted/blocked → budget_exhausted：恢复（resume）时才发现轮数已见底，
  // 这条落点必须可达，否则又只能退回 `failed` 那个接不回去的终态。
  paused: ['planning', 'plan_ready', 'awaiting_clarification', 'awaiting_approval', 'executing', 'verifying', 'report_pending', 'awaiting_next_round', 'budget_exhausted', 'blocked', 'failed', 'cancelled'],
  interrupted: ['planning', 'plan_ready', 'awaiting_clarification', 'awaiting_approval', 'executing', 'verifying', 'report_pending', 'awaiting_next_round', 'budget_exhausted', 'blocked', 'failed', 'cancelled'],
  // 这两个落点也吃 `interrupted`：停在「等预算」或「等你处理」的任务上，在途那一轮的
  // promise 还活着，通道断了照样会走 fail() 的分类落点。缺这条边时 transition 抛错，
  // fail() 的兜底就把一条还能接回去的通道故障写成了终态——正是 M3-4d 要堵的口。
  // 预算/阻塞信息不会因此丢掉：resume() 会重读门禁与前置条件，再把它送回原落点
  // （`interrupted -> budget_exhausted` / `blocked` 本来就是允许的）。
  budget_exhausted: ['planning', 'plan_ready', 'awaiting_clarification', 'awaiting_approval', 'executing', 'verifying', 'report_pending', 'awaiting_next_round', 'interrupted', 'blocked', 'failed', 'cancelled'],
  blocked: ['planning', 'plan_ready', 'awaiting_clarification', 'awaiting_approval', 'executing', 'verifying', 'report_pending', 'awaiting_next_round', 'interrupted', 'budget_exhausted', 'failed', 'cancelled'],
  // 完成后可以追加聊天，在同一个任务里继续：先回到“下一轮开始前”，再进 planning。
  // 已取消的任务不自动复活，用户要接着做就新开对话。
  completed: ['awaiting_next_round'],
  failed: ['awaiting_next_round'],
  cancelled: []
};

// 任何未结束状态都可以提出暂停/取消；请求态再由 Runtime 回执推进到实际态。
for (const from of [
  'planning', 'awaiting_clarification', 'plan_ready', 'awaiting_approval', 'executing',
  'verifying', 'report_pending', 'awaiting_next_round', 'paused', 'interrupted',
  'budget_exhausted', 'blocked', 'pause_requested', 'pausing', 'cancel_requested'
] as const) {
  ALLOWED[from].push('cancel_requested');
  if (from !== 'cancel_requested') ALLOWED[from].push('pause_requested');
}

export const TERMINAL: TaskStatus[] = ['completed', 'failed', 'cancelled'];

export class TaskManager {
  constructor(
    private readonly store: AgentStore,
    private readonly emit: (event: AgentEvent) => void
  ) {}

  create(input: {
    prompt: string;
    permissionPreset: PermissionPreset;
    workspaceRoot?: string;
    conversationId?: string;
    sourceFacts?: readonly string[];
    acceptedConversationPlan?: AgentTask['acceptedConversationPlan'];
    /** V2.1 D-03：默认 auto——小计划不辩，带写/测的多步计划才辩。 */
    planDebate?: 'auto' | 'on' | 'off';
    debateAgentIds?: string[];
    /** 创建任务时冻结的实际执行策略；旧任务不传。 */
    executionPolicy?: EffectiveExecutionPolicy;
    /** 新执行引擎身份；不传表示旧任务或旧测试夹具。 */
    executionEngine?: AgentTask['executionEngine'];
    /** 任务创建时冻结的技能版本。 */
    selectedSkills?: AgentTask['selectedSkills'];
    /** 任务来源（桌面 / 对外 MCP）。 */
    origin?: AgentTask['origin'];
    /** 目标与版本；缺省按「一个任务一个目标 v1」建立，后续修订会递增。 */
    goalId?: string;
    goalVersion?: number;
    goalCriteria?: string[];
  }): AgentTask {
    if (input.executionPolicy && !isEffectiveExecutionPolicy(input.executionPolicy)) {
      throw new Error('任务执行策略不合法：需要 version=1、有效 profile 与非空主源 id');
    }
    const now = Date.now();
    const firstLine = input.prompt.trim().split('\n')[0] ?? '';
    const taskId = randomUUID();
    const task: AgentTask = {
      taskId,
      title: firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine || '未命名任务',
      userPrompt: input.prompt,
      status: 'created',
      permissionPreset: input.permissionPreset,
      workspaceRoot: input.workspaceRoot,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.sourceFacts && input.sourceFacts.length > 0 ? { sourceFacts: [...input.sourceFacts] } : {}),
      ...(input.acceptedConversationPlan ? { acceptedConversationPlan: structuredClone(input.acceptedConversationPlan) } : {}),
      goalId: input.goalId ?? `goal:${taskId}`,
      goalVersion: input.goalVersion ?? 1,
      ...(input.goalCriteria && input.goalCriteria.length > 0
        ? { goalCriteria: [...input.goalCriteria] }
        : {}),
      planDebate: input.planDebate ?? 'auto',
      ...(input.debateAgentIds && input.debateAgentIds.length > 0 ? { debateAgentIds: input.debateAgentIds } : {}),
      ...(input.executionPolicy ? { executionPolicy: { ...input.executionPolicy } } : {}),
      ...(input.executionEngine ? { executionEngine: input.executionEngine } : {}),
      ...(input.selectedSkills && input.selectedSkills.length > 0
        ? { selectedSkills: input.selectedSkills.map(skill => ({ ...skill })) }
        : {}),
      ...(input.origin ? { origin: { ...input.origin } } : {}),
      createdAt: now,
      updatedAt: now,
      // 预算从建立那天就落盘：`maxRounds` 只作显示别名，判定读的是 `budget`（M3-3 单点）。
      // 不再默认写 20 轮；用户之后明确追加轮数上限时才落 `maxRounds`。
      budget: normalizeTaskBudget(),
      modelCallAccountingVersion: 1,
      timeoutMs: 600_000
    };
    this.store.upsertTask(task);
    this.publish(task);
    return task;
  }

  /**
   * 老任务创建时被写入过默认 20 轮。现在默认不设轮数上限：
   * 只清掉「两个别名都是 20，且历史上没有任何 task.budget.updated」的任务；
   * 用户显式追加/设置过预算的任务保持原值，不改写真实配置。
   */
  migrateLegacyDefaultRoundLimit(): number {
    let changed = 0;
    for (const task of this.store.listTasks()) {
      const budget = task.budget;
      if (!budget || budget.maxRounds !== 20 || task.maxRounds !== 20) continue;
      if (budget.maxModelCalls !== undefined) continue;
      const userChanged = this.store.listEvents(task.taskId).some(event => event.type === 'task.budget.updated');
      if (userChanged) continue;
      const nextBudget: TaskBudget = { ...budget };
      delete nextBudget.maxRounds;
      const { maxRounds: _legacyAlias, ...rest } = task;
      this.store.upsertTask({ ...rest, budget: nextBudget });
      changed += 1;
    }
    return changed;
  }

  get(taskId: string): AgentTask {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`任务不存在：${taskId}`);
    return task;
  }

  list(): AgentTask[] {
    return this.store.listTasks();
  }

  /**
   * 应用启动时收敛上一次进程留下的在途任务。
   *
   * planning/executing/verifying 依赖内存里的 Runner；应用退出后这些 Runner
   * 已经不存在，任务却会永远显示“正在规划/执行”。只能明确标失败，不能
   * 假装还在跑，也不能自动重跑有副作用的执行。
   */
  reconcileInterrupted(): number {
    const interrupted = new Set<TaskStatus>([
      'planning', 'executing', 'verifying', 'pause_requested', 'pausing'
    ]);
    const cancelled = new Set<TaskStatus>(['cancel_requested', 'cancelling']);
    let count = 0;
    for (const task of this.store.listTasks()) {
      if (interrupted.has(task.status)) {
        this.transition(task.taskId, 'interrupted', {
          error: '应用退出前任务未结束，已标记为中断；暂停未完成，恢复时先核对上次检查点与副作用。'
        });
        count += 1;
        continue;
      }
      if (cancelled.has(task.status)) {
        // 进程退出只能证明执行器没了，不能证明在途工具已经停下并结算。
        // 取消从未确认状态直接落终态，会让用户以为副作用已经收干净；这里
        // 保留可恢复的中断落点，恢复时必须先核对 Runtime/文件事实。
        this.transition(task.taskId, 'interrupted', {
          error: '应用退出前取消未确认：工具已随进程退出，但未拿到停止回执；副作用需人工核对后再继续。',
          resumeStatus: task.resumeStatus ?? 'executing'
        });
        count += 1;
      }
    }
    return count;
  }

  transition(taskId: string, to: TaskStatus, patch: Partial<AgentTask> = {}): AgentTask {
    const current = this.get(taskId);
    if (current.status === to) return current;

    const allowed = ALLOWED[current.status];
    if (!allowed.includes(to)) {
      throw new Error(`非法状态转换：${current.status} → ${to}（task ${taskId}）`);
    }

    const next: AgentTask = {
      ...current,
      ...patch,
      status: to,
      codingState: patch.codingState ?? codingStateFor(to),
      updatedAt: Date.now()
    };
    this.store.upsertTask(next);
    this.publish(next);
    return next;
  }

  /** Non-transitional update (e.g. recording the current round id). */
  patch(taskId: string, patch: Partial<AgentTask>): AgentTask {
    const current = this.get(taskId);
    const next: AgentTask = { ...current, ...patch, updatedAt: Date.now() };
    this.store.upsertTask(next);
    this.publish(next);
    return next;
  }

  /**
   * 预算的唯一写路径（M3-3）：追加 → 落盘 → 发事件 → 当场重算门禁。
   *
   * 原来错在哪：界面上有「追加预算或结束」的文案，却没有任何地方能把预算写回任务，
   * 所以超限只能停在 `failed`。这里同时保证「只增不减」（`extendTaskBudget` 的约定）
   * 和 `maxRounds` 这个显示别名跟着走，避免两份数对不上。
   *
   * 返回的 `gate` 是给调用方与事件用的：加完预算到底放行没有，必须当场可核对。
   */
  extendBudget(
    taskId: string,
    raw: TaskBudget | null | undefined,
    source: 'user' | 'model' | 'resume' = 'user'
  ): { task: AgentTask; budget: TaskBudget; gate: ReturnType<typeof canOpenRound> } {
    const current = this.get(taskId);
    const previous = current.budget ?? null;
    const budget = extendTaskBudget(previous, raw);
    const task = this.patch(taskId, {
      budget,
      ...(budget.maxRounds !== undefined ? { maxRounds: budget.maxRounds } : {})
    });
    const gate = canOpenRound({
      budget,
      usage: {
        rounds: this.store.listRounds(taskId).length,
        ...this.modelCallUsage(taskId)
      }
    });
    this.emit({
      type: 'task.budget.updated',
      at: Date.now(),
      taskId,
      budget,
      previous,
      source,
      gate
    });
    return { task, budget, gate };
  }

  /**
   * 无人值守续轮开关的唯一写路径（M3-4c）：落盘 → 发事件 → 回执生效值。
   *
   * 与预算同类：只改一个字段但必须留痕，否则「这一轮为什么没自己开」事后无从核对。
   * `previous` 记的是**生效值**而不是字段原值——老任务没写过这个字段，缺省按「自动续轮」算，
   * 直接回 `undefined` 会让界面显示成「原来是关的」。
   */
  setAutoContinue(taskId: string, autoContinue: boolean): { task: AgentTask; previous: boolean } {
    const current = this.get(taskId);
    const previous = autoContinueOf(current);
    const task = this.patch(taskId, { autoContinue });
    this.emit({
      type: 'task.auto_continue.updated',
      at: Date.now(),
      taskId,
      autoContinue,
      previous,
      source: 'user'
    });
    return { task, previous };
  }

  /** 预算核算读数（详情面板与门禁共用）：轮数从轮次表现算，模型用量从原始调用事件归并。 */
  private modelCallUsage(taskId: string): { modelCalls: number | null; tokens: number | null } {
    const task = this.get(taskId);
    const usage = aggregateModelCallUsage(this.store.listEvents(taskId), task.modelCallAccountingVersion);
    return { modelCalls: usage.modelCalls, tokens: usage.tokens };
  }

  /** 预算核算读数（详情面板与门禁共用）：轮数从轮次表现算，token 拿不到就记未知。 */
  budgetView(taskId: string): { budget: TaskBudget; state: BudgetState; gate: ReturnType<typeof canOpenRound> } {
    const task = this.get(taskId);
    const budget = task.budget ?? normalizeTaskBudget(
      task.maxRounds !== undefined ? { maxRounds: task.maxRounds } : undefined
    );
    const usage = {
      rounds: this.store.listRounds(taskId).length,
      ...this.modelCallUsage(taskId)
    };
    return {
      budget,
      state: budgetStateOf({ budget, usage }),
      gate: canOpenRound({ budget, usage })
    };
  }

  createRound(input: {
    taskId: string;
    inputType: AgentRound['inputType'];
    requestText: string;
  }): AgentRound {
    const rounds = this.store.listRounds(input.taskId);
    const round: AgentRound = {
      roundId: randomUUID(),
      taskId: input.taskId,
      roundNumber: rounds.length + 1,
      requestId: randomUUID(),
      inputType: input.inputType,
      requestText: input.requestText,
      status: 'sending',
      createdAt: Date.now()
    };
    this.store.insertRound(round);
    // FV-01：新一轮会改变证据版本，上一轮的验收结论与风险接受都不能沿用。
    this.patch(input.taskId, {
      currentRoundId: round.roundId,
      acceptance: undefined,
      riskAcceptance: undefined,
      completionDecision: undefined
    });
    this.emit({
      type: 'round.started',
      at: Date.now(),
      taskId: input.taskId,
      roundId: round.roundId,
      roundNumber: round.roundNumber,
      inputType: round.inputType
    });
    return round;
  }

  /**
   * 原子准备一个原生下一动作及其轮次。
   *
   * 调用方负责先把任务迁移到 planning 等目标状态；这里只做一次
   * `commitTaskAndRound`：动作记录、轮次、currentRoundId 和排队指令消费
   * 要么一起可见，要么一起不可见。同一触发身份重复进入时返回原记录。
   */
  prepareNativeAction(input: {
    taskId: string;
    trigger: NativeActionTrigger;
    inputType: AgentRound['inputType'];
    requestText: string;
    question?: string;
    permissionPreset?: PermissionPreset;
    sourceId?: string;
    instruction?: NativeInstructionRecord;
    consumeInstruction?: boolean;
  }): { action: NativeActionRecord; round: AgentRound; created: boolean } {
    const current = this.get(input.taskId);
    const goalVersion = current.goalVersion ?? current.goalContract?.goalVersion ?? 1;
    const actionId = nativeActionId({
      taskId: input.taskId,
      goalVersion,
      trigger: input.trigger
    });
    const existing = (current.nativeActions ?? []).find(item => item.actionId === actionId);
    if (existing) {
      const round = this.store.getRound(existing.roundId);
      if (round) return { action: existing, round, created: false };
    }
    if (input.consumeInstruction) {
      const pending = current.pendingInstruction;
      if (!pending) {
        throw new Error('排队指令已被消费或清除，不能为它创建重复动作');
      }
      if (input.instruction?.id && pending.id && input.instruction.id !== pending.id) {
        throw new Error('排队指令已被新的一条替换，旧指令不会再开轮');
      }
    }

    const rounds = this.store.listRounds(input.taskId);
    const now = Date.now();
    const round: AgentRound = {
      roundId: randomUUID(),
      taskId: input.taskId,
      roundNumber: rounds.length + 1,
      requestId: randomUUID(),
      inputType: input.inputType,
      requestText: input.requestText,
      status: 'sending',
      createdAt: now
    };
    const action: NativeActionRecord = {
      actionId,
      taskId: input.taskId,
      goalVersion,
      ...(input.sourceId ? { sourceId: input.sourceId } : {}),
      permissionPreset: input.permissionPreset ?? current.permissionPreset,
      trigger: { ...input.trigger },
      roundId: round.roundId,
      requestText: input.requestText,
      ...(input.question ? { question: input.question } : {}),
      ...(input.instruction ? { instruction: { ...input.instruction } } : {}),
      state: 'prepared',
      preparedAt: now
    };
    const next: AgentTask = {
      ...current,
      currentRoundId: round.roundId,
      acceptance: undefined,
      riskAcceptance: undefined,
      completionDecision: undefined,
      ...(input.consumeInstruction ? { pendingInstruction: undefined } : {}),
      nativeActions: [...(current.nativeActions ?? []), action].slice(-60),
      updatedAt: now
    };
    this.store.commitTaskAndRound(next, round);
    this.emit({ type: 'task.updated', at: now, task: next });
    this.emit({
      type: 'round.started',
      at: now,
      taskId: input.taskId,
      roundId: round.roundId,
      roundNumber: round.roundNumber,
      inputType: round.inputType
    });
    this.emit({
      type: 'task.next_action.prepared',
      at: now,
      taskId: input.taskId,
      action
    });
    return { action, round, created: true };
  }

  /**
   * 记录动作级取消时间线：请求时刻与运行器确认时刻分开保存。
   *
   * 已结算/已取代的动作不再接受“请求”，但已经请求过的动作仍要补“确认”，
   * 否则取消未确认时无从核对是哪一次在途执行。
   */
  recordNativeActionCancel(
    taskId: string,
    input: { phase: 'requested' | 'confirmed'; at: number; confirmed?: boolean }
  ): number {
    const current = this.get(taskId);
    let touched = 0;
    const nativeActions = (current.nativeActions ?? []).map(item => {
      if (input.phase === 'requested') {
        if (item.state === 'settled' || item.state === 'superseded') return item;
        touched += 1;
        return { ...item, cancelRequestedAt: item.cancelRequestedAt ?? input.at };
      }
      if (item.cancelRequestedAt === undefined) return item;
      touched += 1;
      return {
        ...item,
        cancelConfirmedAt: item.cancelConfirmedAt ?? input.at,
        cancelOutcome: input.confirmed === true ? 'confirmed' as const : 'unconfirmed' as const
      };
    });
    if (touched > 0) this.patch(taskId, { nativeActions });
    return touched;
  }

  getNativeAction(taskId: string, actionId: string): NativeActionRecord | null {
    return (this.get(taskId).nativeActions ?? []).find(item => item.actionId === actionId) ?? null;
  }

  /** 调用外部执行器之前写派发意图；重复调用拿不到第二次派发权。 */
  beginNativeActionDispatch(taskId: string, actionId: string): NativeActionRecord | null {
    const current = this.get(taskId);
    const action = (current.nativeActions ?? []).find(item => item.actionId === actionId);
    if (!action || action.state !== 'prepared') return null;
    const at = Date.now();
    const nextAction: NativeActionRecord = {
      ...action,
      state: 'dispatching',
      dispatchStartedAt: at
    };
    const next: AgentTask = {
      ...current,
      nativeActions: (current.nativeActions ?? []).map(item =>
        item.actionId === actionId ? nextAction : item
      ),
      updatedAt: at
    };
    this.store.commitTaskAndRound(next);
    this.emit({ type: 'task.updated', at, task: next });
    this.emit({
      type: 'task.next_action.updated',
      at,
      taskId,
      actionId,
      state: 'dispatching',
      roundId: action.roundId,
      goalVersion: action.goalVersion
    });
    return nextAction;
  }

  /**
   * 把一次已写派发意图、但经 journal/文件核对确认没有副作用的动作重新武装。
   *
   * 不能直接复用 `updateNativeActionState`：重新武装必须同时把计数落盘，
   * 否则进程再次在同一窗口崩溃时会被无限重试。每个动作只给一次机会。
   */
  rearmNativeActionAfterSafeRecovery(input: {
    taskId: string;
    actionId: string;
    reason: string;
  }): NativeActionRecord | null {
    const current = this.get(input.taskId);
    const action = (current.nativeActions ?? []).find(item => item.actionId === input.actionId);
    if (!action) return null;
    if (action.state !== 'dispatching' && action.state !== 'unknown') return null;
    if ((action.safeRecoveryAttempts ?? 0) >= 1) return null;
    const at = Date.now();
    const nextAction: NativeActionRecord = {
      ...action,
      state: 'prepared',
      dispatchStartedAt: undefined,
      safeRecoveryAttempts: (action.safeRecoveryAttempts ?? 0) + 1,
      lastSafeRecoveryAt: at
    };
    const next: AgentTask = {
      ...current,
      nativeActions: (current.nativeActions ?? []).map(item =>
        item.actionId === input.actionId ? nextAction : item
      ),
      updatedAt: at
    };
    this.store.commitTaskAndRound(next);
    this.emit({ type: 'task.updated', at, task: next });
    this.emit({
      type: 'task.next_action.updated',
      at,
      taskId: input.taskId,
      actionId: input.actionId,
      state: 'prepared',
      roundId: action.roundId,
      goalVersion: action.goalVersion,
      reason: input.reason
    });
    return nextAction;
  }

  /**
   * 恢复时从 Runtime journal/后台作业找回了一个已发生的工具结果。
   *
   * 这不算“重试”：工具的副作用已经发生，模型历史里只缺那条 tool 结果。
   * 把动作重新放回 prepared，让同一轮接着读历史继续；调用方必须先确认
   * 历史里的悬空调用与这个结果一一对应。
   */
  rearmNativeActionAfterRecoveredResult(input: {
    taskId: string;
    actionId: string;
    reason: string;
    recoveredFrom: NonNullable<NativeActionRecord['recoveredFrom']>;
  }): NativeActionRecord | null {
    const current = this.get(input.taskId);
    const action = (current.nativeActions ?? []).find(item => item.actionId === input.actionId);
    if (!action) return null;
    if (action.state !== 'dispatching' && action.state !== 'unknown') return null;
    const at = Date.now();
    const nextAction: NativeActionRecord = {
      ...action,
      state: 'prepared',
      dispatchStartedAt: undefined,
      recoveredFrom: { ...input.recoveredFrom, at }
    };
    const next: AgentTask = {
      ...current,
      nativeActions: (current.nativeActions ?? []).map(item =>
        item.actionId === input.actionId ? nextAction : item
      ),
      updatedAt: at
    };
    this.store.commitTaskAndRound(next);
    this.emit({ type: 'task.updated', at, task: next });
    this.emit({
      type: 'task.next_action.updated',
      at,
      taskId: input.taskId,
      actionId: input.actionId,
      state: 'prepared',
      roundId: action.roundId,
      goalVersion: action.goalVersion,
      reason: input.reason
    });
    return nextAction;
  }

  updateNativeActionState(input: {
    taskId: string;
    actionId: string;
    state: NativeActionState;
    reason?: string;
    reportRoundId?: string;
    settlementKind?: NativeActionSettlement['kind'];
  }): NativeActionRecord | null {
    const current = this.get(input.taskId);
    const action = (current.nativeActions ?? []).find(item => item.actionId === input.actionId);
    if (!action) return null;
    if (action.state === input.state && !input.reason && !input.reportRoundId) return action;
    const at = Date.now();
    const terminal = input.state === 'settled' || input.state === 'superseded';
    const nextAction: NativeActionRecord = {
      ...action,
      state: input.state,
      ...(terminal
        ? {
            settledAt: at,
            settlement: {
              at,
              kind: input.state === 'superseded'
                ? 'superseded' as const
                : input.settlementKind
                  ?? (input.reportRoundId
                    ? 'reported' as const
                    : input.state === 'unknown'
                      ? 'unknown' as const
                      : 'not_dispatched' as const),
              ...(input.reportRoundId ? { reportRoundId: input.reportRoundId } : {}),
              ...(input.reason ? { reason: input.reason } : {})
            }
          }
        : {})
    };
    const next: AgentTask = {
      ...current,
      nativeActions: (current.nativeActions ?? []).map(item =>
        item.actionId === input.actionId ? nextAction : item
      ),
      updatedAt: at
    };
    this.store.commitTaskAndRound(next);
    this.emit({ type: 'task.updated', at, task: next });
    this.emit({
      type: 'task.next_action.updated',
      at,
      taskId: input.taskId,
      actionId: input.actionId,
      state: input.state,
      roundId: action.roundId,
      goalVersion: action.goalVersion,
      ...(input.reason ? { reason: input.reason } : {})
    });
    return nextAction;
  }

  /** 目标/来源/取消后，尚未派发的动作不能继续生效。 */
  supersedeOpenNativeActions(taskId: string, reason: string): number {
    const task = this.get(taskId);
    const open = (task.nativeActions ?? []).filter(item =>
      item.state === 'prepared' || item.state === 'dispatching' || item.state === 'unknown'
    );
    for (const action of open) {
      this.updateNativeActionState({
        taskId,
        actionId: action.actionId,
        state: 'superseded',
        reason
      });
    }
    return open.length;
  }

  updateRound(roundId: string, patch: Partial<AgentRound>) {
    this.store.updateRound(roundId, patch);
  }

  getRound(roundId: string) {
    return this.store.getRound(roundId);
  }

  listRounds(taskId: string) {
    return this.store.listRounds(taskId);
  }

  log(taskId: string | undefined, level: 'info' | 'warn' | 'error', message: string) {
    this.emit({ type: 'log', at: Date.now(), taskId, level, message });
  }

  private publish(task: AgentTask) {
    this.emit({ type: 'task.updated', at: Date.now(), task });
  }
}
