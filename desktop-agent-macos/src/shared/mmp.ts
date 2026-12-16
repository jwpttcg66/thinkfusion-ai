/**
 * 多模型协议（MMP）的共享视图与只读投影。
 *
 * 目标契约见 `docs/architecture/MULTI-MODEL-PROTOCOL.md`。本文件只做两件事：
 * 1. 定义跨来源的协议形状（Access → Collaboration）；
 * 2. 把**已经发生**的 AgentEvent 投影成 MMP 视图。
 *
 * 它不派发模型、不写事件、不决定任务状态，也不是第二套 Journal。
 * 权威事实仍在 AgentStore 的事件里；这里只是可重复计算的视图。
 *
 * 共享层不得依赖主进程：本文件不 import `src/main`。`ModelUsage` 目前定义在
 * `main/providers/types.ts`，所以这里用的是 `contracts.ts` 里已有的
 * `ModelCallUsage`（共享用量形状；费用字段暂缺，未知不补 0），由适配器负责映射。
 */

import type {
  AgentEvent,
  ModelCallPurpose,
  ModelCallSourceType,
  ModelCallStatus,
  ModelCallUsage
} from './contracts';
import type { PrivacyMode } from './conversation';
import type { PageCitation } from './evidence';
import type {
  AlignmentStatus,
  ContributionArtifactView,
  ContributionSnapshotView,
  DecisionSnapshotView,
  DmocaRole,
  ParticipationDecision
} from './dmoca';
import { assertDecisionSnapshotIntegrity, projectDmocaFromEvents } from './dmoca';

export const MMP_PROTOCOL_VERSION = 1 as const;

// ---------------------------------------------------------------------------
// Access：来源描述
// ---------------------------------------------------------------------------

export type SourceKind = 'web' | 'local' | 'cloud' | 'cli';

/**
 * 来源能做什么。与 DmocaRole（这次运行被分配什么职责）是两套词表：
 * 能力不因角色而改变，角色也不因能力自动获得。
 */
export type SourceRole =
  | 'answerer'
  | 'questioner'
  | 'planner'
  | 'challenger'
  | 'reviewer'
  | 'verifier'
  | 'synthesizer';

export interface SourceCapabilities {
  answer: boolean;
  question: boolean;
  /** 能接收 ContractInput 生成执行计划。 */
  plan: boolean;
  nativeTools: boolean;
  nativeSession: boolean;
  streaming: 'none' | 'text' | 'structured' | 'snapshot';
  /** 沿用 Provider 的三态：abort / give-up / none。 */
  cancellation: 'abort' | 'give-up' | 'none';
  /** system 段的实际送达方式：结构化消息 / 拼进提示词 / 不支持。 */
  systemChannel: 'structured' | 'inline' | 'none';
  reasoning: boolean;
  /** 能返回真实用量；false 时 usage 一律 null。 */
  usage: boolean;
  cost: boolean;
  maxConcurrency: number;
  /** null = 不知道，不写猜测值。 */
  contextTokens: number | null;
}

export interface SourceDescriptor {
  /** 稳定 id，沿用现有约定：web:kimi / provider:model / cli:qoder。 */
  sourceId: string;
  kind: SourceKind;
  label: string;
  providerId?: string;
  modelId?: string;
  capabilities: SourceCapabilities;
  /** 按空间声明可承担的角色；网页在工程只能 answerer（ADR 0009）。 */
  roles: Record<'general' | 'knowledge' | 'engineering', SourceRole[]>;
  health: { available: boolean; detail?: string; checkedAt: number };
  version?: string;
  descriptorVersion: 1;
}

// ---------------------------------------------------------------------------
// Invoke：请求与响应
// ---------------------------------------------------------------------------

export interface Material {
  kind: 'text' | 'file' | 'url' | 'tool_result' | 'prior_contribution';
  ref: string;
  text?: string;
  source: string;
  contentHash?: string;
  /** 内容来自哪里：决定它只能被当数据，以及是否允许外发。 */
  trust: 'user' | 'workspace' | 'web' | 'tool_result' | 'model';
  /** 默认 internal；secret 永不进入预览或事件。 */
  sensitivity?: 'public' | 'internal' | 'private' | 'secret';
}

