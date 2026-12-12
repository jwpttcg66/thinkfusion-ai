/**
 * 长任务可重入：阶段实例与转移记录。
 *
 * 六个可重入阶段（目标理解 / 问题分析 / 计划 / 执行 / 验证 / 审核）在现有原生
 * 循环里已经各有一段真实工作，但事件只有 `cycle.stage.started/completed`，说不出
 * 「这是第几次进入」「从哪一步退回来的」「触发事实是什么」。这里只定义**记录与
 * 只读投影**：应用在阶段入口写一条 `stage.transition.recorded`，诊断与主对话都
 * 从同一份记录读顺序；旧任务没有新记录时按原有 `cycle.stage.*` 派生，不补造。
 *
 * 第一阶段是影子记录：写记录不改变原有调度，投影同时比较新旧两份顺序，不一致
 * 时给出警告。关掉新记录消费时，历史事件仍按旧口径可读。
 */
import type { AgentEvent } from './contracts';
import type { CycleDecisionType, GceCycleStage } from './cycle-decision';

/** 六个可重入阶段；与 GceCycleStage 分开，避免把结论/后续决策也算成可重入阶段。 */
export type ReentrantStage =
  | 'GOAL_UNDERSTANDING'
  | 'ANALYSIS'
  | 'PLANNING'
  | 'IMPLEMENTATION'
  | 'VERIFICATION'
  | 'REVIEW';

export const REENTRANT_STAGE_ORDER: readonly ReentrantStage[] = [
  'GOAL_UNDERSTANDING',
  'ANALYSIS',
  'PLANNING',
  'IMPLEMENTATION',
  'VERIFICATION',
  'REVIEW'
];

export const REENTRANT_STAGE_LABEL: Record<ReentrantStage, string> = {
  GOAL_UNDERSTANDING: '目标理解',
  ANALYSIS: '问题分析',
  PLANNING: '计划',
  IMPLEMENTATION: '执行',
  VERIFICATION: '验证',
  REVIEW: '审核'
};

/** 为什么回到这个阶段；只记录应用能核对的事实，不收模型自述当作事实。 */
export type StageTransitionTrigger =
  | 'INITIAL'
  | 'USER_INSTRUCTION'
  | 'GOAL_CHANGE'
  | 'PLAN_DEPENDENCY_INVALID'
  | 'LOCAL_VERIFICATION'
  | 'ROUND_VERIFICATION'
  | 'VERIFICATION_FAILED'
  | 'REVIEW_FINDING'
  | 'MODEL_PROPOSAL'
  | 'PLANNED_REVIEW'
  | 'RESUME'
  | 'INTERNAL';

export const STAGE_TRIGGER_LABEL: Record<StageTransitionTrigger, string> = {
  INITIAL: '开始',
  USER_INSTRUCTION: '用户新指令',
  GOAL_CHANGE: '目标变更',
  PLAN_DEPENDENCY_INVALID: '计划依赖不成立',
  LOCAL_VERIFICATION: '执行中插入局部验证',
  ROUND_VERIFICATION: '本轮验证',
  VERIFICATION_FAILED: '验证未通过',
  REVIEW_FINDING: '审核发现',
  MODEL_PROPOSAL: '模型提出阶段调整',
  PLANNED_REVIEW: '按需审核',
  RESUME: '恢复执行',
  INTERNAL: '现有阶段事件派生'
};

export interface StageTransitionRecord {
  /** 由输入内容派生的稳定身份；同一输入重放不会多出一条。 */
  transitionId: string;
  taskId: string;
  workId: string;
  cycleId: string;
  runId?: string;
  roundId: string;
  roundNumber?: number;
  /** 进入的阶段。 */
  stage: ReentrantStage;
  /** 从哪个阶段退回来；首轮为 null。 */
  from: ReentrantStage | null;
  /** 本阶段在本轮内第几次进入（1 起）。 */
  stageInstance: number;
  goalVersion?: number;
  planVersion?: string;
  trigger: StageTransitionTrigger;
  reason: string;
  evidenceRefs: string[];
  at: number;
}

/** 阶段切换影响面的版本信息；缺版本时不补 0，保持未记录。 */
export interface StageTransitionVersion {
  goalVersion?: number;
  planVersion?: string;
}

