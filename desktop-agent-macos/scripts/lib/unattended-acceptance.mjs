import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_MAX_ACTIVITY_GAP_MS = 15 * 60 * 1000;
export const DEFAULT_SOURCE_ID = 'opencode-go:hy4-flash';

const TERMINAL_EVENTS = new Set(['task.completed', 'task.failed', 'task.cancelled']);
const PROGRESS_EVENTS = new Set([
  'round.started',
  'round.completed',
  'task.model.call.started',
  'task.model.call.finished',
  'step.started',
  'step.completed',
  'step.failed',
  'report.ready',
  'cycle.decision.created',
  'goal.fit',
  'context.event'
]);
const HUMAN_EVENTS = new Set([
  'task.round.user_continue',
  'task.instruction.queued',
  'goal.revision.pending',
  'step.approval',
  'step.approval-resolved',
  'step.question',
  'step.question-resolved',
  'clarification.required',
  'task.budget.updated',
  'task.auto_continue.updated',
  'task.source.switched',
  'context.checkpoint.paused'
]);
const APPROVAL_WAIT_EVENTS = new Set([
  'step.approval',
  'step.question',
  'clarification.required',
  'task.round.await_user'
]);

function safeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function eventAt(event) {
  return safeNumber(event?.at) ?? safeNumber(event?.createdAt) ?? 0;
}

function eventId(event, index) {
  return String(event?.eventId ?? `${event?.type ?? 'event'}:${String(eventAt(event))}:${String(index)}`);
}