export interface RequestCorrelation {
  /** 应用生成的调用身份；与 task.model.call.started 同值，模型不参与。 */
  callId?: string;
  taskId?: string;
  conversationId?: string;
  turnId?: string;
  roundId?: string;
  participantId: string;
  /** 只有协作调用填；压缩、分类等 utility 调用留空，不硬派职责。 */
  role?: DmocaRole;
  stage: string;
  purpose: ModelCallPurpose;
}

export interface ModelRequest {
  /** 适配器自己持有的取消键；取消 A 不得影响 B。 */
  requestId: string;
  correlation: RequestCorrelation;
  input: {
    /** 用户原话，逐字，不加工。 */
    question: string;
    materials?: Material[];
    history?: Array<{ role: 'user' | 'assistant' | 'tool'; content: string }>;
  };
  constraints: {
    workspace?: 'general' | 'knowledge' | 'engineering';
    readOnly?: boolean;
    /** 应用授予的工具子集；不在这里的工具，模型无权调用。 */
    tools?: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
    system?: string[];
    permissionPreset?: 'read-only' | 'workspace-write' | 'danger-full-access';
  };
  budget: { timeoutMs?: number; maxOutputTokens?: number; maxInputTokens?: number };
  /** 输入裁剪由 ContextManager 负责；这里只记录它的结果，不自己估算。 */
  context?: { droppedRefs: string[]; note?: string };
  expected: Array<'answer' | 'plan' | 'question' | 'tool_calls' | 'review'>;
  protocolVersion: 1;
}

export type ModelResponseStatus =
  | 'completed'
  | 'partial'
  | 'refused'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'unavailable'
  /** 副作用可能已经发生但没有确认；与普通 failed 不同，禁止自动重放。 */
  | 'outcome_unknown';

export type ContentBlock =
  | { type: 'text'; text: string }
  /** 只供展示；不进入正式贡献。 */
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: unknown; argumentError?: string }
  /** 只是请求或引用，不是授权。 */
  | { type: 'plan'; planId: string; version: number; ref: string };

export interface ModelResponse {
  requestId: string;
  /** 与请求同值；应用生成，用于 join 调用账本。 */
  callId?: string;
  participantId: string;
  status: ModelResponseStatus;
  content: ContentBlock[];
  /** null = 不知道；绝不写 0。 */
  usage?: ModelCallUsage | null;
  failure?: { code: string; detail: string; retryable?: boolean };
  startedAt: number;
  finishedAt: number;
  source: { kind: SourceKind; providerId?: string; modelId?: string };
  evidence?: {
    systemHash?: string;
    finishReason?: string;
    truncated?: boolean;
    citations?: PageCitation[];
    threadUrl?: string;
  };
}

/**
 * 一次模型调用的账本视图：由 `task.model.call.started/finished` 投影。
 *
 * `status` 为 null 表示没有收口事件——在途就是在途，不假装完成。
 */
export interface MmpCall {
  callId: string;
  requestId?: string;
  roundId?: string;
  participantId?: string;
  purpose?: ModelCallPurpose;
  sourceType?: ModelCallSourceType;
  providerId?: string;
  modelId?: string;
  startedAt?: number;
  finishedAt?: number;
  status: ModelResponseStatus | null;
  /** 原始账本状态，保留以便核对映射没有丢信息。 */
  rawStatus?: ModelCallStatus;
  usage: ModelCallUsage | null;
  failure?: { code: string; detail: string };
  finishReason?: string;
  truncated?: boolean;
  outputChars?: number;
  reasoningChars?: number;
}

/**
 * 来源账本状态 → MMP 终态。
 *
 * `interrupted` 不是普通失败：应用停下时不知道副作用是否已经发生，
 * 因此映射到 `outcome_unknown`，由恢复流程先核对。
 */
