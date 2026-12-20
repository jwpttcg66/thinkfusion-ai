import { routeTaskComposer } from '../shared/task-continue';
import { randomUUID } from 'node:crypto';
import { buildAttachmentMaterial, describeAttachments, composeQuestionWithAttachments, dedupeAttachments, type AttachmentText, type ConversationAttachment } from '../shared/attachments';
import type { AgentTask } from '../shared/contracts';
import type { ContextSkillRef } from '../shared/context-component-events';
import type { Conversation, ConversationDeleteOutcome, ConversationEvent, ConversationExecutionConfig, ConversationMessage, ConversationReference, ConversationTurnDecision, ExecutionMode, Synthesis, TurnSource } from '../shared/conversation';
import { composeQuestionWithReferences, describeConversationParticipation, normalizeExecutionConfig } from '../shared/conversation';
import { isSingleModelProfile } from '../shared/execution-policy';
import { isConversationActive } from '../shared/session-progress';
import {
  buildConversationPlanPrompt,
  formatConversationPlan,
  parseConversationPlan,
  type ConversationPlanArtifact
} from '../shared/conversation-plan';
import { conversationRiskFromDebate, conversationDecisionSnapshot, decideParticipation, dispatchedParticipantIds } from '../shared/dmoca';
import { classifyIntent, extractIntent, type Intent } from '../shared/intent';
import { toRouteTaskKind, type ModelRoute, type RouteTaskKind } from '../shared/model-route';
import {
  needsProjectEvidence,
  normalizeDebateMode,
  normalizeWorkspaceMode,
  routingLabel,
  routeTask,
  type TaskModeOverride,
  type TaskRouting,
  type WorkspaceEntry,
  type WorkspaceMode
} from '../shared/workspace';
import { collectAnalysisProduct, resolveWorkItem } from '../shared/work-item';
import { buildAnalysisCard, mergeAnalysisCards } from '../shared/analysis-card';
import { engineeringMaterial, type ProjectScan } from './engineering/project';
import { createHash } from 'node:crypto';
import { mainCapabilities } from './capabilities';
import type { AgentStore } from './store';
import type { SubAgentRegistry } from './agents/registry';
import type { MemoryTaskScope, SubAgentAnswer, SubAgentPool, SubAgentTask } from './agents/types';
import {
  memoryIdentityIssue,
  proofOfMemoryIdentity,
  resolveMemoryIdentity
} from './memory/project-root';
import { getMemoryService } from './memory/runtime';
import { notToolRequest } from '../shared/partial-stream';
import { MasterAgent, type ChannelOutcome, type ResearchOutcome, type ResearchRequest, type ResearchSink } from './master-agent';
import { applyTurnSource } from './execution/turn-source';
import { CollaborationResearch, type CollaborationRecord } from './collaboration/runner';
import { buildShadowPlan } from './collaboration/engine';
import type { Plan } from './collaboration/domain/types';
import { synthesizeWithFusion } from './synthesis/engine';
import {
  buildLeadSummaryQuestion,
  buildVerdictQuestion,
  formatDebateTranscript,
  hasDebateTopicsSection,
  inlineLeadInstructions,
  LEAD_SUMMARY_SYSTEM,
  LEAD_SUMMARY_TIMEOUT_MS,
  LEAD_VERDICT_SYSTEM,
  leadSummarySystem,
  parseTopics,
  parseDoubts,
  rewriteSourceRefs,
  sourceTags,
  type LeadTaskKind
} from './synthesis/lead-stage';
import { extractMaterial, fetchPageText } from './knowledge/page-extract';
import {
  buildFollowUpQuestion,
  buildFollowUpSummaryQuestion,
  decideFollowUp,
  FOLLOW_UP_ROUND_BUDGET_MS,
  followUpBudget,
  followUpKey,
  followUpNote,
  parseFollowUps
} from './research/follow-up';
import { heuristicPick } from './synthesis/lead-selector';
import {
  buildEngineeringAnswerQuestion,
  buildToolFollowupQuestion,
  engineeringAnswerSystem,
  engineeringToolSystem,
  type ModelMemberView
} from './research/engineering-round';
import { parseToolRequest } from './research/project-tools';
import {
  createSearchContext,
  DEFAULT_SEARCH_BUDGET,
  deterministicFinalReport,
  formatSearchReport,
  nextToolCallId,
  transitionSearchState,
  validateToolArgs,
  type AgenticSearchContext,
  type SearchEvidenceRef,
  type SearchTerminationReason,
  type SearchToolResult
} from './research/agentic-search';
import { SECOND_OPINION_BUDGET_MS } from './research/second-opinion';
import {
  buildWebOrchestrationQuestion,
  planEngineeringOrchestration,
  type EngineeringOrchestrationPlan
} from './research/engineering-orchestration';
import type { JudgeVerdict } from './judge/types';
import { applyRoutingVerdict, type RoutingPlanContext, type RoutingVerdict } from './research/routing-classifier';
import type { TraceRecorder } from './trace/trace-recorder';
import { errorCodeOf, type TraceMeta, type TraceSource, type TraceStatus } from '../shared/trace';

/**
 * 归属规则（2026-11-06 用户裁决）：本地主导只用本地模型、网页主导只用网页、
 * 云端主导只用远程 API；混合先综合决定采用哪一种，再严格只用那一类。
 *
 * 返回的是**实际**归属方式，不是界面上选的那一档。理由要落进主导人说明，
 * 用户能回答「这一轮到底用了谁」。
 */
function ownershipOf(
  config: ConversationExecutionConfig,
  answers: ReadonlyArray<{ channelId: string }>,
  executorIds: ReadonlySet<string>,
  sourceOf: (agentId: string) => 'web' | 'local' | 'cloud' | undefined
): { mode: 'local' | 'cloud'; reason: string } {
  const explicit = config.leadAgentId;
  if (explicit) {
    // 先看来源再看「它答过没有」：CLI 也进 answers，先判 answers 会把点名的
    // CLI 主导算成网页主导。CLI 归云端一类，理由里写清是哪一种。
    const source = sourceOf(explicit);
    if (source === 'cloud') return { mode: 'cloud', reason: '你指定了云端模型（或 CLI）主导' };
    if (source === 'local') return { mode: 'local', reason: '你指定了本地模型主导' };
    // 网页只能是来源之一，不能主导（2026-12-14 用户裁决）：按执行档继续挑模型。
  }
  if (config.executionMode === 'hybrid') {
    const ids = [...executorIds];
    if (ids.some(id => sourceOf(id) === 'cloud')) {
      return { mode: 'cloud', reason: '混合：检测到可用远程 API 成员，优先用云端，不占本机算力' };
    }
    if (ids.some(id => sourceOf(id) === 'local')) {
      return { mode: 'local', reason: '混合：没有可用云端，但有本地模型' };
    }
    return { mode: 'cloud', reason: '混合：没有可用的本地/云端模型；网页只能作为来源，不能主导' };
  }
  const mode = config.executionMode === 'local' ? 'local' : 'cloud';
  return { mode, reason: `执行模式指定${mode === 'local' ? '本地模型主导' : '云端模型主导'}` };
}

/** 归属方式对应的辩手名单。网页方式只留网页，其余按成员来源过滤。 */
function debatersFor(
  mode: 'local' | 'cloud',
  _answers: ReadonlyArray<{ channelId: string }>,
  executorIds: ReadonlySet<string>,
  sourceOf: (agentId: string) => 'web' | 'local' | 'cloud' | undefined
): string[] {
  // 网页只能是来源，不进辩手/主导池。
  return [...executorIds].filter(id => sourceOf(id) === mode);
}

/**
 * 工程空间这一轮拿到的东西：多 agent 的回答，以及这一场的编排计划。
 *
 * 之所以要包一层而不是直接返回 `ResearchOutcome`：执行阶段得知道主导人是谁、
 * 哪些成员同场。工程编排按执行模式归属（云端主导只用云端；混合档才加网页），
 * 这些不能从 `executionMode` 反推。
 */
interface EngineeringRound {
  outcome: ResearchOutcome;
  orchestration: EngineeringOrchestrationPlan;
}

export interface ConversationDeps {
  store: AgentStore;
  registry: SubAgentRegistry;
  emit: (event: ConversationEvent) => void;
  /**
   * 工作区身份的权威清单。记忆作用域只接受这里仍然存在的 id，且显式 id
   * 必须指回同一真实项目根；不能信任会话里可能已经失效的字符串。
   */
  workspaces?: () => readonly Pick<WorkspaceEntry, 'workspaceId' | 'root'>[];
  /**
   * Hand-off for the one intent that touches disk. Injected rather than
   * imported so this file cannot reach the runtime by accident — the whole
   * point of the split is that the conversation path has no execution in it.
   */
  submitWorkspace: (input: {
    prompt: string;
    permissionPreset: string;
    workspaceRoot?: string;
    /** V2.1 D-03：会话里的辩论开关，决定计划要不要先辩一场。 */
    planDebate?: 'auto' | 'on' | 'off';
    expertise?: readonly string[];
    skillIds?: string[];
    collaborationPlan?: string;
    executionMode?: ConversationExecutionConfig['executionMode'];
    plannerAgentId?: string;
    selectedCloudModels?: string[];
    /**
     * V2.1 并行成员：按这一轮的真实执行配置挑人，而不是只拿云端名单。
     * 缺省时退回上面的三个字段（老调用方不受影响）。
     */
    executionConfig?: ConversationExecutionConfig;
    /** 来源会话 id：任务与 trace/记忆桥接靠它回链。 */
    conversationId?: string;
    /** 前序会话事实（用户原话、回答、工程证据路径），只作为规划数据。 */
    sourceFacts?: readonly string[];
    acceptedConversationPlan?: AgentTask['acceptedConversationPlan'];
  }) => Promise<AgentTask>;
  /**
   * V2.1 Model Router（产品定义第 8 节）：这一轮用哪些模型、为什么。
   *
   * 交给外面实现，因为「此刻有哪个成员可用」是运行时信息；runner 只负责在
   * 提问之前把它记下来，供界面显示与事后回溯。不传就不记录，行为不变。
   */
  modelRoute?: (input: {
    config: ConversationExecutionConfig;
    taskKind: RouteTaskKind;
  }) => ModelRoute;
  /**
   * 工程空间的路由判定：模型主导时交给模型，网页主导按规则。
   *
   * 注入而不 import 实现：挑哪家模型、此刻有没有 Key、本地推理槽空不空，
   * 都是运行时信息。模型档没有有效判定时中断。
   */
  routeWithModel?: (input: {
    text: string;
    attachmentNames: readonly string[];
    /** 附件开头（判定用）。有它时分类器看得到「文件里到底是什么」。 */
    attachmentExcerpts?: ReadonlyArray<{ name: string; text: string }>;
    hasProject: boolean;
    /** 执行模式：云端主导时跳过本地，直连用户点名的云端模型。 */
    executionMode: ConversationExecutionConfig['executionMode'];
    leadAgentId?: string;
    selectedCloudModels?: string[];
    selectedCliAgents?: string[];
    selectedLocalModels?: string[];
    /** 判定过程的推理/正文增量；有就推到会话，界面不再空等。 */
    onDelta?: (chunk: { text?: string; reasoning?: string; reset?: boolean }) => void;
    /** 会话已有计划时，把当前/历史版本交给模型判断这句话与计划的关系。 */
    plans?: RoutingPlanContext;
  }) => Promise<RoutingVerdict | null>;
  /** 当前工程 READY generation；搜索开始时固定，避免一轮内跨代。 */
  generationFor?: (root: string) => Promise<number | null>;
  /** 显式网页提取的抓取口；缺省走真实 fetch，测试可注入假正文。 */
  fetchPage?: typeof fetchPageText;
  /**
   * Test seam for the turn budget. Five minutes is a product number, not a
   * behaviour — a test that has to wait five minutes to see what happens when
   * the budget runs out is a test nobody runs.
   */
  budgetMs?: number;
  /**
   * 把「这一轮问谁」交给外面组装，runner 自己不认识执行模式。
   *
   * 不传就是老行为（整份网页注册表），所以现有测试和没有接线的环境都不受影响。
   */
  poolFor?: (config: ConversationExecutionConfig, base: SubAgentPool, conversation?: Conversation, turnSource?: TurnSource) => SubAgentPool;
  /** 校验本轮点名的来源是否全局启用且可用；不可用必须明确拒绝，不静默换源。 */
  validateTurnSource?: (source: TurnSource) => Promise<TurnSource>;
  /**
   * P1-08：只读模式。shadow 时旧路径照常运行，另外用规则 Planner 算一份计划，
   * 不调用模型、不执行任务；legacy 时什么都不做。
   */
  collaborationMode?: () => 'legacy' | 'shadow' | 'active';
  onShadowPlan?: (input: { conversationId: string; plan: Plan }) => void;
  /**
   * P1.1：active 执行入口。只有 mode=active 且注入时才走；不注入行为不变。
   */
  activeRunner?: (input: {
    conversation: Conversation;
    question: string;
    pool: SubAgentPool;
  }) => Promise<{
    content: string;
    answers?: Array<{ participantId: string; text: string }>;
    stopReason?: string;
  }>;
  /**
   * 执行阶段成员（本地 + 云端模型）：它们不参与第一轮回答，但可以当主导人，
   * 也可以当辩手。不传表示没有执行阶段成员。
   */
  executorIdsFor?: (config: ConversationExecutionConfig) => ReadonlySet<string>;
  /**
   * 工程空间「模型直答」的候选名单，带此刻的可用性。
   *
   * 2026-11-08 用户裁决：工程模式不优先问网页，读取本地由模型做。所以工程空间
   * 的第一手回答要在这里挑人（本地优先），而不是走 `pool.available()`——那里
   * 只有网页通道。不传 = 没有模型，工程空间退回网页并说明原因。
   */
  modelMembers?: (config: ConversationExecutionConfig) => Promise<readonly ModelMemberView[]>;
  /**
   * 工程空间第一意见要附加的专家 / 技能 system 段。
   *
   * 注入而不 import：加载 .md、判场景、读开关都是主进程的事，runner 只拿到
   * 拼好的几行字。不传就是老行为（只有工程证据那三条纪律），现有测试不受影响。
   * 这些字只进本地/云端 API 的 system，question 保持用户原话 + 证据，一字不改。
   */
  expertiseFor?: (input: { workspaceMode: WorkspaceMode | undefined; question: string }) => {
    system: string[];
    note: string;
    loaded: string[];
    /** 真实加载的技能；旧注入方不返回时只少了主对话旁注，不影响 system。 */
    skills?: ContextSkillRef[];
  };
  /**
   * 「＋ · 添加文件」挑中的路径 → 这一刻的正文。
   *
   * 注入而不 import：读盘、体积上限、二进制判定都是主进程的事（还挂着
   * `file.attach` 这个能力插件的开关），runner 只拿到可以拼进问题的那几段。
   * 不传 = 这一轮没有附件，老调用与全部老测试行为不变。
   */
  readAttachments?: (paths: readonly string[]) => Promise<AttachmentText[]>;
  /**
   * 跑一场「会话内辩论」：主导人指定辩题后，由本地/云端模型多轮交锋。
   *
   * 辩论是独立子系统（`debate/`），runner 不认识它的调度；这里只拿回一份
   * 可读的轮次记录，交给主导人写最终意见。不传表示这一轮不跑辩论（只汇总）。
   */
  runDebate?: (input: {
    conversationId: string;
    question: string;
    topics: string[];
    /** 本轮各来源的第一手回答（网页 / 模型 / CLI），作为辩论的基准观点；带来源 id 才能原样落到发言者名下。 */
    seeds: Array<{ agentId: string; label: string; text: string }>;
    debaters: string[];
    lead: { agentId: string; label: string; kind: 'web' | 'local' | 'cloud' };
    /** 请求的执行模式，以及归属规则收敛后实际使用哪一类成员。 */
    mode: ConversationExecutionConfig['executionMode'];
    effectiveMode: 'web' | 'local' | 'cloud';
    /** 这一场用哪种协作策略；不传由调用方按默认（真理发现）处理。 */
    debateStrategy?: ConversationExecutionConfig['debateStrategy'];
    /** 辩论进行中的轮次进度；用来把「汇总中 4:00」变成看得懂的说明。 */
    onProgress?: (info: {
      rounds: number;
      status: string;
      stopReason?: string;
      debateId?: string;
      snapshot?: Array<{
        index: number;
        phase: string;
        messages: Array<{ author: string; kind: string; text: string; reasoning?: string }>;
      }>;
    }) => void;
    /**
     * 工程空间多 agent 编排：主进程据此直接组 LeadPlan，跳过 planLead 的归属
     * 收敛（那会把本地/云端模型按 executionMode 剔成一类）。不传 = 知识空间，
     * 完全按原有的归属规则走。
     */
    orchestration?: { reason: string; warnings: string[] };
  }) => Promise<{
    debateId: string;
    rounds: Array<{
      index: number;
      messages: Array<{
        author: string;
        kind: string;
        text: string;
        reasoning?: string;
        agentId?: string;
        createdAt?: number;
        startedAt?: number;
        endedAt?: number;
      }>;
      failures?: Array<{ agentId: string; detail: string }>;
      startedAt?: number;
      endedAt?: number;
    }>;
    status: string;
  } | null>;
  /** 删除会话时连带删掉这一轮的辩论记录；不传表示辩论记录不归会话管。 */
  deleteDebatesFor?: (conversationId: string) => void;
  /**
   * 哪些成员有「网页里那一份会话」。本地/云端没有站点侧栏，删除时不该
   * 提示用户去手动删网页记录，也不该去重置一个不存在的页面。
   */
  isPageChannel?: (agentId: string) => boolean;
  /**
   * 这个成员是什么来源。网页主导和云端主导在产物上要分开标注，所以要能问
   * 出来。不传就当网页（老行为）。
   */
  agentSource?: (agentId: string) => 'web' | 'local' | 'cloud' | 'cli' | undefined;
  /**
   * 成员的显示名。CLI 软件源与本地/云端模型都不在网页注册表里，只查注册表
   * 会把这些回答者显示成 `cli:qoder` 这种 id——状态条与失败提示都要人读。
   */
  agentLabel?: (agentId: string) => string | undefined;
  /**
   * 「停止等待」时要掐断谁。
   *
   * 网页靠注册表 `cancelAll`，CLI 靠终止它自己的子进程；两者不在同一个地方，
   * 所以由装配处决定，而不是让 runner 认识 CLI 这个概念。
   */
  cancelAgent?: (agentId: string) => void;
  /** Phase F：每个子任务状态变化时的旁路通知，给界面和记录用。 */
  onCollaborationRecord?: (record: CollaborationRecord) => void;
  /** Phase I：打开融合引擎。不传时继续用规则版 synthesize，老行为不变。 */
  fusionEnabled?: boolean;
  /** 这一轮的独立裁决（如果有），给综合报告的 finalDecision 用。 */
  verdictFor?: (conversationId: string) => JudgeVerdict | null;
  /**
   * 追问前把各网页视图带回这条会话记录的会话地址。
   *
   * 只「不重置」是不够的：应用重启、页面刷新或用户手动点过别处之后，页面
   * 可能停在首页或另一个会话上，这时追问会自然地在站点侧新建一条会话。
   * 返回成功回到原地址的通道，runner 会把它们算作 continuing，避免随后
   * 的提问流程又把刚恢复的页面重置掉。
   */
  restoreThreads?: (threads: Readonly<Record<string, string>>) => Promise<{
    restored: string[];
    failed: Array<{ agentId: string; detail: string }>;
  }>;
  /**
   * 提问前把已启用、但启动时没打开的网页视图建起来。
   *
   * 「启动时打开网页源」关掉后，冷启动一个视图都没有；不先建，
   * `registry.available()` 会把所有通道判成不可用，等于开关把提问一起关了。
   */
  prepareWebViews?: () => Promise<void>;
  /**
   * 各通道此刻的健康状态。追问恢复刚把页面导航回原会话，就绪探测要几秒
   * 才能通过；提问名单是一次性筛的，不等就会静默少问几家。有了它 runner
   * 才能在筛名单前把刚恢复的通道等到可用。
   */
  channelStatuses?: () => Promise<Array<{ id: string; available: boolean; generating?: boolean; pageReady?: boolean }>>;
  /**
   * 轨迹旁路。不传时整条链路行为不变（测试、旧装配都适用）。
   *
   * `recorder` 每会话一个；`remove` 在删除会话时清文件；`closeOpenTurns`
   * 在启动对账时把崩溃留下的轮收尾为 interrupted。
   */
  trace?: {
    recorder: (conversationId: string) => TraceRecorder;
    remove: (conversationId: string) => void;
    closeOpenTurns: (conversationId: string) => number;
  };
}

/** MasterAgent 与协作执行器共有的接口，conduct 只认这一个方法。 */
export interface ResearchRunner {
  research(request: ResearchRequest, sink: ResearchSink): Promise<ResearchOutcome>;
}

/** 执行阶段（汇总 → 定辩题 → 读辩论）的产物。追加研究要在这份产物上续写汇总。 */
export interface ExecutionStageResult {
  lead: { agentId: string; label: string; kind: 'web' | 'local' | 'cloud'; auto: boolean; reason: string | null };
  summaryText: string | null;
  topics: string[];
  debate: {
    debateId: string;
    rounds: Array<{
      index: number;
      messages: Array<{ author: string; kind: string; text: string; reasoning?: string }>;
      failures?: Array<{ agentId: string; detail: string }>;
    }>;
    status: string;
  } | null;
  verdictText: string | null;
  /** 主导人写汇总时的推理内容；有就落盘，界面折叠显示，不能只活在流式预览里。 */
  reasoning: string | null;
}

const TITLE_CHARS = 42;

/**
 * How long one turn may take before the runner stops waiting on it.
 *
 * A channel has its own three-minute deadline for the answer itself, and that
 * deadline is only reachable if every call underneath it returns. When something
 * in that chain never returns — a page call that hangs on a stuck renderer, a
 * navigation that never finishes — the per-answer deadline is never even
 * consulted, and the turn sits at 「思考中」 forever. This is the outer bound:
 * past it the turn ends as a failure that names what was still being waited on,
 * because 「等了五分钟，ChatGPT 没有回应」 is a usable thing to read and
 * 「思考中」 is not.
 */
const TURN_BUDGET_MS = 5 * 60_000;

/**
 * Runs one conversation: route it, hand it to the Master Agent, record what came back.
 *
 * This file used to contain the whole research loop. It no longer does, and the
 * split is the point: who participates, how many rounds there are and when a
 * dispute gets put back to the agents is a *research* decision, and it now lives
 * in `master-agent.ts` where it can be tested without a store or an event bus.
 *
 * What is left here is bookkeeping: the conversation row, the messages, the
 * events the renderer listens to. There is still no plan, no approval and no
 * runtime in this file — a question that needs none of those should not pass
 * through any of them.
 */
export interface RunOptions {
  followup: boolean;
  /** 本轮点名来源；只影响这一轮，不写回会话配置。 */
  turnSource?: TurnSource;
  /**
   * 不含附件正文的用户原话。
   *
   * 第一手提问必须是含附件的完整问题（用户挑的文件要发给网页/模型），但执行
   * 阶段不能再用它：附件正文混在【用户的问题】里会被汇总纪律当成「用户的附注」
   * 而不是可引用材料——真机 2026-11-09 因此把日志里写明的总行数判成「无法确定」。
   * 执行阶段用原话提问，附件正文改走材料。
   */
  plainQuestion?: string;
  /** 附件正文材料，只进执行阶段（汇总 / 交锋 / 最终意见）。 */
  attachmentMaterial?: string | null;
}

export class ConversationRunner {
  /** Conversations the user pressed stop on. The Master checks this between steps. */
  private readonly cancelled = new Set<string>();

  /**
   * Turns that are still in flight, with their budget timer.
   *
   * The set is not only bookkeeping: it is what keeps a second question from
   * being started on top of a running one. That happened, and it does not look
   * like an error — the pane simply gained a second identical user bubble while
   * the page was asked nothing new, because only one ask per page can be in
   * flight. Two bubbles and one stuck channel is a worse outcome than a refusal.
   */
  private readonly running = new Map<string, NodeJS.Timeout>();
  /**
   * 最后一次「有进展」的时间。
   *
   * 看门狗按**无进展**计时，而不是总时长：辩论本身可以跑 4 分钟、之后还有
   * 最终意见，按总时长一刀切会在正常长任务上误杀（真机 5 分钟整失败），
   * 而真正卡死的页面又必须被收掉。只有连续 5 分钟一点动静都没有才判超时。
   */
  private readonly lastActivity = new Map<string, number>();
  /** 同一会话的同一种身份问题只记一次，避免每次召回刷重复轨迹。 */
  private readonly memoryIdentityNotices = new Set<string>();

  private touch(conversationId: string): void {
    this.lastActivity.set(conversationId, Date.now());
  }

  /** 每会话一个记录器；没有注入 trace 时为空，所有调用都是 no-op。 */
  private readonly traces = new Map<string, TraceRecorder>();

  constructor(private readonly deps: ConversationDeps) {}

  private traceFor(conversationId: string): TraceRecorder | null {
    if (!this.deps.trace) return null;
    const existing = this.traces.get(conversationId);
    if (existing) return existing;
    const created = this.deps.trace.recorder(conversationId);
    this.traces.set(conversationId, created);
    return created;
  }

  private traceSourceOf(agentId: string): TraceSource {
    return this.deps.agentSource?.(agentId) ?? (this.deps.registry.get(agentId) ? 'web' : 'system');
  }

