import type { AcceptanceConclusion, AcceptanceUnmet } from './acceptance';
import type {
  CycleDecisionResult,
  CycleNextAction
} from './cycle-decision';
import type {
  CriterionStatus,
  GoalContract,
  GoalCriterion,
  GoalEvidenceType,
  GoalFitAssessment
} from './goal-contract';
import { explicitCommandRequirements } from './explicit-commands';

export type CompletionExit =
  | 'passed'
  /** 本轮阶段完成、没有待修失败，但目标还有下一批工作；不是终态失败。 */
  | 'stage_pending'
  | 'failed'
  | 'missing_evidence'
  | 'awaiting_review'
  | 'waiting_user'
  | 'budget_paused'
  | 'cancelled';

export const COMPLETION_EXIT_TEXT: Record<CompletionExit, string> = {
  passed: '已通过',
  stage_pending: '本轮阶段完成，继续下一轮',
  failed: '当前验收未通过，待修复',
  missing_evidence: '缺具名证据',
  awaiting_review: '等待必需审核',
  waiting_user: '等待用户决定',
  budget_paused: '预算用尽，暂停',
  cancelled: '已取消'
};

/** 未知值原样返回，供事件详情保留未识别的旧值。 */
export function completionExitText(value: string | null | undefined): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '未记录';
  return COMPLETION_EXIT_TEXT[raw as CompletionExit] ?? raw;
}

export interface GoalEvidenceGap {
  criterionId: string;
  description: string;
  status: CriterionStatus;
  existingEvidenceRefs: string[];
  /** 应用按标准类型得出的观测要求；不把模型措辞当成工具命令。 */
  missingObservation: string;
  allowedScope: string;
  requiredTools: string[];
  /**
   * 每一组是「满足一项即可」的工具集合；所有组都必须至少有一个可用工具。
   * 例如写文件标准要求 fs.writeFile，同时回读要求 fs.readFile。
   */
  requiredToolGroups?: string[][];
  unavailableReason?: string;
}

export interface CompletionDecision {
  taskId: string;
  goalId?: string;
  goalVersion?: number;
  reportRoundId?: string;
  evidenceVersion: string;
  exit: CompletionExit;
  nextAction: CycleNextAction;
  reason: string;
  acceptance: AcceptanceConclusion;
  unmet: AcceptanceUnmet[];
  goalFit: GoalFitAssessment | null;
  missingEvidence: GoalEvidenceGap[];
  review: 'passed' | 'failed' | 'not_required' | 'pending';
  decidedAt: number;
}