export function mapCallStatus(status: ModelCallStatus | undefined): ModelResponseStatus | null {
  switch (status) {
    case undefined:
      return null;
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'timeout':
      return 'timed_out';
    case 'cancelled':
      return 'cancelled';
    case 'interrupted':
      return 'outcome_unknown';
  }
}

/**
 * 来源回答归一化所需的最小事实集。
 *
 * 网页 `AdapterAnswer`、`SubAgentAnswer`、Provider `ModelResponse` 都带有其中
 * 大部分字段；各适配器把自己的对象传进来，不要求它们共享同一个类。
 */
export interface AnswerFacts {
  text: string;
  receivedAt: number;
  participantId: string;
  sourceKind: SourceKind;
  requestId: string;
  callId?: string;
  providerId?: string;
  modelId?: string;
  reasoning?: string;
  usage?: ModelCallUsage | null;
  finishReason?: string;
  truncated?: boolean;
  citations?: PageCitation[];
  threadUrl?: string;
  systemHash?: string;
  /** 来源明确报告的终态；没有就按失败字段与正文推断。 */
  status?: ModelResponseStatus;
  failure?: { code: string; detail: string; retryable?: boolean };
  startedAt?: number;
}

/**
 * 任意来源的回答事实 → 统一响应。
 *
 * 推断规则只使用可核对的事实：有失败字段就是失败，有正文才算完成，
 * 空正文不编造。来源自己报告的终态优先，不被推断改写。
 */
export function responseFromAnswerFacts(facts: AnswerFacts): ModelResponse {
  const content: ContentBlock[] = [];
  if (facts.text.trim().length > 0) content.push({ type: 'text', text: facts.text });
  if (facts.reasoning && facts.reasoning.length > 0) {
    content.push({ type: 'reasoning', text: facts.reasoning });
  }
  const status: ModelResponseStatus = facts.status
    ?? (facts.failure ? 'failed' : facts.text.trim().length > 0 ? 'completed' : 'failed');
  const evidence = {
    ...(facts.systemHash ? { systemHash: facts.systemHash } : {}),
    ...(facts.finishReason ? { finishReason: facts.finishReason } : {}),
    ...(facts.truncated !== undefined ? { truncated: facts.truncated } : {}),
    ...(facts.citations && facts.citations.length > 0 ? { citations: facts.citations } : {}),
    ...(facts.threadUrl ? { threadUrl: facts.threadUrl } : {})
  };
  return {
    requestId: facts.requestId,
    ...(facts.callId ? { callId: facts.callId } : {}),
    participantId: facts.participantId,
    status,
    content,
    usage: facts.usage ?? null,
    ...(facts.failure ? { failure: facts.failure } : {}),
    startedAt: facts.startedAt ?? facts.receivedAt,
    finishedAt: facts.receivedAt,
    source: {
      kind: facts.sourceKind,
      ...(facts.providerId ? { providerId: facts.providerId } : {}),
      ...(facts.modelId ? { modelId: facts.modelId } : {})
    },
    ...(Object.keys(evidence).length > 0 ? { evidence } : {})
  };
}

/** CLI 的进程事实；只描述结果，不读 CLI 的自述。 */
export interface CliFacts {
  text: string;
  finishedAt: number;
  durationMs: number;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  requestId: string;
  participantId: string;
  callId?: string;
  providerId?: string;
  modelId?: string;
  usage?: ModelCallUsage | null;
  stderrTail?: string;
}

/**
 * CLI 进程事实 → 统一响应。
 *
 * 没有退出码也按失败处理：无法证明成功的命令不能算完成。
 * CLI 自己打印「已完成」不改变这里的状态。
 */
