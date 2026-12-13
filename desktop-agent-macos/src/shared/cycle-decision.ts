/**
 * GCE-P3：Cycle 决策纯函数。
 *
 * 只做确定性判断：给定目标符合度、验证状态、评审、预算、进度和诊断，
 * 选择下一步。不写事件、不调度任务。
 *
 * 规范：docs/spec/GOAL_CONTRACT_EVIDENCE_CONTRACTS.md
 * 设计：docs/architecture/GCE-P3-CYCLE-DECISION-DESIGN.md
 */

import type {
  GoalCriterion,
  GoalContract,
  GoalContractStatus,
  GoalEvidenceLink,
  GoalFitAssessment
} from './goal-contract';
import type { DeliveryState } from './goal-contract';
import type { ExecutionReport } from './contracts';
import { pathsInRequirement } from './completion-decision';
// 预算的算法只有一个（task-budget.ts），判定只转述它的结论：超限的维度与那句「轮数 3/3」
// 由门禁算，判定不重算——两处各算一次就会出现在一处放行、另一处拦下的分叉。
import type { BudgetDimension } from './task-budget';
import { BUDGET_DIMENSION_TEXT } from './task-budget';

export type GceCycleStage =
  | 'GOAL_REASONING'
  | 'ANALYSIS'
  | 'DESIGN'
  | 'DESIGN_DEBATE'
  | 'PLANNING'
  | 'IMPLEMENTATION'
  | 'VERIFICATION'
  | 'REVIEW'
  | 'REVIEW_DEBATE'
  | 'CONCLUSION'
  | 'GOAL_FIT'
  | 'NEXT_DECISION';

export type CycleDecisionType =
  | 'CONTINUE'
  | 'REPAIR'
  | 'REPLAN'
  | 'REDESIGN'
  | 'REANALYZE'
  | 'CLARIFY_GOAL'
  | 'CHANGE_PROPOSED'
  | 'WAIT_USER'
  /** 预算见底：不是「等用户提供信息」也不是「判死」，是等人追加预算或选择收口（M3-3）。 */
  | 'PAUSE'
  | 'BLOCKED'
  | 'COMPLETE'
  | 'FAIL_DELIVERY'
  | 'ABORT';

/**
 * 决策的**可执行**落点。
 *
 * 为什么把行为放进修函数：以前 `decideCycleAction` 只给标签、orchestrator 自己再判一遍
 * 行为（`goal-driven-cycle.ts:152` 的四出口 + 一段三元映射），于是「事件里记的决策」和
 * 「实际做的事」可以各说各话。现网读代码就能构造出这种组合：`goalNeedsMoreWork` 且
 * `atMaxRounds` 时标签走 `WAIT_USER` 分支，行为却仍按预算出口把任务标成 `failed`
 * （`orchestrator.ts:3352-3382` 与 `:3512` 不在同一个条件上）。一个出口只有一处判定。
 *
 * 预算这条落点在 M3-3 从 `fail_budget` 改成 `pause_budget`：`failed` 是终态，用户加完预算
 * 也接不回去，而状态表里「`budget_exhausted` 可恢复」那条边一直是死代码。
 */
export type CycleNextAction =
  | 'finish_completed'
  | 'open_next_round'
  | 'stop_and_wait'
  | 'pause_budget'
  | 'fail_delivery'
  | 'abort';

export type CycleDiagnosis =
  | 'none'
  | 'implementation'
  | 'design'
  | 'analysis'
  | 'task_plan'
  | 'goal'
  | 'environment';

/**
 * 空转的原因分类（任务书 M3-2 的四类）。
 *
 * 只从报告里已有的结构化事实判，不问模型「你为什么没进展」：模型会说「我再试一次」，
 * 而这句话既不能核对也不能当证据用。
 */
export type CycleNoProgressCause =
  /** 同一批命令又跑了一遍、退出码也一样——再开一轮只会得到同样的输出。 */
  | 'repeated_call'
  /** 这一轮没有采到任何可核对的事实，或做的事与未满足的标准无关。 */
  | 'missing_context'
  /** 步骤被授权/权限挡下（只有人能解除，模型重试不会让许可出现）。 */
  | 'missing_permission'
  /** 工具本身做不到（平台不支持、helper 缺失、参数不合法）。 */
  | 'needs_tool_change';

/** 分类的中文说法：理由文本、事件、界面共用一份，不再各处手抄。 */
export const CYCLE_NO_PROGRESS_CAUSE_TEXT: Record<CycleNoProgressCause, string> = {
  repeated_call: '重复调用',
  missing_context: '缺上下文',
  missing_permission: '缺权限',
  needs_tool_change: '需换工具'
};

export const CYCLE_DIAGNOSIS_TEXT: Record<CycleDiagnosis, string> = {
  none: '没有明确病因（各层都过得去，缺的是推进本身）',
  implementation: '实现层缺陷',
  design: '方案设计',
  analysis: '事实/分析不足',
  task_plan: '任务拆分或依赖',
  goal: '目标本身',
  environment: '执行通道或模型源'
};

export interface CycleProgress {
  fingerprint: string;
  repeated: number;
  criterionStalled: boolean;
  /** 未满足标准集合连续不变的轮数（0＝这一轮与上一轮不同）。 */
  criteriaStreak?: number;
  /** 未满足标准的集合签名，供下一轮比对。 */
  criterionKey?: string;
  /** 本轮采用的重复阈值：配置只在这一处，判定口径不再散在调用点。 */
  repeatLimit?: number;
  /** 本轮采用的标准停滞阈值，与 repeatLimit 同理由随进展落进事件（M3-2 的回退开关）。 */
  criteriaLimit?: number;
  /** 本份进展属于哪一版目标；旧事件没有这个字段，不能拿它给新版本作证。 */
  goalVersion?: number;
  /** 当前验收项进展的稳定签名，用于核对这一轮到底有没有项内改善。 */
  progressKey?: string;
  /** 当前各验收项的可核验进展（产物、失败检查、结构化测试失败数）。 */
  criteria?: CriterionProgressValue[];
  /** 每个验收项历史最佳值；只做单调比较，不用原始输出或文件哈希冒充进展。 */
  bestCriteria?: CriterionProgressValue[];
  /** 当前值相对历史最佳的差值与改善标记。 */
  criterionDeltas?: CriterionProgressDelta[];
  /** 本轮发生单调改善的验收项 id。 */
  improvedCriteria?: string[];
  /** 本轮项内进展是否足以否定空转；只来自上面的可核验增量。 */
  progressAdvanced?: boolean;
  /** 同一目标版本下，历史上已由“验证通过”的报告确认过的改动路径。 */
  verifiedChangedPaths?: string[];
  /** 本轮首次出现且验证通过的改动路径；重复改同一文件不再算新进展。 */
  novelVerifiedPaths?: string[];
  /** 给人看的一句进展摘要；没有可识别增量时为空。 */
  progressSummary?: string;
  /**
   * 连续被判定为空转的轮数（0＝这一轮有前进）。
   *
   * 需要单独记：只看指纹重复数，重做计划后仍然原地打转的任务会每轮都得到同一个
   * 「REPLAN」，等于把同一件事反复交给模型却不看它有没有改。有了这个数，第二连续
   * 空转就能改口为停下等人。
   */
  noProgressStreak?: number;
}

/**
 * 一个验收项的进展观测。
 *
 * 只收能跨轮稳定比较的量：已核验产物数、同一条件下失败检查数、
 * 可识别测试框架报告的结构化失败数。没有产物路径时就不拿文件哈希凑数。
 */
export interface CriterionProgressValue {
  criterionId: string;
  goalVersion: number;
  description: string;
  /** 标准明确点名的产物总数；没有点名路径时为 0。 */
  artifactTotal: number;
  /** 到当前轮为止已由真实写入选出、且验证成立并核对的产物数。 */
  verifiedArtifacts: number;
  /** 当前轮与该验收项关联的 FAILED 证据条数。 */
  failedChecks: number;
  /** 可识别的结构化测试失败数；无法可靠解析时为 null，绝不猜。 */
  failedTests: number | null;
  /** 产生 failedTests 的同一测试条件键；换命令后不比较失败数。 */
  failedTestsKey: string | null;
}

/** 当前值相对历史最佳的差值与改善结论。负的失败数差值表示改善。 */
export interface CriterionProgressDelta {
  criterionId: string;
  goalVersion: number;
  description: string;
  verifiedArtifactsBefore: number;
  failedChecksBefore: number;
  failedTestsBefore: number | null;
  artifactDelta: number;
  failedChecksDelta: number;
  failedTestsDelta: number | null;
  improved: boolean;
}

export const EMPTY_CYCLE_PROGRESS: CycleProgress = {
  fingerprint: '',
  repeated: 0,
  criterionStalled: false
};

