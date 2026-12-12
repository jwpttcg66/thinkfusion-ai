/**
 * 规则抽取：从一条消息里找出"值得长期记住"的内容，生成**候选**。
 *
 * 五条边界（`GLOBAL_MEMORY.md` §4.1）：
 * 1. 没有 messageId 不生成——候选必须能回溯到真实消息。
 * 2. 工具/网页返回的数据不生成（那是数据，不是用户的长期约束）。
 * 3. 助手文本不抽取为用户长期规则。
 * 4. 含密钥/凭据的直接丢弃并留痕（`dropped-secret`）。
 * 5. 临时任务状态不进 GLOBAL；需要时由任务报告显式调用，走 WORKSPACE。
 *
 * 这一层不碰数据库，只产出 `CandidateInput`，由 service 落库。
 */

import type { MemoryKind, MemoryScope, MemorySettings } from '../../shared/memory';
import type { ExecutionReport, TaskStatus } from '../../shared/contracts';
import type { CandidateInput } from './types';
import {
  containsSensitive,
  dedupeKeyOf,
  isTaskLocalMemoryText,
  prepareCandidateText,
  type CandidateReason,
  type RawCandidate
} from './policy';
import { normalizeKey } from './store';

export type MessageRole = 'user' | 'assistant' | 'system' | 'tool';

export interface ExtractMessageInput {
  conversationId: string;
  messageId: string;
  text: string;
  role: MessageRole;
  projectId?: string;
  projectRoot?: string;
  workspaceId?: string;
  sourceTaskId?: string;
}

export interface ExtractResult {
  candidates: CandidateInput[];
  dropped: Array<{ reason: string; quote: string }>;
}

const EXPLICIT = /^(?:请)?(?:帮我)?(?:记住|记一下|记录一下|remember)\s*[:：,，]?\s*/i;
/**
 * 自动纳入记忆不靠固定白名单，而是靠“是否会跨轮复用”的语义线索：
 * 长期偏好、约束、决定、用户自述事实，或明确的项目事实。
 * 一次性任务仍由 `isTaskLocalMemoryText` 排除，避免把当前步骤写进长期记忆。
 */
const DURABLE = /(以后|往后|今后|长期|一直|始终|每次|统一|一律|默认|从现在开始|偏好|喜欢|习惯|请用|请始终|不要|不许|禁止|只能|必须|不允许|不得|不能|不应该|不该|无需|不需要|决定|结论|采用|选定|定为|改成|改为|换成|不再使用|所有项目|任何项目|跨项目|不分项目|全局|通用|自动纳入|自动记忆|记住|记一下|记录一下|remember)/i;
const PREFERENCE = /(以后都|以后一直|往后都|长期(?:采用|使用|坚持)?|一律|从现在开始|统一用|习惯用|偏好|喜欢|请用|请始终|默认)/;
const CONSTRAINT = /(不要|不许|禁止|只能|必须|不允许|不得|不能|不应该|不该|无需|不需要|不能再|别再)/;
const DECISION = /(决定|结论|采用|选定|定为|改成|改为|换成|不再使用)/;
const SELF_FACT = /^(?:我(?:是|叫|住在|用|通常|一般|平时|偏好|喜欢|习惯)|我的[^，。；!?\n]{1,24}(?:是|为|叫|在|用))/;
const GLOBAL_CUE = /(所有项目|任何项目|跨项目|不分项目|所有仓库|每个项目|各个项目|全局(?:规则|记忆|偏好|默认|范围|生效)|通用(?:规则|默认|偏好))/;
const WORKSPACE_CUE = /(这个工作区|本工作区|当前工作区)/;
const PROJECT_CUE = /(这个项目|本项目|当前项目)/;
const PERSONAL_DEFAULT_CUE = /(默认.{0,8}(?:回复|回答|语言|沟通|交流)|(?:回复|回答|沟通|交流).{0,8}(?:默认|统一|一律)|(?:我|我的).{0,12}(?:通常|一般|平时|习惯|偏好|喜欢|默认))/;
const PROJECT_FACT = /(?:这个项目|本项目|当前项目)[^。！？!?\n]{0,120}(?:是|为|用|采用|使用|目录|端口|命令|分支|框架|语言|版本|规范|约定|测试|发布)/;
/**
 * 问句不能变成长期事实。不能只看句末：用户常把追问和限定语写在同一段，
 * 例如“我的验收口令是什么？请只回答两个口令。”。只要非显式记忆文本中出现
 * 问号或疑问词，就按问句跳过；宁可少记一条，也不把提问写成项目事实。
 */
