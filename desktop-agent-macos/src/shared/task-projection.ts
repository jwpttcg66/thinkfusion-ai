/**
 * 步骤 6：验证、审核、验收与轮次决策共用同一份任务投影。
 *
 * 以前同一条失败会在验证 reasons、审核 issues、目标契约和修复循环里各解释
 * 一次：文字不同、身份不同，修复队列于是出现多条同源问题。这里用结构化输入
 * （检查结果、验收项、事实）生成稳定 issueId：
 *
 *   issueId = <goalVersion>:<acceptanceItemId|->:<code>:<conditionKey>
 *
 * 同一条件从不同来源再次出现时只追加引用，不新开问题。
 */

export type IssueSource = 'verification' | 'review' | 'acceptance' | 'goal' | 'repair';

export interface IssueRecord {
  source: IssueSource;
  code: string;
  conditionKey: string;
  detail: string;
  goalVersion?: number;
  acceptanceItemId?: string;
  evidenceRefs?: string[];
}

export interface ProjectedIssue {
  issueId: string;
  code: string;
  conditionKey: string;
  goalVersion?: number;
  acceptanceItemId?: string;
  detail: string;
  evidenceRefs: string[];
  /** 同一问题的全部来源引用；第一条是详情，其余只补证。 */
  references: Array<{ source: IssueSource; detail: string }>;
}

export type ProjectionVerdict = 'complete' | 'continue' | 'repair' | 'supplement-evidence' | 'pending' | 'stop';

export interface TaskProjection {
  issues: ProjectedIssue[];
  verdict: ProjectionVerdict;
  reason: string;
}

export function issueIdOf(record: Pick<IssueRecord, 'code' | 'conditionKey' | 'goalVersion' | 'acceptanceItemId'>): string {
  return [
    record.goalVersion === undefined ? 'g?' : `g${String(record.goalVersion)}`,
    record.acceptanceItemId ?? '-',
    record.code,
    record.conditionKey
  ].join(':');
}

/** 合并同源问题：同一 issueId 只保留一条，来源追加为引用。 */
export function mergeIssues(records: readonly IssueRecord[]): ProjectedIssue[] {
  const byId = new Map<string, ProjectedIssue>();
  for (const record of records) {
    const issueId = issueIdOf(record);
    const existing = byId.get(issueId);
    if (existing) {
      if (!existing.references.some(ref => ref.source === record.source && ref.detail === record.detail)) {
        existing.references.push({ source: record.source, detail: record.detail });
      }
      for (const ref of record.evidenceRefs ?? []) {
        if (!existing.evidenceRefs.includes(ref)) existing.evidenceRefs.push(ref);
      }
      continue;
    }
    byId.set(issueId, {
      issueId,
      code: record.code,
      conditionKey: record.conditionKey,
      ...(record.goalVersion !== undefined ? { goalVersion: record.goalVersion } : {}),
      ...(record.acceptanceItemId ? { acceptanceItemId: record.acceptanceItemId } : {}),
      detail: record.detail,
      evidenceRefs: [...(record.evidenceRefs ?? [])],
      references: [{ source: record.source, detail: record.detail }]
    });
  }
  return [...byId.values()];
}

interface CheckLike {
  status?: 'passed' | 'failed' | 'skipped';
  exitCode?: number;
  command?: string;
  detail?: string;
  stale?: boolean;
}

interface VerificationLike {
  verified: boolean;
  plannedKinds?: Array<'compile' | 'run' | 'tests' | 'diagnostics'>;
  reasons?: readonly string[];
  checks?: Partial<Record<'compile' | 'run' | 'tests' | 'diagnostics', CheckLike>> & { changedFiles?: string[] };
  unresolvedChecks?: ReadonlyArray<{ kind: string; key: string; detail?: string; stepId?: string; lastFailedRoundId?: string }>;
}

const CHECK_KINDS = ['compile', 'run', 'tests', 'diagnostics'] as const;
const CHECK_LABELS: Record<(typeof CHECK_KINDS)[number], string> = {
  compile: '编译',
  run: '运行',
  tests: '测试',
  diagnostics: '诊断'
};