/** 空转阈值默认值：同一证据指纹重复 2 轮、未满足标准集合停滞 2 轮，都算这一轮没有前进。 */
export const DEFAULT_NO_PROGRESS_REPEAT_LIMIT = 2;
export const DEFAULT_NO_PROGRESS_CRITERIA_LIMIT = 2;

export interface CycleNoProgressLimits {
  repeatLimit: number;
  criteriaLimit: number;
}

/**
 * 读用户配的阈值（M3-2 的回退开关）。
 *
 * 配置文件里可能是任意 JSON、缺字段、写 0、写字符串：非正整数一律回到默认值而不是
 * 「0＝永远判空转」或「NaN＝永远不判」——阈值参与的是 `>=` 比较，脏值会让空转判定
 * 变成一个静默失效或静默失控的开关。
 */
export function cycleNoProgressLimits(raw: unknown): CycleNoProgressLimits {
  const record = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const positive = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
  return {
    repeatLimit: positive(record.repeatLimit, DEFAULT_NO_PROGRESS_REPEAT_LIMIT),
    criteriaLimit: positive(record.criteriaLimit, DEFAULT_NO_PROGRESS_CRITERIA_LIMIT)
  };
}

/**
 * 阈值的取值优先级：环境变量 > 配置文件 > 默认值（与 context-manager 开关同一套规则）。
 *
 * 环境变量写成 `3` 或 `3,4`：前者两阈值同值，后者依次是 repeatLimit、criteriaLimit。
 * 需要只调其中一个时用配置文件。写错的值不当成「关掉判定」——解析失败就退回下一档，
 * 因为空转判定是省轮次预算的那道闸，静默失效比误触发更难发现。
 */
export function resolveNoProgressLimits(input: { env?: unknown; config?: unknown }): CycleNoProgressLimits {
  const fallback = cycleNoProgressLimits(input.config);
  const text = typeof input.env === 'string' ? input.env.trim() : '';
  if (!text) return fallback;
  const parts = text.split(',').map(item => item.trim()).filter(Boolean);
  if (parts.length === 0 || parts.length > 2) return fallback;
  const numbers = parts.map(item => Number(item));
  if (numbers.some(item => !Number.isInteger(item) || item <= 0)) return fallback;
  const [repeatLimit, criteriaLimit] = numbers;
  return {
    repeatLimit: repeatLimit ?? fallback.repeatLimit,
    criteriaLimit: criteriaLimit ?? repeatLimit ?? fallback.criteriaLimit
  };
}

export interface CycleDecisionInput {
  /** 没有目标契约就是没有：不传而不是塞一个 DRAFT 假装契约存在。 */
  goalStatus?: GoalContractStatus;
  goalFit?: GoalFitAssessment | null;
  delivery: DeliveryState;
  review: { needsFix: boolean; blockingIssues: number; unresolved: number };
  budget: {
    atMaxRounds: boolean;
    roundUsed?: number;
    roundLimit?: number | null;
    /** `budgetStateOf().exceeded`：到底是哪几条维度见底，判定只转述不重算。 */
    exceeded?: BudgetDimension[];
    /** `canOpenRound().reason`，形如「轮数 3/3，模型调用 9/4」——直接给人看。 */
    note?: string;
  };
  task: { cancelled?: boolean; blockedReason?: string };
  progress: CycleProgress;
  diagnosis: CycleDiagnosis;
  /**
   * 空转的原因分类（`deriveNoProgressCause` 的产物）。
   *
   * 只在 `isNoProgress(progress)` 为真时参与判定；不传时按「重复调用」处理——
   * 拿不到分类事实的最保守解释就是「这一轮做的事和上一轮一样」。
   */
  noProgressCause?: CycleNoProgressCause;
  /** 任务级仍未通过的检查；停止理由必须写出业务原因。 */
  unresolvedChecks?: readonly string[];
  /**
   * 执行层已经算出的硬闸门。
   *
   * 放进输入而不是留在调用点，是为了「只有一个判定出口」这条目标真的成立：
   * 这几条一旦留在 orchestrator 里另判一次，就又是第二套决策——而且是最难查的那种，
   * 因为事件里记的是纯函数给的标签，实际走的却是本地分支。
   */
  gates?: {
    /** 报告自述完成，但没有任何可核对的交付证据（`hasGenuineDelivery()` 为假）。 */
    deliveryUnconfirmed?: boolean;
    /** 桌面动作链未收口（Computer Use 窗口还开着）。 */
    desktopOpen?: boolean;
    staleVerificationReasons?: readonly string[];
    /** 自动修复已停：两轮之间没有任何新事实、评审也没提新问题。 */
    repairBlocked?: boolean;
    /** 修复闸门给出的原话；没有这句，界面只能看到「等待用户」而不知道卡在哪。 */
    repairBlockedReason?: string;
    /** 风险/未验证已被接受（完全权限或用户点过「接受未验证」），出口不再丢回给人点。 */
    risksAccepted?: boolean;
    /** 目标缺少证据，但当前来源/权限没有工具能观测；再开一轮只会重复同一缺口。 */
    evidenceUnavailableReason?: string;
    /**
     * 本轮全量测试失败属于目标允许的阶段待续（定向测试已通过）。
     * 它仍是报告事实，但不构成本轮实现缺陷。
     */
    stagedVerification?: boolean;
  };
}

export interface CycleDecisionResult {
  decision: CycleDecisionType;
  reason: string;
  targetStage: GceCycleStage;
  /** 这一步是否停在人这里——与 `nextAction === 'stop_and_wait'` 同源。 */
  requiresUser: boolean;
  nextAction: CycleNextAction;
  /** 命中空转判定时的原因分类；其它判定为 null（没有分类就不写，不拿默认值冒充）。 */
  noProgressCause: CycleNoProgressCause | null;
}

/**
 * 判定落点的中文说法。放在纯函数侧而不是各组件里手抄：任务卡与结果面板要写同一句话，
 * 两处各列一份迟早会跟 `CycleNextAction` 的成员对不上。
 */
export const CYCLE_NEXT_ACTION_TEXT: Record<CycleNextAction, string> = {
  finish_completed: '按完成收尾',
  open_next_round: '开下一轮',
  stop_and_wait: '停下等你决定',
  pause_budget: '预算用尽，暂停等你追加预算或收口',
  fail_delivery: '交付不成立，判失败',
  abort: '终止'
};

const USER_GATE: readonly GoalContractStatus[] = [
  'DRAFT',
  'UNDERSTANDING',
  'CLARIFYING',
  'READY_FOR_CONFIRMATION',
  'CHANGE_PROPOSED',
  'BLOCKED'
];

function stageFor(decision: CycleDecisionType): GceCycleStage {
  switch (decision) {
    case 'REPAIR': return 'IMPLEMENTATION';
    case 'REPLAN': return 'PLANNING';
    case 'REDESIGN': return 'DESIGN';
    case 'REANALYZE': return 'ANALYSIS';
    case 'CLARIFY_GOAL':
    case 'CHANGE_PROPOSED': return 'GOAL_REASONING';
    case 'FAIL_DELIVERY': return 'CONCLUSION';
    case 'COMPLETE':
    case 'ABORT': return 'NEXT_DECISION';
    case 'CONTINUE':
    case 'WAIT_USER':
    case 'PAUSE':
    case 'BLOCKED':
    default: return 'NEXT_DECISION';
  }
}

/** 标签 → 可执行落点。 */
function nextActionOf(decision: CycleDecisionType): CycleNextAction {
  switch (decision) {
    case 'COMPLETE': return 'finish_completed';
    case 'FAIL_DELIVERY': return 'fail_delivery';
    case 'ABORT': return 'abort';
    case 'PAUSE': return 'pause_budget';
    case 'REPAIR':
    case 'REPLAN':
    case 'REDESIGN':
    case 'REANALYZE':
    case 'CONTINUE': return 'open_next_round';
    case 'WAIT_USER':
    case 'CLARIFY_GOAL':
    case 'CHANGE_PROPOSED':
    case 'BLOCKED':
    default: return 'stop_and_wait';
  }
}

function result(
  decision: CycleDecisionType,
  reason: string,
  nextAction?: CycleNextAction,
  noProgressCause?: CycleNoProgressCause
): CycleDecisionResult {
  const action = nextAction ?? nextActionOf(decision);
  return {
    decision,
    reason,
    targetStage: stageFor(decision),
    // 「要不要人」跟着落点走，不跟着标签走：同样是 BLOCKED，版本链冲突是停下等人，
    // 预算见底在 M3-3 之前是把任务判死（那种根本没有人可等）——按标签判必然错一边。
    // 现在两个停手落点都要人：`stop_and_wait` 等决定，`pause_budget` 等追加预算或收口。
    requiresUser: action === 'stop_and_wait' || action === 'pause_budget',
    nextAction: action,
    noProgressCause: noProgressCause ?? null
  };
}

