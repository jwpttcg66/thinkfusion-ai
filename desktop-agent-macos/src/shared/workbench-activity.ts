/**
 * 工程工作台三页共用的调用与阶段身份。
 *
 * 轨迹、输出、统计都从同一份 `ObservabilityEvent` / `AgentEvent` 投影读数；
 * 工具与模型调用按「任务 + 运行 + 轮次 + 调用 id」归组，避免跨轮复用同一 id
 * 时串成一次调用。旧事件缺字段时按轮次内回退，不跨轮猜。
 */
import type { AgentEvent } from './contracts';
import type { ObservabilityEvent } from './observability';
import {
  projectStageTransitions,
  REENTRANT_STAGE_LABEL,
  STAGE_TRIGGER_LABEL,
  type ReentrantStage,
  type StageFlowTransition
} from './reentrant-stage';
import { COMPLETION_EXIT_TEXT, completionExitText } from './completion-decision';
import {
  completionNextActionText,
  cycleDecisionTypeText,
  cycleNextActionText
} from './cycle-labels';

export type CallStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'rejected' | 'unknown';

/** 一次工具调用只占一行：准备/开始/结果/失败都折进同一条。 */
export interface ToolCallRow {
  key: string;
  taskId: string;
  runId: string;
  roundId: string | null;
  callId: string;
  tool: string;
  owner: string | null;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  status: CallStatus;
  /** 派发前被拒（审批/权限/参数），不是执行后失败。 */
  rejected: boolean;
  /** 最值得定位的一条事件（结果/失败/拒绝优先）。 */
  eventId: string;
  args?: Record<string, unknown>;
  error?: string;
}

export function callIdentity(item: ObservabilityEvent): string {
  const call = item.callId ?? item.stepId ?? item.eventId;
  return `${item.taskId}|${item.runId}|${item.roundId ?? ''}|${call}`;
}

export function roundLabel(roundId: string | null | undefined): string {
  return roundId ? `轮次 ${roundId.slice(0, 8)}` : '未记录轮次';
}

function ownerOf(item: ObservabilityEvent): string | null {
  const participant = item.payload.participantId;
  if (typeof participant === 'string' && participant) return participant;
  return item.actor.type === 'subagent' ? item.actor.label : null;
}

function argsOf(item: ObservabilityEvent): Record<string, unknown> | undefined {
  const args = item.payload.args;
  return args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : undefined;
}

