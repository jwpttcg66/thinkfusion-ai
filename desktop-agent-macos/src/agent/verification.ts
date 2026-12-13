/**
 * 「本轮到底验没验过」：只陈述执行报告里读得到的事实。
 *
 * 规则来自设计文档：改了文件就必须有一次真的检查跑过——成功的编译 / 运行
 * （退出码 0，或 `code.diagnostics` 报 0 个 error）。写操作全失败、或写完
 * 什么都没跑，都不能算「已验证」。
 *
 * V1.2 起结果结构化：compile / tests / diagnostics / changedFiles 各自
 * 带状态与退出码，界面和下一轮模型不用再从一段文字里猜。所有值都来自
 * StepResult，不允许模型自己填写。
 */

import type { StepResult, ExecutionReport } from '../shared/contracts';
import { maskedExitCode, stepEvidenceKinds, type EvidenceKind } from '../shared/verification-evidence';
import {
  checkFailureBusinessReason,
  unresolvedCheckFailures,
  type UnresolvedCheckFailure
} from '../shared/check-failures';
import { WORKSPACE_WRITE_TOOLS } from '../shared/workspace-write-tools';

const WRITE_TOOLS = WORKSPACE_WRITE_TOOLS;

/** 源码扩展名：决定「改了它之后，先前的编译/测试证据是否还覆盖最终代码」。 */
export function isCodePath(path: string): boolean {
  return /\.(ts|tsx|js|jsx|mjs|cjs|py|go|java|kt|rs|rb|php|cs|swift|c|cc|cpp|h|hpp)$/i.test(path);
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalValue(item)])
    );
  }
  return value;
}

function stepArgsKey(step: StepResult): string {
  try {
    return JSON.stringify(canonicalValue(step.args ?? null));
  } catch {
    return String(step.args);
  }
}

/**
 * 哪些失败调用已经被同一轮里更晚的相同调用恢复。
 *
 * 只认「同工具 + 同参数 + 更晚成功」：模型先写失败、原样再写一次成功，
 * 这是一次已恢复的失败；先成功后失败、或换参数再试，都不算恢复。
 */
export function recoveredFailureSteps(results: readonly StepResult[]): Set<StepResult> {
  const recovered = recoveredBySameCall(results);
  for (const step of recoveredFailureStepsByPath(results)) recovered.add(step);
  return recovered;
}

/** 同工具 + 同参数 + 更晚成功：模型先写失败、原样再写一次成功。 */
function recoveredBySameCall(results: readonly StepResult[]): Set<StepResult> {
  const recovered = new Set<StepResult>();
  results.forEach((step, index) => {
    if (step.status !== 'failed') return;
    const key = stepArgsKey(step);
    const laterSuccess = results
      .slice(index + 1)
      .some(next => next.status === 'completed' && next.tool === step.tool && stepArgsKey(next) === key);
    if (laterSuccess) recovered.add(step);
  });
  return recovered;
}

/**
 * 失败的写操作后来改用了另一种写法，但目标路径相同且成功。
 *
 * 失败的补丁本身不写盘，后面用 `fs.edit` 改对了同一文件、测试也在最终内容上通过，
 * 就不能因为那次失败把整轮判成未验证。失败步骤仍留在 results 与理由里可见。
 * 只认同路径的后续成功写入；已被同调用重试覆盖的不重复计入。
 */
export function recoveredFailureStepsByPath(results: readonly StepResult[]): Set<StepResult> {
  const sameCall = recoveredBySameCall(results);
  const recovered = new Set<StepResult>();
  results.forEach((step, index) => {
    if (step.status !== 'failed' || sameCall.has(step) || !WRITE_TOOLS.has(step.tool)) return;
    const path = writePathOf(step);
    if (!path) return;
    const laterSuccess = results
      .slice(index + 1)
      .some(next => next.status === 'completed' && WRITE_TOOLS.has(next.tool) && writePathOf(next) === path);
    if (laterSuccess) recovered.add(step);
  });
  return recovered;
}

/** 写操作的目标路径：先看参数，再看结果；只用于判断「同一路径后来有没有成功写入」。 */
function writePathOf(step: StepResult): string | null {
  const args = step.args && typeof step.args === 'object' ? step.args as Record<string, unknown> : null;
  const result = step.result && typeof step.result === 'object' ? step.result as Record<string, unknown> : null;
  const raw = typeof args?.path === 'string'
    ? args.path
    : typeof result?.path === 'string' ? result.path : null;
  return raw ? raw.replace(/\\/g, '/') : null;
}

/** 只读完成度判定需要的字段；老报告允许缺 `fullyVerified` / `changedPaths`。 */
export interface CompletionVerificationInput {
  verified?: boolean;
  changedFiles?: number;
  changedPaths?: string[];
  checks?: {
    compile?: { status?: CheckStatus };
    run?: { status?: CheckStatus };
    tests?: { status?: CheckStatus };
    diagnostics?: { status?: CheckStatus };
  };
  /** 任务级仍未通过的检查；后面的空轮不能清掉。 */
  unresolvedChecks?: readonly UnresolvedCheckFailure[];
}

function anyCheckPassed(
  verification: CompletionVerificationInput | null | undefined,
  results: readonly StepResult[] = []
): boolean {
  const checks = verification?.checks;
  return Boolean(
    checks && (
      checks.compile?.status === 'passed' ||
      checks.run?.status === 'passed' ||
      checks.tests?.status === 'passed' ||
      checks.diagnostics?.status === 'passed'
    )
  ) || results.some(step => {
    // checks.* 只保留每一类的最后一次结论。长任务里常见的顺序是
    // 「定向测试通过 → 全量测试失败」；不能因为最后一条失败就说本轮
    // 没有任何成功检查。verified/fullyVerified 仍由失败检查统一拦住。
    if (step.status !== 'completed') return false;
    if (stepEvidenceKinds({ tool: step.tool, args: step.args }).length === 0) return false;
    const result = step.result as { exitCode?: unknown } | null;
    return result?.exitCode === 0;
  });
}

/**
 * 本轮有没有可验收的交付证据。
 *
 * 只读任务没有写操作、也没有检查项，不能因为 `verification.verified` 在
 * 「无需验证」时默认为 true 就把失败的读取当成已交付。反过来，只要真的写了
 * 文件并验证/回读通过，或者真的跑过通过的检查，非写工具的辅助失败（截图权限、
 * 一次打不开窗口）就不该把整轮判成未完成。
 */
function hasAcceptedDelivery(
  results: readonly StepResult[],
  verification: CompletionVerificationInput | null | undefined
): boolean {
  if (!verification?.verified) return false;
  const wrote = (verification.changedFiles ?? 0) > 0 ||
    results.some(step => WRITE_TOOLS.has(step.tool) && step.status === 'completed');
  return wrote || anyCheckPassed(verification, results);
}

