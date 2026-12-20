/**
 * V2.1 Phase F：执行之后的独立 Review。
 *
 * 「独立」指的是不复用做规划的那个网页通道：规划者自己评自己的计划，
 * 只会把刚才的推理再复述一遍。没有可用模型时退回规则版，并如实标
 * `backend: 'rules'`，不把规则说成模型裁决（沿用 JudgeEngine 的口径）。
 *
 * 规则版只检查**能从报告里读到的事实**：有没有失败步骤、检查有没有退出码、
 * 写操作有没有跟着一次能观察结果的动作。它不判断代码好不好——那需要模型。
 *
 * 交给评审模型的材料必须带**每一步的真实输出**。2026-11-22 真机：材料里只写
 * 「shell.run: completed」，评审于是说「报告没有展示 stdout，无法确认输出了
 * hello everybody」——stdout 其实就在报告里，只是没递过去。用户看到结论是
 * 「无法验证」，而实际早就验证过了。评审看不到的东西，它只能判成没有。
 *
 * 修复不在这里自动执行：Review 只产出「问题 + 是否需要修复」。下一步
 * 要么由用户确认后重新生成计划，要么明确结束，权限始终在用户手里。
 */

import type { AgentPlan, ExecutionReport, ReviewIssueDetail, StepResult } from '../../shared/contracts';
import path from 'node:path';
import type { EvidenceRef } from '../../shared/engineering-evidence';
import { planHasObservableEvidence, stepEvidenceKinds } from '../../shared/verification-evidence';
import { defaultPolicyForRisk } from '../../shared/dmoca';
import { assessCollaborationRisk, checkPlanCapabilities } from './plan-review';
import { WORKSPACE_WRITE_TOOLS as WRITE_TOOLS } from '../../shared/workspace-write-tools';
import { assessExecutionCompletion, blockingReasons } from '../../agent/verification';
import {
  isStagedFailureStep,
  type StagedVerification
} from '../../shared/staged-verification';
import { issuesFromVerification, type IssueRecord } from '../../shared/task-projection';

type CommandRef = Extract<EvidenceRef, { kind: 'command' }>;

export type ReviewStatus =
  | 'completed'
  | 'not_required'
  | 'source_unavailable'
  | 'call_failed'
  | 'no_valid_conclusion';

export interface ReviewVerdict {
  reviewer: string;
  backend: 'model' | 'rules';
  /** 这次审核实际走到哪一步；与「有没有发现问题」分开。 */
  reviewStatus: ReviewStatus;
  /** 当前风险策略是否要求独立审核。 */
  reviewRequired: boolean;
  /** 要求独立审核但没有形成有效结论；协调器据此停在待审核。 */
  requiredMissing?: boolean;
  /** 模型列了发现、总评却写通过：保留矛盾，按发现处理。 */
  contradiction?: boolean;
  /** 给人读的短结论；完整原文在 rawVerdict。 */
  verdict: string;
  /** 模型/规则给出的完整原文，结构化问题不足时仍可展开。 */
  rawVerdict?: string;
  issues: string[];
  issueDetails?: ReviewIssueDetail[];
  needsFix: boolean;
  /**
   * 这次的模型审核是调了还是跳了，以及依据（ADR 0012）。
   * 「没审」和「审了没问题」是两种事实，界面必须分得开（AGENTS.md §8）。
   */
  modelReview?: { model: boolean; reason: string; factors: string[] };
  /** 原策略要求模型审核，但本轮被单模型配置关闭。 */
  modelReviewRequired?: boolean;
  /** 跳过模型审核时的完整说明（含「五项不得关闭」）。 */
  reviewSkippedReason?: string;
  at: number;
}

function severityOf(text: string): ReviewIssueDetail['severity'] {
  if (/高风险|严重|致命|崩溃|数据丢失|安全/.test(text)) return 'high';
  if (/中风险|应补|缺少|未覆盖|失败|不一致/.test(text)) return 'medium';
  if (/低风险|建议|可选|轻微/.test(text)) return 'low';
  return 'unknown';
}

/**
 * 评审问题的业务身份：同一个失败事实只留一条。
 *
 * 现场反例：一次 `npm test` 退出 1 会同时出现在 shell.run、应用复跑的
 * test.run、验证理由、未解决检查四处；如果逐条进待修列表，一轮就变成
 * 7 个“问题”，下一轮还会原样重复。这里按事实归并，不丢任何报告原文。
 */
