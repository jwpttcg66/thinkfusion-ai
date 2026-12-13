/**
 * 修复轮闸门：没有新证据，就不许再开一轮。
 *
 * 真机 2026-11-26：一个本该 134 秒结束的任务跑了 421 秒。多出来的两轮里，
 * 模型把同一个失败命令又跑了一遍、输出一模一样，评审把同样的问题又说了一遍，
 * 系统照旧开下一轮。同一件事做三遍不叫修复，叫空转。
 *
 * 判据只有两条，都从报告里读，不看模型怎么说：
 * 1. 这一轮有没有产生上一轮没有的事实（命令、退出码、输出、参数、验证结论）；
 * 2. 评审有没有提出上一轮没提过的问题。
 * 两条都没有，就停在这里交回用户，而不是再花一轮预算重复同样的事。
 */

import type { ExecutionReport } from './contracts';
import type { DeliveryState, GoalContractFit } from './goal-contract';
import type { GoalEvidenceGap } from './completion-decision';
import { verificationIsComplete } from './task-view';
import { isCheckpointCommand, maskedExitCode } from './verification-evidence';

export interface RepairLoopState {
  /** 报告里能核对的事实指纹（见 `evidenceFacts`）。 */
  facts: readonly string[];
  /** 评审给出的待修问题。 */
  issues: readonly string[];
  /**
   * 这一轮的验证结论（`deliveryFromReport().verification`）。
   *
   * 只比事实指纹会把「又重写了一遍同一个文件」当成进展：文件内容每次不同，
   * 哈希就不同。真机 2026-12-03 里，同一项「改了文件但没有任何成功验证」
   * 被自动采纳进修复计划后，每轮重写 HTML 都能产生新哈希，于是连开三轮。
   * 判定真正有没有前进，还要看验证结论变没变。
   */
  verification?: DeliveryState['verification'];
  /**
   * 这一轮仍未满足的条件集合（`reportGaps`）。
   *
   * 只看总状态会把「三个失败减少到一个」当成没变化：两边都是 FAILED。
   * 修复是否有进展，最终要能回答「未满足的条件有没有真的少一条」。
   */
  gaps?: readonly string[];
  /**
   * 这一轮是否有可核验的项内进展（失败测试数下降等）。
   *
   * 仅凭事实指纹和验证总状态无法识别“仍在 PARTIAL，但失败项确实减少”。
   * 只有显式为 true 才放行；老调用方不传时保持原行为。
   */
  progressAdvanced?: boolean;
}

/** 会真正改变工作区的工具；只有它们才可能构成「修复有进展」。 */
const WRITE_EFFECT_TOOLS = new Set([
  'fs.mkdir',
  'fs.writeFile',
  'fs.appendFile',
  'fs.edit',
  'fs.applyPatch',
  'fs.remove',
  'fs.move',
  'fs.copy',
  'fs.revert',
  'git.worktree',
  'git.stash',
  'git.branch',
  'archive.create',
  'archive.extract',
  'text.base64',
  'image.resize',
  'clipboard.write'
]);

export type EvidenceCheckKind = 'compile' | 'run' | 'tests' | 'diagnostics';

export interface MergedEvidenceCheck {
  status?: 'passed' | 'failed' | 'skipped';
  stale?: boolean;
  detail?: string;
}

export interface MergeChecksOptions {
  /**
   * 本轮计划明确要求的检查类别。给了这个集合时，只有集合内的过期检查
   * 才算“执行过但未复验”；辅助脚本的过期 run 不阻断收口。
   * 老报告没有这个字段时传 undefined，保持旧口径。
   */
  requiredKinds?: readonly EvidenceCheckKind[];
}

/**
 * 跨轮合并检查结论。
 *
 * 修复轮可能只跑了一部分检查，甚至没有工具调用；不能因为最后一轮把某一类
 * 检查标成 skipped 就把上一轮的 failed 抹掉。每一类取「最近一次真正执行过
 * （passed/failed）」的那一轮；都没执行才按最新轮的 skipped。
 *
 * 真机 FV-07 V06：第一轮按用户要求跑了注定失败的测试（failed），第二轮没有
 * 工具调用、全部 skipped，最后一轮把失败证据冲掉，任务被判完成。
 */