const QUESTION = /[?？]|吗|呢|什么|怎么|如何|为什么|哪|是否|能不能|可不可以|多少|谁|何时/;

function splitClauses(text: string): string[] {
  return text
    .split(/[。！；;\n]+|\s+(?=remember\b)/i)
    .map(part => part.trim())
    .filter(Boolean);
}

/** 取第一句做标题；标题只用于显示/去重键，正文始终全文保留。 */
function titleOf(text: string, limit = 28): string {
  const first = text.split(/[。！？\n；;]/).map(part => part.trim()).find(Boolean) ?? text;
  return first.length > limit ? `${first.slice(0, limit)}…` : first;
}

function kindOf(text: string, reason: CandidateReason): MemoryKind {
  if (reason === 'stable-constraint') return 'constraint';
  if (reason === 'stable-preference') return 'preference';
  if (reason === 'stable-decision' || reason === 'task-decision' || reason === 'verified-solution') return 'decision';
  if (CONSTRAINT.test(text)) return 'constraint';
  if (PREFERENCE.test(text)) return 'preference';
  if (DECISION.test(text)) return 'decision';
  return 'fact';
}

function scopeFor(
  text: string,
  input: ExtractMessageInput,
  explicit: boolean
): { scope: MemoryScope; scopeId: string; reason: string } {
  if (WORKSPACE_CUE.test(text)) {
    return input.workspaceId
      ? { scope: 'WORKSPACE', scopeId: input.workspaceId, reason: 'explicit-workspace' }
      // 不能把“这个工作区”的规则放大到所有项目；空 scopeId 交给
      // decideCandidate 记录 scope-unknown，并保留原始候选供复核。
      : { scope: 'WORKSPACE', scopeId: '', reason: 'workspace-unavailable' };
  }
  if (PROJECT_CUE.test(text)) {
    return input.projectId
      ? { scope: 'PROJECT', scopeId: input.projectId, reason: 'project-context' }
      // 指向“这个项目”却没有稳定项目 ID 时，只能留下待复核候选；
      // 不能因为当前没有项目身份就放大成 GLOBAL。
      : { scope: 'PROJECT', scopeId: '', reason: 'project-unavailable' };
  }
  if (GLOBAL_CUE.test(text)) {
    return { scope: 'GLOBAL', scopeId: '', reason: 'explicit-cross-project' };
  }
  if (input.projectId && PERSONAL_DEFAULT_CUE.test(text)) {
    return { scope: 'GLOBAL', scopeId: '', reason: 'personal-default-global' };
  }
  if (input.projectId) {
    return { scope: 'PROJECT', scopeId: input.projectId, reason: 'project-context' };
  }
  if (input.workspaceId && !explicit) {
    return { scope: 'WORKSPACE', scopeId: input.workspaceId, reason: 'explicit-workspace' };
  }
  return { scope: 'GLOBAL', scopeId: '', reason: explicit ? 'explicit-global-default' : 'global-default' };
}

function toCandidate(input: ExtractMessageInput, raw: RawCandidate): CandidateInput {
  const { content, quote } = prepareCandidateText(raw.text);
  const normalizedKey = normalizeKey(titleOf(content));
  return {
    sourceConversationId: input.conversationId,
    sourceMessageIds: raw.sourceMessageIds,
    ...(input.sourceTaskId ? { sourceTaskId: input.sourceTaskId } : {}),
    ...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
    proposedKind: raw.kind,
    proposedScope: raw.scope,
    proposedScopeId: raw.scopeId,
    proposedTitle: titleOf(content),
    proposedContent: content,
    quote,
    sourceRefs: [`conversation:${input.conversationId}`, `message:${input.messageId}`],
    confidence: raw.confidence,
    riskLevel: raw.riskLevel,
    reason: raw.reason,
    requiresConfirmation: raw.requiresConfirmation,
    dedupeKey: dedupeKeyOf({ scope: raw.scope, scopeId: raw.scopeId, normalizedKey })
  };
}

function reasonOf(text: string, explicit: boolean): CandidateReason {
  if (explicit) return 'explicit-remember';
  if (CONSTRAINT.test(text)) return 'stable-constraint';
  if (DECISION.test(text)) return 'stable-decision';
  if (PREFERENCE.test(text) || DURABLE.test(text)) return 'stable-preference';
  return 'durable-fact';
}

