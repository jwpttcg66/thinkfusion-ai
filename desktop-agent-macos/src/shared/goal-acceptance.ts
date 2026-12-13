/**
 * 步骤 5：同一模型逐项验收。
 *
 * 职责划分（与计划书一致）：
 * 1. 应用为原始目标分配稳定验收项 ID 与目标版本，绑定用户点名的检查、产物与约束；
 * 2. 模型对每一项给出 satisfied / unmet / insufficient-evidence、业务理由与证据引用；
 * 3. 应用校验证据 ID、任务归属、目标版本、权限与显式失败；模型称通过但事实冲突时
 *    拒绝收口。输出无效或模型不可用时记录「验收待确认」，不猜结论。
 *
 * 本模块是纯函数：不调用模型、不执行工具、不改报告。模型调用在运行时接线，
 * 这里只定义输入载荷、输出校验与最终投影，保证同一条结论被验收、审核与界面共用。
 */

import type { ExecutionFact } from './execution-fact';
import type { GoalContract, GoalCriterion, GoalEvidenceLink } from './goal-contract';
import { factVerifiability } from './execution-fact';

export type AcceptanceItemStatus = 'satisfied' | 'unmet' | 'insufficient-evidence';

export interface AcceptanceItem {
  /** 稳定 ID：跨轮不变，界面与修复队列都按它聚合。 */
  itemId: string;
  goalId: string;
  goalVersion: number;
  requirement: string;
  source: 'user' | 'plan' | 'model-suggested';
  /** 扩大目标范围的建议必须经用户确认后才能成为正式验收项。 */
  userConfirmed: boolean;
  priority: GoalCriterion['priority'];
  /** 这条验收项要求的检查类别（来自用户原话 / 计划 / 标准）。 */
  evidenceKinds?: Array<'compile' | 'run' | 'tests' | 'diagnostics'>;
  artifactPaths?: string[];
}

/** 提供给模型的证据引用：只列真实存在的 ID。 */
export interface AcceptanceEvidenceRef {
  evidenceId: string;
  kind: 'fact' | 'file' | 'checkpoint' | 'report';
  goalVersion: number;
  taskId?: string;
  roundId?: string;
  /** 简短事实摘要，正文不在这里重复。 */
  summary: string;
}

export interface AcceptanceRequestPayload {
  goalId: string;
  goalVersion: number;
  originalRequest: string;
  items: Array<Pick<AcceptanceItem, 'itemId' | 'requirement' | 'priority' | 'evidenceKinds' | 'artifactPaths'>>;
  evidence: AcceptanceEvidenceRef[];
  /** 当前已知的显式失败（退出码非零、检查失败），模型必须解释而不能忽略。 */
  explicitFailures: Array<{ evidenceId: string; reason: string }>;
  /** 检查范围：全量 / 定向 / 未知，模型不能把定向当成全量。 */
  checkScopes: Array<{ evidenceId: string; kind: 'full' | 'targeted' | 'unknown' }>;
}

/** 模型返回的业务字段（不是执行控制协议：没有授权、终态或批量指令）。 */
export interface ModelAcceptanceItem {
  itemId: string;
  status: AcceptanceItemStatus;
  reason: string;
  evidenceRefs: string[];
  /** 证据不足时具体要补什么检查。 */
  gaps?: string[];
}

export interface ModelAcceptanceOutput {
  items: ModelAcceptanceItem[];
  /** 模型建议新增的验证或拆分；默认未确认，不能扩大目标范围。 */
  suggestions?: Array<{ requirement: string; reason?: string }>;
}

export type AcceptanceIssueCode =
  | 'unknown-item'
  | 'duplicate-item'
  | 'missing-item'
  | 'empty-reason'
  | 'evidence-not-found'
  | 'foreign-evidence'
  | 'stale-evidence'
  | 'claim-conflicts-with-facts'
  | 'unsupported-claim';

export interface AcceptanceIssue {
  itemId?: string;
  code: AcceptanceIssueCode;
  detail: string;
}

