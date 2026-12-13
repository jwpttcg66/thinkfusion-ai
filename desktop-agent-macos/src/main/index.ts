import { app, BrowserWindow, WebContentsView, session, ipcMain, dialog, screen, shell, clipboard, nativeTheme } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import type {
  AgentEvent,
  AgentTask,
  DeepSeekDiagnostics,
  DeepSeekEvent,
  DeepSeekStatus,
  ExecutionReport,
  Identity,
  LayoutInfo,
  ModelCallSourceType,
  PageState,
  PermissionPreset,
  SourcesState,
  ViewBoundsMap
} from '../shared/contracts';
import {
  AnswerStepQuestionSchema,
  ApprovePlanSchema,
  ApproveStepSchema,
  ClarificationAnswerSchema,
  ContinueTaskRoundSchema,
  ResumeTaskWithInstructionSchema,
  RejectPlanSchema,
  RejectStepSchema,
  ReviewDispositionSchema,
  SetTaskBudgetSchema,
  SetTaskAutoContinueSchema,
  SubmitPromptSchema,
  SwitchTaskSourceSchema,
  TaskIdSchema,
  CliAgentToggleSchema,
  CliAgentSoftwareSourceSchema,
  TerminalResizeSchema,
  TerminalSessionIdSchema,
  TerminalWriteSchema,
  WorktreeCommitSchema,
  WorktreeRemoveSchema
} from '../shared/schemas';
import { AgentStore } from './store';
import { SkillStore } from './skills/store';
import { PluginStore } from './plugins/store';
import { HooksStore } from './hooks/store';
import { runHooks } from './hooks/runner';
import { setHooksRuntime } from './hooks/runtime';
import { buildIdeaAnalysisHint } from './plugins/idea-preference';
import { RuntimeApi, desktopCaller, type RuntimeOrigin, type RuntimeSubmitInput } from './runtime-api';
import { McpClientManager } from './mcp/client-manager';
import { McpSocketServer } from './mcp/socket-server';
import { OPENIDEA_MCP_ID, OPENIDEA_MCP_PRESET } from '../shared/mcp-presets';
import { pluginForMcpConnection } from '../shared/plugins';
import { DefaultContextManager } from './context/manager';
import type { ContextCheckpoint, ContextHistoryItem, ContextOwner } from '../shared/context';
import type { SubAgent, SubAgentAnswer, SubAgentTask } from './agents/types';
import { modelCallFinished, modelCallStarted, recordModelCall } from './model-call-accounting';
import { ContextCheckpointStore } from './context/checkpoint/store';
import { ContextArchiveStore } from './context/checkpoint/archive';
import { commitContextCheckpoint } from './context/checkpoint/commit';
import { commitPauseCheckpoint } from './context/checkpoint/pause';
import {
  deleteTaskContextArtifacts,
  reclaimOrphanContextArtifacts
} from './context/checkpoint/gc';
import { summarizeHistory } from './context/compaction/summarizer';
import { recoverTaskContext, taskContextOwner } from './context/recovery/task-recovery';
import { readAgentJournal } from './context/recovery/agent-journal';
import { contextScopeFor, scopeHistory, type ContextEntry } from './context/entry-policy';
import { MemoryService } from './memory/service';
import {
  McpMemoryEnhancerConnectionRegistry
} from './memory/enhancer';
import { MemoryEnhancerHost } from './memory/enhancer-host';
import {
  memoryIdentityIssue,
  proofOfMemoryIdentity,
  resolveMemoryIdentity
} from './memory/project-root';
import { buildExecutionHistory } from '../shared/execution-history';
import { projectContextState } from '../shared/context-state';
import { setMemoryService } from './memory/runtime';
import type { CandidateStatusFilter, ListRecordsQuery, RecordPatch, RememberInput } from './memory/types';
import { memoryUsageQueryFromUnknown } from '../shared/memory-usage-view';
import { conversationEventToTaskEvent, phaseOfEvent, taskIdOf } from '../shared/task-events';
import { applyEventIdentity, forgetTask, rememberStepIdentity, type StepIdentity } from '../shared/event-identity';
import { buildDiagnosticBundle } from '../shared/diagnostics';
import { fromAgentEvent } from '../shared/observability';
import {
  rebuildWorkTasksFromEvents,
  workStatusEventFromStep
} from '../shared/task-decomposition';
import {
  dependentSubtasksToBlock,
  projectSubtaskCyclesFromEvents
} from '../shared/subtask-cycle';
import { listWorkflows } from '../shared/workflow-registry';
import { loadPermissionPreset, savePermissionPreset } from './permission-store';
import {
  contextManagerTuning,
  resolveContextManagerSwitch,
  type ContextManagerTuning
} from '../shared/context-manager-setting';
import { ProviderPlanningAdapter } from './execution/provider-planning-adapter';
import type { PlanningAdapter } from './adapters/browser/page-driver';
import { CollaborationModeStore, collaborationModePath } from './collaboration/mode';
import { ParticipantManager } from './collaboration/participants/manager';
import { runCollaboration } from './collaboration/engine';
import { CollaborationSettings } from './collaboration/settings';
import { ShadowMetricsStore } from './collaboration/metrics-store';
import { buildPlanView } from './collaboration/view';
import { buildCollaborationDetails } from './collaboration/details';
import { loadState, needsResume, recoverState, saveState } from './collaboration/persistence';
import { aggregateTotals, errorCodeOf, foldTrace, preview, traceFromMessages, type TraceSource } from '../shared/trace';
import { TraceStore } from './trace/trace-store';
import { TraceRecorder, type StepHandle } from './trace/trace-recorder';
import { recordExecutionReport } from './trace/execution-trace';
import { TaskManager } from './task-manager';
import { callPage, ChatPageDriver, createElectronDriver, DISCOVER_SCRIPT, PROBE_SCRIPT, type PageProbe } from './adapters/browser/page-driver';
import { SubAgentRegistry } from './agents/registry';
import { ProviderSubAgent } from './agents/provider-agent';
import { PageBrowserAdapter } from './adapters/browser/page-adapter';
import { isSameThread, navigateToThread } from './adapters/browser/thread-navigation';
import { profileFor, providerFor, reasoningFor, signedOutFor, signedOutTextFor, signedOutPathsFor, guestUsableFor, contextLimitFor, dismissTextFor, blockedPathsFor, challengeTextFor, userFor } from './adapters/providers';
import { ConversationRunner } from './conversation-runner';
import { OllamaProvider } from './providers/ollama';
import { OpenAICompatibleProvider } from './providers/openai-compatible';
import { WebChannelProvider } from './providers/web-channel';
import { ProviderRegistry } from './providers/registry';
import { ApiKeyStore } from './providers/secrets';
import type { ModelProvider } from './providers/types';
import { ProviderBackedSubAgent } from './execution/provider-sub-agent';
import { ExecutionPool } from './execution/execution-pool';
import { selectParticipants } from './execution/policy';
import { selectWebPlanningSource } from './execution/planning-source-gate';
import { routeModels } from '../shared/model-route';
import type { CollaborationRecord } from './collaboration/runner';
import { DebateStore } from './debate/store';
import { DebateOrchestrator } from './debate/orchestrator';
import { relatedDebates } from './debate/history';
import { debateOriginOf, normalizeDebateConfig, type DebateState } from './debate/types';
import { normalizeLeadMode, planLead, type DebateCandidate, type LeadPlan } from './debate/lead';
import { reviewContinueBridge, reviewPeerEvents, reviewRoundIdOf, reviewRoundNote } from './debate/review-progress';
import {
  catalogEntryOf,
  CLOUD_PRESETS,
  isUserProvider,
  normalizeModels,
  presetOf,
  PROVIDER_CATALOG,
  resolvePreset,
  userProviderId,
  type CloudPreset
} from './providers/cloud-presets';
import { pruneCloudParticipantsForProvider } from '../shared/cloud-selection';
import { OPENCODE_GO_TEXT_TOOL_REPLAY_MODELS } from '../shared/opencode-models';
import {
  buildRoutingQuestion,
  parseRoutingVerdict,
  ROUTING_SYSTEM,
  ROUTING_TIMEOUT_MS,
  CLOUD_ROUTING_TIMEOUT_MS,
  type RoutingPlanContext,
  type RoutingVerdict
} from './research/routing-classifier';
import { CloudConfigStore } from './providers/cloud-config';
import { handleJudgeAdjudicate } from './judge/handler';
import { VerdictStore } from './judge/store';
import { EvidencePackStore } from './evidence-pack/store';
import type { JudgeVerdict } from './judge/types';
import { classifyIntent } from '../shared/intent';
import {
  DEFAULT_EXECUTION_CONFIG,
  normalizeExecutionConfig,
  type ChannelStatus,
  type Conversation,
  type ConversationEvent,
  type ConversationExecutionConfig,
  type ConversationMessage,
  type ConversationReference,
  sameSourceContext,
  type DebateSnapshot,
  type ExecutionMode,
  type TurnSource
} from '../shared/conversation';
import { taskSourceIdFor, taskSourceSwitchBlocker } from '../shared/task-source-switch';
import { applyTurnSource } from './execution/turn-source';
import {
  collaborationProfileDiagnostic,
  effectivePolicyForTask,
  requiresMultiView,
  singleModelTask
} from '../shared/execution-policy';
import { AgentOrchestrator } from './orchestrator';
import { resolveNoProgressLimits } from '../shared/cycle-decision';
import { recordAppExit, setAgentEventSink, setMainCallHandler, setTerminalSink, setTerminalEndedSink, requestTerminal, startAgentProcess } from './agent-manager';
import type { CliAgentView } from '../shared/cli-agents';
import {
  cliAnswerConfig,
  cliAnswerView,
  cliAgentIds,
  cliCapabilityRecords,
  configureCliAgents,
  enabledCliAgentIds,
  cliNativeReady,
  listCliAgents,
  setCliAgentEnabled,
  setCliSoftwareSource,
  verifyCliHeadless,
  verifyCliNativeExecution
} from './cli-agents';
import {
  cancelCliAnswer,
  CliAnswerAgent,
  runCliAnswer,
  runCliToolSession,
  CLI_ANSWER_TIMEOUT_MS
} from './execution/cli-answer-agent';
import { SubAgentPlanningAdapter } from './execution/subagent-planning-adapter';
import { cancelCliNative, runCliNative } from './execution/cli-native-executor';
import { cancelCliDelegations, runCliDelegation } from './execution/cli-delegation';
import type { PlannerMember } from './orchestrator';
import {
  commitTaskWorktree,
  configureTaskWorktrees,
  ensureTaskWorktree,
  getTaskWorktree,
  mergeTaskWorktree,
  removeTaskWorktree,
  taskWorktreeDiff
} from './task-worktree';
import { FilePreviewInputSchema } from '../shared/file-preview';
import { readFilePreview } from './file-preview';
import { collapsedSplit, computePageBounds, computeSplit, type PageBounds } from '../shared/layout';
import {
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  restoreWindowPlacement,
  type WindowPlacement
} from '../shared/window-state';
import { writeFileAtomic } from './atomic-write';
import { AppearanceStore } from './appearance-store';
import { appearanceWindowBackground, mergeAppearance, normalizeAppearance, terminalPalette, type AppearancePatch, type AppearancePreferences } from '../shared/appearance';
import { LspProviderRegistry, TypeScriptProvider } from './lsp/providers';
import { JavaProvider } from './lsp/java';
import { PythonProvider } from './lsp/python';
import { GenericLspProvider } from './lsp/generic';
import type { LanguageServerClient } from './lsp/types';
import {
  createTeamTask,
  mergeTeamRoster,
  taskRevision,
  teamProgress,
  teamWait,
  updateTeamTask
} from './team-board';
import type { TeamTaskEvidence } from '../shared/conversation';
import { buildCodeContext } from './lsp/context';
import { buildImpact } from './lsp/impact';
import { runCodingTeam } from './coding/team';
import { CodeIndexService } from './code-index/service';
import { Neo4jHttpClient } from './code-index/neo4j-http';
import { CgcAdapter, GraphitiAdapter } from './code-index/external';
import { CodeIntelligenceConfigStore } from './code-index/config';
import { ManagedNeo4j } from './code-index/managed';
import type { CodeIntelligenceConfig, CodeIntelligencePatch, CodeIntelligenceStatus } from '../shared/code-intelligence';
import { EmbeddingService } from './embeddings/service';
import { loadTypeScript, summarizeAst } from './lsp/ts-ast';
import { SnapshotStore } from './snapshots/store';
import {
  EMPTY_STORED_SOURCES,
  isAllowedSourceUrl,
  makeCustomSource,
  normalizeSourceUrl,
  planningSource,
  resolveActiveSourceId,
  resolveSources,
  sourceById,
  sourcesOpenOnLaunch,
  type PageSource,
  type SourceOverride,
  type StoredSources
} from '../shared/sources';
import { SourceStore } from './source-store';
import { loadSourcesInParallel } from './source-loading';
import { ProfileStore } from './profile-store';
import { ExecutionDefaultsStore } from './execution-defaults-store';
import { WorkspaceStore } from './workspace-store';
import { WorkspaceListStore } from './workspace-list-store';
import { WorkspaceFolderStore } from './workspace-folder-store';
import { runSearchTest, saveSearchSettings, viewSearchSettings } from './search-settings';
import { SEARCH_PROVIDERS, type SearchProvider } from '../shared/search';
import { reviewExecution, collectReviewStream, REVIEW_MAX_MS } from './engineering/review';
import {
  selectPlanReviewCandidates,
  buildPlanReviewLeadAsk,
  LEAD_SUMMARY_TIMEOUT_MS,
  LEAD_SUMMARY_MAX_MS,
  planDebateBriefFromSummary,
  planReviewBudget,
  planReviewQuestion,
  planReviewRounds,
  summarizePlanDebate
} from './engineering/plan-review';
import { planningHealthShortlist, uniqueByProvider } from './engineering/planning-health';
import { assignPlanningLead } from './engineering/lead-assignment';
import { compactPlanDebateResult } from './engineering/plan-debate-result';
import {
  normalizeWorkspaceState,
  routeTask,
  sameWorkspaceRoot,
  type TaskModeOverride as WorkspaceTaskKind,
  type WorkspaceEntry
} from '../shared/workspace';
import { deviceLabel, initialOf, DEFAULT_DISPLAY_NAME } from '../shared/identity';
import { mergeProfile, SelectorStore } from './selector-profile';
import { confirmRepairs, proposeRepairs } from '../shared/selectors';
import { ICON_DOCK_BACK_PATHS, ICON_SAVE_PATHS, ICON_SAVE_WORD_PATHS, iconSvg } from '../shared/icons';
import type {
  DiscoveredSelectors,
  LearnSelectorsReport,
  LearnedRole,
  RepairableRole,
  SelectorProfile,
  SelectorRole
} from '../shared/selectors';
import { PlatformAccessibility } from '../platform/accessibility';
import {
  previewPageDocument,
  type ExportConversationInput,
  type PageDocumentContent,
  type PageExtractPreview,
  type SavePageDocumentInput
} from '../shared/export';
import { describeCapabilities, RUNTIME_CAPABILITY_IDS } from '../shared/capabilities';
import { mainCapabilities, type MainCapabilityContext } from './capabilities';
import { attachFiles, referenceFiles } from './attachments';
import { MAX_ATTACHMENTS, type AttachmentText, type ConversationAttachment } from '../shared/attachments';
import { CapabilityStore } from './capability-store';
import { disabledCapabilities, setDisabledCapabilities } from './capability-state';
import { searchSessions } from '../shared/session-search';
import { ScheduleStore, startScheduler } from './schedule-store';
import { computeNextRun, MAX_SCHEDULES, normalizeScheduleInput } from '../shared/schedule';
import {
  buildEngineeringExpertise,
  describeExpertise,
  ExpertiseStore,
  loadExpertise
} from './expertise';

let win: BrowserWindow | null = null;

/** 窗口关闭时在途流仍可能触发广播；销毁后的 webContents 不能再 send。 */
function sendToRenderer(channel: string, payload: unknown): void {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  win.webContents.send(channel, payload);
}

/**
 * 附件读取的执行入口，由 `registerIpc` 在拿到能力上下文之后接上。
 *
 * `ConversationRunner` 在启动链里构造，那时能力宿主还不存在（它要对话框、
 * 存盘和网页视图）。用一个模块级钩子，比把整份 `capabilityContext` 提到
 * 模块作用域干净，也避免 runner 直接 import 读盘实现。
 */
let attachmentReader: ((paths: readonly string[]) => Promise<AttachmentText[]>) | null = null;

/**
 * One native view per embedded page, created on first use.
 *
 * All of them stay alive once created: tearing a view down and rebuilding it
 * throws away the site's in-memory state, and for a chat page that means the
 * reply being written right now.
 */
const views = new Map<string, WebContentsView>();
/**
 * The sources in effect right now: shipped defaults merged with the user's file.
 *
 * Never mutated in place — `applyStored` replaces the array wholesale so a
 * reader can never see a half-applied edit (URL updated but hosts not).
 */
let sources: PageSource[] = resolveSources();
/** Where those edits live. Created in `whenReady`, next to the other stores. */
let sourceStore: SourceStore | null = null;
/** The display name in the sidebar's bottom row. Also created in `whenReady`. */
let profileStore: ProfileStore | null = null;
/** 研究设置的跨会话默认值（主导人、参与的云端模型…）。created in `whenReady`. */
let executionDefaults: ExecutionDefaultsStore | null = null;

/**
 * 固定工作流创建时记下当前执行档的规划成员。
 *
 * 工作流本身不问模型，但强制退出后恢复会重新规划；进程重启时 orchestrator
 * 的内存成员表是空的，没有这份 id 就只能退回网页 adapter——云端档因此会用
 * ChatGPT 规划，并在页面没开时把任务记成失败。这里只记 id，真正 probing
 * 和 health 仍由规划链路负责；网页档返回空，保留原来的网页行为。
 */
function defaultPlannerAgentIds(): string[] {
  const config = executionDefaults?.get();
  if (!config || config.executionMode === 'web') return [];
  const known = new Set([
    ...extraAgents.map(agent => agent.id),
    ...cliAnswerAgents.map(agent => agent.id)
  ]);
  // 只记真正被勾选/指定的成员：selectedCloudModels=[] 表示「一个都不问」，
  // 不能因为这里是恢复路径就把几十个云端模型全塞进去。
  const ordered = [
    ...(config.leadAgentId ? [config.leadAgentId] : []),
    ...(config.selectedCloudModels ?? []),
    ...(config.selectedLocalModels ?? []),
    ...(config.selectedCliAgents ?? [])
  ];
  // 云端/混合档没勾云端模型时，按既有规则退回已开启的 CLI；
  // 本地档没勾本地模型时，退回已登记的本地模型。
  if ((config.executionMode === 'cloud' || config.executionMode === 'hybrid')
      && (config.selectedCloudModels?.length ?? 0) === 0) {
    ordered.push(...cliAnswerAgents.map(agent => agent.id));
  } else if (config.executionMode === 'local' && (config.selectedLocalModels?.length ?? 0) === 0) {
    ordered.push(...extraAgents.filter(agent => agent.sourceType === 'local').map(agent => agent.id));
  }
  return [...new Set(ordered.filter(id => known.has(id)))];
}

/**
 * 工作流入口的成员名单。
 *
 * 固定工作流不向模型要计划，但恢复时要按任务里记录的成员重建 adapter。
 * 单模型只能记用户选定的主源：把同机其它已开启 CLI 一起写进去，重启或
 * 重规划时就可能多出一个协作者，违反「任务只用用户给定的源」。
 */
function defaultPlanningMemberIds(): string[] {
  const config = executionDefaults?.get();
  if (!config || config.executionMode === 'web') return [];
  if (config.collaborationProfile !== 'single-model') return defaultPlannerAgentIds();
  const known = new Set([
    ...extraAgents.map(agent => agent.id),
    ...cliAnswerAgents.map(agent => agent.id)
  ]);
  const primary = config.leadAgentId
    ?? config.selectedCloudModels?.[0]
    ?? config.selectedLocalModels?.[0]
    ?? config.selectedCliAgents?.[0];
  const id = primary && known.has(primary) ? primary : defaultPlannerAgentIds()[0];
  return id ? [id] : [];
}

/** V2.1：上次使用的空间与项目。created in `whenReady`. */
let workspaceStore: WorkspaceStore | null = null;
/** 多项目工作区清单（侧栏分组）。created in `whenReady`. */
let workspaceList: WorkspaceListStore | null = null;
/** 工作区内逻辑目录（只做会话归类，不映射磁盘目录）。created in `whenReady`. */
let workspaceFolderStore: WorkspaceFolderStore | null = null;
/** 内置插件的开关。created in `whenReady`, next to the other stores. */
let capabilityStore: CapabilityStore | null = null;
/** 专家 / 技能的开关与文件目录。created in `whenReady`. */
let expertiseStore: ExpertiseStore | null = null;
let expertiseUserDir = '';
let expertiseBuiltinDirs: string[] = [];

/**
 * 每次用都重新读盘：用户改完 md 不用重启应用，下一次提问就是新内容。
 * 开关从自己的 store 读，不写进 .md，也不进 capabilities.json。
 */
function currentExpertise() {
  return {
    state: loadExpertise({ builtinDirs: expertiseBuiltinDirs, userDir: expertiseUserDir }),
    disabled: expertiseStore?.disabledIds() ?? []
  };
}
/**
 * The source on screen. Only this view is visible; the rest are parked.
 *
 * A parked view keeps the viewport it was primed with (see `primeViewports`) —
 * that is what makes a background channel answerable. Hiding a view before it
 * has ever had a size is the one thing that must not happen.
 */
/**
 * 空字符串表示「当前没有网页在屏上」：网页源可以全关，这时右侧只剩
 * CLI / 终端，不能把一个关着的网页继续当成活动源。
 */
let activeSourceId = '';
/** Last geometry handed to each native view, so `layout()` only pushes changes. */
const applied = new Map<string, PageBounds & { visible: boolean }>();
/** True while the active source's view is being created or first loaded. */
let sourceLoading = false;

const accessibility = new PlatformAccessibility();
let permissionPreset: PermissionPreset = 'workspace-write';
let permissionPresetFile: string | null = null;
let statusTimer: NodeJS.Timeout | null = null;
/** Width the user dragged the page pane to, or null for the default ratio. */
let preferredSplit: number | null = null;
/**
 * 上次关窗时的窗口位置、大小与分栏，下次启动照它开。
 *
 * 单独一个文件，理由和 sources.json 那些一样：读坏了最多退回默认大小，不该
 * 把会话或通道一起带走。路径在 `whenReady` 里定（`userData` 那时才可靠）。
 */
let windowStateFile = '';
let saveWindowStateTimer: NodeJS.Timeout | null = null;
/**
 * True while the divider is being dragged.
 *
 * The page pane is a native view, and macOS routes mouse events by native hit
 * test — so the instant the pointer crosses that view's left edge the renderer
 * stops hearing about the drag. With the view parked exactly on the boundary,
 * the very first pixel of a rightward drag is swallowed and the gesture dies.
 * So while dragging the view is parked just outside the window instead, and
 * the renderer draws a placeholder where it will land.
 */
let draggingPage = false;

/**
 * True while the page pane is folded shut.
 *
 * Not "split = 0". The split is a share of the window; folding is a visibility
 * switch. Keeping them apart is what lets the folded page keep the real box it
 * was primed with — a view handed a zero-width rectangle loses its viewport, and
 * a page with no viewport cannot answer anything. So a folded page is parked
 * offscreen and hidden, exactly like a page whose source is not active.
 */
/**
 * 启动时页面默认是收起的（2026-12-02 用户要求）。
 *
 * 「默认网页源全部关闭」之后，启动时右边本就没有页面可看，展开的分栏只会
 * 是一片空白；收起能直接把宽度还给对话区。用户点一下顶部的分栏图标就会
 * 展开，`setCollapsed` 之后的行为跟以前完全一样。
 */
let pageCollapsed = true;

/**
 * The page that has been pulled out into its own window, if any.
 *
 * A `WebContentsView` can only have one parent, so "放大" is literally a
 * re-parent: the view leaves the main window's contentView and joins a second
 * window's. The page inside keeps running — same webContents, same session,
 * same scroll position — which is the point. Closing that window puts it back.
 */
let detached: { window: BrowserWindow; sourceId: string } | null = null;

/** The save UI is a full-window overlay view above the one live detached page. */
let detachedSaveOverlay: {
  view: WebContentsView;
  parent: BrowserWindow;
  sourceId: string;
  format: 'md' | 'docx';
  onResize: () => void;
} | null = null;

/**
 * 独立终端窗口：一个会话一个窗口。
 *
 * 文档里的约定是「每个 Agent 一个独立 Workspace/窗口」，所以这里不做标签页。
 * 同一个会话重复点「放大」只聚焦已有窗口；不同会话各自开窗。
 */
const terminalWindows = new Map<string, BrowserWindow>();
/** CLI id → 它当前的交互终端会话；点同一个 CLI 不会重复起进程。 */
const cliSessions = new Map<string, string>();
/** 右侧面板占用网页区域时，内嵌网页停止绘制（否则原生视图会盖住 DOM）。 */
let pageHiddenForTerminal = false;
/** 工程文件预览占用右侧面板时，把内嵌页面移出屏幕，避免原生视图盖住 DOM 预览。 */
let pageHiddenForFilePreview = false;

/** Height of the toolbar drawn above the page inside a detached window. */
const DETACHED_BAR_HEIGHT = 40;

/**
 * Learned selectors, per source and per host.
 *
 * Created in `whenReady` because it lives in the user-data directory, and read
 * on every probe: the profile is resolved at call time so a repair takes effect
 * on the next question without rebuilding any adapter.
 */
let selectorStore: SelectorStore | null = null;

/**
 * The built-in selectors for a source.
 *
 * One lookup, no `if`: adding a site is a file in `adapters/providers/` and an
 * entry in its index. A source the app does not know — one the user added — gets
 * the generic profile, which is the one the probe's structural fallbacks were
 * tuned against.
 */
function baseProfile(sourceId: string): SelectorProfile {
  return profileFor(sourceId);
}

function hostOf(view: WebContentsView | undefined): string {
  if (!view) return '';
  try {
    return new URL(view.webContents.getURL()).hostname;
  } catch {
    return '';
  }
}

/**
 * The selector profile for a source right now.
 *
 * Built-ins first, then whatever was learned for this exact host (see
 * `mergeProfile`). A page sitting on a login host gets the built-in profile and
 * nothing else, so a repair done on the chat page cannot leak into the sign-in
 * flow.
 */
function selectorsFor(sourceId: string): SelectorProfile {
  const base = baseProfile(sourceId);
  const view = views.get(sourceId);
  const host = hostOf(view);
  if (!selectorStore || !host) return base;
  return mergeProfile(base, selectorStore.forHost(sourceId, host));
}

let store: AgentStore;
/** 轨迹 append-only 日志；与主 journal 分开，写失败不影响提问。 */
let traceStore: TraceStore;
let tasks: TaskManager;
let orchestrator: AgentOrchestrator;
/** E2：外部技能副本与版本索引。 */
let skillStore: SkillStore;
/** E3：对内 MCP 服务器连接管理。 */
let mcpClientManager: McpClientManager;
/** GM05：普通 MCP 与外部记忆增强器共享的宿主级连接占用登记。 */
let memoryEnhancerConnections: McpMemoryEnhancerConnectionRegistry;
/** GM05：显式 opt-in 的外部增强器宿主；默认零配置、零外发。 */
let memoryEnhancerHost: MemoryEnhancerHost;
/** E2：声明式插件（技能 + MCP 连接声明）生命周期。 */
let pluginStore: PluginStore;
/** 生命周期钩子配置（hooks.json）。 */
let hooksStore: HooksStore;
/** E1/E4：共享应用服务与对外 MCP socket 宿主。 */
let runtimeApi: RuntimeApi;
let mcpSocketServer: McpSocketServer;
/** 当前这次执行规划用哪个适配器；conversation submit 串行设置。 */
let conversations: ConversationRunner;
/** P1-08：协作模式与 shadow 计划落点；默认 legacy。 */
let collaborationModeStore: CollaborationModeStore | null = null;
let collaborationMetrics: ShadowMetricsStore | null = null;
let collaborationSettings: CollaborationSettings | null = null;

/**
 * One adapter per source, created on first use.
 *
 * Reusing `ChatPageDriver` rather than writing a driver per site is the point
 * of the M1 split: the probe, the send path, the "is this answer mine" logic
 * and the echo stripping are all site-agnostic. Only the allowed hosts and the
 * selector profile differ — and the hosts are passed as a function because the
 * user can change the URL while the adapter is alive.
 */
const adapters = new Map<string, ChatPageDriver>();

function adapterFor(id: string): ChatPageDriver {
  const existing = adapters.get(id);
  if (existing) return existing;
  const created = new ChatPageDriver(
    () => {
      const view = views.get(id);
      return view
        ? createElectronDriver(
            view,
            () => selectorsFor(id),
            () => reasoningFor(id),
            () => signedOutFor(id),
            () => signedOutTextFor(id),
            () => contextLimitFor(id),
            // 站点自己弹的纯提示层（Kimi 排队提示）会吃掉发送点击；填字和
            // 点发送前先关掉，别让一条本来可用的通道白等到超时。
            () => dismissTextFor(id),
            // 人机验证：认出来是为了请用户手动过，不是为了替他去解。
            () => challengeTextFor(id)
          )
        : null;
    },
    {
      // A function, not a Set: `saveSource` can add a host at any time, and a
      // driver that captured yesterday's list would refuse the new address
      // with "当前页面不是允许的…页面" — which reads like a network failure.
      hosts: () => new Set(sourceById(sources, id)?.hosts ?? providerFor(id)?.hosts ?? []),
      // Same reason: a repair in the page status bar has to take effect on the
      // next probe, and the diagnostics panel must report the profile that is
      // actually in use rather than the built-in one.
      selectors: () => selectorsFor(id),
      // What to cut out of an answer bubble before its text counts as the
      // answer. Site knowledge like the selectors, so it is resolved per call.
      reasoning: () => reasoningFor(id),
      // How this page looks when it is signed out. The password-field check is
      // not enough for a site that lets a guest type (Gemini), and the symptom
      // of getting it wrong is an answer that never arrives.
      signedOut: () => signedOutFor(id),
      // The second shape of the same state: a site that redirects to its own
      // sign-in route instead of rendering a guest page (Gemini does both).
      signedOutPaths: () => signedOutPathsFor(id),
      // 站点说「这条会话装不下更多上下文了」时用的那句话。认出来才有出路：
      // 换一条会话再问，而不是把横幅当回答、或者白等到超时。
      contextLimit: () => contextLimitFor(id),
      challengeText: () => challengeTextFor(id),
      // 站点把页面转到会员/排队页时立刻停，别让一条注定发不出去的问题
      // 白等 20 秒确认、再白等 180 秒回答，最后只报一句「发送未确认」。
      blockedPaths: () => blockedPathsFor(id),
      siteLabel: sourceById(sources, id)?.label ?? providerFor(id)?.label ?? id,
      // 「还没启用，先在设置里打开」这句话设置里早就有（`activateSource`），但提问路径
      // 此前只会说「X 页面尚未就绪」——源关着的时候视图永远等不来，于是任务拿到一个终态
      // 失败。同一件事不该有两种说法，也不该因为设置里一个开关就没法恢复（V4 P1 M3-4d）。
      closedReason: () => {
        const source = sourceById(sources, id);
        return source && !source.enabled ? `${source.label} 还没启用，先在设置里打开` : null;
      }
    }
  );
  adapters.set(id, created);
  return created;
}

/** The adapter the agent plans through. */
function planningAdapter(): ChatPageDriver {
  return adapterFor(planningChannelId());
}

/**
 * 装配后暴露出来的「按执行档挑规划主导」。
 *
 * 为什么要一份而不是各调用方自己判：`pickPlanningAdapter` 需要探活 Provider 与
 * CLI，而这两份清单在装配函数里才建好，所以它长在装配函数里。原来只有「会话
 * 转交工程」用它，「工程里新建任务」那条直接退回 `planningAdapter()` 的网页
 * 通道——于是设置里明明开了一个已实测能非交互跑的 Qoder CLI，新建任务却仍然
 * 只会问「ChatGPT 登录了没」，网页不通就整个功能停摆。同一个「这一轮谁主导
 * 规划」的问题不能有两套答案，这里把装配函数里那份递出来给两条路共用。
 * 没装配上之前为 `null`，那时新建任务保持原来的网页行为。
 */
type LeadMember = PlannerMember & { selectionReason?: string };

let planningLeadPicker: ((input: {
  executionMode?: 'web' | 'local' | 'cloud' | 'hybrid';
  plannerAgentId?: string;
  selectedCloudModels?: string[];
  selectedCliAgents?: string[];
  selectedWebChannels?: string[];
  /** 任务信号只用于排序，不拼进提示词。 */
  prompt?: string;
  workspaceRoot?: string;
  permissionPreset?: string;
  strategy?: string;
}) => Promise<LeadMember | null>) | null = null;

let planningCandidatePicker: ((input: {
  mode: ConversationExecutionConfig['executionMode'];
  config: ConversationExecutionConfig;
  leadId: string;
}) => PlannerMember[]) | undefined;

/**
 * 把用户点名的任务来源解析成真实规划成员。
 *
 * `registerIpc` 在应用启动前就注册，拿不到 `createWindow` 里的探活与适配器；
 * 这里只在启动完成、解析能力就绪后赋值。没就绪时明确拒绝，不退回默认源。
 */
let taskSourceSwitchResolver: ((source: TurnSource) => Promise<{
  sourceId: string;
  sourceLabel: string;
  planner: PlanningAdapter;
}>) | null = null;

/**
 * 这次规划用哪条通道的页面。
 *
 * 为什么不在提交时才报错：DeepSeek 掉登录之后，界面上 ChatGPT 明明可用，
 * 用户点一下却收到「DeepSeek 未登录」，任务连计划都没生成。那条通道是
 * `planning: true` 的默认值，不是用户这一次的选择——默认值坏掉不该让整个
 * 功能停摆。
 *
 * 顺序仍然「设置里的规划源优先」，所以没坏时行为不变；全都不可用时退回原首选，
 * 让报错保持准确（那时候该说的是「去登录」，不是「换一个」）。
 *
 * 判据必须是「能真的发出问题」，所以除了 `available` 还要看 `loggedIn`：
 * DeepSeek 掉登录时页面本身是活的（`available: true`），只有 `loggedIn` 为假，
 * 而编排器在提交开头就卡这一条——只认 `available` 的话，掉登录的通道会被当成
 * 可用通道挑回来，然后任务在第一步死掉。
 *
 * 判断依据是最近一次探活快照：这个函数必须同步返回，而探活是异步的。
 * 快照为空（刚启动、界面还没轮询）时不做判断，退化为旧行为；提交前
 * `ensureChannelSnapshot()` 会把快照补上，所以这个退化只在非用户路径上出现。
 */
function planningChannelId(): string {
  const preferred = planningSource(sources);
  if (lastChannelStatuses.length === 0) return preferred?.id ?? 'deepseek';

  const blocked = new Set(
    lastChannelStatuses.filter(status => !status.available || !status.loggedIn).map(status => status.id)
  );
  const usable = sources.filter(source => source.enabled && !blocked.has(source.id));
  // 能用的里面，仍然是「规划源优先」，其次按来源栏顺序。
  const pick = usable.find(source => source.planning) ?? usable[0];
  return pick?.id ?? preferred?.id ?? 'deepseek';
}

/**
 * 提交前把通道快照探一次（只在没有快照、或快照超过 15 秒时）。
 *
 * 快照原本只由界面轮询写入，而 `conversation:submit` 可以从任何地方来：
 * 应用刚启动时界面还没轮询，快照为空，`planningChannelId()` 只能退化为
 * 「按设置里的规划源挑」——于是「跳过掉线通道」在真正需要它的那一刻失效。
 * 这一步把「读一份可能过期的快照」补成「读一份刚测过的快照」。
 *
 * 探活失败不抛：探不通的时候该报的是执行链路里的具体原因（未登录 / 找不到
 * 输入框），而不是这里一句笼统的「状态获取失败」。
 */
async function ensureChannelSnapshot(maxAgeMs = 15_000): Promise<void> {
  if (lastChannelStatuses.length > 0 && Date.now() - lastChannelSnapshotAt < maxAgeMs) return;
  try {
    lastChannelStatuses = await registry.statuses();
    lastChannelSnapshotAt = Date.now();
  } catch {
    /* 沿用旧快照 */
  }
}

/**
 * The channel a diagnostics request is about.
 *
 * An unknown or disabled id falls back to the planning channel instead of
 * throwing: the panel is opened from a bar whose id comes from the last
 * `app:sources` reply, and during a sources reload that id can be one edit
 * stale. A diagnostics button that errors out because of an edit elsewhere
 * would be worse than one that reads the wrong page and says so.
 */
function diagnosedSource(id: unknown): PageSource | undefined {
  const wanted = typeof id === 'string' ? sourceById(sources, id) : undefined;
  if (wanted?.enabled) return wanted;
  return planningSource(sources);
}

const registry = new SubAgentRegistry([]);

/**
 * 最近一次通道探活结果。
 *
 * 存在的唯一理由是 `planningChannelId()` 必须同步返回：挑通道发生在一次
 * 提交的开头，而探活要等页面回答。没有快照时按「都可用」处理（旧行为），
 * 有快照时才知道该跳过谁。界面会轮询，提交前也会再探一次（见
 * `ensureChannelSnapshot`），所以快照不会停留在启动那一刻。
 */
let lastChannelStatuses: ChannelStatus[] = [];
/** 上面那份快照是什么时候测的。用来判断该不该在提交前重探。 */
let lastChannelSnapshotAt = 0;

/**
 * Phase E：三种来源共用一份名单。
 *
 * `SubAgentRegistry` 仍是唯一执行名单（决策 3：不重写 Web Channel），
 * `ProviderRegistry` 只回答「有谁、各自什么能力」，不参与调度。
 * `extraAgents` 是把本地/云端 Provider 包成 SubAgent 后的成员，每个模型一个，
 * 这样执行模式里的 selectedLocalModels / selectedCloudModels 才有得选。
 */
const providerRegistry = new ProviderRegistry();
let apiKeys: ApiKeyStore | null = null;
let extraAgents: ProviderBackedSubAgent[] = [];
/**
 * 第三类回答源：CLI（2026-11-15 用户裁决「网页 / 模型 / CLI 三个来源」）。
 *
 * 它们跟网页源同一层级——第一轮就被问、答案进转录与汇总；开关在设置页的
 * 「Agent 预设」里，跟网页源的开关是同一件事：关掉就不问。
 *
 * 只建一次实例，状态与参数每次提问时问注册表（`cliAnswerView` /
 * `cliAnswerConfig`），所以在设置里改了命令或重新验证过能力，下一问立刻生效。
 */
let cliAnswerAgents: CliAnswerAgent[] = [];

/** CLI 那一份回答源的健康快照（网页在 registry，模型在各自的 Provider）。 */
async function cliAnswerHealth(): Promise<ChannelStatus[]> {
  return Promise.all(cliAnswerAgents.map(agent => agent.health()));
}
/**
 * 本地模型的可用清单。
 *
 * 不再硬编码默认模型：启动后完全以 Ollama `/api/tags` 的真实结果为准。
 * Ollama 没起或一个模型都没装时为空，health() 会如实说不可用，不凭空造出
 * 一个「默认模型」。
 */
let localModels: string[] = [];
let collaborationRecords: CollaborationRecord[] = [];
let cloudConfigs: CloudConfigStore | null = null;
/** 当前生效的云端清单（预设 + 用户覆盖）。界面、成员、裁决都读它。 */
let cloudCatalog: CloudPreset[] = [];
let cloudProviders: OpenAICompatibleProvider[] = [];
/**
 * 正在问 `/models` 的服务 id。
 *
 * 模型清单不从预设写死：配好 Key 就向网关要一次真实清单，写进
 * `cloud-config.json`。这份 Set 只防「同一次重建里反复发请求」，请求结束就
 * 删——失败的服务下次重建还能再试。
 */
const cloudModelRefresh = new Set<string>();
/**
 * 本地模型（Ollama）。它有两个身份：
 *
 * - 「本地」模式下唯一的回答者（隐私任务）；
 * - 其他模式下不参与提问，只在**汇总**阶段读各家回答并写结论。
 *
 * 保存一份引用是因为汇总要直接调它，而汇总不走选人名单——它不在 SubAgent
 * 池里被挑中，而是在回答都回来之后才被叫到。
 */
let localProvider: OllamaProvider | null = null;
let debates: DebateOrchestrator | null = null;
/**
 * 方案评审辩论 → 任务 / 成员名 / 已发事件键。
 *
 * 辩论引擎只知道 debateId，不知道是哪条任务的评审；这里在 `debatePlan`
 * 开始评审时登记，结束后删除。`onProgress` 按它决定要不要发 round.peer，
 * 手动辩论与知识空间辩论因此完全不受影响。
 */
const planReviewScopes = new Map<string, {
  taskId: string;
  planId: string;
  roundId: string;
  topics: string[];
  labels: Map<string, string>;
  seen: Set<string>;
  /** 已完成并解释过的轮次数；只在新一轮落盘时补一条继续/结束原因。 */
  roundsSeen: number;
  /** 本次上限轮数；null 表示不设固定轮数。 */
  maxRounds: number | null;
  /** 每个成员这一轮的累积全文；通道给的是增量，store 只留快照。 */
  streams: Map<string, { text: string; reasoning: string }>;
  /** 每个成员上一次转发的时间：按 150ms 节流，正文仍然一行行长。 */
  pulse: Map<string, number>;
}>();
/**
 * 模型调用记账比展示 scope 活得更久：硬等待可能先返回，在途发言仍会继续结算。
 * 单独保留到「辩论终态且 activeCalls 归零」，避免把正常 finished 事件静默丢掉。
 */
const debateAccountingScopes = new Map<string, {
  taskId: string;
  roundId: string;
  sourceTypes: Map<string, ModelCallSourceType>;
  activeCalls: number;
  terminal: boolean;
}>();
/** onStart 只能拿到 state；taskId/名字在 debatePlan 里备好，start 内同步消费。 */
let pendingReview: {
  taskId: string; planId: string; roundId: string; topics: string[];
  labels: Map<string, string>; maxRounds: number | null;
  sourceTypes: Map<string, ModelCallSourceType>;
} | null = null;
/** 语义导航：按工作区根复用语言服务；只读，不联网。专用 Provider 优先，其余走通用 LSP。 */
let appearanceStore: AppearanceStore | null = null;
let appearance: AppearancePreferences = normalizeAppearance(null);
let lspRegistry: LspProviderRegistry | null = null;
/** 本轮改动快照："还原本轮" 用；按 taskId 分目录。 */
let snapshotStore: SnapshotStore | null = null;
/** Embedding 提供方：只提供 provider API，不接代码索引（与 opencode 对齐）。 */
let embeddingService: EmbeddingService | null = null;
/** 本地工程智能：AST + SQLite/FTS5 + 记忆 + Link；CGC/Graphiti 有运行时再替换 Adapter。 */
let codeIndexService: CodeIndexService | null = null;
/**
 * 全局记忆（横切服务，独立 `userData/memory.sqlite`）。
 *
 * 刻意不挂到 code-index 的库上：`deleteProject` 会连工程记忆一起截断，
 * 而跨会话长期记忆不该因为删一个工程索引就没了。
 */
let memoryService: MemoryService | null = null;
/** 工程智能运行模式/外部服务配置；密码在 apiKeys。 */
let codeIntelligenceConfigStore: CodeIntelligenceConfigStore | null = null;
let managedNeo4j: ManagedNeo4j | null = null;
let codeIntelligenceConfig: CodeIntelligenceConfig = {
  mode: 'local', cgcEnabled: true, graphitiEnabled: true, neo4jUrl: '', neo4jUser: 'neo4j',
  managed: false, autoStart: false, autoStop: false, neo4jHome: '', passwordConfigured: false
};
let verdicts: VerdictStore | null = null;
let evidencePacks: EvidencePackStore | null = null;
const verdictByConversation = new Map<string, JudgeVerdict>();

/**
 * 合并多个云端 Provider 的用量。
 *
 * 分开求和而不是取第一个：用户可能同时配了 DeepSeek 和 OpenCode，只看第一个
 * 会让预算显示偏低一半。`cost` 按币种分组，不同币种不能相加。
 */
function mergedUsage(): {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cost: Array<{ currency: string; amount: number }>;
  unknownUsageCalls: number;
} | null {
  const summaries = cloudProviders.map(provider => provider.usageSummary()).filter(Boolean);
  if (summaries.length === 0) return null;
  const cost = new Map<string, number>();
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let unknownUsageCalls = 0;
  for (const summary of summaries) {
    calls += summary.calls;
    inputTokens += summary.inputTokens;
    outputTokens += summary.outputTokens;
    unknownUsageCalls += summary.unknownUsageCalls;
    for (const item of summary.cost) cost.set(item.currency, (cost.get(item.currency) ?? 0) + item.amount);
  }
  return {
    calls,
    inputTokens,
    outputTokens,
    cost: [...cost.entries()].map(([currency, amount]) => ({ currency, amount })),
    unknownUsageCalls
  };
}

/**
 * Rebuild the agent pool from the sources that are switched on.
 *
 * Two layers, deliberately: a `ProviderSubAgent` is the participant (identity,
 * session, health) and a `PageBrowserAdapter` is the thing that types into the
 * page. They are built here and nowhere else, so "which AI is speaking" and
 * "which DOM does it speak through" are decided in one place and can be argued
 * about in one place.
 *
 * A disabled source is not an agent: it is a page that is not there, and
 * counting it would make the readiness pill say "1/4" on a fresh install. The
 * registry is mutated rather than replaced because `ConversationRunner` holds
 * this exact instance.
 */
function rebuildChannels() {
  registry.replaceAll(
    sources
      .filter(source => source.enabled)
      .map(source => {
        const adapter = new PageBrowserAdapter({
          id: source.id,
          label: source.label,
          adapter: adapterFor(source.id),
          // Only a site whose profile measured it gets to answer while signed
          // out; everything else keeps the old "login first" gate.
          guestUsable: guestUsableFor(source.id)
        });
        return new ProviderSubAgent(
          {
            id: source.id,
            label: source.label,
            role: `代表 ${source.label} 参与研究，只说自己看到的和能证明的部分`
          },
          adapter
        );
      })
  );
  rebuildProviders();
  // Ollama 里实际装了哪些模型，只有问它才知道；问到了就重建成员清单，
  // 让新拉的模型立刻能当辩手。
  void refreshLocalModels();
}

/**
 * 用 Ollama 的真实模型清单覆盖兜底值。
 *
 * 失败不抛：Ollama 没起是常见状态，清单保持为空，health() 会逐条说明不可用。
 */
async function refreshLocalModels(): Promise<void> {
  if (!localProvider) return;
  try {
    const models = await localProvider.listModels();
    const names = models.map(model => model.id).filter(name => typeof name === 'string' && name.length > 0);
    if (names.join('\u0000') === localModels.join('\u0000')) return;
    localModels = names;
    rebuildProviders();
  } catch {
    /* 读不到就用兜底清单，不把启动流程拖垮 */
  }
}

/**
 * 名单随来源开关一起重建。网页 Provider 直接包现有的 SubAgent（只读适配，
 * 不碰页面）；本地与云端每个模型一个可执行成员。
 *
 * `apiKeys` 还没初始化时不注册云端——一个没有 Key 的 Cloud Provider 在
 * health() 里就是不可用，没必要先造出来再解释。
 */
function rebuildProviders() {
  const providers: ModelProvider[] = [];
  for (const agent of registry.list()) providers.push(new WebChannelProvider(agent));
  providers.push(new OllamaProvider(
    localModels[0] ? { defaultModel: localModels[0] } : {}
  ));
  localProvider = providers[providers.length - 1] as OllamaProvider;
  cloudCatalog = [];
  cloudProviders = [];
  if (apiKeys) {
    // OpenCode Go 的官方「客户端要求」：自报 User-Agent，并带一个稳定的
    // x-opencode-session。用安装目录指纹当会话标识——同一套安装每次都一样，
    // 不落盘、不含任何个人信息，也不随重启变化。
    const openCodeSession = createHash('sha256').update(app.getPath('userData')).digest('hex').slice(0, 24);
    // 内置三条 + 用户从目录加进来的 + 自定义端点。
    // 「有配置记录」就是「已经加过」：目录项只有在添加/改端点时才写记录，
    // 没加过的不会凭空出现在列表里。自定义服务没有代码里的预设可查，名字
    // 与端点只能从 cloud-config.json 读回来；读不出端点就不注册，免得列表
    // 里出现一个点了必然报错的空壳。
    const entries: CloudPreset[] = [...CLOUD_PRESETS];
    for (const [id, record] of Object.entries(cloudConfigs?.all() ?? {})) {
      const baseUrl = typeof record.baseUrl === 'string' ? record.baseUrl.trim() : '';
      if (!/^https?:\/\//.test(baseUrl)) continue;
      const models = normalizeModels(record.models);
      if (isUserProvider(id)) {
        entries.push({
          id,
          label: typeof record.label === 'string' && record.label.trim() ? record.label.trim() : id.replace(/^user:/, ''),
          baseUrl,
          models
        });
        continue;
      }
      // 内置三条已经在里面，不要重复注册；目录里的其它服务（Groq、百炼…）
      // 只有被添加过才会有记录。
      if (CLOUD_PRESETS.some(preset => preset.id === id)) continue;
      const entry = catalogEntryOf(id);
      if (!entry) continue;
      entries.push({
        id,
        label: entry.label,
        baseUrl,
        models: models.length > 0 ? models : [...entry.models],
        note: entry.note
      });
    }
    for (const preset of entries) {
      const resolved = resolvePreset(preset, cloudConfigs?.get(preset.id));
      cloudCatalog.push(resolved);
      const provider = new OpenAICompatibleProvider({
        id: resolved.id,
        label: resolved.label,
        baseUrl: resolved.baseUrl,
        models: resolved.models,
        defaultModel: resolved.models[0],
        keyStore: apiKeys,
        ...(resolved.id === 'opencode-go'
          ? {
              extraHeaders: {
                'user-agent': `ThinkFusion/${app.getVersion() || '0.1.0'}`,
                'x-opencode-session': openCodeSession
              },
              replayToolCallsAsTextModels: OPENCODE_GO_TEXT_TOOL_REPLAY_MODELS
            }
          : {})
      });
      cloudProviders.push(provider);
      providers.push(provider);
    }
  }
  providerRegistry.replaceAll(providers);
  extraAgents = [];
  for (const provider of providers) {
    if (provider.type === 'web') continue;
    // 本地模型的候选来自 Ollama 的配置常量；云端用刚才解析出的清单，
    // 不再有任何一处硬编码的 CLOUD_MODELS。
    const models = provider.type === 'local'
      ? localModels
      : cloudCatalog.find(item => item.id === provider.id)?.models ?? [];
    for (const modelId of models) extraAgents.push(new ProviderBackedSubAgent(provider, modelId));
  }
  // 有 Key、但模型清单还停在预设（或为空）的服务，后台补一次真实清单。
  // 放在重建末尾而不是启动流程里：任何一条改配置的路径都会走到这里。
  refreshMissingCloudModels();
}

/**
 * 读网关的真实模型清单（OpenAI 的 `{ data: [{ id }] }`）。
 *
 * 为什么不让界面 / 预设替用户填模型名：网关今天返回 30 个模型，预设只敢列
 * 其中几个，用户照着预设选就会以为「这家只有这几条」。这里每次免费问一次
 * `/models`（不烧 token），拿到的才是这一问真能调的东西。
 *
 * 认不出结构就明确报错，不回空数组——「这家没有模型」和「我没读懂回执」是
 * 两件事，混成一件会让界面显示一个不可能正确的清单。
 */
async function discoverModelsFrom(baseUrl: string, key: string): Promise<string[]> {
  const openCodeSession = createHash('sha256').update(app.getPath('userData')).digest('hex').slice(0, 24);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/models`, {
      headers: {
        authorization: `Bearer ${key}`,
        // OpenCode Go 的客户端要求：自报 User-Agent，并带稳定的会话标识。
        ...(baseUrl.includes('opencode.ai')
          ? { 'user-agent': `ThinkFusion/${app.getVersion() || '0.1.0'}`, 'x-opencode-session': openCodeSession }
          : {})
      },
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`端点返回 ${response.status}，检查 Key 或端点是否以 /v1 结尾`);
    const payload = (await response.json()) as { data?: Array<{ id?: unknown }> };
    const models = normalizeModels(
      (Array.isArray(payload.data) ? payload.data : []).map(item => (typeof item?.id === 'string' ? item.id : ''))
    );
    if (models.length === 0) throw new Error('端点没有返回可识别的模型清单（只认 OpenAI 的 /models 格式）');
    return models.slice(0, 200);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error('获取模型超时（10 秒）');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 把网关的完整清单记进配置。
 *
 * `catalog` 永远是网关报的全部模型；`models` 是用户勾选的那一部分。第一次
 * 读到清单时两者相同；用户之后在「选择模型」里取消勾选，`catalog` 仍然
 * 留着，想加回来还有候选可勾。用户勾过（`modelsPicked`）就不再拿新清单
 * 覆盖他的选择——那是他自己的决定，不是我们需要帮他更新的缓存。
 *
 * @returns 记完之后这一问实际会用的模型清单。
 */
function recordDiscoveredModels(id: string, models: string[]): string[] {
  const record = cloudConfigs?.get(id);
  const keepSelection = record?.modelsPicked === true;
  const selected = keepSelection ? normalizeModels(record?.models) : [];
  cloudConfigs?.set(id, {
    catalog: models,
    modelsFromGateway: true,
    ...(keepSelection && selected.length > 0 ? {} : { models })
  });
  return keepSelection && selected.length > 0 ? selected : models;
}

/** 一家服务可勾选的完整候选：网关报过的，加上已选但网关这次没报的旧模型。 */
function cloudCandidates(id: string): string[] {
  const record = cloudConfigs?.get(id);
  const resolved = cloudCatalog.find(item => item.id === id);
  return normalizeModels([...(record?.catalog ?? []), ...(resolved?.models ?? [])]);
}

/**
 * 已配 Key、清单还不是网关给的，后台补一次真实清单。
 *
 * 判断依据是「这份清单有没有从 `/models` 读过」，不是「列表空不空」：
 * 预设本来就带几条模型名，按长度判断会永远认为已经拿到了，用户也就永远
 * 看不到网关的真实清单。问到了就写进去并重建，下次启动直接用它。失败就保持
 * 原样——断网或 Key 无效时，预设仍是一个能显示的兜底，不会让列表变成空白。
 */
function refreshMissingCloudModels(): void {
  if (!cloudConfigs || !apiKeys) return;
  for (const service of cloudCatalog) {
    if (!apiKeys.has(service.id)) continue;
    if (cloudConfigs.get(service.id)?.modelsFromGateway) continue;
    if (cloudModelRefresh.has(service.id)) continue;
    const key = apiKeys.get(service.id);
    if (!key) continue;
    cloudModelRefresh.add(service.id);
    void discoverModelsFrom(service.baseUrl, key)
      .then(models => {
        if (models.length === 0) return;
        recordDiscoveredModels(service.id, models);
        rebuildProviders();
      })
      // 拿不到清单不是故障：预设兜底还在，界面照实显示「已配置 Key」。
      .catch(() => undefined)
      .finally(() => cloudModelRefresh.delete(service.id));
  }
}

/** `providerId:modelId` —— 模型名里也可能有冒号，所以只在第一个冒号切开。 */
function splitCloudMemberId(id: string): { providerId: string; modelId: string } | null {
  const colon = id.indexOf(':');
  if (colon <= 0 || colon >= id.length - 1) return null;
  return { providerId: id.slice(0, colon), modelId: id.slice(colon + 1) };
}

/** 由本轮选定的模型判定工程意图，失败由会话中断。 */
async function routeEngineeringWithModel(input: {
  text: string;
  attachmentNames: readonly string[];
  attachmentExcerpts?: ReadonlyArray<{ name: string; text: string }>;
  hasProject: boolean;
  executionMode?: ExecutionMode;
  leadAgentId?: string;
  selectedCloudModels?: string[];
  selectedCliAgents?: string[];
  selectedLocalModels?: string[];
  onDelta?: (chunk: { text?: string; reasoning?: string; reset?: boolean }) => void;
  plans?: RoutingPlanContext;
  /** 同一会话的前几轮；用于理解「+4」这类追问。 */
  conversationContext?: readonly string[];
}): Promise<RoutingVerdict | null> {
  const question = buildRoutingQuestion(input);
  const request = { question, system: [ROUTING_SYSTEM] };
  const mode = input.executionMode;
  const push = (chunk: { text?: string; reasoning?: string; reset?: boolean }) => {
    try {
      input.onDelta?.(chunk);
    } catch {
      /* 界面增量失败不能挡住判定 */
    }
  };

  const fromProvider = async (
    provider: NonNullable<typeof localProvider> | (typeof cloudProviders)[number],
    modelId: string | undefined,
    timeoutMs: number
  ): Promise<RoutingVerdict | null> => {
    const signal = AbortSignal.timeout(timeoutMs);
    const req = modelId ? { ...request, modelId } : request;
    const target = modelId ? `${provider.id}:${modelId}` : provider.id;
    const startedAt = Date.now();
    let gotToken = false;
    // 首包前每秒心跳：云端冷启动常见 5–15s，没有输出就会被当成卡住。
    const beat = setInterval(() => {
      if (gotToken) return;
      const waited = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      push({
        reset: true,
        reasoning: `正在问 ${target} 做工程判定…\n已等待 ${String(waited)}s（连通中，等待思考/判定首包）`
      });
    }, 1000);
    push({
      reset: true,
      reasoning: `正在问 ${target} 做工程判定…\n已发出请求，等待思考/判定首包`
    });
    try {
      if (provider.streamChunks) {
        let text = '';
        let reasoning = '';
        let pulse = 0;
        let sent = false;
        for await (const chunk of provider.streamChunks(req, signal)) {
          if (chunk.text) text += chunk.text;
          if (chunk.reasoning) reasoning += chunk.reasoning;
          if (!gotToken && (text || reasoning)) gotToken = true;
          const now = Date.now();
          // 首包立刻推（含纯 reasoning）：否则用户只看见等待空壳。
          if ((!sent && (text || reasoning)) || (sent && now - pulse >= 80)) {
            sent = true;
            pulse = now;
            push({
              ...(text ? { text } : {}),
              ...(reasoning ? { reasoning } : {}),
              reset: true
            });
          }
        }
        if (text || reasoning) {
          gotToken = true;
          push({
            ...(text ? { text } : {}),
            ...(reasoning ? { reasoning } : {}),
            reset: true
          });
        }
        return parseRoutingVerdict(text);
      }
      const answer = await provider.generate(req, signal);
      gotToken = true;
      if (answer.reasoning || answer.text) {
        push({
          ...(answer.text ? { text: answer.text } : {}),
          ...(answer.reasoning ? { reasoning: answer.reasoning } : {}),
          reset: true
        });
      }
      return parseRoutingVerdict(answer.text);
    } catch (error) {
      throw new Error(`${target} 未完成判定：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      clearInterval(beat);
    }
  };

  const asCliId = (id: string) => id.startsWith('cli:') ? id : `cli:${id}`;
  const selectedCli = input.selectedCliAgents?.map(asCliId);
  const selectedLocal = input.selectedLocalModels?.map(id =>
    localProvider && !id.startsWith(`${localProvider.id}:`) ? `${localProvider.id}:${id}` : id);
  const cloudTarget = input.selectedCloudModels?.[0] ?? selectedCli?.[0];
  const localTarget = selectedLocal ? selectedLocal[0] : localProvider?.id;
  const target = input.leadAgentId ?? (mode === 'local' ? localTarget
    : mode === 'cloud' ? cloudTarget
    : selectedLocal?.[0] ?? cloudTarget ?? localTarget);
  if (!target) throw new Error('当前执行档没有选定判定模型');

  const parts = splitCloudMemberId(target);
  const useLocal = localProvider && (target === localProvider.id || parts?.providerId === localProvider.id);
  let verdict: RoutingVerdict | null;
  if ((mode === 'local' || mode === 'hybrid') && useLocal && localProvider) {
    if (selectedLocal && !selectedLocal.includes(target)) {
      throw new Error(`${target} 不在本轮所选本地模型中`);
    }
    verdict = await fromProvider(localProvider, parts?.modelId, ROUTING_TIMEOUT_MS);
  } else if ((mode === 'cloud' || mode === 'hybrid') && target.startsWith('cli:')) {
    const cli = cliAnswerAgents.find(agent => agent.id === target);
    if (!cli || (selectedCli && !selectedCli.includes(target))) {
      throw new Error(`${target} 不在本轮可用的 CLI 来源中`);
    }
    const health = await cli.health();
    if (!health.available) throw new Error(`${cli.label} 不可用：${health.detail ?? '来源未就绪'}`);
    push({ reset: true, reasoning: `正在问 ${cli.label} 做工程判定…` });
    const answer = await cli.ask({ ...request, stage: 'initial', timeoutMs: CLOUD_ROUTING_TIMEOUT_MS });
    push({ text: answer.text, ...(answer.reasoning ? { reasoning: answer.reasoning } : {}), reset: true });
    verdict = parseRoutingVerdict(answer.text);
  } else if ((mode === 'cloud' || mode === 'hybrid') && parts && !useLocal) {
    if (input.selectedCloudModels && !input.selectedCloudModels.includes(target)) {
      throw new Error(`${target} 不在本轮所选云端模型中`);
    }
    const provider = cloudProviders.find(item => item.id === parts.providerId);
    if (!provider || !apiKeys?.has(parts.providerId)) throw new Error(`${target} 不可用或缺少 API Key`);
    verdict = await fromProvider(provider, parts.modelId, CLOUD_ROUTING_TIMEOUT_MS);
  } else {
    throw new Error(`${target} 不适用于当前执行档`);
  }
  if (!verdict) throw new Error(`${target} 未返回有效的工程判定 JSON`);
  return verdict;
}

/**
 * 辩论候选：逐个问 health()，不用「注册表里有这个名字」冒充可用。
 *
 * Phase G 的 eligible 只看 extraAgents 里有没有这个 id，于是没配 Key 的
 * openai:gpt-4o-mini 也被算成可用成员，界面能发起、实际每轮都失败，
 * 一场双边辩论静默变成单边。这里把真实原因（detail）一并交给界面。
 */
async function debateCandidates(filter?: {
  ids?: readonly string[];
  /** 方案评审不用网页；探活网页会再空等一轮。 */
  excludeWeb?: boolean;
}): Promise<DebateCandidate[]> {
  type Entry = {
    id: string;
    label: string;
    type: DebateCandidate['type'];
    cli?: boolean;
    providerId?: string;
    health: () => Promise<{ available: boolean; detail?: string }>;
  };
  let entries: Entry[] = [
    ...registry.list().map(agent => ({ id: agent.id, label: agent.label, type: 'web' as const, health: () => agent.health() })),
    ...extraAgents.map(agent => ({
      id: agent.id,
      label: agent.label,
      type: agent.sourceType as DebateCandidate['type'],
      providerId: agent.provider.id,
      health: () => agent.health()
    })),
    // CLI 属云端一类（2026-11-15 裁决：可以主导 / 回答 / 辩论 / 执行）：
    // 辩论候选里按 cloud 列出来，但标上 `cli` 让名单仍写 `selectedCliAgents`。
    ...cliAnswerAgents.map(agent => ({
      id: agent.id,
      label: agent.label,
      type: 'cloud' as const,
      cli: true,
      health: () => agent.health()
    }))
  ];
  if (filter?.excludeWeb) entries = entries.filter(entry => entry.type !== 'web');
  if (filter?.ids !== undefined) {
    const wanted = new Set(filter.ids);
    entries = entries.filter(entry => wanted.has(entry.id));
  }
  // 同一 Provider 只探一次：结果复用到同 Provider 下其它模型。
  const probeOf = uniqueByProvider(entries.map(entry => ({
    id: entry.id,
    sourceType: entry.type,
    ...(entry.providerId ? { providerId: entry.providerId } : {}),
    entry
  })));
  const healthByKey = new Map<string, { available: boolean; detail?: string }>();
  await Promise.all(probeOf.map(async item => {
    const key = item.providerId ? `provider:${item.providerId}` : `agent:${item.id}`;
    try {
      const status = await item.entry.health();
      healthByKey.set(key, { available: status.available, ...(status.detail ? { detail: status.detail } : {}) });
    } catch (error) {
      healthByKey.set(key, {
        available: false,
        detail: error instanceof Error ? error.message : String(error)
      });
    }
  }));
  return entries.map(entry => {
    const key = entry.providerId ? `provider:${entry.providerId}` : `agent:${entry.id}`;
    const status = healthByKey.get(key) ?? { available: false, detail: '未探活' };
    return {
      id: entry.id,
      label: entry.label,
      type: entry.type,
      available: status.available,
      detail: status.detail,
      ...(entry.cli ? { cli: true } : {})
    };
  });
}

/** 步骤身份索引：step.preparing 记下来，供同一 stepId 的 started/completed 补齐。 */
const stepIdentity = new Map<string, StepIdentity>();

/** Single funnel for events: persist for replay, then push to the renderer. */
/**
 * 任务完成报告 → 记忆候选（旁路）。
 *
 * 决策/约束仍按明确措辞提取；排障经验必须由已结算报告的 `verification`
 * 成功检查证明。`sourceMessageIds` 必须是**真实**用户消息：优先匹配任务
 * 的 userPrompt，其次取任务创建前的最后一条 user 消息。找不到就不生成。
 */
function extractTaskMemoryAsync(taskId: string, summary: string): void {
  const service = memoryService;
  if (!service || !service.getSettings().enabled || !store) return;
  const task = store.getTask(taskId);
  if (!task || task.status !== 'completed') return;
  const conversationId = task?.conversationId;
  const root = task?.workspaceRoot;
  if (!conversationId || !root) return;
  const conversation = store.getConversation(conversationId);
  const identity = resolveMemoryIdentity({
    workspaceId: conversation?.workspaceId,
    projectRoot: root,
    trustedProjectRoot: root,
    workspaces: workspaceList?.all() ?? []
  });
  const proof = proofOfMemoryIdentity(identity);
  const issue = memoryIdentityIssue(identity);
  if (issue) {
    emit({
      type: 'log',
      at: Date.now(),
      taskId,
      level: 'info',
      message: `任务报告记忆身份未完整绑定（${issue}）；未证明的 scope 不写入。`
    });
  }
  if (!proof.projectId) return;
  const users = store.listMessages(conversationId).filter(message => message.role === 'user');
  const prompt = task?.userPrompt?.trim() ?? '';
  const source = (prompt ? users.find(message => message.text.trim() === prompt) : undefined)
    ?? [...users].reverse().find(message => message.at <= (task?.createdAt ?? Date.now()))
    ?? users[0];
  if (!source) return;
  void Promise.resolve()
    .then(() =>
      service.extractTaskReport({
        taskId,
        conversationId,
        summary,
        taskStatus: task.status,
        ...(task?.title ? { taskTitle: task.title } : {}),
        ...(task?.userPrompt ? { symptom: task.userPrompt } : {}),
        decisions: [summary],
        reports: store!.allReportsFor(taskId),
        projectId: proof.projectId,
        projectRoot: proof.projectRoot,
        sourceMessageIds: [source.messageId]
      })
    )
    .catch(() => undefined);
}

/**
 * GM05：允许外部观察增强器看到的任务报告只包含终态、真实检查状态和稳定引用。
 * 不发送用户原话、任务正文、代码 diff、工具原始输出或命令文本；增强器失败
 * 也不能影响已经落库的任务报告。
 */
function observeEnhancerTaskReport(task: AgentTask, report: ExecutionReport): void {
  const service = memoryService;
  const host = memoryEnhancerHost;
  if (!service?.getSettings().enabled || !host) return;
  const conversation = task.conversationId ? store.getConversation(task.conversationId) : null;
  const identity = resolveMemoryIdentity({
    workspaceId: conversation?.workspaceId,
    projectRoot: task.workspaceRoot,
    ...(task.workspaceRoot ? { trustedProjectRoot: task.workspaceRoot } : {}),
    workspaces: workspaceList?.all() ?? []
  });
  const proof = proofOfMemoryIdentity(identity);
  if (!proof.projectId) return;
  const checks = report.verification?.checks;
  void host.observeTaskReport({
    eventId: `report:${task.taskId}:${report.roundId}:${report.planId}`,
    scope: { scope: 'PROJECT', scopeId: proof.projectId, projectId: proof.projectId },
    occurredAt: report.createdAt,
    taskId: task.taskId,
    roundId: report.roundId,
    reportStatus: report.status,
    verification: {
      verified: report.verification?.verified === true,
      compile: checks?.compile.status ?? 'skipped',
      ...(checks?.run ? { run: checks.run.status } : {}),
      tests: checks?.tests.status ?? 'skipped',
      diagnostics: checks?.diagnostics.status ?? 'skipped',
      changedFiles: report.verification?.changedFiles ?? 0
    },
    sourceRefs: [
      `task:${task.taskId}`,
      `round:${report.roundId}`,
      `report:${report.planId}`,
      `report-status:${report.status}`
    ]
  }).catch(() => undefined);
}

function contextManagerConfig(): unknown {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(app.getPath('userData'), 'context-manager.json'), 'utf8')
    );
  } catch {
    /* 没有配置文件就走默认 */
    return null;
  }
}

/** LT-P4：优先级 环境变量 > 配置文件 > 默认关闭（见 shared/context-manager-setting）。 */
function contextManagerEnabled(): boolean {
  return resolveContextManagerSwitch({
    env: process.env.THINKFUSION_CONTEXT_MANAGER,
    config: contextManagerConfig()
  }).enabled;
}
/**
 * M3-2 反空转阈值的取值：环境变量 > 配置文件 > 默认（与 context-manager 同一优先级）。
 *
 * 这是这条判定的回退开关——现网如果出现「正常推进的任务被误判成空转」，
 * 把数调大（例如 `10,10`）即等效关闭，不需要改代码或删判定分支。
 */
function noProgressLimitsConfig(): unknown {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(app.getPath('userData'), 'no-progress.json'), 'utf8')
    );
  } catch {
    /* 没有配置文件就走默认 */
    return null;
  }
}
let defaultContextManager: DefaultContextManager | null = null;
let checkpointStore: ContextCheckpointStore | null = null;
let checkpointArchive: ContextArchiveStore | null = null;

function checkpointStores(): { store: ContextCheckpointStore; archive: ContextArchiveStore } {
  if (!checkpointStore || !checkpointArchive) {
    const baseDir = path.join(app.getPath('userData'), 'context-checkpoints');
    checkpointStore = new ContextCheckpointStore({ baseDir });
    checkpointArchive = new ContextArchiveStore(baseDir);
  }
  return { store: checkpointStore, archive: checkpointArchive };
}

/**
 * 摘要模型：只用本地/云端 Provider，不占用网页会话。
 * 没有可用 Provider 时抛错，由 ContextManager 记录 compaction.failed 并保留旧上下文。
 */
async function summarizeContextHistory(input: {
  owner: ContextOwner;
  runId: string;
  history: ContextHistoryItem[];
  evidenceRefs: string[];
  providerId: string;
  modelId: string;
}): Promise<Awaited<ReturnType<typeof summarizeHistory>>> {
  // 优先用这一问实际使用的模型；找不到就退到任一本地/云端成员。
  // 网页通道不参与：它没有 system/JSON 契约，摘要必须可校验。
  const agent = [...extraAgents, ...cliAnswerAgents].find(item =>
    item.sourceType !== 'web' && (item.id === input.modelId
      || ('modelId' in item && item.modelId === input.modelId))
  );
  if (!agent) {
    throw new Error(`本轮模型 ${input.modelId} 没有可用的 Provider 摘要口，不改用其他未勾选来源`);
  }
  const sourceType = agent.sourceType;
  if (sourceType === 'web') {
    throw new Error('网页通道没有可校验的摘要契约，不改用网页会话做上下文摘要');
  }
  const run = () => summarizeHistory(input, {
    ask: async ({ prompt, timeoutMs, signal }) => {
      const answer = await agent.ask({
        question: prompt,
        stage: 'challenge',
        timeoutMs,
        signal
      });
      return answer.text;
    }
  });
  if (input.owner.ownerType !== 'agent-task') return run();
  const callId = `context-summary-${randomUUID()}`;
  return recordModelCall(
    emit,
    {
      taskId: input.owner.taskId,
      callId,
      requestId: callId,
      purpose: 'context_summary',
      sourceType,
      providerId: input.providerId,
      modelId: input.modelId,
      participantId: agent.id
    },
    run,
    {
      statusOf: error => {
        if (error instanceof Error && error.name === 'SummaryTimeoutError') return 'timeout';
        if (error instanceof Error && /取消|abort/i.test(error.message)) return 'cancelled';
        return 'failed';
      },
      describe: result => ({ outputChars: JSON.stringify(result.summary).length })
    }
  );
}

function contextManagerFor(): DefaultContextManager | null {
  if (!contextManagerEnabled()) return null;
  if (defaultContextManager) return defaultContextManager;
  const tuning: ContextManagerTuning = contextManagerTuning(contextManagerConfig());
  defaultContextManager = new DefaultContextManager({
    onEvent: ({ type, owner, payload }) => {
      const base = {
        type: 'context.event' as const,
        at: Date.now(),
        event: type,
        context: payload
      };
      emit(owner.ownerType === 'agent-task'
        ? { ...base, taskId: owner.taskId }
        : { ...base, conversationId: owner.conversationId });
    },
    compaction: {
      ...tuning,
      summarize: summarizeContextHistory,
      commit: async input => {
        const { store: cps, archive } = checkpointStores();
        const checkpointId = `cp_${randomUUID()}`;
        const now = Date.now();
        const checkpoint: ContextCheckpoint = {
          contractVersion: 1,
          checkpointId,
          owner: input.owner,
          ...(input.owner.ownerType === 'agent-task'
            ? { taskId: input.owner.taskId }
            : { conversationId: input.owner.conversationId }),
          runId: input.runId,
          contextId: input.contextId,
          sourceStartSeq: 0,
          sourceEndSeq: input.history.length,
          sourceEventIds: input.history.map(item => item.eventId),
          sourceEventIdsPreview: input.history.slice(0, 20).map(item => item.eventId),
          summary: input.summary,
          summaryHash: input.summaryHash,
          retainedEventIds: input.retainedEventIds,
          evidenceRefs: input.history.flatMap(item => item.evidenceRefs ?? []),
          modelId: input.modelId,
          inputTokensBefore: input.inputTokensBefore,
          inputTokensAfter: null,
          status: 'prepared',
          createdAt: now
        };
        const event: AgentEvent = {
          type: 'context.event',
          at: now,
          event: 'context.compaction.committed',
          context: {
            contextId: input.contextId,
            checkpointId,
            ownerType: input.owner.ownerType,
            ownerId: input.owner.ownerId,
            modelId: input.modelId,
            inputTokensBefore: input.inputTokensBefore,
            inputTokensAfter: input.inputTokensAfter,
            sourceEventIdsPreview: checkpoint.sourceEventIdsPreview
          },
          ...(input.owner.ownerType === 'agent-task'
            ? { taskId: input.owner.taskId }
            : { conversationId: input.owner.conversationId })
        };
        const enriched: AgentEvent = {
          ...event,
          eventId: randomUUID(),
          ...(event.type === 'context.event' && 'taskId' in event && typeof event.taskId === 'string'
            ? { runId: event.taskId, sequence: store.nextSequence(event.taskId) }
            : {}),
          phase: phaseOfEvent('context.event')
        };
        await commitContextCheckpoint({
          owner: input.owner,
          runId: input.runId,
          contextId: input.contextId,
          checkpoint,
          sourceEvents: input.history,
          event: enriched
        }, { store: cps, archive, journal: store });
        // Journal 已原子写入指针+事件；这里只补一次渲染进程广播，不重复落库。
        sendToRenderer('agent:event', enriched);
        return { checkpointId, retainedEventIds: input.retainedEventIds, eventPersisted: true };
      }
    },
    recover: async ({ owner, runId }) => {
      const { store: cps, archive } = checkpointStores();
      const file = await cps.read(owner);
      const active = file?.activeCache;
      if (!active || active.runId !== runId) return null;
      const checkpoint = await cps.find(owner, active.checkpointId);
      if (!checkpoint) return null;
      try {
        const { recoverContext } = await import('./context/checkpoint/commit');
        return await recoverContext({
          owner,
          runId,
          pointer: {
            contextId: checkpoint.contextId,
            checkpointId: active.checkpointId,
            activeRunId: runId
          }
        }, { store: cps, archive });
      } catch {
        return null;
      }
    }
  });
  return defaultContextManager;
}

/**
 * 只在开关开启且任务带 memory scope 时给 SubAgentTask 挂 contextState。
 * 历史取最近 20 条会话消息；任务事件暂不重复拼，避免与工程报告重复。
 */
function contextStateFor(task: SubAgentTask, sourceType: string): SubAgentTask['contextState'] | undefined {
  const manager = contextManagerFor();
  if (!manager) return undefined;
  const memory = task.memory;
  if (!memory) return undefined;
  const owner: ContextOwner | null = memory.taskId
    ? { ownerType: 'agent-task', ownerId: memory.taskId, taskId: memory.taskId, runId: memory.taskId }
    : memory.conversationId
      ? { ownerType: 'conversation', ownerId: memory.conversationId, conversationId: memory.conversationId, runId: memory.conversationId }
      : null;
  if (!owner) return undefined;
  const entry: ContextEntry = sourceType === 'cli' || sourceType === 'web'
    ? sourceType
    : memory.taskId
      ? 'engineering'
      : task.stage === 'challenge' ? 'debate' : 'master';
  const scope = contextScopeFor(entry);
  const allHistory: ContextHistoryItem[] = memory.conversationId && store
    ? store.listMessages(memory.conversationId).map(message => ({
        eventId: message.messageId,
        kind: 'message' as const,
        role: message.role === 'channel' || message.role === 'synthesis'
          ? 'assistant' as const
          : message.role === 'system' ? 'system' as const : 'user' as const,
        text: message.text,
        at: message.at
      }))
    : [];
  return {
    manager,
    owner,
    runId: owner.runId,
    // 每个入口按自己的范围取历史；Web/CLI 不在这里，scope=0。
    history: scope.systemAllowed ? scopeHistory(entry, allHistory) : [],
    evidenceRefs: []
  };
}

function emit(raw: AgentEvent) {
  const taskId = taskIdOf(raw);
  // 任务已被用户删除：在途 Provider 流可能还在吐 delta，不能把事件写回来。
  if (taskId && store && !store.getTask(taskId)) {
    forgetTask(stepIdentity, taskId);
    return;
  }
  // 任务完成报告里明确写出的决策/约束可以进候选（§4.1）。旁路，不 await。
  // 没有来源消息就**不生成**（MEM-06），所以这里要先找回那一轮的用户消息。
  if (raw.type === 'task.completed' && raw.taskId) extractTaskMemoryAsync(raw.taskId, raw.summary ?? '');
  // 先记后补：查不到的字段就留空，不拿相邻字段顶替（见 shared/event-identity）。
  rememberStepIdentity(stepIdentity, raw);
  const event = applyEventIdentity(stepIdentity, raw);
  const enriched: AgentEvent = taskId
    ? {
        ...event,
        eventId: event.eventId ?? randomUUID(),
        runId: event.runId ?? taskId,
        sequence: event.sequence ?? store?.nextSequence(taskId) ?? 1,
        phase: event.phase ?? phaseOfEvent(event)
      }
    : event;
  try {
    store?.appendEvent(enriched);
  } catch {
    /* Persisting events must never break the running task. */
  }
  sendToRenderer('agent:event', enriched);
  if (enriched.type === 'step.started') emitPluginMcpUsage(enriched);
  // TDL：步骤生命周期 → work.task.status（有种子才写；CAS 失败由投影跳过坏事件）。
  emitTdlFollowupFromStep(enriched);
}

/**
 * MCP 工具真正开始调用时，才把「插件参与」写进主对话。
 *
 * 插件可能同时声明技能与连接；只有 serverId 能唯一落到启用插件的连接清单时
 * 才发事件。查不到归属就不猜，普通 MCP 调用仍由 `step.started` 如实展示。
 */
function emitPluginMcpUsage(event: Extract<AgentEvent, { type: 'step.started' }>): void {
  if (event.tool !== 'mcp.call' && event.tool !== 'mcp.read') return;
  const args = event.args;
  const serverId = typeof args?.serverId === 'string' ? args.serverId : '';
  const tool = typeof args?.tool === 'string' ? args.tool : '';
  if (!serverId || !tool) return;
  const plugin = pluginForMcpConnection(pluginStore?.list() ?? [], serverId, tool);
  if (!plugin) return;
  const task = store?.getTask(event.taskId);
  emit({
    type: 'context.plugin.used',
    contextEventId: randomUUID(),
    at: Date.now(),
    taskId: event.taskId,
    ...(task?.conversationId ? { conversationId: task.conversationId } : {}),
    ...(event.runId ? { runId: event.runId } : {}),
    ...(event.roundId ? { roundId: event.roundId } : {}),
    ...(event.stepId ? { stepId: event.stepId } : {}),
    ...(event.callId ? { callId: event.callId } : {}),
    status: 'used',
    plugin: {
      id: plugin.id,
      name: plugin.name,
      version: plugin.current.version,
      connectionId: serverId,
      tool
    },
    detail: `已发起 MCP 工具调用：${serverId} / ${tool}`
  });
}

function emitTdlFollowupFromStep(raw: AgentEvent): void {
  if (raw.type !== 'step.started' && raw.type !== 'step.completed' && raw.type !== 'step.failed') return;
  const workId = typeof raw.taskId === 'string' ? raw.taskId : '';
  const stepId = typeof raw.stepId === 'string' ? raw.stepId : '';
  if (!workId || !stepId || !store) return;
  const current = rebuildWorkTasksFromEvents(workId, store.listEvents(workId)).get(`wt-${stepId}`);
  if (!current) return;
  const phase = raw.type === 'step.started' ? 'started' : raw.type === 'step.completed' ? 'completed' : 'failed';
  const detail =
    raw.type === 'step.failed' && 'error' in raw && raw.error != null
      ? String(raw.error)
      : raw.type === 'step.completed'
        ? `步骤 ${stepId} 已完成`
        : undefined;
  emit(
    workStatusEventFromStep({
      workId,
      stepId,
      phase,
      expectedRevision: current.revision,
      detail
    })
  );
  emitSubtaskCycleFollowup(raw);
}

/**
 * P1-02：步骤生命周期同时推进所属 L2 的独立循环。
 *
 * 只在任务真有 L2 子任务时写事件；没有分解的任务一条都不会多。
 * 失败时额外把依赖它的子任务标为 blocked——这是「一个子任务失败不重启整个
 * 工程」的可核对形态：失败的那条记失败，依赖它的记受阻，其余照旧成立。
 */
function emitSubtaskCycleFollowup(raw: AgentEvent): void {
  if (raw.type !== 'step.started' && raw.type !== 'step.completed' && raw.type !== 'step.failed') return;
  const workId = typeof raw.taskId === 'string' ? raw.taskId : '';
  const stepId = typeof raw.stepId === 'string' ? raw.stepId : '';
  if (!workId || !stepId || !store) return;
  const events = store.listEvents(workId);
  const tasks = [...rebuildWorkTasksFromEvents(workId, events).values()];
  const plan = projectSubtaskCyclesFromEvents({ workId, tasks, events: [...events, raw] });
  if (plan.cycles.length === 0) return;
  const owner = plan.cycles.find(cycle => cycle.stepIds.includes(stepId));
  if (!owner) return;
  emit({
    type: 'cycle.subtask.snapshot',
    at: raw.at ?? Date.now(),
    taskId: workId,
    workId,
    workTaskId: owner.workTaskId,
    cycleId: owner.cycleId,
    cycle: owner
  });
  const ownerTask = tasks.find(item => item.workTaskId === owner.workTaskId);
  if (ownerTask) {
    // L2 的终态由「步骤事实」归纳：Runtime 只给 L3 写生命周期，不补这一条
    // 进度树上子任务会永远停在 pending。
    if (
      raw.type === 'step.completed' &&
      (owner.stage === 'review' || owner.verdict === 'accepted') &&
      ownerTask.status !== 'completed'
    ) {
      emit({
        type: 'work.task.status',
        at: Date.now(),
        taskId: workId,
        workId,
        workTaskId: owner.workTaskId,
        status: 'completed',
        expectedRevision: ownerTask.revision,
        evidence: [{
          kind: 'step_result',
          ref: owner.stepIds.join(','),
          detail: `${owner.title} 的 ${String(owner.stepIds.length)} 个步骤全部完成`
        }]
      });
    }
    if (raw.type === 'step.failed' && ownerTask.status !== 'failed') {
      emit({
        type: 'work.task.status',
        at: Date.now(),
        taskId: workId,
        workId,
        workTaskId: owner.workTaskId,
        status: 'failed',
        expectedRevision: ownerTask.revision
      });
    }
  }
  if (raw.type !== 'step.failed') return;
  const blocked = dependentSubtasksToBlock(tasks, owner.workTaskId);
  for (const workTaskId of blocked) {
    const task = tasks.find(item => item.workTaskId === workTaskId);
    if (!task) continue;
    if (task.status === 'completed' || task.status === 'cancelled' || task.status === 'skipped') continue;
    if (task.status === 'blocked') continue;
    emit({
      type: 'work.task.status',
      at: Date.now(),
      taskId: workId,
      workId,
      workTaskId,
      status: 'blocked',
      expectedRevision: task.revision,
      blockedReason: `依赖的子任务 ${owner.workTaskId} 执行失败，先不执行`
    });
  }
}

function emitDeepSeek(event: DeepSeekEvent) {
  sendToRenderer('deepseek:event', event);
}

function emitConversation(event: ConversationEvent) {
  sendToRenderer('conversation:event', event);
  // 参与记录额外落一份 JSONL：会话事件原本只走 IPC，真机验收时没有任何
  // 可读面能证明「这一轮到底发了什么参与记录」。只记这一种事件，量很小。
  if (event.type === 'model.participation.observed') {
    try {
      fs.appendFileSync(
        path.join(app.getPath('userData'), 'conversation-participation.jsonl'),
        `${JSON.stringify(event)}\n`
      );
    } catch {
      /* 验收日志写失败不影响会话 */
    }
  }
  // General/Knowledge 也进入统一 TaskEvent；高频 answer.delta 不落盘，
  // message.added 已经保留最终文本。
  if (!store || event.type === 'answer.delta') return;
  try {
    const mapped = conversationEventToTaskEvent(event, { eventId: randomUUID(), sequence: 0 });
    if (!mapped) return;
    const enriched = { ...mapped, sequence: store.nextRunSequence(mapped.taskId) };
    store.appendRunEvent(enriched);
  } catch {
    /* run event 持久化失败不能影响会话 */
  }
}

/** 一场辩论在某一刻能读到的东西；实时面板与落盘快照共用同一份。 */
function debateSnapshotOf(state: DebateState): DebateSnapshot {
  return {
    status: state.status,
    ...(state.stopReason ? { stopReason: state.stopReason } : {}),
    rounds: [...state.rounds, ...(state.runningRound ? [state.runningRound] : [])].map(round => ({
      index: round.index,
      phase: round.phase ?? '',
      ...(round.pending && round.pending.length > 0 ? { pending: round.pending } : {}),
      messages: round.messages.map(message => ({
        author: message.agentId,
        kind: message.kind,
        text: message.text.length > 1200 ? `${message.text.slice(0, 1200)}…` : message.text,
        ...(message.reasoning ? { reasoning: message.reasoning } : {})
      }))
    }))
  };
}

/**
 * 「直接辩论」也输出到回答界面。
 *
 * 辩论本来只在「研究设置 → 辩论」弹窗里有时间线，主区域什么都看不到。
 * 现在把它挂到一条会话上：每 1.5 秒把轮次快照推给界面（谁在说、还在等谁），
 * 结束后落成一条带辩论快照的消息——重开这条会话还能读。
 *
 * 同时把同一批事实写进轨迹：轨迹页不是给「问答」专用的，辩论也要能看见
 * 谁在第几轮、用哪家模型、说了多少字、为什么失败。这里不另造一套状态，
 * 只读编排器的落盘快照再翻译成轨迹步。
 *
 * 只推不发：真正的编排仍在 DebateOrchestrator 里，这个定时器只做投影。
 */
function watchDebateInConversation(debateId: string, conversationId: string): void {
  const trace = new TraceRecorder(traceStore, conversationId, emitConversation);
  let turnStarted = false;
  let parent: StepHandle | undefined;
  let traceClosed = false;
  const seenMessages = new Set<string>();
  const seenFailures = new Set<string>();
  const labelOfActor = (agentId: string): string =>
    extraAgents.find(agent => agent.id === agentId)?.label
    ?? cliAnswerAgents.find(agent => agent.id === agentId)?.label
    ?? registry.get(agentId)?.label
    ?? agentId;
  const sourceOfActor = (agentId: string): TraceSource => {
    const extra = extraAgents.find(agent => agent.id === agentId);
    if (extra) return extra.sourceType;
    if (cliAnswerAgents.some(agent => agent.id === agentId)) return 'cli';
    return registry.get(agentId) ? 'web' : 'system';
  };

  /** 把这一刻能看到的新发言 / 新失败写成轨迹步；只写没写过的。 */
  const recordTrace = (current: DebateState): void => {
    if (!turnStarted) {
      turnStarted = true;
      trace.beginTurn({
        inputPreview: current.question,
        reason: '直接辩论：跳过第一轮回答与汇总，只跑交锋与裁决',
        meta: {
          executionMode: current.config.leadMode,
          ...(current.config.maxRounds !== null ? { rounds: current.config.maxRounds } : {})
        }
      });
      parent = trace.beginStep({
        stage: 'debate',
        group: 'debate',
        actorId: current.lead.agentId ?? 'system',
        actorLabel: current.lead.label,
        sourceType: current.lead.agentId ? sourceOfActor(current.lead.agentId) : 'system',
        reason: `${current.config.strategy} · ${current.config.maxRounds === null ? '不设固定轮数' : `最多 ${String(current.config.maxRounds)} 轮`}`,
        inputPreview: current.question,
        meta: { rounds: current.rounds.length }
      });
    }
    const rounds = [...current.rounds, ...(current.runningRound ? [current.runningRound] : [])];
    for (const round of rounds) {
      for (const message of round.messages) {
        if (seenMessages.has(message.messageId)) continue;
        seenMessages.add(message.messageId);
        const handle = trace.beginStep({
          stage: 'debate',
          group: 'debate',
          actorId: message.agentId,
          actorLabel: labelOfActor(message.agentId),
          sourceType: sourceOfActor(message.agentId),
          reason: `第 ${round.index + 1} 轮 · ${message.kind}`,
          inputPreview: current.question,
          ...(parent ? { parentStep: parent.step } : {}),
          startedAt: message.startedAt ?? message.createdAt
        });
        trace.endStep(handle, {
          status: 'ok',
          ...(message.reasoning ? { reasoning: message.reasoning } : {}),
          outputPreview: message.text,
          endedAt: message.endedAt ?? message.createdAt,
          meta: { rounds: round.index + 1, outputChars: message.text.length }
        });
      }
      for (const failure of round.failures) {
        const key = `${round.index}:${failure.agentId}`;
        if (seenFailures.has(key)) continue;
        seenFailures.add(key);
        const handle = trace.beginStep({
          stage: 'debate',
          group: 'debate',
          actorId: failure.agentId,
          actorLabel: labelOfActor(failure.agentId),
          sourceType: sourceOfActor(failure.agentId),
          reason: `第 ${round.index + 1} 轮 · 没有发言`,
          inputPreview: current.question,
          ...(parent ? { parentStep: parent.step } : {})
        });
        trace.endStep(handle, {
          status: 'failed',
          endedAt: round.endedAt ?? Date.now(),
          error: { code: errorCodeOf(failure.detail), detail: failure.detail }
        });
      }
    }
    if (current.status !== 'running' && !traceClosed) {
      traceClosed = true;
      const status = current.status === 'completed'
        ? 'ok' as const
        : current.status === 'cancelled'
          ? 'cancelled' as const
          : 'interrupted' as const;
      trace.endStep(parent, {
        status,
        ...(current.stopReason ? { reason: current.stopReason } : {}),
        meta: { rounds: current.rounds.length, failed: current.rounds.reduce((total, round) => total + round.failures.length, 0) }
      });
      trace.endTurn({
        status,
        ...(current.stopReason ? { reason: current.stopReason } : {}),
        meta: { rounds: current.rounds.length }
      });
    }
  };

  const timer = setInterval(tick, 1500);
  function tick(): void {
    if (!debates) { clearInterval(timer); return; }
    const current = debates.get(debateId);
    const conversation = store.getConversation(conversationId);
    // 会话被删了就不再往这里写：留下一条没有会话的记录，侧栏里也打不开。
    if (!current || !conversation) { clearInterval(timer); return; }
    recordTrace(current);
    const snapshot = debateSnapshotOf(current);
    emitConversation({
      type: 'debate.progress',
      at: Date.now(),
      conversationId,
      debateId,
      status: current.status,
      rounds: snapshot.rounds,
      ...(current.stopReason ? { stopReason: current.stopReason } : {})
    });
    if (current.status === 'running') return;
    clearInterval(timer);
    const message: ConversationMessage = {
      messageId: randomUUID(),
      conversationId,
      role: 'system',
      // 问题已经作为一条用户消息出现在上面了，这里不重复。
      text: '',
      debate: snapshot,
      debateId,
      at: Date.now()
    };
    store.appendMessage(message);
    emitConversation({ type: 'message.added', at: message.at, message });
    // 辩论跑着的时候用户可能又追问了：那条链路的状态优先，别把「正在回答」
    // 改成「已回答」。只有已经结束的会话才补成 answered。
    const busy = ['thinking', 'collecting', 'comparing', 'synthesizing'].includes(conversation.status);
    const next: Conversation = {
      ...conversation,
      status: busy ? conversation.status : 'answered',
      updatedAt: Date.now()
    };
    store.upsertConversation(next);
    emitConversation({ type: 'conversation.updated', at: next.updatedAt, conversation: next });
  }
  // 立即写第一条：用户切到轨迹页时不该先空白 1.5 秒。
  tick();
}

function trustedUiSender(event: Electron.IpcMainInvokeEvent) {
  if (!win || event.sender.id !== win.webContents.id || event.senderFrame !== event.sender.mainFrame) {
    throw new Error('IPC sender rejected');
  }
  const url = event.senderFrame?.url ?? '';
  const isDev = url.startsWith('http://localhost:') || url.startsWith('http://127.0.0.1:');
  if (!isDev && !url.startsWith('file://')) throw new Error('Untrusted renderer origin');
}

/**
 * 终端相关调用允许两个来源：主窗口，以及我们自己开的独立终端窗口。
 *
 * 独立窗口只加载 terminal.html；即使它被注入，能调到的也只有 PTY 读写，
 * 没有任务、文件或设置。
 */
function trustedTerminalSender(event: Electron.IpcMainInvokeEvent) {
  for (const window of terminalWindows.values()) {
    if (window.isDestroyed() || event.sender.id !== window.webContents.id) continue;
    if (event.senderFrame !== event.sender.mainFrame) throw new Error('Untrusted terminal renderer origin');
    const url = event.senderFrame?.url ?? '';
    const isDev = url.startsWith('http://localhost:') || url.startsWith('http://127.0.0.1:');
    if (isDev || url.includes('terminal.html')) return;
    throw new Error('Untrusted terminal renderer origin');
  }
  trustedUiSender(event);
}

function terminalWindowForSender(senderId: number): BrowserWindow | null {
  for (const window of terminalWindows.values()) {
    if (!window.isDestroyed() && window.webContents.id === senderId) return window;
  }
  return null;
}

function terminalUrl(sessionId: string): { url: string } | { file: string; query: Record<string, string> } {
  const rendererUrl = process.env.ELECTRON_RENDERER_URL;
  const query = `?session=${encodeURIComponent(sessionId)}`;
  if (rendererUrl) {
    const base = rendererUrl.endsWith('/') ? rendererUrl : `${rendererUrl}/`;
    return { url: new URL(`terminal.html${query}`, base).toString() };
  }
  return {
    file: path.join(__dirname, '../renderer/terminal.html'),
    query: { session: sessionId }
  };
}

/**
 * 终端「放大」：每个会话一个独立窗口，不做标签页。
 * 标题用会话的 cwd 末级目录，拿不到就退到会话 id 末尾。
 */
async function openTerminalWindow(sessionId: string, labelOverride?: string): Promise<void> {
  const existing = terminalWindows.get(sessionId);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return;
  }

  let label = labelOverride ?? sessionId.slice(-6);
  try {
    // 只等 800ms：拿不到会话目录就用 id 末尾，不让「放大」卡在一次
    // Runtime 查询上（Runtime 没起时 requestTerminal 也会直接拒绝）。
    const lookup = requestTerminal('list', {})
      .then(result => {
        const listed = result as { sessions?: Array<{ sessionId?: unknown; cwd?: unknown }> };
        const found = Array.isArray(listed?.sessions)
          ? listed.sessions.find(item => item?.sessionId === sessionId)
          : undefined;
        return found && typeof found.cwd === 'string' ? found.cwd : null;
      })
      .catch(() => null);
    const cwd = await Promise.race([lookup, new Promise<null>(resolve => setTimeout(() => resolve(null), 800))]);
    if (cwd) label = cwd.split('/').filter(Boolean).slice(-1)[0] ?? label;
  } catch {
    // 运行时没起来也能开窗；窗口里会给出明确错误。
  }

  const target = terminalUrl(sessionId);
  const created = new BrowserWindow({
    width: 960,
    height: 640,
    minWidth: 520,
    minHeight: 360,
    title: `终端 · ${label}`,
    backgroundColor: terminalPalette(appearance, nativeTheme.shouldUseDarkColors).background,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, '../preload/terminal.js')
    }
  });
  terminalWindows.set(sessionId, created);
  created.on('closed', () => {
    if (terminalWindows.get(sessionId) === created) terminalWindows.delete(sessionId);
    if (win && !win.isDestroyed()) {
      win.webContents.send('terminal:window', { sessionId, open: false });
    }
  });
  if ('url' in target) await created.loadURL(target.url);
  else await created.loadFile(target.file, { query: target.query });
  created.webContents.setZoomFactor(appearance.zoom);
  if (win && !win.isDestroyed()) {
    win.webContents.send('terminal:window', { sessionId, open: true });
  }
}

/** 一个 CLI 当前的交互终端：复用活着的会话，否则起一个新的。 */
async function ensureCliTerminal(agent: CliAgentView): Promise<string> {
  const existing = cliSessions.get(agent.id);
  if (existing) {
    const listed = (await requestTerminal('list', {})) as {
      sessions?: Array<{ sessionId?: unknown; exited?: unknown }>;
    };
    const alive = Array.isArray(listed?.sessions)
      ? listed.sessions.some(item => item?.sessionId === existing && item?.exited !== true)
      : false;
    if (alive) {
      return existing;
    }
    cliSessions.delete(agent.id);
  }

  const cwd = workspaceStore?.get()?.workspaceRoot || process.env.HOME || process.cwd();
  const created = (await requestTerminal('open-cli', {
    // 命令来自注册表/主进程解析出的绝对路径，渲染层传不进路径。
    command: agent.executable ?? agent.command,
    args: agent.interactiveArgs ?? [],
    cwd,
    envAllowlist: agent.envAllowlist ?? []
  })) as { sessionId?: unknown };
  const sessionId = typeof created?.sessionId === 'string' ? created.sessionId : '';
  if (!sessionId) throw new Error('CLI 终端没有返回会话 id');
  cliSessions.set(agent.id, sessionId);
  return sessionId;
}

/**
 * 设置里的 CLI 开关只决定「有没有这个终端会话」：
 * 打开 → 起（或复用）交互终端；关闭 → 结束这个终端（若它被放大过也一并关窗）。
 * 默认显示在右侧面板，只有点「放大」才开独立窗口。
 */
async function syncCliTerminal(agentId: string, enabled: boolean): Promise<void> {
  const agent = listCliAgents().find(item => item.id === agentId);
  if (!agent) return;
  if (enabled && agent.available) {
    await ensureCliTerminal(agent);
    return;
  }
  const sessionId = cliSessions.get(agentId);
  if (!sessionId) return;
  terminalWindows.get(sessionId)?.close();
  cliSessions.delete(agentId);
  await requestTerminal('close', { sessionId }).catch(() => undefined);
}

/** 应用启动：设置里开着的 CLI 先准备好终端会话，不自动弹窗。 */
async function bootstrapCliTerminals(): Promise<void> {
  const enabled = listCliAgents().filter(agent => agent.enabled && agent.available);
  await Promise.allSettled(enabled.map(agent => ensureCliTerminal(agent)));
}


/**
 * 渲染进程递上来的搜索设置，只认这三个字段。
 *
 * 不直接 `as SearchSettings` 是有原因的：渲染进程是网页环境，任何字段都可能
 * 是 `{ toString: ... }` 之类的怪东西，写进 JSON 就成了脏数据；而这里多接受
 * 一个字段（比如未来某人加了 `configPath`）就等于让它能改文件路径。
 */
function sanitizeSearchPatch(raw: unknown): {
  provider?: SearchProvider | null;
  apiKey?: string;
  searxngUrl?: string;
} {
  if (!raw || typeof raw !== 'object') throw new Error('搜索设置格式不正确');
  const input = raw as Record<string, unknown>;
  const out: { provider?: SearchProvider | null; apiKey?: string; searxngUrl?: string } = {};

  if ('provider' in input) {
    const value = input.provider;
    if (value === null) out.provider = null;
    else if (typeof value === 'string' && (SEARCH_PROVIDERS as readonly string[]).includes(value)) {
      out.provider = value as SearchProvider;
    } else {
      throw new Error('未知的搜索提供方');
    }
  }
  if ('apiKey' in input) {
    if (typeof input.apiKey !== 'string') throw new Error('API key 必须是字符串');
    out.apiKey = input.apiKey.trim().slice(0, 400);
  }
  if ('searxngUrl' in input) {
    if (typeof input.searxngUrl !== 'string') throw new Error('实例地址必须是字符串');
    const url = input.searxngUrl.trim();
    if (url && !/^https?:\/\//i.test(url)) throw new Error('实例地址要以 http:// 或 https:// 开头');
    out.searxngUrl = url.slice(0, 2000);
  }
  return out;
}

/**
 * Split the window between the app and the embedded page.
 *
 * The arithmetic lives in layout.ts so it can be asserted; both sides then
 * derive the boundary from the same number instead of each guessing.
 */
function layout() {
  if (!win) return;
  const [width, height] = win.getContentSize();
  const split = computeSplit(width, preferredSplit);
  const shown = computePageBounds(width, height, split);
  const offstage = computePageBounds(width, height, split, { parked: true });

  for (const [id, view] of views) {
    // A detached page belongs to another window now. Touching its bounds here
    // would drag it back into the main window's coordinate space while it is
    // being displayed somewhere else.
    if (detached?.sourceId === id) continue;
    // Only the active source is on screen, and never while dragging: an
    // offscreen-but-visible view on the boundary still eats the pointer.
    //
    // The parked view keeps the viewport it was given while it was on screen
    // (`primeViewports`), so it stays askable in the background even though it
    // is not laid out against the current split. A folded pane is the same
    // situation, which is why it goes through this branch rather than through a
    // zero-width bounds.
    const onScreen = id === activeSourceId && !draggingPage && !pageCollapsed && !pageHiddenForTerminal && !pageHiddenForFilePreview;
    const bounds = onScreen ? shown : offstage;
    const last = applied.get(id);
    if (!last || last.x !== bounds.x || last.y !== bounds.y || last.width !== bounds.width || last.height !== bounds.height) {
      view.setBounds(bounds);
      applied.set(id, { ...bounds, visible: last?.visible ?? true });
    }
    if (!last || last.visible !== onScreen) {
      view.setVisible(onScreen);
      const entry = applied.get(id);
      if (entry) entry.visible = onScreen;
    }
  }

  win.webContents.send('layout:changed', layoutInfo());
}

/**
 * What the renderer needs to draw the boundary.
 *
 * While folded the reservation is only the rail, not zero: the app column has
 * to stop before the rail or the source buttons end up painted over the
 * composer. `collapsed` is what tells the renderer the small number means
 * "no page here" rather than "a 46px page".
 */
function layoutInfo(): LayoutInfo {
  const width = win ? win.getContentSize()[0] : 0;
  return {
    split: pageCollapsed ? collapsedSplit() : computeSplit(width, preferredSplit),
    collapsed: pageCollapsed
  };
}

/**
 * 上次的窗口状态。读不出来就是默认值——一个记不住尺寸的窗口，好过一个打不开的。
 *
 * 屏幕信息是现读的（`screen` 只能在 ready 之后问），所以「上次那块屏还在不在」
 * 这件事在每次启动时重新判一次。
 */
function readWindowState(): WindowPlacement {
  const displays = screen.getAllDisplays().map(display => display.workArea);
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(windowStateFile, 'utf8'));
    return restoreWindowPlacement(raw, displays);
  } catch {
    return restoreWindowPlacement(null, displays);
  }
}

/**
 * 记住现在的窗口状态。
 *
 * 最大化时取 `getNormalBounds()`：要记的是「还原以后多大」，否则下次启动会先
 * 出现一个铺满屏幕的窗口、再被 `maximize()` 一次，闪一下。
 */
function saveWindowState(): void {
  if (saveWindowStateTimer) {
    clearTimeout(saveWindowStateTimer);
    saveWindowStateTimer = null;
  }
  if (!win || win.isDestroyed() || !windowStateFile) return;

  const maximized = win.isMaximized();
  const bounds = maximized ? win.getNormalBounds() : win.getBounds();
  const state: WindowPlacement = {
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    maximized,
    split: preferredSplit ?? undefined
  };
  try {
    writeFileAtomic(windowStateFile, JSON.stringify(state));
  } catch {
    // 写不进去不该挡住关闭窗口：这条记录只影响下次启动的大小。
  }
}

/** 拖动时每一帧都会触发 resize/move；等手停下来再写盘。 */
function saveWindowStateSoon(): void {
  if (saveWindowStateTimer) clearTimeout(saveWindowStateTimer);
  saveWindowStateTimer = setTimeout(saveWindowState, 400);
}

/**
 * Give every page a real box once, while the window is still off screen.
 *
 * A `WebContentsView` that has never been shown has a **0x0 viewport**: every
 * element measures zero, so the probe cannot see an input box and cannot read an
 * answer. The channel then reports "未找到输入框，页面结构可能已变化" about a page
 * that is perfectly healthy, and a source the user has never clicked is never
 * askable at all — multi-channel comparison silently degrades to whichever page
 * happens to be in front.
 *
 * A viewport, once given, survives being hidden, so this only has to happen
 * before the first paint. Doing it before `win.show()` is what keeps it
 * invisible: showing the views afterwards would flash the second site over the
 * pane the user is looking at.
 */
function showOnce(id: string, view: WebContentsView): void {
  if (!win) return;
  const [width, height] = win.getContentSize();
  const shown = computePageBounds(width, height, computeSplit(width, preferredSplit));
  view.setBounds(shown);
  view.setVisible(true);
  applied.set(id, { ...shown, visible: true });
}

async function primeViewports(): Promise<void> {
  if (!win) return;
  for (const [id, view] of views) showOnce(id, view);
  // One layout pass is not enough: the page needs a frame with a non-zero size
  // before its own layout runs.
  await new Promise(resolve => setTimeout(resolve, 150));
}

/**
 * The same priming, for a view that is created while the window is on screen.
 *
 * Switching a source on in 设置 builds a view that has never been painted, so it
 * starts at 0x0 exactly like a startup view would — and then `layout()` parks it
 * offstage because it is not the active source, which it can never recover from
 * on its own. The symptom is the misleading one: the channel says "未找到输入框，
 * 页面结构可能已变化" about a page that has simply never been given a box.
 *
 * `createSourceView` puts every view at the bottom of the stack, so showing it
 * here does not cover the page the user is looking at — z-order has nothing to
 * do with layout, and the box is real either way.
 */
async function primeViewport(id: string, view: WebContentsView): Promise<void> {
  showOnce(id, view);
  await new Promise(resolve => setTimeout(resolve, 150));
}

function sourcesState(): SourcesState {
  return {
    sources: sources.map(source => ({ ...source })),
    activeId: activeSourceId,
    planningId: planningSource(sources)?.id ?? null,
    loading: sourceLoading,
    openOnLaunch: sourceStore ? sourceStore.openOnLaunch() : sourcesOpenOnLaunch(EMPTY_STORED_SOURCES),
    webViewsOpen: [...views.values()].some(view => !view.webContents.isDestroyed())
  };
}

function emitSources() {
  sendToRenderer('sources:changed', sourcesState());
}

/** Replace the live list with the file's contents. Never mutates in place. */
function applyStored(stored: StoredSources) {
  sources = resolveSources(stored);
}

/**
 * Tear down one source's WebContentsView.
 *
 * Used when a source is switched off, when 「启动时打开」 is turned off, and
 * when a custom source is deleted. Closing — not parking — is what makes the
 * 设置 switch mean "this page is not open": a parked view still holds the
 * site in memory and still counts against the next launch.
 */
function destroySourceView(id: string): void {
  if (detached?.sourceId === id) reattachSource();
  const view = views.get(id);
  if (view && !view.webContents.isDestroyed()) {
    win?.contentView.removeChildView(view);
    view.webContents.close();
  }
  views.delete(id);
  applied.delete(id);
  adapters.delete(id);
  // 页面全关了就收起分栏：空着的右栏会让人以为「还有页面开着」。
  if (views.size === 0 && !detached && pageCollapsed === false) setCollapsed(true);
}

/**
 * Make the running app match a new setting for one source.
 *
 * Three things can change and they are independent:
 *
 * - a new address means a real navigation, but **the same view**. The partition
 *   — and therefore the login — belongs to the source id, not to the URL, so
 *   recreating the view would silently sign the user out of the site they just
 *   fixed the address for;
 * - switching on means the view has to exist at all;
 * - switching off closes the view and, if that page was on screen, moves the
 *   pane to another enabled source — otherwise the pane would keep showing a
 *   page the rail no longer lists.
 */
function syncSource(before: PageSource | undefined, after: PageSource) {
  const view = views.get(after.id);

  if (!after.enabled) {
    if (view) destroySourceView(after.id);
    activeSourceId = resolveActiveSourceId(sources, activeSourceId);
    rebuildChannels();
    emitSources();
    layout();
    return;
  }

  // A view that does not exist yet has to be primed before the layout pass at
  // the end of this function parks it, or it spends its whole life at 0x0.
  const created = !view ? createSourceView(after) : null;
  // 若此前没有网页在屏上（全关），刚打开的这一个就是新的查看目标；已有
  // 活动网页时不动它，避免在设置里开第二个网站把用户正在看的页面切走。
  activeSourceId = resolveActiveSourceId(sources, activeSourceId || after.id);

  if (view && before?.url !== after.url && after.url) {
    void view.webContents.loadURL(after.url).catch(() => undefined);
  }

  rebuildChannels();
  emitSources();

  if (created) {
    void primeViewport(after.id, created)
      .then(() => loadSource(after))
      .catch(() => undefined)
      .finally(() => layout());
    return;
  }

  layout();
}

/**
 * Save one source's settings.
 *
 * Every rejection here is something the settings panel has to be able to say
 * out loud, so they are messages rather than codes: a URL that does not parse,
 * a URL that is not https, and the one rule that is a product decision — the
 * last source cannot be switched off, because the agent would then have nowhere
 * to ask and the failure would surface later as "规划没有返回".
 *
 * The rule used to be "the planning channel cannot be switched off". That was
 * the wrong shape: it made one source special and left the user unable to turn
 * off a page they had stopped paying for. "Leave at least one on" says the same
 * thing about the invariant without carving out an exception — and
 * `planningSource` moves planning to whatever is still on.
 */
function saveSource(raw: unknown): SourcesState {
  if (!raw || typeof raw !== 'object') throw new Error('无效的来源设置');
  const input = raw as { id?: unknown; url?: unknown; enabled?: unknown };
  if (typeof input.id !== 'string') throw new Error('无效的来源设置');
  const current = sourceById(sources, input.id);
  if (!current) throw new Error('未知来源');
  if (!sourceStore) throw new Error('设置还没有准备好');

  const patch: SourceOverride = {};
  if (input.url !== undefined) {
    if (typeof input.url !== 'string') throw new Error('网址必须是一段文字');
    const check = normalizeSourceUrl(input.url);
    if (!check.ok || !check.url) throw new Error(check.error ?? '这个网址不能用');
    patch.url = check.url;
  }
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw new Error('启用状态只能是开或关');
    // 一个都不开是合法设置：网页只是三种回答源里可选的一路，全关掉还有
    // 模型和 CLI。这里原来会拒绝「关掉最后一个」，等于把「不想用网页」判成
    // 错误配置。
    // A source with no address cannot answer, so switching it on would only add
    // a channel that reports a failure forever. WorkBuddy ships this way on
    // purpose: there is no single address for it to default to.
    if (input.enabled && !(patch.url ?? current.url)) throw new Error('先填网址，再打开这个提供商');
    patch.enabled = input.enabled;
  }
  if (Object.keys(patch).length === 0) return sourcesState();

  applyStored(sourceStore.patch(current.id, patch));
  syncSource(current, sourceById(sources, current.id) ?? current);
  return sourcesState();
}

/** Add a web page as a new source. Its first address is its allow-list. */
function addSource(raw: unknown): SourcesState {
  if (!raw || typeof raw !== 'object') throw new Error('无效的来源');
  const input = raw as { label?: unknown; url?: unknown };
  const label = typeof input.label === 'string' ? input.label.trim() : '';
  if (!label) throw new Error('请填写名称');
  const check = normalizeSourceUrl(typeof input.url === 'string' ? input.url : '');
  if (!check.ok || !check.url) throw new Error(check.error ?? '这个网址不能用');
  if (!sourceStore) throw new Error('设置还没有准备好');

  const created = makeCustomSource({ label, url: check.url }, sources);
  applyStored(sourceStore.addCustom(created));
  const source = sourceById(sources, created.id);
  rebuildChannels();
  emitSources();
  if (!source) {
    layout();
    return sourcesState();
  }
  // Same reason as in `syncSource`: prime before parking, or the page is 0x0
  // and the new channel reports a structural failure it does not have.
  const view = createSourceView(source);
  void primeViewport(source.id, view)
    .then(() => loadSource(source))
    .catch(() => undefined)
    .finally(() => layout());
  return sourcesState();
}

/**
 * Remove a source that was added in 设置.
 *
 * Built-ins are refused rather than deleted: disabling one already means "I do
 * not want this", and deleting a shipped source would make the next release's
 * fixes to it invisible. Removing a custom one closes its view the same way
 * switching it off does.
 */
function removeSource(raw: unknown): SourcesState {
  const id = typeof raw === 'string' ? raw : '';
  const source = sourceById(sources, id);
  if (!source) throw new Error('未知来源');
  if (!source.custom) throw new Error('内置来源不能删除，可以先关掉');
  if (!sourceStore) throw new Error('设置还没有准备好');
  // 删掉最后开着的那个也不再拦：全关是合法配置，见 saveSource。

  destroySourceView(id);

  applyStored(sourceStore.removeCustom(id));
  activeSourceId = resolveActiveSourceId(sources, activeSourceId);
  rebuildChannels();
  layout();
  emitSources();
  return sourcesState();
}

/**
 * Persist 「启动时打开网页源」 and apply it to the running session.
 *
 * Off: every open view is closed now, and the next launch skips creating them.
 * On: every enabled source is created and loaded the same way a cold start
 * with the switch on would — otherwise "保存后生效" would only mean "next
 * reboot", which is the opposite of what the button promises.
 */
function setSourcesOpenOnLaunch(raw: unknown): SourcesState {
  if (typeof raw !== 'boolean') throw new Error('启动时打开只能是开或关');
  if (!sourceStore) throw new Error('设置还没有准备好');
  applyStored(sourceStore.setOpenOnLaunch(raw));

  if (!raw) {
    for (const id of [...views.keys()]) destroySourceView(id);
    rebuildChannels();
    emitSources();
    layout();
    return sourcesState();
  }

  const enabled = sources.filter(source => source.enabled && source.url);
  const created: Array<{ id: string; view: WebContentsView }> = [];
  for (const source of enabled) {
    if (views.has(source.id)) continue;
    created.push({ id: source.id, view: createSourceView(source) });
  }
  rebuildChannels();
  emitSources();
  if (created.length === 0) {
    layout();
    return sourcesState();
  }
  void (async () => {
    for (const item of created) {
      await primeViewport(item.id, item.view).catch(() => undefined);
      const source = sourceById(sources, item.id);
      if (source) await loadSource(source).catch(() => undefined);
    }
    layout();
  })();
  return sourcesState();
}

/**
 * Create every enabled source that does not have a view yet.
 *
 * Used when an ask needs the pages but 「启动时打开」 left them closed, and
 * when a follow-up has to restore a thread that no longer has a view after a
 * restart with the switch off.
 */
async function ensureEnabledViews(): Promise<void> {
  let opened = false;
  for (const source of sources) {
    if (!source.enabled || !source.url) continue;
    const before = views.has(source.id);
    try {
      await ensureSource(source);
      if (!before && views.has(source.id)) opened = true;
    } catch {
      /* leave the channel unavailable; ask path reports it */
    }
  }
  // 顶栏靠 webViewsOpen 决定要不要显示「页面就绪」；提问路径建起视图后要通知界面。
  if (opened) emitSources();
}

/**
 * Who is using this app.
 *
 * There is no account system, and this does not pretend to be one: it is a name
 * the person chose, defaulting to 本机用户. It used to be the operating system's
 * user name with the machine name as its tooltip — see `shared/identity.ts` for
 * why that had to go. Nothing here reads the OS about its owner.
 */
function identity(): Identity {
  const name = profileStore?.displayName() ?? DEFAULT_DISPLAY_NAME;
  return { name, initial: initialOf(name), device: deviceLabel(process.platform) };
}

/** 外观偏好：主进程负责原生标题栏、窗口底色和各窗口缩放；渲染层负责 CSS 变量。 */
function applyAppearanceNative(): void {
  nativeTheme.themeSource = appearance.colorScheme;
  const background = appearanceWindowBackground(appearance, nativeTheme.shouldUseDarkColors);
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    try { window.setBackgroundColor(background); } catch { /* 某些无边框窗口不支持 */ }
    try { window.webContents.setZoomFactor(appearance.zoom); } catch { /* 页面尚未加载 */ }
  }
}

function broadcastAppearance(): void {
  applyAppearanceNative();
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    // 终端窗口用独立的 preload；两种事件名让各自的白名单保持最小。
    window.webContents.send('appearance:changed', appearance);
    window.webContents.send('terminal:appearance', appearance);
  }
}

function saveAppearance(raw: unknown): AppearancePreferences {
  if (!appearanceStore) throw new Error('外观设置还没有准备好');
  const patch = raw && typeof raw === 'object' ? raw as AppearancePatch : {};
  appearance = appearanceStore.save(patch);
  broadcastAppearance();
  return appearance;
}

function resetAppearance(): AppearancePreferences {
  if (!appearanceStore) throw new Error('外观设置还没有准备好');
  appearance = appearanceStore.reset();
  broadcastAppearance();
  return appearance;
}

/** Which page (if any) is living in its own window. */
function pageState(): PageState {
  return { detachedId: detached?.sourceId ?? null, collapsed: pageCollapsed };
}

function emitPageState() {
  sendToRenderer('page:changed', pageState());
}

/**
 * Fold the page pane away, or bring it back — the chevron at the end of the bar.
 *
 * The view is hidden, never resized. A `WebContentsView` that is handed a
 * zero-width rectangle loses the viewport `primeViewports` gave it, and every
 * element in the page then measures zero — the channel would report "找不到输入框"
 * about a page that is perfectly fine, and the next question would go nowhere.
 * Parking it offscreen keeps the box and drops only the painting.
 *
 * Folding is allowed while a page is detached: the pane is empty in that case
 * anyway, and refusing would mean the bar has one button that sometimes lies.
 */
function setCollapsed(next: boolean): PageState {
  if (next === pageCollapsed) return pageState();
  pageCollapsed = next;
  layout();
  emitPageState();
  return pageState();
}

/**
 * The toolbar for a detached window.
 *
 * A `WebContentsView` paints over its window's own document, so the bar only
 * shows in the band the view does not cover. `-webkit-app-region: drag` is what
 * makes that band work as a title bar under `hiddenInset` — without it the
 * window cannot be moved at all, which is a trap a frameless window sets for
 * every first attempt at this.
 *
 * The toolbar's 「吸附回去」 button explicitly reparents the live page. The red
 * traffic light and Cmd+W remain close actions and destroy the page instead.
 */
function detachedDocument(source: PageSource): string {
  const label = source.label.replace(/[<>&]/g, '');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${label}</title>
<style>
  html, body { margin: 0; height: 100%; background: #fff; }
  body { font: 12px/1.4 -apple-system, "SF Pro Text", "PingFang SC", system-ui, sans-serif; color: #2b2b2b; }
  .bar {
    position: fixed; inset: 0 0 auto 0; height: ${String(DETACHED_BAR_HEIGHT)}px;
    display: flex; align-items: center; gap: 8px;
    padding: 0 12px 0 84px; box-sizing: border-box;
    background: #f7f7f5; border-bottom: 1px solid rgba(0, 0, 0, 0.12);
    -webkit-app-region: drag; user-select: none;
  }
  .name { font-weight: 600; letter-spacing: 0.02em; }
  .hint { color: #8a8a86; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .hint.is-error { color: #b42318; }
  .spacer { flex: 1; }
  .actions { display: flex; align-items: center; gap: 6px; -webkit-app-region: no-drag; }
  /* Same 24px square as the main window's page bar, and the same glyph: the two
     windows perform the same action, so they must not look different. */
  button.icon {
    display: grid; place-items: center;
    width: 24px; height: 24px; padding: 0; border-radius: 6px;
    border: 1px solid rgba(0, 0, 0, 0.16); background: #fff;
    color: #6b6b6b; cursor: pointer;
  }
  button.icon:hover { background: #efefec; color: #1a1a1a; }
  button.icon:disabled { opacity: 0.55; cursor: default; }
  button.icon svg { display: block; }
</style></head><body>
<div class="bar">
  <span class="name">${label}</span>
  <span class="hint" id="hint">独立窗口 · 关闭即吸附回去</span>
  <span class="spacer"></span>
  <span class="actions">
    <button id="save" class="icon" type="button" aria-label="保存文档" title="保存文档：提取这一页里的文档和计划，默认存成 Markdown">${iconSvg(ICON_SAVE_PATHS)}</button>
    <button id="save-word" class="icon" type="button" aria-label="保存为 Word" title="单独指定才生成 Word 文档（版式沿用导出模板）">${iconSvg(ICON_SAVE_WORD_PATHS)}</button>
    <button id="back" class="icon" type="button" aria-label="吸附回去" title="吸附回去">${iconSvg(ICON_DOCK_BACK_PATHS)}</button>
  </span>
</div>
<script>
  /* 保存选择在本窗口的附属面板中完成，不把主窗口调到前面。 */
  function save(format) {
    var api = window.tfDetached;
    if (!api || typeof api.requestSave !== 'function') {
      var hint = document.getElementById('hint');
      if (hint) { hint.className = 'hint is-error'; hint.textContent = '保存桥没接上，请重启应用后再试'; }
      return;
    }
    api.requestSave(format).then(function () {
      var hint = document.getElementById('hint');
      if (hint) { hint.className = 'hint'; hint.textContent = '已打开保存选择面板'; }
    }).catch(function (error) {
      var hint = document.getElementById('hint');
      if (!hint) return;
      hint.className = 'hint is-error';
      hint.textContent = error && error.message ? error.message : String(error);
    });
  }
  function reattach() {
    var api = window.tfDetached;
    if (api && typeof api.reattach === 'function') api.reattach();
  }
  document.getElementById('save').addEventListener('click', function () { save('md'); });
  document.getElementById('save-word').addEventListener('click', function () { save('docx'); });
  document.getElementById('back').addEventListener('click', reattach);
</script>
</body></html>`;
}

function closeDetachedSaveOverlay(): void {
  const current = detachedSaveOverlay;
  if (!current) return;
  detachedSaveOverlay = null;
  current.parent.removeListener('resize', current.onResize);
  if (!current.parent.isDestroyed()) current.parent.contentView.removeChildView(current.view);
  if (!current.view.webContents.isDestroyed()) current.view.webContents.close();
}

async function openDetachedSaveOverlay(
  parent: BrowserWindow,
  sourceId: string,
  format: 'md' | 'docx'
): Promise<WebContentsView> {
  if (
    detachedSaveOverlay &&
    !detachedSaveOverlay.view.webContents.isDestroyed() &&
    detachedSaveOverlay.sourceId === sourceId &&
    detachedSaveOverlay.format === format
  ) {
    detachedSaveOverlay.view.webContents.focus();
    return detachedSaveOverlay.view;
  }

  closeDetachedSaveOverlay();

  const view = new WebContentsView({
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, '../preload/detachedSave.js')
    }
  });
  view.setBackgroundColor('#00000000');
  const state: NonNullable<typeof detachedSaveOverlay> = {
    view,
    parent,
    sourceId,
    format,
    onResize: () => undefined
  };
  const place = () => {
    if (parent.isDestroyed() || view.webContents.isDestroyed()) return;
    const [width, height] = parent.getContentSize();
    view.setBounds({ x: 0, y: 0, width: Math.max(1, width), height: Math.max(1, height) });
  };
  state.onResize = place;
  detachedSaveOverlay = state;
  view.setVisible(false);
  parent.contentView.addChildView(view);
  parent.on('resize', place);
  place();

  try {
    const rendererUrl = process.env.ELECTRON_RENDERER_URL;
    if (rendererUrl) {
      const baseUrl = rendererUrl.endsWith('/') ? rendererUrl : `${rendererUrl}/`;
      await view.webContents.loadURL(new URL('page-save.html', baseUrl).toString());
    } else {
      await view.webContents.loadFile(path.join(__dirname, '../renderer/page-save.html'));
    }
    if (!view.webContents.isDestroyed() && detachedSaveOverlay?.view === view) view.setVisible(true);
    return view;
  } catch (error) {
    if (detachedSaveOverlay?.view === view) closeDetachedSaveOverlay();
    throw error;
  }
}

/**
 * Pull a page out into its own window.
 *
 * This is a re-parent, not a copy: `WebContentsView` has exactly one parent, so
 * the same webContents moves from the main window's contentView to the new
 * window's. The page keeps its session, its cookies, its scroll position and
 * any answer it is in the middle of writing — which is why this is a move and
 * not a second view onto the same URL.
 */
function detachSource(id: string): PageState {
  const source = sourceById(sources, id);
  const view = views.get(id);
  if (!source || !view) throw new Error('页面尚未创建');
  if (!win) throw new Error('窗口尚未创建');
  if (detached?.sourceId === id) return pageState();
  if (detached) reattachSource();

  const [width, height] = win.getContentSize();
  const frame = new BrowserWindow({
    width: Math.max(900, Math.round(width * 0.8)),
    height: Math.max(680, Math.round(height * 0.92)),
    minWidth: 520,
    minHeight: 400,
    title: `${source.label} · 独立窗口`,
    // Keeps the traffic lights and makes the page's own bar the title bar.
    titleBarStyle: 'hiddenInset',
    backgroundColor: appearanceWindowBackground(appearance, nativeTheme.shouldUseDarkColors),
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // 小桥仅能请求主窗口保存或将同一个页面吸附回来。
      preload: path.join(__dirname, '../preload/detached.js')
    }
  });

  frame.webContents.setZoomFactor(appearance.zoom);
  win.contentView.removeChildView(view);
  frame.contentView.addChildView(view);
  // The remembered geometry belongs to the main window. Forgetting it is what
  // makes the next `layout()` push real numbers instead of deciding nothing
  // changed.
  applied.delete(id);

  const place = () => {
    if (frame.isDestroyed() || view.webContents.isDestroyed()) return;
    const [w, h] = frame.getContentSize();
    view.setBounds({
      x: 0,
      y: DETACHED_BAR_HEIGHT,
      width: Math.max(1, w),
      height: Math.max(1, h - DETACHED_BAR_HEIGHT)
    });
    view.setVisible(true);
  };
  place();
  frame.on('resize', place);
  frame.on('closed', () => {
    // `reattachSource` clears `detached` before destroying the window, so this
    // branch only runs for a close action (traffic light / Cmd+W).
    if (detached?.window !== frame) return;
    if (detachedSaveOverlay?.parent === frame) closeDetachedSaveOverlay();
    const sourceId = detached.sourceId;
    // A real window close means close the page, not dock it. Destroy the view and
    // fold the empty pane so the next question cannot silently revive it.
    detached = null;
    destroySourceView(sourceId);
    if (views.size === 0) setCollapsed(true);
    layout();
    emitPageState();
  });
  detached = { window: frame, sourceId: id };
  frame.webContents.once('did-finish-load', () => {
    try { frame.webContents.setZoomFactor(appearance.zoom); } catch { /* 窗口已关闭 */ }
  });
  void frame.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(detachedDocument(source))}`);
  layout();
  emitPageState();
  return pageState();
}

/** Put a detached page back where it came from. */
function reattachSource(): PageState {
  if (!detached) return pageState();
  const { window: frame, sourceId } = detached;
  if (detachedSaveOverlay?.parent === frame) closeDetachedSaveOverlay();
  detached = null;

  const view = views.get(sourceId);
  if (view && !view.webContents.isDestroyed() && win && !win.isDestroyed()) {
    if (!frame.isDestroyed()) frame.contentView.removeChildView(view);
    win.contentView.addChildView(view);
    applied.delete(sourceId);
  }
  layout();
  if (!frame.isDestroyed()) frame.destroy();
  emitPageState();

  // Force one real resize after the move.
  //
  // A view that has just changed parents does not always re-lay-out its page:
  // the native frame takes the new bounds while the document inside keeps the
  // viewport of the window it came from, so a page returns from 1248px wide
  // still laid out at 1248 inside a 599px pane. It is intermittent — it depends
  // on whether the destination window happens to be painting at that moment —
  // and it never heals on its own, because every later `setBounds` pushes the
  // same numbers and Chromium sees no change. Two calls one pixel apart is the
  // cheapest thing that is guaranteed to be a change.
  if (view && !view.webContents.isDestroyed() && win && !win.isDestroyed()) {
    const [width, height] = win.getContentSize();
    const target = computePageBounds(width, height, computeSplit(width, preferredSplit));
    view.setBounds({ ...target, width: Math.max(1, target.width - 1) });
    setTimeout(() => {
      if (view.webContents.isDestroyed()) return;
      view.setBounds(target);
      applied.set(sourceId, { ...target, visible: true });
    }, 32);
  }

  return pageState();
}

/**
 * Run a script in the page with a deadline.
 *
 * `executeJavaScript` has no timeout of its own, and a page that is mid-load can
 * leave the promise pending for tens of seconds. A button that hangs forever is
 * the exact failure this app keeps having to apologise for, so a repair that
 * cannot finish has to fail out loud instead.
 */
function runInPage<T>(view: WebContentsView, script: string, label: string, timeoutMs = 8000): Promise<T> {
  // Same deadline the driver uses. It lived here first, in a second copy, and a
  // second copy of a timeout is a second place for the number to be wrong.
  return callPage<T>(view, label, script, timeoutMs);
}

/**
 * Re-read the page and repair the selectors that stopped matching.
 *
 * The sequence is: discover from the live DOM, compare against what the current
 * profile can already see, then **prove the proposal with a real probe** before
 * writing it down. Only the third step makes this a repair instead of a guess —
 * a selector that matches during discovery can still be useless at question
 * time (it may match a hidden duplicate, or the node may be replaced on the
 * next render), and persisting that would turn "the site changed" into "the app
 * is broken in a new way".
 *
 * Roles the built-in profile already handles are never touched: appending a
 * learned selector for a working role is how a repair becomes a regression.
 */
async function learnSelectorsFor(sourceId: string): Promise<LearnSelectorsReport> {
  const view = views.get(sourceId);
  if (!view) throw new Error('页面尚未创建');
  if (view.webContents.isDestroyed()) throw new Error('页面已关闭');

  const label = sourceById(sources, sourceId)?.label ?? sourceId;
  const base = baseProfile(sourceId);
  const host = hostOf(view);
  const notes: Record<string, string> = { input: '输入框', sendButton: '发送键', assistant: '回答区域' };

  // Nothing to read yet, and running three scripts against a half-built page is
  // how this took twenty seconds on a cold start.
  if (view.webContents.isLoading()) {
    return {
      sourceId,
      learned: [],
      intact: [],
      failed: ['input', 'sendButton', 'assistant'],
      probe: { hasInput: false, hasSendButton: false, messageCount: 0, viewportWidth: 0 },
      message: `${label}：页面还在加载，等它显示出来再试`
    };
  }

  const discovered = await runInPage<DiscoveredSelectors>(view, DISCOVER_SCRIPT, '读取页面结构');
  const before = await runInPage<PageProbe>(view, PROBE_SCRIPT(base, reasoningFor(sourceId), signedOutFor(sourceId), signedOutTextFor(sourceId), contextLimitFor(sourceId)), '检查页面状态');

  const probe = {
    hasInput: before.hasInput,
    hasSendButton: before.hasSendButton,
    messageCount: before.messageCount,
    viewportWidth: before.viewportWidth
  };

  if (before.viewportWidth === 0) {
    return {
      sourceId,
      learned: [],
      intact: [],
      failed: ['input', 'sendButton', 'assistant'],
      probe,
      message: `${label}：页面还没有尺寸，先让窗口显示出来再试`
    };
  }

  // A role is "working" when the current profile can already see it. Note the
  // asymmetry for `assistant`: zero messages is also what an empty new chat
  // looks like, so a working chat cannot be told apart from a renamed one until
  // there is at least one answer on screen.
  const working = {
    input: before.hasInput,
    sendButton: before.hasSendButton,
    assistant: before.messageCount > 0
  };

  const proposal = proposeRepairs(working, discovered.roles, { composerEmpty: discovered.composerEmpty });
  const intact: SelectorRole[] = [...proposal.intact];
  const failed: SelectorRole[] = [...proposal.failed];
  const pending: RepairableRole[] = [...proposal.pending];

  let after = before;
  if (Object.keys(proposal.candidate).length > 0) {
    after = await runInPage<PageProbe>(view, PROBE_SCRIPT(mergeProfile(base, proposal.candidate), reasoningFor(sourceId), signedOutFor(sourceId), signedOutTextFor(sourceId), contextLimitFor(sourceId)), '验证新选择器');
  }

  const verdict = confirmRepairs(proposal.candidate, after);
  failed.push(...verdict.failed);

  const confirmed: Partial<Record<SelectorRole, string[]>> = verdict.confirmed;
  const learned: LearnedRole[] = verdict.learned.map(role => ({
    role,
    selector: confirmed[role]?.[0] ?? '',
    note: notes[role] ?? role
  }));

  if (Object.keys(confirmed).length > 0 && selectorStore && host) {
    const existing = selectorStore.forHost(sourceId, host) ?? {};
    selectorStore.save(sourceId, host, { ...existing, ...confirmed });
  }

  probe.hasInput = after.hasInput;
  probe.hasSendButton = after.hasSendButton;
  probe.messageCount = after.messageCount;

  // Two reasons a role can be absent without anything being wrong: the send
  // control only exists once the composer has text, and the answer area only
  // exists once there is an answer. Both are states, not breakage, and saying
  // "仍没找到" there is how a working page got reported as a broken one.
  const unmeasurable: RepairableRole[] = [...pending];
  if (before.messageCount === 0 && failed.includes('assistant')) unmeasurable.push('assistant');
  const hardFailed = failed.filter((role): role is RepairableRole => !unmeasurable.includes(role as RepairableRole));
  const failedText = hardFailed.map(role => notes[role] ?? role).join('、');

  const waiting: string[] = [];
  if (unmeasurable.includes('sendButton')) waiting.push('发送键要等输入框里有字才会出现');
  if (unmeasurable.includes('assistant')) waiting.push('回答区域要等页面上有一条回答才能校准');

  const message = learned.length
    ? `${label}：已重新提取 ${String(learned.length)} 项（${learned.map(item => item.note).join('、')}）` +
      (hardFailed.length > 0 ? `；${failedText} 仍没找到` : '')
    : hardFailed.length > 0
      ? `${label}：${failedText} 仍没找到${before.hasInput ? '' : '，页面可能还没加载完或需要登录'}`
      : waiting.length > 0
        ? `${label}：${intact.length > 0 ? `${intact.map(role => notes[role] ?? role).join('、')}正常；` : ''}${waiting.join('，')}，到时候再点一次「更新样式」`
        : `${label}：现有选择器都还命中，不需要更新`;

  return { sourceId, learned, intact, failed, probe, message };
}

/**
 * Create a source's view. Loading is a separate step.
 *
 * Each source gets its own persistent partition, its own permission handlers
 * (all denied) and its own navigation allow-list — a shared session would let
 * one site read the other's cookies, which is the whole point of keeping them
 * apart.
 */
function createSourceView(source: PageSource): WebContentsView {
  if (!win) throw new Error('窗口尚未创建');

  const partition = `persist:${source.id}`;
  const ses = session.fromPartition(partition);
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);

  const view = new WebContentsView({
    webPreferences: {
      partition,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      spellcheck: true
    }
  });
  // Bottom of the stack, always. Only one page is visible at a time, so stacking
  // order would not matter — except while a view created after startup is being
  // primed: it has to be shown to get a viewport, and it must not cover the page
  // the user is reading while that happens.
  win.contentView.addChildView(view, 0);
  // Background throttling would be a second way to break a channel that is not
  // the one on screen: Chromium slows timers and paints for a page it believes
  // is hidden, and a chat page that stops painting also stops updating the text
  // the probe reads. These pages are the product's workers, not decoration, so
  // they keep running at full rate whether or not the user is looking.
  view.webContents.setBackgroundThrottling(false);

  view.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedSourceUrl(source, url)) return { action: 'allow' };
    return { action: 'deny' };
  });
  view.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedSourceUrl(source, url)) event.preventDefault();
  });
  // `will-navigate` covers navigations the page starts, but a server-side
  // redirect goes through `will-redirect` instead — which is exactly how an
  // OAuth hop leaves the allow-list without anyone noticing.
  view.webContents.on('will-redirect', (event, url) => {
    if (!isAllowedSourceUrl(source, url)) event.preventDefault();
  });
  view.webContents.on('will-attach-webview', event => event.preventDefault());

  views.set(source.id, view);
  return view;
}

/**
 * Load a source's page.
 *
 * Separate from creating the view so the window can be shown — and the viewport
 * primed — before any site is given a turn on the network.
 */
async function loadSource(source: PageSource): Promise<void> {
  const view = views.get(source.id);
  if (!view) return;
  // An address that has not been filled in yet is a real state (WorkBuddy ships
  // that way). Loading `''` throws a confusing net error and leaves the view on
  // about:blank with no hint why, so it is skipped instead.
  if (!source.url) return;
  await view.webContents.loadURL(source.url);
}

/** Create the view on first use, and make sure its page is on its way. */
async function ensureSource(source: PageSource): Promise<WebContentsView> {
  const existing = views.get(source.id);
  if (existing) return existing;
  if (!win) throw new Error('窗口尚未创建');
  const view = createSourceView(source);
  layout();
  await loadSource(source);
  return view;
}

/**
 * Bring a source to the front.
 *
 * The view is created in the background: the rail must switch immediately even
 * when the site takes seconds to load, otherwise the button looks broken for
 * exactly as long as the network is slow.
 */
function activateSource(id: string) {
  const source = sourceById(sources, id);
  if (!source) throw new Error(`未知来源：${id}`);
  if (!source.enabled) throw new Error(`${source.label} 还没启用，先在设置里打开`);
  // Clicking a source's rail button means "show me that page here". A page that
  // is living in its own window has to come home first, or the pane would stay
  // empty while the button claims it is active.
  if (detached?.sourceId === id) reattachSource();
  if (id === activeSourceId && views.has(id)) return;

  activeSourceId = id;
  // A view that exists is not necessarily a page that has arrived: every source
  // is created at startup now, so "has a view" no longer answers "is it ready".
  sourceLoading = views.get(id)?.webContents.isLoading() ?? true;
  layout();
  emitSources();
  if (!sourceLoading) return;

  void ensureSource(source)
    .then(() => {
      if (activeSourceId !== id) return;
      sourceLoading = false;
      layout();
      emitSources();
    })
    .catch(() => {
      if (activeSourceId !== id) return;
      sourceLoading = false;
      emitSources();
    });
}

/**
 * Load a page again and wait, but not forever.
 *
 * `did-finish-load` is the only signal that the document actually came back, and
 * a renderer that has wedged itself never sends it. Waiting on it without a
 * budget would put the button in 「刷新中…」 for the rest of the session, which is
 * the exact failure the button exists to fix.
 */
function settleLoad(view: WebContentsView, action: () => void, timeoutMs: number): Promise<boolean> {
  return new Promise(resolve => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      view.webContents.off('did-finish-load', onLoad);
      view.webContents.off('did-fail-load', onFail);
      resolve(ok);
    };
    const onLoad = () => finish(true);
    // Only the main frame counts, and `ERR_ABORTED` is not a failure at all: it
    // is what a site's blocked iframe and its own redirects report, and treating
    // those as "the reload did not work" would navigate the page home for no
    // reason.
    const onFail = (_event: unknown, errorCode: number, _desc: string, _url: string, isMainFrame: boolean) => {
      if (isMainFrame && errorCode !== -3) finish(false);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    view.webContents.on('did-finish-load', onLoad);
    view.webContents.on('did-fail-load', onFail);
    action();
  });
}

/**
 * 追问前把网页视图带回这条会话记录的会话地址。
 *
 * `conversation.threads` 是上一轮回答后记下的 threadUrl。应用重启、页面刷新
 * 或手动点过别处之后，视图会停在站点首页；只「不重置」是不够的，追问会自然
 * 在站点侧栏多建一条会话。这里按记录地址导航回去，只在同一站点内、只认
 * http(s)，失败如实回报，不假装已经回到原窗口。
 */
async function restoreThreadViews(threads: Readonly<Record<string, string>>): Promise<{
  restored: string[];
  failed: Array<{ agentId: string; detail: string }>;
}> {
  const restored: string[] = [];
  const failed: Array<{ agentId: string; detail: string }> = [];
  await Promise.all(Object.entries(threads).map(async ([agentId, raw]) => {
    let view = views.get(agentId);
    // 「启动时打开」关掉后，追问时视图可能还不存在——先按记录建起来，再导航回
    // 原会话，否则只会报「网页视图不存在」，等于开关把追问一起关了。
    if (!view || view.webContents.isDestroyed()) {
      const source = sourceById(sources, agentId);
      if (!source?.enabled) {
        failed.push({ agentId, detail: '网页源已关闭' });
        return;
      }
      try {
        view = await ensureSource(source);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        failed.push({ agentId, detail: detail || '网页视图不存在' });
        return;
      }
    }
    let target: URL;
    try {
      target = new URL(raw);
    } catch {
      failed.push({ agentId, detail: '记录的会话地址无效' });
      return;
    }
    if (target.protocol !== 'https:' && target.protocol !== 'http:') {
      failed.push({ agentId, detail: '会话地址不是 http(s)' });
      return;
    }
    const before = view.webContents.getURL();
    try {
      const current = new URL(before);
      if (current.origin !== target.origin) {
        failed.push({ agentId, detail: '会话地址与当前站点不同源，拒绝导航' });
        return;
      }
    } catch {
      // 空地址 / about:blank：没有可比的同源信息，允许按记录地址导航。
    }
    // 已经在这一条会话上（query 差异不算换会话）就什么都不做。
    if (isSameThread(before, target)) {
      restored.push(agentId);
      return;
    }
    // 只看 did-finish-load 会误报：SPA 站点常常地址已经回到原会话，12 秒内
    // 却没派发该事件。改成以最终 URL 判定，成功也不必白等满 12 秒。
    const result = await navigateToThread(view, target, 12_000);
    if (result.ok) restored.push(agentId);
    else failed.push({
      agentId,
      detail: `页面停在 ${shortUrl(result.url) || shortUrl(before) || '空地址'}，没回到记录的地址 ${shortUrl(target.href)}`
    });
  }));
  return { restored, failed };
}

/** 失败原因里给一段可读的地址，别把完整 URL 塞进会话消息。 */
function shortUrl(raw: string): string {
  try {
    const url = new URL(raw);
    const path = url.pathname.length > 42 ? `${url.pathname.slice(0, 42)}…` : url.pathname;
    return `${url.host}${path}`;
  } catch {
    return raw.slice(0, 60);
  }
}

/**
 * 「刷新」: reload the page on screen, in place.
 *
 * In place, because the thread that is open has to stay open — a person presses
 * this when the page stopped responding, not when they want a new conversation.
 * The home address is the fallback, and only when the reload did not settle:
 * at that point the old document is unreachable anyway, and a full navigation is
 * the one thing that can replace a wedged renderer.
 *
 * The first load is bounded at 8s so the button always comes back. The fallback
 * navigation is not awaited for the same reason; the status poller reports the
 * outcome, which is where 「就绪 / 未就绪」already comes from.
 */
async function reloadPage(rawId?: unknown): Promise<SourcesState> {
  const source = sourceById(sources, typeof rawId === 'string' && rawId ? rawId : activeSourceId);
  if (!source) throw new Error('没有可刷新的页面');
  if (!source.enabled) throw new Error(`${source.label} 还没启用，先在设置里打开`);

  const view = views.get(source.id);
  // A page that was never created is not a reload, it is the first load — the
  // same path 「点开这个来源」 takes.
  if (!view || view.webContents.isDestroyed()) {
    activeSourceId = source.id;
    await ensureSource(source);
    return sourcesState();
  }

  sourceLoading = true;
  emitSources();
  try {
    const settled = await settleLoad(view, () => view.webContents.reload(), 8000);
    if (!settled && source.url) {
      void view.webContents.loadURL(source.url).catch(() => undefined);
    }
  } finally {
    sourceLoading = false;
    emitSources();
  }
  return sourcesState();
}

async function createWindow() {
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const isAppPage =
      details.url.startsWith('file://') || details.url.startsWith('http://localhost:') || details.url.startsWith('http://127.0.0.1:');
    if (!isAppPage) return callback({ responseHeaders: details.responseHeaders });
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [
          "default-src 'self'; script-src 'self' 'unsafe-inline' http://localhost:* http://127.0.0.1:*; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws://localhost:* http://localhost:* http://127.0.0.1:*; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
        ]
      }
    });
  });

  // 上次关窗时的样子：大小、位置、分栏。`preferredSplit` 要在第一次 `layout()`
  // 之前定好，否则第一帧按默认比例画出来再跳一下。
  const saved = readWindowState();
  preferredSplit = saved.split ?? null;

  win = new BrowserWindow({
    width: saved.width,
    height: saved.height,
    ...(saved.x !== undefined && saved.y !== undefined ? { x: saved.x, y: saved.y } : {}),
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    title: 'ThinkFusion',
    backgroundColor: appearanceWindowBackground(appearance, nativeTheme.shouldUseDarkColors),
    // Shown after the views have been primed: see the startup order below.
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  win.setMenuBarVisibility(false);

  if (process.env.ELECTRON_RENDERER_URL) await win.loadURL(process.env.ELECTRON_RENDERER_URL);
  else await win.loadFile(path.join(__dirname, '../renderer/index.html'));
  // 页面导航会重置缩放，加载完成后再套一次。
  win.webContents.setZoomFactor(appearance.zoom);

  // Every configured source is a channel, and a channel whose page was never
  // created cannot answer. Loading only the active one meant a fresh start could
  // read "0/2 通道就绪 · 页面尚未加载" and then quietly ask one AI, because the
  // rail was a prerequisite nobody knew they had to click.
  //
  // The order matters and is not the obvious one: every view is created and
  // given a real box while the window is still off screen, because a view that
  // has never been shown can never be asked. Only then is the window shown, and
  // only then does any site get a turn on the network — so startup is not gated
  // on the slower site, and nothing flashes over the pane.
  // The window is created hidden (`show: false`) so the views can be primed
  // before anything is painted. A window that never gets shown is worse than a
  // flash, so the show is in `finally`: whatever the priming does, the app
  // appears.
  const openOnLaunch = sourceStore ? sourceStore.openOnLaunch() : true;
  try {
    // 「启动时打开网页源」关掉时，这里一个视图都不建：来源栏和提问链路会在
    // 真正用到时走 `ensureSource`。建了再藏着，开关就只是少闪一下，内存和
    // 登录态仍被冷启动拖着走。
    if (openOnLaunch) {
      for (const source of sources.filter(item => item.enabled)) createSourceView(source);
      await primeViewports();
    }
    layout();
    win.on('resize', layout);
    // 大小和位置一起记：只记大小的话，把窗口拖到另一块屏上，下次还是开回原处。
    win.on('resize', saveWindowStateSoon);
    win.on('move', saveWindowStateSoon);
    win.on('maximize', saveWindowStateSoon);
    win.on('unmaximize', saveWindowStateSoon);
    // 关闭时立刻写一次，不等那个 400ms 的窗口——退出路径上它可能来不及跑。
    win.on('close', saveWindowState);
    startStatusPolling();
  } finally {
    win.show();
    if (saved.maximized) win.maximize();
  }

  if (!openOnLaunch) return;

  // Only the enabled ones: a disabled source has no view, and asking for its
  // page would create one behind the settings panel's back.
  const enabled = sources.filter(source => source.enabled);
  void loadSourcesInParallel(enabled, loadSource);
}

function startStatusPolling() {
  if (statusTimer) clearInterval(statusTimer);
  statusTimer = setInterval(async () => {
    const planning = planningSource(sources);
    if (!planning) return;
    const view = views.get(planning.id);
    if (!view || view.webContents.isLoading()) return;
    try {
      const status: DeepSeekStatus = await planningAdapter().getStatus();
      emitDeepSeek({ type: 'status', status });
    } catch {
      /* transient; next tick retries */
    }
  }, 1500);
  statusTimer.unref();
}

/**
 * 本次运行里用户亲手在「添加文件」里挑过的路径。
 *
 * IPC 收到的输入一律当不可信（这是这个文件里一贯的约定）。附件是一条新的
 * 读盘通道：不设边界的话，渲染层里任何一段代码都能让主进程读 `~/.ssh/id_rsa`
 * 再发给网页。所以只认两处来源——本次亲手挑的，以及**这条会话已经存着的**
 * 引用（「引用对话中的文件」那条路）。
 */
const pickedAttachments = new Set<string>();

/**
 * IPC 里来的附件路径，收成一份可用的清单。
 *
 * 只认绝对路径字符串；多余条目按上限截掉。空数组与「没传」在这里都变成
 * `undefined`，下游据此保持「没有附件时问题逐字不变」。不在允许来源里的
 * 路径直接报错——静默丢掉会变成「附件没送到但界面说有」。
 */
function trustedAttachmentPaths(raw: unknown, extra: readonly string[] = []): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list = raw
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map(item => item.trim())
    .slice(0, MAX_ATTACHMENTS);
  if (list.length === 0) return undefined;
  for (const item of list) {
    if (!pickedAttachments.has(item) && !extra.includes(item)) {
      throw new Error(`附件「${path.basename(item)}」不是通过「添加文件」挑的，不能作为附件读取。`);
    }
  }
  return list;
}

function trustedTurnSource(raw: unknown): TurnSource | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('本轮来源格式无效');
  const value = raw as Record<string, unknown>;
  const kind = value.kind;
  const id = typeof value.id === 'string' ? value.id.trim() : '';
  if (kind !== 'web' && kind !== 'cli' && kind !== 'cloud' && kind !== 'local') {
    throw new Error('本轮来源类型无效');
  }
  if (!id || id.length > 200) throw new Error('本轮来源缺少有效 id');
  const label = typeof value.label === 'string' ? value.label.trim().slice(0, 120) : '';
  return { kind, id, ...(label ? { label } : {}) };
}

function trustedReferences(raw: unknown): ConversationReference[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list = raw.slice(0, 5).map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('引用材料格式无效');
    const value = item as Record<string, unknown>;
    const text = typeof value.text === 'string' ? value.text.trim() : '';
    if (!text) throw new Error('引用材料正文为空');
    if (text.length > 4000) throw new Error('单条引用材料超过 4000 字；请只引用需要的段落');
    const sourceLabel = typeof value.sourceLabel === 'string' && value.sourceLabel.trim()
      ? value.sourceLabel.trim().slice(0, 120)
      : '已有回答';
    return {
      sourceLabel,
      text,
      ...(typeof value.sourceMessageId === 'string' ? { sourceMessageId: value.sourceMessageId.slice(0, 120) } : {})
    };
  });
  return list.length > 0 ? list : undefined;
}

function registerIpc() {
  /**
   * 主进程插件的环境依赖。
   *
   * 插件自己不碰 Electron：会话存盘、保存对话框、网页探针都由这里注入。
   * 这与 harness 的 `inject` 是同一种意思——插件声明「我要什么」，宿主决定
   * 「怎么给」，于是插件在 node 里也能被单独测试。
   */
  const capabilityContext: MainCapabilityContext = {
    exportDeps: () => {
      const labels: Record<string, string> = {};
      for (const agent of registry.list()) labels[agent.id] = agent.label;
      // 三类回答源都要有名字：导出的「通道」一列与逐条回答的抬头都读这张表，
      // 缺了就只能显示 `cli:qoder` / `openai:gpt-4o-mini` 这种 id。
      for (const agent of extraAgents) labels[agent.id] = agent.label;
      for (const agent of cliAnswerAgents) labels[agent.id] = agent.label;
      for (const item of cloudCatalog) {
        for (const model of item.models) labels[`${item.id}:${model}`] = `${item.label} · ${model}`;
      }
      return {
        conversation: id => conversations.get(id),
        messages: id => conversations.messages(id),
        labels: () => labels,
        defaultDir: () => app.getPath('downloads'),
        pickPath: async (name, format) => {
          const target = await dialog.showSaveDialog({
            title: format === 'docx' ? '导出为 Word 文档' : '导出为 Markdown',
            defaultPath: path.join(app.getPath('downloads'), name),
            filters:
              format === 'docx'
                ? [{ name: 'Word 文档', extensions: ['docx'] }]
                : [{ name: 'Markdown', extensions: ['md'] }]
          });
          return target.canceled || !target.filePath ? null : target.filePath;
        }
      };
    },
    savePageDeps: () => ({
      defaultDir: () => app.getPath('downloads'),
      pickPath: async (name, format) => {
        // 页面在独立窗口里时，系统文件选择框挂到原页面窗口；保存面板本身是覆盖视图。
        const parent =
          detached?.window && !detached.window.isDestroyed()
            ? detached.window
            : win && !win.isDestroyed()
              ? win
              : null;
        const options = {
          title: format === 'docx' ? '把网页文档保存为 Word' : '把网页文档保存为 Markdown',
          defaultPath: path.join(app.getPath('downloads'), name),
          filters:
            format === 'docx'
              ? [{ name: 'Word 文档', extensions: ['docx'] }]
              : [{ name: 'Markdown', extensions: ['md'] }]
        };
        const target = parent
          ? await dialog.showSaveDialog(parent, options)
          : await dialog.showSaveDialog(options);
        return target.canceled || !target.filePath ? null : target.filePath;
      },
      /** 逐条保存：选一个目录，每条对话写一个文件。 */
      pickDirectory: async () => {
        const parent =
          detached?.window && !detached.window.isDestroyed()
            ? detached.window
            : win && !win.isDestroyed()
              ? win
              : null;
        const options = {
          title: '选择保存这些对话的文件夹',
          defaultPath: app.getPath('downloads'),
          buttonLabel: '保存到这里',
          properties: ['openDirectory' as const, 'createDirectory' as const]
        };
        const target = parent
          ? await dialog.showOpenDialog(parent, options)
          : await dialog.showOpenDialog(options);
        return target.canceled || target.filePaths.length === 0 ? null : target.filePaths[0];
      }
    }),
    readPage: async sourceId => {
      const id = typeof sourceId === 'string' && sourceById(sources, sourceId) ? sourceId : activeSourceId;
      const source = sourceById(sources, id);
      if (!source) throw new Error('这个网页源已经不在了');
      const view = views.get(id);
      if (!view || view.webContents.isDestroyed()) {
        throw new Error(`${source.label}：这个网页源还没打开，先切到它再保存`);
      }
      if (view.webContents.isLoading()) {
        throw new Error(`${source.label}：页面还在加载，等它显示出来再保存`);
      }

      // 探针就是提问链路用的那个，只在末尾多要一份「全部回答」。默认不带
      // 这个开关，轮询照旧只读最后一条，保存动作不会拖慢正在进行的问答。
      const probe = await runInPage<PageProbe>(
        view,
        PROBE_SCRIPT(
          baseProfile(id),
          reasoningFor(id),
          signedOutFor(id),
          signedOutTextFor(id),
          contextLimitFor(id),
          challengeTextFor(id),
          true,
          // 提问气泡只用于把保存列表排成聊天记录；站点没给就只列回答。
          userFor(id)
        ),
        '读取网页文档',
        12000
      );
      const documents = probe.allAnswers?.length ? probe.allAnswers : probe.lastText ? [probe.lastText] : [];
      if (documents.length === 0) {
        throw new Error(`${source.label}：这一页还没有可保存的文档（可能停在登录页或空会话）`);
      }
      const content: PageDocumentContent = {
        sourceLabel: source.label,
        pageTitle: probe.title || view.webContents.getTitle() || source.label,
        url: probe.url || view.webContents.getURL(),
        documents,
        // 有提问选择器时按 DOM 顺序带上问答；没有就交给 preview/save 退化成只列回答。
        ...(probe.allMessages && probe.allMessages.length > 0 ? { messages: probe.allMessages } : {}),
        transcript: probe.conversationText || ''
      };
      return content;
    },
    /**
     * 「＋ · 添加文件」的读取实现本体。
     *
     * 这里只给能力插件用；提问链路走 `mainCapabilities.execute('file.attach')`，
     * 那个插件在设置里可以被停用，停用时必须明确报错，而不是这条提问悄悄
     * 少了几份附件。
     */
    readAttachments: paths => attachFiles(paths)
  };

  // 提问链路走注册表，不直接用上面那份本体：`file.attach` 停用时必须报错。
  attachmentReader = paths =>
    mainCapabilities.execute<AttachmentText[]>('file.attach', { paths: [...paths] }, capabilityContext);

  const submitTaskFromRaw = async (raw: unknown, originOverride?: RuntimeOrigin): Promise<AgentTask> => {
    const input = SubmitPromptSchema.parse(raw);
    // 这一轮谁主导规划，按设置里的执行档定，规则与会话转交工程那条同一条：
    // 只有网页档/混合档才需要探页面，云端档、本地档由 `planningLeadPicker`
    // 探 Provider 与 CLI。挑不出主导时照旧明说「Planner 不可用」，不悄悄改用
    // 网页——用户勾的是 CLI，就只能是 CLI 坏了要修，不能拿一个没选的源顶上去。
    const config = executionDefaults?.get();
    const mode = config?.executionMode ?? 'web';
    const singleModel = config?.collaborationProfile === 'single-model';
    if (singleModel && requiresMultiView(input.prompt)) {
      throw new Error(
        '本轮原文明确要求多视角/多个模型，但当前设置为单模型执行（会关闭辩论、方案模型评审与执行后模型审核）。' +
        '请切回“现有协作”后重新提交，或删去多视角要求；系统不会静默降成单视角。'
      );
    }
    if (mode === 'web' || mode === 'hybrid') await ensureChannelSnapshot();
    const lead = planningLeadPicker
      ? await planningLeadPicker({
        executionMode: mode,
        ...(config?.leadAgentId ? { plannerAgentId: config.leadAgentId } : {}),
        ...(config?.selectedCloudModels ? { selectedCloudModels: config.selectedCloudModels } : {}),
        ...(config?.selectedCliAgents ? { selectedCliAgents: config.selectedCliAgents } : {}),
        ...(config?.selectedWebChannels !== undefined ? { selectedWebChannels: config.selectedWebChannels } : {}),
        prompt: input.prompt,
        ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
        ...(input.permissionPreset ? { permissionPreset: input.permissionPreset } : {}),
        ...(config?.strategy ? { strategy: config.strategy } : {})
      })
      : null;
    if (!lead) {
      const named = [...new Set([
        ...(config?.selectedCloudModels ?? []),
        ...(config?.selectedCliAgents ?? []),
        ...(config?.leadAgentId ? [config.leadAgentId] : [])
      ])].join('、');
      throw new Error(
        `${mode === 'cloud' ? '云端' : mode === 'local' ? '本地' : '网页'} Planner 不可用` +
          (named ? `（${named}）` : '') +
          '：本轮勾选的源均不可用；不会改用网页、其他模型或未勾选 CLI。'
      );
    }
    const candidates = !singleModel && config
      ? (planningCandidatePicker?.({ mode, config, leadId: lead.id }) ?? [])
      : [];
    const executionPolicy = effectivePolicyForTask(
      config?.collaborationProfile,
      lead.id,
      'preference'
    );
    const task = await orchestrator.submit({
      ...input,
      // 桌面 IPC 与对外 MCP 走同一条提交链；来源只记录事实，不改变选源/授权。
      origin: originOverride ?? { kind: 'desktop', callerId: 'desktop' },
      planners: [lead],
      collaborationCandidates: singleModel || mode === 'web' || lead.id.startsWith('web:') ? [] : candidates,
      // 记成员 id：进程重启后编排器靠它用 memberAdapter 重建，不会再退回网页。
      debateAgentIds: singleModel ? [lead.id] : [lead.id, ...candidates.map(candidate => candidate.id)],
      // 评审开关只有一处解释：设置里的「评审与辩论」。新建工程任务此前从不读它，
      // 于是界面上选了「关闭」也照样强制评审——同一个开关不能两条入口各判一套。
      planDebate: config?.debateMode ?? 'auto',
      ...(executionPolicy ? { executionPolicy } : {})
    });
    if (lead.selectionReason) {
      emit({
        type: 'log', at: Date.now(), taskId: task.taskId, level: 'info',
        message: `主导选择：${lead.selectionReason}`
      });
    }
    if (executionPolicy) {
      emit({
        type: 'log', at: Date.now(), taskId: task.taskId, level: 'info',
        message: `执行策略：${executionPolicy.profile === 'single-model' ? '单模型' : '现有协作'} · 主源 ${executionPolicy.selectedSourceId} · 来源 ${executionPolicy.origin}` +
          (singleModel
            ? '；已关闭旁听、协作咨询、方案模型评审/辩论、执行后模型审核与额外协作者'
            : '') +
          (singleModel && config?.debateMode === 'on'
            ? '；旧“评审与辩论=开启”被单模型策略覆盖'
            : '')
      });
    }
    return task;
  };

  ipcMain.handle('task:submit', (event, raw: unknown) => {
    trustedUiSender(event);
    return submitTaskFromRaw(raw);
  });

  /**
   * E1：桌面 IPC、对外 MCP Server、对内 MCP 管理共用的应用服务。
   * 提交继续走同一条 `submitTaskFromRaw`，不在这里复制选源/预算逻辑。
   */
  runtimeApi = new RuntimeApi({
    store,
    submitTask: async (input: RuntimeSubmitInput, origin: RuntimeOrigin) => {
      const { idempotencyKey: _idempotencyKey, ...rest } = input;
      return submitTaskFromRaw(rest, origin);
    },
    controls: {
      pause: taskId => orchestrator.pause(taskId),
      resume: taskId => orchestrator.resume(taskId),
      cancel: taskId => orchestrator.cancel(taskId),
      approvePlan: async input => orchestrator.approve({ ...input, approved: true }),
      approveStep: input => orchestrator.approveStep(input),
      rejectStep: input => orchestrator.rejectStep(input)
    },
    skills: skillStore,
    internalMcp: {
      listServers: () => mcpClientManager.listServers(),
      connect: id => mcpClientManager.connect(id),
      disconnect: id => mcpClientManager.disconnect(id),
      refresh: id => mcpClientManager.refresh(id),
      callTool: (serverId, tool, args) => mcpClientManager.callTool(serverId, tool, args),
      saveServer: input => {
        const result = mcpClientManager.saveServer(input);
        void memoryEnhancerHost?.reconcile();
        return result;
      },
      removeServer: id => {
        mcpClientManager.removeServer(id);
        void memoryEnhancerHost?.reconcile();
      }
    },
    dataDir: path.join(app.getPath('userData'), 'mcp')
  });

  mcpSocketServer = new McpSocketServer({
    runtime: runtimeApi,
    rootDir: path.join(app.getPath('userData'), 'mcp'),
    allowedWorkspaces: [os.homedir()],
    onProtocolEvent: event => {
      if (event.ok === false) {
        emit({
          type: 'log',
          at: Date.now(),
          level: 'warn',
          message: `对外 MCP ${event.type}${event.method ? ` ${event.method}` : ''} 失败：${event.error ?? '未知错误'}`
        });
      }
    }
  });
  void mcpSocketServer.start()
    .then(info => {
      emit({
        type: 'log',
        at: Date.now(),
        level: 'info',
        message: `对外 MCP 已监听：${info.socketPath}（客户端配置 ${info.configPath}）`
      });
    })
    .catch(error => {
      emit({
        type: 'log',
        at: Date.now(),
        level: 'error',
        message: `对外 MCP 启动失败：${error instanceof Error ? error.message : String(error)}`
      });
    });

  ipcMain.handle('mcp:server-info', event => {
    trustedUiSender(event);
    const info = mcpSocketServer.status();
    if (!info) return null;
    // token 只用于生成客户端配置；界面按需展示，审计与普通日志里不出现。
    return info;
  });

  ipcMain.handle('mcp:servers:list', event => {
    trustedUiSender(event);
    return mcpClientManager.listServers();
  });

  ipcMain.handle('mcp:servers:import-config', async (event, input: unknown) => {
    trustedUiSender(event);
    const result = mcpClientManager.importConfig(input);
    await memoryEnhancerHost?.reconcile();
    return result;
  });

  ipcMain.handle('mcp:servers:save', async (event, input: unknown) => {
    trustedUiSender(event);
    const result = mcpClientManager.saveServer(input);
    await memoryEnhancerHost?.reconcile();
    return result;
  });

  ipcMain.handle('mcp:servers:remove', async (event, id: unknown) => {
    trustedUiSender(event);
    if (typeof id !== 'string' || !id) throw new Error('需要 serverId');
    mcpClientManager.removeServer(id);
    await memoryEnhancerHost?.reconcile();
  });

  ipcMain.handle('mcp:servers:connect', (event, id: unknown) => {
    trustedUiSender(event);
    if (typeof id !== 'string' || !id) throw new Error('需要 serverId');
    return mcpClientManager.connect(id);
  });

  ipcMain.handle('mcp:servers:disconnect', (event, id: unknown) => {
    trustedUiSender(event);
    if (typeof id !== 'string' || !id) throw new Error('需要 serverId');
    mcpClientManager.disconnect(id);
    return mcpClientManager.listServers().find(item => item.id === id) ?? null;
  });

  ipcMain.handle('mcp:servers:refresh', (event, id: unknown) => {
    trustedUiSender(event);
    if (typeof id !== 'string' || !id) throw new Error('需要 serverId');
    return mcpClientManager.refresh(id);
  });

  ipcMain.handle('mcp:servers:set-enabled', async (event, input: unknown) => {
    trustedUiSender(event);
    const raw = input as { id?: unknown; enabled?: unknown };
    if (typeof raw?.id !== 'string' || !raw.id) throw new Error('需要 serverId');
    if (typeof raw.enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
    const result = mcpClientManager.setEnabled(raw.id, raw.enabled);
    await memoryEnhancerHost?.reconcile();
    return result;
  });

  ipcMain.handle('mcp:servers:set-tools', async (event, input: unknown) => {
    trustedUiSender(event);
    const raw = input as { id?: unknown; tools?: unknown };
    if (typeof raw?.id !== 'string' || !raw.id) throw new Error('需要 serverId');
    if (raw.tools !== null && !Array.isArray(raw.tools)) throw new Error('tools 必须是字符串数组或 null');
    const result = mcpClientManager.setEnabledTools(raw.id, raw.tools as string[] | null);
    await memoryEnhancerHost?.reconcile();
    return result;
  });

  ipcMain.handle('skills:list', (event, filter: unknown) => {
    trustedUiSender(event);
    return skillStore.list(filter && typeof filter === 'object' ? filter as never : {});
  });

  ipcMain.handle('skills:import', async (event, input: unknown) => {
    trustedUiSender(event);
    const raw = typeof input === 'string' ? { sourcePath: input } : input;
    const value = raw as {
      sourcePath?: unknown;
      scope?: unknown;
      projectRoot?: unknown;
      sourceKind?: unknown;
      ref?: unknown;
    };
    if (typeof value?.sourcePath !== 'string' || !value.sourcePath.trim()) {
      throw new Error('需要技能文件、目录、技能包或仓库路径');
    }
    const scope = value.scope === 'project' ? 'project' : 'user';
    const sourceKind = value.sourceKind === 'file' || value.sourceKind === 'directory' ||
      value.sourceKind === 'package' || value.sourceKind === 'repository'
      ? value.sourceKind
      : 'auto';
    if (scope === 'project' && (typeof value.projectRoot !== 'string' || !value.projectRoot.trim())) {
      throw new Error('项目级技能必须指定工程根目录');
    }
    return runtimeApi.importSkill(desktopCaller(), value.sourcePath, {
      scope,
      sourceKind,
      ...(typeof value.projectRoot === 'string' && value.projectRoot.trim() ? { projectRoot: value.projectRoot } : {}),
      ...(typeof value.ref === 'string' && value.ref.trim() ? { ref: value.ref.trim() } : {})
    });
  });

  ipcMain.handle('skills:preview', (event, id: unknown) => {
    trustedUiSender(event);
    if (typeof id !== 'string' || !id) throw new Error('需要技能 id');
    return runtimeApi.previewSkill(desktopCaller(), id);
  });

  ipcMain.handle('skills:set-enabled', (event, input: unknown) => {
    trustedUiSender(event);
    const raw = input as { id?: unknown; enabled?: unknown };
    if (typeof raw?.id !== 'string' || typeof raw.enabled !== 'boolean') throw new Error('需要技能 id 与 enabled');
    return runtimeApi.setSkillEnabled(desktopCaller(), raw.id, raw.enabled);
  });

  ipcMain.handle('skills:uninstall', (event, id: unknown) => {
    trustedUiSender(event);
    if (typeof id !== 'string') throw new Error('需要技能 id');
    return runtimeApi.uninstallSkill(desktopCaller(), id);
  });

  ipcMain.handle('hooks:list', event => {
    trustedUiSender(event);
    return hooksStore?.list() ?? [];
  });

  ipcMain.handle('hooks:reload', event => {
    trustedUiSender(event);
    if (!hooksStore) throw new Error('钩子配置还没准备好');
    return hooksStore.reload();
  });

  ipcMain.handle('hooks:save', (event, raw: unknown) => {
    trustedUiSender(event);
    if (!hooksStore) throw new Error('钩子配置还没准备好');
    return hooksStore.save(raw);
  });

  ipcMain.handle('plugins:list', (event, includeUninstalled: unknown) => {
    trustedUiSender(event);
    return pluginStore.list(includeUninstalled === true).map(record => pluginStore.view(record));
  });

  ipcMain.handle('plugins:install', async (event, sourcePath: unknown) => {
    trustedUiSender(event);
    if (typeof sourcePath !== 'string' || !sourcePath.trim()) throw new Error('需要插件目录或 .tar.gz 插件包');
    const result = pluginStore.install(sourcePath);
    await memoryEnhancerHost?.reconcile();
    return {
      view: pluginStore.view(result.record),
      upgraded: result.upgraded,
      permissionDelta: result.permissionDelta,
      needsPermissionReview: result.needsPermissionReview
    };
  });

  ipcMain.handle('plugins:set-enabled', async (event, input: unknown) => {
    trustedUiSender(event);
    const raw = input as { id?: unknown; enabled?: unknown; acceptPermissions?: unknown };
    if (typeof raw?.id !== 'string' || !raw.id) throw new Error('需要插件 id');
    if (typeof raw.enabled !== 'boolean') throw new Error('需要 enabled');
    const view = pluginStore.view(pluginStore.setEnabled(raw.id, raw.enabled, {
      acceptPermissions: raw.acceptPermissions === true
    }));
    await memoryEnhancerHost?.reconcile();
    return view;
  });

  ipcMain.handle('plugins:upgrade', async (event, input: unknown) => {
    trustedUiSender(event);
    const raw = input as { id?: unknown; sourcePath?: unknown };
    if (typeof raw?.id !== 'string' || !raw.id) throw new Error('需要插件 id');
    if (typeof raw.sourcePath !== 'string' || !raw.sourcePath.trim()) throw new Error('需要升级包路径');
    const result = pluginStore.upgrade(raw.id, raw.sourcePath);
    await memoryEnhancerHost?.reconcile();
    return {
      view: pluginStore.view(result.record),
      upgraded: result.upgraded,
      permissionDelta: result.permissionDelta,
      needsPermissionReview: result.needsPermissionReview
    };
  });

  ipcMain.handle('plugins:set-preference', (event, input: unknown) => {
    trustedUiSender(event);
    const raw = input as { pluginId?: unknown; featureId?: unknown; enabled?: unknown };
    if (typeof raw?.pluginId !== 'string' || !raw.pluginId) throw new Error('需要插件 id');
    if (typeof raw.featureId !== 'string' || !raw.featureId) throw new Error('需要功能开关 id');
    if (typeof raw.enabled !== 'boolean') throw new Error('需要 enabled');
    return pluginStore.view(pluginStore.setPreference(raw.pluginId, raw.featureId, raw.enabled));
  });

  ipcMain.handle('plugins:rollback', async (event, id: unknown) => {
    trustedUiSender(event);
    if (typeof id !== 'string' || !id) throw new Error('需要插件 id');
    const view = pluginStore.view(pluginStore.rollback(id));
    await memoryEnhancerHost?.reconcile();
    return view;
  });

  ipcMain.handle('plugins:uninstall', async (event, id: unknown) => {
    trustedUiSender(event);
    if (typeof id !== 'string' || !id) throw new Error('需要插件 id');
    const view = pluginStore.view(pluginStore.uninstall(id));
    await memoryEnhancerHost?.reconcile();
    return view;
  });

  ipcMain.handle('task:get', (event, taskId: unknown) => {
    trustedUiSender(event);
    return store.getTask(TaskIdSchema.parse(taskId));
  });

  ipcMain.handle('task:history', event => {
    trustedUiSender(event);
    return tasks.list();
  });

  ipcMain.handle('task:events', (event, taskId: unknown) => {
    trustedUiSender(event);
    return store.listEvents(TaskIdSchema.parse(taskId));
  });

  /** 预算详情只读主进程核算：与编排器门禁同源，不在 IPC 或渲染层重算模型用量。 */
  ipcMain.handle('task:budget:get', (event, taskId: unknown) => {
    trustedUiSender(event);
    return tasks.budgetView(TaskIdSchema.parse(taskId));
  });

  /**
   * 执行历史（V4 M1-1）：只读投影，不新增写入路径。
   *
   * 数据取 store 而不是界面已拿到的事件流——事件按任务配额裁剪过，
   * 只靠事件推导会让早先的执行「消失」，那正是这个任务要修的问题。
   */
  ipcMain.handle('task:executions', (event, taskId: unknown) => {
    trustedUiSender(event);
    const id = TaskIdSchema.parse(taskId);
    return buildExecutionHistory({
      task: store.getTask(id),
      rounds: store.listRounds(id),
      reports: store.allReportsFor(id),
      events: store.listEvents(id)
    });
  });

  /**
   * 上下文状态（V4 P1 M2-3）：只读投影，不新增写入路径、不读检查点文件。
   *
   * 与 `task:executions` 同一口径取 store 而不是界面的事件流：界面那份按窗口裁剪过，
   * 早先的暂停存档会被裁没，于是「这一栏说没有检查点」变成假话。
   * 检查点文件里的内容只由恢复链路核对后发进事件流（M2-1/M2-2），这里转述事件，
   * 不另起一处真相——字段与事件不一致时，恢复打点的 `pointerSource` 会说出来。
   */
  ipcMain.handle('task:context', (event, taskId: unknown) => {
    trustedUiSender(event);
    return projectContextState(store.listEvents(TaskIdSchema.parse(taskId)));
  });

  /**
   * 追加预算并接回任务（V4 P1 M3-3）。
   *
   * 「超限可恢复」必须在这条路径上真的成立：`extendBudget` 只写预算不改状态，
   * 门禁放行后由这里走常规 `resume` 续跑——不在 IPC 里另起一套开轮逻辑。
   * 返回核算结果与门禁理由，界面据此决定按钮是变绿还是继续亮着（不能加完预算还骗人说放行）。
   */
  ipcMain.handle('task:set-budget', async (event, raw: unknown) => {
    trustedUiSender(event);
    const input = SetTaskBudgetSchema.parse(raw);
    const result = tasks.extendBudget(
      input.taskId,
      {
        ...(input.maxRounds !== undefined ? { maxRounds: input.maxRounds } : {}),
        ...(input.maxModelCalls !== undefined ? { maxModelCalls: input.maxModelCalls } : {}),
      },
      'user'
    );
    const gateOpen = result.gate.ok && tasks.get(input.taskId).status === 'budget_exhausted';
    if (gateOpen) {
      await orchestrator.resume(input.taskId);
    }
    // 状态要在 resume 之后重读：`tasks.get()` 拿的是那一刻的快照，接回循环之后还回旧状态，
    // 界面那颗按钮就会在「已接回」和「仍用尽」之间显示成一个假的。
    const task = tasks.get(input.taskId);
    return {
      budget: result.budget,
      gate: result.gate,
      status: task.status,
      state: tasks.budgetView(task.taskId).state
    };
  });

  ipcMain.handle('task:continue-round', async (event, raw: unknown) => {
    trustedUiSender(event);
    const input = ContinueTaskRoundSchema.parse(raw);
    // 开轮逻辑全在 orchestrator 一处：IPC 只过边界，不改状态、不补发事件，
    // 否则「界面点出来的那一轮」与「模型自己判出来的下一轮」会变成两套记账。
    return orchestrator.continueWithUserInstruction(input.taskId, input.instruction);
  });

  // 运行中排队：不打断当前步骤，等本轮收口后由编排器作为下一轮要求执行。
  ipcMain.handle('task:queue-instruction', async (event, raw: unknown) => {
    trustedUiSender(event);
    const input = ContinueTaskRoundSchema.parse(raw);
    return orchestrator.queueInstruction(input.taskId, input.instruction);
  });

  /**
   * 任务中途手动换源。
   *
   * 先把点名来源按会话同一套规则解析成真实规划成员，再交给编排器落库。
   * 解析失败、来源只回答不能执行工具、任务正在跑或停在待确认计划上，都明确
   * 拒绝，不做自动替换。
   */
  ipcMain.handle('task:switch-source', async (event, raw: unknown) => {
    trustedUiSender(event);
    const input = SwitchTaskSourceSchema.parse(raw);
    const task = tasks.get(input.taskId);
    const blocker = taskSourceSwitchBlocker(task.status);
    if (blocker) throw new Error(blocker);
    if (!taskSourceSwitchResolver) {
      throw new Error('换源能力尚未就绪：应用还在启动或来源探活未完成。本轮没有换源。');
    }
    const resolved = await taskSourceSwitchResolver(input.source);
    return orchestrator.switchSource({
      taskId: input.taskId,
      sourceId: resolved.sourceId,
      sourceLabel: resolved.sourceLabel,
      planner: resolved.planner,
      ...(input.reason ? { reason: input.reason } : {})
    });
  });

  ipcMain.handle('task:set-auto-continue', async (event, raw: unknown) => {
    trustedUiSender(event);
    const input = SetTaskAutoContinueSchema.parse(raw);
    const { task, previous } = tasks.setAutoContinue(input.taskId, input.autoContinue);
    return { autoContinue: task.autoContinue !== false, previous, status: task.status };
  });

  ipcMain.handle('task:approve', async (event, raw: unknown) => {
    trustedUiSender(event);
    await orchestrator.approve(ApprovePlanSchema.parse(raw));
  });

  ipcMain.handle('task:reject', async (event, raw: unknown) => {
    trustedUiSender(event);
    await orchestrator.reject(RejectPlanSchema.parse(raw));
  });

  ipcMain.handle('task:approve-step', async (event, raw: unknown) => {
    trustedUiSender(event);
    await orchestrator.approveStep(ApproveStepSchema.parse(raw));
  });

  ipcMain.handle('task:answer-question', async (event, raw: unknown) => {
    trustedUiSender(event);
    await orchestrator.answerQuestion(AnswerStepQuestionSchema.parse(raw));
  });

  ipcMain.handle('task:reject-step', async (event, raw: unknown) => {
    trustedUiSender(event);
    await orchestrator.rejectStep(RejectStepSchema.parse(raw));
  });

  ipcMain.handle('task:pause', async (event, taskId: unknown) => {
    trustedUiSender(event);
    await orchestrator.pause(TaskIdSchema.parse(taskId));
  });

  ipcMain.handle('task:resume', async (event, taskId: unknown) => {
    trustedUiSender(event);
    await orchestrator.resume(TaskIdSchema.parse(taskId));
  });

  // 停住的任务把「下一步怎么处理」交回用户：直接确认现成计划，或按用户
  // 写下的方案重新规划。两条都不换源、不改权限，也不绕过预算门禁。
  ipcMain.handle('task:resume-and-approve', async (event, taskId: unknown) => {
    trustedUiSender(event);
    return orchestrator.resumeAndApprove(TaskIdSchema.parse(taskId));
  });

  ipcMain.handle('task:resume-with-instruction', async (event, raw: unknown) => {
    trustedUiSender(event);
    const input = ResumeTaskWithInstructionSchema.parse(raw);
    return orchestrator.resumeWithInstruction(input.taskId, input.instruction);
  });

  // 目标修订（P0-03）：只改目标版本与受影响任务；重大变更需要显式确认，
  // 未确认时返回需要确认的计划，不落库。
  ipcMain.handle('task:revise-goal', async (event, raw: unknown) => {
    trustedUiSender(event);
    const payload = (raw ?? {}) as {
      taskId?: unknown;
      nextCriteria?: unknown;
      userConfirmedChange?: unknown;
      changedTaskIds?: unknown;
    };
    const taskId = TaskIdSchema.parse(payload.taskId);
    const criteria = payload.nextCriteria;
    if (
      !Array.isArray(criteria) ||
      criteria.length === 0 ||
      criteria.length > 20 ||
      criteria.some(item => typeof item !== 'string' || item.trim() === '')
    ) {
      throw new Error('nextCriteria 必须是 1–20 条非空字符串');
    }
    if (payload.changedTaskIds !== undefined && !Array.isArray(payload.changedTaskIds)) {
      throw new Error('changedTaskIds 必须是数组');
    }
    return orchestrator.reviseGoal(taskId, {
      nextCriteria: criteria as string[],
      ...(typeof payload.userConfirmedChange === 'boolean'
        ? { userConfirmedChange: payload.userConfirmedChange }
        : {}),
      ...(Array.isArray(payload.changedTaskIds)
        ? { changedTaskIds: payload.changedTaskIds.filter((item): item is string => typeof item === 'string') }
        : {})
    });
  });

  ipcMain.handle('task:cancel', async (event, taskId: unknown) => {
    trustedUiSender(event);
    const id = TaskIdSchema.parse(taskId);
    // 父任务取消先传播到还在跑的 CLI 子进程：子任务不能独立于父任务继续写盘。
    const stopped = cancelCliDelegations(id, attemptId => cancelCliNative(attemptId));
    if (stopped > 0) {
      emit({
        type: 'log',
        at: Date.now(),
        taskId: id,
        level: 'warn',
        message: `已把取消传播给 ${String(stopped)} 个 CLI 子任务`
      });
    }
    await orchestrator.cancel(id);
  });

  /**
   * 父任务派发一个 CLI 子任务（CLI-04）。
   *
   * 边界在 IPC 层先检查：父任务存在且未结束、权限不超过父任务、该源真有
   * 五项能力记录；随后交给共用执行器，子任务用自己的 taskId 隔离会话，
   * 结果由父任务按真实证据验收（`runCliDelegation`）。
   */
  ipcMain.handle('task:delegate-cli', async (event, raw: unknown) => {
    trustedUiSender(event);
    const payload = (raw ?? {}) as Record<string, unknown>;
    const parentTaskId = TaskIdSchema.parse(payload.taskId);
    const instruction = typeof payload.instruction === 'string' ? payload.instruction.trim() : '';
    if (!instruction) throw new Error('子任务说明不能为空');
    if (instruction.length > 4000) throw new Error('子任务说明最多 4000 字');
    const cliId = typeof payload.cliId === 'string' ? payload.cliId.trim() : '';
    if (!cliId) throw new Error('缺少 CLI 来源');
    const parent = orchestrator.taskForDelegation(parentTaskId);
    // 结束的任务仍可派发后续子任务（工作区还在）；只有取消中的没有再写的意义。
    if (['cancelled', 'cancel_requested', 'cancelling'].includes(parent.status)) {
      throw new Error(`任务已取消（${parent.status}），不能继续派发子任务`);
    }

    const RANK: Record<string, number> = {
      'read-only': 0,
      'workspace-write': 1,
      'danger-full-access': 2
    };
    const requested = payload.permissionPreset;
    const preset = typeof requested === 'string' && requested in RANK
      ? (requested as 'read-only' | 'workspace-write' | 'danger-full-access')
      : parent.permissionPreset;
    if (RANK[preset] > RANK[parent.permissionPreset]) {
      throw new Error(
        `子任务权限「${preset}」超过父任务上限「${parent.permissionPreset}」；子任务只能收窄，不能扩大`
      );
    }
    const ready = cliNativeReady({ id: cliId, preset });
    if (!ready.ok) throw new Error(`这个来源不能执行源端子任务：${ready.reason ?? '未验证'}`);
    const rootDir = parent.workspaceRoot;
    if (!rootDir) throw new Error('父任务还没有工作目录，不能派发子任务');

    const view = await runCliDelegation({
      parentTaskId,
      instruction,
      cliId,
      permissionPreset: preset,
      permissionCeiling: parent.permissionPreset,
      rootDir,
      ...(typeof payload.timeoutMs === 'number' ? { timeoutMs: payload.timeoutMs } : {}),
      emit: next => emit(next),
      run: async args => {
        const worktree = await ensureTaskWorktree({ rootDir: args.rootDir, taskId: args.taskId });
        const currentParent = orchestrator.taskForDelegation(parentTaskId);
        if (['cancelled', 'cancel_requested', 'cancelling'].includes(currentParent.status)) {
          throw new Error('父任务已取消，未启动 CLI 子任务');
        }
        const config = cliAnswerConfig(cliId);
        if (!config) throw new Error(`没有这个 CLI Agent：${cliId}`);
        return runCliNative({
          config,
          taskId: args.taskId,
          attemptId: args.attemptId,
          runId: args.taskId,
          question: args.question,
          rootDir: worktree.dir,
          permissionPreset: args.permissionPreset,
          parentTaskId: args.parentTaskId,
          permissionCeiling: args.permissionCeiling,
          ...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}),
          isolationRoot: path.join(app.getPath('userData'), 'cli-isolation'),
          emit: args.emit
        });
      }
    });
    orchestrator.recordCliDelegation(parentTaskId, view);
    return view;
  });

  // 验证闸门卡住时的两个出口：重新判定（执行事实不变，只重算结论）与
  // 明确接受未验证。没有它们，任务会永远停在 report_pending，界面上看似「完了」，
  // 实际既拿不到交付也没有下一步。
  ipcMain.handle('workflow:list', event => {
    trustedUiSender(event);
    return listWorkflows();
  });

  /**
   * 生产工作流的真实执行入口（P1-04）。
   *
   * 走 orchestrator.submitWorkflow：生成计划、落库、走审批与执行，
   * 与模型计划共用同一条执行链；这里只做入参边界检查。
   */
  ipcMain.handle('workflow:run', async (event, raw: unknown) => {
    trustedUiSender(event);
    const payload = (raw ?? {}) as {
      workflowId?: unknown;
      goal?: unknown;
      workflow?: unknown;
      permissionPreset?: unknown;
      workspaceRoot?: unknown;
      argsByNode?: unknown;
      inputs?: unknown;
      completionCondition?: unknown;
    };
    if (payload.workflow !== undefined) {
      const definition = payload.workflow as { id?: unknown; title?: unknown; nodes?: unknown };
      if (
        !definition ||
        typeof definition !== 'object' ||
        typeof definition.id !== 'string' ||
        typeof definition.title !== 'string' ||
        !Array.isArray(definition.nodes)
      ) {
        throw new Error('workflow 必须是 { id, title, nodes }');
      }
      if (definition.nodes.length === 0 || definition.nodes.length > 30) {
        throw new Error('workflow.nodes 必须是 1–30 个节点');
      }
    } else if (typeof payload.workflowId !== 'string' && typeof payload.goal !== 'string') {
      throw new Error('需要 workflowId、goal 或 workflow 定义');
    }
    const preset = typeof payload.permissionPreset === 'string' ? payload.permissionPreset : permissionPreset;
    if (!['read-only', 'workspace-write', 'danger-full-access'].includes(preset)) {
      throw new Error('未知权限预设');
    }
    return orchestrator.submitWorkflow({
      ...(payload.workflow ? { workflow: payload.workflow as import('../shared/workflow').WorkflowDefinition } : {}),
      ...(typeof payload.workflowId === 'string' ? { workflowId: payload.workflowId } : {}),
      ...(typeof payload.goal === 'string' ? { goal: payload.goal } : {}),
      permissionPreset: preset as PermissionPreset,
      ...(typeof payload.workspaceRoot === 'string' ? { workspaceRoot: payload.workspaceRoot } : {}),
      ...(payload.argsByNode && typeof payload.argsByNode === 'object'
        ? { argsByNode: payload.argsByNode as Record<string, Record<string, unknown>> }
        : {}),
      ...(payload.inputs && typeof payload.inputs === 'object'
        ? { inputs: payload.inputs as Record<string, unknown> }
        : {}),
      ...(typeof payload.completionCondition === 'string'
        ? { completionCondition: payload.completionCondition }
        : {}),
      debateAgentIds: defaultPlanningMemberIds()
    });
  });

  ipcMain.handle('task:recheck-verification', async (event, taskId: unknown) => {
    trustedUiSender(event);
    return orchestrator.recheckVerification(TaskIdSchema.parse(taskId));
  });

  ipcMain.handle('task:accept-unverified', async (event, taskId: unknown) => {
    trustedUiSender(event);
    await orchestrator.acceptUnverified(TaskIdSchema.parse(taskId));
  });

  // 环境修复后，旧任务需要一个继续跑的入口：重新判定只重算结论，不会
  // 再执行命令；这个入口会真的进入下一轮规划与执行。
  ipcMain.handle('task:resume-repair', async (event, taskId: unknown) => {
    trustedUiSender(event);
    await orchestrator.resumeRepair(TaskIdSchema.parse(taskId));
  });

  ipcMain.handle('task:set-review-disposition', async (event, raw: unknown) => {
    trustedUiSender(event);
    await orchestrator.setReviewDisposition(ReviewDispositionSchema.parse(raw));
  });

  // CLI 有两个身份：回答源（第一轮被问，见 execution/cli-answer-agent.ts）
  // 与执行者（新任务能不能把工程活派给它）。这里的开关同时管这两件事。
  /** 本次亲手在文件对话框里挑过的绝对路径；渲染层不能凭空塞路径。 */
  const pickedCliExecutables = new Set<string>();

  ipcMain.handle('cli:pick-executable', async event => {
    trustedUiSender(event);
    const result = await dialog.showOpenDialog({
      title: '选择 CLI 可执行文件',
      buttonLabel: '选择',
      properties: ['openFile']
    });
    const picked = result.filePaths?.[0];
    if (result.canceled || !picked) return { canceled: true };
    pickedCliExecutables.add(picked);
    return { canceled: false, path: picked };
  });

  /** 只登记来源与可执行命令，不安装、不更新、不联网。 */
  ipcMain.handle('cli:set-software-source', async (event, raw: unknown) => {
    trustedUiSender(event);
    const input = CliAgentSoftwareSourceSchema.parse(raw);
    return setCliSoftwareSource({
      id: input.id,
      ...(input.command !== undefined ? { command: input.command } : {}),
      softwareSource: input.softwareSource,
      isPicked: command => pickedCliExecutables.has(command)
    });
  });

  ipcMain.handle('cli:list', event => {
    trustedUiSender(event);
    return listCliAgents();
  });

  /** 能力验证记录：让设置页能说清「哪一版、哪组参数、什么时候验过」。 */
  ipcMain.handle('cli:capabilities', event => {
    trustedUiSender(event);
    return cliCapabilityRecords();
  });

  /** 版本/参数变化后由用户主动触发；会真的跑一次云端最小任务，不自动执行。 */
  ipcMain.handle('cli:verify', async (event, raw: unknown) => {
    trustedUiSender(event);
    if (typeof raw !== 'string' || !raw.trim()) throw new Error('无效的 CLI id');
    return verifyCliHeadless(raw);
  });

  /**
   * 验证源端执行：真实跑一次 CLI（写文件、取消、续跑），逐项写能力记录。
   * 同样只在用户点击时执行，会消耗模型额度。
   */
  ipcMain.handle('cli:verify-native', async (event, raw: unknown) => {
    trustedUiSender(event);
    if (typeof raw !== 'string' || !raw.trim()) throw new Error('无效的 CLI id');
    return verifyCliNativeExecution(raw);
  });

  ipcMain.handle('cli:set-enabled', async (event, raw: unknown) => {
    trustedUiSender(event);
    const input = CliAgentToggleSchema.parse(raw);
    const list = setCliAgentEnabled(input);
    // 设置里的开关就是窗口开关：开 → 起终端并开窗，关 → 关窗并结束终端。
    await syncCliTerminal(input.id, input.enabled);
    return list;
  });

function isMissingTerminal(error: unknown): boolean {
  return error instanceof Error && error.message.includes('没有这个终端会话');
}

  ipcMain.handle('terminal:attach', async (event, sessionId: unknown) => {
    trustedTerminalSender(event);
    const id = TerminalSessionIdSchema.parse(sessionId);
    try {
      return await requestTerminal('attach', { sessionId: id });
    } catch (error) {
      if (!isMissingTerminal(error)) throw error;
      // 会话已经结束：返回一个「缺失」结果，界面显示已结束，不再订阅。
      return {
        sessionId: id,
        cols: 120,
        rows: 30,
        backlog: '',
        cursor: 0,
        dropped: 0,
        exited: true,
        missing: true
      };
    }
  });

  ipcMain.handle('terminal:list', async event => {
    trustedTerminalSender(event);
    const result = (await requestTerminal('list', {})) as { sessions?: unknown };
    return Array.isArray(result?.sessions) ? result.sessions : [];
  });

  // 终端独立窗口的开关状态：界面用它画侧栏按钮的「开/关」。
  ipcMain.handle('terminal:windows', event => {
    trustedUiSender(event);
    return [...terminalWindows.entries()]
      .filter(([, window]) => !window.isDestroyed())
      .map(([sessionId]) => sessionId);
  });

  ipcMain.handle('terminal:window-close', (event, sessionId: unknown) => {
    trustedUiSender(event);
    terminalWindows.get(TerminalSessionIdSchema.parse(sessionId))?.close();
  });

  ipcMain.handle('terminal:detach', async (event, sessionId: unknown) => {
    trustedUiSender(event);
    await openTerminalWindow(TerminalSessionIdSchema.parse(sessionId));
  });

  // 右侧栏的 CLI 按钮：只接受注册表里的 id，命令与环境由主进程构造。
  ipcMain.handle('terminal:open-cli', async (event, cliId: unknown) => {
    trustedUiSender(event);
    const id = TerminalSessionIdSchema.parse(cliId);
    const agent = listCliAgents().find(item => item.id === id);
    if (!agent) throw new Error(`没有这个 CLI Agent：${id}`);
    if (!agent.available) throw new Error(agent.reason ?? `CLI Agent ${agent.label} 当前不可用`);
    return ensureCliTerminal(agent);
  });

  ipcMain.handle('terminal:cli-state', async event => {
    trustedUiSender(event);
    const listed = (await requestTerminal('list', {}).catch(() => ({ sessions: [] }))) as {
      sessions?: Array<{ sessionId?: unknown; exited?: unknown }>;
    };
    const sessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
    return [...cliSessions.entries()].map(([id, sessionId]) => {
      const window = terminalWindows.get(sessionId);
      const session = sessions.find(item => item?.sessionId === sessionId);
      return {
        id,
        sessionId,
        running: Boolean(session && session.exited !== true),
        open: Boolean(window && !window.isDestroyed())
      };
    });
  });

  ipcMain.handle('terminal:reattach', event => {
    trustedTerminalSender(event);
    const window = terminalWindowForSender(event.sender.id);
    if (!window) return;
    const entry = [...terminalWindows.entries()].find(([, candidate]) => candidate === window);
    // 放大窗口关掉后回到主窗口的面板，而不是让终端消失。
    if (entry && win && !win.isDestroyed()) {
      win.webContents.send('terminal:select', entry[0]);
    }
    window.close();
  });

  ipcMain.handle('terminal:set-pane', (event, open: unknown) => {
    trustedUiSender(event);
    pageHiddenForTerminal = open === true;
    layout();
  });

  ipcMain.handle('terminal:write', async (event, raw: unknown) => {
    trustedTerminalSender(event);
    const input = TerminalWriteSchema.parse(raw);
    await requestTerminal('write', input).catch(error => {
      // 往已经结束的终端里打字不是错误，忽略即可；否则每次按键都刷一条堆栈。
      if (!isMissingTerminal(error)) throw error;
    });
  });

  ipcMain.handle('terminal:resize', async (event, raw: unknown) => {
    trustedTerminalSender(event);
    const input = TerminalResizeSchema.parse(raw);
    await requestTerminal('resize', input).catch(error => {
      // 面板关闭/会话结束时 ResizeObserver 仍会触发一次；不是异常。
      if (!isMissingTerminal(error)) throw error;
    });
  });

  ipcMain.handle('terminal:close', async (event, sessionId: unknown) => {
    trustedTerminalSender(event);
    const id = TerminalSessionIdSchema.parse(sessionId);
    await requestTerminal('close', { sessionId: id }).catch(error => {
      if (!isMissingTerminal(error)) throw error;
    });
    // 会话结束后它自己的独立窗口没有内容可看了，一并关掉。
    terminalWindows.get(id)?.close();
    for (const [cliId, session] of cliSessions) {
      if (session === id) cliSessions.delete(cliId);
    }
  });

  // 任务级 Worktree：只按 taskId 操作；路径与分支由主进程记账，界面传不进来。
  ipcMain.handle('worktree:get', async (event, taskId: unknown) => {
    trustedUiSender(event);
    return getTaskWorktree(TaskIdSchema.parse(taskId));
  });

  ipcMain.handle('worktree:open', async (event, taskId: unknown) => {
    trustedUiSender(event);
    const view = await getTaskWorktree(TaskIdSchema.parse(taskId));
    if (!view) throw new Error('这个任务没有独立工作树');
    if (!view.exists) throw new Error('工作树目录已经不存在');
    const error = await shell.openPath(view.dir);
    return { opened: error === '', error: error || undefined };
  });

  ipcMain.handle('worktree:diff', async (event, taskId: unknown) => {
    trustedUiSender(event);
    return taskWorktreeDiff(TaskIdSchema.parse(taskId));
  });

  ipcMain.handle('worktree:copy-path', async (event, taskId: unknown) => {
    trustedUiSender(event);
    const view = await getTaskWorktree(TaskIdSchema.parse(taskId));
    if (!view) throw new Error('这个任务没有独立工作树');
    clipboard.writeText(view.dir);
  });

  /**
   * 工程文件预览。
   *
   * 渲染层只交路径/行号；根目录归属在 readFilePreview 里按任务、会话和
   * 已知工作区解析。显式传入的 workspaceRoot 只作为「用户选了哪个工程」，
   * 不在已知清单里就不会被当成读取范围。
   */
  ipcMain.handle('file-preview:read', async (event, raw: unknown) => {
    trustedUiSender(event);
    const input = FilePreviewInputSchema.parse(raw);
    return readFilePreview(input, {
      getTask: taskId => store.getTask(taskId),
      listTasks: () => store.listTasks(),
      getConversation: conversationId => store.getConversation(conversationId),
      listWorkspaces: () =>
        (workspaceList?.all() ?? []).map(workspace => ({
          workspaceId: workspace.workspaceId,
          name: workspace.name,
          root: workspace.root
        })),
      getWorktree: taskId => getTaskWorktree(taskId)
    });
  });

  ipcMain.handle('file-preview:set-pane', (event, open: unknown) => {
    trustedUiSender(event);
    pageHiddenForFilePreview = open === true;
    layout();
  });

  ipcMain.handle('file-preview:copy-path', (event, raw: unknown) => {
    trustedUiSender(event);
    if (typeof raw !== 'string' || raw.trim().length === 0) throw new Error('没有可复制的路径');
    clipboard.writeText(raw.slice(0, 4000));
    return { ok: true };
  });

  ipcMain.handle('worktree:commit', async (event, raw: unknown) => {
    trustedUiSender(event);
    return commitTaskWorktree(WorktreeCommitSchema.parse(raw));
  });

  ipcMain.handle('worktree:merge', async (event, taskId: unknown) => {
    trustedUiSender(event);
    return mergeTaskWorktree(TaskIdSchema.parse(taskId));
  });

  ipcMain.handle('worktree:remove', async (event, raw: unknown) => {
    trustedUiSender(event);
    await removeTaskWorktree(WorktreeRemoveSchema.parse(raw));
  });

  ipcMain.handle('task:answer', async (event, raw: unknown) => {
    trustedUiSender(event);
    const input = ClarificationAnswerSchema.parse(raw);
    await orchestrator.answerClarification(input);
  });

  ipcMain.handle('task:export-diagnostics', (event, taskId: unknown) => {
    trustedUiSender(event);
    const id = TaskIdSchema.parse(taskId);
    const task = store.getTask(id);
    const plan = task?.currentPlanId ? store.getPlan(task.currentPlanId) : null;
    const events = store.listEvents(id);
    const runEvents = store.listRunEvents(id);
    const activity = events.map(fromAgentEvent).filter((item): item is NonNullable<typeof item> => item !== null);
    const bundle = buildDiagnosticBundle({ taskId: id, task, plan, events, runEvents, activity });
    const dir = path.join(app.getPath('downloads'), 'ThinkFusion Diagnostics');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `task-${id}.json`);
    fs.writeFileSync(file, JSON.stringify(bundle, null, 2), 'utf8');
    return file;
  });

  ipcMain.handle('task:delete', async (event, taskId: unknown) => {
    trustedUiSender(event);
    const id = TaskIdSchema.parse(taskId);
    const cleanup = await orchestrator.deleteTask(id);
    workspaceFolderStore?.removeItem('task', id);
    // The list is built from events, so a delete that is only persisted leaves
    // the row on screen until the window is reloaded.
    // 回收计数跟着走：任务事件已随删除清掉，这条一次性事件是「磁盘上少了什么」
    // 唯一的落点，不报就只能说"删了"。
    sendToRenderer('agent:event', { type: 'task.deleted', taskId: id, at: Date.now(), cleanup });
    return cleanup;
  });

  ipcMain.handle('permission:get', event => {
    trustedUiSender(event);
    return permissionPreset;
  });

  ipcMain.handle('permission:set', (event, preset: unknown) => {
    trustedUiSender(event);
    if (typeof preset !== 'string' || !['read-only', 'workspace-write', 'danger-full-access'].includes(preset)) {
      throw new Error('未知权限预设');
    }
    permissionPreset = preset as PermissionPreset;
    if (permissionPresetFile) savePermissionPreset(permissionPresetFile, permissionPreset);
    return { preset: permissionPreset, approvalPolicy: 'ask' as const };
  });

  ipcMain.handle('app:platform', event => {
    trustedUiSender(event);
    return process.platform;
  });

  ipcMain.handle('app:runtime-info', event => {
    trustedUiSender(event);
    return {
      appVersion: app.getVersion(),
      packaged: app.isPackaged,
      userData: app.getPath('userData'),
      appData: app.getPath('appData'),
      resourcesPath: process.resourcesPath,
      electron: process.versions.electron ?? '',
      chrome: process.versions.chrome ?? '',
      node: process.versions.node ?? '',
      platform: process.platform,
      arch: process.arch
    };
  });

  // --- conversations -------------------------------------------------------
  //
  // The primary path. Note what is absent: no workspace, no permission, no
  // approval. A question does not need any of those, and asking for them is how
  // the old build turned every question into a file operation.

  ipcMain.handle('conversation:submit', async (event, raw: unknown) => {
    trustedUiSender(event);
    if (!raw || typeof raw !== 'object') throw new Error('无效输入');
    const input = raw as {
      text?: unknown;
      workspaceRoot?: unknown;
      permissionPreset?: unknown;
      executionConfig?: unknown;
      workspaceMode?: unknown;
      workspaceId?: unknown;
      taskKindOverride?: unknown;
      attachments?: unknown;
      skillIds?: unknown;
      turnSource?: unknown;
      references?: unknown;
    };
    if (typeof input.text !== 'string' || !input.text.trim()) throw new Error('先写一句你想研究或完成的事情。');
    // 只有网页/混合档才需要页面探活；云端/本地不得把网页当探活对象。
    const normalized = normalizeExecutionConfig(
      input.executionConfig && typeof input.executionConfig === 'object'
        ? input.executionConfig as Record<string, unknown>
        : undefined
    );
    const requestedTurnSource = trustedTurnSource(input.turnSource);
    if (normalized.executionMode === 'web' || normalized.executionMode === 'hybrid' ||
      requestedTurnSource?.kind === 'web') {
      await ensureChannelSnapshot();
    }
    return conversations.start({
      text: input.text,
      workspaceRoot: typeof input.workspaceRoot === 'string' ? input.workspaceRoot : undefined,
      permissionPreset: input.permissionPreset === 'read-only' || input.permissionPreset === 'workspace-write'
        || input.permissionPreset === 'danger-full-access' ? input.permissionPreset : permissionPreset,
      // 原样交给 runner 里的 normalizeExecutionConfig 收敛：IPC 输入不可信，
      // 非法模式一律退回默认 web，local-only 的硬约束也在那里生效。
      executionConfig:
        input.executionConfig && typeof input.executionConfig === 'object'
          ? (input.executionConfig as Record<string, unknown>)
          : undefined,
      workspaceMode: normalizeWorkspaceState({ workspaceMode: input.workspaceMode }).workspaceMode,
      // 只接受真实存在的组：消失的工作区不能悄悄挂到「未分组」之外的别处。
      workspaceId:
        typeof input.workspaceId === 'string' && workspaceList?.get(input.workspaceId)
          ? input.workspaceId
          : undefined,
      taskKindOverride:
        input.taskKindOverride === 'analysis' || input.taskKindOverride === 'execution' || input.taskKindOverride === 'plan'
          ? (input.taskKindOverride as WorkspaceTaskKind)
          : undefined,
      attachments: trustedAttachmentPaths(input.attachments),
      skillIds: Array.isArray(input.skillIds)
        ? input.skillIds.filter((id): id is string => typeof id === 'string' && Boolean(id)).slice(0, 20)
        : undefined,
      turnSource: requestedTurnSource,
      references: trustedReferences(input.references)
    });
  });

  /**
   * Routing, without the side effect.
   *
   * Submitting a `workspace` sentence sends the planning prompt to a live web
   * page, and that page keeps the thread in its history forever. Anything that
   * only wants to know how a sentence would be routed — a preview in the UI, a
   * check script — must be able to ask without writing to someone's account.
   */
  ipcMain.handle('conversation:classify', (event, raw: unknown) => {
    trustedUiSender(event);
    if (typeof raw !== 'string' || !raw.trim()) throw new Error('先写一句想做的事。');
    const intent = classifyIntent(raw);
    return { intent: intent.kind, reason: intent.reason };
  });

  ipcMain.handle('conversation:followup', async (event, raw: unknown) => {
    trustedUiSender(event);
    const input = raw as { conversationId?: unknown; text?: unknown; executionConfig?: unknown; taskKindOverride?: unknown; attachments?: unknown; skillIds?: unknown; turnSource?: unknown; references?: unknown };
    if (typeof input.conversationId !== 'string') throw new Error('缺少对话 id');
    if (typeof input.text !== 'string' || !input.text.trim()) throw new Error('先写一句你想追问的内容。');
    // 追问也要带上当前的研究设置：执行模式存在会话里，只按创建时那份跑的话，
    // 用户后来改成「本地主导」，追问仍然由网页主导——界面上写着本地，实际照旧。
    //
    // 附件多认一处来源：这条会话早先存下的引用。重开应用之后「引用对话中的
    // 文件」仍然能用，靠的就是它。
    const stored = conversations.get(input.conversationId)?.attachments?.map(item => item.path) ?? [];
    return conversations.followup(
      input.conversationId,
      input.text,
      input.executionConfig && typeof input.executionConfig === 'object'
        ? (input.executionConfig as Record<string, unknown>)
        : undefined,
      input.taskKindOverride === 'analysis' || input.taskKindOverride === 'execution' || input.taskKindOverride === 'plan'
        ? (input.taskKindOverride as WorkspaceTaskKind)
        : undefined,
      trustedAttachmentPaths(input.attachments, stored),
      Array.isArray(input.skillIds)
        ? input.skillIds.filter((id): id is string => typeof id === 'string' && Boolean(id)).slice(0, 20)
        : undefined,
      trustedTurnSource(input.turnSource),
      trustedReferences(input.references)
    );
  });

  ipcMain.handle('conversation:reset-source-session', (event, raw: unknown) => {
    trustedUiSender(event);
    const input = raw as { conversationId?: unknown; agentId?: unknown };
    if (typeof input?.conversationId !== 'string') throw new Error('缺少对话 id');
    return conversations.resetSourceSessions(
      input.conversationId,
      typeof input.agentId === 'string' && input.agentId ? input.agentId : undefined
    );
  });

  /**
   * 「＋ · 添加文件」。
   *
   * 只回引用（名字、路径、体积），正文在主进程按发送那一刻的磁盘内容读。
   * 挑多了由 `referenceFiles` 截到上限：一次发六份以上，网页输入框先撑不住。
   */
  ipcMain.handle('attachment:choose', async event => {
    trustedUiSender(event);
    const result = await dialog.showOpenDialog(win!, {
      title: '选择要随这一问一起发出去的文件',
      buttonLabel: '添加',
      properties: ['openFile', 'multiSelections']
    });
    if (result.canceled || result.filePaths.length === 0) return [] as ConversationAttachment[];
    const picked = referenceFiles(result.filePaths);
    // 记下来：随后提交时只认这些路径（见 `trustedAttachmentPaths`）。
    for (const item of picked) pickedAttachments.add(item.path);
    return picked;
  });

  // --- V2.1 workspace -----------------------------------------------------
  //
  // 纯状态读写与纯路由预览。路由预览不写任何东西、不碰网页：输入框要能实时
  // 显示「这句话会被判成什么」，而不产生任何副作用。
  ipcMain.handle('workspace:get', event => {
    trustedUiSender(event);
    return workspaceStore?.get() ?? normalizeWorkspaceState(null);
  });

  ipcMain.handle('workspace:set', (event, raw: unknown) => {
    trustedUiSender(event);
    if (!workspaceStore) throw new Error('工作空间状态还没准备好');
    if (!raw || typeof raw !== 'object') throw new Error('无效的工作空间设置');
    const input = raw as { workspaceMode?: unknown; workspaceRoot?: unknown; activeWorkspaceId?: unknown };
    // 指向不存在的工作区是界面 bug，不是用户输入：宁可报错，也不假装切过去了。
    if (typeof input.activeWorkspaceId === 'string' && input.activeWorkspaceId && !workspaceList?.get(input.activeWorkspaceId)) {
      throw new Error('这个工作区已经不在了。');
    }
    return workspaceStore.set({
      ...(input.workspaceMode === 'engineering' || input.workspaceMode === 'knowledge'
        ? { workspaceMode: input.workspaceMode }
        : {}),
      ...(typeof input.workspaceRoot === 'string' ? { workspaceRoot: input.workspaceRoot.slice(0, 2000) } : {}),
      ...(typeof input.activeWorkspaceId === 'string' ? { activeWorkspaceId: input.activeWorkspaceId.slice(0, 64) } : {})
    });
  });

  // --- 工作区（多项目） ---------------------------------------------------
  //
  // 工作区只决定「会话归哪一组」和「新会话默认项目」，不授权任何目录访问：
  // 真正读写文件仍要走计划审批与 `TaskGrant`。
  ipcMain.handle('workspace:list', event => {
    trustedUiSender(event);
    return workspaceList?.all() ?? ([] as WorkspaceEntry[]);
  });

  ipcMain.handle('workspace:add', (event, raw: unknown) => {
    trustedUiSender(event);
    if (!workspaceList || !workspaceStore) throw new Error('工作区还没准备好');
    const input = (raw ?? {}) as { root?: unknown; name?: unknown };
    if (typeof input.root !== 'string' || !input.root.trim()) throw new Error('先选择一个工作区目录。');
    const result = workspaceList.add({
      root: input.root,
      ...(typeof input.name === 'string' ? { name: input.name } : {})
    });
    // 添加即切过去：用户点「＋」挑完目录，期待下一句话就在这个组里。
    workspaceStore.set({
      activeWorkspaceId: result.workspace.workspaceId,
      workspaceRoot: result.workspace.root
    });
    return { ...result, workspaces: workspaceList.all() };
  });

  ipcMain.handle('workspace:rename', (event, raw: unknown) => {
    trustedUiSender(event);
    if (!workspaceList) throw new Error('工作区还没准备好');
    const input = (raw ?? {}) as { workspaceId?: unknown; name?: unknown };
    if (typeof input.workspaceId !== 'string' || !input.workspaceId) throw new Error('缺少工作区 id');
    if (typeof input.name !== 'string') throw new Error('缺少工作区名字');
    const workspace = workspaceList.rename(input.workspaceId, input.name);
    return { workspace, workspaces: workspaceList.all() };
  });

  ipcMain.handle('workspace:remove', (event, raw: unknown) => {
    trustedUiSender(event);
    if (!workspaceList || !workspaceStore) throw new Error('工作区还没准备好');
    const input = (raw ?? {}) as { workspaceId?: unknown };
    if (typeof input.workspaceId !== 'string' || !input.workspaceId) throw new Error('缺少工作区 id');
    const removed = workspaceList.remove(input.workspaceId);
    const removedFolders = workspaceFolderStore?.removeByWorkspace(removed.workspaceId) ?? 0;
    // 会话不删，只掉出这个分组；历史一条都不能因为删一个目录名而消失。
    const clearedConversations = store?.clearConversationWorkspace(removed.workspaceId) ?? 0;
    const state = workspaceStore.get();
    if (state.activeWorkspaceId === removed.workspaceId) {
      workspaceStore.set({
        activeWorkspaceId: '',
        ...(state.workspaceRoot === removed.root ? { workspaceRoot: '' } : {})
      });
    }
    return { workspaces: workspaceList.all(), removed, clearedConversations, removedFolders };
  });

  ipcMain.handle('workspace:folder:list', event => {
    trustedUiSender(event);
    return workspaceFolderStore?.get() ?? { folders: [], assignments: [] };
  });

  ipcMain.handle('workspace:folder:add', (event, raw: unknown) => {
    trustedUiSender(event);
    if (!workspaceFolderStore) throw new Error('目录清单还没准备好');
    const input = (raw ?? {}) as { workspaceId?: unknown; name?: unknown };
    if (typeof input.workspaceId !== 'string' || !input.workspaceId) throw new Error('缺少工作区 id');
    if (typeof input.name !== 'string') throw new Error('缺少目录名字');
    const folder = workspaceFolderStore.add(input.workspaceId, input.name);
    return { folder, state: workspaceFolderStore.get() };
  });

  ipcMain.handle('workspace:folder:rename', (event, raw: unknown) => {
    trustedUiSender(event);
    if (!workspaceFolderStore) throw new Error('目录清单还没准备好');
    const input = (raw ?? {}) as { folderId?: unknown; name?: unknown };
    if (typeof input.folderId !== 'string' || !input.folderId) throw new Error('缺少目录 id');
    if (typeof input.name !== 'string') throw new Error('缺少目录名字');
    const folder = workspaceFolderStore.rename(input.folderId, input.name);
    return { folder, state: workspaceFolderStore.get() };
  });

  ipcMain.handle('workspace:folder:remove', (event, raw: unknown) => {
    trustedUiSender(event);
    if (!workspaceFolderStore) throw new Error('目录清单还没准备好');
    const input = (raw ?? {}) as { folderId?: unknown };
    if (typeof input.folderId !== 'string' || !input.folderId) throw new Error('缺少目录 id');
    const removed = workspaceFolderStore.remove(input.folderId);
    return { ...removed, state: workspaceFolderStore.get() };
  });

  ipcMain.handle('workspace:folder:assign', (event, raw: unknown) => {
    trustedUiSender(event);
    if (!workspaceFolderStore) throw new Error('目录清单还没准备好');
    const input = (raw ?? {}) as { kind?: unknown; itemId?: unknown; folderId?: unknown };
    if (input.kind !== 'conversation' && input.kind !== 'task') throw new Error('未知的归类对象');
    if (typeof input.itemId !== 'string' || !input.itemId) throw new Error('缺少要归类的会话或任务');
    if (input.folderId !== null && typeof input.folderId !== 'string') throw new Error('缺少目录 id');
    const kind = input.kind;
    const itemId = input.itemId;
    const folderId = input.folderId;
    if (typeof folderId === 'string' && !folderId.trim()) throw new Error('缺少目录 id');
    const conversation = kind === 'conversation' ? store?.getConversation(itemId) ?? null : null;
    const task = kind === 'task'
      ? store?.getTask(itemId) ?? null
      : conversation?.taskId
        ? store?.getTask(conversation.taskId) ?? null
        : null;
    const linkedConversation = kind === 'task' && task?.conversationId
      ? store?.getConversation(task.conversationId) ?? null
      : null;
    if (kind === 'conversation' && !conversation) throw new Error('这条会话已经不在了。');
    if (kind === 'task' && !task) throw new Error('这条任务已经不在了。');

    const workspaceIdForRoot = (root?: string): string => {
      if (!root) return '';
      return workspaceList?.all().find(item => sameWorkspaceRoot(item.root, root))?.workspaceId ?? '';
    };
    const workspaceIdForConversation = (item: typeof conversation): string => {
      if (!item) return '';
      if (item.workspaceId && workspaceList?.get(item.workspaceId)) return item.workspaceId;
      return workspaceIdForRoot(item.workspaceRoot);
    };
    const itemWorkspaceId = kind === 'conversation'
      ? workspaceIdForConversation(conversation)
      : workspaceIdForConversation(linkedConversation) || workspaceIdForRoot(task?.workspaceRoot);

    if (folderId !== null) {
      const folder = workspaceFolderStore.get().folders.find(item => item.folderId === folderId);
      if (!folder) throw new Error('这个目录已经不在了。');
      if (!itemWorkspaceId) throw new Error('这条记录还没有工作区，不能归入目录。');
      if (folder.workspaceId !== itemWorkspaceId) throw new Error('这个目录属于另一个工作区。');
      workspaceFolderStore.assign(kind, itemId, folderId);
      if (kind === 'conversation' && task) workspaceFolderStore.assign('task', task.taskId, folderId);
      if (kind === 'task' && linkedConversation) {
        workspaceFolderStore.assign('conversation', linkedConversation.conversationId, folderId);
      }
    } else {
      workspaceFolderStore.unassign(kind, itemId);
      if (kind === 'conversation' && task) workspaceFolderStore.unassign('task', task.taskId);
      if (kind === 'task' && linkedConversation) {
        workspaceFolderStore.unassign('conversation', linkedConversation.conversationId);
      }
    }
    return { state: workspaceFolderStore.get() };
  });

  ipcMain.handle('conversation:route', (event, raw: unknown) => {
    trustedUiSender(event);
    if (!raw || typeof raw !== 'object') throw new Error('无效输入');
    const input = raw as {
      text?: unknown; workspaceMode?: unknown; hasProject?: unknown; override?: unknown; attachmentCount?: unknown;
    };
    return routeTask({
      text: typeof input.text === 'string' ? input.text : '',
      workspaceMode: normalizeWorkspaceState({ workspaceMode: input.workspaceMode }).workspaceMode,
      hasProject: input.hasProject === true,
      attachmentCount: typeof input.attachmentCount === 'number' && Number.isFinite(input.attachmentCount)
        ? Math.max(0, Math.floor(input.attachmentCount))
        : 0,
      override:
        input.override === 'analysis' || input.override === 'execution' || input.override === 'plan'
          ? (input.override as WorkspaceTaskKind)
          : undefined
    });
  });

  ipcMain.handle('conversation:config', (event, raw: unknown) => {
    trustedUiSender(event);
    const input = raw as { conversationId?: unknown; executionConfig?: unknown };
    if (typeof input.conversationId !== 'string') throw new Error('缺少对话 id');
    if (!input.executionConfig || typeof input.executionConfig !== 'object') {
      throw new Error('缺少研究设置');
    }
    return conversations.updateExecutionConfig(
      input.conversationId,
      input.executionConfig as Record<string, unknown>
    );
  });

  ipcMain.handle('conversation:list', event => {
    trustedUiSender(event);
    return conversations.list();
  });

  ipcMain.handle('conversation:get', (event, id: unknown) => {
    trustedUiSender(event);
    if (typeof id !== 'string') throw new Error('缺少对话 id');
    return conversations.get(id);
  });

  ipcMain.handle('conversation:messages', (event, id: unknown) => {
    trustedUiSender(event);
    if (typeof id !== 'string') throw new Error('缺少对话 id');
    return conversations.messages(id);
  });

  ipcMain.handle('conversation:run-events', (event, id: unknown) => {
    trustedUiSender(event);
    if (typeof id !== 'string') throw new Error('缺少对话 id');
    return store.listRunEvents(id);
  });

  /**
   * 轨迹与统计的原始记录。
   *
   * `totals` 从整份文件算，不受 entries 分页影响；旧会话没有轨迹文件时退回
   * 消息级时间线，并明确标 source='messages'——界面不能把只有 at 的旧记录
   * 当成完整统计。
   */
  ipcMain.handle('conversation:trace', (event, raw: unknown) => {
    trustedUiSender(event);
    const input = (raw ?? {}) as { conversationId?: unknown; beforeSeq?: unknown; limit?: unknown };
    if (typeof input.conversationId !== 'string') throw new Error('缺少对话 id');
    const conversationId = input.conversationId;
    const limit = Math.min(Math.max(Number(input.limit) || 500, 1), 2000);
    const all = traceStore.readAll(conversationId);
    if (all.length > 0) {
      const page = traceStore.read(conversationId, {
        ...(typeof input.beforeSeq === 'number' && Number.isFinite(input.beforeSeq)
          ? { beforeSeq: input.beforeSeq }
          : {}),
        limit
      });
      return {
        ...page,
        source: 'trace' as const,
        totals: aggregateTotals(foldTrace(all))
      };
    }
    const fallback = traceFromMessages(
      store.getConversation(conversationId),
      store.listMessages(conversationId)
    );
    return {
      entries: fallback.entries.slice(-limit),
      hasMore: fallback.entries.length > limit,
      source: 'messages' as const,
      totals: aggregateTotals(foldTrace(fallback.entries))
    };
  });

  ipcMain.handle('conversation:cancel', (event, id: unknown) => {
    trustedUiSender(event);
    if (typeof id !== 'string') throw new Error('缺少对话 id');
    conversations.cancel(id);
  });

  ipcMain.handle('conversation:delete', async (event, id: unknown) => {
    trustedUiSender(event);
    if (typeof id !== 'string') throw new Error('缺少对话 id');
    const linkedTaskId = store?.getConversation(id)?.taskId;
    // The row disappears first and the pages are cleaned after: a site that
    // will not give up its copy must not make the delete look like it did
    // nothing. What could not be cleaned comes back in `failed`, so the caller
    // can say which thread is still there.
    const outcome = await conversations.delete(id);
    workspaceFolderStore?.removeItem('conversation', id);
    if (linkedTaskId) workspaceFolderStore?.removeItem('task', linkedTaskId);
    // Deletion is silent otherwise: the store loses the row while every open
    // list keeps showing it, which looks like the delete button did nothing.
    emitConversation({ type: 'conversation.deleted', at: Date.now(), conversationId: id });
    return outcome;
  });

  /**
   * 会话导出走内置插件 `document.export`。内容全部来自主进程自己存的会话与
   * 消息，所以导出的字和界面上看到的一致；插件停用时注册表会明确报错。
   */
  ipcMain.handle('document:export', async (event, raw: unknown) => {
    trustedUiSender(event);
    const input = raw as ExportConversationInput | undefined;
    if (!input || typeof input.conversationId !== 'string') throw new Error('缺少对话 id');
    return mainCapabilities.execute('document.export', input, capabilityContext);
  });

  /** 设置页「内置插件」看到的是同一份清单，不是界面自己抄的一串名字。 */
  ipcMain.handle('capabilities:list', event => {
    trustedUiSender(event);
    return describeCapabilities(disabledCapabilities(), [
      ...mainCapabilities.ids(),
      ...RUNTIME_CAPABILITY_IDS
    ]);
  });

  /** 开关落盘，并同步给主进程注册表；Runtime 在下次执行时收到。 */
  ipcMain.handle('capabilities:set', (event, raw: unknown) => {
    trustedUiSender(event);
    const input = raw as { id?: unknown; enabled?: unknown } | null;
    if (!input || typeof input.id !== 'string' || typeof input.enabled !== 'boolean') {
      throw new Error('开关参数无效');
    }
    if (!capabilityStore) throw new Error('插件开关还没初始化');
    const disabled = capabilityStore.setEnabled(input.id, input.enabled);
    setDisabledCapabilities(disabled);
    return describeCapabilities(disabledCapabilities(), [
      ...mainCapabilities.ids(),
      ...RUNTIME_CAPABILITY_IDS
    ]);
  });

  /**
   * 设置页「专家与技能」看到的是磁盘上真实读到的两份文件，不是界面抄的名单。
   * 用户替换了 md、或者把文件写坏了，这里立刻能看到来源与原因。
   */
  ipcMain.handle('expertise:list', event => {
    trustedUiSender(event);
    const { state, disabled } = currentExpertise();
    return describeExpertise(state, disabled);
  });

  ipcMain.handle('expertise:set', (event, raw: unknown) => {
    trustedUiSender(event);
    const input = raw as { id?: unknown; enabled?: unknown } | null;
    if (!input || typeof input.id !== 'string' || typeof input.enabled !== 'boolean') {
      throw new Error('开关参数无效');
    }
    if (!expertiseStore) throw new Error('专家与技能开关还没初始化');
    expertiseStore.setEnabled(input.id, input.enabled);
    const { state, disabled } = currentExpertise();
    return describeExpertise(state, disabled);
  });

  ipcMain.handle('channel:statuses', async event => {
    trustedUiSender(event);
    // 回答源有三类（网页 / 模型 / CLI），界面要能一处拿到全部：通道条、
    // 转录里的名字、失败原因都靠这份列表。模型源不在注册表里，所以这里
    // 只并 CLI；模型的下发走各自的运行事件。
    return [...(await registry.statuses()), ...(await cliAnswerHealth())];
  });
  ipcMain.handle('deepseek:status', async event => {
    trustedUiSender(event);
    return planningAdapter().getStatus();
  });

  ipcMain.handle('deepseek:diagnose', async (event, sourceId: unknown) => {
    trustedUiSender(event);
    const source = diagnosedSource(sourceId);
    const report = await adapterFor(source?.id ?? 'deepseek').diagnose();
    // The page is a native view, so its position is only knowable here. When
    // the two panes disagree, this is the number that settles it.
    return {
      ...report,
      sourceId: source?.id,
      view: source ? (views.get(source.id)?.getBounds() ?? null) : null,
      dragging: draggingPage
    } satisfies DeepSeekDiagnostics;
  });


  /**
   * 研究设置的跨会话默认值。
   *
   * 和某一条会话上的 `executionConfig` 是两份：会话那份跟着线程走；这份是
   * 「新对话 / 重启之后还用什么」。云端参与默认空数组，主导人默认不点名——
   * 用户勾了、点了才写进盘。
   */
  ipcMain.handle('app:execution-defaults', event => {
    trustedUiSender(event);
    return executionDefaults?.get() ?? { ...DEFAULT_EXECUTION_CONFIG };
  });

  ipcMain.handle('app:set-execution-defaults', (event, raw: unknown) => {
    trustedUiSender(event);
    if (!executionDefaults) throw new Error('设置还没有准备好');
    if (!raw || typeof raw !== 'object') throw new Error('无效输入');
    const profileDiagnostic = collaborationProfileDiagnostic(
      (raw as { collaborationProfile?: unknown }).collaborationProfile
    );
    if (profileDiagnostic) throw new Error(profileDiagnostic);
    return executionDefaults.set(raw as Partial<ConversationExecutionConfig>);
  });

  /** 设置页 / 新建对话用的选项。绝不包含 API Key 明文或密文。 */
  ipcMain.handle('app:execution-options', async event => {
    trustedUiSender(event);
    return {
      modes: ['web', 'local', 'cloud', 'hybrid'] as const,
      webChannels: registry.list().map(agent => ({ id: agent.id, label: agent.label })),
      localModels,
      // 每个「服务 + 模型」是一个成员：同名模型在不同服务上是两件事，
      // 用裸模型名当 id 会勾一个等于勾两家。
      cloudMembers: cloudCatalog.flatMap(item =>
        item.models.map(model => ({
          id: `${item.id}:${model}`,
          label: `${item.label} · ${model}`,
          hasKey: apiKeys?.has(item.id) ?? false
        }))
      ),
      cloudProviders: cloudCatalog.map(item => ({
        id: item.id,
        label: item.label,
        baseUrl: item.baseUrl,
        models: item.models,
        // 未勾选的候选也要给界面：没有它，「选择模型」只能列已选的那几条，
        // 用户想加回来一个模型都没有入口。
        catalog: cloudCandidates(item.id),
        note: item.note,
        hasKey: apiKeys?.has(item.id) ?? false,
        // 清单是不是从网关 `/models` 拿回来的。界面靠它决定「打开设置时还要
        // 不要顺手再问一次」，而不是每次都发一遍请求。
        modelsDiscovered: cloudConfigs?.get(item.id)?.modelsFromGateway === true,
        // 「能不能整个删掉」：内置三条不行（它们是默认锚点），目录项与自定义都可以。
        custom: !CLOUD_PRESETS.some(preset => preset.id === item.id)
      })),
      providerCatalog: PROVIDER_CATALOG.map(entry => ({
        id: entry.id,
        label: entry.label,
        baseUrl: entry.baseUrl,
        models: [...entry.models],
        note: entry.note,
        custom: entry.custom
      })),
      providers: providerRegistry.list().map(provider => ({
        id: provider.id,
        label: provider.label,
        type: provider.type,
        hasKey: apiKeys?.has(provider.id) ?? false
      })),
      debateCandidates: await debateCandidates()
    };
  });

  ipcMain.handle('app:set-api-key', async (event, raw: unknown) => {
    trustedUiSender(event);
    if (!apiKeys) throw new Error('设置还没有准备好');
    if (!raw || typeof raw !== 'object') throw new Error('无效输入');
    const input = raw as { id?: unknown; key?: unknown };
    if (typeof input.id !== 'string' || !input.id.trim() || typeof input.key !== 'string') {
      throw new Error('无效输入');
    }
    const key = input.key.trim();
    apiKeys.set(input.id, key);
    /**
     * Key 存下之后顺手问一次 `/models`，把这家真实有哪些模型拿回来。
     *
     * 这是「模型名不该由界面自己填」的落点：配好凭据就该看到网关的清单，
     * 而不是我们预设的六条。拿不到不算保存失败——Key 已经写进密文库了，
     * 只是让界面如实说一句，并保留原清单，不拿预设名字冒充网关答案。
     */
    let models: string[] | undefined;
    let selected: string[] | undefined;
    let modelNote: string | undefined;
    const service = cloudCatalog.find(item => item.id === input.id);
    if (service) {
      try {
        models = await discoverModelsFrom(service.baseUrl, key);
        if (models.length > 0) selected = recordDiscoveredModels(service.id, models);
      } catch (error) {
        modelNote = error instanceof Error ? error.message : String(error);
      }
    }
    rebuildProviders();
    const resolved = cloudCatalog.find(item => item.id === input.id);
    return {
      id: input.id,
      configured: true,
      models: selected ?? resolved?.models ?? models ?? [],
      catalog: models ?? (input.id ? cloudCandidates(input.id) : []),
      ...(modelNote ? { modelNote } : {})
    };
  });

  /**
   * 改云端服务的 baseUrl / 模型列表。Key 不在这里——它只走 set-api-key，
   * 两件事分开，读配置不需要解密。
   */
  ipcMain.handle('app:set-cloud-config', (event, raw: unknown) => {
    trustedUiSender(event);
    if (!cloudConfigs) throw new Error('设置还没有准备好');
    if (!raw || typeof raw !== 'object') throw new Error('无效输入');
    const input = raw as { id?: unknown; baseUrl?: unknown; models?: unknown };
    if (typeof input.id !== 'string' || (!presetOf(input.id) && !isUserProvider(input.id))) throw new Error('未知的云端服务');
    const patch: { baseUrl?: string; models?: string[]; modelsFromGateway?: boolean } = {};
    if (input.baseUrl !== undefined) {
      if (typeof input.baseUrl !== 'string' || !/^https?:\/\//.test(input.baseUrl.trim())) {
        throw new Error('baseUrl 必须是 http(s) 地址');
      }
      patch.baseUrl = input.baseUrl.trim();
    }
    if (input.models !== undefined) {
      const models = normalizeModels(input.models);
      if (models.length === 0) throw new Error('至少保留一个模型');
      patch.models = models;
      // 手写进来的清单不是网关给的，界面不能标成「来自网关 /models」。
      patch.modelsFromGateway = false;
    }
    cloudConfigs.set(input.id, patch);
    rebuildProviders();
    const resolved = cloudCatalog.find(item => item.id === input.id);
    return resolved
      ? {
          id: resolved.id,
          label: resolved.label,
          baseUrl: resolved.baseUrl,
          models: resolved.models,
          catalog: cloudCandidates(resolved.id),
          note: resolved.note,
          hasKey: apiKeys?.has(resolved.id) ?? false,
          modelsDiscovered: cloudConfigs.get(resolved.id)?.modelsFromGateway === true,
          custom: !CLOUD_PRESETS.some(preset => preset.id === resolved.id)
        }
      : { id: input.id, label: input.id, baseUrl: patch.baseUrl ?? '', models: patch.models ?? [], hasKey: false };
  });

  /**
   * 「选择模型」：从完整候选里勾出这一问要用的子集。
   *
   * 与 `app:set-cloud-config` 分开，是因为来源不同：那条路是手写清单，这条
   * 路勾的就是网关报过的模型。混成一条会把「来自网关 /models」标成手写，
   * 下次启动又会把用户的勾选覆盖成整张清单。
   */
  ipcMain.handle('app:set-cloud-models', (event, raw: unknown) => {
    trustedUiSender(event);
    if (!cloudConfigs) throw new Error('设置还没有准备好');
    if (!raw || typeof raw !== 'object') throw new Error('无效输入');
    const input = raw as { id?: unknown; models?: unknown };
    if (typeof input.id !== 'string' || (!presetOf(input.id) && !isUserProvider(input.id) && !catalogEntryOf(input.id))) {
      throw new Error('未知的云端服务');
    }
    const models = normalizeModels(input.models);
    if (models.length === 0) throw new Error('至少保留一个模型');
    const candidates = new Set(cloudCandidates(input.id));
    const unknown = models.filter(model => !candidates.has(model));
    if (unknown.length > 0) throw new Error(`候选里没有这些模型：${unknown.join('、')}`);
    cloudConfigs.set(input.id, { models, modelsPicked: true });
    rebuildProviders();
    // 池子缩了，默认研究设置里挂着的旧成员也要裁掉——否则下次新对话仍按旧勾选提问。
    if (executionDefaults) {
      const defaults = executionDefaults.get();
      const pruned = pruneCloudParticipantsForProvider(
        defaults.selectedCloudModels,
        defaults.leadAgentId,
        input.id,
        models
      );
      if (pruned.changed) {
        const next = normalizeExecutionConfig({
          ...defaults,
          ...(pruned.selectedCloudModels ? { selectedCloudModels: pruned.selectedCloudModels } : {}),
          ...(pruned.clearLead ? { leadAgentId: undefined } : {})
        });
        if (pruned.clearLead) delete next.leadAgentId;
        executionDefaults.set(next);
      }
    }
    const resolved = cloudCatalog.find(item => item.id === input.id);
    if (!resolved) throw new Error('未知的云端服务');
    return {
      id: resolved.id,
      label: resolved.label,
      baseUrl: resolved.baseUrl,
      models: resolved.models,
      catalog: cloudCandidates(resolved.id),
      note: resolved.note,
      hasKey: apiKeys?.has(resolved.id) ?? false,
      modelsDiscovered: cloudConfigs.get(resolved.id)?.modelsFromGateway === true,
      custom: !CLOUD_PRESETS.some(preset => preset.id === resolved.id)
    };
  });

  ipcMain.handle('app:remove-api-key', (event, id: unknown) => {
    trustedUiSender(event);
    if (!apiKeys || typeof id !== 'string') throw new Error('无效输入');
    apiKeys.remove(id);
    rebuildProviders();
    return { id, configured: false };
  });

  /**
   * 添加一个云端服务（从目录挑一家，或自定义 OpenAI 兼容端点）。
   *
   * 与「导入配置」的区别：Key 与端点分两个文件存（Key 进密文库，端点进
   * 明文配置），这一条只是把两件事按顺序做一次，任何一步失败都不留下
   * 半个服务——所以先在内存里校验完，再落盘。
   */
  ipcMain.handle('app:cloud-add', async (event, raw: unknown) => {
    trustedUiSender(event);
    if (!cloudConfigs || !apiKeys || !raw || typeof raw !== 'object') throw new Error('设置还没有准备好');
    const input = raw as {
      catalogId?: unknown;
      label?: unknown;
      baseUrl?: unknown;
      models?: unknown;
      key?: unknown;
    };
    const entry = typeof input.catalogId === 'string' ? catalogEntryOf(input.catalogId) : undefined;
    if (!entry) throw new Error('未知的云端服务');

    const baseUrl = (typeof input.baseUrl === 'string' ? input.baseUrl.trim().replace(/\/+$/, '') : '') || entry.baseUrl;
    if (!/^https?:\/\//.test(baseUrl)) throw new Error('端点必须是 http(s) 地址，例如 https://api.example.com/v1');

    const key = typeof input.key === 'string' ? input.key.trim() : '';
    const models = normalizeModels(input.models);
    let finalModels = models.length > 0 ? models : [...entry.models];
    // 界面带来的清单要么是它刚向网关要到的，要么是目录默认值。前者标成
    // 「来自网关」，后者不能冒充。
    let modelsFromGateway = models.length > 0;
    // 没带清单就向网关要一次。要不到也不拦添加——服务下一条 Key 保存或下次
    // 启动还会再问，清单空着只是暂时没成员。
    if (finalModels.length === 0 && key) {
      try {
        finalModels = await discoverModelsFrom(baseUrl, key);
        modelsFromGateway = finalModels.length > 0;
      } catch {
        finalModels = [];
      }
    }

    const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim() : entry.label;
    const taken = new Set(cloudCatalog.map(item => item.id));
    const id = entry.custom ? userProviderId(label, taken) : entry.id;
    if (!entry.custom && taken.has(id)) throw new Error(`${entry.label} 已经在列表里，直接填 Key 就行`);

    const record = { baseUrl, models: finalModels, catalog: finalModels, modelsFromGateway };
    if (entry.custom) cloudConfigs.set(id, { ...record, label });
    else cloudConfigs.set(id, record);
    if (key) apiKeys.set(id, key);
    rebuildProviders();
    const resolved = cloudCatalog.find(item => item.id === id);
    return resolved
      ? {
          id: resolved.id,
          label: resolved.label,
          baseUrl: resolved.baseUrl,
          models: resolved.models,
          catalog: cloudCandidates(resolved.id),
          note: resolved.note,
          hasKey: apiKeys.has(resolved.id),
          modelsDiscovered: cloudConfigs.get(resolved.id)?.modelsFromGateway === true,
          custom: !CLOUD_PRESETS.some(preset => preset.id === resolved.id)
        }
      : { id, label, baseUrl, models: finalModels, catalog: finalModels, hasKey: apiKeys.has(id), custom: true };
  });

  /** 删掉用户加的服务（目录项或自定义）。内置三条只能清 Key——删掉就没有「恢复默认」的锚点了。 */
  ipcMain.handle('app:cloud-remove', (event, id: unknown) => {
    trustedUiSender(event);
    if (!cloudConfigs || !apiKeys || typeof id !== 'string') throw new Error('无效输入');
    if (CLOUD_PRESETS.some(preset => preset.id === id)) throw new Error('内置服务不能删除，只能清空 Key');
    if (!isUserProvider(id) && !catalogEntryOf(id)) throw new Error('未知的云端服务');
    cloudConfigs.remove(id);
    apiKeys.remove(id);
    rebuildProviders();
    return { id, removed: true };
  });

  /**
   * 从 `/models` 读真实模型清单。
   *
   * 各家返回结构不统一，这里只认 OpenAI 的 `{ data: [{ id }] }`——认不出就
   * 明确报错，而不是返回空数组让界面以为「这家没有模型」。Key 优先用输入框
   * 里还没保存的那个，其次用已存的。
   */
  ipcMain.handle('app:cloud-discover', async (event, raw: unknown) => {
    trustedUiSender(event);
    if (!raw || typeof raw !== 'object') throw new Error('无效输入');
    const input = raw as { baseUrl?: unknown; key?: unknown; id?: unknown };
    const baseUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim().replace(/\/+$/, '') : '';
    if (!/^https?:\/\//.test(baseUrl)) throw new Error('先填端点，再获取模型');
    const key =
      (typeof input.key === 'string' && input.key.trim()) ||
      (typeof input.id === 'string' && apiKeys?.get(input.id)) ||
      '';
    if (!key) throw new Error('先填 API Key，再获取模型');
    const models = await discoverModelsFrom(baseUrl, key);
    // 带服务 id 来的调用（设置里点「重新获取」）就是要把清单记下来：只回给界面
    // 不落盘，下次打开又得再问一遍，界面也会一直停在「还没从网关读到」。
    // 记的时候只更新 `catalog`，不覆盖用户挑过的 `models`——「重新获取」是
    // 刷新候选，不是替用户重新勾一遍。
    let selected: string[] | undefined;
    if (typeof input.id === 'string' && models.length > 0) {
      selected = recordDiscoveredModels(input.id, models);
      rebuildProviders();
    }
    return { models, ...(selected ? { selected } : {}) };
  });

  ipcMain.handle('app:provider-health', async event => {
    trustedUiSender(event);
    return providerRegistry.health();
  });

  /** Phase F：最近一轮每个子任务的独立执行记录。 */
  ipcMain.handle('app:collaboration', event => {
    trustedUiSender(event);
    return collaborationRecords;
  });

  ipcMain.handle('debate:start', async (event, raw: unknown) => {
    trustedUiSender(event);
    if (!debates || !raw || typeof raw !== 'object') throw new Error('辩论还没有准备好');
    const input = raw as {
      question?: unknown;
      config?: unknown;
      conversationId?: unknown;
      workspaceMode?: unknown;
      workspaceId?: unknown;
      workspaceRoot?: unknown;
    };
    if (typeof input.question !== 'string' || !input.question.trim()) throw new Error('先写一句要辩论的问题');
    const question = input.question.trim();
    const rawConfig = (input.config ?? {}) as Record<string, unknown>;
    const requestedId = typeof input.conversationId === 'string' ? input.conversationId : undefined;
    let conversation = requestedId ? store.getConversation(requestedId) : null;
    // 正在回答的会话不接辩论：两条流同时往一个会话里写，界面上分不清哪句是
    // 哪一轮，结束后还会互相覆盖状态。
    if (conversation && ['thinking', 'collecting', 'comparing', 'synthesizing'].includes(conversation.status)) {
      throw new Error('这条会话还在回答，等它结束后再发起辩论');
    }
    // 同一会话里同时跑两场辩论：两条时间线会往同一份轨迹里交叉写，界面上
    // 也分不清哪个发言属于哪一场。前一场结束（或停止）后再开。
    if (conversation && debates.list().some(item => item.conversationId === conversation!.conversationId && item.status === 'running')) {
      throw new Error('这条会话里还有一场辩论在跑，等它结束后再发起');
    }
    const selected = Array.isArray(rawConfig.participants) && rawConfig.participants.length > 0
      ? rawConfig.participants.filter((id): id is string => typeof id === 'string')
      : undefined;
    const plan = planLead({
      mode: normalizeLeadMode(rawConfig.leadMode),
      strategy: normalizeDebateConfig(rawConfig).strategy,
      // 本地模型可以参辩：本地/离网主导靠它给基准观点，网页/混合模式靠它做
      // 交叉质疑。它只是不算会话「来源」，在辩论里是合法的发言成员。三种
      // 主导方式都不依赖云端 API，云端只是可选成员。
      candidates: await debateCandidates(),
      selected,
      leadAgentId: typeof rawConfig.leadAgentId === 'string' ? rawConfig.leadAgentId : undefined
    });
    // 网页成员要提问就得先给页面一个干净的会话：否则会追进用户正在看的
    // 那条对话里，测试题混进历史，事后也无法按 threadUrl 精确删除。
    for (const agentId of plan.webOnly) {
      try { await registry.newConversation(agentId); } catch { /* 页面没准备好时由 ask 如实报错 */ }
    }
    // 直接辩论也走回答界面：没有会话就新开一条，有会话就作为新的一轮追加。
    const at = Date.now();
    if (!conversation) {
      // 会话按空间分组：工程空间里起的辩论也要挂回那条工作区，否则侧栏
      // 按空间过滤时它直接消失，用户只能靠「当前会话」这一个入口再看到。
      const workspaceMode = input.workspaceMode === 'engineering' ? 'engineering' as const : undefined;
      const workspaceId = workspaceMode && typeof input.workspaceId === 'string' && workspaceList?.get(input.workspaceId)
        ? input.workspaceId
        : undefined;
      const workspaceRoot = workspaceMode && typeof input.workspaceRoot === 'string'
        ? input.workspaceRoot
        : undefined;
      conversation = {
        conversationId: randomUUID(),
        title: question.slice(0, 42),
        intent: 'answer',
        intentReason: '直接辩论：跳过第一轮回答与汇总，只跑交锋与裁决',
        debateOnly: true,
        status: 'answered',
        channels: [],
        createdAt: at,
        updatedAt: at,
        executionConfig: executionDefaults?.get() ?? { ...DEFAULT_EXECUTION_CONFIG },
        ...(workspaceMode
          ? {
              workspaceMode,
              ...(workspaceRoot ? { workspaceRoot } : {}),
              ...(workspaceId ? { workspaceId } : {})
            }
          : {})
      };
      store.upsertConversation(conversation);
      emitConversation({ type: 'conversation.created', at, conversation });
    }
    const userMessage: ConversationMessage = {
      messageId: randomUUID(),
      conversationId: conversation.conversationId,
      role: 'user',
      text: question,
      at
    };
    store.appendMessage(userMessage);
    emitConversation({ type: 'message.added', at, message: userMessage });
    // 工程辩论只冻结会话自己绑定的工程目录；不拿全局默认目录兜底，
    // 否则历史辩论会随着今天切换工作区指向另一份代码。
    const engineering = conversation.workspaceMode === 'engineering' || input.workspaceMode === 'engineering';
    const selectedWorkspaceRoot = typeof input.workspaceId === 'string'
      ? workspaceList?.get(input.workspaceId)?.root
      : undefined;
    const repositoryRoot = engineering
      ? conversation.workspaceRoot
        || (typeof input.workspaceRoot === 'string' ? input.workspaceRoot : '')
        || selectedWorkspaceRoot
      : undefined;
    const repository = repositoryRoot
      ? {
          rootDir: repositoryRoot,
          source: conversation.workspaceRoot ? 'conversation' as const : 'workspace' as const
        }
      : undefined;
    const memoryWorkspaceId = conversation.workspaceId
      ?? (typeof input.workspaceId === 'string' && workspaceList?.get(input.workspaceId)
        ? input.workspaceId
        : undefined);
    const memoryProof = proofOfMemoryIdentity(resolveMemoryIdentity({
      workspaceId: memoryWorkspaceId,
      projectRoot: repositoryRoot,
      workspaces: workspaceList?.all() ?? []
    }));
    const state = debates.start(question, rawConfig, conversation.conversationId, plan, 'manual', repository, {
      conversationId: conversation.conversationId,
      ...(memoryProof.workspaceId ? { workspaceId: memoryProof.workspaceId } : {}),
      ...(memoryProof.projectId ? { projectId: memoryProof.projectId } : {}),
      injectionPoint: 'debate'
    });
    watchDebateInConversation(state.debateId, conversation.conversationId);
    return state;
  });

  ipcMain.handle('debate:get', (event, id: unknown) => {
    trustedUiSender(event);
    if (!debates || typeof id !== 'string') throw new Error('无效输入');
    return debates.get(id);
  });

  ipcMain.handle('debate:list', event => {
    trustedUiSender(event);
    // 「历史辩论」只列用户自己发起的。会话里自动发起的和工程计划评审的
    // 已经在各自会话 / 计划里显示过；混进这份清单会被误读成用户问过这些题。
    return (debates?.list() ?? []).filter(item => debateOriginOf(item) === 'manual');
  });

  /**
   * 相似的历史辩论（Phase 5）。只读：界面拿它提示「这个问题以前辩过」，
   * 要不要复用由人决定。自动跳过会把「旧结论」当成「新结论」。
   */
  ipcMain.handle('debate:related', (event, raw: unknown) => {
    trustedUiSender(event);
    if (!debates || !raw || typeof raw !== 'object') return [];
    const input = raw as { question?: unknown; exclude?: unknown };
    if (typeof input.question !== 'string' || !input.question.trim()) return [];
    // 只拿用户自己发起过的辩论做「以前辩过」的提示：会话内自动辩论的题
    // 往往是上一轮问题的衍生，计划评审更是内部材料，拿来提示只会误导。
    return relatedDebates(
      debates.list().filter(item => debateOriginOf(item) === 'manual'),
      input.question,
      {
        exclude: typeof input.exclude === 'string' ? input.exclude : undefined
      }
    );
  });

  ipcMain.handle('debate:stop', (event, id: unknown) => {
    trustedUiSender(event);
    if (!debates || typeof id !== 'string') throw new Error('无效输入');
    return debates.stop(id);
  });

  ipcMain.handle('debate:resume', (event, id: unknown) => {
    trustedUiSender(event);
    if (!debates || typeof id !== 'string') throw new Error('无效输入');
    return debates.resume(id);
  });

  /**
   * 清理某场辩论在网页侧留下的会话。辩论是独立子系统，不往 Conversation
   * 登记，所以不能用 deleteConversation；地址存在每条发言的 threadUrl 上。
   * 没有地址的成员会如实列在 noAddress 里，不假装已经删掉。
   */
  ipcMain.handle('debate:cleanup-web', async (event, debateId: unknown) => {
    trustedUiSender(event);
    if (!debates || typeof debateId !== 'string') throw new Error('无效输入');
    const state = debates.get(debateId);
    if (!state) throw new Error('找不到这场辩论');
    const webIds = state.plan.webOnly;
    const addresses = new Map<string, string>();
    for (const round of state.rounds) {
      for (const message of round.messages) {
        if (message.threadUrl && webIds.includes(message.agentId)) {
          addresses.set(message.agentId, message.threadUrl);
        }
      }
    }
    const cleaned: string[] = [];
    const reset: string[] = [];
    const failed: Array<{ agentId: string; detail: string }> = [];
    for (const agentId of webIds) {
      const threadUrl = addresses.get(agentId);
      if (threadUrl) {
        try {
          const result = await registry.deleteConversation(agentId, threadUrl);
          if (result.ok) cleaned.push(agentId);
          else failed.push({ agentId, detail: result.detail ?? '网页侧删除失败' });
        } catch (error) {
          failed.push({ agentId, detail: error instanceof Error ? error.message : String(error) });
        }
      }
      try {
        const moved = await registry.newConversation(agentId);
        if (moved.ok) reset.push(agentId);
      } catch { /* 页面暂时不可用，下一轮 reset 会再试 */ }
    }
    return {
      cleaned, reset, failed,
      noAddress: webIds.filter(id => !addresses.has(id))
    };
  });

  /** 删除一场辩论的本地记录。正在跑的不让删，避免后台 run 又写回来。 */
  ipcMain.handle('debate:remove', (event, debateId: unknown) => {
    trustedUiSender(event);
    if (!debates || typeof debateId !== 'string') throw new Error('无效输入');
    const state = debates.get(debateId);
    if (state?.status === 'running') throw new Error('先停止这场辩论再删除');
    debates.remove(debateId);
    return { id: debateId, removed: true };
  });

  ipcMain.handle('judge:adjudicate', async (event, debateId: unknown) => {
    trustedUiSender(event);
    const debateStore = debates;
    const verdictStore = verdicts;
    if (!debateStore || !verdictStore) throw new Error('裁决还没有准备好');

    // 裁决模型每次现选，不在启动时定死：用户可能刚配好 Key、刚改完模型名。
    // 选谁、失败了换谁、换完怎么重算独立性，全在公共裁决核里；这里只提供
    // 「有哪些候选」和「怎么问一个成员」。
    const askAgent = (agentId: string, task: Parameters<ProviderBackedSubAgent['ask']>[0]) => {
      const extra = extraAgents.find(agent => agent.id === agentId);
      return extra ? extra.ask(task) : registry.ask(agentId, task);
    };
    return handleJudgeAdjudicate(debateId, {
      getDebate: id => debateStore.get(id),
      saveVerdict: verdict => verdictStore.save(verdict),
      candidates: async () => (await debateCandidates()).map(item => ({
        id: item.id,
        label: item.label,
        type: item.type,
        available: item.available,
        modelId: item.id.includes(':') ? item.id.split(':').pop()! : item.id,
        providerId: item.type === 'cloud' && item.id.includes(':') ? item.id.split(':')[0] : undefined
      })),
      ask: askAgent,
      onVerdict: (conversationId, verdict) => verdictByConversation.set(conversationId, verdict),
      saveDebate: state => debates?.save(state)
    });
  });

  ipcMain.handle('judge:get', (event, debateId: unknown) => {
    trustedUiSender(event);
    if (!verdicts || typeof debateId !== 'string') throw new Error('无效输入');
    return verdicts.get(debateId);
  });

  /** 预算统计：多云端 Provider 的用量合并；一个都没配时返回 null。 */
  ipcMain.handle('app:usage', event => {
    trustedUiSender(event);
    return mergedUsage();
  });

  ipcMain.handle('app:sources', event => {
    trustedUiSender(event);
    return sourcesState();
  });

  ipcMain.handle('app:set-source', (event, id: unknown) => {
    trustedUiSender(event);
    if (typeof id !== 'string' || !sourceById(sources, id)) throw new Error('未知来源');
    activateSource(id);
    return sourcesState();
  });

  // 设置 · 模型. One source, one edit: the URL, whether it is on, or both.
  ipcMain.handle('sources:save', (event, raw: unknown) => {
    trustedUiSender(event);
    return saveSource(raw);
  });

  // 联网搜索的凭据。三个通道都在主进程校验：渲染进程只能提议，不能直接写盘。
  ipcMain.handle('search:get', (event) => {
    trustedUiSender(event);
    return viewSearchSettings();
  });

  ipcMain.handle('search:save', (event, raw: unknown) => {
    trustedUiSender(event);
    return saveSearchSettings(sanitizeSearchPatch(raw));
  });

  ipcMain.handle('search:test', (event, raw: unknown) => {
    trustedUiSender(event);
    return runSearchTest(sanitizeSearchPatch(raw));
  });

  // 外观偏好：主进程校验/持久化，渲染层只提交补丁。
  ipcMain.handle('appearance:get', event => {
    trustedUiSender(event);
    return appearance;
  });

  ipcMain.handle('appearance:set', (event, raw: unknown) => {
    trustedUiSender(event);
    return saveAppearance(raw);
  });

  ipcMain.handle('appearance:reset', event => {
    trustedUiSender(event);
    return resetAppearance();
  });

  // 独立终端窗口只有 tfTerminal 桥，不能调主窗口的设置接口。
  ipcMain.handle('terminal:appearance', event => {
    trustedTerminalSender(event);
    return appearance;
  });

  ipcMain.handle('sources:add', (event, raw: unknown) => {
    trustedUiSender(event);
    return addSource(raw);
  });

  ipcMain.handle('sources:remove', (event, raw: unknown) => {
    trustedUiSender(event);
    return removeSource(raw);
  });

  ipcMain.handle('sources:set-open-on-launch', (event, raw: unknown) => {
    trustedUiSender(event);
    return setSourcesOpenOnLaunch(raw);
  });

  // 「刷新」. Not routed through `sources:save`: nothing is being saved, and a
  // reload that looks like an edit would make the settings panel think the URL
  // changed.
  ipcMain.handle('page:reload', (event, raw: unknown) => {
    trustedUiSender(event);
    return reloadPage(raw);
  });

  ipcMain.handle('app:identity', event => {
    trustedUiSender(event);
    return identity();
  });

  // An empty string is not a rejected name: it is 「恢复默认」, and the panel says
  // so next to the button. The reply is the identity after normalization, so the
  // renderer shows what was actually stored rather than what was typed.
  ipcMain.handle('app:set-name', (event, raw: unknown) => {
    trustedUiSender(event);
    if (!profileStore) throw new Error('设置还没有准备好');
    if (raw === '') profileStore.reset();
    else profileStore.setDisplayName(raw);
    return identity();
  });

  // ---------------------------------------------------------------- page pane
  ipcMain.handle('page:state', event => {
    trustedUiSender(event);
    return pageState();
  });

  // 「放大」. Pulls the page into its own window; the reply is the new state so
  // the button can flip without waiting for the event.
  ipcMain.handle('page:detach', (event, raw: unknown) => {
    trustedUiSender(event);
    const id = typeof raw === 'string' && sourceById(sources, raw) ? raw : activeSourceId;
    return detachSource(id);
  });

  // 「吸附回去」, and also what happens when the detached window is closed.
  ipcMain.handle('page:reattach', event => {
    trustedUiSender(event);
    return reattachSource();
  });

  // 「收起」/「展开」. The page keeps running while folded — this only stops
  // painting it and gives the width back to the app column.
  ipcMain.handle('page:set-collapsed', (event, raw: unknown) => {
    trustedUiSender(event);
    return setCollapsed(raw === true);
  });

  // 「更新样式」. Deliberately explicit: it runs three scripts in the page and
  // writes to disk, so it must never fire as a side effect of a poll.
  ipcMain.handle('page:learn-selectors', async (event, raw: unknown) => {
    trustedUiSender(event);
    const id = typeof raw === 'string' && sourceById(sources, raw) ? raw : activeSourceId;
    return learnSelectorsFor(id);
  });

  /**
   * 「保存网页对话」的勾选列表。只读：不写盘、不弹对话框。
   *
   * 内容是页面当场显示的助手回答；界面拿它画多选列表，保存时只回传下标，
   * 正文仍然由 `page:save-document` 重新读一次页面。
   */
  ipcMain.handle('embedding:status', event => {
    trustedUiSender(event);
    return embeddingService?.status() ?? { ollama: { available: false, models: [] }, openai: { configured: false, detail: 'embedding 未初始化' } };
  });

  ipcMain.handle('embedding:embed', async (event, raw: unknown) => {
    trustedUiSender(event);
    if (!embeddingService) throw new Error('embedding 未初始化');
    if (!raw || typeof raw !== 'object') throw new Error('无效输入');
    return embeddingService.embed(raw as never);
  });

  ipcMain.handle('code-index:status', async (event, root: unknown) => {
    trustedUiSender(event);
    if (typeof root !== 'string' || !root.trim()) throw new Error('代码索引需要工作区路径');
    if (!codeIndexService) throw new Error('代码索引未初始化');
    return codeIndexService.summary(root);
  });

  ipcMain.handle('code-index:build', async (event, root: unknown) => {
    trustedUiSender(event);
    if (typeof root !== 'string' || !root.trim()) throw new Error('代码索引需要工作区路径');
    if (!codeIndexService) throw new Error('代码索引未初始化');
    const result = await codeIndexService.index(root);
    const summary = await codeIndexService.summary(root);
    return {
      ...summary,
      complete: result.complete,
      truncated: result.truncated,
      warnings: result.warnings
    };
  });

  ipcMain.handle('code-intelligence:get', (event) => {
    trustedUiSender(event);
    return {
      ...codeIntelligenceConfig,
      passwordConfigured: apiKeys?.has('code-intelligence') ?? false
    };
  });

  ipcMain.handle('code-intelligence:set', (event, raw: unknown) => {
    trustedUiSender(event);
    if (!raw || typeof raw !== 'object') throw new Error('无效输入');
    if (!codeIntelligenceConfigStore) throw new Error('工程智能配置未初始化');
    const patch = raw as CodeIntelligencePatch;
    if (patch.password !== undefined) {
      if (patch.password === '') apiKeys?.remove('code-intelligence');
      else apiKeys?.set('code-intelligence', patch.password);
    }
    codeIntelligenceConfig = codeIntelligenceConfigStore.save(patch, codeIntelligenceConfig);
    codeIntelligenceConfig.passwordConfigured = apiKeys?.has('code-intelligence') ?? false;
    codeIndexService?.setExternal(buildCodeIntelligenceExternal(codeIntelligenceConfig));
    managedNeo4j = buildManagedNeo4j(codeIntelligenceConfig);
    if (managedNeo4j && codeIntelligenceConfig.autoStart) {
      void managedNeo4j.start().catch(() => undefined);
    }
    return codeIntelligenceConfig;
  });

  ipcMain.handle('code-intelligence:managed', async (event, raw: unknown) => {
    trustedUiSender(event);
    const action = (raw as { action?: unknown } | null)?.action;
    if (action !== 'start' && action !== 'stop' && action !== 'restart' && action !== 'version') {
      throw new Error('Managed 只接受 start / stop / restart / version');
    }
    managedNeo4j = managedNeo4j ?? buildManagedNeo4j(codeIntelligenceConfig);
    if (!managedNeo4j) throw new Error('Managed 未配置：先在设置里填写 Neo4j 安装目录和 HTTP 地址');
    if (action === 'version') {
      return { action, version: await managedNeo4j.version(), status: await managedNeo4j.status() };
    }
    const result = action === 'start'
      ? await managedNeo4j.start()
      : action === 'stop'
        ? await managedNeo4j.stop()
        : await managedNeo4j.restart();
    return {
      action,
      status: await managedNeo4j.status(),
      version: await managedNeo4j.version(),
      ...(result.code === 0 ? {} : { detail: result.stderr.trim() || result.stdout.trim() || `退出码 ${String(result.code)}` })
    };
  });

  ipcMain.handle('code-intelligence:test', async (event): Promise<CodeIntelligenceStatus> => {
    trustedUiSender(event);
    const url = process.env.THINKFUSION_NEO4J_HTTP ?? (codeIntelligenceConfig.mode === 'external' ? codeIntelligenceConfig.neo4jUrl : '');
    if (!url) {
      return {
        configured: false,
        mode: codeIntelligenceConfig.mode,
        cgc: 'disabled',
        graphiti: 'disabled',
        detail: '本地回退模式：没有配置外部 Neo4j 地址',
        lastCheckedAt: Date.now()
      };
    }
    const client = new Neo4jHttpClient({
      baseUrl: url,
      user: process.env.THINKFUSION_NEO4J_USER ?? codeIntelligenceConfig.neo4jUser,
      password: process.env.THINKFUSION_NEO4J_PASSWORD ?? apiKeys?.get('code-intelligence') ?? ''
    });
    try {
      await client.query('RETURN 1 AS ok');
    } catch (error) {
      return {
        configured: true,
        mode: codeIntelligenceConfig.mode,
        cgc: 'error',
        graphiti: 'error',
        detail: error instanceof Error ? error.message : String(error),
        lastCheckedAt: Date.now()
      };
    }
    let cgc: CodeIntelligenceStatus['cgc'] = codeIntelligenceConfig.cgcEnabled ? 'error' : 'disabled';
    let graphiti: CodeIntelligenceStatus['graphiti'] = codeIntelligenceConfig.graphitiEnabled ? 'error' : 'disabled';
    const details: string[] = [];
    if (codeIntelligenceConfig.cgcEnabled) {
      try {
        await client.query('MATCH (r:Repository) RETURN count(r) AS n');
        cgc = 'ready';
      } catch (error) {
        details.push(`CGC: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (codeIntelligenceConfig.graphitiEnabled) {
      try {
        await client.query('MATCH (e:Episodic) RETURN count(e) AS n');
        graphiti = 'ready';
      } catch (error) {
        details.push(`Graphiti: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return {
      configured: true,
      mode: codeIntelligenceConfig.mode,
      cgc,
      graphiti,
      ...(details.length > 0 ? { detail: details.join('；') } : {}),
      lastCheckedAt: Date.now(),
      ...(managedNeo4j ? { managed: await managedNeo4j.status(), version: (await managedNeo4j.version()) ?? undefined } : {})
    };
  });

  ipcMain.handle('code-index:delete-project', async (event, raw: unknown) => {
    trustedUiSender(event);
    if (!raw || typeof raw !== 'object') throw new Error('无效输入');
    const input = raw as { root?: unknown; external?: unknown };
    if (typeof input.root !== 'string' || !input.root.trim()) throw new Error('需要工作区路径');
    if (!codeIndexService) throw new Error('代码索引未初始化');
    return codeIndexService.deleteProject(input.root, { external: input.external === true });
  });

  ipcMain.handle('code-index:memories', async (event, root: unknown) => {
    trustedUiSender(event);
    if (typeof root !== 'string' || !root.trim()) throw new Error('代码索引需要工作区路径');
    if (!codeIndexService) throw new Error('代码索引未初始化');
    return codeIndexService.memories(root);
  });

  ipcMain.handle('code-index:link', async (event, raw: unknown) => {
    trustedUiSender(event);
    if (!raw || typeof raw !== 'object') throw new Error('无效输入');
    const input = raw as {
      root?: unknown;
      filePath?: unknown;
      line?: unknown;
      memoryEntityId?: unknown;
      linkType?: unknown;
    };
    if (typeof input.root !== 'string' || !input.root.trim()) throw new Error('需要工作区路径');
    if (typeof input.filePath !== 'string' || !input.filePath.trim()) throw new Error('需要代码路径');
    const line = Number(input.line);
    if (!Number.isInteger(line) || line < 1) throw new Error('需要有效行号');
    if (typeof input.memoryEntityId !== 'string' || !input.memoryEntityId) throw new Error('需要记忆 id');
    if (!codeIndexService) throw new Error('代码索引未初始化');
    return codeIndexService.linkMemory(input.root, {
      filePath: input.filePath,
      line,
      memoryEntityId: input.memoryEntityId,
      ...(typeof input.linkType === 'string' ? { linkType: input.linkType } : {})
    });
  });

  ipcMain.handle('code-index:vectors', async (event, root: unknown) => {
    trustedUiSender(event);
    if (typeof root !== 'string' || !root.trim()) throw new Error('代码索引需要工作区路径');
    if (!codeIndexService) throw new Error('代码索引未初始化');
    return codeIndexService.buildVectors(root);
  });

  ipcMain.handle('code-index:remember', async (event, raw: unknown) => {
    trustedUiSender(event);
    if (!raw || typeof raw !== 'object') throw new Error('无效输入');
    const input = raw as {
      root?: unknown;
      kind?: unknown;
      title?: unknown;
      content?: unknown;
      source?: unknown;
      sourceRef?: unknown;
      status?: unknown;
      confidence?: unknown;
    };
    if (typeof input.root !== 'string' || !input.root.trim()) throw new Error('需要工作区路径');
    if (typeof input.title !== 'string' || !input.title.trim()) throw new Error('记忆需要标题');
    if (typeof input.content !== 'string' || !input.content.trim()) throw new Error('记忆需要内容');
    if (typeof input.source !== 'string' || !input.source.trim()) throw new Error('记忆需要来源');
    if (!['fact', 'decision', 'constraint', 'issue', 'solution', 'debate'].includes(String(input.kind))) {
      throw new Error('记忆类型不合法');
    }
    if (!codeIndexService) throw new Error('代码索引未初始化');
    const status = input.status === 'confirmed' ? 'confirmed' : 'candidate';
    return codeIndexService.remember(input.root, {
      kind: input.kind as 'fact' | 'decision' | 'constraint' | 'issue' | 'solution' | 'debate',
      title: input.title.trim(),
      content: input.content.trim(),
      source: input.source.trim(),
      ...(typeof input.sourceRef === 'string' ? { sourceRef: input.sourceRef } : {}),
      status,
      ...(typeof input.confidence === 'number' ? { confidence: input.confidence } : {})
    });
  });

  ipcMain.handle('code-index:watch', (event, root: unknown) => {
    trustedUiSender(event);
    if (typeof root !== 'string' || !root.trim()) throw new Error('代码索引需要工作区路径');
    if (!codeIndexService) throw new Error('代码索引未初始化');
    return { watching: codeIndexService.watch(root) };
  });

  ipcMain.handle('code-index:unwatch', (event, root: unknown) => {
    trustedUiSender(event);
    if (typeof root !== 'string' || !root.trim()) return;
    codeIndexService?.unwatch(root);
  });

  ipcMain.handle('code-index:search', async (event, raw: unknown) => {
    trustedUiSender(event);
    if (!raw || typeof raw !== 'object') throw new Error('无效输入');
    const input = raw as {
      root?: unknown;
      query?: unknown;
      mode?: unknown;
      limit?: unknown;
      context?: unknown;
    };
    if (typeof input.root !== 'string' || !input.root.trim()) throw new Error('代码索引需要工作区路径');
    if (typeof input.query !== 'string' || !input.query.trim()) throw new Error('检索需要 query');
    if (!codeIndexService) throw new Error('代码索引未初始化');
    const mode = input.mode === 'CODE' || input.mode === 'MEMORY' || input.mode === 'HYBRID' ? input.mode : undefined;
    const limit = typeof input.limit === 'number' ? input.limit : undefined;
    const status = await codeIndexService.summary(input.root);
    if (status.generation === null) await codeIndexService.index(input.root);
    const result = await codeIndexService.retrieve(input.root, input.query.trim(), {
      ...(mode ? { mode } : {}),
      ...(limit ? { limit } : {})
    });
    if (input.context === true) {
      const context = await codeIndexService.context(input.root, input.query.trim(), 6000);
      return {
        ...result,
        context: context.text,
        contextMeta: { used: context.used, omitted: context.omitted, stale: context.stale }
      };
    }
    return result;
  });

  ipcMain.handle('snapshot:revert', (event, taskId: unknown) => {
    trustedUiSender(event);
    if (typeof taskId !== 'string') throw new Error('无效输入');
    return snapshotStore?.revert(taskId) ?? { taskId, restored: [], removed: [], failed: [] };
  });

  ipcMain.handle('page:extract', async (event, raw: unknown) => {
    trustedUiSender(event);
    const input = (raw && typeof raw === 'object' ? raw : {}) as { sourceId?: unknown };
    const sourceId = typeof input.sourceId === 'string' ? input.sourceId : undefined;
    const content = await capabilityContext.readPage?.(sourceId);
    if (!content) throw new Error('读取网页内容的能力没有准备好');
    const preview: PageExtractPreview = {
      ...previewPageDocument(content),
      ...(sourceId ? { sourceId } : {})
    };
    return preview;
  });

  /**
   * 「保存文档」走内置插件 `page.save-document`：页面探针由宿主注入，插件
   * 只管把读到的内容落盘。内容不经过模型，也不改写；页面没打开、还在加载、
   * 停在登录页都在探针里明确报错，不写空文件。
   */
  ipcMain.handle('page:save-document', async (event, raw: unknown) => {
    trustedUiSender(event);
    const input = (raw && typeof raw === 'object' ? raw : {}) as SavePageDocumentInput;
    return mainCapabilities.execute('page.save-document', input, capabilityContext);
  });

  /**
   * The selection UI is added above the live page inside its existing window.
   * Do not create or raise another BrowserWindow: that would add a second frame.
   */
  ipcMain.handle('page:request-save-from-detached', async (event, raw: unknown) => {
    if (!detached || event.sender.id !== detached.window.webContents.id) {
      throw new Error('IPC sender rejected');
    }
    if (raw !== 'md' && raw !== 'docx') throw new Error('无效的保存格式');
    await openDetachedSaveOverlay(detached.window, detached.sourceId, raw);
  });

  ipcMain.handle('page:detached-save-preview', async event => {
    const request = detachedSaveOverlay;
    if (!request || event.sender.id !== request.view.webContents.id || !detached || detached.sourceId !== request.sourceId) {
      throw new Error('IPC sender rejected');
    }
    const content = await capabilityContext.readPage?.(request.sourceId);
    if (!content) throw new Error('读取网页内容的能力没有准备好');
    return {
      preview: {
        ...previewPageDocument(content),
        sourceId: request.sourceId
      } satisfies PageExtractPreview,
      format: request.format
    };
  });

  ipcMain.handle('page:detached-save-document', async (event, raw: unknown) => {
    const request = detachedSaveOverlay;
    if (!request || event.sender.id !== request.view.webContents.id || !detached || detached.sourceId !== request.sourceId) {
      throw new Error('IPC sender rejected');
    }
    const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const mode = value.mode === 'per-item' ? 'per-item' : 'merge';
    const documents = Array.isArray(value.documents)
      ? value.documents.filter((item): item is number => Number.isInteger(item) && Number(item) >= 0)
      : [];
    const input: SavePageDocumentInput = {
      sourceId: request.sourceId,
      format: request.format,
      mode,
      documents,
      includeTranscript: mode === 'merge' && value.includeTranscript === true
    };
    return mainCapabilities.execute('page.save-document', input, capabilityContext);
  });

  ipcMain.on('page:detached-save-close', event => {
    if (!detachedSaveOverlay || event.sender.id !== detachedSaveOverlay.view.webContents.id) return;
    closeDetachedSaveOverlay();
  });

  ipcMain.handle('page:focus-detached', (event, rawSourceId: unknown) => {
    trustedUiSender(event);
    if (typeof rawSourceId !== 'string') throw new Error('无效的页面来源');
    if (!detached || detached.sourceId !== rawSourceId || detached.window.isDestroyed()) return false;
    detached.window.show();
    detached.window.focus();
    return true;
  });

  // `吸附回去` is not a close: return the same WebContentsView to the main
  // pane. The close button / Cmd+W still intentionally closes the page.
  ipcMain.on('page:reattach-from-detached', event => {
    if (!detached || event.sender.id !== detached.window.webContents.id) return;
    reattachSource();
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });

  // The page views are native, so this is the only honest answer to "is the
  // rail covered?". It exists because that failure is silent: the buttons just
  // stop responding, and nothing throws.
  ipcMain.handle('app:view-bounds', event => {
    trustedUiSender(event);
    const out: ViewBoundsMap = {};
    for (const [id, view] of views) out[id] = view.getBounds();
    return out;
  });

  ipcMain.handle('app:layout', event => {
    trustedUiSender(event);
    return layoutInfo();
  });

  // Dragging the divider. The renderer only proposes a width; the clamp lives
  // here so a stale or hostile value cannot produce an unusable layout.
  ipcMain.handle('app:set-split', (event, value: unknown) => {
    trustedUiSender(event);
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('无效的分栏宽度');
    const [width] = win!.getContentSize();
    preferredSplit = computeSplit(width, value);
    layout();
    // 拖完就记：分栏是「我看页面要多大」的判断，重启回到 42% 等于每次都重做一遍。
    saveWindowStateSoon();
    return layoutInfo();
  });

  // Told when a drag starts and ends so the page view can step out of the way.
  ipcMain.handle('app:drag-page', (event, active: unknown) => {
    trustedUiSender(event);
    const next = active === true;
    if (next === draggingPage) return;
    draggingPage = next;
    layout();
  });

  ipcMain.handle('ax:snapshot', async event => {
    trustedUiSender(event);
    if (process.platform !== 'darwin') throw new Error('当前构建版本只实现 macOS Accessibility 读取');
    const available = await accessibility.isAvailable();
    if (!available) throw new Error('Accessibility 权限未授予或原生辅助程序不存在');
    const application = await accessibility.getFrontmostApplication();
    const tree = await accessibility.getElementTree(4);
    return { available, application, tree };
  });

  ipcMain.handle('agent:choose-directory', async event => {
    trustedUiSender(event);
    const result = await dialog.showOpenDialog(win!, {
      title: '选择本次任务的工作区',
      properties: ['openDirectory', 'createDirectory']
    });
    return result.canceled ? null : result.filePaths[0];
  });
}

/**
 * What the app calls itself.
 *
 * In development this runs out of `node_modules/electron/dist/Electron.app`, and
 * macOS takes the Dock label from that bundle's Info.plist — no line of code can
 * change it. `scripts/rename-dev-bundle.mjs` handles that half; what this line
 * does is everything Electron derives from `app.getName()`: the menu bar, the
 * crash reporter's product name, the user-agent, and — which is why the line
 * below it exists — the data folder.
 *
 * The packaged build already gets this from `build.productName` in package.json.
 */
app.setName('ThinkFusion');

/**
 * Pin the data folder, because `userData` is derived from the app name.
 *
 * Without this, renaming the app would move the folder to `…/ThinkFusion` and
 * every saved channel, every edited URL and the chosen display name would look
 * deleted on the next launch — the exact failure the persistence work was
 * about. The folder keeps the name it has always had: renaming it is a data
 * migration, and a migration that can only be tested on other people's machines
 * is not worth the tidier path.
 *
 * 必须早于 requestSingleInstanceLock：锁文件放在 userData 里。放在锁之后，
 * 设了 THINKFUSION_USER_DATA 的隔离实例仍会用默认目录的锁，看到用户在跑就
 * 直接退出——真机 CDP 验收因此连不上（devtools 端口一闪就没了）。
 */
app.setPath(
  'userData',
  // 测试/验收实例必须能隔离数据目录：两个实例共用一个 userData 会互相覆盖
  // agent-store.json，真机上就出现过用户任务与 121 条事件凭空消失。设了
  // THINKFUSION_USER_DATA（绝对路径）就只写那个目录，正式运行不受影响。
  (() => {
    const override = process.env.THINKFUSION_USER_DATA;
    return override && path.isAbsolute(override)
      ? override
      : path.join(app.getPath('appData'), 'thinkfusion-ai');
  })()
);

// 单实例锁：两个实例共用同一 userData 会互相覆盖 agent-store.json，
// 表现为任务/诊断记录凭空消失。第二个实例只负责把已有窗口唤到前台。
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    // HMR / 手动关窗后，`win` 可能还指向一个已经销毁的窗口；直接调
    // isMinimized/show 会抛 "Object has been destroyed"，弹主进程崩溃框。
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
  });
}

function buildManagedNeo4j(config: CodeIntelligenceConfig): ManagedNeo4j | null {
  if (!config.managed || !config.neo4jHome || !config.neo4jUrl) return null;
  return new ManagedNeo4j({
    home: config.neo4jHome,
    url: process.env.THINKFUSION_NEO4J_HTTP ?? config.neo4jUrl,
    user: process.env.THINKFUSION_NEO4J_USER ?? config.neo4jUser,
    password: process.env.THINKFUSION_NEO4J_PASSWORD ?? apiKeys?.get('code-intelligence') ?? ''
  });
}

function buildCodeIntelligenceExternal(config: CodeIntelligenceConfig): { cgc: CgcAdapter; graphiti: GraphitiAdapter } | undefined {
  const envUrl = process.env.THINKFUSION_NEO4J_HTTP;
  const url = envUrl ?? (config.mode === 'external' ? config.neo4jUrl : '');
  if (!url) return undefined;
  const client = new Neo4jHttpClient({
    baseUrl: url,
    user: process.env.THINKFUSION_NEO4J_USER ?? config.neo4jUser,
    password: process.env.THINKFUSION_NEO4J_PASSWORD ?? apiKeys?.get('code-intelligence') ?? ''
  });
  return { cgc: new CgcAdapter(client), graphiti: new GraphitiAdapter(client) };
}

app.whenReady().then(async () => {
  // 外观要在第一扇窗创建前读出来：背景色、标题栏和首帧缩放都从这里取。
  appearanceStore = new AppearanceStore(path.join(app.getPath('userData'), 'appearance.json'));
  appearance = appearanceStore.read();
  applyAppearanceNative();
  nativeTheme.on('updated', () => {
    if (appearance.colorScheme === 'system') broadcastAppearance();
  });
  store = new AgentStore(path.join(app.getPath('userData'), 'agent-store.json'));
  skillStore = new SkillStore({ rootDir: path.join(app.getPath('userData'), 'skills') });
  memoryEnhancerConnections = new McpMemoryEnhancerConnectionRegistry();
  mcpClientManager = new McpClientManager({
    rootDir: path.join(app.getPath('userData'), 'mcp'),
    connectionRegistry: memoryEnhancerConnections
  });
  mcpClientManager.ensureServer(OPENIDEA_MCP_PRESET);
  if (mcpClientManager.getServer(OPENIDEA_MCP_ID)?.enabled) {
    void mcpClientManager.connect(OPENIDEA_MCP_ID).catch(() => undefined);
  }
  pluginStore = new PluginStore({
    rootDir: path.join(app.getPath('userData'), 'plugins'),
    appVersion: app.getVersion(),
    skills: skillStore,
    connectionExists: id => Boolean(mcpClientManager.getServer(id))
  });
  // 生命周期钩子：用户的 hooks.json（与 Codex / Claude 同形，可直接放 rtk 钩子）。
  // 网关深层通过 runtime 读取，不把 store 一路透传。
  hooksStore = new HooksStore(path.join(app.getPath('userData'), 'hooks.json'));
  setHooksRuntime({
    runHook: input => runHooks(hooksStore.load().config, input),
    list: () => hooksStore.list(),
    reload: () => hooksStore.reload(),
    save: raw => hooksStore.save(raw)
  });
  // ---- 全局记忆：独立库 + 单例 + IPC ----
  memoryService = new MemoryService({
    file: path.join(app.getPath('userData'), 'memory.sqlite'),
    legacyFile: path.join(app.getPath('userData'), 'code-index.sqlite'),
    sourceMessages: conversationId => store.listMessages(conversationId)
  });
  setMemoryService(memoryService);
  memoryEnhancerHost = new MemoryEnhancerHost({
    file: path.join(app.getPath('userData'), 'memory-enhancers.json'),
    plugins: () => pluginStore.list(),
    server: id => mcpClientManager.getServer(id),
    registry: memoryEnhancerConnections,
    caller: {
      callTool: (serverId, tool, args, scope, lease) =>
        mcpClientManager.callTool(serverId, tool, args, scope, lease),
      disconnect: (serverId, lease) => mcpClientManager.disconnect(serverId, lease)
    },
    audit: event => memoryService?.recordEnhancerAudit(event)
  });
  await memoryEnhancerHost.reconcile();
  {
    const memory = memoryService;
    const asRecord = (raw: unknown, what: string): Record<string, unknown> => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`无效输入：${what}`);
      return raw as Record<string, unknown>;
    };
    const asText = (value: unknown, what: string): string => {
      if (typeof value !== 'string' || !value.trim()) throw new Error(`需要${what}`);
      return value;
    };

    ipcMain.handle('memory:status', event => {
      trustedUiSender(event);
      return memory.status();
    });
    ipcMain.handle('memory:enhancers:list', event => {
      trustedUiSender(event);
      return memoryEnhancerHost.statuses();
    });
    ipcMain.handle('memory:enhancers:save-config', async (event, pluginIdRaw: unknown, configRaw: unknown) => {
      trustedUiSender(event);
      const pluginId = asText(pluginIdRaw, '增强器插件 id');
      memoryEnhancerHost.saveConfigEntry(pluginId, asRecord(configRaw, '增强器配置'));
      await memoryEnhancerHost.reconcile();
      return memoryEnhancerHost.statuses();
    });
    ipcMain.handle('memory:settings:get', event => {
      trustedUiSender(event);
      return memory.getSettings();
    });
    ipcMain.handle('memory:settings:set', (event, raw: unknown) => {
      trustedUiSender(event);
      return memory.updateSettings(asRecord(raw, 'settings'));
    });
    ipcMain.handle('memory:candidates:list', (event, status: unknown) => {
      trustedUiSender(event);
      const filter = status === 'all' || status === 'approved' || status === 'rejected' ? status : 'pending';
      return memory.listCandidates(filter as CandidateStatusFilter);
    });
    ipcMain.handle('memory:records:list', (event, raw: unknown) => {
      trustedUiSender(event);
      const input = raw ? asRecord(raw, 'records query') : {};
      return memory.listRecords(input as ListRecordsQuery);
    });
    ipcMain.handle('memory:records:get', (event, id: unknown) => {
      trustedUiSender(event);
      return memory.getRecord(asText(id, '记忆 id'));
    });
    ipcMain.handle('memory:records:remember', (event, raw: unknown) => {
      trustedUiSender(event);
      const input = asRecord(raw, 'memory');
      const kind = asText(input.kind, '记忆类型');
      const scope = asText(input.scope, '记忆范围');
      const record = memory.remember({
        kind: kind as RememberInput['kind'],
        scope: scope as RememberInput['scope'],
        ...(typeof input.scopeId === 'string' ? { scopeId: input.scopeId } : {}),
        title: asText(input.title, '标题'),
        content: asText(input.content, '内容'),
        ...(typeof input.status === 'string' ? { status: input.status as RememberInput['status'] } : { status: 'active' }),
        ...(typeof input.confidence === 'number' ? { confidence: input.confidence } : {})
      });
      // 关闭记忆 / 库降级时 service 返回 null。必须报错：真机验收时 IPC 直接
      // 返回 null，界面以为「保存成功」，实际什么都没写。
      if (!record) throw new Error('记忆未开启或记忆库不可用：去「设置 · 全局记忆」检查');
      return record;
    });
    ipcMain.handle('memory:records:patch', (event, id: unknown, patch: unknown) => {
      trustedUiSender(event);
      return memory.patchRecord(asText(id, '记忆 id'), asRecord(patch, 'patch') as RecordPatch);
    });
    ipcMain.handle('memory:records:delete', (event, id: unknown) => {
      trustedUiSender(event);
      return memory.deleteRecord(asText(id, '记忆 id'));
    });
    ipcMain.handle('memory:conflicts', event => {
      trustedUiSender(event);
      return memory.detectConflicts();
    });
    ipcMain.handle('memory:governance:refute', (event, id: unknown) => {
      trustedUiSender(event);
      return memory.refute(asText(id, '记忆 id'));
    });
    ipcMain.handle('memory:governance:expire', (event, id: unknown) => {
      trustedUiSender(event);
      return memory.expire(asText(id, '记忆 id'));
    });
    ipcMain.handle('memory:governance:archive', (event, id: unknown) => {
      trustedUiSender(event);
      return memory.archive(asText(id, '记忆 id'));
    });
    ipcMain.handle('memory:governance:supersede', (event, oldId: unknown, raw: unknown) => {
      trustedUiSender(event);
      const input = asRecord(raw, 'memory');
      return memory.supersede(asText(oldId, '被替代的记忆 id'), {
        kind: asText(input.kind, '记忆类型') as RememberInput['kind'],
        scope: asText(input.scope, '记忆范围') as RememberInput['scope'],
        title: asText(input.title, '标题'),
        content: asText(input.content, '内容'),
        status: 'active'
      });
    });
    ipcMain.handle('memory:usage:get', (event, requestId: unknown) => {
      trustedUiSender(event);
      return memory.getUsage(asText(requestId, 'requestId'));
    });
    ipcMain.handle('memory:usage:list', (event, raw: unknown) => {
      trustedUiSender(event);
      return memory.listUsage(memoryUsageQueryFromUnknown(raw));
    });
    ipcMain.handle('memory:audit', (event, limit: unknown) => {
      trustedUiSender(event);
      return memory.listAudit(typeof limit === 'number' ? Math.min(Math.max(limit, 1), 200) : 50);
    });
    ipcMain.handle('memory:audit-global', event => {
      trustedUiSender(event);
      return memory.auditGlobalProvenance();
    });
    ipcMain.handle('memory:export', event => {
      trustedUiSender(event);
      return memory.exportAll();
    });
    ipcMain.handle('memory:export-file', event => {
      trustedUiSender(event);
      const dump = memory.exportAll();
      const file = path.join(app.getPath('downloads'), `thinkfusion-memory-export-${String(Date.now())}.json`);
      fs.writeFileSync(file, JSON.stringify(dump, null, 2), 'utf8');
      return { path: file, records: dump.records.length, candidates: dump.candidates.length };
    });
    ipcMain.handle('memory:import', (event, raw: unknown) => {
      trustedUiSender(event);
      return memory.importAll(asRecord(raw, 'export') as never);
    });
    ipcMain.handle('memory:links', (event, id: unknown) => {
      trustedUiSender(event);
      return memory.linksForMemory(asText(id, '记忆 id'));
    });
    // 抽取失败后的人工重试入口（MEM-09：事件可见、可重试）。
    ipcMain.handle('memory:extract', (event, raw: unknown) => {
      trustedUiSender(event);
      const input = asRecord(raw, 'extract');
      return memory.extractMessage({
        conversationId: asText(input.conversationId, '会话 id'),
        messageId: asText(input.messageId, '消息 id'),
        text: asText(input.text, '消息正文'),
        role: (input.role === 'assistant' || input.role === 'tool' || input.role === 'system' ? input.role : 'user'),
        ...(typeof input.projectId === 'string' ? { projectId: input.projectId } : {}),
        ...(typeof input.workspaceId === 'string' ? { workspaceId: input.workspaceId } : {})
      });
    });
  }
  permissionPresetFile = path.join(app.getPath('userData'), 'permission-preset.json');
  permissionPreset = loadPermissionPreset(permissionPresetFile);
  collaborationModeStore = new CollaborationModeStore(
    collaborationModePath(app.getPath('userData'))
  );
  collaborationMetrics = new ShadowMetricsStore(
    path.join(app.getPath('userData'), 'collaboration-metrics.json')
  );
  collaborationSettings = new CollaborationSettings(collaborationModeStore, collaborationMetrics);
  ipcMain.handle('collaboration:view:get', (_event, conversationId: unknown) => {
    const state = loadState(store, String(conversationId));
    return state ? buildPlanView(state) : null;
  });
  ipcMain.handle('collaboration:details:get', (_event, conversationId: unknown) => {
    const state = loadState(store, String(conversationId));
    return state ? buildCollaborationDetails(state) : null;
  });
  ipcMain.handle('collaboration:settings:get', () => collaborationSettings?.get() ?? null);
  ipcMain.handle('collaboration:settings:set', (_event, mode: unknown) => collaborationSettings?.set(mode) ?? null);
  traceStore = new TraceStore(path.join(app.getPath('userData'), 'traces'));
  windowStateFile = path.join(app.getPath('userData'), 'window-state.json');
  selectorStore = new SelectorStore(path.join(app.getPath('userData'), 'selector-profile.json'));
  // Before anything reads `sources`: the window's startup path decides which
  // views to create, and a source the user switched off must not be one of them.
  sourceStore = new SourceStore(path.join(app.getPath('userData'), 'sources.json'));
  apiKeys = new ApiKeyStore({ file: path.join(app.getPath('userData'), 'api-keys.json') });
  cloudConfigs = new CloudConfigStore(path.join(app.getPath('userData'), 'cloud-config.json'));
  applyStored(sourceStore.all());
  activeSourceId = resolveActiveSourceId(sources, activeSourceId);
  rebuildChannels();
  // Its own file: renaming yourself is not a property of which pages exist, and a
  // corrupt one must not be able to take the sources down with it.
  profileStore = new ProfileStore(path.join(app.getPath('userData'), 'profile.json'));
  executionDefaults = new ExecutionDefaultsStore(path.join(app.getPath('userData'), 'execution-defaults.json'));
  workspaceStore = new WorkspaceStore(path.join(app.getPath('userData'), 'workspace-state.json'));
  workspaceList = new WorkspaceListStore(path.join(app.getPath('userData'), 'workspaces.json'));
  workspaceFolderStore = new WorkspaceFolderStore(
    path.join(app.getPath('userData'), 'workspace-folders.json'),
    workspaceId => Boolean(workspaceList?.get(workspaceId))
  );
  // 升级迁移：老版本只记了一个项目目录，没有工作区。把它变成第一个工作区，
  // 否则升级后侧栏会突然「未分组」，用户会以为历史丢了。只在列表为空时做一次。
  {
    const state = workspaceStore.get();
    if (workspaceList.all().length === 0 && state.workspaceRoot) {
      try {
        const { workspace } = workspaceList.add({ root: state.workspaceRoot });
        workspaceStore.set({ activeWorkspaceId: workspace.workspaceId });
      } catch {
        /* 目录已经不是绝对路径之类：留空列表，界面上仍可手动添加 */
      }
    } else if (state.activeWorkspaceId && !workspaceList.get(state.activeWorkspaceId)) {
      // 工作区文件被删过/换过机器：指向一个不存在的组会让侧栏一直显示「当前」却找不到。
      workspaceStore.set({ activeWorkspaceId: '' });
    }
  }
  // 开关要在任何能力被调用之前同步给两个宿主：主进程注册表现在就生效，
  // Runtime 在每次 tool.run 时随消息收到同一份列表。
  capabilityStore = new CapabilityStore(path.join(app.getPath('userData'), 'capabilities.json'));
  setDisabledCapabilities(capabilityStore.disabledIds());
  // CLI 执行者的配置与开关：注册表读 userData，每次 tool.run 下发快照。
  configureCliAgents({ userDataDir: app.getPath('userData') });
  // 回答源在这一刻建好：注册表已经读完磁盘，之后状态与参数都实时问它。
  cliAnswerAgents = cliAgentIds().map(
    id =>
      new CliAnswerAgent(id, {
        view: cliId => cliAnswerView(cliId),
        run: async ({ cliId, task, requestId, timeoutMs, resumeSessionId }) => {
          const config = cliAnswerConfig(cliId);
          if (!config) throw new Error(`没有这个 CLI Agent：${cliId}`);
          return runCliAnswer(config, {
            task,
            requestId,
            timeoutMs: timeoutMs ?? CLI_ANSWER_TIMEOUT_MS,
            ...(resumeSessionId ? { resumeSessionId } : {})
          });
        },
        runToolSession: async ({ cliId, task, rootDir, mcpConfig, requestId, taskId, timeoutMs }) => {
          const config = cliAnswerConfig(cliId);
          if (!config) throw new Error(`没有这个 CLI Agent：${cliId}`);
          return runCliToolSession(config, {
            task,
            rootDir,
            mcpConfig,
            requestId,
            isolationRoot: path.join(app.getPath('userData'), 'cli-isolation'),
            ...(taskId ? { taskId } : {}),
            timeoutMs
          });
        },
        // 源端执行：按真实能力记录决定能不能走；不能走时由调用方显式记日志，
        // 这里不偷偷换成 MCP 桥。
        nativeReady: ({ cliId, preset }) => cliNativeReady({ id: cliId, preset }),
        runNative: async ({ cliId, task, rootDir, taskId, roundId, permissionPreset, resumeSessionId, timeoutMs, signal }) => {
          const config = cliAnswerConfig(cliId);
          if (!config) throw new Error(`没有这个 CLI Agent：${cliId}`);
          return runCliNative({
            config,
            taskId,
            runId: taskId,
            ...(roundId ? { roundId } : {}),
            question: task,
            rootDir,
            permissionPreset,
            ...(resumeSessionId ? { resumeSessionId } : {}),
            ...(timeoutMs ? { timeoutMs } : {}),
            isolationRoot: path.join(app.getPath('userData'), 'cli-isolation'),
            signal,
            emit: event => emit(event)
          });
        },
        cancel: requestId => cancelCliAnswer(requestId)
      })
  );
  configureTaskWorktrees({ root: path.join(app.getPath('userData'), 'worktrees') });
  // 开发态从项目 resources/ 读；打包后这些 .md 由 extraResources 放到
  // Contents/Resources/expertise/，两个候选都列上，哪个先找到用哪个。
  expertiseUserDir = path.join(app.getPath('userData'), 'expertise');
  expertiseBuiltinDirs = [
    path.join(app.getAppPath(), 'resources', 'expertise'),
    path.join(process.resourcesPath, 'expertise')
  ];
  expertiseStore = new ExpertiseStore(path.join(app.getPath('userData'), 'expertise.json'));

  verdicts = new VerdictStore(path.join(app.getPath('userData'), 'verdicts'));
  evidencePacks = new EvidencePackStore(path.join(app.getPath('userData'), 'evidence-packs'));

  debates = new DebateOrchestrator(new DebateStore(path.join(app.getPath('userData'), 'debates')), {
    ask: (agentId, task) => {
      const extra = extraAgents.find(agent => agent.id === agentId);
      if (extra) return extra.ask(task);
      // CLI 也是辩手候选（云端一类）：编排器把材料放进 system / context，
      // CliAnswerAgent.ask 会把它拼成一条提示发过去。
      const cli = cliAnswerAgents.find(agent => agent.id === agentId);
      if (cli) return cli.ask(task);
      return registry.ask(agentId, task);
    },
    // 流式版：本地/云端模型有增量，网页/CLI 退回整段（registry.askStream
    // 内部也会对没有实现的通道自动退回，这里只管名单路由）。
    askStream: (agentId, task, onDelta) => {
      const extra = extraAgents.find(agent => agent.id === agentId);
      if (extra) {
        return extra.askStream ? extra.askStream(task, onDelta) : extra.ask(task);
      }
      const cli = cliAnswerAgents.find(agent => agent.id === agentId);
      if (cli) return cli.ask(task);
      return registry.askStream(agentId, task, onDelta);
    },
    canStream: agentId => {
      if (cliAnswerAgents.some(agent => agent.id === agentId)) return false;
      const extra = extraAgents.find(agent => agent.id === agentId);
      return extra ? Boolean(extra.askStream) : true;
    },
    // 谁参与由 debate:start 里的 planLead 按 health() 决定，编排器不再
    // 维护第二套名单。网页成员在计划里被标成 webOnly，只第一轮发言。
    ...(evidencePacks ? { evidencePacks } : {}),
    onStart: state => {
      if (!pendingReview || state.origin !== 'plan-review') return;
      // start() 内部同步跑到首次 persist 之前调用，第一轮「输出中」卡因此
      // 在评审一开始就出现，而不是等第一条发言落盘（50-60 秒）才冒出来。
      planReviewScopes.set(state.debateId, {
        taskId: pendingReview.taskId,
        planId: pendingReview.planId,
        roundId: pendingReview.roundId,
        topics: pendingReview.topics,
        labels: pendingReview.labels,
        seen: new Set<string>(),
        roundsSeen: 0,
        maxRounds: pendingReview.maxRounds,
        streams: new Map(),
        pulse: new Map()
      });
      debateAccountingScopes.set(state.debateId, {
        taskId: pendingReview.taskId,
        roundId: pendingReview.roundId,
        sourceTypes: pendingReview.sourceTypes,
        activeCalls: 0,
        terminal: false
      });
      pendingReview = null;
    },
    // 只有方案评审 scope 内的真实发言才转成任务模型调用事件。手动、知识与
    // 会话辩论没有这个 scope，两个回调都直接返回，不改变它们的既有行为。
    onModelCallStarted: call => {
      const scope = debateAccountingScopes.get(call.debateId);
      if (!scope) return;
      const sourceType = scope.sourceTypes.get(call.agentId);
      if (!sourceType) return;
      scope.activeCalls += 1;
      emit(modelCallStarted({
        taskId: scope.taskId,
        roundId: scope.roundId,
        callId: call.requestId,
        requestId: call.requestId,
        purpose: call.purpose,
        sourceType,
        participantId: call.agentId
      }));
    },
    onModelCallFinished: call => {
      const scope = debateAccountingScopes.get(call.debateId);
      if (!scope) return;
      const sourceType = scope.sourceTypes.get(call.agentId);
      if (!sourceType) return;
      try {
        const answer = call.answer;
        emit(modelCallFinished({
          taskId: scope.taskId,
          roundId: scope.roundId,
          callId: call.requestId,
          requestId: call.requestId,
          purpose: call.purpose,
          sourceType,
          participantId: call.agentId,
          status: call.status,
          usage: answer?.usage ?? null,
          ...(answer?.providerId ? { providerId: answer.providerId } : {}),
          ...(answer?.modelId ? { modelId: answer.modelId } : {}),
          ...(answer?.finishReason ? { finishReason: answer.finishReason } : {}),
          ...(answer?.truncated !== undefined ? { truncated: answer.truncated } : {}),
          ...(answer ? { outputChars: answer.text.length } : {}),
          ...(answer?.reasoning !== undefined ? { reasoningChars: answer.reasoning.length } : {}),
          ...(call.error ? { error: call.error } : {})
        }));
      } finally {
        scope.activeCalls = Math.max(0, scope.activeCalls - 1);
        if (scope.terminal && scope.activeCalls === 0) debateAccountingScopes.delete(call.debateId);
      }
    },
    // 方案评审的辩论每落一次盘就把快照翻成成员事件；没有登记 scope 的辩论
    // （手动/会话内辩论）直接跳过，不改它们现有的展示方式。
    onProgress: state => {
      const accountingScope = debateAccountingScopes.get(state.debateId);
      if (accountingScope && state.status !== 'running') {
        accountingScope.terminal = true;
        if (accountingScope.activeCalls === 0) debateAccountingScopes.delete(state.debateId);
      }
      const scope = planReviewScopes.get(state.debateId);
      if (!scope) return;
      const batch = reviewPeerEvents({
        taskId: scope.taskId, debateId: state.debateId, labels: scope.labels, seen: scope.seen, state
      });
      for (const event of batch.events) emit(event);
      for (const key of batch.keys) scope.seen.add(key);

      // 每完成一轮：先画出「对什么质疑/回应」再开下一轮。只报条数不够。
      const completed = state.rounds.length;
      if (completed > scope.roundsSeen) {
        const finished = state.rounds[completed - 1];
        const claims = state.rounds.flatMap(round => round.claims ?? []);
        const bridge = reviewContinueBridge({
          round: finished,
          status: state.status,
          ...(state.stopReason ? { stopReason: state.stopReason } : {}),
          disputes: state.disputes ?? [],
          claims,
          maxRounds: scope.maxRounds
        });
        emit({
          type: 'plan.review.bridge',
          at: Date.now(),
          taskId: scope.taskId,
          roundId: scope.roundId,
          planId: scope.planId,
          action: bridge.action,
          fromRound: bridge.fromRound,
          fromPhase: bridge.fromPhase,
          fromPhaseLabel: bridge.fromPhaseLabel,
          ...(bridge.nextPhase ? { nextPhase: bridge.nextPhase } : {}),
          ...(bridge.nextPhaseLabel ? { nextPhaseLabel: bridge.nextPhaseLabel } : {}),
          message: bridge.message,
          targets: bridge.targets
        });
        emit({
          type: 'log',
          at: Date.now(),
          taskId: scope.taskId,
          level: 'info',
          message: reviewRoundNote({
            round: finished,
            status: state.status,
            ...(state.stopReason ? { stopReason: state.stopReason } : {}),
            disputes: state.disputes?.length ?? 0,
            maxRounds: scope.maxRounds
          })
        });
        scope.roundsSeen = completed;
      }
    },
    // 成员发言的增量：只有方案评审（登记过 scope 的辩论）转发给界面，
    // 手动与知识空间辩论没有 scope，一行都不发。
    //
    // 这里把通道给的增量手动累积成全文再发（snapshot 语义）：store 对
    // round.delta 按 streamId 只保留最新快照，直接发增量片段会被后一片
    // 覆盖掉，刷新后只剩最后一小段。
    onStream: (debateId, roundIndex, agentId, chunk) => {
      const scope = planReviewScopes.get(debateId);
      if (!scope) return;
      const key = `${String(roundIndex)}:${agentId}`;
      const acc = scope.streams.get(key) ?? { text: '', reasoning: '' };
      if (chunk.reset) {
        acc.text = chunk.text ?? '';
        acc.reasoning = chunk.reasoning ?? '';
      } else {
        acc.text += chunk.text ?? '';
        acc.reasoning += chunk.reasoning ?? '';
      }
      scope.streams.set(key, acc);
      // 节流：模型 token 级增量可能几十毫秒一块，全量快照逐条过 IPC 会把
      // 渲染层压住（看起来又像卡死）。150ms 一次，正文照样一行行长；
      // 落盘的 answered 事件始终带最终全文，中间少发几帧不丢内容。
      const now = Date.now();
      if (now - (scope.pulse.get(key) ?? 0) < 150) return;
      scope.pulse.set(key, now);
      emit({
        type: 'round.delta',
        at: Date.now(),
        taskId: scope.taskId,
        roundId: reviewRoundIdOf(debateId),
        streamId: `review:${debateId}:${key}`,
        participantId: key,
        ...(acc.text ? { text: acc.text } : {}),
        ...(acc.reasoning ? { reasoning: acc.reasoning } : {})
      });
    }
  });

  tasks = new TaskManager(store, emit);
  tasks.migrateLegacyDefaultRoundLimit();
  tasks.reconcileInterrupted();
  store.pruneOrphanEvents();
  /**
   * 云端/本地模式用选中的 Provider 做计划，不再去网页规划器。
   *
   * 没有可用 API 模型时，云端档还要看 CLI：这台机器上可能一个 Key 都没配，
   * 但 qoder/claude 是通的。原来这里只查 `extraAgents`，于是「云端主导」在
   * 只有 CLI 的机器上直接报「云端 Planner 不可用」，而设置里明明开着一个能
   * 回答的 CLI。CLI 属于云端一类（2026-11-15 裁决），所以它在云端档可以主导。
   *
   * 本地档不回退 CLI：那会违反「本地主导只用本地模型」。
   */
  function pickWebPlanningLead(input: {
    plannerAgentId?: string;
    selectedWebChannels?: string[];
  }): PlannerMember {
    const selection = selectWebPlanningSource({
      sources,
      statuses: lastChannelStatuses,
      ...(input.plannerAgentId ? { leadAgentId: input.plannerAgentId } : {}),
      ...(input.selectedWebChannels !== undefined ? { selectedWebChannels: input.selectedWebChannels } : {})
    });
    if (!selection.ok) throw new Error(selection.error);
    return {
      id: `web:${selection.source.id}`,
      label: selection.source.label,
      adapter: adapterFor(selection.source.id)
    };
  }

  async function pickPlanningAdapter(input: {
    executionMode?: 'web' | 'local' | 'cloud' | 'hybrid';
    plannerAgentId?: string;
    selectedCloudModels?: string[];
    selectedCliAgents?: string[];
    selectedWebChannels?: string[];
    prompt?: string;
    workspaceRoot?: string;
    permissionPreset?: string;
    strategy?: string;
  }): Promise<LeadMember | null> {
    if (!input.executionMode || input.executionMode === 'web') return pickWebPlanningLead(input);
    const signal: Parameters<typeof assignPlanningLead>[1] = {
      prompt: input.prompt ?? '',
      ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
      ...(input.permissionPreset ? { permissionPreset: input.permissionPreset } : {}),
      ...(input.strategy ? { strategy: input.strategy } : {})
    };
    const asMember = (
      agent: (typeof extraAgents)[number],
      selectionReason?: string
    ): LeadMember => ({
      id: agent.id,
      label: agent.label,
      adapter: new ProviderPlanningAdapter(agent),
      ...(selectionReason ? { selectionReason } : {})
    });
    // 只在这个池内排序：池已经过执行档、勾选名单与探活过滤，排序不扩池、不跨类。
    const rank = (agents: readonly (typeof extraAgents)[number][]): LeadMember | null => {
      const assignment = assignPlanningLead(
        agents.map(agent => ({ id: agent.id, label: agent.label, sourceType: agent.sourceType })),
        signal
      );
      const chosen = assignment.selectedId
        ? agents.find(agent => agent.id === assignment.selectedId)
        : undefined;
      return chosen ? asMember(chosen, assignment.reason) : null;
    };
    // 只探可能当主导的那几个，并按 Provider 去重：OpenCode 挂 30 个模型时，
    // 旧逻辑串行打 30 次 /models，转交后空等十几秒。
    const shortlist = planningHealthShortlist(
      extraAgents.map(agent => ({
        id: agent.id,
        sourceType: agent.sourceType,
        providerId: agent.provider.id,
        agent
      })),
      {
        executionMode: input.executionMode,
        ...(input.plannerAgentId ? { plannerAgentId: input.plannerAgentId } : {}),
        ...(input.selectedCloudModels ? { selectedCloudModels: input.selectedCloudModels } : {})
      }
    );
    const probes = uniqueByProvider(shortlist);
    const healthByProvider = new Map<string, boolean>();
    // 与 OpenAICompatibleProvider.health 的 AbortSignal.timeout(5s) 对齐：
    // 以前这里 3s 先判负，冷启动时云端明明有 Key 也会报「Planner 不可用」并让人
    // 误以为要去登 ChatGPT。
    await Promise.all(probes.map(async item => {
      const available = await Promise.race([
        item.agent.health().then(status => status.available).catch(() => false),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 5500))
      ]);
      healthByProvider.set(item.providerId ?? item.id, available);
    }));
    const available = shortlist
      .filter(item => healthByProvider.get(item.providerId ?? item.id) === true)
      .map(item => item.agent);
    // 点名也可能是 CLI：它不在 extraAgents 里，旧逻辑只在模型池里找，
    // 于是设置里点名 Qoder CLI 仍被排序/兜底改写。先认点名的 CLI，再认模型。
    if (input.plannerAgentId) {
      const pinnedCli = cliAnswerAgents.find(agent =>
        agent.id === input.plannerAgentId &&
        (!Array.isArray(input.selectedCliAgents) || input.selectedCliAgents.includes(agent.id))
      );
      if (pinnedCli) {
        try {
          if ((await pinnedCli.health()).available) {
            return {
              id: pinnedCli.id,
              label: pinnedCli.label,
              adapter: new SubAgentPlanningAdapter(pinnedCli),
              selectionReason: `用户点名 ${input.plannerAgentId}，不参与排序`
            };
          }
        } catch {
          // 点名的 CLI 不可用就失败关闭，不悄悄换成别的来源。
          return null;
        }
      }
    }
    const lead = input.plannerAgentId
      ? available.find(agent => agent.id === input.plannerAgentId)
      : undefined;
    if (lead) return asMember(lead, `用户点名 ${input.plannerAgentId}，不参与排序`);
    if (input.executionMode === 'cloud') {
      const cloud = available.filter(agent =>
        agent.sourceType === 'cloud' &&
        (!input.selectedCloudModels || input.selectedCloudModels.includes(agent.id))
      );
      const chosen = rank(cloud);
      if (chosen) return chosen;
      // 用户勾了具体云端模型却探活失败：死等失败，不跳 CLI / 未勾选的其他家。
      if (input.selectedCloudModels && input.selectedCloudModels.length > 0) return null;
      return pickCliLead(input.selectedCliAgents, signal);
    }
    if (input.executionMode === 'local') {
      return rank(available.filter(agent => agent.sourceType === 'local'));
    }
    const hybridPool = available.filter(agent =>
      agent.sourceType === 'local' ||
      (agent.sourceType === 'cloud' &&
        (!input.selectedCloudModels || input.selectedCloudModels.includes(agent.id)))
    );
    const chosen = rank(hybridPool);
    if (chosen) return chosen;
    if (input.selectedCloudModels && input.selectedCloudModels.length > 0) return null;
    const cli = await pickCliLead(input.selectedCliAgents, signal);
    return cli ?? pickWebPlanningLead(input);
  }

  /** 合法池内的 CLI 排序：先收敛探活结果，再交给纯函数，不扩大勾选范围。 */
  async function pickCliLead(
    selected?: string[],
    signal?: Parameters<typeof assignPlanningLead>[1]
  ): Promise<LeadMember | null> {
    const healthy: Array<(typeof cliAnswerAgents)[number]> = [];
    for (const agent of cliAnswerAgents) {
      if (Array.isArray(selected) && !selected.includes(agent.id)) continue;
      try {
        if (!(await agent.health()).available) continue;
      } catch {
        continue;
      }
      healthy.push(agent);
    }
    if (healthy.length === 0) return null;
    const assignment = assignPlanningLead(
      healthy.map(agent => ({ id: agent.id, label: agent.label, sourceType: 'cli' })),
      signal ?? { prompt: '' }
    );
    const chosen = healthy.find(agent => agent.id === assignment.selectedId) ?? healthy[0];
    return {
      id: chosen.id,
      label: chosen.label,
      adapter: new SubAgentPlanningAdapter(chosen),
      selectionReason: assignment.reason
    };
  }

  // 递出去给「工程里新建任务」共用（见 `planningLeadPicker`）：清单已建好，
  // 这一步只负责暴露，不重新挑一次。
  planningLeadPicker = pickPlanningAdapter;

  /** 枚举执行档允许的候选，实际调用由主导选择。候选枚举不探活。 */
  function planningCandidates(input: {
    mode: ConversationExecutionConfig['executionMode'] | undefined;
    config: ConversationExecutionConfig;
    leadId: string;
  }): PlannerMember[] {
    const mode = input.mode ?? 'web';
    const selection = selectParticipants(input.config, registry.list(), extraAgents, cliAnswerAgents);
    const allowed = (kind: 'local' | 'cloud' | 'cli'): boolean =>
      mode === 'local'
        ? kind === 'local'
        : mode === 'cloud' || mode === 'web'
          ? kind === 'cloud' || kind === 'cli'
          : true;

    const candidates: PlannerMember[] = [];
    for (const agent of extraAgents) {
      if (agent.id === input.leadId || !selection.executorIds.has(agent.id)) continue;
      if (mode === 'web' && !input.config.selectedCloudModels?.includes(agent.id)) continue;
      if (!allowed(agent.sourceType === 'local' ? 'local' : 'cloud')) continue;
      candidates.push({ id: agent.id, label: agent.label, adapter: new ProviderPlanningAdapter(agent) });
    }
    for (const agent of cliAnswerAgents) {
      if (agent.id === input.leadId || !selection.executorIds.has(agent.id) || !allowed('cli')) continue;
      if (mode === 'web' && !input.config.selectedCliAgents?.includes(agent.id)) continue;
      candidates.push({ id: agent.id, label: agent.label, adapter: new SubAgentPlanningAdapter(agent) });
    }
    return candidates;
  }
  planningCandidatePicker = planningCandidates;

  orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => planningAdapter(),
    // 进程重启后按任务成员重建适配器，避免把报告发回未登录的网页。
    memberAdapter: memberId => {
      if (memberId.startsWith('web:')) return adapterFor(memberId.slice('web:'.length));
      const cli = cliAnswerAgents.find(agent => agent.id === memberId);
      if (cli) return new SubAgentPlanningAdapter(cli);
      const extra = extraAgents.find(agent => agent.id === memberId);
      if (extra) return new ProviderPlanningAdapter(extra);
      return null;
    },
    // 换源记录/事件里显示用户认得的名字；查不到就显示 id，不编造。
    memberLabel: memberId => {
      if (memberId.startsWith('web:')) {
        const id = memberId.slice('web:'.length);
        return sourceById(sources, id)?.label ?? id;
      }
      const cli = cliAnswerAgents.find(agent => agent.id === memberId);
      if (cli) return cli.label;
      const extra = extraAgents.find(agent => agent.id === memberId);
      if (extra) return extra.label;
      return memberId;
    },
    emit,
    dbPath: () => path.join(app.getPath('userData'), 'agent-journal.json'),
    // E2：任务创建时冻结技能版本；执行时只读冻结版本，缺失就如实少加载。
    resolveSkills: (ids, workspaceRoot) => skillStore.resolveForTask(ids, workspaceRoot),
    workspaces: () => workspaceList?.all() ?? [],
    skillContext: (task, context) => {
      const system: string[] = [];
      const missing: string[] = [];
      for (const skill of task.selectedSkills ?? []) {
        const read = skillStore.readForTask(skill);
        const plugin = skill.pluginId ? pluginStore.get(skill.pluginId) : null;
        const skillRef = {
          id: skill.id,
          name: skill.name,
          version: skill.version,
          source: skill.scope === 'project' ? '项目级技能' : '用户级技能',
          sourceKind: skill.sourceKind,
          ...(skill.pluginId ? { pluginId: skill.pluginId } : {}),
          ...(plugin?.name ? { pluginName: plugin.name } : {}),
          ...(skill.pluginVersion ? { pluginVersion: skill.pluginVersion } : {}),
          trigger: '任务创建时冻结，本轮读取技能副本'
        };
        if (!read.ok) {
          missing.push(read.reason);
          emit({
            type: 'context.skill.loaded',
            contextEventId: randomUUID(),
            at: Date.now(),
            taskId: task.taskId,
            ...(task.conversationId ? { conversationId: task.conversationId } : {}),
            ...(context?.runId ? { runId: context.runId } : {}),
            ...(context?.roundId ? { roundId: context.roundId } : {}),
            status: 'failed',
            skill: skillRef,
            detail: read.reason
          });
          continue;
        }
        const source = skill.scope
          ? [
              skill.scope === 'project'
                ? `项目级 ${skill.projectRoot ?? ''}`
                : '用户级',
              skill.sourceKind,
              ...(skill.sourceRef ? [`ref ${skill.sourceRef}`] : []),
              ...(skill.sourceCommit ? [`commit ${skill.sourceCommit.slice(0, 12)}`] : []),
              ...(skill.pluginId ? [`插件 ${skill.pluginId}@${skill.pluginVersion ?? ''}`] : []),
              `指纹 ${skill.fingerprint.slice(0, 12)}`
            ].join(' / ')
          : `历史绑定（未记录来源）/ 指纹 ${skill.fingerprint.slice(0, 12)}`;
        system.push(
          `【本次加载的技能】${skill.name}（v${skill.version}，${skill.id}，${source}）`,
          read.body
        );
        emit({
          type: 'context.skill.loaded',
          contextEventId: randomUUID(),
          at: Date.now(),
          taskId: task.taskId,
          ...(task.conversationId ? { conversationId: task.conversationId } : {}),
          ...(context?.runId ? { runId: context.runId } : {}),
          ...(context?.roundId ? { roundId: context.roundId } : {}),
          status: 'loaded',
          skill: skillRef,
          detail: [
            `来源：${source}`,
            read.truncated ? '技能正文超长，已截断注入' : ''
          ].filter(Boolean).join('\n')
        });
        if (read.truncated) missing.push(`技能「${skill.name}」正文超长，已截断注入`);
      }
      return { system, missing };
    },
    // E3：只有真正连接就绪的对内 MCP 工具才进入本轮 system 数据；
    // Java 语义查询在插件开关开启时优先点名走 IDEA，并把实际选择/原因写成事件。
    dynamicToolHints: task => {
      const base = mcpClientManager?.toolHints() ?? [];
      if (!task) return base;
      const hint = buildIdeaAnalysisHint({
        task,
        plugins: pluginStore,
        getServer: id => mcpClientManager?.getServer(id) ?? null
      });
      if (hint.detected) {
        emit({
          type: 'log',
          at: Date.now(),
          taskId: task.taskId,
          level: hint.applied ? 'info' : 'warn',
          message: hint.applied
            ? `Java 分析优先链路：使用 IDEA MCP（serverId=${hint.serverId}，工具 ${hint.tools.join(', ')}）`
            : `Java 分析优先链路未使用：${hint.reason ?? '未满足条件'}`
        });
      }
      return [...hint.system, ...base];
    },
    // 阈值每次判定时读，不缓存：改配置或环境变量后不必重启就能影响下一个周期。
    noProgressLimits: () => resolveNoProgressLimits({
      env: process.env.THINKFUSION_NO_PROGRESS_LIMITS,
      config: noProgressLimitsConfig()
    }),
    // 原生工具循环与普通上下文共用一个开关和检查点存储；关闭时返回 null。
    nativeContextManager: () => contextManagerFor(),
    // 逐类关闭“确认未执行后自动重试一次”。默认全开，只有显式配置的工具
    // 会停到 blocked 等人工核对，不能靠模型自述绕过。
    autoReconcileDisabledTools: () =>
      (process.env.THINKFUSION_AUTO_RECONCILE_DISABLED_TOOLS ?? '')
        .split(',')
        .map(tool => tool.trim())
        .filter(Boolean),
    onReport: (task, report) => {
      recordExecutionReport(traceStore, task, report, emitConversation);
      observeEnhancerTaskReport(task, report);
    },
    // 独立评审优先用本地/云端模型，不用刚才做规划的那个网页通道。
    // 一个可用模型都没有时 reviewExecution 会退回规则版并明写 backend。
    review: async (report, plan, task, taskSignal) => {
      if (singleModelTask(task)) {
        return reviewExecution(report, plan, {
          workspaceRoot: task.workspaceRoot ?? '',
          modelReviewDisabledReason: '本轮按单模型执行策略关闭了执行后模型审核'
        });
      }
      // 独立评审只从任务实际勾选的源里选；CLI 与 API 模型同属模型源，
      // 用户只选一个源时可以由它兼任 reviewer，不能补源或降级成「没审过」。
      const allowedIds = task.debateAgentIds ?? [];
      const candidates = await debateCandidates({ excludeWeb: true, ids: allowedIds });
      const chosen = selectPlanReviewCandidates(candidates, allowedIds).filter(item => item.available);
      let reviewer: SubAgent | null = null;
      for (const candidate of chosen) {
        const agent = extraAgents.find(item => item.id === candidate.id)
          ?? cliAnswerAgents.find(item => item.id === candidate.id);
        if (agent) { reviewer = agent; break; }
      }
      return reviewExecution(report, plan, reviewer
        ? {
            reviewer: reviewer.label,
            // 越界写入这条安全事实要有工作区才判得出；拿不到就不判，不拿猜测当真。
            workspaceRoot: task.workspaceRoot ?? '',
            ask: material => {
              const reviewAgent = reviewer;
              const reviewTask = {
                question: material,
                stage: 'challenge' as const,
                timeoutMs: REVIEW_MAX_MS
              };
              const requestId = randomUUID();
              const reviewerCandidate = chosen.find(item => item.id === reviewAgent.id);
              const sourceType = reviewAgent.sourceType ?? (reviewerCandidate?.cli ? 'cli' as const : reviewerCandidate?.type);
              if (!sourceType) throw new Error(`评审成员 ${reviewAgent.label} 未声明来源类型，无法记账`);
              const reviewProviderId = (reviewAgent as SubAgent & { provider?: { id?: string } }).provider?.id;
              const reviewModelId = (reviewAgent as SubAgent & { modelId?: string }).modelId;
              const identity = {
                taskId: task.taskId,
                roundId: plan.roundId,
                callId: requestId,
                requestId,
                purpose: 'execution_review' as const,
                sourceType,
                participantId: reviewAgent.id,
                ...(reviewProviderId ? { providerId: reviewProviderId } : {}),
                ...(reviewModelId ? { modelId: reviewModelId } : {})
              };
              const statusOf = (error: unknown): 'cancelled' | 'timeout' | 'failed' => {
                if (taskSignal?.aborted) return 'cancelled';
                const detail = error instanceof Error ? error.message : String(error);
                const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
                if (code === 'cancelled' || /取消|暂停|aborted|aborterror/i.test(detail)) return 'cancelled';
                if (code === 'timeout' || /超时|没有输出|总时长|timeout|timed out/i.test(detail)) return 'timeout';
                return 'failed';
              };
              const describe = (answer: SubAgentAnswer) => ({
                usage: answer.usage ?? null,
                ...(answer.providerId ? { providerId: answer.providerId } : {}),
                ...(answer.modelId ? { modelId: answer.modelId } : {}),
                ...(answer.finishReason ? { finishReason: answer.finishReason } : {}),
                ...(answer.truncated !== undefined ? { truncated: answer.truncated } : {}),
                outputChars: answer.text.length,
                ...(answer.reasoning !== undefined ? { reasoningChars: answer.reasoning.length } : {})
              });
              if (taskSignal?.aborted) throw new Error('任务已取消或暂停');
              // CLI/非流式源没有增量可看，不能拿「连续静默 120 秒」误杀一个
              // 正在正常跑完整评审的进程；总上限仍由 reviewExecution 兜底。
              const askStream = reviewAgent.askStream;
              if (!askStream) {
                const controller = new AbortController();
                let stopNote: string | null = null;
                let rejectStop: (error: Error) => void = () => {};
                const stopped = new Promise<never>((_resolve, reject) => { rejectStop = reject; });
                const stop = (note: string) => {
                  if (stopNote) return;
                  stopNote = note;
                  controller.abort();
                  rejectStop(new Error(note));
                };
                const onTaskAbort = () => stop('任务已取消或暂停');
                taskSignal?.addEventListener('abort', onTaskAbort, { once: true });
                const timer = setTimeout(() => stop('评审超时'), REVIEW_MAX_MS);
                return recordModelCall(
                  emit,
                  identity,
                  async () => {
                    try {
                      return await Promise.race([
                        reviewAgent.ask({ ...reviewTask, requestId, signal: controller.signal }),
                        stopped
                      ]);
                    } finally {
                      clearTimeout(timer);
                      taskSignal?.removeEventListener('abort', onTaskAbort);
                    }
                  },
                  { statusOf: error => stopNote ? (taskSignal?.aborted ? 'cancelled' : 'timeout') : statusOf(error), describe }
                ).then(answer => answer.text);
              }
              let pulse = 0;
              let reviewAnswer: SubAgentAnswer | undefined;
              return recordModelCall(
                emit,
                identity,
                () => collectReviewStream({
                  run: async (emitChunk, signal) => {
                    const onDelta = (chunk: { text?: string; reasoning?: string; reset?: boolean }) => {
                      emitChunk({ text: chunk.text, reset: chunk.reset });
                    };
                    reviewAnswer = await askStream.call(reviewAgent, { ...reviewTask, requestId, signal }, onDelta);
                    return reviewAnswer;
                  },
                  signal: taskSignal,
                  // 撰写评审时也要看得见：否则界面只剩等待，像卡住（同五段结论）。
                  onActivity: text => {
                    const at = Date.now();
                    if (at - pulse < 150) return;
                    pulse = at;
                    emit({
                      type: 'round.delta',
                      at,
                      taskId: plan.taskId,
                      roundId: plan.roundId,
                      streamId: `review-model:${reviewAgent.id}`,
                      modelCallId: requestId,
                      participantId: reviewAgent.id,
                      mode: 'snapshot',
                      ...(text ? { text } : {})
                    });
                  }
                }),
                {
                  statusOf,
                  describe: text => ({
                    usage: reviewAnswer?.usage ?? null,
                    ...(reviewAnswer?.providerId ? { providerId: reviewAnswer.providerId } : {}),
                    ...(reviewAnswer?.modelId ? { modelId: reviewAnswer.modelId } : {}),
                    ...(reviewAnswer?.finishReason ? { finishReason: reviewAnswer.finishReason } : {}),
                    ...(reviewAnswer?.truncated !== undefined ? { truncated: reviewAnswer.truncated } : {}),
                    outputChars: text.length,
                    ...(reviewAnswer?.reasoning !== undefined ? { reasoningChars: reviewAnswer.reasoning.length } : {})
                  })
                }
              );
            }
          }
        : { workspaceRoot: task.workspaceRoot ?? '' });
    },
    /**
     * V2.1 D-03：方案评审辩论。
     *
     * 只用本地/云端模型，不用网页通道：此刻正有一条网页在当「计划生成器」，
     * 让辩手钻进同一条会话会把计划请求和辩论请求搅在一起。一个 API 成员都
     * 没有时返回 null，编排器会如实记下「未经评审」，而不是假装辩过。
     */
    debatePlan: async ({ taskId, roundId, planId, plan, userPrompt, ecoEvidence, debateAgentIds, debateRequired, onLeadReady, signal }) => {
      if (!debates) return null;
      // 只探本任务要用的模型，且跳过网页：全量探活（含 30 个 OpenCode 模型 + 网页）
      // 会在五段结论前再空等一轮。
      const allowedIds = debateAgentIds ?? [];
      const candidates = await debateCandidates({ excludeWeb: true, ids: allowedIds });
      // CLI 与 API 模型一样可以承担五段总结和辩手；只排除网页，不补未勾选源。
      const available = selectPlanReviewCandidates(candidates, allowedIds).filter(item => item.available);
      if (available.length === 0) {
        const detail = candidates.length > 0
          ? candidates.map(item => `${item.label ?? item.id}：${item.detail ?? '不可用'}`).join('；')
          : allowedIds.length > 0
            ? `已勾选但未注册：${allowedIds.join('、')}`
            : '任务没有记录任何可用模型/CLI 成员';
        const error = new Error(`方案评审没有可用成员：${detail}；计划未经评审，不自动批准。`) as Error & { code?: string };
        error.code = 'LEAD_SUMMARY_FAILED';
        throw error;
      }
      const mode = available.some(item => item.type === 'local') ? 'local' : 'cloud';
      const selected = available.map(item => item.id);
      const leadPlan = planLead({
        mode,
        strategy: 'solution',
        candidates,
        selected,
        leadAgentId: undefined
      });
      const labels = new Map<string, string>();
      for (const candidate of candidates) labels.set(candidate.id, candidate.label ?? candidate.id);

      // —— 与知识问答同一顺序：先五段汇总，再按【辩题】决定是否辩论 ————
      const leadId = leadPlan.participants[0];
      if (!leadId) return null;
      const leadExtra: SubAgent | null = extraAgents.find(agent => agent.id === leadId)
        ?? cliAnswerAgents.find(agent => agent.id === leadId)
        ?? null;
      const leadAsk = buildPlanReviewLeadAsk(plan, userPrompt, ecoEvidence);
      const leadLabel = labels.get(leadId) ?? leadId;
      const leadMemberId = `lead-summary:${leadId}`;
      const leadStartedAt = Date.now();
      emit({
        type: 'log', at: leadStartedAt, taskId, level: 'info',
        message: `方案评审：${leadLabel} 撰写【结论/一致/分歧/存疑/辩题】`
      });
      // 撰写五段时也要看得见思考：否则界面只剩「已等 N 秒」，像卡住。
      emit({
        type: 'round.peer',
        at: leadStartedAt,
        taskId,
        roundId,
        memberId: leadMemberId,
        label: `${leadLabel}（撰写五段结论）`,
        status: 'started'
      });
      let leadSummary = '';
      let leadReasoning = '';
      let leadStopNote: string | null = null;
      try {
        if (signal?.aborted) throw new Error('任务已取消或暂停');
        // 流式通道上超时是「多久没有新输出」，不是「总共只能跑多久」；总上限单独兜底。
        const leadController = new AbortController();
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        let rejectLeadStop: (error: Error) => void = () => {};
        const leadStopped = new Promise<never>((_resolve, reject) => { rejectLeadStop = reject; });
        const stopLead = (note: string) => {
          if (leadStopNote) return;
          leadStopNote = note;
          leadController.abort();
          rejectLeadStop(new Error(note));
        };
        const onTaskAbort = () => stopLead('任务已取消或暂停');
        signal?.addEventListener('abort', onTaskAbort, { once: true });
        const clearLeadTimers = () => {
          if (idleTimer) clearTimeout(idleTimer);
          clearTimeout(overallTimer);
          signal?.removeEventListener('abort', onTaskAbort);
        };
        const armIdle = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            stopLead(`连续 ${String(Math.round((leadExtra?.askStream ? LEAD_SUMMARY_TIMEOUT_MS : LEAD_SUMMARY_MAX_MS) / 1000))} 秒没有输出`);
          }, leadExtra?.askStream ? LEAD_SUMMARY_TIMEOUT_MS : LEAD_SUMMARY_MAX_MS);
        };
        const overallTimer = setTimeout(() => {
          stopLead(`总时长超出 ${String(Math.round(LEAD_SUMMARY_MAX_MS / 1000))} 秒上限`);
        }, LEAD_SUMMARY_MAX_MS);
        armIdle();
        const leadRequestId = randomUUID();
        const leadCandidate = candidates.find(item => item.id === leadId);
        const leadSourceType = leadExtra?.sourceType ?? (leadCandidate?.cli ? 'cli' as const : leadCandidate?.type);
        if (!leadSourceType) throw new Error(`五段汇总成员 ${leadLabel} 未声明来源类型，无法记账`);
        const leadProviderId = (leadExtra as (SubAgent & { provider?: { id?: string } }) | null)?.provider?.id;
        const leadModelId = (leadExtra as (SubAgent & { modelId?: string }) | null)?.modelId;
        const leadIdentity = {
          taskId,
          roundId,
          callId: leadRequestId,
          requestId: leadRequestId,
          purpose: 'plan_review_lead' as const,
          sourceType: leadSourceType,
          participantId: leadMemberId,
          ...(leadProviderId ? { providerId: leadProviderId } : {}),
          ...(leadModelId ? { modelId: leadModelId } : {})
        };
        const task = {
          question: leadAsk.question,
          stage: 'challenge' as const,
          timeoutMs: LEAD_SUMMARY_MAX_MS,
          requestId: leadRequestId,
          system: leadAsk.system,
          signal: leadController.signal
        };
        let pulse = 0;
        const onDelta = (chunk: { text?: string; reasoning?: string; reset?: boolean }) => {
          if (leadController.signal.aborted) return;
          armIdle();
          if (chunk.reset) {
            leadSummary = chunk.text ?? '';
            leadReasoning = chunk.reasoning ?? '';
          } else {
            if (chunk.text) leadSummary += chunk.text;
            if (chunk.reasoning) leadReasoning += chunk.reasoning;
          }
          const now = Date.now();
          if (now - pulse < 150) return;
          pulse = now;
          emit({
            type: 'round.delta',
            at: now,
            taskId,
            roundId,
            streamId: `review-lead:${planId}`,
            modelCallId: leadRequestId,
            participantId: leadMemberId,
            mode: 'snapshot',
            ...(leadSummary ? { text: leadSummary } : {}),
            ...(leadReasoning ? { reasoning: leadReasoning } : {})
          });
        };
        let answer: SubAgentAnswer;
        try {
          answer = await recordModelCall(
            emit,
            leadIdentity,
            async () => {
              if (signal?.aborted) throw new Error('任务已取消或暂停');
              const pending = leadExtra?.askStream
                ? leadExtra.askStream(task, onDelta)
                : leadExtra
                  ? leadExtra.ask(task)
                  : registry.ask(leadId, task);
              return await Promise.race([pending, leadStopped]);
            },
            {
              statusOf: error => {
                if (leadStopNote === '任务已取消或暂停') return 'cancelled';
                if (leadStopNote) return 'timeout';
                const detail = error instanceof Error ? error.message : String(error);
                const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
                if (code === 'cancelled' || /取消|暂停|aborted|aborterror/i.test(detail)) return 'cancelled';
                if (code === 'timeout' || /超时|没有输出|总时长|timeout|timed out/i.test(detail)) return 'timeout';
                return 'failed';
              },
              describe: result => ({
                usage: result.usage ?? null,
                ...(result.providerId ? { providerId: result.providerId } : {}),
                ...(result.modelId ? { modelId: result.modelId } : {}),
                ...(result.finishReason ? { finishReason: result.finishReason } : {}),
                ...(result.truncated !== undefined ? { truncated: result.truncated } : {}),
                outputChars: result.text.length,
                ...((result.reasoning ?? leadReasoning) ? { reasoningChars: (result.reasoning ?? leadReasoning).length } : {})
              })
            }
          );
        } finally {
          clearLeadTimers();
        }
        leadSummary = (answer.text ?? leadSummary).trim();
        if (answer.reasoning) leadReasoning = answer.reasoning;
        emit({
          type: 'round.peer',
          at: Date.now(),
          taskId,
          roundId,
          memberId: leadMemberId,
          label: `${leadLabel}（撰写五段结论）`,
          status: 'answered',
          text: leadSummary,
          ...(leadReasoning ? { reasoning: leadReasoning } : {}),
          durationMs: Math.max(0, Date.now() - leadStartedAt)
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        emit({
          type: 'round.peer',
          at: Date.now(),
          taskId,
          roundId,
          memberId: leadMemberId,
          label: `${leadLabel}（撰写五段结论）`,
          status: 'failed',
          error: detail,
          durationMs: Math.max(0, Date.now() - leadStartedAt)
        });
        // 云端/本地主导模型超时或报错时不能「跳过评审继续执行」：那等于
        // 拿一份没被审过的计划去改工作区。带上 code 让编排器直接停任务，
        // 而不是降级成 skipped 后照常审批。
        const failure = new Error(`主导模型五段汇总失败：${detail}${leadStopNote ? `（${leadStopNote}）` : ''}`) as Error & { code?: string };
        failure.code = 'LEAD_SUMMARY_FAILED';
        throw failure;
      }
      if (!leadSummary) {
        return {
          status: 'skipped' as const,
          participants: leadPlan.participants,
          topics: [],
          summary: '',
          leadSummary: '',
          skippedReason: '主导模型没有写出五段结论，不编造辩论'
        };
      }
      const brief = planDebateBriefFromSummary(plan, leadSummary);
      const topics = brief.topics.map(item => item.text);
      const topicGoals = brief.topics.map(item => item.goal);
      const reviewRounds = planReviewRounds(plan, leadPlan.participants.length);
      const reviewBudget = planReviewBudget(reviewRounds.rounds);
      // 五段一出就通知编排器：议题 + 原文立刻进方案评审卡，不必等辩完才画。
      onLeadReady?.({
        topics,
        topicGoals,
        expressTarget: brief.expressTarget,
        expressGoal: brief.expressGoal,
        leadSummary
      });
      emit({
        type: 'log', at: Date.now(), taskId, level: 'info',
        message: topics.length > 0
          ? `五段结论已出，主导模型指定 ${String(topics.length)} 个辩题`
          : '五段结论已出，主导模型未指定辩题，跳过辩论'
      });
      // 系统判「这次不值得开辩论」时不派辩手，但五段照写——模型真的提出了辩题的话
      // 必须说出来：把「模型找到了分歧、系统却没辩」藏起来，用户就再没机会改设置。
      if (!debateRequired) {
        if (topics.length > 0) {
          emit({
            type: 'log', at: Date.now(), taskId, level: 'warn',
            message: `主导模型提出了 ${String(topics.length)} 个辩题，但本轮按风险判定只做方案评审、不派辩手；要辩可以在设置里把评审调成「开启」`
          });
        }
        return {
          status: 'skipped' as const,
          participants: leadPlan.participants,
          topics: [],
          summary: leadSummary,
          leadSummary,
          expressTarget: brief.expressTarget,
          expressGoal: brief.expressGoal,
          skippedReason: topics.length > 0
            ? `按风险判定只做方案评审、不派辩手（评审不等于辩论）；主导模型提出的 ${String(topics.length)} 个辩题仍记录在五段原文里`
            : '按风险判定只做方案评审、不派辩手（评审不等于辩论）'
        };
      }
      if (brief.topics.length === 0) {
        return {
          status: 'skipped' as const,
          participants: leadPlan.participants,
          topics: [],
          summary: leadSummary,
          leadSummary,
          expressTarget: brief.expressTarget,
          expressGoal: brief.expressGoal,
          skippedReason: '主导模型五段结论未提出辩题，不编造辩论'
        };
      }
      pendingReview = {
        taskId, planId, roundId, topics, labels, maxRounds: reviewRounds.rounds,
        sourceTypes: new Map(candidates.map(candidate => [candidate.id, candidate.cli ? 'cli' : candidate.type]))
      };
      let state;
      try {
        state = debates.start(
          `${planReviewQuestion(plan)}\n\n【主导模型五段结论】\n${leadSummary}`,
          {
            strategy: 'solution',
            maxRounds: reviewRounds.rounds,
            participants: leadPlan.participants,
            convergenceStop: true,
            leadMode: mode,
            seed: { positions: [], topics },
            budget: {
              stageTimeoutMs: reviewBudget.stageTimeoutMs,
              totalMs: reviewBudget.totalMs,
              maxConcurrency: 2
            }
          },
          undefined,
          leadPlan,
          'plan-review'
        );
      } finally {
        pendingReview = null;
      }
      // 引擎超预算后不弃赛：跑完在途轮再收尾（2026-11-29 真机：challenge 轮
      // 249 秒，辩论在 waitFor 超时后又跑了 207 秒才完成）。等它收尾再出
      // plan.debated，不许拿「运行中」的半场记录开审批门；封顶防意外挂死。
      const debateHardDeadline = Date.now() + reviewBudget.waitMs + 900_000;
      let done = await debates.waitFor(state.debateId, reviewBudget.waitMs);
      while (done && done.status === 'running' && Date.now() < debateHardDeadline) {
        done = await debates.waitFor(state.debateId, 30_000);
      }
      if (done && done.status !== 'running') {
        const accountingScope = debateAccountingScopes.get(state.debateId);
        if (accountingScope) {
          accountingScope.terminal = true;
          if (accountingScope.activeCalls === 0) debateAccountingScopes.delete(state.debateId);
        }
      }
      planReviewScopes.delete(state.debateId);
      if (!done) return null;
      const spoke = done.rounds.some(round => round.messages.length > 0);
      const result = compactPlanDebateResult(done);
      return {
        debateId: done.debateId,
        status: done.status === 'completed' && spoke ? 'completed' as const : 'stopped' as const,
        participants: leadPlan.participants,
        topics,
        topicGoals,
        expressTarget: brief.expressTarget,
        expressGoal: brief.expressGoal,
        leadSummary,
        rounds: done.rounds.length,
        ...(typeof reviewRounds.rounds === 'number' ? { maxRounds: reviewRounds.rounds } : {}),
        roundsReason: done.stopReason ?? reviewRounds.reason,
        summary: [
          leadSummary,
          '',
          summarizePlanDebate({
            topics,
            rounds: done.rounds.map(round => ({
              index: round.index,
              ...(round.phase ? { phase: round.phase } : {}),
              messages: round.messages.map(message => ({
                author: message.agentId,
                kind: message.kind,
                text: message.text
              })),
              failures: round.failures
            }))
          })
        ].join('\n'),
        result
      };
    },
    /**
     * LT-P5-03/04：恢复检查点并核对工具副作用。
     *
     * 始终启用：没有检查点的老任务返回 none，只做副作用核对；
     * 检查点损坏时返回 stale，任务留在中断状态等人处理。
     */
    contextRecovery: async (task, reports) => {
      const { store: cps, archive } = checkpointStores();
      const recovered = await recoverTaskContext(task, reports, {
        store: cps,
        archive,
        eventsForTask: id => store?.listEvents(id) ?? [],
        // Runtime 的步骤流水和主 Journal 在同一个 userData 目录；它是补
        // 「派发意图已落、主事件未到」窗口的唯一证据。
        agentJournal: () => readAgentJournal(path.join(app.getPath('userData'), 'agent-journal.json'))
      });
      // 恢复结论由 Orchestrator 落事件与提示：needs_context_refresh 会发
      // context.refresh.required，这里只负责返回事实，不重复刷日志。
      return recovered;
    },
    // P0-4：暂停/取消也走同一套检查点事务；摘要只来自已落库任务事实。
    pauseCheckpoint: async input => {
      const { store: cps, archive } = checkpointStores();
      return commitPauseCheckpoint(input, { store: cps, archive, journal: store });
    },
    // M2-2 垃圾回收：任务删除后，以它为 owner 的检查点文件与归档段再没人寻得到。
    // 只按 owner 删，不按时间清目录——同基路径下还住着别的任务。
    deleteContextArtifacts: async task => {
      const { store: cps, archive } = checkpointStores();
      return deleteTaskContextArtifacts(cps, archive, taskContextOwner(task));
    },
    // 回收逻辑上线之前删掉的任务，磁盘上留下的归属文件再没人碰（实测 0 条任务对应
    // 11 个归属文件）。启动时按「任务表里查不到」扫一遍，只扫 agent-task。
    reclaimOrphanArtifacts: async liveTaskIds => {
      const { store: cps, archive } = checkpointStores();
      return reclaimOrphanContextArtifacts(cps, archive, liveTaskIds);
    },
    onRecovery: (task, result) => {
      if (result.ledger && result.ledger.needsReconciliation > 0) {
        emit({
          type: 'log',
          at: Date.now(),
          taskId: task.taskId,
          level: 'warn',
          message: `恢复核对：${String(result.ledger.needsReconciliation)} 个写操作没有可核对路径，继续时按未确认处理。`
        });
      }
    }
  });

  // M2-2 垃圾回收：必须在 orchestrator 建好之后、在任何任务能写入之前跑，
  // 否则「任务表里查不到」这个判据会把刚落的检查点当成孤儿。
  await orchestrator.reclaimOrphanArtifacts();

  // The conversation runner gets the workspace hand-off as a function, not an
  // import, so that "does this file depend on the runtime" is answerable by
  // reading its imports.
  const validateTurnSource = async (source: TurnSource): Promise<TurnSource> => {
    if (source.kind === 'web') {
      const found = sourceById(sources, source.id);
      if (!found) throw new Error(`本轮来源不存在：${source.id}`);
      if (!found.enabled) throw new Error(`本轮来源「${found.label}」已全局停用，不能点名`);
      const agent = registry.get(found.id);
      if (!agent) throw new Error(`本轮来源「${found.label}」当前没有可用页面`);
      const status = (await registry.statuses()).find(item => item.id === found.id);
      if (!status || !status.available) {
        throw new Error(
          `本轮来源「${found.label}」当前不可用：${status?.detail ?? '页面未就绪或未登录'}`
        );
      }
      return { kind: 'web', id: found.id, label: found.label };
    }
    if (source.kind === 'cli') {
      const cliId = source.id.startsWith('cli:') ? source.id.slice('cli:'.length) : source.id;
      const agent = cliAnswerAgents.find(item => item.cliId === cliId);
      const view = cliAnswerView(cliId);
      if (!agent || !view) throw new Error(`本轮 CLI 来源不存在：${source.id}`);
      if (!view.enabled) throw new Error(`本轮 CLI 来源「${view.label ?? source.id}」已停用，不能点名`);
      const health = await agent.health();
      if (!health.available) {
        throw new Error(`本轮 CLI 来源「${view.label ?? source.id}」不可用：${health.detail ?? '未探活成功'}`);
      }
      return { kind: 'cli', id: `cli:${cliId}`, label: view.label ?? source.id };
    }
    if (source.kind === 'cloud') {
      const index = source.id.indexOf(':');
      const providerId = index > 0 ? source.id.slice(0, index) : '';
      const model = index > 0 ? source.id.slice(index + 1) : '';
      const provider = cloudCatalog.find(item => item.id === providerId);
      if (!provider || !model) throw new Error(`本轮云端来源不存在：${source.id}`);
      if (/embedding/i.test(model)) throw new Error(`本轮云端来源不是对话模型：${source.id}`);
      if (!apiKeys?.has(providerId)) throw new Error(`本轮云端来源「${provider.label}」还没有配置 Key，不能点名`);
      const agent = extraAgents.find(item => item.id === source.id);
      if (!agent) throw new Error(`本轮云端来源「${provider.label} · ${model}」当前没有可调用成员`);
      const health = await agent.health();
      if (!health.available) {
        throw new Error(`本轮云端来源「${provider.label} · ${model}」当前不可用：${health.detail ?? '模型未探活成功'}`);
      }
      return { kind: 'cloud', id: source.id, label: `${provider.label} · ${model}` };
    }
    const modelId = source.id.startsWith('ollama:') ? source.id.slice('ollama:'.length) : source.id;
    if (!localModels.includes(modelId)) {
      throw new Error(`本轮本地来源不存在或未运行：${modelId}`);
    }
    const localAgent = extraAgents.find(item => item.id === `ollama:${modelId}`);
    if (localAgent) {
      const health = await localAgent.health();
      if (!health.available) {
        throw new Error(`本轮本地来源「${modelId}」当前不可用：${health.detail ?? '本地模型未就绪'}`);
      }
    }
    return { kind: 'local', id: `ollama:${modelId}`, label: modelId };
  };


  /**
   * 换源解析与提交共用同一套来源门禁：先按本轮来源校验可用性，再把执行配置
   * 裁到唯一来源，最后由 `pickPlanningAdapter` 解析出真实适配器。
   *
   * 这里必须核对原生工具能力：只回答的网页来源不能接管工程任务；否则换源会
   * 成功落库，下一条消息才在编排器里失败，用户会误以为换源已生效。
   */
  taskSourceSwitchResolver = async source => {
    const validated = await validateTurnSource(source);
    const config = applyTurnSource(normalizeExecutionConfig({}), validated);
    if (validated.kind === 'web') await ensureChannelSnapshot();
    const lead = await pickPlanningAdapter({
      executionMode: config.executionMode,
      ...(config.leadAgentId ? { plannerAgentId: config.leadAgentId } : {}),
      ...(config.selectedCloudModels ? { selectedCloudModels: config.selectedCloudModels } : {}),
      ...(config.selectedCliAgents ? { selectedCliAgents: config.selectedCliAgents } : {}),
      ...(config.selectedWebChannels !== undefined ? { selectedWebChannels: config.selectedWebChannels } : {}),
      prompt: '',
      permissionPreset: 'workspace-write'
    });
    if (!lead) {
      throw new Error(`目标来源「${validated.label ?? validated.id}」无法作为任务主源：没有解析出可用的规划成员。本轮没有换源。`);
    }
    const expectedId = taskSourceIdFor(validated.kind, validated.id);
    if (lead.id !== expectedId) {
      throw new Error(`目标来源「${validated.label ?? validated.id}」被解析成了另一个来源（${lead.id}）；本轮没有换源。`);
    }
    if (!lead.adapter.runToolSession) {
      throw new Error(`目标来源「${lead.label}」只提供回答，不能执行工程工具；本轮没有换源。`);
    }
    return { sourceId: lead.id, sourceLabel: lead.label, planner: lead.adapter };
  };

  conversations = new ConversationRunner({
    store,
    registry,
    emit: emitConversation,
    workspaces: () => workspaceList?.all() ?? [],
    collaborationMode: () => collaborationModeStore?.get() ?? 'legacy',
    activeRunner: async ({ conversation, question, pool }) => {
      const existing = loadState(store, conversation.conversationId);
      if (existing?.deliverable) {
        return {
          content: existing.deliverable.content,
          stopReason: existing.deliverable.stopReason
        };
      }
      if (existing && needsResume(existing)) {
        saveState(store, conversation.conversationId, recoverState(existing));
        return {
          content: '上次协作在应用重启前中断。已完成的任务不会重跑；未完成任务已标记为中断，请重新发起或继续。',
          stopReason: 'blocked'
        };
      }
      const manager = new ParticipantManager(pool);
      const participants = await manager.list();
      const workspace =
        conversation.workspaceMode === 'engineering'
          ? 'engineering'
          : conversation.workspaceMode === 'knowledge'
            ? 'knowledge'
            : 'general';
      const result = await runCollaboration({
        goal: {
          goalId: conversation.conversationId,
          workspace,
          statement: question,
          constraints: [],
          acceptance: [],
          createdAt: Date.now()
        },
        participants,
        manager
      });
      saveState(store, conversation.conversationId, result.state);
      return {
        content: result.deliverable.content,
        stopReason: result.deliverable.stopReason,
        answers: result.state.observations
          .filter(item => item.status === 'done' && item.text)
          .map(item => ({ participantId: item.participantId, text: item.text ?? '' }))
      };
    },
    onShadowPlan: ({ conversationId, plan }) => {
      collaborationMetrics?.record({
        planned: true,
        covered: plan.tasks.length > 0,
        tasks: plan.tasks.length,
        simple: plan.tasks.length <= 2
      });
      fs.appendFile(
        path.join(app.getPath('userData'), 'collaboration-shadow.jsonl'),
        `${JSON.stringify({ at: Date.now(), conversationId, plan })}\n`,
        () => {}
      );
    },
    validateTurnSource,
    poolFor: (config, base, conversation, turnSource) => {
      const selection = selectParticipants(config, registry.list(), extraAgents, cliAnswerAgents);
      return new ExecutionPool(
        base,
        extraAgents,
        selection.answerIds,
        selection.executorIds,
        cliAnswerAgents,
        contextStateFor,
        conversation && turnSource
          ? {
              contextFor: agentId => agentId === turnSource.id
                ? sameSourceContext(store.listMessages(conversation.conversationId), agentId)
                : [],
              sessionFor: agentId => conversation.sourceSessions?.[agentId],
              saveSession: (agentId, sessionId) => {
                conversation.sourceSessions = { ...(conversation.sourceSessions ?? {}), [agentId]: sessionId };
                store.upsertConversation(conversation);
              }
            }
          : undefined
      );
    },
    executorIdsFor: config =>
      selectParticipants(config, registry.list(), extraAgents, cliAnswerAgents).executorIds,
    /**
     * 专家常驻、技能按场景加载，拼出来的 system 段只给工程空间第一意见。
     * 知识空间、网页通道、汇总与裁决都拿不到它们（buildEngineeringExpertise
     * 在非 engineering 时直接返回空）。
     */
    expertiseFor: ({ workspaceMode, question }) => {
      const { state, disabled } = currentExpertise();
      return buildEngineeringExpertise({ workspaceMode, question, state, disabled });
    },
    /**
     * 「＋ · 添加文件」的正文读取，走能力注册表。
     *
     * 不直接调 `attachFiles`：`file.attach` 在设置里可以停用，停用时要给出
     * 「能力插件已停用」这句明确报错，而不是这条提问悄悄少了几份附件。
     */
    readAttachments: async paths => {
      if (!attachmentReader) throw new Error('附件读取还没初始化，这一问没有发出文件内容。');
      return attachmentReader(paths);
    },
    generationFor: async root => codeIndexService?.generation(root) ?? null,
    /**
     * 工程空间的路由判定：模型主导（本地/云端/混合）时由模型判，网页主导按规则。
     * 只回一个标签，不读文件、不执行；判不了就返回 null，让规则兜底。
     */
    routeWithModel: routeEngineeringWithModel,
    /**
     * 工程空间「模型直答」的候选名单（2026-11-08 用户裁决：工程模式不优先问
     * 网页，读取本地由模型做）。这里必须带真实的可用性：没启动的 Ollama 和
     * 没配 Key 的云端模型都在 executorIds 里，直接拿名单去问只会得到一条
     * 报错，用户看到的就是「模型不能用」而不是「网页读不了本地文件」。
     */
    modelMembers: async config => {
      const selection = selectParticipants(config, registry.list(), extraAgents, cliAnswerAgents);
      const members = extraAgents.filter(agent => selection.executorIds.has(agent.id));
      const health = async (agent: { health(): Promise<{ available: boolean; detail?: string }> }) => {
        let available = false;
        let detail: string | undefined;
        try {
          const status = await agent.health();
          available = status.available;
          detail = status.detail;
        } catch (error) {
          detail = error instanceof Error ? error.message : String(error);
        }
        return { available, detail };
      };
      const models = await Promise.all(
        members.map(async agent => ({
          agentId: agent.id,
          label: agent.label,
          kind: (agent.sourceType === 'cloud' ? 'cloud' : 'local') as 'local' | 'cloud',
          ...(await health(agent))
        }))
      );
      // CLI 属云端一类：云端档下也进工程编排名单（2026-11-15 裁决「可以主导、
      // 可以回答、可以辩论」）。不进的话，这台机器上没有一个能用的 API 模型时，
      // 工程空间连普通问答都发不出去——真机 403 区域限制就是这个结果。
      // 名单仍按 selectParticipants 的 executors 过滤：本地档不含 CLI。
      const cli = await Promise.all(
        cliAnswerAgents
          .filter(agent => selection.executorIds.has(agent.id))
          .map(async agent => ({
            agentId: agent.id,
            label: agent.label,
            kind: 'cloud' as const,
            cli: true as const,
            ...(await health(agent))
          }))
      );
      return [...models, ...cli];
    },
    /**
     * V2.1 Model Router：把「这一轮用哪些模型、为什么」在提问之前算出来。
     *
     * 只读当前可用成员，不主动探活：探活会给每个页面发一次探测，而这条路
     * 每条消息都会走一遍。降级判断依赖的是「注册表里有没有」，真正的可用性
     * 仍由提问链路自己报错，两件事不能混。
     */
    modelRoute: ({ config, taskKind }) =>
      routeModels({
        taskKind,
        executionMode: config.executionMode,
        available: {
          web: registry.list().map(agent => agent.id),
          local: extraAgents.filter(agent => agent.sourceType === 'local').map(agent => agent.id),
          // 只列已配置 Key 的云端模型：没 Key 的 OpenAI 等不算「可用」，
          // 否则路由 executors 会把它们写进本轮名单。
          cloud: extraAgents
            .filter(agent =>
              agent.sourceType === 'cloud' &&
              Boolean(apiKeys?.has(agent.provider.id))
            )
            .map(agent => agent.id),
          // 第三类回答源：开着的 CLI 会跟网页一起被问，路由说明里要如实写。
          cli: enabledCliAgentIds().map(id => `cli:${id}`)
        },
        selectedWebChannels: config.selectedWebChannels,
        selectedCloudModels: config.selectedCloudModels,
        selectedCliAgents: config.selectedCliAgents,
        leadAgentId: config.leadAgentId
      }),
    restoreThreads: restoreThreadViews,
    prepareWebViews: ensureEnabledViews,
    channelStatuses: async () => {
      const statuses = await registry.statuses();
      lastChannelStatuses = statuses;
      lastChannelSnapshotAt = Date.now();
      return statuses;
    },
    trace: {
      recorder: conversationId => new TraceRecorder(traceStore, conversationId, emitConversation),
      remove: conversationId => traceStore.remove(conversationId),
      closeOpenTurns: conversationId => traceStore.closeOpenTurns(conversationId)
    },
    isPageChannel: agentId => registry.get(agentId) !== undefined,
    agentSource: agentId => {
      const extra = extraAgents.find(agent => agent.id === agentId);
      if (extra) return extra.sourceType;
      if (cliAnswerAgents.some(agent => agent.id === agentId)) return 'cli';
      return registry.get(agentId) ? 'web' : undefined;
    },
    /**
     * 显示名。CLI 与本地/云端模型都不在网页注册表里，只查注册表的话状态条
     * 与失败提示会显示 `cli:qoder` 这种 id。
     */
    agentLabel: agentId =>
      extraAgents.find(agent => agent.id === agentId)?.label ??
      cliAnswerAgents.find(agent => agent.id === agentId)?.label ??
      registry.get(agentId)?.label,
    /** 「停止等待」：CLI 掐自己的进程，网页取消页面等待。 */
    cancelAgent: agentId => {
      const cli = cliAnswerAgents.find(agent => agent.id === agentId);
      if (cli) {
        cli.cancelAll();
        return;
      }
      registry.cancelAll(agentId);
    },
    fusionEnabled: true,
    // 会话内辩论：归属方式决定用哪一类成员；这里只负责起一场、等它跑完、
    // 把轮次记录交回 runner。混合择一由 runner 的纯规则完成，不再借本地模型。
    runDebate: async input => {
      if (!debates) return null;
      // 执行名单是按配置算的，不代表此刻真的可用：没配 Key 的云端模型也在名单里。
      // 用它去辩会得到一条「辩论跑了 2 轮」但只有一个人说话的假记录，所以先按
      // health() 筛一遍；不足两位就如实不辩。
      const candidates = await debateCandidates();
      const available = new Set(candidates.filter(item => item.available).map(item => item.id));
      const debaters = input.debaters.filter(id => available.has(id));
      // 归属规则：一个人也能主导（自辩），只有真的一个可用成员都没有才不辩。
      if (debaters.length === 0) return null;
      const labelOf = (agentId: string) =>
        extraAgents.find(agent => agent.id === agentId)?.label ?? agentId;
      // 与手动辩论共用同一套计划生成：归属方式决定只用哪一类成员，网页方式
      // 的 webOnly 会让编排器把交锋材料拼进用户消息，而不是拉本地模型补位。
      //
      // 例外：工程空间的多 agent 编排（2026-11-08 裁决）本地 + 云端模型同场，
      // 归属收敛会把其中一类剔掉，所以这里直接组一份「名单即计划」的
      // LeadPlan，跳过 planLead。网页成员不进交锋（webOnly 为空），它们第一
      // 轮的并列意见已经作为 seed 交给模型读了。知识空间仍然走 planLead。
      const plan: LeadPlan = input.orchestration
        ? {
            lead: {
              mode: normalizeLeadMode(input.effectiveMode),
              agentId: input.lead.agentId,
              label: input.lead.label,
              reason: input.orchestration.reason,
              drivenBy: 'orchestrator'
            },
            openingSpeakers: [...debaters],
            debaters: [...debaters],
            participants: [...debaters],
            webOnly: [],
            reason: input.orchestration.reason,
            warnings: input.orchestration.warnings,
            excluded: []
          }
        : planLead({
            mode: input.effectiveMode,
            strategy: normalizeDebateConfig({}).strategy,
            candidates,
            selected: debaters,
            leadAgentId: input.lead.agentId
          });
      // 会话内网页主导：三家网页刚答过用户问题，别把同一句原话再问一遍、
      // 也别让三个页面各写三轮独立文本（每轮都要等最慢的那个）。基准观点
      // 直接注入第一轮，质疑与回应由主导人一个页面完成。
      if (input.effectiveMode === 'web' && input.seeds.length > 0) {
        plan.warnings.push('会话内网页主导：基准观点取本轮全部回答（网页 / 模型 / CLI，各带来源标签；不再重复提问），质疑与回应由主导人一个页面完成');
      }
      const singleModel = plan.participants.length === 1;
      const state = debates.start(
        input.question,
        {
          // 会话里这一场用哪种策略，由研究设置里选的来；没选过就是真理发现。
          strategy: input.debateStrategy ?? 'truth',
          // 三步各一轮：独立表态 → 质疑 → 回应修订。两轮的话「回应」那一轮
          // 根本不存在，AC-06 要求的决策就永远记不到。
          // 单模型自辩只跑一轮：同一模型连续三轮会长时间只有「运行中」，
          // 且没有第二方可供修订；一轮自质疑足够暴露问题。
          maxRounds: singleModel ? 1 : 3,
          participants: plan.participants,
          convergenceStop: true,
          leadMode: input.mode,
          seed: {
            positions: input.seeds.map(seed => `【${seed.label}】\n${seed.text}`),
            topics: input.topics,
            ...(input.effectiveMode === 'web'
              ? { entries: input.seeds.map(seed => ({ agentId: seed.agentId, label: seed.label, text: seed.text })) }
              : {})
          },
          // 会话内辩论的预算：单次 60 秒、整场 2.5 分钟、同时问 3 位。
          // 任务书原值是 4 分钟，但会话里前面还有第一轮和汇总；4 分钟辩论再
          // 加 2 分钟最终意见，用户会以为卡死。收敛停止照常生效，真的需要
          // 更多轮的手动辩论仍走 120 秒 / 3 分钟那一档。
          budget: {
            stageTimeoutMs: singleModel ? 45_000 : 60_000,
            totalMs: singleModel ? 60_000 : 150_000,
            maxConcurrency: 3
          }
        },
        input.conversationId,
        plan,
        'conversation'
      );
      // 辩论最长 4 分钟。等待期间每 3 秒把轮次报回去，界面上的「汇总中」
      // 才有内容可看——否则一直显示同一句话，用户以为卡死。
      const engine = debates;
      const progressTimer = setInterval(() => {
        const current = engine.get(state.debateId);
        if (!current) return;
        input.onProgress?.({
          rounds: current.rounds.length,
          status: current.status,
          ...(current.stopReason ? { stopReason: current.stopReason } : {}),
          snapshot: [...current.rounds, ...(current.runningRound ? [current.runningRound] : [])].map(round => ({
            index: round.index,
            phase: round.phase ?? '',
            ...(round.pending && round.pending.length > 0 ? { pending: round.pending } : {}),
            messages: round.messages.map(message => ({
              author: message.agentId,
              kind: message.kind,
              text: message.text.length > 1200 ? `${message.text.slice(0, 1200)}…` : message.text,
              ...(message.reasoning ? { reasoning: message.reasoning } : {})
            }))
          }))
        });
      }, 3000);
      let done;
      try {
        done = await debates.waitFor(state.debateId, 240_000);
      } finally {
        clearInterval(progressTimer);
      }
      if (!done) return null;
      return {
        debateId: done.debateId,
        status: done.status,
        rounds: done.rounds.map(round => ({
          index: round.index,
          messages: round.messages.map(message => ({
            author: labelOf(message.agentId),
            kind: message.kind,
            text: message.text,
            ...(message.reasoning ? { reasoning: message.reasoning } : {}),
            agentId: message.agentId,
            createdAt: message.createdAt,
            ...(typeof message.startedAt === 'number' ? { startedAt: message.startedAt } : {}),
            ...(typeof message.endedAt === 'number' ? { endedAt: message.endedAt } : {})
          })),
          failures: round.failures,
          startedAt: round.startedAt,
          ...(round.endedAt !== undefined ? { endedAt: round.endedAt } : {})
        }))
      };
    },
    // 会话里发起的辩论属于这条会话：删会话就一起删，不留孤儿记录。
    deleteDebatesFor: conversationId => {
      if (!debates) return;
      for (const state of debates.list()) {
        if (state.conversationId === conversationId) debates.remove(state.debateId);
      }
    },
    verdictFor: conversationId => verdictByConversation.get(conversationId) ?? null,
    onCollaborationRecord: record => {
      const index = collaborationRecords.findIndex(item => item.taskId === record.taskId);
      if (index >= 0) collaborationRecords[index] = record;
      else collaborationRecords.push(record);
    },
    submitWorkspace: async input => {
      // 云端/本地主导不需要网页探活；旧逻辑每次转交都 statuses() 一遍页面，
      // 「已判定为工程任务」之后再空等数秒。
      // 按这一轮的真实配置挑人：模型优先，云端档没有可用模型时用 CLI 主导；
      // 网页档与混合档无模型/CLI 时，必须按本轮勾选的网页源过门禁。
      const executionConfig =
        input.executionConfig ??
        normalizeExecutionConfig({
          ...(input.executionMode ? { executionMode: input.executionMode } : {}),
          ...(input.selectedCloudModels ? { selectedCloudModels: input.selectedCloudModels } : {}),
          ...(input.plannerAgentId ? { leadAgentId: input.plannerAgentId } : {})
        });
      const mode = executionConfig.executionMode;
      const singleModel = executionConfig.collaborationProfile === 'single-model';
      if (singleModel && requiresMultiView(input.prompt)) {
        throw new Error(
          '本轮原文明确要求多视角/多个模型，但当前设置为单模型执行（会关闭辩论、方案模型评审与执行后模型审核）。' +
          '请切回“现有协作”后重新提交，或删去多视角要求；系统不会静默降成单视角。'
        );
      }
      if (mode === 'web' || mode === 'hybrid') await ensureChannelSnapshot();
      const lead = await pickPlanningAdapter({
        executionMode: mode,
        ...(input.plannerAgentId ?? executionConfig.leadAgentId
          ? { plannerAgentId: input.plannerAgentId ?? executionConfig.leadAgentId }
          : {}),
        ...(input.selectedCloudModels ?? executionConfig.selectedCloudModels
          ? { selectedCloudModels: input.selectedCloudModels ?? executionConfig.selectedCloudModels }
          : {}),
        ...(executionConfig.selectedCliAgents !== undefined ? { selectedCliAgents: executionConfig.selectedCliAgents } : {}),
        ...(executionConfig.selectedWebChannels !== undefined ? { selectedWebChannels: executionConfig.selectedWebChannels } : {}),
        prompt: input.prompt,
        ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
        ...(input.permissionPreset ? { permissionPreset: input.permissionPreset } : {}),
        ...(executionConfig.strategy ? { strategy: executionConfig.strategy } : {})
      });
      if (!lead) {
        const named = [...new Set([
          ...(executionConfig.selectedCloudModels ?? []),
          ...(executionConfig.selectedCliAgents ?? []),
          ...(executionConfig.leadAgentId ? [executionConfig.leadAgentId] : [])
        ])].join('、');
        throw new Error(
          `${mode === 'cloud' ? '云端' : mode === 'local' ? '本地' : '网页'} Planner 不可用` +
            (named ? `（${named}）` : '') +
            '：本轮勾选的源均不可用；不会改用网页、其他模型或未勾选 CLI。'
        );
      }
      const candidates = singleModel ? [] : planningCandidates({ mode, config: executionConfig, leadId: lead.id });
      const executionPolicy = effectivePolicyForTask(
        executionConfig.collaborationProfile,
        lead.id,
        'submission'
      );
      const task = await orchestrator.submit({
        prompt: input.prompt,
        permissionPreset: input.permissionPreset as PermissionPreset,
        workspaceRoot: input.workspaceRoot,
        ...(input.conversationId ? { conversationId: input.conversationId } : {}),
        ...(input.sourceFacts ? { sourceFacts: [...input.sourceFacts] } : {}),
        ...(input.acceptedConversationPlan ? { acceptedConversationPlan: input.acceptedConversationPlan } : {}),
        planDebate: input.planDebate,
        expertise: input.expertise,
        ...(input.skillIds && input.skillIds.length > 0 ? { skillIds: input.skillIds } : {}),
        collaborationPlan: input.collaborationPlan,
        planners: [lead],
        collaborationCandidates: singleModel || mode === 'web' || lead.id.startsWith('web:') ? [] : candidates,
        debateAgentIds: singleModel ? [lead.id] : [lead.id, ...candidates.map(candidate => candidate.id)],
        ...(executionPolicy ? { executionPolicy } : {})
      });
      if (lead.selectionReason) {
        emit({
          type: 'log', at: Date.now(), taskId: task.taskId, level: 'info',
          message: `主导选择：${lead.selectionReason}`
        });
      }
      if (executionPolicy) {
        emit({
          type: 'log', at: Date.now(), taskId: task.taskId, level: 'info',
          message: `执行策略：${executionPolicy.profile === 'single-model' ? '单模型' : '现有协作'} · 主源 ${executionPolicy.selectedSourceId} · 来源 ${executionPolicy.origin}` +
            (singleModel
              ? '；已关闭旁听、协作咨询、方案模型评审/辩论、执行后模型审核与额外协作者'
              : '') +
            (singleModel && input.planDebate === 'on'
              ? '；旧“评审与辩论=开启”被单模型策略覆盖'
              : '')
        });
      }
      return task;
    }
  });

  // A turn that was running when the last process ended has nobody left to
  // finish it. Marking it interrupted here — before any window can show it — is
  // the difference between "上次没做完" and an eternal 「思考中」.
  conversations.reconcile();

  // Handlers, the agent process and the event sink all have to exist before any
  // renderer does. They used to be registered inside createWindow() *after*
  // `await loadURL('https://chat.deepseek.com/')`, so on a slow network the UI
  // mounted first and its opening calls (platform, permission, history, status)
  // all failed with "No handler registered" — leaving the window permanently
  // blank of state while the webview looked fine.
  registerIpc();
  startAgentProcess();
  setAgentEventSink(event => emit(event));
  // 终端输出从 Runtime 一路推到两个窗口；主进程只转发，不解析内容。
  setTerminalSink(event => {
    if (win && !win.isDestroyed()) win.webContents.send('terminal:data', event);
    // 每个会话只推给它自己的窗口，不让 A 会话的输出出现在 B 的窗口里。
    const own = terminalWindows.get(event.sessionId);
    if (own && !own.isDestroyed()) own.webContents.send('terminal:data', event);
  });
  // 会话被结束：界面立刻退出面板，不等下一次轮询；CLI 映射同时清掉。
  setTerminalEndedSink(sessionId => {
    for (const [cliId, session] of cliSessions) {
      if (session === sessionId) cliSessions.delete(cliId);
    }
    if (win && !win.isDestroyed()) win.webContents.send('terminal:ended', sessionId);
  });
  // 设置里开着的 CLI 在应用启动时各自开一个窗口；关着的不起进程。
  void bootstrapCliTerminals().catch(() => undefined);

  /**
   * Runtime 拿不到会话库、设置状态与定时存储。这里的桥只认显式登记的能力，
   * 其余明确报错——不是给 Runtime 开一个任意调用主进程的后门。
   */
  const scheduleStore = new ScheduleStore(path.join(app.getPath('userData'), 'schedules.json'));
  let idSeq = 0;
  const nextId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${++idSeq}`;

  const requireConversation = (conversationId: string | undefined) => {
    if (!conversationId) throw new Error('这次执行没有关联会话，无法使用会话级能力');
    const conversation = store.getConversation(conversationId);
    if (!conversation) throw new Error('会话不存在或已删除');
    return conversation;
  };

  const lspDiagnosticsTimeoutMs = Number(process.env.THINKFUSION_LSP_DIAGNOSTICS_TIMEOUT_MS) || 15_000;
  lspRegistry = new LspProviderRegistry(
    [
      new TypeScriptProvider([path.join(app.getAppPath(), 'node_modules', 'typescript', 'lib', 'tsserver.js')]),
      new JavaProvider({
        dataDir: path.join(app.getPath('userData'), 'jdtls-workspaces'),
        diagnosticsTimeoutMs: lspDiagnosticsTimeoutMs
      }),
      new PythonProvider({
        diagnosticsTimeoutMs: lspDiagnosticsTimeoutMs
      })
    ],
    new GenericLspProvider({
      configPath: process.env.THINKFUSION_LSP_SERVERS
        || path.join(app.getPath('userData'), 'lsp-servers.json'),
      diagnosticsTimeoutMs: lspDiagnosticsTimeoutMs
    })
  );
  snapshotStore = new SnapshotStore(path.join(app.getPath('userData'), 'snapshots'));
  codeIntelligenceConfigStore = new CodeIntelligenceConfigStore(path.join(app.getPath('userData'), 'code-intelligence.json'));
  codeIntelligenceConfig = codeIntelligenceConfigStore.read(apiKeys?.has('code-intelligence') ?? false);
  const external = buildCodeIntelligenceExternal(codeIntelligenceConfig);
  managedNeo4j = buildManagedNeo4j(codeIntelligenceConfig);
  if (managedNeo4j && codeIntelligenceConfig.autoStart) {
    void managedNeo4j.start().catch(error => {
      console.warn('Managed Neo4j 启动失败：', error instanceof Error ? error.message : error);
    });
  }
  codeIndexService = new CodeIndexService(path.join(app.getPath('userData'), 'code-index.sqlite'), {
    // 必须传同一个记忆单例：让 CodeIndexPanel 的写入进 memory.sqlite，
    // 而不是各建一个 MemoryService（两份 settings 会互相覆盖）。
    ...(memoryService ? { memory: memoryService } : {}),
    embedder: {
      embed: async texts => {
        if (!embeddingService) throw new Error('EMBEDDING_UNAVAILABLE：embedding 未初始化');
        return embeddingService.embed({ texts });
      }
    },
    ...(external ? { external } : {})
  });
  embeddingService = new EmbeddingService({
    hasCloudKey: () => (apiKeys?.list().length ?? 0) > 0,
    resolveCloud: providerId => {
      const preset = CLOUD_PRESETS.find(item => item.id === providerId);
      const baseUrl = cloudConfigs?.get(providerId)?.baseUrl ?? preset?.baseUrl;
      const key = apiKeys?.get(providerId);
      return baseUrl && key ? { baseUrl, key } : null;
    }
  });

  /** 把工具传来的相对路径钉在授权根内；越界一律拒绝。 */
  const resolveInsideRoot = (root: string, relative: string): string => {
    const abs = path.resolve(root, relative);
    const rel = path.relative(root, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`${relative} 不在工作区内`);
    return abs;
  };

  setMainCallHandler(async (id, rawArgs, context) => {
    const conversationId = context.conversationId;

    if (id === 'code.search') {
      const args = (rawArgs ?? {}) as {
        root?: unknown;
        query?: unknown;
        mode?: unknown;
        limit?: unknown;
        context?: unknown;
      };
      if (typeof args.root !== 'string' || !args.root) throw new Error('code.search 缺少工作区根目录');
      if (typeof args.query !== 'string' || !args.query.trim()) throw new Error('code.search 需要 query');
      if (!codeIndexService) throw new Error('代码索引未初始化');
      const root = args.root;
      const mode = args.mode === 'CODE' || args.mode === 'MEMORY' || args.mode === 'HYBRID' ? args.mode : undefined;
      const limit = typeof args.limit === 'number' ? args.limit : undefined;
      const summary = await codeIndexService.summary(root);
      if (summary.generation === null) await codeIndexService.index(root);
      const result = await codeIndexService.retrieve(root, args.query.trim(), { ...(mode ? { mode } : {}), ...(limit ? { limit } : {}) });
      if (args.context === true) {
        const context = await codeIndexService.context(root, args.query.trim(), 6000);
        return { ...result, context: context.text, contextMeta: { used: context.used, omitted: context.omitted, stale: context.stale } };
      }
      return result;
    }

    if (id === 'code.team.run') {
      const args = (rawArgs ?? {}) as {
        task?: unknown;
        files?: unknown;
        members?: unknown;
        maxParallel?: unknown;
        root?: unknown;
      };
      if (typeof args.task !== 'string' || !args.task.trim()) throw new Error('code.team.run 需要 task');
      if (typeof args.root !== 'string' || !args.root) throw new Error('code.team.run 缺少工作区根目录');
      const root = args.root;
      const candidates = await debateCandidates();
      // 多 Agent 编码要读文件：CLI 的回答链没有读文件工具，不进这一组。
      const api = candidates.filter(item => item.type !== 'web' && !item.cli && item.available);
      const requested = Array.isArray(args.members)
        ? args.members.filter((item): item is string => typeof item === 'string')
        : [];
      const members = requested.length > 0
        ? requested
        : api.slice(0, Math.min(Math.max(Number(args.maxParallel) || 4, 1), 4)).map(item => item.id);
      const known = new Set(api.map(item => item.id));
      const unknown = members.filter(item => !known.has(item));
      if (members.length === 0) throw new Error('没有可用的 API 成员；多 Agent 编码需要本地/云端模型');
      if (unknown.length > 0) throw new Error(`不可用或不存在的成员：${unknown.join('、')}`);
      const files = Array.isArray(args.files)
        ? args.files.filter((item): item is string => typeof item === 'string')
        : [];
      return runCodingTeam(
        {
          task: args.task.trim(),
          files,
          members,
          maxParallel: Number(args.maxParallel) || 4,
          root
        },
        {
          ask: (agentId, task) => {
            const extra = extraAgents.find(agent => agent.id === agentId);
            return extra ? extra.ask(task) : registry.ask(agentId, task);
          },
          readFile: async absolute => {
            const relative = path.relative(root, absolute);
            if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
            try {
              const content = await fs.promises.readFile(absolute, 'utf8');
              if (Buffer.byteLength(content, 'utf8') > 2 * 1024 * 1024) return null;
              return { content, sha256: createHash('sha256').update(content, 'utf8').digest('hex') };
            } catch {
              return null;
            }
          }
        }
      );
    }

    if (id === 'code.impact') {
      const args = (rawArgs ?? {}) as { root?: unknown; path?: unknown; line?: unknown; character?: unknown };
      if (typeof args.root !== 'string' || typeof args.path !== 'string') throw new Error('code.impact 需要 root 与 path');
      const line = Number(args.line);
      const character = Number(args.character);
      if (!Number.isInteger(line) || line < 1 || !Number.isInteger(character) || character < 1) {
        throw new Error('line/character 必须是 1-based 整数');
      }
      const file = resolveInsideRoot(args.root, args.path);
      const client = lspRegistry?.get(args.root, file);
      if (!client) throw new Error(lspRegistry?.unavailableReason(file, args.root) ?? 'LSP_UNAVAILABLE：没有可用的语言服务');
      return buildImpact(client, args.root, file, { line, character }, path.join(app.getPath('userData'), 'code-index'));
    }

    if (id === 'code.ast') {
      const args = (rawArgs ?? {}) as { root?: unknown; path?: unknown; max?: unknown };
      if (typeof args.root !== 'string' || typeof args.path !== 'string') throw new Error('code.ast 需要 root 与 path');
      const ts = await loadTypeScript();
      if (!ts) throw new Error('AST_UNAVAILABLE：没有找到 typescript 包');
      const file = resolveInsideRoot(args.root, args.path);
      if (!/\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(file)) throw new Error('AST_UNAVAILABLE：这个文件不是 TypeScript/JavaScript');
      const text = await fs.promises.readFile(file, 'utf8');
      const max = typeof args.max === 'number' ? Math.min(Math.max(Math.floor(args.max), 1), 500) : 200;
      return summarizeAst(ts, file, text, max);
    }

    if (id === 'code.context') {
      const args = (rawArgs ?? {}) as { root?: unknown; path?: unknown; line?: unknown; character?: unknown; max?: unknown };
      if (typeof args.root !== 'string' || typeof args.path !== 'string') throw new Error('code.context 需要 root 与 path');
      const file = resolveInsideRoot(args.root, args.path);
      const client = lspRegistry?.get(args.root, file);
      if (!client) throw new Error(lspRegistry?.unavailableReason(file, args.root) ?? 'LSP_UNAVAILABLE：没有可用的语言服务');
      const line = Number(args.line);
      const character = Number(args.character);
      const position = Number.isInteger(line) && line > 0 && Number.isInteger(character) && character > 0
        ? { line, character }
        : undefined;
      const max = typeof args.max === 'number' ? Math.min(Math.max(Math.floor(args.max), 1), 500) : 200;
      return buildCodeContext(client, args.root, file, position, max);
    }

    if (id === 'code.definition' || id === 'code.references' || id === 'code.symbols' || id === 'code.hover') {
      const args = (rawArgs ?? {}) as {
        root?: unknown; path?: unknown; line?: unknown; character?: unknown; max?: unknown;
      };
      if (typeof args.root !== 'string' || typeof args.path !== 'string') {
        throw new Error(`${id} 需要 root 与 path`);
      }
      const file = resolveInsideRoot(args.root, args.path);
      const client = lspRegistry?.get(args.root, file);
      if (!client) throw new Error(lspRegistry?.unavailableReason(file, args.root) ?? 'LSP_UNAVAILABLE：没有可用的语言服务');
      if (id === 'code.symbols') {
        const max = typeof args.max === 'number' ? Math.min(Math.max(Math.floor(args.max), 1), 500) : 200;
        return client.symbols(file, max);
      }
      const line = Number(args.line);
      const character = Number(args.character);
      if (!Number.isInteger(line) || line < 1 || !Number.isInteger(character) || character < 1) {
        throw new Error('line/character 必须是 1-based 整数');
      }
      const position = { file, line, character };
      if (id === 'code.definition') return client.definition(position);
      if (id === 'code.references') return client.references(position);
      return client.hover(position);
    }

    if (id === 'snapshot.capture') {
      const args = (rawArgs ?? {}) as { root?: unknown; taskId?: unknown; path?: unknown };
      if (typeof args.root !== 'string' || typeof args.taskId !== 'string' || typeof args.path !== 'string') {
        throw new Error('snapshot.capture 需要 root / taskId / path');
      }
      snapshotStore?.capture(args.root, args.taskId, args.path);
      return { captured: args.path };
    }

    if (id === 'snapshot.revert') {
      const args = (rawArgs ?? {}) as { taskId?: unknown };
      if (typeof args.taskId !== 'string') throw new Error('snapshot.revert 需要 taskId');
      return snapshotStore?.revert(args.taskId) ?? { taskId: args.taskId, restored: [], removed: [], failed: [] };
    }

    if (id === 'code.diagnostics.lsp') {
      const args = (rawArgs ?? {}) as { root?: unknown; path?: unknown; paths?: unknown };
      if (typeof args.root !== 'string') throw new Error('code.diagnostics.lsp 需要 root');
      const relative = [
        ...(typeof args.path === 'string' ? [args.path] : []),
        ...(Array.isArray(args.paths) ? args.paths.filter((item): item is string => typeof item === 'string') : [])
      ].slice(0, 50);
      if (relative.length === 0) throw new Error('LSP_UNAVAILABLE：没有指定要检查的文件');
      const files = relative.map(item => resolveInsideRoot(args.root as string, item));
      // 同一次调用可能混着 .ts 与 .java：按客户端分组，各问各的语言服务，
      // 不再拿第一个文件的客户端去解析全部文件。
      const grouped = new Map<LanguageServerClient, string[]>();
      for (const file of files) {
        const client = lspRegistry?.get(args.root as string, file);
        if (!client) {
          throw new Error(lspRegistry?.unavailableReason(file, args.root) ?? 'LSP_UNAVAILABLE：没有可用的语言服务');
        }
        const list = grouped.get(client) ?? [];
        list.push(file);
        grouped.set(client, list);
      }
      const issues: Awaited<ReturnType<LanguageServerClient['diagnostics']>> = [];
      for (const [client, list] of grouped) {
        for (const file of list) issues.push(...(await client.diagnostics(file)));
      }
      const sources = [...grouped.keys()].map(client => client.source);
      return {
        root: args.root,
        source: sources.join('+'),
        files: relative,
        issues,
        counts: {
          errors: issues.filter(item => item.severity === 'error').length,
          warnings: issues.filter(item => item.severity === 'warning').length
        }
      };
    }

    if (id === 'session.search') {
      const args = (rawArgs ?? {}) as { query?: unknown; limit?: unknown; conversationId?: unknown };
      const query = typeof args.query === 'string' ? args.query : '';
      if (!query.trim()) throw new Error('session.search 需要 query');
      const conversationsForSearch = store.listConversations().map(conversation => ({
        conversationId: conversation.conversationId,
        title: conversation.title,
        updatedAt: conversation.updatedAt,
        messages: store.listMessages(conversation.conversationId).map(message => ({
          role: String(message.role),
          text: message.text,
          at: message.at
        }))
      }));
      return searchSessions({
        query,
        conversations: conversationsForSearch,
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        ...(typeof args.conversationId === 'string' ? { conversationId: args.conversationId } : {})
      });
    }

    if (id === 'mcp.client.call') {
      if (!mcpClientManager) throw new Error('对内 MCP 服务未初始化');
      const args = (rawArgs ?? {}) as {
        serverId?: unknown;
        tool?: unknown;
        arguments?: unknown;
        __rootDir?: unknown;
        __mode?: unknown;
      };
      if (typeof args.serverId !== 'string' || !args.serverId) throw new Error('mcp.call 需要 serverId');
      if (typeof args.tool !== 'string' || !args.tool) throw new Error('mcp.call 需要 tool');
      if (args.arguments !== undefined && (args.arguments === null || typeof args.arguments !== 'object' || Array.isArray(args.arguments))) {
        throw new Error('mcp.call 的 arguments 必须是对象');
      }
      return mcpClientManager.callTool(
        args.serverId,
        args.tool,
        (args.arguments ?? {}) as Record<string, unknown>,
        {
          ...(typeof args.__rootDir === 'string' && args.__rootDir ? { rootDir: args.__rootDir } : {}),
          ...(args.__mode === 'read' ? { mode: 'read' as const } : { mode: 'write' as const })
        }
      );
    }

    if (id === 'plugin.inspect') {
      const args = (rawArgs ?? {}) as { id?: unknown };
      const views = describeCapabilities(disabledCapabilities(), [
        ...RUNTIME_CAPABILITY_IDS,
        ...mainCapabilities.ids()
      ]);
      if (typeof args.id === 'string' && args.id) {
        const found = views.find(item => item.id === args.id);
        if (!found) throw new Error(`清单里没有这个能力：${args.id}`);
        return found;
      }
      return {
        total: views.length,
        enabled: views.filter(item => item.enabled).length,
        items: views.map(item => ({
          id: item.id,
          host: item.host,
          kind: item.kind,
          permission: item.permission,
          enabled: item.enabled,
          registered: item.registered
        }))
      };
    }

    // --- 目标 -------------------------------------------------------------
    if (id === 'goal.create') {
      const args = (rawArgs ?? {}) as { text?: unknown };
      const text = typeof args.text === 'string' ? args.text.trim() : '';
      if (!text) throw new Error('目标需要一句说明');
      const conversation = requireConversation(conversationId);
      if (conversation.goal && conversation.goal.status === 'active') {
        throw new Error('这个会话已有进行中的目标，先完成或标记受阻，再建新目标');
      }
      const goal = { text, status: 'active' as const, updatedBy: 'model' as const, updatedAt: Date.now() };
      store.upsertConversation({ ...conversation, goal });
      emitConversation({ type: 'conversation.updated', at: Date.now(), conversation: { ...conversation, goal } });
      return goal;
    }

    if (id === 'goal.get') {
      const conversation = requireConversation(conversationId);
      return conversation.goal ?? null;
    }

    if (id === 'goal.update') {
      const args = (rawArgs ?? {}) as { status?: unknown; note?: unknown };
      if (args.status !== 'active' && args.status !== 'blocked' && args.status !== 'done') {
        throw new Error('goal.update 只接受 active / blocked / done');
      }
      const conversation = requireConversation(conversationId);
      if (!conversation.goal) throw new Error('这个会话还没有目标');
      const goal: NonNullable<typeof conversation.goal> = {
        ...conversation.goal,
        status: args.status,
        updatedBy: 'model',
        updatedAt: Date.now()
      };
      store.upsertConversation({ ...conversation, goal });
      emitConversation({ type: 'conversation.updated', at: Date.now(), conversation: { ...conversation, goal } });
      return { ...goal, note: typeof args.note === 'string' ? args.note : undefined };
    }

    // --- 定时 -------------------------------------------------------------
    if (id === 'schedule.create') {
      const now = Date.now();
      const normalized = normalizeScheduleInput(rawArgs, now);
      if (scheduleStore.list().length >= MAX_SCHEDULES) throw new Error(`定时任务最多 ${MAX_SCHEDULES} 条`);
      return scheduleStore.add({ ...normalized, id: nextId('sch'), createdAt: now });
    }

    if (id === 'schedule.edit') {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const target = scheduleStore.get(String(args.id ?? ''));
      if (!target) throw new Error(`没有这个定时任务：${String(args.id ?? '')}`);
      const patch: Partial<typeof target> = {};
      if (typeof args.text === 'string') {
        if (!args.text.trim()) throw new Error('定时任务的文字不能为空');
        patch.text = args.text.trim();
      }
      if (args.mode === 'local' || args.mode === 'cloud') patch.mode = args.mode;
      if (typeof args.enabled === 'boolean') patch.enabled = args.enabled;
      const at = typeof args.at === 'number' ? args.at : target.at;
      const repeatMinutes = typeof args.repeatMinutes === 'number' ? args.repeatMinutes : target.repeatMinutes;
      if (at !== undefined) patch.at = at;
      if (repeatMinutes !== undefined) patch.repeatMinutes = repeatMinutes;
      if (at !== undefined || repeatMinutes !== undefined) {
        patch.nextRunAt = computeNextRun({ at, repeatMinutes, lastRunAt: target.lastRunAt }, Date.now());
      }
      return scheduleStore.update(target.id, patch);
    }

    if (id === 'schedule.list') return { items: scheduleStore.list() };

    if (id === 'schedule.view') {
      const args = (rawArgs ?? {}) as { id?: unknown };
      const found = scheduleStore.get(String(args.id ?? ''));
      if (!found) throw new Error(`没有这个定时任务：${String(args.id ?? '')}`);
      return found;
    }

    // --- 任务板 -----------------------------------------------------------
    if (id === 'team.spawn') {
      const args = (rawArgs ?? {}) as { members?: unknown; parent?: unknown };
      const members = Array.isArray(args.members) ? args.members.filter((item): item is string => typeof item === 'string') : [];
      if (members.length === 0) throw new Error('team.spawn 需要至少一个成员 id');
      const known = new Set([
        ...registry.list().map(agent => agent.id),
        ...extraAgents.map(agent => agent.id)
      ]);
      const unknown = members.filter(member => !known.has(member));
      if (unknown.length > 0) throw new Error(`不认识的成员：${unknown.join('、')}（只能用现有参与者）`);
      const conversation = requireConversation(conversationId);
      const parent = typeof args.parent === 'string' ? args.parent : undefined;
      const { members: merged, parents } = mergeTeamRoster(
        conversation.teamMembers ?? [],
        conversation.teamParents ?? {},
        members,
        parent
      );
      store.upsertConversation({ ...conversation, teamMembers: merged, teamParents: parents });
      return { members: merged, parents };
    }

    if (id === 'team.task.create') {
      const args = (rawArgs ?? {}) as {
        title?: unknown;
        detail?: unknown;
        assignee?: unknown;
        dependsOn?: unknown;
        mode?: unknown;
        workspace?: unknown;
      };
      const title = typeof args.title === 'string' ? args.title.trim() : '';
      if (!title) throw new Error('任务需要标题');
      const conversation = requireConversation(conversationId);
      const assignee = typeof args.assignee === 'string' ? args.assignee : undefined;
      if (assignee && !(conversation.teamMembers ?? []).includes(assignee)) {
        throw new Error(`指派对象 ${assignee} 不在这次协作成员里，先 team.spawn`);
      }
      const taskId = nextId('task');
      const dependsOn = Array.isArray(args.dependsOn)
        ? args.dependsOn.filter((item): item is string => typeof item === 'string')
        : undefined;
      const mode = args.mode === 'read' || args.mode === 'write' ? args.mode : undefined;
      const task = createTeamTask(
        conversation.teamTasks ?? [],
        {
          id: taskId,
          title,
          ...(typeof args.detail === 'string' && args.detail.trim() ? { detail: args.detail } : {}),
          ...(assignee ? { assignee } : {}),
          ...(dependsOn ? { dependsOn } : {}),
          ...(mode ? { mode } : {}),
          ...(typeof args.workspace === 'string' && args.workspace.trim() ? { workspace: args.workspace } : {})
        },
        Date.now()
      );
      const teamTasks = [...(conversation.teamTasks ?? []), task];
      store.upsertConversation({ ...conversation, teamTasks });
      return task;
    }

    if (id === 'team.task.get') {
      const args = (rawArgs ?? {}) as { id?: unknown };
      const conversation = requireConversation(conversationId);
      const tasks = conversation.teamTasks ?? [];
      const task = tasks.find(item => item.id === args.id);
      if (!task) throw new Error(`没有这个任务：${String(args.id ?? '')}`);
      const progress = teamProgress(tasks);
      const blocked = progress.blocked.find(item => item.task.id === task.id);
      return {
        ...task,
        revision: taskRevision(task),
        ready: task.status === 'todo' && !blocked,
        blockedBy: blocked?.missing ?? []
      };
    }

    if (id === 'team.task.list') {
      const conversation = requireConversation(conversationId);
      const tasks = conversation.teamTasks ?? [];
      const progress = teamProgress(tasks);
      return {
        tasks: tasks.map(task => ({ ...task, revision: taskRevision(task) })),
        total: progress.total,
        done: progress.done,
        ready: progress.ready.map(task => task.id),
        blocked: progress.blocked.map(item => ({ id: item.task.id, missing: item.missing })),
        members: conversation.teamMembers ?? [],
        parents: conversation.teamParents ?? {}
      };
    }

    if (id === 'team.task.update') {
      const args = (rawArgs ?? {}) as {
        id?: unknown;
        status?: unknown;
        expectedRevision?: unknown;
        note?: unknown;
        evidence?: unknown;
        workspace?: unknown;
      };
      if (args.status !== 'todo' && args.status !== 'doing' && args.status !== 'done' && args.status !== 'blocked') {
        throw new Error('team.task.update 只接受 todo / doing / done / blocked');
      }
      const expectedRevision = Number(args.expectedRevision);
      if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
        throw new Error('team.task.update 需要 expectedRevision（先 team.task.get）');
      }
      const conversation = requireConversation(conversationId);
      const evidence = Array.isArray(args.evidence)
        ? args.evidence.filter((item): item is TeamTaskEvidence => Boolean(
            item && typeof item === 'object' &&
            typeof (item as TeamTaskEvidence).detail === 'string' &&
            ['execution_report', 'test', 'diagnostic', 'commit', 'note'].includes(String((item as TeamTaskEvidence).kind))
          ))
        : undefined;
      const teamTasks = updateTeamTask(
        conversation.teamTasks ?? [],
        {
          id: String(args.id ?? ''),
          status: args.status,
          expectedRevision,
          ...(typeof args.note === 'string' ? { note: args.note } : {}),
          ...(evidence ? { evidence } : {}),
          ...(typeof args.workspace === 'string' ? { workspace: args.workspace } : {})
        },
        { workspaceRoot: conversation.workspaceRoot, now: Date.now() }
      );
      store.upsertConversation({ ...conversation, teamTasks });
      const next = teamTasks.find(item => item.id === args.id);
      return next ? { ...next, revision: taskRevision(next) } : next;
    }

    if (id === 'team.wait') {
      const conversation = requireConversation(conversationId);
      return teamWait(conversation.teamTasks ?? []);
    }

    throw new Error(`未登记的主进程能力：${id}`);
  });

  // 定时任务：只跑本地/云端，绝不发网页。到点创建一条只读会话，失败写回 lastError。
  startScheduler({
    store: scheduleStore,
    run: async schedule => {
      await conversations.start({
        text: schedule.text,
        workspaceMode: 'knowledge',
        permissionPreset: 'read-only',
        executionConfig: { executionMode: schedule.mode }
      });
    }
  });

  await createWindow();
});

let quitCleanupStarted = false;
app.on('before-quit', event => {
  if (quitCleanupStarted) return;
  quitCleanupStarted = true;
  event.preventDefault();
  // 应用退出会连带终止 Runtime 里所有 PTY；原因要同步落盘，不能只靠异步消息。
  recordAppExit('应用正常退出（before-quit）');
  void (async () => {
    if (statusTimer) clearInterval(statusTimer);
    lspRegistry?.dispose();
    codeIndexService?.close();
    // 先让增强器完成 close/外部删除审计，再关唯一长期事实源。
    await memoryEnhancerHost?.close().catch(() => undefined);
    memoryService?.close();
    setMemoryService(null);
    if (managedNeo4j && codeIntelligenceConfig.autoStop) void managedNeo4j.stop().catch(() => undefined);
    // Every adapter, not the two that used to exist: a source added in 设置 owns
    // one too, and a pending wait on it would otherwise keep the app alive.
    for (const adapter of adapters.values()) adapter.cancelAllWaits();
    // 对外 MCP socket 与对内 MCP 连接只属于这个进程；退出时释放，避免留下
    // 一个连不上任何 Runtime 的僵尸入口。
    void mcpSocketServer?.stop().catch(() => undefined);
    mcpClientManager?.disconnectAll();
    app.quit();
  })();
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) void createWindow();
});