export function responseFromCliFacts(facts: CliFacts): ModelResponse {
  const status: ModelResponseStatus = facts.timedOut
    ? 'timed_out'
    : facts.cancelled
      ? 'cancelled'
      : facts.exitCode !== 0
        ? 'failed'
        : facts.text.trim().length > 0
          ? 'completed'
          : 'failed';
  const detail = facts.timedOut
    ? 'CLI 调用超时'
    : facts.cancelled
      ? 'CLI 调用已取消'
      : facts.exitCode !== 0
        ? `CLI 退出码 ${String(facts.exitCode)}${facts.stderrTail ? `：${facts.stderrTail.slice(0, 200)}` : ''}`
        : 'CLI 正常退出但没有正文';
  return {
    requestId: facts.requestId,
    ...(facts.callId ? { callId: facts.callId } : {}),
    participantId: facts.participantId,
    status,
    content: facts.text.trim().length > 0 ? [{ type: 'text', text: facts.text }] : [],
    usage: facts.usage ?? null,
    ...(status !== 'completed' ? { failure: { code: status, detail } } : {}),
    startedAt: Math.max(0, facts.finishedAt - Math.max(0, facts.durationMs)),
    finishedAt: facts.finishedAt,
    source: {
      kind: 'cli',
      ...(facts.providerId ? { providerId: facts.providerId } : {}),
      ...(facts.modelId ? { modelId: facts.modelId } : {})
    }
  };
}

// ---------------------------------------------------------------------------
// Contribution / Collaboration
// ---------------------------------------------------------------------------

/** 对既有 ContributionArtifactView 的可选扩展；不改它的字段。 */
export interface ContributionArtifactExt {
  /** 完整正文的存储引用；预览不是稿件。 */
  contentRef?: string;
  /** requestId / callId / eventId，用于回到原始调用。 */
  sourceRefs?: string[];
  evidenceRefs?: string[];
}

/**
 * 分歧记录。
 *
 * 与 `conversation.ts` 的 `Dispute` 同名但不同层：那个是研究会话的综合结果，
 * 这个绑定正式贡献版本。
 */
export interface MmpDispute {
  disputeId: string;
  topic: string;
  positions: Array<{ participantId: string; artifactId: string; claim: string }>;
  evidenceRefs: string[];
  status: 'open' | 'resolved' | 'deferred' | 'not_material';
}

export type MmpParticipantStatus =
  | 'running'
  | 'answered'
  | 'partial'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'outcome_unknown'
  | 'excluded';

export interface RoundParticipant {
  participantId: string;
  label?: string;
  /** 同一成员在一轮里可能有多次真实调用（目标理解 / 计划生成），按 purpose 区分。 */
  purpose?: ModelCallPurpose;
  roles: DmocaRole[];
  status: MmpParticipantStatus;
  callIds: string[];
  artifactIds: string[];
  usage: ModelCallUsage | null;
  error?: string;
  /** 见过流式增量，但它不是正式贡献。 */
  streamed: boolean;
}

export type StopReason =
  | 'converged'
  | 'no_new_evidence'
  | 'max_rounds'
  | 'budget'
  | 'success_met'
  | 'user_cancelled'
  | 'blocked'
  | 'error';

export interface RoundRecord {
  roundId: string;
  roundNumber: number;
  startedAt: number;
  /** 工程任务或普通会话；workId 在两种情况下分别是 taskId / conversationId。 */
  ownerKind: 'task' | 'conversation';
  workId: string;
  participants: RoundParticipant[];
  alignmentStatus: AlignmentStatus;
  disputes: MmpDispute[];
  stop?: { reason: StopReason; detail?: string; at: number };
}

export interface DecisionBinding {
  goalId?: string;
  goalVersion?: number;
  cycleId?: string;
  workTaskId?: string;
  taskRevision?: number;
  ecoContextVersion?: number;
  /** 现网快照只有 snapshotId；不发明一个版本号。 */
  contributionSnapshotId?: string;
  participationDecisionId: string;
  evidenceRefs: string[];
  mmpVersion: 1;
}

/** 事件里没有、或无法唯一映射的事实。宁可列出来，也不补造。 */
export interface MmpGap {
  at: number;
  fact: string;
  reason: string;
}

