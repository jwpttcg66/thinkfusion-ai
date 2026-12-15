import type { ConversationAttachment } from './attachments';
import type { IntentKind } from './intent';
import type { TraceEntry } from './trace';
import type { PageEvidence } from './evidence';
import type { ModelRoute } from './model-route';
import type { DebateMode, TaskModeOverride, TaskRouting, WorkspaceMode } from './workspace';
import type { ConversationPlanArtifact } from './conversation-plan';
import type { ContextComponentEvent } from './context-component-events';
import { normalizeCollaborationProfile, type CollaborationProfile } from './execution-policy';

/**
 * 工程证据：一次工程分析里，**真实从磁盘读到过**的文件片段。
 *
 * 和 `Claim.evidence`（网页回答里的原话）是两件事：这里有确定路径、行号、
 * 内容指纹与读取时间，能回答「这条分析到底看没看代码」。刻意不存全文，
 * 只存展示需要的那几行；`sha256` 用来在复盘时确认当时读的是哪一版。
 */
export interface EngineeringEvidence {
  /** 相对授权根目录的路径。 */
  path: string;
  /** 片段起始行（1 起）。 */
  line: number;
  /** 读到的片段，最多几行。 */
  excerpt: string;
  /** 整个文件内容的 sha256，不是片段的。 */
  sha256: string;
  /** 文件 mtime（毫秒）。 */
  mtime: number;
  /** 读取时间（毫秒）。 */
  readAt: number;
  /** 为什么把这一段挑出来：命中了哪个关键词，或来自目录概览。 */
  why: string;
  /**
   * 只有点名文件（问题里写了它的路径或文件名）才有：整个文件多少行。
   * 片段只是几行，但「这个文件总共多少条记录」这类问题要靠它回答。
   */
  totalLines?: number;
  /** 只有点名文件超过单文件上限才有：实际只读了前 bytes 字节 / 文件共 totalBytes 字节。 */
  partial?: { bytes: number; totalBytes: number };
  /**
   * 只有点名文件才有：本机把整个文件读完之后的**结构统计**。
   *
   * 「标签各出现多少次 / 级别各多少条」这类聚合问题，模型对着几百行片段是数不准的
   * （大文件还只喂前 256 KB），所以由本机数好再给它——和 `totalLines` 同一个思路，
   * 只是从「多少行」扩到「标签、属性、级别各多少」。
   */
  structure?: FileStructureStats;
}

/** 点名文件的结构统计。全部是本机数出来的整数，不含任何推测。 */
export interface FileStructureStats {
  /** 真正参与统计的行数（末尾空行不计）。 */
  lines: number;
  /**
   * 标签怎么数的：`line-head` 是「时间戳+级别+logger- [标签]」的行首标签
   * （日志类文件的主流情况，正文里的方括号不算）；`bracket` 是全文所有方括号
   * （文件没有可识别的行首格式时的兜底）。
   */
  tagScope: 'line-head' | 'bracket';
  /** 方括号标签（不是 key=value 的那些，如 `[CarromStream]`），按次数降序，最多 24 种。 */
  tags: TagCount[];
  /** 标签总次数与种类数——精确值，不受上面 24 种截断影响。 */
  tagTotal: number;
  tagDistinct: number;
  /** 方括号属性标签 `[key=value]`，按 key 归并。 */
  attributes: AttributeStat[];
  attributeTotal: number;
  attributeDistinct: number;
  /** 时间戳后面第一个全大写词（日志级别）的分布。 */
  levels: TagCount[];
  /** 文件过大只统计了前缀时，注明覆盖范围。 */
  truncated?: { bytes: number; totalBytes: number };
}

export interface TagCount {
  value: string;
  count: number;
}

export interface AttributeStat {
  key: string;
  count: number;
  /** 这个 key 有多少种不同取值。 */
  distinct: number;
  /** 取值样本，最多 3 个（按次数降序）。 */
  samples: string[];
}

/**
 * A conversation is the unit the user actually thinks in: one question, some
 * answers, maybe a follow-up. It is deliberately not a "task" — a task in this
 * codebase means a plan that gets approved and executed, and most conversations
 * never produce one.
 */
export type ConversationStatus =
  | 'thinking'
  | 'collecting'
  | 'comparing'
  | 'synthesizing'
  | 'answered'
  | 'awaiting_user'
  | 'failed'
  | 'cancelled';

/** 一场辩论的轮次快照：随综合消息落盘，重开会话也能看到过程。 */
export interface DebateSnapshot {
  status: string;
  stopReason?: string;
  rounds: Array<{
    index: number;
    phase: string;
    /** 还在等发言的成员；空表示这一轮都回来了。 */
    pending?: string[];
    messages: Array<{ author: string; kind: string; text: string; reasoning?: string }>;
  }>;
}

/** 会话级目标：用户批准的长期目的，模型只能汇报进度，不能自己改。 */
export interface ConversationGoal {
  text: string;
  status: 'active' | 'paused' | 'blocked' | 'done';
  /** 最近一次更新它的人：user 或模型（模型只能更新状态）。 */
  updatedBy: 'user' | 'model';
  updatedAt: number;
}

/** 会话级任务板：挂在会话上，成员复用现有辩论/执行成员，不新建池。 */
/** 任务完成时附带的依据；没有依据的 done 会被任务板拒绝。 */
export interface TeamTaskEvidence {
  kind: 'execution_report' | 'test' | 'diagnostic' | 'commit' | 'note';
  /** 报告 id / 命令 / 提交 hash；note 可以为空。 */
  ref?: string;
  detail: string;
}

/**
 * 一轮用户提问的判定记录。
 *
 * 跨场景统一：知识/通用/工程都把「用户原话 → 判定来源与理由 → 计划/任务」记在
 * 同一个数组里，重新打开会话后能核对这一轮为什么这样处理。
 */
export interface ConversationTurnDecision {
  at: number;
  /** 用户原话；只截断存储，不改写。 */
  userText: string;
  workspaceMode: 'knowledge' | 'engineering';
  taskKind: string;
  source: 'user_selected' | 'rule' | 'model';
  reason: string;
  readsProject?: boolean;
  /** 这一轮产出/确认的会话计划版本。 */
  planId?: string;
  planVersion?: number;
  /** 这一轮进入的工程任务。 */
  taskId?: string;
}