export interface StageTransitionInput {
  taskId: string;
  workId: string;
  cycleId: string;
  runId?: string;
  roundId: string;
  roundNumber?: number;
  stage: ReentrantStage;
  from: ReentrantStage | null;
  stageInstance: number;
  trigger: StageTransitionTrigger;
  reason: string;
  evidenceRefs?: readonly string[];
  at: number;
  version?: StageTransitionVersion;
}

/**
 * 稳定身份：不含时间与实例号。
 *
 * 同一轮里同一阶段、同一触发、同一理由、同一证据只应有一条；实例号由投影按
 * 顺序重算，这样重放/重复事件不会把「第 2 次进入」算成 4 次。
 */
export function stageTransitionIdentity(input: {
  taskId: string;
  runId?: string;
  roundId: string;
  stage: ReentrantStage;
  from: ReentrantStage | null;
  trigger: StageTransitionTrigger;
  reason: string;
  evidenceRefs?: readonly string[];
  goalVersion?: number;
  planVersion?: string;
}): string {
  return [
    input.taskId,
    input.runId ?? '',
    input.roundId,
    input.from ?? '',
    input.stage,
    input.trigger,
    input.reason.replace(/\s+/g, ' ').trim(),
    [...(input.evidenceRefs ?? [])].sort().join(','),
    input.goalVersion ?? '',
    input.planVersion ?? ''
  ].join('|');
}

export function createStageTransition(input: StageTransitionInput): StageTransitionRecord {
  const version = input.version ?? {};
  return {
    transitionId: stageTransitionIdentity({
      taskId: input.taskId,
      ...(input.runId ? { runId: input.runId } : {}),
      roundId: input.roundId,
      stage: input.stage,
      from: input.from,
      trigger: input.trigger,
      reason: input.reason,
      evidenceRefs: input.evidenceRefs ?? [],
      ...(version.goalVersion !== undefined ? { goalVersion: version.goalVersion } : {}),
      ...(version.planVersion ? { planVersion: version.planVersion } : {})
    }),
    taskId: input.taskId,
    workId: input.workId,
    cycleId: input.cycleId,
    ...(input.runId ? { runId: input.runId } : {}),
    roundId: input.roundId,
    ...(input.roundNumber !== undefined ? { roundNumber: input.roundNumber } : {}),
    stage: input.stage,
    from: input.from,
    stageInstance: input.stageInstance,
    ...(version.goalVersion !== undefined ? { goalVersion: version.goalVersion } : {}),
    ...(version.planVersion ? { planVersion: version.planVersion } : {}),
    trigger: input.trigger,
    reason: input.reason,
    evidenceRefs: [...(input.evidenceRefs ?? [])],
    at: input.at
  };
}

/** GCE 阶段 → 可重入阶段；结论 / 后续决策 / 目标符合度不是可重入阶段。 */
export function reentrantStageOfGceStage(stage: GceCycleStage | string): ReentrantStage | null {
  switch (stage) {
    case 'GOAL_REASONING': return 'GOAL_UNDERSTANDING';
    case 'ANALYSIS': return 'ANALYSIS';
    case 'PLANNING': return 'PLANNING';
    case 'IMPLEMENTATION': return 'IMPLEMENTATION';
    case 'VERIFICATION': return 'VERIFICATION';
    case 'REVIEW': return 'REVIEW';
    default: return null;
  }
}

/** 可重入阶段 → GCE 阶段名；用于把阶段记录与旧阶段事件对照。 */
export function gceStageOfReentrantStage(stage: ReentrantStage): GceCycleStage {
  return stage === 'GOAL_UNDERSTANDING' ? 'GOAL_REASONING' : stage;
}

/** 本轮里这个阶段已经进入过几次；用于下一条记录的实例号。 */
export function stageInstanceCount(
  events: readonly AgentEvent[],
  input: { taskId: string; roundId: string; stage: ReentrantStage }
): number {
  return events.filter(event =>
    event.type === 'stage.transition.recorded' &&
    event.record.taskId === input.taskId &&
    event.record.roundId === input.roundId &&
    event.record.stage === input.stage
  ).length;
}

function ordered(events: readonly AgentEvent[]): AgentEvent[] {
  return [...events].sort((left, right) =>
    (left.sequence ?? 0) - (right.sequence ?? 0) || left.at - right.at
  );
}

/**
 * 旧任务兼容：没有 `stage.transition.recorded` 时，按 `cycle.stage.started`
 * 派生同样的记录形状。触发原因只能是「现有阶段事件派生」，不冒充新事实。
 */