export interface MmpTaskView {
  protocolVersion: 1;
  taskId: string;
  sources: SourceDescriptor[];
  calls: MmpCall[];
  rounds: RoundRecord[];
  contributions: ContributionArtifactView[];
  participation: ParticipationDecision | null;
  decision: DecisionSnapshotView | null;
  gaps: MmpGap[];
}

// ---------------------------------------------------------------------------
// 数据边界
// ---------------------------------------------------------------------------

/**
 * 材料能否送往某类来源。
 *
 * 这是协议层的最小规则，不替代应用的隐私设置：
 * - secret 永不外发；
 * - local-only 只允许本地模型；
 * - 网页只收用户明确附带的材料（trust=user），且不收 private；
 * - 其余情况由 allow-cloud 决定。
 */
export function materialEgressAllowed(
  material: Pick<Material, 'trust' | 'sensitivity'>,
  target: { kind: SourceKind; privacyMode: PrivacyMode }
): { ok: boolean; reason: string } {
  if (material.sensitivity === 'secret') {
    return { ok: false, reason: 'secret 材料不得外发' };
  }
  if (target.privacyMode === 'local-only' && target.kind !== 'local') {
    return { ok: false, reason: `本地专用模式不允许送往 ${target.kind}` };
  }
  if (target.kind === 'web') {
    if (material.trust !== 'user') {
      return { ok: false, reason: `网页只收用户明确附带的材料，不接受 ${material.trust}` };
    }
    if (material.sensitivity === 'private') {
      return { ok: false, reason: '网页不接收 private 材料' };
    }
  }
  return { ok: true, reason: `允许送往 ${target.kind}` };
}

// ---------------------------------------------------------------------------
// 决策绑定
// ---------------------------------------------------------------------------

export interface DecisionBindingInput {
  decision: DecisionSnapshotView;
  participationDecisionId: string;
  goalId?: string;
  goalVersion?: number;
  cycleId?: string;
  workTaskId?: string;
  taskRevision?: number;
  ecoContextVersion?: number;
  contributionSnapshot?: ContributionSnapshotView | null;
  evidenceRefs?: readonly string[];
}

/** 把决策与它依赖的版本显式绑在一起；不发明没有来源的版本号。 */
export function buildDecisionBinding(input: DecisionBindingInput): DecisionBinding {
  const snapshotId = input.contributionSnapshot?.snapshotId
    ?? input.decision.contributionSnapshotId;
  return {
    ...(input.goalId ? { goalId: input.goalId } : {}),
    ...(input.goalVersion !== undefined ? { goalVersion: input.goalVersion } : {}),
    ...(input.cycleId ? { cycleId: input.cycleId } : {}),
    ...(input.workTaskId ? { workTaskId: input.workTaskId } : {}),
    ...(input.taskRevision !== undefined ? { taskRevision: input.taskRevision } : {}),
    ...(input.ecoContextVersion !== undefined ? { ecoContextVersion: input.ecoContextVersion } : {}),
    ...(snapshotId ? { contributionSnapshotId: snapshotId } : {}),
    participationDecisionId: input.participationDecisionId,
    evidenceRefs: [...new Set(input.evidenceRefs ?? [])],
    mmpVersion: 1
  };
}

/**
 * 绑定完整性核对：不自动修数据，只报问题。
 *
 * 复用 `assertDecisionSnapshotIntegrity` 的版本钉住检查，再核对绑定自身的
 * 引用是否自洽（快照 id 一致、有版本必须有对应 id）。
 */