export interface ConversationTeamTask {
  id: string;
  title: string;
  detail?: string;
  /** 已有参与者 id；不认识的 id 在写入前就会被拒。 */
  assignee?: string;
  status: 'todo' | 'doing' | 'done' | 'blocked';
  /** 最近一次状态说明；一句话，别写成日志。 */
  note?: string;
  /**
   * 必须先完成的任务 id。创建时逐个校验存在；开工/完成前再检查。
   * 老任务没有这个字段，按「无依赖」处理。
   */
  dependsOn?: string[];
  /**
   * CAS 版本号。每次 update 加一；调用方必须带 expectedRevision，
   * 拿旧版本覆盖会得到 CAS_CONFLICT。老任务没有这个字段，按 1 处理。
   */
  revision?: number;
  /** 只读任务可以共享工作区；write 任务同一工作区同时只能有一个 doing。 */
  mode?: 'read' | 'write';
  /** 这条任务允许动的目录；write 任务用它做串行隔离。 */
  workspace?: string;
  claimedBy?: string;
  startedAt?: number;
  finishedAt?: number;
  /** 完成依据；done 时至少一条，最多保留 50 条。 */
  evidence?: TeamTaskEvidence[];
  createdAt: number;
  updatedAt: number;
}

export type TurnSourceKind = 'web' | 'cli' | 'cloud' | 'local';

/**
 * 本轮点名的一个来源。
 *
 * 全局启用只决定能不能被点名；它不持久化到会话执行配置里，发送成功后本轮
 * 覆盖即失效，下一轮回到会话原设置。
 */
export interface TurnSource {
  kind: TurnSourceKind;
  id: string;
  label?: string;
}

/** 用户在回答卡上「引用到输入框」带出的材料。只附正文与来源，不重放整个回答。 */
export interface ConversationReference {
  sourceMessageId?: string;
  sourceLabel: string;
  text: string;
}

export interface Conversation {
  permissionPreset?: string;
  conversationId: string;
  /**
   * 一次连续执行过程的身份；新用户请求启动新 runId，暂停/恢复复用。
   * 不等于 conversationId；老会话没有该字段。
   */
  runId?: string;
  /** 当前上下文版本；LT-P0 只定义，未接线。 */
  contextId?: string;
  /** 最近一次已提交的上下文检查点；LT-P0 只定义，未接线。 */
  checkpointId?: string;
  /** 与 checkpointId 一起构成 Journal 活动指针；LT-P0 只定义。 */
  activeRunId?: string;
  /** First line of the first message, trimmed — the sidebar needs a label. */
  title: string;
  /** 会话目标；没有就是没有，不默认编一个。 */
  goal?: ConversationGoal;
  /** 会话任务板。 */
  teamTasks?: ConversationTeamTask[];
  /** 这次协作声明的成员（必须是已有参与者 id）。 */
  teamMembers?: string[];
  /**
   * 成员树：成员 id → 上级成员 id。只记录显式声明的关系；
   * 没有父级的成员不出现在这里（不是「父级为空」的假节点）。
   */
  teamParents?: Record<string, string>;
  intent: IntentKind;
  /** Why the router chose that intent. Kept so routing can be argued with. */
  intentReason: string;
  /**
   * 第5项：这条问题最终交付什么（answer 直答 / implementation 进实施）。
   * 由统一入口 resolveWorkItem 算出并记录，供 UI 解释「为什么这条没走工程实施」。
   * 老会话没有这个字段，读取方按 intent + workspaceMode 现算，不写迁移。
   */
  deliverable?: 'answer' | 'plan' | 'implementation';
  /**
   * 第5项：分析阶段的产物与移交建议。
   *
   * 提交时由 resolveWorkItem 声明（needed / recommendation，sources 为空，因为此时
   * 回答还没发生）；回答收口时由 collectAnalysisProduct 用真实来源回填 sources
   * （回答通道 / 抓取页面 / 读过的文件 / claim 引用）。
   * recommendation 只是建议，是否进实施由用户确认或明确的实施动词决定——分析不能自行升格。
   * 老会话没有这个字段，读取方按 intent + workspaceMode 现算，不写迁移。
   */
  analysis?: import('./work-item').WorkItemAnalysis;
  /**
   * 问题分析卡片（持久化的只读产物）。
   *
   * 与 `analysis` 分开：`analysis` 是这一轮的声明与来源，会被下一次分流重写；
   * 卡片是历史产物，后续普通问答不能把它抹掉。
   */
  analysisCards?: import('./analysis-card').AnalysisCard[];
  /**
   * 会话级计划产物：本轮明确「只做计划」时生成，完成后停止，不建任务。
   * `plan` 是最近一版；旧版本保留在 `planHistory` 并标 superseded。
   */
  plan?: ConversationPlanArtifact;
  planHistory?: ConversationPlanArtifact[];
  /** 每轮判定记录（最多 30 条）；老会话没有，读取方按空数组处理。 */
  turnDecisions?: ConversationTurnDecision[];
  /**
   * 这条会话是「直接辩论」建出来的：没有第一轮问答，五段进度条不适用。
   * 老会话没有这个字段，按普通问答处理。
   */
  debateOnly?: boolean;
  status: ConversationStatus;
  /**
   * Channels that were asked in this conversation, in the order they were asked.
   *
   * Asked, not answered. A channel is listed here from the moment the question
   * is handed to it, so the strip above the pane can show a page being waited
   * on. That is also why this list is *not* the delete list: a channel that
   * timed out never created anything on its site, and warning that its copy has
   * to be removed by hand would send the user looking for a row that does not
   * exist.
   */
  channels: string[];
  /**
   * Channels that actually produced an answer in this conversation.
   *
   * The difference from `channels` is the whole point: `answered` is what may
   * exist on the sites, so it is what a delete has to report on, and it is what
   * a follow-up may continue without resetting the page. Absent on conversations
   * written before this field existed — readers treat a missing list as "we
   * cannot tell", which is the same as `threads` being empty.
   */
  answered?: string[];
  /**
   * Where each channel kept this conversation on its own site.
   *
   * `channelId → page URL` right after that channel answered. Deleting the
   * conversation uses it to find the same row in the site's own sidebar, and
   * the row's address is the only thing that identifies it without guessing
   * from a title — two conversations called 「3+5」 are not distinguishable by
   * text, and deleting the wrong one is not recoverable.
   *
   * Absent for channels that never answered, and empty for conversations that
   * predate this field. They fall back to leaving the page on a new chat.
   */
  threads?: Record<string, string>;
  /** Set only when the intent was `workspace`: the execution task behind it. */
  taskId?: string;
  createdAt: number;
  updatedAt: number;
  error?: string;
  /**
   * 这一轮用哪些模型来源。老会话没有这个字段，读的时候一律走
   * `normalizeExecutionConfig()`，不要直接访问。
   */
  executionConfig?: ConversationExecutionConfig;
  /**
   * CLI 来源的续聊会话 id。按来源 id 保存；网页复用 threads，模型来源用
   * 同一来源的历史问答材料。没有会话就如实新开，不冒充续聊。
   */
  sourceSessions?: Record<string, string>;
  /**
   * V2.1 工作空间。老会话没有这个字段，读的时候按知识空间处理——历史会话
   * 不因为升级就变成工程会话，也不要求用户补选项目。
   */
  workspaceMode?: WorkspaceMode;
  /** 工程空间绑定的项目根目录。只有工程会话才写。 */
  workspaceRoot?: string;
  /**
   * 这条会话归在哪个工作区（`WorkspaceEntry.workspaceId`）。
   *
   * 和 `workspaceRoot` 分开：知识会话也属于某个工作区，但它不读目录。
   * 老会话没有这个字段，侧栏按 `workspaceRoot` 找同目录的工作区，找不到就
   * 放进「未分组」——升级不会把历史会话变成看不见的东西。
   */
  workspaceId?: string;
  /** 这一轮的路由结果。存下来是为了「识别结果可见、可追溯」。 */
  routing?: TaskRouting;
  /** 工程分析真的读到过的文件片段。 */
  engineeringEvidence?: EngineeringEvidence[];
  /**
   * 这一轮扫描到的每个文本文件的行数与字节数，由本机直接算出。
   *
   * 必须跟证据一起存：材料是执行阶段现拼的，不存下来「213 行」就在扫描结果
   * 里活不过一轮——真机 2026-11-09 因此出现「第一手答了 213 行、汇总写成
   * 无法确定」。
   */
  engineeringFileStats?: Array<{ path: string; lines: number; bytes: number }>;
  /**
   * 这条会话里用户用「＋ · 添加文件」带过的文件（只存引用，不存正文）。
   *
   * 存下来是为了「＋ · 引用对话中的文件」能列出来：追问时用户不会把同一份
   * CSV 再挑一遍，但「刚才那份数据」到底指哪个文件必须说得清。正文在发送
   * 那一刻重新读盘，所以文件改了就是新内容，不会被旧副本骗过去。
   */
  attachments?: ConversationAttachment[];
  /**
   * V2.1：这一轮的结构关系（符号索引 / 调用点 / 模块依赖 / 变更影响）。
   *
   * 和 `engineeringEvidence` 一起存，而不是每次现算：分析是在提问那一刻基于
   * 当时读到的文件算的，汇总时再算一遍会得到另一份行号。存下来也让「主导人
   * 到底看到了什么」可以事后核对。
   */
  engineeringAnalysis?: string;
  /**
   * V2.1：`extract` 意图里用户点名的那个地址。
   *
   * 存在会话上而不是每次现算，是因为追问时用户不会再说一遍链接，而「这条会话
   * 到底读的是哪一页」必须能回答。
   */
  extractUrl?: string;
  /**
   * 真正抓回来的那一页正文。
   *
   * 只在抓取成功时存在。没有它时界面不该假装做过提取——那会变成「让模型凭
   * 常识讲这个网站」。正文只在主导人汇总时作为材料出现，不进第一手提问。
   */
  pageEvidence?: PageEvidence;
  /**
   * V2.1：这一轮用哪些模型、为什么（Model Router，产品定义第 8 节）。
   *
   * 路由是在提问之前算的，所以它记录的是**决定**，不是事后统计；真的问了谁
   * 仍以 `channels` / `answered` 为准。两者对不上时界面要能看出来。
   */
  modelRoute?: ModelRoute;
}