export function legacyStageTransitions(events: readonly AgentEvent[]): StageTransitionRecord[] {
  const result: StageTransitionRecord[] = [];
  let previous: ReentrantStage | null = null;
  const counts = new Map<string, number>();
  for (const event of ordered(events)) {
    if (event.type !== 'cycle.stage.started') continue;
    const stage = reentrantStageOfGceStage(event.stage);
    if (!stage) continue;
    const roundId = (event as { roundId?: string }).roundId ?? '';
    const key = `${roundId}:${stage}`;
    const instance = (counts.get(key) ?? 0) + 1;
    counts.set(key, instance);
    result.push(createStageTransition({
      taskId: event.taskId,
      workId: event.workId,
      cycleId: event.cycleId,
      ...(event.runId ? { runId: event.runId } : {}),
      roundId,
      stage,
      from: previous,
      stageInstance: instance,
      trigger: 'INTERNAL',
      reason: event.reason ?? '',
      at: event.at
    }));
    previous = stage;
  }
  return result;
}

export type StageFlowTransition = StageTransitionRecord & {
  label: string;
  fromLabel: string | null;
  triggerLabel: string;
  /** 原始事件 id；旧任务派生时也要能定位到那条阶段事件。 */
  eventId?: string;
};

export interface StageFlowProjection {
  /** 展示用记录，已按事件顺序排序并重算本轮阶段实例号。 */
  transitions: StageFlowTransition[];
  /** 数据来源：新记录 / 旧阶段事件派生。 */
  source: 'recorded' | 'legacy' | 'none';
  /** 每个阶段在本轮内进入次数（按最后一条记录的轮次）。 */
  stageCounts: Array<{ stage: ReentrantStage; label: string; count: number }>;
  warnings: string[];
}

type TransitionEvent = Extract<AgentEvent, { type: 'stage.transition.recorded' }>;

/**
 * 投影阶段转移。
 *
 * - 有新记录：按事件顺序去重（同一 transitionId 只留第一条），并重算实例号；
 * - 只有旧事件：派生并标注「现有阶段事件派生」；
 * - 两份都有：额外比较阶段顺序，不一致时给警告，供影子阶段核对。
 */
export function projectStageTransitions(events: readonly AgentEvent[]): StageFlowProjection {
  const recorded = ordered(events).filter(
    (event): event is TransitionEvent => event.type === 'stage.transition.recorded'
  );
  const warnings: string[] = [];
  let transitions: Array<StageTransitionRecord & { eventId?: string }>;
  let source: StageFlowProjection['source'];
  if (recorded.length > 0) {
    source = 'recorded';
    const seen = new Set<string>();
    transitions = [];
    const eventIds = new Map<string, string>();
    const counts = new Map<string, number>();
    for (const event of recorded) {
      const record = event.record;
      if (seen.has(record.transitionId)) {
        warnings.push(`阶段记录重复：${REENTRANT_STAGE_LABEL[record.stage]}（${record.roundId}）`);
        continue;
      }
      seen.add(record.transitionId);
      const key = `${record.roundId}:${record.stage}`;
      const instance = (counts.get(key) ?? 0) + 1;
      counts.set(key, instance);
      if (event.eventId) eventIds.set(record.transitionId, event.eventId);
      transitions.push({ ...record, stageInstance: instance, ...(event.eventId ? { eventId: event.eventId } : {}) });
    }
    const legacy = legacyStageTransitions(events);
    const recordedStages = transitions.map(item => item.stage).join('>');
    const legacyStages = legacy.map(item => item.stage).join('>');
    if (legacy.length > 0 && recordedStages !== legacyStages) {
      warnings.push(
        `阶段记录与旧阶段事件顺序不一致：记录 ${recordedStages || '无'}；旧事件 ${legacyStages || '无'}`
      );
    }
  } else {
    transitions = legacyStageTransitions(events);
    source = transitions.length > 0 ? 'legacy' : 'none';
    const byAt = new Map<number, string>();
    for (const event of ordered(events)) {
      if (event.type === 'cycle.stage.started' && event.eventId && !byAt.has(event.at)) byAt.set(event.at, event.eventId);
    }
    transitions = transitions.map(item => {
      const eventId = byAt.get(item.at);
      return { ...item, ...(eventId ? { eventId } : {}) };
    });
  }
  const lastRound = transitions.at(-1)?.roundId;
  const countsByStage = new Map<ReentrantStage, number>();
  for (const item of transitions) {
    if (item.roundId !== lastRound) continue;
    countsByStage.set(item.stage, (countsByStage.get(item.stage) ?? 0) + 1);
  }
  return {
    transitions: transitions.map(item => ({
      ...item,
      label: REENTRANT_STAGE_LABEL[item.stage],
      fromLabel: item.from ? REENTRANT_STAGE_LABEL[item.from] : null,
      triggerLabel: STAGE_TRIGGER_LABEL[item.trigger]
    })),
    source,
    stageCounts: [...countsByStage].map(([stage, count]) => ({
      stage,
      label: REENTRANT_STAGE_LABEL[stage],
      count
    })),
    warnings
  };
}