function durationOf(item: ObservabilityEvent): number | null {
  const value = item.payload.durationMs;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function groupToolCalls(activity: readonly ObservabilityEvent[]): ToolCallRow[] {
  const rows = new Map<string, ToolCallRow>();
  const order: string[] = [];
  for (const item of activity) {
    if (item.category !== 'tool') continue;
    const type = String(item.payload.type ?? '');
    if (!type.startsWith('step.')) continue;
    if (type === 'step.approval' || type === 'step.question' || type === 'step.question-resolved') continue;
    const key = callIdentity(item);
    let row = rows.get(key);
    if (!row) {
      row = {
        key,
        taskId: item.taskId,
        runId: item.runId,
        roundId: item.roundId ?? null,
        callId: String(item.callId ?? item.stepId ?? item.eventId),
        tool: String(item.payload.tool ?? item.actor.label),
        owner: ownerOf(item),
        startedAt: item.occurredAt,
        endedAt: null,
        durationMs: null,
        status: 'running',
        rejected: false,
        eventId: item.eventId,
        ...(argsOf(item) ? { args: argsOf(item) } : {})
      };
      rows.set(key, row);
      order.push(key);
    }
    if (row.owner === null) row.owner = ownerOf(item);
    if (row.args === undefined && argsOf(item)) row.args = argsOf(item);
    if (type === 'step.preparing' || type === 'step.started') {
      row.startedAt = Math.min(row.startedAt, item.occurredAt);
      if (row.status === 'running') row.eventId = item.eventId;
    }
    if (type === 'step.completed') {
      row.status = 'completed';
      row.endedAt = item.occurredAt;
      row.durationMs = durationOf(item);
      row.eventId = item.eventId;
    }
    if (type === 'step.failed') {
      const error = String(item.payload.error ?? '');
      const rejected = /拒绝|未授权|权限|审批|approval|denied/i.test(error);
      row.status = rejected ? 'rejected' : 'failed';
      row.rejected = rejected || row.rejected;
      row.error = error || row.error;
      row.endedAt = item.occurredAt;
      row.durationMs = durationOf(item) ?? row.durationMs;
      row.eventId = item.eventId;
    }
    if (type === 'step.approval-resolved' && item.payload.approved === false) {
      row.status = 'rejected';
      row.rejected = true;
      row.error = String(item.payload.reason ?? '审批被拒绝');
      row.endedAt = item.occurredAt;
      row.eventId = item.eventId;
    }
  }
  return order.map(key => rows.get(key)!).sort((left, right) => left.startedAt - right.startedAt);
}

export interface ModelCallRow {
  key: string;
  taskId: string;
  runId: string;
  roundId: string | null;
  callId: string;
  purpose: string;
  providerId: string | null;
  modelId: string | null;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  status: CallStatus;
  tokens: number | null;
  eventId: string;
}

export function groupModelCalls(activity: readonly ObservabilityEvent[]): ModelCallRow[] {
  const rows = new Map<string, ModelCallRow>();
  const order: string[] = [];
  for (const item of activity) {
    const type = String(item.payload.type ?? '');
    if (type !== 'task.model.call.started' && type !== 'task.model.call.finished') continue;
    const key = callIdentity(item);
    let row = rows.get(key);
    if (!row) {
      row = {
        key,
        taskId: item.taskId,
        runId: item.runId,
        roundId: item.roundId ?? null,
        callId: String(item.callId ?? item.eventId),
        purpose: String(item.payload.purpose ?? '未记录用途'),
        providerId: typeof item.payload.providerId === 'string' ? item.payload.providerId : null,
        modelId: typeof item.payload.modelId === 'string' ? item.payload.modelId : null,
        startedAt: item.occurredAt,
        endedAt: null,
        durationMs: null,
        status: 'running',
        tokens: null,
        eventId: item.eventId
      };
      rows.set(key, row);
      order.push(key);
    }
    if (typeof item.payload.providerId === 'string') row.providerId = item.payload.providerId;
    if (typeof item.payload.modelId === 'string') row.modelId = item.payload.modelId;
    if (typeof item.payload.purpose === 'string') row.purpose = item.payload.purpose;
    if (type === 'task.model.call.started') {
      row.startedAt = Math.min(row.startedAt, item.occurredAt);
      row.eventId = item.eventId;
    } else {
      const status = String(item.payload.status ?? '');
      row.status = status === 'completed' ? 'completed' : status === 'cancelled' ? 'cancelled' : 'failed';
      row.endedAt = item.occurredAt;
      row.durationMs = item.occurredAt - row.startedAt;
      const usage = item.payload.usage as { totalTokens?: unknown; inputTokens?: unknown; outputTokens?: unknown } | undefined;
      const total = typeof usage?.totalTokens === 'number' && Number.isFinite(usage.totalTokens)
        ? usage.totalTokens
        : typeof usage?.inputTokens === 'number' && Number.isFinite(usage.inputTokens)
          && typeof usage?.outputTokens === 'number' && Number.isFinite(usage.outputTokens)
          ? usage.inputTokens + usage.outputTokens
          : null;
      row.tokens = total;
      row.eventId = item.eventId;
    }
  }
  return order.map(key => rows.get(key)!).sort((left, right) => left.startedAt - right.startedAt);
}

export interface ToolSummary {
  tool: string;
  calls: number;
  failed: number;
  rejected: number;
  durationMs: number;
  timed: number;
  rounds: string[];
  locate: ToolCallRow | null;
}

/** 按工具名汇总；失败与「派发前拒绝」分开数。 */
export function summarizeToolCalls(rows: readonly ToolCallRow[]): ToolSummary[] {
  const map = new Map<string, ToolSummary>();
  for (const row of rows) {
    const hit = map.get(row.tool) ?? {
      tool: row.tool,
      calls: 0,
      failed: 0,
      rejected: 0,
      durationMs: 0,
      timed: 0,
      rounds: [],
      locate: null
    };
    hit.calls += 1;
    if (row.status === 'failed') {
      hit.failed += 1;
      if (!hit.locate || row.status === 'failed') hit.locate = row;
    }
    if (row.rejected) {
      hit.rejected += 1;
      if (!hit.locate) hit.locate = row;
    }
    if (typeof row.durationMs === 'number' && Number.isFinite(row.durationMs)) {
      hit.durationMs += row.durationMs;
      hit.timed += 1;
    }
    if (row.roundId && !hit.rounds.includes(row.roundId)) hit.rounds.push(row.roundId);
    map.set(row.tool, hit);
  }
  return [...map.values()].sort((left, right) => right.calls - left.calls);
}

export interface ModelSummary {
  source: string;
  purpose: string;
  calls: number;
  durationMs: number;
  timed: number;
  tokens: number;
  tokenCalls: number;
  rounds: string[];
}

export function summarizeModelCalls(rows: readonly ModelCallRow[]): ModelSummary[] {
  const map = new Map<string, ModelSummary>();
  for (const row of rows) {
    const source = row.modelId ?? row.providerId ?? '未记录来源';
    const key = `${source}|${row.purpose}`;
    const hit = map.get(key) ?? {
      source,
      purpose: row.purpose,
      calls: 0,
      durationMs: 0,
      timed: 0,
      tokens: 0,
      tokenCalls: 0,
      rounds: []
    };
    hit.calls += 1;
    if (typeof row.durationMs === 'number' && Number.isFinite(row.durationMs)) {
      hit.durationMs += row.durationMs;
      hit.timed += 1;
    }
    if (typeof row.tokens === 'number') {
      hit.tokens += row.tokens;
      hit.tokenCalls += 1;
    }
    if (row.roundId && !hit.rounds.includes(row.roundId)) hit.rounds.push(row.roundId);
    map.set(key, hit);
  }
  return [...map.values()].sort((left, right) => right.calls - left.calls);
}

export interface VerificationFailureRow {
  roundId: string | null;
  label: string;
  failed: number;
  /** 报告事件；用于跳到输出页同一条记录。 */
  eventId?: string;
}

/** 验证失败也属于失败分布：工具都完成、但检查未通过时，统计不能显示 0。 */
export function verificationFailures(events: readonly AgentEvent[]): VerificationFailureRow[] {
  const rows: VerificationFailureRow[] = [];
  for (const event of events) {
    if (event.type !== 'report.ready') continue;
    const verification = event.report.verification;
    if (!verification || verification.verified) continue;
    const checks = verification.checks;
    const failedChecks: string[] = [];
    if (checks?.compile.status === 'failed') failedChecks.push('编译');
    if (checks?.run?.status === 'failed') failedChecks.push('运行');
    if (checks?.tests.status === 'failed') failedChecks.push('测试');
    if (checks?.diagnostics.status === 'failed') failedChecks.push('诊断');
    const label = failedChecks.length > 0 ? `验证 · ${failedChecks.join('、')}` : '验证未通过';
    rows.push({
      roundId: event.roundId ?? null,
      label,
      failed: failedChecks.length > 0 ? failedChecks.length : 1,
      ...(event.eventId ? { eventId: event.eventId } : {})
    });
  }
  return rows;
}

export type TrajectoryNode =
  | {
      kind: 'stage';
      at: number;
      key: string;
      eventId?: string;
      transition: StageFlowTransition;
    }
  | { kind: 'tool'; at: number; key: string; tool: ToolCallRow }
  | {
      kind: 'marker';
      at: number;
      key: string;
      eventId: string;
      label: string;
      detail: string;
      tone: 'info' | 'warn' | 'ok';
      roundId?: string;
    };

function stageNode(transition: StageFlowTransition): TrajectoryNode {
  return {
    kind: 'stage',
    at: transition.at,
    key: `stage:${transition.transitionId}`,
    ...(transition.eventId ? { eventId: transition.eventId } : {}),
    transition
  };
}

/**
 * 轨迹的唯一条时间线：阶段转移、工具调用、轮次/暂停/恢复/决策标记按发生顺序。
 * 不再另列一份「准备/开始/完成」事件流——原始事件在输出页查。
 */
export function buildTrajectory(
  events: readonly AgentEvent[],
  activity: readonly ObservabilityEvent[]
): TrajectoryNode[] {
  const nodes: TrajectoryNode[] = projectStageTransitions(events).transitions.map(stageNode);
  const tools = groupToolCalls(activity);
  for (const tool of tools) {
    nodes.push({ kind: 'tool', at: tool.startedAt, key: `tool:${tool.key}`, tool });
  }
  for (const item of activity) {
    const type = String(item.payload.type ?? '');
    const roundId = item.roundId;
    if (type === 'round.started') {
      const number = Number(item.payload.roundNumber ?? NaN);
      nodes.push({
        kind: 'marker',
        at: item.occurredAt,
        key: `round:${item.roundId ?? item.eventId}`,
        eventId: item.eventId,
        label: Number.isFinite(number) ? `第 ${String(number)} 轮开始` : '新一轮开始',
        detail: String(item.payload.inputType ?? ''),
        tone: 'info',
        ...(roundId ? { roundId } : {})
      });
    }
    if (item.category === 'lifecycle' && type === 'cycle.decision.created') {
      nodes.push({
        kind: 'marker',
        at: item.occurredAt,
        key: `decision:${item.eventId}`,
        eventId: item.eventId,
        label: `循环决策 · ${cycleDecisionTypeText(String(item.payload.decisionType ?? ''))}`,
        detail: String(item.payload.reason ?? ''),
        tone: item.payload.decisionType === 'COMPLETE' ? 'ok' : 'warn',
        ...(roundId ? { roundId } : {})
      });
    }
    if (type === 'task.fault.stopped') {
      nodes.push({
        kind: 'marker',
        at: item.occurredAt,
        key: `fault:${item.eventId}`,
        eventId: item.eventId,
        label: `停在 ${String(item.payload.landedStatus ?? '未知状态')}`,
        detail: [item.payload.headline, item.payload.error].filter(Boolean).map(String).join('；'),
        tone: 'warn',
        ...(roundId ? { roundId } : {})
      });
    }
    if (type === 'stage.recovered') {
      nodes.push({
        kind: 'marker',
        at: item.occurredAt,
        key: `recovered:${item.eventId}`,
        eventId: item.eventId,
        label: '恢复执行',
        detail: String(item.payload.note ?? ''),
        tone: 'info',
        ...(roundId ? { roundId } : {})
      });
    }
    if (type === 'task.next_action.prepared') {
      const action = item.payload.action as {
        actionId?: string;
        trigger?: { kind?: string };
        goalVersion?: number;
      } | undefined;
      nodes.push({
        kind: 'marker',
        at: item.occurredAt,
        key: `action:${action?.actionId ?? item.eventId}`,
        eventId: item.eventId,
        label: '下一动作已准备',
        detail: [
          action?.actionId ? `动作：${action.actionId}` : '',
          action?.trigger?.kind ? `触发：${action.trigger.kind}` : '',
          action?.goalVersion !== undefined ? `目标版本：v${String(action.goalVersion)}` : ''
        ].filter(Boolean).join('；'),
        tone: 'info',
        ...(roundId ? { roundId } : {})
      });
    }
    if (type === 'task.next_action.updated' && item.payload.state === 'unknown') {
      nodes.push({
        kind: 'marker',
        at: item.occurredAt,
        key: `action-unknown:${item.eventId}`,
        eventId: item.eventId,
        label: '下一动作结果未知',
        detail: String(item.payload.reason ?? '有派发意图，但没有找到对应报告'),
        tone: 'warn',
        ...(roundId ? { roundId } : {})
      });
    }
    if (type === 'goal.evidence.satisfied') {
      nodes.push({
        kind: 'marker',
        at: item.occurredAt,
        key: `goal-satisfied:${item.eventId}`,
        eventId: item.eventId,
        label: '轮内目标证据已满足',
        detail: [
          String(item.payload.reason ?? ''),
          Array.isArray(item.payload.evidenceRefs) && item.payload.evidenceRefs.length > 0
            ? `证据：${item.payload.evidenceRefs.map(String).join('、')}`
            : '',
          Number(item.payload.blockedCallCount ?? 0) > 0
            ? `收口后拦下 ${String(item.payload.blockedCallCount)} 次无关调用`
            : ''
        ].filter(Boolean).join('；'),
        tone: 'ok',
        ...(roundId ? { roundId } : {})
      });
    }
    if (type === 'task.completion.decided') {
      const decision = item.payload.decision as {
        exit?: keyof typeof COMPLETION_EXIT_TEXT;
        nextAction?: string;
        reason?: string;
        missingEvidence?: Array<{ description?: string; missingObservation?: string }>;
      } | undefined;
      const missing = decision?.missingEvidence ?? [];
      nodes.push({
        kind: 'marker',
        at: item.occurredAt,
        key: `completion:${item.eventId}`,
        eventId: item.eventId,
        label: `完成判定 · ${completionExitText(decision?.exit)}`,
        detail: [
          decision?.nextAction
            ? `下一动作：${completionNextActionText(decision.exit, decision.nextAction)}`
            : '',
          decision?.reason ? `理由：${decision.reason}` : '',
          ...missing.slice(0, 3).map(gap =>
            `缺证据：${gap.description ?? ''}｜需要 ${gap.missingObservation ?? '未记录'}`
          )
        ].filter(Boolean).join('；'),
        tone: decision?.exit === 'passed'
          ? 'ok'
          : decision?.exit === 'failed' || decision?.exit === 'cancelled'
            ? 'warn'
            : 'info',
        ...(roundId ? { roundId } : {})
      });
    }
    if (type === 'analysis.card.created') {
      const card = (item.payload.card ?? {}) as { cardId?: string; conclusion?: string; openItems?: string[]; sources?: string[] };
      nodes.push({
        kind: 'marker',
        at: item.occurredAt,
        key: `analysis-card:${eventIdSafe(item)}`,
        eventId: item.eventId,
        label: `分析卡片 · ${card.conclusion ?? '无结论'}`,
        detail: [
          ...(card.openItems?.length ? [`未确认 ${String(card.openItems.length)} 项`] : []),
          ...(card.sources?.length ? [`来源 ${card.sources.join('、')}`] : [])
        ].join('；'),
        tone: (card.openItems?.length ?? 0) > 0 ? 'warn' : 'info',
        ...(roundId ? { roundId } : {})
      });
    }
    if (type === 'task.completed' || type === 'task.failed' || type === 'task.cancelled') {
      nodes.push({
        kind: 'marker',
        at: item.occurredAt,
        key: `final:${item.eventId}`,
        eventId: item.eventId,
        label: type === 'task.completed' ? '任务完成' : type === 'task.failed' ? '任务失败' : '任务取消',
        detail: String(item.payload.summary ?? item.payload.error ?? ''),
        tone: type === 'task.completed' ? 'ok' : 'warn',
        ...(roundId ? { roundId } : {})
      });
    }
  }
  return nodes.sort((left, right) => left.at - right.at || left.key.localeCompare(right.key));
}

/** 轨迹节点的一句话（主对话/测试共用，避免两处措辞）。 */
export function trajectoryNodeText(node: TrajectoryNode): string {
  if (node.kind === 'stage') {
    const from = node.transition.from ? REENTRANT_STAGE_LABEL[node.transition.from] : '起始';
    return `${from} → ${REENTRANT_STAGE_LABEL[node.transition.stage]} · 第 ${String(node.transition.stageInstance)} 次 · ${STAGE_TRIGGER_LABEL[node.transition.trigger]}`;
  }
  if (node.kind === 'tool') {
    return `${node.tool.tool} · ${node.tool.status === 'completed' ? '完成' : node.tool.status === 'failed' ? '失败' : node.tool.rejected ? '拒绝' : '进行中'}`;
  }
  return node.label;
}

/** 按轮次找该轮的第一条阶段/工具，供统计下钻。 */
export function firstNodeOfRound(nodes: readonly TrajectoryNode[], roundId: string): TrajectoryNode | null {
  return nodes.find(node => {
    if (node.kind === 'stage') return node.transition.roundId === roundId;
    if (node.kind === 'tool') return node.tool.roundId === roundId;
    return node.roundId === roundId;
  }) ?? null;
}

function eventIdSafe(item: ObservabilityEvent): string {
  return String(item.payload.card && typeof item.payload.card === 'object'
    ? (item.payload.card as { cardId?: string }).cardId ?? item.eventId
    : item.eventId);
}

export function nodeRoundId(node: TrajectoryNode): string | null {
  if (node.kind === 'stage') return node.transition.roundId || null;
  if (node.kind === 'tool') return node.tool.roundId;
  return node.roundId ?? null;
}

export function stageExists(stage: string): stage is ReentrantStage {
  return ['GOAL_UNDERSTANDING', 'ANALYSIS', 'PLANNING', 'IMPLEMENTATION', 'VERIFICATION', 'REVIEW'].includes(stage);
}