export type MessageRole = 'user' | 'channel' | 'synthesis' | 'system';

export interface ConversationMessage {
  messageId: string;
  conversationId: string;
  role: MessageRole;
  /** Present for `channel` messages: which agent said it. */
  channelId?: string;
  /** Present for `synthesis` messages: the structured result, JSON-encoded on disk. */
  synthesis?: Synthesis;
  text: string;
  /** 模型返回的推理内容；没有就不写。界面折叠显示，不混进答案。 */
  reasoning?: string;
  /** 用户消息：这一轮显式点名的来源。只在当轮生效，成功后清除草稿。 */
  turnSource?: TurnSource;
  /** 用户消息：这一轮从已有回答引用到输入框的材料。 */
  references?: ConversationReference[];
  /** 只有 synthesis 消息有：这一轮的辩论过程。 */
  debate?: DebateSnapshot;
  /**
   * 只有「直接辩论」落盘的那条消息有：这场辩论的 id，用来取五档结论。
   * 会话内自动辩论的 id 在 `synthesis.fusion.debateId` 上，不重复存。
   */
  debateId?: string;
  at: number;
}

/**
 * 把主进程推来的消息并入界面列表。
 *
 * `submit()` 会先放一条本地占位气泡，让工程提交那几十秒里用户立刻看到自己问了什么；
 * 主进程落库后同一句话又会以 `message.added` 推过来一次。两条 messageId 不同，
 * 直接 append 就会出现两个一模一样的「你」，而且要等提交 IPC 返回才会被 seeded
 * 覆盖掉——工程任务这段等待很长，看起来就是界面重复且卡住。
 *
 * 同一会话、同角色、同文本时把占位换成落库消息，不新增气泡。真正的连续两次
 * 同文提问不会被误合并：第一次落库后 messageId 已是 uuid，不再以 pending- 开头。
 */
export function mergeConversationMessage(
  list: readonly ConversationMessage[],
  incoming: ConversationMessage
): ConversationMessage[] {
  if (list.some(item => item.messageId === incoming.messageId)) return [...list];
  if (incoming.role === 'user' && list.length > 0) {
    // 只认列表末尾那条占位：submit() 每次提交都用单条占位重置列表，
    // 因此「末尾 + 同文 + pending-」才是本次提问的落库回执。若前面还有
    // 一条已落库的同文消息，那是上一次真的问过同样的话，不能并掉。
    const index = list.length - 1;
    const tail = list[index];
    if (tail.role === 'user' && tail.text === incoming.text && tail.messageId.startsWith('pending-')) {
      const next = [...list];
      next[index] = incoming;
      return next;
    }
  }
  return [...list, incoming];
}

