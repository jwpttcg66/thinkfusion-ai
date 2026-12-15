/** 统一任务事件契约的兼容层：旧 AgentEvent 逐步补齐，不要求一次改完所有 emit。 */
import type { AgentEvent, TaskEventPhase } from './contracts';
import type { ConversationEvent } from './conversation';
import { isContextComponentType } from './context-component-events';
import { lifecycleOfConversation, type LifecyclePhase } from './task-lifecycle';

export interface TaskEventEnvelope {
  eventId: string;
  taskId: string;
  runId: string;
  roundId?: string;
  stepId?: string;
  attemptId?: string;
  sequence: number;
  occurredAt: number;
  phase: TaskEventPhase;
  type: string;
  payload: Record<string, unknown>;
}

export function isPlanningCall(purpose: import('./contracts').ModelCallPurpose): boolean {
  return purpose === 'goal_analysis' || purpose === 'planning' || purpose === 'plan_repair'
    || purpose === 'planning_selection' || purpose === 'planning_consultation';
}

export function phaseOfEvent(event: AgentEvent['type'] | AgentEvent): TaskEventPhase {
  const type = typeof event === 'string' ? event : event.type;
  if (typeof event !== 'string' &&
      (event.type === 'task.model.call.started' || event.type === 'task.model.call.finished')) {
    if (event.purpose === 'goal_analysis') return 'understanding';
    return isPlanningCall(event.purpose) ? 'planning' : 'review';
  }
  if (typeof event !== 'string' && 'purpose' in event && event.purpose === 'goal_analysis') return 'understanding';
  switch (type) {
    case 'task.updated': return 'understanding';
    case 'round.started':
    case 'round.delta':
    case 'round.peer':
    case 'round.answer':
    case 'task.model.call.started':
    case 'task.model.call.finished': return 'planning';
    case 'plan.ready':
    case 'plan.invalid':
    case 'plan.review.progress':
    case 'plan.review.bridge':
    case 'plan.debated':
    case 'step.approval':
    case 'step.approval-resolved': return 'approval';
    case 'execution.bridge':
    case 'step.started':
    case 'step.completed':
    case 'step.failed': return 'execution';
    case 'report.ready': return 'verification';
    case 'context.skill.loaded':
    case 'context.plugin.used': return 'understanding';
    case 'review.ready':
    case 'review.disposition': return 'review';
    case 'task.completed': return 'delivery';
    case 'task.failed':
    case 'task.cancelled': return 'terminal';
    default: return 'execution';
  }
}

export function taskIdOf(event: AgentEvent): string | null {
  if ('taskId' in event && typeof event.taskId === 'string') return event.taskId;
  if (event.type === 'task.updated') return event.task.taskId;
  return null;
}

function compareEvents(a: AgentEvent, b: AgentEvent): number {
  if (typeof a.sequence === 'number' && typeof b.sequence === 'number' && a.sequence !== b.sequence) {
    return a.sequence - b.sequence;
  }
  return a.at - b.at;
}

/**
 * 同一任务内按 sequence 排序，无 sequence 的旧事件保持到达顺序。
 *
 * 原来每收到一个流式片段都会复制整份事件数组并全量排序。真机里一个回答能
 * 打出几百个 `round.delta`，事件越多越慢，主对话刚开始流式输出时就卡。
 * 这里按主进程同一口径合并同一 stream 的 delta（只留最新快照），顺序正确的
 * 新事件直接追加，只有真正乱序时才排序。
 */
export function mergeTaskEvent<T extends AgentEvent>(list: readonly T[], event: T): T[] {
  if (event.type === 'round.delta') {
    const index = list.findIndex(item =>
      item.type === 'round.delta' &&
      item.taskId === event.taskId &&
      item.roundId === event.roundId &&
      (event.streamId
        ? item.streamId === event.streamId
        : item.streamId === undefined && item.participantId === event.participantId)
    );
    if (index >= 0) {
      const next = [...list];
      next[index] = event;
      return next;
    }
  }
  if (event.eventId && list.some(item => item.eventId === event.eventId)) return [...list];
  const last = list[list.length - 1];
  if (!last || compareEvents(last, event) <= 0) return [...list, event];
  return [...list, event].sort(compareEvents);
}

