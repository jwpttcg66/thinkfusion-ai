/**
 * 第5项：统一目标入口的薄封装。
 *
 * 为什么需要这一层：仓库里已经有三处各自 `classifyIntent` / `routeTask`
 * 之后自行判断「这条问题要不要进工程实施」。Rule 本身是对的（见
 * `intent.ts` 与 `workspace.ts:routeTask`），缺的是把「交付还是实施」
 * 这一个决定收敛到一个可测试、可解释的函数里。
 *
 * 硬边界：
 * - 只做映射，不复制分类规则——输入一律走 `routeTask`，本文件不认动词、不认文件后缀。
 * - `deliverable='answer'` 时绝不建 Goal/Task/Execution；P0-01 已有 27/27 真机证据守着这条。
 * - 分析是一等阶段但不是空间：`workspaceMode` 原样透传，不新增枚举。
 * - 这是纯函数，不读盘、不调模型、不碰 IPC。
 */

import { classifyIntent, type IntentKind } from './intent';
import {
  normalizeWorkspaceMode,
  routeTask,
  type EngineeringTaskKind,
  type TaskModeOverride,
  type TaskRouting,
  type WorkspaceMode
} from './workspace';

/** 这句话最终交付什么。answer/plan 不进 Runtime；implementation 才建 Goal/Task/Execution。 */
export type WorkItemDeliverable = 'answer' | 'plan' | 'implementation';

/** 分析阶段的移交建议。只是建议，是否进实施由用户或明确的实施动词决定。 */
export type AnalysisRecommendation = 'answer_only' | 'ready_to_implement' | 'need_clarification';

export interface WorkItemAnalysis {
  needed: boolean;
  /** 证据来源引用（knowledge / memory / code-index / web）；本层只声明字段，不采集。 */
  sources: readonly string[];
  recommendation: AnalysisRecommendation;
  /** 问题分析产出的知识卡片；只读产物，不改变任务状态或验收。 */
  cards?: readonly import('./analysis-card').AnalysisCard[];
}

export interface WorkItem {
  /** 既有五类意图，逐字透传，不新增第七种。 */
  intent: IntentKind;
  workspaceMode: WorkspaceMode;
  deliverable: WorkItemDeliverable;
  /** 工程空间内的分析/实施档；知识空间为 undefined。 */
  engineeringKind?: EngineeringTaskKind;
  analysis?: WorkItemAnalysis;
  /** 为什么这样分流，UI 可解释；直接取 routeTask 的 reason。 */
  reason: string;
  /** 原始路由，供需要更多字段的调用方读取，不另起一套。 */
  routing: TaskRouting;
}

export interface ResolveWorkItemInput {
  text: string;
  workspaceMode: WorkspaceMode | unknown;
  /** 用户本轮明确指定的工程任务档。 */
  override?: TaskModeOverride | undefined;
  hasProject?: boolean;
  attachmentCount?: number;
}

/**
 * 统一入口：一句话 → 一个 WorkItem。
 *
 * 映射规则只有一条线（其余全部复用 routeTask）：
 *   显式计划                 → plan（只产出会话计划，不进 Runtime）
 *   工程空间 + 明确执行       → implementation
 *   工程空间 + 两阶段(先分析再实施) → implementation（分析是阶段，不是另一个出口）
 *   其余（含知识空间五类意图、工程分析、待澄清） → answer
 *
 * 待澄清（clarify）不进实施：它要先问清楚再决定，不能因为「在工程空间」就开写。
 */