// ---------------------------------------------------------------------------
// research/v1 — the structure the app derives. No model is asked to emit this.
// ---------------------------------------------------------------------------

export interface Claim {
  text: string;
  /** Which channel messages said it. Empty `evidence` means it is an assertion. */
  sources: Array<{ channelId: string; messageId: string }>;
  evidence: string[];
}

export interface Dispute {
  /** The thing being disagreed about, in a few words. */
  topic: string;
  positions: Array<{ channelId: string; stance: string }>;
  /** The sentence pair that actually diverges — the part worth reading. */
  pivot: string;
}

export interface Gap {
  topic: string;
  why: string;
}

export interface Synthesis {
  consensus: Claim[];
  disputed: Dispute[];
  unique: Claim[];
  gaps: Gap[];
  /**
   * Subject matter every channel touched on, whether or not any sentence lined
   * up. Lets the UI show that two answers are comparable even when the rules
   * could not pair a single sentence.
   */
  overlap?: string[];
  recommendation: string;
  /**
   * 这段结论，以及「哪些一致、哪里有分歧」这套结构，都是主导人读过全部回答
   * 之后写的。置位时规则版那几段（共识/分歧/缺口/共同提到）已经清空，界面
   * 只该显示主导人这一段。
   *
   * 单独立一个字段，而不是靠 `fusion.leadAgentId` 推：没有融合报告时
   * （`fusion` 为空）照样要能说清这段字是谁写的。
   */
  leadSummary?: boolean;
  /**
   * 主导人读完辩论记录后给的最终意见。
   *
   * 和 `recommendation` 分开存：那是辩论**前**的五段汇总（结论/一致/
   * 分歧/存疑/辩题），这是辩论**后**的判断。以前用最终意见直接覆盖汇总，
   * 结果综合卡里只剩下最后一段话——分歧、答辩过程、辩题都看不见了。
   *
   * 可选：没有辩论的轮次、以及老会话都没有这个字段。
   */
  finalOpinion?: string;
  /**
   * True when the answers could not be segmented into claims and the result is
   * just the answers side by side. The UI must say so rather than present it as
   * a real synthesis.
   */
  degraded?: boolean;
  /**
   * Phase I 的融合报告摘要。可选字段：老数据、规则版综合都没有它，
   * 界面读不到就按原来的卡片显示，不需要数据迁移。
   */
  fusion?: {
    /**
     * 谁算的这份综合：
     * - `local`：本地规则（按句子比对，不联网）
     * - `local-model`：本地模型（Ollama 读完各家回答后归纳）
     * - `remote`：远程大模型 API
     * - `web`：一位网页通道当主导，读完全部回答后给的评判
     * 四种产物必须能分辨，否则「结论是模型说的还是规则说的」说不清。
     */
    backend: 'local' | 'local-model' | 'remote' | 'web';
    finalDecision: string | null;
    undetermined: boolean;
    confidence: { level: 'low' | 'medium' | 'high'; why: string };
    rejected: Array<{ text: string; why: string }>;
    unresolvedQuestions: Array<{ question: string; why: string }>;
    evidenceCount: number;
    relationCount: number;
    debateId?: string;
    /** 这一轮由谁主导；自动选择时 leadAuto 为真、leadReason 说明为什么。 */
    leadAgentId?: string;
    leadReason?: string;
    leadAuto?: boolean;
    /** 主导人指定的辩题；没有实质分歧时为空，这一轮就不辩。 */
    debateTopics?: string[];
    limits: string[];
  };
}

// ---------------------------------------------------------------------------
// Events (main -> renderer)
// ---------------------------------------------------------------------------

/**
 * 通道条上的阶段。
 *
 * `leading` 与 `asking` 必须分开：主导人第一轮答完后还要再问一次做汇总，
 * 若仍标成 `asking`，条上会写「提问中」而卡片里已经有回答——看起来像
 * 「答完了还在问」，其实是在汇总。
 */
export type ChannelPhase = 'resetting' | 'asking' | 'leading' | 'answered' | 'failed' | 'busy';

export type ConversationEvent = { at: number } & (
  | { type: 'conversation.created'; conversation: Conversation }
  | { type: 'conversation.updated'; conversation: Conversation }
  | { type: 'plan.artifact.started'; conversationId: string; plan: ConversationPlanArtifact }
  | { type: 'plan.artifact.ready'; conversationId: string; plan: ConversationPlanArtifact }
  | { type: 'plan.artifact.failed'; conversationId: string; plan: ConversationPlanArtifact }
  | { type: 'plan.artifact.cancelled'; conversationId: string; plan: ConversationPlanArtifact }
  | { type: 'plan.artifact.superseded'; conversationId: string; planId: string; supersededBy: string }
  /** Emitted by whoever deletes, so every open list drops the row. */
  | { type: 'conversation.deleted'; conversationId: string }
  | { type: 'message.added'; message: ConversationMessage }
  /** 技能正文或插件工具真实参与本轮上下文；主对话按 `at` 插入旁注。 */
  | ContextComponentEvent
  | { type: 'channel.phase'; conversationId: string; channelId: string; phase: ChannelPhase; detail?: string }
  /**
   * 流式增量。只对能观察输出的本地/云端 Provider 发；网页通道没有流。
   *
   * 发的是**增量**，不是累计全文：调用方按 channelId 追加。`done` 只表示
   * 这一路写完了，消息落盘后由 `message.added` 接替，界面不能靠 done 清屏——
   * 否则最后一两个字会在落盘前消失。
   */
  /**
   * 辩论进行中的轮次快照。辩手发言一条条追加，界面据此显示「谁在第几轮说了什么」，
   * 而不是只挂一句「第 N 轮 · running」。
   */
  | {
      type: 'debate.progress';
      conversationId: string;
      debateId: string;
      status: string;
      rounds: Array<{
        index: number;
        phase: string;
        /** 还在等发言的成员；直接辩论的实时面板靠它显示「等待谁」。 */
        pending?: string[];
        messages: Array<{ author: string; kind: string; text: string; reasoning?: string }>;
      }>;
      stopReason?: string;
    }
  | {
      type: 'answer.delta';
      conversationId: string;
      channelId: string;
      text?: string;
      reasoning?: string;
      /** 网页改写了自己：整段替换，不追加。 */
      reset?: boolean;
      done?: boolean;
    }
  /**
   * 会话侧的真实参与记录（DMOCA 的 descriptive 版）。
   *
   * 会话没有工程计划，无法像 L0–L3 那样分风险等级；这里只记录「这一轮实际
   * 问了谁、谁没参与、为什么」，不按预算裁剪，也不改变派发。等会话侧有了
   * 可解释的风险判据（分歧强度等）再升级成决策。
   */
  | {
      type: 'model.participation.observed';
      conversationId: string;
      stage: string;
      /** 本轮由证据反推的协作等级（L0–L3），与工程侧同一套口径。 */
      risk: 'L0' | 'L1' | 'L2' | 'L3';
      decisionId: string;
      maxExtraModels: number;
      participants: Array<{ participantId: string; kind: string }>;
      excluded: Array<{ participantId: string; reason: string }>;
      reasons: string[];
      note: string;
    }
  | { type: 'synthesis.ready'; conversationId: string; synthesis: Synthesis }
  /**
   * 会话侧决策快照（P1-03）：与工程评审同一套「贡献钉版本」规则。
   *
   * 记录这一轮结论引用了谁的哪一版回答；单模型时同样成立，但不做交叉验证的
   * 声明。失败/超时成员写在 unresolvedIssues 里，结论照常给出。
   */
  | {
      type: 'model.decision.snapshot';
      conversationId: string;
      stage?: string;
      decision: import('./dmoca').DecisionSnapshotView;
      snapshot: import('./dmoca').ContributionSnapshotView | null;
      /** 决策钉住的那几稿；与工程侧同一结构，回放时可直接校验版本。 */
      artifacts?: import('./dmoca').ContributionArtifactView[];
      integrity?: { ok: boolean; issues: string[] };
      singleModel?: boolean;
    }
  | { type: 'conversation.failed'; conversationId: string; error: string }
  /**
   * 轨迹新记录。按步结束批量发；渲染进程按 seq 去重。
   *
   * 旁路事件，不是会话状态：即使界面没有打开轨迹页，主进程也照常写盘。
   */
  | { type: 'trace.appended'; conversationId: string; entries: TraceEntry[] }
);

