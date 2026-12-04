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
import { WORKSPACE_WRITE_TOOLS } from '../shared/workspace-write-tools';

const WRITE_TOOLS = WORKSPACE_WRITE_TOOLS;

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

/** 只读完成度判定需要的字段；老报告允许缺 `fullyVerified` / `changedPaths`。 */
export interface CompletionVerificationInput {
  verified?: boolean;
  changedFiles?: number;
  checks?: {
    compile?: { status?: CheckStatus };
    run?: { status?: CheckStatus };
    tests?: { status?: CheckStatus };
    diagnostics?: { status?: CheckStatus };
  };
}

function anyCheckPassed(verification: CompletionVerificationInput | null | undefined): boolean {
  const checks = verification?.checks;
  return Boolean(
    checks && (
      checks.compile?.status === 'passed' ||
      checks.run?.status === 'passed' ||
      checks.tests?.status === 'passed' ||
      checks.diagnostics?.status === 'passed'
    )
  );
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
  return wrote || anyCheckPassed(verification);
}

export type CheckStatus = 'passed' | 'failed' | 'skipped';

export interface CommandCheck {
  status: CheckStatus;
  exitCode?: number;
  command?: string;
  detail?: string;
  /** 这一步打在控制台上的第一行输出：`hello everybody` 就是验收证据。 */
  output?: string;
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
  /** 为什么没算过（或为什么算过）；给界面与报告直接用。 */
  reasons: string[];
  changedFiles: number;
  /** 成功改过的文件路径；编排器据此判断「改的是不是代码」。 */
  changedPaths: string[];
  /** V1.2：结构化检查结果。老报告没有这个字段，读取方按缺失处理。 */
  checks: VerificationChecks;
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
}

function commandResult(step: StepResult): { status: CheckStatus; exitCode?: number; command?: string; detail?: string; output?: string } {
  const result = step.result as { exitCode?: unknown; stdout?: unknown; stderr?: unknown; timedOut?: unknown } | null;
  const rawExitCode = typeof result?.exitCode === 'number' ? result.exitCode : undefined;
  const command = typeof (step.args as { command?: unknown } | undefined)?.command === 'string'
    ? String((step.args as { command: string }).command)
    : undefined;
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
      ...(output === undefined ? {} : { output }),
      detail: step.error ?? '执行失败'
    };
  }
  if (step.status !== 'completed') {
    return { status: 'skipped', ...(command === undefined ? {} : { command }), detail: '没有执行' };
  }
  if (masked === null) {
    return {
      status: 'failed',
      ...(rawExitCode === undefined ? {} : { exitCode: rawExitCode }),
      ...(command === undefined ? {} : { command }),
      ...(output === undefined ? {} : { output }),
      detail: '命令用 echo/printf 回显退出码，但没有读到真实值：不能按外壳的退出码判通过'
    };
  }
  if (exitCode === undefined) {
    return {
      status: 'skipped',
      ...(command === undefined ? {} : { command }),
      ...(output === undefined ? {} : { output }),
      detail: '命令已跑完，但没有退出码（后台作业）：不能算通过'
    };
  }
  const timedOut = result?.timedOut === true;
  return {
    status: exitCode === 0 ? 'passed' : 'failed',
    exitCode,
    ...(command === undefined ? {} : { command }),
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
function lastCommand(results: readonly StepResult[], kind: EvidenceKind): CommandCheck {
  for (let index = results.length - 1; index >= 0; index -= 1) {
    const step = results[index];
    if (!stepEvidenceKinds({ tool: step.tool, args: step.args }).includes(kind)) continue;
    const outcome = commandResult(step);
    // 没执行过的步骤不构成证据，也不要把它写成「跳过但失败」。
    if (outcome.status === 'skipped') continue;
    return outcome;
  }
  return { status: 'skipped' };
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
): CommandCheck | null {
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
        status: 'passed',
        command: `app.open ${openedPath}`,
        detail: `应用已打开本轮交付的文件：${openedPath}`
      };
    }
    if (step.tool !== 'shell.run') continue;
    const command = (step.args as { command?: unknown } | undefined)?.command;
    if (typeof command !== 'string') continue;
    const target = openTargetOf(command);
    if (!target || !changedPaths.some(path => sameArtifactPath(target, path))) continue;
    const outcome = commandResult(step);
    if (outcome.status === 'skipped') continue;
    return { ...outcome, detail: `系统已打开本轮交付的文件：${target}` };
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
function runCheck(results: readonly StepResult[], changedPaths: readonly string[]): CommandCheck {
  const outcome = lastCommand(results, 'run');
  const background = outcome.status === 'passed' && outcome.exitCode === undefined;
  if (outcome.status !== 'skipped' && !background) return outcome;
  const opened = openedArtifactCheck(results, changedPaths);
  if (opened) return opened;
  if (background) {
    return {
      status: 'skipped',
      ...(outcome.command === undefined ? {} : { command: outcome.command }),
      detail: '程序在后台启动，没有退出码：不算跑完'
    };
  }
  return outcome;
}

function diagnosticsCheck(results: readonly StepResult[]): DiagnosticsCheck {
  const steps = results.filter(step => step.tool === 'code.diagnostics');
  const step = steps[steps.length - 1];
  if (!step) {
    // 没有 code.diagnostics 时，`go vet` / `eslint` / `ruff` 这类静态检查
    // 同样是诊断证据；否则 Go/Java 任务永远凑不齐四项。
    const shell = lastCommand(results, 'diagnostics');
    if (shell.status === 'skipped') return { status: 'skipped', errors: 0, warnings: 0 };
    return {
      status: shell.status,
      errors: shell.status === 'passed' ? 0 : 1,
      warnings: 0,
      source: 'shell',
      ...(shell.command ? { command: shell.command } : {}),
      ...(shell.exitCode !== undefined ? { exitCode: shell.exitCode } : {}),
      detail: shell.detail ?? shell.command
    };
  }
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
    return { ...base, status: 'failed', detail: step.error ?? '诊断执行失败' };
  }
  if (step.status !== 'completed') {
    return { ...base, status: 'skipped', detail: '没有执行' };
  }
  return { ...base, status: errors === 0 ? 'passed' : 'failed' };
}