export function checkDecisionBinding(input: {
  decision: DecisionSnapshotView;
  binding: DecisionBinding;
  artifacts: readonly ContributionArtifactView[];
}): { ok: boolean; issues: string[] } {
  const issues = [...assertDecisionSnapshotIntegrity(input.decision, input.artifacts).issues];
  if (!input.binding.participationDecisionId.trim()) {
    issues.push('绑定没有参与决策 id');
  }
  if (input.binding.mmpVersion !== 1) {
    issues.push(`未知的 MMP 版本：${String(input.binding.mmpVersion)}`);
  }
  if (input.binding.contributionSnapshotId
    && input.binding.contributionSnapshotId !== input.decision.contributionSnapshotId) {
    issues.push(
      `绑定的贡献快照 ${input.binding.contributionSnapshotId} 与决策的 ${input.decision.contributionSnapshotId} 不一致`
    );
  }
  if (input.binding.goalVersion !== undefined && !input.binding.goalId) {
    issues.push('有 goalVersion 但没有 goalId');
  }
  if (input.binding.taskRevision !== undefined && !input.binding.workTaskId) {
    issues.push('有 taskRevision 但没有 workTaskId');
  }
  return { ok: issues.length === 0, issues };
}

// ---------------------------------------------------------------------------
// 投影：AgentEvent → MMP
// ---------------------------------------------------------------------------

/** 成员对齐状态：与 DMOCA 的 AlignmentStatus 同名同值，规则保持一。 */
export function alignmentForParticipants(
  participants: readonly Pick<RoundParticipant, 'status'>[],
  finalized = false
): AlignmentStatus {
  if (participants.length === 0) return 'waiting';
  const answered = participants.filter(item =>
    item.status === 'answered' || item.status === 'partial').length;
  const failed = participants.filter(item =>
    item.status === 'failed' || item.status === 'timed_out'
    || item.status === 'cancelled' || item.status === 'outcome_unknown').length;
  const running = participants.filter(item => item.status === 'running').length;
  if (finalized && answered > 0 && running === 0 && failed === 0) return 'finalized';
  if (answered > 0 && running === 0 && failed === 0) return 'ready';
  if (answered > 0 && (running > 0 || failed > 0)) return 'degraded';
  if (answered > 0) return 'partial';
  if (failed > 0) return 'blocked';
  return 'waiting';
}

interface RoundDraft {
  roundId: string;
  roundNumber: number;
  startedAt: number;
  participants: Map<string, RoundParticipant>;
}

function participantKey(memberId: string, purpose?: ModelCallPurpose): string {
  return `${memberId}::${purpose ?? 'legacy'}`;
}

function statusFromPeer(status: string): MmpParticipantStatus {
  switch (status) {
    case 'started':
      return 'running';
    case 'answered':
      return 'answered';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'running';
  }
}

/**
 * 把任务事件投影成 MMP 视图。
 *
 * 只消费已经落盘的事实：
 * - 调用身份与终态来自 `task.model.call.*`；
 * - 成员生命周期来自 `round.peer`；
 * - 正文来自 `round.answer` / `round.peer`；
 * - 流式 `round.delta` 只标记「见过流」，从不成为贡献；
 * - 参与 / 贡献 / 决策复用 DMOCA 投影，不另写一套。
 *
 * `sources` 必须由运行时注入：能力不在事件流里，本函数不会从模型名猜。
 */