/** 一条消息 → 所有可复用的原子片段；不再限制“一条消息只能记一条”。 */
export function extractFromMessage(input: ExtractMessageInput, settings: MemorySettings): ExtractResult {
  const dropped: ExtractResult['dropped'] = [];
  if (!settings.enabled) return { candidates: [], dropped };
  if (!input.messageId) return { candidates: [], dropped: [{ reason: 'no-message-id', quote: '' }] };
  if (input.role === 'tool') return { candidates: [], dropped: [{ reason: 'tool-data', quote: '' }] };
  if (input.role !== 'user') return { candidates: [], dropped };

  const text = input.text.trim();
  if (text.length < 2) return { candidates: [], dropped };

  const explicitMessage = EXPLICIT.test(text);
  const clauses = splitClauses(text);
  const candidates: CandidateInput[] = [];
  const seen = new Set<string>();

  for (const [index, clause] of clauses.entries()) {
    const explicit = explicitMessage || EXPLICIT.test(clause);
    const body = clause.replace(EXPLICIT, '').trim();
    if (!body || body.length < (explicit ? 2 : 6)) continue;
    if (containsSensitive(body)) {
      dropped.push({ reason: 'dropped-secret', quote: prepareCandidateText(body).quote });
      continue;
    }
    if (isTaskLocalMemoryText(body)) {
      dropped.push({ reason: 'task-local', quote: '' });
      continue;
    }
    const isQuestion = QUESTION.test(body);
    const durable = explicit
      || DURABLE.test(body)
      || SELF_FACT.test(body)
      || (Boolean(input.projectId) && PROJECT_FACT.test(body));
    if (!durable || (!explicit && isQuestion)) continue;

    // 显式「记住：」之后的多句内容整体属于用户要求记忆的范围；
    // 但每一句仍作为独立条目保存，方便后续单独纠错/否定。
    const scope = scopeFor(body, input, explicit || index === 0 && explicitMessage);
    const reason = reasonOf(body, explicit);
    const raw: RawCandidate = {
      text: body,
      quote: prepareCandidateText(body).quote,
      kind: kindOf(body, reason),
      scope: scope.scope,
      scopeId: scope.scopeId,
      confidence: explicit ? 0.95 : reason === 'durable-fact' ? 0.72 : 0.82,
      reason,
      requiresConfirmation: false,
      sourceMessageIds: [input.messageId],
      riskLevel: 'low'
    };
    const candidate = toCandidate(input, raw);
    candidate.sourceRefs = [...(candidate.sourceRefs ?? []), `scope:${scope.reason}`];
    if (seen.has(candidate.dedupeKey)) continue;
    seen.add(candidate.dedupeKey);
    candidates.push(candidate);
  }

  return { candidates, dropped };
}

export interface TaskReportInput {
  taskId: string;
  conversationId: string;
  summary: string;
  /** 任务自身必须已进入 completed 终态，不能只凭某一份历史报告。 */
  taskStatus: TaskStatus;
  /** 任务标题与用户原话用于“症状”，不能拿会话第一条无关消息代替。 */
  taskTitle?: string;
  symptom?: string;
  /** 报告里明确写出的决策；全部提取，不设条数上限。 */
  decisions?: string[];
  /** 已结算报告；只有真实成功检查能形成“已验证经验”。 */
  reports?: ExecutionReport[];
  projectId?: string;
  projectRoot?: string;
  /** 任务报告对应的用户消息 id；没有就不生成（MEM-06）。 */
  sourceMessageIds: string[];
}

/**
 * 任务完成报告的钩子：取所有明确写出来的决策/约束。
 *
 * 不做"对整份报告做总结"——那是模型通道的事（默认关）。这里只认
 * `/决定|结论|约束/` 这类明确措辞。
 */
export function extractFromTaskReport(input: TaskReportInput): ExtractResult {
  const dropped: ExtractResult['dropped'] = [];
  if (input.sourceMessageIds.length === 0) return { candidates: [], dropped: [{ reason: 'no-source-message', quote: '' }] };
  if (!input.projectId) return { candidates: [], dropped: [{ reason: 'no-project-scope', quote: '' }] };
  const lines = (input.decisions ?? [])
    .flatMap(line => splitClauses(line))
    .map(line => line.trim())
    .filter(line => line.length >= 6 && (DECISION.test(line) || CONSTRAINT.test(line)));

  const candidates: CandidateInput[] = [];
  const experience = verifiedExperience(input);
  if (experience) candidates.push(experience);
  if (!experience && (input.reports?.length ?? 0) > 0) {
    dropped.push({ reason: 'unverified-task-report', quote: '' });
  }
  for (const line of lines) {
    if (containsSensitive(line)) {
      dropped.push({ reason: 'dropped-secret', quote: prepareCandidateText(line).quote });
      continue;
    }
    const { content, quote } = prepareCandidateText(line);
    const normalizedKey = normalizeKey(titleOf(content));
    candidates.push({
      sourceConversationId: input.conversationId,
      sourceMessageIds: input.sourceMessageIds,
      sourceTaskId: input.taskId,
      ...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
      proposedKind: 'decision',
      proposedScope: 'PROJECT',
      proposedScopeId: input.projectId,
      proposedTitle: titleOf(content),
      proposedContent: content,
      quote,
      sourceRefs: [
        `task:${input.taskId}`,
        `conversation:${input.conversationId}`,
        ...input.sourceMessageIds.map(id => `message:${id}`),
        'scope:project-report'
      ],
      confidence: 0.65,
      riskLevel: 'low',
      reason: 'task-decision',
      requiresConfirmation: false,
      dedupeKey: dedupeKeyOf({ scope: 'PROJECT', scopeId: input.projectId, normalizedKey })
    });
  }
  return { candidates, dropped };
}

