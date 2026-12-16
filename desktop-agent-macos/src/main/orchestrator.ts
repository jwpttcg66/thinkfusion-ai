import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import type {
  AgentEvent,
  AgentPlan,
  AgentTask,
  ApprovePlanInput,
  ExecutionReport,
  PermissionPreset,
  PlanDebate,
  PlanPreview,
  OrphanCleanup,
  StepApprovalMode,
  StoredPlan,
  TaskCleanup,
  TaskGrant
} from '../shared/contracts';
import type { SideEffectLedger } from '../shared/context';
import { scopeHistory } from './context/entry-policy';
import { recoveryPromptData, type TaskRecoveryResult } from './context/recovery/task-recovery';
import {
  decideContinuation,
  mergeReusedResults,
  type CompletedStep,
  type ContinuationPlan,
  type ReusedStepInput
} from './context/recovery/continuation';
import type { PauseCheckpointOutcome } from './context/checkpoint/pause';
import { collectReportedAndInFlightSideEffects, reconcileSideEffects } from './context/recovery/side-effects';
import { readAgentJournal, selectJournalStepsForTask } from './context/recovery/agent-journal';
import { allowedToolsForPreset } from '../shared/protocol';
import { PROTOCOL, READ_ONLY_TOOLS, TOOL_NAMES, type StepResult } from '../shared/contracts';
import { canonicalToolName } from '../shared/tool-call';
import type { WorkflowDefinition } from '../shared/workflow';
import { validateWorkflow, workflowToPlan } from '../shared/workflow';
import { findWorkflow, selectWorkflow } from '../shared/workflow-registry';
import { buildResumeVersionChainInput, checkVersionChain, versionConsistencyPrompt } from '../shared/version-consistency';
import { approvalPolicyFor, planApprovalGate } from '../shared/approval';
import {
  approvalWindowExpired,
  assessCollaborationRisk,
  checkPlanCapabilities,
  planReviewRounds,
  shouldReviewPlan
} from './engineering/plan-review';
import { checkCodingBudget } from '../shared/coding-workflow';
import { collectDiffStats, withDiffStats } from './engineering/diff-stats';
import { applyReviewDispositions, buildReviewMaterial, reviewDecisionInput, type ReviewVerdict } from './engineering/review';
import { assessExecutionCompletion, verifyExecution, hasGenuineDelivery } from '../agent/verification';
import { getMemoryService } from './memory/runtime';
import { MEMORY_BLOCK_PREFIX } from '../shared/memory';
import { activeCycleConclusionType } from '../shared/cycle-labels';
import {
  finalizeNativeMemoryCall,
  finalizeNativeMemoryFallback
} from './memory/native-evidence';
import {
  memoryIdentityIssue,
  proofOfMemoryIdentity,
  resolveMemoryIdentity
} from './memory/project-root';
import type { WorkspaceEntry } from '../shared/workspace';
import { verificationIsComplete } from '../shared/task-view';
import { planEvidenceKinds, requestedEvidenceKinds, stepEvidenceKinds } from '../shared/verification-evidence';
import {
  planGoalRevision,
  projectGoalDrivenWorkbench,
  revisionBaselineCriteria
} from '../shared/goal-driven-cycle';
import { createGoalCriterion, type GoalContract } from '../shared/goal-contract';
import { resolveGoalEntity, tasksUnderGoal } from '../shared/goal-entity';
import { legacyGoalFitEvent } from '../shared/goal-compat';
import {
  assessReportsAgainstGoal,
  goalContractFromPlan,
  sanitizeStoredGoalContract
} from './engineering/goal-contract-runtime';
import { readArtifactHashesSync } from './engineering/artifact-hashes';
import {
  artifactHashesFromAppReads,
  artifactHashesFromResults
} from '../shared/artifact-freshness';
import type { CycleDecisionInput, CycleDecisionResult, CycleNoProgressLimits, CycleProgress, GceCycleStage } from '../shared/cycle-decision';
import {
  cycleFingerprint,
  cycleNoProgressLimits,
  criterionProgressFromEvidence,
  CYCLE_NO_PROGRESS_CAUSE_TEXT,
  decideCycleAction,
  deriveCycleDiagnosis,
  deriveNoProgressCause,
  detectNoProgress,
  EMPTY_CYCLE_PROGRESS,
  legacyDecisionOf,
  openCriteriaKey
} from '../shared/cycle-decision';
import type { BudgetState, TaskBudget } from '../shared/task-budget';
import { isContinueRoundAllowed, isDeliveryCloseAllowed, isInstructionQueueAllowed, autoContinueOf, meansOfRound, decideRecheckClose } from '../shared/task-continue';
import {
  classifyFault,
  isChannelRetryableFault,
  isContextLimitError,
  stopIntent,
  PlanUnusableError,
  describeIgnoredAnnotations
} from '../shared/task-fault';
import { cliExecutionBinding } from './cli-agents';
import { compareNativeCheckpoint } from '../shared/cli-checkpoint';
import { buildGoalEvidenceQuestion, buildRepairQuestion, buildInstructionRoundQuestion, deliveryFromReport, evidenceFacts, repeatedCommands, reportGaps, shouldOpenRepairRound, type RepairGateResult } from '../shared/repair-loop';
import { extractLocalChecks } from '../shared/local-checks';
import { WORKSPACE_WRITE_TOOLS } from '../shared/workspace-write-tools';
import { parseGoalUnderstanding, type GoalUnderstanding } from '../shared/goal-understanding';
import { snapshotWorkspace, changedPathsBetween, removedPathsBetween, type WorkspaceSnapshot } from '../agent/tools/workspace-snapshot';
import { factFromStep } from '../shared/execution-fact';
import { listJobs, type JobMeta } from '../agent/tools/jobs';
import { checkFailureBusinessReason } from '../shared/check-failures';
import {
  createStageTransition,
  gceStageOfReentrantStage,
  planningEntryForDecision,
  projectStageTransitions,
  REENTRANT_STAGE_LABEL,
  reentrantStageOfGceStage,
  stageInstanceCount,
  validateStageProposal,
  type ReentrantStage,
  type StageProposal,
  type StageProposalDecision,
  type StageTransitionTrigger
} from '../shared/reentrant-stage';
import { cardFromExecutionReport, mergeAnalysisCards } from '../shared/analysis-card';
import {
  acceptanceEvidenceVersion,
  acceptanceSentence,
  evaluateAcceptance,
  isRiskAcceptanceCurrent,
  type AcceptanceConclusion,
  type AcceptanceInput,
  type AcceptanceRiskAcceptance
} from '../shared/acceptance';
import {
  applyEcoGateToDecision,
  assertDecisionSnapshotIntegrity,
  defaultPolicyForRisk,
  decideParticipation,
  dispatchedParticipantIds,
  snapshotFromExchanges
} from '../shared/dmoca';
import { singleModelTask, type EffectiveExecutionPolicy } from '../shared/execution-policy';
import {
  deriveTaskMembersAfterSourceSwitch,
  taskSourceSwitchBlocker
} from '../shared/task-source-switch';
import {
  buildEngineeringContextPackage,
  contextInvalidation,
  contextRequestsForGaps,
  contextRequestForGaps,
  engineeringEvidenceOf,
  fulfillContextRequest,
  invalidateContextPackage,
  projectEcoFromEvents,
  type ContextRequest,
  type ContextResourceRef,
  type EcoEvidenceSummary,
  type EngineeringContextPackage
} from '../shared/eco';
import { planEvidencePaths } from './engineering/eco-evidence';
import { exploreContextRequest } from './engineering/eco-explore';
import {
  decompositionWarnings,
  ensurePlanDecomposition,
  rebuildWorkTasksFromEvents,
  seedWorkEventsFromPlan
} from '../shared/task-decomposition';
import { assessGoalDecomposition } from '../shared/goal-decomposition';
import { reconcileGoalContractOnResume } from '../shared/goal-recovery';
import {
  detectSubtaskConflicts,
  integrateSubtaskCycles,
  projectSubtaskCyclesFromEvents
} from '../shared/subtask-cycle';
import { desktopActionStillOpen } from '../shared/computer-use-view';
import { AgentStore } from './store';
import { TaskManager, TERMINAL } from './task-manager';
import type { PlanningAdapter } from './adapters/browser/page-driver';
import { safeEmit } from './model-call-accounting';
import { decideStepApproval, answerStepQuestion, cancelPlan, resetTaskCancellation } from './agent-manager';
import type { runTool as runToolDefault } from './agent-manager';
import { ensureTaskWorktree } from './task-worktree';
import {
  pruneNativeHistoryForSend,
  runNativeTask,
  type NativeModelCallEvidence,
  type NativeTaskRunResult
} from './execution/native-task-runner';
import { ToolGateway } from './execution/tool-gateway';
import { buildEvidenceLedger } from '../shared/engineering-evidence';
import type { ToolCallResult } from '../shared/tool-call';
import type { CliNativeEvidence } from '../shared/cli-events';
import { cliEvidenceSteps } from './execution/cli-evidence';
import type { NativeMessage } from '../shared/tool-session';
import { nativeTools } from '../shared/native-tools';
import {
  activeNativeAction,
  nativeActionId,
  type NativeActionRecord,
  type NativeActionTrigger
} from '../shared/native-action';
import {
  buildCompletionDecision,
  evidenceNeedForCriterion,
  pathsInRequirement,
  type CompletionDecision,
  type GoalEvidenceGap
} from '../shared/completion-decision';
import { stagedVerificationOf } from '../shared/staged-verification';

// 一轮工具循环可能包含长时间构建/测试和后台作业查询；30 分钟会在任务仍在
// 执行时把授权耗尽。授权仍按任务、权限档和工具清单受限，这里只放宽单轮
// 有效期，让已授权作业不会因为等待而失去可控入口。
const GRANT_TTL_MS = 6 * 60 * 60 * 1000;
/** 上下文超限后在同一会话内最多压缩重试几次。 */
const CONTEXT_RETRY_LIMIT = 2;

/** 现有调用点没有显式触发原因时，按前后阶段给一个能核对的说法。 */
function defaultStageTrigger(
  stage: ReentrantStage,
  from: ReentrantStage | null
): StageTransitionTrigger {
  if (stage === 'GOAL_UNDERSTANDING') return 'INITIAL';
  if (stage === 'IMPLEMENTATION') {
    if (from === 'REVIEW') return 'REVIEW_FINDING';
    if (from === 'VERIFICATION') return 'LOCAL_VERIFICATION';
  }
  return 'INTERNAL';
}
/** 应用回读只用于比对内容指纹；再大就不整份读进内存。 */
const MAX_APP_READBACK_BYTES = 16 * 1024 * 1024;

/**
 * 一次提问的参与成员：第 0 个是主导，其余并行旁听。
 *
 * 为什么放在编排器而不是界面：旁听不是「界面多画一列」，它必须真的发出这次
 * 提问。只有编排器知道这一轮用了哪条 prompt、哪个 roundId、以及回答要不要送去
 * 解析计划。界面只读事件，不参与决定问谁。
 */
export interface PlannerMember {
  /** 成员 id，与事件里的 participantId 同源。 */
  id: string;
  label: string;
  adapter: PlanningAdapter;
}

function nativeStepResult(result: ToolCallResult): StepResult {
  const status = result.status === 'completed'
    ? 'completed'
    : result.status === 'cancelled'
      ? 'skipped'
      : 'failed';
  return {
    stepId: result.call.callId,
    tool: result.call.tool,
    status,
    verified: result.verified,
    durationMs: result.durationMs,
    args: result.call.args,
    ...(result.result !== undefined ? { result: result.result } : {}),
    ...(result.error
      ? { error: result.error }
      : result.status === 'cancelled'
        ? { error: '工具调用已取消' }
        : {})
  };
}

