/** 只读流程观察：复用任务、GDC 和原始事件，不调度、不推断阶段完成。 */
import type { AgentEvent, AgentTask } from './contracts';
import type { GoalDrivenWorkbenchView } from './goal-driven-cycle';
import { CYCLE_NEXT_ACTION_TEXT } from './cycle-decision';
import { fromAgentEvent, type ObservabilityEvent } from './observability';
import { gceStageOfReentrantStage, projectStageTransitions } from './reentrant-stage';
import { sessionStatus } from './session-progress';
import { buildConclusion, deliverablesOfReport } from './task-conversation';

export const FLOW_STAGE_LABEL: Record<string, string> = {
  GOAL_REASONING: '目标理解', ANALYSIS: '问题分析', DESIGN: '方案设计', DESIGN_DEBATE: '方案辩论',
  PLANNING: '规划', IMPLEMENTATION: '实施', VERIFICATION: '验证', REVIEW: '审核', REVIEW_DEBATE: '审核辩论',
  CONCLUSION: '交付结论', GOAL_FIT: '目标符合度', NEXT_DECISION: '后续决策'
};
const WAITING: Record<string, string> = {
  awaiting_approval: '等待你确认执行计划', awaiting_clarification: '等待你补充信息',
  awaiting_next_round: '等待你决定是否继续', budget_exhausted: '等待追加预算或结束任务',
  paused: '任务已暂停，等待恢复', interrupted: '任务已中断，等待恢复与副作用核对',
  blocked: '任务受阻，需要处理原因后再继续', plan_ready: '计划已生成，等待后续门禁结果'
};