/**
 * 本轮决策 → 下一轮从哪个阶段重新进入、触发原因是什么。
 *
 * 三条首批链路都在这里固定：
 * - 计划依赖失效（REPLAN/REANALYZE）→ 问题分析或计划，触发「计划依赖不成立」；
 * - 验证未通过 → 重做计划，触发「验证未通过」；
 * - 审核发现 → 回到对应层，触发「审核发现」。
 * 只做映射，不决定是否真的开轮；是否开轮仍由 Cycle Decision 与预算门禁决定。
 */
export function planningEntryForDecision(
  decision: CycleDecisionType,
  facts: { verificationFailed?: boolean; reviewNeedsFix?: boolean } = {}
): { trigger: StageTransitionTrigger; viaAnalysis: boolean } {
  if (decision === 'REANALYZE') return { trigger: 'PLAN_DEPENDENCY_INVALID', viaAnalysis: true };
  if (decision === 'REPLAN') return { trigger: 'PLAN_DEPENDENCY_INVALID', viaAnalysis: false };
  if (decision === 'REDESIGN') return { trigger: 'REVIEW_FINDING', viaAnalysis: false };
  if (decision === 'REPAIR') {
    return {
      trigger: facts.verificationFailed ? 'VERIFICATION_FAILED' : facts.reviewNeedsFix ? 'REVIEW_FINDING' : 'INTERNAL',
      viaAnalysis: false
    };
  }
  return { trigger: 'INTERNAL', viaAnalysis: false };
}

/**
 * 模型能在同一轮里提出的阶段建议。
 *
 * 只收阶段、理由与证据引用：工具名和应用校验决定能不能切；模型不写 taskId、
 * 不写终态、不写 verified。目标变更不在这里自动生效，必须走用户确认。
 */
export interface StageProposal {
  stage: ReentrantStage;
  reason: string;
  evidenceRefs?: string[];
}

export interface StageProposalFacts {
  roundId: string;
  events: readonly AgentEvent[];
  stopping: boolean;
}

export type StageProposalRejectionCode =
  | 'TASK_STOPPING'
  | 'INVALID_STAGE'
  | 'EMPTY_REASON'
  | 'GOAL_NEEDS_CONFIRMATION'
  | 'NO_ROUND'
  | 'LIMIT'
  | 'REPEATED';

export type StageProposalDecision =
  | {
      accepted: true;
      stage: ReentrantStage;
      from: ReentrantStage | null;
      stageInstance: number;
      trigger: 'MODEL_PROPOSAL';
      reason: string;
      evidenceRefs: string[];
      message: string;
    }
  | {
      accepted: false;
      code: StageProposalRejectionCode;
      message: string;
    };

const PROPOSAL_REASON_MIN = 4;

/**
 * 校验模型建议。只有应用能决定是否切换：
 * - 任务正在停止、没有当前轮 → 拒绝；
 * - 目标理解阶段视为目标变更 → 必须走用户确认，不在同轮自动切；
 * - 同一轮同一阶段 + 同一理由重复 → 拒绝；不按次数封顶，切换多少次由模型与证据决定；
 * - 其余接受，实例号与来源阶段由应用按已记录事件计算。
 */
