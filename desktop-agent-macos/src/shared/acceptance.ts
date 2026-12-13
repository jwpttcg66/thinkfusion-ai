/**
 * FV-01：执行结束与验收通过分开说。
 *
 * 这里只做一件事：把报告里已有的执行/验证事实，连同目标符合度和评审，
 * 归并成一份可回查的验收结论。它不执行命令、不改报告，也不替用户接受缺口。
 *
 * 两条底线：
 * 1. `task.status === 'completed'` 不能反推「验收通过」；没有验收结论的老记录
 *    一律是 `unknown`，界面必须写「历史任务，验收状态未知」。
 * 2. 风险接受只能由用户针对**当前这一版证据**明确登记；新报告出现后旧登记失效，
 *    不能拿上一次的「接受未验证」覆盖新风险。
 */

import type { ExecutionReport, StepResult } from './contracts';
import type { GoalContractFit } from './goal-contract';
import { mergedChecksAcrossReports } from './repair-loop';
import { verificationIsComplete } from './task-view';
import { checkFailureBusinessReason } from './check-failures';
import type { AcceptanceIssue, AcceptanceOutcome } from './goal-acceptance';

export type AcceptanceVerdict =
  /** 必要条件都有当前有效证据。 */
  | 'passed'
  /** 存在明确失败的检查/评审/执行。 */
  | 'failed'
  /** 还有未验证的缺口，但用户没有接受。 */
  | 'needs_evidence'
  /** 用户针对当前缺口明确接受风险后收尾；失败/未验证事实仍保留。 */
  | 'risk_accepted'
  | 'cancelled'
  /** 老任务没有验收数据；completed 不等于通过。 */
  | 'unknown';

export const ACCEPTANCE_VERDICT_TEXT: Record<AcceptanceVerdict, string> = {
  passed: '验收通过',
  failed: '验收未通过',
  needs_evidence: '待补证/待确认',
  risk_accepted: '已接受风险',
  cancelled: '已取消',
  unknown: '历史任务，验收状态未知'
};

export type AcceptanceConditionStatus = 'passed' | 'failed' | 'unverified' | 'stale' | 'not_applicable';

export interface AcceptanceCondition {
  /** 稳定标识，供风险接受记录逐条绑定。 */
  id: string;
  label: string;
  status: AcceptanceConditionStatus;
  detail?: string;
  /** 真实事件/报告的引用；没有证据就不写。 */
  evidenceRefs: string[];
}

export interface AcceptanceUnmet {
  id: string;
  label: string;
  status: 'failed' | 'unverified' | 'stale';
  /** 为什么未满足；从同一份 AcceptanceCondition 复制，供界面和下一动作直接读取。 */
  detail?: string;
  evidenceRefs?: string[];
}

/**
 * 用户对当前缺口的风险接受。
 *
 * `evidenceVersion` 必须与最新报告一致；`conditionIds` 必须覆盖当前全部缺口，
 * 任何一项变化都让旧接受失效。
 */
export interface AcceptanceRiskAcceptance {
  acceptedAt: number;
  acceptedBy: 'user';
  conditionIds: string[];
  evidenceVersion: string;
  note?: string;
}

export interface AcceptanceConclusion {
  verdict: AcceptanceVerdict;
  conditions: AcceptanceCondition[];
  unmet: AcceptanceUnmet[];
  stopReason?: string;
  riskAcceptance?: AcceptanceRiskAcceptance;
  evidenceVersion: string;
  /** 本结论绑定的目标版本与报告；老记录缺字段时保持未知。 */
  goalVersion?: number;
  reportRoundId?: string;
  evaluatedAt: number;
  /** `legacy` 表示没有当前验收数据，按未知展示，不从 completed 反推通过。 */
  source: 'current' | 'legacy';
}

export interface AcceptanceInput {
  /** 任务当前状态；`running` 只用于中途投影。 */
  status?: string;
  /** 按发生顺序排列的执行报告；最后一份是当前证据。 */
  reports?: readonly ExecutionReport[];
  goalFit?: GoalContractFit | null;
  review?: {
    needsFix: boolean;
    blockingIssues?: number;
    unresolved?: number;
  } | null;
  deliveryUnconfirmed?: boolean;
  riskAcceptance?: AcceptanceRiskAcceptance | null;
  stopReason?: string;
  now?: number;
  /** 显式覆盖证据版本（恢复/重判定场景）；缺省取最新报告。 */
  evidenceVersion?: string;
  /** 判定时读取的目标版本；进入证据版本，目标改版后旧风险接受自动失效。 */
  goalVersion?: number;
  /**
   * 同一模型的逐项验收结果（步骤 5）。应用已校验证据归属、版本与显式失败；
   * 这里只把它并进同一份验收投影，不重新解释模型正文。
   */
  modelAcceptance?: AcceptanceOutcome | null;
  /** 验收项 ID → 可读标签（来自目标标准）；缺失时用 ID。 */
  modelAcceptanceLabels?: Record<string, string>;
}