  /**
   * 技能正文已经拼进本轮 system 之后才发事件。
   *
   * 事件只说「已加载到本轮上下文」，不替模型宣称「已经使用」——模型是否照做
   * 由最终回答和执行证据判断。
   */
  private emitExpertiseLoaded(
    conversation: Conversation,
    expertise: { skills?: readonly ContextSkillRef[] }
  ): void {
    for (const skill of expertise.skills ?? []) {
      this.deps.emit({
        type: 'context.skill.loaded',
        contextEventId: randomUUID(),
        at: Date.now(),
        conversationId: conversation.conversationId,
        status: 'loaded',
        skill
      });
    }
  }

  private traceLabelOf(agentId: string): string {
    return this.labelOf(agentId);
  }

  /** 成员的显示名：装配处优先，其次网页注册表，最后退回 id。 */
  private labelOf(agentId: string): string {
    return this.deps.agentLabel?.(agentId) ?? this.deps.registry.get(agentId)?.label ?? agentId;
  }

  /** 掐断一个成员正在等的回答（网页取消等待，CLI 终止进程）。 */
  private cancelOne(agentId: string): void {
    if (this.deps.cancelAgent) this.deps.cancelAgent(agentId);
    else this.deps.registry.cancelAll(agentId);
  }

  /**
   * 归属规则只认三类成员：网页 / 本地模型 / 云端模型。
   *
   * CLI 归**云端这一类**（2026-11-15 用户裁决：「CLI 属于云端主导的一种，可以
   * 主导，可以回答，可以辩论，可以执行」）。所以它对归属计算返回 cloud：
   * 云端主导的汇总、交锋、最终意见都可以由它来做；本地主导下照旧不进场。
   */
  private ownershipSourceOf(agentId: string): 'web' | 'local' | 'cloud' | undefined {
    const source = this.deps.agentSource?.(agentId);
    return source === 'cli' ? 'cloud' : source;
  }

  /** 本轮实际选人配置：点名来源只在 options.turnSource 里，不写回会话。 */
  private effectiveConfig(conversation: Conversation, options?: RunOptions): ConversationExecutionConfig {
    const base = normalizeExecutionConfig(conversation.executionConfig);
    return options?.turnSource ? applyTurnSource(base, options.turnSource) : base;
  }

  private traceMetaFor(conversation: Conversation): TraceMeta {
    const config = normalizeExecutionConfig(conversation.executionConfig);
    const route = conversation.modelRoute;
    return {
      executionMode: config.executionMode,
      selectedCloudModels: config.selectedCloudModels?.length ?? 0,
      selectedWebChannels: config.selectedWebChannels?.length ?? 0,
      ...(config.leadAgentId ? { leadAgentId: config.leadAgentId } : {}),
      ...(route
        ? {
            answerers: route.answerers.length,
            synthesizers: route.synthesizers.length,
            estimatedCalls: route.estimatedCalls,
            ...(route.degraded ? { degradedReason: route.degraded } : {})
          }
        : {})
    };
  }

  private get budgetMs(): number {
    return this.deps.budgetMs ?? TURN_BUDGET_MS;
  }

  list(): Conversation[] {
    return this.deps.store.listConversations();
  }

  get(conversationId: string): Conversation | null {
    return this.deps.store.getConversation(conversationId);
  }

  /**
   * 清除 CLI 来源的原生会话。
   *
   * 只在用户明确选择「新开来源会话」时调用：自动清掉会假装上一轮上下文
   * 仍然续上了。清除后下一次点名该来源会开新会话，界面如实显示。
   */
  resetSourceSessions(conversationId: string, agentId?: string): Conversation {
    const conversation = this.deps.store.getConversation(conversationId);
    if (!conversation) throw new Error('对话不存在');
    if (agentId) {
      const next = { ...(conversation.sourceSessions ?? {}) };
      delete next[agentId];
      conversation.sourceSessions = next;
    } else {
      conversation.sourceSessions = {};
    }
    conversation.updatedAt = Date.now();
    this.save(conversation);
    return conversation;
  }

  messages(conversationId: string): ConversationMessage[] {
    return this.deps.store.listMessages(conversationId);
  }

  /**
   * Delete a conversation, and the copies of it the sites are holding.
   *
   * The local row goes first and unconditionally: the user asked for it to
   * disappear, and a web page that cannot be cleaned is not a reason to keep
   * showing it. What happens to the pages afterwards is reported back, because
   * "已删除" over a ChatGPT sidebar that still lists the thread is a lie the
   * user only discovers later.
   *
   * Three states, and each site gets the same treatment regardless of which one
   * it is in — that is the point of this pass:
   *
   * - answered with an address: the thread is removed from the site's sidebar;
   * - answered with no address: it may still be in the account, so the user is
   *   told plainly instead of being told a deletion succeeded;
   * - asked but never answered: nothing was created, so nothing is reported.
   *   This used to be lumped in with the second case, and the "please delete it
   *   by hand" it produced sent people looking for a row that never existed.
   *
   * Whichever of the three, the page is then moved to a new chat. A page left
   * sitting on a deleted conversation silently continues it on the next
   * question, which is the failure that makes a delete look like it did
   * nothing.
   */
  async delete(conversationId: string): Promise<ConversationDeleteOutcome> {
    const conversation = this.deps.store.getConversation(conversationId);
    const threads = conversation?.threads ?? {};
    // `channels` 只保留「这一轮」提问条；删会话时要清的是整段对话碰过的
    // 网页线程，所以并上 threads / answered，避免早几轮的网页残留在侧栏。
    const asked = [
      ...new Set([
        ...(conversation?.channels ?? []),
        ...(conversation?.answered ?? []),
        ...Object.keys(threads)
      ])
    ];
    // Conversations written before `answered` existed only carry evidence of
    // the answers that left an address behind. That is enough: every channel
    // with a thread is one this conversation definitely talked to.
    const answered = new Set(conversation?.answered ?? Object.keys(threads));

    // A running turn would keep typing into a page whose row is being removed.
    this.cancelled.add(conversationId);
    this.release(conversationId);
    for (const agentId of asked) this.cancelOne(agentId);

    this.deps.store.deleteConversation(conversationId);
    // 会话内辩论的产物随会话一起消失，否则辩论面板会留下一场没有归属的记录。
    this.deps.deleteDebatesFor?.(conversationId);
    // 先把还开着的轮收尾，再删文件：晚到的 phase / note 会被 recorder 的
    // closed 标记挡住，不会把刚删掉的轨迹又建回来。
    this.traces.get(conversationId)?.endTurn({ status: 'cancelled', reason: '会话已删除' });
    this.traces.delete(conversationId);
    this.deps.trace?.remove(conversationId);

    const cleaned: string[] = [];
    const reset: string[] = [];
    const failed: ConversationDeleteOutcome['failed'] = [];

    await Promise.all(
      asked.map(async agentId => {
        const isPage = this.deps.isPageChannel
          ? this.deps.isPageChannel(agentId)
          : this.deps.registry.get(agentId) !== undefined;
        // 真机回归抓到的：本地模型回答完也在 `answered` 里，但没有网页地址。
        // 走原来的分支会报「网页里的那份请手动删除」，让用户去一个不存在
        // 的侧栏找记录。非网页来源没有需要清理的副本，直接跳过。
        if (!isPage) return;

        const label = this.labelOf(agentId);
        const threadUrl = threads[agentId];

        if (threadUrl) {
          const result = await this.deps.registry.deleteConversation(agentId, threadUrl);
          if (result.ok) cleaned.push(agentId);
          else failed.push({ channelId: agentId, label, detail: result.detail ?? '删除失败' });
        } else if (answered.has(agentId)) {
          // It answered, so the site almost certainly saved something, and the
          // app has no address to find it by. Saying so is the only actionable
          // thing left.
          failed.push({ channelId: agentId, label, detail: '这条会话没有记录网页地址，网页里的那份请手动删除' });
        }

        // Leaving the page on the deleted thread used to be the fallback after
        // a failed delete, and a no-op after a successful one. Both are wrong
        // for the next question, so all of them move on.
        const moved = await this.deps.registry.newConversation(agentId);
        if (moved.ok) reset.push(agentId);
      })
    );

    return { cleaned, reset, failed };
  }

  async start(input: {
    text: string;
    workspaceRoot?: string;
    permissionPreset?: string;
    executionConfig?: Partial<ConversationExecutionConfig>;
    /** V2.1：不给就是知识空间，旧调用（含全部老测试）行为完全不变。 */
    workspaceMode?: WorkspaceMode;
    /** 侧栏工作区分组。只影响归属与展示，不改变工程读取哪个目录。 */
    workspaceId?: string;
    taskKindOverride?: TaskModeOverride;
    /** 「＋ · 添加文件」挑中的文件路径；不传就是纯文字提问。 */
    attachments?: string[];
    /** 本次转交工程任务时显式选用的已导入技能。 */
    skillIds?: string[];
    /** 本轮点名来源；只影响这一轮。 */
    turnSource?: TurnSource;
    /** 本轮引用到输入框的材料。 */
    references?: ConversationReference[];
  }): Promise<Conversation> {
    const text = input.text.trim();
    if (!text) throw new Error('先写一句你想研究或完成的事情。');

    // 附件读盘放在最前面：读不出来就不建会话、不发问。建完再失败会留下一个
    // 「有提问、没回答」的空壳，用户只能自己删。
    const attachments = await this.attachmentTexts(input.attachments);
    const outgoingWithAttachments = composeQuestionWithAttachments(text, attachments);
    const references = input.references ?? [];
    const outgoing = composeQuestionWithReferences(outgoingWithAttachments, references);

    const workspaceMode = normalizeWorkspaceMode(input.workspaceMode);
    const executionConfig = normalizeExecutionConfig(input.executionConfig);
    const turnSource = input.turnSource
      ? this.deps.validateTurnSource
        ? await this.deps.validateTurnSource(input.turnSource)
        : input.turnSource
      : undefined;
    const effectiveConfig = turnSource ? applyTurnSource(executionConfig, turnSource) : executionConfig;
    // 本轮意图统一由模型判定（或用户显式选择），不再由 workspaceMode 决定是否分流。
    const automaticModelRouting = !input.taskKindOverride;
    const engineeringRule = !automaticModelRouting
      ? routeTask({
          text,
          workspaceMode,
          override: input.taskKindOverride,
          hasProject: !!input.workspaceRoot,
          attachmentCount: attachments.length
        })
      : undefined;
    // 旧知识会话也接受本轮显式「分析 / 只做计划 / 实施」：统一流程不靠空间
    // 字段决定这一问能不能转分析或实施，用户明确选择优先。
    const overrideRule = !engineeringRule && input.taskKindOverride
      ? routeTask({
          text,
          workspaceMode,
          override: input.taskKindOverride,
          hasProject: !!input.workspaceRoot,
          attachmentCount: attachments.length
        })
      : undefined;
    const intent: Intent = engineeringRule
      ? this.engineeringIntentFor(engineeringRule, text)
      : classifyIntent(text);
    // 自动模型分流完成后再填写交付类型。
    const workItem = automaticModelRouting ? undefined : resolveWorkItem({
      text,
      workspaceMode,
      ...(input.taskKindOverride ? { override: input.taskKindOverride } : {}),
      hasProject: !!input.workspaceRoot,
      attachmentCount: attachments.length
    });
    // 先建会话再问模型判定：云端判定可到 15 秒，建晚了界面只能空等，还误写成「没有推理」。
    const now = Date.now();
    const conversation: Conversation = {
      conversationId: randomUUID(),
      title: text.slice(0, TITLE_CHARS),
      intent: intent.kind,
      intentReason: intent.reason,
      ...(workItem ? { deliverable: workItem.deliverable } : {}),
      // 第5项：提交时先记分析声明（sources 为空，回答还没发生）；收口时再回填真实来源。
      ...(workItem?.analysis ? { analysis: workItem.analysis } : {}),
      status: 'thinking',
      channels: [],
      createdAt: now,
      updatedAt: now,
      executionConfig,
      // 用户点名的那个地址：追问时不会再给一遍，而「这条会话读的是哪一页」
      // 必须能回答，所以随会话存下来。
      ...(intent.kind === 'extract' && intent.url ? { extractUrl: intent.url } : {}),
      // 工作区归属对两个空间都成立：知识会话也挂在工作区下，只是不读目录。
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(workspaceMode === 'engineering'
        ? { workspaceMode, workspaceRoot: input.workspaceRoot, permissionPreset: input.permissionPreset }
        : {})
    };

    // V2.1 Model Router：先按意图占位；工程判定回来后再按 taskKind 重算。
    if (!automaticModelRouting) this.applyModelRoute(conversation, toRouteTaskKind(intent.kind));

    const trace = this.traceFor(conversation.conversationId);
    trace?.beginTurn({
      inputPreview: text,
      reason: intent.reason,
      meta: this.traceMetaFor(conversation)
    });

    this.rememberAttachments(conversation, attachments);
    this.save(conversation);
    this.deps.emit({ type: 'conversation.created', at: now, conversation });
    this.addMessage(conversation, {
      role: 'user',
      text,
      ...(turnSource ? { turnSource } : {}),
      ...(references.length > 0 ? { references } : {})
    });
    // 附件正文不写进提问气泡（那是一屏文件），但「这一问带了哪些文件」必须
    // 看得见——否则用户以为附件没送到，或者以为模型读过一份它其实没读到的文件。
    if (attachments.length > 0) {
      this.addMessage(conversation, { role: 'system', text: describeAttachments(attachments) });
    }

    const routingChannelId = '__routing__';
    let routing: TaskRouting | undefined;
    const explicitRule = input.taskKindOverride ? (engineeringRule ?? overrideRule) : undefined;
    if (explicitRule) {
      routing = explicitRule;
      conversation.routing = routing;
      conversation.updatedAt = Date.now();
      this.applyModelRoute(conversation, toRouteTaskKind(routing.taskKind));
      this.save(conversation);
      trace?.event({
        stage: 'route',
        group: 'prepare',
        status: 'ok',
        reason: routing.reason,
        meta: { code: routing.taskKind }
      });
    } else {
      const directRule = engineeringRule;
      if (directRule?.taskKind === 'answer') {
        routing = directRule;
        conversation.routing = routing;
        conversation.updatedAt = Date.now();
        this.applyModelRoute(conversation, toRouteTaskKind(routing.taskKind));
        this.save(conversation);
        trace?.event({
          stage: 'route',
          group: 'prepare',
          status: 'ok',
          reason: routing.reason,
          meta: { code: routing.taskKind, readsProject: false }
        });
      } else {
        const routingTarget =
          executionConfig.leadAgentId
          ?? executionConfig.selectedCloudModels?.[0]
          ?? executionConfig.selectedCliAgents?.[0]
          ?? (executionConfig.executionMode === 'local' ? '本地模型' : '已选云端模型');
        // 只留「工程判定」卡本身：卡的 reasoning 已经写明准备询问谁，
        // 再叠一条系统提示只会把同一次判定说两遍。
        // 先挂卡再 await：即使模型还在握手，界面也立刻有「工程判定」可读。
        this.deps.emit({
          type: 'answer.delta',
          at: Date.now(),
          conversationId: conversation.conversationId,
          channelId: routingChannelId,
          text: '',
          reasoning: `准备询问 ${routingTarget}…`,
          reset: true
        });
        let routingText = '';
        let routingReasoning = '';
        try {
          routing = await this.engineeringRouting({
            text,
            attachments,
            override: undefined,
            hasProject: !!input.workspaceRoot,
            ...(directRule ? { rule: directRule } : {}),
            executionMode: effectiveConfig.executionMode,
            ...(effectiveConfig.leadAgentId ? { leadAgentId: effectiveConfig.leadAgentId } : {}),
            ...(effectiveConfig.selectedCloudModels
              ? { selectedCloudModels: effectiveConfig.selectedCloudModels }
              : {}),
            selectedCliAgents: effectiveConfig.selectedCliAgents,
            selectedLocalModels: effectiveConfig.selectedLocalModels,
            onDelta: chunk => {
              if (chunk.reset) {
                routingText = chunk.text ?? '';
                routingReasoning = chunk.reasoning ?? '';
              } else {
                if (chunk.text) routingText += chunk.text;
                if (chunk.reasoning) routingReasoning += chunk.reasoning;
              }
              this.deps.emit({
                type: 'answer.delta',
                at: Date.now(),
                conversationId: conversation.conversationId,
                channelId: routingChannelId,
                text: routingText,
                reasoning: routingReasoning,
                reset: true
              });
            }
          });
        } catch (error) {
          this.deps.emit({
            type: 'answer.delta', at: Date.now(), conversationId: conversation.conversationId,
            channelId: routingChannelId, text: '', reset: true, done: true
          });
          this.fail(conversation, error);
          return conversation;
        }
        this.applyEngineeringRouting(conversation, routing, text);
        conversation.updatedAt = Date.now();
        this.applyModelRoute(conversation, toRouteTaskKind(routing.taskKind));
        // 判定思考必须落盘：仅靠 answer.delta 会在 IPC 返回时被清空，界面又变回空等。
        this.addMessage(conversation, {
          role: 'channel',
          channelId: routingChannelId,
          text: [
            `判定：${routingLabel(routing)}（${routing.reason}）。`,
            routingText.trim() ? `模型输出：\n${routingText.trim()}` : ''
          ].filter(Boolean).join('\n\n'),
          ...(routingReasoning.trim() ? { reasoning: routingReasoning.trim() } : {})
        });
        this.save(conversation);
        this.deps.emit({ type: 'conversation.updated', at: Date.now(), conversation });
        this.deps.emit({
          type: 'answer.delta',
          at: Date.now(),
          conversationId: conversation.conversationId,
          channelId: routingChannelId,
          text: routingText,
          reasoning: routingReasoning,
          reset: true,
          done: true
        });
        trace?.event({
          stage: 'route',
          group: 'prepare',
          status: 'ok',
          reason: routing.reason,
          meta: { code: routing.taskKind, ...(routing.readsProject === undefined ? {} : { readsProject: routing.readsProject }) }
        });
      }
    }
    if (conversation.modelRoute) {
      trace?.event({
        stage: 'route',
        group: 'prepare',
        status: conversation.modelRoute.degraded ? 'skipped' : 'ok',
        reason: conversation.modelRoute.degraded,
        meta: {
          answerers: conversation.modelRoute.answerers.length,
          synthesizers: conversation.modelRoute.synthesizers.length,
          estimatedCalls: conversation.modelRoute.estimatedCalls,
          ...(conversation.modelRoute.degraded
            ? { degradedReason: conversation.modelRoute.degraded }
            : {})
        }
      });
    }

    const handoff = async (label: string): Promise<Conversation> => {
      try {
        const expertise = this.deps.expertiseFor?.({ workspaceMode, question: text })?.system ?? [];
        // 先落「已转交」再做 shadow plan / 建任务：否则 buildShadowPlan 那几十秒
        // 界面只剩一句空的「思考中」，用户以为卡住且看不到任何内容。
        conversation.status = 'answered';
        conversation.updatedAt = Date.now();
        this.recordTurnDecision(conversation, { text, routing, intent });
        this.addMessage(conversation, {
          role: 'system',
          text: '已判定为工程任务，正在生成执行计划；计划生成后会停下来等你确认，确认前不会改动任何文件。'
        });
        this.save(conversation);

        let collaborationPlan: string | undefined;
        if (workspaceMode === 'engineering' && !isSingleModelProfile(executionConfig.collaborationProfile)) {
          try {
            const pool = this.deps.poolFor?.(effectiveConfig, this.deps.registry, conversation, turnSource) ?? this.deps.registry;
            const plan = await buildShadowPlan({
              conversationId: conversation.conversationId,
              workspace: 'engineering',
              question: text,
              pool
            });
            const tasks = plan.tasks.map((task, index) =>
              `${String(index + 1)}. [${task.kind}] ${task.envelope.question}${task.envelope.acceptance.length ? `（验收：${task.envelope.acceptance.join('；')}）` : ''}`
            );
            if (tasks.length > 0) {
              collaborationPlan = `行为：${plan.behavior ?? 'independent'}；理由：${plan.reason}\n${tasks.join('\n')}`;
            }
          } catch { /* 协作规划是建议，失败不阻塞工程入口 */ }
        }
        const task = await this.deps.submitWorkspace({
          prompt: outgoing,
          permissionPreset: input.permissionPreset ?? 'workspace-write',
          workspaceRoot: input.workspaceRoot,
          expertise,
          ...(input.skillIds && input.skillIds.length > 0 ? { skillIds: input.skillIds } : {}),
          ...(collaborationPlan ? { collaborationPlan } : {}),
          executionMode: effectiveConfig.executionMode,
          executionConfig: effectiveConfig,
          ...(effectiveConfig.leadAgentId ? { plannerAgentId: effectiveConfig.leadAgentId } : {}),
          ...(effectiveConfig.selectedCloudModels
            ? { selectedCloudModels: effectiveConfig.selectedCloudModels }
            : {}),
          // 方案评审辩论跟着这条会话的辩论开关走：用户关掉时不能因为「进入执行
          // 链路」就自己开一场，那正是「不得无声扩大模型调用」要防的事。
          planDebate: isSingleModelProfile(executionConfig.collaborationProfile)
            ? 'off'
            : normalizeExecutionConfig(conversation.executionConfig).debateMode ?? 'auto'
        });
        conversation.taskId = task.taskId;
        this.updateLastTurnDecision(conversation, { taskId: task.taskId });
        conversation.status = 'answered';
        conversation.updatedAt = Date.now();
        this.save(conversation);
        this.addMessage(conversation, {
          role: 'system',
          text: `${label}；已进入工程规划（任务 ${task.taskId.slice(0, 8)}）${expertise.length > 0 ? `，已加载 ${String(expertise.length)} 项技能` : ''}。当前还没有执行计划；计划生成后会停下来等你确认，确认前不会改动任何文件。`
        });
        trace?.event({
          stage: 'execute',
          group: 'execute',
          status: 'ok',
          reason: label,
          refs: [{ kind: 'message', id: task.taskId, label: '工程任务' }],
          meta: { code: 'handoff' }
        });
      } catch (error) {
        this.fail(conversation, error);
      }
      trace?.endTurn({
        status: conversation.status === 'answered' ? 'ok' : 'failed',
        reason: label,
        ...(conversation.error
          ? { error: { code: 'unknown', detail: conversation.error } }
          : {})
      });
      return this.deps.store.getConversation(conversation.conversationId)!;
    };

    // The one branch that leaves this file. Everything about it — approval,
    // grants, the runtime — is the executor's business, and the conversation
    // just records that it happened.
    // 没有分流结果时，工作区操作仍可转交；有分流结果时一律按分流结论走，
    // 不再因为「来自知识空间」而提前转交。
    if (intent.kind === 'workspace' && !routing) {
      return handoff('这是一次工作区操作');
    }

    if (routing) {
      if (routing.needsProject) {
        return this.awaitUser(conversation, '工程工作空间还没有选择项目目录。先点输入框上的「选择项目」，再重新问一次。');
      }
      if (routing.taskKind === 'clarify') {
        return this.awaitUser(
          conversation,
          `这次没有直接执行：${routing.reason}。可以在输入框上明确选「本次按分析」或「本次按实施」再发一次。`
        );
      }
      if (routing.taskKind === 'engineering_execution') {
        return handoff(`意图：${routingLabel(routing)}（${routing.reason}）`);
      }

      // 工程分析：先真实读工程，然后把回答交给能拿到证据的成员——
      // 工程空间的第一手回答由本地/云端模型直接读证据给出（2026-11-08 用户
      // 裁决：工程模式不优先问网页）；网页读不到本机文件，只在没有可用模型
      // 时兜底。证据只进模型的那条问题，不改变用户的提问原话。
      //
      // 但**只在需要时读**（2026-11-09 用户裁决）：只附了一份文件问它有多少行，
      // 没必要把整个工程目录翻一遍。
      const read = needsProjectEvidence({
        text,
        attachmentCount: attachments.length,
        modelReadsProject: routing.readsProject
      });
      // 要读工程却没有绑定项目：先请用户选，不去扫一个不存在的目录。
      if (read.read && !input.workspaceRoot) {
        return this.awaitUser(conversation, '这次需要读取工程目录，但会话还没有绑定项目。请先点输入框上的「选择项目」，再重新提问。');
      }
      if (!read.read) {
        // 旧证据必须清掉：材料里写着「本轮真实读取」，拿上一轮的文件冒充这一轮
        // 是最坏的谎。这一问的附件正文仍会作为材料进执行阶段。
        conversation.engineeringEvidence = [];
        conversation.engineeringAnalysis = undefined;
        conversation.engineeringFileStats = [];
        conversation.updatedAt = Date.now();
        this.save(conversation);
        // 决定本身已经进轨迹事件行；对话里不再每轮贴一句「没有读取工程目录」。
        trace?.event({
          stage: 'route',
          group: 'prepare',
          status: 'skipped',
          reason: read.reason,
          meta: { code: 'no-project-read', readsProject: false }
        });
      } else {
        const scanStep = trace?.beginStep({
          stage: 'tool',
          group: 'prepare',
          actorId: 'system',
          actorLabel: '工程扫描',
          sourceType: 'system',
          reason: 'project.scan',
          inputPreview: text
        });
        try {
          const scan = await mainCapabilities.execute<ProjectScan>(
            'project.scan',
            { root: input.workspaceRoot!, question: text },
            {}
          );
          conversation.engineeringEvidence = scan.evidence;
          conversation.engineeringAnalysis = scan.analysis;
          conversation.engineeringFileStats = scan.fileStats ?? [];
          conversation.updatedAt = Date.now();
          this.save(conversation);
          // 证据卡本身由 engineeringEvidence 渲染；不再在对话里贴一段扫描摘要。
          trace?.endStep(scanStep, {
            status: 'ok',
            outputPreview: scan.summary,
            ...(scan.warnings.length > 0 ? { reason: scan.warnings.join('；') } : {}),
            refs: scan.evidence.map(item => ({
              kind: 'file',
              id: item.path,
              line: item.line,
              sha256: item.sha256
            })),
            meta: { evidence: scan.evidence.length, outputChars: scan.summary.length }
          });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          trace?.endStep(scanStep, {
            status: 'failed',
            error: { code: 'unknown', detail }
          });
          return this.awaitUser(conversation, `没能读取工程目录（${detail}）。没有真实证据时不会让模型猜架构，请重新选择项目。`);
        }
      }
    }

    this.recordTurnDecision(conversation, { text, routing, intent });
    this.save(conversation);
    // Returned immediately: a web answer can take a minute, and an IPC call
    // that blocks for a minute is indistinguishable from a hung app. Progress
    // arrives as events.
    void this.run(conversation, outgoing, {
      followup: false,
      ...(turnSource ? { turnSource } : {}),
      ...(input.skillIds && input.skillIds.length > 0 ? { skillIds: input.skillIds } : {}),
      // 只有工程空间需要把附件从「问题」挪到「材料」：那里执行阶段的汇总按
      // 工程证据的口径读材料，附件留在问题里就会被判成用户附注。知识空间的
      // 第一手直接把附件随问题发出去，不重复塞第二份。
      ...(workspaceMode === 'engineering' || input.taskKindOverride === 'plan'
        ? { plainQuestion: text, attachmentMaterial: buildAttachmentMaterial(attachments) }
        : {})
    }).catch(error =>
      this.fail(conversation, error)
    );
    return conversation;
  }