/**
 * Renderer event state split into durable history and the current stream.
 *
 * A token batch only replaces its own entry in `live`; it must not clone or sort
 * the whole settled event list. Boundary events fold the latest snapshots into
 * history exactly once, then clear the live side.
 */
export interface TaskEventState {
  settled: AgentEvent[];
  live: AgentEvent[];
}

export const EMPTY_TASK_EVENT_STATE: TaskEventState = { settled: [], live: [] };

export function settledTaskEventState(events: readonly AgentEvent[]): TaskEventState {
  return { settled: [...events], live: [] };
}

export function isTaskStreamBoundary(event: AgentEvent): boolean {
  return event.type === 'round.started'
    || event.type === 'round.answer'
    || event.type === 'task.model.call.finished'
    || event.type === 'task.completed'
    || event.type === 'task.failed'
    || event.type === 'task.cancelled';
}

export function reduceTaskEventState(state: TaskEventState, event: AgentEvent): TaskEventState {
  if (event.type === 'round.delta') {
    return { ...state, live: mergeTaskEvent(state.live, event) };
  }
  if (isTaskStreamBoundary(event) && state.live.length > 0) {
    const settled = state.live.reduce((list, item) => mergeTaskEvent(list, item), state.settled);
    return { settled: mergeTaskEvent(settled, event), live: [] };
  }
  return { ...state, settled: mergeTaskEvent(state.settled, event) };
}

export function reduceTaskEventBatch(
  state: TaskEventState,
  events: readonly AgentEvent[]
): TaskEventState {
  return events.reduce(reduceTaskEventState, state);
}

/** Materialize current stream snapshots only for a visible consumer. */
export function withLiveTaskEvents(
  settled: readonly AgentEvent[],
  live: readonly AgentEvent[]
): AgentEvent[] {
  if (live.length === 0) return settled as AgentEvent[];
  return live.reduce((list, event) => mergeTaskEvent(list, event), settled as AgentEvent[]);
}


/** General/Knowledge 的会话事件 → 统一 TaskEvent 适配器；不创建假 AgentTask。 */
export function conversationEventToTaskEvent(
  event: ConversationEvent,
  meta: { eventId: string; sequence: number; runId?: string }
): TaskEventEnvelope | null {
  const conversationId =
    'conversationId' in event
      ? event.conversationId
      : event.type === 'conversation.created' || event.type === 'conversation.updated'
        ? event.conversation.conversationId
        : event.type === 'message.added'
          ? event.message.conversationId
          : null;
  if (!conversationId) return null;
  const phase: TaskEventPhase =
    event.type === 'conversation.deleted'
      ? 'terminal'
      : event.type === 'debate.progress'
        ? 'review'
        : isContextComponentType(event.type)
          ? 'understanding'
        : event.type === 'answer.delta'
          ? 'delivery'
          : event.type === 'message.added'
            ? event.message.role === 'synthesis'
              ? 'delivery'
              : event.message.role === 'channel'
                ? 'execution'
                : 'understanding'
            : event.type === 'channel.phase'
              ? event.phase === 'answered'
                ? 'delivery'
                : event.phase === 'failed'
                  ? 'terminal'
                  : 'execution'
              : event.type === 'plan.artifact.started' ||
                  event.type === 'plan.artifact.ready' ||
                  event.type === 'plan.artifact.failed' ||
                  event.type === 'plan.artifact.cancelled' ||
                  event.type === 'plan.artifact.superseded'
                ? 'planning'
              : event.type === 'conversation.created' || event.type === 'conversation.updated'
                ? toEventPhase(lifecycleOfConversation(event.conversation.status))
                : 'understanding';
  return {
    eventId: meta.eventId,
    taskId: conversationId,
    runId: meta.runId ?? conversationId,
    sequence: meta.sequence,
    occurredAt: event.at,
    phase,
    type: event.type,
    payload: { ...event, phase }
  };
}


function toEventPhase(phase: LifecyclePhase): TaskEventPhase {
  switch (phase) {
    case 'clarification': return 'planning';
    case 'executing': return 'execution';
    case 'verifying': return 'verification';
    case 'reviewing': return 'review';
    case 'delivering': return 'delivery';
    case 'completed': return 'delivery';
    case 'failed':
    case 'cancelled': return 'terminal';
    case 'approval': return 'approval';
    case 'planning': return 'planning';
    default: return 'understanding';
  }
}