export function projectMmpTaskView(input: {
  taskId: string;
  events: readonly AgentEvent[];
  sources?: SourceDescriptor[];
  status?: string;
  summary?: string;
}): MmpTaskView {
  const events = input.events
    .filter(event => 'taskId' in event && (event as { taskId?: string }).taskId === input.taskId)
    .slice()
    .sort((a, b) => a.at - b.at);

  const gaps: MmpGap[] = [];
  const gap = (at: number, fact: string, reason: string): void => {
    if (gaps.some(item => item.at === at && item.fact === fact && item.reason === reason)) return;
    gaps.push({ at, fact, reason });
  };

  const calls = new Map<string, MmpCall>();
  const rounds = new Map<string, RoundDraft>();
  const roundOrder: string[] = [];

  for (const event of events) {
    if (event.type === 'task.model.call.started') {
      const current = calls.get(event.callId) ?? {
        callId: event.callId,
        usage: null,
        status: null
      };
      calls.set(event.callId, {
        ...current,
        requestId: event.requestId,
        roundId: event.roundId,
        participantId: event.participantId,
        purpose: event.purpose,
        sourceType: event.sourceType,
        providerId: event.providerId,
        modelId: event.modelId,
        startedAt: event.at
      });
      continue;
    }
    if (event.type === 'task.model.call.finished') {
      const current = calls.get(event.callId) ?? {
        callId: event.callId,
        usage: null,
        status: null
      };
      const status = mapCallStatus(event.status);
      calls.set(event.callId, {
        ...current,
        requestId: event.requestId,
        roundId: event.roundId ?? current.roundId,
        participantId: event.participantId ?? current.participantId,
        purpose: event.purpose ?? current.purpose,
        sourceType: event.sourceType ?? current.sourceType,
        providerId: event.providerId ?? current.providerId,
        modelId: event.modelId ?? current.modelId,
        finishedAt: event.at,
        status,
        rawStatus: event.status,
        usage: event.usage ?? null,
        ...(event.error ? { failure: { code: event.status, detail: event.error } } : {}),
        finishReason: event.finishReason,
        truncated: event.truncated,
        outputChars: event.outputChars,
        reasoningChars: event.reasoningChars
      });
      if (!event.usage) {
        gap(event.at, `call:${event.callId}:usage`, '来源没有返回用量（不补 0）');
      }
      continue;
    }
    if (event.type === 'round.started') {
      if (!rounds.has(event.roundId)) {
        rounds.set(event.roundId, {
          roundId: event.roundId,
          roundNumber: event.roundNumber,
          startedAt: event.at,
          participants: new Map()
        });
        roundOrder.push(event.roundId);
      }
      continue;
    }
    if (event.type === 'round.delta') {
      const draft = rounds.get(event.roundId);
      // round.delta 的 AgentEvent 契约里没有 participantId；成员维度由
      // task-stream 的可选字段承载，这里只读它、没有就不猜。
      const participantId = (event as { participantId?: string }).participantId;
      if (!draft || !participantId) continue;
      const key = participantKey(participantId, event.purpose);
      const current = draft.participants.get(key);
      if (current) {
        current.streamed = true;
      } else {
        draft.participants.set(key, {
          participantId,
          purpose: event.purpose,
          roles: [],
          status: 'running',
          callIds: [],
          artifactIds: [],
          usage: null,
          streamed: true
        });
      }
      continue;
    }
    if (event.type === 'round.peer') {
      const draft = rounds.get(event.roundId);
      if (!draft) {
        gap(event.at, `peer:${event.roundId}:${event.memberId}`, '成员事件没有对应的 round.started');
        continue;
      }
      const key = participantKey(event.memberId, event.purpose);
      const current = draft.participants.get(key) ?? {
        participantId: event.memberId,
        purpose: event.purpose,
        roles: [],
        status: 'running' as MmpParticipantStatus,
        callIds: [],
        artifactIds: [],
        usage: null,
        streamed: false
      };
      draft.participants.set(key, {
        ...current,
        label: event.label ?? current.label,
        status: statusFromPeer(event.status),
        usage: event.usage ?? current.usage,
        ...(event.error ? { error: event.error } : {})
      });
      continue;
    }
    if (event.type === 'round.answer') {
      const draft = rounds.get(event.roundId);
      if (!draft) {
        gap(event.at, `answer:${event.roundId}`, '主导回答没有对应的 round.started');
        continue;
      }
      // round.answer 事件本身不带 participantId：按协作身份 lead 记录，
      // 不把「没记录」说成某个真实模型。
      const key = participantKey('lead', event.purpose);
      const current = draft.participants.get(key) ?? {
        participantId: 'lead',
        purpose: event.purpose,
        roles: [],
        status: 'answered' as MmpParticipantStatus,
        callIds: [],
        artifactIds: [],
        usage: null,
        streamed: false
      };
      draft.participants.set(key, {
        ...current,
        status: 'answered',
        ...(event.modelCallId ? { callIds: [...new Set([...current.callIds, event.modelCallId])] } : {})
      });
      if (!event.modelCallId) {
        gap(event.at, `answer:${event.roundId}:call`, '主导回答没有 modelCallId，无法唯一关联调用账本');
      }
    }
  }

  // 调用收口检查：开始了却没有结束的调用必须显式记成在途。
  for (const call of calls.values()) {
    if (!call.finishedAt) {
      gap(call.startedAt ?? 0, `call:${call.callId}`, '调用没有收口事件（在途或丢失，不假装完成）');
    }
  }

  const dmoca = projectDmocaFromEvents({
    workId: input.taskId,
    events,
    status: input.status,
    summary: input.summary
  });
  const participation = dmoca.decision;
  const rolesOf = (participantId: string): DmocaRole[] =>
    participation?.participants.find(item => item.participantId === participantId)?.roles ?? [];

  // 把调用账本接到成员上：只有「同一轮 + 同一参与者」唯一命中时才连，
  // 否则留下缺口，不猜。
  const callList = [...calls.values()].sort((a, b) =>
    (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.callId.localeCompare(b.callId));

  const roundRecords: RoundRecord[] = roundOrder.map(roundId => {
    const draft = rounds.get(roundId)!;
    const participants = [...draft.participants.values()].map(item => {
      const matched = callList.filter(call =>
        call.roundId === roundId
        && call.participantId === item.participantId
        && (item.purpose === undefined || call.purpose === item.purpose));
      if (item.participantId !== 'lead' && matched.length !== 1) {
        gap(draft.startedAt, `peer:${roundId}:${item.participantId}`,
          matched.length === 0
            ? '成员事件没有可唯一对应的 callId'
            : `成员事件对应 ${String(matched.length)} 个调用，无法唯一关联`);
      }
      const terminal = matched
        .map(call => call.status)
        .filter((status): status is ModelResponseStatus => status !== null);
      const status: MmpParticipantStatus = terminal.includes('outcome_unknown')
        ? 'outcome_unknown'
        : terminal.includes('timed_out')
          ? 'timed_out'
          : terminal.includes('cancelled')
            ? 'cancelled'
            : terminal.includes('failed')
              ? 'failed'
              : terminal.includes('partial')
                ? 'partial'
                : terminal.includes('completed')
                  ? 'answered'
                  : item.status;
      const usage = matched.map(call => call.usage).find(usage => usage !== null) ?? item.usage;
      return {
        ...item,
        roles: rolesOf(item.participantId),
        status,
        callIds: [...new Set([...item.callIds, ...matched.map(call => call.callId)])],
        artifactIds: dmoca.contributions
          .filter(artifact => artifact.participantId === item.participantId)
          .map(artifact => artifact.artifactId),
        usage
      };
    });
    const finalized = input.status === 'completed'
      && roundId === roundOrder[roundOrder.length - 1];
    return {
      roundId,
      roundNumber: draft.roundNumber,
      startedAt: draft.startedAt,
      ownerKind: 'task' as const,
      workId: input.taskId,
      participants,
      alignmentStatus: alignmentForParticipants(participants, finalized),
      disputes: []
    };
  });

  if (roundRecords.some(round => round.disputes.length === 0) && roundRecords.length > 0) {
    gap(roundRecords[0].startedAt, 'disputes', '分歧事件映射属于 P3，本投影不生成分歧');
  }
  if (!input.sources || input.sources.length === 0) {
    gap(0, 'source-capabilities', '来源能力不在事件流里，需运行时注入 SourceDescriptor');
  }

  return {
    protocolVersion: MMP_PROTOCOL_VERSION,
    taskId: input.taskId,
    sources: input.sources ?? [],
    calls: callList,
    rounds: roundRecords,
    contributions: dmoca.contributions,
    participation,
    decision: dmoca.decisionSnapshot,
    gaps: gaps.sort((a, b) => a.at - b.at || a.fact.localeCompare(b.fact))
  };
}
