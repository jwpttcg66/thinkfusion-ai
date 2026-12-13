/**
 * GCE 生产接线：计划 → GoalContract → 执行报告证据 → Goal Fit。
 *
 * 纯函数，供 Orchestrator 调用；不写存储、不发事件。
 * 只有明确标准（用户目标或计划完成条件）才创建 Criterion；没有标准保持 UNKNOWN，
 * 不拿任务摘要或执行完成冒充成功标准。
 */

import type { ExecutionReport } from '../../shared/contracts';
import { isInternalInstructionText } from '../../shared/goal-understanding';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assessGoalContractFit,
  createGoalContract,
  createGoalCriterion,
  type CriterionStatus,
  type GoalContract,
  type GoalContractFit,
  type GoalContractStatus,
  type GoalCriterion,
  type GoalEvidenceLink
} from '../../shared/goal-contract';
import { applyEvidenceToGoalContract } from '../../shared/goal-evidence';
import {
  assessContractArtifactFreshness,
  reportArtifactHashes
} from '../../shared/artifact-freshness';
import {
  outputPathsInRequirement,
  pathNeedsReadback,
  pathsInRequirement
} from '../../shared/completion-decision';
import {
  explicitCommandRequirements,
  immediateExitEchoTail,
  matchExplicitCommand,
  mentionsExplicitCommand,
  type ExplicitCommandRequirement
} from '../../shared/explicit-commands';
import { maskedExitCode } from '../../shared/verification-evidence';
import { WORKSPACE_WRITE_TOOLS } from '../../shared/workspace-write-tools';

export interface PlanContractInput {
  taskId: string;
  userPrompt: string;
  goalId?: string;
  goalVersion?: number;
  /** 用户明确给出的成功标准；来自任务绑定目标，不是模型摘要。 */
  goalCriteria?: readonly string[];
  planTitle: string;
  planDescription?: string;
  completionCondition?: string;
  /**
   * 完成条件的来源：用户确认过的会话计划是 USER_CONFIRMED；目标理解或模型
   * 自己写的计划完成条件只能是 MODEL_INFERRED，不能冒充用户确认。
   */
  completionSource?: 'USER_CONFIRMED' | 'MODEL_INFERRED';
  at?: number;
}

/**
 * 从标准文本推断它接受哪类证据。
 *
 * 写了「npm test / 测试」的标准不能被一次编译通过冒充；写了「编译」的标准
 * 也不能被文件回读冒充。推断不出来时才退回强证据集合，仍排除 TOOL_RESULT
 * 和无证据的 MODEL_CLAIM。
 */
function acceptedTypesFor(text: string): GoalEvidenceLink['evidenceType'][] {
  const types = new Set<GoalEvidenceLink['evidenceType']>();
  const paths = pathsInRequirement(text);
  // 界面 / 桌面 / 浏览器类目标靠的是「看到了什么」：截图、窗口列表、页面内容、
  // 应用列表都是真实工具结果。只按「启动」两个字收窄成 RUNTIME_RESULT，会让
  // 一条已经截到百度首页的任务永远判「目标还差证据」（真机 2026-12-11）。
  if (/截图|屏幕|页面|浏览器|窗口|打开|访问|显示|desktop|screen|browser|window/i.test(text)) {
    types.add('TOOL_RESULT');
    types.add('RUNTIME_RESULT');
    types.add('INTEGRATION_RESULT');
    types.add('FILE_READBACK');
  }
  // 一条标准同时点名多种真实检查（例如「编译、运行并与 date 对拍（测试检查）」）时，
  // 编译通过或运行成功都不能单独满足它：只接受 fullyVerified 的整体结果。
  // 只在标准点名一种检查时，才用对应的单项证据。
  const needsTest = /npm\s+test|pytest|go\s+test|node\s+--test|测试|test/i.test(text);
  const needsBuild = /build|compile|tsc|mvn|gradle|编译|构建/i.test(text);
  const needsRun = /run|runtime|运行|启动/i.test(text);
  const checkKinds = [needsTest, needsBuild, needsRun].filter(Boolean).length;
  if (checkKinds >= 2) {
    types.add('INTEGRATION_RESULT');
  } else {
    if (needsTest) {
      types.add('TEST_RESULT');
      types.add('INTEGRATION_RESULT');
    }
    if (needsBuild) types.add('BUILD_RESULT');
    if (needsRun) types.add('RUNTIME_RESULT');
  }
  if (paths.length > 0) {
    types.add('FILE_READBACK');
    types.add('TOOL_RESULT');
  }
  if (types.size === 0) {
    // 泛化标准不知道用户要工程检查还是纯回答：保留原有强证据，同时接受
    // 已落盘的最终回答。这样工程任务仍优先用真实观测，纯回答任务也不会
    // 被强制要求 shell.run / code.run。
    return ['ANSWER_RESULT', 'TEST_RESULT', 'BUILD_RESULT', 'RUNTIME_RESULT', 'INTEGRATION_RESULT', 'FILE_READBACK', 'TOOL_RESULT'];
  }
  return [...types];
}

function criteriaFor(input: PlanContractInput, goalId: string): GoalCriterion[] {
  const at = input.at ?? Date.now();
  const version = input.goalVersion ?? 1;
  const criteria: GoalCriterion[] = [];
  const seen = new Set<string>();
  const add = (
    description: string,
    source: GoalCriterion['source'],
    id: string,
    acceptedTypes?: GoalEvidenceLink['evidenceType'][]
  ): void => {
    const text = description.trim();
    if (!text || seen.has(text)) return;
    // 内部提示只约束摘要生成，不能变成交付验收（真机 2026-12-11）。
    // 只有能在原始请求里找到依据时才保留，避免把旧任务里已存错的条目继续带下去。
    if (isInternalInstructionText(text) && !input.userPrompt.includes(text.slice(0, 12))) return;
    seen.add(text);
    criteria.push(createGoalCriterion({
      goalId,
      goalVersion: version,
      criterionId: id,
      description: text,
      source,
      priority: 'MUST',
      verificationMethod: '执行报告中的测试/编译/运行/诊断或非代码回读证据',
      acceptanceThreshold: '存在与该标准匹配的 PASSED 证据，且没有 FAILED 证据',
      acceptedEvidenceTypes: acceptedTypes ?? acceptedTypesFor(text),
      updatedAt: at
    }));
  };

  (input.goalCriteria ?? []).forEach((item, index) => {
    add(item, 'USER_EXPLICIT', `criterion:${input.taskId}:user:${String(index + 1)}`);
  });
  if (input.completionCondition) {
    add(
      input.completionCondition,
      input.completionSource ?? 'MODEL_INFERRED',
      `criterion:${input.taskId}:plan`
    );
  }
  // 目标理解常把多文件任务概括成“各文本内容分别…”，文件名从标准里消失。
  // 用户原始请求点名要交付的路径是明确标准，缺的路径单独成条，保证收口时
  // 只能按真实写入/回读逐项核对，也保证补证范围能显示具体文件名。
  const declared = new Set(pathsInRequirement([
    ...(input.goalCriteria ?? []),
    input.completionCondition ?? ''
  ].join('\n')));
  const missingOutputs = outputPathsInRequirement(input.userPrompt)
    .filter(path => !declared.has(path));
  if (missingOutputs.length > 0) {
    const withReadback = missingOutputs.filter(path => pathNeedsReadback(input.userPrompt, path));
    const writeOnly = missingOutputs.filter(path => !withReadback.includes(path));
    const parts: string[] = [];
    if (withReadback.length > 0) {
      parts.push(`${withReadback.join('、')} 要真实写入并在写入后回读`);
    }
    if (writeOnly.length > 0) {
      parts.push(`${writeOnly.join('、')} 要真实写入`);
    }
    add(
      `交付用户点名的产物：${parts.join('；')}`,
      'USER_EXPLICIT',
      `criterion:${input.taskId}:artifacts`,
      ['FILE_READBACK', 'INTEGRATION_RESULT', 'TOOL_RESULT']
    );
  }
  return criteria;
}

