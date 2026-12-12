/**
 * 原生工具循环的逐模型调用记忆证据。
 *
 * 轮级 attach 只冻结一次召回内容；同一轮可能调用 Provider 多次，因此每次
 * 调用必须使用自己的 requestId/callId 收口。不能把最后一轮或轮级 undefined
 * 当成所有模型请求的结果。
 */

import type { MemoryUsageEvent } from '../../shared/memory';
import type { MemoryService } from './service';
import type { PendingInjection } from './usage';

export interface NativeMemoryCall {
  roundId: string;
  callId: string;
  providerId?: string;
  modelId?: string;
  systemHash?: string;
  supportsSystemHash?: boolean;
  error?: string;
}

/**
 * 用同一个冻结的命中快照，为一个真实模型调用落一条 usage。
 * skipped 在 attach 时已落库，不在逐调用阶段重复写。
 */
export function finalizeNativeMemoryCall(
  service: Pick<MemoryService, 'finalize'>,
  pending: PendingInjection,
  call: NativeMemoryCall
): MemoryUsageEvent | null {
  if (pending.status !== 'injected') return null;
  const requestId = call.callId;
  return service.finalize(
    {
      ...pending,
      requestId,
      callId: requestId,
      roundId: call.roundId,
      ...(call.providerId ? { providerId: call.providerId } : {}),
      ...(call.modelId ? { modelId: call.modelId } : {})
    },
    {
      ...(call.systemHash ? { systemHash: call.systemHash } : {}),
      supportsSystemHash: call.supportsSystemHash ?? false
    },
    {
      ...(call.providerId ? { providerId: call.providerId } : {}),
      ...(call.modelId ? { modelId: call.modelId } : {}),
      ...(call.error ? { error: call.error } : {})
    }
  );
}

/**
 * 调用层在产生任何模型回合前失败时，仍保留一条明确的轮级失败证据。
 * 这不是伪造模型调用：requestId 沿用 attach 时的轮级锚点，且错误优先判级。
 */
export function finalizeNativeMemoryFallback(
  service: Pick<MemoryService, 'finalize'>,
  pending: PendingInjection,
  error?: string
): MemoryUsageEvent | null {
  if (pending.status !== 'injected') return null;
  return service.finalize(pending, undefined, error ? { error } : {});
}