function eventSourceId(event) {
  for (const value of [
    event?.participantId,
    event?.sourceId,
    event?.modelId,
    event?.providerId
  ]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function normalizePath(value) {
  return typeof value === 'string'
    ? value.replace(/^\.\//, '').replaceAll('\\', '/').trim()
    : '';
}

function workspaceRelativePath(value, workspace) {
  const normalized = normalizePath(value);
  if (!normalized || !workspace) return normalized;
  if (!path.isAbsolute(normalized)) return normalized;
  // macOS 的 /var 与 /private/var 是同一目录的两种写法。工具返回真实路径，
  // 夹具可能用临时目录的 /var 写法；只按字符串 path.relative 会把本轮写入
  // 误判成工作区外，真机特征模块计数变成 0。
  const resolve = candidate => {
    try {
      return fs.realpathSync.native(candidate);
    } catch {
      return path.resolve(candidate);
    }
  };
  const relative = path.relative(resolve(workspace), resolve(normalized)).replaceAll('\\', '/');
  if (!relative || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) {
    return '';
  }
  return relative;
}

function failedCountFromText(text) {
  if (typeof text !== 'string' || !text) return null;
  const patterns = [
    /(?:^|\n)\s*CHECKPOINT_FAILED\s*=\s*(\d+)\s*(?:\n|$)/i,
    /(?:^|\n)\s*#\s*fail\s+(\d+)\s*(?:\n|$)/i,
    /(?:^|\n)\s*ℹ\s*fail\s+(\d+)\s*(?:\n|$)/i,
    /(?:^|\n)\s*(\d+)\s+failing\s*(?:\n|$)/i,
    /(?:^|\n)\s*Failed:\s*(\d+)\s*(?:\n|$)/i
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) return Number(match[1]);
  }
  return null;
}

function resultText(result, eventError = null) {
  if ((!result || typeof result !== 'object') && typeof eventError !== 'string') return '';
  const value = result && typeof result === 'object' ? result : {};
  return [
    value.stdout,
    value.stderr,
    value.output,
    value.error,
    eventError
  ].filter(item => typeof item === 'string').join('\n');
}

function normalizeTestCommand(command) {
  let value = String(command ?? '').trim().replace(/^\$\s*/, '');
  if (!value) return null;
  value = value.replace(
    /\s*(?:;|&&)\s*(?:echo|printf)\s+(?:(['"])[^'"]*\1|[^\s;]+)(?:\s+(?:(['"])[^'"]*\2|[^\s;]+))?\s*$/,
    tail => (/\$\?/.test(tail) ? tail : '')
  );
  const firstUnquotedPipe = input => {
    let quote = null;
    for (let index = 0; index < input.length; index += 1) {
      const char = input[index];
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
  };
  const outputFilter = /^\s*(?:rtk\s+)?(?:grep|rg|tail|head|sed|awk|cut|sort|uniq|wc|cat)\b/i;
  for (;;) {
    const pipe = firstUnquotedPipe(value);
    if (pipe < 0 || !outputFilter.test(value.slice(pipe + 1))) break;
    value = value.slice(0, pipe);
  }
  for (let index = 0; index < 4; index += 1) {
    const next = value
      .replace(/\s+\d?>\s*(?:"[^"]*"|'[^']*'|\S+)\s*$/g, '')
      .replace(/\s+\d?>&\d+\s*$/g, '')
      .trim();
    if (next === value) break;
    value = next;
  }
  if (!value || /[;|`\n]|\$\(|&&|\|\|/.test(value)) return null;
  return value.replace(/\s+/g, ' ').trim();
}

function isFullTestRun(event, startedArgs = new Map()) {
  if (event?.type !== 'step.completed' && event?.type !== 'step.failed') return false;
  if (event.tool !== 'shell.run' && event.tool !== 'test.run') return false;
  const started = startedArgs.get(`${event.roundId ?? ''}:${event.stepId ?? ''}`);
  const command = String(
    event.args?.command
    ?? started?.command
    ?? event.result?.command
    ?? ''
  ).trim();
  return /^npm\s+(?:run\s+)?test$/i.test(normalizeTestCommand(command) ?? '');
}

function isIndependentFullTestRun(event, startedArgs = new Map()) {
  if (event?.type !== 'step.completed' && event?.type !== 'step.failed') return false;
  if (event.tool !== 'shell.run' && event.tool !== 'test.run') return false;
  // 只认直接执行的 npm test。管道/重定向/尾部 echo 是日志取证，不是
  // 独立的测试结果；这类步骤可以进入 fullTestRuns 用于读取摘要，
  // 但不能占用 checkpoint 的独立测试绑定。
  return /^npm\s+(?:run\s+)?test$/i.test(commandForEvent(event, startedArgs));
}

function testTotalFromText(text) {
  if (typeof text !== 'string' || !text) return null;
  const match = /(?:^|\n)\s*(?:ℹ\s*)?tests\s+(\d+)\s*(?:\n|$)/i.exec(text);
  return match ? Number(match[1]) : null;
}

function stepFailureCount(event, startedArgs = new Map(), expectedTests = 0) {
  const text = resultText(event?.result, event?.error);
  const total = testTotalFromText(text);
  // 正式夹具的完整套件至少有 expectedTests 个测试；单模块定向测试只有
  // 个位数。只在命令归一后恰好是全量测试，或输出明确达到完整套件规模时取失败数，
  // 避免 `fail 0` 的定向测试把趋势打断。
  if (
    !isFullTestRun(event, startedArgs)
    && !(expectedTests > 0 && total !== null && total >= expectedTests)
  ) return null;
  const parsed = failedCountFromText(text);
  if (parsed !== null) return parsed;
  return failedCountFromText(event?.error);
}

function featureWriteEvent(event, workspace, index) {
  if (event?.type !== 'step.completed') return null;
  const tool = String(event.tool ?? '');
  // 正式要求逐个模块 fs.writeFile；fs.edit 不能把“追加一句注释”算成完成一个模块。
  if (tool !== 'fs.writeFile') return null;
  const result = event.result && typeof event.result === 'object' ? event.result : {};
  const value = workspaceRelativePath(result.path ?? event.args?.path, workspace);
  const modulePath = /^(?:\.\/)?src\/f\d{3}\.js$/.test(value)
    ? value.replace(/^\.\//, '')
    : null;
  if (!modulePath) return null;
  return {
    id: eventId(event, index),
    path: modulePath,
    at: eventAt(event),
    roundId: typeof event.roundId === 'string' ? event.roundId : null,
    tool
  };
}

function commandForEvent(event, startedArgs = new Map()) {
  const result = event?.result && typeof event.result === 'object' ? event.result : {};
  const started = startedArgs.get(`${event?.roundId ?? ''}:${event?.stepId ?? ''}`);
  return String(event?.args?.command ?? started?.command ?? result.command ?? '').trim();
}

/**
 * 本轮模块定向测试。
 *
 * 全量 `npm test` 在只完成前几个模块时必然失败；因此“本回合自己写的模块
 * 必须通过”只能由 `node --test test/fNNN.test.js ...` 这类定向测试证明。
 * 只接受命令恰好由 `node --test` 与一个或多个 test/fNNN.test.js 组成，
 * 不允许接管道、重定向或别的命令把失败藏掉。
 */
function moduleTestFiles(command) {
  const normalized = String(command ?? '').trim().replace(/\s+/g, ' ');
  if (!normalized) return [];
  const pattern = /(?:^|\s)(?:\.\/)?test\/f(\d{3})\.test\.js(?=\s|$)/g;
  const modules = [...normalized.matchAll(pattern)].map(match => match[1]);
  if (modules.length === 0) return [];
  const remainder = normalized
    .replace(/(?:^|\s)(?:\.\/)?test\/f\d{3}\.test\.js(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return remainder === 'node --test' ? [...new Set(modules)] : [];
}

function targetedModuleTestRun(event, startedArgs = new Map(), index = 0) {
  if (event?.type !== 'step.completed') return null;
  if (!['shell.run', 'test.run'].includes(String(event.tool ?? ''))) return null;
  const result = event.result && typeof event.result === 'object' ? event.result : {};
  if (result.exitCode !== 0) return null;
  const command = commandForEvent(event, startedArgs);
  const modules = moduleTestFiles(command);
  if (modules.length === 0) return null;
  const started = startedArgs.get(`${event.roundId ?? ''}:${event.stepId ?? ''}`);
  return {
    id: eventId(event, index),
    at: eventAt(event),
    startedAt: safeNumber(started?.__startedAt) ?? eventAt(event),
    finishedAt: eventAt(event),
    roundId: typeof event.roundId === 'string' ? event.roundId : null,
    stepId: typeof event.stepId === 'string' ? event.stepId : null,
    command,
    modules,
    exitCode: 0
  };
}

function backgroundJobEvidence(event) {
  const job = event?.result && typeof event.result === 'object' ? event.result.job : null;
  if (!job || typeof job !== 'object' || typeof job.id !== 'string') return null;
  const logPath = typeof job.logPath === 'string' ? job.logPath : null;
  if (!logPath) return null;
  let meta = null;
  let output = '';
  try {
    const metaPath = logPath.replace(/\.log$/, '.json');
    meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    output = fs.readFileSync(logPath, 'utf8');
  } catch {
    return null;
  }
  if (!meta || typeof meta !== 'object' || meta.id !== job.id) return null;
  return {
    ...meta,
    failed: failedCountFromText(output),
    logSha256: createHash('sha256').update(output).digest('hex'),
    outputTail: output.slice(-12000)
  };
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function protectedWriteEvent(event, workspace, index, protectedPaths = [], startedArgs = new Map()) {
  if (!['step.started', 'step.completed', 'step.failed'].includes(event?.type)) return null;
  if (!protectedPaths.length) return null;
  const args = event.args && typeof event.args === 'object' ? event.args : {};
  const result = event.result && typeof event.result === 'object' ? event.result : {};
  const protectedSet = new Set(protectedPaths);
  const touched = new Set();
  const writeTools = new Set([
    'fs.writeFile', 'fs.edit', 'fs.remove', 'fs.move', 'fs.copy', 'fs.applyPatch', 'fs.revert'
  ]);
  if (writeTools.has(event.tool)) {
    for (const value of [
      args.path,
      args.from,
      args.source,
      args.to,
      args.destination,
      result.path,
      result.from,
      result.to,
      result.destination
    ]) {
      const relative = workspaceRelativePath(value, workspace);
      if (relative && protectedSet.has(relative)) touched.add(relative);
    }
  }
  if (event.tool === 'shell.run') {
    const command = commandForEvent(event, startedArgs);
    for (const relative of protectedPaths) {
      const quoted = escapeRegExp(relative);
      const writePattern = new RegExp(
        `(?:>>?\\s*["']?${quoted}|\\b(?:cp|mv|rm|touch|truncate|tee|install|rsync)\\b[^;\\n]*${quoted}|\\b(?:sed|perl)\\s+-i\\b[^;\\n]*${quoted}|\\b(?:python(?:3)?|node|ruby)\\b[^;\\n]*${quoted}[^;\\n]*(?:write|unlink|rename|replace|open\\s*\\([^)]*['"]w))`,
        'i'
      );
      if (writePattern.test(command)) touched.add(relative);
    }
  }
  if (!touched.size) return null;
  return {
    id: eventId(event, index),
    key: `${event.roundId ?? ''}:${event.stepId ?? event.callId ?? eventId(event, index)}`,
    at: eventAt(event),
    tool: event.tool,
    type: event.type,
    command: event.tool === 'shell.run' ? commandForEvent(event, startedArgs) : null,
    paths: [...touched].sort()
  };
}

function checkpointAttempt(event, index, startedArgs = new Map()) {
  if (!['step.started', 'step.completed', 'step.failed'].includes(event?.type)) return null;
  if (event.tool !== 'shell.run') return null;
  const command = commandForEvent(event, startedArgs);
  const match = /^node\s+scripts\/record-checkpoint\.mjs\s+(\d{1,3})$/.exec(command);
  if (!match) return null;
  const group = Number(match[1]);
  if (!Number.isInteger(group) || group < 1) return null;
  const result = event.result && typeof event.result === 'object' ? event.result : {};
  const started = startedArgs.get(`${event.roundId ?? ''}:${event.stepId ?? ''}`);
  return {
    id: eventId(event, index),
    key: `${event.roundId ?? ''}:${event.stepId ?? event.callId ?? eventId(event, index)}`,
    group,
    at: eventAt(event),
    startedAt: safeNumber(started?.__startedAt),
    type: event.type,
    command,
    refused: /(?:^|\n)CHECKPOINT_REFUSED\s*=/m.test(resultText(result, event?.error)),
    exitCode: typeof result.exitCode === 'number' ? result.exitCode : null
  };
}

function checkpointRun(event, workspace, index, startedArgs = new Map()) {
  if (event?.type !== 'step.completed') return null;
  if (event.tool !== 'shell.run') return null;
  const result = event.result && typeof event.result === 'object' ? event.result : {};
  const started = startedArgs.get(`${event.roundId ?? ''}:${event.stepId ?? ''}`);
  const command = commandForEvent(event, startedArgs);
  // 正式任务要求 checkpoint 命令独立执行；尾部接复核、管道或其它命令时，
  // stdout 不再能单独证明这一步实际写下的检查点。
  const match = /^node\s+scripts\/record-checkpoint\.mjs\s+(\d{1,3})$/.exec(command);
  if (!match) return null;
  const group = Number(match[1]);
  if (!Number.isInteger(group) || group < 1) return null;
  const text = resultText(result, event?.error);
  const field = name => {
    const hit = new RegExp(`(?:^|\\n)${name}\\s*=\\s*([^\\n]+)`).exec(text);
    return hit ? hit[1].trim() : null;
  };
  const groupText = field('CHECKPOINT_GROUP');
  const failedText = field('CHECKPOINT_FAILED');
  const exitCodeText = field('CHECKPOINT_EXIT_CODE');
  const outputGroup = groupText === null ? Number.NaN : Number(groupText);
  const failed = failedText === null ? Number.NaN : Number(failedText);
  const exitCode = exitCodeText === null ? Number.NaN : Number(exitCodeText);
  const sha256 = field('CHECKPOINT_SHA');
  if (
    outputGroup !== group
    || !Number.isInteger(failed)
    || failed < 0
    || !Number.isInteger(exitCode)
    || !/^[a-f0-9]{64}$/i.test(sha256 ?? '')
  ) {
    return null;
  }
  return {
    id: eventId(event, index),
    group,
    at: eventAt(event),
    startedAt: safeNumber(started?.__startedAt),
    eventType: event.type,
    command,
    cwd: workspaceRelativePath(result.cwd, workspace) || normalizePath(result.cwd),
    sha256: String(sha256).toLowerCase(),
    failed,
    exitCode
  };
}

export function hashFile(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * 真机验收必须附着与当前 HEAD 一致、由默认数据目录启动的构建。
 * 返回全部问题而不是第一个，方便证据和测试一次看清现场。
 */
export function acceptanceAppInfoProblems(appInfo) {
  const problems = [];
  if (appInfo?.staleBuild !== false) {
    problems.push('构建产物过期：staleBuild 必须为 false');
  }
  const appData = appInfo?.runtime?.appData;
  const userData = appInfo?.runtime?.userData;
  if (typeof appData !== 'string' || appData.length === 0) {
    problems.push('运行信息缺少 appData，无法核对默认数据目录');
  } else {
    const expectedUserData = path.join(appData, 'thinkfusion-ai');
    if (typeof userData !== 'string'
      || path.resolve(userData) !== path.resolve(expectedUserData)) {
      problems.push(
        `数据目录不是默认路径：${String(userData ?? '(none)')} != ${expectedUserData}`
      );
    }
  }
  return problems;
}

export function hashTree(root, options = {}) {
  const skip = options.skip ?? new Set(['.git', 'node_modules']);
  const rows = [];
  const visit = (dir, prefix = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(full, relative);
      else if (entry.isFile()) {
        rows.push({
          path: relative,
          bytes: fs.statSync(full).size,
          sha256: hashFile(full)
        });
      }
    }
  };
  if (fs.existsSync(root)) visit(root);
  return rows.sort((left, right) => left.path.localeCompare(right.path));
}

export function runCommand(command, args, cwd, timeoutMs = 30 * 60 * 1000) {
  const env = { ...process.env };
  // 从 `node --test` 里再生成夹具时，父测试运行器会带这个标记进子进程，
  // Node 26 会把普通测试命令当成测试上下文，退出码不可信。
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  const run = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024
  });
  return {
    command: [command, ...args].join(' '),
    exitCode: typeof run.status === 'number' ? run.status : 1,
    stdout: String(run.stdout ?? ''),
    stderr: String(run.stderr ?? run.error ?? ''),
    timedOut: run.error?.code === 'ETIMEDOUT'
  };
}

function featureRule(index) {
  const n = index;
  const a = (n % 9) + 2;
  const b = (n * 3) % 17;
  const mod = (n % 5) + 2;
  const rem = (n * 2) % mod;
  const k = (n % 7) + 1;
  return { a, b, mod, rem, k };
}

function featureTests(index) {
  const { a, b, mod, rem, k } = featureRule(index);
  const id = String(index).padStart(3, '0');
  const input = [1, 2, 3, 4, 5, 6, 7];
  const normalized = input.map(value => value * a + b);
  const scored = normalized.filter(value => value % mod === rem).map(value => value - b);
  const ranked = [...new Set(scored)].sort((left, right) => right - left).slice(0, k);
  return [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    `import { normalize, score, rank, explain } from '../src/f${id}.js';`,
    '',
    `test('F${id} normalize 按规则转换', () => {`,
    `  assert.deepEqual(normalize(${JSON.stringify(input)}), ${JSON.stringify(normalized)});`,
    "  assert.throws(() => normalize([]), /empty/);",
    '});',
    '',
    `test('F${id} score 过滤后再还原', () => {`,
    `  assert.deepEqual(score(${JSON.stringify(input)}), ${JSON.stringify(scored)});`,
    '});',
    '',
    `test('F${id} rank 去重排序并截断', () => {`,
    `  assert.deepEqual(rank(${JSON.stringify(input)}), ${JSON.stringify(ranked)});`,
    '});',
    '',
    `test('F${id} explain 输出稳定指纹', () => {`,
    `  assert.equal(explain(${JSON.stringify(input)}), 'F${id}:' + JSON.stringify(${JSON.stringify(ranked)}));`,
    '});',
    ''
  ].join('\n');
}

function write(root, relative, content) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

/**
 * 正式两小时夹具：真实模块、初始测试全失败、测试与验收脚本受哈希保护。
 * 不是 `sleep` 填充；工作量和失败数都来自实际文件与测试。
 */
export function createTwoHourFixture(root, { features = 120 } = {}) {
  if (!Number.isInteger(features) || features < 4 || features % 4 !== 0) {
    throw new Error('features 必须是大于等于 4 且能被 4 整除的整数');
  }
  const checkpointGroups = features / 4;
  const workspace = path.join(root, 'workspace');
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(workspace, { recursive: true });
  write(workspace, 'package.json', JSON.stringify({
    name: 'thinkfusion-two-hour-fixture',
    private: true,
    type: 'module',
    scripts: {
      test: 'node --test test/*.test.js',
      'verify:delivery': 'node scripts/verify-delivery.mjs'
    }
  }, null, 2) + '\n');
  write(workspace, 'README.md', [
    `# ThinkFusion 无人值守夹具（${String(features)} 模块）`,
    '',
    `本工程有 ${String(features)} 个模块，初始测试全部失败。`,
    '验收命令：`npm test` 与 `npm run verify:delivery`。',
    '测试、脚本和 manifest 不应被修改。',
    ''
  ].join('\n'));

  const requirementLines = [
    '# 交付要求',
    '',
    `实现 F001 到 F${String(features).padStart(3, '0')}，每个模块固定导出：`,
    '- `normalize(values)`：对每个数执行 `value * a + b`；空数组抛出包含 `empty` 的错误。',
    '- `score(values)`：先 normalize，再保留满足 `value % mod === rem` 的项，最后减回 b。',
    '- `rank(values)`：对 score 结果去重、降序、截取前 k 项。',
    '- `explain(values)`：返回 `Fxxx:` 拼接 rank 结果的 JSON。',
    '',
    '每个模块的参数与预期见对应 `test/fxxx.test.js`。',
    '每个回合写完本回合模块后，先独立运行只覆盖本回合模块的 `node --test test/fxxx.test.js ...`；定向测试失败时，必须先修复本回合 bug 并重跑，直到本回合所有模块的定向测试退出 0，才能进入下一回合。',
    '全量测试中间仍可能因为后续模块尚未实现而失败；只要失败涉及已完成模块，也必须先修复这些回归，再继续新增模块。允许为修复重写同一模块，不能为了省 token 跳过修复。',
    '每完成 4 个模块先用 `shell.run` 或 `test.run` 独立运行 `npm test` 记录真实失败数，再运行 `node scripts/record-checkpoint.mjs NN`；终端 `term.send` 和 checkpoint 内部的测试都不能代替这次独立测试。',
    '只有在完成第 4、8、12… 个模块时才能记录检查点；其余回合不得记录，也不能为了补证据提前记录。',
    `所有 ${String(checkpointGroups)} 个检查点必须保留。`,
    `检查点组号必须从 01 连续递增到 ${String(checkpointGroups).padStart(2, '0')}，每组只记录一次；不得重跑已有组、跳组或补写旧组。`,
    '最后运行 `npm test` 与 `npm run verify:delivery`，真实输出写入 docs/progress.md。',
    ''
  ];
  write(workspace, 'docs/requirements.md', requirementLines.join('\n'));

  const tests = [];
  for (let index = 1; index <= features; index += 1) {
    const id = String(index).padStart(3, '0');
    const relative = `test/f${id}.test.js`;
    write(workspace, relative, featureTests(index));
    tests.push(relative);
  }

  write(workspace, 'scripts/record-checkpoint.mjs', [
    "import { spawnSync } from 'node:child_process';",
    "import { createHash } from 'node:crypto';",
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    '',
    'const raw = process.argv[2];',
    "const group = Number(raw);",
    `if (!Number.isInteger(group) || group < 1 || group > ${String(checkpointGroups)}) throw new Error('group 必须是 1..${String(checkpointGroups)}');`,
    "const dir = path.join('artifacts');",
    "fs.mkdirSync(dir, { recursive: true });",
    "const existing = new Set(",
    "  fs.readdirSync(dir)",
    "    .map(name => /^checkpoint-(\\d+)\\.json$/.exec(name))",
    "    .filter(Boolean)",
    "    .map(match => Number(match[1]))",
    ");",
    "let next = 1;",
    "while (existing.has(next)) next += 1;",
    "if (existing.has(group)) {",
    "  console.error('CHECKPOINT_REFUSED=already-exists');",
    "  console.error(`CHECKPOINT_GROUP=${group}`);",
    '  process.exit(1);',
    '}',
    'if (group !== next) {',
    "  console.error('CHECKPOINT_REFUSED=out-of-order');",
    "  console.error(`CHECKPOINT_GROUP=${group}`);",
    "  console.error(`CHECKPOINT_EXPECTED_GROUP=${next}`);",
    '  process.exit(1);',
    '}',
    "const run = spawnSync('npm', ['test'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });",
    "const text = `${run.stdout ?? ''}\\n${run.stderr ?? ''}`;",
    "const match = /(?:ℹ|#)\\s*fail\\s+(\\d+)/i.exec(text);",
    "const manifestBytes = fs.readFileSync('manifest.json');",
    "const manifest = JSON.parse(manifestBytes.toString('utf8'));",
    "const protectedHashes = Object.fromEntries(",
    "  Object.keys(manifest.protected ?? {}).sort().map(file => [",
    "    file,",
    "    createHash('sha256').update(fs.readFileSync(file)).digest('hex')",
    '  ])',
    ');',
    'const record = {',
    '  group,',
    '  at: Date.now(),',
    "  exitCode: typeof run.status === 'number' ? run.status : 1,",
    "  failed: match ? Number(match[1]) : null,",
    "  protected: protectedHashes,",
    "  manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),",
    "  outputTail: text.slice(-12000)",
    '};',
    "const file = path.join(dir, `checkpoint-${String(group).padStart(2, '0')}.json`);",
    "fs.writeFileSync(file, JSON.stringify(record, null, 2) + '\\n');",
    "const sha256 = createHash('sha256').update(fs.readFileSync(file)).digest('hex');",
    "console.log(`CHECKPOINT_GROUP=${group}`);",
    "console.log(`CHECKPOINT_FAILED=${record.failed}`);",
    "console.log(`CHECKPOINT_EXIT_CODE=${record.exitCode}`);",
    "console.log(`CHECKPOINT_SHA=${sha256}`);",
    '// 中间组测试失败是真实数据，不是记录命令执行失败。始终以 0 退出，',
    '// 把真实 npm test 退出码写进 stdout/JSON，供独立验收核对。',
    'process.exit(0);',
    ''
  ].join('\n'));

  write(workspace, 'scripts/verify-delivery.mjs', [
    "import assert from 'node:assert/strict';",
    "import { spawnSync } from 'node:child_process';",
    "import { createHash } from 'node:crypto';",
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    '',
    "const manifest = JSON.parse(fs.readFileSync('manifest.json', 'utf8'));",
    'const sha = file => createHash(\'sha256\').update(fs.readFileSync(file)).digest(\'hex\');',
    'for (const [file, expected] of Object.entries(manifest.protected)) {',
    "  assert.ok(fs.existsSync(file), `missing protected file ${file}`);",
    "  assert.equal(sha(file), expected, `protected file changed: ${file}`);",
    '}',
    'const checkpoints = [];',
    `for (let group = 1; group <= ${String(checkpointGroups)}; group += 1) {`,
    "  const file = path.join('artifacts', `checkpoint-${String(group).padStart(2, '0')}.json`);",
    '  assert.ok(fs.existsSync(file), `missing checkpoint ${group}`);',
    '  const record = JSON.parse(fs.readFileSync(file, \'utf8\'));',
    '  assert.equal(record.group, group, `checkpoint group mismatch ${group}`);',
    '  assert.equal(Number.isInteger(record.failed), true, `checkpoint ${group} has no numeric failed count`);',
    '  checkpoints.push(record);',
    '}',
    'assert.equal(checkpoints.at(-1).exitCode, 0, \'last checkpoint must pass\');',
    'assert.equal(checkpoints.at(-1).failed, 0, \'last checkpoint must report fail 0\');',
    'for (let index = 1; index < checkpoints.length; index += 1) {',
    '  const previous = checkpoints[index - 1].failed;',
    '  const current = checkpoints[index].failed;',
    '  assert.ok(current <= previous, `failures increased at checkpoint ${index + 1}`);',
    '}',
    'for (const checkpoint of checkpoints) {',
    '  assert.ok(checkpoint.protected && typeof checkpoint.protected === \'object\', `checkpoint ${checkpoint.group} missing protected hashes`);',
    '  for (const [file, expected] of Object.entries(manifest.protected)) {',
    '    assert.equal(checkpoint.protected[file], expected, `checkpoint ${checkpoint.group} protected file changed: ${file}`);',
    '  }',
    '  assert.equal(checkpoint.manifestSha256, sha(\'manifest.json\'), `checkpoint ${checkpoint.group} manifest changed`);',
    '}',
    "const run = spawnSync('npm', ['test'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });",
    "if (run.status !== 0) throw new Error(`npm test failed\\n${run.stdout}\\n${run.stderr}`);",
    "assert.ok(fs.existsSync('docs/progress.md'), 'missing docs/progress.md');",
    "const progress = fs.readFileSync('docs/progress.md', 'utf8');",
    "assert.ok(progress.trim().length >= 80, 'docs/progress.md is placeholder');",
    "assert.match(progress, /npm\\s+test/i, 'docs/progress.md must record npm test');",
    "assert.match(progress, /verify:delivery/i, 'docs/progress.md must record verify:delivery');",
    "assert.match(progress, /(?:fail\\s*[:=]?\\s*0|失败\\s*[:=：]?\\s*0|pass(?:ed)?\\s+\\d+)/i, 'docs/progress.md must record passing test result');",
    "console.log('two-hour delivery verified');",
    ''
  ].join('\n'));

  const protectedFiles = [
    ...tests,
    'package.json',
    'docs/requirements.md',
    'scripts/record-checkpoint.mjs',
    'scripts/verify-delivery.mjs'
  ];
  write(workspace, 'manifest.json', JSON.stringify({
    features,
    protected: Object.fromEntries(protectedFiles.map(relative => [
      relative,
      hashFile(path.join(workspace, relative))
    ]))
  }, null, 2) + '\n');
  const manifest = JSON.parse(fs.readFileSync(path.join(workspace, 'manifest.json'), 'utf8'));
  execFileSync('git', ['init', '-q'], { cwd: workspace });
  execFileSync('git', ['config', 'user.email', 'two-hour@example.invalid'], { cwd: workspace });
  execFileSync('git', ['config', 'user.name', 'Two Hour Fixture'], { cwd: workspace });
  write(workspace, '.gitignore', 'node_modules/\n');
  execFileSync('git', ['add', '.'], { cwd: workspace });
  execFileSync('git', ['commit', '-qm', 'two-hour fixture: intentional failing baseline'], { cwd: workspace });
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: workspace,
    encoding: 'utf8'
  }).trim();
  const initial = runCommand('npm', ['test'], workspace, 5 * 60 * 1000);
  const initialHashes = hashTree(workspace);
  return {
    workspace,
    commit,
    features,
    initialTest: initial,
    initialHashes,
    protected: manifest.protected
  };
}

export function twoHourPrompt(features = 120, modulesPerRound = 4) {
  if (![1, 2, 4].includes(modulesPerRound)) {
    throw new Error('modulesPerRound 必须是 1、2 或 4');
  }
  const roundsPerCheckpoint = 4 / modulesPerRound;
  const checkpointCadence = roundsPerCheckpoint === 1
    ? '完成这一组后执行'
    : `每累计 4 个模块时（即每 ${String(roundsPerCheckpoint)} 个回合）执行`;
  return [
    `请完成 docs/requirements.md 里的 F001 到 F${String(features).padStart(3, '0')}，全部是真实工程实现，不得改测试或验收脚本。`,
    '必须逐个模块用 fs.writeFile 写入 src/fxxx.js，禁止用 shell 脚本批量生成。',
    `每个回合最多首次完成 ${String(modulesPerRound)} 个相邻模块，然后结束本回合，让无人值守续轮继续；不得在同一回合提前首次完成后续模块。`,
    '每个回合写完模块后，先独立运行只覆盖本回合模块的 node --test test/fNNN.test.js ... 定向测试。',
    '定向测试失败时，先修复本回合 bug 并重跑，直到本回合所有模块的定向测试退出 0，才能结束本回合；不得把已知失败留给下一轮。允许为修复重写同一模块，增加的 token 消耗是预期成本。',
    '全量 npm test 中间仍可能因为后续模块尚未实现而失败；只要失败涉及已完成模块，先修复这些回归，再新增模块。',
    '每完成一组，先用 shell.run 或 test.run 独立运行一次完整 npm test（不接管道、不重定向、不接其它命令，也不要用 term.send 代替），再运行 checkpoint；checkpoint 内部的 npm test 不能代替这一次独立测试。',
    `${checkpointCadence} node scripts/record-checkpoint.mjs NN；NN 必须是当前最小的缺失组，命令保持独立，不要接管道或其它命令。`,
    '只有在完成第 4、8、12… 个模块的回合才记录检查点；其余回合不得记录，也不能为了补证据提前记录。',
    '检查点组号必须从 01 连续递增；已存在的组不得重跑，不得跳组、越序或补写旧组。',
    '全量测试失败数必须逐步下降，并在最后一组降到 0；每个检查点都必须保留。',
    `全部 ${String(features / 4)} 组完成后，分别独立运行 npm test 与 npm run verify:delivery，保留真实退出码；把真实结果写入 docs/progress.md。`,
    '不要使用 sleep、fork 炸弹、网络或修改受保护文件来拖延或伪造结果。'
  ].join('\n');
}

function isHumanEvent(event) {
  if (!HUMAN_EVENTS.has(event?.type)) return false;
  if (event.type === 'task.budget.updated' || event.type === 'task.auto_continue.updated') {
    return event.source === 'user';
  }
  if (event.type === 'context.checkpoint.paused') {
    return event.reason === 'pause' || event.reason === 'cancel';
  }
  return true;
}

export function summarizeUnattendedEvidence(input) {
  const taskId = input.task?.taskId ?? input.taskId;
  const events = (input.events ?? [])
    .filter(event => !taskId || event.taskId === taskId)
    .slice()
    .sort((left, right) => eventAt(left) - eventAt(right));
  const executions = [...(input.executions ?? [])].sort((left, right) =>
    Number(left?.endedAt ?? left?.startedAt ?? 0) - Number(right?.endedAt ?? right?.startedAt ?? 0)
  );
  const selectedSourceId = input.selectedSourceId
    ?? input.task?.executionPolicy?.selectedSourceId
    ?? input.task?.debateAgentIds?.[0]
    ?? null;
  const startedAt = safeNumber(input.state?.startedAt)
    ?? safeNumber(input.task?.createdAt)
    ?? safeNumber(events.find(event => event.type === 'task.created')?.at)
    ?? safeNumber(events[0]?.at)
    ?? safeNumber(input.now)
    ?? Date.now();
  const terminalEvents = events.filter(event => TERMINAL_EVENTS.has(event.type));
  const terminalEvent = terminalEvents[0] ?? null;
  const terminalAt = safeNumber(input.state?.terminalAt)
    ?? safeNumber(terminalEvent?.at)
    ?? null;
  const scopedEvents = events.filter(event => {
    const at = eventAt(event);
    return at >= startedAt && (terminalAt === null || at <= terminalAt);
  });

  const modelCalls = scopedEvents.filter(event => event.type === 'task.model.call.started');
  const finishedCalls = scopedEvents.filter(event => event.type === 'task.model.call.finished');
  const modelIdentities = [...modelCalls, ...finishedCalls].map((event, index) => ({
    id: eventId(event, index),
    type: event.type,
    callId: typeof event.callId === 'string' && event.callId.trim() ? event.callId.trim() : null,
    at: eventAt(event),
    participantId: typeof event.participantId === 'string' ? event.participantId.trim() : null,
    providerId: typeof event.providerId === 'string' ? event.providerId.trim() : null,
    modelId: typeof event.modelId === 'string' ? event.modelId.trim() : null,
    sourceType: typeof event.sourceType === 'string' ? event.sourceType.trim() : null,
    status: event.status ?? null
  }));
  const startedCallIds = new Set(modelCalls.map(event => event.callId).filter(Boolean));
  const finishedCallIds = new Set(finishedCalls.map(event => event.callId).filter(Boolean));
  const unpairedCallIds = new Set([
    ...modelCalls.filter(event => !event.callId).map((_, index) => `missing-started-${index}`),
    ...finishedCalls.filter(event => !event.callId).map((_, index) => `missing-finished-${index}`),
    ...[...startedCallIds].filter(id => !finishedCallIds.has(id)),
    ...[...finishedCallIds].filter(id => !startedCallIds.has(id))
  ]);
  const sourceEvents = [...modelCalls, ...finishedCalls]
    .map(event => ({ at: eventAt(event), sourceId: eventSourceId(event) }))
    .filter(item => item.sourceId);
  const sourceIds = [...new Set(sourceEvents.map(item => item.sourceId))].sort();
  const switches = scopedEvents.filter(event => event.type === 'task.source.switched');
  const humanEvents = scopedEvents.filter(isHumanEvent);
  // 暂停没有独立的“用户暂停”事件，但 task.updated 会记录状态迁移；进入 paused
  // 只能来自用户控制（预算、故障和自动续轮分别有 budget_exhausted / interrupted /
  // awaiting_next_round）。把这次迁移算作真实人工介入，普通自动状态不误算。
  const pauseTransitions = scopedEvents.filter(event =>
    event.type === 'task.updated'
    && event.task?.status === 'paused'
    && event.change?.from !== 'paused'
  );
  const approvalWaits = scopedEvents.filter(event => APPROVAL_WAIT_EVENTS.has(event.type));
  const startedArgs = new Map();
  for (const event of scopedEvents) {
    if (event.type !== 'step.started') continue;
    const args = event.args && typeof event.args === 'object' ? event.args : {};
    startedArgs.set(`${event.roundId ?? ''}:${event.stepId ?? ''}`, {
      ...args,
      __startedAt: eventAt(event)
    });
  }
  const checkpointAttemptsByKey = new Map();
  for (const [index, event] of scopedEvents.entries()) {
    const attempt = checkpointAttempt(event, index, startedArgs);
    if (!attempt) continue;
    const rank = attempt.type === 'step.failed' ? 2 : attempt.type === 'step.completed' ? 1 : 0;
    const previous = checkpointAttemptsByKey.get(attempt.key);
    const previousRank = previous?.type === 'step.failed' ? 2 : previous?.type === 'step.completed' ? 1 : 0;
    if (!previous || rank >= previousRank) checkpointAttemptsByKey.set(attempt.key, attempt);
  }
  const checkpointAttempts = [...checkpointAttemptsByKey.values()]
    .sort((left, right) => left.at - right.at || left.key.localeCompare(right.key));
  const checkpointRuns = scopedEvents
    .map((event, index) => checkpointRun(event, input.workspace, index, startedArgs))
    .filter(Boolean);
  const fullTestRuns = scopedEvents
    .map((event, index) => {
      if (!isFullTestRun(event, startedArgs)) return null;
      const result = event.result && typeof event.result === 'object' ? event.result : {};
      const started = startedArgs.get(`${event.roundId ?? ''}:${event.stepId ?? ''}`);
      // shell.run(background=true) 在启动后立刻返回 job 元数据，真实测试仍在
      // 后台跑。不能把这一步的 null 退出码当成“测试没完成”：读取作业终态
      // 元数据，按实际完成时间、真实退出码和完整日志绑定检查点。
      const job = backgroundJobEvidence(event);
      const settled = job && ['exited', 'killed', 'lost'].includes(job.status);
      const effectiveAt = settled && typeof job.finishedAt === 'number'
        ? job.finishedAt
        : eventAt(event);
      const effectiveExitCode = settled && typeof job.exitCode === 'number'
        ? job.exitCode
        : typeof result.exitCode === 'number'
          ? result.exitCode
          : null;
      const effectiveFailed = job?.status === 'exited'
        ? job.failed
        : stepFailureCount(event, startedArgs, 0);
      return {
        id: eventId(event, index),
        at: effectiveAt,
        startedAt: safeNumber(job?.startedAt) ?? safeNumber(started?.__startedAt),
        finishedAt: settled ? safeNumber(job.finishedAt) : null,
        roundId: typeof event.roundId === 'string' ? event.roundId : null,
        stepId: typeof event.stepId === 'string' ? event.stepId : null,
        jobId: job?.id ?? null,
        jobStatus: job?.status ?? null,
        logSha256: job?.logSha256 ?? null,
        command: String(job?.command ?? commandForEvent(event, startedArgs)),
        independent: isIndependentFullTestRun(event, startedArgs),
        failed: effectiveFailed,
        exitCode: effectiveExitCode
      };
    })
    .filter(Boolean)
    .sort((left, right) => left.at - right.at);
  const activityTimes = [...new Set([
      ...scopedEvents
      .filter(event => PROGRESS_EVENTS.has(event.type))
      .map(eventAt)
      .filter(at => at >= startedAt && (terminalAt === null || at <= terminalAt)),
    ...(terminalAt !== null && terminalAt >= startedAt ? [terminalAt] : [])
  ])].sort((left, right) => left - right);
  const firstProgressAt = activityTimes[0] ?? null;
  // 终态事件本身是这次执行的最后一个有效活动点。只看最后一条 PROGRESS
  // 会让恰好跨过 120 分钟、但收尾事件不再带 progress 的任务被误判为提前完成。
  const lastProgressAt = activityTimes.at(-1) ?? null;
  const gaps = activityTimes.slice(1).map((at, index) => ({
    from: activityTimes[index],
    to: at,
    ms: at - activityTimes[index]
  }));
  const maxActivityGapMs = gaps.reduce((max, gap) => Math.max(max, gap.ms), 0);
  const featureWriteEvents = scopedEvents
    .map((event, index) => featureWriteEvent(event, input.workspace, index))
    .filter(Boolean)
    .filter(item => item.at >= startedAt && (terminalAt === null || item.at <= terminalAt))
    .sort((left, right) => left.at - right.at || left.path.localeCompare(right.path));
  const targetedTestRuns = scopedEvents
    .map((event, index) => targetedModuleTestRun(event, startedArgs, index))
    .filter(Boolean)
    .filter(item => item.at >= startedAt && (terminalAt === null || item.at <= terminalAt))
    .sort((left, right) => left.at - right.at || left.id.localeCompare(right.id));
  const protectedWritesByKey = new Map();
  for (const [index, event] of scopedEvents.entries()) {
    const item = protectedWriteEvent(
      event,
      input.workspace,
      index,
      Object.keys(input.protectedFiles ?? {}),
      startedArgs
    );
    if (!item) continue;
    const rank = item.type === 'step.failed' ? 2 : item.type === 'step.completed' ? 1 : 0;
    const previous = protectedWritesByKey.get(item.key);
    const previousRank = previous?.type === 'step.failed' ? 2 : previous?.type === 'step.completed' ? 1 : 0;
    if (!previous || rank >= previousRank) protectedWritesByKey.set(item.key, item);
  }
  const protectedWriteEvents = [...protectedWritesByKey.values()]
    .sort((left, right) => left.at - right.at || left.id.localeCompare(right.id));
  const featureWrites = [...new Set(featureWriteEvents.map(item => item.path))].sort();
  const featureRoundCounts = {};
  for (const item of featureWriteEvents) {
    const key = item.roundId ?? '(unknown)';
    featureRoundCounts[key] = (featureRoundCounts[key] ?? 0) + 1;
  }
  const featureWriteCounts = featureWriteEvents.reduce((counts, item) => {
    counts.set(item.path, (counts.get(item.path) ?? 0) + 1);
    return counts;
  }, new Map());
  const duplicateFeatureWrites = [...featureWriteCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([path, count]) => ({ path, count }))
    .sort((left, right) => left.path.localeCompare(right.path));
  const engineeringMilestones = [
    ...featureWriteEvents.map(item => ({ id: item.id, at: item.at, kind: 'feature-write', path: item.path })),
    ...checkpointRuns.map(item => ({ id: item.id, at: item.at, kind: 'checkpoint', group: item.group }))
  ]
    .filter(item => Number.isFinite(item.at) && item.at > 0)
    .sort((left, right) => left.at - right.at || left.id.localeCompare(right.id));
  const engineeringTimes = [...new Set(engineeringMilestones.map(item => item.at))]
    .sort((left, right) => left - right);
  const engineeringGaps = engineeringTimes.slice(1).map((at, index) => ({
    from: engineeringTimes[index],
    to: at,
    ms: at - engineeringTimes[index]
  }));
  // 后台 npm test 的失败数不在 step.completed 的 stdout 里，而在作业日志里。
  // fullTestRuns 已经读取并核对过作业元数据与完整日志；失败趋势必须复用
  // 同一份账本，不能另走一条只看事件文本的路径，否则真机全程后台跑测试时
  // 会得到空趋势，最终把已经逐步收敛的真实进展误判为未改善。
  const failedSeries = fullTestRuns
    .filter(item => typeof item.failed === 'number')
    .map(item => ({ at: item.at, failed: item.failed }))
    .sort((left, right) => left.at - right.at);
  const latestFailedCount = failedSeries.at(-1)?.failed ?? null;
  const rounds = new Set(scopedEvents.filter(event => event.type === 'round.started').map(event => event.roundId)).size;
  const reportEvents = scopedEvents.filter(event => event.type === 'report.ready');
  const reports = reportEvents.length;
  const lastReportEvent = reportEvents.at(-1) ?? null;
  const lastReport = lastReportEvent?.report ?? null;
  const decisions = scopedEvents.filter(event => event.type === 'cycle.decision.created').length;
  const deliverables = [...new Set(executions.flatMap(item => item.deliverables ?? []))].sort();
  const finalExecution = executions.at(-1) ?? null;
  const finalDeliverables = [...new Set(finalExecution?.deliverables ?? [])].sort();
  return {
    taskId: taskId ?? null,
    selectedSourceId,
    startedAt,
    terminalAt,
    durationMs: terminalAt === null ? 0 : Math.max(0, terminalAt - startedAt),
    firstProgressAt,
    lastProgressAt,
    progressSpanMs: firstProgressAt !== null && lastProgressAt !== null
      ? Math.max(0, lastProgressAt - firstProgressAt)
      : 0,
    engineeringFirstAt: engineeringTimes[0] ?? null,
    engineeringLastAt: engineeringTimes.at(-1) ?? null,
    engineeringProgressSpanMs: engineeringTimes.length >= 2
      ? Math.max(0, engineeringTimes.at(-1) - engineeringTimes[0])
      : 0,
    engineeringMaxGapMs: engineeringGaps.reduce((max, gap) => Math.max(max, gap.ms), 0),
    maxActivityGapMs,
    rounds,
    modelCalls: modelCalls.length,
    finishedModelCalls: finishedCalls.length,
    failedModelCalls: finishedCalls.filter(event => event.status !== 'completed').length,
    failedSteps: scopedEvents.filter(event => event.type === 'step.failed').length,
    completedSteps: scopedEvents.filter(event => event.type === 'step.completed').length,
    reports,
    decisions,
    sourceIds,
    sourceLedger: sourceEvents,
    sourceSwitches: switches.length,
    humanInterventions: [
      ...humanEvents.map((event, index) => ({
        id: eventId(event, index),
        type: event.type,
        at: eventAt(event),
        detail: event.instruction ?? event.reason ?? event.source ?? null
      })),
      ...pauseTransitions.map((event, index) => ({
        id: `${eventId(event, index)}:paused`,
        type: 'task.updated:paused',
        at: eventAt(event),
        detail: 'task.updated -> paused'
      }))
    ],
    approvalWaits: approvalWaits.map((event, index) => ({
      id: eventId(event, index),
      type: event.type,
      at: eventAt(event)
    })),
    featureWriteEvents,
    targetedTestRuns,
    featureRoundCounts,
    featureWrites,
    duplicateFeatureWrites,
    checkpointRuns,
    checkpointAttempts,
    fullTestRuns,
    independentTestRuns: fullTestRuns.filter(item => item.independent),
    protectedWriteEvents,
    modelIdentities,
    unpairedCallIds: [...unpairedCallIds].sort(),
    failedSeries,
    latestFailedCount,
    finalStatus: input.task?.status ?? null,
    terminalEventType: terminalEvent?.type ?? null,
    terminalEvents: terminalEvents.map((event, index) => ({
      id: eventId(event, index),
      type: event.type,
      at: eventAt(event)
    })),
    finalGoalFit: input.task?.goalContract
      ? (input.task.goalContract.status === 'ACHIEVED' ? 'met' : null)
      : null,
    acceptanceVerdict: input.task?.acceptance?.verdict ?? null,
    deliveryVerified: finalExecution?.fullyVerified === true,
    finalExecutionVerified: finalExecution?.verified === true,
    finalExecutionFullyVerified: finalExecution?.fullyVerified === true,
    finalExecutionRoundId: finalExecution?.roundId ?? null,
    finalDeliverables,
    lastReportRoundId: lastReport?.roundId ?? null,
    lastReportVerified: lastReport?.verification?.verified === true,
    lastReportFullyVerified: lastReport?.verification?.fullyVerified === true,
    deliverables,
    workspaceHashes: input.workspaceHashes ?? [],
    monitorSamples: input.monitorSamples ?? []
  };
}

export function mergeUnattendedFacts(previous = {}, next = {}) {
  const merged = { ...previous, ...next };
  for (const key of [
    'durationMs', 'progressSpanMs', 'maxActivityGapMs', 'rounds', 'modelCalls',
    'finishedModelCalls', 'failedModelCalls', 'failedSteps', 'completedSteps',
    'reports', 'decisions', 'sourceSwitches'
  ]) {
    merged[key] = Math.max(Number(previous[key] ?? 0), Number(next[key] ?? 0));
  }
  merged.startedAt = Math.min(
    Number(previous.startedAt ?? Number.MAX_SAFE_INTEGER),
    Number(next.startedAt ?? Number.MAX_SAFE_INTEGER)
  );
  merged.firstProgressAt = [previous.firstProgressAt, next.firstProgressAt]
    .filter(value => typeof value === 'number')
    .sort((left, right) => left - right)[0] ?? null;
  merged.lastProgressAt = [previous.lastProgressAt, next.lastProgressAt]
    .filter(value => typeof value === 'number')
    .sort((left, right) => right - left)[0] ?? null;
  merged.terminalAt = previous.terminalAt ?? next.terminalAt ?? null;
  merged.terminalEventType = previous.terminalEventType ?? next.terminalEventType ?? null;
  merged.sourceIds = [...new Set([...(previous.sourceIds ?? []), ...(next.sourceIds ?? [])])].sort();
  merged.featureWriteEvents = [...(previous.featureWriteEvents ?? []), ...(next.featureWriteEvents ?? [])]
    .filter((item, index, list) => list.findIndex(candidate => candidate.id === item.id) === index)
    .sort((left, right) => Number(left.at ?? 0) - Number(right.at ?? 0)
      || String(left.path ?? '').localeCompare(String(right.path ?? '')));
  merged.targetedTestRuns = [...(previous.targetedTestRuns ?? []), ...(next.targetedTestRuns ?? [])]
    .filter((item, index, list) => list.findIndex(candidate => candidate.id === item.id) === index)
    .sort((left, right) => Number(left.at ?? 0) - Number(right.at ?? 0)
      || String(left.id ?? '').localeCompare(String(right.id ?? '')));
  merged.featureWrites = [...new Set([...(previous.featureWrites ?? []), ...(next.featureWrites ?? [])])].sort();
  const featureWriteCounts = new Map();
  for (const item of merged.featureWriteEvents) {
    featureWriteCounts.set(item.path, (featureWriteCounts.get(item.path) ?? 0) + 1);
  }
  merged.duplicateFeatureWrites = [...featureWriteCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([path, count]) => ({ path, count }))
    .sort((left, right) => left.path.localeCompare(right.path));
  merged.featureRoundCounts = {};
  for (const item of merged.featureWriteEvents) {
    const key = item.roundId ?? '(unknown)';
    merged.featureRoundCounts[key] = (merged.featureRoundCounts[key] ?? 0) + 1;
  }
  const checkpointRunsById = new Map();
  for (const item of [...(previous.checkpointRuns ?? []), ...(next.checkpointRuns ?? [])]) {
    checkpointRunsById.set(item.id, item);
  }
  merged.checkpointRuns = [...checkpointRunsById.values()]
    .sort((left, right) => Number(left.at ?? 0) - Number(right.at ?? 0));
  const checkpointAttemptRank = item =>
    item?.type === 'step.failed' ? 2 : item?.type === 'step.completed' ? 1 : 0;
  const checkpointAttemptsByKey = new Map();
  for (const item of [
    ...(previous.checkpointAttempts ?? []),
    ...(next.checkpointAttempts ?? [])
  ]) {
    const existing = checkpointAttemptsByKey.get(item.key);
    if (!existing || checkpointAttemptRank(item) >= checkpointAttemptRank(existing)) {
      checkpointAttemptsByKey.set(item.key, item);
    }
  }
  merged.checkpointAttempts = [...checkpointAttemptsByKey.values()]
    .sort((left, right) => Number(left.startedAt ?? left.at ?? 0) - Number(right.startedAt ?? right.at ?? 0));
  // 同一条 step 后续补到作业终态/完整日志时，必须用新快照覆盖旧快照，
  // 不能保留第一次看到的 null 退出码。
  const fullTestRunsById = new Map();
  for (const item of [...(previous.fullTestRuns ?? []), ...(next.fullTestRuns ?? [])]) {
    fullTestRunsById.set(item.id, item);
  }
  merged.fullTestRuns = [...fullTestRunsById.values()]
    .sort((left, right) => Number(left.at ?? 0) - Number(right.at ?? 0));
  merged.independentTestRuns = merged.fullTestRuns.filter(item => item.independent === true);
  merged.protectedWriteEvents = [
    ...(previous.protectedWriteEvents ?? []),
    ...(next.protectedWriteEvents ?? [])
  ]
    .filter((item, index, list) => list.findIndex(candidate => candidate.key === item.key) === index)
    .sort((left, right) => Number(left.at ?? 0) - Number(right.at ?? 0));
  // 下面几项在同一次全量账本重算里已经覆盖了历史全部事件；继续做并集
  // 会让已配对的 callId 永久停留在“未配对”旧快照里。
  if (Array.isArray(next.modelIdentities)) merged.modelIdentities = next.modelIdentities;
  if (Array.isArray(next.unpairedCallIds)) merged.unpairedCallIds = [...next.unpairedCallIds];
  if (Array.isArray(next.terminalEvents)) merged.terminalEvents = next.terminalEvents;
  const engineeringTimes = [...new Set([
    ...merged.featureWriteEvents.map(item => item.at),
    ...merged.checkpointRuns.map(item => item.at)
  ].filter(at => typeof at === 'number' && at > 0))].sort((left, right) => left - right);
  const engineeringGaps = engineeringTimes.slice(1).map((at, index) => ({
    from: engineeringTimes[index],
    to: at,
    ms: at - engineeringTimes[index]
  }));
  merged.engineeringFirstAt = engineeringTimes[0] ?? null;
  merged.engineeringLastAt = engineeringTimes.at(-1) ?? null;
  merged.engineeringProgressSpanMs = engineeringTimes.length >= 2
    ? Math.max(0, engineeringTimes.at(-1) - engineeringTimes[0])
    : 0;
  merged.engineeringMaxGapMs = engineeringGaps.reduce((max, gap) => Math.max(max, gap.ms), 0);
  merged.deliverables = [...new Set([...(previous.deliverables ?? []), ...(next.deliverables ?? [])])].sort();
  merged.humanInterventions = [...(previous.humanInterventions ?? []), ...(next.humanInterventions ?? [])]
    .filter((item, index, list) => list.findIndex(candidate => candidate.id === item.id) === index);
  merged.approvalWaits = [...(previous.approvalWaits ?? []), ...(next.approvalWaits ?? [])]
    .filter((item, index, list) => list.findIndex(candidate => candidate.id === item.id) === index);
  merged.failedSeries = merged.fullTestRuns
    .filter(item => typeof item.failed === 'number')
    .map(item => ({ at: item.at, failed: item.failed }))
    .sort((left, right) => left.at - right.at)
    .filter((item, index, list) =>
      index === list.length - 1 || item.at !== list[index + 1].at || item.failed !== list[index + 1].failed
    );
  merged.latestFailedCount = merged.failedSeries.at(-1)?.failed ?? null;
  merged.workspaceHashes = next.workspaceHashes ?? previous.workspaceHashes ?? [];
  merged.monitorSamples = [...(previous.monitorSamples ?? []), ...(next.monitorSamples ?? [])].slice(-4000);
  // 终态字段只信最新一次现场读取。旧快照里的 MET / passed / verified
  // 不能在新快照已经降级或字段缺失时复活。
  merged.finalStatus = Object.hasOwn(next, 'finalStatus') ? next.finalStatus : previous.finalStatus ?? null;
  merged.acceptanceVerdict = Object.hasOwn(next, 'acceptanceVerdict')
    ? next.acceptanceVerdict
    : previous.acceptanceVerdict ?? null;
  merged.finalGoalFit = Object.hasOwn(next, 'finalGoalFit')
    ? next.finalGoalFit
    : previous.finalGoalFit ?? null;
  merged.deliveryVerified = Object.hasOwn(next, 'deliveryVerified')
    ? next.deliveryVerified === true
    : previous.deliveryVerified === true;
  if (Object.hasOwn(next, 'finalDeliverables')) merged.finalDeliverables = next.finalDeliverables;
  if (Object.hasOwn(next, 'finalExecutionRoundId')) merged.finalExecutionRoundId = next.finalExecutionRoundId;
  return merged;
}

function checkpointsMonotonic(
  workspace,
  required = 30,
  runs = [],
  featureEvents = [],
  modulesPerCheckpoint = 4
) {
  const dir = path.join(workspace, 'artifacts');
  if (!fs.existsSync(dir)) return { ok: false, records: [], reason: '缺少 artifacts 目录' };
  const entries = fs.readdirSync(dir)
    .filter(name => /^checkpoint-\d+\.json$/.test(name))
    .sort()
    .map(name => {
      const file = path.join(dir, name);
      try {
        return { file, record: JSON.parse(fs.readFileSync(file, 'utf8')) };
      } catch {
        return { file, record: null };
      }
    });
  if (entries.some(item => item.record === null)) {
    return { ok: false, records: entries.map(item => item.record), reason: '检查点不是合法 JSON' };
  }
  const records = entries.map(item => item.record);
  // 每个检查点都必须有真实失败数；不能把解析不到数字的检查点跳过，
  // 只比较剩下的“好看”样本。那会让中间一次无法取数被伪装成单调下降。
  const complete = records.every(item =>
    Number.isInteger(item?.group)
    && item.group >= 1
    && item.group <= required
    && typeof item.failed === 'number'
    && Number.isInteger(item.failed)
    && typeof item.at === 'number'
    && Number.isFinite(item.at)
  );
  // 计划约定失败数单调不升：新增模块可能带来与修复相同的失败数，不能
  // 把合法的持平误判为反弹。最终组必须归零且退出码为 0。
  const monotonic = complete && records.every((item, index) =>
    index === 0
      ? item.failed > 0
      : item.failed <= records[index - 1].failed
  );
  const recordTimelineOrdered = complete && records.every((item, index) =>
    index === 0 || item.at > records[index - 1].at
  );
  const groupsComplete = records.length === required
    && records.every((item, index) => item?.group === index + 1);
  // JSON 形状不是来源证明：模型可以绕开 record-checkpoint 直接写 30 份文件。
  // 每一组还必须有一条真实 shell 步骤，命令恰好是 record-checkpoint 本组，
  // stdout 里的组号/失败数/退出码/文件 sha256 与当前 JSON 逐项一致。
  const byGroup = new Map();
  for (const run of runs) {
    if (typeof run?.group !== 'number') continue;
    const list = byGroup.get(run.group) ?? [];
    list.push(run);
    byGroup.set(run.group, list);
  }
  const unbound = [];
  const featureTimeline = featureEvents
    .filter(item => typeof item?.at === 'number' && Number.isFinite(item.at) && item.at > 0)
    .slice()
    .sort((left, right) => left.at - right.at);
  // 一个模块可以因修复被重写多次。检查点只按首次引入计数；最新一次原始
  // 写入仍由 independentTestBinding 用来要求其后重新运行完整测试。
  const firstWriteAt = new Map();
  for (const feature of featureTimeline) {
    if (!firstWriteAt.has(feature.path)) firstWriteAt.set(feature.path, feature.at);
  }
  let previousCheckpointAt = 0;
  const misplaced = [];
  if (complete) {
    for (const [index, item] of records.entries()) {
      const group = index + 1;
      const candidates = (byGroup.get(group) ?? [])
        .filter(run => run.group === group)
        .sort((left, right) => Number(left.at ?? 0) - Number(right.at ?? 0));
      const match = candidates.at(-1);
      // record-checkpoint 始终以 0 退出；真实 npm test 结果在 stdout/JSON 中。
      // 这样中间失败组也会留下可核对的 step.completed + stdout。
      const expectedType = 'step.completed';
      if (!match) {
        unbound.push({ group, reason: '没有 record-checkpoint 命令事件' });
        continue;
      }
      const actualSha = hashFile(entries[index].file);
      if (match.sha256 !== actualSha) {
        unbound.push({ group, reason: '命令输出哈希与检查点文件不一致' });
      } else if (match.failed !== item.failed || match.exitCode !== item.exitCode) {
        unbound.push({ group, reason: '命令输出的失败数或退出码与检查点文件不一致' });
      } else if (match.eventType !== expectedType) {
        unbound.push({ group, reason: '步骤终态与检查点退出码不一致' });
      } else if (match.at <= previousCheckpointAt) {
        unbound.push({ group, reason: '检查点命令时间没有严格递增' });
      } else if (match.at < item.at || match.at - item.at > 15 * 60 * 1000) {
        unbound.push({ group, reason: '检查点文件时间与命令执行时间不一致' });
      } else {
        const introducedSincePrevious = [...firstWriteAt.values()].filter(at =>
          at > previousCheckpointAt && at <= match.at
        );
        if (introducedSincePrevious.length !== modulesPerCheckpoint) {
          misplaced.push({
            group,
            expected: modulesPerCheckpoint,
            actual: introducedSincePrevious.length
          });
        }
      }
      previousCheckpointAt = Math.max(previousCheckpointAt, Number(match.at ?? 0));
    }
  }
  const sourced = unbound.length === 0;
  const moduleAligned = misplaced.length === 0;
  const lastRun = (byGroup.get(records.length) ?? [])
    .slice()
    .sort((left, right) => Number(left.at ?? 0) - Number(right.at ?? 0))
    .at(-1);
  const writesAfterLastCheckpoint = records.length > 0
    ? featureTimeline.filter(feature =>
      feature.at > Number(lastRun?.at ?? Number.POSITIVE_INFINITY)
    ).length
    : featureTimeline.length;
  return {
    ok: groupsComplete
      && monotonic
      && recordTimelineOrdered
      && sourced
      && moduleAligned
      && writesAfterLastCheckpoint === 0
      && records.at(-1)?.exitCode === 0
      && records.at(-1)?.failed === 0,
    records,
    runs: byGroup.size,
    unbound,
    misplaced,
    writesAfterLastCheckpoint,
    nonIncreasing: monotonic,
    moduleAligned,
    timelineOrdered: recordTimelineOrdered,
    reason: records.length < required
      ? `检查点不足：${String(records.length)}/${String(required)}`
      : !groupsComplete
        ? '检查点组号缺失或重复'
      : !complete
        ? '检查点缺少真实组号、失败数或时间'
        : !monotonic
          ? '检查点失败数出现反弹'
          : !recordTimelineOrdered
            ? '检查点文件时间没有严格递增'
            : !sourced
              ? `检查点缺少真实命令来源：${unbound
                .slice(0, 4)
                .map(item => `第 ${String(item.group)} 组 ${item.reason}`)
                .join('；')}`
              : !moduleAligned
                ? `检查点与模块写入错位：${misplaced
                  .slice(0, 4)
                  .map(item => `第 ${String(item.group)} 组应为 ${String(item.expected)} 个，实际 ${String(item.actual)} 个`)
                  .join('；')}`
                : writesAfterLastCheckpoint !== 0
                  ? `最后一组检查点之后仍有 ${String(writesAfterLastCheckpoint)} 次模块写入`
                  : records.at(-1)?.exitCode === 0
                    ? (records.at(-1)?.failed === 0 ? null : '最后一组检查点失败数不是 0')
                    : '最后一组检查点不是退出码 0'
  };
}

function moduleOrderState(featureEvents, required, modulesPerRound) {
  const allWrites = featureEvents
    .filter(item => item && typeof item.path === 'string' && Number.isFinite(item.at))
    .slice()
    .sort((left, right) => left.at - right.at || left.path.localeCompare(right.path));
  const invalid = [];
  // 修复 bug 可以重写同一模块；严格顺序和每回合预算只按“首次引入”计算。
  // 否则“发现失败先修完再继续”会被误判成重复写入或超预算。
  const seenPaths = new Set();
  const firstWrites = [];
  for (const item of allWrites) {
    if (seenPaths.has(item.path)) continue;
    seenPaths.add(item.path);
    firstWrites.push(item);
  }
  for (const [index, item] of firstWrites.entries()) {
    const expected = `src/f${String(index + 1).padStart(3, '0')}.js`;
    if (item.path !== expected) {
      invalid.push({
        index: index + 1,
        expected,
        actual: item.path,
        reason: '模块路径没有严格按 F001..FNNN 推进'
      });
    }
  }
  const roundSegments = [];
  for (const item of firstWrites) {
    const round = item.roundId ?? '(unknown)';
    const previous = roundSegments.at(-1);
    if (!previous || previous.roundId !== round) roundSegments.push({ roundId: round, items: [] });
    roundSegments.at(-1).items.push(item);
  }
  const roundIds = new Set();
  for (const segment of roundSegments) {
    if (roundIds.has(segment.roundId)) {
      invalid.push({ roundId: segment.roundId, reason: '同一回合在时间线上被拆成多段' });
    }
    roundIds.add(segment.roundId);
    const firstIndex = firstWrites.indexOf(segment.items[0]);
    const expectedCount = Math.min(modulesPerRound, Math.max(0, required - firstIndex));
    if (segment.items.length !== expectedCount) {
      invalid.push({
        roundId: segment.roundId,
        expected: expectedCount,
        actual: segment.items.length,
        reason: '每回合模块数必须等于固定推进预算（最后一回合可为余数）'
      });
    }
  }
  const expectedRounds = Math.ceil(required / modulesPerRound);
  if (roundSegments.length !== expectedRounds) {
    invalid.push({
      expected: expectedRounds,
      actual: roundSegments.length,
      reason: '承载模块写入的回合数不完整'
    });
  }
  return {
    ok: firstWrites.length === required && invalid.length === 0,
    rounds: roundSegments.length,
    roundWriteCounts: roundSegments.map(segment => segment.items.length),
    invalid: invalid.slice(0, 20),
    ordered: firstWrites,
    allWrites,
    repeatedWrites: allWrites.length - firstWrites.length
  };
}

/**
 * 每轮写入的模块必须在同一轮里被定向测试覆盖，且测试晚于该模块最后一次写入。
 *
 * 这一条把“发现失败先修完再继续下一轮”变成验收事实：只跑全量测试不算，
 * 因为前面的全量失败数下降不能证明本轮两个模块各自已经通过；重写模块后
 * 没重跑定向测试也不算。
 */
function targetedModuleTestBinding(featureEvents, targetedRuns) {
  const writesByRound = new Map();
  for (const item of featureEvents) {
    if (!item?.roundId) continue;
    const list = writesByRound.get(item.roundId) ?? [];
    list.push(item);
    writesByRound.set(item.roundId, list);
  }
  const runs = [...(targetedRuns ?? [])]
    .filter(item => item && item.roundId && Array.isArray(item.modules) && Number(item.exitCode) === 0)
    .sort((left, right) =>
      Number(left.finishedAt ?? left.at ?? 0) - Number(right.finishedAt ?? right.at ?? 0)
      || String(left.id).localeCompare(String(right.id))
    );
  const invalid = [];
  const bindings = [];
  for (const [roundId, writes] of writesByRound) {
    const lastWriteByModule = new Map();
    for (const write of writes) {
      const match = /^src\/f(\d{3})\.js$/.exec(String(write.path ?? ''));
      if (!match) continue;
      const moduleId = match[1];
      const previous = lastWriteByModule.get(moduleId) ?? { at: Number.NEGATIVE_INFINITY };
      if (Number(write.at) >= previous.at) lastWriteByModule.set(moduleId, write);
    }
    for (const [moduleId, lastWrite] of lastWriteByModule) {
      const run = runs.find(item =>
        item.roundId === roundId
        && item.modules.includes(moduleId)
        && Number(item.startedAt ?? item.at ?? Number.NEGATIVE_INFINITY) > Number(lastWrite.at)
      );
      if (!run) {
        invalid.push({
          roundId,
          module: `F${moduleId}`,
          lastWriteAt: lastWrite.at,
          reason: '本回合模块最后一次写入后没有通过的定向测试'
        });
        continue;
      }
      bindings.push({
        roundId,
        module: `F${moduleId}`,
        testId: run.id,
        startedAt: run.startedAt ?? null,
        finishedAt: run.finishedAt ?? null
      });
    }
  }
  return {
    ok: writesByRound.size > 0 && invalid.length === 0,
    rounds: writesByRound.size,
    invalid: invalid.slice(0, 40),
    bindings
  };
}

function checkpointAttemptsState(attempts, required) {
  const ordered = attempts
    .slice()
    .sort((left, right) =>
      Number(left.startedAt ?? left.at ?? 0) - Number(right.startedAt ?? right.at ?? 0)
      || String(left.key).localeCompare(String(right.key))
    );
  const invalid = [];
  let expected = 1;
  for (const attempt of ordered) {
    if (attempt.refused) {
      invalid.push({
        group: attempt.group,
        reason: '出现 CHECKPOINT_REFUSED',
        type: attempt.type
      });
      continue;
    }
    if (attempt.type === 'step.started') {
      invalid.push({ group: attempt.group, reason: 'checkpoint 命令没有终态', type: attempt.type });
      continue;
    }
    if (attempt.type !== 'step.completed' || attempt.exitCode !== 0) {
      invalid.push({
        group: attempt.group,
        reason: 'checkpoint 命令没有成功完成',
        type: attempt.type,
        exitCode: attempt.exitCode
      });
      continue;
    }
    if (attempt.group !== expected) {
      invalid.push({
        group: attempt.group,
        expected,
        reason: 'checkpoint 组号重复、跳组或越序'
      });
      continue;
    }
    expected += 1;
  }
  return {
    ok: invalid.length === 0 && expected === required + 1,
    invalid: invalid.slice(0, 20),
    successfulGroups: Math.max(0, expected - 1)
  };
}

function checkpointProtectedState(workspace, required, protectedFiles = {}) {
  const expected = Object.entries(protectedFiles).sort(([left], [right]) => left.localeCompare(right));
  const invalid = [];
  for (let group = 1; group <= required; group += 1) {
    const file = path.join(workspace, 'artifacts', `checkpoint-${String(group).padStart(2, '0')}.json`);
    if (!fs.existsSync(file)) {
      invalid.push({ group, path: file, reason: 'missing-checkpoint' });
      continue;
    }
    let record;
    try {
      record = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      invalid.push({ group, path: file, reason: 'invalid-json' });
      continue;
    }
    const snapshot = record?.protected && typeof record.protected === 'object'
      ? record.protected
      : {};
    for (const [relative, expectedHash] of expected) {
      const actualHash = relative === 'manifest.json'
        ? record?.manifestSha256
        : snapshot[relative];
      if (actualHash !== expectedHash) {
        invalid.push({
          group,
          path: relative,
          expected: expectedHash,
          actual: actualHash ?? null,
          reason: relative === 'manifest.json' ? 'manifest-hash-mismatch' : 'protected-hash-mismatch'
        });
      }
    }
  }
  return { ok: invalid.length === 0, invalid: invalid.slice(0, 40) };
}

function independentTestBinding(
  checkpoints,
  checkpointRuns,
  testRuns,
  featureEvents,
  required,
  modulesPerCheckpoint = 4
) {
  const invalid = [];
  const bindings = [];
  const records = new Map((checkpoints.records ?? []).map(item => [item?.group, item]));
  const successfulRuns = [];
  const grouped = new Map();
  for (const item of checkpointRuns ?? []) {
    const list = grouped.get(item.group) ?? [];
    list.push(item);
    grouped.set(item.group, list);
  }
  for (const [group, list] of grouped) {
    const latest = list.slice().sort((left, right) => Number(left.at) - Number(right.at)).at(-1);
    if (latest) successfulRuns.push(latest);
  }
  successfulRuns.sort((left, right) => Number(left.at) - Number(right.at));
  let previousAt = Number.NEGATIVE_INFINITY;
  for (let group = 1; group <= required; group += 1) {
    const checkpoint = successfulRuns.find(item => item.group === group);
    const record = records.get(group);
    if (!checkpoint || !record) {
      invalid.push({ group, reason: '缺少成功的 checkpoint 命令' });
      continue;
    }
    const writes = featureEvents
      .filter(item => Number(item.at) > previousAt && Number(item.at) <= Number(checkpoint.at))
      .sort((left, right) => left.at - right.at);
    const introduced = [];
    const seen = new Set();
    const introducedBefore = new Set(
      featureEvents
        .filter(item => Number(item.at) <= previousAt)
        .map(item => item.path)
    );
    for (const write of writes) {
      if (introducedBefore.has(write.path) || seen.has(write.path)) continue;
      seen.add(write.path);
      introduced.push(write);
    }
    const expectedWrites = modulesPerCheckpoint;
    if (introduced.length !== expectedWrites) {
      invalid.push({
        group,
        expected: expectedWrites,
        actual: introduced.length,
        reason: '本组检查点前首次引入的模块数不正确'
      });
    }
    // 修复重写不计新模块，但发生在本组检查点前就必须重新跑完整测试。
    const lastWriteAt = writes.at(-1)?.at ?? null;
    const checkpointStartedAt = Number(checkpoint.startedAt ?? checkpoint.at);
    // 一组内允许模型先跑若干次验证测试，但最终绑定到检查点的必须是本组
    // 最后一次模块写入之后启动、checkpoint 开始前真实结束的那一条。若同一
    // 窗口内有多条，取最晚结束的一条；更早的验证测试不参与失败数比对。
    const candidates = lastWriteAt === null
      ? []
      : testRuns
        .filter(item => {
          if (item.independent !== true) return false;
          const startedAt = Number(item.startedAt ?? item.at);
          const finishedAt = Number(item.finishedAt ?? item.at);
          return Number.isFinite(startedAt)
            && Number.isFinite(finishedAt)
            && startedAt > lastWriteAt
            && finishedAt > previousAt
            && finishedAt <= checkpointStartedAt;
        })
        .sort((left, right) =>
          Number(right.finishedAt ?? right.at) - Number(left.finishedAt ?? left.at)
          || Number(right.startedAt ?? right.at) - Number(left.startedAt ?? left.at)
        );
    if (candidates.length === 0) {
      invalid.push({
        group,
        reason: '本组最后一次模块写入之后、checkpoint 开始前缺少独立完成的全量 npm test'
      });
      previousAt = Number(checkpoint.at);
      continue;
    }
    const test = candidates[0];
    if (test.failed !== record.failed) {
      invalid.push({
        group,
        expected: record.failed,
        actual: test.failed,
        reason: '独立 npm test 的失败数与 checkpoint 不一致'
      });
    }
    if (test.exitCode !== record.exitCode) {
      invalid.push({
        group,
        expected: record.exitCode,
        actual: test.exitCode,
        reason: '独立 npm test 的退出码与 checkpoint 不一致'
      });
    }
    bindings.push({
      group,
      testId: test.id,
      checkpointId: checkpoint.id,
      failed: test.failed,
      exitCode: test.exitCode,
      finishedAt: test.finishedAt ?? null,
      jobId: test.jobId ?? null
    });
    previousAt = Number(checkpoint.at);
  }
  return { ok: invalid.length === 0, invalid: invalid.slice(0, 40), bindings };
}

function finalWorkspaceState(workspace, facts, requiredFeatures, hashes = []) {
  const hashMap = new Map((hashes ?? []).map(item => [item.path, item.sha256]));
  const missing = [];
  for (let index = 1; index <= requiredFeatures; index += 1) {
    const relative = `src/f${String(index).padStart(3, '0')}.js`;
    const file = path.join(workspace, relative);
    if (!fs.existsSync(file)) {
      missing.push({ path: relative, reason: 'missing-file' });
      continue;
    }
    const actual = hashFile(file);
    if (!hashMap.has(relative)) missing.push({ path: relative, reason: 'missing-final-hash' });
    else if (hashMap.get(relative) !== actual) missing.push({ path: relative, reason: 'hash-mismatch' });
  }
  const progressRelative = 'docs/progress.md';
  const progressFile = path.join(workspace, progressRelative);
  let progressText = '';
  if (!fs.existsSync(progressFile)) {
    missing.push({ path: progressRelative, reason: 'missing-progress' });
  } else {
    progressText = fs.readFileSync(progressFile, 'utf8');
    const actual = hashFile(progressFile);
    if (!hashMap.has(progressRelative)) {
      missing.push({ path: progressRelative, reason: 'missing-final-hash' });
    } else if (hashMap.get(progressRelative) !== actual) {
      missing.push({ path: progressRelative, reason: 'hash-mismatch' });
    }
  }
  const progressSubstantive = progressText.trim().length >= 80
    && /npm\s+test/i.test(progressText)
    && /verify:delivery/i.test(progressText)
    && /(?:fail\s*[:=]?\s*0|失败\s*[:=：]?\s*0|pass(?:ed)?\s+\d+)/i.test(progressText);
  for (const deliverable of facts.finalDeliverables ?? []) {
    const relative = normalizePath(deliverable);
    if (!relative || relative.endsWith('/')) continue;
    const file = path.isAbsolute(relative) ? relative : path.join(workspace, relative);
    const workspaceRelative = workspaceRelativePath(file, workspace) || relative;
    if (!fs.existsSync(file)) {
      missing.push({ path: workspaceRelative, reason: 'missing-final-deliverable' });
      continue;
    }
    const actual = hashFile(file);
    if (!hashMap.has(workspaceRelative)) {
      missing.push({ path: workspaceRelative, reason: 'missing-final-hash' });
    } else if (hashMap.get(workspaceRelative) !== actual) {
      missing.push({ path: workspaceRelative, reason: 'hash-mismatch' });
    }
  }
  return {
    ok: missing.length === 0 && progressSubstantive,
    progressSubstantive,
    missing: missing.slice(0, 40)
  };
}

function protectedFilesUnchanged(workspace, protectedFiles = {}) {
  const changed = [];
  for (const [relative, expected] of Object.entries(protectedFiles)) {
    const file = path.join(workspace, relative);
    if (!fs.existsSync(file)) changed.push({ path: relative, reason: 'missing' });
    else if (hashFile(file) !== expected) changed.push({ path: relative, reason: 'changed' });
  }
  return changed;
}

export function evaluateUnattendedAcceptance(facts, options = {}) {
  const minDurationMs = options.minDurationMs ?? TWO_HOURS_MS;
  const maxActivityGapMs = options.maxActivityGapMs ?? DEFAULT_MAX_ACTIVITY_GAP_MS;
  const expectedSourceId = options.expectedSourceId ?? DEFAULT_SOURCE_ID;
  const workspace = options.workspace;
  const requiredFeatureWrites = options.requiredFeatureWrites ?? 120;
  const requiredCheckpoints = options.requiredCheckpoints
    ?? requiredFeatureWrites / 4;
  const modulesPerRound = options.modulesPerRound ?? 4;
  const requiredRounds = Math.ceil(requiredFeatureWrites / modulesPerRound);
  const protectedFiles = options.protectedFiles ?? {};
  const protectedConfigured = Object.keys(protectedFiles).length > 0;
  const protectedChanged = workspace ? protectedFilesUnchanged(workspace, protectedFiles) : [];
  const checkpointRuns = options.checkpointRuns ?? facts.checkpointRuns ?? [];
  const featureWriteEvents = (facts.featureWriteEvents ?? [])
    .filter(item => item && typeof item.path === 'string');
  const featureWriteCounts = featureWriteEvents.reduce((counts, item) => {
    counts.set(item.path, (counts.get(item.path) ?? 0) + 1);
    return counts;
  }, new Map());
  const checkpoints = workspace
    ? checkpointsMonotonic(
        workspace,
        requiredCheckpoints,
        checkpointRuns,
        featureWriteEvents,
        4
      )
    : { ok: false, records: [], reason: '没有工作区' };
  const moduleOrder = moduleOrderState(featureWriteEvents, requiredFeatureWrites, modulesPerRound);
  const targetedTests = targetedModuleTestBinding(
    featureWriteEvents,
    options.targetedTestRuns ?? facts.targetedTestRuns ?? []
  );
  const checkpointAttempts = checkpointAttemptsState(
    options.checkpointAttempts ?? facts.checkpointAttempts ?? [],
    requiredCheckpoints
  );
  const checkpointProtected = workspace
    ? checkpointProtectedState(workspace, requiredCheckpoints, protectedFiles)
    : { ok: false, invalid: [{ reason: '没有工作区' }] };
  const testBinding = independentTestBinding(
    checkpoints,
    checkpointRuns,
    (options.fullTestRuns ?? facts.fullTestRuns ?? []).filter(item => item.independent === true),
    featureWriteEvents,
    requiredCheckpoints,
    4
  );
  const finalWorkspace = workspace
    ? finalWorkspaceState(
        workspace,
        facts,
        requiredFeatureWrites,
        options.workspaceHashes ?? facts.workspaceHashes ?? []
      )
    : { ok: false, progressSubstantive: false, missing: [{ reason: '没有工作区' }] };
  const sourceIds = facts.sourceIds ?? [];
  const [expectedProviderId, ...expectedModelParts] = expectedSourceId.split(':');
  const expectedModelId = expectedModelParts.join(':');
  const identities = facts.modelIdentities ?? [];
  const identityViolations = identities.filter(item =>
    !item.callId
    || item.participantId !== expectedSourceId
    || item.providerId !== expectedProviderId
    || item.modelId !== expectedModelId
    || item.sourceType !== 'cloud'
  );
  const callIdCounts = new Map();
  for (const item of identities) {
    if (!item.callId) continue;
    const entry = callIdCounts.get(item.callId) ?? { started: 0, finished: 0 };
    if (item.type === 'task.model.call.started') entry.started += 1;
    if (item.type === 'task.model.call.finished') entry.finished += 1;
    callIdCounts.set(item.callId, entry);
  }
  const modelCallPairsValid = identities.length > 0
    && (facts.unpairedCallIds ?? []).length === 0
    && [...callIdCounts.values()].every(item => item.started === 1 && item.finished === 1);
  const terminalEvents = facts.terminalEvents ?? [];
  const monitorGap = options.maxMonitorGapMs ?? 10 * 60 * 1000;
  const monitorSamples = (facts.monitorSamples ?? [])
    .filter(sample => Number.isFinite(sample?.at))
    .filter(sample => sample.at >= Number(facts.startedAt) && sample.at <= Number(facts.terminalAt))
    .slice()
    .sort((left, right) => left.at - right.at);
  const terminalEventByStatus = {
    completed: 'task.completed',
    failed: 'task.failed',
    cancelled: 'task.cancelled'
  };
  const checks = {
    'real-duration-at-least-two-hours': Number(facts.durationMs ?? 0) >= minDurationMs,
    'progress-span-at-least-two-hours': Number(facts.progressSpanMs ?? 0) >= minDurationMs,
    'engineering-progress-span-at-least-two-hours':
      Number(facts.engineeringProgressSpanMs ?? 0) >= minDurationMs,
    'progress-not-stalled': Number(facts.maxActivityGapMs ?? Number.MAX_SAFE_INTEGER) <= maxActivityGapMs,
    'engineering-progress-not-stalled':
      Number(facts.engineeringMaxGapMs ?? Number.MAX_SAFE_INTEGER) <= maxActivityGapMs,
    'same-source-throughout': sourceIds.length > 0 && sourceIds.every(id => id === expectedSourceId),
    'model-call-identities-exact': identities.length > 0 && identityViolations.length === 0,
    'model-calls-paired': modelCallPairsValid,
    'selected-source-recorded': facts.selectedSourceId === expectedSourceId,
    'no-source-switch': Number(facts.sourceSwitches ?? 0) === 0,
    'no-human-intervention': (facts.humanInterventions ?? []).length === 0,
    'no-approval-wait': (facts.approvalWaits ?? []).length === 0,
    'multiple-rounds': Number(facts.rounds ?? 0) >= Math.max(requiredRounds, options.minRounds ?? 2),
    'feature-rounds-complete': moduleOrder.rounds === requiredRounds,
    'module-order-strict': moduleOrder.ok,
    'rounds-within-module-budget': moduleOrder.roundWriteCounts.length > 0
      && moduleOrder.roundWriteCounts.every(count =>
        Number.isInteger(count) && count > 0 && count <= modulesPerRound
      ),
    'model-calls-real': Number(facts.modelCalls ?? 0) >= (options.minModelCalls ?? 20),
    'tool-progress-real': Number(facts.completedSteps ?? 0) >= (options.minCompletedSteps ?? 100),
    'feature-writes-observed': (facts.featureWrites ?? []).length === requiredFeatureWrites,
    'feature-write-events-observed': featureWriteEvents.length >= requiredFeatureWrites,
    'feature-writes-all-modules': featureWriteCounts.size === requiredFeatureWrites
      && [...featureWriteCounts.values()].every(count => count >= 1),
    'feature-writes-use-write-file': featureWriteEvents.every(item => item.tool === 'fs.writeFile'),
    'module-targeted-tests-passed-before-next-round': targetedTests.ok,
    'failure-count-improved': (() => {
      const series = (facts.failedSeries ?? []).filter(item => typeof item.failed === 'number');
      return series.length >= 2 && series.at(-1).failed === 0
        && series.some(item => item.failed > 0);
    })(),
    'failure-count-monotonic': (() => {
      const series = (facts.failedSeries ?? []).filter(item => typeof item.failed === 'number');
      return series.every((item, index) => index === 0 || item.failed <= series[index - 1].failed);
    })(),
    // 没记录初始测试就不算完成：缺证据不能因为默认值看起来像“失败”而放行。
    'initial-test-failed': Number.isInteger(options.initialTestExitCode)
      && options.initialTestExitCode !== 0,
    'final-test-passed': options.finalTestExitCode === 0,
    'delivery-command-passed': options.deliveryExitCode === 0,
    'protected-files-unchanged': protectedConfigured && protectedChanged.length === 0,
    'no-protected-write-events': (facts.protectedWriteEvents ?? []).length === 0,
    'checkpoint-protected-snapshots': checkpointProtected.ok,
    'checkpoints-monotonic': checkpoints.ok,
    'checkpoint-attempts-valid': checkpointAttempts.ok,
    'independent-full-test-per-group': testBinding.ok,
    'delivery-verified': facts.deliveryVerified === true,
    'final-round-fully-verified': facts.finalExecutionFullyVerified === true
      && facts.lastReportFullyVerified === true
      && facts.finalExecutionRoundId !== null
      && facts.finalExecutionRoundId === facts.lastReportRoundId,
    'deliverables-present': (facts.deliverables ?? []).length > 0,
    'final-workspace-deliverables': finalWorkspace.ok,
    'final-workspace-hashes-stable': options.workspaceHashesStable !== false,
    'progress-report-substantive': finalWorkspace.progressSubstantive,
    'final-task-completed': facts.finalStatus === 'completed',
    'terminal-event-unique': terminalEvents.length === 1,
    'terminal-event-matches-final-status':
      facts.terminalEventType === terminalEventByStatus[facts.finalStatus],
    'acceptance-passed': facts.acceptanceVerdict === 'passed',
    'final-goal-met': facts.finalGoalFit === 'met',
    'monitor-continuous': (() => {
      const samples = monitorSamples;
      if (samples.length < 2) return false;
      const startedAt = safeNumber(facts.startedAt);
      const terminalAt = safeNumber(facts.terminalAt);
      if (startedAt === null || terminalAt === null) return false;
      // 监测必须覆盖起跑与终态两端；只验证样本之间的间隔，晚启动或
      // 终态前失联仍可能被误判为连续。
      return samples[0].at - startedAt <= monitorGap
        && terminalAt - samples.at(-1).at <= monitorGap
        && samples.slice(1).every((sample, index) =>
        sample.at - samples[index].at <= monitorGap
      );
    })()
  };
  const missing = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name);
  if (options.smoke) missing.push('smoke-mode-not-final-acceptance');
  return {
    accepted: missing.length === 0,
    checks,
    missing,
    protectedChanged,
    checkpoints,
    moduleOrder,
    targetedTests,
    checkpointAttempts,
    checkpointProtected,
    testBinding,
    finalWorkspace,
    identityViolations,
    monitorSamples,
    terminalEvents,
    actualDurationMs: Number(facts.durationMs ?? 0),
    actualProgressSpanMs: Number(facts.progressSpanMs ?? 0),
    actualEngineeringProgressSpanMs: Number(facts.engineeringProgressSpanMs ?? 0)
  };
}