/**
 * 旧任务里已经存错的验收标准：把内部提示条目停用，并要求按原始请求重新确认。
 *
 * 只停用那些在原始请求里找不到依据、又明显是在约束「摘要怎么写」的条目；
 * 其它标准与历史证据原样保留。
 */
export function sanitizeStoredGoalContract(contract: GoalContract): {
  contract: GoalContract;
  changed: boolean;
} {
  const at = Date.now();
  let changed = false;
  const criteria = contract.criteria.map(criterion => {
    if (criterion.status === 'WAIVED') return criterion;
    if (!isInternalInstructionText(criterion.description)) return criterion;
    if (contract.originalRequest.includes(criterion.description.slice(0, 12))) return criterion;
    changed = true;
    return {
      ...criterion,
      status: 'WAIVED' as const,
      waiver: {
        authorizedBy: 'system',
        reason: '内部提示误入验收标准；已停用，等待按原始请求重新确认目标',
        at
      },
      updatedAt: at
    };
  });
  if (!changed) return { contract, changed: false };
  const openQuestion = `验收标准待用户确认：${contract.originalRequest}`;
  return {
    changed: true,
    contract: {
      ...contract,
      criteria,
      status: 'CHANGE_PROPOSED',
      openQuestions: [...new Set([...contract.openQuestions, openQuestion])],
      updatedAt: at
    }
  };
}

/**
 * 从已生成计划建立契约。
 * 没有用户标准且计划没有 completion.condition 时不生成 Criterion，Fit 只能是 UNKNOWN。
 */
export function goalContractFromPlan(input: PlanContractInput): GoalContract {
  const at = input.at ?? Date.now();
  const goalId = input.goalId ?? `goal:${input.taskId}`;
  const criteria = criteriaFor(input, goalId);
  return createGoalContract({
    goalId,
    workId: input.taskId,
    originalRequest: input.userPrompt,
    goalVersion: input.goalVersion ?? 1,
    // 计划已进入审批/执行，目标处于活动状态；不是“已达成”。
    status: 'ACTIVE',
    dimensions: [
      { kind: 'USER_INTENT', text: input.userPrompt, source: 'USER_EXPLICIT', confidence: 1, updatedAt: at },
      { kind: 'DESIRED_OUTCOME', text: input.planTitle, source: 'MODEL_INFERRED', confidence: 0.6, updatedAt: at },
      {
        kind: 'SUCCESS_CRITERIA',
        text: criteria.map(item => item.description).join('\n'),
        source: criteria.some(item => item.source === 'USER_EXPLICIT')
          ? 'USER_EXPLICIT'
          : criteria.length > 0
            ? 'MODEL_INFERRED'
            : 'UNRESOLVED',
        confidence: criteria.length > 0 ? 0.7 : 0,
        updatedAt: at
      },
      {
        kind: 'IMPLICIT_CONSTRAINT',
        text: '工程执行约束由 TaskGrant/审批决定',
        source: 'SYSTEM_CONSTRAINT',
        confidence: 1,
        updatedAt: at
      },
      { kind: 'FEASIBILITY', text: '以 Runtime 实际执行为准', source: 'UNRESOLVED', confidence: 0, updatedAt: at },
      { kind: 'GOAL_VALUE', text: '', source: 'UNRESOLVED', confidence: 0, updatedAt: at }
    ],
    criteria,
    assumptions: input.planDescription ? [input.planDescription] : [],
    openQuestions: criteria.length === 0 ? ['计划没有给出可验收的完成条件'] : [],
    createdAt: at
  });
}

function codePath(path: string): boolean {
  return /\.(ts|tsx|js|jsx|mjs|cjs|py|go|java|kt|rs)$/i.test(path);
}

export interface ReportEvidenceInput {
  contract: GoalContract;
  report: ExecutionReport;
  /**
   * 与当前报告一起参与收口的全部报告。显式命令的证据按累计执行记录核对，
   * 不能只看最后一轮是否“计划完成”。
   */
  allReports?: readonly ExecutionReport[];
  /** 相对产物路径的解析根；绝对路径只在工作区内才可绑定证据。 */
  workspaceRoot?: string;
  cycleId?: string;
  at?: number;
  /** 全轮累计已触及路径；缺省只按当前报告计算。 */
  coveredPaths?: ReadonlySet<string>;
  /** 全轮累计已真实交付（写入且按需回读）的用户点名产物。 */
  deliveredPaths?: ReadonlySet<string>;
  /** 当前盘上指纹；提供时，与证据版本不一致的标准只重开对应缺口。 */
  currentArtifactHashes?: Readonly<Record<string, string | null>>;
  /** 调用方已经算出的漂移路径（避免同一轮重复读盘时二次计算）。 */
  staleArtifactPaths?: ReadonlySet<string>;
  /** 全部报告观察到的产物指纹；缺省从当前报告提取。 */
  observedArtifactHashes?: Readonly<Record<string, string>>;
}