export interface ValidatedAcceptanceItem {
  itemId: string;
  status: AcceptanceItemStatus;
  /** 模型原始判断；与应用校验后的 status 分开保留，差异可回查。 */
  modelStatus: AcceptanceItemStatus;
  reason: string;
  evidenceRefs: string[];
  gaps: string[];
  /** 应用侧校验出的问题；非空时 status 被降级，不得收口。 */
  issues: AcceptanceIssue[];
}

export type AcceptanceOutcome =
  | { kind: 'accepted'; items: ValidatedAcceptanceItem[] }
  | { kind: 'needs-evidence'; items: ValidatedAcceptanceItem[] }
  | { kind: 'needs-fix'; items: ValidatedAcceptanceItem[] }
  | { kind: 'pending'; items: ValidatedAcceptanceItem[]; reason: 'invalid-output' | 'model-unavailable' | 'no-items'; detail?: string };

export interface AcceptanceContext {
  goalId: string;
  goalVersion: number;
  taskId?: string;
  items: readonly AcceptanceItem[];
  evidence: readonly AcceptanceEvidenceRef[];
  /** 应用事实：用于核对模型结论与真实退出状态。 */
  facts?: readonly ExecutionFact[];
  /** 汇报过的显式失败（可选，与 facts 二选一或叠加）。 */
  explicitFailures?: ReadonlyArray<{ evidenceId?: string; reason: string }>;
}

/** 从目标契约生成稳定验收项。用户点名的检查/产物由标准本身携带。 */
export function acceptanceItemsFromContract(
  contract: GoalContract,
  options: { userPrompt?: string; artifactPaths?: readonly string[] } = {}
): AcceptanceItem[] {
  return contract.criteria.map(criterion => ({
    itemId: `ac-${criterion.criterionId}`,
    goalId: contract.goalId,
    goalVersion: contract.goalVersion,
    requirement: criterion.description,
    source: criterion.source === 'USER_EXPLICIT' || criterion.source === 'USER_CONFIRMED' ? 'user' : 'plan',
    userConfirmed: true,
    priority: criterion.priority,
    ...(criterion.acceptedEvidenceTypes ? {} : {}),
    ...(options.artifactPaths && options.artifactPaths.length > 0 ? { artifactPaths: [...options.artifactPaths] } : {})
  }));
}

/** 模型建议的验收项：默认未确认，必须由用户确认后才能加入正式范围。 */
export function suggestedAcceptanceItems(
  suggestions: ModelAcceptanceOutput['suggestions'],
  context: Pick<AcceptanceItem, 'goalId' | 'goalVersion'>
): AcceptanceItem[] {
  return (suggestions ?? []).map((suggestion, index) => ({
    itemId: `suggested-${String(index + 1)}`,
    goalId: context.goalId,
    goalVersion: context.goalVersion,
    requirement: suggestion.requirement,
    source: 'model-suggested' as const,
    userConfirmed: false,
    priority: 'SHOULD' as const
  }));
}

/** 只保留用户已确认的建议项，防止模型自行扩大目标。 */
export function confirmedItems(items: readonly AcceptanceItem[], confirmedIds: readonly string[]): AcceptanceItem[] {
  const confirmed = new Set(confirmedIds);
  return items
    .filter(item => item.source !== 'model-suggested' || confirmed.has(item.itemId))
    .map(item => (item.source === 'model-suggested' ? { ...item, userConfirmed: true } : item));
}

function factFailure(fact: ExecutionFact): string | null {
  if (fact.outcome === 'executed' && typeof fact.exitCode === 'number' && fact.exitCode !== 0) {
    return `${fact.tool} 退出码 ${String(fact.exitCode)}`;
  }
  if (fact.outcome === 'timed-out') return `${fact.tool} 超时`;
  if (fact.outcome === 'cancelled') return `${fact.tool} 已取消`;
  if (fact.outcome === 'rejected') return `${fact.tool} 被拒绝`;
  return null;
}

/**
 * 校验模型验收输出。任何一条不合法都会让对应项降级为 insufficient-evidence，
 * 整体进入 pending（invalid-output），而不是悄悄采纳。
 */