/**
 * 唯一的周期判定出口。
 *
 * 判定顺序（每条都是「不这样就会错下去」）：
 * 取消 > 外部阻塞 > 目标契约未就绪 > 环境不满足 > 连续无进展 > 修复闸门 > 无契约时的
 * 交付证据 > 评审 > 验证 > 桌面收口 > 目标符合度 > 预算兜底 > 完成。
 *
 * 预算为什么排在各条「要再开一轮」的判定里而不是最前：正好用完最后一轮把目标做完的任务，
 * 结论是完成；反过来，任何还需要再开一轮的路径在预算见底时都必须落到 `pause_budget`，
 * 而不是悄悄多跑一轮，也不能顺手判死（`failed` 是终态，用户加完预算接不回去）。`advance()` 就是这个兜底。
 */
export function decideCycleAction(input: CycleDecisionInput): CycleDecisionResult {
  const gates = input.gates ?? {};
  /** 已接受未验证/风险（完全权限档）：出口不再丢回给人点。 */
  const autoAdvance = gates.risksAccepted === true;

  /** 需要再开一轮的判定：预算见底时改口为 `PAUSE` + `pause_budget`，等人追加预算而不是判死。 */
  const advance = (
    decision: CycleDecisionType,
    reason: string,
    noProgressCause?: CycleNoProgressCause
  ): CycleDecisionResult => {
    if (input.budget.atMaxRounds || (input.budget.exceeded?.length ?? 0) > 0) {
      const spent = (input.budget.exceeded ?? []).length > 0
        ? (input.budget.exceeded as BudgetDimension[]).map(dim => BUDGET_DIMENSION_TEXT[dim]).join('、')
        // 老调用方只给布尔：按最靠近的那条维度说，不把「预算已用尽」写成没根据的清单。
        : BUDGET_DIMENSION_TEXT.rounds;
      return result(
        'PAUSE',
        `预算已用尽（${spent}${input.budget.note ? ` ${input.budget.note}` : ''}）：再开一轮本身就是超限动作，`
        + `任务暂停等你追加预算或选择收口。本来要做的是：${reason}${gateNote}`,
        'pause_budget',
        noProgressCause
      );
    }
    // 开下一轮不是「停在人这里」：目标契约的话只属于真正等人的出口
    // （WAIT_USER / 预算暂停），否则用户明明已经写了任务，界面却还在说
    // 「目标契约还未确认」，读起来像流程卡住了（2026-12-03 真机）。
    return result(decision, reason, undefined, noProgressCause);
  };

  if (input.task.cancelled) return result('ABORT', '用户取消或终止');

  if (input.task.blockedReason) {
    return result('BLOCKED', `外部阻塞：${input.task.blockedReason}`);
  }

  if (input.goalStatus && USER_GATE.includes(input.goalStatus)) {
    if (input.goalStatus === 'BLOCKED') return result('BLOCKED', '目标契约被阻塞');
    if (input.goalStatus === 'CHANGE_PROPOSED') return result('CHANGE_PROPOSED', '目标变更等待用户确认');
    return result('CLARIFY_GOAL', `目标契约未就绪：${input.goalStatus}`);
  }

  /** 走到这里契约仍未建立（未就绪的状态已在上面返回）：任何「停在人这里」的出口都要点名它。 */
  const gateNote = input.goalStatus ? '' : '；目标契约还未确认，需要先确认目标';

  if (gates.evidenceUnavailableReason) {
    return result(
      'WAIT_USER',
      `${gates.evidenceUnavailableReason}；停止同一缺口的自动续轮，等待可用来源、权限或用户补充现成证据${gateNote}`
    );
  }

  // 环境类问题只能停在这里：换通道、换源是用户的决定，模型重试不会让源出现。
  if (input.diagnosis === 'environment') {
    return result('WAIT_USER', `执行通道或模型源不满足，需要调整配置后重试${gateNote}`);
  }

  // 完成优先于空转：目标已经满足、验证通过、交付有证据且评审无待修时，
  // 恢复/重放看到的历史“未满足集合没变化”不能再把任务拖回下一轮。
  // 现场反例：报告已落盘但收口判定前崩溃，重启后按历史进展重算命中
  // 「连续无进展」，一个已经做完的任务被开了额外执行轮或停在 stop_and_wait。
  if (
    input.goalFit?.fit === 'MET' &&
    input.delivery.verification === 'PASSED' &&
    !gates.deliveryUnconfirmed &&
    !gates.desktopOpen &&
    !input.review.needsFix &&
    input.review.blockingIssues === 0 &&
    input.review.unresolved === 0
  ) {
    return result('COMPLETE', '执行、验证和目标标准均已满足');
  }

  if (isNoProgress(input.progress)) {
    const cause = input.noProgressCause ?? 'repeated_call';
    const streak = input.progress.noProgressStreak ?? 1;
    // 理由只写事实里真有的东西：指纹重复触发的空转和「证据换了但目标没前进」是两回事，
    // 混成一句「同一证据重复 N 轮」会让后面核对的人对不上事件里的计数。
    const evidencePart = input.progress.repeated > 0
      ? `同一批证据已连续 ${String(input.progress.repeated + 1)} 轮没有变化`
      : '这一轮采到了不一样的证据，但未满足的标准一条也没变';
    const unresolved = input.unresolvedChecks ?? [];
    const unresolvedPart = unresolved.length > 0
      ? `；仍未通过：${unresolved.slice(0, 3).join('；')}${unresolved.length > 3 ? `；另有 ${String(unresolved.length - 3)} 项` : ''}`
      : '';
    const factsLine =
      `连续无进展（原因分类：${CYCLE_NO_PROGRESS_CAUSE_TEXT[cause]}，这是连续第 ${String(streak)} 轮）：${evidencePart}` +
      `${input.progress.criterionStalled ? `；未满足的标准集合连续 ${String(input.progress.criteriaStreak ?? 0)} 轮没有变化` : ''}` +
      `；诊断指向${CYCLE_DIAGNOSIS_TEXT[input.diagnosis]}${unresolvedPart}`;
    // 任务书 M3-2：判定无进展时只许两种出口——重做计划（换手段）或停下等人，绝不再把
    // 同一批调用 EXECUTE 一遍。原来这里按诊断直接出 REDESIGN / REANALYZE，两条都落
    // open_next_round，等于「明知在空转还继续执行」；诊断信息不丢，改写在理由里。
    // 缺权限不给自动重规划的机会：重试不会让授权出现（与 AGENTS.md §9.1 同一个理由）。
    // 其余分类先给一次「必须换个做法」的重规划；连续第二次仍空转，说明重规划也没换来
    // 新事实，再跑只是烧轮次预算，交回给人。
    const byPermission = cause === 'missing_permission';
    if (byPermission || streak >= 2) {
      return result(
        'WAIT_USER',
        `${factsLine}；${byPermission
          ? '这一步只有用户能解除（授权或审批），停止自动循环'
          : '重做计划后仍未出现新事实，停止自动循环等待用户决定'}${gateNote}`,
        undefined,
        cause
      );
    }
    return advance(
      'REPLAN',
      `${factsLine}；下一轮必须先改变计划与手段（换验证方式、换工具，或把范围缩到一条未满足的标准上），不得重复同样的调用`,
      cause
    );
  }

  // 修复闸门：两轮之间没有任何新事实、评审也没提新问题，就到此为止。
  // 收尾还是等人，取决于风险是否已被接受——两种情况给出不同标签，不再共用一个 WAIT_USER。
  if (gates.repairBlocked) {
    const why = gates.repairBlockedReason ?? '两轮之间没有出现任何新证据';
    return autoAdvance
      ? result('COMPLETE', `自动修复已停：${why}；按未验证交付如实收尾`, 'finish_completed')
      : result('WAIT_USER', `自动修复已停：${why}${gateNote}`);
  }

  const goalFit = input.goalFit ?? null;

  // 评审、验证、桌面收口是「这一轮有没有把活干完」的证据，与有没有目标契约无关，只判一次。
  if (input.review.needsFix || input.review.blockingIssues > 0 || input.review.unresolved > 0) {
    return advance('REPAIR', '存在待修或未解决评审问题');
  }

  if (input.delivery.verification === 'FAILED') {
    return advance(
      diagnosisSplit(input.diagnosis, 'REPAIR'),
      input.diagnosis === 'design'
        ? '验证失败且设计不成立'
        : input.diagnosis === 'analysis'
          ? '验证失败且事实依据不足'
          : '验证未通过，进入修复'
    );
  }

  if (gates.desktopOpen) return advance('REPAIR', '桌面动作链未收口，Computer Use 窗口仍在等待');

  const staleReasons = gates.staleVerificationReasons ?? [];
  if (staleReasons.length > 0 && !gates.deliveryUnconfirmed && input.delivery.verification !== 'PASSED' && !gates.risksAccepted) {
    return advance('REPAIR', `补跑过期检查：${staleReasons.join('；')}`);
  }

  // 没有目标契约（老任务或还没建契约）：只按交付证据判定，不伪造一个符合度出来当依据。
  if (!goalFit) {
    if (input.delivery.execution === 'COMPLETED') {
      if (gates.deliveryUnconfirmed) {
        return result('FAIL_DELIVERY', '报告声明完成，但计划里的检查没有落到可核对的验证结论');
      }
      // 执行结束不等于验证通过：证据过期/缺项时不能直接 COMPLETE，
      // 与 MET 分支同一口径（真机 2026-12-08：测试过期仍 completed）。
      if (input.delivery.verification !== 'PASSED' && !gates.risksAccepted) {
        return result(
          'WAIT_USER',
          `执行已结束，但验证${input.delivery.verification === 'UNVERIFIED' ? '未执行' : '未通过'}：待补证或由你接受缺口`
        );
      }
      return result('COMPLETE', '执行与验证均已完成（无目标契约，按交付证据判定）');
    }
    if (input.delivery.execution === 'FAILED') return advance('REPAIR', '执行失败，进入修复');
    return result('WAIT_USER', `执行尚未收口，需要用户确认${gateNote}`);
  }

  // 这一轮本身是否干净：执行完成、验证通过（或目标允许的阶段待续）、
  // 评审无待修、桌面收口、没有过期证据。满足时就事论事：GAP 只代表
  // 目标还有后续工作，不代表本轮实现有缺陷。
  const roundClean = (
    input.delivery.execution === 'COMPLETED'
    // partial 报告 + 目标允许的阶段待续：本轮阶段工作已经完成，只是全量基线
    // 还要等后续组降下来。不能因为报告状态是 partial 就判成 REPAIR。
    || (gates.stagedVerification === true && input.delivery.execution === 'PENDING')
  )
    && (input.delivery.verification === 'PASSED' || gates.stagedVerification === true)
    && !gates.deliveryUnconfirmed
    && !gates.desktopOpen
    && !input.review.needsFix
    && input.review.blockingIssues === 0
    && input.review.unresolved === 0
    && (gates.stagedVerification === true || (input.unresolvedChecks?.length ?? 0) === 0)
    && staleReasons.length === 0;

  if (goalFit.fit === 'GAP') {
    if (input.diagnosis === 'goal') return result('CLARIFY_GOAL', '目标本身存在歧义或不可行');
    // 当前轮已完成且没有失败证据时，GAP 是“还没轮到的活”，开下一轮继续，
    // 不是 REPAIR。真正失败、评审待修、桌面未收口与过期检查都在前面拦过。
    if (roundClean && (input.diagnosis === 'none' || input.diagnosis === 'implementation')) {
      return advance(
        'CONTINUE',
        `本轮已完成并通过目标允许的检查；目标仍有 ${String(goalFit.unmet)} 项未满足，开下一轮继续推进`
      );
    }
    const gapReason =
      input.diagnosis === 'analysis'
        ? '目标缺口来自事实/分析不足'
        : input.diagnosis === 'design'
          ? '现有设计无法满足成功标准'
          : input.diagnosis === 'task_plan'
            ? '任务拆分/依赖无法覆盖目标'
            : input.diagnosis === 'implementation'
              ? '实现存在明确缺陷'
              : `目标存在 ${String(goalFit.unmet)} 项未满足标准`;
    if (input.diagnosis === 'none' && !autoAdvance) {
      return result(
        'WAIT_USER',
        `目标未达成：${gapReason}；需要确认下一轮计划（批准计划或提高权限后可自动推进）${gateNote}`
      );
    }
    return advance(diagnosisSplit(input.diagnosis, 'REPAIR'), gapReason);
  }

  if (goalFit.fit === 'WITH_RISKS') {
    return autoAdvance
      ? result('COMPLETE', '已接受带风险/未验证交付，如实带风险收尾', 'finish_completed')
      : result('WAIT_USER', `仅带风险达成，需用户确认是否接受${gateNote}`);
  }

  if (goalFit.fit === 'MET') {
    if (input.delivery.verification !== 'PASSED') {
      return result('WAIT_USER', `目标标准已满足，但验证状态未通过，需人工确认${gateNote}`);
    }
    if (gates.deliveryUnconfirmed) {
      return result('FAIL_DELIVERY', '标准判为已满足，但没有任何可核对的交付证据支撑这次完成');
    }
    return result('COMPLETE', '执行、验证和目标标准均已满足');
  }

  if (goalFit.fit === 'PARTIAL') {
    // 需要人拍板的东西在前面都已经返回了（环境、权限、预算、空转、修复闸门、契约未确认）。
    // 走到这里只剩「目标还差实现或还差证据」——那是下一轮的活，不是等人的理由。真机上
    // 「本轮先读盘拿 sha256、下一轮才改」是写任务的常态首轮形态（2026-11-28 P0-D 四类任务
    // 全部如此），把 PARTIAL 一律停成等人，无人值守每个写任务都要人点一次才进得了改动轮。
    // 刹车是空转判定（未满足标准集合连续 N 轮不变）与轮数预算，两条都在上面拦。
    return advance(
      // 走到这里，评审、真实验证失败和过期证据都已在前面处理；剩余的 PARTIAL
      // 是“计划里的后续工作尚未完成/证据尚未产生”，不是修复结论。默认继续执行，
      // 只有诊断明确指向设计、分析或计划时才转对应阶段。
      diagnosisSplit(input.diagnosis, 'CONTINUE'),
      `目标还差证据：${String(goalFit.unverified)} 项未验证、${String(goalFit.partial)} 项部分满足，开下一轮补齐`
    );
  }

  if (goalFit.fit === 'UNKNOWN') {
    return result('WAIT_USER', `目标符合度无法判定，需补充目标或证据${gateNote}`);
  }

  return result('CONTINUE', '继续当前阶段');
}