/**
 * 把执行报告转成 Criterion 证据。
 *
 * 只使用报告真实字段：
 * - 测试/编译/运行/诊断通过 → 对应 RESULT；
 * - 零改动轮里跑出来的 PASS 是改动前基线，只算 UNKNOWN——2026-11-29 run5 complex
 *   真机假完成的根因：只读摸底轮的基线 npm test 通过被当成 PASSED，把「摸底」
 *   标准判成 MET，任务 0 写盘就 COMPLETE。基线失败仍算 FAILED（那是真的失败）；
 * - 非代码改动且 verification.verified → FILE_READBACK；
 * - 报告失败/取消 → FAILED 证据；
 * - 只有“执行完成”而没有可核对验证 → UNKNOWN；
 * - 模型文本不在报告里，不生成 MODEL_CLAIM。
 *
 * 每条 Criterion 都建立链接；没有链接的 Criterion 保持 PENDING。
 */
/** 观察类证据只对它真正能证明的标准生效；窗口列表不能替截图或测试作证。 */
function observationAppliesToCriterion(criterion: GoalCriterion, suffix: string): boolean {
  if (!suffix.startsWith('observation:')) return true;
  const tools = suffix.slice('observation:'.length);
  const text = criterion.description;
  if (/截图|图片|画面|像素|文件可查看/.test(text)) {
    return /screen\.capture|computer\.screenshot|fs\.readImage/.test(tools);
  }
  if (/窗口|应用|打开|启动|运行/.test(text)) {
    return /window\.list|app\.list|screen\.capture/.test(tools);
  }
  if (/页面|地址|网址|浏览器|www\.|https?:/.test(text)) {
    return /window\.list|screen\.capture|fs\.readImage/.test(tools);
  }
  return false;
}

function workspaceRelativePath(value: string, workspaceRoot?: string): string {
  const normalized = value.replaceAll('\\', '/').replace(/^\.\//, '').trim();
  if (!workspaceRoot || !path.isAbsolute(normalized)) return normalized;
  // 工具结果给的是真实绝对路径，标准通常写相对路径；macOS 还有 /var 与
  // /private/var 两种写法。先归一到真实路径，再换算成工作区相对路径，
  // 否则同一次真实写入会被判成 path-mismatch。
  const resolve = (candidate: string): string => {
    try {
      return fs.realpathSync.native(candidate);
    } catch {
      return path.resolve(candidate);
    }
  };
  const relative = path.relative(resolve(workspaceRoot), resolve(normalized)).replaceAll('\\', '/');
  return relative && relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative)
    ? relative
    : normalized;
}

function reportTouchedPaths(report: ExecutionReport, workspaceRoot?: string): Set<string> {
  const paths = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const normalized = workspaceRelativePath(value, workspaceRoot);
    if (normalized) paths.add(normalized);
  };
  // 只有验证真正成立时才把 changedPaths 算作已触及：失败的写入可能只留下半成品，
  // 不能拿它证明目标文件已经按要求交付。
  if (report.verification?.verified === true) {
    for (const path of report.verification.changedPaths ?? []) add(path);
  }
  for (const item of report.results) {
    // 标准点名了文件时，“尝试读过/试图写过”不是覆盖证据。失败步骤的 args
    // 仍会出现在报告里；把它们算进 touchedPaths 会让一个缺失文件看起来已被处理
    // （真机 2026-12-12：second3.txt 不存在，failed fs.readFile 却让标准判 MET）。
    if (item.status !== 'completed' || item.verified === false) continue;
    for (const key of ['path', 'file', 'target', 'dest', 'destination', 'from', 'to', 'source']) {
      add(item.args?.[key]);
    }
    if (item.result && typeof item.result === 'object' && !Array.isArray(item.result)) {
      const result = item.result as Record<string, unknown>;
      for (const key of ['path', 'file', 'target', 'dest', 'destination', 'from', 'to', 'source']) {
        add(result[key]);
      }
      if (Array.isArray(result.paths)) result.paths.forEach(add);
    }
  }
  return paths;
}

function samePath(left: string, right: string): boolean {
  const normalize = (value: string): string =>
    value.trim().replaceAll('\\', '/').replace(/\/+/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const a = normalize(left);
  const b = normalize(right);
  return a.length > 0 && a === b;
}

function pathInSet(paths: ReadonlySet<string>, value: string): boolean {
  for (const item of paths) {
    if (samePath(item, value)) return true;
  }
  return false;
}

/**
 * 标准只写文件名（例如「执行 record-checkpoint.mjs」）时，工具结果通常是
 * 带目录的真实相对路径（scripts/record-checkpoint.mjs）。只有唯一命中时才
 * 展开，避免两个同名文件互相顶替证据。
 */
function resolveRequirementPath(value: string, touched: ReadonlySet<string>): string {
  const normalized = value.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!normalized || normalized.includes('/')) return normalized;
  const matches = [...touched].filter(item => {
    const candidate = item.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
    return candidate === normalized || candidate.endsWith(`/${normalized}`);
  });
  return matches.length === 1 ? matches[0] : normalized;
}

function reportHasExplicitRead(report: ExecutionReport, path: string, workspaceRoot?: string): boolean {
  return report.results.some(item => {
    if (item.status !== 'completed' || (item.tool !== 'fs.readFile' && item.tool !== 'fs.stat')) {
      return false;
    }
    const result = item.result && typeof item.result === 'object'
      ? item.result as Record<string, unknown>
      : null;
    const fromResult = typeof result?.path === 'string' ? result.path : null;
    const fromArgs = typeof item.args?.path === 'string' ? item.args.path : null;
    return [fromResult, fromArgs].some(value =>
      value !== null && samePath(workspaceRelativePath(value, workspaceRoot), path)
    );
  });
}

/**
 * 用户点名产物在全轮范围内是否真的交付。
 *
 * 以最后一次改动该路径的报告为准；用户明确要求回读时，需要该报告或之后轮次
 * 有结构化的写后回读结论。这样同轮其他写入失败不会抹掉已经写好并回读的产物。
 * 后续轮次没有改动该路径时，先前成立的交付继续有效。
 */