/** 当前证据版本：最后一份报告的轮次与生成时间。 */
export function acceptanceEvidenceVersion(
  report: ExecutionReport | null | undefined,
  goalVersion?: number
): string {
  const reportVersion = report ? `${report.roundId}:${String(report.createdAt)}` : 'none';
  return goalVersion === undefined ? reportVersion : `g${String(goalVersion)}:${reportVersion}`;
}

function reportRef(report: ExecutionReport): string {
  return `report:${report.roundId}`;
}

function writeSteps(report: ExecutionReport): StepResult[] {
  return report.results.filter(step =>
    step.status === 'completed' && (
      step.tool === 'fs.writeFile' ||
      step.tool === 'fs.edit' ||
      step.tool === 'fs.applyPatch' ||
      step.tool === 'fs.copy' ||
      step.tool === 'fs.move' ||
      step.tool === 'shell.run'
    )
  );
}

function checkCondition(
  id: string,
  label: string,
  check: { status?: 'passed' | 'failed' | 'skipped'; stale?: boolean; detail?: string },
  evidenceRefs: string[]
): AcceptanceCondition {
  if (check.stale) {
    return {
      id,
      label,
      status: 'stale',
      detail: check.detail ?? '证据发生在最后一次相关修改之前，已过期',
      evidenceRefs
    };
  }
  if (check.status === 'passed') {
    return { id, label, status: 'passed', evidenceRefs };
  }
  if (check.status === 'failed') {
    return { id, label, status: 'failed', detail: '检查真实退出/诊断为失败', evidenceRefs };
  }
  // 没执行就是没发生：单项不判缺口，缺不缺由本轮的完成口径（verification）
  // 统一判定——计划没要求的诊断不该被当成失败，代码改动后要求过的检查也不会被放过。
  return {
    id,
    label,
    status: 'not_applicable',
    detail: '本轮未执行这一项',
    evidenceRefs
  };
}

