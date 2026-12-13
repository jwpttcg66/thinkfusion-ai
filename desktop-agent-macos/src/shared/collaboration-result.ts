/**
 * 协作结果统一投影（V3 主活动区 U1）。
 *
 * 这是**展示派生视图**，不是权威状态库：
 * - Engineering：从 AgentEvent + TaskView / TaskConversation 投影重建；
 * - General / Knowledge：从 Conversation.Synthesis / DebateSnapshot 投影重建。
 *
 * 刷新、恢复、重放必须能从权威事件/会话对象重新得到同一份结构。
 * Renderer 只读这里，不得在本地 state 再造一份「评审决定」或「裁决」。
 */

import type { AgentEvent, PlanDebate } from './contracts';
import type {
  Claim,
  Conversation,
  ConversationMessage,
  DebateSnapshot,
  Dispute,
  Synthesis
} from './conversation';
import { buildConclusion, buildTaskConversation, protocolDerivation, protocolSummary } from './task-conversation';
import { projectTaskView } from './task-view';
import type { AcceptanceConclusion } from './acceptance';

export type CollaborationScene = 'general' | 'knowledge' | 'engineering';

export type OpinionPosition = 'support' | 'oppose' | 'supplement' | 'revise' | 'neutral';

export type DisputeStatus =
  | 'identified'
  | 'pending_exchange'
  | 'exchanging'
  | 'verdict'
  | 'partially_resolved'
  | 'undetermined'
  | 'retained';

export type ReviewDisposition = 'accepted' | 'rejected' | 'deferred' | 'pending';

/**
 * 统一来源引用。字段尽量对齐现有事件/消息，不要求一次填满。
 * renderer 不得仅凭文案猜测来源。
 */
export interface SourceReference {
  /** 任务或会话身份。 */
  subjectId: string;
  runId?: string;
  kind: 'event' | 'message' | 'debate' | 'report' | 'review' | 'verification' | 'claim' | 'other';
  eventType?: string;
  eventAt?: number;
  messageId?: string;
  participantId?: string;
  /** 人类可读的定位说明（不是证据本身）。 */
  label?: string;
}

export interface ConclusionView {
  text: string;
  at?: number;
  facts: string[];
  /** 执行目标（计划标题 + 完成条件）；老投影没有。 */
  executionGoal?: string;
  /** 逐步执行结果；老投影没有。 */
  executionResults?: string[];
  /** 目标物路径（改动文件 / 工程产物）；老投影没有。 */
  deliverables?: string[];
  /** FV-01：验收结论；老任务没有＝未知。 */
  acceptance?: AcceptanceConclusion;
  /** 与 acceptance 同源的一句话。 */
  acceptanceText?: string;
  uncertainties: string[];
  openItems: string[];
  tone: 'info' | 'ok' | 'warn' | 'error' | 'muted';
  sourceRefs: SourceReference[];
}

export interface OpinionView {
  opinionId: string;
  author: string;
  position: OpinionPosition;
  statement: string;
  rationale?: string;
  evidenceRefs: SourceReference[];
  targetRefs: string[];
  sourceRefs: SourceReference[];
}

export interface DisputeClaimView {
  claimId: string;
  author: string;
  statement: string;
  sourceRefs: SourceReference[];
}

export interface DisputeExchangeView {
  exchangeId: string;
  kind: 'challenge' | 'response' | 'revision' | 'note';
  author: string;
  text: string;
  sourceRefs: SourceReference[];
}

export interface DisputeView {
  disputeId: string;
  topic: string;
  disputeClass?: string;
  status: DisputeStatus;
  claims: DisputeClaimView[];
  exchanges: DisputeExchangeView[];
  evidenceRefs: SourceReference[];
  verdict?: string;
  unresolvedReason?: string;
  sourceRefs: SourceReference[];
}

export interface ReviewIssueView {
  issueId: string;
  title: string;
  description: string;
  severity?: 'high' | 'medium' | 'low' | 'unknown';
  rationale?: string;
  recommendation?: string;
  disposition: ReviewDisposition;
  dispositionReason?: string;
  evidenceRefs: SourceReference[];
  resolutionRefs: SourceReference[];
  verificationRefs: SourceReference[];
  sourceRefs: SourceReference[];
}

export interface ReviewView {
  reviewId: string;
  index: number;
  reviewer: string;
  backend: 'model' | 'rules' | 'unknown';
  targetRef?: string;
  verdict: string;
  needsFix: boolean;
  /**
   * 这次模型审核调了没有、依据是什么（ADR 0012）。老事件没有这个字段，
   * 界面按「未记录」处理——不得把它画成「模型审核过且没问题」。
   */
  modelReview?: { model: boolean; reason: string; factors: string[] };
  /** 原策略要求模型审核，但本轮被单模型配置关闭。 */
  modelReviewRequired?: boolean;
  skippedReason?: string;
  issues: ReviewIssueView[];
  sourceRefs: SourceReference[];
}