export function validateModelAcceptance(
  output: ModelAcceptanceOutput | null | undefined,
  context: AcceptanceContext
): AcceptanceOutcome {
  const itemById = new Map(context.items.map(item => [item.itemId, item]));
  const evidenceById = new Map(context.evidence.map(ref => [ref.evidenceId, ref]));
  const factsById = new Map((context.facts ?? []).map(fact => [fact.factId, fact]));
  if (!output || !Array.isArray(output.items) || output.items.length === 0) {
    return { kind: 'pending', items: [], reason: 'invalid-output', detail: '模型没有返回逐项验收结果' };
  }

  const seen = new Set<string>();
  const validated: ValidatedAcceptanceItem[] = [];
  let invalid = false;

  for (const modelItem of output.items) {
    const issues: AcceptanceIssue[] = [];
    const item = itemById.get(modelItem.itemId);
    if (!item) {
      issues.push({ itemId: modelItem.itemId, code: 'unknown-item', detail: '验收项 ID 不在当前目标版本里' });
      invalid = true;
      continue;
    }
    if (seen.has(modelItem.itemId)) {
      const duplicateIssue: AcceptanceIssue = { itemId: modelItem.itemId, code: 'duplicate-item', detail: '同一个验收项出现了多次' };
      const existing = validated.find(entry => entry.itemId === modelItem.itemId);
      if (existing) existing.issues.push(duplicateIssue);
      else {
        validated.push({
          itemId: modelItem.itemId,
          status: 'insufficient-evidence',
          modelStatus: modelItem.status,
          reason: modelItem.reason ?? '',
          evidenceRefs: [],
          gaps: [],
          issues: [duplicateIssue]
        });
      }
      invalid = true;
      continue;
    }
    seen.add(modelItem.itemId);
    if (!modelItem.reason?.trim()) {
      issues.push({ itemId: item.itemId, code: 'empty-reason', detail: '没有给出业务理由' });
      invalid = true;
    }
    const evidenceRefs: string[] = [];
    for (const refId of modelItem.evidenceRefs ?? []) {
      const ref = evidenceById.get(refId);
      if (!ref) {
        issues.push({ itemId: item.itemId, code: 'evidence-not-found', detail: `引用了不存在的证据 ${refId}` });
        invalid = true;
        continue;
      }
      if (ref.goalVersion !== context.goalVersion || ref.goalVersion !== item.goalVersion) {
        issues.push({ itemId: item.itemId, code: 'stale-evidence', detail: `证据 ${refId} 来自旧目标版本 ${String(ref.goalVersion)}` });
        invalid = true;
        continue;
      }
      if (context.taskId && ref.taskId && ref.taskId !== context.taskId) {
        issues.push({ itemId: item.itemId, code: 'foreign-evidence', detail: `证据 ${refId} 属于其它任务 ${ref.taskId}` });
        invalid = true;
        continue;
      }
      evidenceRefs.push(refId);
    }

    // 模型称满足，但应用事实里同一条证据是失败 / 超时 / 取消 / 未执行：
    // 拒绝收口，并指出哪条证据无法支持结论。
    if (modelItem.status === 'satisfied') {
      for (const refId of evidenceRefs) {
        const fact = factsById.get(refId);
        const failure = fact ? factFailure(fact) : null;
        if (failure) {
          issues.push({ itemId: item.itemId, code: 'claim-conflicts-with-facts', detail: `模型称已满足，但 ${refId} 是失败事实：${failure}` });
        }
        if (fact && factVerifiability(fact) === 'pending') {
          issues.push({ itemId: item.itemId, code: 'claim-conflicts-with-facts', detail: `模型称已满足，但 ${refId} 没有退出码（结果未回）` });
        }
      }
      const hasFailure = (context.explicitFailures ?? []).some(failure =>
        !failure.evidenceId || evidenceRefs.includes(failure.evidenceId)
      );
      if (hasFailure && evidenceRefs.length === 0) {
        issues.push({ itemId: item.itemId, code: 'claim-conflicts-with-facts', detail: '存在显式失败，但结论没有引用任何证据' });
      }
    }

    const conflicts = issues.some(issue =>
      issue.code === 'claim-conflicts-with-facts' || issue.code === 'evidence-not-found' || issue.code === 'stale-evidence'
    );
    const status: AcceptanceItemStatus = conflicts
      ? 'insufficient-evidence'
      : modelItem.status;
    validated.push({
      itemId: item.itemId,
      status,
      modelStatus: modelItem.status,
      reason: modelItem.reason ?? '',
      evidenceRefs,
      gaps: modelItem.gaps ?? [],
      issues
    });
  }

  for (const item of context.items) {
    if (!seen.has(item.itemId)) {
      invalid = true;
      validated.push({
        itemId: item.itemId,
        status: 'insufficient-evidence',
        modelStatus: 'insufficient-evidence',
        reason: '模型没有回答这一项',
        evidenceRefs: [],
        gaps: [],
        issues: [{ itemId: item.itemId, code: 'missing-item', detail: '模型没有回答这一项' }]
      });
    }
  }

  if (invalid) return { kind: 'pending', items: validated, reason: 'invalid-output', detail: '验收输出没有通过应用校验' };
  if (validated.some(item => item.status === 'unmet')) return { kind: 'needs-fix', items: validated };
  if (validated.some(item => item.status === 'insufficient-evidence')) return { kind: 'needs-evidence', items: validated };
  return { kind: 'accepted', items: validated };
}