/** 诊断决定「修哪一层」；没有诊断时按最靠近的实现层处理。 */
function diagnosisSplit(diagnosis: CycleDiagnosis, fallback: CycleDecisionType): CycleDecisionType {
  if (diagnosis === 'design') return 'REDESIGN';
  if (diagnosis === 'analysis') return 'REANALYZE';
  if (diagnosis === 'task_plan') return 'REPLAN';
  return fallback;
}

/** 旧四出口兼容：新决策不应被压成错误的 complete/repair。 */
export function legacyDecisionOf(
  decision: CycleDecisionType
): 'complete' | 'repair' | 'fail_budget' | 'fail_delivery' | 'observe' {
  switch (decision) {
    case 'COMPLETE': return 'complete';
    case 'REPAIR': return 'repair';
    case 'FAIL_DELIVERY': return 'fail_delivery';
    case 'BLOCKED':
    case 'PAUSE':
    case 'WAIT_USER':
    case 'CLARIFY_GOAL':
    case 'CHANGE_PROPOSED':
    case 'ABORT':
      return 'observe';
    case 'REPLAN':
    case 'REDESIGN':
    case 'REANALYZE':
    case 'CONTINUE':
    default:
      return 'observe';
  }
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)])
    );
  }
  return value;
}

/** 稳定指纹：键排序、数组保序；只用于去重/回归，不作为业务 ID。 */
export function cycleFingerprint(value: unknown): string {
  return JSON.stringify(canonical(value));
}