export interface VerificationView {
  verificationId: string;
  index: number;
  verified: boolean;
  fullyVerified: boolean;
  statusLabel: string;
  reasons: string[];
  evidenceRefs: SourceReference[];
  sourceRefs: SourceReference[];
}

export interface ProgressView {
  phase?: string;
  summary: string;
  participantCount: number;
}

export interface DeliverableView {
  deliverableId: string;
  kind: 'file' | 'artifact' | 'summary' | 'other';
  label: string;
  path?: string;
  sourceRefs: SourceReference[];
}

/**
 * 第5项：把分析声明渲染成可解释的移交建议（纯函数，便于单测）。
 *
 * 红线：三种文案都不替用户决定进实施——`ready_to_implement` 也必须写清「确认后」，
 * 因为分析阶段没有写权限、不能批准自己的写操作。sources 数量只取真实回填的数组，
 * 读不到时如实记 0，不把「没采集到」说成「没有依据」。
 */
export function analysisHandoffOf(analysis: {
  recommendation: 'answer_only' | 'ready_to_implement' | 'need_clarification';
  sources?: readonly string[];
} | undefined | null): AnalysisHandoffView | null {
  if (!analysis) return null;
  const text = analysis.recommendation === 'need_clarification'
    ? '这份分析还需要你澄清后才能决定下一步。'
    : analysis.recommendation === 'ready_to_implement'
      ? '分析认为可以实施；是否进入工程实施由你确认。'
      : '分析已直接给出答案；若要据此改动项目，请明确说出要改什么。';
  return {
    recommendation: analysis.recommendation,
    text,
    sourceCount: analysis.sources?.length ?? 0
  };
}

/**
 * 第5项：分析阶段的移交建议。只陈述建议与真实来源，不触发实施。
 * `recommendation` 来自提交时的路由（不是模型自述），`sourceCount` 来自收口时回填的
 * 真实产物，两者都读不到时投影为 null——UI 不编造「可以实施」。
 */
export interface AnalysisHandoffView {
  recommendation: 'answer_only' | 'ready_to_implement' | 'need_clarification';
  text: string;
  sourceCount: number;
}

export interface CollaborationResultView {
  taskId: string;
  scene: CollaborationScene;
  conclusion?: ConclusionView;
  /** 分析阶段的移交建议；普通问答没有这个字段，不占 UI 空间。 */
  handoff?: AnalysisHandoffView | null;
  /** 每轮决定：用户原话、判定来源/理由、计划版本与任务。老会话为空。 */
  turnDecisions?: import('./conversation').ConversationTurnDecision[];
  keyOpinions: OpinionView[];
  disputes: DisputeView[];
  reviews: ReviewView[];
  verifications: VerificationView[];
  progress: ProgressView;
  deliverables: DeliverableView[];
  sourceRefs: SourceReference[];
  /**
   * 原始投影附件：保留 TaskView / 对话条目数量，便于测试核对，
   * 不作为 UI 主阅读路径。
   */
  meta: {
    projectedAt: number;
    eventCount?: number;
    conversationEntryCount?: number;
    hasDebateSnapshot?: boolean;
    /** 投影前原始意见条数（含补充摘要）；用于核对「88 条」是否来自重复汇总。 */
    rawOpinionCount?: number;
    /** 去重/截断后进入 keyOpinions 的条数。 */
    keyOpinionCount?: number;
    coreOpinionCount?: number;
    supplementOpinionCount?: number;
  };
}

/** 核心意见展示上限：辩论主张优先；补充摘要单独限额，避免 88 条全铺。 */
const KEY_OPINION_CORE_LIMIT = 12;
const KEY_OPINION_SUPPLEMENT_LIMIT = 6;

function normalizeOpinionKey(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 160);
}

/** 同作者同文案 / 同文案不同包装 → 只留一条。 */
export function dedupeOpinions(items: readonly OpinionView[]): OpinionView[] {
  const seen = new Set<string>();
  const out: OpinionView[] = [];
  for (const item of items) {
    const body = normalizeOpinionKey(item.statement);
    if (!body) continue;
    const keys = [
      `${item.position}:${body}`,
      `${item.author}:${body.slice(0, 96)}`
    ];
    if (keys.some(key => seen.has(key))) continue;
    for (const key of keys) seen.add(key);
    out.push(item);
  }
  return out;
}

export function selectKeyOpinions(input: {
  core: readonly OpinionView[];
  supplements: readonly OpinionView[];
}): {
  opinions: OpinionView[];
  rawCount: number;
  coreCount: number;
  supplementCount: number;
} {
  const rawCount = input.core.length + input.supplements.length;
  const core = dedupeOpinions(input.core).slice(0, KEY_OPINION_CORE_LIMIT);
  const supplements = dedupeOpinions(input.supplements).slice(0, KEY_OPINION_SUPPLEMENT_LIMIT);
  return {
    opinions: [...core, ...supplements],
    rawCount,
    coreCount: core.length,
    supplementCount: supplements.length
  };
}

function ref(partial: SourceReference): SourceReference {
  return partial;
}

