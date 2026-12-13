import type {
  CycleDecisionType,
  CycleNextAction,
  GceCycleStage
} from './cycle-decision';
import { CYCLE_NEXT_ACTION_TEXT } from './cycle-decision';
import type { CycleConclusionType, CycleStage } from './goal-driven-cycle';
import type { CompletionExit } from './completion-decision';

/** 界面只展示这些中文说法；原始枚举只保留在事件、日志与详情参数中。 */
export const CYCLE_DECISION_TYPE_TEXT: Record<CycleDecisionType, string> = {
  CONTINUE: '继续当前阶段',
  REPAIR: '需要修复',
  REPLAN: '需要重新规划',
  REDESIGN: '需要重新设计',
  REANALYZE: '需要重新分析',
  CLARIFY_GOAL: '需要澄清目标',
  CHANGE_PROPOSED: '目标变更待确认',
  WAIT_USER: '等待用户决定',
  PAUSE: '预算用尽，暂停',
  BLOCKED: '受阻，等待处理',
  COMPLETE: '本轮已完成',
  FAIL_DELIVERY: '交付验收未通过',
  ABORT: '终止'
};

/** 旧 `cycle.snapshot.decision` 的四出口；它们不是新的 CycleDecisionType。 */
export const CYCLE_SNAPSHOT_DECISION_TEXT = {
  complete: '本轮完成',
  repair: '需要修复',
  fail_budget: '预算用尽',
  fail_delivery: '交付验收未通过',
  observe: '继续观察'
} as const satisfies Record<'complete' | 'repair' | 'fail_budget' | 'fail_delivery' | 'observe', string>;

export const CYCLE_CONCLUSION_TYPE_TEXT: Record<CycleConclusionType, string> = {
  accepted: '已通过',
  accepted_with_risks: '带风险通过',
  needs_fix: '需要修复，修完再进下一轮',
  needs_review: '需要补充审核',
  needs_redesign: '需要重新设计',
  needs_analysis: '需要继续分析',
  unresolved: '争议未决',
  blocked: '受阻，等待处理',
  aborted: '已终止',
  in_progress: '进行中'
};

export const CYCLE_STAGE_TEXT: Record<CycleStage, string> = {
  goal_reasoning: '目标理解',
  analysis: '工程分析',
  design: '方案设计',
  design_debate: '方案辩论',
  planning: '计划',
  implementation: '实施',
  verification: '验证',
  review: '审核',
  review_debate: '审核辩论',
  conclusion: '交付结论',
  done: '完成'
};

export const GCE_CYCLE_STAGE_TEXT: Record<GceCycleStage, string> = {
  GOAL_REASONING: '目标理解',
  ANALYSIS: '工程分析',
  DESIGN: '方案设计',
  DESIGN_DEBATE: '方案辩论',
  PLANNING: '计划',
  IMPLEMENTATION: '实施',
  VERIFICATION: '验证',
  REVIEW: '审核',
  REVIEW_DEBATE: '审核辩论',
  CONCLUSION: '交付结论',
  GOAL_FIT: '目标符合度',
  NEXT_DECISION: '后续决策'
};

function rawText(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 未知值原样返回，避免新枚举还没补文案时被吞成“未记录”。 */
export function cycleDecisionTypeText(value: string | null | undefined): string {
  const raw = rawText(value);
  if (!raw) return '未记录';
  if (raw in CYCLE_DECISION_TYPE_TEXT) {
    return CYCLE_DECISION_TYPE_TEXT[raw as CycleDecisionType];
  }
  const snapshotKey = raw.toLowerCase();
  if (snapshotKey in CYCLE_SNAPSHOT_DECISION_TEXT) {
    return CYCLE_SNAPSHOT_DECISION_TEXT[snapshotKey as keyof typeof CYCLE_SNAPSHOT_DECISION_TEXT];
  }
  return raw;
}

export function cycleNextActionText(value: string | null | undefined): string {
  const raw = rawText(value);
  if (!raw) return '未记录';
  return CYCLE_NEXT_ACTION_TEXT[raw as CycleNextAction] ?? raw;
}

/**
 * 完成判定里的下一动作。验收未通过但下一动作是开轮时，这一轮实际是修复轮；
 * 只写「开下一轮」会像跳过失败直接继续，必须把「先修复」说出来。
 */
export function completionNextActionText(
  exit: CompletionExit | string | null | undefined,
  nextAction: string | null | undefined
): string {
  const next = rawText(nextAction);
  if (rawText(exit) === 'failed' && next === 'open_next_round') {
    return '先修复再进下一轮';
  }
  return cycleNextActionText(next);
}

/**
 * 未结束任务的循环结论必须跟随本轮决策。正常的“差证据、继续下一批模块”
 * 不是修复结论；只有决策确实要求修复、验收失败或高风险审核问题未关闭时，
 * 才显示 needs_fix。历史 snapshot 的旧结论不能把后续正常轮次一直钉在修复态。
 */
export function activeCycleConclusionType(input: {
  decision: string | null | undefined;
  acceptanceVerdict?: string | null;
  reviewNeedsFix?: boolean;
  desktopStillOpen?: boolean;
}): CycleConclusionType {
  const decision = rawText(input.decision);
  if (
    input.reviewNeedsFix
    || input.desktopStillOpen
    || rawText(input.acceptanceVerdict) === 'failed'
    || decision === 'REPAIR'
    || decision === 'FAIL_DELIVERY'
  ) {
    return 'needs_fix';
  }
  if (decision === 'REDESIGN') return 'needs_redesign';
  if (decision === 'ABORT') return 'aborted';
  if (
    decision === 'BLOCKED'
    || decision === 'WAIT_USER'
    || decision === 'CLARIFY_GOAL'
    || decision === 'CHANGE_PROPOSED'
    || decision === 'PAUSE'
  ) {
    return 'blocked';
  }
  return 'in_progress';
}

export function cycleConclusionTypeText(value: string | null | undefined): string {
  const raw = rawText(value);
  if (!raw) return '未记录';
  const key = raw.toLowerCase();
  if (key in CYCLE_CONCLUSION_TYPE_TEXT) {
    return CYCLE_CONCLUSION_TYPE_TEXT[key as CycleConclusionType];
  }
  return raw;
}

export function cycleStageText(value: string | null | undefined): string {
  const raw = rawText(value);
  if (!raw) return '未记录';
  if (raw in CYCLE_STAGE_TEXT) return CYCLE_STAGE_TEXT[raw as CycleStage];
  if (raw in GCE_CYCLE_STAGE_TEXT) return GCE_CYCLE_STAGE_TEXT[raw as GceCycleStage];
  if (raw === 'GOAL_UNDERSTANDING') return '目标理解';
  return raw;
}