function conditionsFor(input: AcceptanceInput): AcceptanceCondition[] {
  const reports = input.reports ?? [];
  const report = reports.length > 0 ? reports[reports.length - 1] : null;
  const conditions: AcceptanceCondition[] = [];
  if (!report) {
    // 老任务（已完成/已取消）没有报告＝验收数据未知；但用户明确登记过风险接受时，
    // 这是对「没有证据」这一缺口的当次确认，要按缺口记录，不能吞成 unknown。
    const legacy = (input.status === 'completed' || input.status === 'cancelled') && !input.riskAcceptance;
    if (legacy) return conditions;
    return [{
      id: 'report',
      label: '执行报告',
      status: 'unverified',
      detail: '没有执行报告，不能当作通过',
      evidenceRefs: []
    }];
  }

  const refs = [reportRef(report)];

  conditions.push({
    id: 'execution',
    label: '执行',
    status: report.status === 'completed'
      ? 'passed'
      : report.status === 'cancelled' ? 'failed' : 'unverified',
    ...(report.status === 'completed'
      ? {}
      : { detail: `报告状态：${report.status}` }),
    evidenceRefs: refs
  });

  if (report.verification) {
    const verification = report.verification;
    const merged = mergedChecksAcrossReports(reports, {
      requiredKinds: report.verification.plannedKinds
    });
    const failedLabels = ([
      ['compile', '编译'],
      ['run', '运行'],
      ['tests', '测试'],
      ['diagnostics', '诊断']
    ] as const)
      .filter(([kind]) => merged[kind].status === 'failed' || merged[kind].stale === true)
      .map(([, label]) => label);
    const mergedFailed = failedLabels.length > 0;
    const passed = verificationIsComplete(verification) && !mergedFailed;
    conditions.push({
      id: 'verification',
      label: '本轮验证结论',
      status: passed ? 'passed' : 'unverified',
      ...(passed
        ? {}
        : {
            detail: mergedFailed
              // 最后一轮可能什么都没跑；只说这一轮的理由会把前面真实的失败读成「无需验证」。
              ? `前面轮次执行过的${failedLabels.join('、')}未通过，最后一轮没有重新验证：不能当作通过`
              : verification.reasons.length > 0
                ? verification.reasons.join('；')
                : '报告没有给出可核对的通过结论'
          }),
      evidenceRefs: refs
    });

    // 任务级未通过检查：同一条件没被复验成功前，不能被后续空轮或无关检查冲掉。
    if (verification.unresolvedChecks && verification.unresolvedChecks.length > 0) {
      conditions.push({
        id: 'unresolved-checks',
        label: '未复验的失败检查',
        status: 'failed',
        detail: verification.unresolvedChecks.map(checkFailureBusinessReason).join('；'),
        evidenceRefs: refs
      });
    }

    // 老报告没有 checks 时不凭空造出「未执行」的检查项，保持原行为。
    if (verification.checks) {
      const checks = mergedChecksAcrossReports(reports, {
        requiredKinds: report.verification.plannedKinds
      });
      conditions.push(
        checkCondition('check:compile', '编译', checks.compile, refs),
        checkCondition('check:run', '运行', checks.run ?? { status: 'skipped' }, refs),
        checkCondition('check:tests', '测试', checks.tests, refs),
        checkCondition('check:diagnostics', '诊断', checks.diagnostics, refs)
      );
    }
  } else {
    conditions.push({
      id: 'verification',
      label: '本轮验证结论',
      status: 'unverified',
      detail: '报告没有验证记录，不能当作通过',
      evidenceRefs: refs
    });
  }

  if (input.goalFit) {
    const status: AcceptanceConditionStatus =
      input.goalFit === 'MET'
        ? 'passed'
        : input.goalFit === 'GAP' ? 'failed' : 'unverified';
    conditions.push({
      id: 'goal',
      label: '目标标准',
      status,
      ...(status === 'passed'
        ? {}
        : { detail: `目标符合度：${input.goalFit}` }),
      evidenceRefs: refs
    });
  }

  if (input.review) {
    const failing = input.review.needsFix ||
      (input.review.blockingIssues ?? 0) > 0 ||
      (input.review.unresolved ?? 0) > 0;
    conditions.push({
      id: 'review',
      label: '评审结论',
      status: failing ? 'failed' : 'passed',
      ...(failing ? { detail: '仍有待修或未解决的评审问题' } : {}),
      evidenceRefs: refs
    });
  } else {
    conditions.push({
      id: 'review',
      label: '评审结论',
      status: 'not_applicable',
      detail: '本轮没有模型评审；这不是「评审通过」',
      evidenceRefs: []
    });
  }

  if (input.deliveryUnconfirmed) {
    conditions.push({
      id: 'delivery',
      label: '交付证据',
      status: 'failed',
      detail: '报告声明完成，但计划中的检查没有落到可核对的验证结论',
      evidenceRefs: refs
    });
  } else if (reports.some(item => writeSteps(item).length > 0)) {
    conditions.push({
      id: 'delivery',
      label: '交付证据',
      status: 'passed',
      evidenceRefs: refs
    });
  }

  if (input.modelAcceptance) {
    const labels = input.modelAcceptanceLabels ?? {};
    if (input.modelAcceptance.kind === 'pending') {
      conditions.push({
        id: 'model-acceptance',
        label: '模型逐项验收',
        status: 'unverified',
        detail: `验收待确认：${input.modelAcceptance.detail ?? input.modelAcceptance.reason}`,
        evidenceRefs: []
      });
    } else {
      for (const item of input.modelAcceptance.items) {
        const issues = item.issues.map((issue: AcceptanceIssue) => issue.detail).join('；');
        const gaps = item.gaps.length > 0 ? `待补：${item.gaps.join('；')}` : '';
        conditions.push({
          id: `model-acceptance:${item.itemId}`,
          label: labels[item.itemId] ?? `验收项 ${item.itemId}`,
          status: item.status === 'satisfied' ? 'passed' : item.status === 'unmet' ? 'failed' : 'unverified',
          ...(item.status === 'satisfied' && !issues
            ? {}
            : { detail: [item.reason, issues, gaps].filter(Boolean).join('；') || '证据不足' }),
          evidenceRefs: item.evidenceRefs
        });
      }
    }
  }

  return conditions;
}