function deliveredOutputPaths(
  reports: readonly ExecutionReport[],
  outputPaths: readonly string[],
  originalRequest: string,
  workspaceRoot?: string
): Set<string> {
  const delivered = new Set<string>();
  for (const path of outputPaths) {
    let lastWriteAt = -1;
    reports.forEach((report, index) => {
      const changed = report.verification?.changedPaths ?? [];
      if (changed.some(value => samePath(workspaceRelativePath(value, workspaceRoot), path))) {
        lastWriteAt = index;
      }
    });
    if (lastWriteAt < 0) continue;
    if (pathNeedsResultWriteback(originalRequest, path)) {
      // 「把最终命令的真实结果写入 X」不是“曾经写过 X”就算完成：
      // X 必须在那条最终命令之后重新写入。否则就是真机 r7 的形态：
      // 先写一句“结果下面补入”，再跑 npm test/verify，最后被当成已交付。
      const writeOrder = latestOutputWriteOrder(reports, path, workspaceRoot);
      const commandEvidence = latestFinalCommandEvidence(reports, originalRequest);
      if (writeOrder === null) continue;
      if (commandEvidence && writeOrder < commandEvidence.order) continue;
      if (commandEvidence && !commandEvidence.success) continue;
      // 只有拿到工作区时才读真实文件。没有工作区时仍保留上面的时序判定，
      // 但不伪造“内容已经核对”。
      if (workspaceRoot && !resultWritebackContentValid(
        path,
        workspaceRoot,
        commandEvidence?.requirements ?? []
      )) continue;
    }
    if (pathNeedsReadback(originalRequest, path)) {
      const readBack = reports.slice(lastWriteAt).some(report => {
        const paths = report.verification?.readbackPaths ?? [];
        return paths.some(value => samePath(workspaceRelativePath(value, workspaceRoot), path))
          || reportHasExplicitRead(report, path, workspaceRoot);
      });
      if (!readBack) continue;
    }
    delivered.add(path);
  }
  return delivered;
}

/** 目标是否把“最终命令的真实结果”绑定到某个输出文件。 */
function pathNeedsResultWriteback(originalRequest: string, path: string): boolean {
  const base = path.split('/').pop() ?? path;
  return originalRequest
    .split(/[。；\n]/)
    .map(clause => clause.trim())
    .filter(Boolean)
    .some(clause =>
      (clause.includes(path) || clause.includes(base))
      && /(?:真实|执行|测试|命令|运行|验收|最终)?结果|退出码|测试输出|执行输出/.test(clause)
      && /(?:写入|写到|记录|补充|更新|保存|回填|write|record|update)/i.test(clause)
    );
}

function latestOutputWriteOrder(
  reports: readonly ExecutionReport[],
  target: string,
  workspaceRoot?: string
): number | null {
  let order = 0;
  let latest: number | null = null;
  for (const report of reports) {
    for (const step of report.results ?? []) {
      order += 1;
      if (step.status !== 'completed' || !WORKSPACE_WRITE_TOOLS.has(step.tool)) continue;
      const result = step.result && typeof step.result === 'object'
        ? step.result as Record<string, unknown>
        : null;
      const args = step.args && typeof step.args === 'object'
        ? step.args as Record<string, unknown>
        : null;
      const candidate = typeof result?.path === 'string'
        ? result.path
        : typeof args?.path === 'string' ? args.path : '';
      if (candidate && samePath(workspaceRelativePath(candidate, workspaceRoot), target)) {
        latest = order;
      }
    }
  }
  return latest;
}

/**
 * 最后一次显式命令尝试的结果。
 *
 * 不能只找“历史上曾经成功的那一次”：同一命令先成功后失败时，最终结果
 * 必须以最后一次为准。这里按每条最终命令分别取最后一次尝试，再要求全部成功。
 */
function latestFinalCommandEvidence(
  reports: readonly ExecutionReport[],
  originalRequest: string
): {
  order: number;
  success: boolean;
  requirements: ExplicitCommandRequirement[];
} | null {
  const requirements = explicitCommandRequirements(originalRequest)
    .filter(requirement => !requirement.progressive);
  if (requirements.length === 0) return null;
  let order = 0;
  const latest = new Map<string, { order: number; success: boolean }>();
  for (const report of reports) {
    for (const step of report.results ?? []) {
      order += 1;
      // 失败尝试也必须进入“最后一次”比较。真正的最终命令可能以
      // status=failed 落库；跳过它会把更早的成功误当成最终结果。
      if (step.status === 'skipped') continue;
      const args = step.args && typeof step.args === 'object'
        ? step.args as Record<string, unknown>
        : null;
      const command = typeof args?.command === 'string' ? args.command.trim() : '';
      if (!command) continue;
      const result = step.result && typeof step.result === 'object'
        ? step.result as Record<string, unknown>
        : null;
      for (const requirement of requirements) {
        if (!matchExplicitCommand(command, requirement)) continue;
        latest.set(requirement.id, {
          order,
          success: step.status === 'completed' && result?.exitCode === 0
        });
      }
    }
  }
  const attempts = requirements.map(requirement => latest.get(requirement.id) ?? null);
  return {
    order: attempts.reduce((max, item) => Math.max(max, item?.order ?? 0), 0),
    success: attempts.every(item => item?.success === true),
    requirements
  };
}

function resultWritebackContentValid(
  target: string,
  workspaceRoot: string,
  requirements: readonly ExplicitCommandRequirement[]
): boolean {
  const relative = workspaceRelativePath(target, workspaceRoot);
  if (!relative || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) {
    return false;
  }
  const absolute = path.resolve(workspaceRoot, relative);
  const root = path.resolve(workspaceRoot);
  if (absolute !== root && !absolute.startsWith(`${root}${path.sep}`)) return false;
  let content = '';
  try {
    content = fs.readFileSync(absolute, 'utf8');
  } catch {
    return false;
  }
  const text = content.trim();
  if (text.length < 40) return false;
  if (/(?:将在下面补入|待补写|尚未写入|后续再补|稍后补入|TODO|TBD|to\s+be\s+(?:added|written))/i.test(text)) {
    return false;
  }
  const lower = text.toLowerCase();
  const mentionsCommands = requirements.every(requirement =>
    lower.includes(requirement.label.toLowerCase())
  );
  const hasRealResult = /(?:exit\s*(?:code)?\s*[:=]?\s*0|退出码\s*[:=：]?\s*0|fail(?:ed)?\s*[:=]?\s*0|失败\s*[:=：]?\s*0|pass(?:ed)?\s+\d+|通过)/i
    .test(text);
  return mentionsCommands && hasRealResult;
}

interface CommandAttempt {
  roundId: string;
  stepId: string;
  command: string;
  outcome: 'passed' | 'failed' | 'unknown';
  exitCode?: number;
  group?: string;
  checkpointFailed?: number;
  checkpointExitCode?: number;
}

interface CheckpointRecord {
  failed: number;
  exitCode: number;
}