export function resolveWorkItem(input: ResolveWorkItemInput): WorkItem {
  const workspaceMode = normalizeWorkspaceMode(input.workspaceMode);
  const routing = routeTask({
    text: input.text,
    workspaceMode,
    ...(input.override ? { override: input.override } : {}),
    ...(input.hasProject === undefined ? {} : { hasProject: input.hasProject }),
    ...(input.attachmentCount === undefined ? {} : { attachmentCount: input.attachmentCount })
  });

  // `clarify` 不是五类意图之一；工程空间的 answer/analysis/execution 也不是
  // 内容意图。这三种情况都退回规则分类的原文意图：统一入口下「研究/比较/
  // 提取」即使被路由成普通直答，也仍要保留分析阶段。
  let intent: IntentKind;
  if (routing.taskKind === 'plan') {
    intent = 'research';
  } else if (
    routing.taskKind === 'engineering_analysis' ||
    routing.taskKind === 'engineering_execution' ||
    routing.taskKind === 'clarify' ||
    routing.taskKind === 'answer'
  ) {
    intent = classifyIntent(input.text).kind;
  } else {
    intent = routing.taskKind;
  }

  const implementation =
    routing.taskKind === 'engineering_execution' ||
    Boolean(routing.stages?.includes('execution'));

  const deliverable: WorkItemDeliverable =
    routing.taskKind === 'plan' ? 'plan' : implementation ? 'implementation' : 'answer';

  // 分析阶段是否介入：工程分析、明确研究/比较/提取都要产出带来源的答案；
  // 待澄清也要给出 need_clarification 建议，让 UI 有可解释的出口。
  const analysisNeeded =
    routing.taskKind === 'engineering_analysis' ||
    routing.taskKind === 'clarify' ||
    intent === 'research' || intent === 'compare' || intent === 'extract';

  const recommendation: AnalysisRecommendation =
    routing.needsClarification || routing.taskKind === 'clarify'
      ? 'need_clarification'
      : implementation
        ? 'ready_to_implement'
        : 'answer_only';

  return {
    intent,
    workspaceMode,
    deliverable,
    ...(routing.engineeringKind && routing.engineeringKind !== 'clarify'
      ? { engineeringKind: routing.engineeringKind }
      : {}),
    ...(analysisNeeded
      ? { analysis: { needed: true, sources: [], recommendation } }
      : {}),
    reason: routing.reason,
    routing
  };
}

/**
 * 第5项第二步：分析产物汇总（回答完成后调用，纯函数）。
 *
 * 为什么不放在 resolveWorkItem 里：那是会话**提交时**的纯函数，此刻回答还没产生，
 * 来源必然是空数组——这正是设计文档「本层只声明字段、不采集」的含义。真正的来源
 * 在收口时才有：回答过的通道、抓回的页面、工程分析读过的文件、Synthesis 里的 claim
 * 引用。本函数把这些既有事实收敛成 WorkItem.analysis 的形状，不新采集、不读盘、
 * 不调模型，只去重与排序。
 *
 * 硬边界：
 * - 无 analysis 声明（普通问答）时返回 undefined，保持最快路径不被追问；
 * - recommendation 只由入口的 routing 决定，分析产物不能把 answer 自行升格成实施；
 * - 来源字符串一律带前缀（channel:/page:/file:），不把裸文案塞进引用位。
 */
export interface AnalysisProductInput {
  /** resolveWorkItem 在提交时留下的分析声明；没有就是普通问答。 */
  analysis?: WorkItemAnalysis;
  /** 真正回答过这条问题的通道 id。 */
  answeredChannels?: readonly string[];
  /** extract 意图真正抓回的页面地址。 */
  pageUrl?: string;
  /** 工程分析真正读到过的文件路径。 */
  evidencePaths?: readonly string[];
  /** Synthesis 中 claim 的来源消息 id。 */
  claimMessageIds?: readonly string[];
  /** 本轮生成/复用的知识卡片。 */
  cards?: readonly import('./analysis-card').AnalysisCard[];
}

export function collectAnalysisProduct(input: AnalysisProductInput): WorkItemAnalysis | undefined {
  if (!input.analysis?.needed) return undefined;
  const sources = new Set<string>();
  for (const channel of input.answeredChannels ?? []) {
    if (channel?.trim()) sources.add(`channel:${channel.trim()}`);
  }
  if (input.pageUrl?.trim()) sources.add(`page:${input.pageUrl.trim()}`);
  for (const path of input.evidencePaths ?? []) {
    if (path?.trim()) sources.add(`file:${path.trim()}`);
  }
  for (const messageId of input.claimMessageIds ?? []) {
    if (messageId?.trim()) sources.add(`message:${messageId.trim()}`);
  }
  return {
    needed: true,
    sources: [...sources].sort(),
    recommendation: input.analysis.recommendation,
    ...(input.cards && input.cards.length > 0 ? { cards: [...input.cards] } : {})
  };
}