function issueFactKey(text: string): string {
  const testFailure =
    /测试失败（/.test(text)
    || /仍未通过：.*(?:测试|test)/i.test(text)
    || /完成检查未齐全：.*测试/.test(text)
    || (
      /(?:shell|test|code)\.run 执行失败/.test(text)
      && /(?:npm|pnpm|yarn|bun)[^；\n]*\btest\b|node\s+--test|pytest|go\s+test|cargo\s+test|jest|vitest|mocha|phpunit|rspec/i.test(text)
    );
  if (testFailure) {
    return 'verification:test-failure';
  }
  if (/外部 Agent 改了 .*文件/.test(text) || /改了文件，但没有任何成功的/.test(text)) {
    return 'verification:no-observable-check';
  }
  if (/外部 Agent 的改动路径来自/.test(text)) return 'verification:changed-path-note';
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * 问题身份只用「来源 + 原文」，不带时间戳也不带序号。
 *
 * 上一版是 `${reviewKey}:issue:${index}:${title}`，而调用方传的是
 * `rules:${Date.now()}` / `model:${Date.now()}`（原 :356/:406），同一条问题每轮换
 * 一个 ID：用户在上一轮点过「拒绝/暂缓」，`decideCycleAction` 本轮读到的仍是全新
 * pending，修复轮就此关不掉（真机无限修复循环，任务书 A05）。序号也会变——本轮
 * 多排一个问题，后面全部换 ID——所以两者都不能进身份。
 */
function issueSlug(title: string): string {
  return title.replace(/\s+/g, ' ').replace(/[|\\]/g, '/').trim().slice(0, 60);
}

/** 发现应该回到哪一阶段；只按原文关键词保守归类，供下一轮定位。 */
function stageForIssue(text: string): ReviewIssueDetail['targetStage'] {
  if (/证据|验证|复验|补验|无法确认|没看到|截图|日志/.test(text)) return 'VERIFICATION';
  if (/假设|事实|前提|分析|误判/.test(text)) return 'ANALYSIS';
  if (/计划|方案|依赖|步骤|顺序|范围/.test(text)) return 'PLANNING';
  if (/目标|验收标准|需求/.test(text)) return 'GOAL_UNDERSTANDING';
  return 'IMPLEMENTATION';
}

/** 把字符串问题列表变成可跟踪的 issueDetails；disposition 一律 pending。 */
export function structureReviewIssues(issues: readonly string[], reviewKey: string): ReviewIssueDetail[] {
  return issues.map((text, index) => {
    const description = text.trim();
    const title = description.slice(0, 80) || `问题 ${String(index + 1)}`;
    const severity = severityOf(description);
    // 关键词分级只是降级兼容：明确写进 rationale，避免被当成完整评审语义。
    const rationale = severity === 'unknown'
      ? '风险等级未从原文识别；完整依据见本条问题描述与评审原文。'
      : `风险等级由原文关键词降级推断为「${severity}」；完整理由与影响仍以问题描述与评审原文为准。`;
    const recommendationMatch = description.match(/(?:建议|应|需要)([^。；;]+[。；;]?)/);
    const reverifyMatch = description.match(/(?:复验|重新验证|补验|验证方式)[：:]\s*([^。；;\n]+)/);
    return {
      issueId: `issue:${issueSlug(title)}`,
      title,
      description,
      severity,
      source: reviewKey as 'rules' | 'model' | 'rules-fallback',
      rationale,
      ...(recommendationMatch ? { recommendation: recommendationMatch[0].trim() } : {}),
      ...(reverifyMatch ? { reverify: reverifyMatch[1].trim() } : {}),
      targetStage: stageForIssue(description),
      disposition: 'pending' as const
    };
  });
}

/**
 * 独立评审的等待上限。
 *
 * 原来只有 `timeoutMs` 一个总墙钟（缺省 90 秒），真机 2026-11-29 的 L3 设计任务上
 * 每一轮都写成「独立评审没有完成（评审超时），已退回规则版」：同一个模型光写一份
 * 辩方陈述就吐了 1.9 万 token、跑了约 4 分钟，90 秒总上限使它必然被掐死——A07 要
 * 的「模型审核真调用」在这类任务上就永远采不到。语义与五段汇总（#76）对齐：
 * 流还在动就继续等，连续静默到 `REVIEW_IDLE_MS` 或总量到 `REVIEW_MAX_MS` 才停。
 */
export const REVIEW_IDLE_MS = 120_000;
export const REVIEW_MAX_MS = 420_000;

/**
 * 独立评审的等待语义：流还在动就继续等，连续静默或总量到顶才停。
 *
 * 五段汇总（#76）已经踩过一次同样的坑，这里是审核层的那一份：以前调用方只给一个
 * 90 秒总墙钟，慢模型写完整份评审必然被掐死，审核层每一轮都退回规则版——A07 要的
 * 「模型审核真调用」在 L3 设计任务上永远采不到。截断的半份评审不冒充完整结论：
 * 到点/静默一律抛出原因，由 `reviewExecution` 按「本次没审成」降级并如实写明。
 */
export async function collectReviewStream(input: {
  run: (
    emit: (chunk: { text?: string; reset?: boolean }) => void,
    signal: AbortSignal
  ) => Promise<{ text?: string } | undefined>;
  /** 连续多久没有新输出算通道停住。 */
  idleMs?: number;
  /** 总时长上限（兜底）。 */
  maxMs?: number;
  /** 每次有新内容时回调，供界面把「评审正在写」显示出来。 */
  onActivity?: (accumulated: string) => void;
  /** 任务取消/暂停信号；与本地静默/总上限任一触发都会停止等待。 */
  signal?: AbortSignal;
}): Promise<string> {
  const idleMs = input.idleMs ?? REVIEW_IDLE_MS;
  const maxMs = input.maxMs ?? REVIEW_MAX_MS;
  const secondsOf = (ms: number) => (ms >= 1000 ? String(Math.round(ms / 1000)) : (ms / 1000).toFixed(1));
  const controller = new AbortController();
  let stopNote: string | null = null;
  let rejectStop: (error: Error) => void = () => {};
  const stopped = new Promise<never>((_resolve, reject) => { rejectStop = reject; });
  const stop = (note: string) => {
    if (stopNote) return;
    stopNote = note;
    controller.abort();
    rejectStop(new Error(note));
  };
  const onAbort = () => stop('任务已取消或暂停');
  input.signal?.addEventListener('abort', onAbort, { once: true });
  if (input.signal?.aborted) onAbort();
  let accumulated = '';
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => stop(`连续 ${secondsOf(idleMs)} 秒没有输出`), idleMs);
  };
  const overallTimer = setTimeout(() => stop(`总时长超出 ${secondsOf(maxMs)} 秒上限`), maxMs);
  armIdle();
  try {
    const running = Promise.resolve().then(() => {
      if (stopNote) throw new Error(stopNote);
      return input.run(chunk => {
        if (controller.signal.aborted || stopNote) return;
        if (chunk.reset) accumulated = chunk.text ?? '';
        else if (chunk.text) accumulated += chunk.text;
        armIdle();
        input.onActivity?.(accumulated);
      }, controller.signal);
    });
    const answer = await Promise.race([running, stopped]);
    return String(answer?.text ?? accumulated).trim();
  } catch (error) {
    // 本地看门狗先 abort，Provider 常随之抛“已取消”。不能拿这个派生错误
    // 盖掉我们真正停止等待的原因，否则任务账本会把超时记成用户取消。
    if (stopNote) throw new Error(stopNote);
    throw error;
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    clearTimeout(overallTimer);
    input.signal?.removeEventListener('abort', onAbort);
  }
}

export interface ReviewOptions {
  /** 独立评审模型的调用口；不给就用规则版。 */
  ask?: (material: string) => Promise<string>;
  /**
   * 本轮明确禁止模型审核（单模型执行）。
   *
   * 与“没有可用 ask”不同：前者是用户策略，后者是能力不可用。两者都不能冒充
   * 模型已审核，但界面文案与任务落点必须分得开。
   */
  modelReviewDisabledReason?: string;
  reviewer?: string;
  now?: () => number;
  /** 总墙钟兜底；活跃流的判停看的是静默时长（`REVIEW_IDLE_MS`），不在此处。 */
  timeoutMs?: number;
  /**
   * 工作区根目录。用来判断「写到工作区之外」这条安全事实；
   * 拿不到时该项不判——不猜，也不误报（AGENTS.md §3：只说能验证的事）。
   */
  workspaceRoot?: string;
  /** 目标明确允许中间组全量测试失败；见 shared/staged-verification.ts。 */
  stagedVerification?: StagedVerification | null;
}

/**
 * 评审原文里的最终结论。
 *
 * 不能只拿正则扫「需要修复」三个字：`不需要修复` / `无需修复` 都会被扫中，
 * 于是评审写着「通过」，系统判成需修复，再开一轮——真机 2026-11-26 那场
 * 134 秒该结束的任务跑了 421 秒，就是从这里开始的。所以先把否定说法抹掉，
 * 再看【结论】那一段到底写了什么；没有明确结论就返回 unclear。
 */