/** 无 issueDetails 时的稳定 id；与 `review.disposition` 回写必须共用。 */
export function stableReviewIssueId(reviewIndex: number, issueIndex: number, text: string): string {
  // 稳定：同一次评审、同一序号、同一原文 → 同一 id；不依赖随机数。
  const slug = text.trim().slice(0, 48).replace(/\s+/g, ' ');
  return `review:${String(reviewIndex)}:issue:${String(issueIndex)}:${slug}`;
}

function mapReviewIssues(
  subjectId: string,
  reviewIndex: number,
  issues: readonly string[],
  eventAt: number
): ReviewIssueView[] {
  return issues.map((text, issueIndex) => {
    const description = text.trim();
    const source = ref({
      subjectId,
      kind: 'review',
      eventType: 'review.ready',
      eventAt,
      label: `评审 #${String(reviewIndex)} 问题 ${String(issueIndex + 1)}`
    });
    return {
      issueId: stableReviewIssueId(reviewIndex, issueIndex, description),
      title: description.slice(0, 80) || `问题 ${String(issueIndex + 1)}`,
      description,
      severity: 'unknown',
      disposition: 'pending',
      evidenceRefs: [],
      resolutionRefs: [],
      verificationRefs: [],
      sourceRefs: [source]
    };
  });
}

type DispositionEvent = Extract<AgentEvent, { type: 'review.disposition' }>;

/**
 * 把后续 `review.disposition` 叠到评审问题上，并挂上修正轮 / 验证证据。
 * 同一 issueId 后写覆盖先写；不改写 `review.ready` 原文。
 */
export function applyReviewDispositionEvents(input: {
  taskId: string;
  reviews: ReviewView[];
  dispositions: readonly DispositionEvent[];
  /** 采纳之后出现的 plan.ready，用作 resolutionRefs。 */
  plansAfter: ReadonlyArray<{ at: number; roundId: string; label?: string }>;
  verifications: readonly VerificationView[];
}): ReviewView[] {
  const { taskId, dispositions, plansAfter, verifications } = input;
  if (dispositions.length === 0 && plansAfter.length === 0) {
    return input.reviews.map(review => ({
      ...review,
      issues: review.issues.map(issue => ({ ...issue }))
    }));
  }

  const byIssue = new Map<string, DispositionEvent>();
  for (const event of [...dispositions].sort((a, b) => a.at - b.at)) {
    byIssue.set(event.issueId, event);
  }

  return input.reviews.map(review => ({
    ...review,
    issues: review.issues.map(issue => {
      const decision = byIssue.get(issue.issueId);
      if (!decision) return { ...issue };

      const acceptedAt = decision.at;
      const disposition = decision.disposition;
      const dispositionReason = decision.reason;

      const resolutionRefs: SourceReference[] = [];
      if (decision.repairRoundId) {
        resolutionRefs.push(ref({
          subjectId: taskId,
          kind: 'event',
          eventType: 'review.disposition',
          eventAt: decision.at,
          label: `修正轮 ${decision.repairRoundId}`
        }));
      }
      const nextPlan = plansAfter.find(plan => plan.at >= acceptedAt);
      if (nextPlan) {
        resolutionRefs.push(ref({
          subjectId: taskId,
          kind: 'event',
          eventType: 'plan.ready',
          eventAt: nextPlan.at,
          label: nextPlan.label ?? `计划轮 ${nextPlan.roundId}`
        }));
      }

      const verificationRefs: SourceReference[] = [];
      if (disposition === 'accepted') {
        for (const item of verifications) {
          const at = item.sourceRefs[0]?.eventAt ?? 0;
          if (at < acceptedAt) continue;
          verificationRefs.push(...item.sourceRefs.map(source => ({
            ...source,
            label: `${item.statusLabel}${source.label ? ` · ${source.label}` : ''}`
          })));
        }
      }

      return {
        ...issue,
        disposition,
        dispositionReason,
        resolutionRefs,
        verificationRefs
      };
    })
  }));
}

function issueIsOpen(issue: ReviewIssueView): boolean {
  if (issue.disposition === 'pending') return true;
  if (issue.disposition === 'deferred') return true;
  if (issue.disposition !== 'accepted') return false;
  // 已采纳但还没有一次「已验证」证据：不能当关闭。
  return !issue.verificationRefs.some(item => (item.label ?? '').includes('已验证'));
}

/**
 * Engineering：从权威事件重建结果视图。
 *
 * 复用 `projectTaskView` 与 `buildTaskConversation`，不另存状态。
 * `review.ready` 上的 disposition 只是初值；真值以后续 `review.disposition` 为准。
 */
