/** P1：任务级模型调用/Token 账本。只归并原始事件，不做预算判定。 */
import type { AgentEvent, ModelCallUsage } from './contracts';

export interface ModelCallAccounting {
  modelCalls: number | null;
  tokens: number | null;
  knownCalls: number;
  unknownCalls: number;
  interruptedCalls: number;
}

interface CallRecord {
  started: boolean;
  finished?: Extract<AgentEvent, { type: 'task.model.call.finished' }>;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function tokenCount(usage: ModelCallUsage | null | undefined): number | null {
  if (!usage) return null;
  if (finite(usage.inputTokens) && finite(usage.outputTokens)) {
    return usage.inputTokens + usage.outputTokens;
  }
  return null;
}

/**
 * 按 callId 去重；Provider 内部重试仍是一个逻辑调用。
 * started 后没有 finished 的调用按 interrupted 计数，Token 保持未知。
 */
export function aggregateModelCallUsage(
  events: readonly AgentEvent[],
  accountingVersion?: 1
): ModelCallAccounting {
  // 老任务升级前发生的调用没有任何原始事实。即使升级后来了部分新事件，
  // 也不能把缺失历史当成 0，更不能据此触发调用数/Token 上限。
  if (accountingVersion !== 1) {
    return {
      modelCalls: null,
      tokens: null,
      knownCalls: 0,
      unknownCalls: 0,
      interruptedCalls: 0
    };
  }

  const calls = new Map<string, CallRecord>();

  for (const event of events) {
    if (event.type !== 'task.model.call.started' && event.type !== 'task.model.call.finished') continue;
    const current = calls.get(event.callId) ?? { started: false };
    if (event.type === 'task.model.call.started') {
      current.started = true;
    } else if (!current.finished) {
      current.finished = event;
    }
    calls.set(event.callId, current);
  }

  let knownCalls = 0;
  let interruptedCalls = 0;
  let tokens = 0;
  for (const call of calls.values()) {
    if (!call.finished || call.finished.status === 'interrupted') interruptedCalls += 1;
    const count = tokenCount(call.finished?.usage);
    if (count === null) continue;
    knownCalls += 1;
    tokens += count;
  }
  const unknownCalls = calls.size - knownCalls;

  return {
    modelCalls: calls.size,
    tokens: unknownCalls > 0 ? null : tokens,
    knownCalls,
    unknownCalls,
    interruptedCalls
  };
}