export function projectFlowObservation(task: AgentTask, input: readonly AgentEvent[], workbench?: GoalDrivenWorkbenchView | null) {
  const seen = new Set<string>();
  const records = input.flatMap(raw => {
    const event = fromAgentEvent(raw);
    if (!event || event.taskId !== task.taskId || seen.has(event.eventId)) return [];
    seen.add(event.eventId);
    return [{ raw, event }];
  }).sort((a, b) => a.event.sequence - b.event.sequence || a.event.occurredAt - b.event.occurredAt);
  const stopped = !sessionStatus(task.status, '').ticking;
  // 阶段实例与转移：主对话和诊断都读这一份；新记录优先，旧任务按阶段事件派生。
  const stageFlow = projectStageTransitions(input);
  const calls = new Map<string, ObservabilityEvent>();
  const tools = new Map<string, ObservabilityEvent>();
  const modelStarts = new Set<string>();
  const toolStarts = new Set<string>();
  const stages: Array<{ event: ObservabilityEvent; stage: string; label: string; state: string; reason: string; roundNumber?: number }> = [];
  const roundNumbers = new Map<string, number>();
  const openStages = new Map<string, ObservabilityEvent>();
  const warnings: Array<{ text: string; event: ObservabilityEvent }> = [];
  // 有阶段转移记录时，同一轮二次进入是合法的：记录会关闭上一个阶段，
  // 不再把「重复开始」「没有完成」当记录缺陷报给用户。
  const reentered = new Set<string>();
  const reports: Array<{ event: ObservabilityEvent; report: Extract<AgentEvent, { type: 'report.ready' }>['report'] }> = [];
  const reviews: Array<{ event: ObservabilityEvent; review: Extract<AgentEvent, { type: 'review.ready' }> }> = [];
  const proposals: Array<{ event: ObservabilityEvent; value: Extract<AgentEvent, { type: 'stage.proposal.decided' }> }> = [];
  const reviewRequests: Array<{ event: ObservabilityEvent; value: Extract<AgentEvent, { type: 'review.requested' }> }> = [];
  const files = new Map<string, ObservabilityEvent>();
  let decision: { event: ObservabilityEvent; value: Extract<AgentEvent, { type: 'cycle.decision.created' }> } | null = null;
  let criterionEvent: ObservabilityEvent | null = null;
  for (const { raw, event } of records) {
    if (raw.type === 'round.started') roundNumbers.set(raw.roundId, raw.roundNumber);
    const key = `${event.roundId ?? ''}:${event.callId ?? event.stepId ?? event.eventId}`;
    if (raw.type === 'task.model.call.started') { calls.set(key, event); modelStarts.add(key); }
    if (raw.type === 'task.model.call.finished') calls.delete(key);
    if (raw.type === 'step.started') { tools.set(key, event); toolStarts.add(key); }
    if (raw.type === 'step.completed' || raw.type === 'step.failed') tools.delete(key);
    if (raw.type === 'cycle.stage.started' || raw.type === 'cycle.stage.completed' || raw.type === 'cycle.stage.skipped') {
      const base = `${raw.cycleId}:${raw.stage}:`;
      const stageKey = base + (event.roundId ?? '');
      const state = raw.type === 'cycle.stage.started' ? '开始' : raw.type === 'cycle.stage.completed' ? '完成' : '已跳过';
      stages.push({ event, stage: raw.stage, label: FLOW_STAGE_LABEL[raw.stage] ?? raw.stage, state, reason: raw.reason ?? '', roundNumber: event.roundId ? roundNumbers.get(event.roundId) : undefined });
      if (raw.type === 'cycle.stage.started') {
        if (openStages.has(stageKey)) warnings.push({ text: `${FLOW_STAGE_LABEL[raw.stage]}重复开始，需核对原始事件`, event });
        openStages.set(stageKey, event);
      } else {
        const matchingKey = openStages.has(stageKey) ? stageKey : base;
        if (raw.type === 'cycle.stage.completed' && !openStages.has(matchingKey)) warnings.push({ text: `${FLOW_STAGE_LABEL[raw.stage]}完成前未找到对应开始记录`, event });
        openStages.delete(matchingKey);
      }
    }
    if (raw.type === 'stage.transition.recorded') {
      const record = raw.record;
      if (record.stageInstance > 1) reentered.add(`${record.roundId}:${record.stage}`);
      const target = gceStageOfReentrantStage(record.stage);
      for (const [key, open] of openStages) {
        if (open.roundId !== record.roundId) continue;
        if (String(open.payload.stage) !== target) openStages.delete(key);
      }
    }
    if (raw.type === 'report.ready') {
      reports.push({ event, report: raw.report });
      for (const file of deliverablesOfReport(raw.report)) files.set(file, event);
    }
    if (raw.type === 'review.ready') reviews.push({ event, review: raw });
    if (raw.type === 'stage.proposal.decided') proposals.push({ event, value: raw });
    if (raw.type === 'review.requested') reviewRequests.push({ event, value: raw });
    if (raw.type === 'cycle.decision.created') decision = { event, value: raw };
    if (raw.type === 'goal.contract.stale') criterionEvent = null;
    if (raw.type === 'goal.fit' || raw.type === 'goal.contract.updated') criterionEvent = event;
  }
  if (stopped) {
    for (const event of [...calls.values(), ...tools.values()]) warnings.push({ text: '任务已停止，但该调用没有记录结束；不据此判断仍在执行', event });
    for (const event of openStages.values()) {
      const stageName = String(event.payload.stage);
      const reentrantName = stageName === 'GOAL_REASONING' ? 'GOAL_UNDERSTANDING' : stageName;
      if (reentered.has(`${event.roundId}:${reentrantName}`)) continue;
      warnings.push({ text: '任务已停止，该阶段没有记录完成或跳过', event });
    }
  }
  // 二次进入已在记录里写清，不再报「重复开始」。
  const filteredWarnings = warnings.filter(warning => {
    if (!warning.text.includes('重复开始')) return true;
    const stageName = String(warning.event.payload.stage);
    const reentrantName = stageName === 'GOAL_REASONING' ? 'GOAL_UNDERSTANDING' : stageName;
    return !reentered.has(`${warning.event.roundId}:${reentrantName}`);
  });
  const active = stopped ? [] : [...calls.values(), ...tools.values()];
  const waitingReason = WAITING[task.status] ? [WAITING[task.status], task.error].filter(Boolean).join('：') : task.error ?? null;
  const currentStage = [...openStages.values()].at(-1);
  const latestStage = stages.at(-1);
  const currentRoundDecision = decision && (!task.currentRoundId || decision.event.roundId === task.currentRoundId) ? decision : null;
  // 结论/验收/目标物与主会话、协作面板共用同一个投影（FV-04）。
  // 不在这里重新评估验收，也不另造一套「通过」措辞。
  const conclusion = buildConclusion(input, {
    summary: task.summary,
    status: task.status,
    error: task.error
  });
  return {
    taskId: task.taskId, status: sessionStatus(task.status, '').label, stopped, waitingReason,
    currentStage: currentStage && !stopped ? FLOW_STAGE_LABEL[String(currentStage.payload.stage)] ?? String(currentStage.payload.stage) : null,
    latestStage, active, stages, warnings: filteredWarnings, reports, reviews, proposals, reviewRequests,
    transitions: stageFlow.transitions,
    stageSource: stageFlow.source,
    stageCounts: stageFlow.stageCounts,
    stageWarnings: stageFlow.warnings,
    decision, next: currentRoundDecision ? CYCLE_NEXT_ACTION_TEXT[currentRoundDecision.value.nextAction] : null,
    criteria: criterionEvent && workbench?.workId === task.taskId ? workbench.goal.criteria ?? [] : [], criterionEvent,
    files: [...files].map(([path, event]) => ({ path, event })),
    conclusion,
    acceptance: conclusion?.acceptance ?? null,
    gaps: conclusion?.acceptance?.unmet ?? [],
    deliverables: conclusion ? conclusion.deliverables : [...files.keys()],
    stopReason: conclusion?.acceptance?.stopReason ?? (stopped ? task.error ?? null : null),
    counts: { models: modelStarts.size, tools: toolStarts.size, events: records.length },
    latestEvent: records.at(-1)?.event ?? null,
    events: records.map(record => record.event)
  };
}