/**
 * 从验证结论生成问题记录。只读结构化 checks / plannedKinds / unresolvedChecks，
 * 不再从中文 reason 里二次推断。
 */
export function issuesFromVerification(
  verification: VerificationLike | null | undefined,
  goalVersion?: number
): IssueRecord[] {
  if (!verification) return [];
  const records: IssueRecord[] = [];
  const checks = verification.checks ?? {};
  for (const kind of CHECK_KINDS) {
    const check = checks[kind] as CheckLike | undefined;
    if (!check) continue;
    const key = `${kind}:${check.command ?? 'unknown'}`;
    if (check.status === 'failed' || check.stale === true) {
      records.push({
        source: 'verification',
        code: `${kind}-failed`,
        conditionKey: key,
        detail: check.stale === true
          ? `${CHECK_LABELS[kind]}检查已过期：命令跑在最后一次修改之前`
          : `${CHECK_LABELS[kind]}失败${typeof check.exitCode === 'number' ? `（退出码 ${String(check.exitCode)}）` : ''}${check.detail ? `：${check.detail}` : ''}`,
        ...(goalVersion !== undefined ? { goalVersion } : {})
      });
    }
  }
  // 计划/用户明确要求、但本轮没有有效结果的检查：这是补证，不是失败。
  for (const kind of verification.plannedKinds ?? []) {
    const check = checks[kind] as CheckLike | undefined;
    if (check && check.status !== 'skipped') continue;
    if (records.some(record => record.code === `${kind}-failed`)) continue;
    records.push({
      source: 'verification',
      code: `${kind}-missing`,
      conditionKey: `missing:${kind}`,
      detail: `${CHECK_LABELS[kind]}是本轮要求的检查，但没有有效执行结果：需要补证`,
      ...(goalVersion !== undefined ? { goalVersion } : {})
    });
  }
  for (const check of verification.unresolvedChecks ?? []) {
    records.push({
      source: 'verification',
      code: `unresolved-${check.kind}`,
      conditionKey: `unresolved:${check.key}`,
      detail: check.detail ?? `${check.kind} 仍未通过（来源 ${check.lastFailedRoundId ?? '历史轮次'}）`,
      ...(goalVersion !== undefined ? { goalVersion } : {}),
      ...(check.stepId ? { evidenceRefs: [check.stepId] } : {})
    });
  }
  if (!verification.verified && records.length === 0) {
    records.push({
      source: 'verification',
      code: 'verification-unexplained',
      conditionKey: 'verification',
      detail: (verification.reasons ?? []).join('；') || '本轮未通过验证，但没有给出可核对的原因',
      ...(goalVersion !== undefined ? { goalVersion } : {})
    });
  }
  return records;
}

interface AcceptanceLike {
  kind: 'pending' | 'accepted' | 'needs-evidence' | 'needs-fix';
  reason?: string;
  detail?: string;
  items: ReadonlyArray<{ itemId: string; status: 'satisfied' | 'unmet' | 'insufficient-evidence'; reason: string; gaps: string[] }>;
}

/** 从模型逐项验收生成问题记录：未满足进修复，证据不足进补证。 */
export function issuesFromAcceptance(outcome: AcceptanceLike | null | undefined, goalVersion?: number): IssueRecord[] {
  if (!outcome) return [];
  const records: IssueRecord[] = [];
  if (outcome.kind === 'pending') {
    records.push({
      source: 'acceptance',
      code: 'acceptance-pending',
      conditionKey: 'acceptance',
      detail: `验收待确认：${outcome.detail ?? outcome.reason ?? '模型不可用或输出无效'}`,
      ...(goalVersion !== undefined ? { goalVersion } : {})
    });
    return records;
  }
  for (const item of outcome.items) {
    if (item.status === 'satisfied') continue;
    records.push({
      source: 'acceptance',
      code: item.status === 'unmet' ? 'acceptance-unmet' : 'acceptance-evidence',
      conditionKey: `item:${item.itemId}`,
      acceptanceItemId: item.itemId,
      detail: [item.reason, ...(item.gaps.length > 0 ? [`待补：${item.gaps.join('；')}`] : [])].filter(Boolean).join('；'),
      ...(goalVersion !== undefined ? { goalVersion } : {})
    });
  }
  return records;
}