export type CheckStatus = 'passed' | 'failed' | 'skipped';

export interface CommandCheck {
  status: CheckStatus;
  exitCode?: number;
  command?: string;
  /** 命令实际执行的目录：同一命令在不同目录结果不同，验收要能对回路径。 */
  cwd?: string;
  detail?: string;
  /** 这一步打在控制台上的第一行输出：`hello everybody` 就是验收证据。 */
  output?: string;
  /**
   * 证据已过期：命令跑在最后一次相关修改之前。FV-02 起 stale 的检查不能再算通过，
   * 但也不能改写成「测试失败」——事实是没在最终代码上验过。
   */
  stale?: boolean;
}

export interface DiagnosticsCheck {
  status: CheckStatus;
  errors: number;
  warnings: number;
  source?: string;
  path?: string;
  command?: string;
  exitCode?: number;
  detail?: string;
  stale?: boolean;
}

export interface VerificationChecks {
  compile: CommandCheck;
  /** 真的把程序跑起来（java Main / python x.py / node x.js / ./bin）。 */
  run: CommandCheck;
  tests: CommandCheck;
  diagnostics: DiagnosticsCheck;
  changedFiles: string[];
}

export interface ExecutionVerification {
  verified: boolean;
  /** 改了代码时，计划要求（或实际执行过）的检查都通过才为 true。 */
  fullyVerified: boolean;
  /** 本轮用户/计划明确要求的检查类别；跨轮收口只看这些类别的过期。 */
  plannedKinds?: EvidenceKind[];
  /** 为什么没算过（或为什么算过）；给界面与报告直接用。 */
  reasons: string[];
  changedFiles: number;
  /** 成功改过的文件路径；编排器据此判断「改的是不是代码」。 */
  changedPaths: string[];
  /** 写后真正读回过的路径（模型回读或应用回读）；老报告没有这个字段。 */
  readbackPaths?: string[];
  /**
   * 本轮报告明确写出的产物内容指纹。
   *
   * 报告落库时把当时的工作区版本一起保存，之后收口/恢复即使进程重启，
   * 也能用旧版本对照当前盘，而不是把已经漂移的外来内容当成报告证据。
   */
  artifactHashes?: Record<string, string>;
  /** V1.2：结构化检查结果。老报告没有这个字段，读取方按缺失处理。 */
  checks: VerificationChecks;
  /** 任务级仍未通过的检查；空轮只记「本轮未复验」，不能清掉。 */
  unresolvedChecks: UnresolvedCheckFailure[];
}

export interface VerifyOptions {
  /**
   * 这份计划实际声明的检查类别。
   *
   * 计划的 completion 没要求诊断时，Java/Go 这类没有语言服务诊断的工程不该
   * 因为 `code.diagnostics` 没跑就被判「未验证」；反过来，计划明确写了诊断
   * 却跳过，仍然必须拦住。不传时保持旧口径（四项齐全）。
   */
  plannedKinds?: readonly EvidenceKind[];
  /** 本轮之前的全部报告：用于把未解决的失败带到任务级。 */
  previousReports?: readonly ExecutionReport[];
  /** 本轮 roundId；只用于判断失败是本轮复验还是上一轮留下的。 */
  currentRoundId?: string;
  /**
   * 应用在执行结束后自己回读的文件指纹（sha256）。
   *
   * 原生 `fs.writeFile` 不像 shell / CLI 那样带 `changedSha256`：写完就结束，
   * 应用不回读的话，纯 Markdown / 数据交付永远是「改了文件但没有检查」，
   * 白开一个修复轮让模型去写个脚本证明自己写对了（真机 2026-12-11 网吧部署图）。
   * 这些读发生在本轮全部步骤之后，按整轮之后计时。
   */
  appReads?: readonly { path: string; sha256: string }[];
}