export function verifyExecution(
  results: readonly StepResult[],
  options: VerifyOptions = {}
): ExecutionVerification {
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
            ? result.changedPaths.filter((value): value is string => typeof value === 'string')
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

  const checks: VerificationChecks = {
    compile: lastCommand(results, 'compile'),
    run: runCheck(results, changedPaths),
    tests: lastCommand(results, 'tests'),
    diagnostics: diagnosticsCheck(results),
    changedFiles: []
  };
  checks.changedFiles = changedPaths;

  const wroteAnything = completedWrites.length > 0 || externalChanged.length > 0;
  const changesCode = changedPaths.some(path => /\.(ts|tsx|js|jsx|mjs|cjs|py|go|java|kt|rs)$/i.test(path));

  // 非代码改动（txt/md/html/json 这类）没有编译/测试可跑。写完再回读同一路径，
  // 就是「改动效果看得见」的证据；否则改一行文本也会被判未验证、反复开修复轮
  // （2026-11-27 真机：改一个 note.txt 跑了 5 轮）。
  // `fs.stat` 对小文本文件同样返回 sha256：它已经读过文件内容才能算出指纹，
  // 与 `fs.readFile` 的指纹是同一种证据。2026-12-03 真机里模型正是用
  // `fs.stat` 拿到 sha256/lines，却仍被判「没有任何成功验证」，于是同一缺口
  // 连开三轮；这里按实际读了什么判定，而不是按工具名字判定。
  // 代码改动不适用：回读源码不等于它能编译或运行。
  const writeIndexByPath = new Map<string, number>();
  results.forEach((item, index) => {
    if (!WRITE_TOOLS.has(item.tool) || item.status !== 'completed') return;
    const written = (item.result as { path?: unknown } | null)?.path;
    if (typeof written === 'string') writeIndexByPath.set(written, index);
  });
  const readbackPassed = !changesCode && results.some((item, index) => {
    if (item.status !== 'completed') return false;
    if (item.tool !== 'fs.readFile' && item.tool !== 'fs.stat') return false;
    const read = item.result as { path?: unknown; content?: unknown; sha256?: unknown } | null;
    const readPath = typeof read?.path === 'string' ? read.path : undefined;
    const writeIndex = readPath ? writeIndexByPath.get(readPath) : undefined;
    if (writeIndex === undefined || index <= writeIndex) return false;
    return (typeof read?.content === 'string' && read.content.length > 0)
      || typeof read?.sha256 === 'string';
  });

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
  if (failedWrites.length > 0) {
    reasons.push(`${String(failedWrites.length)} 个写操作失败：本轮不能算已验证`);
  }
  if (recoveredWrites.length > 0) {
    reasons.push(`${String(recoveredWrites.length)} 个写操作失败后已由相同调用成功重试`);
  }
  if (externalChanged.length > 0 && !anyCheckPassed) {
    reasons.push(
      `外部 Agent 改了 ${String(externalChanged.length)} 个文件，但没有独立的构建 / 测试 / 运行断言或诊断：本轮不能算已验证`
    );
  }
  if (completedWrites.length > 0 && !anyCheckPassed) {
    reasons.push('改了文件，但没有任何成功的构建 / 运行 / 测试 / 诊断：本轮不能算已验证');
  }
  if (completedWrites.length === 0 && failedWrites.length === 0 && externalChanged.length === 0) {
    reasons.push('本轮没有写操作，无需验证');
  }
  if (externalChanged.length > 0) {
    reasons.push(
      `外部 Agent 的改动路径来自运行前后 git status 的差集（${externalChanged.slice(0, 8).join('、')}${externalChanged.length > 8 ? ' 等' : ''}）`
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
      .filter(([, status]) => status !== 'passed')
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

  // 代码改动必须通过计划要求（或实际执行过）的检查；非代码改动仍按
  // 「至少一项检查」的旧口径。
  const fullyVerified = failedWrites.length === 0 && (!wroteAnything || (changesCode ? allChecksPassed : anyCheckPassed));
  return {
    verified: failedWrites.length === 0 && (!wroteAnything || anyCheckPassed),
    fullyVerified,
    reasons,
    // 兼容旧报告：这是「成功写了几次」；外部 Agent 按改动文件数计。
    changedFiles: completedWrites.length + externalChanged.length,
    changedPaths,
    checks
  };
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
export function assessExecutionCompletion(
  results: readonly StepResult[],
  verification: CompletionVerificationInput | null | undefined
): ExecutionCompletionAssessment {
  const recovered = recoveredFailureSteps(results);
  const acceptedDelivery = hasAcceptedDelivery(results, verification);
  const blockingFailures: StepResult[] = [];
  const recoveredFailures: StepResult[] = [];
  const auxiliaryFailures: StepResult[] = [];
  for (const step of results) {
    if (step.status !== 'failed') continue;
    if (recovered.has(step)) {
      recoveredFailures.push(step);
      continue;
    }
    if (WRITE_TOOLS.has(step.tool)) {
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
  const completed = blockingFailures.length === 0;
  return {
    status: completed ? 'completed' : 'partial',
    nextAction: completed ? 'complete' : 'retry',
    blockingFailures,
    recoveredFailures,
    auxiliaryFailures,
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