export interface ProjectionInput {
  goalVersion?: number;
  verification?: VerificationLike | null;
  acceptance?: AcceptanceLike | null;
  /** 审核层已结构化的记录；文本 issues 只用于展示。 */
  reviewRecords?: readonly IssueRecord[];
  goalFit?: 'MET' | 'WITH_RISKS' | 'PARTIAL' | 'GAP' | 'UNKNOWN' | null;
  deliveryUnconfirmed?: boolean;
  stageComplete?: boolean;
  budgetExhausted?: boolean;
  cancelled?: boolean;
}

/**
 * 下一动作的唯一映射：
 * - 真实失败（退出码非零/检查失败/验收未满足）→ repair；
 * - 证据不足或要求的检查没跑 → supplement-evidence；
 * - 阶段通过或仍有后续项 → continue；
 * - 全部目标满足 → complete；
 * - 预算耗尽 / 取消 / 待确认 → stop / pending。
 */
export function projectTask(input: ProjectionInput): TaskProjection {
  const records: IssueRecord[] = [
    ...issuesFromVerification(input.verification, input.goalVersion),
    ...issuesFromAcceptance(input.acceptance, input.goalVersion),
    ...(input.reviewRecords ?? [])
  ];
  const issues = mergeIssues(records);
  if (input.cancelled) return { issues, verdict: 'stop', reason: '任务已取消' };
  if (input.budgetExhausted) return { issues, verdict: 'stop', reason: '预算已耗尽' };
  if (issues.some(issue => issue.code.endsWith('-failed') || issue.code === 'acceptance-unmet' || issue.code.startsWith('unresolved-'))) {
    return { issues, verdict: 'repair', reason: '存在真实失败，先修复再进下一轮' };
  }
  if (issues.some(issue => issue.code === 'acceptance-pending')) {
    return { issues, verdict: 'pending', reason: '验收待确认，不猜结论' };
  }
  if (issues.some(issue => issue.code.endsWith('-missing') || issue.code === 'acceptance-evidence')) {
    return { issues, verdict: 'supplement-evidence', reason: '缺少要求的证据，先补对应验证' };
  }
  if (input.stageComplete) return { issues, verdict: 'continue', reason: '本轮阶段完成，继续下一轮' };
  if (input.goalFit === 'MET' && input.acceptance?.kind === 'accepted' && !input.deliveryUnconfirmed) {
    return { issues, verdict: 'complete', reason: '全部验收项已满足' };
  }
  if (input.deliveryUnconfirmed || input.goalFit === 'PARTIAL' || input.goalFit === 'GAP') {
    return { issues, verdict: 'continue', reason: '目标仍有未完成项，继续推进' };
  }
  return { issues, verdict: 'pending', reason: '没有足够证据收口，也没有可执行的下一步' };
}

/**
 * 两轮投影之间的进展：按 issueId 聚合。
 *
 * 只有「上一轮有、这一轮没有」的问题才算解决；同一失败换个说法、只改日志、
 * 或重复补证都不会产生新 ID，因此不会被当成进展。
 */
export function issueProgress(
  previous: readonly ProjectedIssue[],
  current: readonly ProjectedIssue[]
): { resolved: string[]; remaining: string[]; advanced: boolean } {
  const currentIds = new Set(current.map(issue => issue.issueId));
  const previousIds = new Set(previous.map(issue => issue.issueId));
  const resolved = [...previousIds].filter(id => !currentIds.has(id));
  const remaining = [...currentIds];
  return {
    resolved,
    remaining,
    advanced: resolved.length > 0 || (previous.length > 0 && current.length < previous.length)
  };
}