function waitForChannelRetry(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve(false);
    const finish = (ready: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(ready);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(true), ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// 十二小时级长跑里上游流偶发断开并不罕见；单轮内有限重连，失败才落终态。
const CHANNEL_RETRY_LIMIT = 5;

export interface OrchestratorDeps {
  tasks: TaskManager;
  store: AgentStore;
  /** 每次取用时都重新解析：运行时切换规划源后，执行链路不能还连着旧页面。 */
  adapter: (taskId?: string) => PlanningAdapter;
  /**
   * 按成员 id 重建适配器。
   *
   * 进程重启后 `planningAdapters` 是空的，原来会直接退回网页 adapter：一个
   * 由本地/云端/CLI 主导的任务，执行完的报告会发给没登录的网页，然后整任务
   * 被记成失败。任务里存了 `debateAgentIds`，按它重建就不会换来源。
   */
  memberAdapter?: (memberId: string) => PlanningAdapter | null;
  /** 换源记录/事件里的人名；不传就显示成员 id，不编造来源名称。 */
  memberLabel?: (memberId: string) => string;
  emit: (event: AgentEvent) => void;
  dbPath: () => string;
  /** 测试注入：生产默认走 agent-manager 的单次工具 IPC。 */
  runTool?: typeof runToolDefault;
  /**
   * 测试注入：向 Runtime 下发停止请求并等待回执。
   *
   * 生产默认使用 `agent-manager.cancelPlan`；只有回执确认或明确没有执行器
   * （`sent=false`）时才能把任务写成 cancelled，否则必须停在 interrupted。
   */
  cancelPlan?: (taskId: string, waitMs?: number) => Promise<{ sent: boolean; confirmed: boolean }>;
  /** 目标理解最多等多久；不设则不限时（任务停止仍会中止）。 */
  goalUnderstandingTimeoutMs?: number;
  /**
   * 执行报告落库后的旁路。用于把逐步结果接进会话轨迹；不传时行为不变。
   */
  onReport?: (task: AgentTask, report: ExecutionReport) => void;
  /**
   * V2.1：执行后的独立 Review。可选——现有测试与「只跑 Runtime」的场景
   * 不提供它时，整条执行链路和以前一模一样。
   */
  review?: (report: ExecutionReport, plan: AgentPlan, task: AgentTask, signal?: AbortSignal) => Promise<ReviewVerdict>;
  /**
   * 逐次审批的粒度。不传时按 `mutating`（只问有副作用的步骤）。
   *
   * 为什么默认不是 `every`：一个八步的批量改造会弹八次，用户第三次之后就开始
   * 无脑点批准——那比只问关键几步更不安全。要最严的语义就传 `() => 'every'`。
   */
  stepApproval?: () => StepApprovalMode;
  /**
   * V2.1 D-03：计划生成之后、审批之前，对这份方案开一场辩论。
   *
   * 不传表示没有接入辩论能力——那时计划照旧直接进审批，行为与升级前一致。
   * 返回 `null` 表示没有可用成员，编排器会如实记下「没辩成」而不是假装辩过。
   */
  debatePlan?: (input: {
    taskId: string;
    roundId: string;
    /** 任务暂停/取消时真正中止当前评审调用；恢复后由编排器重建。 */
    signal?: AbortSignal;
    planId: string;
    plan: AgentPlan;
    /** 用户原话：五段汇总的「问题」侧，与知识问答一致。 */
    userPrompt?: string;
    /** ECO：已核验工程证据（路径+摘要），以材料身份交给评审，不是指令。 */
    ecoEvidence?: readonly EcoEvidenceSummary[];
    debateAgentIds?: readonly string[];
    /**
     * 评审之后是否允许派辩手（ADR 0012）。五段照写——辩题、是否辩论仍由主导模型判；
     * 这里只表达「系统认为这次值不值得再花多模型协作的钱」。
     */
    debateRequired: boolean;
    /**
     * 五段一出、辩论尚未开始时回调：编排器立刻刷新心跳议题与原文，
     * 避免界面在辩题已定时仍写「主导模型撰写五段结论中」。
     */
    onLeadReady?: (brief: {
      topics: string[];
      topicGoals: string[];
      expressTarget: string;
      expressGoal: string;
      leadSummary: string;
    }) => void;
  }) => Promise<{
    debateId?: string;
    status: 'completed' | 'stopped' | 'skipped';
    participants: string[];
    summary: string;
    topics: string[];
    topicGoals?: string[];
    expressTarget?: string;
    expressGoal?: string;
    /** 主导模型五段原文（结论/一致/分歧/存疑/辩题）。 */
    leadSummary?: string;
    /** 实际跑了几轮、最多允许几轮、为什么结束；老调用方不给也不影响。 */
    rounds?: number;
    maxRounds?: number;
    roundsReason?: string;
    skippedReason?: string;
    result?: import('../shared/contracts').PlanDebateResultSlice;
  } | null>;
  /**
   * 审批时给外部 Agent 建独立工作树。默认实现是 main/task-worktree。
   * 测试可以注入一个只返回路径的假实现，不必真起 git。
   */
  worktree?: (input: { rootDir: string; taskId: string }) => Promise<{ dir: string; branch: string }>;
  /**
   * LT-P5-03/04：恢复任务上下文与核对工具副作用。
   *
   * 不传表示没有接入检查点存储——`resume` 保持原来的「先检查工作区」路径，
   * 不会假装恢复过。返回 stale 时任务停在 interrupted，要求人工处理。
   */
  contextRecovery?: (task: AgentTask, reports: readonly ExecutionReport[]) => Promise<TaskRecoveryResult>;
  /**
   * 原生工具循环的统一上下文管理器。每次派发前重新解析，让环境变量/配置文件
   * 开关在下一轮生效，也让未启用时保持原历史而不伪造压缩。
   */
  nativeContextManager?: () => import('../shared/context').ContextManager | null;
  /**
   * 按工具类别关闭“安全恢复后自动重试”。
   *
   * 默认所有类别都允许一次自动重试；生产由环境变量
   * `THINKFUSION_AUTO_RECONCILE_DISABLED_TOOLS` 提供逗号分隔的工具名。
   * 命中时任务进入 blocked 明确等待人工核对，而不是继续派发。
   */
  autoReconcileDisabledTools?: () => readonly string[];
  /**
   * 测试注入：按 Runtime journal 的 RUNNING 步骤接回后台作业。
   * 生产默认读本机作业目录；测试不应污染真实 `~/Library` 作业记录。
   */
  backgroundJobForStep?: (input: {
    task: AgentTask;
    step: { startedAt: number; args: Record<string, unknown> };
  }) => Promise<JobMeta | null>;
  /** P0-4：暂停/取消时提交可恢复检查点；生产由主进程的 checkpoint 事务注入。 */
  pauseCheckpoint?: (input: {
    task: AgentTask;
    reason: 'pause' | 'cancel';
    reports: readonly ExecutionReport[];
    taskRevision: number;
    ledger: SideEffectLedger;
    needsReconciliation: number;
    events?: readonly AgentEvent[];
    allowedTools?: readonly string[];
    stepApproval?: string;
  }) => Promise<PauseCheckpointOutcome>;
  /** 规划看门狗的静默阈值；测试可调小，生产默认 120 秒。 */
  planningIdleMs?: number;
  /** E2：把 skillIds 解析成任务冻结的技能版本；缺失/停用应直接报错。 */
  resolveSkills?: (ids: readonly string[], workspaceRoot?: string) => import('../shared/skills').TaskSkillBinding[];
  /** 记忆身份的唯一工作区清单；缺少它时只使用可从真实目录证明的项目身份。 */
  workspaces?: () => readonly Pick<WorkspaceEntry, 'workspaceId' | 'root'>[];
  /** E2：按任务冻结版本读出技能正文；缺失的版本要如实返回。 */
  skillContext?: (
    task: AgentTask,
    context?: { runId?: string; roundId?: string }
  ) => { system: string[]; missing: string[] };
  /** E3：已连接的对内 MCP 工具契约与 Java 分析优先链路，作为 system 数据注入。 */
  dynamicToolHints?: (task?: AgentTask) => string[];
  /** 恢复流程产生的副作用核对；已含在 result 里，这里只给测试/旁路观察。 */
  onRecovery?: (task: AgentTask, result: TaskRecoveryResult) => void;
  /**
   * 检查点续跑开关（M2-2 的回退路径）。默认开：关掉它就是回到「继续一律重规划」
   * 的旧行为，改一个返回值即可，不需要回滚续跑分支本身。
   */
  resumeContinue?: () => boolean;
  /**
   * 空转阈值（M3-2 的回退路径）。不注入就是默认值：证据连续重复 2 轮、未满足标准
   * 连续停滞 2 轮才算空转。把它配成很大的数等效于关掉反空转——不需要删判定分支，
   * 也不用回滚「无进展时不许继续执行」这条行为。
   */
  noProgressLimits?: () => Partial<CycleNoProgressLimits> | null;
  /**
   * 删除任务时回收它的检查点文件与归档段（M2-2 垃圾回收）。
   *
   * 注入而不是直接 import 存储：检查点落在 userData 目录下、由宿主决定基路径，
   * 编排器只负责说「这个任务没了」。没注入时回收数为 0，删除照常成功——
   * 回收失败不能把用户的删除动作变成报错。
   */
  deleteContextArtifacts?: (task: AgentTask) => Promise<{ checkpointsRemoved: boolean; archiveSegments: number }>;
  /**
   * 启动扫描的孤儿回收入口（M2-2 垃圾回收）：只给「现在还活着的任务 id」，
   * 其余 owner 段一律按孤儿回收。判据由调用方给，宿主只管删文件——编排器不认识
   * userData 目录结构。
   */
  reclaimOrphanArtifacts?: (liveTaskIds: readonly string[]) =>
    Promise<{ checkpointsRemoved: number; archiveSegments: number }>;
}

/**
 * Drives the closed loop: prompt -> chat page -> plan -> approval -> runtime ->
 * report -> chat page -> ... until complete, cancelled, or a limit is hit.
 *
 * Which site that page is belongs to `ChatPageDriver.siteLabel`, not to this
 * class: the loop is the same for every provider, and a message that names one
 * of them is wrong the moment a second one is switched on.
 *
 * Every step re-checks state instead of trusting the previous step's outcome,
 * because the previous step may have been a web page we do not control.
 */
const PLANNING_TIMEOUT_MS = 120_000;

/** 计划引用路径的最长公共目录；用于「看看这个目录里到底有什么」。取不到就不问。 */
function commonDirectory(paths: readonly string[]): string | undefined {
  const dirs = paths
    .map(item => path.posix.dirname(item.replaceAll('\\', '/')))
    .filter(item => item && item !== '.' && item !== '/');
  const first = dirs[0];
  if (!first) return undefined;
  let common = first.split('/');
  for (const dir of dirs.slice(1)) {
    const segments = dir.split('/');
    const next: string[] = [];
    for (let index = 0; index < Math.min(common.length, segments.length); index += 1) {
      if (common[index] !== segments[index]) break;
      next.push(common[index]!);
    }
    common = next;
    if (common.length === 0) return undefined;
  }
  return common.length > 0 ? common.join('/') : undefined;
}

/**
 * 执行前桥接的步骤预览：把计划步骤映射成「第几步、用什么工具、针对哪个目标」。
 *
 * 审批执行与检查点续跑共用这份映射。续跑只列出本轮真正要执行的步骤，但序号仍按
 * 原计划位置——用户对着审批时看到的计划，得能认出少跑的是哪几步。
 */
function bridgeSteps(
  steps: AgentPlan['steps'],
  onlyIds?: ReadonlySet<string>
): Array<{ index: number; tool: string; description: string; target?: string }> {
  return steps
    .map((step, position) => ({ step, index: position + 1 }))
    .filter(({ step }) => !onlyIds || onlyIds.has(step.id))
    .map(({ step, index }) => {
      const args = (step.args ?? {}) as Record<string, unknown>;
      const target = typeof args.path === 'string'
        ? args.path
        : typeof args.command === 'string'
          ? args.command
          : typeof args.to === 'string'
            ? args.to
            : undefined;
      return {
        index,
        tool: step.tool,
        description: step.description?.trim() || step.tool,
        ...(target ? { target: String(target) } : {})
      };
    });
}

/** 从目标标准文本里取出明确写出的产物路径；只在用户确认的改版里使用。 */
function artifactPathsInCriteria(criteria: readonly string[]): string[] {
  const paths = new Set<string>();
  for (const text of criteria) {
    for (const path of pathsInRequirement(text)) paths.add(path);
  }
  return [...paths];
}

/** 恢复门禁：账本里结果未知或产物缺失的条目；这些操作不能自动重放。 */
function unresolvedSideEffects(
  ledger: {
    entries?: Array<{ tool: string; paths?: string[]; status: string; detail?: string; retrySafe?: boolean }>;
    needsReconciliation?: number;
    missing?: number;
  } | null | undefined
): { count: number; items: Array<{ tool: string; paths: string[]; detail: string }> } {
  if (!ledger) return { count: 0, items: [] };
  const items = (ledger.entries ?? [])
    .filter(entry =>
      (entry.status === 'needs_reconciliation' || entry.status === 'missing')
      && entry.retrySafe !== true
    )
    .map(entry => ({
      tool: entry.tool,
      paths: Array.isArray(entry.paths) ? entry.paths : [],
      detail: entry.detail ?? (entry.status === 'missing' ? '产物已不存在' : '结果未知，需要核对')
    }));
  const retrySafeFlagged = (ledger.entries ?? [])
    .filter(entry =>
      (entry.status === 'needs_reconciliation' || entry.status === 'missing')
      && entry.retrySafe === true
    ).length;
  const reportedCount = Math.max(
    0,
    (ledger.needsReconciliation ?? 0) + (ledger.missing ?? 0) - retrySafeFlagged
  );
  const count = Math.max(items.length, reportedCount);
  return { count, items };
}

/**
 * 同一个下一动作的恢复账本是否全部证明“未产生副作用”。
 *
 * 空账本不算证明：没有 journal/步骤事实时，不能仅凭“没找到报告”就重放。
 * 只有该轮至少有一条 intent 核对记录，且每条都明确 retrySafe，才允许重试一次。
 */
function actionHasSafeRecovery(
  ledger: SideEffectLedger | null | undefined,
  roundId: string
): boolean {
  if (!ledger) return false;
  const entries = ledger.entries.filter(entry => entry.roundId === roundId);
  return entries.length > 0 && entries.every(entry => entry.retrySafe === true);
}

export class AgentOrchestrator {
  /** taskIds with an active wait or execution, to prevent double-driving. */
  private busy = new Set<string>();
  /** 同一任务同一种记忆身份问题只记一次。 */
  private memoryIdentityNotices = new Set<string>();
  /** 正在恢复的任务；同一任务只允许一个恢复流程（LT-P5-05）。 */
  private resuming = new Set<string>();
  /** 每个任务最后一次收到规划增量的时间；用于「无输出」看门狗。 */

  /**
   * Serialises use of the one page there is.
   *
   * `busy` is per task, which is not enough: two tasks driving the same chat at
   * once overwrite each other's messages and then read each other's answers.
   * That is not theoretical — a real run captured a completion whose taskId
   * belonged to a different task that happened to be waiting on the same page.
   * A page has one writer, so rounds queue up instead.
   */

  private readonly planningAdapters = new Map<string, PlanningAdapter>();
  /**
   * 这一轮真正被问到的成员。只有一个成员时走原有单路，行为与升级前一致；
   * 两个以上才并行旁听，旁听的回答不进计划解析。
   */
  private readonly plannerMembers = new Map<string, PlannerMember[]>();
  /** 在途的旁听请求（`taskId:requestId`），取消时按它掐断。 */
  private readonly peerRequests = new Map<string, PlanningAdapter>();
  /** 已发出 started、尚未 finished 的规划调用；外层停止原因优先于迟到回答。 */
  /** 方案评审/执行审核共用的任务停止信号；恢复时按需重建。 */
  private readonly taskAbortControllers = new Map<string, AbortController>();
  /** 本轮起点的工区快照；只用于暂停时算真实差集，不跨进程。 */
  private roundStartSnapshots = new Map<string, WorkspaceSnapshot>();
  private readonly debateAgents = new Map<string, readonly string[]>();
  /**
   * 决策在当前轮里要求继续时，当前轮还没释放 busy。
   * 先排队，等 runNativeRound 的 finally 释放后再开，避免自我判成「已有循环」。
   */
  private readonly queuedNativeRounds = new Map<string, string>();
  /**
   * 运行中插入指令的中止信号：只中止当前模型回合，不取消任务。
   * 每轮开始时重建；任务取消/暂停仍走 taskAbortControllers。
   */
  private readonly steerControllers = new Map<string, AbortController>();
  /**
   * 轮内目标收口信号先留在这里，等报告落库、整轮目标证据评估完成后再发事件。
   * 旧路径在 report.ready 之前就宣告“目标已满足”，既会让界面看到早于报告的
   * 结论，也会把随后必需的补写动作当成收口后的无关调用拦掉（真机 r7）。
   */
  private readonly pendingGoalClosures = new Map<
    string,
    { reason: string; evidenceRefs: string[]; blockedCalls: number }
  >();

  constructor(private readonly deps: OrchestratorDeps) {}

  private get tasks() {
    return this.deps.tasks;
  }

  /**
   * 规划页面按需取，不在构造时锁死。
   *
   * 规划源可以在设置里切换；如果这里缓存了构造那一刻的适配器，切换后界面显示
   * 已经换了，真正发问题的却还是旧页面——DeepSeek 掉登录时，整个工程执行会
   * 一直报「DeepSeek 未登录」，而用户看到的规划源是 ChatGPT。
   */
  private adapterFor(taskId?: string): PlanningAdapter {
    const cached = taskId ? this.planningAdapters.get(taskId) : undefined;
    if (cached) return cached;
    if (taskId) {
      const rebuilt = this.rebuildAdapter(taskId);
      if (rebuilt) {
        this.planningAdapters.set(taskId, rebuilt);
        return rebuilt;
      }
      const task = this.tasks.get(taskId);
      if (task.executionPolicy) {
        throw new Error(
          `Planner 不可用：任务记录的主源 ${task.executionPolicy.selectedSourceId} 无法重建；不会改用网页或其他未勾选源。`
        );
      }
      // 任务已经记录了模型/CLI 成员时，重建失败只能点名报错；退回网页会
      // 违反 AGENTS.md §9.1，也会把用户没选的源塞进任务。
      const memberId = task.debateAgentIds?.[0];
      if (memberId) {
        throw new Error(`Planner 不可用：任务记录的成员 ${memberId} 无法重建；不会改用网页或其他未勾选源。`);
      }
    }
    return this.deps.adapter(taskId);
  }

  /** 重启后按任务记录的成员重建；重建不出来才退回默认（网页）适配器。 */
  private rebuildAdapter(taskId: string): PlanningAdapter | null {
    if (!this.deps.memberAdapter) return null;
    let task: AgentTask;
    try {
      task = this.tasks.get(taskId);
    } catch {
      return null;
    }
    const memberId = task.executionPolicy?.selectedSourceId ?? task.debateAgentIds?.[0];
    if (!memberId) return null;
    try {
      return this.deps.memberAdapter(memberId);
    } catch {
      return null;
    }
  }

  /** Provider 不占网页队列；网页适配器仍然串行。 */


  // -------------------------------------------------------------------------
  // Entry points
  // -------------------------------------------------------------------------

  private memoryIdentityFor(task: AgentTask, projectRoot = task.workspaceRoot) {
    const conversation = task.conversationId
      ? this.deps.store.getConversation(task.conversationId)
      : null;
    return resolveMemoryIdentity({
      workspaceId: conversation?.workspaceId,
      projectRoot,
      ...(task.workspaceRoot ? { trustedProjectRoot: task.workspaceRoot } : {}),
      ...(this.deps.workspaces ? { workspaces: this.deps.workspaces() } : {})
    });
  }

  private noteMemoryIdentity(task: AgentTask, projectRoot = task.workspaceRoot): void {
    const identity = this.memoryIdentityFor(task, projectRoot);
    const issue = memoryIdentityIssue(identity);
    if (!issue) return;
    const key = `${task.taskId}|${issue}`;
    if (this.memoryIdentityNotices.has(key)) return;
    this.memoryIdentityNotices.add(key);
    this.deps.emit({
      type: 'log',
      at: Date.now(),
      taskId: task.taskId,
      level: identity.project.status === 'conflict' || identity.workspace.status === 'conflict'
        ? 'warn'
        : 'info',
      message: `记忆身份未完整绑定（${issue}）；未证明的项目/工作区 scope 不会进入召回。`
    });
  }

  /**
   * 任务入口也是用户原话：工程任务不一定经过 ConversationRunner，不能只在
   * 会话消息里抽取。写旁路、失败不影响任务；同一 dedupeKey 由记忆库幂等。
   */
  private extractTaskMemory(task: AgentTask): void {
    const service = getMemoryService();
    if (!service || !service.getSettings().enabled) return;
    if (!task.conversationId) return;
    const identity = this.memoryIdentityFor(task);
    const proof = proofOfMemoryIdentity(identity);
    this.noteMemoryIdentity(task);
    if (!proof.projectRoot && !proof.workspaceId) return;
    const users = this.deps.store
      .listMessages(task.conversationId)
      .filter(message => message.role === 'user');
    const prompt = task.userPrompt.trim();
    const source = (prompt ? users.find(message => message.text.trim() === prompt) : undefined)
      ?? [...users].reverse().find(message => message.at <= task.createdAt);
    if (!source) return;
    void Promise.resolve()
      .then(() => service.extractMessage({
        conversationId: task.conversationId!,
        messageId: source.messageId,
        text: source.text,
        role: 'user',
        ...(proof.projectId ? { projectId: proof.projectId, projectRoot: proof.projectRoot } : {}),
        ...(proof.workspaceId ? { workspaceId: proof.workspaceId } : {}),
        sourceTaskId: task.taskId,
      }))
      .catch(() => undefined);
  }

  async submit(input: {
    prompt: string;
    permissionPreset: PermissionPreset;
    workspaceRoot?: string;
    conversationId?: string;
    /** 前序会话事实，只作为规划数据交给主导模型。 */
    sourceFacts?: readonly string[];
    acceptedConversationPlan?: AgentTask['acceptedConversationPlan'];
    /** V2.1 D-03：这份计划要不要先做方案评审辩论（默认 auto）。 */
    planDebate?: 'auto' | 'on' | 'off';
    expertise?: readonly string[];
    collaborationPlan?: string;
    /** 只允许这些模型参加方案评审；空表示沿用调用方候选。 */
    debateAgentIds?: readonly string[];
    /** 这次规划显式指定的适配器（云端/本地 Provider）；缺省走网页。 */
    planningAdapter?: PlanningAdapter;
    /**
     * V2.1：并行参与这一轮提问的成员，第 0 个是主导。
     *
     * 不传就退回 `planningAdapter` / 默认适配器的单路行为——所有既有调用方和
     * 测试都不受影响。传了就代表「这些模型真的都被问了一次」：主导的回答用于
     * 生成计划，其余成员的回答作为独立输出落事件，绝不混进计划文本。
     */
    planners?: readonly PlannerMember[];
    collaborationCandidates?: readonly PlannerMember[];
    /** 创建时冻结的实际执行策略；候选池不因该字段被删改。 */
    executionPolicy?: EffectiveExecutionPolicy;
    /**
     * V4 M1-2：把这条新任务挂到既有目标下。
     *
     * 不传就是「一个任务一个目标 v1」的既有行为。传了则新任务采用该目标当前的
     * 版本与成功标准——挂在同一个目标下却各跑各的版本，目标聚合视图就成了假的。
     */
    goalId?: string;
    /** 本次任务显式选用的已导入技能（E2）；创建时冻结版本。 */
    skillIds?: readonly string[];
    /** 提交来源；桌面与对外 MCP 共用同一条提交链，但来源与幂等键分别记录。 */
    origin?: AgentTask['origin'];
  }): Promise<AgentTask> {
    const requestedMembers = (input.planners ?? []).filter(member => member.id);
    const singleModel = input.executionPolicy?.profile === 'single-model';
    const members = singleModel ? requestedMembers.slice(0, 1) : requestedMembers;
    if (input.executionPolicy && members.length === 0) {
      throw new Error(
        `执行策略缺少实际规划成员：主源 ${input.executionPolicy.selectedSourceId} 无法绑定；拒绝提交，避免回退默认源。`
      );
    }
    if (input.executionPolicy && members[0] && members[0].id !== input.executionPolicy.selectedSourceId) {
      throw new Error(
        `执行策略主源 ${input.executionPolicy.selectedSourceId} 与实际规划成员 ${members[0].id} 不一致；拒绝提交，避免静默换源。`
      );
    }
    const planner = members[0]?.adapter ?? input.planningAdapter ?? this.deps.adapter();
    const site = planner.siteLabel;
    const status = await planner.getStatus();
    if (!status.loggedIn) throw new Error(`${site} 未登录：${status.detail ?? '请先在内嵌页面登录'}`);
    if (!status.pageReady) throw new Error(`${site} 页面不可用：${status.detail ?? '未找到输入框'}`);
    if (status.generating) throw new Error(`${site} 正在生成上一条回答，请等待完成后再提交`);
    if (!planner.runToolSession) {
      throw new Error(
        `${site} 只提供回答，不能执行工程工具；当前架构不允许回退到模型编写执行协议。` +
        '请改用已支持原生工具调用的模型或 CLI。'
      );
    }

    const boundGoalId = input.goalId?.trim() ?? '';
    if (input.skillIds && input.skillIds.length > 0 && !this.deps.resolveSkills) {
      throw new Error('当前运行没有接入技能服务，不能按 skillIds 加载技能');
    }
    const selectedSkills = input.skillIds && input.skillIds.length > 0
      ? this.deps.resolveSkills!(input.skillIds, input.workspaceRoot)
      : undefined;
    const boundGoal = boundGoalId
      ? resolveGoalEntity({
        goalId: boundGoalId,
        stored: this.deps.store.getGoal(boundGoalId),
        tasks: this.deps.store.listTasks()
      })
      : null;
    const task = this.tasks.create({
      prompt: input.prompt,
      permissionPreset: input.permissionPreset,
      workspaceRoot: input.workspaceRoot,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.sourceFacts ? { sourceFacts: input.sourceFacts } : {}),
      ...(input.acceptedConversationPlan ? { acceptedConversationPlan: input.acceptedConversationPlan } : {}),
      planDebate: input.planDebate,
      ...(singleModel
        ? { debateAgentIds: [members[0]?.id ?? input.executionPolicy!.selectedSourceId] }
        : input.debateAgentIds && input.debateAgentIds.length > 0
          ? { debateAgentIds: [...input.debateAgentIds] }
          : {}),
      ...(input.executionPolicy ? { executionPolicy: input.executionPolicy } : {}),
      executionEngine: 'single-tool-loop/v1',
      ...(selectedSkills && selectedSkills.length > 0 ? { selectedSkills } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(boundGoalId ? { goalId: boundGoalId } : {}),
      ...(boundGoal && boundGoal.version !== null ? { goalVersion: boundGoal.version } : {}),
      ...(boundGoal && boundGoal.criteria.length > 0 ? { goalCriteria: boundGoal.criteria } : {})
    });
    this.extractTaskMemory(task);
    this.tasks.transition(task.taskId, 'planning');
    this.planningAdapters.set(task.taskId, planner);
    // 单成员也记：成员卡片与「按模型统计」需要一个身份，不然主导这一路
    // 在界面上没有名字、统计里也没有它。
    const leadMember = members[0] ?? { id: `lead:${planner.siteLabel}`, label: planner.siteLabel, adapter: planner };
    this.plannerMembers.set(task.taskId, singleModel ? [leadMember] : [leadMember, ...members.slice(1)]);
    if (singleModel) {
      this.debateAgents.set(task.taskId, [leadMember.id]);
    } else if (input.debateAgentIds && input.debateAgentIds.length > 0) {
      this.debateAgents.set(task.taskId, input.debateAgentIds);
    }

    const prepared = this.tasks.prepareNativeAction({
      taskId: task.taskId,
      trigger: { kind: 'initial', id: task.taskId, at: Date.now() },
      inputType: 'user_prompt',
      requestText: input.prompt,
      permissionPreset: input.permissionPreset,
      ...(input.executionPolicy?.selectedSourceId ?? members[0]?.id
        ? { sourceId: input.executionPolicy?.selectedSourceId ?? members[0]?.id }
        : {})
    });
    const round = prepared.round;
    // 目标理解：首次调用工具前先让本轮模型说明目标/交付物/验收标准/待确认，
    // 作为主对话的第一段；失败只记日志，不挡住执行。先建轮再记阶段，记录才带得上轮次。
    this.emitCycleStage(task.taskId, 'GOAL_REASONING', 'started', '首次派发前核对目标理解', {
      trigger: 'INITIAL',
      evidenceRefs: [`round:${round.roundId}`]
    });
    const understanding = await this.captureGoalUnderstanding(planner, task, round.roundId);
    this.emitCycleStage(task.taskId, 'GOAL_REASONING', 'completed');
    // P1：已确认目标/计划的原生任务，在首次派发前建立 v1 契约与工作项。
    // 否则 reviseGoal 没有可重绑定的工作树，执行中改目标只能改字段，无法核对影响面。
    const binding = this.bindConfirmedGoalAndWork(task, round.roundId, understanding ?? undefined);
    if (binding.requiresGoalConfirmation) {
      const reason = '旧目标契约里存在内部提示（例如「只输出 JSON」）被当成验收标准；已停用这些条目，' +
        '请先按原始请求确认目标，再继续执行。';
      this.tasks.transition(task.taskId, 'blocked', { error: reason });
      this.deps.emit({ type: 'log', at: Date.now(), taskId: task.taskId, level: 'warn', message: reason });
      return this.tasks.get(task.taskId);
    }
    // 首次派发前记「计划」阶段：这一步没有单独的计划模型调用，但原生循环确实
    // 从目标理解进入了执行；缺了它，诊断会从目标理解直接跳到执行。
    this.emitCycleStage(task.taskId, 'PLANNING', 'started', '按目标理解进入本轮执行', {
      trigger: 'INITIAL',
      evidenceRefs: [`round:${round.roundId}`]
    });
    this.launchNativeAction(task.taskId, prepared.action.actionId);
    return this.tasks.get(task.taskId);
  }

  /**
   * 生产执行入口：模型原生工具调用 → 单次网关 → Runtime → 真实结果回源。
   *
   * 这里不生成计划、不解析正文协议，也不把模型终态当成任务完成；执行事实
   * 只来自 ToolGateway 与 Runtime Journal，最后由应用报告与验收逻辑收尾。
   */
  private async runNativeRound(input: {
    actionId: string;
    taskId: string;
    roundId: string;
    question: string;
    permissionPreset: PermissionPreset;
    planner: PlanningAdapter;
  }): Promise<void> {
    if (this.busy.has(input.taskId)) throw new Error('同一任务已有执行中的工具循环');
    const action = this.tasks.getNativeAction(input.taskId, input.actionId);
    if (!action || action.state !== 'prepared') {
      this.deps.emit({
        type: 'log',
        at: Date.now(),
        taskId: input.taskId,
        level: 'info',
        message: action
          ? `下一动作 ${action.actionId} 当前为 ${action.state}，不会重复派发。`
          : `找不到下一动作 ${input.actionId}，不会派发执行器。`
      });
      return;
    }
    this.busy.add(input.taskId);
    const steer = new AbortController();
    this.steerControllers.set(input.taskId, steer);
    const claimed = this.tasks.beginNativeActionDispatch(input.taskId, input.actionId);
    if (!claimed) {
      this.busy.delete(input.taskId);
      return;
    }
    const task = this.tasks.get(input.taskId);
    const runId = task.runId ?? input.taskId;
    const signal = this.taskSignal(input.taskId);
    const nativeContextManager = this.deps.nativeContextManager?.() ?? null;
    try {
      // 暂停/取消会在 Runtime 里留下取消标记；恢复后的新回合必须先清掉，
      // 否则第一次工具调用会被当成上一轮取消的残余直接拒绝。
      resetTaskCancellation(input.taskId);
      const rootDir = await this.resolveWorkspace(task);
      // 本轮起点的真实工作区快照：暂停时用它算本轮差集，供恢复判定在途调用。
      try {
        this.roundStartSnapshots.set(input.taskId, snapshotWorkspace(rootDir));
      } catch {
        this.roundStartSnapshots.delete(input.taskId);
      }
      const allowedTools = allowedToolsForPreset(input.permissionPreset);
      const participantId = task.executionPolicy?.selectedSourceId ?? task.debateAgentIds?.[0];
      const grant: TaskGrant = {
        taskId: input.taskId,
        permissionPreset: input.permissionPreset,
        approvalPolicy: 'ask',
        rootDir,
        allowedTools: [...allowedTools] as TaskGrant['allowedTools'],
        expiresAt: Date.now() + GRANT_TTL_MS,
        grantVersion: 1,
        stepApproval: this.deps.stepApproval?.() ?? approvalPolicyFor(input.permissionPreset).stepApproval
      };
      this.tasks.patch(input.taskId, { runId, executionEngine: 'single-tool-loop/v1' });
      if (this.tasks.get(input.taskId).status === 'planning') {
        this.tasks.transition(input.taskId, 'executing', { workspaceRoot: rootDir });
      }
      this.emitCycleStage(input.taskId, 'IMPLEMENTATION', 'started');
      /**
       * 执行模式与检查点连续性（ADR 0021 §4.6）。
       *
       * 第一轮按能力选择走源端还是应用桥；之后沿用同一个模式，不在轮次之间
       * 自由改选。恢复前核对源、模式、目录、权限档、参数指纹与版本，任一项
       * 不符就不把旧 session id 交给新的运行，并留下原因。
       */
      const cliId = participantId?.startsWith('cli:') ? participantId.slice('cli:'.length) : undefined;
      const binding = cliId ? cliExecutionBinding(cliId, input.permissionPreset) : null;
      const lockedMode = task.nativeExecutionMode ?? task.nativeCheckpoint?.mode;
      const stored = task.nativeCheckpoint;
      const mismatches = stored && task.nativeSessionId
        ? compareNativeCheckpoint(
            stored,
            {
              ...(cliId ? { cliId } : {}),
              mode: lockedMode ?? stored.mode,
              cwd: rootDir,
              permissionPreset: input.permissionPreset,
              ...(binding ? { version: binding.version, fingerprint: binding.fingerprint } : { fingerprint: '' })
            }
          )
        : [];
      const resumeSessionId = mismatches.length > 0 ? undefined : task.nativeSessionId;
      if (mismatches.length > 0) {
        this.deps.emit({
          type: 'log',
          at: Date.now(),
          taskId: input.taskId,
          level: 'warn',
          message: `检查点与当前执行条件不一致（${mismatches.join('、')}），本轮不沿用原会话：不自动重放有副作用的动作。`
        });
      }
      const checkpointMeta = cliId
        ? {
            cwd: rootDir,
            permissionPreset: input.permissionPreset,
            ...(binding ? { cliId: binding.cliId, fingerprint: binding.fingerprint, version: binding.version } : {})
          }
        : null;
      // 工程原生工具循环也走同一个记忆注入点：只给 Provider 的 system，
      // 网页/CLI 由 attachMemory 判 skipped，不把记忆塞进用户问题。
      const memoryService = getMemoryService();
      const memoryIdentity = this.memoryIdentityFor(task, rootDir);
      const memoryProof = proofOfMemoryIdentity(memoryIdentity);
      this.noteMemoryIdentity(task, rootDir);
      const memoryAttach = memoryService?.attach(
        {
          question: input.question,
          stage: 'initial',
          memory: {
            conversationId: task.conversationId ?? `task:${input.taskId}`,
            ...(memoryProof.projectId ? { projectId: memoryProof.projectId } : {}),
            ...(memoryProof.workspaceId ? { workspaceId: memoryProof.workspaceId } : {}),
            injectionPoint: 'native-tool-loop',
            taskId: input.taskId,
            roundId: input.roundId,
            overrideLine: true
          }
        },
        {
          sourceType: input.planner.sourceType ?? (input.planner.concurrent ? 'cloud' : 'web'),
          agentId: participantId ?? input.planner.siteLabel,
          ...(input.planner.contextMeta?.providerId ? { providerId: input.planner.contextMeta.providerId } : {}),
          ...(input.planner.contextMeta?.modelId ? { modelId: input.planner.contextMeta.modelId } : {})
        }
      );
      let outcome: NativeTaskRunResult;
      let nativeMemoryCalls = 0;
      let nativeRunError: string | undefined;
      const finalizedMemoryCalls = new Set<string>();
      // 技能正文与对内 MCP 工具契约属于本轮 system 数据；技能副本缺失时只记
      // 日志、如实少加载，不用别的版本顶上。
      const skillContext = this.deps.skillContext?.(task, {
        runId,
        roundId: input.roundId
      }) ?? { system: [], missing: [] };
      for (const reason of skillContext.missing) {
        this.deps.emit({
          type: 'log',
          at: Date.now(),
          taskId: input.taskId,
          level: 'warn',
          message: `本轮技能未加载：${reason}`
        });
      }
      const memorySystem = memoryAttach?.task.system ?? [];
      const memoryTail = memorySystem.length > 0
        && memorySystem[memorySystem.length - 1].includes(MEMORY_BLOCK_PREFIX)
        ? memorySystem.slice(-1)
        : [];
      const systemLines = [
        ...memorySystem.slice(0, memorySystem.length - memoryTail.length),
        ...skillContext.system,
        ...(this.deps.dynamicToolHints?.(task) ?? []),
        // Provider 把 system 段合并成一条消息；记忆块必须是最后一段，
        // 否则 L3 会把后面的技能/提示也切进哈希，三哈希永远对不上。
        ...memoryTail
      ];
      try {
        let contextRetries = 0;
        for (let attempt = 1; ; attempt += 1) {
          const liveTask = this.tasks.get(input.taskId);
          try {
            outcome = await runNativeTask({
              taskId: input.taskId,
              runId,
              roundId: input.roundId,
              goalVersion: task.goalVersion ?? 1,
              ...(participantId ? { participantId } : {}),
              question: task.acceptedConversationPlan
                ? [
                    input.question,
                    `会话计划 v${task.acceptedConversationPlan.version}（用户已确认）`,
                    JSON.stringify(task.acceptedConversationPlan)
                  ].join('\n\n')
                : input.question,
              ...(systemLines.length > 0 ? { system: systemLines } : {}),
              rootDir,
              grant,
              planner: input.planner,
              dbPath: this.deps.dbPath(),
              emit: event => this.deps.emit(event),
              signal,
              steerSignal: steer.signal,
              steerRequested: () => steer.signal.aborted,
              ...(nativeContextManager ? { contextManager: nativeContextManager } : {}),
              ...(this.deps.runTool ? { runTool: this.deps.runTool } : {}),
              ...(liveTask.nativeHistory?.length ? { history: liveTask.nativeHistory } : {}),
              ...(liveTask.nativeSessionId ? { sessionId: liveTask.nativeSessionId } : {}),
              ...((liveTask.nativeExecutionMode ?? lockedMode)
                ? { lockedMode: liveTask.nativeExecutionMode ?? lockedMode }
                : {}),
              onCheckpoint: checkpoint =>
                checkpointMeta
                  ? this.persistNativeCheckpoint(input.taskId, checkpoint, { ...checkpointMeta, mode: checkpoint.mode })
                  : this.persistNativeCheckpoint(input.taskId, checkpoint),
              // 模型只提交阶段建议与依据；能不能切、切到第几次实例由应用校验。
              onStageProposal: proposal => this.handleStageProposal(input.taskId, input.roundId, proposal),
              // 同一轮里一旦真实证据已经满足目标，就不再执行后续分析工具：
              // 长任务不该因为模型反复「再分析一下」而一直跑下去。
              onProgress: results => this.goalEvidenceSatisfied(input.taskId, results),
              onModelCallFinished: (call: NativeModelCallEvidence) => {
                if (finalizedMemoryCalls.has(call.callId)) return;
                finalizedMemoryCalls.add(call.callId);
                nativeMemoryCalls += 1;
                if (!memoryService || !memoryAttach) return;
                try {
                  finalizeNativeMemoryCall(memoryService, memoryAttach.pending, call);
                } catch {
                  // 记忆证据是旁路；写失败不能让已经完成的模型调用变成任务失败。
                }
              },
              // 执行中插入局部验证：工具结果落库后，如果它是一个真实检查（编译/测试/
              // 运行断言/诊断），影子记录一次「验证 → 回到执行」。当前只记录事实，
              // 不改变工具派发；同轮切换由后续批次接入。
              onSafePoint: point => {
                if (point.phase !== 'after-result' || point.status !== 'completed') return;
                // Provider 调用的是原生名（shell_run / fs_writeFile）；证据判定认的是
                // 规范名（shell.run / fs.writeFile），不转一次会把真实检查漏掉。
                const canonical = canonicalToolName(point.tool) ?? point.tool;
                let kinds: string[] = [];
                try {
                  kinds = stepEvidenceKinds({ tool: canonical, args: point.args });
                } catch {
                  kinds = [];
                }
                if (kinds.length === 0) return;
                const result = point.result && typeof point.result === 'object'
                  ? point.result as Record<string, unknown>
                  : null;
                const command = typeof result?.command === 'string' ? result.command : '';
                const exitCode = typeof result?.exitCode === 'number' ? result.exitCode : null;
                const refs = [
                  `tool:${canonical}${point.sourceCallId ? `:${point.sourceCallId}` : ''}`,
                  ...(command ? [`cmd:${command}#${String(exitCode ?? 'unknown')}`] : [])
                ];
                const checked = `执行中核对 ${canonical}${command ? `：${command}` : ''}${exitCode !== null ? `（退出码 ${String(exitCode)}）` : ''}`;
                this.emitCycleStage(input.taskId, 'VERIFICATION', 'started', checked, {
                  trigger: 'LOCAL_VERIFICATION',
                  evidenceRefs: refs
                });
                this.emitCycleStage(input.taskId, 'VERIFICATION', 'completed');
                this.emitCycleStage(input.taskId, 'IMPLEMENTATION', 'started', '验证结果已拿到，继续执行', {
                  trigger: 'LOCAL_VERIFICATION',
                  evidenceRefs: refs
                });
              }
            });
            break;
          } catch (error) {
            nativeRunError = error instanceof Error ? error.message : String(error);
            if (this.taskIsStopping(this.tasks.get(input.taskId).status) || signal.aborted) {
              this.deps.emit({
                type: 'log',
                at: Date.now(),
                taskId: input.taskId,
                level: 'warn',
                message: `原生工具循环已停止：${error instanceof Error ? error.message : String(error)}`
              });
              return;
            }
            // 上下文装不下：不把任务判死、也不新开对话；在同一会话里按真实体积
            // 压缩历史后重试。两次仍超才交给故障分类（落点 interrupted，可继续）。
            if (isContextLimitError(error) && contextRetries < CONTEXT_RETRY_LIMIT) {
              contextRetries += 1;
              const liveHistory = this.tasks.get(input.taskId).nativeHistory ?? [];
              const pruned = pruneNativeHistoryForSend(liveHistory, contextRetries === 1
                ? { maxToolChars: 2_000, maxTotalChars: 90_000, keepRecentToolResults: 5 }
                : { maxToolChars: 600, maxTotalChars: 24_000, keepRecentToolResults: 2 });
              this.deps.emit({
                type: 'context.event',
                at: Date.now(),
                taskId: input.taskId,
                event: 'context.compaction.started',
                context: {
                  contextId: `prune:${input.roundId}`,
                  ownerType: 'agent-task',
                  ownerId: input.taskId,
                  reason: `模型报告上下文超限；在同一会话内压缩后重试（第 ${String(contextRetries)} 次）`
                }
              });
              if (pruned.afterChars < pruned.beforeChars) {
                this.tasks.patch(input.taskId, { nativeHistory: pruned.history });
                this.deps.emit({
                  type: 'log',
                  at: Date.now(),
                  taskId: input.taskId,
                  level: 'info',
                  message:
                    `模型报告上下文超限：${nativeRunError.slice(0, 160)}；` +
                    `已在同一会话内把历史从 ${String(pruned.beforeChars)} 压到 ${String(pruned.afterChars)} 字符，` +
                    `重试（${String(contextRetries)}/${String(CONTEXT_RETRY_LIMIT)}），不新建对话。`
                });
                continue;
              }
              this.deps.emit({
                type: 'context.event',
                at: Date.now(),
                taskId: input.taskId,
                event: 'context.compaction.failed',
                context: {
                  contextId: `prune:${input.roundId}`,
                  ownerType: 'agent-task',
                  ownerId: input.taskId,
                  reason: '历史已经是压缩后的最短形式，无法再缩减'
                }
              });
            }
            if (!isChannelRetryableFault(error) || attempt >= CHANNEL_RETRY_LIMIT) throw error;
            this.deps.emit({
              type: 'log',
              at: Date.now(),
              taskId: input.taskId,
              level: 'warn',
              message:
                `模型通道中断：${nativeRunError}；保留已落盘的工具结果与检查点，` +
                `自动重连（${String(attempt + 1)}/${String(CHANNEL_RETRY_LIMIT)}）。`
            });
            if (!await waitForChannelRetry(500 * 2 ** (attempt - 1), signal)) return;
          }
        }
      } finally {
        // 正常路径由每个真实模型回合各自收口。只有调用层在产生任何回合前
        // 失败/退出时才写轮级兜底，不能拿一次 undefined 覆盖多回合事实。
        if (memoryAttach && memoryService && nativeMemoryCalls === 0) {
          try {
            finalizeNativeMemoryFallback(
              memoryService,
              memoryAttach.pending,
              nativeRunError
            );
          } catch {
            // 同上：记忆审计不能改写任务结果。
          }
        }
      }
      this.tasks.updateRound(input.roundId, {
        status: 'answer_ready',
        answerText: outcome.text,
        completedAt: Date.now()
      });
      this.persistNativeCheckpoint(
        input.taskId,
        {
          history: outcome.history,
          ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
          mode: outcome.executionPath === 'native' ? 'native' : 'bridge'
        },
        checkpointMeta
          ? { ...checkpointMeta, mode: outcome.executionPath === 'native' ? 'native' : 'bridge' }
          : undefined
      );
      await this.finishNativeExecution(
        input.taskId,
        input.roundId,
        outcome.results,
        outcome.cli,
        {
          actionId: input.actionId,
          answerText: outcome.text,
          ...(outcome.goalClosure ? { goalClosure: outcome.goalClosure } : {})
        }
      );
      this.tasks.updateNativeActionState({
        taskId: input.taskId,
        actionId: input.actionId,
        state: 'settled',
        reportRoundId: input.roundId,
        reason: '执行结果已写入报告并完成本次收口判定'
      });
    } finally {
      this.busy.delete(input.taskId);
      if (this.steerControllers.get(input.taskId) === steer) this.steerControllers.delete(input.taskId);
      this.releaseTaskSignal(input.taskId, signal);
      const queued = this.queuedNativeRounds.get(input.taskId);
      if (queued) {
        this.queuedNativeRounds.delete(input.taskId);
        this.launchNativeAction(input.taskId, queued);
      }
    }
  }

  /**
   * 只消费已落盘的下一动作；进程内队列仅作忙碌唤醒，重启后从 journal 读取。
   */
  private launchNativeAction(taskId: string, actionId: string): void {
    const current = this.tasks.get(taskId);
    const action = this.tasks.getNativeAction(taskId, actionId);
    if (!action) {
      this.deps.emit({
        type: 'log',
        at: Date.now(),
        taskId,
        level: 'warn',
        message: `下一动作 ${actionId} 不在任务记录里，拒绝派发。`
      });
      return;
    }
    if (action.state !== 'prepared') {
      this.deps.emit({
        type: 'log',
        at: Date.now(),
        taskId,
        level: 'info',
        message: `下一动作 ${actionId} 已是 ${action.state}，不重复调用执行器。`
      });
      return;
    }
    if (this.taskIsStopping(current.status)) {
      this.tasks.updateNativeActionState({
        taskId,
        actionId,
        state: 'superseded',
        reason: `任务已停止（${current.status}）`
      });
      this.deps.emit({
        type: 'log',
        at: Date.now(),
        taskId,
        level: 'info',
        message: `任务已停止（${current.status}），排队中的下一动作不再启动。`
      });
      return;
    }
    const goalVersion = current.goalVersion ?? current.goalContract?.goalVersion ?? 1;
    const currentSource = current.executionPolicy?.selectedSourceId ?? current.debateAgentIds?.[0];
    if (action.goalVersion !== goalVersion || (action.sourceId && currentSource && action.sourceId !== currentSource)) {
      this.tasks.updateNativeActionState({
        taskId,
        actionId,
        state: 'superseded',
        reason: action.goalVersion !== goalVersion
          ? `目标版本已从 v${String(action.goalVersion)} 变为 v${String(goalVersion)}`
          : `任务主源已从 ${action.sourceId} 变为 ${currentSource}`
      });
      this.deps.emit({
        type: 'log',
        at: Date.now(),
        taskId,
        level: 'warn',
        message: `旧下一动作未派发：目标或主源已经变化；当前目标${currentSource ? `（${currentSource}）` : ''}不会被旧动作推进。`
      });
      return;
    }
    if (this.busy.has(taskId)) {
      this.queuedNativeRounds.set(taskId, actionId);
      this.deps.emit({
        type: 'log',
        at: Date.now(),
        taskId,
        level: 'info',
        message: `下一动作已排队：等当前工具循环收口后自动开始（${action.actionId}）。`
      });
      return;
    }
    try {
      void this.runNativeRound({
        actionId,
        taskId,
        roundId: action.roundId,
        question: action.question ?? this.questionWithConfirmedGoal(current, action.requestText),
        permissionPreset: action.permissionPreset,
        planner: this.adapterFor(taskId)
      }).catch(error => this.fail(taskId, error));
    } catch (error) {
      this.fail(taskId, error);
    }
  }

  /**
   * 用户明确给新指令/新方案或换源时，旧动作不能再派发。
   *
   * 能找到报告的派发动作按报告结算，保留真实结果；其余（未派发、结果未知）
   * 标记为 superseded，只留历史。用户主动重试因此是一条新的动作身份，不会
   * 被折叠回旧动作，也不会把可能已经发生的写入再重放一遍。
   */
  private retireOpenNativeActions(taskId: string, reason: string): number {
    const task = this.tasks.get(taskId);
    const open = (task.nativeActions ?? []).filter(item =>
      item.state === 'prepared' || item.state === 'dispatching' || item.state === 'unknown'
    );
    if (open.length === 0) return 0;
    const reports = this.deps.store.allReportsFor(taskId);
    for (const action of open) {
      const report = action.state === 'dispatching'
        ? reports.find(item => item.roundId === action.roundId) ?? null
        : null;
      if (report) {
        this.tasks.updateNativeActionState({
          taskId,
          actionId: action.actionId,
          state: 'settled',
          reportRoundId: report.roundId,
          reason
        });
      } else {
        this.tasks.updateNativeActionState({
          taskId,
          actionId: action.actionId,
          state: 'superseded',
          reason
        });
      }
    }
    return open.length;
  }

  private persistNativeCheckpoint(
    taskId: string,
    checkpoint: { history: NativeMessage[]; sessionId?: string; mode: 'native' | 'bridge' },
    meta?: {
      mode: 'native' | 'bridge';
      cwd: string;
      permissionPreset: PermissionPreset;
      cliId?: string;
      fingerprint?: string;
      version?: string | null;
    }
  ): void {
    this.tasks.patch(taskId, {
      nativeHistory: checkpoint.history,
      ...(checkpoint.sessionId ? { nativeSessionId: checkpoint.sessionId } : {}),
      ...(meta
        ? {
            nativeExecutionMode: meta.mode,
            nativeCheckpoint: {
              mode: meta.mode,
              cwd: meta.cwd,
              permissionPreset: meta.permissionPreset,
              ...(meta.cliId ? { cliId: meta.cliId } : {}),
              ...(meta.version !== undefined ? { version: meta.version } : {}),
              fingerprint: meta.fingerprint ?? ''
            }
          }
        : {})
    });
  }

  /** 委派入口的父任务现状；不存在时抛错，由 IPC 层转成可读原因。 */
  taskForDelegation(taskId: string): AgentTask {
    return this.tasks.get(taskId);
  }

  /** 子任务结果写回父任务：只保留最近 20 条，证据与验收结论一起存。 */
  recordCliDelegation(
    taskId: string,
    view: import('../shared/cli-delegation').CliDelegationView
  ): void {
    const task = this.tasks.get(taskId);
    this.tasks.patch(taskId, {
      cliDelegations: [...(task.cliDelegations ?? []), view].slice(-20)
    });
  }

  /**
   * 本地直接执行可识别的检查，把真实结果补进本轮报告。
   *
   * 只按应用写下的命令执行，不解析模型的回显；read-only 不执行测试。
   * 超时/取消都记为失败或取消，不伪造通过。
   */
  /**
   * 应用回读本轮写过的文件，返回真实 sha256。
   *
   * 只读本轮 `fs` 写步骤的结果路径；读不到、不是普通文件、超过上限的一律跳过，
   * 不补造指纹。这样非代码交付的「已验证」有真实的盘上内容作证，而不是模型自述。
   */
  private async collectAppReadback(
    task: { workspaceRoot?: string | null },
    steps: readonly StepResult[]
  ): Promise<Array<{ path: string; sha256: string }>> {
    const root = task.workspaceRoot?.trim();
    if (!root) return [];
    const targets = new Set<string>();
    for (const step of steps) {
      if (step.status !== 'completed') continue;
      const result = step.result && typeof step.result === 'object'
        ? step.result as Record<string, unknown>
        : null;
      const fromResult = typeof result?.path === 'string' ? result.path : '';
      const args = step.args && typeof step.args === 'object'
        ? step.args as Record<string, unknown>
        : null;
      const fromArgs = typeof args?.path === 'string' ? args.path : '';
      const target = fromResult || fromArgs;
      // 只回读写操作落盘的目标；读工具传进来的是读路径，不是本轮交付。
      if (!target || !WORKSPACE_WRITE_TOOLS.has(step.tool)) continue;
      targets.add(path.isAbsolute(target) ? target : path.resolve(root, target));
    }
    const reads: Array<{ path: string; sha256: string }> = [];
    for (const absolute of targets) {
      try {
        const stat = await fs.stat(absolute);
        if (!stat.isFile() || stat.size > MAX_APP_READBACK_BYTES) continue;
        const buffer = await fs.readFile(absolute);
        reads.push({ path: absolute, sha256: createHash('sha256').update(buffer).digest('hex') });
      } catch {
        // 文件已删除或读不到：不记回读，让验证保持未通过。
      }
    }
    return reads;
  }

  private async withLocalCheckEvidence(
    taskId: string,
    roundId: string,
    steps: StepResult[],
    signal: AbortSignal
  ): Promise<StepResult[]> {
    const task = this.tasks.get(taskId);
    if (task.permissionPreset === 'read-only' || !task.workspaceRoot) return steps;
    const commands = steps
      .filter(step => step.tool === 'shell.run' || step.tool === 'test.run')
      .map(step => {
        const args = step.args && typeof step.args === 'object' ? step.args as Record<string, unknown> : null;
        return typeof args?.command === 'string' ? args.command : '';
      })
      .filter(Boolean);
    const seen = new Set<string>();
    const checks = commands.flatMap(command => extractLocalChecks(command))
      .filter(check => {
        if (seen.has(check.command)) return false;
        seen.add(check.command);
        return true;
      });
    if (checks.length === 0) return steps;
    const added = [...steps];
    for (const [index, check] of checks.entries()) {
      if (signal.aborted || this.taskIsStopping(this.tasks.get(taskId).status)) break;
      const alreadyAuthoritative = steps.some(step => {
        if (step.tool !== 'test.run') return false;
        const args = step.args && typeof step.args === 'object' ? step.args as Record<string, unknown> : null;
        const result = step.result && typeof step.result === 'object' ? step.result as Record<string, unknown> : null;
        return args?.command === check.command && typeof result?.exitCode === 'number';
      });
      if (alreadyAuthoritative) continue;
      const cwd = path.resolve(task.workspaceRoot, check.cwd ?? '.');
      const at = Date.now();
      const outcome = await this.spawnLocalCheck(check.command, cwd, signal);
      const passed = !outcome.timedOut && !outcome.signal && outcome.exitCode === 0;
      added.push({
        stepId: `local-check-${roundId}-${String(index)}`,
        tool: 'test.run',
        status: passed ? 'completed' : 'failed',
        verified: passed,
        durationMs: Date.now() - at,
        args: { command: check.command, cwd },
        result: {
          command: check.command,
          cwd,
          roundId,
          source: 'local-runtime',
          exitCode: outcome.exitCode,
          ...(outcome.signal ? { signal: outcome.signal } : {}),
          timedOut: outcome.timedOut,
          stdout: outcome.stdout,
          stderr: outcome.stderr
        },
        ...(passed ? {} : { error: outcome.timedOut ? `本地检查超时：${check.command}` : `本地检查退出码 ${String(outcome.exitCode ?? '未知')}${outcome.signal ? `（信号 ${outcome.signal}）` : ''}` })
      });
      this.deps.emit({
        type: 'log',
        at: Date.now(),
        taskId,
        level: passed ? 'info' : 'warn',
        message: `本地直接执行检查：${check.command}（cwd ${cwd}，轮次 ${roundId}）→ ${passed ? '通过' : `退出码 ${String(outcome.exitCode ?? '未知')}${outcome.signal ? ` / 信号 ${outcome.signal}` : ''}${outcome.timedOut ? ' / 超时' : ''}`}`
      });
    }
    return added;
  }

  private spawnLocalCheck(
    command: string,
    cwd: string,
    signal: AbortSignal
  ): Promise<{ exitCode: number | null; signal: string | null; timedOut: boolean; stdout: string; stderr: string }> {
    return new Promise(resolve => {
      const child = spawn('bash', ['-lc', command], {
        cwd,
        detached: true,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;
      const settle = (exitCode: number | null, sig: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve({ exitCode, signal: sig, timedOut, stdout: stdout.slice(-4000), stderr: stderr.slice(-4000) });
      };
      const stop = () => {
        try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* 已退出 */ }
        setTimeout(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* 已退出 */ } }, 2000).unref?.();
      };
      const timer = setTimeout(() => { timedOut = true; stop(); }, 5 * 60 * 1000);
      const onAbort = () => { stop(); };
      signal.addEventListener('abort', onAbort, { once: true });
      child.stdout?.on('data', (chunk: Buffer | string) => { if (stdout.length < 200_000) stdout += String(chunk); });
      child.stderr?.on('data', (chunk: Buffer | string) => { if (stderr.length < 200_000) stderr += String(chunk); });
      child.on('error', (error: Error) => { stderr += String(error); settle(null, null); });
      child.on('close', (code: number | null, sig: NodeJS.Signals | null) => settle(code, sig));
    });
  }

  private async finishNativeExecution(
    taskId: string,
    roundId: string,
    results: readonly ToolCallResult[],
    cli?: CliNativeEvidence,
    meta?: {
      actionId?: string;
      answerText?: string;
      goalClosure?: { reason: string; evidenceRefs: string[]; blockedCalls: number };
    }
  ): Promise<void> {
    const task = this.tasks.get(taskId);
    // 源端执行没有应用网关结果：事实来自进程、真实工具事件与工作区 diff。
    // 两条来源都进同一份报告，不因为 CLI 自己跑完就跳过验收。
    let stepResults = [
      ...results.map(nativeStepResult),
      ...(cli ? cliEvidenceSteps(cli) : [])
    ];
    // 模型把测试包进组合 shell 时，外壳退出码不是测试的真实结果。应用自己
    // 认出测试命令并在当前工作区复跑一次，记录真实退出码/信号/超时/cwd/轮次。
    stepResults = await this.withLocalCheckEvidence(taskId, roundId, stepResults, this.taskSignal(taskId));
    const previousReports = this.deps.store.allReportsFor(taskId);
    // 目标改版后，旧版本未通过的检查不再阻断新版本：v2 的检查与证据按新标准重算。
    // 不这样做，v1 阶段一条被替代脚本留下的失败会一直被携带，模型交付了新格式
    // 也永远停在 WAIT_USER（真机 2026-12-09：JSON 已正确、5/5 校验通过仍不通过）。
    const revisionAt = this.lastGoalRevisionAt(taskId);
    const reportsForChecks = revisionAt > 0
      ? previousReports.filter(report => report.createdAt >= revisionAt)
      : previousReports;
    // 原生 fs 写不会带 changedSha256：应用在执行结束后自己回读一遍改动文件，
    // 否则纯 Markdown / 数据交付永远判「改了文件但没有检查」，白开修复轮。
    const appReads = await this.collectAppReadback(task, stepResults);
    const verification = verifyExecution(stepResults, {
      plannedKinds: requestedEvidenceKinds(task.userPrompt),
      previousReports: reportsForChecks,
      currentRoundId: roundId,
      ...(appReads.length > 0 ? { appReads } : {})
    });
    const artifactHashes = {
      // 应用回读只能补没有写结果时的基线；同一路径若既有真实写指纹又有
      // 轮末回读，写指纹必须赢。否则外部漂移后再回读会把漂移洗成新基线。
      ...artifactHashesFromAppReads(task.workspaceRoot, appReads),
      ...artifactHashesFromResults(stepResults, task.workspaceRoot)
    };
    if (Object.keys(artifactHashes).length > 0) {
      verification.artifactHashes = artifactHashes;
    }
    const completion = assessExecutionCompletion(stepResults, verification, {
      // 用户明确要截图时，截图失败是交付缺口，不能因为「已有写文件+测试」被当成辅助失败忽略。
      // 原生截图有两个真实工具：screen.capture 与 computer.screenshot，二者都算。
      requiredTools: /截图|截屏|屏幕截图|screenshot/i.test(task.userPrompt)
        ? new Set(['screen.capture', 'computer.screenshot'])
        : undefined,
      requireScreenshot: /截图|截屏|屏幕截图|screenshot/i.test(task.userPrompt)
    });
    // 工作区版本：提交 + 脏改动指纹。事实写入时带上它，重启/漂移后可以判断
    // 这条证据是否仍属于当前工作区。
    const versionSnapshot = task.workspaceRoot ? snapshotWorkspace(task.workspaceRoot) : null;
    const workspaceVersion = versionSnapshot?.head
      ? `${versionSnapshot.head}:${createHash('sha256')
          .update([...versionSnapshot.entries.entries()]
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([path, entry]) => `${path}\u0000${entry}`)
            .join('\n'))
          .digest('hex')
          .slice(0, 16)}`
      : undefined;
    const report: ExecutionReport = {
      protocol: PROTOCOL,
      type: 'execution_report',
      taskId,
      roundId,
      planId: `native-${roundId}`,
      status: completion.status,
      results: stepResults,
      executionFacts: stepResults.map(step => factFromStep(step, {
        taskId,
        roundId,
        ...(workspaceVersion ? { workspaceVersion } : {})
      })),
      errors: stepResults
        .filter(item => item.status === 'failed')
        .map(item => ({
          stepId: item.stepId,
          code: 'TOOL_EXECUTION_FAILED',
          message: item.error ?? `${item.tool} 执行失败`
        })),
      nextAction: completion.nextAction,
      createdAt: Date.now(),
      ...(meta?.answerText?.trim()
        ? {
            answer: {
              chars: meta.answerText.trim().length,
              sha256: createHash('sha256').update(meta.answerText.trim(), 'utf8').digest('hex')
            }
          }
        : {}),
      evidence: buildEvidenceLedger(stepResults),
      verification
    };
    if (report.verification && report.verification.changedFiles > 0) {
      const stats = collectDiffStats({
        workspaceRoot: task.workspaceRoot,
        paths: report.verification.changedPaths ?? []
      });
      report.verification = withDiffStats(report.verification, stats);
    }
    this.deps.store.insertReport(report);
    this.recordCliSessions(taskId, report);
    // 问题分析卡片：只从这份真实报告归纳发现与未确认项，带任务/轮次归属；
    // 不改任务状态、目标或验收。同一张卡只留最新版本。
    try {
      const analysisCard = cardFromExecutionReport({
        report: {
          roundId,
          results: stepResults,
          verification,
          errors: report.errors
        },
        taskId,
        conversationId: task.conversationId ?? taskId,
        runId: task.runId ?? taskId,
        ...(task.workspaceRoot ? { projectId: task.workspaceRoot } : {}),
        ...(typeof task.goalVersion === 'number' ? { goalVersion: task.goalVersion } : {}),
        ...(report.planId ? { planVersion: report.planId } : {}),
        stageInstance: Math.max(
          1,
          projectStageTransitions(this.deps.store.listEvents(taskId)).transitions
            .filter(item => item.stage === 'ANALYSIS').length
        ),
        at: Date.now(),
        previous: this.tasks.get(taskId).analysisCards?.at(-1) ?? null
      });
      if (analysisCard) {
        this.tasks.patch(taskId, {
          analysisCards: mergeAnalysisCards(this.tasks.get(taskId).analysisCards ?? [], [analysisCard])
        });
        this.deps.emit({
          type: 'analysis.card.created',
          at: Date.now(),
          taskId,
          roundId,
          card: analysisCard
        });
      }
    } catch {
      // 卡片是旁路产物：生成失败不能改写已经完成的执行与验收。
    }
    if (meta?.goalClosure) {
      // 这里只保存“模型循环内曾认定满足”的事实；真正对外发布要等报告落库、
      // 审核与整轮目标证据评估完成，避免把尚未交付的中间状态写成最终满足。
      this.rememberPendingGoalClosure(taskId, roundId, meta.goalClosure);
    }
    // 模型可能在工具循环里已经把阶段切走（例如切到验证并完成）；这时再补一条
    // IMPLEMENTATION completed 会变成「完成前没有开始记录」。只有仍停在执行阶段才收口。
    const stageBeforeReport = projectStageTransitions(this.deps.store.listEvents(taskId)).transitions.at(-1)?.stage;
    if (stageBeforeReport === undefined || stageBeforeReport === 'IMPLEMENTATION') {
      this.emitCycleStage(taskId, 'IMPLEMENTATION', 'completed');
    }
    this.deps.emit({ type: 'report.ready', at: Date.now(), taskId, roundId, report });
    // 验证与审核分开记录：报告落库后先核对真实检查与证据，再进入独立评审。
    // 原来这两段共用 REVIEW「检查与审核」，诊断里看不出验证失败还是审核发现。
    this.emitCycleStage(
      taskId,
      'VERIFICATION',
      'started',
      '核对本轮工具结果与检查证据',
      {
        trigger: 'ROUND_VERIFICATION',
        evidenceRefs: [`report:${roundId}`]
      }
    );
    this.emitCycleStage(
      taskId,
      'VERIFICATION',
      verification.verified ? 'completed' : 'skipped',
      verification.verified ? undefined : '验证未通过，进入审核与修复判定',
      { evidenceRefs: [`report:${roundId}`] }
    );
    // 原生工具调用用的是 callId，工作项按会话计划 stepId 建（wt-<stepId>），
    // 事件里的 `wt-${callId}` 查不到。这里按「产物路径 + 通过的检查」把成果
    // 归到对应工作项；关联不明确时保持原状态，不猜。
    this.reconcileNativeWorkItems(taskId, report);
    try {
      this.deps.onReport?.(task, report);
    } catch {
      // 轨迹是旁路；失败不能改写已经发生的执行。
    }
    // 取消/暂停可能发生在报告落库前后。真实结果照常保留，但已停止的任务
    // 不能再被推进到 verifying / report_pending，否则终态会被下一轮覆盖。
    if (this.taskIsStopping(this.tasks.get(taskId).status)) return;
    if (this.tasks.get(taskId).status === 'executing') {
      this.tasks.transition(taskId, 'verifying');
    }
    this.emitCycleStage(taskId, 'REVIEW', 'started', '按需审核本轮执行结果', { trigger: 'PLANNED_REVIEW' });
    let review: {
      reviewer: string;
      verdict: string;
      issues: string[];
      needsFix: boolean;
      reviewStatus?: 'completed' | 'not_required' | 'source_unavailable' | 'call_failed' | 'no_valid_conclusion';
      reviewRequired?: boolean;
      requiredMissing?: boolean;
      contradiction?: boolean;
      issueDetails?: import('../shared/contracts').ReviewIssueDetail[];
      modelReview?: { model: boolean; reason: string; factors: string[] };
      modelReviewRequired?: boolean;
      reviewSkippedReason?: string;
    } | null = null;
    if (this.deps.review) {
      const reviewPlan = this.nativeReviewPlan(this.tasks.get(taskId), report);
      if (!reviewPlan) {
        this.deps.emit({
          type: 'log',
          at: Date.now(),
          taskId,
          level: 'info',
          message: '执行后模型审核未调用：本轮没有真实工具执行可供规则审核，保留“未发生”。'
        });
      } else {
        const reviewController = new AbortController();
        const reviewWatcher = setInterval(() => {
          const status = this.tasks.get(taskId).status;
          if (['cancel_requested', 'cancelling', 'cancelled', 'pause_requested', 'pausing', 'paused', 'interrupted', 'failed', 'completed'].includes(status)) {
            reviewController.abort();
          }
        }, 200);
        try {
          // 审核前先落证据包摘要：问的是什么、给了哪些证据、包多大、来源是谁。
          // 结论仍由 review.ready 写；请求来源与实际后台（含降级）分开可读。
          const reviewMaterial = buildReviewMaterial(report, reviewPlan);
          const reviewPacketHash = createHash('sha256').update(reviewMaterial).digest('hex');
          const reviewEvidenceRefs = [
            `report:${roundId}`,
            `plan:${reviewPlan.planId}`,
            ...(report.verification?.changedPaths ?? []).slice(0, 10).map(item => `file:${item}`),
            ...report.results
              .filter(item => item.status === 'completed' && (item.tool === 'shell.run' || item.tool === 'test.run'))
              .slice(0, 10)
              .map(item => `tool:${item.tool}:${item.stepId}`)
          ];
          this.deps.emit({
            type: 'review.requested',
            at: Date.now(),
            taskId,
            roundId,
            stage: 'REVIEW',
            trigger: 'PLANNED_REVIEW',
            requestedSource: singleModelTask(this.tasks.get(taskId)) ? 'rules' : 'model',
            question: '审核本轮执行结果与计划是否一致；只报告能指向真实证据的问题。',
            evidenceRefs: [...new Set(reviewEvidenceRefs)],
            packetHash: reviewPacketHash,
            packetChars: reviewMaterial.length
          });
          const verdict = await this.deps.review(report, reviewPlan, this.tasks.get(taskId), reviewController.signal);
          const issueDetails = applyReviewDispositions(verdict.issueDetails, this.deps.store.listEvents(taskId));
          const reviewDecision = reviewDecisionInput(issueDetails, verdict.needsFix);
          review = {
            reviewer: verdict.reviewer,
            verdict: verdict.verdict,
            issues: verdict.issues,
            needsFix: reviewDecision.needsFix,
            ...(verdict.reviewStatus ? { reviewStatus: verdict.reviewStatus } : {}),
            ...(typeof verdict.reviewRequired === 'boolean' ? { reviewRequired: verdict.reviewRequired } : {}),
            ...(verdict.requiredMissing ? { requiredMissing: true } : {}),
            ...(verdict.contradiction ? { contradiction: true } : {}),
            ...(issueDetails ? { issueDetails } : {}),
            ...(verdict.modelReview ? { modelReview: verdict.modelReview } : {}),
            ...(verdict.modelReviewRequired ? { modelReviewRequired: true } : {}),
            ...(verdict.reviewSkippedReason ? { reviewSkippedReason: verdict.reviewSkippedReason } : {})
          };
          this.deps.emit({
            type: 'review.ready',
            at: verdict.at,
            taskId,
            roundId,
            reviewer: verdict.reviewer,
            backend: verdict.backend,
            verdict: verdict.verdict,
            issues: verdict.issues,
            needsFix: verdict.needsFix,
            ...(verdict.reviewStatus ? { reviewStatus: verdict.reviewStatus } : {}),
            ...(typeof verdict.reviewRequired === 'boolean' ? { reviewRequired: verdict.reviewRequired } : {}),
            ...(verdict.requiredMissing ? { requiredMissing: true } : {}),
            ...(verdict.contradiction ? { contradiction: true } : {}),
            ...(verdict.rawVerdict ? { rawVerdict: verdict.rawVerdict } : {}),
            ...(issueDetails ? { issueDetails } : {}),
            ...(verdict.modelReview ? { modelReview: verdict.modelReview } : {}),
            ...(verdict.modelReviewRequired ? { modelReviewRequired: true } : {}),
            ...(verdict.reviewSkippedReason ? { reviewSkippedReason: verdict.reviewSkippedReason } : {})
          });
        } catch (error) {
          this.deps.emit({
            type: 'log',
            at: Date.now(),
            taskId,
            level: 'warn',
            message: `独立评审没有完成：${error instanceof Error ? error.message : String(error)}`
          });
        } finally {
          clearInterval(reviewWatcher);
        }
      }
    }
    this.emitCycleStage(taskId, 'REVIEW', review ? 'completed' : 'skipped', review ? undefined : '未启用独立评审');
    const afterReview = this.tasks.get(taskId).status;
    if (afterReview === 'paused' || this.taskIsStopping(afterReview)) {
      // 评审期间用户暂停/取消：审核信号已经被 abort，收尾不能再把任务
      // 推回 report_pending，否则「已取消」会被下一轮状态迁移顶掉。
      return;
    }
    if (review?.requiredMissing) {
      // 必需独立审核没有形成有效结论：验证和规则审核照常保留，任务停在可恢复的
      // blocked，不把「规则通过」冒充成「独立审核通过」，也不自动完成。
      const status = review.reviewStatus ?? 'source_unavailable';
      const reason =
        `原风险策略要求独立审核，但本轮审核状态为 ${status}；` +
        '执行报告、验证结论与规则审核已保留，任务停在待审核，不会自动完成。' +
        (singleModelTask(this.tasks.get(taskId))
          ? '当前是单模型策略；要满足独立审核要求，需要换用可用的独立来源或调整风险策略。'
          : '请补齐可用的独立审核来源后重试。');
      this.tasks.transition(taskId, 'blocked', { error: reason });
      this.deps.emit({ type: 'log', at: Date.now(), taskId, level: 'warn', message: reason });
      return;
    }
    this.emitCycleStage(taskId, 'CONCLUSION', 'started', review?.needsFix ? '评审要求修复' : undefined);
    this.tasks.transition(taskId, 'report_pending');
    await this.continueAfterReport(taskId, report, review);
  }

  /**
   * 只用于执行后规则/模型审核的“应用事实计划”。
   *
   * 它不是模型写的计划，也不写回 store、不进入 Runtime；步骤全部来自已经
   * 执行过的真实调用。没有调用时返回 null，让审核如实显示「未发生」。
   */
  private nativeReviewPlan(task: AgentTask, report: ExecutionReport): AgentPlan | null {
    if (report.results.length === 0) return null;
    // 原生工具循环没有独立计划产物。steps 只供规则层对照「哪些写操作算计划内」，
    // 审核材料会明确标注「无独立计划」，不把这些已发生的调用当成计划。
    const criteria = (task.goalContract?.criteria ?? [])
      .filter(item => item.status !== 'WAIVED')
      .map(item => item.description);
    const steps = report.results.map(item => ({
      id: item.stepId,
      tool: item.tool,
      args: (item.args ?? {}) as never,
      ...(item.error ? { note: item.error } : {})
    }));
    return {
      protocol: PROTOCOL,
      type: 'plan',
      taskId: task.taskId,
      roundId: report.roundId,
      title: task.title,
      description: `原生工具循环无独立计划；目标标准：${criteria.join('；') || task.userPrompt.slice(0, 500)}`,
      kind: 'implementation',
      steps: steps as AgentPlan['steps'],
      completion: { condition: criteria.join('；') || task.userPrompt.slice(0, 1000) || '完成用户要求' }
    };
  }

  /**
   * 生产工作流入口（P1-04）。
   *
   * 固定流程不经过模型规划，也不再问一遍「要不要辩」：它就是一条已经写死的
   * 能力序列。但执行仍然走既有审批、TaskGrant、Journal、执行报告与验证，
   * 所以事件、证据与交付物和模型计划完全同构。
   *
   * 条件/循环/并行在 `workflowToPlan` 里就展开成真实步骤；approval 节点只把
   * 「必须人工批准」抬上来——完全权限也不能跳过它。
   */
  async submitWorkflow(input: {
    workflow?: WorkflowDefinition;
    workflowId?: string;
    goal?: string;
    permissionPreset: PermissionPreset;
    workspaceRoot?: string;
    argsByNode?: Record<string, Record<string, unknown>>;
    inputs?: Record<string, unknown>;
    completionCondition?: string;
    /**
     * 固定工作流不向模型要计划，但恢复时可能要重新规划。这里记下当前执行档
     * 的规划成员，进程重启后才能按成员重建 adapter，不悄悄退回网页。
     */
    debateAgentIds?: readonly string[];
  }): Promise<AgentTask> {
    const known: readonly string[] = TOOL_NAMES;
    const entry = input.workflow
      ? null
      : input.workflowId
        ? findWorkflow(input.workflowId)
        : selectWorkflow(input.goal ?? '', known).entry;
    const definition = input.workflow ?? entry?.definition;
    if (!definition) {
      const selected = selectWorkflow(input.goal ?? '', known);
      throw new Error(
        input.workflowId
          ? `没有注册这个工作流：${input.workflowId}`
          : `没有可执行的固定工作流：${selected.reason}`
      );
    }
    const validation = validateWorkflow(definition, known);
    if (!validation.ok) throw new Error(`工作流定义不合法：${validation.errors.join('；')}`);

    const task = this.tasks.create({
      prompt: `工作流：${definition.title}`,
      permissionPreset: input.permissionPreset,
      ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
      planDebate: 'off',
      executionEngine: 'single-tool-loop/v1',
      ...(input.debateAgentIds && input.debateAgentIds.length > 0
        ? { debateAgentIds: [...input.debateAgentIds] }
        : {})
    });
    this.tasks.transition(task.taskId, 'planning');
    const round = this.tasks.createRound({
      taskId: task.taskId,
      inputType: 'user_prompt',
      requestText: `工作流 ${definition.id}：${definition.title}`
    });
    this.emitCycleStage(task.taskId, 'GOAL_REASONING', 'skipped', '固定工作流不调用目标分析模型');
    this.emitCycleStage(task.taskId, 'ANALYSIS', 'skipped', '固定工作流没有独立分析阶段');
    this.emitCycleStage(task.taskId, 'PLANNING', 'started');
    const built = workflowToPlan({
      definition,
      knownCapabilities: known,
      taskId: task.taskId,
      roundId: round.roundId,
      ...(input.argsByNode ? { argsByNode: input.argsByNode } : {}),
      ...(input.inputs ? { inputs: input.inputs } : {}),
      ...(input.completionCondition ? { completionCondition: input.completionCondition } : {})
    });
    if (!built.plan) {
      const message = built.error ?? '工作流无法生成计划';
      this.tasks.transition(task.taskId, 'failed', { error: message });
      this.deps.emit({ type: 'task.failed', at: Date.now(), taskId: task.taskId, error: message });
      throw new Error(message);
    }
    this.deps.emit({
      type: 'workflow.run',
      at: Date.now(),
      taskId: task.taskId,
      workflowId: definition.id,
      title: definition.title,
      stepCount: built.plan.steps.length,
      skipped: built.skipped ?? [],
      notes: built.notes ?? [],
      requiresApproval: Boolean(built.requiresApproval)
    });
    for (const note of built.notes ?? []) {
      this.deps.emit({
        type: 'log', at: Date.now(), taskId: task.taskId, level: 'info',
        message: `工作流：${note}`
      });
    }
    for (const item of built.skipped ?? []) {
      this.deps.emit({
        type: 'log', at: Date.now(), taskId: task.taskId, level: 'warn',
        message: `工作流节点 ${item.nodeId} 未执行：${item.reason}`
      });
    }

    for (const step of built.plan.steps) {
      this.deps.emit({
        type: 'step.preparing',
        at: Date.now(),
        taskId: task.taskId,
        roundId: round.roundId,
        stepId: step.id,
        callId: step.id,
        tool: step.tool,
        args: step.args as Record<string, unknown>
      });
    }
    void this.runWorkflowNative(task.taskId, round.roundId, built.plan, Boolean(built.requiresApproval))
      .catch(error => this.fail(task.taskId, error));
    return this.tasks.get(task.taskId);
  }

  /**
   * 固定工作流也只经单次工具网关执行。
   *
   * 步骤来自应用注册表，不是模型协议；每个调用仍由 ToolGateway 校验、由
   * Runtime 单次执行并落 Journal。工作流里的审批节点只抬高对应调用的审批，
   * 不允许把整份计划交给 Runtime 批跑。
   */
  private async runWorkflowNative(
    taskId: string,
    roundId: string,
    plan: AgentPlan,
    requiresApproval: boolean
  ): Promise<void> {
    if (this.busy.has(taskId)) throw new Error('同一任务已有执行中的工具循环');
    this.busy.add(taskId);
    const signal = this.taskSignal(taskId);
    try {
      const task = this.tasks.get(taskId);
      const rootDir = await this.resolveWorkspace(task);
      this.tasks.transition(taskId, 'executing', { workspaceRoot: rootDir });
      this.emitCycleStage(taskId, 'IMPLEMENTATION', 'started');
      if (requiresApproval) {
        this.deps.emit({
          type: 'log',
          at: Date.now(),
          taskId,
          level: 'warn',
          message: '工作流包含审批节点：每次实际工具调用仍按该调用参数单独确认。'
        });
      }
      const grant: TaskGrant = {
        taskId,
        permissionPreset: task.permissionPreset,
        approvalPolicy: 'ask',
        rootDir,
        allowedTools: [...allowedToolsForPreset(task.permissionPreset)] as TaskGrant['allowedTools'],
        expiresAt: Date.now() + GRANT_TTL_MS,
        grantVersion: 1,
        stepApproval: requiresApproval
          ? 'every'
          : this.deps.stepApproval?.() ?? approvalPolicyFor(task.permissionPreset).stepApproval
      };
      const gateway = new ToolGateway(
        grant,
        { taskId, runId: taskId, roundId, sourceType: 'cli', sourceId: 'workflow' },
        async call => (this.deps.runTool ?? (await import('./agent-manager')).runTool)({
          taskId,
          runId: taskId,
          roundId,
          callId: call.identity.callId,
          tool: call.tool,
          args: call.args,
          grant,
          dbPath: this.deps.dbPath()
        })
      );
      const results: ToolCallResult[] = [];
      for (const step of plan.steps) {
        if (signal.aborted) throw new Error('任务已停止');
        const result = await gateway.call({
          nativeName: step.tool,
          args: step.args,
          sourceCallId: step.id
        });
        results.push(result);
        if (result.status === 'rejected' || result.status === 'failed') {
          break;
        }
      }
      await this.finishNativeExecution(taskId, roundId, results);
    } finally {
      this.busy.delete(taskId);
      this.releaseTaskSignal(taskId, signal);
    }
  }

  async approve(input: ApprovePlanInput): Promise<void> {
    throw new Error('整份计划审批与执行已退役：新任务在每次原生工具调用时单独授权。');
  }

  /**
   * 执行一份已批准的计划并走统一收尾。
   *
   * 审批执行与检查点续跑共用这一条：两边的失败收敛必须一样——用户取消后 Runtime
   * 的拒绝是预期结果，不能从 cancelled 再迁到 failed。分开写就会出现「批准执行时
   * 取消是静默结束、续跑时取消是报错」这种说不清的区别。
   */

  /**
   * 按已批准的计划装配执行授权。
   *
   * 审批执行与检查点续跑必须共用这一份装配逻辑：两边各写一遍，续跑就会漏掉外部
   * Agent 的独立工作树或审批粒度，Runtime 报「未授权工具」时界面看不出跟权限档
   * 有任何关系。
   */

  /**
   * 把计划交给 Runtime。
   *
   * `reusedSteps` 只让 Runtime 少跑几步（并如实发 `step.reused`），计划内容、
   * planId、roundId 都不动——续跑改的是「这一步还要不要执行」，不是「批准了什么」。
   */

  /** 一份已批准计划跑完之后的统一收尾：落报告、评审、验证判定、决定下一轮。 */

  async reject(input: { taskId: string; planId: string; reason?: string }): Promise<void> {
    throw new Error('整份计划审批已退役：请拒绝具体的工具调用，或在任务卡取消任务。');
  }

  /**
   * 把本轮 CLI 自己声明的 session_id 记到任务上。
   *
   * 只存 id；凭据仍在 CLI 自己的 HOME 里。下一轮/恢复时才按同一个 cliId
   * 追加 `--resume <id>`，不会跨任务共享，也不会把重新发问冒充成续会话。
   */
  private recordCliSessions(taskId: string, report: ExecutionReport): void {
    const task = this.tasks.get(taskId);
    const next = { ...(task.cliSessions ?? {}) };
    let changed = false;
    for (const result of report.results) {
      const raw = result.result as
        | { cli?: unknown; sessionId?: unknown; result?: { cli?: unknown; sessionId?: unknown } }
        | null
        | undefined;
      const value = raw && typeof raw === 'object' && raw.result && typeof raw.result === 'object'
        ? raw.result
        : raw;
      if (!value || typeof value !== 'object') continue;
      const cli = typeof value.cli === 'string' ? value.cli : null;
      const sessionId = typeof value.sessionId === 'string' ? value.sessionId : null;
      if (!cli || !sessionId) continue;
      if (next[cli] !== sessionId) {
        next[cli] = sessionId;
        changed = true;
      }
    }
    if (changed) this.tasks.patch(taskId, { cliSessions: next });
  }

  /**
   * 逐次审批的两个入口。
   *
   * 这里不校验任务状态是刻意的：等待点在 Runtime 里，主进程只知道「某一步在
   * 等答复」。真校验放在 `decideStepApproval`——它认不出这个 (taskId, stepId)
   * 就明确报错，界面因此不会把「批准晚了」显示成「已经放行」。
   */
  async approveStep(input: { taskId: string; stepId: string; remember?: boolean }): Promise<void> {
    decideStepApproval({ ...input, approved: true });
  }

  async rejectStep(input: { taskId: string; stepId: string; reason?: string }): Promise<void> {
    decideStepApproval({ ...input, approved: false, reason: input.reason ?? '用户拒绝执行这一步' });
  }

  /** 执行中提问的回答。校验同样在 agent-manager：它认不出这个 key 就明确报错。 */
  async answerQuestion(input: {
    taskId: string;
    stepId: string;
    answer?: string;
    cancelled?: boolean;
  }): Promise<void> {
    answerStepQuestion(input);
  }

  /**
   * 按当前报告/目标/评审事实生成验收结论。
   *
   * `status` 只用于区分取消与老记录；完成与否只看条件是否都有当前有效证据。
   */
  private acceptanceForTask(
    taskId: string,
    input: {
      status?: AgentTask['status'];
      report?: ExecutionReport;
      stopReason?: string;
      riskAcceptance?: AcceptanceRiskAcceptance | null;
    } = {}
  ): AcceptanceConclusion {
    const task = this.tasks.get(taskId);
    const stored = this.deps.store.allReportsFor(taskId);
    const reports = input.report && !stored.some(item => item.roundId === input.report?.roundId)
      ? [...stored, input.report]
      : stored;
    const latest = reports.length > 0 ? reports[reports.length - 1] : null;
    const contract = task.goalContract ?? null;
    const assessment = contract && reports.length > 0
      ? assessReportsAgainstGoal({
          contract,
          reports,
          workspaceRoot: task.workspaceRoot,
          currentArtifactHashes: readArtifactHashesSync(task.workspaceRoot, contract),
          at: Date.now()
        })
      : null;
    const reviewEvent = [...this.deps.store.listEvents(taskId)].reverse()
      .find((event): event is Extract<AgentEvent, { type: 'review.ready' }> =>
        event.type === 'review.ready' && (!latest || event.roundId === latest.roundId));
    const review = reviewEvent
      ? reviewDecisionInput(reviewEvent.issueDetails, reviewEvent.needsFix)
      : null;
    const goalVersion = contract?.goalVersion ?? task.goalVersion;
    const evidenceVersion = acceptanceEvidenceVersion(latest, goalVersion);
    const shared = {
      status: input.status ?? task.status,
      reports,
      goalFit: assessment?.fit.fit ?? null,
      review,
      deliveryUnconfirmed: !hasGenuineDelivery(reports),
      ...(input.stopReason ? { stopReason: input.stopReason } : {}),
      evidenceVersion,
      ...(goalVersion !== undefined ? { goalVersion } : {})
    } satisfies AcceptanceInput;
    const base = evaluateAcceptance(shared);
    const risk = input.riskAcceptance === undefined
      ? task.riskAcceptance ?? null
      : input.riskAcceptance;
    return evaluateAcceptance({
      ...shared,
      riskAcceptance: isRiskAcceptanceCurrent(risk, evidenceVersion, base.unmet) ? risk : null
    });
  }

  /**
   * FV-01：用户明确接受当前缺口。
   *
   * 与「完全权限」区分开：执行授权不等于接受失败测试或未知交付风险。
   * 接受记录绑定当前证据版本和逐条缺口；下一轮报告一来就失效。
   */
  async acceptUnverified(taskId: string): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!isDeliveryCloseAllowed(task.status)) {
      throw new Error(`任务当前状态为 ${task.status}，没有待确认的交付`);
    }
    this.assertNoRequiredReviewGap(taskId, '接受未验证');
    const current = this.acceptanceForTask(taskId, { status: task.status });
    if (current.unmet.length === 0) {
      throw new Error('当前没有待接受的验收缺口；请用「重新判定」按已有证据收尾');
    }
    const record: AcceptanceRiskAcceptance = {
      acceptedAt: Date.now(),
      acceptedBy: 'user',
      conditionIds: current.unmet.map(item => item.id),
      evidenceVersion: current.evidenceVersion,
      note: '用户确认接受当前缺口'
    };
    const acceptance = this.acceptanceForTask(taskId, {
      status: 'completed',
      riskAcceptance: record,
      stopReason: '用户已接受当前缺口'
    });
    const summary = `执行完成（${acceptanceSentence(acceptance)}）`;
    this.tasks.transition(taskId, 'completed', {
      summary,
      error: undefined,
      acceptance,
      riskAcceptance: record
    });
    this.deps.emit({
      type: 'log', at: Date.now(), taskId, level: 'warn',
      message: `你确认接受「${current.unmet.map(item => item.label).join('、')}」：任务按完成收尾。验证缺口保留在报告里，不会被当成已验证。`
    });
    this.deps.emit({ type: 'task.completed', at: Date.now(), taskId, summary, acceptance });
  }

  /**
   * 按当前环境继续修复一个报告已落在用户手里的任务（`report_pending`，或关掉无人值守
   * 后停在 `awaiting_next_round` 的那批——见 `DELIVERY_CLOSE_STATUSES`）。
   *
   * 与 recheckVerification 不同：这里不猜结论，而是把报告交回模型，重新
   * 规划并执行。用于验证失败的原因是本机环境（例如 Go 缓存目录）而代码
   * 本身没问题的情况——用户点一下就能让任务自己跑完，而不是接受未验证。
   */
  /** 事件里是否真的记录过“原策略要求独立审核、本轮未执行”的缺口。 */
  private recordedRequiredReviewGap(taskId: string): boolean {
    const events = this.deps.store.listEvents(taskId);
    const review = [...events].reverse()
      .find((event): event is Extract<AgentEvent, { type: 'review.ready' }> => event.type === 'review.ready');
    if (review?.modelReviewRequired === true) return true;
    const planReview = [...events].reverse()
      .find((event): event is Extract<AgentEvent, { type: 'plan.debated' }> => event.type === 'plan.debated');
    return planReview?.debate.requiredReviewMissing === true;
  }

  /** 这轮交付是否留下必须阻断用户继续/收尾的独立审核缺口。 */
  private hasRequiredReviewGap(taskId: string): boolean {
    // 单模型任务的缺口由「高风险计划必须人工确认」承接，不再作为用户侧
    // 继续/收尾的阻断条件。审核是否真的执行仍写在 review.ready 的
    // modelReview=false 与 reviewSkippedReason 里，不会被当成审核通过。
    // 旧任务里已经落过 requiredReviewMissing 的事件也按同一策略处理。
    if (singleModelTask(this.tasks.get(taskId))) return false;
    return this.recordedRequiredReviewGap(taskId);
  }

  /** 必需独立审核缺失时，任何用户侧收尾/继续入口都不能把它当成已审核。 */
  private assertNoRequiredReviewGap(taskId: string, action: string): void {
    if (this.hasRequiredReviewGap(taskId)) {
      throw new Error(
        `这份交付缺少风险策略要求的独立模型审核；${action}不会绕过它。` +
        '当前任务的单模型策略已经冻结，不能切回协作补审；请取消后新建任务并使用“现有协作”完成独立审核。'
      );
    }
  }

  /** 从落库事件恢复上一轮审核意见，供用户推动的修复轮继续喂统一决策。 */
  private lastReviewFor(taskId: string): {
    reviewer: string;
    verdict: string;
    issues: string[];
    needsFix: boolean;
    issueDetails?: import('../shared/contracts').ReviewIssueDetail[];
  } | null {
    const event = [...this.deps.store.listEvents(taskId)].reverse()
      .find(item => item.type === 'review.ready');
    if (!event) return null;
    const raw = event as unknown as Record<string, unknown>;
    return {
      reviewer: typeof raw.reviewer === 'string' ? raw.reviewer : '',
      verdict: typeof raw.verdict === 'string' ? raw.verdict : '',
      issues: Array.isArray(raw.issues) ? raw.issues.filter((item): item is string => typeof item === 'string') : [],
      needsFix: raw.needsFix === true,
      ...(Array.isArray(raw.issueDetails) ? { issueDetails: raw.issueDetails as import('../shared/contracts').ReviewIssueDetail[] } : {})
    };
  }

  async resumeRepair(taskId: string): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!isDeliveryCloseAllowed(task.status)) {
      throw new Error(`任务当前状态为 ${task.status}，没有待修复的交付`);
    }
    this.assertNoRequiredReviewGap(taskId, '继续修复');
    const report = this.deps.store.reportFor(taskId, task.currentPlanId ?? undefined);
    if (!report) throw new Error('没有找到这一轮的执行报告，无法继续修复');
    if (report.verification && verificationIsComplete(report.verification)) {
      throw new Error('这一轮已经完成全部检查，不需要继续修复');
    }
    this.deps.emit({
      type: 'log',
      at: Date.now(),
      taskId,
      level: 'warn',
      message: '按当前环境继续修复：重新规划并执行未通过的验证。'
    });
    await this.continueAfterReport(taskId, report, this.lastReviewFor(taskId));
  }

  /**
   * 换手段再来一轮（V4 P1 M3-4b）：用户在待确认的交付上给一条指令，直接开新一轮。
   *
   * 原来这里没有出口。`resumeRepair` 先过 `verificationIsComplete`，编译/运行/测试/诊断
   * 四类检查都做全时当场抛「这一轮已经完成全部检查，不需要继续修复」——而 GDC 判
   * `stop_and_wait` 恰恰常发生在「检查都做全了、目标标准还没满足」这种形状上，于是
   * 三个按钮里只剩两个收尾，人想说「那你换个做法再来一轮」在界面上无处可点，任务永久停住。
   *
   * 这条入口刻意**不重跑判定**：重跑 `decideCycleAction` 只会再给一次 `stop_and_wait`，
   * 等于把同一个死结再解一遍。人的指令就是本轮的理由，因此直接进 planning。
   * 预算门禁照过（M3-3 的单一读点）：超限时报错并把人指回「追加并继续」，
   * 不开一条绕过预算的后门。
   */
  /**
   * 用户明确更换任务主源。
   *
   * 只在没有工具循环在跑、且下一动作会重新规划时允许。换源后清掉旧来源的原生
   * 会话、消息历史与检查点：不同来源的 session 不能互认，也不能把旧来源的
   * 对话上下文冒充成新来源的上下文。任务记录、轮次、报告与文件不变。
   */
  async switchSource(input: {
    taskId: string;
    sourceId: string;
    sourceLabel?: string;
    planner: PlanningAdapter;
    reason?: string;
  }): Promise<{
    task: AgentTask;
    from: string;
    to: string;
    fromLabel?: string;
    toLabel?: string;
    removedMembers: Array<{ id: string; label?: string; why: string }>;
    sessionReset: boolean;
  }> {
    const current = this.tasks.get(input.taskId);
    if (current.executionEngine !== 'single-tool-loop/v1') {
      throw new Error('旧执行引擎留下的任务只能查看历史；请新建任务重新授权后再换源。');
    }
    const blocker = taskSourceSwitchBlocker(current.status);
    if (blocker) throw new Error(blocker);
    if (this.busy.has(input.taskId)) {
      throw new Error('同一任务已有执行中的工具循环；等这一轮结束再换源。');
    }
    if (current.status === 'paused' && current.resumeStatus === 'awaiting_clarification') {
      throw new Error('来源正在等你补充信息；先回答或取消这轮提问，再换源。');
    }
    const pendingPlan = current.currentPlanId
      ? this.deps.store.getPlan(current.currentPlanId)
      : null;
    if (pendingPlan && pendingPlan.approvalStatus === 'pending') {
      throw new Error('当前有一份待确认的计划；先确认或拒绝这份计划，再换源。换源后不会执行旧来源生成的计划。');
    }
    const from = current.executionPolicy?.selectedSourceId ?? current.debateAgentIds?.[0] ?? '';
    if (from === input.sourceId) {
      throw new Error('这已经是任务当前主源，没有换源。');
    }
    const labelOf = (id: string): string => {
      if (!id) return '未记录';
      return this.deps.memberLabel?.(id) ?? id;
    };
    const oldMembers = current.debateAgentIds ?? (from ? [from] : []);
    const members = deriveTaskMembersAfterSourceSwitch({
      members: oldMembers,
      oldLead: from,
      newLead: input.sourceId,
      singleModel: current.executionPolicy?.profile === 'single-model'
    });
    const removedMembers = members.removed.map(item => ({
      ...item,
      label: labelOf(item.id)
    }));
    const sessionReset = Boolean(
      current.nativeSessionId
      || (current.nativeHistory && current.nativeHistory.length > 0)
      || current.nativeCheckpoint
      || current.nativeExecutionMode
    );
    const record = {
      at: Date.now(),
      from,
      to: input.sourceId,
      ...(from ? { fromLabel: labelOf(from) } : {}),
      ...(input.sourceLabel ? { toLabel: input.sourceLabel } : { toLabel: labelOf(input.sourceId) }),
      ...(input.reason ? { reason: input.reason } : {}),
      sessionReset,
      ...(removedMembers.length > 0 ? { removedMembers } : {})
    };
    const sourceSwitches = [...(current.sourceSwitches ?? []), record].slice(-20);
    const executionPolicy = current.executionPolicy
      ? { ...current.executionPolicy, selectedSourceId: input.sourceId }
      : undefined;
    // 旧主源准备的下一动作不能再拿新来源执行；未结算的按“已由换源取代”留档。
    this.tasks.supersedeOpenNativeActions(
      input.taskId,
      `任务主源已从 ${from || '未记录'} 切换为 ${input.sourceId}，旧动作不再派发`
    );
    const task = this.tasks.patch(input.taskId, {
      ...(executionPolicy ? { executionPolicy } : {}),
      debateAgentIds: members.ids,
      sourceSwitches,
      // 不同来源的原生会话不能互认；旧历史也不交给新来源冒充续会。
      nativeHistory: undefined,
      nativeSessionId: undefined,
      nativeCheckpoint: undefined,
      nativeExecutionMode: undefined
    });
    // 缓存必须立刻换成本次解析出来的适配器；只改任务字段的话，下一条消息
    // 仍可能命中进程内缓存的旧适配器。
    this.planningAdapters.set(input.taskId, input.planner);
    this.plannerMembers.delete(input.taskId);
    this.debateAgents.set(input.taskId, members.ids);
    this.deps.emit({
      type: 'task.source.switched',
      at: record.at,
      taskId: input.taskId,
      from,
      to: input.sourceId,
      ...(record.fromLabel ? { fromLabel: record.fromLabel } : {}),
      ...(record.toLabel ? { toLabel: record.toLabel } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
      sessionReset,
      ...(removedMembers.length > 0 ? { removedMembers } : {})
    });
    return {
      task,
      from,
      to: input.sourceId,
      ...(record.fromLabel ? { fromLabel: record.fromLabel } : {}),
      ...(record.toLabel ? { toLabel: record.toLabel } : {}),
      removedMembers,
      sessionReset
    };
  }

  async continueWithUserInstruction(taskId: string, instruction: string) {
    const task = this.tasks.get(taskId);
    if (task.executionEngine !== 'single-tool-loop/v1') {
      throw new Error('旧执行引擎留下的任务只能查看历史；请新建任务重新授权后再开下一轮。');
    }
    if (!isContinueRoundAllowed(task.status)) {
      throw new Error(
        `任务当前状态为 ${task.status}，只有「已完成待确认」「停在下一轮开始前」或已结束（完成/失败）的任务能要求再来一轮` +
        (task.status === 'budget_exhausted' ? '；预算已用尽，请先在预算卡「追加并继续」' : '')
      );
    }
    this.assertNoRequiredReviewGap(taskId, '再来一轮');
    const fromStatus = task.status;
    const report = this.deps.store.reportFor(taskId, task.currentPlanId ?? undefined);
    if (!report) throw new Error('没有找到这一轮的执行报告，无法带着上一轮的手段清单开新一轮');
    const view = this.tasks.budgetView(taskId);
    if (!view.gate.ok) {
      throw new Error(`预算门禁拦下了这一轮：${view.gate.reason}。请先在预算卡「追加并继续」，再来一轮。`);
    }
    const means = meansOfRound(report);
    this.retireOpenNativeActions(taskId, '用户要求再来一轮，旧动作不再派发');

    // 状态表里没有自环：已经停在 awaiting_next_round（无人值守关着）时不能再走一次同名迁移。
    // 已结束的任务重新打开时清掉上一轮的终态说明与验收结论：它们是上一轮的，不是这一轮的。
    if (fromStatus !== 'awaiting_next_round') {
      this.tasks.transition(taskId, 'awaiting_next_round', { error: undefined, acceptance: undefined });
    }
    this.tasks.transition(taskId, 'planning');
    const instructionId = randomUUID();
    const prepared = this.tasks.prepareNativeAction({
      taskId,
      trigger: { kind: 'user_continue', id: instructionId, at: Date.now() },
      inputType: 'user_continue',
      requestText: instruction,
      question: this.questionWithConfirmedGoal(task, instruction),
      permissionPreset: task.permissionPreset,
      ...(task.executionPolicy?.selectedSourceId ?? task.debateAgentIds?.[0]
        ? { sourceId: task.executionPolicy?.selectedSourceId ?? task.debateAgentIds?.[0] }
        : {})
    });
    const round = prepared.round;
    this.deps.emit({
      type: 'task.round.user_continue',
      at: Date.now(),
      taskId,
      roundId: round.roundId,
      fromStatus,
      instruction,
      means,
      gate: { ok: view.gate.ok, reason: view.gate.reason }
    });
    const continuePlanner = this.adapterFor(taskId);
    // 多轮里需要思考的地方也要思考：新指令（可能伴随目标改版）先做一次目标理解，
    // 不重复同一句话/同一目标版本。
    this.emitCycleStage(taskId, 'GOAL_REASONING', 'started', '用户新指令先核对目标理解', {
      trigger: 'USER_INSTRUCTION',
      evidenceRefs: [`round:${round.roundId}`]
    });
    await this.captureGoalUnderstanding(continuePlanner, this.tasks.get(taskId), round.roundId, instruction);
    this.emitCycleStage(taskId, 'GOAL_REASONING', 'completed');
    this.emitCycleStage(taskId, 'PLANNING', 'started', '按用户新指令规划本轮', {
      trigger: 'USER_INSTRUCTION',
      evidenceRefs: [`instruction:${String(round.roundNumber)}`]
    });
    this.launchNativeAction(taskId, prepared.action.actionId);
    return {
      roundId: round.roundId,
      roundNumber: round.roundNumber,
      fromStatus,
      means,
      gate: { ok: view.gate.ok, reason: view.gate.reason },
      status: this.tasks.get(taskId).status
    };
  }

  /**
   * 运行中排队的用户指令（「中间插入」）。
   *
   * 输入框在任务执行期间仍然可写：这一句先落库，本轮收口后由编排器
   * 作为下一轮要求执行。只接受真正在跑的状态；
   * 同一任务保留最后一条（用户最后说的算），并留事件供活动流核对。
   */
  queueInstruction(taskId: string, instruction: string) {
    const task = this.tasks.get(taskId);
    if (task.executionEngine !== 'single-tool-loop/v1') {
      throw new Error('旧执行引擎留下的任务只能查看历史；请新建任务重新授权后再排入指令。');
    }
    if (!isInstructionQueueAllowed(task.status)) {
      throw new Error(
        `任务当前状态为 ${task.status}，只有正在执行的任务才能排队输入；` +
        '停在待确认 / 暂停 / 中断时请直接走「继续」入口。'
      );
    }
    const text = instruction.trim();
    if (!text) throw new Error('要排队的指令不能为空');
    const replaced = Boolean(task.pendingInstruction);
    const at = Date.now();
    const instructionId = randomUUID();
    const rounds = this.deps.store.listRounds(taskId);
    const roundId = rounds[rounds.length - 1]?.roundId;
    this.tasks.patch(taskId, { pendingInstruction: { id: instructionId, text, at } });
    // 正在跑的工具循环：立刻中止当前模型回合，按新指令重新执行；
    // 已派发的工具照常结算，任务本身不取消。CLI 源端独立执行没有可观测的
    // 交接点（见 stage.switch.capability），只能等轮次边界再消费。
    const sourceId = task.executionPolicy?.selectedSourceId ?? task.debateAgentIds?.[0] ?? '';
    const cliNative = sourceId.startsWith('cli:') && task.nativeExecutionMode !== 'bridge';
    const steer = cliNative ? undefined : this.steerControllers.get(taskId);
    const interrupting = Boolean(steer && !steer.signal.aborted);
    if (interrupting) steer!.abort();
    this.deps.emit({
      type: 'task.instruction.queued',
      at,
      taskId,
      instructionId,
      instruction: text,
      status: task.status,
      ...(interrupting ? { interrupting: true } : {}),
      ...(roundId ? { roundId } : {}),
      ...(replaced ? { replaced: true } : {})
    });
    this.deps.emit({
      type: 'log',
      at,
      taskId,
      level: 'info',
      message: interrupting
        ? `${replaced ? '已替换' : '已记下'}用户指令：中止当前模型回合，按新指令继续（已完成工具结果保留，任务不取消）。`
        : `${replaced ? '已替换' : '已排队'}用户指令：本轮收口后作为下一轮要求执行。`
    });
    return {
      queued: true as const,
      replaced,
      interrupting,
      at,
      instructionId,
      status: task.status,
      ...(roundId ? { roundId } : {})
    };
  }

  private rememberPendingGoalClosure(
    taskId: string,
    roundId: string,
    closure: { reason: string; evidenceRefs: string[]; blockedCalls: number }
  ): void {
    for (const key of this.pendingGoalClosures.keys()) {
      if (key.startsWith(`${taskId}:`)) this.pendingGoalClosures.delete(key);
    }
    this.pendingGoalClosures.set(`${taskId}:${roundId}`, {
      reason: closure.reason,
      evidenceRefs: [...closure.evidenceRefs],
      blockedCalls: closure.blockedCalls
    });
  }

  private takePendingGoalClosure(
    taskId: string,
    roundId: string
  ): { reason: string; evidenceRefs: string[]; blockedCalls: number } | null {
    const key = `${taskId}:${roundId}`;
    const closure = this.pendingGoalClosures.get(key) ?? null;
    this.pendingGoalClosures.delete(key);
    return closure;
  }

  /**
   * 本轮已采到的工具证据是否已经满足目标。
   *
   * 只按当前目标契约与真实结果判定，不看模型自述；满足后协调器让模型收尾，
   * 不再执行后续分析工具。没有契约、没有结果或还没满足都返回 null。
   */
  private goalEvidenceSatisfied(
    taskId: string,
    results: readonly ToolCallResult[]
  ): { satisfied: boolean; reason: string; evidenceRefs?: string[] } | null {
    const task = this.tasks.get(taskId);
    const contract = task.goalContract;
    if (!contract || contract.criteria.length === 0 || results.length === 0) return null;
    const roundId = task.currentRoundId ?? 'live';
    const steps = results.map(nativeStepResult);
    const verification = verifyExecution(steps, {
      plannedKinds: requestedEvidenceKinds(task.userPrompt)
    });
    const report: ExecutionReport = {
      protocol: PROTOCOL,
      type: 'execution_report',
      taskId,
      roundId,
      planId: `native-${roundId}`,
      status: 'completed',
      results: steps,
      errors: [],
      nextAction: 'complete',
      createdAt: Date.now(),
      verification
    };
    // 轮内满足也必须读取全部已落库报告：修复/补证轮常常只补一项，前面
    // 已满足的目标不能因为“当前轮没有重做”又被判成缺口。
    const previousReports = this.deps.store.allReportsFor(taskId)
      .filter(item => item.roundId !== roundId);
    const assessment = assessReportsAgainstGoal({
      contract,
      reports: [...previousReports, report],
      workspaceRoot: task.workspaceRoot,
      currentArtifactHashes: readArtifactHashesSync(task.workspaceRoot, contract),
      at: Date.now()
    });
    if (assessment.fit.fit !== 'MET') return null;
    const met = assessment.criteria
      .filter(item => item.status === 'MET')
      .map(item => item.description);
    return {
      satisfied: true,
      reason: met.join('；') || '目标标准已满足',
      evidenceRefs: [...new Set(assessment.links
        .filter(link => link.verificationStatus === 'PASSED')
        .map(link => link.evidenceId))]
    };
  }

  /**
   * 模型阶段建议的唯一落点。
   *
   * 建议只含阶段、理由与证据引用；应用按当前状态、本轮已采纳次数、目标变更
   * 需用户确认三条规则决定是否切换。切换只写阶段事件与转移记录，不重跑已
   * 完成的工具、不新建任务轮次，也不越过权限与预算。
   */
  private handleStageProposal(
    taskId: string,
    roundId: string,
    proposal: StageProposal
  ): StageProposalDecision {
    const task = this.tasks.get(taskId);
    const events = this.deps.store.listEvents(taskId);
    const decision = validateStageProposal(proposal, {
      roundId,
      events,
      stopping: this.taskIsStopping(task.status)
    });
    const at = Date.now();
    const evidenceRefs = decision.accepted ? decision.evidenceRefs : [...(proposal.evidenceRefs ?? [])];
    this.deps.emit({
      type: 'stage.proposal.decided',
      at,
      taskId,
      roundId,
      proposal: {
        stage: proposal.stage,
        reason: proposal.reason.replace(/\s+/g, ' ').trim(),
        evidenceRefs
      },
      accepted: decision.accepted,
      message: decision.message,
      ...(decision.accepted
        ? { from: decision.from, trigger: 'MODEL_PROPOSAL' as const }
        : { code: decision.code })
    });
    if (!decision.accepted) {
      // 拒绝原因已写进 stage.proposal.decided；不再补一条同样的 warn 日志，
      // 否则主对话里会出现两遍「阶段建议未采纳」。
      return decision;
    }
    if (decision.from) {
      this.emitCycleStage(
        taskId,
        gceStageOfReentrantStage(decision.from),
        'completed',
        '按模型建议调整阶段'
      );
    }
    this.emitCycleStage(taskId, gceStageOfReentrantStage(decision.stage), 'started', decision.reason, {
      trigger: 'MODEL_PROPOSAL',
      evidenceRefs: decision.evidenceRefs,
      from: decision.from
    });
    this.deps.emit({
      type: 'log',
      at,
      taskId,
      level: 'info',
      message: `阶段调整：${REENTRANT_STAGE_LABEL[decision.stage]} · ${decision.reason}`
    });
    return decision;
  }

  /**
   * 停住的任务：用户选择「确认并执行现成计划」。
   *
   * 单模型高风险计划不再直接 block，旧任务继续时也会先恢复到审批态；
   * 这个入口把「恢复审批」和「确认执行」合成一次用户动作，避免让用户
   * 先点继续、再找计划卡点确认。只接受停住状态，运行中的任务不能被它抢跑。
   */
  async resumeAndApprove(taskId: string): Promise<{ status: AgentTask['status'] }> {
    throw new Error('整份计划确认已退役：请用“继续”恢复原生工具会话，或新建任务重新授权。');
  }

  /**
   * 停住的任务：用户写出自己的处理方案，按原话重新规划。
   *
   * 与 `resume` 的区别是「用户给了下一步内容」：旧计划不能继续偷偷生效，
   * 必须先作废未确认的计划，再带着用户原话开一轮新的规划。预算门禁照过，
   * 不另开绕过预算的后门。
   */
  async resumeWithInstruction(
    taskId: string,
    instruction: string
  ): Promise<{ roundId: string; roundNumber: number; fromStatus: AgentTask['status']; status: AgentTask['status'] }> {
    if (this.busy.has(taskId) || this.resuming.has(taskId)) {
      throw new Error('任务正在执行或恢复中，不能并发按新方案继续');
    }
    this.resuming.add(taskId);
    try {
      return await this.resumeWithInstructionBody(taskId, instruction);
    } finally {
      this.resuming.delete(taskId);
    }
  }

  private async resumeWithInstructionBody(
    taskId: string,
    instruction: string
  ): Promise<{ roundId: string; roundNumber: number; fromStatus: AgentTask['status']; status: AgentTask['status'] }> {
    const task = this.tasks.get(taskId);
    if (task.executionEngine !== 'single-tool-loop/v1') {
      throw new Error('旧执行引擎留下的任务只能查看历史；请新建任务重新授权后再按新方案继续。');
    }
    if (!['paused', 'interrupted', 'budget_exhausted', 'blocked'].includes(task.status)) {
      throw new Error(`任务当前状态为 ${task.status}，不能按新方案重新规划`);
    }
    const directive = instruction.trim();
    if (!directive) throw new Error('请先写出希望采用的下一步方案');
    const gate = this.tasks.budgetView(taskId).gate;
    if (!gate.ok) {
      throw new Error(`预算门禁拦下了这一轮：${gate.reason}。请先在预算卡「追加并继续」，再重新规划。`);
    }
    const fromStatus = task.status;
    // 暂停/中断后按新方案继续，也必须先核对上一段执行的副作用（AGENTS §10、ADR 0021）：
    // 在途写入的结果未知时直接重规划，等于让模型在不确定的磁盘状态上继续写。
    // 这里与 `resume()` 共用同一份恢复判定，不另写一套。
    if (this.deps.contextRecovery) {
      const reports = this.deps.store.allReportsFor(taskId);
      const recovery = await this.deps.contextRecovery(task, reports);
      const unresolved = unresolvedSideEffects(recovery?.ledger);
      if (recovery?.status === 'stale' || recovery?.status === 'blocked' || unresolved.count > 0) {
        // 账本里已经有具体待核对项时，优先报这些项：任务没有检查点指针
        // 只说明恢复路径缺失，不能解释是哪一步挡住了重规划。
        const reason = unresolved.count > 0
          ? `上次执行有 ${String(unresolved.count)} 个操作结果未知或产物缺失` +
            (unresolved.items.length > 0
              ? `（${unresolved.items.map(item =>
                  `${item.tool}${item.paths.length > 0 ? `：${item.paths.join('、')}` : '：没有可核对路径'}`
                ).join('；')}）`
              : '')
          : recovery?.reason ?? '上次执行的结果还没有核对完';
        this.deps.emit({
          type: 'context.event',
          at: Date.now(),
          taskId,
          event: 'context.compaction.stale',
          context: {
            contextId: recovery?.contextId ?? task.contextId ?? '',
            ...(recovery?.checkpointId ? { checkpointId: recovery.checkpointId } : {}),
            reason: `按新方案继续前需要先核对：${reason}`
          }
        });
        throw new Error(
          `上次执行的结果还没有核对完，不能按新方案继续：${reason}。` +
          '请先点「继续任务」完成核对，或在确认在途操作的实际结果后再继续。'
        );
      }
    }
    // 旧计划没有被用户确认，不能在新方案下继续被 approve。保留记录，标成
    // rejected，让界面能看出「这份计划没被采用」，而不是静默丢掉。
    const pendingPlan = task.currentPlanId ? this.deps.store.getPlan(task.currentPlanId) : null;
    if (pendingPlan && pendingPlan.approvalStatus === 'pending') {
      this.deps.store.updatePlan(pendingPlan.planId, { approvalStatus: 'rejected' });
      this.deps.emit({
        type: 'log',
        at: Date.now(),
        taskId,
        level: 'warn',
        message: `按你的新方案重新规划：上一份未确认计划 ${pendingPlan.planId} 已作废，不会在后台被批准或执行。`
      });
    }
    const retiredActions = this.retireOpenNativeActions(
      taskId,
      '用户给出新的处理方案，旧动作作为一次新尝试被取代'
    );
    if (retiredActions > 0) {
      this.deps.emit({
        type: 'log',
        at: Date.now(),
        taskId,
        level: 'info',
        message: `按新方案继续：${String(retiredActions)} 个旧下一动作已结算或取代，不会重复调用执行器。`
      });
    }
    this.tasks.transition(taskId, 'planning', { resumeStatus: undefined, error: undefined });
    const resumeId = randomUUID();
    const prepared = this.tasks.prepareNativeAction({
      taskId,
      trigger: { kind: 'resume', id: resumeId, at: Date.now() },
      inputType: 'user_prompt',
      requestText: directive,
      permissionPreset: task.permissionPreset,
      ...(task.executionPolicy?.selectedSourceId ?? task.debateAgentIds?.[0]
        ? { sourceId: task.executionPolicy?.selectedSourceId ?? task.debateAgentIds?.[0] }
        : {})
    });
    const round = prepared.round;
    this.deps.emit({
      type: 'log',
      at: Date.now(),
      taskId,
      level: 'info',
      message: '已按你的处理方案恢复原生工具循环；不重放已经完成的工具调用。'
    });
    const resumePlanner = this.adapterFor(taskId);
    await this.captureGoalUnderstanding(resumePlanner, this.tasks.get(taskId), round.roundId, directive);
    this.launchNativeAction(taskId, prepared.action.actionId);
    return {
      roundId: round.roundId,
      roundNumber: round.roundNumber,
      fromStatus,
      status: this.tasks.get(taskId).status
    };
  }

  /**
   * 用当前口径重新判定这一轮的验证结论。
   *
   * 存在的理由：验证口径本身会变（例如把 `shell.run` 里的 javac / mvn / 输出
   * 断言也算作证据）。口径改宽之后，早先被卡在 report_pending 的任务不该逼着
   * 用户点「接受未验证」——执行事实没变，只是判定该重算。重算只读已落库的
   * 报告，不会重新执行任何步骤。
   *
   * 但它只重算「本轮验证」，不能替用户认定「目标已达成」：契约里还有未满足或
   * 未验证的强制标准时，重判定保持待确认，把「继续修复」和「接受未验证」两个
   * 出口留在人手里。
   */
  async recheckVerification(taskId: string): Promise<{ verified: boolean; reasons: string[] }> {
    const task = this.tasks.get(taskId);
    if (!isDeliveryCloseAllowed(task.status)) {
      throw new Error(`任务当前状态为 ${task.status}，只有等待确认的交付可以重新判定`);
    }
    this.assertNoRequiredReviewGap(taskId, '重新判定并收尾');
    const report = this.deps.store.reportFor(taskId, task.currentPlanId ?? undefined);
    if (!report) throw new Error('没有找到这一轮的执行报告，无法重新判定');

    const storedPlan = report.planId ? this.deps.store.getPlan(report.planId) : null;
    const previousReports = this.deps.store
      .allReportsFor(taskId)
      .filter(item => item.roundId !== report.roundId);
    const verification = verifyExecution(
      report.results,
      {
        plannedKinds: storedPlan
          ? planEvidenceKinds(storedPlan.plan.steps)
          : requestedEvidenceKinds(task.userPrompt),
        previousReports,
        currentRoundId: report.roundId
      }
    );
    const updated: ExecutionReport = { ...report, verification };
    this.deps.store.updateReport(updated);
    // 让界面重新读同一条报告（task-view 收到它只更新验证 / 改动 / 诊断，不追加时间线）。
    this.deps.emit({ type: 'report.ready', at: Date.now(), taskId, roundId: report.roundId, report: updated });

    if (!verification.verified) {
      this.deps.emit({
        type: 'log', at: Date.now(), taskId, level: 'warn',
        message: `重新判定仍未通过：${verification.reasons.join('；') || '没有可用的检查证据'}`
      });
      return { verified: false, reasons: verification.reasons };
    }

    // 本轮验证口径变宽 ≠ 用户要的那件事做完了：完成与否必须同时过目标契约这一关
    // （用户裁决：最终是否完成＝统一 Verification 与 Goal 管理机制判定）。
    const contract = task.goalContract;
    const allReports = this.deps.store.allReportsFor(taskId);
    const assessment = contract
      ? assessReportsAgainstGoal({
          contract,
          reports: allReports.length > 0 ? allReports : [updated],
          workspaceRoot: task.workspaceRoot,
          currentArtifactHashes: readArtifactHashesSync(task.workspaceRoot, contract),
          at: Date.now()
        })
      : null;
    if (assessment) {
      this.tasks.patch(taskId, { goalContract: assessment.contract });
      this.deps.emit({ type: 'goal.contract.updated', at: Date.now(), taskId, contract: assessment.contract });
      this.deps.emit({
        type: 'goal.fit', at: Date.now(), taskId,
        ...(legacyGoalFitEvent(assessment.contract, assessment.fit) ?? {})
      });
    }
    const checkRows: Array<[string, string | undefined]> = [
      ['编译', verification.checks.compile.status],
      ['运行', verification.checks.run?.status],
      ['测试', verification.checks.tests.status],
      ['诊断', verification.checks.diagnostics.status]
    ];
    const close = decideRecheckClose({
      verificationReasons: verification.reasons,
      passedChecks: checkRows.filter(([, status]) => status === 'passed').map(([label]) => label),
      goal: assessment
        ? {
            fit: assessment.fit.fit,
            notes: assessment.fit.notes,
            blockingMusts: assessment.contract.criteria
              .filter(item => item.priority === 'MUST'
                && (item.status === 'UNVERIFIED' || item.status === 'PARTIAL' || item.status === 'UNMET'))
              .map(item => item.status)
          }
        : null
    });
    const acceptance = this.acceptanceForTask(taskId, {
      status: 'completed',
      report: updated,
      stopReason: close.message
    });
    this.deps.emit({ type: 'log', at: Date.now(), taskId, level: close.level, message: close.message });
    // 「重新判定」只重算证据，不替用户接受缺口；还有未验证/失败条件时必须走
    // 「接受未验证」，否则 completed 会再次被误读成验收通过。
    if (!close.canClose || acceptance.verdict !== 'passed') {
      const why = acceptance.verdict === 'passed'
        ? ''
        : `验收结论：${acceptanceSentence(acceptance)}；要收尾请「接受未验证」明确记录缺口。`;
      return { verified: false, reasons: [close.message, why].filter(Boolean) };
    }
    this.tasks.transition(taskId, 'completed', { summary: close.summary, error: undefined, acceptance });
    this.deps.emit({ type: 'task.completed', at: Date.now(), taskId, summary: close.summary, acceptance });
    return { verified: true, reasons: verification.reasons };
  }

  /** P0-4：把暂停点的目标版本、任务树 revision 与副作用缺口落进检查点。 */
  private async commitPauseCheckpoint(taskId: string, reason: 'pause' | 'cancel'): Promise<void> {
    const task = this.tasks.get(taskId);
    const reports = this.deps.store.allReportsFor(taskId);
    const events = this.deps.store.listEvents(taskId);
    // 暂停点要把 Runtime 已经落库的派发意图也算进缺口：主事件流看不到
    // 「写意图之后、step.started 之前」被杀的那一步，漏掉就会写出一个假干净的
    // 检查点，恢复时直接续跑。
    const journal = await readAgentJournal(this.deps.dbPath());
    const journalSteps = selectJournalStepsForTask(journal.steps, task);
    const entries = collectReportedAndInFlightSideEffects({
      reports,
      events,
      journalSteps,
      workspaceRoot: task.workspaceRoot
    });
    // 本轮快照差：应用自己观测到的真实改动，不靠模型自述。
    // 差集为空时，没有路径记录的在途调用可以确认没有发生写入。
    let roundChangedPaths: string[] | undefined;
    const roundStart = this.roundStartSnapshots.get(taskId);
    if (roundStart && task.workspaceRoot) {
      try {
        const current = snapshotWorkspace(task.workspaceRoot);
        roundChangedPaths = [...new Set([
          ...changedPathsBetween(roundStart, current, task.workspaceRoot),
          ...removedPathsBetween(roundStart, current, task.workspaceRoot)
        ])].sort();
      } catch {
        roundChangedPaths = undefined;
      }
    }
    const ledger = await reconcileSideEffects(entries, {
      workspaceRoot: task.workspaceRoot,
      ...(roundChangedPaths !== undefined
        ? {
            observedChanges: roundChangedPaths,
            observedRoundId: task.currentRoundId ?? null
          }
        : {})
    });
    const taskRevision = Math.max(0, ...[...rebuildWorkTasksFromEvents(
      taskId, events
    ).values()].map(item => item.revision ?? 1));
    let checkpoint: PauseCheckpointOutcome | null = null;
    let unavailableReason: string | undefined;
    if (this.deps.pauseCheckpoint) {
      try {
        checkpoint = await this.deps.pauseCheckpoint({
          task, reason, reports, taskRevision,
          ledger, needsReconciliation: ledger.needsReconciliation,
          events,
          allowedTools: allowedToolsForPreset(task.permissionPreset),
          stepApproval: this.deps.stepApproval?.() ?? approvalPolicyFor(task.permissionPreset).stepApproval
        });
        // 指针三字段由 Journal 事务（store.commitContextCheckpoint）一次写完，
        // 这里不能再 patch 一遍：上一版补写时漏了 activeRunId，等于用一份不完整的
        // 指针盖掉权威值，恢复时 runId 门判不过，检查点看着在却读不出。
      } catch (error) {
        unavailableReason = error instanceof Error ? error.message : String(error);
        this.deps.emit({
          type: 'log', at: Date.now(), taskId, level: 'warn',
          message: `暂停检查点未提交：${unavailableReason}；状态照常落库，恢复时按缺失检查点处理。`
        });
      }
    } else {
      unavailableReason = '当前宿主未注入检查点能力';
    }
    this.deps.emit({
      type: 'context.checkpoint.paused',
      at: Date.now(), taskId, reason,
      goalVersion: task.goalVersion ?? 1,
      taskRevision,
      needsReconciliation: ledger.needsReconciliation,
      ...(task.currentRoundId ? { roundId: task.currentRoundId } : {}),
      ...(roundChangedPaths !== undefined ? { roundChangedPaths } : {}),
      // 完整指针进事件流：任务字段丢了（旧库、半套写入、宿主没走 Journal 事务）
      // 恢复时还能从事件里重建，不必把已落盘的检查点判成不存在。
      ...(checkpoint
        ? {
            contextId: checkpoint.contextId,
            checkpointId: checkpoint.checkpointId,
            activeRunId: checkpoint.activeRunId
          }
        : {}),
      ...(unavailableReason ? { unavailableReason } : {})
    });
  }

  /** 用户暂停：请求态 → Runtime 确认 → 检查点 → 实际态；恢复按这份检查点决定续跑还是重规划。 */
  async pause(taskId: string): Promise<void> {
    const task = this.tasks.get(taskId);
    const pending = ['pause_requested', 'pausing', 'cancel_requested', 'cancelling'];
    if (['completed', 'failed', 'cancelled', 'paused', ...pending].includes(task.status)) return;
    const originalStatus = task.status;
    const inFlight = ['planning', 'executing', 'verifying'].includes(originalStatus);

    // 请求态先落库：界面不能再把「已点暂停」显示成仍在规划/执行。
    this.tasks.transition(taskId, 'pause_requested', {
      resumeStatus: originalStatus, error: undefined
    });
    this.abortTaskSignal(taskId);
    this.deps.emit({
      type: 'log', at: Date.now(), taskId, level: 'info',
      message: inFlight
        ? '已收到暂停请求：正在等待在途模型与工具停止。'
        : '已收到暂停请求：正在写入暂停检查点。'
    });

    if (inFlight) {
      const round = task.currentRoundId ? this.tasks.getRound(task.currentRoundId) : null;
      if (round) this.adapterFor(taskId).cancelWait(round.requestId);
      this.cancelPeers(taskId);
      const cancel = await (this.deps.cancelPlan ?? cancelPlan)(taskId);
    this.tasks.recordNativeActionCancel(taskId, { phase: 'confirmed', at: Date.now(), confirmed: cancel.confirmed === true });
      if (cancel.sent && !cancel.confirmed) {
        this.deps.emit({
          type: 'log', at: Date.now(), taskId, level: 'warn',
          message: '已下发停止请求，但未能确认在途工具终止；继续前请核对文件与进程副作用。'
        });
      }
    }

    // Runtime 回执（或有界等待）之后才进入停止中，再落检查点。
    this.tasks.transition(taskId, 'pausing', { resumeStatus: originalStatus });
    await this.commitPauseCheckpoint(taskId, 'pause');
    this.tasks.transition(taskId, 'paused', {
      resumeStatus: originalStatus,
      ...(inFlight
        ? { error: '用户暂停：在途请求已停止；继续时先核对现有结果，不自动重跑旧步骤。' }
        : {})
    });
    this.deps.emit({
      type: 'log', at: Date.now(), taskId, level: 'info',
      message: inFlight
        ? '任务已暂停：停止请求与检查点均已落库；继续时按这份检查点核对副作用，能续跑就直接续，核对不过才重规划。'
        : '任务已暂停：检查点已落库；继续会回到暂停前的等待状态。'
    });
  }  async resume(taskId: string): Promise<void> {
    if (this.busy.has(taskId) || this.resuming.has(taskId)) {
      throw new Error('任务正在执行或恢复中，不能重复继续');
    }
    const task = this.tasks.get(taskId);
    if (!['paused', 'interrupted', 'budget_exhausted', 'blocked'].includes(task.status)) {
      throw new Error(`任务当前状态为 ${task.status}，不能继续`);
    }
    if (task.executionEngine !== 'single-tool-loop/v1') {
      throw new Error(
        '这是旧执行引擎留下的任务，只能查看历史，不能恢复或重放旧计划。' +
        '请新建任务重新授权执行。'
      );
    }
    await this.resumeNative(task);
  }



  /** 恢复对账时，哪些工具类别被策略禁止自动重试。 */
  private autoReconcileBlockedTools(
    ledger: SideEffectLedger | null | undefined,
    roundId: string
  ): string[] {
    const disabled = new Set(
      (this.deps.autoReconcileDisabledTools?.() ?? [])
        .map(tool => tool.trim())
        .filter(Boolean)
    );
    if (disabled.size === 0 || !ledger) return [];
    return [...new Set(
      ledger.entries
        .filter(entry => entry.roundId === roundId && entry.retrySafe === true)
        .map(entry => entry.tool)
        .filter(tool => disabled.has(tool))
    )].sort();
  }

  /**
   * 从 Runtime journal 接回最后一次工具调用的真实结果。
   *
   * 崩溃可能正好落在“assistant.tool_calls 已进模型历史、tool 结果还没进”
   * 的窗口。此时直接把残缺历史交给 Provider 会被拒绝，或者让模型重复调用。
   * 这里只认 Runtime 已经写下的事实：
   * - COMPLETED：journal 里有结果，直接补回；
   * - FAILED：journal 里有失败原因，补成错误结果；
   * - RUNNING + background shell：按命令/启动时间接回同一个后台作业，
   *   让模型继续用 job.output/job.kill 观察，而不是重新启动一个作业。
   */
  private async recoverDanglingNativeToolCall(input: {
    task: AgentTask;
    recovery: TaskRecoveryResult | null | undefined;
  }): Promise<
    | { status: 'none' }
    | {
        status: 'recovered';
        kind: 'runtime_journal' | 'background_job';
        callId: string;
        jobId?: string;
      }
    | { status: 'unresolved'; reason: string }
  > {
    const history = input.task.nativeHistory ?? [];
    let assistantIndex = -1;
    for (let index = history.length - 1; index >= 0; index -= 1) {
      const message = history[index]!;
      if (message.role === 'assistant' && (message.tool_calls?.length ?? 0) > 0) {
        assistantIndex = index;
        break;
      }
    }
    if (assistantIndex < 0) return { status: 'none' };
    const trailing = history.slice(assistantIndex + 1);
    // 后面已经有新的用户回合时，这段历史属于旧轮次，不能替它补结果。
    if (trailing.some(message => message.role === 'user')) return { status: 'none' };
    const resultIds = new Set(
      trailing
        .filter(message => message.role === 'tool')
        .map(message => message.tool_call_id ?? '')
    );
    const missing = (history[assistantIndex]!.tool_calls ?? [])
      .filter(call => !resultIds.has(call.id));
    if (missing.length === 0) return { status: 'none' };
    if (missing.length > 1) {
      return {
        status: 'unresolved',
        reason: `最后一次模型回合有 ${String(missing.length)} 个工具结果缺失，无法可靠接回`
      };
    }
    const call = missing[0]!;
    const canonical = canonicalToolName(call.function.name) ?? call.function.name;
    const journalSteps = input.recovery?.journal?.steps ?? [];
    const step = [...journalSteps].reverse().find(candidate =>
      candidate.callId === call.id || candidate.stepId === call.id
    );
    if (!step) {
      return {
        status: 'unresolved',
        reason: `Runtime journal 没有找到调用 ${call.id} 的记录`
      };
    }

    let result: unknown;
    let kind: 'runtime_journal' | 'background_job' = 'runtime_journal';
    let jobId: string | undefined;
    if (step.status === 'COMPLETED') {
      if (step.result === undefined) {
        return {
          status: 'unresolved',
          reason: `Runtime journal 记录 ${call.id} 已完成，但没有保存工具结果`
        };
      }
      result = step.result;
    } else if (step.status === 'FAILED') {
      result = {
        error: step.error ?? '工具执行失败',
        recoveredFromJournal: true
      };
    } else if (step.status === 'RUNNING' && step.args.background === true) {
      const job = this.deps.backgroundJobForStep
        ? await this.deps.backgroundJobForStep({ task: input.task, step })
        : await this.backgroundJobForRuntimeStep(input.task, step);
      if (!job) {
        return {
          status: 'unresolved',
          reason: `Runtime journal 显示 ${call.id} 仍在运行，但没有找到唯一对应的后台作业`
        };
      }
      kind = 'background_job';
      jobId = job.id;
      result = {
        command: job.command,
        cwd: job.cwd,
        policy: input.task.permissionPreset === 'danger-full-access' ? 'full' : 'allowlist',
        shell: '/bin/sh',
        sandboxed: job.sandboxed === true,
        sandboxReason: job.sandboxReason ?? '后台作业没有记录沙箱状态',
        exitCode: job.exitCode,
        signal: job.exitSignal,
        stdout: '',
        stderr: '',
        durationMs: Math.max(0, Date.now() - step.startedAt),
        timedOut: false,
        interrupted: false,
        truncated: false,
        job,
        recovered: {
          source: 'job-store',
          running: job.status === 'running' || job.status === 'starting'
        }
      };
    } else {
      return {
        status: 'unresolved',
        reason: `Runtime journal 中 ${call.id} 仍为 ${step.status}，没有可接回的工具结果`
      };
    }

    const text = JSON.stringify(result ?? null);
    const content = text.length <= 64_000
      ? text
      : JSON.stringify({
          recoveredFromJournal: true,
          truncated: true,
          originalChars: text.length,
          head: text.slice(0, 32_000),
          tail: text.slice(-32_000)
        });
    const nextHistory: NativeMessage[] = [
      ...history,
      {
        role: 'tool',
        content,
        tool_call_id: call.id,
        name: canonical
      }
    ];
    this.persistNativeCheckpoint(input.task.taskId, {
      history: nextHistory,
      mode: input.task.nativeExecutionMode ?? 'native'
    });
    return {
      status: 'recovered',
      kind,
      callId: call.id,
      ...(jobId ? { jobId } : {})
    };
  }

  /** 只按命令、启动时间窗和任务身份匹配；多个候选时拒绝猜。 */
  private async backgroundJobForRuntimeStep(
    task: AgentTask,
    step: { startedAt: number; args: Record<string, unknown> }
  ): Promise<JobMeta | null> {
    const rootDir = task.workspaceRoot;
    if (!rootDir) return null;
    const command = typeof step.args.command === 'string' ? step.args.command : '';
    if (!command) return null;
    const grant: TaskGrant = {
      taskId: task.taskId,
      permissionPreset: task.permissionPreset,
      approvalPolicy: 'ask',
      rootDir,
      allowedTools: ['job.list', 'job.output', 'job.kill'],
      expiresAt: Date.now() + 60_000,
      grantVersion: 1
    };
    let jobs: JobMeta[];
    try {
      jobs = await listJobs(grant);
    } catch {
      return null;
    }
    const candidates = jobs.filter(job =>
      job.command === command
      && job.startedAt >= step.startedAt - 2_000
      && job.startedAt <= step.startedAt + 30_000
    );
    return candidates.length === 1 ? candidates[0]! : null;
  }

  /**
   * 原生工具引擎的恢复入口。
   *
   * 与旧计划续跑不同，这里没有“剩余步骤”可重放：模型历史里已经有每次
   * 调用和真实结果，恢复只把它们交给同一来源继续；检查点失效、Runtime
   * 账本未知或源无法重建时明确停住，绝不退回网页或重新生成旧计划。
   */
  private async resumeNative(task: AgentTask): Promise<void> {
    const taskId = task.taskId;
    this.resuming.add(taskId);
    try {
      const waitingStates = ['awaiting_clarification', 'awaiting_approval', 'plan_ready', 'report_pending', 'awaiting_next_round'];
      if (task.status === 'paused' && task.resumeStatus && waitingStates.includes(task.resumeStatus)) {
        this.tasks.transition(taskId, task.resumeStatus, { resumeStatus: undefined, error: undefined });
        this.deps.emit({
          type: 'log',
          at: Date.now(),
          taskId,
          level: 'info',
          message: `任务已继续，回到 ${task.resumeStatus} 状态。`
        });
        return;
      }
      if (!task.workspaceRoot) {
        throw new Error('任务没有记录工作区，无法恢复授权；请新建任务重新选择工作区。');
      }
      const gate = this.tasks.budgetView(taskId).gate;
      if (!gate.ok) {
        this.pauseOnBudget(taskId, gate.reason);
        return;
      }
      const reports = this.deps.store.allReportsFor(taskId);
      const recovery = this.deps.contextRecovery
        ? await this.deps.contextRecovery(task, reports)
        : null;
      // 未知副作用的恢复门禁：上一段执行有写操作但结果/产物无法核对时，
      // “继续”不能直接派发下一轮——那会把同一写入从一次变成两次（Qoder 反例）。
      // 这里与 resumeWithInstruction 共用同一份账本判定，两条入口都不能放过。
      const unsynced = unresolvedSideEffects(recovery?.ledger);
      if (unsynced.count > 0) {
        const reason = `上次执行有 ${String(unsynced.count)} 个操作结果未知或产物缺失`;
        this.deps.emit({
          type: 'context.event',
          at: Date.now(),
          taskId,
          event: 'context.compaction.stale',
          context: {
            contextId: recovery?.contextId ?? task.contextId ?? '',
            ...(recovery?.checkpointId ? { checkpointId: recovery.checkpointId } : {}),
            reason: `继续前需要先核对：${reason}`,
            ...(recovery?.ledger
              ? {
                  sideEffects: {
                    applied: recovery.ledger.applied,
                    missing: recovery.ledger.missing,
                    needsReconciliation: recovery.ledger.needsReconciliation
                  }
                }
              : {}),
            ...(unsynced.items.length > 0 ? { items: unsynced.items } : {})
          }
        });
        throw new Error(
          `继续被挡：${reason}${unsynced.items.length > 0 ? `（${unsynced.items.map(item => `${item.tool}${item.paths.length > 0 ? `：${item.paths.join('、')}` : '：没有可核对路径'}`).join('；')}）` : ''}。` +
          '请先确认这些操作的实际结果，再继续；系统不会自动重放。'
        );
      }
      if (recovery?.status === 'stale') {
        this.deps.emit({
          type: 'context.event',
          at: Date.now(),
          taskId,
          event: 'context.compaction.stale',
          context: {
            contextId: recovery.contextId ?? task.contextId ?? '',
            ...(recovery.checkpointId ? { checkpointId: recovery.checkpointId } : {}),
            ...(recovery.pointerSource ? { pointerSource: recovery.pointerSource } : {}),
            reason: recovery.reason ?? '检查点不可用'
          }
        });
        throw new Error(`检查点不可用，任务保持原状态：${recovery.reason ?? '未知原因'}`);
      }
      if (recovery?.status === 'blocked') {
        this.deps.emit({
          type: 'log',
          at: Date.now(),
          taskId,
          level: 'error',
          message: `恢复被挡：${recovery.reason ?? '副作用或 Runtime 步骤流水未知'}`
        });
        throw new Error(`恢复被挡，任务保持原状态：${recovery.reason ?? '未知原因'}`);
      }
      if (recovery?.status === 'recovered') {
        this.deps.emit({
          type: 'context.event',
          at: Date.now(),
          taskId,
          event: 'context.recovered',
          context: {
            contextId: recovery.contextId ?? task.contextId ?? '',
            ...(recovery.checkpointId ? { checkpointId: recovery.checkpointId } : {}),
            ...(recovery.pointerSource ? { pointerSource: recovery.pointerSource } : {}),
            reason: recovery.pointerSource === 'events-replay'
              ? '任务指针字段缺失，已按事件流最后一条检查点事件重建指针并校验通过'
              : '从 Journal 活动指针恢复',
            ...(recovery.ledger
              ? {
                  sideEffects: {
                    applied: recovery.ledger.applied,
                    missing: recovery.ledger.missing,
                    needsReconciliation: recovery.ledger.needsReconciliation
                  }
                }
              : {})
          }
        });
      }
      if (recovery?.status === 'needs_context_refresh') {
        this.deps.emit({
          type: 'context.event',
          at: Date.now(),
          taskId,
          event: 'context.refresh.required',
          context: {
            contextId: recovery.contextId ?? task.contextId ?? '',
            ...(recovery.checkpointId ? { checkpointId: recovery.checkpointId } : {}),
            ...(recovery.pointerSource ? { pointerSource: recovery.pointerSource } : {}),
            reason: recovery.eco?.reason ?? recovery.reason ?? '工程上下文已过期'
          }
        });
      }
      this.deps.onRecovery?.(task, recovery ?? { status: 'none' });
      const current = this.tasks.get(taskId);
      if (!['paused', 'interrupted', 'budget_exhausted', 'blocked'].includes(current.status)) {
        this.deps.emit({
          type: 'log',
          at: Date.now(),
          taskId,
          level: 'info',
          message: `恢复完成前任务已变为 ${current.status}，不再继续。`
        });
        return;
      }
      // P1-05：恢复前把「目标 → 任务树 → 上下文 → 贡献 → 决策」逐层比一遍。
      // requiresReplan 不能只写日志：旧目标下的步骤与结论不能静默复用。
      const resumeEvents = this.deps.store.listEvents(taskId);
      const resumeTasks = [...rebuildWorkTasksFromEvents(taskId, resumeEvents).values()];
      const { chain: versionChainInput, sources: versionSources } = buildResumeVersionChainInput({
        task,
        events: resumeEvents,
        workTasks: resumeTasks,
        ecoRef: recovery?.ecoRef ?? null
      });
      const versionChain = checkVersionChain(versionChainInput);
      const goalRecovery = reconcileGoalContractOnResume({
        goalId: task.goalId ?? `goal:${taskId}`,
        goalVersion: task.goalVersion ?? 1,
        ...(task.goalCriteria ? { goalCriteria: task.goalCriteria } : {}),
        ...(task.goalContract ? { contract: task.goalContract } : {}),
        tasks: resumeTasks
      });
      const lastGoalEventAt = [...resumeEvents].reverse()
        .find(event => event.type === 'goal.contract.updated')?.at ?? 0;
      const gateConsumed = [...resumeEvents].reverse().some(event =>
        event.type === 'version.consistency' && event.actedOnReplan === true && event.at >= lastGoalEventAt
      );
      const recoveryRequiresReplan = recovery?.status === 'needs_replan';
      const recoveryRequiresContextRefresh = recovery?.status === 'needs_context_refresh';
      const needsReplan = versionChain.requiresReplan
        || goalRecovery.status === 'needs_replan'
        || recoveryRequiresReplan;
      // 恢复函数自己给出的 needs_replan 不能被历史 version.consistency 记录
      // “消费”掉：它描述的是当前检查点/授权已经失效，每次普通继续都必须重新
      // 拦下。要换方案只能走 resumeWithInstruction，明确创建一次新尝试。
      const gateBlocks = (needsReplan && (!gateConsumed || recoveryRequiresReplan))
        || recoveryRequiresContextRefresh;
      this.deps.emit({
        type: 'version.consistency',
        at: Date.now(),
        taskId,
        consistent: versionChain.consistent,
        issues: versionChain.issues,
        inheritable: versionChain.inheritable,
        expired: versionChain.expired,
        requiresReplan: needsReplan,
        requiresContextRefresh: versionChain.requiresContextRefresh || recoveryRequiresContextRefresh,
        notes: versionChain.notes,
        sources: versionSources,
        actedOnReplan: gateBlocks && !recoveryRequiresContextRefresh
      });
      if (goalRecovery.status === 'needs_replan') {
        this.deps.emit({
          type: 'goal.contract.stale',
          at: Date.now(),
          taskId,
          goalId: task.goalId ?? `goal:${taskId}`,
          goalVersion: task.goalVersion ?? 1,
          reasons: goalRecovery.reasons
        });
        this.tasks.patch(taskId, { goalContract: undefined });
      }
      if (gateBlocks) {
        const gateReason = recoveryRequiresContextRefresh
          ? '工程上下文已过期，必须先重新采集，不能派发已有动作'
          : recoveryRequiresReplan
            ? '恢复核对要求按当前目标/授权重新规划，不能续跑已有动作'
            : '旧目标计划未执行';
        const reason = `${gateReason}：${
          versionChain.issues.map(item => `[${item.layer}] ${item.reason}`).join('；')
          || goalRecovery.reasons.join('；')
          || recovery?.reason
          || '目标契约已过期'
        }；请按新的处理方案继续，系统不会派发旧动作`;
        this.tasks.transition(taskId, 'blocked', { error: reason, resumeStatus: undefined });
        this.deps.emit({
          type: 'log',
          at: Date.now(),
          taskId,
          level: 'warn',
          message: `${reason}；旧步骤不进入 planning，也不作为当前有效决策复用。`
        });
        return;
      }
      const versionNote = versionConsistencyPrompt(versionChain);
      if (versionNote) {
        this.deps.emit({
          type: 'log',
          at: Date.now(),
          taskId,
          level: 'warn',
          message: versionNote
        });
      }
      // 先重建来源，再改任务状态：源不可用不能把任务留在“正在规划”。
      const planner = this.adapterFor(taskId);
      if (!planner.runToolSession) {
        throw new Error(`${planner.siteLabel} 不支持原生工具调用，不能恢复这次实施`);
      }
      // 重启/中断后按已记录事件重建阶段：只把这些记录接回同一来源继续，
      // 不重放历史工具调用。没有阶段记录的老任务不补造，只照旧恢复。
      const resumeFlow = projectStageTransitions(resumeEvents);
      const previousStage = resumeFlow.transitions.at(-1)?.stage ?? null;
      const latestReport = reports.at(-1);
      const resumeEvidenceVersion = latestReport ? acceptanceEvidenceVersion(latestReport) : undefined;
      const announceResumeStages = (roundId: string): void => {
        if (resumeFlow.transitions.length > 0) {
          this.deps.emit({
            type: 'stage.recovered',
            at: Date.now(),
            taskId,
            roundId,
            previousStage,
            ...(typeof task.goalVersion === 'number' ? { goalVersion: task.goalVersion } : {}),
            ...(task.currentPlanId ? { planVersion: task.currentPlanId } : {}),
            ...(resumeEvidenceVersion ? { evidenceVersion: resumeEvidenceVersion } : {}),
            transitionCount: resumeFlow.transitions.length,
            note: `从${previousStage ? REENTRANT_STAGE_LABEL[previousStage] : '未记录阶段'}恢复；` +
              `已记录 ${String(resumeFlow.transitions.length)} 次阶段转移；不重放已完成调用。`
          });
        }
        this.emitCycleStage(taskId, 'PLANNING', 'started', '恢复后按同一来源继续', {
          trigger: 'RESUME',
          evidenceRefs: [`round:${roundId}`],
          ...(previousStage ? { from: previousStage } : {})
        });
      };
      // 恢复只消费已落盘的下一动作：已准备的可续派；已写派发意图的只能按
      // 报告对账，找不到报告时停在“结果未知”，绝不第二次调用执行器。
      const resumable = this.tasks.get(taskId);
      const active = activeNativeAction(resumable.nativeActions);
      if (active) {
        const actionReport = reports.find(item => item.roundId === active.roundId) ?? null;
        let safeRetryExhausted = false;
        if ((active.state === 'dispatching' || active.state === 'unknown') && actionReport) {
          this.tasks.updateNativeActionState({
            taskId,
            actionId: active.actionId,
            state: 'settled',
            reportRoundId: actionReport.roundId,
            reason: '恢复时找到该派发动作对应的报告，复用结果并重建收口判定'
          });
          this.tasks.transition(taskId, 'report_pending', { resumeStatus: undefined, error: undefined });
          this.deps.emit({
            type: 'log',
            at: Date.now(),
            taskId,
            level: 'info',
              message: `恢复对账：下一动作 ${active.actionId}（${active.state}）已有报告 ${actionReport.roundId}；` +
              '不再调用执行器，只重建报告与收口判定。'
          });
          await this.continueAfterReport(taskId, actionReport, this.lastReviewFor(taskId));
          return;
        }
        const historyRecovery = await this.recoverDanglingNativeToolCall({
          task: this.tasks.get(taskId),
          recovery
        });
        if (historyRecovery.status === 'recovered') {
          const rearmed = this.tasks.rearmNativeActionAfterRecoveredResult({
            taskId,
            actionId: active.actionId,
            reason: historyRecovery.kind === 'background_job'
              ? '恢复时接回已启动的后台作业结果，不重复启动作业'
              : '恢复时从 Runtime journal 找回已完成的工具结果',
            recoveredFrom: {
              kind: historyRecovery.kind === 'background_job'
                ? 'background_job'
                : 'runtime_journal',
              at: Date.now(),
              callId: historyRecovery.callId,
              ...(historyRecovery.jobId ? { jobId: historyRecovery.jobId } : {})
            }
          });
          if (rearmed) {
            this.tasks.transition(taskId, 'planning', {
              resumeStatus: undefined,
              error: undefined
            });
            announceResumeStages(active.roundId);
            this.deps.emit({
              type: 'log',
              at: Date.now(),
              taskId,
              level: 'info',
              message: historyRecovery.kind === 'background_job'
                ? `恢复对账：接回后台作业 ${historyRecovery.jobId ?? historyRecovery.callId}；不重新启动作业，继续用实际状态推进。`
                : `恢复对账：从 Runtime journal 接回调用 ${historyRecovery.callId} 的结果；不重复执行该工具。`
            });
            this.launchNativeAction(taskId, active.actionId);
            return;
          }
        }
        if (historyRecovery.status === 'unresolved') {
          throw new Error(
            `模型历史缺少最后一次工具调用的结果，且无法从 Runtime journal/后台作业接回：${historyRecovery.reason}。` +
            '系统不会把残缺历史交给模型，也不会重新执行未知副作用的工具；请核对后按新方案继续。'
          );
        }
        if (
          (active.state === 'dispatching' || active.state === 'unknown')
          && actionHasSafeRecovery(recovery?.ledger, active.roundId)
        ) {
          const autoRetryBlocked = this.autoReconcileBlockedTools(
            recovery?.ledger,
            active.roundId
          );
          if (autoRetryBlocked.length > 0) {
            const reason = `恢复对账：${autoRetryBlocked.join('、')} 已按工具类别关闭自动重试；` +
              `下一动作 ${active.actionId} 虽然确认未执行，也不会自动派发。` +
              '请核对现场后在任务里写明下一步，或按新方案继续。';
            this.tasks.transition(taskId, 'blocked', {
              error: reason,
              resumeStatus: undefined
            });
            this.deps.emit({
              type: 'log',
              at: Date.now(),
              taskId,
              level: 'warn',
              message: reason
            });
            return;
          }
          const rearmed = this.tasks.rearmNativeActionAfterSafeRecovery({
            taskId,
            actionId: active.actionId,
            reason: '恢复核对确认该动作没有产生副作用，允许安全重试一次'
          });
          if (rearmed) {
            this.tasks.transition(taskId, 'planning', { resumeStatus: undefined, error: undefined });
            announceResumeStages(active.roundId);
            this.deps.emit({
              type: 'log',
              at: Date.now(),
              taskId,
              level: 'info',
              message: `恢复对账：下一动作 ${active.actionId} 的 ${String(
                recovery?.ledger?.entries.filter(entry => entry.roundId === active.roundId).length ?? 0
              )} 条副作用记录均确认未执行，重新武装后只重试这一次。`
            });
            this.launchNativeAction(taskId, active.actionId);
            return;
          }
          safeRetryExhausted = true;
        }
        if (active.state === 'prepared') {
          this.tasks.transition(taskId, 'planning', { resumeStatus: undefined, error: undefined });
          announceResumeStages(active.roundId);
          this.deps.emit({
            type: 'log',
            at: Date.now(),
            taskId,
            level: 'info',
            message: `恢复未派发的下一动作 ${active.actionId}（第 ${String(
              this.tasks.getRound(active.roundId)?.roundNumber ?? '?'
            )} 轮）：核对目标、来源与权限后直接续派，不另建轮次。`
          });
          this.launchNativeAction(taskId, active.actionId);
          return;
        }
        if (active.state === 'dispatching') {
          this.tasks.updateNativeActionState({
            taskId,
            actionId: active.actionId,
            state: 'unknown',
            reason: safeRetryExhausted
              ? '安全重试已经用过一次，进程再次在派发后退出；不再自动重放'
              : '进程在写派发意图后退出，且没有找到该动作对应的报告'
          });
        }
        throw new Error(
          `下一动作 ${active.actionId} 可能已经派发，但没有找到对应报告；` +
          (safeRetryExhausted
            ? '该动作的安全重试机会已经用完，系统不会再次调用执行器。'
            : '系统不会重复调用执行器。') +
          '请先核对这次执行的实际结果；' +
          '要按新的处理方案继续，请在任务里写明下一步，由「按新方案继续」作为新尝试开始。'
        );
      }
      const orphanHistory = await this.recoverDanglingNativeToolCall({
        task: this.tasks.get(taskId),
        recovery
      });
      if (orphanHistory.status === 'unresolved') {
        const reason = `历史里有一次工具调用没有结果，Runtime journal/后台作业无法补齐：${orphanHistory.reason}`;
        this.tasks.transition(taskId, 'blocked', { error: reason, resumeStatus: undefined });
        this.deps.emit({
          type: 'log',
          at: Date.now(),
          taskId,
          level: 'warn',
          message: `${reason}；恢复不会用残缺历史或重复执行来猜结果。`
        });
        return;
      }
      this.tasks.transition(taskId, 'planning', { resumeStatus: undefined, error: undefined });
      const resumeId = randomUUID();
      const prepared = this.tasks.prepareNativeAction({
        taskId,
        trigger: { kind: 'resume', id: resumeId, at: Date.now() },
        inputType: 'user_prompt',
        requestText: task.userPrompt,
        // 有历史时不要重发整段原任务：那会被当成新任务从头做（真机 2026-12-11）。
        // 历史为空（从未真正执行）才需要原话。
        question: this.questionWithConfirmedGoal(
          task,
          (task.nativeHistory?.length ?? 0) > 0
            ? '继续上次执行：历史里有已完成的调用与结果，先核对现状再接着做，不要从头重做。'
            : task.userPrompt
        ),
        permissionPreset: task.permissionPreset,
        ...(task.executionPolicy?.selectedSourceId ?? task.debateAgentIds?.[0]
          ? { sourceId: task.executionPolicy?.selectedSourceId ?? task.debateAgentIds?.[0] }
          : {})
      });
      announceResumeStages(prepared.round.roundId);
      this.deps.emit({
        type: 'log',
        at: Date.now(),
        taskId,
        level: 'info',
        message: task.nativeHistory?.length
          ? `恢复原生工具会话：沿用同一来源与 ${String(task.nativeHistory.length)} 条已落库调用/结果，不重放已完成的工具调用。`
          : '恢复原生工具会话：没有已落库的工具结果，按同一来源重新开始这一轮。'
      });
      this.launchNativeAction(taskId, prepared.action.actionId);
    } finally {
      this.resuming.delete(taskId);
    }
  }

  /**
   * 目标修订（P0-03 + V4 M1-2 目标实体化）。
   *
   * 做四件事：按目标口径算版本、算影响、把新口径落到目标实体、把目标版本和
   * 受影响任务按 replan 闭包对齐。
   * - 澄清 / 优化不抬版本，但新标准照样落库；
   * - 重大变更未经用户确认只发 `goal.revision.pending`，不落库、不抬版本（不允许静默换目标）；
   * - 同目标下任务的目标版本对齐新版本；任务树只重打 `impactedTaskIds`，
   *   已完成且不受影响的成果（`inheritedTaskIds`）保留原版本并可继承结论。
   *
   * 影响面按任务分别算：`changedTaskIds` 是界面从当前任务的结构里读出来的，
   * 套到兄弟任务上会漏算，所以兄弟任务按保守口径（全部未完成任务受影响）。
   */
  async reviseGoal(
    taskId: string,
    input: { nextCriteria: string[]; userConfirmedChange?: boolean; changedTaskIds?: string[] }
  ): Promise<ReturnType<typeof planGoalRevision>> {
    const task = this.tasks.get(taskId);
    // 终态任务不能直接改目标：契约改到 v2 但证据/验收仍是 v1，界面会显示
    // 「v2 通过」而实际没有按新标准交付（真机 2026-12-09 的假通过）。
    if (TERMINAL.includes(task.status)) {
      throw new Error(
        `任务已结束（${task.status}），不能直接改目标；请新建任务按新目标执行，旧任务的证据保持原样。`
      );
    }
    const goalId = task.goalId ?? `goal:${taskId}`;
    const allTasks = this.deps.store.listTasks();
    const entity = resolveGoalEntity({ goalId, stored: this.deps.store.getGoal(goalId), tasks: allTasks });
    const previousVersion = entity.version ?? task.goalVersion ?? 1;
    // 基线优先取目标口径（落库实体，或同目标里版本最高的契约）；一条依据都没有
    // 才退回本任务自己的契约。计划生成时 `goalCriteria` 可能还是空的，拿它比较
    // 会把「删除已有标准」误判成「只补充」。
    const previousCriteria = entity.criteria.length > 0
      ? entity.criteria
      : revisionBaselineCriteria({
        contractCriteria: task.goalContract?.criteria.map(item => item.description),
        goalCriteria: task.goalCriteria
      });
    const workTasks = [...rebuildWorkTasksFromEvents(taskId, this.deps.store.listEvents(taskId)).values()];
    const plan = planGoalRevision({
      tasks: workTasks,
      previousVersion,
      previousCriteria,
      nextCriteria: input.nextCriteria,
      ...(input.userConfirmedChange === undefined ? {} : { userConfirmedChange: input.userConfirmedChange }),
      ...(input.changedTaskIds ? { changedTaskIds: input.changedTaskIds } : {})
    });
    const targets = tasksUnderGoal(goalId, allTasks).map(item => {
      if (item.taskId === taskId) return { task: item, workTasks, plan };
      const itemWorkTasks = [...rebuildWorkTasksFromEvents(item.taskId, this.deps.store.listEvents(item.taskId)).values()];
      return {
        task: item,
        workTasks: itemWorkTasks,
        plan: planGoalRevision({
          tasks: itemWorkTasks,
          previousVersion,
          previousCriteria,
          nextCriteria: input.nextCriteria,
          ...(input.userConfirmedChange === undefined ? {} : { userConfirmedChange: input.userConfirmedChange })
        })
      };
    });
    const goalTasks = targets.map(item => ({
      taskId: item.task.taskId,
      title: item.task.title,
      status: String(item.task.status)
    }));

    if (plan.requiresUserConfirmation) {
      for (const target of targets) {
        const impacted = new Set(target.plan.impactedTaskIds);
        this.deps.emit({
          type: 'log', at: Date.now(), taskId: target.task.taskId, level: 'warn',
          message: `目标变更等待用户确认：${target.plan.reason}；确认前不抬版本、不改任务。`
        });
        // M1-3：影响面不能只留一行日志。发结构化事件，界面据此弹确认卡；
        // 受影响任务的标题取事件当时重建出来的那份任务树，事后不回填。
        this.deps.emit({
          type: 'goal.revision.pending',
          taskId: target.task.taskId,
          goalId,
          fromVersion: previousVersion,
          nextVersion: target.plan.nextVersion,
          reason: target.plan.reason,
          nextCriteria: input.nextCriteria,
          impactedTaskIds: target.plan.impactedTaskIds,
          impactedTasks: target.workTasks
            .filter(workTask => impacted.has(workTask.workTaskId))
            .map(workTask => ({ workTaskId: workTask.workTaskId, title: workTask.title, status: String(workTask.status) })),
          inheritedCount: target.plan.inheritedTaskIds.length,
          // M1-2：确认后这些任务会一起抬版本，卡片必须说清还有谁被带着走。
          goalTasks,
          at: Date.now()
        });
      }
      return plan;
    }
    const at = Date.now();
    const nextCriteriaLines = input.nextCriteria.map(item => item.trim()).filter(Boolean);
    // 即使用户只是补充标准（不抬版本），目标实体也要落库；否则界面刚保存的
    // 目标下一次投影又回到旧值。重大变更已在上面被拦住，走到这里的都是可生效的。
    this.deps.store.upsertGoal({
      goalId,
      title: entity.title || (task.goalContract?.originalRequest ?? '').trim(),
      version: plan.nextVersion,
      criteria: nextCriteriaLines,
      updatedAt: at
    });
    for (const target of targets) {
      // 任务上的契约是目标口径的快照：取证链路照旧读它，但版本由目标决定。
      const snapshotCriteria = target.task.goalContract
        ? nextCriteriaLines.map((description, index) => createGoalCriterion({
          goalId,
          goalVersion: target.plan.nextVersion,
          criterionId: `criterion:${target.task.taskId}:user:${String(index + 1)}`,
          description,
          source: 'USER_EXPLICIT',
          priority: 'MUST',
          verificationMethod: '执行报告中的测试/编译/运行/诊断或非代码回读证据',
          acceptanceThreshold: '存在与该标准匹配的 PASSED 证据，且没有 FAILED 证据',
          updatedAt: at
        }))
        : null;
      const nextContract: GoalContract | undefined = target.task.goalContract && snapshotCriteria
        ? {
          ...target.task.goalContract,
          goalId,
          goalVersion: target.plan.nextVersion,
          criteria: snapshotCriteria,
          status: 'ACTIVE',
          updatedAt: at
        }
        : undefined;
      this.tasks.patch(target.task.taskId, {
        goalId,
        goalVersion: target.plan.nextVersion,
        goalCriteria: [...nextCriteriaLines],
        ...(nextContract ? { goalContract: nextContract } : {})
      });
      if (nextContract) {
        this.deps.emit({
          type: 'goal.contract.updated',
          at,
          taskId: target.task.taskId,
          contract: nextContract
        });
      }
      if (!target.plan.versionChanged) {
        this.deps.emit({
          type: 'log', at, taskId: target.task.taskId, level: 'info',
          message: `${target.plan.reason}；目标版本保持 v${String(previousVersion)}。`
        });
        continue;
      }
      const impacted = new Set(target.plan.impactedTaskIds);
      const nextTargets = artifactPathsInCriteria(nextCriteriaLines);
      // 先标记旧版本受影响项停止，再把它们按 v2 重新排队：只取消不重建，
      // 受影响项会永远停在 cancelled，v2 的成果没有归属（真机 2026-12-09）。
      this.deps.emit({
        type: 'work.breakdown.replanned',
        at,
        taskId: target.task.taskId,
        workId: target.task.taskId,
        impactedIds: target.plan.impactedTaskIds
      });
      for (const item of target.workTasks) {
        if (!impacted.has(item.workTaskId)) continue;
        // 输出工作项原本指向旧产物（如 report.csv）。目标改版后要按新标准
        // 更新期望产物，否则 JSON 成果归不到它，界面会显示「通过但没有归属」。
        const targets = item.planStepId && nextTargets.length > 0 ? nextTargets : item.targetPaths;
        this.deps.emit({
          type: 'work.task.upserted',
          at,
          taskId: target.task.taskId,
          workId: target.task.taskId,
          task: {
            ...item,
            goalId,
            goalVersion: target.plan.nextVersion,
            // replanned 已把未完成项标成 cancelled（revision+1），这里按 v2 复活。
            status: item.status === 'completed' ? item.status : 'ready',
            revision: item.revision + 2,
            ...(targets && targets.length > 0 ? { targetPaths: [...targets] } : {}),
            updatedAt: at
          }
        });
      }
      this.deps.emit({
        type: 'log', at, taskId: target.task.taskId, level: 'warn',
        message: `目标版本 → v${String(target.plan.nextVersion)}（${target.plan.kind}）：${target.plan.reason}。`
      });
    }
    return plan;
  }

  async cancel(taskId: string): Promise<void> {
    const task = this.tasks.get(taskId);
    const pending = ['pause_requested', 'pausing', 'cancel_requested', 'cancelling'];
    if (TERMINAL.includes(task.status) || pending.includes(task.status)) return;
    const originalStatus = task.status;
    // 取消后排队指令不能再冒出来执行：任务已经结束，用户最后的选择是停。
    if (task.pendingInstruction) this.tasks.patch(taskId, { pendingInstruction: undefined });
    // 未结算的下一动作（含已写派发意图的）不能继续生效；已发生的结果留在报告里。
    this.tasks.recordNativeActionCancel(taskId, { phase: 'requested', at: Date.now() });
    this.tasks.supersedeOpenNativeActions(taskId, '用户取消任务，未结算的下一动作不再派发');

    // 请求态先落库：用户在 Runtime 回执前就能看到「取消已发出」。
    this.tasks.transition(taskId, 'cancel_requested', {      resumeStatus: originalStatus, error: undefined
    });
    this.abortTaskSignal(taskId);
    this.deps.emit({
      type: 'log', at: Date.now(), taskId, level: 'info',
      message: '已收到取消请求：正在等待在途模型与工具停止。'
    });

    const round = task.currentRoundId ? this.tasks.getRound(task.currentRoundId) : null;
    if (round) this.adapterFor(taskId).cancelWait(round.requestId);
    this.cancelPeers(taskId);

    // 取消要传到 Runtime：否则它还在跑计划，外部 CLI 也还在改文件。
    const cancel = await (this.deps.cancelPlan ?? cancelPlan)(taskId);
    const stopUnconfirmed = cancel.sent && !cancel.confirmed;
    if (stopUnconfirmed) {
      this.deps.emit({
        type: 'log', at: Date.now(), taskId, level: 'warn',
        message: '已下发取消请求，但未能确认在途工具终止；任务停在“取消未确认”，恢复前先核对副作用。'
      });
    }

    this.tasks.transition(taskId, 'cancelling', { resumeStatus: originalStatus });
    await this.commitPauseCheckpoint(taskId, 'cancel');
    if (stopUnconfirmed) {
      // 取消请求已经送达，但没有停止回执。这里不能写终态 cancelled：
      // 那会把“可能还在写文件/跑进程”说成“已经收干净”，也无法恢复核对。
      this.tasks.transition(taskId, 'interrupted', {
        resumeStatus: originalStatus,
        error: '用户取消未确认：Runtime 已收到取消请求，但未回执在途工具已停止；恢复前先核对文件、进程与副作用账本。'
      });
      this.deps.emit({
        type: 'log', at: Date.now(), taskId, level: 'warn',
        message: '任务已停在“取消未确认”，不会显示为已取消；继续前请核对检查点里的在途动作。'
      });
      return;
    }
    this.tasks.transition(taskId, 'cancelled', {
      error: '用户取消任务',
      acceptance: this.acceptanceForTask(taskId, { status: 'cancelled', stopReason: '用户取消任务' })
    });
    this.deps.emit({ type: 'task.cancelled', at: Date.now(), taskId });
  }  async answerClarification(input: { taskId: string; answer: string }): Promise<void> {
    const task = this.tasks.get(input.taskId);
    if (TERMINAL.includes(task.status)) throw new Error('任务已结束');
    throw new Error(
      '旧协议的澄清回答入口已退役：原生工具循环不会要求模型输出澄清 JSON。' +
      '请直接在任务输入框继续对话，或新建任务重新授权。'
    );
  }



  /**
   * 删除任务，并回收只属于它的附属实体。
   *
   * 两类东西的判据完全不同，不能一把切：
   * - **检查点与归档**：owner 就是 `agent-task:<taskId>`。任务记录一删，Journal 指针
   *   和事件流同时消失，这份文件再也寻不到——留着只是磁盘孤儿，直接回收。
   * - **目标实体**：目标是「同一目标下几条任务」的共享口径。只有**最后一条绑定任务
   *   被删**它才成孤儿。按 `updatedAt` 猜「很久没人动」会误删：用户删掉一条旧任务，
   *   剩下几条的侧栏分组标题就凭空换了。
   *
   * 回收结果原样返回：`task.deleted` 只在 IPC 上发一次、不落 Journal（任务事件已随
   * 删除清掉），它是删除之后唯一还能对用户交代「少了什么」的入口。
   */
  async deleteTask(taskId: string): Promise<TaskCleanup> {
    const task = this.deps.store.getTask(taskId);
    // 删除是用户的最终意图：运行中的任务先取消、停外部进程，再删除记录。
    // 不能因为“还没结束”把行留在列表里，那会让用户无法清掉卡住的任务。
    // `created` 例外：这条状态下一步都没派发过（开执行轮第一件事就是转 planning），
    // 没有在途请求可停，而转移表刻意不给它 cancel_requested 这条边——照着走一遍
    // 只会让「删掉一条没启动的记录」抛成非法状态转换，用户从此删不掉它。
    if (task && !TERMINAL.includes(task.status) && task.status !== 'created') {
      await this.cancel(taskId);
    }
    const goalId = task?.goalId;
    this.deps.store.deleteTask(taskId);

    const cleanup: TaskCleanup = {
      taskId,
      checkpointsRemoved: false,
      archiveSegments: 0,
      ...(goalId ? { goalId } : {}),
      goalReclaimed: false
    };
    if (task && this.deps.deleteContextArtifacts) {
      try {
        const reclaimed = await this.deps.deleteContextArtifacts(task);
        cleanup.checkpointsRemoved = reclaimed.checkpointsRemoved;
        cleanup.archiveSegments = reclaimed.archiveSegments;
      } catch {
        // 磁盘回收失败（只读、权限、并发写）不能让删除任务变成报错：任务已经删掉了。
      }
    }
    if (goalId) {
      // 判据只认「还有没有任务绑着它」，算的是删除之后的事实。
      const stillBound = tasksUnderGoal(goalId, this.deps.store.listTasks()).length > 0;
      if (!stillBound) cleanup.goalReclaimed = this.deps.store.deleteGoal(goalId);
    }
    return cleanup;
  }

  /**
   * 启动扫描：把「已经没有任务对应」的检查点、归档段与目标实体收掉（M2-2 垃圾回收）。
   *
   * 为什么删除任务时回收还不够：这台机器实测过 store 里 0 条任务、磁盘上 11 个归属
   * 文件、6 条孤儿目标——那些任务是在回收逻辑存在之前删掉的，再也没有「删除动作」
   * 会来清它们。判据只有「任务表里查不到这条 id」，不按时间、不按文件大小猜：
   * 活动很旧的任务仍在表里，它的检查点必须留着。
   *
   * 只在启动时跑：那会儿还没有新任务能并发写入，也就不会把刚落的检查点判成孤儿。
   * 计数如实返回，回收失败（只读、权限）只让数字变小，不让启动失败。
   */
  async reclaimOrphanArtifacts(): Promise<OrphanCleanup> {
    const tasks = this.deps.store.listTasks();
    const liveTaskIds = tasks.map(task => task.taskId);
    const result: OrphanCleanup = {
      liveTasks: liveTaskIds.length,
      checkpointsRemoved: 0,
      archiveSegments: 0,
      goalsRemoved: 0
    };
    if (this.deps.reclaimOrphanArtifacts) {
      try {
        const reclaimed = await this.deps.reclaimOrphanArtifacts(liveTaskIds);
        result.checkpointsRemoved = reclaimed.checkpointsRemoved;
        result.archiveSegments = reclaimed.archiveSegments;
      } catch {
        // 磁盘扫描失败只报零，不能因为清不掉孤儿就把应用启动挡在门外。
      }
    }
    // 先取快照再删：listGoals() 给的是 store 里那份数组，边遍历边 splice 会跳过条目。
    for (const goal of [...this.deps.store.listGoals()]) {
      if (tasksUnderGoal(goal.goalId, tasks).length === 0 && this.deps.store.deleteGoal(goal.goalId)) {
        result.goalsRemoved += 1;
      }
    }
    if (result.checkpointsRemoved > 0 || result.archiveSegments > 0 || result.goalsRemoved > 0) {
      this.deps.emit({
        type: 'log',
        at: Date.now(),
        level: 'info',
        message: `已清理无人认领的上下文残留：检查点 ${String(result.checkpointsRemoved)} 份、`
          + `归档段 ${String(result.archiveSegments)} 个、目标 ${String(result.goalsRemoved)} 条`
          + `（现存任务 ${String(result.liveTasks)} 条）`
      });
    }
    return result;
  }

  // -------------------------------------------------------------------------
  // Round driving
  // -------------------------------------------------------------------------


  private taskIsStopping(status: AgentTask['status']): boolean {
    return stopIntent(status) !== null || ['interrupted', 'failed', 'cancelled', 'completed'].includes(status);
  }

  private taskSignal(taskId: string): AbortSignal {
    let status: AgentTask['status'] | undefined;
    try { status = this.tasks.get(taskId).status; } catch { /* 任务可能已删除 */ }
    if (status && this.taskIsStopping(status)) {
      const stopped = new AbortController();
      stopped.abort();
      return stopped.signal;
    }
    const current = this.taskAbortControllers.get(taskId);
    if (current && !current.signal.aborted) return current.signal;
    const controller = new AbortController();
    this.taskAbortControllers.set(taskId, controller);
    return controller.signal;
  }

  private releaseTaskSignal(taskId: string, signal: AbortSignal): void {
    const current = this.taskAbortControllers.get(taskId);
    if (current?.signal === signal) this.taskAbortControllers.delete(taskId);
  }

  private abortTaskSignal(taskId: string): void {
    const controller = this.taskAbortControllers.get(taskId);
    controller?.abort();
    this.taskAbortControllers.delete(taskId);
  }









  /**
   * 把一问发出去并等回答；会话装不下时换一条会话重问一次。
   *
   * 为什么要在这里恢复：网页通道那条路（PageAdapter.ask）早就做了这件事，
   * 但工程执行走的是编排器，直接调 driver 的 `sendMessage`——于是同一个
   * 「上下文已满」在两条路上有两种下场：问答能自己换会话继续，任务却在
   * 发送的第一步就失败，用户看到的是「ChatGPT 这条会话的上下文已满」，
   * 而他刚刚才开过新会话。
   *
   * 只重试一次：第二次还满就是真的满了（或站点不让开新会话），如实失败，
   * 不要在这里循环重开把页面刷爆。
   */
  /**
   * 这一轮问一次，但可能是多个成员。
   *
   * 单成员时完全走 askPage（零行为变化）。多成员时并行发同一句 prompt：
   * 主导的回答用于生成计划，其余成员的回答只作为独立输出落事件。为什么不让
   * 旁听者回答也参与「合成计划」：那需要再一次模型调用、还会把不同成员的计划
   * 步骤搅成一份没人负责的混合体；V2.1 要的是「各自独立可查」，不是合并。
   */
  /**
   * 这份回答能不能当计划用。
   *
   * 只看协议层（有没有可解析的 desktop-agent/v1 块），不评价内容质量：
   * 内容由后续的计划校验与评审负责。这里多判一次，是为了在「主导答坏了、
   * 旁听答对了」时不必再花一轮修复。
   */




  /**
   * 一个旁听成员的提问。失败只落在它自己的卡片上：限流、超时、没登录都不该
   * 让主导那条线停摆（V2.1 §10.1-4）。
   */

  /** 取消时连旁听成员一起掐断；它们的 adapter 各自有自己的 AbortController。 */
  private cancelPeers(taskId: string): void {
    for (const [key, adapter] of this.peerRequests) {
      if (key.startsWith(`${taskId}:`)) adapter.cancelWait(key.slice(taskId.length + 1));
    }
  }


  // -------------------------------------------------------------------------

  /**
   * 本轮之前那份执行报告（按存储顺序），第一轮返回 null。
   *
   * 比对必须按「本轮在历史里的位置」取前一份，不能拿 `history[history.length-2]`：
   * 报告是执行完就落库的，续跑或失败重报时最后两份不一定是相邻两轮。
   */
  private previousReport(report: ExecutionReport): ExecutionReport | null {
    const history = this.deps.store.allReportsFor(report.taskId);
    const index = history.findIndex(item => item.roundId === report.roundId && item.planId === report.planId);
    return index > 0 ? history[index - 1] : null;
  }

  /**
   * 这一轮修复该不该真的开。
   *
   * 只看报告里的事实与评审的问题，不看模型自述。没有上一轮报告（第一次
   * 修复）或没有评审（用户手动点「继续修复」）时返回 null，照常开轮。
   */
  private guardRepairRound(
    report: ExecutionReport,
    review: { issues: string[] } | null,
    events: readonly AgentEvent[],
    progressAdvanced?: boolean
  ): RepairGateResult | null {
    if (!review) return null;
    const previous = this.previousReport(report);
    if (!previous) return null;
    const previousReview = [...events]
      .reverse()
      .find(event => event.type === 'review.ready' && event.roundId === previous.roundId);
    return shouldOpenRepairRound({
      previous: {
        facts: evidenceFacts(previous),
        issues: previousReview?.type === 'review.ready' ? previousReview.issues : [],
        verification: deliveryFromReport(previous).verification,
        gaps: reportGaps(previous)
      },
      current: {
        facts: evidenceFacts(report),
        issues: review.issues,
        verification: deliveryFromReport(report).verification,
        gaps: reportGaps(report),
        ...(progressAdvanced !== undefined ? { progressAdvanced } : {})
      }
    });
  }

  /** 真实阶段事件：只在流程真正进入/完成某阶段时调用，不从旧事件反推。 */
  private emitCycleStage(
    taskId: string,
    stage: GceCycleStage,
    status: 'started' | 'completed' | 'skipped',
    reason?: string,
    transition: { trigger?: StageTransitionTrigger; evidenceRefs?: string[]; from?: ReentrantStage | null } = {}
  ): void {
    const task = this.tasks.get(taskId);
    const roundId = task.currentRoundId;
    const at = Date.now();
    const cycleId = `cycle:${taskId}:1`;
    const reentrant = reentrantStageOfGceStage(stage);
    let record = null as ReturnType<typeof createStageTransition> | null;
    if (status === 'started' && reentrant) {
      // 影子记录：先从**已有事件**算上一条阶段与本轮实例号，再连同阶段事件一起写；
      // 反过来会把自己刚写的 started 当成「上一条」，from 变成自己。
      const events = this.deps.store.listEvents(taskId);
      const flow = projectStageTransitions(events);
      const from = transition.from !== undefined ? transition.from : flow.transitions.at(-1)?.stage ?? null;
      const round = roundId ?? '';
      const roundNumber = roundId
        ? this.tasks.listRounds(taskId).find(item => item.roundId === roundId)?.roundNumber
        : undefined;
      record = createStageTransition({
        taskId,
        workId: taskId,
        cycleId,
        ...(task.runId ? { runId: task.runId } : {}),
        roundId: round,
        ...(roundNumber !== undefined ? { roundNumber } : {}),
        stage: reentrant,
        from,
        stageInstance: stageInstanceCount(events, { taskId, roundId: round, stage: reentrant }) + 1,
        trigger: transition.trigger ?? defaultStageTrigger(reentrant, from),
        reason: reason ?? '',
        evidenceRefs: transition.evidenceRefs ?? [],
        at,
        version: {
          ...(typeof task.goalVersion === 'number' ? { goalVersion: task.goalVersion } : {}),
          ...(task.currentPlanId ? { planVersion: task.currentPlanId } : {})
        }
      });
      const duplicate = events.some(event =>
        event.type === 'stage.transition.recorded' && event.record.transitionId === record?.transitionId
      );
      if (duplicate) record = null;
    }
    this.deps.emit({
      type: status === 'started'
        ? 'cycle.stage.started'
        : status === 'completed'
          ? 'cycle.stage.completed'
          : 'cycle.stage.skipped',
      at,
      taskId,
      workId: taskId,
      cycleId,
      ...(roundId ? { roundId } : {}),
      stage,
      ...(reason ? { reason } : {})
    });
    if (record) {
      this.deps.emit({
        type: 'stage.transition.recorded',
        at,
        taskId,
        workId: taskId,
        cycleId,
        record
      });
    }
  }

  /** 实际决策落事件；这是执行过的决策，不是建议。 */
  /**
   * 上一轮的进展状态从事件里读，不另建内存计数。
   *
   * 空转判定要是只活在内存里，进程重启一次就把「同一件事已经重复三轮」忘了，
   * 又会开始烧轮次预算——M2-2 的续跑路径正需要这一点。
   */
  private lastCycleProgress(
    events: readonly AgentEvent[],
    taskId: string,
    goalVersion?: number
  ): CycleProgress | null {
    const candidates = [...events].reverse().filter(
      (event): event is Extract<AgentEvent, { type: 'cycle.decision.created' }> =>
        event.type === 'cycle.decision.created' && event.taskId === taskId
    );
    const last = candidates.find(event => {
      if (!event.progress) return false;
      if (goalVersion === undefined) return true;
      // 目标升版后旧版本的最佳值不能给新版本作证；只给早期没有版本字段的
      // v1 任务留兼容读取，v2 起必须精确匹配。
      return event.progress.goalVersion === goalVersion
        || (goalVersion === 1 && event.progress.goalVersion === undefined);
    });
    return last?.type === 'cycle.decision.created' ? (last.progress ?? null) : null;
  }

  /**
   * 超限的唯一落点（M3-3）：`budget_exhausted` 是可恢复态，界面上的「追加预算或结束」
   * 因此真的有路可走（`task:set-budget` → `extendBudget` → 门禁放行 → 继续规划）。
   *
   * 原来这里 transition 到 `failed`：那是终态，等于「预算用尽 = 任务判死」，
   * 与状态表里 `budget_exhausted` 那条可恢复的边互相矛盾，而且那条边没人走所以是死代码。
   */
  private pauseOnBudget(taskId: string, reason: string): void {
    const task = this.tasks.get(taskId);
    const error = `预算已用尽（${reason}），任务暂停等你追加预算或选择收口`;
    if (task.status !== 'budget_exhausted') {
      this.tasks.transition(taskId, 'budget_exhausted', { error, resumeStatus: undefined });
    } else {
      this.tasks.patch(taskId, { error });
    }
    this.deps.emit({
      type: 'task.budget.exhausted',
      at: Date.now(),
      taskId,
      reason,
      budget: task.budget ?? null,
      budgetUsage: this.tasks.budgetView(taskId).state.usage
    });
    this.deps.emit({
      type: 'log',
      at: Date.now(),
      taskId,
      level: 'warn',
      message: `预算门禁：${error}`
    });
  }

  /**
   * 判定 + 落事件在同一处：事件里记的既是纯函数的输出，也是它看到的输入
   * （诊断、进展计数、目标证据、预算），事后核对时不存在「事件说 A、代码判 B」的空间。
   *
   * M3-3：预算不再由调用方算好塞进来。三处各写一遍「轮数够不够」的结果是没人说得清
   * 「这一轮到底用了多少」，而且事件里的 used/limit 与判定用的布尔可以
   * 悄悄不一致。现在两处都取自同一次 `tasks.budgetView()` 核算——判定看到的超限、
   * 事件记下的 exceeded 清单、界面显示的比例，是同一份数。
   */
  private decideAndEmit(
    taskId: string,
    roundId: string,
    input: Omit<CycleDecisionInput, 'budget'>,
    evidenceRefs: string[]
  ): CycleDecisionResult {
    const view = this.tasks.budgetView(taskId);
    const budget: CycleDecisionInput['budget'] = {
      atMaxRounds: view.state.exceeded.includes('rounds'),
      roundUsed: view.state.usage.rounds,
      roundLimit: view.state.limits.maxRounds,
      exceeded: view.state.exceeded,
      note: view.gate.reason
    };
    const decision = decideCycleAction({ ...input, budget });
    this.deps.emit({
      type: 'cycle.decision.created',
      at: Date.now(),
      taskId,
      workId: taskId,
      cycleId: `cycle:${taskId}:1`,
      roundId,
      decisionType: decision.decision,
      reason: decision.reason,
      evidenceRefs,
      nextAction: decision.nextAction,
      requiresUser: decision.requiresUser,
      targetStage: decision.targetStage,
      diagnosis: input.diagnosis,
      progress: input.progress,
      // 记的是判定**用上**的分类：非空转判定这里是 null，不拿输入里的分类冒充。
      noProgressCause: decision.noProgressCause,
      goalFit: input.goalFit
        ? {
            fit: input.goalFit.fit,
            met: input.goalFit.met,
            unmet: input.goalFit.unmet,
            unverified: input.goalFit.unverified,
            blockingRisks: [...input.goalFit.blockingRisks]
          }
        : null,
      budget: {
        atMaxRounds: budget.atMaxRounds,
        exceeded: [...budget.exceeded ?? []],
        unknowns: [...view.state.unknowns],
        roundUsed: budget.roundUsed ?? null,
        roundLimit: budget.roundLimit ?? null,
        note: budget.note
      }
    });
    return decision;
  }

  /**
   * 把原生执行成果归到计划工作项。
   *
   * 只认明确关联：报告的产物路径命中计划步骤的 changeTargets，且本轮至少有一项
   * 通过的检查；失败命中记 failed，关联不到就保持原状态等下一轮，不拿模型自述
   * 或运行时 callId 猜工作项。旧计划步骤（stepId 与工作项一致）仍走事件回写。
   */
  private reconcileNativeWorkItems(taskId: string, report: ExecutionReport): void {
    const task = this.tasks.get(taskId);
    const plan = task.acceptedConversationPlan;
    if (!plan || plan.steps.length === 0) return;
    const events = this.deps.store.listEvents(taskId);
    const work = rebuildWorkTasksFromEvents(taskId, events);
    const checks = report.verification?.checks;
    const checksPassed = Boolean(checks && (
      checks.compile.status === 'passed' ||
      checks.run?.status === 'passed' ||
      checks.tests.status === 'passed' ||
      checks.diagnostics.status === 'passed'
    ));
    const normalize = (value: string): string =>
      value.replace(/\\/g, '/').replace(/^\.?\//, '').toLowerCase();
    const changed = [
      ...(report.verification?.changedPaths ?? []),
      ...report.results.flatMap(step => {
        const result = step.result as { path?: unknown; changedPaths?: unknown } | null;
        const paths = Array.isArray(result?.changedPaths)
          ? result.changedPaths.filter((item): item is string => typeof item === 'string')
          : [];
        return typeof result?.path === 'string' ? [result.path, ...paths] : paths;
      })
    ].map(normalize);
    const matchesTarget = (path: string, target: string): boolean =>
      path === target ||
      path.endsWith(`/${target}`) ||
      target.endsWith(`/${path.split('/').pop() ?? path}`);
    for (const planStep of plan.steps) {
      const current = work.get(`wt-${planStep.id}`);
      if (!current || current.status === 'completed') continue;
      const targets = (current.targetPaths && current.targetPaths.length > 0
        ? current.targetPaths
        : planStep.changeTargets).map(normalize).filter(Boolean);
      if (targets.length === 0) continue;
      const produced = [...new Set(
        changed.filter(path => targets.some(target => matchesTarget(path, target)))
      )];
      if (produced.length === 0) continue;
      const matchedStepIds = report.results
        .filter(step => {
          const result = step.result as { path?: unknown; changedPaths?: unknown } | null;
          const paths = [
            typeof result?.path === 'string' ? result.path : '',
            ...(Array.isArray(result?.changedPaths) ? result.changedPaths : [])
          ].filter((item): item is string => typeof item === 'string').map(normalize);
          return paths.some(path => targets.some(target => matchesTarget(path, target)));
        })
        .map(step => step.stepId);
      const failed = report.results.some(step =>
        step.status === 'failed' &&
        (() => {
          const result = step.result as { path?: unknown; changedPaths?: unknown } | null;
          const paths = [
            typeof result?.path === 'string' ? result.path : '',
            ...(Array.isArray(result?.changedPaths) ? result.changedPaths : [])
          ].filter((item): item is string => typeof item === 'string').map(normalize);
          return paths.some(path => targets.some(target => matchesTarget(path, target)));
        })()
      );
      // 工作项状态表不允许 ready/pending 直接跳到 completed；先落 running。
      const running = current.status === 'running' || current.status === 'reviewing';
      if (!running) {
        this.deps.emit({
          type: 'work.task.status',
          at: Date.now(),
          taskId,
          workId: taskId,
          workTaskId: current.workTaskId,
          status: 'running',
          expectedRevision: current.revision
        });
      }
      const expectedRevision = running ? current.revision : current.revision + 1;
      if (failed) {
        if (current.status !== 'failed') {
          this.deps.emit({
            type: 'work.task.status',
            at: Date.now(),
            taskId,
            workId: taskId,
            workTaskId: current.workTaskId,
            status: 'failed',
            expectedRevision,
            evidence: [{ kind: 'execution_report', ref: report.roundId, detail: `${planStep.title}：产物检查失败` }]
          });
        }
        continue;
      }
      if (!checksPassed) continue;
      this.deps.emit({
        type: 'work.task.status',
        at: Date.now(),
        taskId,
        workId: taskId,
        workTaskId: current.workTaskId,
        status: 'completed',
        expectedRevision,
        evidence: [{
          kind: 'execution_report',
          ref: report.roundId,
          detail: `${planStep.title}：${produced.join('、')}${matchedStepIds.length > 0 ? `（步骤 ${matchedStepIds.join('、')}）` : ''}`
        }]
      });
    }
  }

  /** 最近一次确认过的目标改版时间（v2+）；没有改版返回 0。 */
  private lastGoalRevisionAt(taskId: string): number {
    const events = this.deps.store.listEvents(taskId);
    return [...events].reverse()
      .find(event => event.type === 'goal.contract.updated' && (event.contract?.goalVersion ?? 0) > 1)?.at ?? 0;
  }

  /**
   * 执行前的目标理解：一次不暴露工具的分析调用。
   *
   * 只输出四段摘要（目标、交付物、验收标准、待确认），落 `goal.understanding.created`
   * 事件作为主对话第一段。它不授权工具、不改任务状态；失败只记日志。
   */
  private async captureGoalUnderstanding(
    planner: PlanningAdapter,
    task: AgentTask,
    roundId: string,
    question: string = task.userPrompt
  ): Promise<GoalUnderstanding | null> {
    if (!planner.runToolSession || !task.workspaceRoot) return null;
    if (task.goalContract && (task.goalContract.criteria?.length ?? 0) > 0 && question === task.userPrompt) return null;
    // 同一目标版本、同一句话已经有理解记录时不重复调用：多轮里只在需要思考的
    // 新指令/新目标版本上再思考一次，而不是每轮机械重问。
    const goalVersion = task.goalVersion ?? task.goalContract?.goalVersion ?? 1;
    const previous = [...this.deps.store.listEvents(task.taskId)].reverse()
      .find(event => event.type === 'goal.understanding.created');
    if (previous && previous.type === 'goal.understanding.created'
      && previous.question === question && previous.goalVersion === goalVersion) return null;
    // 独立信号 + 超时：来源可能只在取消时才返回，目标理解不能把 submit 卡死。
    const controller = new AbortController();
    const taskSignal = this.taskSignal(task.taskId);
    const onAbort = () => controller.abort();
    if (taskSignal.aborted) controller.abort();
    else taskSignal.addEventListener('abort', onAbort, { once: true });
    // 默认不设时间上限：长任务本来就慢，只有调用方显式给上限（测试）才计时。
    const limit = this.deps.goalUnderstandingTimeoutMs;
    const timer = typeof limit === 'number' && limit > 0
      ? setTimeout(() => controller.abort(), limit)
      : null;
    try {
      const text = await planner.runToolSession({
        taskId: task.taskId,
        roundId,
        question: [
          question,
          '',
          '执行前先核对理解：不要调用任何工具，只输出一个 JSON 对象：',
          '{"goal":"一句话目标","deliverables":["要交付的东西"],"acceptance":["可核对的验收标准"],"pending":["必须由用户确认的事项"]}',
          '用中文短句；没有的内容给空数组。'
        ].join('\n'),
        rootDir: task.workspaceRoot,
        tools: [],
        signal: controller.signal,
        execute: async () => {
          throw new Error('目标理解阶段不执行工具');
        },
        modelStarted: () => {},
        modelFinished: () => {},
        output: () => {},
        saveHistory: () => {},
        saveSession: () => {}
      });
      const understanding = parseGoalUnderstanding(text ?? '');
      if (!understanding) {
        this.deps.emit({
          type: 'log', at: Date.now(), taskId: task.taskId, level: 'info',
          message: '目标理解没有返回可解析的摘要；按原任务继续，不补造摘要。'
        });
        return null;
      }
      this.deps.emit({
        type: 'goal.understanding.created',
        at: Date.now(),
        taskId: task.taskId,
        roundId,
        goalVersion,
        question,
        ...understanding
      });
      return understanding;
    } catch (error) {
      this.deps.emit({
        type: 'log', at: Date.now(), taskId: task.taskId, level: 'warn',
        message: `目标理解未完成：${controller.signal.aborted ? '超时或任务已停止' : error instanceof Error ? error.message : String(error)}；按原任务继续。`
      });
      return null;
    } finally {
      if (timer) clearTimeout(timer);
      taskSignal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * 原生任务在首次派发前绑定已确认目标：v1 契约 + 工作项。
   *
   * 原生工具循环不生成 AgentPlan，`ensureGoalContract` 因此没有入口；
   * `reviseGoal` 又依赖工作项事件才能算影响面。这里只做一次幂等绑定：
   * 有契约或已有 work.breakdown.created 就跳过，不重复造树。
   * 工具仍由原生循环逐次调用和授权，工作项只用于进度、依赖与验收追踪。
   */
  private bindConfirmedGoalAndWork(
    task: AgentTask,
    roundId: string,
    understanding?: GoalUnderstanding
  ): { requiresGoalConfirmation: boolean } {
    if (task.goalContract) {
      const repaired = sanitizeStoredGoalContract(task.goalContract);
      if (repaired.changed) {
        this.tasks.patch(task.taskId, { goalContract: repaired.contract });
        this.deps.emit({
          type: 'goal.contract.stale',
          at: Date.now(),
          taskId: task.taskId,
          goalId: task.goalId ?? `goal:${task.taskId}`,
          goalVersion: task.goalVersion ?? 1,
          reasons: ['验收标准里含内部提示，已停用，等待按原始请求重新确认']
        });
        return { requiresGoalConfirmation: true };
      }
    }
    const plan = task.acceptedConversationPlan;
    const criteria = task.goalCriteria ?? [];
    const events = this.deps.store.listEvents(task.taskId);
    const hasWork = events.some(event => event.type === 'work.breakdown.created');
    // 契约已存在时仍要补工作项（例如目标理解先建了契约）。
    if (task.goalContract && hasWork) return { requiresGoalConfirmation: false };
    if (!task.goalContract && !plan && criteria.length === 0 && !understanding) return { requiresGoalConfirmation: false };

    const goalId = task.goalId ?? `goal:${task.taskId}`;
    const goalVersion = task.goalVersion ?? 1;
    const contract = task.goalContract ?? goalContractFromPlan({
      taskId: task.taskId,
      userPrompt: task.userPrompt,
      goalId,
      goalVersion,
      goalCriteria: criteria,
      planTitle: plan?.goal ?? understanding?.goal ?? task.userPrompt.slice(0, 120),
      planDescription: plan?.scope ?? '',
      ...(plan ? { completionSource: 'USER_CONFIRMED' as const } : {}),
      ...(plan && plan.acceptance.length > 0
        ? { completionCondition: plan.acceptance.join('；') }
        : understanding && understanding.acceptance.length > 0
          ? { completionCondition: understanding.acceptance.join('；') }
          : {})
    });
    if (contract.criteria.length === 0) return { requiresGoalConfirmation: false };
    if (!task.goalContract) {
      this.tasks.patch(task.taskId, { goalContract: contract });
      this.deps.emit({ type: 'goal.contract.updated', at: Date.now(), taskId: task.taskId, contract });
    }

    const steps: PlanPreview['steps'] = plan
      ? plan.steps.map(step => ({ id: step.id, tool: 'shell.run', description: step.title, args: {} }))
      : [{ id: 'step-1', tool: 'shell.run', description: task.userPrompt.slice(0, 200), args: {} }];
    const decomposition = plan
      ? plan.steps.map(step => ({
          id: `work-${step.id}`,
          title: step.title,
          ...(step.changeTargets.length > 0 ? { description: step.changeTargets.join('；') } : {}),
          ...(step.verification.length > 0 ? { acceptanceCriteria: step.verification } : {}),
          stepIds: [step.id]
        }))
      : undefined;
    const planForWork: PlanPreview = {
      planId: plan?.planId ?? `native-${roundId}`,
      taskId: task.taskId,
      roundId,
      title: plan?.goal ?? task.userPrompt.slice(0, 120),
      description: plan?.scope ?? task.userPrompt,
      completion: plan?.acceptance.join('；') ?? '',
      steps,
      ...(decomposition && decomposition.length > 0 ? { decomposition } : {})
    };
    const workEvents = seedWorkEventsFromPlan({
      workId: task.taskId,
      title: planForWork.title,
      plan: planForWork,
      goalId,
      goalVersion,
      criteria: contract.criteria,
      ...(plan
        ? { targetsByStep: Object.fromEntries(plan.steps.map(step => [step.id, step.changeTargets])) }
        : {})
    });
    for (const event of workEvents) this.deps.emit(event);
    this.deps.emit({
      type: 'log',
      at: Date.now(),
      taskId: task.taskId,
      level: 'info',
      message: `已绑定目标 v${String(goalVersion)} 与 ${String(workEvents.filter(item => item.type === 'work.task.upserted').length)} 个工作项；原生工具仍逐次调用与授权。`
    });
    return { requiresGoalConfirmation: false };
  }

  /**
   * 恢复/续轮的提问要带上当前已确认目标。
   *
   * 目标改版后只更新任务字段和工作项，模型看不到；续跑仍按旧目标做。
   * 这里把用户已确认的标准作为数据附在问题后（不是角色/格式指令），
   * 让原生循环在 v2 下继续，旧轮未完成的工作不再按 v1 派发。
   */
  private questionWithConfirmedGoal(task: AgentTask, question: string): string {
    const criteria = task.goalCriteria && task.goalCriteria.length > 0
      ? task.goalCriteria
      : (task.goalContract?.criteria ?? []).map(item => item.description);
    if (criteria.length === 0) return question;
    const version = task.goalVersion ?? task.goalContract?.goalVersion ?? 1;
    return [
      question,
      '',
      `当前目标 v${String(version)}（用户已确认；执行、检查与交付按这些标准）：`,
      ...criteria.map((item, index) => `${String(index + 1)}. ${item}`)
    ].join('\n');
  }

  /**
   * 计划生成时建立目标契约；后续计划不静默改写已确认的标准。
   *
   * 用户显式标准来自任务绑定目标（USER_EXPLICIT），计划 completion.condition
   * 只能作为模型推断的标准。没有标准就不生成，Goal Fit 保持 UNKNOWN。
   */
  private ensureGoalContract(task: AgentTask, plan: AgentPlan): GoalContract {
    if (task.goalContract) {
      const known = new Set(task.goalContract.criteria.map(item => item.description.trim()));
      const condition = plan.completion?.condition?.trim();
      if (condition && !known.has(condition)) {
        this.deps.emit({
          type: 'log',
          at: Date.now(),
          taskId: task.taskId,
          level: 'info',
          message: `GCE：本轮计划写的是这一轮的完成条件（「${condition.slice(0, 120)}」），与已建立目标的表述不同；目标标准不因此改写，本轮的检查与交付证据仍记到既有标准下。`
        });
      }
      return task.goalContract;
    }
    const contract = goalContractFromPlan({
      taskId: task.taskId,
      userPrompt: task.userPrompt,
      ...(task.goalId ? { goalId: task.goalId } : {}),
      ...(task.goalVersion ? { goalVersion: task.goalVersion } : {}),
      ...(task.goalCriteria ? { goalCriteria: task.goalCriteria } : {}),
      planTitle: plan.title,
      planDescription: plan.description,
      ...(plan.completion?.condition ? { completionCondition: plan.completion.condition } : {})
    });
    this.tasks.patch(task.taskId, { goalContract: contract });
    this.deps.emit({
      type: 'goal.contract.updated',
      at: Date.now(),
      taskId: task.taskId,
      contract
    });
    return contract;
  }

  /**
   * 用户或系统写回单条评审问题的处理决定。
   * 拒绝/暂缓必须带非空 reason；事件落盘后由投影重建，不改写历史 review.ready。
   */
  async setReviewDisposition(input: {
    taskId: string;
    issueId: string;
    disposition: 'accepted' | 'rejected' | 'deferred' | 'pending';
    reason: string;
    roundId?: string;
  }): Promise<void> {
    this.tasks.get(input.taskId);
    const reason = input.reason.trim();
    if ((input.disposition === 'rejected' || input.disposition === 'deferred') && !reason) {
      throw new Error(input.disposition === 'rejected' ? '拒绝评审问题必须写明原因' : '暂缓评审问题必须写明条件或原因');
    }
    const events = this.deps.store.listEvents(input.taskId);
    const known = events.some(event => {
      if (event.type !== 'review.ready') return false;
      if (event.issueDetails?.some(detail => detail.issueId === input.issueId)) return true;
      return event.issues.some((text, index) => {
        const reviewIndex = events.filter(item => item.type === 'review.ready' && item.at <= event.at).length;
        const slug = text.trim().slice(0, 48).replace(/\s+/g, ' ');
        return `review:${String(reviewIndex)}:issue:${String(index)}:${slug}` === input.issueId;
      });
    });
    if (!known) throw new Error(`找不到评审问题 ${input.issueId}`);
    this.deps.emit({
      type: 'review.disposition',
      at: Date.now(),
      taskId: input.taskId,
      issueId: input.issueId,
      disposition: input.disposition,
      reason: reason || (input.disposition === 'accepted' ? '已采纳' : input.disposition === 'pending' ? '改回待决定' : reason),
      ...(input.roundId ? { roundId: input.roundId } : {})
    });
  }

  private emitAcceptedDispositions(input: {
    taskId: string;
    reviewRoundId: string;
    repairRoundId: string;
    review: {
      issues: string[];
      issueDetails?: import('../shared/contracts').ReviewIssueDetail[];
    };
  }): void {
    const { taskId, reviewRoundId, repairRoundId, review } = input;
    const events = this.deps.store.listEvents(taskId);
    // 进入修复轮即视为采纳这些问题：写 disposition 事件，投影才能从 pending 变成 accepted。
    // 但用户已经表过态的条目不能在这里被改写——拒绝/暂缓是人的决定，自动盖成「已采纳」
    // 等于把「用户意图优先」在最后一环上抹掉（任务书 §7）。
    const adopt = (issueIds: string[], skipped: number): void => {
      for (const issueId of issueIds) {
        this.deps.emit({
          type: 'review.disposition',
          at: Date.now(),
          taskId,
          roundId: reviewRoundId,
          issueId,
          disposition: 'accepted',
          reason: '已并入下一轮修复计划',
          repairRoundId
        });
      }
      if (skipped > 0) {
        this.deps.emit({
          type: 'log',
          at: Date.now(),
          taskId,
          level: 'info',
          message: `修复轮只并入未处置的评审问题：${String(skipped)} 条按用户已做的处置（拒绝/暂缓/已采纳）保持不变`
        });
      }
    };
    const details = review.issueDetails && review.issueDetails.length > 0
      ? review.issueDetails
      : null;
    if (details) {
      const open = details.filter(detail => detail.disposition === 'pending').map(detail => detail.issueId);
      adopt(open, details.length - open.length);
      return;
    }
    if (review.issues.length === 0) return;
    const reviewIndex = events.filter(event => event.type === 'review.ready').length;
    const decided = new Set(
      events.flatMap(event =>
        event.type === 'review.disposition' && typeof event.issueId === 'string' ? [event.issueId] : []
      )
    );
    const legacy = review.issues.map((text, index) => {
      const slug = text.trim().slice(0, 48).replace(/\s+/g, ' ');
      return `review:${String(reviewIndex)}:issue:${String(index)}:${slug}`;
    });
    const open = legacy.filter(issueId => !decided.has(issueId));
    adopt(open, legacy.length - open.length);
  }

  private async continueAfterReport(
    taskId: string,
    report: ExecutionReport,
    review: {
      reviewer: string;
      verdict: string;
      issues: string[];
      needsFix: boolean;
      reviewStatus?: 'completed' | 'not_required' | 'source_unavailable' | 'call_failed' | 'no_valid_conclusion';
      requiredMissing?: boolean;
      modelReviewRequired?: boolean;
      issueDetails?: import('../shared/contracts').ReviewIssueDetail[];
    } | null = null
  ): Promise<void> {
    const task = this.tasks.get(taskId);
    if (this.taskIsStopping(task.status)) {
      this.takePendingGoalClosure(taskId, report.roundId);
      return;
    }
    // 同一份报告已判定过，或更新的报告已经判过：旧事件重放不再开轮。
    // 报告时间在判定之前才允许进入一次新判定；用户新指令/新轮次会先清掉
    // completionDecision，因此不会把真正的下一轮误挡。
    if (task.completionDecision && task.completionDecision.decidedAt >= report.createdAt) {
      this.deps.emit({
        type: 'log',
        at: Date.now(),
        taskId,
        level: 'info',
        message: `报告 ${report.roundId} 已被收口判定 ${task.completionDecision.reportRoundId ?? '（未记轮次）'} 覆盖；重复事件不会再次开轮或重复调用执行器。`
      });
      return;
    }
    const pendingGoalClosure = this.takePendingGoalClosure(taskId, report.roundId);
    // 目标明确允许“中间组全量测试失败”的任务：这是阶段待续，不是实现缺陷。
    // 只在本轮真实满足“partial + 定向测试通过 + 仅全量测试失败”时生效。
    const stagedVerification = stagedVerificationOf(report, task.userPrompt);

    // 验证未通过时，即使报告自报 completed / nextAction=complete，也不能
    // 直接收尾。完全权限下会走到这里进入下一轮修复；这是「全部完成后才
    // 算好」的底线，不能因为报告文字写完成就跳过。
    //
    // 已确认交付时：评审没有可执行问题（needsFix/issues 都空），即使
    // nextAction 仍写 continue，也直接收尾——否则会再开一轮规划，被非法
    // 协议块拖成 failed，结果面板出现「像完成又像失败」的残缺状态
    // （真机 2026-11-24：只读列目录已验证通过，仍因 continue 进入修复轮失败）。
    //
    // `reviewDecision` 是这一轮评审进统一决策的唯一口径：它按处置回流后的
    // issueDetails 算，`riskOpen` 只问「还有没被用户否决的问题吗」——决定收尾结论
    // 要不要写「带风险」；`needsFix/blockingIssues/unresolved` 决定要不要再开一轮。
    const reviewDecision = reviewDecisionInput(review?.issueDetails, Boolean(review?.needsFix));
    const actionableReview = reviewDecision.riskOpen;
    const reports = [...this.deps.store.allReportsFor(taskId), report];
    const genuineDelivery = hasGenuineDelivery(reports);
    // Computer Use：桌面动作链未收口时不得 complete（与 main 闸门一致）。
    const desktopStillOpen = desktopActionStillOpen(task.userPrompt, report.results);

    // GDC：用既有事件派生循环结论，再决定 complete / repair / fail_*。
    // 不另建状态机；决策落点发 cycle.snapshot / goal.fit 供 UI 与重放对账。
    const priorEvents = this.deps.store.listEvents(taskId);
    // TDL：每个 L2 的独立循环与跨子任务冲突（P1-02）。失败只影响依赖者，
    // 这里只负责把「哪些子任务过了、哪些没过、哪里撞车了」变成可核对的事实。
    const subtaskTasks = [...rebuildWorkTasksFromEvents(taskId, priorEvents).values()];
    const subtaskCycles = projectSubtaskCyclesFromEvents({
      workId: taskId,
      tasks: subtaskTasks,
      events: priorEvents
    });
    const subtaskIntegration = integrateSubtaskCycles(subtaskCycles.cycles);
    const subtaskConflicts = detectSubtaskConflicts({
      cycles: subtaskCycles.cycles,
      results: report.results.map(item => ({
        stepId: item.stepId,
        tool: item.tool,
        ...(item.args ? { args: item.args } : {})
      }))
    });
    if (subtaskConflicts.length > 0) {
      this.deps.emit({
        type: 'cycle.subtask.conflict',
        at: Date.now(),
        taskId,
        conflicts: subtaskConflicts
      });
      this.deps.emit({
        type: 'log',
        at: Date.now(),
        taskId,
        level: 'warn',
        message: `TDL：发现 ${String(subtaskConflicts.length)} 处跨子任务写冲突——${subtaskConflicts
          .slice(0, 3)
          .map(item => item.reason)
          .join('；')}`
      });
    }
    const workbench = projectGoalDrivenWorkbench({
      workId: taskId,
      originalRequest: task.userPrompt,
      events: priorEvents,
      summary: task.summary,
      status: task.status
    });
    // 当前报告/评审尚未全部进 listEvents 时，用即时标志修正结论类型。
    if (
      (actionableReview || desktopStillOpen) &&
      workbench.cycle.conclusionType === 'in_progress'
    ) {
      workbench.cycle.conclusionType = 'needs_fix';
      workbench.cycle.nextAction = desktopStillOpen
        ? '继续完成未收口的桌面操作'
        : '处理评审问题或进入修复轮';
    }
    // GCE：先按目标契约逐条判定，再决定执行/验证完成是否等于目标达成。
    // 没有契约时保持旧行为，但不伪造 met。
    const activePlan = task.currentPlanId
      ? this.deps.store.getPlan(task.currentPlanId)
      : this.deps.store.getPlan(report.planId);
    const goalContract = activePlan
      ? this.ensureGoalContract(this.tasks.get(taskId), activePlan.plan)
      : this.tasks.get(taskId).goalContract;
    const goalReports = this.deps.store.allReportsFor(taskId);
    const goalAssessment = goalContract
      ? assessReportsAgainstGoal({
          contract: goalContract,
          reports: goalReports.length > 0 ? goalReports : [report],
          workspaceRoot: task.workspaceRoot,
          currentArtifactHashes: readArtifactHashesSync(
            this.tasks.get(taskId).workspaceRoot,
            goalContract
          ),
          at: Date.now()
        })
      : null;
    if (goalAssessment) {
      this.tasks.patch(taskId, { goalContract: goalAssessment.contract });
      this.deps.emit({
        type: 'goal.contract.updated',
        at: Date.now(),
        taskId,
        contract: goalAssessment.contract
      });
    }
    if (pendingGoalClosure) {
      if (goalAssessment?.fit.fit === 'MET') {
        this.deps.emit({
          type: 'goal.evidence.satisfied',
          at: Date.now(),
          taskId,
          roundId: report.roundId,
          goalVersion:
            goalAssessment.contract.goalVersion
            ?? task.goalVersion
            ?? task.goalContract?.goalVersion
            ?? 1,
          reason: pendingGoalClosure.reason,
          evidenceRefs: [...new Set([
            ...pendingGoalClosure.evidenceRefs,
            ...goalAssessment.links
              .filter(link => link.verificationStatus === 'PASSED')
              .map(link => link.evidenceId)
          ])],
          blockedCallCount: pendingGoalClosure.blockedCalls
        });
      } else {
        this.deps.emit({
          type: 'log',
          at: Date.now(),
          taskId,
          level: 'warn',
          message:
            `轮内目标收口信号未被整轮证据确认（${pendingGoalClosure.reason}）；` +
            `最终目标符合度为 ${goalAssessment?.fit.fit ?? 'UNKNOWN'}，按真实缺口继续判定。`
        });
      }
    }
    const goalFitEvent = goalAssessment
      ? legacyGoalFitEvent(goalAssessment.contract, goalAssessment.fit)
      : null;
    // M3-1：判定只有一个出口。执行层只把事实摆进输入——验证收口没有、交付有没有证据、
    // 桌面收口没有、修复闸门停没停、这一轮比上一轮多了什么——结论与实际落点都出自
    // `decideCycleAction`。以前这里先让执行层判一遍四出口、再按标签映射一遍行为，
    // 两处判定不在同一个条件上，事件里的标签和实际发生的事可以各说各话。
    // FV-01：完全权限只给执行权，不等于用户接受失败测试或未知交付风险。
    // 风险接受必须是用户针对当前证据版本明确登记过的那一条。
    const currentTask = this.tasks.get(taskId);
    const currentGoalVersion = goalAssessment?.contract.goalVersion ?? currentTask.goalVersion;
    const evidenceVersion = acceptanceEvidenceVersion(report, currentGoalVersion);
    const acceptanceBase = evaluateAcceptance({
      status: currentTask.status,
      reports,
      goalFit: goalAssessment?.fit.fit ?? null,
      review: reviewDecision,
      deliveryUnconfirmed: !genuineDelivery,
      evidenceVersion,
      ...(currentGoalVersion !== undefined ? { goalVersion: currentGoalVersion } : {})
    });
    const riskAccepted = isRiskAcceptanceCurrent(
      currentTask.riskAcceptance,
      evidenceVersion,
      acceptanceBase.unmet
    );
    // 逐条判定后的契约才是这一轮的判据；任务记录上的那份可能还是上一轮的。
    const liveContract = goalAssessment?.contract ?? goalContract ?? null;
    const linkedCriteria = new Set(
      (goalAssessment?.links ?? [])
        .map(link => link.criterionId)
        .filter((id): id is string => typeof id === 'string')
    );
    const limits = cycleNoProgressLimits(this.deps.noProgressLimits?.() ?? null);
    const goalVersion = liveContract?.goalVersion ?? currentTask.goalVersion;
    // 修复闸门必须与统一决策共用同一份项内进展：只比较验证总状态和缺口集合，
    // 会把“仍是 PARTIAL，但失败数 314→312”误判成重写同一批文件并停止。
    const progress = detectNoProgress({
      previous: this.lastCycleProgress(priorEvents, taskId, goalVersion),
      fingerprint: cycleFingerprint(evidenceFacts(report)),
      criterionKey: openCriteriaKey(liveContract),
      ...(goalVersion !== undefined ? { goalVersion } : {}),
      repeatLimit: limits.repeatLimit,
      criteriaLimit: limits.criteriaLimit,
      criteria: criterionProgressFromEvidence({
        contract: liveContract,
        links: goalAssessment?.links ?? [],
        reports,
        currentReport: report,
        workspaceRoot: currentTask.workspaceRoot
      }),
      verifiedChangedPaths: report.verification?.verified === true
        ? (report.verification.changedPaths ?? [])
        : []
    });
    const repairGate = this.guardRepairRound(
      report,
      review,
      priorEvents,
      progress.progressAdvanced
    );
    const availableEvidenceTools = new Set(
      nativeTools(allowedToolsForPreset(currentTask.permissionPreset)).map(item => item.tool)
    );
    const unavailableEvidence = (liveContract?.criteria ?? [])
      .filter(item =>
        item.status === 'PENDING'
        || item.status === 'PARTIAL'
        || item.status === 'UNMET'
        || item.status === 'UNVERIFIED'
      )
      .map(criterion => ({ criterion, need: evidenceNeedForCriterion(criterion) }))
      .filter(({ need }) =>
        need.requiredToolGroups.some(group => !group.some(tool => availableEvidenceTools.has(tool)))
      );
    const evidenceUnavailableReason = unavailableEvidence.length > 0
      ? `目标证据缺少可观测工具：${unavailableEvidence
          .slice(0, 3)
          .map(({ criterion, need }) => `「${criterion.description}」需要 ${
            need.requiredToolGroups
              .filter(group => !group.some(tool => availableEvidenceTools.has(tool)))
              .map(group => group.join(' 或 '))
              .join('；且 ')
          }`)
          .join('；')}`
      : undefined;
    const errorCodes = report.errors.map(item => item.code.split(':')[0]?.trim() ?? item.code);
    const diagnosis = deriveCycleDiagnosis({
      goalFit: goalAssessment?.fit ?? null,
      // 「覆盖不到」= 契约里的标准没有任何一条证据链指向它。
      uncoveredCriteria: liveContract
        ? liveContract.criteria.filter(item => !linkedCriteria.has(item.criterionId)).length
        : 0,
      verification: report.verification?.checks
        ? {
            compile: report.verification.checks.compile.status,
            run: report.verification.checks.run?.status,
            tests: report.verification.checks.tests.status
          }
        : null,
      reportStatus: report.status,
      failedSteps: report.results.filter(item => item.status === 'failed').length,
      errorCodes,
      reviewIssues: review?.issues.length ?? 0,
      stagedVerification: Boolean(stagedVerification)
    });
    // 空转的分类只取自两轮报告的硬事实（错误码、执行条数、同命令同退出码的条数），
    // 不看模型自述：真机上出现过「报告说换了思路、交回来的命令一字未改」。
    const previousReport = this.previousReport(report);
    const repeats = repeatedCommands(previousReport, report);
    const noProgressCause = deriveNoProgressCause({
      errorCodes,
      steps: report.results.length,
      evidence: report.evidence?.refs.length ?? 0,
      repeatedCommands: repeats.length
    });
    const cycleDecision = this.decideAndEmit(
      taskId,
      report.roundId,
      {
        ...(liveContract ? { goalStatus: liveContract.status } : {}),
        goalFit: goalAssessment?.fit ?? null,
        delivery: deliveryFromReport(
          report,
          goalAssessment?.fit.fit ?? 'UNKNOWN',
          reports,
          ...(stagedVerification ? [{ stagedVerification: true }] : [])
        ),
        review: reviewDecision,
        task: {},
        progress,
        diagnosis,
        noProgressCause,
        unresolvedChecks: (report.verification?.unresolvedChecks ?? []).map(checkFailureBusinessReason),
        gates: {
          ...(evidenceUnavailableReason ? { evidenceUnavailableReason } : {}),
          staleVerificationReasons: Object.values(report.verification?.checks ?? {})
            .flatMap(check => 'stale' in check && check.stale && check.detail ? [check.detail] : []),
          deliveryUnconfirmed: !genuineDelivery,
          desktopOpen: desktopStillOpen,
          ...(stagedVerification ? { stagedVerification: true } : {}),
          ...(repairGate
            ? { repairBlocked: !repairGate.open, repairBlockedReason: repairGate.reason }
            : {}),
          risksAccepted: riskAccepted
        }
      },
      [
        ...(goalAssessment?.links.map(item => item.evidenceId) ?? []),
        ...(report.evidence?.refs.map(ref =>
          ref.kind === 'file'
            ? `file:${ref.path}`
            : ref.kind === 'command'
              ? `cmd:${ref.command}#${String(ref.exitCode)}`
              : `url:${ref.url}`
        ) ?? [])
      ]
    );
    const nextAction = cycleDecision.nextAction;
    const finished = nextAction === 'finish_completed';
    // 验收结论与决策同源：条件全部有当前有效证据才 passed；用户接受当前缺口才
    // risk_accepted；失败/未验证事实不会因为任务被标成 completed 而消失。
    const acceptance = evaluateAcceptance({
      status: currentTask.status,
      reports,
      goalFit: goalAssessment?.fit.fit ?? null,
      review: reviewDecision,
      deliveryUnconfirmed: !genuineDelivery,
      evidenceVersion,
      ...(currentGoalVersion !== undefined ? { goalVersion: currentGoalVersion } : {}),
      riskAcceptance: riskAccepted ? currentTask.riskAcceptance : null,
      stopReason: cycleDecision.reason
    });
    const reviewState = review
      ? review.needsFix ? 'failed' as const : 'passed' as const
      : 'not_required' as const;
    const completionDecision = buildCompletionDecision({
      taskId,
      acceptance,
      cycle: cycleDecision,
      contract: liveContract,
      goalFit: goalAssessment?.fit ?? null,
      reportRoundId: report.roundId,
      review: reviewState,
      requiredReviewMissing: review?.requiredMissing === true,
      availableTools: [...availableEvidenceTools]
    });
    this.tasks.patch(taskId, { completionDecision });
    this.deps.emit({
      type: 'task.completion.decided',
      at: completionDecision.decidedAt,
      taskId,
      decision: completionDecision
    });
    // snapshot 的阶段/结论/下一步全部取自同一条决策：以前这里按本地 `decision`
    // 再拼一遍，和事件里的标签是两处判定，改一处忘一处就会对不上。
    const snapshotStage = finished ? 'done' : workbench.cycle.currentStage;
    const snapshotConclusion = finished
      ? (acceptance.verdict === 'risk_accepted' ? 'accepted_with_risks'
        : acceptance.verdict === 'passed' ? 'accepted'
        : acceptance.verdict === 'failed' ? 'needs_fix'
        : 'unresolved')
      : nextAction === 'stop_and_wait' || nextAction === 'pause_budget'
        ? 'blocked'
        : activeCycleConclusionType({
            decision: cycleDecision.decision,
            acceptanceVerdict: acceptance.verdict,
            reviewNeedsFix: Boolean(review?.needsFix),
            desktopStillOpen
          });
    const snapshotNext = finished
      ? '无需下一轮；可做整体验收'
      : cycleDecision.reason;
    this.deps.emit({
      type: 'cycle.snapshot',
      at: Date.now(),
      taskId,
      cycleId: workbench.cycle.cycleId,
      cycleNumber: workbench.cycle.cycleNumber,
      currentStage: snapshotStage,
      conclusionType: snapshotConclusion,
      nextAction: snapshotNext,
      debateSkipped: workbench.cycle.debateSkipped,
      decision: legacyDecisionOf(cycleDecision.decision),
      budget: workbench.cycle.budget
    });
    this.deps.emit({
      type: 'goal.fit',
      at: Date.now(),
      taskId,
      ...(goalFitEvent ?? {
        fit: workbench.goal.fit,
        notes: workbench.goal.fitNotes
      })
    });

    // 运行中排队的用户指令：这一轮已经收口，先把用户最后说的那句作为下一轮要求。
    // 放在 stop_and_wait / finished 之前：用户明确要求继续做事，不能被自动收尾吞掉。
    const pendingInstruction = this.tasks.get(taskId).pendingInstruction;
    if (pendingInstruction && nextAction !== 'abort' && nextAction !== 'pause_budget') {
      this.emitCycleStage(taskId, 'NEXT_DECISION', 'started');
      this.emitCycleStage(taskId, 'NEXT_DECISION', 'completed', '执行运行中排队的用户指令');
      this.tasks.transition(taskId, 'awaiting_next_round');
      this.tasks.transition(taskId, 'planning');
      const instructionId = pendingInstruction.id ?? `instruction:${String(pendingInstruction.at)}`;
      const prepared = this.tasks.prepareNativeAction({
        taskId,
        trigger: { kind: 'user_instruction', id: instructionId, at: pendingInstruction.at },
        inputType: 'user_continue',
        requestText: pendingInstruction.text,
        question: this.questionWithConfirmedGoal(
          this.tasks.get(taskId),
          buildInstructionRoundQuestion(pendingInstruction.text, report)
        ),
        permissionPreset: this.tasks.get(taskId).permissionPreset,
        instruction: {
          id: instructionId,
          text: pendingInstruction.text,
          at: pendingInstruction.at
        },
        consumeInstruction: true,
        ...((this.tasks.get(taskId).executionPolicy?.selectedSourceId
          ?? this.tasks.get(taskId).debateAgentIds?.[0])
          ? {
              sourceId: this.tasks.get(taskId).executionPolicy?.selectedSourceId
                ?? this.tasks.get(taskId).debateAgentIds?.[0]
            }
          : {})
      });
      this.emitCycleStage(taskId, 'PLANNING', 'started', '按排队的用户指令规划本轮', {
        trigger: 'USER_INSTRUCTION',
        evidenceRefs: [`instruction:${instructionId}`]
      });
      this.deps.emit({
        type: 'task.instruction.consumed',
        at: Date.now(),
        taskId,
        roundId: prepared.round.roundId,
        instructionId,
        actionId: prepared.action.actionId,
        instruction: pendingInstruction.text
      });
      this.deps.emit({
        type: 'log',
        at: Date.now(),
        taskId,
        level: 'info',
        message: `执行排队的用户指令：第 ${String(prepared.round.roundNumber)} 轮｜${pendingInstruction.text.slice(0, 120)}`
      });
      const queuedPlanner = this.adapterFor(taskId);
      await this.captureGoalUnderstanding(
        queuedPlanner,
        this.tasks.get(taskId),
        prepared.round.roundId,
        pendingInstruction.text
      );
      this.launchNativeAction(taskId, prepared.action.actionId);
      return;
    }

    if (nextAction === 'stop_and_wait') {
      // 停在这里的三种原因（目标缺口、修复闸门关闭、计划待确认）都由决策说清楚，
      // 这里不再分情况另判。状态留在 report_pending：那里本来就有「接受未验证」
      // 「继续修复」两个出口，不新造一个只能干等的状态。
      this.deps.emit({
        type: 'log',
        at: Date.now(),
        taskId,
        level: 'warn',
        message: `GDC 停在待确认：${cycleDecision.reason}`
      });
      this.emitCycleStage(taskId, 'CONCLUSION', 'completed', '未形成可交付结论，停在待确认');
      this.emitCycleStage(taskId, 'NEXT_DECISION', 'started');
      this.emitCycleStage(taskId, 'NEXT_DECISION', 'completed', '等待用户决定继续修复或接受缺口');
      this.tasks.patch(taskId, {
        acceptance,
        error: `${cycleDecision.reason}。可以「接受未验证」收尾，或改清楚需求后重新开始。`
      });
      return;
    }

    if (nextAction === 'abort') {
      const cancelled = this.acceptanceForTask(taskId, {
        status: 'cancelled',
        stopReason: cycleDecision.reason
      });
      this.tasks.transition(taskId, 'cancelled', {
        error: cycleDecision.reason,
        acceptance: cancelled
      });
      this.deps.emit({ type: 'task.cancelled', at: Date.now(), taskId });
      return;
    }

    if (finished) {
      const repairStopped = Boolean(repairGate && !repairGate.open);
      this.emitCycleStage(taskId, 'CONCLUSION', 'completed', '已形成交付结论');
      this.emitCycleStage(taskId, 'GOAL_FIT', 'started');
      this.emitCycleStage(taskId, 'GOAL_FIT', 'completed');
      this.emitCycleStage(taskId, 'NEXT_DECISION', 'started');
      this.emitCycleStage(taskId, 'NEXT_DECISION', 'completed', '任务收尾，无需下一轮');
      const gceFit = goalAssessment?.fit.fit;
      // 验收结论是唯一收口口径；只有 `passed` 才能写「验证通过」，
      // 「已接受风险」必须点名保留的缺口，其余按实际结论写。
      const summary = acceptance.verdict === 'passed'
        ? (gceFit === 'MET'
            ? (report.errors.length === 0 ? '执行完成，验证通过，目标标准已满足' : '执行完成，目标标准已满足')
            : (report.errors.length === 0 ? '执行完成，验证通过' : '执行完成'))
        : acceptance.verdict === 'risk_accepted'
          ? `执行完成（${acceptanceSentence(acceptance)}）`
          : `执行结束（${acceptanceSentence(acceptance)}）`;
      if (repairStopped) {
        this.deps.emit({
          type: 'log',
          at: Date.now(),
          taskId,
          level: 'warn',
          message: `GDC 停止自动修复：${repairGate?.reason ?? '两轮之间没有新证据'}；按已登记的风险接受收尾。`
        });
      }
      this.tasks.transition(taskId, 'completed', { summary, acceptance });
      this.deps.emit({ type: 'task.completed', at: Date.now(), taskId, summary, acceptance });
      return;
    }

    if (nextAction === 'fail_delivery') {
      this.emitCycleStage(taskId, 'CONCLUSION', 'completed', '未确认交付');
      this.emitCycleStage(taskId, 'NEXT_DECISION', 'completed', '停止：交付条件不成立');
      this.deps.emit({
        type: 'log', at: Date.now(), taskId, level: 'warn',
        message: `GDC：${cycleDecision.reason}；拒绝标记完成`
      });
      const failedAcceptance = this.acceptanceForTask(taskId, {
        status: 'failed',
        stopReason: cycleDecision.reason
      });
      this.tasks.transition(taskId, 'failed', {
        error: '任务尚未确认交付：计划中的检查未完成或不成立',
        acceptance: failedAcceptance
      });
      this.deps.emit({ type: 'task.failed', at: Date.now(), taskId, error: '任务尚未确认交付' });
      return;
    }

    if (nextAction === 'pause_budget') {
      this.emitCycleStage(taskId, 'CONCLUSION', 'completed', '预算用尽，暂停等你追加预算');
      this.emitCycleStage(taskId, 'NEXT_DECISION', 'completed', '暂停：预算门禁拦下再开一轮');
      // 与恢复路径同一个落点：状态、事件、理由都由 pauseOnBudget 一处产出，
      // 不再在这里 transition 到 `failed`（终态，加完预算接不回去）。
      this.pauseOnBudget(taskId, this.tasks.budgetView(taskId).gate.reason);
      this.tasks.patch(taskId, {
        acceptance: this.acceptanceForTask(taskId, {
          status: 'budget_exhausted',
          stopReason: cycleDecision.reason
        })
      });
      return;
    }

    // nextAction === 'open_next_round'
    // 下一轮干什么，跟着决策标签写。原来这里三处都写死「修复」：空转轮判的是 REPLAN
    // （要改的是计划与手段），界面却显示「进入下一轮修复」，事件与活动流就对不上。
    const roundPurpose: Partial<Record<typeof cycleDecision.decision, string>> = {
      CONTINUE: '继续当前阶段未完成的步骤',
      REPAIR: '按评审与验证问题修复',
      REPLAN: '重做计划与手段',
      REDESIGN: '重做方案设计',
      REANALYZE: '补足事实后重做分析'
    };
    const purpose = roundPurpose[cycleDecision.decision] ?? `按 ${cycleDecision.decision} 推进`;
    this.emitCycleStage(taskId, 'NEXT_DECISION', 'started');
    this.emitCycleStage(taskId, 'NEXT_DECISION', 'completed', `进入下一轮：${purpose}`);
    this.tasks.transition(taskId, 'awaiting_next_round');
    if (!autoContinueOf(this.tasks.get(taskId))) {
      // M3-4c：无人值守续轮被关掉后，判定给出的「该开下一轮」不再自动落地。
      // 停必须停得可解释——为什么停（设置 + 判定原话 + 门禁读数）与怎么回来（同一个
      // 「换手段再来一轮」入口）都进事件，活动流与统计页读同一份，不在界面另猜。
      const gate = this.tasks.budgetView(taskId).gate;
      this.deps.emit({
        type: 'task.round.await_user',
        at: Date.now(),
        taskId,
        purpose,
        reason: cycleDecision.reason,
        gate: { ok: gate.ok, reason: gate.reason }
      });
      this.deps.emit({
        type: 'log', at: Date.now(), taskId, level: 'info',
        message: `停在下一轮开始前（无人值守续轮已关）：${purpose}｜${gate.reason}`
      });
      return;
    }
    // 触发事实按决策落点写，不靠前端猜：计划依赖不成立回分析/计划，验证未通过
    // 回计划，审核发现问题回执行。影子记录只写事实，不改变这一轮原有的调度。
    const planningEntry = planningEntryForDecision(cycleDecision.decision, {
      verificationFailed: report.verification?.verified === false,
      reviewNeedsFix: Boolean(review?.needsFix)
    });
    const roundTrigger = planningEntry.trigger;
    this.tasks.transition(taskId, 'planning');

    // 下一轮干什么必须进计划请求，否则「重做」只是把同一个计划重新生成一遍。
    // 这里显式记一条，界面上能看出这一轮是修什么、还是换手段。
    const idleNote = cycleDecision.noProgressCause
      ? `（连续无进展·${CYCLE_NO_PROGRESS_CAUSE_TEXT[cycleDecision.noProgressCause]}，已把「不得重复」的命令清单并进计划请求）`
      : '';
    if (review && review.issues.length > 0) {
      // 下一轮要不要人点，由权限预设决定：完全权限下说「仍需重新批准」是错的，
      // 那一档的计划会自动执行。
      const needsClick = !approvalPolicyFor(this.tasks.get(taskId).permissionPreset).autoApprovePlan;
      this.deps.emit({
        type: 'log', at: Date.now(), taskId, level: review.needsFix ? 'warn' : 'info',
        message: `GDC 下一轮=${cycleDecision.decision.toLowerCase()}：${review.reviewer} 指出 ${String(review.issues.length)} 项问题，已并入下一轮计划请求${needsClick ? '（仍需你重新批准）' : '（完全权限：下一轮计划会自动执行）'}${idleNote}`
      });
    } else {
      this.deps.emit({
        type: 'log', at: Date.now(), taskId, level: 'info',
        message: `GDC 下一轮=${cycleDecision.decision.toLowerCase()}：${purpose}${idleNote || `（${workbench.cycle.nextAction}）`}`
      });
    }

    if (this.tasks.get(taskId).executionEngine !== 'single-tool-loop/v1') {
      this.deps.emit({
        type: 'log',
        at: Date.now(),
        taskId,
        level: 'warn',
        message: '这是旧执行引擎留下的任务，只保留历史查看；不会按旧计划自动开下一轮。需要继续请新建任务重新授权。'
      });
      return;
    }

    // 规则审核已通过、只缺目标证据时，下一轮只补那几项，不把整份修复依据
    // 或原任务重发；否则模型会从头再做一遍。
    const evidenceGaps = completionDecision.missingEvidence;
    const goalEvidenceOnly = evidenceGaps.length > 0 && !review?.needsFix;
    const nextQuestion = this.questionWithConfirmedGoal(
      this.tasks.get(taskId),
      goalEvidenceOnly
        ? buildGoalEvidenceQuestion(evidenceGaps, report)
        : buildRepairQuestion(this.tasks.get(taskId).userPrompt, report)
    );
    const prepared = this.tasks.prepareNativeAction({
      taskId,
      trigger: { kind: 'execution_report', id: report.roundId, at: Date.now() },
      inputType: 'execution_report',
      requestText: this.tasks.get(taskId).userPrompt,
      question: nextQuestion,
      permissionPreset: this.tasks.get(taskId).permissionPreset,
      ...((this.tasks.get(taskId).executionPolicy?.selectedSourceId
        ?? this.tasks.get(taskId).debateAgentIds?.[0])
        ? {
            sourceId: this.tasks.get(taskId).executionPolicy?.selectedSourceId
              ?? this.tasks.get(taskId).debateAgentIds?.[0]
          }
        : {})
    });
    const nativeRound = prepared.round;
    // 建轮之后再记阶段：否则 PLANNING 会挂在上一轮的 roundId 上，界面把
    // 「下一轮回到计划」显示成第 1 轮又进了一次计划。
    if (planningEntry.viaAnalysis) {
      this.emitCycleStage(taskId, 'ANALYSIS', 'started', cycleDecision.reason, {
        trigger: 'PLAN_DEPENDENCY_INVALID',
        evidenceRefs: [`report:${report.roundId}`]
      });
      this.emitCycleStage(taskId, 'ANALYSIS', 'completed');
    }
    this.emitCycleStage(taskId, 'PLANNING', 'started', `下一轮重新规划（${purpose}）`, {
      trigger: cycleDecision.decision === 'REANALYZE' ? 'INTERNAL' : roundTrigger,
      evidenceRefs: [`report:${report.roundId}`]
    });
    if (review && (review.issueDetails?.length || review.issues.length > 0)) {
      this.emitAcceptedDispositions({
        taskId,
        reviewRoundId: report.roundId,
        repairRoundId: nativeRound.roundId,
        review
      });
    }
    this.launchNativeAction(taskId, prepared.action.actionId);
  }


  private async resolveWorkspace(task: AgentTask): Promise<string> {
    if (!task.workspaceRoot) throw new Error('任务没有工作区，无法授权执行');
    const real = await fs.realpath(task.workspaceRoot);
    const stat = await fs.stat(real);
    if (!stat.isDirectory()) throw new Error('工作区必须是目录');
    return real;
  }

  /**
   * 一条异常把任务停在哪里——分得清才接得回去（V4 P1 M3-4d）。
   *
   * 原来这里只有一个下场：`failed`。而「模型连续 120 秒没有输出」「请求超时」是通道断了，
   * 不是任务做错了；`failed` 在状态表里没有出边，用户换好网络也只剩重新提问，前几轮的
   * 产物与检查点就此作废。现在按 `classifyFault` 分：
   * - 通道故障 → `interrupted`（`resume()` 允许，带着检查点重开一轮）；
   * - 计划连续不合规 → `blocked`（要人换个说法，不是重跑同一次生成）；
   * - 用户已经在按暂停/取消 → 落回用户选的那个结局，不让超时报「失败」顶掉「取消」；
   * - 其余仍判 `failed`，行为不变。
   *
   * 三种可恢复落点都发 `task.fault.stopped`：分类、原文、落点、怎么回来一次记全，
   * 否则事后只看得到状态变了，看不出是它自己停的还是被人停的。
   */
  private fail(taskId: string, error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    this.abortTaskSignal(taskId);
    try { this.cancelPeers(taskId); } catch { /* 取消失败不影响失败收敛 */ }
    // 已经写过派发意图的动作，失败后不能再显示成“已准备”；结果未知要如实留档，
    // 让后续恢复/核对知道这条调用可能已经到达外部执行器。
    try {
      for (const action of this.tasks.get(taskId).nativeActions ?? []) {
        if (action.state !== 'dispatching') continue;
        this.tasks.updateNativeActionState({
          taskId,
          actionId: action.actionId,
          state: 'unknown',
          reason: `执行器异常退出：${message.slice(0, 300)}`
        });
      }
    } catch {
      // 状态记录失败不能挡住故障落点。
    }
    const fault = classifyFault(error);
    try {
      const task = this.tasks.get(taskId);
      if (TERMINAL.includes(task.status)) return;
      if (task.status === 'paused' || task.status === 'interrupted') {
        this.deps.emit({
          type: 'log', at: Date.now(), taskId, level: 'warn',
          message: `任务已${task.status === 'paused' ? '暂停' : '中断'}，忽略在途失败：${message}`
        });
        return;
      }
      const intent = stopIntent(task.status);
      const landed: AgentTask['status'] = intent ?? fault.status;
      // FV-01：失败/取消也是「执行结束」，同样要留下验收结论，别让界面只剩状态。
      const terminalAcceptance = landed === 'failed'
        ? this.acceptanceForTask(taskId, { status: 'failed', stopReason: message })
        : landed === 'cancelled'
          ? this.acceptanceForTask(taskId, { status: 'cancelled', stopReason: message })
          : null;
      this.tasks.transition(taskId, landed, {
        error: message,
        ...(terminalAcceptance ? { acceptance: terminalAcceptance } : {})
      });
      if (landed === 'failed') {
        this.deps.emit({ type: 'task.failed', at: Date.now(), taskId, error: message });
        return;
      }
      if (landed === 'cancelled') {
        // 走取消的正常事件：只发 fault 的话，按事件重建的列表会以为这是一次失败。
        this.deps.emit({ type: 'task.cancelled', at: Date.now(), taskId });
      }
      this.deps.emit({
        type: 'task.fault.stopped',
        at: Date.now(),
        taskId,
        ...(task.currentRoundId ? { roundId: task.currentRoundId } : {}),
        kind: fault.kind,
        error: message.slice(0, 2000),
        landedStatus: landed,
        headline: intent ? `你已在${intent === 'cancelled' ? '取消' : '暂停'}途中，通道这时断了：按「${intent === 'cancelled' ? '已取消' : '已暂停'}」收口` : fault.headline,
        howBack: intent === 'cancelled'
          ? '任务已按取消收口；已有产物不回滚，需要接着做就新开一轮。'
          : intent === 'paused'
            ? '点「继续任务」回到暂停前的等待状态。'
            : fault.howBack
      });
      this.deps.emit({
        type: 'log', at: Date.now(), taskId, level: 'warn',
        message: `${message}｜没有判成失败：${fault.headline}（停在「${landed}」）。${fault.howBack}`
      });
    } catch {
      // 落点写不进去时原来只补一条 `task.failed`：行还停在非终态，事件流却说它已经死了。
      // 按事件重建的列表会显示「已失败」、统计页拿 endedAt 把总耗时冻住，而这条任务其实
      // 还能 resume——等于在本该堵住终态误判的地方又开了一个。要么把状态真写成终态再发
      // 事件，要么只留日志，不让两者对不上。
      try {
        const now = this.tasks.get(taskId);
        if (TERMINAL.includes(now.status)) return;
        this.tasks.transition(taskId, 'failed', {
          error: message,
          acceptance: this.acceptanceForTask(taskId, { status: 'failed', stopReason: message })
        });
        this.deps.emit({ type: 'task.failed', at: Date.now(), taskId, error: message });
      } catch {
        this.deps.emit({
          type: 'log', at: Date.now(), taskId, level: 'error',
          message: `${message}｜连失败落点也没写进去（当前「${this.tasks.get(taskId).status}」）：状态未变，刷新后以任务列表为准`
        });
      }
    }
  }
}

/** 历史里的工具参数/结果只做可回查文本；裁剪由 Context Manager 统一做。 */
function safeContextText(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function hashPlan(plan: AgentPlan): string {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex');
}

export function toPreview(stored: StoredPlan, warnings: string[] = []): PlanPreview {
  return {
    planId: stored.planId,
    taskId: stored.taskId,
    roundId: stored.roundId,
    title: stored.plan.title,
    description: stored.plan.description,
    completion: stored.plan.completion.condition,
    steps: stored.plan.steps.map(step => ({
      id: step.id,
      tool: step.tool,
      description: step.description,
      args: step.args as Record<string, unknown>
    })),
    ...(stored.plan.decomposition && stored.plan.decomposition.length > 0
      ? {
          decomposition: stored.plan.decomposition.map(item => ({
            id: item.id,
            title: item.title,
            ...(item.description ? { description: item.description } : {}),
            ...(item.acceptanceCriteria && item.acceptanceCriteria.length > 0
              ? { acceptanceCriteria: item.acceptanceCriteria }
              : {}),
            stepIds: [...item.stepIds]
          }))
        }
      : {}),
    ...(warnings.length > 0 ? { warnings } : {})
  };
}