export function detectNoProgress(input: {
  previous: CycleProgress | null;
  fingerprint: string;
  criterionKey: string;
  /** 本份观测对应的目标版本；与上一轮不同则显式重置项内最佳值。 */
  goalVersion?: number;
  /** 当前各验收项的进展观测；老调用方不传时保持原判定。 */
  criteria?: readonly CriterionProgressValue[];
  /** 当前报告验证通过时由应用回读到的改动路径；未验证的路径不能算进展。 */
  verifiedChangedPaths?: readonly string[];
  /** 同一证据指纹连续重复几轮算空转；调大即等效关闭这条判定。 */
  repeatLimit?: number;
  /** 未满足标准集合连续几轮不变算停滞；调大即等效关闭这条判定。 */
  criteriaLimit?: number;
}): CycleProgress {
  const previous = input.previous ?? EMPTY_CYCLE_PROGRESS;
  const repeatLimit = input.repeatLimit ?? DEFAULT_NO_PROGRESS_REPEAT_LIMIT;
  const criteriaLimit = input.criteriaLimit ?? DEFAULT_NO_PROGRESS_CRITERIA_LIMIT;
  // 上一份事件没有版本字段时只为 v1 兼容；v2 起一律视为版本变化并重置。
  const legacyV1 = input.goalVersion === 1 && previous.goalVersion === undefined;
  const versionChanged = input.goalVersion !== undefined
    && !legacyV1
    && input.goalVersion !== previous.goalVersion;
  const sameEvidence = !versionChanged
    && Boolean(input.fingerprint)
    && previous.fingerprint === input.fingerprint;
  const comparableBest = !versionChanged;
  const bestBefore = new Map<string, CriterionProgressValue>();
  if (comparableBest) {
    for (const item of previous.bestCriteria ?? previous.criteria ?? []) {
      bestBefore.set(criterionProgressKey(item), item);
    }
  }
  const criteria = [...(input.criteria ?? [])].map(item => ({ ...item }));
  const normalizedChangedPaths = [...new Set(
    (input.verifiedChangedPaths ?? [])
      .map(normalizeChangedPath)
      .filter((path): path is string => path !== null)
  )].sort();
  const seenChangedPaths = new Set(
    versionChanged ? [] : (previous.verifiedChangedPaths ?? [])
  );
  const novelVerifiedPaths = normalizedChangedPaths.filter(path => !seenChangedPaths.has(path));
  for (const path of normalizedChangedPaths) seenChangedPaths.add(path);
  const bestCriteria: CriterionProgressValue[] = [];
  const criterionDeltas: CriterionProgressDelta[] = [];
  for (const current of criteria) {
    const before = bestBefore.get(criterionProgressKey(current));
    const best = before
      ? {
          ...current,
          artifactTotal: Math.max(before.artifactTotal, current.artifactTotal),
          verifiedArtifacts: Math.max(before.verifiedArtifacts, current.verifiedArtifacts),
          failedChecks: Math.min(before.failedChecks, current.failedChecks),
          failedTests: current.failedTestsKey
            ? minimumNullable(before.failedTests, current.failedTests)
            : before.failedTests,
          failedTestsKey: current.failedTestsKey ?? before.failedTestsKey
        }
      : { ...current };
    bestCriteria.push(best);
    const artifactDelta = current.verifiedArtifacts - (before?.verifiedArtifacts ?? current.verifiedArtifacts);
    const failedChecksDelta = current.failedChecks - (before?.failedChecks ?? current.failedChecks);
    const testConditionSame = Boolean(
      before
      && before.failedTestsKey
      && before.failedTestsKey === current.failedTestsKey
    );
    const comparableBefore = testConditionSame ? before : undefined;
    const failedTestsDelta = comparableBefore
      && comparableBefore.failedTests !== null
      && current.failedTests !== null
      ? current.failedTests - comparableBefore.failedTests
      : null;
    if (current.failedTestsKey && !testConditionSame) {
      best.failedTests = current.failedTests;
      best.failedTestsKey = current.failedTestsKey;
    }
    criterionDeltas.push({
      criterionId: current.criterionId,
      goalVersion: current.goalVersion,
      description: current.description,
      verifiedArtifactsBefore: before?.verifiedArtifacts ?? current.verifiedArtifacts,
      failedChecksBefore: before?.failedChecks ?? current.failedChecks,
      failedTestsBefore: before?.failedTests ?? current.failedTests,
      artifactDelta,
      failedChecksDelta,
      failedTestsDelta,
      improved: artifactDelta > 0 || failedChecksDelta < 0 || (failedTestsDelta !== null && failedTestsDelta < 0)
    });
  }
  const improvedCriteria = criterionDeltas
    .filter(item => item.improved)
    .map(item => item.criterionId);
  // 完成一个从未交付过的新文件，本身就是可核对的工程进展；只比较“整个目标是否
  // 已满足”会让 F001→F006 这种逐模块任务在第一组检查点前被误停。重复改写同一
  // 路径不计，未验证的改动由调用方过滤，不允许拿无关新文件洗掉空转。
  const progressAdvanced = improvedCriteria.length > 0 || novelVerifiedPaths.length > 0;
  const sameCriteria = !progressAdvanced
    && Boolean(input.criterionKey)
    && previous.criterionKey === input.criterionKey;
  const repeated = sameEvidence ? previous.repeated + 1 : 0;
  const criteriaStreak = sameCriteria ? (previous.criteriaStreak ?? 0) + 1 : 0;
  // 判定口径与 `isNoProgress` 必须同源，否则「进展状态说空转、决策函数说没空转」。
  const noProgress = !progressAdvanced && (repeated >= repeatLimit || criteriaStreak >= criteriaLimit);
  return {
    fingerprint: input.fingerprint,
    criterionKey: input.criterionKey,
    ...(input.goalVersion !== undefined ? { goalVersion: input.goalVersion } : {}),
    repeated,
    criteriaStreak,
    // 两个阈值都跟着进展一起落进事件：判定口径从此可核对、可重放，重启或改配置后
    // 回头看这条判定仍然说得出「当时用的是重复 2 轮就停」。
    repeatLimit,
    criteriaLimit,
    criterionStalled: criteriaStreak >= criteriaLimit,
    noProgressStreak: noProgress ? (previous.noProgressStreak ?? 0) + 1 : 0,
    verifiedChangedPaths: [...seenChangedPaths].sort(),
    ...(novelVerifiedPaths.length > 0 ? { novelVerifiedPaths } : {}),
    ...(criteria.length > 0
      ? {
          progressKey: cycleFingerprint(criteria),
          criteria,
          bestCriteria,
          criterionDeltas,
          improvedCriteria,
          progressAdvanced,
          ...(progressAdvanced
            ? {
                progressSummary:
                  criterionProgressSummary(criterionDeltas)
                  || `新增已验证改动路径 ${String(novelVerifiedPaths.length)} 个：${
                    novelVerifiedPaths.slice(0, 5).join('、')
                  }${novelVerifiedPaths.length > 5 ? '…' : ''}`
              }
            : {})
        }
      : {})
  };
}