  /**
   * 记录一轮用户提问的判定。
   *
   * 只记应用实际拿到的路由/意图事实：知识/通用没有模型分流时 source 为 rule，
   * 工程自动分流为 model，用户显式选择为 user_selected。模型后填计划/任务时由
   * updateLastTurnDecision 补，不另起一条。
   */
  private recordTurnDecision(
    conversation: Conversation,
    input: { text: string; routing?: TaskRouting; intent?: Intent; skillIds?: string[] }
  ): void {
    const routing = input.routing;
    const intent = input.intent;
    const decision: ConversationTurnDecision = {
      at: Date.now(),
      userText: input.text.slice(0, 2000),
      workspaceMode: conversation.workspaceMode ?? 'knowledge',
      taskKind: routing?.taskKind ?? intent?.kind ?? 'answer',
      source: routing?.source ?? 'rule',
      reason: routing?.reason ?? intent?.reason ?? '',
      ...(routing?.readsProject === undefined ? {} : { readsProject: routing.readsProject })
    };
    conversation.turnDecisions = [...(conversation.turnDecisions ?? []), decision].slice(-30);
  }

  /** 把这一轮产出的计划版本/任务 id 补到最后一条决定上。 */
  private updateLastTurnDecision(
    conversation: Conversation,
    patch: Partial<Pick<ConversationTurnDecision, 'planId' | 'planVersion' | 'taskId'>>
  ): void {
    const list = conversation.turnDecisions;
    if (!list || list.length === 0) return;
    const last = { ...list[list.length - 1], ...patch };
    conversation.turnDecisions = [...list.slice(0, -1), last];
  }

  private applyEngineeringRouting(conversation: Conversation, routing: TaskRouting, text: string): void {
    conversation.routing = routing;
    const intent = this.engineeringIntentFor(routing, text);
    conversation.intent = intent.kind;
    conversation.intentReason = intent.reason;
    conversation.deliverable = routing.taskKind === 'plan' ? 'plan'
      : routing.taskKind === 'engineering_execution' || routing.stages?.includes('execution') ? 'implementation'
      : 'answer';
    const needsAnalysis = routing.taskKind === 'engineering_analysis' || routing.taskKind === 'clarify' ||
      intent.kind === 'compare' || intent.kind === 'extract' ||
      (routing.taskKind === 'answer' && intent.kind === 'research');
    conversation.analysis = needsAnalysis
      ? { needed: true, sources: [], recommendation: routing.taskKind === 'clarify' ? 'need_clarification' : 'answer_only' }
      : undefined;
    if (intent.kind === 'extract') {
      if (conversation.extractUrl !== intent.url) conversation.pageEvidence = undefined;
      conversation.extractUrl = intent.url;
    } else {
      conversation.extractUrl = undefined;
      conversation.pageEvidence = undefined;
    }
  }

  /** 显式档位由用户决定。自动分流在模型档必须取得模型判定。 */
  private async engineeringRouting(input: {
    text: string;
    attachments: readonly AttachmentText[];
    override?: TaskModeOverride;
    hasProject: boolean;
    rule?: TaskRouting;
    executionMode: ExecutionMode;
    leadAgentId?: string;
    selectedCloudModels?: string[];
    selectedCliAgents?: string[];
    selectedLocalModels?: string[];
    onDelta?: (chunk: { text?: string; reasoning?: string; reset?: boolean }) => void;
    /** 会话当前的计划与历史；用于模型判断「确认 v几」还是新请求。 */
    plan?: ConversationPlanArtifact | null;
    planHistory?: readonly ConversationPlanArtifact[];
    /** 同一会话的前几轮（已截断）；用于理解「+4」这类追问。 */
    conversationContext?: readonly string[];
  }): Promise<TaskRouting> {
    if (input.override || input.executionMode === 'web') {
      return input.rule ?? routeTask({
        text: input.text,
        workspaceMode: 'engineering',
        override: input.override,
        hasProject: input.hasProject,
        attachmentCount: input.attachments.length
      });
    }

    let verdict: RoutingVerdict | null | undefined;
    const plans = this.routingPlanContext(input.plan, input.planHistory);
    try {
      verdict = await this.deps.routeWithModel?.({
        text: input.text,
        attachmentNames: input.attachments.map(item => item.name),
        attachmentExcerpts: input.attachments.map(item => ({ name: item.name, text: item.text })),
        hasProject: input.hasProject,
        executionMode: input.executionMode,
        ...(input.leadAgentId ? { leadAgentId: input.leadAgentId } : {}),
        ...(input.selectedCloudModels ? { selectedCloudModels: input.selectedCloudModels } : {}),
        ...(input.selectedCliAgents ? { selectedCliAgents: input.selectedCliAgents } : {}),
        ...(input.selectedLocalModels ? { selectedLocalModels: input.selectedLocalModels } : {}),
        ...(input.onDelta ? { onDelta: input.onDelta } : {}),
        ...(plans ? { plans } : {}),
        ...(input.conversationContext && input.conversationContext.length > 0
          ? { conversationContext: input.conversationContext }
          : {})
      });
    } catch (error) {
      throw new Error(`工程判定失败，本轮已中断：${error instanceof Error ? error.message : String(error)}`);
    }
    if (!verdict || (verdict.kind === 'analysis' && typeof verdict.readsProject !== 'boolean')) {
      throw new Error('工程判定失败，本轮已中断：所选模型未返回有效判定');
    }

    const needsProject = !input.hasProject &&
      (verdict.kind === 'execution' || (verdict.kind === 'analysis' && verdict.readsProject === true));
    const routed = applyRoutingVerdict({
      workspaceMode: 'engineering',
      taskKind: 'answer',
      source: 'model',
      reason: verdict.reason,
      needsProject
    }, verdict);
    if (routed.taskKind === 'engineering_analysis' && routed.readsProject === false) {
      return { ...routed, taskKind: 'answer' };
    }
    return this.validatePlanRouting(routed, verdict, input);
  }

  /** 会话计划 → 判定上下文；只报版本、状态与目标，不把整份步骤塞进分类调用。 */
  private routingPlanContext(
    plan: ConversationPlanArtifact | null | undefined,
    history: readonly ConversationPlanArtifact[] | undefined
  ): RoutingPlanContext | undefined {
    const current = plan?.status === 'ready'
      ? { planId: plan.planId, version: plan.version, status: plan.status, goal: plan.goal }
      : undefined;
    const past = (history ?? [])
      .filter(item => item.status === 'ready' || item.status === 'superseded')
      .slice(-5)
      .map(item => ({ version: item.version, status: item.status, goal: item.goal }));
    if (!current && past.length === 0) return undefined;
    return {
      ...(current ? { current } : {}),
      ...(past.length > 0 ? { history: past } : {})
    };
  }

  /**
   * 应用核对模型给的计划引用。
   *
   * 模型只说「用户确认了某一版」；哪一份才是可执行的、版本是否还存在，
   * 由应用按会话里的真实计划核对。核对不过就收敛成 clarify，不建任务。
   */
  private validatePlanRouting(
    routed: TaskRouting,
    verdict: RoutingVerdict,
    input: { text: string; plan?: ConversationPlanArtifact | null; planHistory?: readonly ConversationPlanArtifact[] }
  ): TaskRouting {
    if (routed.taskKind !== 'engineering_execution') return routed;
    const current = input.plan?.status === 'ready' ? input.plan : null;
    const history = input.planHistory ?? [];
    let planRef: { planId: string; version: number } | undefined;
    let issue: string | undefined;
    if (verdict.planIntent === 'confirm') {
      if (!current) {
        issue = '当前会话没有可执行的计划；请先生成计划，或明确说明这是新的实施请求。';
      } else if (verdict.planVersion === null) {
        planRef = { planId: current.planId, version: current.version };
      } else if (verdict.planVersion === current.version) {
        planRef = { planId: current.planId, version: current.version };
      } else {
        const old = history.find(item => item.version === verdict.planVersion);
        issue = old
          ? `计划 v${String(verdict.planVersion)} 已被 v${String(current.version)} 替换，不能执行旧版本；请确认当前版本或重新生成计划。`
          : `没有找到计划 v${String(verdict.planVersion)}；当前可执行的是 v${String(current.version)}。`;
      }
    } else if (verdict.planIntent === 'discuss') {
      issue = '这句话是在讨论或修订计划，不是确认执行；请明确说“按第 X 版开始做”，或另起实施请求。';
    } else if (verdict.planIntent === null || verdict.planIntent === 'none') {
      if (current && this.looksLikePlanConfirmation(input.text)) {
        issue = `这句话可能在确认会话计划 v${String(current.version)}，但没有明确版本；请确认要执行的版本，或说明这是新的实施请求。`;
      }
    }
    if (issue) {
      return {
        ...routed,
        taskKind: 'clarify',
        engineeringKind: 'clarify',
        needsClarification: true,
        reason: `模型判定：${issue}`,
        planIssue: issue
      };
    }
    if (planRef) {
      return { ...routed, planRef, planIntent: 'confirm', planVersion: planRef.version };
    }
    return routed;
  }

  /**
   * 只在模型没给 plan_intent 时用于「是否要问清楚」的兜底。
   *
   * 它不是分流判据：分流仍只看模型；这里只防止「按第二版开始做」这类
   * 明显指向计划的句子被当成无计划的新请求直接执行。
   */
  private looksLikePlanConfirmation(text: string): boolean {
    return /(第\s*[一二三四五六七八九十\d]+\s*版|按.{0,8}计划|就按这个|按这个做|开始实施|执行.{0,6}计划)/.test(text);
  }

  /**
   * 问一个本地/云端成员，并允许它**自己读一次文件**。
   *
   * 2026-11-09 用户裁决：「读取文件，模型不是应该调用本地能力，没看到调用本地
   * 能力，输出也是糟糕的。」原来第一手只是一次 `generate()`：程序把证据切成 8
   * 个片段，模型没有读整份文件的能力，问「这个文件有多少行」只能答无法确定。
   *
   * 现在：模型照常回答；如果它回的是一行读文件请求（`parseToolRequest` 认得出），
   * 宿主调 `project.read` 真去读（只读、范围限工程目录与这一问的附件），把结果
   * 递回去继续问。不设固定轮数：
   *
   * - 认不出请求 → 就是普通回答，一点额外开销都没有；
   * - 读失败 → 把原因当结果递回去，让模型改口或如实说读不到；
   * - 模型一直请求 → 继续读，直到它不再请求、本轮取消或搜索预算（时间/token/证据量）耗尽。
   */
  private async askWithReadTool(
    target: { agentId: string; label: string },
    input: {
      pool: SubAgentPool;
      question: string;
      system: string[];
      scope: { root: string; extraFiles: readonly string[] };
      sink: ResearchSink;
      conversation: Conversation;
      trace?: TraceRecorder;
      /** 真的调了本机能力时要让用户在对话里看到；普通流水账仍只进轨迹。 */
      announce?: (text: string) => void;
      /** 同一用户问题共享的预算/证据上下文。 */
      search?: AgenticSearchContext;
      /** 记忆作用域；多轮读文件共用同一份，不重复召回。 */
      memory?: MemoryTaskScope;
    }
  ): Promise<SubAgentAnswer> {
    const ask = (question: string): Promise<SubAgentAnswer> =>
      this.askGuarded(input.pool, target.agentId, {
        question,
        stage: 'initial',
        // 证据可能有几万字，本地模型逐段读完再写；读文件那一轮同理。
        timeoutMs: 180_000,
        // 只对本地/云端 API 生效；网页成员不走这里。
        // 证据纪律在前，专家/技能在后，且只追加 system，不动 question。
        system: input.system,
        ...(input.memory ? { memory: input.memory } : {})
      }, input.conversation);

    const fallbackAnswer = (text: string): SubAgentAnswer => ({
      agentId: target.agentId,
      text,
      receivedAt: Date.now(),
      stage: 'initial',
      usage: null,
      attribution: { requestId: 'agentic-search', note: 'deterministic final report' }
    });
    const finalizeSearch = (reason: SearchTerminationReason, warnings: string[] = []): SubAgentAnswer => {
      if (!input.search) return fallbackAnswer(`${reason}：没有可用的搜索上下文`);
      input.search.terminationReason = reason;
      if (input.search.state !== 'FINALIZING' && input.search.state !== 'COMPLETED' &&
          input.search.state !== 'FAILED' && input.search.state !== 'CANCELLED') {
        transitionSearchState(input.search, 'FINALIZING', reason);
      }
      const report = deterministicFinalReport({
        context: input.search,
        terminationReason: reason,
        warnings,
        unresolvedQuestions: [input.question]
      });
      const finalState = report.status === 'CANCELLED'
        ? 'CANCELLED'
        : report.status === 'FAILED' ? 'FAILED' : 'COMPLETED';
      if (input.search.state === 'FINALIZING') transitionSearchState(input.search, finalState, reason);
      else input.search.state = finalState;
      input.search.finalReport = report;
      input.trace?.note(`Agentic Search 收束：${reason}`);
      return fallbackAnswer(formatSearchReport(report));
    };

    const askSafe = async (prompt: string): Promise<SubAgentAnswer> => {
      try {
        return await ask(prompt);
      } catch (error) {
        // 没有任何有效证据时保留旧的“成员失败 → 网页兜底”行为；
        // 已有证据时才用确定性报告收束，避免把整轮回答变成空失败。
        if (!input.search || input.search.evidenceRefs.length === 0) throw error;
        const detail = error instanceof Error ? error.message : String(error);
        return finalizeSearch('PROVIDER_ERROR', [detail]);
      }
    };

    if (input.search && !input.search.manager.canStartRound(input.question.length, 0)) {
      return finalizeSearch('BUDGET_EXHAUSTED');
    }
    if (input.search?.state === 'PLANNING') transitionSearchState(input.search, 'SEARCHING');
    input.search?.manager.startRound();
    let answer = await askSafe(input.question);
    input.search?.manager.recordModelUsage(answer.usage, input.question.length, answer.text.length);
    if (input.search?.state === 'SEARCHING') transitionSearchState(input.search, 'OBSERVING');
    let toolHistory = '';
    // 不设固定读文件轮数：只要模型还在请求就继续，搜索预算/取消负责收口。
    for (let round = 0; ; round += 1) {
      if (input.sink.cancelled()) return finalizeSearch('CANCELLED');
      if (input.search?.manager.exhausted()) return finalizeSearch('BUDGET_EXHAUSTED');
      const request = parseToolRequest(answer.text);
      if (!request) break;
      if (request.invalidArgs) {
        return finalizeSearch('TOOL_ERROR', [`${request.tool} 的 args 不是对象`]);
      }
      const validated = validateToolArgs(request.tool, request.args);
      if (!validated.ok) {
        return finalizeSearch('TOOL_ERROR', [validated.message]);
      }
      if (input.search && !input.search.manager.canUseTool()) {
        return finalizeSearch('BUDGET_EXHAUSTED');
      }
      input.sink.phase(target.agentId, 'asking', `读文件：${request.tool}`);
      input.search?.manager.useTool();
      const started = Date.now();
      const toolCallId = input.search
        ? nextToolCallId(input.search, target.agentId)
        : `tc_local_${String(round)}_${request.tool}`;
      const toolStep = input.trace?.beginStep({
        stage: 'tool',
        group: 'first',
        actorId: target.agentId,
        actorLabel: target.label,
        sourceType: this.traceSourceOf(target.agentId),
        reason: `读文件：${request.tool}`,
        inputPreview: JSON.stringify(request.args),
        meta: {
          ...(input.search ? { searchId: input.search.searchId } : {}),
          callId: toolCallId,
          toolName: request.tool,
          round,
          ...(input.search?.generation !== undefined ? { generation: input.search.generation } : {})
        }
      });
      let result: { ok: boolean; text: string; summary: string };
      try {
        result = await mainCapabilities.execute<{
          ok: boolean;
          text: string;
          summary: string;
        }>(
          'project.read',
          {
            tool: request.tool,
            toolArgs: validated.args,
            root: input.scope.root,
            extraFiles: input.scope.extraFiles
          },
          {}
        );
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const failed: SearchToolResult = {
          callId: toolCallId,
          toolName: request.tool,
          argsSummary: JSON.stringify(request.args).slice(0, 300),
          status: 'failed',
          error: { code: errorCodeOf(detail), message: detail },
          evidenceRefs: [],
          warnings: [],
          truncated: false,
          durationMs: Date.now() - started
        };
        input.search?.toolResults.push(failed);
        input.trace?.endStep(toolStep, {
          status: 'failed',
          error: { code: errorCodeOf(detail), detail }
        });
        if (!input.search) throw error;
        const prior = toolHistory;
        toolHistory = `${toolHistory}\n\n【工具失败】${detail}`.slice(-12_000);
        if (!input.search.manager.canStartRound(input.question.length + toolHistory.length, 0)) {
          return finalizeSearch('TOOL_ERROR', [detail]);
        }
        input.search.manager.startRound();
        answer = await askSafe(buildToolFollowupQuestion(input.question, `工具失败：${request.tool}`, detail, prior));
        input.search.manager.recordModelUsage(answer.usage, input.question.length + toolHistory.length, answer.text.length);
        continue;
      }
      input.trace?.endStep(toolStep, {
        status: result.ok ? 'ok' : 'failed',
        outputPreview: result.summary,
        meta: { outputChars: result.text.length }
      });
      input.trace?.note(`${target.label} 调用了本机能力：${result.summary}`);
      input.announce?.(`${target.label} 调用了本机能力：${result.summary}`);
      const path = typeof validated.args.path === 'string' ? validated.args.path : '';
      const line = typeof validated.args.offset === 'number' ? validated.args.offset : undefined;
      const evidence: SearchEvidenceRef | null = result.ok && path
        ? {
            path,
            ...(line !== undefined ? { line } : {}),
            ...(result.text ? { contentHash: createHash('sha256').update(result.text).digest('hex').slice(0, 16), excerpt: result.text.slice(0, 500) } : {}),
            toolCallId,
            ...(input.search?.generation !== undefined ? { generation: input.search.generation } : {}),
            source: request.tool === 'fs.search' ? 'file_search' : 'file_read',
            verificationStatus: 'verified'
          }
        : null;
      const toolResult: SearchToolResult = {
        callId: toolCallId,
        toolName: request.tool,
        argsSummary: JSON.stringify(request.args).slice(0, 300),
        status: result.ok ? 'success' : 'failed',
        data: result.text,
        evidenceRefs: evidence ? [evidence] : [],
        warnings: [],
        truncated: result.text.includes('截断'),
        durationMs: Date.now() - started
      };
      input.search?.toolResults.push(toolResult);
      if (evidence) {
        input.search?.evidenceRefs.push(evidence);
        input.search?.manager.addEvidence(result.text.length);
      } else if (!result.ok && input.search && input.search.evidenceRefs.length === 0) {
        return finalizeSearch('TOOL_ERROR', [result.text]);
      }
      const prior = toolHistory;
      toolHistory = `${toolHistory}\n\n【${result.summary}】\n${result.text}`.slice(-12_000);
      if (input.search?.manager.exhausted()) return finalizeSearch('BUDGET_EXHAUSTED');
      if (input.search && !input.search.manager.canStartRound(input.question.length + toolHistory.length, 0)) {
        return finalizeSearch('BUDGET_EXHAUSTED');
      }
      if (input.search?.state === 'OBSERVING') transitionSearchState(input.search, 'SEARCHING');
      input.search?.manager.startRound();
      answer = await askSafe(buildToolFollowupQuestion(input.question, result.summary, result.text, prior));
      input.search?.manager.recordModelUsage(answer.usage, input.question.length + toolHistory.length, answer.text.length);
      if (input.search?.state === 'SEARCHING') transitionSearchState(input.search, 'OBSERVING');
    }
    if (input.sink.cancelled()) return finalizeSearch('CANCELLED');
    if (input.search?.manager.exhausted()) return finalizeSearch('BUDGET_EXHAUSTED');
    if (input.search && parseToolRequest(answer.text)) return finalizeSearch('INSUFFICIENT_EVIDENCE');
    return answer;
  }

  /**
   * 把会话里已经落盘的工程证据拼成主导人材料。
   *
   * 刻意不在这里重扫目录：证据是提问那一刻读到的版本，带 sha256；到执行
   * 阶段再读一次，文件可能已经变了，汇总里就会混进两个版本的行号。
   */
  /**
   * 本轮是不是工程性质的回合：看分流结果与真实证据，不看历史空间字段。
   * 空间字段只用于旧会话展示与数据归属。
   */
  private isEngineeringTurn(conversation: Conversation): boolean {
    const kind = conversation.routing?.taskKind;
    return conversation.workspaceMode === 'engineering'
      || kind === 'engineering_analysis'
      || kind === 'engineering_execution'
      || Boolean(conversation.engineeringEvidence?.length)
      || Boolean(conversation.engineeringAnalysis);
  }

  private engineeringMaterialFor(conversation: Conversation): string | null {
    const evidence = conversation.engineeringEvidence;
    if (!evidence || evidence.length === 0) return null;
    return engineeringMaterial({
      root: conversation.workspaceRoot ?? '',
      summary: `本轮真实读取 ${evidence.length} 个文件片段：${evidence.map(item => `${item.path}:${item.line}`).join('、')}`,
      // 结构关系必须一起递过去，否则 Phase E 的符号索引/调用点算完就丢了：
      // 真机第一轮就踩到了——材料里只有文件片段，主导人只能看到零散几行。
      ...(conversation.engineeringAnalysis ? { analysis: conversation.engineeringAnalysis } : {}),
      // 行数/字节也必须带过去：材料是这里现拼的，扫描结果里的统计不落盘就会
      // 在汇总阶段消失——真机 2026-11-09 因此「第一手答 213 行、汇总写无法确定」。
      ...(conversation.engineeringFileStats ? { fileStats: conversation.engineeringFileStats } : {}),
      evidence,
      filesScanned: evidence.length,
      truncated: false,
      warnings: []
    });
  }

  /**
   * V2.1 Model Router：把「这一轮用哪些模型、为什么」记到会话上。
   *
   * 只记录，不改选人——真正问谁仍由 `poolFor` / `executorIdsFor` 决定。这样
   * 路由算错时不会连带把提问链路改坏，而界面与复盘仍然看得见决定依据。
   */
  private applyModelRoute(
    conversation: Conversation,
    taskKind: RouteTaskKind
  ): void {
    if (!this.deps.modelRoute) return;
    try {
      conversation.modelRoute = this.deps.modelRoute({
        config: normalizeExecutionConfig(conversation.executionConfig),
        taskKind
      });
    } catch {
      // 路由只是解释层：算不出来也不能把这一轮问题拦下来。
    }
  }