function commandResult(step: StepResult): { status: CheckStatus; exitCode?: number; command?: string; cwd?: string; detail?: string; output?: string } {
  const result = step.result as { exitCode?: unknown; stdout?: unknown; stderr?: unknown; timedOut?: unknown; cwd?: unknown } | null;
  const rawExitCode = typeof result?.exitCode === 'number' ? result.exitCode : undefined;
  const command = typeof (step.args as { command?: unknown } | undefined)?.command === 'string'
    ? String((step.args as { command: string }).command)
    : undefined;
  const argsRecord = (step.args ?? {}) as Record<string, unknown>;
  const cwd = typeof result?.cwd === 'string'
    ? result.cwd
    : typeof argsRecord.cwd === 'string'
      ? argsRecord.cwd
      : typeof argsRecord.workdir === 'string' ? argsRecord.workdir : undefined;
  const masked = maskedExitCode(command, result?.stdout, result?.stderr);
  const exitCode = masked === undefined ? rawExitCode : masked ?? undefined;
  // 控制台上第一行非空输出：`hello everybody` 这种就是「跑起来了、而且是对的」
  // 的唯一直接证据，界面与评审都直接用它，不再只说一句「通过」。
  const firstLine = typeof result?.stdout === 'string'
    ? result.stdout.split('\n').map(line => line.trim()).find(line => line.length > 0)
    : undefined;
  const output = firstLine ? firstLine.slice(0, 120) : undefined;
  if (step.status === 'failed') {
    return {
      status: 'failed',
      ...(exitCode === undefined ? {} : { exitCode }),
      ...(command === undefined ? {} : { command }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(output === undefined ? {} : { output }),
      detail: step.error ?? '执行失败'
    };
  }
  if (step.status !== 'completed') {
    return { status: 'skipped', ...(command === undefined ? {} : { command }), ...(cwd === undefined ? {} : { cwd }), detail: '没有执行' };
  }
  if (masked === null) {
    return {
      status: 'failed',
      ...(rawExitCode === undefined ? {} : { exitCode: rawExitCode }),
      ...(command === undefined ? {} : { command }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(output === undefined ? {} : { output }),
      detail: '命令退出码被 echo/printf 回显或管道遮蔽，但没有读到真实值：不能按外壳的退出码判通过'
    };
  }
  if (exitCode === undefined) {
    return {
      status: 'skipped',
      ...(command === undefined ? {} : { command }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(output === undefined ? {} : { output }),
      detail: '命令已跑完，但没有退出码（后台作业）：不能算通过'
    };
  }
  const timedOut = result?.timedOut === true;
  return {
    status: exitCode === 0 ? 'passed' : 'failed',
    exitCode,
    ...(command === undefined ? {} : { command }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(output === undefined ? {} : { output }),
    ...(timedOut ? { detail: '超时' } : {}),
    ...(masked !== undefined && masked !== 0 ? { detail: `命令真实退出码 ${String(masked)}（外壳 echo 返回 0，不能当通过）` } : {})
  };
}

/**
 * 取最后一处能归到这一类证据的步骤。
 *
 * 候选不只 `test.run`：`shell.run` 里写的 `javac` / `mvn package` / `pytest` /
 * `[ "$out" = "hello jwp" ]` 同样是跑过的检查（判定在
 * `shared/verification-evidence.ts`，与计划门禁、评审辩题共用一份口径）。
 * 「最后一处」优先，是因为同一轮里模型可能先跑失败、再跑成功；以最后的状态
 * 为准，前面失败过的痕迹已经由 reasons 里的事实记录。
 */
interface CommandEntry {
  check: CommandCheck;
  /** 命令发生在结果数组里的位置；-1 表示没有这类证据。 */
  index: number;
  localHttp?: true;
}

function localHttpResponse(step: StepResult): CommandCheck | undefined {
  if (step.tool !== 'shell.run' || step.status !== 'completed') return undefined;
  const command = (step.args as { command?: string } | undefined)?.command;
  const result = step.result as { stdout?: string; timedOut?: boolean } | null;
  if (!command || !result?.stdout || result.timedOut) return undefined;
  // 按命令分隔符识别 curl，同时保留引号内的分号。
  const segments = command.match(/(?:'[^']*'|"(?:[^"\\]|\\.)*"|[^"'\n;])+/g) ?? [];
  const request = segments.find(segment =>
    /^\s*curl\s+(?:[^\n]*\s)?-i\s+["']?http:\/\/(?:127\.0\.0\.1|localhost)(?=[:/])/i.test(segment)
  );
  if (!request) return undefined;
  const response = /^HTTP\/1\.[01] (2\d\d)(?: [^\r\n]*)?\r?\n(?:[^\r\n]+\r?\n)+\r?\n([^\r\n]*)/m.exec(result.stdout);
  if (!response) return undefined;
  return {
    status: 'passed',
    command: request.trim(),
    detail: `本机接口返回 HTTP ${response[1]}`,
    ...(response[2] ? { output: response[2].slice(0, 120) } : {})
  };
}

function lastCommandEntry(results: readonly StepResult[], kind: EvidenceKind): CommandEntry {
  for (let index = results.length - 1; index >= 0; index -= 1) {
    const step = results[index];
    // 执行改写源码的脚本本身不能充当程序运行断言。
    const observation = step.result as { workspaceChangedPaths?: string[] } | null;
    if (kind === 'run' && observation?.workspaceChangedPaths?.some(isCodePath)) continue;
    const response = kind === 'run' ? localHttpResponse(step) : undefined;
    if (response) return { check: response, index, localHttp: true };
    if (!stepEvidenceKinds({ tool: step.tool, args: step.args }).includes(kind)) continue;
    const outcome = commandResult(step);
    if (kind === 'run' && outcome.status === 'passed' && outcome.command &&
        /(?:^|\n)\s*\.\/[^\n]+(?<!&)&\s*(?:\n|$)/.test(outcome.command) &&
        !outcome.command.split('\n').some(line => /^\s*(?:test\s|\[\s)/.test(line))) continue;
    // 没执行过的步骤不构成证据，也不要把它写成「跳过但失败」。
    if (outcome.status === 'skipped') continue;
    return { check: outcome, index };
  }
  return { check: { status: 'skipped' }, index: -1 };
}

function lastCommand(results: readonly StepResult[], kind: EvidenceKind): CommandCheck {
  return lastCommandEntry(results, kind).check;
}

/**
 * `open <本轮写出的文件>`：用系统默认程序打开交付物。
 *
 * 静态网页 / PDF / 图片没有 `npm start` 可跑，`open` 成功就是把它真正交给了
 * 运行环境；退出码 0 是系统接受打开请求的事实。只认「打开的文件就是本轮写出
 * 或改动的路径」，避免拿打开一个无关文件冒充验证。
 */
function openTargetOf(command: string | undefined): string | null {
  if (!command) return null;
  // 模型常见的验收写法有两种：`open x.html && sleep 3`，以及
  // `ls -l x.html && wc -c x.html && open x.html`。按命令段找真正以 open
  // 开头的段；`echo "open x.html"` 这种字面量不会命中，因为它以 echo 开头。
  const segments = command
    .split(/\s*(?:&&|\|\||;)\s*/)
    .map(segment => segment.trim())
    .filter(Boolean);
  for (const segment of segments) {
    if (!/^open(?:\s|$)/.test(segment)) continue;
    const tokens = segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    const raw = tokens[tokens.length - 1];
    if (!raw) continue;
    const target = raw.replace(/^(['"])(.*)\1$/s, '$2');
    if (!target || target.startsWith('-') || target.includes('://')) continue;
    return target;
  }
  return null;
}

function sameArtifactPath(opened: string, changed: string): boolean {
  if (opened === changed) return true;
  // `open genius.html` 用相对路径时，按文件名与本轮写出的文件对上；
  // 绝对路径必须完全一致，避免不同目录同名文件互相冒充。
  if (opened.startsWith('/') || opened.startsWith('~')) return false;
  const openedBase = opened.split('/').pop();
  const changedBase = changed.split('/').pop();
  return Boolean(openedBase && openedBase === changedBase);
}

function openedArtifactCheck(
  results: readonly StepResult[],
  changedPaths: readonly string[]
): CommandEntry | null {
  if (changedPaths.length === 0) return null;
  for (let index = results.length - 1; index >= 0; index -= 1) {
    const step = results[index];
    // `app.open` 与 shell 的 `open` 是同一件事：把本轮写出的文件交给默认程序。
    // 它带着退出码与 opened=true，不能因为工具名不同就当成没验证过。
    if (step.tool === 'app.open') {
      const openedPath = (step.args as { path?: unknown } | undefined)?.path;
      if (step.status !== 'completed' || typeof openedPath !== 'string') continue;
      if (!changedPaths.some(path => sameArtifactPath(openedPath, path))) continue;
      const opened = step.result as { opened?: unknown; exitCode?: unknown } | null;
      if (opened?.opened !== true && opened?.exitCode !== 0) continue;
      return {
        check: {
          status: 'passed',
          command: `app.open ${openedPath}`,
          detail: `应用已打开本轮交付的文件：${openedPath}`
        },
        index
      };
    }
    if (step.tool !== 'shell.run') continue;
    const command = (step.args as { command?: unknown } | undefined)?.command;
    if (typeof command !== 'string') continue;
    const target = openTargetOf(command);
    if (!target || !changedPaths.some(path => sameArtifactPath(target, path))) continue;
    const outcome = commandResult(step);
    if (outcome.status === 'skipped') continue;
    return { check: { ...outcome, detail: `系统已打开本轮交付的文件：${target}` }, index };
  }
  return null;
}

/**
 * 真机运行这一项。
 *
 * 只有「跑完了、有退出码、退出码 0」才叫跑通。`npm run dev` 这类后台启动的
 * 进程没有退出码，它证明的是服务起来了，不是这次改动能跑对——按跳过记。
 * 静态交付物用 `open <本轮写出的文件>` 打开并返回 0，与运行程序是同一类证据，
 * 否则「写网页 → 用浏览器打开 → 截图」这种正常验收永远被判未验证。
 */
function runCheck(results: readonly StepResult[], changedPaths: readonly string[]): CommandEntry {
  const entry = lastCommandEntry(results, 'run');
  if (entry.check.status !== 'skipped') return entry;
  return openedArtifactCheck(results, changedPaths) ?? entry;
}

interface DiagnosticsEntry {
  check: DiagnosticsCheck;
  index: number;
}

function diagnosticsCheck(results: readonly StepResult[]): DiagnosticsEntry {
  const steps = results
    .map((step, index) => ({ step, index }))
    .filter(item => item.step.tool === 'code.diagnostics');
  const last = steps[steps.length - 1];
  if (!last) {
    // 没有 code.diagnostics 时，`go vet` / `eslint` / `ruff` 这类静态检查
    // 同样是诊断证据；否则 Go/Java 任务永远凑不齐四项。
    const shell = lastCommandEntry(results, 'diagnostics');
    if (shell.check.status === 'skipped') {
      return { check: { status: 'skipped', errors: 0, warnings: 0 }, index: -1 };
    }
    return {
      check: {
        status: shell.check.status,
        errors: shell.check.status === 'passed' ? 0 : 1,
        warnings: 0,
        source: 'shell',
        ...(shell.check.command ? { command: shell.check.command } : {}),
        ...(shell.check.exitCode !== undefined ? { exitCode: shell.check.exitCode } : {}),
        detail: shell.check.detail ?? shell.check.command
      },
      index: shell.index
    };
  }
  const step = last.step;
  const result = step.result as {
    counts?: { errors?: unknown; warnings?: unknown };
    source?: unknown;
    path?: unknown;
  } | null;
  const errors = typeof result?.counts?.errors === 'number' ? result.counts.errors : 0;
  const warnings = typeof result?.counts?.warnings === 'number' ? result.counts.warnings : 0;
  const base = {
    errors,
    warnings,
    ...(typeof result?.source === 'string' ? { source: result.source } : {}),
    ...(typeof result?.path === 'string' ? { path: result.path } : {})
  };
  if (step.status === 'failed') {
    return { check: { ...base, status: 'failed', detail: step.error ?? '诊断执行失败' }, index: last.index };
  }
  if (step.status !== 'completed') {
    return { check: { ...base, status: 'skipped', detail: '没有执行' }, index: last.index };
  }
  return { check: { ...base, status: errors === 0 ? 'passed' : 'failed' }, index: last.index };
}

export function verifyExecution(
  results: readonly StepResult[],
  options: VerifyOptions = {}
): ExecutionVerification {
  const unresolvedChecks = unresolvedCheckFailures(
    options.previousReports ?? [],
    results,
    options.currentRoundId
  );
  const writes = results.filter(item => WRITE_TOOLS.has(item.tool));
  const completedWrites = writes.filter(item => item.status === 'completed');
  const recovered = recoveredFailureSteps(results);
  const failedWrites = writes.filter(item => item.status === 'failed' && !recovered.has(item));
  const recoveredWrites = writes.filter(item => item.status === 'failed' && recovered.has(item));

  // 外部 CLI 的写操作不会以 fs.writeFile 出现：它自己改文件，我们只在运行
  // 前后各取一次 git status，把差集当作「改过」的事实。少了这一段，一个把
  // 代码改完却没跑测试的 CLI 任务会被判成「没有写操作，无需验证」。
  const externalChanged = [
    ...new Set(
      results
        .filter(item => item.status === 'completed')
        .flatMap(item => {
          const result = item.result as { changedPaths?: unknown } | null;
          return Array.isArray(result?.changedPaths)
            ? result.changedPaths.filter((value): value is string =>
                typeof value === 'string'
                && value.trim().length > 0
                // git status 的未跟踪目录带尾斜杠（例如 `artifacts/`）。
                // 目录不是文件改动，不能拿它冒充“外部 Agent 改了一个文件”。
                && !/[\\/]$/.test(value.trim())
                && value.trim() !== '.'
                && value.trim() !== '..'
              )
            : [];
        })
    )
  ].sort();

  const changedPaths = [...new Set([
    ...completedWrites
      .map(item => (item.args as { path?: unknown } | undefined)?.path)
      .filter((value): value is string => typeof value === 'string'),
    ...externalChanged
  ])].sort();

  // 本轮真实写事件（含 shell / CLI 的外部写入）及其内容指纹。
  // 时序决定「旧检查是否还覆盖最终代码」；指纹决定「同一路径再写一次到底变没变」。
  interface WriteEvent { index: number; path: string; sha256?: string }
  const writeEvents: WriteEvent[] = [];
  results.forEach((item, index) => {
    if (item.status !== 'completed') return;
    const result = item.result as {
      path?: unknown;
      sha256?: unknown;
      changedPaths?: unknown;
      changedSha256?: unknown;
    } | null;
    if (WRITE_TOOLS.has(item.tool)) {
      const written = typeof result?.path === 'string'
        ? result.path
        : (item.args as { path?: unknown } | undefined)?.path;
      if (typeof written === 'string' && written.length > 0) {
        writeEvents.push({
          index,
          path: written,
          ...(typeof result?.sha256 === 'string' ? { sha256: result.sha256 } : {})
        });
      }
    }
    const fingerprints = result?.changedSha256 && typeof result.changedSha256 === 'object'
      ? result.changedSha256 as Record<string, unknown>
      : {};
    if (Array.isArray(result?.changedPaths)) {
      for (const changed of result.changedPaths) {
        if (typeof changed !== 'string' || changed.length === 0) continue;
        writeEvents.push({
          index,
          path: changed,
          ...(typeof fingerprints[changed] === 'string' ? { sha256: String(fingerprints[changed]) } : {})
        });
      }
    }
  });
  const removedPaths = new Set(
    results
      .filter(item => item.status === 'completed')
      .flatMap(item => {
        const result = item.result as { path?: unknown; removedPaths?: unknown } | null;
        const removed = item.tool === 'fs.remove'
          ? (typeof result?.path === 'string'
            ? result.path
            : (item.args as { path?: unknown } | undefined)?.path)
          : null;
        const batch = Array.isArray(result?.removedPaths)
          ? result.removedPaths.filter((value): value is string => typeof value === 'string')
          : [];
        return [
          ...(typeof removed === 'string' ? [removed] : []),
          ...batch
        ];
      })
  );
  const pathsMatch = (left: string, right: string): boolean =>
    left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
  const eventsForPath = (path: string): WriteEvent[] =>
    writeEvents.filter(event => pathsMatch(event.path, path));

  /**
   * 应用侧回读：执行方不是模型时，由应用自己在结束后读一遍改动文件。
   *
   * `shell.run` 的命令后快照、CLI 源端的进程退出快照都会带 `changedSha256`，
   * 那是「盘上内容被读过、指纹在案」，与 `fs.readFile` 是同一种事实，只是读的
   * 人不是模型。少了这一条，纯文档 / 数据交付永远凑不出检查：CLI 写完就退出、
   * 不会回读自己刚写的 `note.txt`，于是每轮都判「改了文件但没有独立检查」，
   * 白开一个修复轮（2026-12-04 真机 note.txt 任务 2 轮）。
   *
   * 位置不等于时间：进程级汇总步骤排在最前（避免把同轮检查全判过期），它的
   * 快照却是整轮跑完才取的，所以按「整轮之后」记。
   */
  interface AppRead { index: number; path: string; sha256: string }
  const appReads: AppRead[] = [];
  results.forEach((item, index) => {
    if (item.status !== 'completed') return;
    const result = item.result as { changedSha256?: unknown } | null;
    if (!result?.changedSha256 || typeof result.changedSha256 !== 'object') return;
    const at = typeof (item.args as { cli?: unknown } | undefined)?.cli === 'string'
      ? results.length
      : index + 1;
    for (const [readPath, hash] of Object.entries(result.changedSha256 as Record<string, unknown>)) {
      if (typeof readPath !== 'string' || readPath.length === 0) continue;
      if (typeof hash !== 'string' || hash.length === 0) continue;
      appReads.push({ index: at, path: readPath, sha256: hash });
    }
  });
  // 应用自己回读（原生 fs 写没有 changedSha256）：整轮跑完之后读，落在所有写之后。
  for (const read of options.appReads ?? []) {
    if (typeof read.path !== 'string' || read.path.length === 0) continue;
    if (typeof read.sha256 !== 'string' || read.sha256.length === 0) continue;
    appReads.push({ index: results.length + 1, path: read.path, sha256: read.sha256 });
  }
  // 检查之后是否真的有内容变化：同路径、同 sha256 的重写不算变更（幂等重发），
  // 读不到指纹时按变更处理，宁可要求补证也不放过旧绿灯。
  const hasRealWriteAfter = (index: number, scope: 'code' | 'all' | 'http'): boolean => {
    const capturedAfterProbe = new Map<string, number>();
    if (scope === 'http') {
      for (const [offset, step] of results.slice(index + 1).entries()) {
        if (step.status !== 'completed' || !SCREENSHOT_TOOLS.has(step.tool)) continue;
        const capture = step.result as { screenshotRef?: unknown } | null;
        if (typeof capture?.screenshotRef === 'string') capturedAfterProbe.set(capture.screenshotRef, index + offset + 1);
      }
    }
    const byPath = new Map<string, WriteEvent[]>();
    for (const event of writeEvents) {
      if (event.index <= index) continue;
      if (scope === 'code' && !isCodePath(event.path)) continue;
      if (scope === 'http') {
        // HTTP 检查后补写交付说明、清理该检查之后生成的临时截图，不改变运行证据。
        if (/(^|\/)README\.md$/i.test(event.path)) continue;
        if (results[event.index]?.tool === 'fs.remove' && (capturedAfterProbe.get(event.path) ?? Infinity) < event.index
          && !writeEvents.some(previous => previous.index < event.index && pathsMatch(previous.path, event.path))) continue;
      }
      const list = byPath.get(event.path) ?? [];
      list.push(event);
      byPath.set(event.path, list);
    }
    for (const [path, later] of byPath) {
      const before = writeEvents
        .filter(event => event.index <= index && pathsMatch(event.path, path))
        .sort((a, b) => a.index - b.index)
        .at(-1);
      const last = later.sort((a, b) => a.index - b.index).at(-1);
      if (!last) continue;
      if (before?.sha256 && last.sha256 && before.sha256 === last.sha256) continue;
      return true;
    }
    return false;
  };
  const cliObservationIncomplete = results.some(item =>
    (item.result as { workspaceObservationIncomplete?: boolean } | null)?.workspaceObservationIncomplete === true
  );
  const cliWriteOrderUncertain = (index: number): boolean => results.some((item, at) => {
    const result = item.result as {
      workspaceChangedPaths?: string[];
      cliTrailingCodeChanges?: boolean;
      cliMayHaveWrittenAfterEarlierCheck?: boolean;
    } | null;
    return result?.cliTrailingCodeChanges === true ||
      (at >= index && result?.workspaceChangedPaths?.some(isCodePath) === true) ||
      (at > index && result?.cliMayHaveWrittenAfterEarlierCheck === true);
  });
  const staleOf = (entry: CommandEntry, label: string, scope: 'code' | 'all' | 'http'): CommandCheck => {
    if (entry.index < 0 || entry.check.status !== 'passed') return entry.check;
    const uncertain = cliObservationIncomplete || cliWriteOrderUncertain(entry.index);
    if (!uncertain && !hasRealWriteAfter(entry.index, scope)) return entry.check;
    return {
      ...entry.check,
      status: 'skipped',
      stale: true,
      detail: uncertain
        ? `无法确认${label}命令覆盖了最后一次源码修改`
        : `证据已过期：${label}命令跑在最后一次${scope === 'code' ? '源码' : ''}修改之前`
    };
  };
  const diagnosticsStale = (entry: DiagnosticsEntry): DiagnosticsCheck => {
    if (entry.index < 0 || entry.check.status !== 'passed') return entry.check;
    const uncertain = cliObservationIncomplete || cliWriteOrderUncertain(entry.index);
    if (!uncertain && !hasRealWriteAfter(entry.index, 'code')) return entry.check;
    return {
      ...entry.check,
      status: 'skipped',
      stale: true,
      detail: uncertain
        ? '无法确认诊断覆盖了最后一次源码修改'
        : '证据已过期：诊断跑在最后一次源码修改之前'
    };
  };

  const run = runCheck(results, changedPaths);
  const checksLoopbackHttp = run.localHttp && !/README\.md/i.test(run.check.command ?? '');
  const checks: VerificationChecks = {
    compile: staleOf(lastCommandEntry(results, 'compile'), '编译', 'code'),
    run: staleOf(run, '运行', checksLoopbackHttp ? 'http' : 'all'),
    tests: staleOf(lastCommandEntry(results, 'tests'), '测试', 'code'),
    diagnostics: diagnosticsStale(diagnosticsCheck(results)),
    changedFiles: []
  };
  checks.changedFiles = changedPaths;

  const wroteAnything = completedWrites.length > 0 || externalChanged.length > 0;
  const changesCode = changedPaths.some(isCodePath);
  const anyCheckFailed =
    checks.compile.status === 'failed' ||
    checks.run.status === 'failed' ||
    checks.tests.status === 'failed' ||
    checks.diagnostics.status === 'failed';

  // 非代码改动（txt/md/html/json 这类）没有编译/测试可跑。每个目标路径都要在
  // 最后一次写入之后被真正读过，才算「改动效果看得见」：
  // - 只回读另一个文件不能替这个文件作证（FV-02 反例）；
  // - 写后又被改掉时，旧回读过期；
  // - 写入与回读都带 sha256 时，内容指纹必须一致。
  // `fs.stat` 对一个刚写入的小文件同样返回 sha256：它已经读过内容，和
  // `fs.readFile` 是同一种证据（2026-12-03 真机）。代码改动不适用：回读源码
  // 不等于它能编译或运行。
  const readbackCandidates = changedPaths
    .filter(path => ![...removedPaths].some(removed => pathsMatch(path, removed)));
  const readbackPaths = readbackCandidates.filter(path => {
      const writes = eventsForPath(path);
      const lastWrite = writes.sort((a, b) => a.index - b.index).at(-1);
      if (!lastWrite) return false;
      const reads = results
        .map((item, index) => ({ item, index }))
        .filter(({ item, index }) => {
          if (index <= lastWrite.index || item.status !== 'completed') return false;
          if (item.tool !== 'fs.readFile' && item.tool !== 'fs.stat') return false;
          const read = item.result as { path?: unknown } | null;
          return typeof read?.path === 'string' && pathsMatch(read.path, path);
        })
        .map(({ item, index }) => {
          const read = item.result as { content?: unknown; sha256?: unknown } | null;
          return {
            index,
            readable: typeof read?.content === 'string' || typeof read?.sha256 === 'string',
            ...(typeof read?.sha256 === 'string' ? { sha256: read.sha256 } : {})
          };
        })
        .filter(read => read.readable);
      const modelRead = reads.at(-1);
      // 模型没回读时，接受应用自己的回读（同路径、写之后）。
      const appRead = appReads
        .filter(read => read.index > lastWrite.index && pathsMatch(read.path, path))
        .at(-1);
      const observed = [
        ...(modelRead ? [modelRead] : []),
        ...(appRead ? [appRead] : [])
      ].sort((left, right) => left.index - right.index).at(-1);
      if (!observed) return false;
      if (lastWrite.sha256 && observed.sha256 && lastWrite.sha256 !== observed.sha256) {
        return false;
      }
      return true;
    });
  const readbackPassed = !changesCode && changedPaths.length > 0
    && readbackCandidates.every(path => readbackPaths.includes(path));

  const anyCheckPassed =
    checks.compile.status === 'passed' ||
    checks.run.status === 'passed' ||
    checks.tests.status === 'passed' ||
    checks.diagnostics.status === 'passed' ||
    readbackPassed;
  // 计划要求了哪一类，就必须看到那一类通过；计划没要求、实际也没执行的类别
  // 不参与判定。实际执行过且失败的检查始终参与——模型额外跑了一次失败的测试，
  // 不能因为它不在计划里就当没发生。
  const planned = options.plannedKinds ? new Set(options.plannedKinds) : null;
  const kindStatus: Array<[EvidenceKind, CheckStatus]> = [
    ['compile', checks.compile.status],
    ['run', checks.run.status],
    ['tests', checks.tests.status],
    ['diagnostics', checks.diagnostics.status]
  ];
  const requiredKinds = planned
    ? kindStatus.filter(([kind, status]) => planned.has(kind) || status !== 'skipped')
    : kindStatus;
  const allChecksPassed =
    requiredKinds.length > 0 && requiredKinds.every(([, status]) => status === 'passed');
  const reasons: string[] = [];
  if (cliObservationIncomplete) reasons.push('CLI 工作区观测不完整，无法确认修改与检查的顺序');
  if (failedWrites.length > 0) {
    reasons.push(`${String(failedWrites.length)} 个写操作失败：本轮不能算已验证`);
  }
  if (recoveredWrites.length > 0) {
    const byPath = recoveredFailureStepsByPath(results);
    const sameCallCount = recoveredWrites.filter(step => !byPath.has(step)).length;
    const byPathCount = recoveredWrites.length - sameCallCount;
    if (sameCallCount > 0) {
      reasons.push(`${String(sameCallCount)} 个写操作失败后已由相同调用成功重试`);
    }
    if (byPathCount > 0) {
      reasons.push(`${String(byPathCount)} 个写操作失败后已由后续同路径的成功写入覆盖`);
    }
  }
  const staleLabels: string[] = [];
  const staleBlocks = (kind: EvidenceKind): boolean => planned === null || planned.has(kind);
  if (checks.compile.stale && staleBlocks('compile')) staleLabels.push('编译');
  if (checks.run.stale && staleBlocks('run')) staleLabels.push('运行');
  if (checks.tests.stale && staleBlocks('tests')) staleLabels.push('测试');
  if (checks.diagnostics.stale && staleBlocks('diagnostics')) staleLabels.push('诊断');
  if (staleLabels.length > 0) {
    reasons.push(`${staleLabels.join('、')}证据已过期，无法确认覆盖最后一次相关修改：需要重新验证`);
  }
  if (externalChanged.length > 0 && !anyCheckPassed) {
    reasons.push(
      `外部 Agent 改了 ${String(externalChanged.length)} 个文件，但没有独立的构建 / 测试 / 运行断言或诊断，应用侧也读不回改动后的文件：本轮不能算已验证`
    );
  }
  if (completedWrites.length > 0 && !anyCheckPassed) {
    reasons.push('改了文件，但没有任何成功的构建 / 运行 / 测试 / 诊断：本轮不能算已验证');
  }
  if (completedWrites.length === 0 && failedWrites.length === 0 && externalChanged.length === 0 && !anyCheckFailed) {
    reasons.push('本轮没有写操作，无需验证');
  }
  if (externalChanged.length > 0) {
    reasons.push(
      `外部 Agent 的改动路径来自运行前后 git status 的差集（${externalChanged.slice(0, 8).join('、')}${externalChanged.length > 8 ? ' 等' : ''}）`
    );
  }
  // 正面的证据也要写出来：界面与评审只看到「能观察结果的检查 0 次」时，读的人
  // 会以为这轮什么也没验；实际是应用回读了交付文件，这是纯文档交付的验收依据。
  if (readbackPassed) {
    reasons.push(
      `非代码交付：应用已在执行结束后回读 ${String(changedPaths.length)} 个文件（内容与写入一致），本轮算已验证`
    );
  }
  if (checks.compile.status === 'failed') {
    reasons.push(`编译检查失败（${checks.compile.command ?? 'test.run'}，退出码 ${String(checks.compile.exitCode ?? '未知')}）`);
  }
  if (checks.run.status === 'failed') {
    reasons.push(`程序运行失败（${checks.run.command ?? '运行命令'}，退出码 ${String(checks.run.exitCode ?? '未知')}）`);
  }
  if (checks.tests.status === 'failed') {
    reasons.push(`测试失败（${checks.tests.command ?? 'test.run'}，退出码 ${String(checks.tests.exitCode ?? '未知')}）`);
  }
  if (changesCode && !allChecksPassed) {
    const labels: Record<EvidenceKind, string> = {
      compile: '编译',
      run: '运行',
      tests: '测试',
      diagnostics: '诊断'
    };
    const missing = requiredKinds
      // 已经按 categories 写成「测试失败/运行失败/…」的类别不再重复算一条
      // 「完成检查未齐全」。这里只补“从未执行/被跳过”的类别。
      .filter(([, status]) => status !== 'passed' && status !== 'failed')
      .map(([kind]) => labels[kind]);
    if (missing.length > 0) reasons.push(`完成检查未齐全：${missing.join('、')}未通过/未执行`);
  }
  if (checks.diagnostics.status === 'failed') {
    reasons.push(
      checks.diagnostics.errors > 0
        ? `诊断还有 ${String(checks.diagnostics.errors)} 个 error`
        : `诊断执行失败（${checks.diagnostics.detail ?? '没有给出原因'}）`
    );
  }
  if (unresolvedChecks.length > 0) {
    const carried = unresolvedChecks.filter(item => item.lastFailedRoundId !== options.currentRoundId);
    const failedHere = unresolvedChecks.filter(item => item.lastFailedRoundId === options.currentRoundId);
    if (carried.length > 0) {
      reasons.push(
        `本轮未复验，仍有未通过的检查：${carried.map(checkFailureBusinessReason).join('；')}`
      );
    }
    // 本轮同一条失败已经在「测试失败（npm test，退出码 1）」里写过一次；
    // 不再把同一命令换四个说法重复成多条评审问题。
    const reportedCommands = new Set(
      [
        checks.compile.command,
        checks.run.command,
        checks.tests.command,
        checks.diagnostics.command
      ].filter((value): value is string => typeof value === 'string' && value.length > 0)
    );
    const fresh = failedHere.filter(item =>
      !item.command || !reportedCommands.has(item.command)
    );
    if (fresh.length > 0) {
      reasons.push(`仍未通过：${fresh.map(checkFailureBusinessReason).join('；')}`);
    }
  }

  // 代码改动必须通过计划要求（或实际执行过）的检查；非代码改动默认按
  // 「至少一项检查」的旧口径。但用户明确要求了某一类检查时（例如「页面要能交互」），
  // 非代码交付也不能只靠回读糊弄过去（FV-02 V04）。
  const plannedHasKind = planned !== null && planned.size > 0;
  // 没有写操作时，真实执行过且失败的检查不能被「本轮没有写操作，无需验证」吞掉。
  // 真机 FV-07 V06：用户要求跑一次注定失败的测试并报告原文，报告却判 verified，
  // 下一轮空跑（0 个工具调用、全部 skipped）就被当成验证通过直接完成。
  // 有写操作时保持旧口径（部分检查通过也算验过）；是否完整由 fullyVerified
  // 与 deliveryFromReport 对失败检查的判定负责。
  const failedCheckWithoutWrite = !wroteAnything && (anyCheckFailed || unresolvedChecks.length > 0);
  const fullyVerified = !cliObservationIncomplete && !failedCheckWithoutWrite && staleLabels.length === 0 && failedWrites.length === 0 && (
    !wroteAnything || ((changesCode || plannedHasKind) ? allChecksPassed : anyCheckPassed)
  ) && unresolvedChecks.length === 0;
  return {
    verified: !cliObservationIncomplete && failedWrites.length === 0 && !failedCheckWithoutWrite && unresolvedChecks.length === 0 && (!wroteAnything || anyCheckPassed),
    fullyVerified,
    plannedKinds: planned ? [...planned] : undefined,
    reasons,
    // 兼容旧报告：这是「成功写了几次」；外部 Agent 按改动文件数计。
    changedFiles: completedWrites.length + externalChanged.length,
    changedPaths,
    readbackPaths,
    checks,
    unresolvedChecks
  };
}

/**
 * 只说明「事实怎么来的」或「本来就不用验」，不是待修问题。
 *
 * `verifyExecution` 的 `reasons` 同时装着失败原因和事实说明：界面上一并显示是
 * 对的（用户要知道改动路径是怎么算出来的），但评审把它当待修项就会出现「修复
 * 轮要去修一条不是问题的事实」——真机里 `note.txt` 那轮正是这样多开了一轮。
 */
const INFORMATIONAL_REASONS = [
  '无需验证',
  '已由相同调用成功重试',
  '改动路径来自运行前后 git status 的差集',
  // 回读通过是正面证据，不是待修项。
  '本轮算已验证'
];

/** 真正阻止验收的验证理由；评审、决策与修复轮都用这一份口径。 */
export function blockingReasons(verification: { reasons: string[] }): string[] {
  return verification.reasons.filter(
    reason => !INFORMATIONAL_REASONS.some(marker => reason.includes(marker))
  );
}

export interface ExecutionCompletionAssessment {
  status: 'completed' | 'partial';
  nextAction: 'complete' | 'retry';
  /** 真正阻止本轮收尾的失败。 */
  blockingFailures: StepResult[];
  /** 更晚的相同调用已经成功，失败痕迹保留在报告里但不阻塞收尾。 */
  recoveredFailures: StepResult[];
  /** 已经有真实交付/检查证据时，辅助工具失败不阻塞收尾。 */
  auxiliaryFailures: StepResult[];
  /** 任务级未通过的检查；空轮不能清掉。 */
  unresolvedChecks: UnresolvedCheckFailure[];
  reasons: string[];
}

/**
 * 报告完成度：失败调用仍然逐条保留、可追溯，但不能用「有一条失败」替代
 * 「活有没有干完」。
 *
 * 判定顺序：
 * 1. 更晚的相同工具 + 相同参数成功 => 已恢复；
 * 2. 未恢复的写操作失败 => 阻塞（本轮没写成功，不能收尾）；
 * 3. 非写失败：本轮已有写入/检查交付证据 => 辅助失败，不阻塞；
 * 4. 其余失败（典型是只读任务的读取失败）=> 阻塞，交回用户而不是无限重试。
 */
export interface CompletionRequirements {
  /**
   * 用户明确要求的辅助产物工具（如「截一张图」→ screen.capture）。
   * 这些工具失败时不能按「已有交付、辅助失败可忽略」放行：用户要的就是它。
   */
  requiredTools?: ReadonlySet<string>;
  /**
   * 用户明确要求截图：必须看到成功的截图工具，或 CLI 经 shell.run 的截图命令
   * 且产物真实存在。只「没有失败」不算交付——没调用、产物没落盘都要挡住。
   */
  requireScreenshot?: boolean;
}

const SCREENSHOT_TOOLS = new Set(['screen.capture', 'computer.screenshot']);
const SCREENSHOT_COMMAND = /(?:^|[;&|]\s*|\s)(screencapture|scrot|gnome-screenshot|spectacle|import\s+-window)(?:\s|$)|playwright[^\n]*\bscreenshot\b|--screenshot\b/i;
const IMAGE_PATH = /\.(png|jpe?g|webp|gif|bmp)$/i;

/**
 * 用户要求的截图有没有真实交付。
 *
 * 原生工具成功算；CLI 源端经 shell.run 调 `screencapture`/`scrot` 等也算，
 * 但必须同时有图片产物——只跑了命令、没有产物不能冒充截图完成。
 */
export function screenshotEvidence(
  results: readonly StepResult[],
  verification: CompletionVerificationInput | null | undefined
): boolean {
  const completed = results.filter(step => step.status === 'completed');
  if (completed.some(step => SCREENSHOT_TOOLS.has(step.tool))) return true;
  const images = (verification?.changedPaths ?? []).filter(item => IMAGE_PATH.test(item));
  if (images.length === 0) return false;
  return completed.some(step => {
    if (step.tool !== 'shell.run') return false;
    const args = step.args && typeof step.args === 'object' ? step.args as Record<string, unknown> : null;
    const command = typeof args?.command === 'string' ? args.command : '';
    return SCREENSHOT_COMMAND.test(command);
  });
}

export function assessExecutionCompletion(
  results: readonly StepResult[],
  verification: CompletionVerificationInput | null | undefined,
  requirements: CompletionRequirements = {}
): ExecutionCompletionAssessment {
  const recovered = recoveredFailureSteps(results);
  const acceptedDelivery = hasAcceptedDelivery(results, verification);
  const unresolvedChecks = [...(verification?.unresolvedChecks ?? [])];
  const requiredTools = requirements.requiredTools ?? new Set<string>();
  const blockingFailures: StepResult[] = [];
  const recoveredFailures: StepResult[] = [];
  const auxiliaryFailures: StepResult[] = [];
  for (const step of results) {
    if (step.status !== 'failed') continue;
    if (recovered.has(step)) {
      recoveredFailures.push(step);
      continue;
    }
    if (WRITE_TOOLS.has(step.tool) || requiredTools.has(step.tool)) {
      blockingFailures.push(step);
      continue;
    }
    if (acceptedDelivery) auxiliaryFailures.push(step);
    else blockingFailures.push(step);
  }
  const reasons: string[] = [];
  if (blockingFailures.length > 0) {
    reasons.push(
      `${String(blockingFailures.length)} 个失败调用没有被恢复或没有交付证据支撑，本轮不能收尾`
    );
  }
  if (recoveredFailures.length > 0) {
    reasons.push(`${String(recoveredFailures.length)} 个失败调用已由相同调用成功重试`);
  }
  if (auxiliaryFailures.length > 0) {
    reasons.push(
      `${String(auxiliaryFailures.length)} 个辅助调用失败，但本轮已有成功交付与验证证据`
    );
  }
  if (unresolvedChecks.length > 0) {
    reasons.push(
      `仍有 ${String(unresolvedChecks.length)} 项检查未通过：${unresolvedChecks.map(checkFailureBusinessReason).join('；')}`
    );
  }
  // 必需产物不能只靠「没有失败」：没调用、命令失败、产物没落盘都算缺口。
  const screenshotMissing = requirements.requireScreenshot === true && !screenshotEvidence(results, verification);
  if (screenshotMissing) {
    reasons.push('用户要求截图，但本轮没有成功的截图工具或截图命令产物：不能按完成收尾');
  }
  const completed = blockingFailures.length === 0 && unresolvedChecks.length === 0 && !screenshotMissing;
  return {
    status: completed ? 'completed' : 'partial',
    nextAction: completed ? 'complete' : 'retry',
    blockingFailures,
    recoveredFailures,
    auxiliaryFailures,
    unresolvedChecks,
    reasons
  };
}

/**
 * 工程任务有没有「确认过交付」——与单轮 `verified` 不同，这是跨轮历史判断。
 *
 * 口径（2026-11-24）：怎么检查交付由模型在计划/步骤里设计，系统只确认那些检查
 * 是否已经落到执行报告的验证结论上。不在这里规定「必须写入」或「何种工具才算证据」。
 *
 * 仍要挡住真机假完成事故：第 1 轮写失败后，第 2 轮只有空验证（无成功步骤、
 * 也无任何通过的检查），模型一句「完成」不能过关。没有报告的历史（纯问答/旧数据）
 * 兼容返回 true。
 */
export function hasGenuineDelivery(reports: readonly ExecutionReport[]): boolean {
  if (reports.length === 0) return true;

  const hadFailedWrite = reports.some(report =>
    (report.results ?? []).some(step => WRITE_TOOLS.has(step.tool) && step.status === 'failed')
  );
  const hadSuccessfulWrite = reports.some(report =>
    (report.results ?? []).some(step => WRITE_TOOLS.has(step.tool) && step.status === 'completed') ||
    (report.verification?.changedFiles ?? 0) > 0
  );

  return reports.some(report => {
    const verification = report.verification;
    if (!verification?.verified) return false;

    // 纯回答任务没有工具步骤，最终回答就是交付物；这不能算“空验证”。
    // 真正需要工程交付的标准仍由 Goal Fit 的证据类型挡住。
    if (
      report.status === 'completed'
      && (report.results ?? []).length === 0
      && (report.answer?.chars ?? 0) > 0
    ) {
      return true;
    }

    const checks = verification.checks;
    const checkPassed = Boolean(
      checks && (
        checks.compile?.status === 'passed' ||
        checks.run?.status === 'passed' ||
        checks.tests?.status === 'passed' ||
        checks.diagnostics?.status === 'passed'
      )
    );
    const completedSteps = (report.results ?? []).filter(step => step.status === 'completed');
    // 写失败过的链：必须后续有成功写入，或有一次通过的检查，不能靠空验证收尾。
    if (hadFailedWrite && !hadSuccessfulWrite && !checkPassed) return false;
    // 模型设计的检查已反映在验证结论里：要么检查项通过，要么本轮有成功步骤且验证成立。
    if (checkPassed) return true;
    if (completedSteps.length > 0) return true;
    // 老报告可能没有 results，只认检查项通过；全 skipped 的空验证不算。
    return false;
  });
}