export function mergedChecksAcrossReports(
  reports: readonly ExecutionReport[],
  options: MergeChecksOptions = {}
): Record<EvidenceCheckKind, MergedEvidenceCheck> {
  const latest = reports.length > 0 ? reports[reports.length - 1].verification?.checks : undefined;
  const requiredKinds = options.requiredKinds ? new Set(options.requiredKinds) : null;
  const kinds: readonly EvidenceCheckKind[] = ['compile', 'run', 'tests', 'diagnostics'];
  const merged = {} as Record<EvidenceCheckKind, MergedEvidenceCheck>;
  for (const kind of kinds) {
    // stale 的检查也是「真的执行过」：它只是跑在最后一次修改之前。
    // 只认 passed/failed 时，后面一轮用别的检查（例如语法检查）替代过期测试，
    // 就会把「测试从未在最终代码上重跑」冲掉，任务被误判通过（真机 2026-12-09）。
    const executed = [...reports].reverse()
      .map(report => report.verification?.checks?.[kind] as MergedEvidenceCheck | undefined)
      .find(check => {
        if (!check) return false;
        if (check.status === 'passed' || check.status === 'failed') return true;
        // stale 的辅助 run（record-checkpoint 等）不是用户要求的检查：
        // 它的过期只说明脚本跑在写源码之前，不能把最终测试收口拖成未验证。
        if (check.stale !== true) return false;
        return requiredKinds === null || requiredKinds.has(kind);
      });
    const fallback = latest?.[kind] as MergedEvidenceCheck | undefined;
    // 最新一轮的辅助 run 也可能自己就是 stale（例如检查点脚本跑在最后一次
    // 源码修改之前）。计划没要求这一类时，它只是辅助动作，不能在跨轮合并里
    // 变成“用户要求的运行没有复验”。
    const usableFallback = fallback?.stale === true && requiredKinds !== null && !requiredKinds.has(kind)
      ? { status: 'skipped' as const }
      : fallback;
    merged[kind] = executed ?? usableFallback ?? { status: 'skipped' };
  }
  return merged;
}

/**
 * 报告 → 交付三态。
 *
 * 决策函数要的是「做完了吗 / 验过了吗」的可核对口径，不是报告自述的 `nextAction`：
 * `partial` 说明活没干完，execution 记 `PENDING`；改了代码但四项检查没齐，verification
 * 记 `PARTIAL` 而不是 `PASSED`。这里不推断，只翻译报告里已有的字段。
 */
export function deliveryFromReport(
  report: ExecutionReport,
  goal: GoalContractFit = 'UNKNOWN',
  /** 全部轮次报告；给了就按「最近一次真正执行过的检查」合并，不让最后一轮的 skipped 冲掉前面的 failed。 */
  reports?: readonly ExecutionReport[],
  options: {
    /**
     * 目标明确允许中间组全量测试失败时，本轮验证仍是「阶段待续」而不是
     * 「失败」。报告原文里的退出码与失败数一个都不改。
     */
    stagedVerification?: boolean;
  } = {}
): DeliveryState {
  const execution = report.status === 'completed'
    ? 'COMPLETED'
    : report.status === 'cancelled'
      ? 'CANCELLED'
      : report.status === 'failed'
        ? 'FAILED'
        : 'PENDING';
  const merged = reports && reports.length > 1
    ? mergedChecksAcrossReports(reports, { requiredKinds: report.verification?.plannedKinds })
    : null;
  const checks = merged ?? report.verification?.checks;
  const anyFailed = Boolean(
    checks && (
      checks.compile.status === 'failed' ||
      checks.tests.status === 'failed' ||
      checks.run?.status === 'failed' ||
      checks.diagnostics?.status === 'failed'
    )
  );
  // 前面某一轮执行过的检查已经过期（之后又改过源码），最后一轮却没重跑，
  // 只能算部分通过：不能拿旧证据当「已验证」。
  const anyStale = merged
    ? Object.values(merged).some(check => check.stale === true)
    : false;
  const verification = anyFailed
    ? options.stagedVerification ? 'PARTIAL' : 'FAILED'
    : !report.verification
      ? 'UNVERIFIED'
      : verificationIsComplete(report.verification) && !anyStale
        ? 'PASSED'
        : report.verification.verified || checks
          ? 'PARTIAL'
          : 'UNVERIFIED';
  return { execution, verification, goal };
}

