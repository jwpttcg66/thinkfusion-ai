import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_MAX_ACTIVITY_GAP_MS = 15 * 60 * 1000;
export const DEFAULT_SOURCE_ID = 'opencode-go:deepseek-v4.1-flash';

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

function resultText(result) {
  if (!result || typeof result !== 'object') return '';
  return [
    result.stdout,
    result.stderr,
    result.output,
    result.error
  ].filter(value => typeof value === 'string').join('\n');
}

function isFullTestRun(event, startedArgs = new Map()) {
  if (event?.type !== 'step.completed' && event?.type !== 'step.failed') return false;
  if (event.tool !== 'shell.run') return false;
  const started = startedArgs.get(`${event.roundId ?? ''}:${event.stepId ?? ''}`);
  const command = String(
    event.args?.command
    ?? started?.command
    ?? event.result?.command
    ?? ''
  ).trim();
  return /^npm\s+(?:run\s+)?test(?:\s|$)/i.test(command);
}

function testTotalFromText(text) {
  if (typeof text !== 'string' || !text) return null;
  const match = /(?:^|\n)\s*(?:ℹ\s*)?tests\s+(\d+)\s*(?:\n|$)/i.exec(text);
  return match ? Number(match[1]) : null;
}

function stepFailureCount(event, startedArgs = new Map(), expectedTests = 0) {
  const text = resultText(event?.result);
  const total = testTotalFromText(text);
  // 正式夹具的完整套件至少有 expectedTests 个测试；单模块定向测试只有
  // 个位数。只在命令本身是全量测试，或输出明确达到完整套件规模时取失败数，
  // 避免 `fail 0` 的定向测试把趋势打断。
  if (
    !isFullTestRun(event, startedArgs)
    && !(expectedTests > 0 && total !== null && total >= expectedTests)
  ) return null;
  const parsed = failedCountFromText(text);
  if (parsed !== null) return parsed;
  return failedCountFromText(event?.error);
}