export function projectEngineeringCollaborationResult(input: {
  taskId: string;
  events: readonly AgentEvent[];
  summary?: string;
  status?: string;
  error?: string;
}): CollaborationResultView {
  const { taskId, events, summary, status, error } = input;
  const ordered = [...events].sort((a, b) => a.at - b.at);
  const taskView = projectTaskView(ordered);
  const entries = buildTaskConversation(ordered, { summary, status, error });
  const conclusionRaw = buildConclusion(ordered, { summary, status, error });

  const reviewsRaw: ReviewView[] = [];
  let reviewIndex = 0;
  for (const event of ordered) {
    if (event.type !== 'review.ready') continue;
    reviewIndex += 1;
    const source = ref({
      subjectId: taskId,
      kind: 'review',
      eventType: 'review.ready',
      eventAt: event.at,
      participantId: event.reviewer,
      label: `第 ${String(reviewIndex)} 次独立评审`
    });
    const issues = event.issueDetails && event.issueDetails.length > 0
      ? event.issueDetails.map(detail => ({
          issueId: detail.issueId,
          title: detail.title,
          description: detail.description,
          severity: detail.severity,
          ...(detail.rationale ? { rationale: detail.rationale } : {}),
          recommendation: detail.recommendation,
          // 事件上的 disposition 只是初值；闭环真值看后续 disposition 事件。
          disposition: detail.disposition,
          dispositionReason: detail.dispositionReason,
          // 只挂真实评审事件引用；没有 messageId 时不伪造。
          evidenceRefs: (detail.evidenceLabels ?? []).map(label =>
            ref({ subjectId: taskId, kind: 'review', eventType: 'review.ready', eventAt: event.at, label })),
          resolutionRefs: [] as SourceReference[],
          verificationRefs: [] as SourceReference[],
          sourceRefs: [
            source,
            ...(detail.targetRef
              ? [ref({ subjectId: taskId, kind: 'other', label: detail.targetRef })]
              : [])
          ]
        }))
      : mapReviewIssues(taskId, reviewIndex, event.issues, event.at);
    reviewsRaw.push({
      reviewId: `review:${taskId}:${String(reviewIndex)}:${String(event.at)}`,
      index: reviewIndex,
      reviewer: event.reviewer,
      // 旧任务的事件里没有 backend（字段是后加的）：写清「unknown」，别让它显示成空白，
      // 也不能顺手补成 'model'——那等于替历史谎称调用过模型。
      backend: event.backend ?? 'unknown',
      verdict: event.verdict,
      needsFix: event.needsFix,
      ...(event.modelReview ? { modelReview: event.modelReview } : {}),
      ...(event.modelReviewRequired ? { modelReviewRequired: true } : {}),
      ...(event.reviewSkippedReason ? { skippedReason: event.reviewSkippedReason } : {}),
      issues,
      sourceRefs: [source]
    });
  }

  const verifications: VerificationView[] = entries
    .filter((entry): entry is Extract<typeof entry, { kind: 'verification' }> => entry.kind === 'verification')
    .map(entry => {
      const statusLabel = entry.fullyVerified
        ? '已验证'
        : entry.verified
          ? '部分通过'
          : entry.reportStatus === 'partial'
            ? '阶段待续'
            : '未验证 / 未通过';
      const source = ref({
        subjectId: taskId,
        kind: 'verification',
        eventType: 'report.ready',
        eventAt: entry.at,
        label: `第 ${String(entry.index)} 次验证`
      });
      return {
        verificationId: `verification:${taskId}:${String(entry.index)}:${String(entry.at)}`,
        index: entry.index,
        verified: entry.verified,
        fullyVerified: entry.fullyVerified,
        statusLabel,
        reasons: entry.reasons,
        evidenceRefs: [source],
        sourceRefs: [source]
      };
    });

  const dispositionEvents = ordered.filter(
    (event): event is DispositionEvent => event.type === 'review.disposition'
  );
  const plansAfter = ordered
    .filter((event): event is Extract<AgentEvent, { type: 'plan.ready' }> => event.type === 'plan.ready')
    .map(event => ({
      at: event.at,
      roundId: event.roundId,
      label: event.plan.title
    }));
  const reviews = applyReviewDispositionEvents({
    taskId,
    reviews: reviewsRaw,
    dispositions: dispositionEvents,
    plansAfter,
    verifications
  });

  const disputes: DisputeView[] = [];
  const debateOpinions: OpinionView[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'debate') continue;
    if (entry.status === 'skipped') {
      // 没辩不是争议；跳过，避免空辩论面板靠投影硬造一条。
      continue;
    }
    const source = ref({
      subjectId: taskId,
      kind: 'debate',
      eventType: 'plan.debated',
      eventAt: entry.at,
      label: entry.topics[0] ?? '计划评审辩论'
    });
    const slice = entry.result;
    if (slice) {
      for (const claim of slice.claims) {
        debateOpinions.push({
          opinionId: `debate-claim:${claim.claimId}`,
          author: claim.author,
          position: 'neutral',
          statement: claim.text,
          sourceRefs: [source],
          evidenceRefs: [],
          targetRefs: []
        });
      }
      if (slice.disputes.length === 0) {
        // 有结构但无争议：不伪造正反双方；裁决（若有）进结论层。
        continue;
      }
      for (const dispute of slice.disputes) {
        const relatedClaims = slice.claims.filter(claim => dispute.claimIds.includes(claim.claimId));
        disputes.push({
          disputeId: dispute.disputeId,
          topic: entry.topics.join('；') || dispute.reason.slice(0, 80) || '计划评审争议',
          disputeClass: dispute.type,
          status: slice.verdict ? 'verdict' : entry.status === 'running' ? 'exchanging' : 'identified',
          claims: (relatedClaims.length > 0 ? relatedClaims : [
            { claimId: dispute.claimIds[0], author: dispute.agents[0], text: dispute.reason },
            { claimId: dispute.claimIds[1], author: dispute.agents[1], text: dispute.reason }
          ]).map(claim => ({
            claimId: claim.claimId,
            author: claim.author,
            statement: 'text' in claim ? claim.text : dispute.reason,
            sourceRefs: [source]
          })),
          exchanges: slice.exchanges.map((exchange, index) => ({
            exchangeId: `exchange:${dispute.disputeId}:${String(index)}`,
            kind: exchange.kind === 'rebuttal' || exchange.kind === 'question'
              ? 'challenge' as const
              : exchange.kind === 'revision'
                ? 'revision' as const
                : 'response' as const,
            author: exchange.author,
            text: exchange.text,
            sourceRefs: [source]
          })),
          evidenceRefs: [],
          verdict: slice.verdict?.conclusion ?? slice.verdict?.rationale ?? entry.summary,
          unresolvedReason: slice.verdict?.unresolved?.join('；') || undefined,
          sourceRefs: [source]
        });
      }
      continue;
    }
    // 老事件没有切片：只有摘要时，不拿参与者名单冒充争议双方。
    if (!entry.summary.trim()) continue;
    disputes.push({
      disputeId: `plan-debate:${taskId}:${String(entry.at)}`,
      topic: entry.topics.join('；') || '计划评审',
      disputeClass: 'plan_review',
      status: entry.status === 'completed' ? 'verdict' : entry.status === 'running' ? 'exchanging' : 'undetermined',
      claims: [],
      exchanges: [],
      evidenceRefs: [],
      verdict: entry.status === 'completed' || entry.status === 'stopped' ? entry.summary : undefined,
      unresolvedReason: entry.status === 'stopped' ? (entry.skippedReason ?? entry.roundsReason) : undefined,
      sourceRefs: [source]
    });
  }

  // 核心意见 ≠ 全部模型回答：辩论主张进核心；成员完成回答只作「补充摘要」。
  // 完整原文仍在时间线 / 轨迹，避免把所有回答都标成核心观点。
  const memberSummaries: OpinionView[] = entries
    .filter((entry): entry is Extract<typeof entry, { kind: 'member' }> =>
      entry.kind === 'member' && entry.status === 'completed' && entry.text.trim().length > 0)
    .map(entry => {
      const source = ref({
        subjectId: taskId,
        kind: 'message',
        eventAt: entry.at,
        participantId: entry.memberId,
        label: entry.label
      });
      const statement = entry.protocol
        ? (protocolDerivation(entry.text) ?? protocolSummary(entry.text) ?? `${entry.protocol}（见输出页原文）`)
        : entry.text.trim();
      return {
        opinionId: `member:${entry.roundId ?? 'none'}:${entry.memberId}:${String(entry.at)}`,
        author: entry.label,
        position: 'supplement' as const,
        statement: statement.slice(0, 800),
        ...(entry.reasoning.trim() ? { rationale: entry.reasoning.trim().slice(0, 500) } : {}),
        sourceRefs: [source],
        evidenceRefs: [],
        targetRefs: []
      };
    });
  const selectedOpinions = selectKeyOpinions({
    core: debateOpinions,
    supplements: memberSummaries
  });
  const keyOpinions: OpinionView[] = selectedOpinions.opinions;

  const deliverables: DeliverableView[] = [
    ...taskView.changes.map((change, index) => ({
      deliverableId: `change:${change.path}:${String(index)}`,
      kind: 'file' as const,
      label: change.path,
      path: change.path,
      sourceRefs: [ref({ subjectId: taskId, kind: 'report', label: '改动文件' })]
    })),
    ...taskView.artifacts.map((artifact, index) => ({
      deliverableId: `artifact:${artifact.path}:${String(index)}`,
      kind: 'artifact' as const,
      label: artifact.path,
      path: artifact.path,
      sourceRefs: [ref({ subjectId: taskId, kind: 'report', label: artifact.source })]
    }))
  ];

  const openItems = reviews.flatMap(review =>
    review.needsFix
      ? review.issues.filter(issueIsOpen).map(issue => issue.title)
      : []);
  const conclusion: ConclusionView | undefined = conclusionRaw
    ? {
        text: conclusionRaw.text,
        facts: conclusionRaw.facts,
        ...(conclusionRaw.executionGoal ? { executionGoal: conclusionRaw.executionGoal } : {}),
        ...(conclusionRaw.executionResults.length > 0
          ? { executionResults: conclusionRaw.executionResults }
          : {}),
        ...(conclusionRaw.deliverables.length > 0
          ? { deliverables: conclusionRaw.deliverables }
          : deliverables.length > 0
            ? { deliverables: deliverables.map(item => item.path ?? item.label).filter(Boolean) as string[] }
            : {}),
        ...(conclusionRaw.acceptance ? { acceptance: conclusionRaw.acceptance } : {}),
        acceptanceText: conclusionRaw.acceptanceText,
        uncertainties: verifications.some(item => !item.fullyVerified)
          ? ['存在未完成或未通过的验证项']
          : [],
        openItems,
        tone: conclusionRaw.tone,
        sourceRefs: [ref({ subjectId: taskId, kind: 'event', eventType: 'task.completed', label: '任务结论' })]
      }
    : openItems.length > 0
      // 任务还没收尾时也不能把未关闭评审藏起来——否则中间态主活动区只剩进度。
      ? {
          text: status ? `任务进行中（${status}）` : '任务进行中',
          facts: [],
          uncertainties: verifications.some(item => !item.fullyVerified)
            ? ['存在未完成或未通过的验证项']
            : [],
          openItems,
          tone: 'warn',
          sourceRefs: [ref({ subjectId: taskId, kind: 'review', label: '未关闭评审问题' })]
        }
      : undefined;

  const sourceRefs = [
    ...(conclusion?.sourceRefs ?? []),
    ...reviews.flatMap(item => item.sourceRefs),
    ...verifications.flatMap(item => item.sourceRefs),
    ...disputes.flatMap(item => item.sourceRefs)
  ];

  return {
    taskId,
    scene: 'engineering',
    conclusion,
    keyOpinions,
    disputes,
    reviews,
    verifications,
    progress: {
      summary: status ?? 'unknown',
      participantCount: new Set(keyOpinions.map(item => item.author)).size
    },
    deliverables,
    sourceRefs,
    meta: {
      projectedAt: Date.now(),
      eventCount: ordered.length,
      conversationEntryCount: entries.length,
      rawOpinionCount: selectedOpinions.rawCount,
      keyOpinionCount: keyOpinions.length,
      coreOpinionCount: selectedOpinions.coreCount,
      supplementOpinionCount: selectedOpinions.supplementCount
    }
  };
}