/**
 * 会话侧参与记录（描述性）：实际参与的人 + 未参与的人与原因。
 *
 * 不裁剪、不改派发；只是让「这一轮谁被问了」可核对。
 */
export function describeConversationParticipation(input: {
  answers: readonly { channelId: string }[];
  debaters: readonly string[];
  kindOf: (participantId: string) => string | undefined;
}): {
  participants: Array<{ participantId: string; kind: string }>;
  excluded: Array<{ participantId: string; reason: string }>;
  note: string;
} {
  const debaters = new Set(input.debaters);
  const participants = input.debaters.map(id => ({
    participantId: id,
    kind: input.kindOf(id) ?? 'web'
  }));
  const excluded = input.answers
    .filter(answer => !debaters.has(answer.channelId))
    .map(answer => ({
      participantId: answer.channelId,
      reason: '归属规则：辩手需与主导人同类，本轮未参与'
    }));
  return {
    participants,
    excluded,
    note: `本轮 ${String(participants.length)} 人参与辩论，${String(excluded.length)} 人未参与`
  };
}

export interface SubmitConversationInput {
  text: string;
  /** Only used when the router picks `workspace`. */
  workspaceRoot?: string;
  permissionPreset?: string;
  /** 可选。不给就是默认 web 模式，老会话保持原样。 */
  executionConfig?: Partial<ConversationExecutionConfig>;
  /** V2.1：本次提问属于哪个工作空间。不给 = 知识空间（旧行为）。 */
  workspaceMode?: WorkspaceMode;
  /** 本次提问归到哪个工作区（侧栏分组）。不给 = 未分组。 */
  workspaceId?: string;
  /** V2.1：用户在输入框里手动选的「本次按分析 / 本次按实施」。 */
  taskKindOverride?: TaskModeOverride;
  /**
   * 「＋ · 添加文件」挑的本机文件，绝对路径。
   *
   * 界面只传路径：正文在主进程按发送那一刻的磁盘内容读，不经过渲染层，
   * 也不进会话存档。不传（或空数组）时发出的问题与原来逐字相同。
   */
  attachments?: string[];
  /** 本次任务显式选用的已导入技能 id；只在转交工程任务时生效。 */
  skillIds?: string[];
  /** 本轮点名来源；仅本轮生效，不写回会话执行配置。 */
  turnSource?: TurnSource;
  /** 本轮从已有回答引用的材料；发送前显示，失败保留。 */
  references?: ConversationReference[];
}

/**
 * 在已有会话里再问一句。
 *
 * `executionConfig` 是这一次用的研究设置。不传就沿用会话里存的那份；传了就以
 * 这次为准——研究设置是给「下一条提问」用的，而那条提问可能就是追问。
 *
 * 工作空间与项目目录**不在这里传**：一条会话属于哪个空间、绑的是哪个项目，
 * 创建时就定了，追问跟着会话走。允许临时改只会让「这条会话到底读过哪些
 * 文件」变成说不清的事。
 */
export interface FollowupConversationInput {
  conversationId: string;
  text: string;
  executionConfig?: Partial<ConversationExecutionConfig>;
  /** 追问时可以重新指定分析/实施，例如「先分析再修改」的第二阶段。 */
  taskKindOverride?: TaskModeOverride;
  /** 同 `SubmitConversationInput.attachments`：这一句额外带的文件。 */
  attachments?: string[];
  /** 同 `SubmitConversationInput.skillIds`：本次转交任务选用的技能。 */
  skillIds?: string[];
  /** 同 `SubmitConversationInput.turnSource`：本轮点名来源。 */
  turnSource?: TurnSource;
  /** 同 `SubmitConversationInput.references`：本轮引用的材料。 */
  references?: ConversationReference[];
}

/**
 * What happened to the pages when a conversation was deleted.
 *
 * The local row is always gone by the time this exists. `failed` is the part
 * the user has to be told: those threads may still be sitting in their
 * accounts, and no retry from here can change that.
 */
export interface ConversationDeleteOutcome {
  /** Channels whose web-side thread was removed. */
  cleaned: string[];
  /**
   * Channels whose page was returned to a new chat.
   *
   * Every participating page is reset, whether or not it had a thread to
   * remove: leaving a page sitting on the conversation the user just deleted is
   * how the next question ends up appended to a thread that is supposed to be
   * gone. Kept apart from `cleaned` because "nothing to remove, page moved on"
   * and "removed it" are different facts.
   */
  reset: string[];
  failed: Array<{ channelId: string; label: string; detail: string }>;
}