// 文件名经常紧跟在中文标点后面（「…；summary.json 内容…」）。旧写法只把
// 空格/英文标点当作前缀边界，导致这类路径整段漏掉，目标标准退化成“没有
// 点名任何产物”，一条已写文件的无关证据也能判 MET（真机 2026-12-12）。
// 用否定环视识别完整路径 token，不再依赖前一个字符是哪种标点。
const PATH_PATTERN = /(?<![\w./-])([\w./-]+\.(?:json|csv|txt|md|js|mjs|cjs|ts|tsx|jsx|py|go|java|kt|rs|html|ya?ml))(?![\w./-])/g;
const CLAUSE_BOUNDARY = /[；;。\n]/;
const WRITE_INTENT = /(?:创建|新建|生成|写入|写到|写为|保存|输出|导出|追加|覆盖|修改|更新|编辑|建立|create|write|save|output|generate|append|update|modify|edit|export|produce)/i;
// `npm run verify:delivery` / `record-checkpoint` 这类命令名不是“回读产物”。
// 英文动词必须独立成词，且后面不能再接冒号或连字符。
const READ_INTENT = /(?:回读|读取|读一遍|读取自|检查|查看|核对|确认|\b(?:exists?|read|verify|check)\b(?![\w:-]))/i;
const NEGATED_WRITE = /(?:不要|别|禁止|不得|无需|不需要|不能|不可|do\s+not|don't|without)\s*$/i;
// 测试命令的参数是“要执行的测试”，不是“要写的产物”。提示词可能说
// “只覆盖本回合模块的 node --test test/fNNN.test.js”，其中“覆盖”描述
// 测试范围，不代表把测试文件写成交付物。
const TEST_RUNNER_INTENT = /(?:\bnode\s+--test\b|\b(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+test\b|\bpytest\b|\bgo\s+test\b|\bcargo\s+test\b|\b(?:jest|vitest|mocha)\b)/gi;

/**
 * 示例路径不是实际交付物。
 *
 * `src/fxxx.js`、`out/<name>.json` 这类写法是在说明一批文件的命名规则；
 * 把占位符当成字面文件名会让任务永远缺一个不存在的 `fxxx.js`，即使真实
 * 模块和验收都已交付。`*` / `?` 通配符同理，需要由调用方按模式处理。
 */
function isPlaceholderPath(value: string): boolean {
  return /[*?]|(?:x{3,}|n{3,})|<[^>]+>|\{[^}]+\}/i.test(value);
}

/** 路径所在分句的起点：只按句号/分号/换行切，保留“读取 a，写入 b”的前后文。 */
function clauseBefore(text: string, index: number): string {
  const prefix = text.slice(0, index);
  let start = 0;
  for (const match of prefix.matchAll(new RegExp(CLAUSE_BOUNDARY.source, 'g'))) {
    start = (match.index ?? 0) + match[0].length;
  }
  return prefix.slice(start);
}

/**
 * 路径是否只是测试命令的参数。
 *
 * 只看同一分句里位于路径之前的最后一个测试命令；如果命令之后又出现了
 * 写动作，说明路径可能同时被要求写入（例如“跑完测试后写入 out.json”），
 * 这时仍交给写意图判断，不能误杀真实产物。
 */
function isTestRunnerOperand(text: string, index: number): boolean {
  const before = clauseBefore(text, index);
  const runner = [...before.matchAll(TEST_RUNNER_INTENT)].at(-1);
  if (!runner || runner.index === undefined) return false;
  const afterRunner = before.slice(runner.index + runner[0].length);
  return !new RegExp(WRITE_INTENT.source, 'i').test(afterRunner);
}

export function pathsInRequirement(text: string): string[] {
  const paths = new Set<string>();
  for (const match of text.matchAll(PATH_PATTERN)) {
    const normalized = match[1].replace(/^\.\//, '').trim();
    if (!normalized || isPlaceholderPath(normalized)) continue;
    if (isTestRunnerOperand(text, match.index ?? 0)) continue;
    paths.add(normalized);
  }
  return [...paths];
}

/**
 * 从原始请求里取出用户明确要求交付的文件路径。
 *
 * 只认“路径前面最近一个动作是写入”的 token：`读取 seed.txt 写入 out.txt`
 * 里 seed.txt 是输入，out.txt 才是产物。这样产物门槛不会把只读输入也算成
 * 必须由本轮创建的文件；反过来，模型把多文件任务概括成“各文本”时，用户
 * 点名的文件仍能约束验收。
 */
export function outputPathsInRequirement(text: string): string[] {
  const paths = new Set<string>();
  for (const match of text.matchAll(PATH_PATTERN)) {
    const path = match[1].replace(/^\.\//, '').trim();
    if (!path || isPlaceholderPath(path)) continue;
    if (isTestRunnerOperand(text, match.index ?? 0)) continue;
    const before = clauseBefore(text, match.index ?? 0);
    if (NEGATED_WRITE.test(before)) continue;
    const writeAt = [...before.matchAll(new RegExp(WRITE_INTENT.source, 'gi'))].at(-1)?.index ?? -1;
    if (writeAt < 0) continue;
    const readAt = [...before.matchAll(new RegExp(READ_INTENT.source, 'gi'))].at(-1)?.index ?? -1;
    if (readAt > writeAt) continue;
    paths.add(path);
  }
  return [...paths];
}

/** 用户是否明确要求在这条路径写入后回读/核对内容。 */
export function pathNeedsReadback(text: string, path: string): boolean {
  const slices: string[] = [];
  for (const match of text.matchAll(PATH_PATTERN)) {
    const found = match[1].replace(/^\.\//, '').trim();
    if (found !== path) continue;
    const at = match.index ?? 0;
    const before = clauseBefore(text, at);
    const rest = text.slice(at + match[0].length);
    const nextBoundary = rest.search(CLAUSE_BOUNDARY);
    slices.push(`${before}${match[0]}${nextBoundary >= 0 ? rest.slice(0, nextBoundary) : rest}`);
  }
  if (slices.length === 0) return false;
  return slices.some(slice => READ_INTENT.test(slice));
}

function evidenceTypeText(type: GoalEvidenceType): string {
  switch (type) {
    case 'TEST_RESULT': return '一次真实测试通过结果';
    case 'BUILD_RESULT': return '一次真实编译/构建通过结果';
    case 'RUNTIME_RESULT': return '一次真实运行结果';
    case 'ANSWER_RESULT': return '本轮已生成的最终回答';
    case 'FILE_READBACK': return '对目标文件的写入与回读证据';
    case 'INTEGRATION_RESULT': return '计划要求的检查全部通过后的整体结果';
    case 'TOOL_RESULT': return '真实工具返回的观察结果';
    case 'USER_ACCEPTANCE': return '用户明确确认';
    default: return '可核对的有效证据';
  }
}

/** 标准要求哪些真实观测；只用于有界补证和“做不到”的原因，不自动授权工具。 */
export function evidenceNeedForCriterion(criterion: Pick<
  GoalCriterion,
  'description' | 'acceptedEvidenceTypes'
>): { missingObservation: string; requiredTools: string[]; requiredToolGroups: string[][] } {
  const text = criterion.description;
  const paths = pathsInRequirement(text);
  const types = criterion.acceptedEvidenceTypes ?? [];
  const needs: string[] = [];
  const tools = new Set<string>();
  const groups: string[][] = [];
  const observationTools = new Set<string>();
  const addGroup = (group: string[]): void => {
    const normalized = group.filter(Boolean);
    if (normalized.length === 0) return;
    if (groups.some(item => item.join('|') === normalized.join('|'))) return;
    groups.push(normalized);
    for (const tool of normalized) tools.add(tool);
  };

  if (paths.length > 0) {
    needs.push(`对 ${paths.join('、')} 的真实写入/存在/内容回读证据`);
    const writeIntent = /生成|创建|写入|写|修改|保存|输出|导出|追加|覆盖/.test(text);
    const readIntent = /回读|读取|读|内容|存在|确认|检查|查看|核对/.test(text);
    if (writeIntent) addGroup(['fs.writeFile', 'fs.edit']);
    if (readIntent || !writeIntent) addGroup(['fs.readFile']);
  }
  // 渐进式命令（例如每 4 个模块一次的检查点）不能进入“一次补齐”的
  // 观测清单：它们按任务节奏执行，最终由交付脚本统一核对。
  const explicitCommands = explicitCommandRequirements(text).filter(item => !item.progressive);
  if (explicitCommands.length > 0) {
    needs.push(
      `真实执行并通过：${explicitCommands
        .map(item => item.minRuns > 1
          ? `${item.label}（至少 ${item.minRuns} 次不同执行）`
          : item.label)
        .join('、')}`
    );
    addGroup(['shell.run', 'code.run', 'test.run']);
  }
  const textNeedsTest = /npm\s+test|pytest|go\s+test|node\s+--test|测试|test/i.test(text);
  const textNeedsBuild = /build|compile|tsc|mvn|gradle|编译|构建/i.test(text);
  const textNeedsRun = /run|runtime|运行|启动/i.test(text);
  for (const type of types) {
    const label = evidenceTypeText(type);
    if (!needs.includes(label)) needs.push(label);
    // acceptedEvidenceTypes 是“可接受证据集合”，不是“必须全部具备的检查”。
    // 只有标准文本真的点名测试/构建/运行时，才要求 shell/code 观测工具；
    // 泛化标准不能因为兜底集合里有强证据类型就被卡成“缺少 shell.run/code.run”。
    if (
      (type === 'TEST_RESULT' && textNeedsTest)
      || (type === 'BUILD_RESULT' && textNeedsBuild)
      || (type === 'RUNTIME_RESULT' && textNeedsRun)
    ) {
      observationTools.add('shell.run');
      observationTools.add('code.run');
    }
  }
  if (/截图|截屏|画面|像素|screenshot/i.test(text)) {
    observationTools.add('screen.capture');
    observationTools.add('computer.screenshot');
  }
  if (/窗口|应用|打开|启动|页面|浏览器|网址|地址|window|browser/i.test(text)) {
    observationTools.add('window.list');
    observationTools.add('app.list');
    observationTools.add('screen.capture');
  }
  // 这些工具彼此是同一类观测的替代手段（能跑命令，或能看到窗口/截图），
  // 不是必须全部具备；能力判定只看这一组里有没有一个可用。
  if (observationTools.size > 0) addGroup([...observationTools]);
  if (needs.length === 0) needs.push('与标准直接对应的一次真实观测结果');
  return { missingObservation: needs.join('；'), requiredTools: [...tools], requiredToolGroups: groups };
}

function gapOf(
  criterion: GoalCriterion,
  availableTools: ReadonlySet<string> | null
): GoalEvidenceGap {
  const need = evidenceNeedForCriterion(criterion);
  const requiredTools = need.requiredTools;
  const missingGroups = availableTools
    ? need.requiredToolGroups.filter(group => !group.some(tool => availableTools.has(tool)))
    : [];
  const unavailable = availableTools && missingGroups.length > 0;
  return {
    criterionId: criterion.criterionId,
    description: criterion.description,
    status: criterion.status,
    existingEvidenceRefs: [...criterion.evidenceRefs],
    missingObservation: need.missingObservation,
    allowedScope: criterion.evidenceRefs.length > 0
      ? `只复核「${criterion.description}」，复用已有证据 ${criterion.evidenceRefs.join('、')}，不要重做已满足条件`
      : `只补「${criterion.description}」；不要重做其他已完成条件`,
    requiredTools,
    requiredToolGroups: need.requiredToolGroups,
    ...(unavailable
      ? {
          unavailableReason: `当前来源/权限没有可用的观测工具（需要 ${missingGroups
            .map(group => group.join(' 或 '))
            .join('；且 ')}）`
        }
      : {})
  };
}

/**
 * 把验收结论、循环决策和目标缺口合成一份可执行、可展示的完成判定。
 *
 * 它不是第三套状态：acceptance 仍判断“是否已验收”，cycle 仍决定下一动作；
 * 这里只把两者与当前目标版本、报告、具体缺口绑定在一起，供状态写入、界面
 * 和派发共同读取。
 */
export function buildCompletionDecision(input: {
  taskId: string;
  acceptance: AcceptanceConclusion;
  cycle: CycleDecisionResult;
  contract?: GoalContract | null;
  goalFit?: GoalFitAssessment | null;
  reportRoundId?: string;
  review: 'passed' | 'failed' | 'not_required' | 'pending';
  requiredReviewMissing?: boolean;
  availableTools?: readonly string[] | null;
  now?: number;
}): CompletionDecision {
  const contract = input.contract ?? null;
  const available = input.availableTools ? new Set(input.availableTools) : null;
  const missingEvidence = (contract?.criteria ?? [])
    .filter(item =>
      item.status === 'PENDING'
      || item.status === 'UNMET'
      || item.status === 'PARTIAL'
      || item.status === 'UNVERIFIED'
    )
    .map(item => gapOf(item, available));
  // 决策已经明确“继续当前阶段”、且本轮没有进入修复，就不能只因为目标
  // 尚未全部满足而显示成终态失败。验收原文仍保留在 acceptance 里。
  const stagePending =
    input.cycle.decision === 'CONTINUE'
    && input.cycle.nextAction === 'open_next_round'
    && input.acceptance.verdict !== 'passed'
    && input.acceptance.verdict !== 'cancelled';
  const exit: CompletionExit = input.acceptance.verdict === 'cancelled'
    ? 'cancelled'
    : input.requiredReviewMissing
      ? 'awaiting_review'
      : input.cycle.nextAction === 'pause_budget'
        ? 'budget_paused'
        : input.acceptance.verdict === 'passed'
          ? 'passed'
          : stagePending
            ? 'stage_pending'
          : input.acceptance.verdict === 'failed'
            ? 'failed'
            : input.cycle.nextAction === 'stop_and_wait'
              ? 'waiting_user'
              : 'missing_evidence';
  const missingText = missingEvidence.length > 0
    ? `；未满足条件：${missingEvidence.map(item => item.description).join('、')}`
    : '';
  return {
    taskId: input.taskId,
    ...(contract?.goalId ? { goalId: contract.goalId } : {}),
    ...(contract ? { goalVersion: contract.goalVersion } : {}),
    ...(input.reportRoundId ? { reportRoundId: input.reportRoundId } : {}),
    evidenceVersion: input.acceptance.evidenceVersion,
    exit,
    nextAction: input.cycle.nextAction,
    reason: `${input.cycle.reason}${missingText}`,
    acceptance: input.acceptance,
    unmet: input.acceptance.unmet,
    goalFit: input.goalFit ?? null,
    missingEvidence,
    review: input.review,
    decidedAt: input.now ?? Date.now()
  };
}