function mapSynthesisDisputes(subjectId: string, disputed: readonly Dispute[]): DisputeView[] {
  return disputed.map((item, index) => {
    const source = ref({
      subjectId,
      kind: 'claim',
      label: item.topic
    });
    return {
      disputeId: `synthesis-dispute:${subjectId}:${String(index)}:${item.topic.slice(0, 40)}`,
      topic: item.topic,
      disputeClass: 'synthesis',
      status: 'identified',
      claims: item.positions.map((position, claimIndex) => ({
        claimId: `synthesis-claim:${String(index)}:${String(claimIndex)}`,
        author: position.channelId,
        statement: position.stance,
        sourceRefs: [source]
      })),
      exchanges: item.pivot
        ? [{
            exchangeId: `synthesis-pivot:${String(index)}`,
            kind: 'note' as const,
            author: 'system',
            text: item.pivot,
            sourceRefs: [source]
          }]
        : [],
      evidenceRefs: [],
      sourceRefs: [source]
    };
  });
}

function mapClaimsAsOpinions(
  subjectId: string,
  claims: readonly Claim[],
  position: OpinionPosition,
  prefix: string
): OpinionView[] {
  return claims.map((claim, index) => {
    const sourceRefs: SourceReference[] = claim.sources.map(source =>
      ref({
        subjectId,
        kind: 'message',
        messageId: source.messageId,
        participantId: source.channelId,
        label: source.channelId
      }));
    const primary = claim.sources[0];
    // evidence 是可读摘录，不是 messageId；禁止伪造 evidence:${n}。
    // 有真实消息来源时挂到该消息；否则只保留 label。
    const evidenceRefs: SourceReference[] = claim.evidence.map(item =>
      ref({
        subjectId,
        kind: primary ? 'message' : 'other',
        ...(primary?.messageId ? { messageId: primary.messageId } : {}),
        ...(primary?.channelId ? { participantId: primary.channelId } : {}),
        label: item
      }));
    return {
      opinionId: `${prefix}:${subjectId}:${String(index)}:${claim.text.slice(0, 40)}`,
      author: claim.sources[0]?.channelId ?? 'unknown',
      position,
      statement: claim.text,
      evidenceRefs,
      targetRefs: [],
      sourceRefs
    };
  });
}