/**
 * Per-channel availability.
 *
 * Lives in shared/ rather than next to the channel implementations because the
 * renderer needs it to say *which* page is logged out, and shared/ may not
 * depend on main/.
 */
export interface ChannelStatus {
  id: string;
  label: string;
  /**
   * 这条状态属于哪一类回答源。缺省（老数据、全部网页通道）= `web`。
   *
   * `cli` 是 2026-11-15 用户裁决的第四类：**回答问题的软件源**，跟网页源同一
   * 层级——它像网页一样被提问、一样出回答，差别只是没有页面可看（答案从进程
   * 输出里来）。所以它必须出现在状态条与转录里，同时不能被算进「网页就绪
   * N/M」那个只数页面的计数。
   */
  sourceType?: 'web' | 'local' | 'cloud' | 'cli';
  /** Usable right now: logged in, page ready, not mid-generation. */
  available: boolean;
  loggedIn: boolean;
  pageReady: boolean;
  generating: boolean;
  /**
   * 站点自己说「这条会话装不下更多上下文了」（ChatGPT：「上下文窗口已达上限」）。
   *
   * 不算不可用：输入框还在，换一条会话就能继续。但它是一个要处理的状态——
   * 下一条问题会落到一条新会话里，所以界面不该装作什么都没发生。
   */
  contextFull?: boolean;
  detail?: string;
}

// ---------------------------------------------------------------------------
// 执行模式（2026-11-05 重新定义，见 PHASE-E.md 附记）
// ---------------------------------------------------------------------------

/**
 * 执行模式 = 由哪一类成员回答、并由同类成员做后面三步。
 *
 * 2026-11-09 用户裁决：选了「云端主导 / 本地主导」就不该再走网页。知识空间
 * 里第一手回答随之改为：`web`/`hybrid` 仍问网页；`local` 只问本地模型；
 * `cloud` 只问勾选的远程 API。工程空间（2026-11-08）本来就不优先问网页；
 * 本地/云端主导下缺模型也不再退回网页。归属规则（2026-11-06）不变：一类
 * 方式只用一类成员做后面三步，混合先择一：
 *
 * 1. 汇总——读完全部回答，写【结论/一致/分歧/存疑】；
 * 2. 指定辩论——从分歧里点出要辩的议题（没有实质分歧就不辩）；
 * 3. 获取辩论——读懂辩论记录，给出最终意见。
 *
 * `local` 只用本地模型、`web` 只用网页通道、`cloud` 只用远程 API；只有一个
 * 可用成员时由它一个主导（自辩），不再因「不足两位」跳过。详见
 * docs/spec/DEBATE_LEAD_MODES.md 开头「归属规则」节。
 *
 * - `web`    网页主导：第一手与主导都是网页通道。
 * - `local`  本地主导：第一手与主导都是本机 Ollama（不上网页）。
 * - `cloud`  云端主导：第一手与主导都是勾选的远程 API（不上网页）。
 * - `hybrid` 混合主导：第一手仍问网页；汇总/交锋由系统先择一类再严格只用那一类。
 */
/**
 * 执行档：由谁主导这一轮。
 *
 * `web` 已退役（2026-12-14 用户裁决）：网页只能是众多来源中的一种，
 * 不能再主导一轮。保留在类型里只为读取旧会话数据，`normalizeExecutionConfig`
 * 一律把它归成 `cloud`（模型主导）。
 */
export type ExecutionMode = 'web' | 'local' | 'cloud' | 'hybrid';
/**
 * 遗留字段：回答必发网页，「仅本地」已经没有成立的前提。类型保留是为了老
 * 会话数据不崩，normalize 一律归一成 `allow-cloud`，界面不再提供这个选项。
 */
export type PrivacyMode = 'local-only' | 'allow-cloud';

/**
 * 执行模式存在每个 Conversation 里，不是全局设置。
 *
 * 全部字段可选是为了老数据：现有会话全是网页产生的，读不到这个字段时要能
 * 原样打开，不能因为升级就变成一个「没配过」的坏对象。
 */
