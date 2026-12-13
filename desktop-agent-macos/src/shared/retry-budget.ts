/**
 * 步骤 9：来源重试只对可安全重试的暂态故障生效，设上限并计入预算。
 *
 * 输入是 `classifyFault()` 已经分好的故障类型，不再从错误文案二次推断；
 * 重试身份按「来源 + 动作」聚合，同一失败反复重试不会无限续期。
 */

import type { FaultKind } from './task-fault';

export interface RetryPolicyState {
  /** key → 已重试次数。 */
  attempts: Record<string, number>;
  /** 已消耗的预算单位（每次重试计 1）。 */
  spent: number;
}

export interface RetryDecision {
  action: 'retry' | 'wait-user' | 'stop';
  reason: string;
  nextState: RetryPolicyState;
  attempt: number;
}

/** 只有通道类暂态故障可以自动重试；源被关、权限、计划不合格要人处理。 */
const SAFE_TRANSIENT: ReadonlySet<FaultKind> = new Set([
  'channel_stall',
  'channel_timeout',
  'source_unavailable'
]);

const NEEDS_USER: ReadonlySet<FaultKind> = new Set([
  'source_disabled',
  'execution_mode_locked'
]);

export interface RetryInput {
  /** 来源 + 动作的稳定身份，例如 `opencode-go:hy4-flash:tool_loop`。 */
  key: string;
  kind: FaultKind;
  state: RetryPolicyState;
  /** 默认 2 次。 */
  maxAttempts?: number;
  /** 剩余预算；未提供时不按预算拦截。 */
  budgetRemaining?: number;
}

export function emptyRetryState(): RetryPolicyState {
  return { attempts: {}, spent: 0 };
}

export function planRetry(input: RetryInput): RetryDecision {
  const maxAttempts = input.maxAttempts ?? 2;
  const attempt = input.state.attempts[input.key] ?? 0;
  const unchanged: RetryPolicyState = {
    attempts: { ...input.state.attempts },
    spent: input.state.spent
  };
  if (NEEDS_USER.has(input.kind)) {
    return { action: 'wait-user', reason: '这类故障只能由用户调整来源或权限后重试', nextState: unchanged, attempt };
  }
  if (!SAFE_TRANSIENT.has(input.kind)) {
    return { action: 'stop', reason: '不是可安全重试的暂态故障，停止并保留证据', nextState: unchanged, attempt };
  }
  if (attempt >= maxAttempts) {
    return { action: 'stop', reason: `同一来源已重试 ${String(attempt)} 次，达到上限`, nextState: unchanged, attempt };
  }
  if (input.budgetRemaining !== undefined && input.budgetRemaining <= 0) {
    return { action: 'stop', reason: '预算已耗尽，不能继续重试', nextState: unchanged, attempt };
  }
  return {
    action: 'retry',
    reason: `暂态故障，第 ${String(attempt + 1)} 次重试（上限 ${String(maxAttempts)}）`,
    nextState: {
      attempts: { ...input.state.attempts, [input.key]: attempt + 1 },
      spent: input.state.spent + 1
    },
    attempt: attempt + 1
  };
}
