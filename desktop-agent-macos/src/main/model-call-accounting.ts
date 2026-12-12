/** P1：模型调用账本的事件构造。只描述事实，不决定预算。 */
import type {
  AgentEvent,
  ModelCallPurpose,
  ModelCallSourceType,
  ModelCallStatus,
  ModelCallUsage
} from '../shared/contracts';

export interface ModelCallIdentity {
  taskId: string;
  roundId?: string;
  callId: string;
  requestId: string;
  purpose: ModelCallPurpose;
  sourceType: ModelCallSourceType;
  providerId?: string;
  modelId?: string;
  participantId?: string;
  inputChars?: number;
  inputHash?: string;
  leadResponseHash?: string;
}

export interface ModelCallCompletion {
  status: ModelCallStatus;
  usage?: ModelCallUsage | null;
  finishReason?: string;
  truncated?: boolean;
  outputChars?: number;
  reasoningChars?: number;
  error?: string;
}

export type ModelCallDescription = Omit<ModelCallCompletion, 'status'> &
  Pick<ModelCallIdentity, 'providerId' | 'modelId'>;

export function modelCallStarted(input: ModelCallIdentity): AgentEvent {
  return {
    type: 'task.model.call.started',
    at: Date.now(),
    taskId: input.taskId,
    ...(input.roundId ? { roundId: input.roundId } : {}),
    ...(input.participantId ? { participantId: input.participantId } : {}),
    callId: input.callId,
    requestId: input.requestId,
    purpose: input.purpose,
    sourceType: input.sourceType,
    ...(input.providerId ? { providerId: input.providerId } : {}),
    ...(input.modelId ? { modelId: input.modelId } : {}),
    ...(input.inputChars !== undefined ? { inputChars: input.inputChars } : {}),
    ...(input.inputHash ? { inputHash: input.inputHash } : {}),
    ...(input.leadResponseHash ? { leadResponseHash: input.leadResponseHash } : {})
  };
}

export function modelCallFinished(
  input: ModelCallIdentity & ModelCallCompletion
): AgentEvent {
  return {
    type: 'task.model.call.finished',
    at: Date.now(),
    taskId: input.taskId,
    ...(input.roundId ? { roundId: input.roundId } : {}),
    ...(input.participantId ? { participantId: input.participantId } : {}),
    callId: input.callId,
    requestId: input.requestId,
    purpose: input.purpose,
    sourceType: input.sourceType,
    ...(input.providerId ? { providerId: input.providerId } : {}),
    ...(input.modelId ? { modelId: input.modelId } : {}),
    status: input.status,
    ...(input.usage !== undefined ? { usage: input.usage } : {}),
    ...(input.finishReason ? { finishReason: input.finishReason } : {}),
    ...(input.truncated !== undefined ? { truncated: input.truncated } : {}),
    ...(input.outputChars !== undefined ? { outputChars: input.outputChars } : {}),
    ...(input.reasoningChars !== undefined ? { reasoningChars: input.reasoningChars } : {}),
    ...(input.error ? { error: input.error } : {})
  };
}

/**
 * 一次逻辑模型调用的统一收口。Provider 内部重试仍由 Provider 自己消化，
 * 这里只发一对 started/finished；观察描述失败也不能改变模型调用结果。
 */
export function safeEmit(emit: (event: AgentEvent) => void, event: AgentEvent): void {
  try { emit(event); } catch { /* 记账观察者不能改写模型调用结果 */ }
}

export async function recordModelCall<T>(
  emit: (event: AgentEvent) => void,
  identity: ModelCallIdentity,
  run: () => Promise<T>,
  options: {
    statusOf?: (error: unknown) => ModelCallStatus;
    describe?: (value: T) => ModelCallDescription;
  } = {}
): Promise<T> {
  safeEmit(emit, modelCallStarted(identity));
  try {
    const value = await run();
    let described: ModelCallDescription = {};
    try { described = options.describe?.(value) ?? {}; } catch { /* 元数据不能改写调用结果 */ }
    safeEmit(emit, modelCallFinished({ ...identity, ...described, status: 'completed' }));
    return value;
  } catch (error) {
    let status: ModelCallStatus = 'failed';
    try { status = options.statusOf?.(error) ?? 'failed'; } catch { /* 分类失败按 failed 收口 */ }
    const detail = error instanceof Error ? error.message : String(error);
    safeEmit(emit, modelCallFinished({ ...identity, status, usage: null, ...(detail ? { error: detail } : {}) }));
    throw error;
  }
}