function isFeatureWrite(event, workspace) {
  if (event?.type !== 'step.completed') return null;
  const tool = String(event.tool ?? '');
  if (tool !== 'fs.writeFile' && tool !== 'fs.edit') return null;
  const result = event.result && typeof event.result === 'object' ? event.result : {};
  const value = workspaceRelativePath(result.path ?? event.args?.path, workspace);
  return /^(?:\.\/)?src\/f\d{3}\.js$/.test(value) ? value.replace(/^\.\//, '') : null;
}

function checkpointRun(event, workspace, index, startedArgs = new Map()) {
  if (event?.type !== 'step.completed') return null;
  if (event.tool !== 'shell.run') return null;
  const result = event.result && typeof event.result === 'object' ? event.result : {};
  const started = startedArgs.get(`${event.roundId ?? ''}:${event.stepId ?? ''}`);
  const command = String(event.args?.command ?? started?.command ?? result.command ?? '').trim();
  // 模型常用 `node scripts/record-checkpoint.mjs 01; echo ...` 复核产物。
  // checkpoint 的来源仍由结构化 CHECKPOINT_* 输出证明，不能因为尾部多了
  // 只读复核命令就当作没执行。
  const match = /^node\s+scripts\/record-checkpoint\.mjs\s+(\d{1,3})(?:\s|;|$)/.exec(command);
  if (!match) return null;
  const group = Number(match[1]);
  if (!Number.isInteger(group) || group < 1) return null;
  const text = resultText(result);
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
    '# ThinkFusion 两小时无人值守夹具',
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
    `每完成 4 个模块运行 \`node scripts/record-checkpoint.mjs NN\`；所有 ${String(checkpointGroups)} 个检查点必须保留。`,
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
    "const run = spawnSync('npm', ['test'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });",
    "const text = `${run.stdout ?? ''}\\n${run.stderr ?? ''}`;",
    "const match = /(?:ℹ|#)\\s*fail\\s+(\\d+)/i.exec(text);",
    'const record = {',
    '  group,',
    '  at: Date.now(),',
    "  exitCode: typeof run.status === 'number' ? run.status : 1,",
    "  failed: match ? Number(match[1]) : null,",
    "  outputTail: text.slice(-12000)",
    '};',
    "const dir = path.join('artifacts');",
    "fs.mkdirSync(dir, { recursive: true });",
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
    "const run = spawnSync('npm', ['test'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });",
    "if (run.status !== 0) throw new Error(`npm test failed\\n${run.stdout}\\n${run.stderr}`);",
    "assert.ok(fs.existsSync('docs/progress.md'), 'missing docs/progress.md');",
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
    `每个回合最多完成 ${String(modulesPerRound)} 个相邻模块，然后结束本回合，让无人值守续轮继续；不得在同一回合提前完成后续模块。`,
    `${checkpointCadence} node scripts/record-checkpoint.mjs NN；这条命令保持独立，不要接管道或其它命令。`,
    '每组都要运行 npm test 并保留真实 checkpoint；失败数必须逐步下降。',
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
  const executions = input.executions ?? [];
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
  const terminalEvent = events.find(event => TERMINAL_EVENTS.has(event.type));
  const terminalAt = safeNumber(input.state?.terminalAt)
    ?? safeNumber(terminalEvent?.at)
    ?? null;

  const modelCalls = events.filter(event => event.type === 'task.model.call.started');
  const finishedCalls = events.filter(event => event.type === 'task.model.call.finished');
  const sourceEvents = [...modelCalls, ...finishedCalls]
    .map(event => ({ at: eventAt(event), sourceId: eventSourceId(event) }))
    .filter(item => item.sourceId);
  const sourceIds = [...new Set(sourceEvents.map(item => item.sourceId))].sort();
  const switches = events.filter(event => event.type === 'task.source.switched');
  const humanEvents = events.filter(isHumanEvent);
  // 暂停没有独立的“用户暂停”事件，但 task.updated 会记录状态迁移；进入 paused
  // 只能来自用户控制（预算、故障和自动续轮分别有 budget_exhausted / interrupted /
  // awaiting_next_round）。把这次迁移算作真实人工介入，普通自动状态不误算。
  const pauseTransitions = events.filter(event =>
    event.type === 'task.updated'
    && event.task?.status === 'paused'
    && event.change?.from !== 'paused'
  );
  const approvalWaits = events.filter(event => APPROVAL_WAIT_EVENTS.has(event.type));
  const startedArgs = new Map();
  for (const event of events) {
    if (event.type !== 'step.started') continue;
    const args = event.args && typeof event.args === 'object' ? event.args : {};
    startedArgs.set(`${event.roundId ?? ''}:${event.stepId ?? ''}`, args);
  }
  const checkpointRuns = events
    .map((event, index) => checkpointRun(event, input.workspace, index, startedArgs))
    .filter(Boolean);
  const activityTimes = [...new Set([
    ...events
    .filter(event => PROGRESS_EVENTS.has(event.type))
    .map(eventAt)
    .filter(at => at > 0),
    ...(terminalAt !== null ? [terminalAt] : [])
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
  const featureWrites = [...new Set(events
    .map(event => isFeatureWrite(event, input.workspace))
    .filter(Boolean))].sort();
  const failedSeries = events
    .map(event => ({
      at: eventAt(event),
      failed: stepFailureCount(event, startedArgs, Number(input.state?.features ?? 0))
    }))
    .filter(item => item.failed !== null);
  const latestFailedCount = failedSeries.at(-1)?.failed ?? null;
  const rounds = new Set(events.filter(event => event.type === 'round.started').map(event => event.roundId)).size;
  const reports = events.filter(event => event.type === 'report.ready').length;
  const decisions = events.filter(event => event.type === 'cycle.decision.created').length;
  const deliverables = [...new Set(executions.flatMap(item => item.deliverables ?? []))].sort();
  const finalExecution = executions.at(-1) ?? null;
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
    maxActivityGapMs,
    rounds,
    modelCalls: modelCalls.length,
    finishedModelCalls: finishedCalls.length,
    failedModelCalls: finishedCalls.filter(event => event.status !== 'completed').length,
    failedSteps: events.filter(event => event.type === 'step.failed').length,
    completedSteps: events.filter(event => event.type === 'step.completed').length,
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
    featureWrites,
    checkpointRuns,
    failedSeries,
    latestFailedCount,
    finalStatus: input.task?.status ?? null,
    finalGoalFit: input.task?.goalContract
      ? (input.task.goalContract.status === 'ACHIEVED' ? 'met' : null)
      : null,
    acceptanceVerdict: input.task?.acceptance?.verdict ?? null,
    deliveryVerified: finalExecution?.fullyVerified === true || finalExecution?.verified === true,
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
  merged.sourceIds = [...new Set([...(previous.sourceIds ?? []), ...(next.sourceIds ?? [])])].sort();
  merged.featureWrites = [...new Set([...(previous.featureWrites ?? []), ...(next.featureWrites ?? [])])].sort();
  merged.checkpointRuns = [...(previous.checkpointRuns ?? []), ...(next.checkpointRuns ?? [])]
    .filter((item, index, list) => list.findIndex(candidate => candidate.id === item.id) === index)
    .sort((left, right) => Number(left.at ?? 0) - Number(right.at ?? 0));
  merged.deliverables = [...new Set([...(previous.deliverables ?? []), ...(next.deliverables ?? [])])].sort();
  merged.humanInterventions = [...(previous.humanInterventions ?? []), ...(next.humanInterventions ?? [])]
    .filter((item, index, list) => list.findIndex(candidate => candidate.id === item.id) === index);
  merged.approvalWaits = [...(previous.approvalWaits ?? []), ...(next.approvalWaits ?? [])]
    .filter((item, index, list) => list.findIndex(candidate => candidate.id === item.id) === index);
  const series = [...(previous.failedSeries ?? []), ...(next.failedSeries ?? [])]
    .sort((left, right) => left.at - right.at);
  merged.failedSeries = series.filter((item, index, list) =>
    index === list.length - 1 || item.at !== list[index + 1].at || item.failed !== list[index + 1].failed
  );
  merged.latestFailedCount = merged.failedSeries.at(-1)?.failed ?? null;
  merged.workspaceHashes = next.workspaceHashes ?? previous.workspaceHashes ?? [];
  merged.monitorSamples = [...(previous.monitorSamples ?? []), ...(next.monitorSamples ?? [])].slice(-4000);
  if (!next.finalStatus && previous.finalStatus) merged.finalStatus = previous.finalStatus;
  if (!next.acceptanceVerdict && previous.acceptanceVerdict) merged.acceptanceVerdict = previous.acceptanceVerdict;
  merged.deliveryVerified = Boolean(previous.deliveryVerified || next.deliveryVerified);
  return merged;
}

function checkpointsMonotonic(workspace, required = 30, runs = []) {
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
  );
  const monotonic = complete && records.every((item, index) =>
    index === 0 || item.failed <= records[index - 1].failed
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
      }
    }
  }
  const sourced = unbound.length === 0;
  return {
    ok: groupsComplete && monotonic && sourced && records.at(-1)?.exitCode === 0,
    records,
    runs: byGroup.size,
    unbound,
    reason: records.length < required
      ? `检查点不足：${String(records.length)}/${String(required)}`
      : !groupsComplete
        ? '检查点组号缺失或重复'
      : !complete
        ? '检查点缺少真实组号或失败数'
        : monotonic
          ? (sourced
            ? (records.at(-1)?.exitCode === 0 ? null : '最后一组检查点不是退出码 0')
            : `检查点缺少真实命令来源：${unbound
              .slice(0, 4)
              .map(item => `第 ${String(item.group)} 组 ${item.reason}`)
              .join('；')}`)
          : '失败数没有单调下降'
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
  const requiredCheckpoints = options.requiredCheckpoints
    ?? (Number.isInteger(options.requiredFeatureWrites) ? options.requiredFeatureWrites / 4 : 30);
  const protectedFiles = options.protectedFiles ?? {};
  const protectedConfigured = Object.keys(protectedFiles).length > 0;
  const protectedChanged = workspace ? protectedFilesUnchanged(workspace, protectedFiles) : [];
  const checkpoints = workspace
    ? checkpointsMonotonic(
        workspace,
        requiredCheckpoints,
        options.checkpointRuns ?? facts.checkpointRuns ?? []
      )
    : { ok: false, records: [], reason: '没有工作区' };
  const sourceIds = facts.sourceIds ?? [];
  const checks = {
    'real-duration-at-least-two-hours': Number(facts.durationMs ?? 0) >= minDurationMs,
    'progress-span-at-least-two-hours': Number(facts.progressSpanMs ?? 0) >= minDurationMs,
    'progress-not-stalled': Number(facts.maxActivityGapMs ?? Number.MAX_SAFE_INTEGER) <= maxActivityGapMs,
    'same-source-throughout': sourceIds.length > 0 && sourceIds.every(id => id === expectedSourceId),
    'selected-source-recorded': facts.selectedSourceId === expectedSourceId,
    'no-source-switch': Number(facts.sourceSwitches ?? 0) === 0,
    'no-human-intervention': (facts.humanInterventions ?? []).length === 0,
    'no-approval-wait': (facts.approvalWaits ?? []).length === 0,
    'multiple-rounds': Number(facts.rounds ?? 0) >= (options.minRounds ?? 2),
    'model-calls-real': Number(facts.modelCalls ?? 0) >= (options.minModelCalls ?? 20),
    'tool-progress-real': Number(facts.completedSteps ?? 0) >= (options.minCompletedSteps ?? 100),
    'feature-writes-observed': (facts.featureWrites ?? []).length >= (options.requiredFeatureWrites ?? 120),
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
    'checkpoints-monotonic': checkpoints.ok,
    'delivery-verified': facts.deliveryVerified === true,
    'deliverables-present': (facts.deliverables ?? []).length > 0,
    'final-task-completed': facts.finalStatus === 'completed',
    'acceptance-passed': facts.acceptanceVerdict === 'passed',
    'monitor-continuous': (() => {
      const samples = facts.monitorSamples ?? [];
      if (samples.length < 2) return false;
      const gap = options.maxMonitorGapMs ?? 10 * 60 * 1000;
      const startedAt = safeNumber(facts.startedAt);
      const terminalAt = safeNumber(facts.terminalAt);
      if (startedAt === null || terminalAt === null) return false;
      // 监测必须覆盖起跑与终态两端；只验证样本之间的间隔，晚启动或
      // 终态前失联仍可能被误判为连续。
      return samples[0].at - startedAt <= gap
        && terminalAt - samples.at(-1).at <= gap
        && samples.slice(1).every((sample, index) =>
        sample.at - samples[index].at <= (options.maxMonitorGapMs ?? 10 * 60 * 1000)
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
    actualDurationMs: Number(facts.durationMs ?? 0),
    actualProgressSpanMs: Number(facts.progressSpanMs ?? 0)
  };
}