export interface ConversationExecutionConfig {
  executionMode: ExecutionMode;
  /**
   * 可选协作调用范围。
   *
   * 缺省不写，旧会话/旧设置继续走原有协作规则。`single-model` 只关闭旁听、
   * 方案模型评审/辩论、协作咨询和执行后模型审核；权限、安全、规则审核、
   * 真实测试与执行验证不受影响。
   */
  collaborationProfile?: CollaborationProfile;
  /**
   * 归一化时发现非法 profile 留下的诊断。不是可编辑开关；合法配置不会写它。
   */
  collaborationProfileDiagnostic?: string;
  primaryProviderId?: string;
  primaryModelId?: string;
  /**
   * 这一轮的主导人。不指定时按执行模式取第一个可用的同类成员：
   * 网页主导取第一个回答了的网页通道，本地/云端主导取第一个可用模型，
   * 混合主导交给本地模型按答案质量挑。
   *
   * 主导人可以做三件事：汇总全部回答、指定辩论议题、读辩论结果给最终意见。
   * 网页通道能当主导——代价是多发一条消息，因为页面读不到别人的回答，只能
   * 由我们把各家答案拼成一条发进去。
   */
  leadAgentId?: string;
  selectedWebChannels?: string[];
  /** 遗留字段；本地模型现在可当主导/辩手，不再是"回答者"。 */
  selectedLocalModels?: string[];
  /**
   * 可当主导/辩手的云端模型清单。
   *
   * - `[]`（默认）：一个都不参与——OpenCode Go 一家就有几十个，默认全开会烧额度；
   * - 非空：只让勾上的那些进场；
   * - `undefined`：老会话缺这个字段时按「全部」读，避免升级把旧对话的参与名单清空。
   */
  selectedCloudModels?: string[];
  /**
   * 这一问让哪些 CLI 来源回答（cli:qoder 这类 id）。
   *
   * - `undefined`（默认）：设置里开着的 CLI 全部跟网页一起被问——现状行为，
   *   老会话缺这个字段不能被收成「一个都不问」；
   * - `[]`：这一问一个 CLI 都不问；
   * - 非空：只让勾上的那些进场。
   *
   * 和 `selectedCloudModels` 同一种三态语义；勾选入口在输入框「模型」弹层。
   */
  selectedCliAgents?: string[];
  fallbackEnabled: boolean;
  privacyMode: PrivacyMode;
  /** 协作策略，Phase F 才用；这里先留位置，避免到时候再改一次持久化结构。 */
  strategy?: 'smart' | 'parallel' | 'all-selected' | 'sequential';
  /**
   * 会话内辩论用哪种协作策略（任务书 4.2）。
   *
   * 与上面的 `strategy` 是两件事：那个决定「这一轮怎么调度子任务」，这个决定
   * 「辩手怎么辩」。和 `executionMode` 也相互独立：执行模式回答在哪执行，
   * 策略回答怎么协作，四种执行模式都能配六种策略里的任意一种。
   */
  debateStrategy?: DebateStrategyChoice;
  /**
   * V2.1：辩论开关。
   *
   * - `auto`（老会话缺省）：主导人给出辩题才辩，和现在完全一致；
   * - `off`：这一轮不辩，连辩题都不生成；
   * - `on`：即使主导人没找到分歧，也拿问题本身当辩题辩一次。
   *
   * 任务书要求「用户明确关闭时不强制启动」，而原来辩论是自动触发、
   * 没有任何开关的。字段可选，老数据读不到就按 auto，不需要迁移。
   */
  debateMode?: DebateMode;
  /**
   * P6：追加研究轮数（0 = 单轮，老行为）。
   *
   * 一轮追加 = 把主导人指出的缺口重新拼成一个问题，再问一遍所有网页通道，
   * 然后让主导人更新汇总。它**不是**默认开启的：每多一轮就多一轮网页生成，
   * 且用户看不到那些页面在替谁干活。所以默认 0，上限 3，界面上必须能看见
   * 「这一轮会多问几遍」。
   */
  followUpRounds?: number;
  /**
   * 工程空间的「网页编排」开关（2026-11-08 裁决，覆盖同日更早的第二意见定义）。
   *
   * 工程默认是多 agent 编排：按执行模式归属挑本地/云端读工程证据。网页读不到本机
   * 文件，所以**只有执行模式选「混合」(hybrid) 时**网页才被允许作为编排成员
   * 一起进场；local / web / cloud 三档一个网页都不问。
   *
   * - `auto`（缺省）：混合档下只在判定为决策类问题时把网页编进来；
   * - `always`：混合档下每个工程问题都编网页；
   * - `off`：混合档也不编网页，纯本地/云端模型编排。
   *
   * 非混合档下这三档都不生效——设置项保留是为了不迁移老会话，不是留了
   * 一条「在任何模式下都能问网页」的后门。
   */
  webSecondOpinion?: SecondOpinionMode;
}

/**
 * 工程空间「网页编排」的三档（历史名称沿用 `webSecondOpinion`，老会话不迁移）。
 * 只在 `executionMode === 'hybrid'` 生效，见上面字段注释。
 */
export type SecondOpinionMode = 'auto' | 'always' | 'off';

/** 六种可选策略。旧名字（standard/deep）不接受新配置，只用于读旧记录。 */
export type DebateStrategyChoice =
  | 'truth'
  | 'adversarial'
  | 'expert'
  | 'assumption'
  | 'solution'
  | 'discovery';

/** 追加研究轮数上限。三档之外再多就是拿用户的等待时间换边际收益。 */

/**
 * 老会话 / 缺省配置的唯一入口。
 *
 * `allow-cloud` 是刻意的：回答必发网页，不存在「不出本机」的回答模式。
 * 云端参与默认空数组：要自己勾，勾完会写进 `execution-defaults.json`，下次还在。
 */
export const DEFAULT_EXECUTION_CONFIG: ConversationExecutionConfig = {
  executionMode: 'cloud',
  selectedCloudModels: [],
  fallbackEnabled: false,
  privacyMode: 'allow-cloud'
};

/**
 * 把界面传来的配置收成一份合法的。
 *
 * 老值映射：2026-11-05 上午短暂上线过「处理动作」四档（direct/summary/lead/
 * auto），与现在的「主导人」四档同名不同义，读到时按最接近的主导人归位：
 * direct/lead→web、summary→local、auto→hybrid。这只是在**读取**时归位，不回写历史。
 */