function normalizeChangedPath(value: string): string | null {
  const path = value
    .trim()
    .replaceAll('\\', '/')
    .replace(/\/+/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
  return path && path !== '.' ? path : null;
}

/** 判定「这一轮是不是空转」的口径：重复轮数阈值 + 标准集合停滞都来自同一份进展状态。 */
export function isNoProgress(progress: CycleProgress): boolean {
  return progress.progressAdvanced !== true
    && (progress.repeated >= (progress.repeatLimit ?? 2) || progress.criterionStalled);
}

/**
 * 仍未满足的标准集合签名。
 *
 * 用它而不是证据指纹判停滞：证据可以每轮都换（改了文件、跑了新命令），但只要
 * UNMET/PARTIAL/UNVERIFIED 的集合连续两轮一模一样，目标就没有前进。
 */
export function openCriteriaKey(contract: GoalContract | null | undefined): string {
  if (!contract) return '';
  return cycleFingerprint(
    contract.criteria
      .filter(item =>
        item.status === 'PENDING'
        || item.status === 'UNMET'
        || item.status === 'PARTIAL'
        || item.status === 'UNVERIFIED'
      )
      .map(item => ({
        goalVersion: item.goalVersion ?? contract.goalVersion ?? 1,
        criterionId: item.criterionId,
        description: item.description.trim()
      }))
      .sort((left, right) =>
        `${left.goalVersion}:${left.criterionId}:${left.description}`
          .localeCompare(`${right.goalVersion}:${right.criterionId}:${right.description}`)
      )
  );
}

function criterionProgressKey(item: Pick<CriterionProgressValue, 'goalVersion' | 'criterionId'>): string {
  return `${String(item.goalVersion)}:${item.criterionId}`;
}

function minimumNullable(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  if (right === null) return left;
  return Math.min(left, right);
}

function samePath(left: string, right: string): boolean {
  const normalize = (value: string): string =>
    value.trim().replaceAll('\\', '/').replace(/\/+/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const a = normalize(left);
  const b = normalize(right);
  // 只认同一个工作区相对路径。不能用 basename/后缀合并：`out.json` 与
  // `src/out.json` 是两个产物，否则改错文件也会被当成目标产物进展。
  return a.length > 0 && a === b;
}

/**
 * 从测试输出中读取可识别的结构化失败数。
 *
 * 只认测试框架明确输出的数字（Node test 的 `ℹ fail N`、Jest/Vitest/pytest
 * 的 `N failed`、Go 的 `--- FAIL:`）。识别不到就返回 null：这一层不能把
 * “看起来像有一条失败”猜成 1，否则会把同一失败的不同文案当成进展。
 */
export function structuredTestFailureCount(report: ExecutionReport): number | null {
  const checks = report.verification?.checks;
  const steps = [...report.results];
  const isFullSuite = (command: unknown): boolean =>
    typeof command === 'string' && isFullTestCommand(command);
  const isCheckpointSuite = (command: unknown): boolean =>
    typeof command === 'string'
    && /^node\s+scripts\/record-checkpoint\.mjs(?:\s|$)/i.test(command.trim());
  let sawFullSuite = false;
  let checkpointFallback: number | null = null;
  // 全量测试优先于验收器的 checks.tests。真机一轮可以先跑 npm test，再跑
  // 两模块定向测试；前者给出 320→318 的项内进展，后者只是 fail 0。旧逻辑
  // 先读 checks.tests 的定向结果，会把同一个验收项切成不同测试条件并误停。
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    const command = typeof step.args?.command === 'string' ? step.args.command : '';
    const checkpointSuite = isCheckpointSuite(command);
    if (!isTestLikeStep(step) && !checkpointSuite) continue;
    if (!isFullSuite(command) && !checkpointSuite) continue;
    if (checkpointSuite) {
      // 检查点内部也会跑 npm test，但它是兜底而不是独立测试的替代品。
      // 先扫独立全量测试，整轮都拿不到数字时才用检查点记录。
      const count = failureCountInText(reportStepOutput(step));
      if (count !== null && checkpointFallback === null) checkpointFallback = count;
      continue;
    }
    sawFullSuite = true;
    const count = fullTestFailureCountFromStep(step, steps, index);
    if (count !== null) return count;
  }
  if (checkpointFallback !== null) return checkpointFallback;
  // 本轮存在全量测试但取不到可识别数字时，不能退回 checks.tests 的定向
  // 小套件数字。否则同一条标准会在“全量 318”和“定向 0”之间切换条件。
  if (sawFullSuite) return null;

  const direct = checks?.tests?.output || checks?.tests?.detail;
  const fromCheck = direct ? failureCountInText(direct) : null;
  if (fromCheck !== null) return fromCheck;

  const checkCommand = checks?.tests?.command?.trim();
  if (checkCommand) {
    const wanted = normalizeTestCommand(checkCommand);
    for (let index = steps.length - 1; index >= 0; index -= 1) {
      const step = steps[index];
      if (!isTestLikeStep(step)) continue;
      const command = typeof step.args?.command === 'string' ? step.args.command : '';
      if (normalizeTestCommand(command) !== wanted) continue;
      const result = step.result && typeof step.result === 'object'
        ? step.result as { stdout?: unknown; stderr?: unknown }
        : null;
      const output = [result?.stdout, result?.stderr]
        .filter((value): value is string => typeof value === 'string')
        .join('\n');
      const count = failureCountInText(output);
      if (count !== null) return count;
      const logPaths = redirectedLogPaths(command);
      if (logPaths.length === 0) continue;
      for (const later of steps.slice(index + 1)) {
        const laterCommand = typeof later.args?.command === 'string'
          ? later.args.command
          : '';
        if (!logPaths.some(logPath => laterCommand.includes(logPath))) continue;
        const laterResult = later.result && typeof later.result === 'object'
          ? later.result as { stdout?: unknown; stderr?: unknown }
          : null;
        const laterOutput = [laterResult?.stdout, laterResult?.stderr]
          .filter((value): value is string => typeof value === 'string')
          .join('\n');
        const laterCount = failureCountInText(laterOutput);
        if (laterCount !== null) return laterCount;
      }
    }
    return null;
  }

  const stepTexts: string[] = [];
  for (const step of steps.reverse()) {
    if (!isTestLikeStep(step)) continue;
    const result = step.result && typeof step.result === 'object'
      ? step.result as { stdout?: unknown; stderr?: unknown }
      : null;
    if (typeof result?.stdout === 'string') stepTexts.push(result.stdout);
    if (typeof result?.stderr === 'string') stepTexts.push(result.stderr);
  }
  for (const text of stepTexts) {
    const count = failureCountInText(text);
    if (count !== null) return count;
  }
  return null;
}

function reportStepOutput(step: ExecutionReport['results'][number]): string {
  const result = step.result && typeof step.result === 'object'
    ? step.result as { stdout?: unknown; stderr?: unknown; output?: unknown; error?: unknown }
    : null;
  return [result?.stdout, result?.stderr, result?.output, result?.error]
    .filter((value): value is string => typeof value === 'string')
    .join('\n');
}

function backgroundJobRef(step: ExecutionReport['results'][number]): {
  id: string | null;
  logPath: string | null;
} | null {
  const result = step.result && typeof step.result === 'object'
    ? step.result as { job?: unknown }
    : null;
  const job = result?.job && typeof result.job === 'object'
    ? result.job as { id?: unknown; logPath?: unknown }
    : null;
  if (!job) return null;
  const id = typeof job.id === 'string' ? job.id : null;
  const logPath = typeof job.logPath === 'string' ? job.logPath : null;
  return id || logPath ? { id, logPath } : null;
}

/**
 * 后台 `npm test` 只返回作业句柄，真实失败数在作业日志里。后续 `job.output`
 * 或 `rtk grep .../job-*.log` 才是同一轮的可核对数字；不能因为测试步骤本身
 * 没有 stdout 就把进展冲成 null，也不能去捡后面的定向小套件。
 */
function fullTestFailureCountFromStep(
  step: ExecutionReport['results'][number],
  steps: readonly ExecutionReport['results'][number][],
  index: number
): number | null {
  const direct = failureCountInText(reportStepOutput(step));
  if (direct !== null) return direct;
  const command = typeof step.args?.command === 'string' ? step.args.command : '';
  const job = backgroundJobRef(step);
  const logPaths = redirectedLogPaths(command);
  if (job?.logPath) logPaths.push(job.logPath);
  const logNames = logPaths
    .map(value => value.split('/').filter(Boolean).at(-1))
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
  for (const later of steps.slice(index + 1)) {
    const laterArgs = later.args && typeof later.args === 'object' ? later.args : {};
    const laterCommand = typeof laterArgs.command === 'string' ? laterArgs.command : '';
    const readsJob = Boolean(
      job?.id
      && (
        (later.tool === 'job.output' && laterArgs.id === job.id)
        || laterCommand.includes(job.id)
      )
    );
    const readsLog = logPaths.some(logPath => laterCommand.includes(logPath))
      || logNames.some(name => laterCommand.includes(name));
    if (!readsJob && !readsLog) continue;
    const count = failureCountInText(reportStepOutput(later));
    if (count !== null) return count;
  }
  return null;
}

function redirectedLogPaths(command: string): string[] {
  const paths = new Set<string>();
  for (const match of command.matchAll(/(?:^|\s)\d?>>?\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!value || value === '/dev/null' || value === '/dev/stdout' || value === '/dev/stderr') continue;
    paths.add(value);
  }
  return [...paths];
}

/**
 * 结构化测试失败数的条件键。
 *
 * 只有同一条测试命令下比较才有意义；从「八个失败的大套件」换到「一个失败的小套件」
 * 不是进展。没有可核对命令时返回 null，失败数只记录不参与改善判定。
 */
export function structuredTestFailureCondition(
  report: ExecutionReport,
  workspaceRoot?: string | null
): string | null {
  const checksCommand = report.verification?.checks?.tests?.command?.trim();
  // 失败数优先取自同轮真实全量测试步骤；条件键必须跟着同一来源走。验收器的
  // checks.tests 在有的回合记录完整 npm test，有的回合只记录两模块定向测试；
  // 若条件先读 checks.tests，就会出现 `checks.tests:npm test` 与
  // `test.run:<workspace>:npm test` 交替，真实 318→316→314→312→310 全被
  // 当成换了测试套件，failedTestsDelta 永远为 null 并误停长任务。
  let fullTestFallback: string | null = null;
  for (let index = report.results.length - 1; index >= 0; index -= 1) {
    const step = report.results[index];
    if (!isTestLikeStep(step)) continue;
    const args = step.args ?? {};
    const command = typeof args.command === 'string' ? args.command.trim() : '';
    if (!isFullTestCommand(command)) continue;
    const cwd = typeof args.cwd === 'string' ? args.cwd.trim() : '.';
    const condition = fullTestCondition(normalizeTestCwd(cwd, workspaceRoot), command);
    if (fullTestFallback === null) fullTestFallback = condition;
    if (fullTestFailureCountFromStep(step, report.results, index) !== null) {
      return condition;
    }
  }
  if (fullTestFallback !== null) return fullTestFallback;
  if (checksCommand && isFullTestCommand(checksCommand)) {
    // checks.tests 没有独立 cwd 字段；工作区根目录统一记作 `.`。这样同一个
    // 全量 npm/go/pytest 结果无论来自步骤还是验收器回退，都会落到同一条件键。
    return fullTestCondition('.', checksCommand);
  }
  // 定向测试的命令每轮都在换。把它的失败数当成跨轮基线，会让完成模块的
  // `fail 0` 冲掉上一次全量测试的真实失败数，随后全量 16→12 也读不出来。
  if (checksCommand) return null;
  for (const step of [...report.results].reverse()) {
    if (!isTestLikeStep(step)) continue;
    const args = step.args ?? {};
    const command = typeof args.command === 'string' ? args.command.trim() : '';
    if (!command) continue;
    const cwd = typeof args.cwd === 'string' ? args.cwd.trim() : '.';
    return `${step.tool}:${cwd}:${normalizeTestCommand(command)}`;
  }
  return null;
}

function fullTestCondition(cwd: string, command: string): string {
  return `full-test:${cwd}:${normalizeTestCommand(command)}`;
}

function normalizeTestCwd(cwd: string, workspaceRoot?: string | null): string {
  const normalized = cwd.replaceAll('\\', '/').replace(/\/+/g, '/').replace(/\/+$/, '');
  const root = typeof workspaceRoot === 'string' && workspaceRoot.trim()
    ? workspaceRoot.replaceAll('\\', '/').replace(/\/+/g, '/').replace(/\/+$/, '')
    : '';
  if (root && (normalized === root || normalized.startsWith(`${root}/`))) {
    return normalized.slice(root.length).replace(/^\/+/, '') || '.';
  }
  return normalized || (cwd.trim().startsWith('/') ? '/' : '.');
}

function isFullTestCommand(command: string): boolean {
  const value = normalizeTestCommand(command);
  if (!value) return false;
  if (/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test$/i.test(value)) return true;
  if (/^(?:npx\s+)?(?:jest|mocha)$/i.test(value)) return true;
  if (/^(?:npx\s+)?vitest\s+run$/i.test(value)) return true;
  if (/^node\s+--test(?:\s+--test-[^\s]+)*$/i.test(value)) return true;
  if (/^go\s+test(?:\s|$)/i.test(value)) {
    const parts = value.split(/\s+/).slice(2);
    // 只有 `go test ./...` 才是仓库级全量；指定包或 -run/-skip 都是子集。
    if (!parts.includes('./...')) return false;
    if (parts.some(part => /^-(?:run|skip|bench|fuzz|list)(?:=|$)/i.test(part))) return false;
    return true;
  }
  const pytest = /^(?:(?:python|python3)\s+-m\s+)?pytest(?:\s+(.*))?$/i.exec(value);
  if (pytest) {
    const args = pytest[1]?.trim().split(/\s+/).filter(Boolean) ?? [];
    // pytest 的空参数或纯全局开关代表整个测试集；文件/目录、-k/-m、
    // --ignore/--deselect 和 --maxfail 都会缩小或截断全量结果。
    return args.every(arg => arg.startsWith('-'))
      && !args.some(arg =>
        /^-[kmx]/i.test(arg)
        || /^--(?:ignore|ignore-glob|deselect|maxfail|lf|last-failed)(?:=|$)/i.test(arg)
      );
  }
  if (/^cargo\s+test(?:\s+(?:--workspace|--all|--quiet|--release|--all-features|--no-default-features))*$/i.test(value)) {
    return true;
  }
  if (/^(?:mvn|(?:\.\/)?mvnw)\s+test(?:\s+-q)?$/i.test(value)) return true;
  if (/^(?:gradle|(?:\.\/)?gradlew)\s+test(?:\s+--quiet)?$/i.test(value)) return true;
  return false;
}

function normalizeTestCommand(command: string): string {
  let value = command
    // `npm test > log; echo "$?"; grep ... log` 是合法的真实退出码取证：
    // echo 紧跟在测试之后读取 $?，后续只读日志。先去掉这段证据尾巴，
    // 再把重定向和只读管道归一成同一条 npm test。
    .replace(
      /\s*;\s*echo\s+(?:"[^"]*\$\?[^"]*"|'[^']*\$\?[^']*'|[^;]*\$\?[^;]*)(?:\s*;\s*(?:rtk\s+)?(?:grep|rg|tail|head|sed|awk|cut|sort|uniq|wc|cat|ls|stat)\b[^;]*)*\s*$/i,
      ''
    )
    .replace(
      /\s*(?:;|&&)\s*(?:echo|printf)\s+(?:(['"])[^'"]*\1|[^\s;]+)(?:\s+(?:(['"])[^'"]*\2|[^\s;]+))?\s*$/,
      tail => (/\$\?/.test(tail) ? '' : tail)
    )
    .replace(/\s+2>&1/g, '');
  const outputFilter = /^\s*(?:rtk\s+)?(?:grep|rg|tail|head|sed|awk|cut|sort|uniq|wc|cat)\b/i;
  for (;;) {
    const pipeline = firstUnquotedPipe(value);
    if (pipeline < 0 || !outputFilter.test(value.slice(pipeline + 1))) break;
    value = value.slice(0, pipeline);
  }
  // 日志重定向只是取证方式，不改变“同一条 npm test”。真机每轮把输出写到
  // /tmp/g01.log、/tmp/g02.log，旧逻辑把条件键改成不同命令，失败数 318→316
  // 也被当成换了小套件，连续三轮无明显进展后误停长任务。
  for (let index = 0; index < 4; index += 1) {
    const next = value
      .replace(/\s+\d?>\s*(?:"[^"]*"|'[^']*'|\S+)\s*$/g, '')
      .replace(/\s+\d?>&\d+\s*$/g, '')
      .trim();
    if (next === value) break;
    value = next;
  }
  return value.replace(/\s+/g, ' ').trim();
}

function firstUnquotedPipe(value: string): number {
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '|') return index;
  }
  return -1;
}

function isTestLikeStep(step: ExecutionReport['results'][number]): boolean {
  const command = typeof step.args?.command === 'string' ? step.args.command : '';
  return step.tool === 'test.run'
    || /(?:^|[\s;&|])(?:npm|pnpm|yarn|npx|node|pytest|go|cargo|mvn|gradle)\b.*(?:test|spec)|(?:jest|vitest|mocha|pytest)/i
      .test(command)
    || step.tool === 'shell.run' && /\btest\b/i.test(command);
}

function failureCountInText(text: string): number | null {
  const patterns: RegExp[] = [
    /ℹ\s*fail\s+(\d+)\b/i,
    /\bCHECKPOINT_FAILED\s*=\s*(\d+)\b/i,
    /\b(?:tests?|test files?|suites?)\s*:\s*(\d+)\s+failed\b/i,
    /\b(\d+)\s+(?:tests?|specs?)\s+failed\b/i,
    /\b(\d+)\s+failed\s*,?\s*(?:\d+\s+passed|\d+\s+skipped|$)/im,
    /\bfail(?:ed|ing)?\s*[:=]\s*(\d+)\b/i,
    /\b(\d+)\s+failing\b/i
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (!match) continue;
    const count = Number(match[1]);
    if (Number.isInteger(count) && count >= 0) return count;
  }
  const goFailures = text.match(/^\s*--- FAIL:\s+\S+/gm)?.length ?? 0;
  return goFailures > 0 ? goFailures : null;
}

/**
 * 把目标契约、全轮证据和当前报告折成逐验收项进展。
 *
 * 证据映射沿用 GoalContract：failedChecks 只数当前轮与该 Criterion 关联的
 * FAILED 链接；测试失败数只在标准接受测试/集成证据，或本轮确有针对它的
 * TEST_RESULT 链接时挂上去。没有命名产物的标准不拿文件哈希冒充产物进展。
 */
export function criterionProgressFromEvidence(input: {
  contract: GoalContract | null | undefined;
  links: readonly GoalEvidenceLink[];
  reports: readonly ExecutionReport[];
  currentReport: ExecutionReport;
  workspaceRoot?: string | null;
}): CriterionProgressValue[] {
  const contract = input.contract;
  if (!contract) return [];
  const testFailureKey = structuredTestFailureCondition(input.currentReport, input.workspaceRoot);
  const testFailures = structuredTestFailureCount(input.currentReport);
  const currentRoundFailures = input.links.filter(link =>
    link.roundId === input.currentReport.roundId
    && link.verificationStatus === 'FAILED'
  );
  const currentRoundLinks = input.links.filter(link => link.roundId === input.currentReport.roundId);
  return contract.criteria.map((criterion: GoalCriterion) => {
    const goalVersion = criterion.goalVersion ?? contract.goalVersion ?? 1;
    const paths = [...new Set(pathsInRequirement(criterion.description))];
    // 产物只从该 Criterion、该目标版本真正 PASSED 的报告里数；目标升版后旧版本
    // 报告不能继续给新版本凑产物，迟到证据也不能混进新基线。
    const passedRounds = new Set(input.links
      .filter(link =>
        link.criterionId === criterion.criterionId
        && link.goalVersion === goalVersion
        && link.verificationStatus === 'PASSED'
        && typeof link.roundId === 'string'
      )
      .map(link => link.roundId as string));
    const verifiedPaths = new Set<string>();
    for (const report of input.reports) {
      if (!passedRounds.has(report.roundId) || report.verification?.verified !== true) continue;
      for (const path of report.verification.changedPaths ?? []) {
        const normalized = path.replace(/^\.\//, '').trim();
        if (normalized) verifiedPaths.add(normalized);
      }
    }
    const verifiedArtifacts = paths.filter(path =>
      [...verifiedPaths].some(candidate => samePath(candidate, path))
    ).length;
    const failedChecks = new Set(currentRoundFailures
      .filter(link =>
        link.criterionId === criterion.criterionId && link.goalVersion === goalVersion
      )
      .map(link => link.evidenceId)).size;
    const testRelevant = criterion.acceptedEvidenceTypes?.some(type =>
      type === 'TEST_RESULT' || type === 'INTEGRATION_RESULT'
    )
      // 计划标准经常同时点名「测试」和「运行」，因此只得到
      // INTEGRATION_RESULT；这不能让同一套 npm test 的失败数从项内进展里
      // 消失。描述明确要求测试时，失败数也是这条标准自己的可核对进展。
      || /npm\s+test|pytest|go\s+test|node\s+--test|测试|test/i.test(criterion.description)
      || currentRoundLinks.some(link =>
        link.criterionId === criterion.criterionId
        && link.goalVersion === goalVersion
        && link.evidenceType === 'TEST_RESULT'
      );
    return {
      criterionId: criterion.criterionId,
      goalVersion,
      description: criterion.description,
      artifactTotal: paths.length,
      verifiedArtifacts,
      failedChecks,
      failedTests: testRelevant ? testFailures : null,
      failedTestsKey: testRelevant ? testFailureKey : null
    };
  });
}

/** 把进展增量写成界面可直接显示的一句；没有可核验增量时返回空串。 */
export function criterionProgressSummary(deltas: readonly CriterionProgressDelta[]): string {
  return deltas
    .filter(item => item.improved)
    .map(item => {
      const parts: string[] = [];
      if (item.artifactDelta > 0) {
        parts.push(`新增核验产物 ${String(item.artifactDelta)} 个`);
      }
      if (item.failedChecksDelta < 0) {
        parts.push(
          `失败检查 ${String(item.failedChecksBefore)}→${String(
            item.failedChecksBefore + item.failedChecksDelta
          )}`
        );
      }
      if (item.failedTestsDelta !== null && item.failedTestsDelta < 0) {
        parts.push(
          `测试失败 ${String(item.failedTestsBefore)}→${String(
            (item.failedTestsBefore ?? 0) + item.failedTestsDelta
          )}`
        );
      }
      return `${item.description}：${parts.join('，')}`;
    })
    .join('；');
}

/**
 * 错误码里属于「宿主/通道本身不满足」的那一类。
 *
 * 只认冒号前的结构化 code，不解析中文文案：把失败归到 environment 会让决策
 * 去 REANALYZE/REPLAN，而真正该做的是停下来告诉用户源不可用（AGENTS.md §9.1）。
 *
 * `TOOL_ERROR` 不在这里：它是 `errorCode()` 认不出时的兜底。2026-11-29 run5 normal
 * 真机上 fs.writeFile 落在已有文件的 EEXIST 兜底成 TOOL_ERROR，被当成「执行通道或
 * 模型源不满足」连续 WAIT_USER，「继续修复」收下后第 3 轮永远开不出来。未识别的
 * 工具失败归实现层（换参数就能修，空转判定兜住循环）；真正的通道/源故障各有专名
 * code，不会落进兜底。
 */
const ENVIRONMENT_ERROR_CODES = new Set([
  'PLUGIN_UNAVAILABLE',
  'UNAVAILABLE',
  'ADAPTER_UNAVAILABLE',
  'MODEL_UNAVAILABLE',
  'SESSION_UNAVAILABLE'
]);

/**
 * 「这一步不被允许执行」的错误码。
 *
 * 全部取自 Runtime 实际写出的 code（`agent/index.ts` 的 `errorCode()` 与审批拒绝路径），
 * 不解析中文文案：把缺权限判成实现缺陷，决策就会去 REPAIR，而重试不会让授权出现。
 */
const PERMISSION_ERROR_CODES = new Set([
  'GRANT_INVALID',
  'TOOL_NOT_ALLOWED',
  'PATH_DENIED',
  'STEP_REJECTED'
]);

/**
 * 「工具本身做不到这件事」的错误码：换手段才有进展，改实现没有用。
 *
 * 同样只列 Runtime / 桌面通道实际写出的 code（`agent/index.ts` 的 `errorCode()`、
 * `agent/computer/bridge.ts`）。`TEST_FAILED`/`COMMAND_FAILED` 不在这里——那是本轮要修的
 * 东西本身，把它当成「工具不行」会让决策放弃修复。
 */
const TOOL_CHANGE_ERROR_CODES = new Set([
  'UNSUPPORTED_PLATFORM',
  'HELPER_MISSING',
  'NOT_FOUND',
  'LIMIT_EXCEEDED'
]);

/** `deriveCycleDiagnosis` 的输入：全部是已经算好的结构化事实，不含模型自述。 */
export interface CycleDiagnosisFacts {
  goalFit: GoalFitAssessment | null;
  /** GCE 覆盖门禁判出的「计划没有覆盖到的成功标准」条数。 */
  uncoveredCriteria: number;
  /** 本轮验证三查的状态；缺字段＝没记录，不当成通过。 */
  verification: { compile?: string; run?: string; tests?: string } | null;
  reportStatus: 'completed' | 'partial' | 'failed' | 'cancelled';
  failedSteps: number;
  /** 步骤错误里冒号前的 code（`COMMAND_FAILED: 命令退出码 3` → `COMMAND_FAILED`）。 */
  errorCodes: string[];
  reviewIssues: number;
  /** 目标明确允许的阶段待续全量测试失败；不影响报告事实，只影响归因。 */
  stagedVerification?: boolean;
}

/**
 * 本轮该往哪一层追因——`decideCycleAction` 的 `diagnosis` 输入。
 *
 * 这个函数存在的理由：纯决策函数早就写好了按 diagnosis 分流（REPAIR / REDESIGN /
 * REANALYZE / REPLAN / CLARIFY_GOAL），但生产里**没有任何代码产出 diagnosis**，
 * 所以直接把 orchestrator 接上去，所有轮次都会落进「无法自动判断下一步 → WAIT_USER」。
 * 这里用一个可测的优先级把已有事实翻译成病因，而不是再问模型一次。
 *
 * 顺序即优先级：环境不满足先说环境（改代码修不好）→ 计划没覆盖标准先改计划
 * （覆盖都缺，修实现是白修）→ 验证失败/未满足标准是实现缺陷 → 只有证据缺口
 * 而没有明确失败时才是「事实不足，先补分析」。
 */
export function deriveCycleDiagnosis(facts: CycleDiagnosisFacts): CycleDiagnosis {
  if (facts.errorCodes.some(code => ENVIRONMENT_ERROR_CODES.has(code))) return 'environment';
  if (facts.reportStatus === 'cancelled') return 'none';
  if (facts.uncoveredCriteria > 0) return 'task_plan';

  const checks = facts.verification;
  if (
    !facts.stagedVerification
    && checks
    && (checks.compile === 'failed' || checks.tests === 'failed' || checks.run === 'failed')
  ) {
    return 'implementation';
  }

  const fit = facts.goalFit;
  if (fit) {
    if (fit.blockingRisks.length > 0) return 'goal';
    // `unmet` 只说明目标还有未完成的标准，不说明当前轮实现有缺陷。
    // 当前轮是否失败由真实检查、失败步骤与评审决定；把“还没做完”一律
    // 归成 implementation 会让每个中间轮都显示 REPAIR / needs_fix。
    if (facts.failedSteps > 0) return 'implementation';
    // 标准没有被判失败、但一条都没被证据支撑：缺的是事实，不是实现。
    if (fit.unverified > 0 || fit.evidenceCompleteness < 1) return 'analysis';
  }

  if (facts.reportStatus === 'failed' || facts.failedSteps > 0) return 'implementation';
  if (facts.reviewIssues > 0) return 'implementation';
  return 'none';
}

/** `deriveNoProgressCause` 的输入：全部来自两轮报告的差集与错误码，不含模型自述。 */
export interface NoProgressCauseFacts {
  /** 本轮步骤错误里冒号前的 code。 */
  errorCodes: string[];
  /** 本轮真实执行过的步骤条数（0＝只出了一段话，什么都没做）。 */
  steps: number;
  /** 本轮采到的证据条数。 */
  evidence: number;
  /** 与上一轮「命令相同且退出码也相同」的条数——重复调用的直接证据。 */
  repeatedCommands: number;
}

/**
 * 空转是哪一类空转——`decideCycleAction` 的 `noProgressCause` 输入。
 *
 * 顺序即优先级：被授权挡下的步骤再多也不算「方法不对」（改计划不会让许可出现，必须等人）
 * → 什么都没做、什么都没采到就是缺上下文 → 工具本身不支持就先换手段 → 同命令同退出码就是
 * 重复调用。最后兜到缺上下文：能走到这里说明命令换过但判据没前进，缺的是「还差哪条标准」
 * 这份上下文，而不是又一次重复。
 */
export function deriveNoProgressCause(facts: NoProgressCauseFacts): CycleNoProgressCause {
  if (facts.errorCodes.some(code => PERMISSION_ERROR_CODES.has(code))) return 'missing_permission';
  if (facts.steps === 0 && facts.evidence === 0) return 'missing_context';
  if (facts.errorCodes.some(code => TOOL_CHANGE_ERROR_CODES.has(code))) return 'needs_tool_change';
  if (facts.repeatedCommands > 0) return 'repeated_call';
  return 'missing_context';
}