function unmetOf(conditions: readonly AcceptanceCondition[]): AcceptanceUnmet[] {
  return conditions
    .filter((item): item is AcceptanceCondition & { status: 'failed' | 'unverified' | 'stale' } =>
      item.status === 'failed' || item.status === 'unverified' || item.status === 'stale'
    )
    .map(item => ({
      id: item.id,
      label: item.label,
      status: item.status,
      ...(item.detail ? { detail: item.detail } : {}),
      ...(item.evidenceRefs.length > 0 ? { evidenceRefs: [...item.evidenceRefs] } : {})
    }));
}

/**
 * 风险接受是否仍然有效。
 *
 * 只认「同一版证据 + 覆盖当前所有缺口」。少覆盖一条、报告换了一轮、
 * 或者出现新的失败条件，都不算接受。
 */
export function isRiskAcceptanceCurrent(
  record: AcceptanceRiskAcceptance | null | undefined,
  evidenceVersion: string,
  unmet: readonly AcceptanceUnmet[]
): boolean {
  if (!record) return false;
  if (record.evidenceVersion !== evidenceVersion) return false;
  if (unmet.length === 0) return false;
  const accepted = new Set(record.conditionIds);
  return unmet.every(item => accepted.has(item.id));
}

/**
 * 生成验收结论。纯函数：不写事件、不改任务。
 */
export function evaluateAcceptance(input: AcceptanceInput): AcceptanceConclusion {
  const now = input.now ?? Date.now();
  const reports = input.reports ?? [];
  const report = reports.length > 0 ? reports[reports.length - 1] : null;
  const evidenceVersion = input.evidenceVersion
    ?? acceptanceEvidenceVersion(report, input.goalVersion);
  const reportRoundId = report?.roundId;
  const base = {
    ...(input.goalVersion !== undefined ? { goalVersion: input.goalVersion } : {}),
    ...(reportRoundId ? { reportRoundId } : {})
  };
  const conditions = conditionsFor(input);
  const unmet = unmetOf(conditions);

  if (input.status === 'cancelled') {
    return {
      verdict: 'cancelled',
      conditions,
      unmet,
      ...(input.stopReason ? { stopReason: input.stopReason } : {}),
      evidenceVersion,
      ...base,
      evaluatedAt: now,
      source: report ? 'current' : 'legacy'
    };
  }

  // 风险接受先于「没有报告」：没有证据同样可以被用户明确接受，只是结论里要写清
  // 「保留缺口」；只有老任务（没有登记）才沿用 unknown。
  const risk = input.riskAcceptance ?? null;
  if (isRiskAcceptanceCurrent(risk, evidenceVersion, unmet)) {
    return {
      verdict: 'risk_accepted',
      conditions,
      unmet,
      ...(input.stopReason ? { stopReason: input.stopReason } : {}),
      riskAcceptance: risk ?? undefined,
      evidenceVersion,
      ...base,
      evaluatedAt: now,
      source: 'current'
    };
  }

  if (!report) {
    // 已结束却没有任何报告＝老记录；不能因为 status 是 completed 就说通过。
    const legacy = input.status === 'completed';
    return {
      verdict: legacy ? 'unknown' : 'needs_evidence',
      conditions,
      unmet,
      ...(input.stopReason
        ? { stopReason: input.stopReason }
        : legacy ? { stopReason: '没有验收数据：历史任务，验收状态未知' } : {}),
      evidenceVersion,
      ...base,
      evaluatedAt: now,
      source: legacy ? 'legacy' : 'current'
    };
  }

  const verdict: AcceptanceVerdict = unmet.some(item => item.status === 'failed')
    ? 'failed'
    : unmet.length > 0
      ? 'needs_evidence'
      : 'passed';

  return {
    verdict,
    conditions,
    unmet,
    ...(input.stopReason ? { stopReason: input.stopReason } : {}),
    evidenceVersion,
    ...base,
    evaluatedAt: now,
    source: 'current'
  };
}

/** 给摘要/界面用的一句话；不替代逐条条件。 */
export function acceptanceSentence(conclusion: AcceptanceConclusion): string {
  const head = ACCEPTANCE_VERDICT_TEXT[conclusion.verdict];
  if (conclusion.verdict === 'risk_accepted') {
    const gaps = conclusion.unmet.map(item => item.label).join('、');
    return gaps ? `${head}（保留缺口：${gaps}）` : head;
  }
  if (conclusion.verdict === 'needs_evidence' && conclusion.unmet.length > 0) {
    return `${head}（${conclusion.unmet.map(item => item.label).join('、')}）`;
  }
  return head;
}