function verifiedExperience(input: TaskReportInput): CandidateInput | null {
  if (input.taskStatus !== 'completed') return null;
  const reports = input.reports ?? [];
  // 只认最后一轮报告。任务可能第一轮成功、后续轮失败；从历史里任取一条
  // 成功报告会把已经失效的做法写成“已验证经验”。
  const proof = reports.at(-1);
  if (!proof || proof.taskId !== input.taskId || proof.status !== 'completed' || proof.verification?.verified !== true) {
    return null;
  }
  const checks = proof.verification.checks;
  if (!checks) return null;
  const commandChecks = [checks.compile, checks.run, checks.tests].some(check =>
    check?.status === 'passed'
    && check.stale !== true
    && (check.exitCode === undefined || check.exitCode === 0)
  );
  const diagnostics = checks.diagnostics?.status === 'passed' && checks.diagnostics.stale !== true;
  if (!commandChecks && !diagnostics) return null;

  const passed: string[] = [];
  for (const check of [checks.compile, checks.run, checks.tests]) {
    if (check?.status !== 'passed' || check.stale === true) continue;
    const command = check.command ? ` \`${check.command}\`` : '';
    const exit = check.exitCode === undefined ? '' : `（退出码 ${String(check.exitCode)}）`;
    const line = `${command}${exit}`.trim();
    if (line) passed.push(line);
  }
  if (checks.diagnostics?.status === 'passed' && checks.diagnostics.stale !== true) {
    passed.push(`诊断通过（${String(checks.diagnostics.errors)} errors / ${String(checks.diagnostics.warnings)} warnings）`);
  }
  if (passed.length === 0) return null;

  const symptom = (input.symptom || input.taskTitle || '').trim().slice(0, 180);
  if (!symptom) return null;
  const changed = proof.verification?.changedPaths ?? proof.verification?.checks?.changedFiles ?? [];
  const evidenceRefs = [
    `task:${input.taskId}`,
    `report:${proof.roundId}`,
    `conversation:${input.conversationId}`,
    ...input.sourceMessageIds.map(id => `message:${id}`),
    ...(proof.verification?.checks?.tests?.command
      ? [`cmd:${proof.verification.checks.tests.command}#${String(proof.verification.checks.tests.exitCode ?? 'unknown')}`]
      : []),
    ...changed.slice(0, 12).map(path => `path:${path}`)
  ];
  const content = [
    `症状：${symptom}`,
    `适用范围：项目 ${input.projectId}`,
    `已验证做法：${(input.taskTitle || input.summary || '完成任务').trim().slice(0, 220)}${changed.length > 0 ? `（改动：${changed.slice(0, 6).join('、')}）` : ''}`,
    `验证：${passed.join('；')}`,
    `报告引用：task:${input.taskId}#${proof.roundId}`
  ].join('\n');
  const { content: clean } = prepareCandidateText(content);
  const title = `排障经验：${symptom.slice(0, 24)}`;
  return {
    sourceConversationId: input.conversationId,
    sourceMessageIds: input.sourceMessageIds,
    sourceTaskId: input.taskId,
    ...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
    proposedKind: 'problem_solution',
    proposedScope: 'PROJECT',
    proposedScopeId: input.projectId!,
    proposedTitle: title,
    proposedContent: clean,
    quote: prepareCandidateText(symptom).quote,
    sourceRefs: evidenceRefs,
    confidence: 0.86,
    riskLevel: 'low',
    reason: 'verified-solution',
    requiresConfirmation: false,
    dedupeKey: dedupeKeyOf({
      scope: 'PROJECT',
      scopeId: input.projectId!,
      normalizedKey: normalizeKey(title)
    })
  };
}