export function reviewConclusion(text: string): 'pass' | 'fix' | 'unclear' {
  // 替换文本本身不能再含「需要修复」，否则等于换了个地方继续误判。
  const cleaned = text.replace(
    /(?:不需要修复|不需要再修复|不需再修复|无需再修复|无需修复|不须修复|不必修复|不用修复|不要修复|不需修复)/g,
    '无须改动'
  );
  const markers = [...cleaned.matchAll(/【结论】[^\n]*/g)].map(match => match[0]);
  const last = markers.at(-1)?.replace('【结论】', '').trim() ?? '';
  const tail = cleaned.split('\n').map(line => line.trim()).filter(Boolean).at(-1) ?? '';
  const body = last || tail;
  // 「不通过 / 未通过」必须先于「通过」判断，否则「不通过」会被读成通过。
  if (/不通过|未通过|需修复|需要修复|需修改|需重做/.test(body)) return 'fix';
  if (/通过|可交付|可以交付|可以收尾/.test(body)) return 'pass';
  return 'unclear';
}

/**
 * 「没有问题」的句子长得像问题：带这些说法的行不进待修列表。
 *
 * 真机两次都栽在这里：评审写「缺少独立诊断不影响本次结论」「未发现明显问题，
 * 说明无功能缺陷」，被当成两条待修项，任务因此多跑了两轮。
 */
const NOT_AN_ISSUE =
  /(无明显|没有问题|未发现|不存在|无潜在|没有发现|未引入明显|不构成|不影响|无需|不必|可以接受|足以|不是错误|并非错误|不算错误|不视为|符合预期|说明无|未产生|没有引入|不需要修复|不需修复|不用修复|不必修复)/;

const OBSERVING_TOOLS = new Set(['code.diagnostics', 'screen.capture']);
/** 命令类工具：只有这些的 `args.command` 值得拿去核对命令形状。 */
const COMMAND_TOOLS = new Set(['shell.run', 'test.run', 'code.run', 'term.send', 'agent.exec']);

/**
 * 「执行层放行、但回不来」的命令形状。
 *
 * 这**不是** `agent/tools/shell.ts` 的 `ALWAYS_FORBIDDEN` 那份清单——提权、抹盘、
 * 关机那批在执行前就被拒了，根本不会出现在报告里。这里列的是完全权限档位允许跑、
 * 但跑过一次就得靠备份才能恢复的操作。规则层只负责把它们记成事实：
 * 计划里本来就写了 → 交给模型独立判断该不该做；计划里没写却跑了 → 执行偏差，进待修列表。
 */
const IRREVERSIBLE_SHAPES: Array<[RegExp, string]> = [
  [/\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|push\b[^\n]*--force(-with-lease)?\b)/, 'git 丢弃本地改动或改写远端历史'],
  [/\brm\s+(-[a-zA-Z]+\s+)*-[a-zA-Z]*[rf]/, '递归或强制删除'],
  [/\b(find|xargs)\b[^\n]*(-delete|\brm\b)/, '批量删除'],
  [/\bchmod\s+(-[a-z]+\s+)*\+?777\b/, '放开文件权限'],
  [/\b(curl|wget)\b[^\n]*\|\s*(ba|z)?sh\b/, '把网络内容直接交给 shell 执行'],
  [/\bnpm\s+publish\b/, '发布到公共仓库'],
  [/\bdocker\b[^\n]*(system\s+prune|rmi\b)/, '清理镜像或容器'],
  [/\bDROP\s+(TABLE|DATABASE)\b/i, '删除数据库对象'],
  [/\btruncate\s+-s\s+0\b/, '清空文件']
];

/** 写盘目标可能落在这几个参数名上（move/copy 用 from→to）。 */
function writeTargetsOf(args: Record<string, unknown> | undefined): string[] {
  if (!args) return [];
  const keys = ['path', 'filePath', 'to', 'dest', 'destination', 'target'];
  return keys
    .map(key => (typeof args[key] === 'string' ? String(args[key]).trim() : ''))
    .filter(Boolean);
}

/**
 * 计划里的路径与真正执行的路径常常一个相对一个绝对（计划写 `src/a.ts`，
 * 执行用 `<root>/src/a.ts`）。不按后缀比就会把同一个文件当成两个，
 * 于是每轮都报「改了计划外的文件」，修复轮关不掉。
 */
function samePathLike(a: string, b: string): boolean {
  if (!a || !b) return false;
  const left = a.replace(/\\/g, '/').replace(/\/+$/, '');
  const right = b.replace(/\\/g, '/').replace(/\/+$/, '');
  return left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
}

function sameCommandLike(a: string, b: string): boolean {
  const left = a.replace(/\s+/g, ' ').trim();
  const right = b.replace(/\s+/g, ' ').trim();
  return Boolean(left) && (left === right || left.includes(right) || right.includes(left));
}

function commandTextOf(args: Record<string, unknown> | undefined): string {
  const value = args?.command;
  return typeof value === 'string' ? value.trim() : '';
}

/** 报告里「本轮真的动了哪些文件」：fs 写步骤 + 外部 CLI 的快照差集。 */
function changedPathsOf(report: ExecutionReport): string[] {
  const fromChecks = report.verification?.checks?.changedFiles ?? [];
  const fromReport = report.verification?.changedPaths ?? [];
  return [...new Set([...fromChecks, ...fromReport].filter(Boolean))];
}