/** 没有综合结论文本时不能把普通问答投影成一张“已通过”的结果卡。 */
export function isConversationResultDisplayable(result: CollaborationResultView | null | undefined): boolean {
  return Boolean(result?.conclusion?.text?.trim());
}

/**
 * General / Knowledge：从会话综合与辩论快照投影。
 *
 * 不改 Conversation 存档形状；只读 Synthesis / DebateSnapshot。
 */
export function projectConversationCollaborationResult(input: {
  conversation: Conversation;
  /** 消息与会话分存；投影必须同时吃两边，不能假设 Conversation 自带 messages。 */
  messages: readonly ConversationMessage[];
  scene?: 'general' | 'knowledge';
  debate?: DebateSnapshot | null;
}): CollaborationResultView {
  const { conversation, messages } = input;
  const scene = input.scene ?? 'general';
  const subjectId = conversation.conversationId;
  const synthesisMessage = [...messages].reverse().find(message => message.synthesis);
  const synthesis: Synthesis | undefined = synthesisMessage?.synthesis;
  const debateFromMessages = [...messages].reverse().find(message => message.debate)?.debate ?? null;

  const coreOpinions: OpinionView[] = synthesis
    ? mapClaimsAsOpinions(subjectId, synthesis.consensus, 'support', 'consensus')
    : [];
  const supplementOpinions: OpinionView[] = synthesis
    ? mapClaimsAsOpinions(subjectId, synthesis.unique, 'supplement', 'unique')
    : [];

  const disputes = synthesis ? mapSynthesisDisputes(subjectId, synthesis.disputed) : [];
  // 综合分歧立场也进核心意见（反对/对照），与 Engineering 面板同一套 OpinionView。
  if (synthesis) {
    for (const [disputeIndex, item] of synthesis.disputed.entries()) {
      for (const [posIndex, position] of item.positions.entries()) {
        coreOpinions.push({
          opinionId: `dispute-stance:${subjectId}:${String(disputeIndex)}:${String(posIndex)}`,
          author: position.channelId,
          position: 'oppose',
          statement: `${item.topic}：${position.stance}`,
          rationale: item.pivot || undefined,
          evidenceRefs: [],
          targetRefs: [`synthesis-dispute:${subjectId}:${String(disputeIndex)}`],
          sourceRefs: [ref({
            subjectId,
            kind: 'other',
            participantId: position.channelId,
            label: `分歧 · ${item.topic}`
          })]
        });
      }
    }
  }
  const selectedConversationOpinions = selectKeyOpinions({
    core: coreOpinions,
    supplements: supplementOpinions
  });
  const keyOpinions = selectedConversationOpinions.opinions;
  const debate = input.debate ?? debateFromMessages;
  if (debate && debate.rounds.length > 0) {
    const debateSource = ref({ subjectId, kind: 'debate', label: 'DebateSnapshot' });
    // 各作者首条发言作为主张，避免「有交锋无 claims」的空容器。
    const firstByAuthor = new Map<string, { text: string; round: number }>();
    for (const round of debate.rounds) {
      for (const message of round.messages) {
        if (!firstByAuthor.has(message.author) && message.text.trim()) {
          firstByAuthor.set(message.author, { text: message.text.trim(), round: round.index });
        }
      }
    }
    const claims = [...firstByAuthor.entries()].map(([author, item], index) => ({
      claimId: `debate-claim:${subjectId}:${String(index)}`,
      author,
      statement: item.text.slice(0, 400),
      sourceRefs: [ref({
        subjectId,
        kind: 'debate',
        participantId: author,
        label: `第 ${String(item.round)} 轮首发`
      })]
    }));
    const verdictText = synthesis?.finalOpinion?.trim()
      || (debate.status === 'completed' || debate.status === 'stopped'
        ? (debate.stopReason?.trim() || undefined)
        : undefined);
    disputes.push({
      disputeId: `debate-snapshot:${subjectId}`,
      topic: '会话辩论',
      disputeClass: 'debate',
      status: debate.status === 'completed' || debate.status === 'stopped' ? 'verdict' : 'exchanging',
      claims,
      exchanges: debate.rounds.flatMap(round =>
        round.messages.map((message, index) => ({
          exchangeId: `debate:${String(round.index)}:${String(index)}`,
          kind: message.kind === 'rebuttal' || message.kind === 'question'
            ? 'challenge' as const
            : message.kind === 'revision'
              ? 'revision' as const
              : 'response' as const,
          author: message.author,
          text: message.text,
          sourceRefs: [ref({ subjectId, kind: 'debate', participantId: message.author, label: `第 ${String(round.index)} 轮` })]
        }))),
      evidenceRefs: claims.flatMap(claim => claim.sourceRefs),
      verdict: verdictText,
      unresolvedReason: debate.status === 'stopped' ? debate.stopReason : undefined,
      sourceRefs: [debateSource]
    });
  }

  const synthesisText = synthesis?.finalOpinion?.trim() || synthesis?.recommendation?.trim() || '';
  // 任何已收口会话都要有结论。没有综合消息时，结论只能取真实回答原文或真实停法，
  // 不能编「已通过 / 核心结论」这种看似完成、实际没有证据的空话（AGENTS.md §8.2/§8.3）。
  // 会话结论只取**最后一轮用户提问之后**的回答：追问改变了目标时，
  // 把上一轮的旧解释和新回答拼成一段，用户读到的是「这一轮到底答了什么」
  // 之外的旧内容。没有时间戳的老消息才退回全部回答。
  const lastUserAt = [...messages]
    .reverse()
    .find(message => message.role === 'user' && typeof message.at === 'number')
    ?.at;
  const allAnswers = messages.filter(message =>
    message.role === 'channel' && message.channelId !== '__routing__' && message.text.trim()
  );
  const answers = typeof lastUserAt === 'number' && allAnswers.some(message => typeof message.at === 'number')
    ? allAnswers.filter(message => typeof message.at !== 'number' || message.at >= lastUserAt)
    : allAnswers;
  const fallback = ((): { text: string; tone: 'ok' | 'warn'; facts: string[]; sourceRefs: SourceReference[] } | null => {
    if (conversation.status === 'failed') {
      return {
        text: `会话失败：${conversation.error?.trim() || '没有记录到失败原因'}`,
        tone: 'warn', facts: [], sourceRefs: []
      };
    }
    if (conversation.status === 'cancelled') {
      return { text: '会话已取消', tone: 'warn', facts: [], sourceRefs: [] };
    }
    if (answers.length === 0) return null;
    const responders = new Set(answers.map(message => message.channelId).filter(Boolean));
    return {
      text: answers.map(message => message.text.trim()).join('\n\n'),
      tone: 'ok',
      facts: [`回答者 ${String(responders.size || answers.length)} 位`],
      sourceRefs: answers.map(message => ref({
        subjectId,
        kind: 'message',
        messageId: message.messageId,
        participantId: message.channelId,
        label: '回答原文'
      }))
    };
  })();
  const conclusionSource: {
    text: string;
    facts: string[];
    uncertainties?: string[];
    openItems?: string[];
    tone: 'ok' | 'warn';
    sourceRefs: SourceReference[];
  } | null = synthesisText
    ? {
        text: synthesisText,
        facts: [
          ...(synthesis?.consensus?.length ? [`一致观点 ${String(synthesis.consensus.length)} 条`] : []),
          ...(synthesis?.disputed?.length ? [`分歧 ${String(synthesis.disputed.length)} 处`] : [])
        ],
        uncertainties: (synthesis?.gaps ?? []).map(gap => `${gap.topic}：${gap.why}`),
        openItems: (synthesis?.disputed ?? []).map(item => item.topic),
        tone: synthesis?.disputed?.length ? 'warn' as const : 'ok' as const,
        sourceRefs: [ref({ subjectId, kind: 'message', label: synthesis?.leadSummary ? '主导人综合' : '综合结果' })]
      }
    : fallback;
  const conclusion: ConclusionView | undefined = conclusionSource
    ? {
        text: conclusionSource.text,
        at: synthesisText
          ? synthesisMessage?.at
          : conversation.status === 'answered'
            ? answers.reduce<number | undefined>((latest, message) =>
                latest === undefined ? message.at : Math.max(latest, message.at), undefined)
            : undefined,
        facts: conclusionSource.facts,
        uncertainties: conclusionSource.uncertainties ?? [],
        openItems: conclusionSource.openItems ?? [],
        tone: conclusionSource.tone,
        sourceRefs: conclusionSource.sourceRefs
      }
    : undefined;

  return {
    taskId: subjectId,
    scene,
    conclusion,
    handoff: analysisHandoffOf(conversation.analysis),
    turnDecisions: conversation.turnDecisions ?? [],
    keyOpinions,
    disputes,
    reviews: [],
    verifications: [],
    progress: {
      summary: conversation.status,
      participantCount: conversation.channels?.length
        ?? new Set(keyOpinions.map(item => item.author)).size
    },
    deliverables: [],
    sourceRefs: [
      ...(conclusion?.sourceRefs ?? []),
      ...disputes.flatMap(item => item.sourceRefs)
    ],
    meta: {
      projectedAt: Date.now(),
      hasDebateSnapshot: Boolean(debate && debate.rounds.length > 0),
      rawOpinionCount: selectedConversationOpinions.rawCount,
      keyOpinionCount: keyOpinions.length,
      coreOpinionCount: selectedConversationOpinions.coreCount,
      supplementOpinionCount: selectedConversationOpinions.supplementCount
    }
  };
}

/** 测试与调试用：从 PlanDebate 摘要构造最小争议视图。 */
export function disputeFromPlanDebate(taskId: string, debate: PlanDebate, at: number): DisputeView | null {
  if (debate.status === 'skipped') return null;
  const source = ref({
    subjectId: taskId,
    kind: 'debate',
    eventType: 'plan.debated',
    eventAt: at,
    label: debate.topics[0] ?? '计划评审'
  });
  return {
    disputeId: `plan-debate:${taskId}:${debate.debateId ?? String(at)}`,
    topic: debate.topics.join('；') || '计划评审',
    disputeClass: 'plan_review',
    status: debate.status === 'completed' ? 'verdict' : 'undetermined',
    claims: debate.participants.map((participant, index) => ({
      claimId: `plan-debate-claim:${String(index)}`,
      author: participant,
      statement: debate.summary,
      sourceRefs: [source]
    })),
    exchanges: [],
    evidenceRefs: [],
    verdict: debate.summary,
    unresolvedReason: debate.skippedReason,
    sourceRefs: [source]
  };
}