function checkpointOutputMatches(
  result: Record<string, unknown> | null,
  group: string,
  workspaceRoot?: string
): CheckpointRecord | null {
  if (!result || !group) return null;
  const text = [result.stdout, result.stderr]
    .filter((value): value is string => typeof value === 'string')
    .join('\n');
  // record-checkpoint 固定先输出这四项。只认开头顺序可以避免尾部复核
  // 再 echo 一组同名字段，或在脚本失败时用假字段充当脚本输出。
  const fields = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .slice(0, 4)
    .map(line => /^(CHECKPOINT_(?:GROUP|FAILED|EXIT_CODE|SHA))\s*=\s*([^\n]+)$/.exec(line));
  const expectedFields = ['CHECKPOINT_GROUP', 'CHECKPOINT_FAILED', 'CHECKPOINT_EXIT_CODE', 'CHECKPOINT_SHA'];
  if (
    fields.some((field, index) => !field || field[1] !== expectedFields[index])
    || fields.length !== expectedFields.length
  ) return null;
  const outputGroup = fields[0]?.[2].trim();
  const failedField = fields[1]?.[2].trim();
  const exitCodeField = fields[2]?.[2].trim();
  if (!/^\d+$/.test(failedField ?? '') || !/^\d+$/.test(exitCodeField ?? '')) return null;
  const failed = Number(failedField);
  const exitCode = Number(exitCodeField);
  const sha256 = fields[3]?.[2].trim();
  const expectedGroup = Number(group);
  const actualGroup = Number(outputGroup);
  const outputMatches = Number.isInteger(expectedGroup)
    && Number.isInteger(actualGroup)
    && actualGroup === expectedGroup
    && Number.isInteger(failed) && failed >= 0
    && Number.isInteger(exitCode)
    && /^[a-f0-9]{64}$/i.test(sha256 ?? '');
  if (!outputMatches || !workspaceRoot) return null;
  // 输出可以由模型自己 echo。生产判定同时读取脚本实际写下的 checkpoint，
  // 校验路径、普通文件身份、组号、失败数、退出码和文件 SHA，避免只伪造
  // stdout 就把检查点算作真实执行。
  const root = path.resolve(workspaceRoot);
  const script = path.join(root, 'scripts', 'record-checkpoint.mjs');
  const artifact = path.join(root, 'artifacts', `checkpoint-${String(expectedGroup).padStart(2, '0')}.json`);
  try {
    if (!fs.lstatSync(script).isFile()) return null;
    const artifactStat = fs.lstatSync(artifact);
    if (!artifactStat.isFile() || artifactStat.size > 4 * 1024 * 1024) return null;
    const bytes = fs.readFileSync(artifact);
    if (createHash('sha256').update(bytes).digest('hex') !== sha256?.toLowerCase()) return null;
    const record = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
    if (
      typeof record.group !== 'number' || record.group !== expectedGroup
      || typeof record.failed !== 'number' || !Number.isInteger(record.failed) || record.failed < 0
      || record.failed !== failed
      || typeof record.exitCode !== 'number' || !Number.isInteger(record.exitCode) || record.exitCode < 0
      || record.exitCode !== exitCode
    ) return null;
    return { failed, exitCode };
  } catch {
    return null;
  }
}

/**
 * 标准点名命令的真实执行记录。
 *
 * 管道、分号、命令替换、后台运行等写法会让工具返回的外壳退出码不再属于
 * 那条命令，这类尝试仍会被记为 UNKNOWN（提醒调用方最后出现过无法确认的
 * 尝试），但不能算 PASSED。重复命令按参数身份去重，避免同一个 checkpoint
 * 被重跑多次就算完成多组。
 */
function commandAttemptsFor(
  requirement: ExplicitCommandRequirement,
  reports: readonly ExecutionReport[],
  workspaceRoot?: string
): CommandAttempt[] {
  const attempts: CommandAttempt[] = [];
  for (const report of reports) {
    for (const step of report.results) {
      const command = typeof step.args?.command === 'string' ? step.args.command : '';
      if (!command || !mentionsExplicitCommand(command, requirement)) continue;
      const result = step.result && typeof step.result === 'object' && !Array.isArray(step.result)
        ? step.result as Record<string, unknown>
        : null;
      const masked = maskedExitCode(command, result?.stdout, result?.stderr);
      const rawExitCode = typeof result?.exitCode === 'number' ? result.exitCode : undefined;
      const exitCode = masked === undefined ? rawExitCode : masked ?? undefined;
      const match = matchExplicitCommand(command, requirement);
      let checkpoint: CheckpointRecord | null = null;
      let outcome: CommandAttempt['outcome'];
      if (!match) {
        outcome = 'unknown';
      } else if (step.status !== 'completed') {
        outcome = 'failed';
      } else if (requirement.id === 'record-checkpoint') {
        // checkpoint 脚本即使测试失败也会成功写出结构化检查点；标准要求的是
        // 真实执行并保留 checkpoint。用户明确要求这条命令独立，因此不把
        // `cd`、重定向、管道或复核尾巴归一成同一条命令。
        checkpoint = match.mode === 'exact' && match.rawExact
          ? checkpointOutputMatches(result, match.group ?? '', workspaceRoot)
          : null;
        outcome = checkpoint ? 'passed' : 'unknown';
      } else if (match.mode === 'exact') {
        if (masked === null) outcome = 'unknown';
        else if (exitCode === undefined) outcome = 'unknown';
        else outcome = exitCode === 0 ? 'passed' : 'failed';
      } else {
        // 前缀形式的命令只有在紧邻的尾巴里显式回显真实退出码时才可信。
        // `npm test 2>&1 | tail` 或 `verify:delivery | tail` 的管道会遮蔽
        // 真实结果，必须保持 UNKNOWN。
        if (immediateExitEchoTail(command, match.end) && typeof masked === 'number') {
          outcome = masked === 0 ? 'passed' : 'failed';
        } else {
          outcome = 'unknown';
        }
      }
      attempts.push({
        roundId: report.roundId,
        stepId: step.stepId,
        command,
        outcome,
        ...(exitCode === undefined ? {} : { exitCode }),
        ...(match?.group
          ? {
              group: requirement.distinctGroup && Number.isInteger(Number(match.group))
                ? String(Number(match.group))
                : match.group
            }
          : {}),
        ...(checkpoint
          ? { checkpointFailed: checkpoint.failed, checkpointExitCode: checkpoint.exitCode }
          : {})
      });
    }
  }
  return attempts;
}

interface ExplicitCommandGate {
  status: 'PASSED' | 'FAILED' | 'UNKNOWN';
  reason: string;
}

/**
 * 显式命令门禁。
 *
 * 标准原文点名的命令必须真实执行并成功；`plan-completed` 只说明执行器认为
 * 这一轮做完了，不能替代 `npm test`、`npm run verify:delivery` 或 80 组
 * checkpoint。最后一次尝试失败或无法确认时，即使更早成功过也不能放行。
 */