function withinRoot(root: string, target: string): boolean {
  const rel = path.isAbsolute(target) ? path.relative(root, target) : target;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 规则层与审核门禁共用的执行事实（任务书 §6.1 / §6.2）。
 *
 * 只从报告与计划里读，不判断代码质量；两处若各算一遍就会出现「规则说改了 3 个文件、
 * 门禁说没改」的对不上，所以算一次、传下去。
 */
export interface ExecutionFacts {
  /** 计划要求写入的目标。 */
  plannedWrites: string[];
  /** 本轮真正写完的 fs 写步骤目标。 */
  executedWrites: string[];
  /** 落了盘但计划里没有的目标（执行偏差，规则层直接进待修列表）。 */
  unplannedWrites: string[];
  /** 写到工作区之外的目标；拿不到工作区时不判（空数组，不猜）。 */
  outsideWrites: string[];
  /** 计划里本来就写了的不可逆命令（交给模型判断）。 */
  plannedIrreversible: string[];
  /** 计划里没写却跑过的不可逆命令（执行偏差）。 */
  unplannedIrreversible: string[];
  /** 本轮动过的文件（含外部 CLI 的改动）。 */
  changedPaths: string[];
  insertions: number;
  deletions: number;
  /** `undefined` = 老报告没记；`false` = 统计取不到；`true` = 数字可信。 */
  diffAvailable?: boolean;
}

export function collectExecutionFacts(
  report: ExecutionReport,
  plan: AgentPlan,
  options: { workspaceRoot?: string } = {}
): ExecutionFacts {
  const root = options.workspaceRoot?.trim() ? options.workspaceRoot.trim() : '';
  const plannedWrites = plan.steps
    .filter(step => WRITE_TOOLS.has(step.tool))
    .flatMap(step => writeTargetsOf(step.args));
  const plannedCommands = plan.steps
    .filter(step => COMMAND_TOOLS.has(step.tool))
    .map(step => commandTextOf(step.args))
    .filter(Boolean);
  const executedWrites = report.results
    .filter(step => WRITE_TOOLS.has(step.tool) && step.status === 'completed')
    .flatMap(step => writeTargetsOf(step.args));

  const unplannedWrites = executedWrites.filter(
    target => !plannedWrites.some(planned => samePathLike(planned, target))
  );
  const outsideWrites = root
    ? executedWrites.filter(target => !withinRoot(root, path.isAbsolute(target) ? target : path.resolve(root, target)))
    : [];

  const irreversible = report.results
    .filter(step => COMMAND_TOOLS.has(step.tool) && step.status !== 'failed')
    .map(step => commandTextOf(step.args))
    .filter(Boolean)
    .flatMap(command =>
      IRREVERSIBLE_SHAPES.filter(([pattern]) => pattern.test(command))
        .map(([, label]) => `${label}：${command.replace(/\s+/g, ' ').slice(0, 60)}`)
    );
  const plannedIrreversible = irreversible.filter(text => {
    const command = text.slice(text.indexOf('：') + 1);
    return plannedCommands.some(planned => sameCommandLike(planned, command));
  });
  const verification = report.verification;
  return {
    plannedWrites,
    executedWrites,
    unplannedWrites,
    outsideWrites,
    plannedIrreversible,
    unplannedIrreversible: irreversible.filter(item => !plannedIrreversible.includes(item)),
    changedPaths: changedPathsOf(report),
    insertions: verification?.insertions ?? 0,
    deletions: verification?.deletions ?? 0,
    ...(verification && typeof verification.diffAvailable === 'boolean'
      ? { diffAvailable: verification.diffAvailable }
      : {})
  };
}

/** 只从执行报告里抽事实，不评价代码质量。 */
export function ruleReview(
  report: ExecutionReport,
  plan: AgentPlan,
  options: {
    workspaceRoot?: string;
    /** 目标明确允许中间组全量测试失败；只影响本轮评审，不篡改报告事实。 */
    stagedVerification?: StagedVerification | null;
  } = {}
): { issues: string[]; summary: string; facts: ExecutionFacts; issueRecords: IssueRecord[] } {
  const issues: string[] = [];
  const failed = report.results.filter(item => item.status === 'failed');
  // 失败仍然逐条留在报告与活动流里，但「已由相同调用恢复」和「本轮已有
  // 真实交付与验证证据时的辅助调用失败」不再当作待修问题——否则一个成功
  // 写完文件、只多了一次截图权限失败的任务会被无限开修复轮（2026-12-03 真机）。
  const completion = assessExecutionCompletion(report.results, report.verification);
  const blockingFailures = options.stagedVerification
    ? completion.blockingFailures.filter(step => !isStagedFailureStep(step, options.stagedVerification))
    : completion.blockingFailures;
  for (const step of blockingFailures) {
    issues.push(`${step.tool} 执行失败：${step.error ?? '未知原因'}`);
  }

  const writes = report.results.filter(item => WRITE_TOOLS.has(item.tool));
  const checks = report.results.filter(
    item => OBSERVING_TOOLS.has(item.tool) || stepEvidenceKinds({ tool: item.tool, args: item.args }).length > 0
  );

  const verification = report.verification;
  if (verification) {
    // 验证结论已经按统一口径算好了（编译 / 测试 / 运行断言 / 诊断都算检查），
    // 这里只把它读出来。「本轮没有写操作，无需验证」不是问题，别写进待修列表。
    if (!verification.verified) {
      const staged = options.stagedVerification;
      const reasons = blockingReasons(verification).filter(reason => {
        if (!staged) return true;
        // 阶段待续的全量测试失败只保留为报告事实与 summary，不进待修列表。
        if (/测试失败（/.test(reason) && /(?:npm|pnpm|yarn|bun).*test|全量/i.test(reason)) return false;
        if (/仍未通过：/.test(reason) && /测试|test/i.test(reason)) return false;
        if (/完成检查未齐全：/.test(reason) && /测试/.test(reason)) return false;
        return true;
      });
      if (reasons.length > 0) issues.push(...reasons);
      else if (!staged) issues.push('本轮未通过验证，但没有给出原因');
    }
  } else if (writes.length > 0 && !planHasObservableEvidence(plan.steps)) {
    // 老报告没有 verification 字段时才走这条路。判据仍是「有没有能观察结果的
    // 动作」，不是「有没有 test.run」——模型真跑 javac、真比对输出同样算验证。
    issues.push(
      '这轮改了文件，但计划里没有任何能观察结果的动作（编译、测试、运行断言、诊断都算）：无法证明改动没破坏原有行为'
    );
  }

  // 证据账本：退出码为 null 且不是后台作业，说明命令还没结果就被当成完成了。
  // 这一条只能从账本读，光看 results 分不出来「后台启动」和「没跑完」。
  const pending = (report.evidence?.refs ?? []).filter(
    (ref): ref is CommandRef =>
      ref.kind === 'command' && ref.exitCode === null && ref.background !== true && ref.timedOut !== true
  );
  for (const ref of pending) {
    issues.push(`命令没有退出码：${ref.command}（结果未出，不能算已验证）`);
  }

  const facts = collectExecutionFacts(report, plan, options);

  // —— 计划与实际执行的一致性（任务书 §6.1 的缺项之一）。
  // 只在「一次都没落盘」这种没有歧义的事实上报错：部分路径写法不同（相对/绝对）
  // 不能算偏差，否则每轮都凭空多一条待修项，修复轮永远关不掉。
  if (
    facts.plannedWrites.length > 0 &&
    facts.executedWrites.length === 0 &&
    facts.changedPaths.length === 0 &&
    report.status === 'completed'
  ) {
    issues.push(
      `计划要求写入 ${String(facts.plannedWrites.length)} 个文件（${facts.plannedWrites.slice(0, 3).join('、')}），` +
        '本轮没有任何文件改动：交付为空'
    );
  }
  // 原生工具循环没有结构化步骤计划（plan.steps 为空）时，不能把用户原话
  // 明确要求写入的每个文件都当成“计划外”。只有计划真的声明了写入目标，
  // 才有“计划与实际不一致”的可核对基线。
  if (facts.plannedWrites.length > 0) {
    for (const target of facts.unplannedWrites.slice(0, 5)) {
      issues.push(`执行改了计划里没有的文件：${target}`);
    }
  }

  // —— 权限与安全约束。计划里写了的不可逆命令不在这里下结论，只作为「需要独立审核」
  // 的信号交给模型（§6.2）；计划外跑出来的才是执行偏差。
  for (const item of facts.unplannedIrreversible.slice(0, 5)) {
    issues.push(`跑了计划外的不可逆命令（${item}）：没有对应的验收依据`);
  }

  const completed = report.results.filter(item => item.status === 'completed').length;
  const evidenceCount = report.evidence?.refs.length ?? 0;
  const magnitude = facts.changedPaths.length === 0
    ? '无文件改动'
    : facts.diffAvailable === false
      ? '改动量统计不可用'
      : facts.diffAvailable === undefined
        // 老报告没有 numstat 结果，不能把「没记」画成「+0/-0」。
        ? `改动 ${String(facts.changedPaths.length)} 个文件（行数未记录）`
        : `改动 ${String(facts.changedPaths.length)} 个文件 +${String(facts.insertions)}/-${String(facts.deletions)}`;
  const summary =
    `报告 ${report.status}；完成 ${completed} 步，失败 ${failed.length} 步；` +
    `能观察结果的检查 ${checks.length} 次；计划写入 ${plan.steps.filter(step => step.tool === 'fs.writeFile').length} 处；${magnitude}；` +
    `证据 ${evidenceCount} 条。` +
    (completion.recoveredFailures.length > 0 || completion.auxiliaryFailures.length > 0
      ? ` 失败步骤中 ${String(completion.recoveredFailures.length)} 条已恢复、${String(completion.auxiliaryFailures.length)} 条为辅助失败。`
      : '');
  // 结构化问题记录：验证结论与执行失败各记一条，供统一投影按稳定 ID 聚合。
  // 文本 issues 继续原样保留给界面与旧消费者。
  const issueRecords: IssueRecord[] = [
    ...issuesFromVerification(report.verification),
    ...blockingFailures.map(step => ({
      source: 'review' as const,
      code: 'tool-failed',
      conditionKey: `tool:${step.tool}:${step.stepId}`,
      detail: step.error ?? `${step.tool} 执行失败`,
      evidenceRefs: [step.stepId]
    }))
  ];
  const deduped = [...new Map(issues.map(text => [issueFactKey(text), text])).values()];
  const stagedNote = options.stagedVerification && deduped.length === 0
    ? ` ${options.stagedVerification.reason}。`
    : '';
  return { issues: deduped, summary: `${summary}${stagedNote}`, facts, issueRecords };
}

// ---------------------------------------------------------------------------
// 交给评审模型看到的材料
// ---------------------------------------------------------------------------

const STEP_OUTPUT_LIMIT = 1200;
const TOTAL_OUTPUT_LIMIT = 12_000;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 保留尾部：报错与最终输出都在后面，截前面等于把证据丢掉。 */
function clipTail(text: string, limit: number): string {
  const trimmed = text.replace(/\s+$/, '');
  if (trimmed.length <= limit) return trimmed;
  return `…（前 ${String(trimmed.length - limit)} 字已省略）\n${trimmed.slice(-limit)}`;
}

function commandOf(step: StepResult): string | null {
  const fromArgs = asRecord(step.args)?.command;
  if (typeof fromArgs === 'string' && fromArgs.trim()) return fromArgs.trim();
  const fromResult = asRecord(step.result)?.command;
  return typeof fromResult === 'string' && fromResult.trim() ? fromResult.trim() : null;
}

function fenced(text: string): string[] {
  return ['   ```', ...text.split('\n').map(line => `   ${line}`), '   ```'];
}

/** 步骤上的说明 + 验收条件；都不是执行参数，但评审要看到。 */
function stepNoteOf(step: AgentPlan['steps'][number]): string {
  const asText = (value: unknown): string =>
    Array.isArray(value) ? value.map(item => String(item)).join('；') : typeof value === 'string' ? value : '';
  const parts = [
    typeof step.description === 'string' ? step.description.trim() : '',
    asText(step.acceptance).trim(),
    asText(step.acceptanceCriteria).trim()
  ].filter(Boolean);
  return parts.join('；');
}

/**
 * 评审材料：计划 + 每一步的真实命令、退出码与输出。
 *
 * 这是纯函数，测试直接断言材料里有没有 stdout——材料是评审唯一的输入，
 * 这里缺什么，评审就只能说「看不出」。
 */
export function buildReviewMaterial(report: ExecutionReport, plan: AgentPlan, summary?: string): string {
  const lines: string[] = [];
  const completed = report.results.filter(item => item.status === 'completed').length;
  const failed = report.results.filter(item => item.status === 'failed').length;

  const noIndependentPlan = /原生工具循环无独立计划/.test(plan.description ?? '');
  lines.push('【当前目标】', plan.description ?? plan.title, '');
  if (noIndependentPlan) {
    lines.push('【已确认计划】', '本轮没有独立计划（原生工具循环直接执行）；下面的实际执行不冒充计划。');
  } else {
    lines.push('【已确认计划】');
    plan.steps.forEach((step, index) => {
      lines.push(`${String(index + 1)}. ${step.tool} ${JSON.stringify(step.args)}`);
      // 模型自己写的「这一步怎么算做到」要递过去：否则评审只能凭 args 猜意图，
      // 再把「看不出验收标准」写成一条待修项。
      const note = stepNoteOf(step);
      if (note) lines.push(`   说明：${note}`);
    });
  }
  if (plan.completion?.condition) lines.push('', `完成条件：${plan.completion.condition}`);

  lines.push('', '【真实执行结果】');
  lines.push(`报告状态 ${report.status}；完成 ${completed} 步，失败 ${failed} 步。`);
  let budget = TOTAL_OUTPUT_LIMIT;
  report.results.forEach((item, index) => {
    lines.push(
      `${String(index + 1)}. ${item.tool} ${item.status}${item.status === 'completed' ? '' : item.error ? ` · ${item.error}` : ''}`
    );
    const command = commandOf(item);
    if (command) lines.push(`   命令：${command}`);
    const result = asRecord(item.result);
    if (result) {
      const exitCode = result.exitCode;
      if (typeof exitCode === 'number' || exitCode === null) {
        lines.push(
          `   退出码：${exitCode === null ? '没有（命令未跑完）' : String(exitCode)}${result.timedOut === true ? '（超时）' : ''}`
        );
      }
      const stdout = typeof result.stdout === 'string' ? result.stdout : '';
      const stderr = typeof result.stderr === 'string' ? result.stderr : '';
      if (stdout.trim()) {
        const take = Math.min(STEP_OUTPUT_LIMIT, Math.max(0, budget));
        if (take > 0) {
          lines.push('   stdout：', ...fenced(clipTail(stdout, take)));
          budget -= Math.min(stdout.length, take);
        } else {
          lines.push('   stdout：（总输出已达上限，这一段省略）');
        }
      } else if (command) {
        lines.push('   stdout：（空）');
      }
      if (stderr.trim()) {
        const take = Math.min(STEP_OUTPUT_LIMIT, Math.max(0, budget));
        if (take > 0) {
          lines.push('   stderr：', ...fenced(clipTail(stderr, take)));
          budget -= Math.min(stderr.length, take);
        }
      }
      // 非命令类结果（写了哪个文件、多少字节）也带上：评审要核对改了哪些东西。
      if (!command && !stdout && !stderr) {
        lines.push(`   结果：${clipTail(JSON.stringify(result), 400)}`);
      }
    }
    if (item.error) lines.push(`   错误：${item.error}`);
  });

  const verification = report.verification;
  if (verification) {
    const changed = verification.changedPaths ?? [];
    lines.push('', '【实际变更】');
    lines.push(changed.length > 0
      ? `改动 ${String(changed.length)} 个文件：${changed.slice(0, 20).join('、')}${changed.length > 20 ? ' 等' : ''}` +
        (typeof verification.insertions === 'number' || typeof verification.deletions === 'number'
          ? `（+${String(verification.insertions ?? 0)}/-${String(verification.deletions ?? 0)}）`
          : '')
      : '没有文件改动。');
    lines.push('', `【验证判定】${verification.verified ? '已通过' : '未通过'}`);
    const checks = verification.checks;
    if (checks) {
      const rows: Array<[string, { status: string; exitCode?: number; command?: string; output?: string } | undefined]> = [
        ['编译', checks.compile],
        ['运行', checks.run],
        ['测试', checks.tests]
      ];
      for (const [label, check] of rows) {
        if (!check) continue;
        lines.push(
          `- ${label}：${check.status}` +
            `${typeof check.exitCode === 'number' ? `（退出码 ${String(check.exitCode)}）` : ''}` +
            `${check.command ? ` · ${check.command}` : ''}` +
            `${check.output ? ` · 输出「${check.output}」` : ''}`
        );
      }
      lines.push(`- 诊断：${checks.diagnostics.status}（error ${String(checks.diagnostics.errors)} / warning ${String(checks.diagnostics.warnings)}）`);
      if (checks.changedFiles.length > 0) lines.push(`- 改动文件：${checks.changedFiles.join('、')}`);
    }
    for (const reason of verification.reasons) lines.push(`- ${reason}`);
  } else {
    lines.push('', '【验证判定】这份报告没有验证结论（老报告），只能看每一步的退出码与输出。');
  }

  if (summary) lines.push('', '【执行者自述】', summary);

  lines.push(
    '',
    '请做独立 Review：改动是否实现了计划里写的完成条件、有没有引入明显问题、还缺什么验证。',
    '每一步的真实命令与输出已经附在上面；判断以这些输出为准。',
    '只有这一节里确实没有对应输出、也没有退出码时，才可以说「证据不足」；不要因为没看到你认为该有的工具（比如 test.run）就判未验证。',
    '只依据上面的真实结果，不要声称运行过没有出现在报告里的命令。最后一行写【结论】通过 或【结论】需修复。'
  );
  return lines.join('\n');
}

/** 判定结论：除了要不要调模型，还要能逐条回查依据（AGENTS.md §8）。 */
export interface ModelReviewDecision {
  model: boolean;
  reason: string;
  /** 逐条结构化依据；调用与跳过都要留痕，界面才答得出「这次为什么没审」。 */
  factors: string[];
  skippedReason?: string;
}

/**
 * 变更规模阈值：超过它就值得让模型看一眼代码本身。
 *
 * 这两个数字不是「复杂度分级」，只是把「改了半个模块」和「改了三行」区分开的
 * 一条可读的线；规则层判断不了代码质量（§6.1），规模是唯一能代替人眼的硬事实。
 */
const LARGE_CHANGE_LINES = 400;
const LARGE_CHANGE_FILES = 6;

/**
 * 执行后要不要再调模型审核（规则已跑过之后）。
 *
 * 2026-11-28 ADR 0012 修订：**系统决定这次值不值得花一次模型调用；审核发现什么
 * 问题仍由模型独立判。** 上一版把 `model` 恒置 `true`，还把规则结论改名成
 * `_ruleIssues` 从判断里摘出去，于是每条计划每轮固定多烧一次调用（上限 90 秒）——
 * 一条只读列目录的 L0 任务也要等模型「再确认一遍确实没问题」。
 *
 * 判据全部来自已有结构化事实，不新建分级：`assessCollaborationRisk` +
 * `defaultPolicyForRisk().modelReview`（dmoca.ts）、报告的 `verification`
 * （含真实 numstat）、规则层结论、`collectExecutionFacts` 的计划/执行对照。
 * 跳过只有一种成立方式：低风险 **且** 验证通过 **且** 规则没有事实问题 **且**
 * 变更范围与命令形状都没有新不确定性。
 */
export function shouldModelReviewExecution(
  report: ExecutionReport,
  plan: AgentPlan,
  ruleIssues: readonly string[],
  facts: ExecutionFacts = collectExecutionFacts(report, plan)
): ModelReviewDecision {
  const risk = assessCollaborationRisk(plan);
  const gate = checkPlanCapabilities(plan);
  const policy = defaultPolicyForRisk(risk.level).modelReview;
  const verified = Boolean(report.verification?.verified);
  const changedLines = facts.insertions + facts.deletions;
  const factors = [
    `risk=${risk.level}`,
    `policy.modelReview=${policy}`,
    `verification=${report.verification ? (verified ? 'passed' : 'failed') : 'unrecorded'}`,
    `ruleIssues=${String(ruleIssues.length)}`,
    `changedFiles=${String(facts.changedPaths.length)}`,
    `changedLines=${String(changedLines)}`,
    ...(facts.diffAvailable === false ? ['diff=unavailable'] : []),
    ...(facts.plannedIrreversible.length > 0 ? [`irreversible=${String(facts.plannedIrreversible.length)}`] : []),
    ...(facts.outsideWrites.length > 0 ? [`outside-workspace=${String(facts.outsideWrites.length)}`] : []),
    `gate.missing=${String(gate.missing.length)}`
  ];

  // 一定要审：L3（设计类、含不可逆/高危工具、桌面控制）。
  if (policy === 'required') {
    return {
      model: true,
      reason: `${risk.level}（${risk.reasons[0] ?? '高风险'}）：独立审核必需，结论仍由模型给`,
      factors
    };
  }

  const escalate: string[] = [];
  // ADR 0012 的无条件项：验证与交付目标不一致。规则已经给了原因，但
  // 「改动是否破坏行为」要独立判断，不能因为下一轮会修就省掉。
  if (!verified) escalate.push('验证未通过');
  if (ruleIssues.length > 0) escalate.push(`规则审核发现 ${String(ruleIssues.length)} 处事实问题`);
  // 计划里就写了不可逆命令 / 写到工作区外：权限层面放行过，但值得专业审核确认。
  if (facts.plannedIrreversible.length > 0) escalate.push('含不可逆命令');
  if (facts.outsideWrites.length > 0) escalate.push('写到工作区外');
  // 变更范围：改得多、或者根本量不出来，都是不确定性。
  if (facts.changedPaths.length >= LARGE_CHANGE_FILES || changedLines >= LARGE_CHANGE_LINES) {
    escalate.push(`变更范围大（${String(facts.changedPaths.length)} 个文件 / ${String(changedLines)} 行）`);
  }
  if (facts.diffAvailable === false && (facts.executedWrites.length > 0 || facts.changedPaths.length > 0)) {
    escalate.push('改动量取不到，变更范围未知');
  }
  // L2 或计划缺判据：已不是「简单低风险任务」。
  if (risk.level === 'L2') escalate.push(`风险 ${risk.level}：${risk.reasons[0] ?? '多文件写入或长计划'}`);
  if (gate.missing.length > 0) escalate.push(`计划缺判据：${gate.missing[0] ?? '未知'}`);

  if (escalate.length > 0) {
    return {
      model: true,
      reason: `${risk.level} · ${escalate.join('、')}：值得再花一次模型调用做独立审核`,
      factors
    };
  }

  return {
    model: false,
    reason: `${risk.level} 低风险且验证通过、规则无事实问题、变更范围在阈值内：本轮不调模型审核`,
    factors,
    skippedReason:
      `模型审核按风险跳过（${risk.level}｜验证通过｜规则审核 ${String(ruleIssues.length)} 项｜` +
      `改动 ${String(facts.changedPaths.length)} 个文件）。权限检查、必要的安全检查、基本计划校验、` +
      '关键验收条件检查与执行结果验证照常执行。'
  };
}

/**
 * 把用户已经做过的处理决定叠回本轮问题列表。
 *
 * `review.disposition` 是权威记录（U3 闭环），但它只写事件，不改历史上
 * 的 `issueDetails`。于是下一轮的同一条问题又变回 `pending`，
 * `decideCycleAction` 把用户已经「拒绝/暂缓」过的东西当新账算——修复轮永远关不掉。
 * 这里在喂给统一决策之前叠一次，只改 `disposition` 与理由，原文与身份都不动。
 */
export function applyReviewDispositions(
  issues: readonly ReviewIssueDetail[] | undefined,
  events: readonly { type: string; at: number; issueId?: unknown; disposition?: unknown; reason?: unknown }[]
): ReviewIssueDetail[] | undefined {
  if (!issues) return undefined;
  const latest = new Map<string, { disposition: ReviewIssueDetail['disposition']; reason: string }>();
  for (const event of [...events].sort((a, b) => a.at - b.at)) {
    if (event.type !== 'review.disposition') continue;
    const issueId = typeof event.issueId === 'string' ? event.issueId : '';
    const disposition = event.disposition;
    if (!issueId) continue;
    if (disposition !== 'accepted' && disposition !== 'rejected' && disposition !== 'deferred') continue;
    latest.set(issueId, {
      disposition,
      reason: typeof event.reason === 'string' ? event.reason : ''
    });
  }
  if (latest.size === 0) return [...issues];
  return issues.map(issue => {
    const decision = latest.get(issue.issueId);
    if (!decision) return { ...issue };
    return {
      ...issue,
      disposition: decision.disposition,
      ...(decision.reason ? { dispositionReason: decision.reason } : {})
    };
  });
}

/**
 * 把评审结果 + 用户处置决定折成统一决策要用的口径（任务书 A05 的另一半）。
 *
 * `applyReviewDispositions` 只把处置叠回 `issueDetails`，但喂给
 * `decideCycleAction` 的 `review` 里三个数各自算：`needsFix` 直接取评审原文的布尔值，
 * 于是用户把每条问题都判成「不是问题」之后，它仍然独立把任务拖进下一轮修复——
 * `blockingIssues`/`unresolved` 过滤了处置，`needsFix` 没过滤。
 *
 * 口径按处置含义给：
 * - `pending`（没人处理过）与 `accepted`（用户认可要修）仍然 actionable；
 * - `rejected`（判为误报）与 `deferred`（本轮不处理）不再单独触发修复轮——
 *   「暂缓」是用户明确说「现在不做」，自动再开一轮正好违背它（任务书 §7 用户意图优先）；
 * - 但风险不因为不修就消失：`riskOpen` 只要还有没被否决的条目就为真，收尾结论
 *   据此写「带风险交付」，而不是假装干净。
 * 没有 `issueDetails` 的旧评审（其它 reviewer 实现）按原文布尔值判，不冒充处置过。
 */
export function reviewDecisionInput(
  issues: readonly ReviewIssueDetail[] | undefined,
  verdictNeedsFix: boolean
): { needsFix: boolean; blockingIssues: number; unresolved: number; riskOpen: boolean } {
  if (!issues) {
    return { needsFix: verdictNeedsFix, blockingIssues: 0, unresolved: 0, riskOpen: verdictNeedsFix };
  }
  const actionable = issues.filter(
    item => item.disposition === 'pending' || item.disposition === 'accepted'
  );
  return {
    needsFix: actionable.length > 0 && verdictNeedsFix,
    blockingIssues: actionable.filter(item => item.severity === 'high').length,
    unresolved: actionable.length,
    riskOpen: issues.some(item => item.disposition !== 'rejected')
  };
}

export async function reviewExecution(
  report: ExecutionReport,
  plan: AgentPlan,
  options: ReviewOptions = {}
): Promise<ReviewVerdict> {
  const now = options.now ?? Date.now;
  const base = ruleReview(report, plan, {
    workspaceRoot: options.workspaceRoot,
    ...(options.stagedVerification ? { stagedVerification: options.stagedVerification } : {})
  });
  const ask = options.ask;
  const gate = shouldModelReviewExecution(report, plan, base.issues, base.facts);
  const modelReviewDisabledReason = options.modelReviewDisabledReason?.trim();
  const modelReviewDisabled = Boolean(modelReviewDisabledReason);
  const risk = assessCollaborationRisk(plan);
  // 用户明确选择单模型时，「关闭模型审核」是策略决定，不是来源缺失；
  // 但没来源 / 调用失败 / 空结论不能拿它当借口放行。
  const reviewRequired = gate.model
    && !modelReviewDisabled
    && defaultPolicyForRisk(risk.level).modelReview === 'required';
  if (!ask || !gate.model || modelReviewDisabled) {
    const unavailable = !ask && gate.model && !modelReviewDisabled;
    const skippedModel = !gate.model || unavailable || modelReviewDisabled;
    const sourceUnavailable = Boolean(gate.model && (unavailable || modelReviewDisabled));
    const requiredMissing = reviewRequired && sourceUnavailable;
    const verdict = requiredMissing
      ? `必需独立审核未完成（${
          modelReviewDisabled ? modelReviewDisabledReason : `没有可用模型调用口；${gate.reason}`
        }）；规则审核结果已保留，任务不会自动完成。${base.summary}`
      : base.issues.length > 0
        ? `执行结果有 ${String(base.issues.length)} 处待处理，建议修复后再验一次。${base.summary}`
        : skippedModel
          ? `规则审核通过，未调用模型（${
              unavailable
                ? `没有可用模型调用口；${gate.reason}`
                : modelReviewDisabled
                  ? modelReviewDisabledReason
                  : gate.reason
            }）。${base.summary}`
          : `执行结果与计划一致，没有发现可核查的问题。${base.summary}`;
    const at = now();
    return {
      reviewer: '本机规则',
      backend: 'rules',
      reviewStatus: !gate.model || modelReviewDisabled
        ? 'not_required'
        : sourceUnavailable ? 'source_unavailable' : 'not_required',
      reviewRequired,
      ...(requiredMissing ? { requiredMissing: true, modelReviewRequired: true } : {}),
      verdict,
      rawVerdict: verdict,
      issues: base.issues,
      issueDetails: structureReviewIssues(base.issues, 'rules'),
      needsFix: base.issues.length > 0,
      modelReview: {
        model: false,
        reason: unavailable
          ? `没有可用模型调用口；${gate.reason}`
          : modelReviewDisabled
            ? modelReviewDisabledReason!
            : gate.reason,
        factors: gate.factors
      },
      ...(unavailable || modelReviewDisabled
        ? {
            reviewSkippedReason: modelReviewDisabled
              ? `模型审核未执行：${modelReviewDisabledReason}。本机规则审核、权限检查、安全检查、计划校验、关键验收条件与执行结果验证照常执行；` +
                (requiredMissing
                  ? '原风险策略要求独立审核，任务不得因此自动完成。'
                  : '原风险策略未要求独立审核，可继续按规则结果处理。')
              : `模型审核未调用：没有可用模型调用口；${gate.reason}`
          }
        : gate.skippedReason ? { reviewSkippedReason: gate.skippedReason } : {}),
      at
    };
  }

  // 这是内部评审调用，不是「把用户的问题发到网页」：第一手提问链路仍然
  // 走 MasterAgent 的原样发问，这里只把执行事实交给一个独立模型读。
  const material = buildReviewMaterial(report, plan);

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const text = await Promise.race([
      ask(material),
      new Promise<string>((_, reject) => {
        // 评审已经回来就撤掉定时器：否则每次成功评审还会挂着一段空转的定时器。
        // 这条只是兜底——真正的判停在流式层（连续静默 / 总上限），它带着更准确的原因。
        timeout = setTimeout(() => reject(new Error('评审超时')), options.timeoutMs ?? REVIEW_MAX_MS + 30_000);
      })
    ]);
    const verdict = text.trim();
    const conclusion = reviewConclusion(verdict);
    const empty = verdict.length === 0;
    // 发现与总评分开读：总评写「通过」不能把前面列出的具体发现吞掉。
    const modelIssues = verdict
      .split('\n')
      .map(line => line.replace(/^\s*(?:[-*]|\d{1,2}[.、)）])\s*/, '').trim())
      .filter(line => line.length >= 4)
      .filter(line => /缺少|未通过|失败|不一致|需要修复|应补|未覆盖|错误|证据不足|无法确认/.test(line))
      .filter(line => !NOT_AN_ISSUE.test(line))
      .filter(line => !/^【?(结论|总评)】?/.test(line))
      .filter(line => !(
        options.stagedVerification
        && /测试|test/i.test(line)
        && /失败|未通过|退出码|failing/i.test(line)
      ))
      .slice(0, 8);
    const contradiction = conclusion === 'pass' && modelIssues.length > 0;
    // 只有能指向具体条目的结论才可执行；空内容、只有结论没有问题、结论不明，
    // 都不能算「已审核」。规则层事实仍然保留。
    const noValidConclusion = empty
      || ((conclusion === 'fix' || conclusion === 'unclear') && modelIssues.length === 0);
    const actionable = [...new Set([...base.issues, ...modelIssues])];
    const requiredMissing = reviewRequired && noValidConclusion;
    const at = now();
    const shortVerdict = requiredMissing
      ? `必需独立审核没有形成有效结论（${empty ? '返回空内容' : '结论不可执行'}）`
      : contradiction
        ? `评审自相矛盾：列出 ${String(modelIssues.length)} 项发现，但总评写通过；按发现处理`
        : actionable.length > 0
          ? `需修复：${(actionable[0] ?? '').slice(0, 120)}`
          : conclusion === 'pass'
            ? '通过'
            : `独立评审结论不明确：${verdict.slice(0, 120)}`;
    return {
      reviewer: options.reviewer ?? '独立模型',
      backend: 'model',
      reviewStatus: noValidConclusion ? 'no_valid_conclusion' : 'completed',
      reviewRequired,
      ...(requiredMissing ? { requiredMissing: true } : {}),
      ...(contradiction ? { contradiction: true } : {}),
      verdict: shortVerdict,
      rawVerdict: verdict,
      issues: actionable,
      issueDetails: structureReviewIssues(actionable, 'model'),
      // 要求独立审核却没有有效结论时，不能因为规则层没问题就放行。
      needsFix: actionable.length > 0 || requiredMissing,
      modelReview: {
        model: true,
        reason: noValidConclusion
          ? (empty ? '模型返回空内容，没有形成审核结论' : '模型返回的内容没有可执行结论')
          : gate.reason,
        factors: gate.factors
      },
      ...(requiredMissing
        ? { reviewSkippedReason: '必需独立审核没有形成有效结论；规则审核与验证已保留，任务不得自动完成。' }
        : {}),
      at
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const at = now();
    const verdict = `独立评审没有完成（${detail}），已退回规则版：${base.summary}`;
    const requiredMissing = reviewRequired;
    return {
      reviewer: '本机规则',
      backend: 'rules',
      reviewStatus: 'call_failed',
      reviewRequired,
      ...(requiredMissing ? { requiredMissing: true, modelReviewRequired: true } : {}),
      verdict,
      rawVerdict: verdict,
      issues: base.issues,
      // 身份不带时间戳，理由带：这一条说的是「这次没审成」，不是问题本身换了身份。
      issueDetails: structureReviewIssues(base.issues, 'rules-fallback'),
      needsFix: base.issues.length > 0 || requiredMissing,
      modelReview: {
        model: false,
        reason: `本次调用未完成，按规则结果降级（${detail}）`,
        factors: gate.factors
      },
      reviewSkippedReason: `模型审核未完成：${detail}。结论取自本机规则审核，不代表模型确认过；` +
        '权限检查、必要的安全检查、基本计划校验、关键验收条件检查与执行结果验证照常执行。',
      at
    };
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}