function hashText(text: string): string {
  // FNV-1a：只用来判断「输出变没变」，不需要抗碰撞。
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * 把一份执行报告压成可比对的事实列表。
 *
 * 这里只收「修复有没有前进」的事实，不是执行流水：
 * - 读文件、列目录、查看 git 状态不改变任何东西，路径换来换去也不是进展；
 * - 同一条命令换写法（`npm test` / `npm test 2>&1` / 末尾加 `echo EXIT=$?`）
 *   不能算新事实，否则模型只要换壳就能无限开修复轮；
 * - 真正的进展只有：工作区副作用变了，或验证检查的结论/退出码/输出变了。
 */
export function evidenceFacts(report: ExecutionReport): string[] {
  const facts: string[] = [];
  for (const item of report.results) {
    if (WRITE_EFFECT_TOOLS.has(item.tool)) {
      facts.push(
        [
          'write',
          item.tool,
          item.status,
          hashText(JSON.stringify(item.args ?? null))
        ].join(':')
      );
    }
  }

  for (const error of report.errors) {
    facts.push(`error:${error.code}`);
  }

  const verification = report.verification;
  if (verification) {
    const checks = verification.checks;
    if (checks) {
      const rows: Array<[string, unknown]> = [
        ['compile', checks.compile],
        ['run', checks.run],
        ['tests', checks.tests]
      ];
      for (const [label, raw] of rows) {
        const check = asRecord(raw);
        if (!check) continue;
        // 只看结论翻转，不看命令写法/输出噪声：失败还是失败、跳过还是跳过，
        // 都不算修复有进展；只有真正变成通过才开下一轮。
        const status = textOf(check.status);
        if (status === 'passed' || status === 'failed') facts.push(`check:${label}:${status}`);
      }
      const diagnostics = asRecord(checks.diagnostics);
      if (diagnostics) {
        const status = textOf(diagnostics.status);
        if (status === 'passed' || status === 'failed') facts.push(`diagnostics:${status}`);
      }
    }
    for (const path of (verification as { changedPaths?: string[] }).changedPaths ?? []) {
      if (path.startsWith('.thinkfusion/') || path.includes('/.thinkfusion/')) continue;
      facts.push(`changed:${path}`);
    }
  }
  return facts;
}


/**
 * 报告里仍未满足的条件集合。
 *
 * 与验收条件同一口径：失败的检查、过期证据、失败的执行、失败步骤与错误码。
 * 只收稳定、可跨轮比较的标识，不收输出或 stepId（每轮都会变，会把同一缺口
 * 误判成新证据）。
 */
export function reportGaps(report: ExecutionReport): string[] {
  const gaps = new Set<string>();
  const checks = report.verification?.checks;
  if (checks) {
    const rows: Array<[string, unknown]> = [
      ['compile', checks.compile],
      ['run', checks.run],
      ['tests', checks.tests],
      ['diagnostics', checks.diagnostics]
    ];
    for (const [id, raw] of rows) {
      const check = asRecord(raw);
      if (!check) continue;
      // 验收检查点内部会跑测试，但它不是用户要求的运行/测试证据；它的
      // 过期也不能变成修复轮的缺口，否则会命令模型重跑已存在的组。
      if ((id === 'run' || id === 'tests') && isCheckpointCommand(textOf(check.command))) continue;
      if (check.stale === true) gaps.add(`check:${id}:stale`);
      else if (check.status === 'failed') gaps.add(`check:${id}:failed`);
    }
  }
  if (report.status === 'failed') gaps.add('execution:failed');
  if (report.status === 'partial') gaps.add('execution:partial');
  if (report.verification && !verificationIsComplete(report.verification) && gaps.size === 0) {
    gaps.add('verification:incomplete');
  }
  for (const step of report.results) {
    if (step.status === 'failed') gaps.add(`failure:${step.tool}`);
  }
  for (const error of report.errors) {
    gaps.add(`error:${error.code.split(':')[0]?.trim() || error.code}`);
  }
  return [...gaps].sort();
}

/** 缺口标识 → 人能读的一句；未知标识原样保留，不丢信息。 */
const GAP_LABEL: Record<string, string> = {
  'check:compile:failed': '编译检查失败',
  'check:run:failed': '运行检查失败',
  'check:tests:failed': '测试检查失败',
  'check:diagnostics:failed': '诊断检查失败',
  'check:compile:stale': '编译证据已过期（跑在最后一次源码修改之前）',
  'check:run:stale': '运行证据已过期（跑在最后一次源码修改之前）',
  'check:tests:stale': '测试证据已过期（跑在最后一次源码修改之前）',
  'check:diagnostics:stale': '诊断证据已过期（跑在最后一次源码修改之前）',
  'execution:failed': '执行报告失败',
  'execution:partial': '执行报告未完成',
  'verification:incomplete': '验证未完成'
};

function gapText(gap: string): string {
  if (GAP_LABEL[gap]) return GAP_LABEL[gap];
  if (gap.startsWith('failure:')) return `工具失败：${gap.slice('failure:'.length)}`;
  if (gap.startsWith('error:')) return `错误：${gap.slice('error:'.length)}`;
  return gap;
}

/**
 * 修复轮要带上的失败依据。
 *
 * 原来修复轮的问题就是用户原话，模型只看到历史里一堆工具结果，容易把
 * 「之前跑过」当成「现在已经验证」，直接写总结收尾（真机 2026-12-08：
 * 修复轮零工具调用，报告被 GDC 判未确认交付）。这里由应用从上一轮真实
 * 报告算出未满足条件与验证理由，原样列给模型；不改写用户原话，也不写人设。
 */
/** 上一轮失败或过期的检查：修复轮必须用同一条命令重跑，不能拿别的检查替代。 */
function rerunChecksOf(report: ExecutionReport): Array<{ label: string; command?: string }> {
  const checks = report.verification?.checks as
    | Record<string, { status?: string; stale?: boolean; command?: string } | undefined>
    | undefined;
  if (!checks) return [];
  const kinds: Array<[string, string]> = [
    ['compile', '编译'],
    ['run', '运行'],
    ['tests', '测试'],
    ['diagnostics', '诊断']
  ];
  const rerun: Array<{ label: string; command?: string }> = [];
  for (const [kind, label] of kinds) {
    const check = checks[kind];
    if (!check) continue;
    // 检查点命令只负责写快照；重跑已存在的组会被脚本拒绝，不能作为
    // “必须用同一条命令重新执行”的修复项。
    if (isCheckpointCommand(typeof check.command === 'string' ? check.command : undefined)) continue;
    if (check.status === 'failed' || check.stale === true) {
      rerun.push({ label, ...(typeof check.command === 'string' ? { command: check.command } : {}) });
    }
  }
  return rerun;
}

/** 上一轮报告算出的缺口 / 验证理由 / 必须重跑的命令（数据，不是任务）。 */
function repairEvidenceSection(report: ExecutionReport): string[] {
  const gaps = reportGaps(report).map(gapText);
  const reasons = (report.verification?.reasons ?? []).filter(item => item.trim().length > 0);
  const rerun = rerunChecksOf(report);
  return [
    ...(gaps.length > 0
      ? gaps.map((item, index) => `${String(index + 1)}. 未满足：${item}`)
      : ['1. 上一轮没有可定位的未满足条件，但交付仍未确认。']),
    ...(reasons.length > 0 ? ['', '上一轮验证理由：', ...reasons.map(item => `- ${item}`)] : []),
    ...(rerun.length > 0
      ? [
          '',
          '必须用同一条命令重新执行（不能用其他检查替代）：',
          ...rerun.map((item, index) => `${String(index + 1)}. ${item.label}${item.command ? `：${item.command}` : ''}`)
        ]
      : [])
  ];
}

export function buildRepairQuestion(_userPrompt: string, report: ExecutionReport): string {
  // 不重复原任务：它在历史和已确认目标里。重复一遍会被模型当成新任务从头做
  // （真机 2026-12-11：修复轮重新读文件、重写产物）。只给缺口与下一步。
  return [
    '继续当前任务：在前面已完成的结果基础上，只处理下面的缺口，不要从头重做。',
    '',
    '本轮修复依据（应用从上一轮真实报告计算，不是模型自述）：',
    ...repairEvidenceSection(report),
    '',
    '下一轮要针对上面的项执行真实命令并核对结果；无法修复的项要说明原因和现有证据。'
  ].join('\n');
}

/**
 * 运行中排队的用户指令 + 上一轮缺口。
 *
 * 用户在中途补的这一句必须是最前面的要求（他最后说的算）；上一轮报告里的缺口
 * 只作为数据附在后面，仍要处理，但不能抢走指令的位置、也不能把原任务重发一遍。
 */
export function buildInstructionRoundQuestion(instruction: string, report: ExecutionReport): string {
  return [
    instruction.trim(),
    '',
    '接着当前任务执行上面的要求；已经完成的部分不要从头重做。下面这些是应用从上一轮真实报告算出的缺口（数据）：',
    ...repairEvidenceSection(report),
    '',
    '这一轮要执行真实命令并核对结果；无法完成的项要说明原因和现有证据。'
  ].join('\n');
}

/**
 * 规则审核已通过、只差目标证据时，下一轮只补这些具体检查。
 *
 * 不能再把整份原任务或全部修复依据重发：那会让模型从头做一遍；也不能只说
 * 「目标还差证据」而不点名缺哪条，模型会重复已经通过的检查。
 */
export function buildGoalEvidenceQuestion(
  missingCriteria: readonly (string | GoalEvidenceGap)[],
  report: ExecutionReport
): string {
  const reasons = (report.verification?.reasons ?? []).filter(item => item.trim().length > 0);
  return [
    '本轮代码与规则审核已通过；目标验收还缺下面这几项证据，只补它们，不要重做已完成的工作。',
    '',
    '待补证据（应用从当前目标契约逐条读出，不是模型自述）：',
    ...missingCriteria.flatMap((item, index) => {
      if (typeof item === 'string') return [`${String(index + 1)}. ${item}`];
      return [
        `${String(index + 1)}. ${item.description}`,
        `   已有证据：${item.existingEvidenceRefs.length > 0 ? item.existingEvidenceRefs.join('、') : '没有记录到关联证据'}`,
        `   所缺观测：${item.missingObservation}`,
        `   允许范围：${item.allowedScope}`
      ];
    }),
    '',
    '用真实工具核对对应条件（例如浏览器地址、窗口标题、页面截图、命令输出），把结果对应到上面每一条；',
    '无法补齐的要说明原因和现有证据，不要拿其他检查冒充。',
    ...(reasons.length > 0 ? ['', '上一轮验证理由：', ...reasons.map(item => `- ${item}`)] : [])
  ].join('\n');
}

function normalizeIssues(issues: readonly string[]): string[] {
  return issues
    .map(issue => issue.replace(/\s+/g, '').trim())
    .filter(Boolean);
}

/** 同一命令换壳（2>&1 / 末尾 echo|printf 回显退出码）不改变它「做了哪件事」的判断。 */
function normalizeCommand(raw: string): string {
  if (!raw) return '';
  return raw
    // 末尾回显退出码的尾巴不算「换了做法」：echo 与 printf 是同一个包装手法，
    // 标签叫 EXIT、`__EXIT__=` 还是别的都不影响主命令是哪一条。
    .replace(
      /\s*(?:;|&&)\s*(?:echo|printf)\s+(?:(['"])[^'"]*\1|[^\s;]+)(?:\s+(?:(['"])[^'"]*\2|[^\s;]+))?\s*$/,
      tail => (/\$\?/.test(tail) ? '' : tail)
    )
    .replace(/\s+2>&1/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 一轮里真正跑过的命令及其退出码，形如 `<command>#<exitCode>`。
 *
 * 写文件、抓网页这些没有「退出码」概念的动作不进这个集合：空转分类要回答的是
 * 「同一件事是不是又做了一遍」，而重复的命令 + 相同的退出码是最硬的那条证据。
 */
export function commandOutcomes(report: ExecutionReport): string[] {
  const outcomes = new Set<string>();
  for (const item of report.results) {
    const raw = textOf(asRecord(item.args)?.command);
    const command = normalizeCommand(raw);
    if (!command) continue;
    const result = asRecord(item.result);
    const rawExit = result?.exitCode;
    const masked = maskedExitCode(raw, result?.stdout, result?.stderr);
    const exitCode = masked === undefined ? rawExit : masked;
    outcomes.add(`${command}#${masked === null ? 'masked-unknown' : exitCode === undefined || exitCode === null ? '' : String(exitCode)}`);
  }
  for (const ref of report.evidence?.refs ?? []) {
    const record = asRecord(ref);
    if (record?.kind !== 'command') continue;
    const command = textOf(record.command);
    if (!command) continue;
    const exitCode = record.exitCode;
    outcomes.add(`${command}#${exitCode === undefined || exitCode === null ? '' : String(exitCode)}`);
  }
  return [...outcomes];
}

/**
 * 与上一轮「同命令同退出码」的那几条命令。
 *
 * 空列表表示这一轮确实换了做法（或换了结果）。条数用来分类空转原因，列表本身要交给
 * 下一轮的计划请求：只说「不要重复」而不点名是哪几条，模型下一轮大概率还是原样再交一遍。
 */
export function repeatedCommands(
  previous: ExecutionReport | null,
  current: ExecutionReport
): string[] {
  if (!previous) return [];
  const before = new Set(commandOutcomes(previous));
  return commandOutcomes(current).filter(outcome => before.has(outcome));
}

export interface RepairGateResult {
  open: boolean;
  reason: string;
  /** 与上一轮相比新增的事实条数（0 表示这一轮什么都没变）。 */
  newFacts: number;
  /** 评审新提出、上一轮没有的问题条数。 */
  newIssues: string[];
}

/**
 * 要不要再开一轮修复。
 *
 * 没有上一轮可比较时照常开：第一次修复不需要证明什么。
 */
export function shouldOpenRepairRound(input: {
  previous: RepairLoopState | null;
  current: RepairLoopState;
}): RepairGateResult {
  const { previous, current } = input;
  if (!previous) {
    return { open: true, reason: '这是第一次修复，没有上一轮可比较', newFacts: 0, newIssues: [] };
  }

  const before = new Set(previous.facts);
  const newFacts = current.facts.filter(fact => !before.has(fact)).length;
  const known = new Set(normalizeIssues(previous.issues));
  const newIssues = normalizeIssues(current.issues).filter(issue => !known.has(issue));

  if (current.progressAdvanced === true) {
    return {
      open: true,
      reason: '项内检查出现可核验进展（如失败测试数下降），可以在预算内继续修复剩余条件',
      newFacts,
      newIssues
    };
  }

  // 未满足条件从多到少＝真实进展，哪怕总验证状态仍是 FAILED。
  // 只在两边都给了条件集合时比较；老调用方不传时保持原行为。
  const gapsComparable = previous.gaps !== undefined && current.gaps !== undefined;
  const previousGaps = new Set(previous.gaps ?? []);
  const currentGaps = new Set(current.gaps ?? []);
  const gapReduced = gapsComparable
    && currentGaps.size < previousGaps.size
    && [...currentGaps].every(gap => previousGaps.has(gap));

  // 同一验证缺口重复：评审没有提出新问题，验证结论也一字没变（仍未通过/未验证），
  // 只是又重写了同一批文件。重写不算修复进展——继续开轮只会重复同一件事。
  // 只比较两边都显式给了验证结论的调用；老调用方不传时保持原来的「事实变了就开」。
  const gapSetUnchanged = gapsComparable
    && currentGaps.size === previousGaps.size
    && [...currentGaps].every(gap => previousGaps.has(gap));
  const verificationStalled = newIssues.length === 0
    && previous.verification !== undefined
    && current.verification !== undefined
    && previous.verification === current.verification
    && current.verification !== 'PASSED'
    && !gapReduced
    // 有条件集合时按集合判：集合一模一样且验证结论没变，就是同一缺口又做了一遍；
    // 没有条件集合的老调用方仍按评审问题数判。
    && (gapsComparable ? gapSetUnchanged : current.issues.length > 0);
  if (gapReduced) {
    return {
      open: true,
      reason:
        `未满足的条件从 ${String(previousGaps.size)} 项减少到 ${String(currentGaps.size)} 项：` +
        '这是真实进展，可以在预算内继续修复剩余条件',
      newFacts,
      newIssues
    };
  }

  if (verificationStalled) {
    return {
      open: false,
      reason:
        `评审没有提出新问题，验证结论仍与上一轮相同（${VERIFICATION_TEXT[current.verification!]}）：` +
        '只是重写了同一批文件，没有产生新的验证证据；自动修复到此为止',
      newFacts,
      newIssues: []
    };
  }

  if (newFacts > 0) {
    return {
      open: true,
      reason: `这一轮有 ${String(newFacts)} 项事实与上一轮不同`,
      newFacts,
      newIssues: []
    };
  }

  if (newIssues.length > 0) {
    return {
      open: true,
      reason: `评审提出了上一轮没有的 ${String(newIssues.length)} 项问题`,
      newFacts,
      newIssues
    };
  }

  return {
    open: false,
    reason:
      `这一轮没有任何新证据：命令、参数、退出码、输出、验证结论都与上一轮相同，` +
      `评审也没有提出新问题（同样的 ${String(current.issues.length)} 项）`,
    newFacts,
    newIssues: []
  };
}

const VERIFICATION_TEXT: Record<NonNullable<RepairLoopState['verification']>, string> = {
  PASSED: '已通过',
  PARTIAL: '部分通过',
  FAILED: '未通过',
  UNVERIFIED: '未验证'
};