function explicitCommandGate(
  text: string,
  reports: readonly ExecutionReport[],
  workspaceRoot?: string
): ExplicitCommandGate | null {
  const requirements = explicitCommandRequirements(text);
  if (requirements.length === 0) return null;
  const results = requirements.map(requirement => {
    const attempts = commandAttemptsFor(requirement, reports, workspaceRoot);
    if (attempts.length === 0) {
      return {
        requirement,
        status: 'UNKNOWN' as const,
        reason: `缺少「${requirement.label}」的真实执行记录`
      };
    }
    const latest = attempts[attempts.length - 1];
    if (latest.outcome === 'failed') {
      return {
        requirement,
        status: 'FAILED' as const,
        reason: `「${requirement.label}」最后一次退出码 ${String(latest.exitCode ?? '非 0')}`
      };
    }
    if (latest.outcome === 'unknown') {
      return {
        requirement,
        status: 'UNKNOWN' as const,
        reason: `「${requirement.label}」最后一次结果无法确认（管道/串联或没有退出码）`
      };
    }
    if (requirement.distinctGroup) {
      const latestByGroup = new Map<string, CommandAttempt>();
      for (const attempt of attempts) {
        if (attempt.group) latestByGroup.set(attempt.group, attempt);
      }
      const requiredGroups = Array.from(
        { length: requirement.minRuns },
        (_, index) => String(index + 1)
      );
      const failedGroup = requiredGroups.find(group => latestByGroup.get(group)?.outcome === 'failed');
      if (failedGroup) {
        return {
          requirement,
          status: 'FAILED' as const,
          reason: `「${requirement.label}」第 ${failedGroup} 组最后一次执行失败`
        };
      }
      const unknownGroup = requiredGroups.find(group => latestByGroup.get(group)?.outcome !== 'passed');
      const unexpectedGroups = [...latestByGroup.keys()].filter(group => !requiredGroups.includes(group));
      if (unknownGroup || unexpectedGroups.length > 0) {
        return {
          requirement,
          status: 'UNKNOWN' as const,
          reason: unknownGroup
            ? `「${requirement.label}」缺少第 ${unknownGroup} 组的真实成功记录`
            : `「${requirement.label}」出现范围外组号：${unexpectedGroups.slice(0, 4).join('、')}`
        };
      }
      const records = requiredGroups.map(group => latestByGroup.get(group)!);
      if (records.some(item => item.checkpointFailed === undefined || item.checkpointExitCode === undefined)) {
        return {
          requirement,
          status: 'UNKNOWN' as const,
          reason: `「${requirement.label}」缺少各组检查点失败数或退出码`
        };
      }
      const regression = records.findIndex((item, index) =>
        index > 0 && (item.checkpointFailed as number) > (records[index - 1].checkpointFailed as number)
      );
      if (regression > 0) {
        return {
          requirement,
          status: 'UNKNOWN' as const,
          reason: `「${requirement.label}」第 ${String(regression + 1)} 组失败数比上一组更高`
        };
      }
      const final = records.at(-1)!;
      if (final.checkpointExitCode !== 0 || final.checkpointFailed !== 0) {
        return {
          requirement,
          status: 'FAILED' as const,
          reason: `「${requirement.label}」最后一组仍有 ${String(final.checkpointFailed)} 个失败，退出码 ${String(final.checkpointExitCode)}`
        };
      }
      return { requirement, status: 'PASSED' as const, reason: '' };
    }
    const successCount = attempts.filter(item => item.outcome === 'passed').length;
    if (successCount < requirement.minRuns) {
      return {
        requirement,
        status: 'UNKNOWN' as const,
        reason: requirement.minRuns > 1
          ? `「${requirement.label}」仅成功 ${String(successCount)}/${String(requirement.minRuns)} 次不同执行`
          : `「${requirement.label}」没有成功记录`
      };
    }
    return { requirement, status: 'PASSED' as const, reason: '' };
  });
  const failed = results.find(item => item.status === 'FAILED');
  if (failed) return { status: 'FAILED', reason: failed.reason };
  const unknown = results.find(item => item.status === 'UNKNOWN');
  if (unknown) return { status: 'UNKNOWN', reason: unknown.reason };
  return {
    status: 'PASSED',
    reason: `已确认真实执行：${requirements.map(item => item.label).join('、')}`
  };
}

