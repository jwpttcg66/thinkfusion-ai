/**
 * 「这一步到底有没有在做检查」的唯一口径。
 *
 * 三处要用同一份判断：执行后的验证闸门（`agent/verification.ts`）、计划门禁
 * （`main/engineering/plan-review.ts:checkPlanCapabilities`）、方案评审的辩题
 * （`planDebateTopics`）。以前三处各写一遍「有没有 test.run」，于是模型直接写
 * `javac … && out=$(java …) && [ "$out" = "hello jwp" ]` 这种真编译、真运行、
 * 真断言的命令时：闸门判「没有成功的测试或诊断」，评审还每次都追着问「为什么
 * 没有 test.run」。工具名不是证据，跑过什么才是证据。
 *
 * 这里只回答「命令本身做没做检查」，不规定该用哪个工具——用 javac、mvn、pytest
 * 还是 npm test，由模型按任务自己设计。
 */

import { testCommandSpec } from './test-commands';

export type EvidenceKind = 'compile' | 'tests' | 'run' | 'diagnostics';

const SHELL_TEST =
  /(?:\bnpm\s+(?:run\s+)?test\b|\byarn\s+test\b|\bpnpm\s+test\b|\bnode\s+--test\b|\bmvn\b[^&|;]*?\b(?:test|verify)\b|\bgradlew?\b[^&|;]*?\btest\b|\bpytest\b|\bgo\s+test\b|\bcargo\s+test\b|\bdotnet\s+test\b|\bvitest\b|\brspec\b|\bphpunit\b|\bctest\b)/;
const SHELL_BUILD =
  /(?:\bjavac\b|\bmvn\b|\bgradlew?\b|\btsc\b|\bcmake\b|\bdotnet\s+build\b|\bgo\s+build\b|\bgo\s+run\b|\bcargo\s+(?:build|check)\b|\bnpm\s+run\s+(?:build|compile)\b|\byarn\s+build\b|\bvite\s+build\b|\bwebpack\b|\bnode\s+--check\b)/;
/**
 * 真的把程序跑起来。
 *
 * 2026-11-22 用户原话：「可以跑 java 程序，输出到控制台或日志，是可以测试的」。
 * `javac X.java && java X` 这种命令里，编译只是前半段；后半段的运行与它打在
 * 屏幕上的输出，才是这个任务真正的验收。以前只认 `javac`，于是清单上写着
 * 「测试 未执行」，用户读成「没验证过」。
 */