export function normalizeExecutionConfig(
  input?: Partial<ConversationExecutionConfig> | null
): ConversationExecutionConfig {
  // 完全没传 = 用出厂默认（云端参与空数组）。老会话会显式带上自己的
  // executionConfig 对象，哪怕里面没有 selectedCloudModels——那种情况不能
  // 在这里填空数组，否则「字段缺失 = 全部」的旧语义就被抹掉了。
  if (input == null) return { ...DEFAULT_EXECUTION_CONFIG };

  // 网页主导已退役：旧值 direct/lead/web 都按模型主导（cloud）读取；
  // 网页来源仍可由 selectedWebChannels 作为普通来源参与。
  const legacy: Record<string, ExecutionMode> = {
    direct: 'cloud',
    lead: 'cloud',
    web: 'cloud',
    summary: 'local',
    auto: 'hybrid'
  };
  const modes: ExecutionMode[] = ['local', 'cloud', 'hybrid'];
  const requested = input?.executionMode;
  const executionMode =
    requested && modes.includes(requested)
      ? requested
      : requested && legacy[requested]
        ? legacy[requested]
        : DEFAULT_EXECUTION_CONFIG.executionMode;
  const strings = (value: unknown): string[] | undefined =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined;
  // 只放有值的字段。全塞 undefined 看着无害，但持久化后的对象和测试里的
  // 期望值对不上，而且「没配置」和「配置成 undefined」变成一个说不清的状态。
  const result: ConversationExecutionConfig = {
    executionMode,
    fallbackEnabled: input?.fallbackEnabled === true,
    // 回答必发网页，local-only 没有成立的前提；统一归一，不让老数据装作还能「不出本机」。
    privacyMode: 'allow-cloud'
  };
  const collaboration = normalizeCollaborationProfile(input?.collaborationProfile);
  if (input && Object.prototype.hasOwnProperty.call(input, 'collaborationProfile')) {
    result.collaborationProfile = collaboration.profile;
    if (collaboration.diagnostic) {
      result.collaborationProfileDiagnostic = collaboration.diagnostic;
    }
  }
  if (typeof input?.primaryProviderId === 'string') result.primaryProviderId = input.primaryProviderId;
  if (typeof input?.primaryModelId === 'string') result.primaryModelId = input.primaryModelId;
  if (typeof input?.leadAgentId === 'string' && input.leadAgentId.trim()) result.leadAgentId = input.leadAgentId.trim();
  const webChannels = strings(input?.selectedWebChannels);
  const localModels = strings(input?.selectedLocalModels);
  // 空数组也要留下：它表示「明确一个都不选」，和「字段缺失 = 老会话按全部」
  // 是两件事。`strings` 对非数组返回 undefined，对 `[]` 返回 `[]`。
  const cloudModels = Array.isArray(input?.selectedCloudModels)
    ? strings(input.selectedCloudModels) ?? []
    : undefined;
  if (webChannels) result.selectedWebChannels = webChannels;
  if (localModels) result.selectedLocalModels = localModels;
  if (cloudModels !== undefined) result.selectedCloudModels = cloudModels;
  // CLI 与云端同一套规则：空数组要留下（「明确一个都不问」），缺失按 undefined
  // （「设置里开着的全部」）。非数组一律 undefined，不猜。
  const cliAgents = Array.isArray(input?.selectedCliAgents)
    ? strings(input.selectedCliAgents) ?? []
    : undefined;
  if (cliAgents !== undefined) result.selectedCliAgents = cliAgents;
  /**
   * 执行档只认 `executionMode` 本身，不再按「勾了哪类来源」改写。
   *
   * 之前这里调 `executionModeForSelection()`：只要勾了 CLI 或云端模型，
   * 传进来的 `local` 就会被改成 `cloud`。后果是用户点「本地主导」，落盘前
   * 又被改回「云端主导」——界面看起来怎么点都切不过去，本地模型（Ollama）
   * 也永远选不到。
   *
   * 档位是「由谁主导」，勾选是「这一类里问哪些」，两个独立的问题。勾选
   * 非当前档的来源时，不该动档位，由界面说明「当前档不会调用它」，让用户
   * 自己决定要不要切。归一化在读取、保存、发问三条路径上都会跑，任何一条
   * 改写档位都会让用户的显式选择丢失。
   */
  result.executionMode = executionMode;
  // 老配置常见「本地主导 + 只勾了一个 CLI + 没点名主导」。档位不再被改写后，
  // 这个全局主导人也不该凭空钉出来：它会让本地档看起来指定了一个不会被
  // 调用的 CLI 主导。主导人只由用户点名，或由运行时按档位挑。

  if (input?.strategy) result.strategy = input.strategy;
  const debateStrategies: DebateStrategyChoice[] = [
    'truth', 'adversarial', 'expert', 'assumption', 'solution', 'discovery'
  ];
  if (input?.debateStrategy && debateStrategies.includes(input.debateStrategy)) {
    result.debateStrategy = input.debateStrategy;
  }
  const debateModes: DebateMode[] = ['auto', 'on', 'off'];
  if (input?.debateMode && debateModes.includes(input.debateMode)) {
    result.debateMode = input.debateMode;
  }
  // 追加研究轮数：只接受 0–3 的整数。老会话没有这个字段 → 0（单轮），
  // 与升级前行为完全一致；写成 "2" 这种字符串也收，省得界面多一处转换。
  const rounds = Number(input?.followUpRounds);
  if (Number.isFinite(rounds) && rounds > 0) {
    result.followUpRounds = Math.floor(rounds);
  }
  // 网页第二意见：只收三档，非法值按缺省的 auto 处理（不写进结果，读的时候
  // 也按 auto 兜底）。`off` 要能被持久化，所以三个值都要显式记下来。
  const secondOpinions: SecondOpinionMode[] = ['auto', 'always', 'off'];
  if (input?.webSecondOpinion && secondOpinions.includes(input.webSecondOpinion)) {
    result.webSecondOpinion = input.webSecondOpinion;
  }
  return result;
}

/**
 * 「要调用这些勾选的来源，最低得是哪个档」——只作为界面提示，不参与归一化。
 *
 * 曾经它被 `normalizeExecutionConfig()` 直接调用，于是用户每次切到「本地主导」
 * 都会被勾选状态改回「云端主导」，看起来切不动。现在档位只由用户的显式选择
 * 决定；勾选与档位冲突时，界面可以拿这个函数提示「要问它得切到云端/混合」，
 * 但**不能**替用户改档。
 */
export function executionModeForSelection(
  mode: ExecutionMode,
  picks: {
    selectedCloudModels?: string[];
    selectedCliAgents?: string[];
  }
): ExecutionMode {
  const cloudPicked = (picks.selectedCloudModels?.length ?? 0) > 0;
  const cliPicked = (picks.selectedCliAgents?.length ?? 0) > 0;
  if (!cloudPicked && !cliPicked) return mode;
  // 本地档不调用云端模型与 CLI；勾选它们就是明确要换到云端一类。
  if (mode === 'local') return 'cloud';
  // 网页档会调用 CLI，但不调用云端 API 模型；勾了模型就补进混合档。
  if (mode === 'web' && cloudPicked) return 'hybrid';
  return mode;
}

/** 把用户从回答卡引用的材料附到问题后面；没有引用时逐字返回原问题。 */
export function composeQuestionWithReferences(
  question: string,
  references: readonly ConversationReference[] | undefined
): string {
  const head = question.trim();
  if (!references || references.length === 0) return head;
  return [
    head,
    ...references.map((item, index) =>
      `【引用材料 ${String(index + 1)}】来源：${item.sourceLabel}\n${item.text.trim()}`
    )
  ].join('\n\n');
}

/**
 * 同一来源的续聊材料：只取该来源实际答过的轮次，按原顺序最多 3 对。
 * 网页有页面线程；模型与 CLI 靠这段材料保持上下文，不会把别的来源回答混进来。
 */
export function sameSourceContext(
  messages: readonly ConversationMessage[],
  agentId: string,
  limit = 3
): string[] {
  const pairs: Array<{ question: string; answer: string }> = [];
  let question = '';
  let answer = '';
  const flush = () => {
    if (question.trim() && answer.trim()) {
      pairs.push({
        question: question.trim().slice(0, 4000),
        answer: answer.trim().slice(0, 4000)
      });
    }
    question = '';
    answer = '';
  };
  for (const message of [...messages].sort((a, b) => a.at - b.at)) {
    if (message.role === 'user') {
      flush();
      question = message.text ?? '';
      continue;
    }
    if (message.role === 'channel' && message.channelId === agentId && question) {
      answer = message.text ?? '';
    }
  }
  flush();
  return pairs.slice(-limit).map(pair =>
    `【同一来源上一轮提问】${pair.question}\n【同一来源上一轮回答】${pair.answer}`
  );
}