export function evidenceFromReport(input: ReportEvidenceInput): GoalEvidenceLink[] {
  const at = input.at ?? Date.now();
  const cycleId = input.cycleId ?? `cycle:${input.contract.workId}:1`;
  const report = input.report;
  const allReports = input.allReports ?? [report];
  const verification = report.verification;
  const checks = verification?.checks;
  const changed = verification?.changedPaths ?? [];
  const nonCode = changed.length > 0 ? changed.every(path => !codePath(path)) : false;
  const baselineOnly = changed.length === 0;

  type Kind = GoalEvidenceLink['evidenceType'];
  const observed: Array<{ type: Kind; status: GoalEvidenceLink['verificationStatus']; suffix: string }> = [];
  const add = (type: Kind, status: GoalEvidenceLink['verificationStatus'], suffix: string): void => {
    observed.push({ type, status, suffix });
  };

  // 失败报告也要读取 checks：真正失败的是测试时，证据必须是 TEST_RESULT
  // FAILED，而不是一条无法匹配任何测试标准的 TOOL_RESULT。
  if (checks?.tests.status === 'passed') add('TEST_RESULT', baselineOnly ? 'UNKNOWN' : 'PASSED', 'tests');
  else if (checks?.tests.status === 'failed') add('TEST_RESULT', 'FAILED', 'tests-failed');
  if (checks?.compile.status === 'passed') add('BUILD_RESULT', baselineOnly ? 'UNKNOWN' : 'PASSED', 'compile');
  else if (checks?.compile.status === 'failed') add('BUILD_RESULT', 'FAILED', 'compile-failed');
  if (checks?.run?.status === 'passed') add('RUNTIME_RESULT', baselineOnly ? 'UNKNOWN' : 'PASSED', 'run');
  else if (checks?.run?.status === 'failed') add('RUNTIME_RESULT', 'FAILED', 'run-failed');
  if (checks?.diagnostics.status === 'passed' && observed.length === 0) {
    add('TOOL_RESULT', baselineOnly ? 'UNKNOWN' : 'PASSED', 'diagnostics');
  } else if (checks?.diagnostics.status === 'failed' && observed.length === 0) {
    add('TOOL_RESULT', 'FAILED', 'diagnostics-failed');
  }
  // 真实观察类工具的完成结果本身就是证据：截图、窗口/应用列表、读图。
  // 桌面任务没有编译/测试可跑，不能因此判成「没有任何证据」。
  const observationTools = new Set([
    'screen.capture', 'computer.screenshot', 'window.list', 'app.list', 'fs.readImage'
  ]);
  const observationSteps = report.results.filter(item => item.status === 'completed' && observationTools.has(item.tool));
  if (observationSteps.length > 0) {
    // 观察证据要带上是哪类观察：窗口列表不能替「截图文件可查看」作证。
    add('TOOL_RESULT', 'PASSED', `observation:${observationSteps.map(item => item.tool).join('+')}`);
  }
  if (observed.length === 0 && report.status === 'failed') {
    add('TOOL_RESULT', 'FAILED', 'report');
  }
  if (observed.length === 0 && report.status === 'cancelled') {
    add('TOOL_RESULT', 'FAILED', 'report-cancelled');
  }
  // 纯回答任务没有工具可跑；最终回答本身就是交付物。只记录“回答存在”，
  // 不把模型自述当成工程检查，也不能满足点名文件/测试/构建的标准。
  if (report.status === 'completed' && (report.answer?.chars ?? 0) > 0) {
    add('ANSWER_RESULT', 'PASSED', 'answer');
  }
  // 计划自身的完成条件：执行完成且计划内检查全部通过，才算这份计划整体成立。
  // 少了这条，一条「编译 + 运行 + 对拍」的完成条件会因为没有单独的 test.run
  // 一直停在 UNVERIFIED，报告已经 fullyVerified 还要反复重规划。
  if (report.status === 'completed' && verification?.fullyVerified === true) {
    add('INTEGRATION_RESULT', baselineOnly ? 'UNKNOWN' : 'PASSED', 'plan-completed');
  } else if (report.status === 'failed' || report.status === 'partial') {
    add('INTEGRATION_RESULT', 'FAILED', 'plan-incomplete');
  }
  // 非代码改动没有编译/测试可跑，回读就是它自己的证据；不要因为前面已经记了
  // 「计划整体完成」就把这条具体证据吞掉。
  if (verification?.verified && nonCode && !observed.some(item => item.type === 'FILE_READBACK')) {
    add('FILE_READBACK', 'PASSED', 'readback');
  }
  if (observed.length === 0) {
    add('TOOL_RESULT', 'UNKNOWN', 'execution');
  }

  const links: GoalEvidenceLink[] = [];
  const touchedPaths = input.coveredPaths ?? reportTouchedPaths(report, input.workspaceRoot);
  const outputPaths = outputPathsInRequirement(input.contract.originalRequest)
    .map(value => workspaceRelativePath(value, input.workspaceRoot))
    .map(value => resolveRequirementPath(value, touchedPaths));
  const observedHashes = input.observedArtifactHashes
    ?? reportArtifactHashes([report], input.workspaceRoot);
  const deliveredPaths = input.deliveredPaths
    ?? deliveredOutputPaths([report], outputPaths, input.contract.originalRequest, input.workspaceRoot);
  for (const criterion of input.contract.criteria) {
    const commandGate = explicitCommandGate(
      `${input.contract.originalRequest}\n${criterion.description}`,
      allReports,
      input.workspaceRoot
    );
    const requiredPaths = pathsInRequirement(criterion.description)
      .map(value => workspaceRelativePath(value, input.workspaceRoot))
      .map(value => resolveRequirementPath(value, touchedPaths));
    // 产物基线只挂在真正点名该路径的标准上。用户原始请求的交付路径
    // 已由 `goalContractFromPlan` 生成独立的 artifacts 标准；把 outputPaths
    // 并进每条标准会让“测试通过”这类标准也保存产物哈希，外部漂移就可能
    // 被一条与产物无关的 PASSED 证据吸收，下一轮再次判定时成为新基线。
    const criterionArtifacts = [...new Set(requiredPaths)];
    // 标准自己点名的路径要求在本轮/全轮真实触及；用户原始请求点名要交付的
    // 文件还必须真的写入并按需回读。模型把多文件任务概括成“各文本”时，
    // 不能靠一个文件的 plan-completed 把整条标准判成满足。
    const pathsCovered = requiredPaths.every(path => pathInSet(touchedPaths, path))
      && outputPaths.every(path => pathInSet(deliveredPaths, path));
    // 只让真正点名该产物的标准失效。用户请求里的全部产物会进入独立的
    // artifacts 标准；若把 outputPaths 并到每条标准上，改坏 A 文件会连
    // 只依赖 B 的测试标准一起重开，违背“只复验受影响证据”。
    const staleArtifact = requiredPaths.find(path => input.staleArtifactPaths?.has(path) === true);
    const artifactHashes = Object.fromEntries(
      criterionArtifacts
        .map(path => [path, observedHashes[path]])
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    );
    for (const item of observed) {
      if (!observationAppliesToCriterion(criterion, item.suffix)) continue;
      let verificationStatus = item.status;
      if (commandGate && commandGate.status !== 'PASSED') {
        // 命令尚未通过时，其他 PASSED 证据不能单独把整条标准判成满足；
        // 但真实 FAILED 必须保留为 FAILED，不能吞成“未验证”。
        if (item.suffix === 'plan-completed') verificationStatus = commandGate.status;
        else if (verificationStatus === 'PASSED') verificationStatus = 'UNKNOWN';
      }
      if (requiredPaths.length > 0) {
        const pathRelevant = item.type === 'FILE_READBACK'
          || item.type === 'TOOL_RESULT'
          || item.type === 'INTEGRATION_RESULT'
          || item.type === 'TEST_RESULT'
          || item.type === 'BUILD_RESULT'
          || item.type === 'RUNTIME_RESULT';
        if (pathRelevant && !pathsCovered && verificationStatus === 'PASSED') {
          // 这条证据本身可能是真的，但它没有覆盖标准点名的产物；不能因为同一轮
          // 跑了别的检查就把它算到这条标准上。
          verificationStatus = 'UNKNOWN';
        }
      }
      if (staleArtifact) verificationStatus = 'UNKNOWN';
      const staleSuffix = staleArtifact ? `:artifact-stale:${staleArtifact}` : '';
      links.push({
        evidenceId: `evidence:${input.contract.workId}:${report.roundId}:${criterion.criterionId}:${item.suffix}${requiredPaths.length > 0 && !pathsCovered ? ':path-mismatch' : ''}${staleSuffix}`,
        workId: input.contract.workId,
        cycleId,
        roundId: report.roundId,
        criterionId: criterion.criterionId,
        goalVersion: input.contract.goalVersion,
        evidenceType: item.type,
        source: `execution_report:${report.roundId}`,
        ...(Object.keys(artifactHashes).length > 0 ? { artifactHashes } : {}),
        verificationStatus,
        linkedAt: at
      });
    }
    const latestReport = allReports.length === 0
      || allReports[allReports.length - 1]?.roundId === report.roundId;
    if (
      requiredPaths.length > 0
      && !pathsCovered
      && latestReport
      // 只有“之前已经判成 MET、这一轮却没有再覆盖产物”才需要一条阻断证据。
      // 首次判定本来就应该停在 UNVERIFIED；把从未交付过的路径直接写成 FAILED，
      // 会让正常的“还没轮到”冒充“明确失败”。
      && criterion.status === 'MET'
    ) {
      // 最新一轮没有覆盖此前已满足的点名产物时，要给出一条可阻断的 FAILED。
      // 只有 UNKNOWN 时，`assessCriterionFromEvidence` 会继续回看更早的 PASSED，
      // 把“这一轮没交付”洗成“以前交付过”。缺口必须是本轮结论。
      links.push({
        evidenceId: `evidence:${input.contract.workId}:${report.roundId}:${criterion.criterionId}:artifact-incomplete`,
        workId: input.contract.workId,
        cycleId,
        roundId: report.roundId,
        criterionId: criterion.criterionId,
        goalVersion: input.contract.goalVersion,
        evidenceType: 'FILE_READBACK',
        source: `execution_report:${report.roundId}`,
        verificationStatus: 'FAILED',
        linkedAt: at
      });
    }
    if (commandGate && commandGate.status !== 'PASSED') {
      // 报告可能完全没有 plan-completed 证据。显式命令本身的失败/未知
      // 仍要单独成为一条结论，避免其他单项 PASSED 把标准洗成 MET。
      links.push({
        evidenceId: `evidence:${input.contract.workId}:${report.roundId}:${criterion.criterionId}:explicit-command-gate`,
        workId: input.contract.workId,
        cycleId,
        roundId: report.roundId,
        criterionId: criterion.criterionId,
        goalVersion: input.contract.goalVersion,
        evidenceType: 'INTEGRATION_RESULT',
        source: `execution_report:${report.roundId}`,
        verificationStatus: commandGate.status,
        linkedAt: at
      });
    }
  }
  return links;
}

