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
import { verificationIsComplete } from './task-view';
import { maskedExitCode } from './verification-evidence';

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

/**
 * 报告 → 交付三态。
 *
 * 决策函数要的是「做完了吗 / 验过了吗」的可核对口径，不是报告自述的 `nextAction`：
 * `partial` 说明活没干完，execution 记 `PENDING`；改了代码但四项检查没齐，verification
 * 记 `PARTIAL` 而不是 `PASSED`。这里不推断，只翻译报告里已有的字段。
 */
export function deliveryFromReport(
  report: ExecutionReport,
  goal: GoalContractFit = 'UNKNOWN'
): DeliveryState {
  const execution = report.status === 'completed'
    ? 'COMPLETED'
    : report.status === 'cancelled'
      ? 'CANCELLED'
      : report.status === 'failed'
        ? 'FAILED'
        : 'PENDING';
  const checks = report.verification?.checks;
  const anyFailed = Boolean(
    checks && (
      checks.compile.status === 'failed' ||
      checks.tests.status === 'failed' ||
      checks.run?.status === 'failed' ||
      checks.diagnostics?.status === 'failed'
    )
  );
  const verification = anyFailed
    ? 'FAILED'
    : !report.verification
      ? 'UNVERIFIED'
      : verificationIsComplete(report.verification)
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