/** 证据引用汇总：供界面展示与回溯，不丢原始问题。 */
export function acceptanceTrace(outcome: AcceptanceOutcome): {
  verdict: 'passed' | 'needs_evidence' | 'failed' | 'pending';
  items: Array<{ itemId: string; status: AcceptanceItemStatus; modelStatus?: AcceptanceItemStatus; evidenceRefs: string[]; issues: AcceptanceIssue[]; gaps: string[] }>;
  detail?: string;
} {
  if (outcome.kind === 'pending') {
    return {
      verdict: 'pending',
      items: outcome.items.map(item => ({ itemId: item.itemId, status: item.status, modelStatus: item.modelStatus, evidenceRefs: item.evidenceRefs, issues: item.issues, gaps: item.gaps })),
      ...(outcome.detail ? { detail: outcome.detail } : {})
    };
  }
  return {
    verdict: outcome.kind === 'accepted' ? 'passed' : outcome.kind === 'needs-fix' ? 'failed' : 'needs_evidence',
    items: outcome.items.map(item => ({ itemId: item.itemId, status: item.status, modelStatus: item.modelStatus, evidenceRefs: item.evidenceRefs, issues: item.issues, gaps: item.gaps }))
  };
}

/** 从目标证据链接与执行事实构造模型可引用的证据清单（只列真实存在、当前版本的）。 */
export function acceptanceEvidence(
  links: readonly GoalEvidenceLink[],
  facts: readonly ExecutionFact[],
  goalVersion: number,
  taskId?: string
): AcceptanceEvidenceRef[] {
  const refs: AcceptanceEvidenceRef[] = [];
  for (const link of links) {
    if (link.goalVersion !== goalVersion) continue;
    if (taskId && link.workTaskId && link.workTaskId !== taskId) continue;
    refs.push({
      evidenceId: link.evidenceId,
      kind: link.evidenceType === 'FILE_READBACK'
        ? 'file'
        : link.evidenceType === 'TEST_RESULT' || link.evidenceType === 'BUILD_RESULT' || link.evidenceType === 'RUNTIME_RESULT' || link.evidenceType === 'TOOL_RESULT'
          ? 'fact'
          : 'report',
      goalVersion: link.goalVersion,
      ...(link.workTaskId ? { taskId: link.workTaskId } : {}),
      ...(link.roundId ? { roundId: link.roundId } : {}),
      summary: link.source
    });
  }
  for (const fact of facts) {
    if (factVerifiability(fact) === 'inconclusive') continue;
    refs.push({
      evidenceId: fact.factId,
      kind: 'fact',
      goalVersion,
      ...(fact.taskId ? { taskId: fact.taskId } : {}),
      ...(fact.roundId ? { roundId: fact.roundId } : {}),
      summary: `${fact.tool} ${fact.outcome}${typeof fact.exitCode === 'number' ? ` exit=${String(fact.exitCode)}` : ''}`
    });
  }
  const seen = new Set<string>();
  return refs.filter(ref => (seen.has(ref.evidenceId) ? false : (seen.add(ref.evidenceId), true)));
}