const SHELL_RUN =
  /(?:(?<![.\w$-])java\s+(?:-[A-Za-z]\S*\s+)*[A-Za-z_$][\w.$]*|\bpython3?\s+(?:-[A-Za-z]\S*\s+)*\S+\.py\b|\bnode\s+(?:-[A-Za-z]\S*\s+)*\S+\.(?:js|mjs|cjs)\b|\bgo\s+run\b|\bcargo\s+run\b|\bdotnet\s+run\b|\bgradlew?\b[^&|;]*?\brun\b|\bmvn\b[^&|;]*?\b(?:exec:java|spring-boot:run)\b|(?:^|[;&|(]\s*)\.\/[^\s;&|]+|\b(?:ba)?sh\s+\S+\.sh\b|\bnpm\s+run\s+(?:start|serve|dev)\b|\bnpm\s+start\b)/;
/** `make` 只认命令开头，避免把 `echo 'make sure'` 当成构建过。 */
const SHELL_MAKE = /(?:^|[;&|(]\s*)make\b/;
/** `[ "$out" = "hello" ]` / `test "$x" = y` / `grep -q` 才算断言；只 echo 不算。 */
const SHELL_ASSERT = /\[\s*"?\$[A-Za-z_]\w*"?\s*=\s*"|\[\s*"?\$\(|\btest\s+"?\$[A-Za-z_]\w*"?\s*=|\btest\s+"?\$\(|\bgrep\s+-q\b/;
/** 静态检查/诊断：和编译不同，它不产出可执行文件，但要单独记一项。 */
const SHELL_DIAGNOSTICS = /(?:\bgo\s+vet\b|\bcargo\s+clippy\b|\btsc\s+--noEmit\b|\bnode\s+--check\b|\beslint\b|\bruff\b|\blint\b)/;

/**
 * 验收检查点命令不是普通程序运行，也不是测试。
 *
 * 它内部会跑一次 npm test，但这条命令的职责是写受保护的 checkpoint 快照；
 * 一旦把它归类成 run/tests，修复轮会要求“用同一条命令重跑”，而检查点
 * 脚本对已存在的组会明确拒绝（真机 2026-12-13：模型被修复提示带着重跑
 * `record-checkpoint.mjs 01`，产生 CHECKPOINT_REFUSED，整轮验收作废）。
 */
const CHECKPOINT_COMMAND =
  /(?:^|[;&|(]\s*)node\s+(?:\.\/)?(?:scripts\/)?record-checkpoint\.mjs(?:\s|$)/i;

export function isCheckpointCommand(command: string | null | undefined): boolean {
  return typeof command === 'string' && CHECKPOINT_COMMAND.test(command);
}

/** 去掉 `javac -version` / `java --version` 这类探测，免得「查了版本」被读成「编译过」。 */
export function stripVersionProbes(command: string): string {
  return command.replace(
    /\b(?:java|javac|mvn|gradle|node|npm|pnpm|yarn|go|cargo|python3?|pytest|tsc|dotnet)\s+(?:--version|-version|-v)\b/g,
    ' '
  );
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface ExitEcho { label: string | null; index: number }

/**
 * 真实退出码的取值形式：`$?`、`${PIPESTATUS[0]}`、`$pipestatus[1]`。
 *
 * 管道里 `npm test | tee log` 之后外壳退出码是 tee 的 0，真实测试结果只在
 * `PIPESTATUS` 里；模型再用 echo 回显它，和 `$?` 是同一类遮蔽。
 */
const EXIT_MARKER = /\$(?:\?|\{\?\}|\{?PIPESTATUS(?:\[[^\]]+\])?\}?|\{?pipestatus(?:\[[^\]]+\])?\}?)/;

/**
 * 测试/构建命令是否被管道或后续命令接走。
 *
 * `npm test > log 2>&1` 的重定向不改变退出码，可以信外壳；但
 * `npm test | tee log` 或 `npm test; wc` 之后，外壳退出码属于 tee/wc，
 * 没有可见真实值时不能按 0 判通过。
 */
function testCommandIsChained(command: string): boolean {
  // 只把 `;`、`|`、`||` 当作「外壳退出码不再属于测试」的分隔：
  // `javac && java` / `npm test && echo ok` 会短路传播失败，外壳退出码仍可信。
  const normalized = stripQuoted(command).replace(/&&\s*\(([^()]*)\)\s*$/, (group, body: string) =>
    SHELL_TEST.test(body) || SHELL_BUILD.test(body) || SHELL_MAKE.test(body) ? group : '&& ( )'
  );
  const segments = normalized.split(/;|\|\|?/).map(item => item.trim()).filter(Boolean);
  let lastTest = -1;
  for (const [index, segment] of segments.entries()) {
    if (SHELL_TEST.test(segment) || SHELL_BUILD.test(segment) || SHELL_MAKE.test(segment)) lastTest = index;
  }
  return lastTest >= 0 && lastTest < segments.length - 1;
}

/** 命令里所有回显退出码的 echo/printf（不再只认最后一句）。 */
function exitEchoes(command: string): ExitEcho[] {
  const found: ExitEcho[] = [];
  // 模型常把退出码先存变量：`code=$?; echo "EXIT_CODE=$code"`。只认 `$?` 会
  // 把这个合法回显当成「读不到真实值」，实际已通过的测试被判失败（真机 2026-12-09）。
  const exitVars = new Set(
    [...command.matchAll(/(?:^|[;&\s])([A-Za-z_]\w*)=\$\?/g)].map(match => match[1])
  );
  const echo = /(?:;|&&|\|\|)\s*echo\s+(?:(['"])(.*?)\1|([^\s;]+))/g;
  for (const match of command.matchAll(echo)) {
    const text = match[2] ?? match[3] ?? '';
    const marker = text.match(EXIT_MARKER);
    if (marker) {
      found.push({ label: text.slice(0, marker.index).trim() || null, index: match.index ?? 0 });
      continue;
    }
    const variable = [...exitVars].find(name => text.includes(`$${name}`));
    if (variable) {
      const at = text.indexOf(`$${variable}`);
      found.push({ label: text.slice(0, at).trim() || null, index: match.index ?? 0 });
    }
  }
  const printf = /(?:;|&&|\|\|)\s*printf\s+(?:(['"])(.*?)\1|([^\s;]+))(?:\s+(?:(['"])(.*?)\4|([^\s;]+)))?/g;
  for (const match of command.matchAll(printf)) {
    const format = match[2] ?? match[3] ?? '';
    const arg = match[5] ?? match[6] ?? '';
    if (!EXIT_MARKER.test(arg)) continue;
    const placeholders = format.match(/%[-+ 0-9.#]*[a-zA-Z]/g) ?? [];
    if (placeholders.length !== 1) {
      found.push({ label: null, index: match.index ?? 0 });
      continue;
    }
    const label = format.slice(0, format.indexOf(placeholders[0])).replace(/\\[ntr]/g, ' ').trim() || null;
    found.push({ label, index: match.index ?? 0 });
  }
  return found.sort((a, b) => a.index - b.index);
}
/**
 * 命令末尾用 `echo "EXIT=$?"` 回显真实退出码时，外壳自己的退出码是 echo 的 0，
 * 不能拿它当命令通过。这里从输出里读回被回显的值：
 * - `undefined`：没有这种外壳，按原退出码；
 * - `null`：检测到回显但读不到值，或测试命令被管道/后续命令接走，真实结果不可信；
 * - 数字：以这个值为准（0 才算通过）。
 */
export function maskedExitCode(
  command: string | undefined,
  stdout: unknown,
  stderr: unknown
): number | null | undefined {
  if (!command) return undefined;
  const echoes = exitEchoes(command);
  if (echoes.length === 0) {
    // 没有可见退出码，但测试/构建后面还接了管道或别的命令：外壳 0 不是它的结果。
    return testCommandIsChained(command) ? null : undefined;
  }
  const text = `${textOf(stdout)}\n${textOf(stderr)}`;
  const values: number[] = [];
  for (const echo of echoes) {
    if (!echo.label) continue;
    // 标签本身带 shell 变量或转义时，日志里可能出现未展开的原文；它不
    // 等于 echo 真正打印出来的标签，不能拿来定位退出码。
    if (/[$`\\]/.test(echo.label)) return null;
    const matches = [...text.matchAll(new RegExp(`${escapeRegExp(echo.label)}\\s*(-?\\d+)`, 'g'))];
    // 同一标签出现多次时无法证明哪一次是退出码回显：测试输出、后续
    // `echo "EXIT=0"` 或 stdout/stderr 合并都可能把真值挤掉。宁可要求
    // 重新提供不含歧义的退出码，也不从最后一条猜测。
    if (matches.length !== 1) {
      if (matches.length > 1) return null;
      continue;
    }
    const parsed = Number(matches[0][1]);
    if (!Number.isFinite(parsed)) continue;
    values.push(parsed);
  }
  // 出现过 $? 回显却一个值都读不到（例如被重定向进文件）：不能退回外壳 0。
  if (values.length === 0) return null;
  // 多段回显给出不同值时，后一段往往已经变成了前一段 echo 的 0。宁可
  // 保持未知，也不能挑一个“看起来通过”的值。
  return values.every(item => item === values[0]) ? values[0] : null;
}

/**
 * 去掉引号里的字面量，只用于判断「执行过什么工具」。
 *
 * `echo 'javac: NOT FOUND'` 里的 javac 只是要打印的字，不是跑过的命令；而
 * `[ "$out" = "hello jwp" ]` 这种断言本身要靠引号才认得出，所以断言按原文判。
 */
function stripQuoted(command: string): string {
  return command.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""');
}

/**
 * 只去掉**纯字面量**的双引号，保留 `"$(java App)"` 这种命令替换。
 *
 * 真机第二次验证踩到：模型把运行写在命令替换里——
 * `output="$(java HelloEverybody)"; [ "$output" = "hello everybody" ]`。
 * 整段双引号被当成字面量抹掉后，「跑没跑」就看不见了，评审于是看到
 * 「运行 skipped」，还要专门解释一句「不能判为运行未验证」。
 */
function stripQuotedKeepSubstitution(command: string): string {
  return command
    .replace(/'[^']*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, match => (match.includes('$(') || match.includes('`') ? match : '""'));
}

/** 一条 shell 命令能读出哪几类证据（可能同时有编译与断言）。 */
export function shellEvidenceKinds(command: string): EvidenceKind[] {
  // 检查点不是运行/测试证据。它内部跑的测试不能替代独立测试，命令本身
  // 也不该进入修复轮的重跑清单。
  if (isCheckpointCommand(command)) return [];
  const executed = stripVersionProbes(stripQuoted(command));
  const executedForRun = stripVersionProbes(stripQuotedKeepSubstitution(command))
    .replace(/(^|[;&|(]\s*|\n)\.\/[^\s;&|]+\s+(?:-h|--help|--version)(?=\s|[;&|)]|$)/g, '$1');
  const raw = stripVersionProbes(command);
  const kinds: EvidenceKind[] = [];
  // 断言先判：`mvn -DskipTests package` 里的 skipTests 不算测试，但末尾的
  // 字符串比较算功能验证。
  if (SHELL_TEST.test(executed) || SHELL_ASSERT.test(raw)) kinds.push('tests');
  if (SHELL_RUN.test(executedForRun)) kinds.push('run');
  if (SHELL_BUILD.test(executed) || SHELL_MAKE.test(executed)) kinds.push('compile');
  if (SHELL_DIAGNOSTICS.test(executed)) kinds.push('diagnostics');
  return kinds;
}

/**
 * 一个步骤能读出哪几类证据。
 *
 * `test.run` 读命令登记：每条固定命令自己声明是测试还是编译。`shell.run` 是
 * 开放命令，只能按形态判。其他工具（echo 式的 fs.list、chmod 之类）一律没有证据。
 */
export function stepEvidenceKinds(step: { tool: string; args?: unknown }): EvidenceKind[] {
  const args = step.args as { command?: unknown } | undefined;
  const command = typeof args?.command === 'string' ? args.command : undefined;
  if (step.tool === 'test.run') {
    if (command === undefined) return ['tests'];
    const spec = testCommandSpec(command);
    if (spec) return [spec.evidenceKind];
    // 旧数据 / 测试夹具里不在登记表里的命令：沿用 test.run 的旧默认「测试」，
    // 但不再看命令文本里有没有 build/typecheck 字样。当前 schema 只接受登记命令。
    return ['tests'];
  }
  // `code.run` 不是「写了一段代码」：它在真实解释器里跑完并返回退出码，
  // 与 `node x.js` / `python3 x.py` / `bash x.sh` 是同一类运行证据。
  if (step.tool === 'code.run') return ['run'];
  if (step.tool === 'shell.run') return command ? shellEvidenceKinds(command) : [];
  return [];
}

/** 计划里声明的检查类别（去重）：验证判定据此区分「计划没要求」和「要求了但跳过」。 */
export function planEvidenceKinds(
  steps: readonly { tool: string; args?: unknown }[]
): EvidenceKind[] {
  const kinds = new Set<EvidenceKind>();
  for (const step of steps) {
    if (step.tool === 'code.diagnostics') {
      kinds.add('diagnostics');
      continue;
    }
    for (const kind of stepEvidenceKinds(step)) kinds.add(kind);
  }
  return [...kinds];
}

const PROMPT_TEST =
  /(测试|单元测试|回归测试|集成测试|\bnpm\s+(?:run\s+)?test\b|\bpnpm\s+test\b|\byarn\s+test\b|\bpytest\b|\bgo\s+test\b|\bnode\s+--test\b)/i;
const PROMPT_TEST_NEGATED = /(?:不用|无需|不要|跳过|不跑|别跑|禁止|不必)\s*(?:再|去|要)?\s*(?!修改|改|动|写|更新|编辑)[^，。；\n]{0,6}测试/;
/** 「修改/改测试文件」只是禁止改测试，不代表要求跑测试。 */
const TEST_EDIT_PHRASE = /(?:修改|改写|改|动|写|更新|编辑)\s*(?:一下|一遍)?\s*测试(?:文件|代码|用例)?/g;
const PROMPT_COMPILE = /(编译|\btypecheck\b|\bcompile\b|\bbuild\b|\btsc\b|\bjavac\b|\bmvn\s+(?:package|install)\b|\bgo\s+build\b)/i;
const PROMPT_RUN = /(?:运行|启动)\s*(?:一下|一次|一遍)?\s*(?:程序|应用|项目|服务|它|这个)|跑起来|(?<!重)跑\s*(?:一下|一次|一遍)?\s*(?:程序|应用|项目|服务|它)|\brun\s+(?:the\s+)?(?:program|app|it)\b/i;
const PROMPT_DIAGNOSTICS = /(诊断|静态检查|\blint\b|\beslint\b|\bruff\b|\bgo\s+vet\b|\btsc\s+--noEmit\b)/i;
/**
 * 「运行 npm test / 跑测试」里的动词不是「运行程序」。
 *
 * 之前 PROMPT_RUN 直接匹配「运行」，于是「运行 npm test」同时被记成 run 与 tests；
 * 真实任务里只跑了测试、没有单独运行程序，完成检查就永远缺 run，验收被判待补证。
 */
const TEST_PHRASE = /(?:运行|执行|跑|再跑|重跑|re-?run)\s*(?:一下|一次|一遍)?\s*(?:完整的?|独立的?)?\s*(?:npm\s+(?:run\s+)?test|pnpm\s+test|yarn\s+test|pytest|go\s+test|node\s+--test|测试)/gi;
/** 检查点是验收辅助命令，不是用户要求启动程序。 */
const CHECKPOINT_PHRASE = /(?:先|再|并|然后)?\s*(?:独立)?\s*(?:运行|执行|跑|重跑)\s*(?:一下|一次|一遍)?\s*(?:node\s+scripts\/record-checkpoint\.mjs(?:\s+\S+)?|checkpoint(?:脚本)?)/gi;
/** 运行验收脚本（尤其 npm run verify:delivery）不是“运行程序”。 */
const VERIFY_SCRIPT_PHRASE = /(?:先|再|并|然后)?\s*(?:独立)?\s*(?:运行|执行|跑|重跑)\s*(?:一下|一次|一遍)?\s*npm\s+run\s+(?!test\b)[\w:-]+/gi;
/** 「不要运行任何命令」是禁止，不是要求程序运行。 */
const NEGATED_RUN = /(?:不要|不用|无需|禁止|别|勿|不)\s*(?:再|去|要|用)?\s*(?:运行|跑|执行)/g;

/**
 * 用户原话里明确要求的检查类别。
 *
 * 原生工具循环没有模型计划可读，不能因此默认要编译/运行/测试/诊断四项齐全；
 * 但用户明确说「跑测试」时，测试仍是必须证据，模型只改文件不能算完成。
 */
export function requestedEvidenceKinds(text: string): EvidenceKind[] {
  const kinds: EvidenceKind[] = [];
  const testText = text.replace(TEST_EDIT_PHRASE, ' ');
  if (PROMPT_TEST.test(testText) && !PROMPT_TEST_NEGATED.test(testText)) kinds.push('tests');
  if (PROMPT_COMPILE.test(text)) kinds.push('compile');
  // 先去掉「运行 npm test」「跑一遍测试」这类测试短语，剩下的「运行」才是程序运行；
  // 「不要运行任何命令」是禁止，也不能被当成要求运行。
  const runText = text
    .replace(TEST_PHRASE, ' ')
    .replace(CHECKPOINT_PHRASE, ' ')
    .replace(VERIFY_SCRIPT_PHRASE, ' ')
    .replace(NEGATED_RUN, ' ');
  if (PROMPT_RUN.test(runText)) kinds.push('run');
  if (PROMPT_DIAGNOSTICS.test(text)) kinds.push('diagnostics');
  return kinds;
}

/** 诊断与截屏本身就是检查动作：它们不跑命令，但能看见结果。 */
const OBSERVING_TOOLS = new Set(['code.diagnostics', 'screen.capture']);

/**
 * 这份计划里有没有「能观察改动效果」的动作。
 *
 * 用于计划门禁与评审辩题：没有的话才值得问「这次改动打算怎么验证」，有的话
 * 就不该再去追着要某一种特定工具。
 */
export function planHasObservableEvidence(steps: readonly { tool: string; args?: unknown }[]): boolean {
  return steps.some(step => OBSERVING_TOOLS.has(step.tool) || stepEvidenceKinds(step).length > 0);
}