export function validateStageProposal(
  proposal: StageProposal,
  facts: StageProposalFacts
): StageProposalDecision {
  if (facts.stopping) {
    return { accepted: false, code: 'TASK_STOPPING', message: '任务正在暂停或取消，不接受阶段切换' };
  }
  if (!facts.roundId) {
    return { accepted: false, code: 'NO_ROUND', message: '当前没有活动轮次，阶段建议不生效' };
  }
  if (!REENTRANT_STAGE_ORDER.includes(proposal.stage)) {
    return { accepted: false, code: 'INVALID_STAGE', message: `未知阶段：${String(proposal.stage)}` };
  }
  const reason = proposal.reason.replace(/\s+/g, ' ').trim();
  if (reason.length < PROPOSAL_REASON_MIN) {
    return {
      accepted: false,
      code: 'EMPTY_REASON',
      message: `阶段建议要写明依据（至少 ${String(PROPOSAL_REASON_MIN)} 个字符）`
    };
  }
  if (proposal.stage === 'GOAL_UNDERSTANDING') {
    return {
      accepted: false,
      code: 'GOAL_NEEDS_CONFIRMATION',
      message: '目标或范围变更必须由用户确认，本轮不自动切换；请先完成当前范围或把变更说明留给用户'
    };
  }
  const decided = facts.events.filter(
    (event): event is Extract<AgentEvent, { type: 'stage.proposal.decided' }> =>
      event.type === 'stage.proposal.decided' &&
      event.roundId === facts.roundId &&
      event.accepted
  );
  const normalized = reason.toLowerCase();
  const repeated = decided.some(event =>
    event.proposal.stage === proposal.stage &&
    event.proposal.reason.replace(/\s+/g, ' ').trim().toLowerCase() === normalized
  );
  if (repeated) {
    return {
      accepted: false,
      code: 'REPEATED',
      message: '相同阶段和相同依据已经提过；没有新证据就继续当前工作'
    };
  }
  const flow = projectStageTransitions(facts.events);
  const from = flow.transitions.at(-1)?.stage ?? null;
  const stageInstance = flow.transitions.filter(item => item.roundId === facts.roundId && item.stage === proposal.stage).length + 1;
  return {
    accepted: true,
    stage: proposal.stage,
    from,
    stageInstance,
    trigger: 'MODEL_PROPOSAL',
    reason,
    evidenceRefs: [...(proposal.evidenceRefs ?? [])],
    message: `已切换到${REENTRANT_STAGE_LABEL[proposal.stage]}（第 ${String(stageInstance)} 次进入）`
  };
}

/**
 * 模型可见的「阶段建议」工具描述。
 *
 * 放在共享层：Provider 直接暴露，CLI 应用桥接（MCP）也暴露；源端独立执行的
 * CLI 不暴露。是否切换始终由应用校验。
 */
export const STAGE_PROPOSAL_TOOL = {
  name: 'stage_propose',
  tool: 'stage.propose',
  description:
    '真实工具结果说明当前阶段的前提不成立、需要回到分析/计划，或需要在执行中插入一次验证时调用。' +
    '只提交目标阶段、理由与证据引用；应用会校验后决定是否切换。不要用它代替完成工作。',
  inputSchema: {
    type: 'object',
    properties: {
      stage: {
        type: 'string',
        enum: [...REENTRANT_STAGE_ORDER],
        description: `目标阶段：${REENTRANT_STAGE_ORDER.map(stage => `${stage}=${REENTRANT_STAGE_LABEL[stage]}`).join('，')}`
      },
      reason: { type: 'string', description: '触发这次调整的真实事实；至少 4 个字符' },
      evidenceRefs: {
        type: 'array',
        items: { type: 'string' },
        description: '证据引用，例如工具调用 id、命令或文件路径'
      }
    },
    required: ['stage', 'reason'],
    additionalProperties: false
  }
} as const;

/** 模型/应用桥接可用的阶段建议工具；源端独立执行不调用它。 */
export function stageProposalToolList<T>(tools: readonly T[]): [...T[], typeof STAGE_PROPOSAL_TOOL] {
  return [...tools, STAGE_PROPOSAL_TOOL];
}

/** 主对话/诊断共用的一句话；两边各写一遍会出现两种措辞。 */
export function describeStageTransition(
  record: Pick<StageTransitionRecord, 'stage' | 'from' | 'stageInstance' | 'trigger' | 'reason'>
): string {
  const target = REENTRANT_STAGE_LABEL[record.stage];
  const from = record.from ? `从${REENTRANT_STAGE_LABEL[record.from]}` : '起始';
  return `阶段 · 第 ${String(record.stageInstance)} 次进入${target}（${from}；触发：${STAGE_TRIGGER_LABEL[record.trigger]}）` +
    (record.reason ? ` · ${record.reason}` : '');
}