/** 目标状态跟随 Goal Fit，但不把执行完成直接写成 ACHIEVED。 */
export function statusForFit(
  current: GoalContractStatus,
  fit: GoalContractFit
): GoalContractStatus {
  if (current === 'ABANDONED') return current;
  switch (fit) {
    case 'MET': return 'ACHIEVED';
    case 'WITH_RISKS': return 'ACHIEVED_WITH_RISKS';
    case 'PARTIAL': return 'AT_RISK';
    case 'GAP': return 'AT_RISK';
    default: return current === 'DRAFT' ? 'ACTIVE' : current;
  }
}

export function assessReportAgainstGoal(input: ReportEvidenceInput): {
  contract: GoalContract;
  links: GoalEvidenceLink[];
  fit: ReturnType<typeof assessGoalContractFit>;
  criteria: Array<{ criterionId: string; description: string; priority: GoalCriterion['priority']; status: CriterionStatus }>;
} {
  return assessReportsAgainstGoal({
    contract: input.contract,
    reports: [input.report],
    ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
    ...(input.cycleId ? { cycleId: input.cycleId } : {}),
    ...(input.at ? { at: input.at } : {}),
    ...(input.currentArtifactHashes ? { currentArtifactHashes: input.currentArtifactHashes } : {}),
    ...(input.staleArtifactPaths ? { staleArtifactPaths: input.staleArtifactPaths } : {})
  });
}

/**
 * 全轮证据一起判定。
 *
 * 修复/再验证轮常常不再写文件；只看最后一轮会把前面已满足的标准冲回 PENDING。
 * 证据来自全部执行报告并集（AGENTS §8.2 同一原则）。
 */
export function assessReportsAgainstGoal(input: {
  contract: GoalContract;
  reports: readonly ExecutionReport[];
  workspaceRoot?: string;
  cycleId?: string;
  at?: number;
  currentArtifactHashes?: Readonly<Record<string, string | null>>;
  staleArtifactPaths?: ReadonlySet<string>;
}): {
  contract: GoalContract;
  links: GoalEvidenceLink[];
  fit: ReturnType<typeof assessGoalContractFit>;
  criteria: Array<{ criterionId: string; description: string; priority: GoalCriterion['priority']; status: CriterionStatus }>;
} {
  const coveredPaths = new Set<string>();
  for (const report of input.reports) {
    for (const path of reportTouchedPaths(report, input.workspaceRoot)) coveredPaths.add(path);
  }
  const outputPaths = outputPathsInRequirement(input.contract.originalRequest)
    .map(value => workspaceRelativePath(value, input.workspaceRoot))
    .map(value => resolveRequirementPath(value, coveredPaths));
  const deliveredPaths = deliveredOutputPaths(
    input.reports,
    outputPaths,
    input.contract.originalRequest,
    input.workspaceRoot
  );
  const freshness = input.currentArtifactHashes && !input.staleArtifactPaths
    ? assessContractArtifactFreshness({
        contract: input.contract,
        reports: input.reports,
        currentHashes: input.currentArtifactHashes,
        ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {})
      })
    : null;
  const staleArtifactPaths = input.staleArtifactPaths
    ?? new Set(freshness?.stale.map(item => item.path) ?? []);
  const reportedHashes = reportArtifactHashes(input.reports, input.workspaceRoot);
  // 首次收口时报告可能只有路径、没有步骤级 sha；当前盘上内容正是这次
  // PASSED 所依据的版本，必须在同一判定里写入标准。已有报告指纹始终优先，
  // 否则外部改动会借“用当前值补基线”洗掉漂移。
  const currentBaseline = Object.fromEntries(
    Object.entries(input.currentArtifactHashes ?? {})
      .filter((entry): entry is [string, string] =>
        typeof entry[1] === 'string' && !reportedHashes[entry[0]]
      )
  );
  const observed = { ...currentBaseline, ...reportedHashes };
  const links = input.reports.flatMap(report => evidenceFromReport({
    contract: input.contract,
    report,
    allReports: input.reports,
    ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
    coveredPaths,
    deliveredPaths,
    observedArtifactHashes: observed,
    ...(staleArtifactPaths.size > 0 ? { staleArtifactPaths } : {}),
    ...(input.cycleId ? { cycleId: input.cycleId } : {}),
    ...(input.at ? { at: input.at } : {})
  }));
  const applied = applyEvidenceToGoalContract(input.contract, links, input.at);
  const fit = assessGoalContractFit(applied.contract);
  const contract: GoalContract = {
    ...applied.contract,
    status: statusForFit(applied.contract.status, fit.fit),
    updatedAt: input.at ?? Date.now()
  };
  return {
    contract,
    links,
    fit,
    criteria: contract.criteria.map(item => ({
      criterionId: item.criterionId,
      description: item.description,
      priority: item.priority,
      status: item.status
    }))
  };
}