  /** 显式网页提取在直达分支之前完成；抓不到仍继续，并把缺口写进会话。 */
  private async ensurePageEvidence(conversation: Conversation, trace?: TraceRecorder): Promise<void> {
    if (conversation.intent !== 'extract' || !conversation.extractUrl || conversation.pageEvidence) return;
    const extractStep = trace?.beginStep({
      stage: 'extract',
      group: 'prepare',
      actorId: 'system',
      actorLabel: '网页正文',
      sourceType: 'system',
      reason: conversation.extractUrl,
      refs: [{ kind: 'url', id: conversation.extractUrl }]
    });
    try {
      const page = await (this.deps.fetchPage ?? fetchPageText)(conversation.extractUrl);
      conversation.pageEvidence = page;
      conversation.updatedAt = Date.now();
      this.save(conversation);
      trace?.endStep(extractStep, {
        status: 'ok',
        outputPreview: page.title,
        refs: [{ kind: 'url', id: page.url, label: page.title }],
        meta: { code: 'page-extract' }
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      trace?.endStep(extractStep, {
        status: 'failed',
        error: { code: 'unknown', detail }
      });
      this.addMessage(conversation, {
        role: 'system',
        text: `没能抓取网页正文（${detail}）；这一轮只依据问题与通道回答，没有页面正文作为依据。`
      });
    }
  }

  /**
   * 把抓回来的网页正文拼成主导人材料。
   *
   * 和工程证据同一条原则：材料只进汇总，不进第一手提问。抓取失败时这里是
   * 空的，汇总里就不该出现「据网页内容……」这种没有依据的话。
   */
  private pageMaterialFor(conversation: Conversation): string | null {
    if (conversation.intent !== 'extract') return null;
    const page = conversation.pageEvidence;
    if (!page) return null;
    return extractMaterial(page);
  }

  /** 工程空间复用窄提取判断，其余仍按工程路由映射，不重复跑完整通用分类。 */
  private engineeringIntentFor(routing: TaskRouting, text: string): Intent {
    const extracted = extractIntent(text);
    if (extracted) return extracted;
    // 统一入口下，规则判成「普通问答」不代表它只能是 answer：知识型问题
    // （研究/比较/提取）仍沿用原知识意图，才能走分析阶段并回填来源。
    const general = classifyIntent(text);
    return {
      kind: routing.taskKind === 'engineering_execution'
        ? 'workspace'
        : routing.taskKind === 'engineering_analysis' || routing.taskKind === 'clarify' || routing.taskKind === 'plan'
          ? 'research'
          : general.kind,
      reason: routing.reason
    };
  }

  /** 需要用户补信息/改判的一轮：留一行说明，不触发任何模型调用。 */
  private awaitUser(conversation: Conversation, text: string): Conversation {
    conversation.status = 'awaiting_user';
    conversation.updatedAt = Date.now();
    this.save(conversation);
    this.addMessage(conversation, { role: 'system', text });
    this.traceFor(conversation.conversationId)?.endTurn({ status: 'ok', reason: text });
    return conversation;
  }

  /**
   * 这一问挑中的文件，读成正文。
   *
   * 失败就整条提问不发：读不出来还发一句「详见附件」，用户会以为附件送到了。
   * 没有附件时返回空数组，随后拼出来的问题与原来逐字相同。
   */
  private async attachmentTexts(paths: readonly string[] | undefined): Promise<AttachmentText[]> {
    if (!paths || paths.length === 0) return [];
    if (!this.deps.readAttachments) {
      throw new Error('附件读取没有接线：这一问带了文件，但主进程没有注入读取实现。');
    }
    return this.deps.readAttachments(paths);
  }

  /**
   * 会话里已经记下的附件，在后续「只做计划」追问时重新读一遍。
   *
   * 计划可以基于上一轮分析的材料独立生成；只把附件放在第一次提问里，
   * 追问计划时材料就丢了。读不到时返回 null，明确按没有材料处理，
   * 不拿上一轮模型摘要冒充原文。
   */
  private async storedAttachmentMaterialFor(conversation: Conversation): Promise<string | null> {
    const paths = (conversation.attachments ?? [])
      .map(item => item.path)
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
    if (paths.length === 0) return null;
    try {
      const texts = await this.attachmentTexts(paths);
      return buildAttachmentMaterial(texts) || null;
    } catch {
      return null;
    }
  }

  /**
   * 把这一轮带过的文件记到会话上（只记引用，不记正文）。
   *
   * 「＋ · 引用对话中的文件」要靠它列出来；正文在每次发送时重新读盘。
   */
  private rememberAttachments(conversation: Conversation, attachments: readonly AttachmentText[]): void {
    if (attachments.length === 0) return;
    const refs: ConversationAttachment[] = attachments.map(item => ({
      id: item.id,
      name: item.name,
      path: item.path,
      bytes: item.bytes,
      addedAt: item.addedAt
    }));
    conversation.attachments = dedupeAttachments([...(conversation.attachments ?? []), ...refs]);
    conversation.updatedAt = Date.now();
  }

  /**
   * 在已有会话里再问一句。
   *
   * `executionConfig` 是**这一次**用的研究设置，不是那个会话创建时的存档。
   * 执行模式以前只在 `start()` 时写进会话，之后改「研究设置」对追问完全无效：
   * 界面上的胶囊已经写着「本地主导」，跑起来还是按创建时的「网页主导」由 Kimi
   * 汇总、交锋、给最终意见。设置是给下一条提问用的，那一条可能是追问，所以
   * 这里要把当前设置收进来、落到会话上，再交给执行阶段。
   */
  async followup(
    conversationId: string,
    text: string,
    executionConfig?: Partial<ConversationExecutionConfig>,
    taskKindOverride?: TaskModeOverride,
    attachmentPaths?: readonly string[],
    skillIds?: readonly string[],
    turnSource?: TurnSource,
    references?: ConversationReference[]
  ): Promise<Conversation> {
    const conversation = this.deps.store.getConversation(conversationId);
    if (!conversation) throw new Error('对话不存在');
    const previousTask = conversation.taskId ? this.deps.store.getTask(conversation.taskId) : null;
    const terminalFollowup = previousTask && routeTaskComposer(previousTask.status).kind === 'closed';
    if (conversation.taskId && !terminalFollowup) {
      throw new Error('这是一次工作区任务，请到左侧任务里继续');
    }

    const question = text.trim();
    if (!question) throw new Error('先写一句你想追问的内容。');

    // Refused before the message is written, not after: a second bubble for the
    // same question is a lie about what was asked, and it is the part that
    // survives in the history.
    if (this.running.has(conversationId) || (terminalFollowup && conversation.status === 'thinking')) {
      throw new Error('上一轮还在等回答。等它结束，或先点「停止等待」，再发下一句。');
    }

    // 终态任务的普通追问是会话的新一轮，不是那个任务的续轮。先解除旧绑定，
    // 否则记忆 scope、sourceTaskId 和请求证据会把上一任务的 taskId/roundId
    // 错算到这一问上；如果这一问再次转交工程，下面会写入新任务 id。
    if (terminalFollowup) conversation.taskId = undefined;

    // 追问已受理但回答还没落库：先落中间态，界面不再显示空闲/可再次提交。
    conversation.status = 'thinking';
    conversation.error = undefined;
    conversation.updatedAt = Date.now();
    this.save(conversation);

    // 读附件和校验本轮来源失败时释放会话的进行中状态。
    const referenceList = references ?? [];
    const [attachments, validatedTurnSource] = await Promise.all([
      this.attachmentTexts(attachmentPaths),
      turnSource && this.deps.validateTurnSource
        ? this.deps.validateTurnSource(turnSource)
        : turnSource
    ]).catch(error => {
      this.fail(conversation, error);
      throw error;
    });
    const outgoing = composeQuestionWithReferences(composeQuestionWithAttachments(question, attachments), referenceList);

    // 当前用户消息尚未写入时才取前序事实，避免把这一句当“刚才的分析”重复交给 Planner。
    const priorFacts = this.deps.store.listMessages(conversationId)
      .filter(message => ['user', 'channel', 'synthesis'].includes(message.role) && message.channelId !== '__routing__')
      .slice(-8)
      .map(message => `${message.role}: ${(message.text ?? '').trim().slice(0, 800)}`)
      .filter(Boolean);
    const priorPaths = (conversation.attachments ?? []).map(item => item.path);
    const evidencePaths = (conversation.engineeringEvidence ?? []).map(item => `${item.path}:${item.line}`);
    const sourceFacts = [
      ...priorFacts,
      ...(priorPaths.length > 0 ? [`会话附件：${priorPaths.join('、')}`] : []),
      ...(evidencePaths.length > 0 ? [`已读工程证据：${evidencePaths.join('、')}`] : [])
    ];

    if (executionConfig) {
      // 整份替换，不做合并：界面里的「研究设置」本身就是完整的一份，合并会把
      // 用户刚清掉的选项（比如从 Kimi 改回「自动」）从旧配置里悄悄带回来。
      conversation.executionConfig = normalizeExecutionConfig(executionConfig);
      // 立刻落盘：这一轮如果被拒（页面不可用、超时）也该保住用户刚改的设置，
      // 否则界面写着本地主导、会话里仍是网页主导，下一次还得再猜一遍。
      this.save(conversation);
    }

    this.cancelled.delete(conversationId);
    this.addMessage(conversation, {
      role: 'user',
      text: question,
      ...(validatedTurnSource ? { turnSource: validatedTurnSource } : {}),
      ...(referenceList.length > 0 ? { references: referenceList } : {})
    });
    if (attachments.length > 0) {
      this.rememberAttachments(conversation, attachments);
      this.addMessage(conversation, { role: 'system', text: describeAttachments(attachments) });
    }

    const trace = this.traceFor(conversationId);
    trace?.beginTurn({
      inputPreview: question,
      reason: '追问',
      meta: this.traceMetaFor(conversation)
    });

    // 追问和首问同一套分流：按本轮意图、来源与项目绑定决定，不再看旧的空间字段。
    // 终态任务的追问是新的一轮，旧任务只作为引用。
    let decisionRouting: TaskRouting | undefined;
    let decisionRecorded = false;
    {
      const baseFollowConfig = normalizeExecutionConfig(conversation.executionConfig);
      const followConfig = validatedTurnSource ? applyTurnSource(baseFollowConfig, validatedTurnSource) : baseFollowConfig;
      let routing: TaskRouting;
      try {
        routing = await this.engineeringRouting({
          text: question,
          attachments,
          override: taskKindOverride,
          hasProject: !!conversation.workspaceRoot,
          executionMode: followConfig.executionMode,
          ...(followConfig.leadAgentId ? { leadAgentId: followConfig.leadAgentId } : {}),
          ...(followConfig.selectedLocalModels ? { selectedLocalModels: followConfig.selectedLocalModels } : {}),
          ...(followConfig.selectedCliAgents ? { selectedCliAgents: followConfig.selectedCliAgents } : {}),
          ...(followConfig.selectedCloudModels
            ? { selectedCloudModels: followConfig.selectedCloudModels }
            : {}),
          plan: terminalFollowup ? undefined : conversation.plan,
          planHistory: terminalFollowup ? undefined : conversation.planHistory,
          conversationContext: priorFacts
        });
      } catch (error) {
        this.fail(conversation, error);
        return conversation;
      }
      this.applyEngineeringRouting(conversation, routing, question);
      decisionRouting = routing;
      this.recordTurnDecision(conversation, { text: question, routing });
      decisionRecorded = true;
      this.save(conversation);
      if (routing.needsProject && routing.taskKind === 'engineering_analysis') {
        return this.awaitUser(conversation, '模型判定这次需要读取工程目录。请先选择项目，再重新提问。');
      }
      if (routing.taskKind === 'answer') {
        // 普通追问不再展示上一轮工程证据卡，也不能把旧项目范围带进记忆。
        conversation.engineeringEvidence = undefined;
        conversation.engineeringAnalysis = undefined;
        conversation.engineeringFileStats = undefined;
      }
      conversation.updatedAt = Date.now();
      this.save(conversation);
      trace?.event({
        stage: 'route',
        group: 'prepare',
        status: 'ok',
        reason: routing.reason,
        meta: { code: routing.taskKind, ...(routing.readsProject === undefined ? {} : { readsProject: routing.readsProject }) }
      });
      // 用户显式「按实施」，或模型/规则分流为实施 → 转交工程任务。
      const wantsExecution = taskKindOverride === 'execution' || routing.taskKind === 'engineering_execution';
      if (wantsExecution && !conversation.workspaceRoot) {
        return this.awaitUser(conversation, '这一轮要实施，但会话没有绑定项目目录。请先选择项目，再明确继续；不会拿旧研究链代替工程执行。');
      }
      if (wantsExecution && conversation.workspaceRoot) {
        const modelConfirmed = routing.planRef
          && conversation.plan?.status === 'ready'
          && conversation.plan.planId === routing.planRef.planId;
        const acceptedPlan = !terminalFollowup && taskKindOverride === 'execution' && conversation.plan?.status === 'ready'
          ? conversation.plan
          : modelConfirmed
            ? conversation.plan
            : undefined;
        try {
          this.addMessage(conversation, {
            role: 'system',
            text: acceptedPlan
              ? `本轮由${routing.source === 'model' ? `模型判定（${routing.reason}）` : '你的明确选择'}确认会话计划 v${String(acceptedPlan.version)}，正在转交实施。`
              : '正在创建工程任务。'
          });
          this.save(conversation);
          const task = await this.deps.submitWorkspace({
            prompt: outgoing,
            permissionPreset: conversation.permissionPreset ?? 'read-only',
            workspaceRoot: conversation.workspaceRoot,
            conversationId,
            sourceFacts,
            ...(acceptedPlan ? { acceptedConversationPlan: acceptedPlan } : {}),
            planDebate: isSingleModelProfile(followConfig.collaborationProfile)
              ? 'off'
              : followConfig.debateMode ?? 'auto',
            executionConfig: followConfig,
            executionMode: followConfig.executionMode,
            ...(followConfig.leadAgentId ? { plannerAgentId: followConfig.leadAgentId } : {}),
            ...(followConfig.selectedCloudModels
              ? { selectedCloudModels: followConfig.selectedCloudModels }
              : {})
          });
          conversation.taskId = task.taskId;
          this.updateLastTurnDecision(conversation, {
            taskId: task.taskId,
            ...(acceptedPlan ? { planId: acceptedPlan.planId, planVersion: acceptedPlan.version } : {})
          });
          conversation.status = 'answered';
          this.save(conversation);
          this.addMessage(conversation, {
            role: 'system',
            text: acceptedPlan
              ? `会话计划 v${acceptedPlan.version} 已转交工程任务 ${task.taskId.slice(0, 8)}，可在本对话查看进度。`
              : `已进入工程任务 ${task.taskId.slice(0, 8)}，可在本对话查看进度。`
          });
          trace?.event({
            stage: 'execute',
            group: 'execute',
            status: 'ok',
            reason: '追问转交工程任务',
            refs: [{ kind: 'message', id: task.taskId, label: '工程任务' }],
            meta: { code: 'handoff' }
          });
        } catch (error) {
          this.fail(conversation, error);
        }
        trace?.endTurn({
          status: conversation.status === 'answered' ? 'ok' : 'failed',
          reason: '追问转交工程任务',
          ...(conversation.error
            ? { error: { code: 'unknown' as const, detail: conversation.error } }
            : {})
        });
        return this.deps.store.getConversation(conversationId)!;
      }
      if (routing.taskKind === 'clarify') {
        return this.awaitUser(conversation, `这次没有直接执行：${routing.reason}。可明确选「本次按分析」或「本次按实施」再发一次。`);
      }
      if (routing.taskKind === 'engineering_analysis' && conversation.workspaceRoot) {
        // 和第一问同一条规矩：不需要看工程时不翻目录。
        const read = needsProjectEvidence({
          text: question,
          attachmentCount: attachments.length,
          modelReadsProject: routing.readsProject
        });
        if (!read.read) {
          conversation.engineeringEvidence = [];
          conversation.engineeringAnalysis = undefined;
          conversation.engineeringFileStats = [];
          this.save(conversation);
          trace?.event({
            stage: 'route',
            group: 'prepare',
            status: 'skipped',
            reason: read.reason,
            meta: { code: 'no-project-read', readsProject: false }
          });
        } else {
          const scanStep = trace?.beginStep({
            stage: 'tool',
            group: 'prepare',
            actorId: 'system',
            actorLabel: '工程扫描',
            sourceType: 'system',
            reason: 'project.scan',
            inputPreview: question
          });
          try {
            const scan = await mainCapabilities.execute<ProjectScan>(
              'project.scan',
              { root: conversation.workspaceRoot, question },
              {}
            );
            conversation.engineeringEvidence = scan.evidence;
            conversation.engineeringAnalysis = scan.analysis;
            conversation.engineeringFileStats = scan.fileStats ?? [];
            this.save(conversation);
            trace?.endStep(scanStep, {
              status: 'ok',
              outputPreview: scan.summary,
              ...(scan.warnings.length > 0 ? { reason: scan.warnings.join('；') } : {}),
              refs: scan.evidence.map(item => ({
                kind: 'file',
                id: item.path,
                line: item.line,
                sha256: item.sha256
              })),
              meta: { evidence: scan.evidence.length, outputChars: scan.summary.length }
            });
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            trace?.endStep(scanStep, { status: 'failed', error: { code: 'unknown', detail } });
            return this.awaitUser(conversation, `没能读取工程目录（${detail}），这一轮不凭猜测回答。`);
          }
        }
      }
    }
    if (taskKindOverride === 'plan' && !decisionRecorded) {
      // 本轮显式「只做计划」：不论来自哪个空间都重算 routing，
      // 不被上一轮 routing 悄悄吞掉。
      const routing = routeTask({
        text: question,
        workspaceMode: conversation.workspaceMode,
        override: taskKindOverride,
        hasProject: !!conversation.workspaceRoot,
        attachmentCount: attachments.length
      });
      conversation.routing = routing;
      decisionRouting = routing;
      this.recordTurnDecision(conversation, { text: question, routing });
      decisionRecorded = true;
      this.save(conversation);
      conversation.deliverable = routing.taskKind === 'plan' ? 'plan' : conversation.deliverable;
      // 基于网页/材料做的计划要保留 extract 意图，否则下一页的「只做计划」
      // 追问会把页面正文丢掉，计划只能凭空写。
      conversation.intent = conversation.intent === 'extract' && conversation.pageEvidence
        ? 'extract'
        : this.engineeringIntentFor(routing, question).kind;
      conversation.updatedAt = Date.now();
      this.save(conversation);
      trace?.event({
        stage: 'route',
        group: 'prepare',
        status: 'ok',
        reason: routing.reason,
        meta: { code: routing.taskKind }
      });
    }

    // 追问同样要重算路由：用户可能刚把研究设置从网页主导改成「本地主导」，
    // 路由记录停在上一轮就是错的。
    this.applyModelRoute(
      conversation,
      toRouteTaskKind(conversation.routing?.taskKind ?? conversation.intent)
    );
    this.save(conversation);
    if (conversation.modelRoute) {
      trace?.event({
        stage: 'route',
        group: 'prepare',
        status: conversation.modelRoute.degraded ? 'skipped' : 'ok',
        reason: conversation.modelRoute.degraded,
        meta: {
          answerers: conversation.modelRoute.answerers.length,
          synthesizers: conversation.modelRoute.synthesizers.length,
          estimatedCalls: conversation.modelRoute.estimatedCalls,
          ...(conversation.modelRoute.degraded
            ? { degradedReason: conversation.modelRoute.degraded }
            : {})
        }
      });
    }

    if (!decisionRecorded) {
      this.recordTurnDecision(conversation, {
        text: question,
        ...(decisionRouting ? { routing: decisionRouting } : { intent: { kind: conversation.intent, reason: conversation.intentReason } as Intent })
      });
      this.save(conversation);
    }
    void this.run(conversation, outgoing, {
      followup: true,
      ...(validatedTurnSource ? { turnSource: validatedTurnSource } : {}),
      ...(skillIds && skillIds.length > 0 ? { skillIds: [...skillIds] } : {}),
      ...(conversation.workspaceMode === 'engineering'
        || taskKindOverride === 'plan'
        || decisionRouting?.taskKind === 'engineering_analysis'
        ? { plainQuestion: question, attachmentMaterial: buildAttachmentMaterial(attachments) }
        : {})
    }).catch(error =>
      this.fail(conversation, error)
    );
    return conversation;
  }

  /**
   * 把界面上这份研究设置存到这个会话上，不等下一句提问。
   *
   * 追问已经会把设置带进来，但设置本身还是会丢：打开别的会话再回来、或者重开
   * 应用，面板退回默认的「网页主导」，下一条追问就照着默认跑——用户看到的是
   * 「设了没生效」，而且没有任何地方说明为什么。所以面板每改一次就落一次盘，
   * 打开会话时再读回来，界面显示的、追问用的、会话里存的是同一份。
   *
   * 正在跑的时候也可以改：`run()` / `conduct()` 在开头就把配置取成局部变量，
   * 这一轮用的是取到的那一份，不会被半路改掉。
   */
  updateExecutionConfig(
    conversationId: string,
    executionConfig: Partial<ConversationExecutionConfig>
  ): Conversation {
    const conversation = this.deps.store.getConversation(conversationId);
    if (!conversation) throw new Error('对话不存在');
    // 整份替换，理由同 followup：合并会把用户刚清掉的选项从旧配置里带回来。
    conversation.executionConfig = normalizeExecutionConfig(executionConfig);
    conversation.updatedAt = Date.now();
    this.save(conversation);
    return conversation;
  }

  /**
   * Stop waiting.
   *
   * Two things have to happen and they are not the same: the conversation stops
   * (this flag, which the Master checks between steps), and the page stops being
   * waited on. The second one used to be a no-op — the request id was only known
   * *after* the answer arrived, so cancelling mid-flight passed an empty string.
   * Now the adapter is asked to drop every pending wait it has for that agent.
   */
  cancel(conversationId: string): void {
    const conversation = this.deps.store.getConversation(conversationId);
    if (!conversation) {
      // Nothing to write back to, but a late answer must still not land in a
      // turn the user already gave up on.
      this.cancelled.add(conversationId);
      this.release(conversationId);
      return;
    }
    this.stopTurn(conversation, { kind: 'user' });
  }

  /**
   * The one place a turn is stopped, whether by the user or by the watchdog.
   *
   * Both paths used to repeat the same four actions (flag, release, cancel the
   * pages, write a status) and then differ in what they wrote. Keeping them
   * together is what makes 「点了停止，卡片又转起来」 impossible to reintroduce:
   * there is only one writer for the stopped state.
   */
  private stopTurn(
    conversation: Conversation,
    reason: { kind: 'user' } | { kind: 'timeout'; budget: number; hard: boolean }
  ): void {
    const conversationId = conversation.conversationId;
    // A timeout that arrives after the turn already ended must not resurrect it.
    if (reason.kind === 'timeout' && !this.running.has(conversationId)) return;

    this.cancelled.add(conversationId);
    this.release(conversationId);
    for (const agentId of conversation.channels) this.cancelOne(agentId);

    if (reason.kind === 'user') {
      conversation.status = 'cancelled';
      conversation.updatedAt = Date.now();
      this.save(conversation);
      this.traceFor(conversationId)?.endTurn({ status: 'cancelled', reason: '用户停止等待' });
      return;
    }

    const waiting = conversation.channels.map(id => this.labelOf(id)).join('、');
    const spent = reason.budget >= 60_000
      ? `${String(Math.round(reason.budget / 60_000))} 分钟`
      : `${String(Math.max(1, Math.round(reason.budget / 1000)))} 秒`;
    this.fail(
      conversation,
      new Error(
        `${reason.hard ? `整轮超过 ${spent}还没有结束` : `超过 ${spent}没有任何进展`}${waiting ? `（${waiting}）` : ''}。` +
          '页面可能卡住了：点「停止等待」后重新加载那一页再问。'
      )
    );
  }

  // -------------------------------------------------------------------------

  /**
   * Turns a previous process left mid-flight.
   *
   * They are loaded from disk as 「思考中」 and nothing will ever move them: the
   * promise that would have finished the turn died with the process that owned
   * it. Left alone they read as work still in progress — a spinner over a
   * conversation nobody is working on, which is indistinguishable from a hang
   * and therefore worse than an honest interruption.
   */
  reconcile(): number {
    let changed = 0;
    for (const conversation of this.deps.store.listConversations()) {
      if (!isConversationActive(conversation.status)) continue;
      conversation.status = 'failed';
      conversation.error = '上一轮在应用退出前没有结束，已标记为中断。重新发一次即可。';
      conversation.updatedAt = Date.now();
      this.addMessage(conversation, {
        role: 'system',
        text: `本轮中断：${conversation.error}`
      });
      this.save(conversation);
      this.deps.trace?.closeOpenTurns(conversation.conversationId);
      this.traces.delete(conversation.conversationId);
      changed += 1;
    }
    return changed;
  }

  private release(conversationId: string): void {
    const timer = this.running.get(conversationId);
    if (timer) clearInterval(timer);
    this.running.delete(conversationId);
    this.lastActivity.delete(conversationId);
  }

  /**
   * The turn ran out of budget.
   *
   * Shaped like a user pressing stop, for the same two reasons: the flag is what
   * the Master checks between steps, and cancelling the pages is what stops a
   * late answer from being written into a turn that has already been declared
   * over. Without the second part the failure card would grow an answer minutes
   * after the fact.
   */
  private abandon(conversation: Conversation, budget = this.budgetMs, hard = false): void {
    this.stopTurn(conversation, { kind: 'timeout', budget, hard });
  }

  /**
   * P1.1：active 执行。新引擎给出交付物后，按旧会话的消息结构落盘。
   * 失败走 fail()，与旧路径一致。
   */
  private async runActive(conversation: Conversation, question: string, pool: SubAgentPool): Promise<void> {
    try {
      const result = await this.deps.activeRunner!({ conversation, question, pool });
      const answers = result.answers ?? [];
      for (const answer of answers) {
        if (!conversation.channels.includes(answer.participantId)) conversation.channels.push(answer.participantId);
        conversation.answered = [...new Set([...(conversation.answered ?? []), answer.participantId])];
        this.addMessage(conversation, {
          role: 'channel',
          channelId: answer.participantId,
          text: answer.text
        });
      }
      const synthesis: Synthesis = {
        consensus: [],
        disputed: [],
        unique: [],
        gaps: [],
        recommendation: result.content,
        leadSummary: true,
        degraded: answers.length === 0,
        fusion: {
          backend: 'local',
          finalDecision: result.content,
          undetermined: false,
          confidence: { level: 'medium', why: 'active collaboration engine' },
          rejected: [],
          unresolvedQuestions: [],
          evidenceCount: 0,
          relationCount: 0,
          limits: []
        }
      };
      this.finalizeAnalysis(conversation, synthesis);
      conversation.status = 'answered';
      conversation.updatedAt = Date.now();
      this.save(conversation);
      this.addMessage(conversation, { role: 'synthesis', text: result.content, synthesis });
      if (result.stopReason) {
        this.addMessage(conversation, { role: 'system', text: `停止原因：${result.stopReason}` });
      }
    } catch (error) {
      this.fail(conversation, error);
    }
  }

  /**
   * P1-08：shadow 只算计划。任何异常都吞掉——影子路径不能影响旧路径。
   */
  private async recordShadowPlan(conversation: Conversation, question: string, pool: SubAgentPool): Promise<void> {
    try {
      const workspace: 'knowledge' | 'engineering' | 'general' =
        this.isEngineeringTurn(conversation)
          ? 'engineering'
          : conversation.workspaceMode === 'knowledge'
            ? 'knowledge'
            : 'general';
      const plan = await buildShadowPlan({
        conversationId: conversation.conversationId,
        workspace,
        question,
        pool
      });
      this.deps.onShadowPlan?.({ conversationId: conversation.conversationId, plan });
    } catch {
      // 影子计划失败不改变本轮行为。
    }
  }

  private async run(
    conversation: Conversation,
    question: string,
    options: RunOptions
  ): Promise<void> {
    const conversationId = conversation.conversationId;
    const baseConfig = normalizeExecutionConfig(conversation.executionConfig);
    const config = options.turnSource ? applyTurnSource(baseConfig, options.turnSource) : baseConfig;
    const pool = this.deps.poolFor
      ? this.deps.poolFor(config, this.deps.registry, conversation, options.turnSource)
      : this.deps.registry;
    const executorIds = this.deps.executorIdsFor?.(config) ?? new Set<string>();
    // 工程空间只能走 AgentOrchestrator（start 阶段已 handoff）；这里再守一道，
    // 防止 collaborationMode=active 时把工程任务送进另一条协作执行链。
    const singleModel = isSingleModelProfile(config.collaborationProfile);
    if (
      !singleModel &&
      this.deps.collaborationMode?.() === 'active' &&
      this.deps.activeRunner &&
      !this.isEngineeringTurn(conversation)
    ) {
      await this.runActive(conversation, question, pool);
      return;
    }
    const plainAnswer = conversation.routing?.taskKind === 'answer'
      || conversation.routing?.taskKind === 'plan'
      || (!conversation.routing && conversation.intent === 'answer');
    if (!singleModel && this.deps.collaborationMode?.() === 'shadow' && this.deps.onShadowPlan && !plainAnswer) {
      void this.recordShadowPlan(conversation, question, pool);
    }
    // 默认（含 parallel）仍走原来的 MasterAgent，老路径零风险。只有显式选了
    // sequential / all-selected / smart 才换协作执行器。
    const master: ResearchRunner =
      config.strategy && config.strategy !== 'parallel'
        ? new CollaborationResearch(pool, config.strategy, question, undefined, this.deps.onCollaborationRecord)
        : new MasterAgent(pool);

    // 追加研究要再问一遍网页、再让主导人写一次汇总，五分钟挡不住：预算按轮数
    // 顺延，否则「开了深挖」的结果是被外层预算砍掉，用户拿到的比单轮还少。
    //
    // 工程空间混合档的网页编排成员同样要顺延：页面要加载、键入整段、等它
    // 写完。判定在开跑后才做，预算却要提前定，所以只要「可能会问网页」就
    // 给足——被预算砍掉的网页意见比不问更糟：用户等了几分钟拿到「超时」。
    const possibleWebOrchestration =
      conversation.workspaceMode === 'engineering' &&
      config.executionMode === 'hybrid' &&
      (config.webSecondOpinion ?? 'auto') !== 'off';
    const budget =
      this.budgetMs +
      followUpBudget(config) * FOLLOW_UP_ROUND_BUDGET_MS +
      (possibleWebOrchestration ? SECOND_OPINION_BUDGET_MS : 0);

    // 每 15 秒检查一次「是否已经连续 budget 没有进展」。
    this.touch(conversationId);
    const startedAt = Date.now();
    // 两道闸：没有进展就停（正常卡死），以及整轮绝对上限（辩论自己每 3 秒
    // 报一次进度，会把「无进展」计时一直刷新，必须有一个不依赖活跃度的上限）。
    const hardLimit = Math.max(budget * 2, 10 * 60_000);
    const hardDeadline = startedAt + hardLimit;
    const watchdog = setInterval(() => {
      const now = Date.now();
      if (now >= hardDeadline) {
        this.abandon(conversation, hardLimit, true);
        return;
      }
      const last = this.lastActivity.get(conversationId) ?? startedAt;
      if (now - last >= budget) this.abandon(conversation, budget);
    }, Math.min(15_000, Math.max(1000, Math.floor(budget / 4))));
    this.running.set(conversationId, watchdog);
    try {
      await this.conduct(conversation, master, question, options, pool, executorIds);
    } finally {
      const status: TraceStatus | null =
        conversation.status === 'answered'
          ? 'ok'
          : conversation.status === 'failed'
            ? 'failed'
            : conversation.status === 'cancelled'
              ? 'cancelled'
              : conversation.status === 'awaiting_user'
                ? 'ok'
                : null;
      // 终态在这里兜底收尾；还停在 thinking/collecting 说明 conduct 抛了，
      // 交给外层 fail() 写 failed，不抢先把轮标成 interrupted。
      if (status) {
        this.traceFor(conversationId)?.endTurn({
          status,
          ...(conversation.error
            ? { error: { code: 'unknown' as const, detail: conversation.error } }
            : {})
        });
      }
      this.release(conversationId);
    }
  }

  /**
   * 工程空间的第一轮：多 agent 编排（2026-11-08 用户裁决）。
   *
   * 原话：「工程默认改成多agent编排，优先本地和远程模型，除非采用混合模式，
   * 才可以进行网页编排。」这条覆盖了同一天更早的「只问一个模型的第一意见 +
   * 决策类问题追加一个网页第二意见」。
   *
 * - 按执行模式归属挑人：local 只用本地、cloud 只用云端；web / hybrid 才是
 *   本地 + 云端同场。网页默认一个都不问。
 *   本地模型按名单**逐个问**（同一台机器的推理闸门只让一个生成跑，一起发会让
 *   第二个排队超时）；云端与网页没有这个闸门，与本地那条链并行发；
 * - 只有 executionMode === 'hybrid' 才把网页通道作为**并列的编排成员**一起问，
 *   开关沿用 webSecondOpinion（auto 用决策判定 / always / off）；
 * - 问题永远是「用户原话 + 本机真实读到的证据」，没有角色开场。网页成员
 *   收到的是同一形状、证据按 6000 字摘录，不发 system；
 * - 没有工程证据时仍问模型（本问可能故意不读目录），不再拿「没材料」当借口退回网页；
 * - 本地 / 云端主导下没有可用模型或模型全失败：如实失败，**不**退回网页；
 *   只有网页主导 / 混合档才允许退回网页链路（返回 null）。
 *
 * 编排计划随 outcome 一起返回：执行阶段按计划里的 debaters / lead 走。
 */
  private async researchEngineering(
    conversation: Conversation,
    question: string,
    pool: SubAgentPool,
    sink: ResearchSink,
    options: RunOptions
  ): Promise<EngineeringRound | null> {
    const config = this.effectiveConfig(conversation, options);
    const trace = this.traceFor(conversation.conversationId);
    const material = this.engineeringMaterialFor(conversation);
    const models = (await this.deps.modelMembers?.(config)) ?? [];
    // 网页只能是来源，不能作为无模型时的兜底：缺模型就如实失败。
    const allowWebFallback = false;

    // 网页可用性只在混合档或显式勾选网页来源时探测：网页默认不进场，
    // 探活本身会给每个页面发一次请求。
    let webChannels: Array<{ agentId: string; label: string; available: boolean }> = [];
    if (config.executionMode === 'hybrid' || (config.selectedWebChannels?.length ?? 0) > 0) {
      try {
        // 启动时没打开的视图，这里先建；否则 available 会把通道全判掉。
        await this.deps.prepareWebViews?.();
        webChannels = (await this.deps.registry.available()).map(agent => ({
          agentId: agent.id,
          label: agent.label,
          available: true
        }));
      } catch {
        webChannels = [];
      }
    }

    const orchestration = planEngineeringOrchestration({
      mode: config.executionMode,
      leadAgentId: config.leadAgentId,
      models,
      webChannels,
      question,
      webSecondOpinion: config.webSecondOpinion,
      selectedWebChannels: config.selectedWebChannels
    });

    const attachmentCount = conversation.attachments?.length ?? 0;
    if (!material) {
      trace?.note(
        attachmentCount > 0
          ? '这一轮没有工程证据，只依据随附文件与问题原话问模型；不改问网页。'
          : '这一轮没有工程证据（未读目录、本问不需要，或扫描为空），按问题原话直接问模型，不开放读文件工具、不改问网页。'
      );
    }
    if (orchestration.fallback) {
      if (allowWebFallback) {
        sink.note(
          `${orchestration.reason}。工程空间退回网页通道：网页读不到本机文件，回答多半是「请上传文件」。`
        );
        return null;
      }
      // 云端主导、又没有可用的云端 API 模型（这台机器只配了 CLI 来源），
      // 但这一问本来就不需要读本机文件：没有工程证据、也没有附件。
      // 这种问题交给标准回答链是安全的——CLI 属云端一类，照常被问，
      // 不能因为编排名单里只有「API 模型」就让普通问答直接失败。
      // 真要读证据（有 material 或附件）才保持如实失败：CLI 读不到本机文件。
      const needsLocalMaterial = !!material || attachmentCount > 0;
      if (config.executionMode === 'cloud' && !needsLocalMaterial) {
        sink.note(
          `${orchestration.reason}。这一问不需要读本机文件，改由标准回答链提问：` +
            `CLI 来源属云端一类，照常被问；云端 API 模型有 Key 也会一起问。`
        );
        return null;
      }
      sink.note(`${orchestration.reason}。本地/云端主导不退回网页，这一轮没有可问的模型。`);
      const outcome: ResearchOutcome = {
        answers: [],
        synthesis: null,
        failures: [orchestration.reason],
        channels: [],
        messageIds: new Map()
      };
      return { outcome, orchestration };
    }

    trace?.note(orchestration.reason);
    sink.status(orchestration.members.length > 1 ? 'collecting' : 'thinking');

    // 没读工程、也没附件：常识/选型题。不要塞证据纪律、专家人设、读文件工具——
    // 否则常驻「高级开发工程师」仍写着「证据不足就无法确定、不凭常识补」，
    // 真机 2026-11-10 hy4 就会把 java vs go 答成「针对你的游戏服务器无法确定」。
    const needsLocalRead = !!material || attachmentCount > 0;
    const expertise = needsLocalRead
      ? this.deps.expertiseFor?.({
          workspaceMode: conversation.workspaceMode,
          question
        }) ?? { system: [], note: '', loaded: [] }
      : { system: [], note: '', loaded: [] };
    if (needsLocalRead) this.emitExpertiseLoaded(conversation, expertise);
    if (expertise.note) trace?.note(expertise.note);

    const engineered = needsLocalRead
      ? buildEngineeringAnswerQuestion(question, material ?? '')
      : question.trim();
    const webQuestion = orchestration.webIncluded
      ? buildWebOrchestrationQuestion(question, material ?? '')
      : null;
    // 模型自己读文件的范围：工程目录 + 这一问的附件（附件可能在工程目录之外）。
    const scope = {
      root: conversation.workspaceRoot ?? '',
      extraFiles: (conversation.attachments ?? []).map(item => item.path)
    };
    const summarySystem = needsLocalRead
      ? [...engineeringAnswerSystem({ attachments: attachmentCount }), ...expertise.system]
      : [];
    const toolSystem = needsLocalRead
      ? [...summarySystem, ...engineeringToolSystem()]
      : summarySystem;
    // 同一用户问题共享预算/证据；本地和云端成员不各拿一份。
    const generation = needsLocalRead
      ? await this.deps.generationFor?.(scope.root).catch(() => null) ?? null
      : null;
    const searchContext = needsLocalRead
      ? createSearchContext({
          model: 'engineering',
          budget: DEFAULT_SEARCH_BUDGET,
          ...(generation !== null ? { generation } : {})
        })
      : null;
    const answers: SubAgentAnswer[] = [];
    const channels: ChannelOutcome[] = [];
    const failures: string[] = [];
    const messageIds = new Map<string, string>();

    if (needsLocalRead && orchestration.members.some(member => member.kind === 'web')) {
      sink.note('Web 模型只读取本地冻结证据，未自主探索工程。');
    }
    // 条上要一开始就看到全部成员。本地模型只能逐个问，若等到轮到 hy4 才
    // join，前面几十秒的通道条上就没有它——真机 2026-11-10「第一轮没有 hy4」。
    for (const member of orchestration.members) sink.join(member.agentId);

    const askMember = async (target: (typeof orchestration.members)[number]): Promise<void> => {
      if (sink.cancelled()) return;
      const isWeb = target.kind === 'web';
      // 工程入口：记忆只是背景，不是证据；overrideLine 让「只依据这些证据回答」
      // 不会把记忆一并当作可忽略的噪声。网页成员仍由池层判 skipped。
      const memoryScope = this.memoryScopeFor(conversation, 'engineering');
      sink.phase(target.agentId, 'asking', needsLocalRead ? '读工程证据后回答' : '回答');
      try {
        const answer = isWeb
          ? await this.askStreaming(this.deps.registry, target.agentId, {
              question: webQuestion ?? engineered,
              stage: 'initial',
              // 网页要重新加载、键入整段、等它写完，和网页主导的汇总同一量级。
              timeoutMs: SECOND_OPINION_BUDGET_MS,
              // 带 scope 只为留下「为什么没注入」的记录；question 仍逐字不变。
              memory: memoryScope
            }, conversation)
          : needsLocalRead
            ? await this.askWithReadTool(target, {
                pool,
                question: engineered,
                system: toolSystem,
                scope,
                sink,
                conversation,
                ...(searchContext ? { search: searchContext } : {}),
                memory: memoryScope,
                announce: text => this.addMessage(conversation, { role: 'system', text }),
                ...(this.traceFor(conversation.conversationId)
                  ? { trace: this.traceFor(conversation.conversationId)! }
                  : {})
              })
            : await this.askStreaming(pool, target.agentId, {
                question: engineered,
                stage: 'initial',
                timeoutMs: 180_000,
                ...(summarySystem.length > 0 ? { system: summarySystem } : {}),
                memory: memoryScope
              }, conversation);
        if (sink.cancelled()) return;
        messageIds.set(target.agentId, sink.record(answer));
        sink.phase(target.agentId, 'answered', needsLocalRead ? '读完证据后回答' : '已回答');
        answers.push(answer);
        channels.push({ kind: 'answered', agentId: target.agentId, label: target.label, answer });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        sink.phase(target.agentId, 'failed', detail);
        failures.push(`${target.label}：${detail}`);
        channels.push({
          kind: 'unanswered',
          agentId: target.agentId,
          label: target.label,
          phase: 'failed',
          detail
        });
      }
    };

    // 本地模型要**逐个问**，不能一起发。真机 2026-11-08 抓到：两个 Ollama
    // 模型同时请求时，`LocalAdmission`（24GB 统一内存只让一个推理跑）会让
    // 第二个在 30 秒排队上限里超时，编排于是只剩一份回答、还多一条失败。
    // 云端 API 与网页通道没有这个闸门，和本地那条链并行发，不必陪着等。
    const localMembers = orchestration.members.filter(member => member.kind === 'local');
    const concurrentMembers = orchestration.members.filter(member => member.kind !== 'local');
    await Promise.all([
      ...concurrentMembers.map(target => askMember(target)),
      (async () => {
        for (const target of localMembers) {
          if (sink.cancelled()) return;
          await askMember(target);
        }
      })()
    ]);

    // 一个都没答：网页/混合档才退回网页；本地/云端主导如实失败。
    if (answers.length === 0) {
      if (allowWebFallback) {
        sink.note(`本机模型没有给出回答（${failures.join('；')}），这一轮改问网页通道。`);
        return null;
      }
      sink.note(
        `模型没有给出回答（${failures.join('；') || '没有可用成员'}）。本地/云端主导不退回网页。`
      );
      const outcome: ResearchOutcome = { answers, synthesis: null, failures, channels, messageIds };
      return { outcome, orchestration };
    }

    const outcome: ResearchOutcome = { answers, synthesis: null, failures, channels, messageIds };
    return { outcome, orchestration };
  }

  private memoryIdentityFor(conversation: Conversation) {
    const task = conversation.taskId ? this.deps.store.getTask(conversation.taskId) : null;
    const activeTask = task && routeTaskComposer(task.status).kind !== 'closed' ? task : null;
    return resolveMemoryIdentity({
      workspaceId: conversation.workspaceId,
      projectRoot: activeTask?.workspaceRoot ?? conversation.workspaceRoot,
      ...(activeTask?.workspaceRoot ? { trustedProjectRoot: activeTask.workspaceRoot } : {}),
      ...(this.deps.workspaces ? { workspaces: this.deps.workspaces() } : {})
    });
  }

  private noteMemoryIdentity(conversation: Conversation, injectionPoint: string): void {
    const identity = this.memoryIdentityFor(conversation);
    const issue = memoryIdentityIssue(identity);
    const relevant = identity.workspace.status === 'conflict'
      || (identity.workspace.status === 'unknown' && Boolean(conversation.workspaceId))
      || (injectionPoint === 'engineering' && identity.project.status !== 'resolved');
    if (!issue || !relevant) return;
    const key = `${conversation.conversationId}|${issue}`;
    if (this.memoryIdentityNotices.has(key)) return;
    this.memoryIdentityNotices.add(key);
    this.traceFor(conversation.conversationId)?.event({
      stage: 'prepare',
      group: 'prepare',
      status: identity.workspace.status === 'conflict' || identity.project.status === 'conflict'
        ? 'failed'
        : 'skipped',
      reason: `memory-identity:${issue}`,
      meta: { skipped: 1, degraded: true }
    });
  }

  private memoryScopeFor(conversation: Conversation, injectionPoint: string): MemoryTaskScope {
    this.noteMemoryIdentity(conversation, injectionPoint);
    const identity = this.memoryIdentityFor(conversation);
    const proof = proofOfMemoryIdentity(identity);
    const task = conversation.taskId ? this.deps.store.getTask(conversation.taskId) : null;
    const activeTask = task && routeTaskComposer(task.status).kind !== 'closed' ? task : null;
    const turn = this.deps.store
      .listMessages(conversation.conversationId)
      .filter(message => message.role === 'user').length;
    return {
      conversationId: conversation.conversationId,
      injectionPoint,
      ...(proof.workspaceId ? { workspaceId: proof.workspaceId } : {}),
      ...(proof.projectId ? { projectId: proof.projectId } : {}),
      ...(turn > 0 ? { turn } : {}),
      ...(activeTask ? { taskId: activeTask.taskId } : {}),
      ...(activeTask?.currentRoundId ? { roundId: activeTask.currentRoundId } : {}),
      overrideLine: true
    };
  }

  private async pickDirectAnswerTarget(
    config: ConversationExecutionConfig,
    question: string,
    trace?: TraceRecorder
  ): Promise<{ agentId: string; label: string; kind: 'web' | 'local' | 'cloud'; reason: string } | null> {
    const models = (await this.deps.modelMembers?.(config)) ?? [];
    if (config.executionMode !== 'web') {
      const orchestration = planEngineeringOrchestration({
        mode: config.executionMode,
        leadAgentId: config.leadAgentId,
        models,
        webChannels: [],
        question,
        webSecondOpinion: 'off',
        selectedWebChannels: config.selectedWebChannels
      });
      if (orchestration.lead) {
        const pickedBy = config.leadAgentId === orchestration.lead.agentId
          ? '用户点名'
          : '按执行档与可用性';
        const sourceKind = orchestration.lead.kind === 'local' ? '本地模型' : '云端来源';
        return {
          ...orchestration.lead,
          reason: `${pickedBy}选中 ${orchestration.lead.label}（${sourceKind}）；单源直答，其余候选本轮不调用`
        };
      }
    }

    return null;
  }

  /** 直达回答只记录实际选中的那个源，不再把候选名单冒充成调用计划。 */
  private recordDirectRoute(
    conversation: Conversation,
    target: { agentId: string; label: string; kind: 'web' | 'local' | 'cloud'; reason: string }
  ): void {
    const config = normalizeExecutionConfig(conversation.executionConfig);
    const route: ModelRoute = {
      answerers: [target.agentId],
      synthesizers: [],
      executors: [],
      mode: config.executionMode,
      reason: `单源直答：${target.label}。${target.reason}`,
      estimatedCalls: 1
    };
    conversation.modelRoute = route;
    conversation.updatedAt = Date.now();
    this.save(conversation);
    this.traceFor(conversation.conversationId)?.event({
      stage: 'route',
      group: 'prepare',
      status: 'ok',
      reason: route.reason,
      meta: { code: conversation.routing?.taskKind, answerers: 1, estimatedCalls: 1 }
    });
  }

  /** 网页直达也要复用首轮开新会话、追问回原会话的生命周期。 */
  private async prepareDirectWebSession(
    conversation: Conversation,
    target: { agentId: string; label: string; kind: 'web' | 'local' | 'cloud' },
    options: RunOptions,
    pool: SubAgentPool,
    sink: ResearchSink
  ): Promise<void> {
    if (target.kind !== 'web') return;
    let continuing = options.followup && (conversation.answered?.includes(target.agentId) ?? false);
    const threadUrl = conversation.threads?.[target.agentId];
    if (options.followup && threadUrl) {
      try {
        const result = await this.deps.restoreThreads?.({ [target.agentId]: threadUrl });
        if (result?.restored.includes(target.agentId)) continuing = true;
        for (const item of result?.failed ?? []) {
          this.addMessage(conversation, {
            role: 'system',
            text: `没能回到 ${item.agentId} 上一次的网页会话（${item.detail}）；这一轮可能在新会话里继续。`
          });
        }
        if (result?.restored.includes(target.agentId) && this.deps.channelStatuses) {
          const deadline = Date.now() + 12_000;
          while (Date.now() < deadline) {
            const statuses = await this.deps.channelStatuses();
            if (statuses.find(item => item.id === target.agentId)?.available) break;
            await new Promise(resolve => setTimeout(resolve, 700));
          }
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        this.addMessage(conversation, {
          role: 'system',
          text: `恢复原来的网页会话失败：${detail}；这一轮可能在新会话里继续。`
        });
      }
    }

    if (!continuing) {
      sink.phase(target.agentId, 'resetting');
      const reset = await pool.newConversation(target.agentId);
      if (!reset.ok) {
        this.addMessage(conversation, {
          role: 'system',
          text: `没能为 ${target.label} 打开新网页会话（${reset.detail ?? '未知原因'}）；仍在当前页面尝试提问。`
        });
      }
    }
  }

  /**
   * 「一个可问的都没有」时该说什么。
   *
   * 网页源出厂是全关的，所以最常见的空目标不是「勾选勾错了」，而是**根本没开
   * 网页**。那时再说「请检查本轮勾选的模型、CLI 或网页通道」等于让人去翻一个
   * 空列表；直接点明「网页源一个都没开」并给两条出路，才对得上现场。
   */
  private noAnswerSourceError(config: ConversationExecutionConfig, what: string): Error {
    const noWebAtAll = this.deps.registry.list().length === 0;
    if (config.executionMode === 'web' && noWebAtAll) {
      return new Error(
        `${what}没有可用的回答源：网页源一个都没开。` +
          '去「设置 → 模型」打开一个网页源，或把「研究设置」改成云端 / 本地 / 混合。'
      );
    }
    return new Error(`${what}没有可用的回答源：请检查本轮勾选的模型、CLI 或网页通道。`);
  }

  /**
   * 同一会话最近几轮（已截断）。
   *
   * 只作为结构化 context 交给模型源：网页页面本来就有自己的会话，通道会忽略它，
   * 用户的原话一个字不改。用于「+4」这类追问读懂上文。
   */
  private recentTurnsFor(conversation: Conversation): string[] {
    return this.deps.store.listMessages(conversation.conversationId)
      .filter(message => ['user', 'channel', 'synthesis'].includes(message.role) && message.channelId !== '__routing__')
      .slice(-8)
      .map(message => `${message.role}: ${(message.text ?? '').trim().slice(0, 800)}`)
      .filter(Boolean);
  }

  private async answerOrdinary(
    conversation: Conversation,
    question: string,
    options: RunOptions,
    pool: SubAgentPool,
    sink: ResearchSink
  ): Promise<void> {
    const config = this.effectiveConfig(conversation, options);
    const target = await this.pickDirectAnswerTarget(config, question, this.traceFor(conversation.conversationId) ?? undefined);
    if (!target) {
      throw this.noAnswerSourceError(config, '普通问答');
    }

    this.recordDirectRoute(conversation, target);
    await this.prepareDirectWebSession(conversation, target, options, pool, sink);
    // 网页自己会打开链接；模型 / CLI 看不到页面，必须把抓到的正文作为数据附上。
    const pageMaterial = target.kind === 'web' || conversation.intent !== 'extract'
      ? null
      : this.pageMaterialFor(conversation);
    const directQuestion = pageMaterial ? `${question}\n\n${pageMaterial}` : question;
    sink.join(target.agentId);
    sink.phase(target.agentId, 'asking', '直接回答');
    try {
      const recentTurns = options.followup ? this.recentTurnsFor(conversation) : [];
      const answer = await this.askStreaming(pool, target.agentId, {
        question: directQuestion,
        stage: options.followup ? 'followup' : 'initial',
        timeoutMs: 180_000,
        memory: this.memoryScopeFor(conversation, 'master-agent'),
        ...(recentTurns.length > 0 ? { context: recentTurns } : {})
      }, conversation);
      if (sink.cancelled()) return;
      sink.record(answer);
      sink.phase(target.agentId, 'answered', '已回答');
      this.finalizeAnalysis(conversation);
      conversation.status = 'answered';
      conversation.updatedAt = Date.now();
      this.save(conversation);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      sink.phase(target.agentId, 'failed', detail);
      throw error;
    }
  }

  /**
   * 计划模式：只生成会话计划并停止。
   *
   * 与普通问答共用选择回答源的入口，但不调用任何执行/写工具；模型输出只被
   * 解析成 ConversationPlanArtifact。没有可解析的计划时保留原始输出和错误，
   * 不把散文当成计划。
   */
  private async answerPlan(
    conversation: Conversation,
    question: string,
    options: RunOptions,
    pool: SubAgentPool,
    sink: ResearchSink
  ): Promise<void> {
    const config = this.effectiveConfig(conversation, options);
    const goal = options.plainQuestion?.trim() || question;
    const target = await this.pickDirectAnswerTarget(
      config,
      goal,
      this.traceFor(conversation.conversationId) ?? undefined
    );
    if (!target) {
      throw this.noAnswerSourceError(config, '计划');
    }

    this.recordDirectRoute(conversation, target);
    const previous = conversation.plan;
    const version = (previous?.version ?? 0) + 1;
    const planId = randomUUID();
    const turnId = this.deps.store.listMessages(conversation.conversationId)
      .filter(message => message.role === 'user')
      .at(-1)?.messageId ?? randomUUID();
    const scope = conversation.workspaceRoot
      ? `项目目录：${conversation.workspaceRoot}`
      : '未绑定项目；只做通用计划，不读写项目文件';
    const draft: ConversationPlanArtifact = {
      planId,
      version,
      conversationId: conversation.conversationId,
      turnId,
      status: 'draft',
      goal,
      scope,
      steps: [],
      risks: [],
      acceptance: [],
      rollback: [],
      evidenceRefs: this.planEvidenceRefs(conversation),
      createdAt: Date.now()
    };

    if (previous) {
      const superseded: ConversationPlanArtifact = {
        ...previous,
        status: 'superseded',
        supersededBy: planId
      };
      conversation.planHistory = [...(conversation.planHistory ?? []), superseded].slice(-20);
      this.deps.emit({
        type: 'plan.artifact.superseded',
        at: Date.now(),
        conversationId: conversation.conversationId,
        planId: previous.planId,
        supersededBy: planId
      });
    }
    conversation.plan = draft;
    conversation.updatedAt = Date.now();
    this.save(conversation);
    this.deps.emit({
      type: 'plan.artifact.started',
      at: Date.now(),
      conversationId: conversation.conversationId,
      plan: draft
    });
    this.deps.emit({ type: 'conversation.updated', at: conversation.updatedAt, conversation });

    await this.prepareDirectWebSession(conversation, target, options, pool, sink);
    sink.join(target.agentId);
    sink.phase(target.agentId, 'asking', '生成计划');

    try {
      const storedAttachmentMaterial = await this.storedAttachmentMaterialFor(conversation);
      const material = [
        this.engineeringMaterialFor(conversation),
        this.pageMaterialFor(conversation),
        storedAttachmentMaterial,
        options.attachmentMaterial ?? null,
        previous?.status === 'ready'
          ? `上一版计划（只作为修订依据）：\n${formatConversationPlan(previous)}`
          : null
      ].filter((item): item is string => Boolean(item?.trim())).join('\n\n');
      const prompt = buildConversationPlanPrompt({ goal, scope, material });
      // 计划输出是机器可读 JSON，不能像普通回答那样把原始流落进聊天气泡。
      // 进度由 channel.phase 和计划卡承担；完整原文仍写进轨迹证据。
      const answer = await pool.ask(target.agentId, {
        question: prompt,
        stage: options.followup ? 'followup' : 'initial',
        timeoutMs: 180_000,
        memory: this.memoryScopeFor(conversation, 'master-agent')
      });

      if (sink.cancelled()) {
        const cancelled: ConversationPlanArtifact = {
          ...draft,
          status: 'cancelled',
          completedAt: Date.now()
        };
        conversation.plan = cancelled;
        conversation.updatedAt = Date.now();
        this.save(conversation);
        this.deps.emit({
          type: 'plan.artifact.cancelled',
          at: Date.now(),
          conversationId: conversation.conversationId,
          plan: cancelled
        });
        this.deps.emit({ type: 'conversation.updated', at: conversation.updatedAt, conversation });
        return;
      }

      // 只记录「真实问过/答过」这一事实；原始 JSON 留在 plan.raw，不塞进聊天气泡。
      if (answer.threadUrl) {
        conversation.threads = { ...(conversation.threads ?? {}), [target.agentId]: answer.threadUrl };
      }
      if (!conversation.channels.includes(target.agentId)) conversation.channels.push(target.agentId);
      if (!conversation.answered?.includes(target.agentId)) {
        conversation.answered = [...(conversation.answered ?? []), target.agentId];
      }

      const parsed = parseConversationPlan(answer.text);
      const next: ConversationPlanArtifact = parsed.plan
        ? {
            ...draft,
            status: 'ready',
            goal: parsed.plan.goal || goal,
            scope: parsed.plan.scope || scope,
            steps: parsed.plan.steps,
            risks: parsed.plan.risks,
            acceptance: parsed.plan.acceptance,
            rollback: parsed.plan.rollback,
            evidenceRefs: this.planEvidenceRefs(conversation),
            completedAt: Date.now()
          }
        : {
            ...draft,
            status: 'failed',
            raw: answer.text,
            error: parsed.error ?? '计划解析失败',
            completedAt: Date.now()
          };

      conversation.plan = next;
      if (next.status === 'ready') {
        this.updateLastTurnDecision(conversation, { planId: next.planId, planVersion: next.version });
      }
      sink.phase(
        target.agentId,
        next.status === 'ready' ? 'answered' : 'failed',
        next.status === 'ready' ? '计划已生成' : next.error ?? '计划解析失败'
      );
      const message = this.addMessage(conversation, {
        role: 'system',
        text: formatConversationPlan(next)
      });
      this.traceFor(conversation.conversationId)?.record(answer, message.messageId);
      this.deps.emit({
        type: next.status === 'ready' ? 'plan.artifact.ready' : 'plan.artifact.failed',
        at: Date.now(),
        conversationId: conversation.conversationId,
        plan: next
      });
      conversation.status = 'answered';
      conversation.updatedAt = Date.now();
      this.save(conversation);
      this.deps.emit({ type: 'conversation.updated', at: conversation.updatedAt, conversation });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const failed: ConversationPlanArtifact = {
        ...draft,
        status: 'failed',
        error: detail,
        completedAt: Date.now()
      };
      conversation.plan = failed;
      conversation.updatedAt = Date.now();
      this.save(conversation);
      sink.phase(target.agentId, 'failed', detail);
      this.deps.emit({
        type: 'plan.artifact.failed',
        at: Date.now(),
        conversationId: conversation.conversationId,
        plan: failed
      });
      this.deps.emit({ type: 'conversation.updated', at: conversation.updatedAt, conversation });
      throw error;
    }
  }

  /**
   * 计划模式先做一次只读工程扫描：计划可以停在会话里，但不能凭空写。
   * 没有项目时清掉上一轮证据，避免拿别的项目冒充这一轮的计划依据。
   */
  private async preparePlanEvidence(conversation: Conversation, question: string): Promise<boolean> {
    if (!conversation.workspaceRoot) {
      if (conversation.engineeringEvidence || conversation.engineeringAnalysis || conversation.engineeringFileStats) {
        conversation.engineeringEvidence = undefined;
        conversation.engineeringAnalysis = undefined;
        conversation.engineeringFileStats = undefined;
        conversation.updatedAt = Date.now();
        this.save(conversation);
      }
      return true;
    }

    const trace = this.traceFor(conversation.conversationId);
    const scanStep = trace?.beginStep({
      stage: 'prepare',
      group: 'prepare',
      actorId: 'system',
      actorLabel: '工程扫描',
      sourceType: 'system',
      reason: 'plan.read-project',
      inputPreview: question
    });
    try {
      const scan = await mainCapabilities.execute<ProjectScan>(
        'project.scan',
        { root: conversation.workspaceRoot, question },
        {}
      );
      conversation.engineeringEvidence = scan.evidence;
      conversation.engineeringAnalysis = scan.analysis;
      conversation.engineeringFileStats = scan.fileStats ?? [];
      conversation.updatedAt = Date.now();
      this.save(conversation);
      trace?.endStep(scanStep, {
        status: 'ok',
        outputPreview: scan.summary,
        ...(scan.warnings.length > 0 ? { reason: scan.warnings.join('；') } : {}),
        refs: scan.evidence.map(item => ({
          kind: 'file',
          id: item.path,
          line: item.line,
          sha256: item.sha256
        })),
        meta: { evidence: scan.evidence.length, outputChars: scan.summary.length }
      });
      return true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      trace?.endStep(scanStep, { status: 'failed', error: { code: 'unknown', detail } });
      this.awaitUser(conversation, `没能读取工程目录（${detail}），这一轮不凭猜测写计划。`);
      return false;
    }
  }

  /** 计划引用的来源：真实回答过的通道、抓过的页面、读过的文件。 */
  private planEvidenceRefs(conversation: Conversation): string[] {
    const refs = new Set<string>();
    for (const id of conversation.answered ?? []) {
      if (id.trim()) refs.add(`channel:${id.trim()}`);
    }
    if (conversation.pageEvidence?.url?.trim()) refs.add(`page:${conversation.pageEvidence.url.trim()}`);
    for (const item of conversation.engineeringEvidence ?? []) {
      if (item.path?.trim()) refs.add(`file:${item.path.trim()}`);
    }
    for (const item of conversation.attachments ?? []) {
      if (item.path?.trim()) refs.add(`file:${item.path.trim()}`);
    }
    return [...refs].sort();
  }

  private async answerProjectAnalysis(
    conversation: Conversation,
    question: string,
    options: RunOptions,
    pool: SubAgentPool,
    sink: ResearchSink
  ): Promise<void> {
    const material = this.engineeringMaterialFor(conversation);
    if (!material) {
      await this.answerOrdinary(conversation, question, options, pool, sink);
      return;
    }
    const config = this.effectiveConfig(conversation, options);
    const target = await this.pickDirectAnswerTarget(config, question, this.traceFor(conversation.conversationId) ?? undefined);
    if (!target) {
      throw this.noAnswerSourceError(config, '工程分析');
    }

    this.recordDirectRoute(conversation, target);
    await this.prepareDirectWebSession(conversation, target, options, pool, sink);
    const attachments = conversation.attachments ?? [];
    const expertise = target.kind === 'web'
      ? { system: [], note: '', loaded: [] }
      : this.deps.expertiseFor?.({
          workspaceMode: conversation.workspaceMode,
          question
        }) ?? { system: [], note: '', loaded: [] };
    if (target.kind !== 'web') this.emitExpertiseLoaded(conversation, expertise);
    const pageMaterial = target.kind === 'web' || conversation.intent !== 'extract'
      ? null
      : this.pageMaterialFor(conversation);
    const sourceQuestion = pageMaterial ? `${question}\n\n${pageMaterial}` : question;
    const engineered = target.kind === 'web'
      ? buildWebOrchestrationQuestion(question, material)
      : buildEngineeringAnswerQuestion(sourceQuestion, material);
    const scope = {
      root: conversation.workspaceRoot ?? '',
      extraFiles: attachments.map(item => item.path)
    };
    const memory = this.memoryScopeFor(conversation, 'engineering');
    const generation = await this.deps.generationFor?.(scope.root).catch(() => null) ?? null;
    const search = createSearchContext({
      model: 'engineering',
      budget: DEFAULT_SEARCH_BUDGET,
      ...(generation !== null ? { generation } : {})
    });

    sink.join(target.agentId);
    sink.phase(target.agentId, 'asking', '读取工程证据后回答');
    try {
      const answer = target.kind === 'web'
        ? await this.askStreaming(pool, target.agentId, {
            question: engineered,
            stage: options.followup ? 'followup' : 'initial',
            timeoutMs: 180_000,
            memory
          }, conversation)
        : await this.askWithReadTool(target, {
            pool,
            question: engineered,
            system: [...engineeringAnswerSystem({ attachments: attachments.length }), ...expertise.system, ...engineeringToolSystem()],
            scope,
            sink,
            conversation,
            search,
            memory,
            announce: text => this.addMessage(conversation, { role: 'system', text }),
            ...(this.traceFor(conversation.conversationId)
              ? { trace: this.traceFor(conversation.conversationId)! }
              : {})
          });
      if (sink.cancelled()) return;
      sink.record(answer);
      sink.phase(target.agentId, 'answered', '工程分析完成');
      this.finalizeAnalysis(conversation);
      conversation.status = 'answered';
      conversation.updatedAt = Date.now();
      this.save(conversation);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      sink.phase(target.agentId, 'failed', detail);
      throw error;
    }
  }

  private async conduct(
    conversation: Conversation,
    master: ResearchRunner,
    question: string,
    options: RunOptions,
    pool: SubAgentPool,
    executorIds: ReadonlySet<string>
  ): Promise<void> {
    const conversationId = conversation.conversationId;
    const config = this.effectiveConfig(conversation, options);
    const trace = this.traceFor(conversationId);
    trace?.beginGroup('prepare', question);

    // 每一轮自己的提问条。`channels` 若跨轮累积，关掉的模型还会挂在条上
    // （上一轮的失败状态跟着回来），看起来像「保存后还在问」。网页侧栏清理
    // 靠 `threads` / `answered`，不靠这一轮的条。
    conversation.channels = [];
    this.save(conversation);

    const sink: ResearchSink = {
      join: (agentId: string) => {
        trace?.join({
          agentId,
          label: this.traceLabelOf(agentId),
          sourceType: this.traceSourceOf(agentId)
        });
        // Recorded before the ask, not after the answer: the strip above the
        // pane is how the user sees what is happening, and an agent being waited
        // on is the single most important thing to see. Recording it only on
        // success made a slow page look exactly like a hang.
        if (conversation.channels.includes(agentId)) return;
        conversation.channels.push(agentId);
        this.save(conversation);
      },
      record: (answer: SubAgentAnswer) => {
        this.touch(conversationId);
        // The address is what makes the web-side copy findable later. Recorded
        // with the message so a delete does not depend on the page still being
        // open on that thread — it usually is not.
        if (answer.threadUrl) {
          conversation.threads = { ...(conversation.threads ?? {}), [answer.agentId]: answer.threadUrl };
        }
        // Answered, which is not the same as asked: a channel that timed out
        // was still in `channels`, and pretending it produced something is what
        // made a delete warn about rows that were never created.
        if (!conversation.answered?.includes(answer.agentId)) {
          conversation.answered = [...(conversation.answered ?? []), answer.agentId];
        }
        const message = this.addMessage(conversation, {
          role: 'channel',
          channelId: answer.agentId,
          text: answer.text,
          ...(answer.reasoning ? { reasoning: answer.reasoning } : {})
        });
        this.save(conversation);
        trace?.record(answer, message.messageId);
        return message.messageId;
      },
      phase: (agentId, phase, detail) => {
        this.touch(conversationId);
        trace?.phase(agentId, phase, detail);
        this.deps.emit({
          type: 'channel.phase',
          at: Date.now(),
          conversationId,
          channelId: agentId,
          phase,
          detail
        });
      },
      delta: (agentId, chunk) => {
        this.touch(conversationId);
        this.deps.emit({
          type: 'answer.delta',
          at: Date.now(),
          conversationId,
          channelId: agentId,
          ...chunk
        });
      },
      // 进度流水账（编排理由、技能加载等）调用方已改走 trace.note；
      // sink.note 保留给失败/漂移这类需要用户看见的提示。
      note: text => {
        trace?.note(text);
        this.addMessage(conversation, { role: 'system', text });
      },
      status: status => {
        this.touch(conversationId);
        trace?.status(status);
        this.setStatus(conversation, status);
      },
      cancelled: () => this.cancelled.has(conversationId)
    };

    // 显式网页提取不能被普通问答直达分支跳过。
    await this.ensurePageEvidence(conversation, trace ?? undefined);

    // 计划模式：只产出会话计划，完成后停止；不建任务、不写文件。
    if (conversation.routing?.taskKind === 'plan') {
      if (!await this.preparePlanEvidence(conversation, options.plainQuestion ?? question)) return;
      await this.answerPlan(conversation, question, options, pool, sink);
      return;
    }
    // P0：普通问答直接选一个回答源，不进工程编排、方案评审或多模型汇总。
    if (conversation.routing?.taskKind === 'answer') {
      await this.answerOrdinary(conversation, question, options, pool, sink);
      return;
    }
    if (conversation.routing?.taskKind === 'engineering_analysis') {
      await this.answerProjectAnalysis(conversation, question, options, pool, sink);
      return;
    }

    // 只有网页主导 / 混合才建网页视图。
    // 云端 / 本地主导即使在知识空间也不碰页面——真机曾在云端问答里跑
    // prepare-web-views 卡 75 秒，轨迹却标成「网页视图」（2026-11-25）。
    const needsWebViews =
      config.executionMode === 'web' ||
      config.executionMode === 'hybrid';
    if (needsWebViews) {
      const prepareStep = trace?.beginStep({
        stage: 'prepare',
        group: 'prepare',
        actorId: 'system',
        actorLabel: '网页视图',
        sourceType: 'system',
        reason: 'prepare-web-views'
      });
      try {
        await this.deps.prepareWebViews?.();
        trace?.endStep(prepareStep, { status: 'ok' });
      } catch (error) {
        /* 建失败的通道在 available / ask 里各自报，不在这里吞掉整轮 */
        trace?.endStep(prepareStep, {
          status: 'failed',
          error: {
            code: 'unknown',
            detail: error instanceof Error ? error.message : String(error)
          }
        });
      }
    }

    // 追问要落在原来的网页会话里。光有 continuing（不重置）不够：应用重启、
    // 页面刷新或手动点过别处之后，页面可能停在首页，追问就会在站点侧新建
    // 一条会话。先按这条会话记下的 threadUrl 把页面带回去。
    const continuing = new Set(conversation.answered ?? []);
    const threads = conversation.threads ?? {};
    if (options.followup && Object.keys(threads).length > 0) {
      try {
        const result = await this.deps.restoreThreads?.(threads);
        for (const agentId of result?.restored ?? []) continuing.add(agentId);
        for (const item of result?.failed ?? []) {
          this.addMessage(conversation, {
            role: 'system',
            text: `没能回到 ${item.agentId} 上一次的网页会话（${item.detail}）；这一轮可能在新会话里继续。`
          });
        }
        // 刚导航回原会话的页面，就绪探测要几秒才通过；上一轮的回答有时也
        // 还没落定（generating 未回落）。提问名单是一次性筛的，这里不等，
        // 那些通道就会被静默排除，状态条永远「待命」——2026-11-06 真机
        // 复现过：三家只问了一家，另外两家连失败记录都没有。
        const restored = result?.restored ?? [];
        if (restored.length > 0 && this.deps.channelStatuses) {
          const deadline = Date.now() + 12_000;
          while (Date.now() < deadline) {
            const statuses = await this.deps.channelStatuses();
            const pending = restored.filter(id => !statuses.find(item => item.id === id)?.available);
            if (pending.length === 0) break;
            await new Promise(resolve => setTimeout(resolve, 700));
          }
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        this.addMessage(conversation, {
          role: 'system',
          text: `恢复原来的网页会话失败：${detail}；这一轮可能在新会话里继续。`
        });
      }
    }

    // 工程空间：多 agent 编排（本地+云端模型，混合档再加网页）读证据。
    // 2026-11-08 用户裁决，覆盖了同一天更早的「一个模型第一意见 + 一个网页
    // 第二意见、两份并列不汇总」。没有可用模型时返回 null，下面照旧走网页
    // 链路并已写过原因。
    // 知识空间的网页正文必须进第一手问题：网页自己会打开链接，模型/CLI
    // 看不到页面。只在汇总阶段附材料时，第一手回答会说「我没有网页工具」，
    // 用户看到的正是这句——真机已复现。
    const firstHandPageMaterial = this.pageMaterialFor(conversation);
    const firstHandQuestion = firstHandPageMaterial
      ? `${question}\n\n${firstHandPageMaterial}`
      : question;
    trace?.beginGroup('first', firstHandQuestion);
    const engineeringRound =
      conversation.workspaceMode === 'engineering'
        ? await this.researchEngineering(conversation, firstHandQuestion, pool, sink, options)
        : null;
    if (this.cancelled.has(conversationId)) return;

    // 追问的前文交给模型源；网页页面本来就有自己的会话，不需要也不接收这段。
    const recentTurns = options.followup ? this.recentTurnsFor(conversation) : [];
    const outcome =
      engineeringRound?.outcome ??
      (await master.research(
        {
          question: firstHandQuestion,
          followup: options.followup,
          ...(recentTurns.length > 0 ? { context: recentTurns } : {}),
          // Continuity is per answered channel, not per asked one. A channel that
          // failed last turn is not holding this conversation's thread, so a
          // follow-up has to start it clean — otherwise its answer arrives with
          // whatever unrelated history the page was left on.
          continuing,
          // 记忆作用域由会话决定；池层按成员来源决定注入或 skipped（网页不改原话）。
          memory: this.memoryScopeFor(conversation, 'master-agent')
        },
        sink
      ));

    if (this.cancelled.has(conversationId)) return;

    // 执行阶段（回答之后）：主导人做三件事——
    //   1. 汇总全部回答，写【结论/一致/分歧/存疑】；
    //   2. 从分歧里指定辩题（没有实质分歧就不辩）；
    //   3. 读辩论记录，给最终意见。
    //
    // 工程空间现在也走这一步：2026-11-08 裁决把工程默认改成多 agent 编排，
    // 编排的产物就是「汇总 → 交锋 → 最终意见」，不再让两份意见并列了事。
    // 工程编排的成员名单不按归属过滤，随编排计划一起传下去。
    let execution: ExecutionStageResult | null = null;
    execution = await this.runExecutionStage(
      pool,
      conversation,
      // 执行阶段用不含附件正文的原话：附件正文以材料身份出现，避免它被当成
      // 「用户的问题」里的一段附注，被汇总纪律排除在可用依据之外。
      options.plainQuestion ?? question,
      outcome,
      sink,
      executorIds,
      this.engineeringMaterialFor(conversation),
      this.pageMaterialFor(conversation),
      followUpBudget(config) > 0,
      engineeringRound?.orchestration ?? null,
      options.attachmentMaterial ?? null
    );
    if (this.cancelled.has(conversationId)) return;

    // P6 多轮自主研究：主导人指出「还缺什么」之后，把缺口再问一遍所有网页
    // 通道，然后让它更新汇总。默认 0 轮，所以默认行为与以前完全一致。
    const deepened = isSingleModelProfile(config.collaborationProfile)
      ? { rounds: 0, items: [], summaryText: null }
      : await this.deepenResearch(pool, master, conversation, question, outcome, execution, sink);
    if (this.cancelled.has(conversationId)) return;
    if (execution && deepened.summaryText) execution.summaryText = deepened.summaryText;

    // A channel that stayed silent is a fact the user needs. It used to be
    // dropped on the floor: two answers arrived out of three, the pane showed
    // two bubbles and no explanation, and the only way to learn that Gemini had
    // timed out was to reconstruct the round by hand.
    if (outcome.failures.length > 0) {
      this.addMessage(conversation, {
        role: 'system',
        text: `以下通道没有给出回答：${outcome.failures.join('；')}`
      });
    }

    // 融合引擎失败时保留原来的规则版综合，不抛错（ARCHITECTURE 11.9）。
    // 规则版本身已经是各通道回答的合成，降级后界面仍有东西可看。
    //
    // 工程编排也走融合：主导人的汇总要盖过规则版综合才落得进综合卡，所以
    // 这里需要一份 synthesis 作为容器（哪怕只有一位成员，也要有这个容器）。
    // 主导产物会把共识/分歧/缺口全部清空，规则版那套统计不会并列显示。
    trace?.beginGroup('synthesis');
    const synthesisStep = trace?.beginStep({
      stage: 'synthesis',
      group: 'synthesis',
      actorId: 'system',
      actorLabel: '综合',
      sourceType: 'system',
      reason: execution ? '主导产物 / 融合' : '规则版综合'
    });
    let synthesis = outcome.synthesis;
    const fusionFloor = engineeringRound?.orchestration ? 1 : 2;
    if (this.deps.fusionEnabled && outcome.answers.length >= fusionFloor) {
      try {
        const fused = synthesizeWithFusion(
          outcome.answers.map(answer => ({
            channelId: answer.agentId,
            messageId: outcome.messageIds?.get(answer.agentId) ?? '',
            text: answer.text
          })),
          { verdict: this.deps.verdictFor?.(conversationId) ?? undefined }
        );
        synthesis = fused.synthesis;
      } catch {
        // 故意不记日志刷屏：降级是正常路径，原来的 synthesis 还在。
      }
    }

    // 工程编排只有一位成员、或融合引擎没开时，上面不会产出 synthesis。但
    // 主导人照样写了汇总/最终意见——总不能因为缺个容器就把它的产物丢掉。
    // 造一个空壳，下面的主导产物会把内容填进去、把规则版结构清空。
    if (execution && !synthesis && engineeringRound?.orchestration) {
      synthesis = {
        consensus: [],
        disputed: [],
        unique: [],
        gaps: [],
        overlap: [],
        recommendation: '',
        degraded: false
      };
    }

    // 主导人的产物盖过默认综合：结论、以及「哪些一致、哪里有分歧」这套结构，
    // 都由读过全部回答的主导人来说，规则版那套不再并列展示。
    if (execution && synthesis) {
      const { lead, summaryText, topics, debate, verdictText, reasoning } = execution;

      const backend: NonNullable<Synthesis['fusion']>['backend'] =
        lead.kind === 'web' ? 'web' : lead.kind === 'local' ? 'local-model' : 'remote';
      const sourceLabel = engineeringRound?.orchestration ? '份编排成员的回答' : '份网页回答';
      const parts: string[] = [];
      parts.push(
        lead.auto
          ? `系统按「问题 + 答案质量」自动选 ${lead.label} 当主导人（${lead.reason ?? '本地模型判定'}）：它汇总了 ${outcome.answers.length} ${sourceLabel}`
          : `由主导人 ${lead.label} 汇总了 ${outcome.answers.length} ${sourceLabel}`
      );
      if (topics.length > 0) {
        parts.push(`它指定了 ${topics.length} 个辩题（${topics.join('；')}）`);
      } else {
        parts.push('回答之间没有需要辩的实质分歧，没有发起辩论');
      }
      if (debate) {
        parts.push(`辩论跑了 ${debate.rounds.length} 轮（${debate.status}）`);
      } else if (topics.length > 0) {
        parts.push('但辩论没有跑起来（归属成员不可用、引擎未就绪或等待超时），这一轮只给了汇总');
      }
      if (verdictText) parts.push('它读完辩论记录后给出最终意见');
      if (deepened.rounds > 0) {
        parts.push(
          `追加研究了 ${deepened.rounds} 轮：把主导人指出的 ${deepened.items.length} 个缺口重新问了一遍所有网页通道，并据此更新了汇总`
        );
      }

      // 汇总（辩前）与最终意见（辩后）各存一份。
      //
      // 以前这里是 `verdictText ?? summaryText`：辩论一跑成功，五段汇总就
      // 被最终意见整段顶掉，界面只剩最后那段话——用户看到的「分歧、辩论、
      // 总结都没了」就是这么来的。汇总里有【一致】【分歧】【存疑】【辩题】，
      // 最终意见里有对质疑的裁定，两者不是同一件东西，不能互相替代。
      const summary = summaryText?.trim() || null;
      const verdict = verdictText?.trim() || null;
      const text = summary ?? verdict;
      if (text) {
        synthesis = {
          ...synthesis,
          recommendation: text,
          ...(summary && verdict && verdict !== summary ? { finalOpinion: verdict } : {}),
          // 五段结构由主导人写，规则版那套不再并列。界面按五段分段显示。
          leadSummary: true,
          // 主导人给了结论，这一轮的结构也归它：五段里就有【一致】和【分歧】。
          // 规则版那套「共同提到 / 分歧 / 覆盖缺口 / 只有一个通道提到的」是按
          // 句子比对算出来的另一份判断，两者并存时界面就成了两张互相矛盾的
          // 结论——真机同一张卡片里，上面写着「没有实质性结论冲突」，下面却列
          // 着「分歧（3）」，而那三条是拿同一家的两句半截话凑的。一次只留一套。
          consensus: [],
          disputed: [],
          unique: [],
          gaps: [],
          overlap: [],
          // 「没有形成共识」说的是规则没能把句子对上，不适用于主导人读完全文
          // 之后写下的结论。
          degraded: false,
          fusion: synthesis.fusion
            ? {
                ...synthesis.fusion,
                backend,
                leadAgentId: lead.agentId,
                leadReason: lead.reason ?? undefined,
                leadAuto: lead.auto,
                debateId: debate?.debateId,
                debateTopics: topics.length > 0 ? topics : undefined,
                confidence: {
                  ...synthesis.fusion.confidence,
                  why: `${synthesis.fusion.confidence.why}；${parts.join('；')}`
                }
              }
            : synthesis.fusion
        };
      }
    }

    trace?.endStep(synthesisStep, {
      status: synthesis ? 'ok' : 'skipped',
      ...(synthesis
        ? {
            outputPreview: synthesis.recommendation,
            meta: {
              claims: synthesis.consensus.length + synthesis.disputed.length + synthesis.unique.length,
              disputes: synthesis.disputed.length,
              unique: synthesis.unique.length,
              gaps: synthesis.gaps.length,
              degraded: synthesis.degraded === true,
              ...(synthesis.leadSummary ? { leadSummary: true } : {}),
              ...(conversation.engineeringEvidence
                ? { evidence: conversation.engineeringEvidence.length }
                : {}),
              citations: outcome.answers.reduce((sum, answer) => sum + (answer.citations?.length ?? 0), 0),
              outputChars: synthesis.recommendation.length
            }
          }
        : { meta: { code: 'no-synthesis' } })
    });
    const debateForMessage = execution?.debate
      ? {
          status: execution.debate.status,
          rounds: execution.debate.rounds.map(round => ({
            index: round.index,
            phase: String((round as { phase?: unknown }).phase ?? ''),
            ...((round as { pending?: string[] }).pending ? { pending: (round as { pending?: string[] }).pending } : {}),
            messages: round.messages.map(message => ({
              author: message.author,
              kind: message.kind,
              text: message.text,
              ...(message.reasoning ? { reasoning: message.reasoning } : {})
            }))
          }))
        }
      : null;
    if (synthesis) {
      const message = this.addMessage(conversation, {
        role: 'synthesis',
        synthesis,
        text: synthesis.recommendation,
        ...(execution?.reasoning ? { reasoning: execution.reasoning } : {}),
        ...(debateForMessage ? { debate: debateForMessage } : {})
      });
      this.deps.emit({ type: 'synthesis.ready', at: Date.now(), conversationId, synthesis });
      void message;
    }

    this.finalizeAnalysis(conversation, synthesis);

    this.setStatus(conversation, 'answered');
  }

  /**
   * 回答收口时用真实产物回填 analysis.sources。
   *
   * 提交时 sources 必定为空（回答还没发生）；收口这一刻才有 answered 通道、
   * 抓回页面、读过的文件与 claim 引用。所有直答路径都要调用，不能只在有
   * 主导汇总的那条路径里做，否则普通知识问答会永远显示「没有来源」。
   */
  private finalizeAnalysis(conversation: Conversation, synthesis?: Synthesis | null): void {
    // 卡片是分析产物：只引用已有消息/页面/文件证据，不修改任务状态或验收。
    // 来自工程任务时记下任务与轮次归属，便于从卡片回到原任务。
    const task = conversation.taskId ? this.deps.store.getTask(conversation.taskId) : null;
    const previousCard = conversation.analysis?.cards?.[0] ?? null;
    // 没有 Synthesis（单源直答）时，真实回答本身就是发现：引用它的消息 id，
    // 不把「分析还在进行」写进一张已经结束的卡片。
    const answerMessages = this.deps.store.listMessages(conversation.conversationId)
      // 判定过程的 routing 消息不是回答，也不该成为卡片的「发现」。
      .filter(message => (message.role === 'channel' && message.channelId !== '__routing__') || message.role === 'synthesis')
      .slice(-4);
    const fallbackFindings = answerMessages
      .filter(message => (message.text ?? '').trim().length > 0)
      .map(message => ({
        text: message.text.trim().slice(0, 280),
        evidenceRefs: [`message:${message.messageId}`],
        confirmed: true
      }));
    const findings = synthesis
      ? [
          ...synthesis.consensus.map(claim => ({
            text: claim.text,
            evidenceRefs: claim.sources.map(source => `message:${source.messageId}`),
            confirmed: claim.sources.length > 0
          })),
          ...synthesis.unique.map(claim => ({
            text: claim.text,
            evidenceRefs: claim.sources.map(source => `message:${source.messageId}`),
            confirmed: claim.sources.length > 0
          }))
        ]
      : fallbackFindings;
    const openItems = synthesis
      ? [
          ...synthesis.disputed.map(item => `分歧：${item.topic}（${item.pivot}）`),
          ...synthesis.gaps.map(item => `待补：${item.topic}${item.why ? `（${item.why}）` : ''}`)
        ]
      : [];
    const sources = [
      ...(conversation.answered ?? []).map(channel => `channel:${channel}`),
      ...(conversation.pageEvidence?.url ? [`page:${conversation.pageEvidence.url}`] : []),
      ...(conversation.engineeringEvidence ?? []).map(item => `file:${item.path}:${String(item.line)}`)
    ];
    const card = conversation.analysis?.needed
      ? buildAnalysisCard({
          question: conversation.title,
          conclusion: synthesis?.finalOpinion
            ?? synthesis?.recommendation
            ?? (answerMessages.at(-1)?.text.trim().slice(0, 400))
            ?? (findings.length > 0 ? findings[0].text : '本轮没有形成结论。'),
          findings,
          openItems,
          sources,
          ownership: {
            conversationId: conversation.conversationId,
            ...(task
              ? {
                  taskId: task.taskId,
                  ...(task.runId ? { runId: task.runId } : {}),
                  ...(task.currentRoundId ? { roundId: task.currentRoundId } : {}),
                  ...(conversation.workspaceRoot ? { projectId: conversation.workspaceRoot } : {})
                }
              : conversation.workspaceRoot
                ? { projectId: conversation.workspaceRoot }
                : {})
          },
          ...(task && typeof task.goalVersion === 'number' ? { goalVersion: task.goalVersion } : {}),
          ...(task?.currentPlanId ? { planVersion: task.currentPlanId } : {}),
          at: Date.now(),
          previous: previousCard
        })
      : null;
    if (card) {
      // 卡片独立持久化：后续轮次改写 analysis 时不会丢历史卡片。
      conversation.analysisCards = mergeAnalysisCards(conversation.analysisCards ?? [], [card]);
    }
    const analysisProduct = collectAnalysisProduct({
      analysis: conversation.analysis,
      answeredChannels: conversation.answered,
      ...(conversation.pageEvidence?.url ? { pageUrl: conversation.pageEvidence.url } : {}),
      evidencePaths: conversation.engineeringEvidence?.map(item => item.path),
      claimMessageIds: synthesis
        ? [...synthesis.consensus, ...synthesis.unique]
            .flatMap(claim => claim.sources.map(source => source.messageId))
        : undefined,
      ...(card ? { cards: [card] } : {})
    });
    if (analysisProduct) conversation.analysis = analysisProduct;
  }

  /**
   * 执行阶段：主导人的三步。
   *
   * 1. 汇总——读完全部网页回答，写【结论/一致/分歧/存疑】，并点出【辩题】；
   * 2. 指定辩论——辩题非空、且有两位以上本地/云端辩手时，交由辩论子系统交锋；
   * 3. 获取辩论——主导人读辩论记录，给最终意见。
   *
   * 网页通道也能当主导：它读不到别人的页面，只能由我们把各家答案拼成一条
   * 消息发进去（页面上表现为用户说的第二段话）。所以网页主导会多花两次生成。
   *
   * 失败不抛：任何一步没成，都退回「有回答、有规则版综合」的状态，原因写进
   * 系统消息，用户能看到是谁没说话、卡在哪。
   */
  private async runExecutionStage(
    pool: SubAgentPool,
    conversation: Conversation,
    question: string,
    outcome: ResearchOutcome,
    sink: ResearchSink,
    executorIds: ReadonlySet<string>,
    /** 只在工程分析链路有值；第一手网页提问不受影响，见 start()。 */
    engineering: string | null = null,
    /** V2.1：extract 真正抓回来的网页正文；同样只进汇总，不进第一手提问。 */
    page: string | null = null,
    /** P6：要不要在汇总里多要一段【待补】。默认 false，单轮提示词不变。 */
    followUp = false,
    /** 工程空间的多 agent 编排计划：绕开知识空间的归属过滤。 */
    orchestration: EngineeringOrchestrationPlan | null = null,
    /**
     * 附件正文材料。和工程证据同级：用户亲手挑的文件原文，不是模型推测。
     * 只有这一问带了附件时才非空；空串按「没有」处理。
     */
    attachments: string | null = null
  ): Promise<ExecutionStageResult | null> {
    const config = normalizeExecutionConfig(conversation.executionConfig);
    const trace = this.traceFor(conversation.conversationId);
    const memoryScope = this.memoryScopeFor(
      conversation,
      orchestration ? 'engineering' : 'master-agent'
    );
    trace?.beginGroup('lead', question);
    const labels = new Map(outcome.channels.map(item => [item.agentId, item.label] as const));
    const answers = outcome.answers.map(answer => ({
      channelId: answer.agentId,
      label: labels.get(answer.agentId) ?? answer.agentId,
      text: answer.text
    }));
    // 参与记录在这里落：回答一收齐就成立，不依赖后面有没有汇总/辩论。
    // 只有一路回答时执行阶段会提前返回，但「这一轮谁参与了」仍然要可核对。
    {
      const participants = answers
        .filter(answer => answer.text.trim())
        .map(answer => ({
          participantId: answer.channelId,
          kind: this.ownershipSourceOf(answer.channelId) ?? 'web'
        }));
      if (participants.length > 0) {
        this.deps.emit({
          type: 'model.participation.observed',
          at: Date.now(),
          conversationId: conversation.conversationId,
          stage: 'answers',
          risk: participants.length > 1 ? 'L1' : 'L0',
          decisionId: `obs:${conversation.conversationId}:${String(Date.now())}`,
          maxExtraModels: 0,
          participants,
          excluded: [],
          reasons: ['回答收齐即记录；辩论阶段再按证据裁剪'],
          note: `本轮 ${String(participants.length)} 路回答`
        });
      }
      trace?.note(
        `参与记录（回答收齐）：${participants.map(item => item.participantId).join('、') || '无'}`
      );
    }

    // 知识空间：一份回答没有可汇总的分歧，也没有可辩的对象，跳过执行阶段。
    // 工程编排：哪怕只有一个可用成员也照常开（同一模型自辩），不再因
    // 「不足两位」跳过——这是归属规则里明确要求过的。
    if (answers.length < (orchestration ? 1 : 2)) return null;

    let lead = orchestration?.lead
      ? {
          agentId: orchestration.lead.agentId,
          label: orchestration.lead.label,
          kind: orchestration.lead.kind,
          auto: false,
          reason: orchestration.reason
        }
      : await this.resolveLead(config, question, answers, executorIds);
    if (!lead) {
      const ownership = ownershipOf(config, answers, executorIds, id => this.ownershipSourceOf(id));
      this.addMessage(conversation, {
        role: 'system',
        text: `${ownership.mode} 归属方式下没有可用成员；按归属规则不借用其他类型的成员，这一轮只保留网页回答与规则版综合。`
      });
      return null;
    }
    let isPage = lead.kind === 'web';
    let label = lead.label;

    // 第一轮答完才进入主导汇总；不再在对话里贴一段进度公告，
    // 通道条的第二轮 + leading 相位已经说明了这件事。
    trace?.note(
      lead.auto
        ? `第一轮回答已齐。系统选 ${label} 当主导人。`
        : `第一轮回答已齐。由主导人 ${label} 汇总。`
    );
    // 主导人第一轮往往已经答过；再问一次是汇总，不是「还没答上」。
    // 标成 leading，条上写「汇总中」，避免和第一轮的「提问中」混成一件事。
    // 主导汇总只允许这一人：先把其他人可能残留的 leading 清掉，免得第二轮
    // 条上同时出现好几个「汇总中」。
    // 相位必须先于 synthesizing：否则界面先看到空的「第二轮」卡，第一轮像被顶掉。
    for (const answer of answers) {
      if (answer.channelId === lead.agentId) continue;
      sink.phase(answer.channelId, 'answered', '第一轮已回答');
    }
    sink.phase(
      lead.agentId,
      'leading',
      lead.auto ? `自动选 ${label} 当主导人：汇总各家回答并指定辩题` : `${label} 当主导人：汇总各家回答并指定辩题`
    );
    this.setStatus(conversation, 'synthesizing');

    // —— 第一步：汇总 + 指定辩题 ————————————————————————————
    let summaryText: string | null = null;
    let summaryReasoning: string | null = null;
    let verdictReasoning: string | null = null;
    let leadStep: { turn: number; step: number } | undefined;
    // 材料与纪律只跟「问什么」有关，跟谁汇总无关，先算好放外面。
    // 附件、工程证据与网页正文都只在这里（执行阶段的汇总）追加，绝不进第
    // 一手网页问题。网页主导时同样拼进那一条用户消息，走既有的「把材料递
    // 进页面」机制，页面上第一段用户发言仍然只有原话。
    //
    // 附件排在最前：它是用户这一问亲手递过来的原文，优先级不低于程序扫描
    // 到的工程证据。真机 2026-11-09 的教训——附件排在问题里时，汇总会用
    // 工程证据把它否掉，用户看到的结论跟文件内容相反。
    const material = [attachments, engineering, page].filter(Boolean).join('\n\n') || null;
    // 任务类型决定汇总写法：比较要有对比，提取只依据正文。
    const taskKind: LeadTaskKind | undefined =
      conversation.intent === 'workspace' ? undefined : (conversation.intent as LeadTaskKind);

    // 主导人挂掉（额度用完 / 限流 / 区域限制）不该让整轮停在没有结论上：
    // 换本轮真正答出来的成员再汇总一次，最多再试两位，并如实写明换了谁。
    // 真机 2026-11-15：云端主导选中的 API 模型周额度 429，CLI 明明已答出内容，
    // 整轮却只剩一条回答、没有汇总与最终意见。
    const primaryLead = lead;
    const summaryTargets = [
      primaryLead,
      ...answers
        .filter(
          answer =>
            answer.channelId !== primaryLead.agentId &&
            answer.text.trim() &&
            // 只在同一归属里换人：本地主导不许拉网页来汇总，网页主导也不拉模型。
            // 归属规则管的是「用哪一类成员」，换人不能把它换掉。
            (this.ownershipSourceOf(answer.channelId) ?? 'web') === primaryLead.kind
        )
        .slice(0, 2)
        .map(answer => ({
          agentId: answer.channelId,
          label: answer.label,
          kind: this.ownershipSourceOf(answer.channelId) ?? ('cloud' as const),
          auto: false,
          reason: '原主导人没能完成汇总'
        }))
    ];

    for (const target of summaryTargets) {
      if (target !== lead) {
        lead = target;
        isPage = lead.kind === 'web';
        label = target.label;
        sink.note(`原主导人没能完成汇总，改由 ${label} 汇总。`);
        for (const answer of answers) {
          if (answer.channelId !== lead.agentId) {
            sink.phase(answer.channelId, 'answered', '第一轮已回答');
          }
        }
        sink.phase(lead.agentId, 'leading', `${label} 当主导人：汇总各家回答并指定辩题`);
      }
      try {
        // 附件与工程证据都是真实材料，必须明确写进纪律里。否则「只依据这些回答」
        // 会被理解为「不能引用用户给的文件」，出现真机那种「文件里明明写着，
        // 结论却说无法确定」。API 主导时这些句子进 system，网页主导时（页面不认
        // system）拼进同一条用户消息，两边口径一致。
        const materialInstructions = [
          ...(attachments
            ? ['【用户随这一问附上的文件】是用户亲手挑的本机文件原文，和各家回答一样是可引用的依据；文件里写明的事实（数字、行数、命令、清单）优先于任何人的推测。']
            : []),
          ...(engineering
            ? ['工程证据是本机真实读取到的文件片段，比网页回答里的推测更可靠；引用它时写明路径:行号。']
            : []),
          ...(attachments && engineering
            ? ['附件与工程证据冲突时，指出冲突本身（各自写了什么），不要默默采用其中一份。']
            : [])
        ];
        const baseQuestion = isPage
          ? inlineLeadInstructions(question, answers, { taskKind, material, followUp, extraInstructions: materialInstructions })
          : buildLeadSummaryQuestion(question, answers, { taskKind, material, followUp });
        leadStep = trace?.beginStep({
          stage: 'lead',
          group: 'lead',
          actorId: lead.agentId,
          actorLabel: label,
          sourceType: this.traceSourceOf(lead.agentId),
          reason: followUp ? '追加轮更新汇总' : '汇总',
          inputPreview: baseQuestion
        });
        const leadTask = {
          question: baseQuestion,
          stage: 'challenge' as const,
          // 网页主导要把一整段重新键入并等它写完，和第一次回答一样慢，给足时间。
          timeoutMs: isPage ? 180_000 : LEAD_SUMMARY_TIMEOUT_MS,
          // 只有 API 主导用得上 system；网页通道会忽略它。
          system: isPage ? undefined : [...leadSummarySystem(taskKind, followUp), ...materialInstructions],
          memory: memoryScope
        };
        const answer = isPage
          ? await pool.ask(lead.agentId, leadTask)
          : await this.askStreaming(pool, lead.agentId, leadTask, conversation);
        const text = rewriteSourceRefs(answer.text.trim(), answers);
        summaryText = text || null;
        if (answer.reasoning) summaryReasoning = answer.reasoning;
        trace?.endStep(leadStep, {
          status: summaryText ? 'ok' : 'skipped',
          usage: answer.usage ?? null,
          ...(answer.reasoning ? { reasoning: answer.reasoning } : {}),
          ...(typeof answer.firstTokenAt === 'number' ? { firstTokenAt: answer.firstTokenAt } : {}),
          ...(text ? { outputPreview: text } : {}),
          meta: text ? { outputChars: text.length } : { code: 'empty-summary' }
        });
        if (!summaryText) {
          sink.phase(lead.agentId, 'answered', '汇总未写出内容');
        } else {
          // 整段执行阶段都保持 leading：中途改成 answered，第二轮通道条会空掉，
          // 真机上看起来像「第二轮没有通道条」。细节文字区分进度即可。
          sink.phase(lead.agentId, 'leading', '汇总完成，继续执行阶段');
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        trace?.endStep(leadStep, {
          status: 'failed',
          error: { code: errorCodeOf(detail), detail }
        });
        sink.phase(lead.agentId, 'failed', detail);
        this.addMessage(conversation, { role: 'system', text: `主导人 ${label} 没能完成汇总：${detail}` });
      }
      if (summaryText) break;
    }
    if (!summaryText) {
      return { lead, summaryText: null, topics: [], debate: null, verdictText: null, reasoning: summaryReasoning };
    }

    // —— 第二步：指定辩论 ————————————————————————————————
    // 议题只能来自主导模型正文；不得用原问题或模板硬造辩论。
    const debateMode = isSingleModelProfile(config.collaborationProfile)
      ? 'off'
      : normalizeDebateMode(config.debateMode);
    let topics = parseTopics(summaryText);
    // 模型写了【辩题】段（哪怕写「无」）就以它为准；只有整段缺失时，
    // 才把存疑转成核查题兜底。明确说「无」还说辩，等于系统替模型决定。
    if (topics.length === 0 && !hasDebateTopicsSection(summaryText)) {
      const doubts = parseDoubts(summaryText);
      if (doubts.length > 0) topics = doubts.map(item => `核实：${item}`);
    }
    // debateMode=on 也绝不拿用户原问凑辩题——没有模型议题就只汇总。
    if (debateMode === 'off') topics = [];
    // 归属规则：辩手与主导人同属一类，网页主导绝不把本地/云端模型拉进来。
    // 只有一个成员也照样开（自辩），不再用「不足两位」跳过整场。
    const sourceOf = (id: string) => this.ownershipSourceOf(id);
    // 知识空间：归属规则限定主导人与辩手同类。工程编排：名单直接来自编排
    // 计划（本地 + 云端模型全进场），不按 executionMode 收敛成一类。
    const ownership = orchestration
      ? { mode: lead.kind === 'local' ? 'local' as const : 'cloud' as const, reason: orchestration.reason }
      : ownershipOf(config, answers, executorIds, sourceOf);
    let debaters = orchestration
      ? orchestration.debaters
      : debatersFor(ownership.mode, answers, executorIds, sourceOf);

    // 会话侧参与记录：只写「实际问了谁、谁没参与、为什么」，不按预算裁剪。
    // 会话没有工程计划，判不出 L0–L3；硬套等级会变成拍脑袋减员，所以这里先描述、不改派发。
    {
      // 会话侧 DMOCA：风险由本轮证据反推（回答数/辩题/存疑），再决定派发谁。
      // 减员一律带原因写进事件与轨迹，不静默砍人。
      const doubts = parseDoubts(summaryText).length;
      const risk = conversationRiskFromDebate({ answers: answers.length, topics: topics.length, doubts });
      const decision = decideParticipation({
        workId: conversation.conversationId,
        stage: topics.length > 0 ? 'debate' : 'summary',
        risk,
        candidates: debaters.map(id => ({ id, available: true }))
      });
      const before = debaters;
      debaters = dispatchedParticipantIds(decision, before);
      const observed = describeConversationParticipation({ answers, debaters, kindOf: sourceOf });
      this.deps.emit({
        type: 'model.participation.observed',
        at: Date.now(),
        conversationId: conversation.conversationId,
        stage: decision.stage,
        risk,
        decisionId: decision.decisionId,
        maxExtraModels: decision.maxExtraModels,
        participants: observed.participants,
        excluded: [...observed.excluded, ...decision.excluded],
        reasons: decision.reasons,
        note: observed.note
      });
      trace?.note(
        `参与记录（${risk}）：${observed.participants.map(item => item.participantId).join('、') || '无'}`
        + (observed.excluded.length + decision.excluded.length > 0
          ? `；未参与：${[...observed.excluded, ...decision.excluded].map(item => item.participantId).join('、')}`
          : '')
      );
    }

    let debate: Awaited<ReturnType<NonNullable<typeof this.deps.runDebate>>> = null;
    if (topics.length === 0) {
      trace?.note(`${label} 判断回答之间没有需要辩的实质分歧，这一轮只汇总。`);
    } else if (debaters.length === 0) {
      trace?.note(
        `${label} 列出了 ${topics.length} 个辩题（${topics.join('；')}），但${ownership.mode}归属方式下没有可用成员，这一轮只汇总。`
      );
    } else if (this.deps.runDebate) {
      trace?.note(`${label} 指定了 ${topics.length} 个辩题：${topics.join('；')}`);
      const debateStep = trace?.beginStep({
        stage: 'debate',
        group: 'debate',
        actorId: lead.agentId,
        actorLabel: label,
        sourceType: this.traceSourceOf(lead.agentId),
        reason: topics.join('；'),
        inputPreview: topics.join('；')
      });
      try {
        debate = await this.deps.runDebate({
          conversationId: conversation.conversationId,
          question,
          topics,
          seeds: answers.map(answer => ({ agentId: answer.channelId, label: answer.label, text: answer.text })),
          debaters,
          lead: { agentId: lead.agentId, label, kind: lead.kind },
          onProgress: info => {
            const suffix = info.stopReason ? `（${info.stopReason}）` : '';
            sink.phase(lead.agentId, 'leading', `辩论进行中：第 ${info.rounds + 1} 轮 · ${info.status}${suffix}`);
            if (info.snapshot) {
              this.deps.emit({
                type: 'debate.progress',
                at: Date.now(),
                conversationId: conversation.conversationId,
                debateId: info.debateId ?? '',
                status: info.status,
                rounds: info.snapshot,
                ...(info.stopReason ? { stopReason: info.stopReason } : {})
              });
            }
          },
          mode: config.executionMode,
          effectiveMode: ownership.mode,
          debateStrategy: config.debateStrategy,
          // 工程编排：主进程直接用这份名单组 LeadPlan，不再过 planLead 的
          // 归属收敛（那会把云端模型或本地模型按 executionMode 剔掉）。
          ...(orchestration
            ? { orchestration: { reason: orchestration.reason, warnings: [] as string[] } }
            : {})
        });
        trace?.endStep(debateStep, {
          status: debate ? (debate.status === 'completed' ? 'ok' : 'interrupted') : 'skipped',
          ...(debate ? { meta: { rounds: debate.rounds.length } } : {})
        });
        // 逐条发言也记成步：整场用时看不出「谁在第几轮慢」。
        if (debate) {
          for (const round of debate.rounds) {
            for (const message of round.messages) {
              const agentId = message.agentId ?? message.author;
              const messageStep = trace?.beginStep({
                stage: 'debate',
                group: 'debate',
                actorId: agentId,
                actorLabel: message.author,
                sourceType: this.traceSourceOf(agentId),
                reason: `第 ${round.index + 1} 轮 · ${message.kind}`,
                inputPreview: topics.join('；'),
                ...(debateStep ? { parentStep: debateStep.step } : {}),
                ...(typeof message.startedAt === 'number'
                  ? { startedAt: message.startedAt }
                  : typeof message.createdAt === 'number'
                    ? { startedAt: message.createdAt }
                    : {})
              });
              trace?.endStep(messageStep, {
                status: 'ok',
                ...(message.reasoning ? { reasoning: message.reasoning } : {}),
                ...(typeof message.endedAt === 'number'
                  ? { endedAt: message.endedAt }
                  : typeof message.createdAt === 'number'
                    ? { endedAt: message.createdAt }
                    : {}),
                outputPreview: message.text,
                meta: { rounds: round.index + 1, outputChars: message.text.length }
              });
            }
          }
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        trace?.endStep(debateStep, {
          status: 'failed',
          error: { code: errorCodeOf(detail), detail }
        });
        this.addMessage(conversation, { role: 'system', text: `辩论没能跑起来：${detail}` });
      }
    }

    // —— 第三步：获取辩论结果，给最终意见 ————————————————————
    let verdictText: string | null = null;
    if (debate && debate.rounds.length > 0) {
      const transcript = formatDebateTranscript(debate.rounds);
      sink.phase(lead.agentId, 'leading', '读辩论记录，给最终意见');
      const verdictStep = trace?.beginStep({
        stage: 'lead',
        group: 'lead',
        actorId: lead.agentId,
        actorLabel: label,
        sourceType: this.traceSourceOf(lead.agentId),
        reason: '读辩论记录'
      });
      try {
        const verdictTask = {
          question: buildVerdictQuestion(question, summaryText, transcript),
          stage: 'challenge' as const,
          timeoutMs: isPage ? 180_000 : LEAD_SUMMARY_TIMEOUT_MS,
          system: isPage ? undefined : LEAD_VERDICT_SYSTEM,
          memory: memoryScope
        };
        // 最终意见也要流式：辩论结束后这一段同样可能写很久，整段等会让界面
        // 看起来又卡住了。
        const answer = isPage
          ? await pool.ask(lead.agentId, verdictTask)
          : await this.askStreaming(pool, lead.agentId, verdictTask, conversation);
        const text = rewriteSourceRefs(answer.text.trim(), answers);
        verdictText = text || null;
        if (answer.reasoning) verdictReasoning = answer.reasoning;
        trace?.endStep(verdictStep, {
          status: verdictText ? 'ok' : 'skipped',
          usage: answer.usage ?? null,
          ...(answer.reasoning ? { reasoning: answer.reasoning } : {}),
          ...(typeof answer.firstTokenAt === 'number' ? { firstTokenAt: answer.firstTokenAt } : {}),
          ...(text ? { outputPreview: text } : {}),
          meta: text ? { outputChars: text.length } : { code: 'empty-verdict' }
        });
        sink.phase(
          lead.agentId,
          'answered',
          verdictText ? '最终意见完成' : '最终意见未写出内容'
        );
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        trace?.endStep(verdictStep, {
          status: 'failed',
          error: { code: errorCodeOf(detail), detail }
        });
        sink.phase(lead.agentId, 'failed', detail);
        this.addMessage(conversation, { role: 'system', text: `${label} 读辩论记录时没给出最终意见：${detail}` });
      }
    } else {
      // 没有辩论 / 最终意见：执行阶段到此结束，这才离开 leading。
      // 汇总刚写完就标 answered，第二轮条会空掉，辩论还没开。
      sink.phase(lead.agentId, 'answered', '汇总完成');
    }

    // —— 第四步：决策快照（P1-03）——————————————
    // 与工程评审同一套规则：决策必须钉住每个人的确定版本。会话里以前只有
    // 「谁参与过」的描述，同一模型改口后无法回答「最终结论引用的是哪一稿」。
    {
      const conclusion = (verdictText ?? summaryText ?? '').trim();
      if (conclusion) {
        const exchanges = [
          { author: lead.agentId, text: summaryText ?? '', roundIndex: 0, kind: 'summary' },
          ...(debate
            ? debate.rounds.flatMap(round =>
                round.messages.map(message => ({
                  author: message.agentId ?? message.author,
                  text: message.text,
                  roundIndex: round.index + 1,
                  kind: message.kind
                }))
              )
            : []),
          ...(verdictText
            ? [{ author: lead.agentId, text: verdictText, roundIndex: 999, kind: 'verdict' }]
            : [])
        ].filter(item => item.text.trim().length > 0);
        const recorded = conversationDecisionSnapshot({
          workId: conversation.conversationId,
          stage: topics.length > 0 ? 'debate' : 'summary',
          lead: { participantId: lead.agentId, text: summaryText ?? '' },
          peers: answers
            .filter(answer => answer.channelId !== lead.agentId)
            .map(answer => ({
              participantId: answer.channelId,
              text: answer.text,
              status: answer.text.trim() ? 'answered' as const : 'failed' as const
            })),
          exchanges,
          conclusion,
          completed: true
        });
        if (recorded.decision) {
          this.deps.emit({
            type: 'model.decision.snapshot',
            at: Date.now(),
            conversationId: conversation.conversationId,
            stage: topics.length > 0 ? 'debate' : 'summary',
            decision: recorded.decision,
            snapshot: recorded.snapshot,
            artifacts: recorded.artifacts,
            integrity: recorded.integrity,
            singleModel: recorded.singleModel
          });
        }
        if (!recorded.integrity.ok) {
          trace?.note(`决策快照校验未通过：${recorded.integrity.issues.join('；')}`);
        }
      }
    }

    return {
      lead,
      summaryText,
      topics,
      debate,
      verdictText,
      reasoning: [summaryReasoning, verdictReasoning].filter(Boolean).join('\n\n') || null
    };
  }

  /**
   * P6：追加研究。
   *
   * 主导人在【待补】里指出「还缺哪个事实」，这里把它变成一条发给**所有**
   * 网页通道的普通问题，拿回新回答，再让主导人把新回答并进汇总。最多跑
   * `followUpRounds` 轮，默认 0 轮（完全等于老行为）。
   *
   * 几条刻意的边界：
   * - 只补充事实，不重开辩论。辩论已经在第一轮跑过，为「补了一个数字」再辩
   *   一场是把成本翻倍而结论不变；需要辩的分歧第一轮就会列出来。
   * - 缺口只能来自主导人的【待补】。程序不按关键词猜「可能还想知道什么」——
   *   那是替用户定研究方向。
   * - 用户停手、没有新回答、汇总更新失败，都就地停下并写明原因，不把上一轮
   *   的结论当成「补充后」的结论。
   */
  private async deepenResearch(
    pool: SubAgentPool,
    master: ResearchRunner,
    conversation: Conversation,
    question: string,
    outcome: ResearchOutcome,
    execution: ExecutionStageResult | null,
    sink: ResearchSink
  ): Promise<{ rounds: number; items: string[]; budget: number; summaryText: string | null }> {
    const trace = this.traceFor(conversation.conversationId);
    const budget = followUpBudget(normalizeExecutionConfig(conversation.executionConfig));
    const stop = { rounds: 0, items: [], budget, summaryText: null };
    // 没有执行阶段就没有【待补】：单通道回答没有主导人，这一轮到此为止。
    if (budget <= 0 || !execution || !execution.summaryText) return stop;
    if (sink.cancelled()) return stop;

    const asked = new Set<string>();
    const items: string[] = [];
    let rounds = 0;
    let current = execution.summaryText;
    const isPage = execution.lead.kind === 'web';
    const memoryScope = this.memoryScopeFor(
      conversation,
      conversation.workspaceMode === 'engineering' ? 'engineering' : 'master-agent'
    );

    for (let round = 1; round <= budget; round += 1) {
      const found = parseFollowUps(current);
      const decision = decideFollowUp({
        round,
        budget,
        items: found,
        asked,
        cancelled: sink.cancelled()
      });
      if (!decision.go) {
        trace?.note(`追加研究在这里停下：${decision.reason}。`);
        break;
      }

      const fresh = found.filter(item => !asked.has(followUpKey(item)));
      for (const item of fresh) asked.add(followUpKey(item));
      items.push(...fresh);

      // 发出去的是普通问题：没有角色行，没有协议标记。页面上看到的应该是
      // 用户自己会问的那种句子。
      const followQuestion = buildFollowUpQuestion(question, fresh, round);
      trace?.note(followUpNote(round, budget, fresh));
      this.setStatus(conversation, 'collecting');

      trace?.beginGroup('followup', followQuestion);
      const followStep = trace?.beginStep({
        stage: 'followup',
        group: 'followup',
        actorId: 'system',
        actorLabel: '追加研究',
        sourceType: 'system',
        reason: `第 ${round} 轮追加研究`,
        inputPreview: followQuestion,
        meta: { rounds: round }
      });
      let roundOutcome: ResearchOutcome;
      try {
        roundOutcome = await master.research(
          {
            question: followQuestion,
            followup: true,
            // 第一轮答过的通道，页面里正拿着这条会话；不重置才能接着上一轮说。
            continuing: new Set(outcome.answers.map(answer => answer.agentId)),
            memory: memoryScope
          },
          sink
        );
        trace?.endStep(followStep, {
          status: roundOutcome.answers.length > 0 ? 'ok' : 'skipped',
          meta: { rounds: round }
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        trace?.endStep(followStep, {
          status: 'failed',
          error: { code: errorCodeOf(detail), detail }
        });
        this.addMessage(conversation, {
          role: 'system',
          text: `第 ${round} 轮追加研究没有拿到回答：${detail}。下面的结论仍然是上一轮的汇总。`
        });
        break;
      }
      if (sink.cancelled()) return { rounds, items, budget, summaryText: rounds > 0 ? current : null };
      if (roundOutcome.answers.length === 0) {
        this.addMessage(conversation, {
          role: 'system',
          text: `第 ${round} 轮追加研究没有通道回答，结论停在上一轮的汇总上。`
        });
        break;
      }

      // 合并进这一轮的答案集合：同一通道以最新回答为准，旧回答仍然留在消息里。
      for (const answer of roundOutcome.answers) {
        const index = outcome.answers.findIndex(item => item.agentId === answer.agentId);
        if (index >= 0) outcome.answers[index] = answer;
        else outcome.answers.push(answer);
      }
      // 失败行去重：一直掉登录的通道每一轮都会被记一次「本轮未参与提问」，
      // 真机上一句 DeepSeek 未登录在会话里出现了两次。同一句话只留一次。
      const knownFailure = new Set(outcome.failures);
      for (const failure of roundOutcome.failures) {
        if (knownFailure.has(failure)) continue;
        knownFailure.add(failure);
        outcome.failures.push(failure);
      }

      // 更新汇总：交给同一个主导人。标签沿用「观点A/B」，与第一轮一致。
      const tags = sourceTags(
        roundOutcome.answers.map(answer => ({ channelId: answer.agentId, label: answer.agentId, text: answer.text }))
      );
      const roundAnswers = roundOutcome.answers.map((answer, index) => ({
        channelId: answer.agentId,
        label: tags[index] ?? `观点${String(index + 1)}`,
        text: answer.text
      }));

      this.setStatus(conversation, 'synthesizing');
      trace?.beginGroup('lead', question);
      // 追加轮也只让这一位主导人进 leading，不能把第一轮其他人再标成汇总。
      sink.phase(execution.lead.agentId, 'leading', `第 ${round} 轮补充后更新汇总`);
      const updateStep = trace?.beginStep({
        stage: 'lead',
        group: 'lead',
        actorId: execution.lead.agentId,
        actorLabel: execution.lead.label,
        sourceType: this.traceSourceOf(execution.lead.agentId),
        reason: `第 ${round} 轮更新汇总`,
        meta: { rounds: round }
      });
      try {
        const followUpTask = {
          stage: 'challenge' as const,
          question: buildFollowUpSummaryQuestion({
            question,
            previousSummary: current,
            round,
            answers: roundAnswers,
            // 还有下一轮时继续要【待补】，最后一轮就不必再要了。
            followUp: round < budget
          }),
          timeoutMs: isPage ? 180_000 : LEAD_SUMMARY_TIMEOUT_MS,
          system: isPage
            ? undefined
            : [
                ...leadSummarySystem(undefined, round < budget),
                '这是追加研究之后的汇总更新：把新回答并进去，已经成立的部分不要重写；新回答推翻了什么，要明说。'
              ],
          memory: memoryScope
        };
        const answer = isPage
          ? await pool.ask(execution.lead.agentId, followUpTask)
          : await this.askStreaming(pool, execution.lead.agentId, followUpTask, conversation);
        const text = rewriteSourceRefs(answer.text.trim(), roundAnswers);
        trace?.endStep(updateStep, {
          status: text ? 'ok' : 'skipped',
          usage: answer.usage ?? null,
          ...(typeof answer.firstTokenAt === 'number' ? { firstTokenAt: answer.firstTokenAt } : {}),
          ...(text ? { outputPreview: text } : {}),
          meta: text ? { rounds: round, outputChars: text.length } : { code: 'empty-summary' }
        });
        if (text) {
          current = text;
          rounds += 1;
          sink.phase(execution.lead.agentId, 'answered', '汇总已更新');
        } else {
          sink.phase(execution.lead.agentId, 'answered', '汇总未写出内容');
          this.addMessage(conversation, {
            role: 'system',
            text: `${execution.lead.label} 这一轮没有给出更新后的汇总，结论停在上一版。`
          });
          break;
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        trace?.endStep(updateStep, {
          status: 'failed',
          error: { code: errorCodeOf(detail), detail }
        });
        sink.phase(execution.lead.agentId, 'failed', detail);
        this.addMessage(conversation, {
          role: 'system',
          text: `${execution.lead.label} 没能更新汇总：${detail}。下面仍然是上一轮的结论。`
        });
        break;
      }
    }

    return { rounds, items, budget, summaryText: rounds > 0 ? current : null };
  }

  /**
   * 谁当主导人。
   *
   * - 手动指定且名额合法：就用它；
   * - 网页/本地/云端：取该类型第一个可用成员；
   * - 混合：交给本地模型按「问题 + 答案质量」挑（挑不出来按回答完整度兜底）。
   *
   * 该模式没有可用成员时如实退回网页回答者，并在系统消息里说明，不假装
   * 「本地主导」成功了。
   */
  private async resolveLead(
    config: ConversationExecutionConfig,
    question: string,
    answers: ReadonlyArray<{ channelId: string; label: string; text: string }>,
    executorIds: ReadonlySet<string>
  ): Promise<{
    agentId: string;
    label: string;
    kind: 'web' | 'local' | 'cloud';
    auto: boolean;
    reason: string | null;
  } | null> {
    const sourceOf = (id: string) => this.ownershipSourceOf(id);
    const ownership = ownershipOf(config, answers, executorIds, sourceOf);
    // 归属规则：只在这一类成员里挑。这一类没人就如实不做执行阶段，不再
    // 偷偷退回网页回答者冒充「本地主导」。
    const pool = debatersFor(ownership.mode, answers, executorIds, sourceOf);
    if (pool.length === 0) return null;

    const labelOf = (agentId: string) =>
      answers.find(answer => answer.channelId === agentId)?.label ?? agentId;
    const fixed = config.leadAgentId;
    let agentId = fixed && pool.includes(fixed) ? fixed : pool[0];
    let reason: string | null = ownership.reason;


    return {
      agentId,
      label: labelOf(agentId),
      kind: ownership.mode,
      auto: config.executionMode === 'hybrid',
      reason
    };
  }

  private setStatus(conversation: Conversation, status: Conversation['status']): void {
    // 用户已经点了停止：此后到达的状态更新一律不写回去。
    // 原来是反过来的——cancel() 把状态改成已停止，可还在飞的那一轮随后又
    // 按自己的节奏写「收集中」，界面上就变成「点了停止，卡片又转起来」。
    if (this.cancelled.has(conversation.conversationId) && status !== 'cancelled') return;
    conversation.status = status;
    conversation.updatedAt = Date.now();
    this.save(conversation);
  }

  private save(conversation: Conversation): void {
    this.deps.store.upsertConversation(conversation);
    this.deps.emit({ type: 'conversation.updated', at: Date.now(), conversation });
  }

  /**
   * 有流式能力就用流式，没有就整段问。
   *
   * 增量按 50ms 合批再发：按 token 逐条 postMessage 会把 IPC 打成洪水，而界面
   * 需要的只是「看起来在动」。合批只影响显示，不影响最终消息与用量。
   */
  /**
   * 工程模式第一轮的流式：先按住工具请求。
   *
   * 模型可能只回一行 `{"tool":"fs.stat",…}`。在缓冲区出现第一个非 `{` 的字符
   * 之前，不发任何正文；一旦确认不是 JSON，再把攒下的整段一次放出去。这样既
   * 有流式，也不会让用户先看到一段 JSON 再看到回答。
   */
  private async askGuarded(
    pool: SubAgentPool,
    agentId: string,
    task: SubAgentTask,
    conversation: Conversation
  ): Promise<SubAgentAnswer> {
    if (!pool.askStream) return pool.ask(agentId, task);

    const conversationId = conversation.conversationId;
    let buffer = '';
    let released = false;
    const emit = (text: string, reasoning?: string) => {
      if (!text && !reasoning) return;
      this.deps.emit({
        type: 'answer.delta',
        at: Date.now(),
        conversationId,
        channelId: agentId,
        ...(text ? { text } : {}),
        ...(reasoning ? { reasoning } : {})
      });
    };

    try {
      const answer = await pool.askStream(agentId, task, chunk => {
        if (chunk.reasoning) emit('', chunk.reasoning);
        if (!chunk.text) return;
        if (released) {
          emit(chunk.text);
          return;
        }
        buffer += chunk.text;
        // 第一个非空字符不是 `{`，就可以确认这是正文，不是工具请求。
        if (notToolRequest(buffer)) {
          released = true;
          emit(buffer);
          buffer = '';
        }
      });
      if (!released && buffer && notToolRequest(buffer)) emit(buffer);
      this.deps.emit({ type: 'answer.delta', at: Date.now(), conversationId, channelId: agentId, done: true });
      return answer;
    } catch (error) {
      if (!released && buffer && notToolRequest(buffer)) emit(buffer);
      this.deps.emit({ type: 'answer.delta', at: Date.now(), conversationId, channelId: agentId, done: true });
      throw error;
    }
  }

  private async askStreaming(
    pool: SubAgentPool,
    agentId: string,
    task: SubAgentTask,
    conversation: Conversation
  ): Promise<SubAgentAnswer> {
    if (!pool.askStream) return pool.ask(agentId, task);

    const conversationId = conversation.conversationId;
    let pendingText = '';
    let pendingReasoning = '';
    let timer: NodeJS.Timeout | null = null;

    const flush = () => {
      if (!pendingText && !pendingReasoning) return;
      this.deps.emit({
        type: 'answer.delta',
        at: Date.now(),
        conversationId,
        channelId: agentId,
        ...(pendingText ? { text: pendingText } : {}),
        ...(pendingReasoning ? { reasoning: pendingReasoning } : {})
      });
      pendingText = '';
      pendingReasoning = '';
    };

    try {
      const answer = await pool.askStream(agentId, task, chunk => {
        if (chunk.reset) {
          flush();
          this.deps.emit({
            type: 'answer.delta',
            at: Date.now(),
            conversationId,
            channelId: agentId,
            text: chunk.text ?? '',
            reset: true
          });
          return;
        }
        pendingText += chunk.text ?? '';
        pendingReasoning += chunk.reasoning ?? '';
        if (timer) return;
        timer = setTimeout(() => {
          timer = null;
          flush();
        }, 50);
      });
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      flush();
      this.deps.emit({ type: 'answer.delta', at: Date.now(), conversationId, channelId: agentId, done: true });
      return answer;
    } catch (error) {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      flush();
      this.deps.emit({ type: 'answer.delta', at: Date.now(), conversationId, channelId: agentId, done: true });
      throw error;
    }
  }

  private addMessage(
    conversation: Conversation,
    input: Pick<ConversationMessage, 'role' | 'text'> & Partial<Pick<ConversationMessage, 'channelId' | 'synthesis' | 'reasoning' | 'debate' | 'turnSource' | 'references'>>
  ): ConversationMessage {
    const message: ConversationMessage = {
      messageId: randomUUID(),
      conversationId: conversation.conversationId,
      role: input.role,
      channelId: input.channelId,
      synthesis: input.synthesis,
      ...(input.reasoning ? { reasoning: input.reasoning } : {}),
      ...(input.debate ? { debate: input.debate } : {}),
      ...(input.turnSource ? { turnSource: input.turnSource } : {}),
      ...(input.references && input.references.length > 0 ? { references: input.references } : {}),
      text: input.text,
      at: Date.now()
    };
    this.deps.store.appendMessage(message);
    this.deps.emit({ type: 'message.added', at: message.at, message });
    // 用户消息落库后异步过一遍自动抽取。放旁路（不 await、异常在 service
    // 内捕获）——记忆坏了不能影响回答。
    if (input.role === 'user') this.extractMemoryAsync(conversation, message);
    return message;
  }

  /** 自动抽取的旁路入口。没有消息 id 或关闭记忆时什么都不做。 */
  private extractMemoryAsync(conversation: Conversation, message: ConversationMessage): void {
    const service = getMemoryService();
    if (!service || !service.getSettings().enabled) return;
    const identity = this.memoryIdentityFor(conversation);
    const proof = proofOfMemoryIdentity(identity);
    void Promise.resolve()
      .then(() =>
        service.extractMessage({
          conversationId: conversation.conversationId,
          messageId: message.messageId,
          text: message.text,
          role: 'user',
          ...(proof.projectId ? { projectId: proof.projectId, projectRoot: proof.projectRoot } : {}),
          ...(proof.workspaceId ? { workspaceId: proof.workspaceId } : {}),
          ...(conversation.taskId ? { sourceTaskId: conversation.taskId } : {})
        })
      )
      .catch(() => undefined);
  }

  private fail(conversation: Conversation, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    const duplicate = conversation.status === 'failed' && conversation.error === message;
    conversation.status = 'failed';
    conversation.error = message;
    conversation.updatedAt = Date.now();
    // 头部状态会滚动出视野：失败原因必须留在对话正文里，用户才能在原处读到
    // 哪个来源失败、为什么。重复的同一错误不再刷第二条。
    if (!duplicate) {
      const sources = conversation.channels.map(id => this.labelOf(id)).filter(Boolean).join('、');
      this.addMessage(conversation, {
        role: 'system',
        text: `本轮失败：${message}${sources ? `\n来源：${sources}` : ''}`
      });
    }
    this.save(conversation);
    this.traceFor(conversation.conversationId)?.endTurn({
      status: 'failed',
      reason: message,
      error: { code: errorCodeOf(message), detail: message }
    });
    this.deps.emit({ type: 'conversation.failed', at: Date.now(), conversationId: conversation.conversationId, error: message });
  }
}
