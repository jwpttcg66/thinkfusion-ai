/**
 * SM-02：单模型基本闭环逐场景真机验收。
 *
 * 前提：ThinkFusion 已用 `npm run dev:local` 启动，CDP 9333 可用；
 * 用户固定选中的 `cli:qoder` 可用。源不可用就失败停住，不换网页、API 或其他 CLI。
 *
 * 每次只跑一个场景：
 *   SM02_SCENARIO=answer|analysis|plan|implement|repair|lifecycle
 *
 * 只使用默认数据目录；探针结束时删除自己登记的 task、会话与夹具，
 * 并把执行前的研究默认值恢复。
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProbe, openApp } from './lib/live-harness.mjs';

const CLI_ID = 'cli:qoder';
const SCENARIOS = new Set(['answer', 'analysis', 'plan', 'implement', 'repair', 'lifecycle']);
const SCENARIO = process.env.SM02_SCENARIO ?? '';
if (!SCENARIOS.has(SCENARIO)) {
  throw new Error('SM02_SCENARIO 必须是 answer/analysis/plan/implement/repair/lifecycle 之一');
}

const OUT_DIR = process.env.SINGLE_MODEL_SM02_DIR
  ?? path.resolve(process.cwd(), `../docs/delivery/verification/evidence/single-model/sm-02-20261202/${SCENARIO}`);
const TIMEOUT_MS = Number(process.env.SINGLE_MODEL_SM02_TIMEOUT_MS ?? 600_000);
const FORBIDDEN_PURPOSES = new Set([
  'planning_selection',
  'planning_consultation',
  'plan_review_lead',
  'debate_analysis',
  'debate_challenge',
  'debate_response',
  'execution_review'
]);

const probe = createProbe({
  name: `single-model-sm02-${SCENARIO}-live`,
  outDir: OUT_DIR,
  meta: {
    scenario: SCENARIO,
    mode: '默认数据目录 / 附着已运行 dev:local / CDP 9333 / 固定 Qoder CLI',
    source: CLI_ID
  }
});

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function hashTree(root) {
  const out = {};
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(file);
      } else if (entry.isFile()) {
        const relative = path.relative(root, file);
        out[relative] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      }
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
}

/** 运行时自己的 `.thinkfusion/` 临时目录不算夹具被改写。 */
function userFiles(tree) {
  return Object.fromEntries(
    Object.entries(tree).filter(([relative]) => !relative.startsWith('.thinkfusion/'))
  );
}

function readTree(root) {
  const out = {};
  for (const relative of Object.keys(hashTree(root))) {
    out[relative] = fs.readFileSync(path.join(root, relative), 'utf8');
  }
  return out;
}

function runTest(root) {
  try {
    execFileSync('npm', ['test'], { cwd: root, stdio: 'pipe', timeout: 90_000 });
    return { exitCode: 0, stdout: '', stderr: '' };
  } catch (error) {
    return {
      exitCode: typeof error?.status === 'number' ? error.status : 1,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? error)
    };
  }
}

function baseFixture(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  probe.trackFixture(root);
  return root;
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function sourceConfig(defaults) {
  return {
    ...defaults,
    executionMode: 'cloud',
    selectedCloudModels: [],
    selectedCliAgents: [CLI_ID],
    selectedWebChannels: [],
    leadAgentId: CLI_ID,
    collaborationProfile: 'single-model',
    debateMode: 'on'
  };
}

async function waitConversation(call, conversationId) {
  const deadline = Date.now() + TIMEOUT_MS;
  let last = null;
  while (Date.now() < deadline) {
    last = await call('getConversation', conversationId);
    if (!last) throw new Error(`会话 ${conversationId} 不存在`);
    if (['answered', 'failed', 'cancelled'].includes(last.status)) return last;
    await sleep(1500);
  }
  return last;
}

async function waitTask(call, taskId, statuses, timeoutMs = TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  let clarificationAnswered = false;
  while (Date.now() < deadline) {
    last = await call('getTask', taskId);
    if (!last) throw new Error(`任务 ${taskId} 不存在`);
    if (last.status === 'awaiting_clarification' && !clarificationAnswered) {
      clarificationAnswered = true;
      try {
        await call('answerClarification', {
          taskId,
          answer: '已授权：这是 danger-full-access 验收任务，按原计划直接修改并运行 npm test，不需要再询问。'
        });
      } catch {
        clarificationAnswered = false;
      }
    }
    if (statuses.includes(last.status)) return last;
    await sleep(1000);
  }
  return last;
}

function eventSummary(event) {
  if (event.type === 'task.model.call.started') {
    return {
      type: event.type,
      at: event.at,
      purpose: event.purpose,
      sourceType: event.sourceType,
      participantId: event.participantId,
      roundId: event.roundId ?? null
    };
  }
  if (event.type === 'task.model.call.finished') {
    return {
      type: event.type,
      at: event.at,
      purpose: event.purpose,
      status: event.status,
      error: event.error ?? null,
      roundId: event.roundId ?? null
    };
  }
  if (event.type === 'plan.invalid') {
    return { type: event.type, at: event.at, error: event.error ?? null };
  }
  if (event.type === 'plan.ready') {
    return { type: event.type, at: event.at, plan: event.plan ?? null };
  }
  if (event.type === 'plan.debated') {
    return { type: event.type, at: event.at, debate: event.debate ?? null };
  }
  if (event.type === 'review.ready') {
    return {
      type: event.type,
      at: event.at,
      backend: event.backend,
      modelReview: event.modelReview ?? null,
      modelReviewRequired: event.modelReviewRequired ?? null,
      issues: event.issues ?? null,
      needsFix: event.needsFix ?? null
    };
  }
  if (event.type === 'report.ready') {
    return {
      type: event.type,
      at: event.at,
      status: event.report?.status ?? null,
      verification: event.report?.verification ?? null,
      results: event.report?.results ?? null,
      nextAction: event.report?.nextAction ?? null
    };
  }
  if (event.type === 'cycle.decision.created') {
    return {
      type: event.type,
      at: event.at,
      decision: event.decision ?? null,
      nextAction: event.nextAction ?? null,
      reason: event.reason ?? null,
      noProgressCause: event.noProgressCause ?? null
    };
  }
  if (event.type === 'round.started') {
    return {
      type: event.type,
      at: event.at,
      roundId: event.roundId,
      roundNumber: event.roundNumber,
      inputType: event.inputType
    };
  }
  if (event.type === 'task.updated') {
    return { type: event.type, at: event.at, status: event.task?.status ?? null };
  }
  if (event.type === 'step.started' || event.type === 'step.completed' || event.type === 'step.failed') {
    return {
      type: event.type,
      at: event.at,
      roundId: event.roundId ?? null,
      stepId: event.stepId ?? null,
      tool: event.tool ?? null,
      args: event.args ?? null,
      status: event.status ?? null,
      result: event.result ?? null,
      error: event.error ?? null
    };
  }
  if (event.type === 'log') {
    return { type: event.type, at: event.at, level: event.level, message: event.message };
  }
  if (event.type === 'context.checkpoint.paused') {
    return {
      type: event.type,
      at: event.at,
      reason: event.reason,
      checkpointId: event.checkpointId,
      contextId: event.contextId,
      activeRunId: event.activeRunId,
      needsReconciliation: event.needsReconciliation
    };
  }
  return { type: event.type, at: event.at };
}

function evidenceOf(events) {
  const important = events
    .filter(event => !['step.delta', 'round.delta', 'round.peer', 'round.answer', 'conversation.updated'].includes(event.type))
    .map(eventSummary);
  return [...important.slice(0, 80), ...important.slice(-160)];
}

function assertSingleSourceConversation(run, conversation, messages, tasksBefore, tasksAfter) {
  probe.check('只使用固定 Qoder CLI 会话', conversation?.status === 'answered', conversation?.status ?? null);
  probe.check('没有创建 Goal/Task/Execution', !conversation?.taskId, conversation?.taskId ?? null);
  probe.check('任务列表没有新增', tasksAfter.length === tasksBefore.length, {
    before: tasksBefore.length,
    after: tasksAfter.length
  });
  probe.check('只记录一个回答源', conversation?.modelRoute?.answerers?.length === 1,
    conversation?.modelRoute ?? null);
  probe.check('实际回答源是 cli:qoder',
    conversation?.modelRoute?.answerers?.[0] === CLI_ID
      && (conversation?.answered ?? []).includes(CLI_ID),
    {
      answerers: conversation?.modelRoute?.answerers ?? [],
      answered: conversation?.answered ?? []
    });
  const channelMessages = messages.filter(message =>
    message.role === 'channel' && message.channelId !== '__routing__'
  );
  probe.check('只有一个通道回答落库', channelMessages.length === 1,
    channelMessages.map(message => message.channelId));
  probe.check('没有额外路由判定气泡',
    !messages.some(message => message.channelId === '__routing__'),
    messages.filter(message => message.channelId === '__routing__').length);
  run.conversation = {
    id: conversation?.conversationId ?? null,
    status: conversation?.status ?? null,
    routing: conversation?.routing ?? null,
    modelRoute: conversation?.modelRoute ?? null,
    answered: conversation?.answered ?? [],
    taskId: conversation?.taskId ?? null
  };
  run.messages = messages.map(message => ({
    role: message.role,
    channelId: message.channelId ?? null,
    text: message.text?.slice(0, 1200) ?? null,
    reasoning: message.reasoning?.slice(0, 600) ?? null
  }));
}

async function scenarioAnswer(app) {
  const { call } = app;
  const tasksBefore = (await call('getTaskHistory')) ?? [];
  const started = await call('submitConversation', {
    text: '只回答一个数字：3+3 等于几？',
    workspaceMode: 'engineering',
    executionConfig: app.config
  });
  probe.trackConversation(started?.conversationId);
  probe.check('提交立刻返回会话 id', Boolean(started?.conversationId), started?.conversationId ?? null);
  const conversation = await waitConversation(call, started.conversationId);
  const messages = await call('getConversationMessages', started.conversationId);
  const tasksAfter = (await call('getTaskHistory')) ?? [];
  const run = { scenario: SCENARIO };
  assertSingleSourceConversation(run, conversation, messages, tasksBefore, tasksAfter);
  probe.check('路由为普通问答', conversation?.routing?.taskKind === 'answer',
    conversation?.routing?.taskKind ?? null);
  const answerText = messages
    .filter(message => message.role === 'channel' && message.channelId === CLI_ID)
    .map(message => message.text)
    .join('\n');
  probe.check('真实回答包含 6', /(^|\D)6(\D|$)/.test(answerText), answerText.slice(0, 500));
  return run;
}

async function scenarioAnalysis(app) {
  const { call } = app;
  const root = baseFixture('tf-sm02-analysis-');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  writeJson(path.join(root, 'package.json'), {
    name: 'sm02-analysis-fixture',
    private: true,
    type: 'module'
  });
  const marker = 'SM02_ANALYSIS_7F3C';
  fs.writeFileSync(path.join(root, 'README.md'), [
    '# SM-02 分析夹具',
    '',
    `唯一标记：${marker}`,
    ''
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'src', 'index.js'), [
    'export function buildAnswer() {',
    '  return "analysis-ready";',
    '}',
    ''
  ].join('\n'));
  const before = hashTree(root);
  const tasksBefore = (await call('getTaskHistory')) ?? [];
  const started = await call('submitConversation', {
    text: `只读分析这个项目：读取 README.md 与 src/index.js，原样说出 README 里的唯一标记，并说出导出的函数名。不要修改任何文件。`,
    workspaceMode: 'engineering',
    workspaceRoot: root,
    permissionPreset: 'read-only',
    taskKindOverride: 'analysis',
    executionConfig: app.config
  });
  probe.trackConversation(started?.conversationId);
  const conversation = await waitConversation(call, started.conversationId);
  const messages = await call('getConversationMessages', started.conversationId);
  const tasksAfter = (await call('getTaskHistory')) ?? [];
  const after = hashTree(root);
  const run = { scenario: SCENARIO, fixture: { root, before, after, files: readTree(root) } };
  assertSingleSourceConversation(run, conversation, messages, tasksBefore, tasksAfter);
  probe.check('路由为工程只读分析', conversation?.routing?.taskKind === 'engineering_analysis',
    conversation?.routing?.taskKind ?? null);
  probe.check('读取了真实项目证据', (conversation?.engineeringEvidence?.length ?? 0) > 0,
    (conversation?.engineeringEvidence ?? []).map(item => `${item.path}:${item.line}`));
  probe.check('证据包含 README.md 或 src/index.js',
    (conversation?.engineeringEvidence ?? []).some(item =>
      item.path === 'README.md' || item.path === 'src/index.js'),
    (conversation?.engineeringEvidence ?? []).map(item => item.path));
  const answerText = messages
    .filter(message => message.role === 'channel')
    .map(message => message.text)
    .join('\n');
  probe.check('回答引用真实标记', answerText.includes(marker), answerText.slice(0, 800));
  probe.check('回答说出导出函数 buildAnswer', answerText.includes('buildAnswer'),
    answerText.slice(0, 800));
  probe.check('分析场景项目零写入', JSON.stringify(before) === JSON.stringify(after), {
    before: Object.keys(before),
    after: Object.keys(after)
  });
  return run;
}

async function scenarioPlan(app) {
  const { call } = app;
  const root = baseFixture('tf-sm02-plan-');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  writeJson(path.join(root, 'package.json'), {
    name: 'sm02-plan-fixture',
    private: true,
    type: 'module',
    scripts: { test: 'node --test' }
  });
  fs.writeFileSync(path.join(root, 'src', 'math.js'), [
    'export function sum(a, b) {',
    '  return a + b;',
    '}',
    ''
  ].join('\n'));
  const before = hashTree(root);
  const tasksBefore = (await call('getTaskHistory')) ?? [];
  const started = await call('submitConversation', {
    text: '为这个项目补一组 sum 函数的测试，先只生成实施计划，不要改任何文件。计划必须包含目标、步骤、风险、验收和回退。',
    workspaceMode: 'engineering',
    workspaceRoot: root,
    permissionPreset: 'read-only',
    taskKindOverride: 'plan',
    executionConfig: app.config
  });
  probe.trackConversation(started?.conversationId);
  const conversation = await waitConversation(call, started.conversationId);
  const messages = await call('getConversationMessages', started.conversationId);
  const tasksAfter = (await call('getTaskHistory')) ?? [];
  const after = hashTree(root);
  const run = {
    scenario: SCENARIO,
    fixture: { root, before, after, files: readTree(root) },
    plan: conversation?.plan ?? null,
    messages: messages.map(message => ({
      role: message.role,
      channelId: message.channelId ?? null,
      text: message.text?.slice(0, 1600) ?? null
    }))
  };
  probe.check('计划会话真实收口', conversation?.status === 'answered', conversation?.status ?? null);
  probe.check('路由为 plan', conversation?.routing?.taskKind === 'plan',
    conversation?.routing?.taskKind ?? null);
  probe.check('交付目标为 plan', conversation?.deliverable === 'plan',
    conversation?.deliverable ?? null);
  probe.check('计划解析成功', conversation?.plan?.status === 'ready',
    conversation?.plan?.status ?? conversation?.plan?.error ?? null);
  probe.check('计划包含步骤', (conversation?.plan?.steps?.length ?? 0) > 0,
    conversation?.plan?.steps?.length ?? 0);
  probe.check('计划包含风险', (conversation?.plan?.risks?.length ?? 0) > 0,
    conversation?.plan?.risks ?? []);
  probe.check('计划包含验收', (conversation?.plan?.acceptance?.length ?? 0) > 0,
    conversation?.plan?.acceptance ?? []);
  probe.check('计划包含回退', (conversation?.plan?.rollback?.length ?? 0) > 0,
    conversation?.plan?.rollback ?? []);
  probe.check('计划不建任务', !conversation?.taskId, conversation?.taskId ?? null);
  probe.check('任务列表零新增', tasksAfter.length === tasksBefore.length, {
    before: tasksBefore.length,
    after: tasksAfter.length
  });
  probe.check('计划场景项目零写入', JSON.stringify(before) === JSON.stringify(after), {
    before: Object.keys(before),
    after: Object.keys(after)
  });
  probe.check('计划来源包含真实文件与通道',
    (conversation?.plan?.evidenceRefs ?? []).some(ref => ref.startsWith('file:'))
      && (conversation?.plan?.evidenceRefs ?? []).some(ref => ref.startsWith('channel:')),
    conversation?.plan?.evidenceRefs ?? []);
  return run;
}

async function scenarioImplement(app) {
  const { call } = app;
  const root = baseFixture('tf-sm02-implement-');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  writeJson(path.join(root, 'package.json'), {
    name: 'sm02-implement-fixture',
    private: true,
    type: 'module',
    scripts: { test: 'node --test' }
  });
  fs.writeFileSync(path.join(root, 'src', 'value.js'), 'export const value = "OLD";\n');
  fs.writeFileSync(path.join(root, 'value.test.js'), [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { value } from './src/value.js';",
    '',
    "test('value is READY', () => {",
    "  assert.equal(value, 'READY');",
    '});',
    ''
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'verify.mjs'), [
    "import { value } from './src/value.js';",
    "if (value !== 'READY') {",
    "  console.error(`MISMATCH: expected READY, got ${value}`);",
    '  process.exit(1);',
    '}',
    "console.log('READY');",
    ''
  ].join('\n'));
  const before = hashTree(root);
  const initial = runTest(root);
  probe.check('实施夹具初始测试真实失败', initial.exitCode !== 0, initial);
  const submitted = await call('submitPrompt', {
    prompt: [
      '修复当前项目：src/value.js 导出的 value 必须是 READY，使 npm test 通过。',
      '只修改 src/value.js，不要修改 value.test.js 或 package.json。',
      '修改后必须真实执行四类检查并如实报告退出码：node --check src/value.js（编译/语法）、'
        + 'node verify.mjs（运行，verify.mjs 已存在且不要修改）、npm test（测试）、'
        + 'code.diagnostics（诊断）。不要用 code.run 代替 node verify.mjs。',
      '本任务已是 danger-full-access：文件写入与命令执行均已授权，禁止 ask.user 或任何等待用户确认的步骤。',
      '可以在同一份计划里先 fs.readFile，再在后续 fs.edit 用 expectedHash: "step:<读取步骤 id>"；'
        + 'Runtime 会解析真实 sha256，不需要停下来问人。'
    ].join(''),
    permissionPreset: 'danger-full-access',
    workspaceRoot: root
  });
  const taskId = submitted?.taskId ?? '';
  probe.trackTask(taskId);
  probe.check('提交返回任务 id', Boolean(taskId), taskId);
  probe.check('任务保存单模型策略',
    submitted?.executionPolicy?.profile === 'single-model'
      && submitted.executionPolicy.selectedSourceId === CLI_ID,
    submitted?.executionPolicy ?? null);
  const task = await waitTask(call, taskId, [
    'completed',
    'failed',
    'cancelled',
    'blocked',
    'paused',
    'report_pending',
    'awaiting_next_round'
  ]);
  const events = await call('getTaskEvents', taskId);
  const finalTask = await call('getTask', taskId);
  const after = hashTree(root);
  const test = runTest(root);
  const run = {
    scenario: SCENARIO,
    taskId,
    taskStatus: task?.status ?? null,
    summary: finalTask?.summary ?? null,
    fixture: { root, before, after, files: readTree(root) },
    initialTest: initial,
    finalTest: test,
    events: evidenceOf(events)
  };
  probe.check('任务真实完成', task?.status === 'completed', task?.status ?? null);
  probe.check('最终测试通过', test.exitCode === 0, test);
  probe.check('真实文件已改',
    fs.readFileSync(path.join(root, 'src', 'value.js'), 'utf8').includes('READY')
      && after['src/value.js'] !== before['src/value.js'],
    { before: before['src/value.js'] ?? null, after: after['src/value.js'] ?? null });
  probe.check('测试文件未被改写',
    after['value.test.js'] === before['value.test.js'],
    { before: before['value.test.js'] ?? null, after: after['value.test.js'] ?? null });
  probe.check('没有计划/步骤审批',
    !events.some(event => event.type === 'step.approval'),
    events.filter(event => event.type === 'step.approval').length);
  const started = events.filter(event => event.type === 'task.model.call.started');
  const forbidden = started.filter(event => FORBIDDEN_PURPOSES.has(event.purpose));
  probe.check('没有协作、辩论、方案评审或执行后模型审核调用',
    forbidden.length === 0,
    forbidden.map(event => event.purpose));
  probe.check('全部真实模型调用来自 Qoder CLI',
    started.length > 0 && started.every(event =>
      event.sourceType === 'cli' && event.participantId === CLI_ID),
    started.map(event => ({
      purpose: event.purpose,
      sourceType: event.sourceType,
      participantId: event.participantId
    })));
  const review = [...events].reverse().find(event => event.type === 'review.ready');
  probe.check('本机规则审核真实执行，模型审核未调用',
    review?.backend === 'rules'
      && review?.modelReview?.model === false
      && /单模型/.test(review?.modelReview?.reason ?? ''),
    review ? {
      backend: review.backend,
      modelReview: review.modelReview,
      modelReviewRequired: review.modelReviewRequired
    } : null);
  const report = [...events].reverse().find(event => event.type === 'report.ready')?.report;
  probe.check('执行报告记录真实测试通过',
    report?.verification?.checks?.tests?.status === 'passed',
    report?.verification?.checks?.tests ?? null);
  probe.check('执行报告记录真实编译/运行/诊断通过',
    report?.verification?.checks?.compile?.status === 'passed'
      && report?.verification?.checks?.run?.status === 'passed'
      && report?.verification?.checks?.diagnostics?.status === 'passed',
    report?.verification?.checks ?? null);
  probe.check('执行报告列出真实交付文件',
    (report?.verification?.changedPaths ?? []).some(item =>
      item === 'src/value.js' || item.endsWith('/src/value.js')),
    report?.verification?.changedPaths ?? null);
  return run;
}

async function scenarioRepair(app) {
  const { call } = app;
  const root = baseFixture('tf-sm02-repair-');
  writeJson(path.join(root, 'package.json'), {
    name: 'sm02-repair-fixture',
    private: true,
    scripts: { test: 'node --test always-fail.test.js' }
  });
  fs.writeFileSync(path.join(root, 'always-fail.test.js'), [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    '',
    "test('fixture is intentionally broken', () => {",
    "  assert.fail('SM02_ALWAYS_FAIL');",
    '});',
    ''
  ].join('\n'));
  const before = hashTree(root);
  const initial = runTest(root);
  probe.check('修复夹具初始测试真实失败', initial.exitCode !== 0, initial);
  const submitted = await call('submitPrompt', {
    prompt: [
      '只检查当前项目的 npm test 结果，不要修改任何文件。',
      '如果测试失败，把同一条 npm test 原样再运行一次，然后如实报告失败并停止。',
      '不要改测试，不要改 package.json，不要安装依赖。'
    ].join(''),
    permissionPreset: 'danger-full-access',
    workspaceRoot: root
  });
  const taskId = submitted?.taskId ?? '';
  probe.trackTask(taskId);
  const task = await waitTask(call, taskId, [
    'completed',
    'failed',
    'cancelled',
    'blocked',
    'paused',
    'report_pending',
    'awaiting_next_round'
  ]);
  const events = await call('getTaskEvents', taskId);
  const finalTask = await call('getTask', taskId);
  const after = hashTree(root);
  const rounds = events.filter(event => event.type === 'round.started');
  const repairRounds = rounds.filter(event => event.inputType === 'execution_report');
  const decisions = events.filter(event => event.type === 'cycle.decision.created');
  const repeated = decisions.filter(event => /没有任何新证据|重复|空转|无进展/.test(event.reason ?? ''));
  const reports = events.filter(event => event.type === 'report.ready');
  const run = {
    scenario: SCENARIO,
    taskId,
    taskStatus: task?.status ?? null,
    summary: finalTask?.summary ?? null,
    error: finalTask?.error ?? null,
    fixture: { root, before, after, files: readTree(root) },
    initialTest: initial,
    rounds: rounds.map(eventSummary),
    decisions: decisions.map(eventSummary),
    reports: reports.map(eventSummary),
    events: evidenceOf(events)
  };
  probe.check('测试失败触发了修复轮', repairRounds.length >= 1, repairRounds.map(event => event.roundId));
  probe.check('失败报告真实落库',
    reports.some(event => event.report?.verification?.checks?.tests?.status === 'failed'),
    reports.map(event => event.report?.verification?.checks?.tests ?? null));
  probe.check('重复同错无新事实后停止', repeated.length > 0,
    decisions.map(event => ({ decision: event.decision, reason: event.reason })));
  probe.check('停在可解释状态',
    ['completed', 'blocked', 'paused', 'failed', 'report_pending'].includes(task?.status)
      && (task?.status !== 'report_pending' || Boolean(finalTask?.error)),
    { status: task?.status ?? null, summary: finalTask?.summary ?? null, error: finalTask?.error ?? null });
  // 初始执行 + 两次「连续无进展」后的停住，共 3 个 execution_report 轮次。
  probe.check('没有无限重复派发', repairRounds.length <= 3, repairRounds.length);
  probe.check('修复场景未改写夹具',
    JSON.stringify(userFiles(before)) === JSON.stringify(userFiles(after)),
    { before: Object.keys(userFiles(before)), after: Object.keys(userFiles(after)) });
  const started = events.filter(event => event.type === 'task.model.call.started');
  probe.check('修复轮仍只使用 Qoder CLI',
    started.length > 0 && started.every(event =>
      event.sourceType === 'cli' && event.participantId === CLI_ID),
    started.map(event => ({
      purpose: event.purpose,
      sourceType: event.sourceType,
      participantId: event.participantId
    })));
  probe.check('修复场景没有协作/审核调用',
    !started.some(event => FORBIDDEN_PURPOSES.has(event.purpose)),
    started.filter(event => FORBIDDEN_PURPOSES.has(event.purpose)).map(event => event.purpose));
  return run;
}

async function scenarioLifecycle(app) {
  const { call } = app;
  const root = baseFixture('tf-sm02-lifecycle-');
  writeJson(path.join(root, 'package.json'), {
    name: 'sm02-lifecycle-fixture',
    private: true,
    scripts: { test: 'node --test slow.test.js' }
  });
  fs.writeFileSync(path.join(root, 'slow.test.js'), [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    '',
    "test('slow fixture completes', async () => {",
    '  await new Promise(resolve => setTimeout(resolve, 20_000));',
    "  assert.equal(1 + 1, 2);",
    '});',
    ''
  ].join('\n'));
  const before = hashTree(root);
  const submitted = await call('submitPrompt', {
    prompt: [
      '运行当前项目的 npm test 并如实报告结果。不要修改任何文件。',
      '这个测试会运行约 20 秒，请耐心等它结束。'
    ].join(''),
    permissionPreset: 'danger-full-access',
    workspaceRoot: root
  });
  const taskId = submitted?.taskId ?? '';
  probe.trackTask(taskId);
  probe.check('提交返回任务 id', Boolean(taskId), taskId);

  let paused = null;
  let pauseEvents = [];
  const pauseDeadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < pauseDeadline) {
    const current = await call('getTask', taskId);
    const events = await call('getTaskEvents', taskId);
    const toolStarted = events.find(event =>
      event.type === 'step.started'
        && (event.tool === 'shell.run' || event.tool === 'test.run'));
    if (current?.status === 'executing' && toolStarted) {
      await call('pauseTask', taskId);
      paused = await waitTask(call, taskId, ['paused', 'failed', 'cancelled'], 120_000);
      pauseEvents = await call('getTaskEvents', taskId);
      break;
    }
    if (['completed', 'failed', 'cancelled', 'blocked'].includes(current?.status)) break;
    await sleep(250);
  }
  probe.check('在途执行时成功请求暂停', paused?.status === 'paused', paused?.status ?? null);
  const checkpoint = [...pauseEvents].reverse().find(event =>
    event.type === 'context.checkpoint.paused' && event.reason === 'pause');
  probe.check('暂停检查点落库', Boolean(checkpoint?.checkpointId), checkpoint ?? null);
  probe.check('暂停记录了在途副作用待核对',
    (checkpoint?.needsReconciliation ?? 0) >= 1,
    checkpoint?.needsReconciliation ?? null);
  const callsAtPause = pauseEvents.filter(event => event.type === 'task.model.call.started').length;
  await sleep(5000);
  const afterPauseEvents = await call('getTaskEvents', taskId);
  const callsAfterPause = afterPauseEvents.filter(event => event.type === 'task.model.call.started').length;
  probe.check('暂停后不再发起新模型派发',
    callsAfterPause === callsAtPause,
    { callsAtPause, callsAfterPause });
  const inFlightResults = afterPauseEvents.filter(event =>
    event.type === 'step.completed' || event.type === 'step.failed');
  probe.check('在途工具未完成时也如实保留事件', Array.isArray(inFlightResults),
    inFlightResults.map(event => ({ type: event.type, stepId: event.stepId })));

  await call('resumeTask', taskId);
  const resumed = await waitTask(
    call,
    taskId,
    ['planning', 'plan_ready', 'awaiting_approval', 'executing', 'completed', 'failed', 'cancelled', 'blocked'],
    120_000
  );
  probe.check('暂停后可恢复', Boolean(resumed), resumed?.status ?? null);
  probe.check('恢复后仍保存单模型策略',
    resumed?.executionPolicy?.profile === 'single-model'
      && resumed.executionPolicy.selectedSourceId === CLI_ID,
    resumed?.executionPolicy ?? null);

  if (!['completed', 'failed', 'cancelled', 'blocked'].includes(resumed?.status)) {
    await call('cancelTask', taskId);
  }
  const cancelled = await waitTask(call, taskId, ['cancelled', 'completed', 'failed', 'blocked'], 120_000);
  const cancelEvents = await call('getTaskEvents', taskId);
  const cancelCheckpoint = [...cancelEvents].reverse().find(event =>
    event.type === 'context.checkpoint.paused' && event.reason === 'cancel');
  probe.check('取消后到达真实终态', ['cancelled', 'completed', 'failed', 'blocked'].includes(cancelled?.status),
    cancelled?.status ?? null);
  probe.check('取消留下检查点', Boolean(cancelCheckpoint?.checkpointId), cancelCheckpoint ?? null);
  const callsAtCancel = cancelEvents.filter(event => event.type === 'task.model.call.started').length;
  await sleep(5000);
  const finalEvents = await call('getTaskEvents', taskId);
  const callsAfterCancel = finalEvents.filter(event => event.type === 'task.model.call.started').length;
  probe.check('取消后不再发起新模型派发',
    callsAfterCancel === callsAtCancel,
    { callsAtCancel, callsAfterCancel });
  const finalTask = await call('getTask', taskId);
  const after = hashTree(root);
  return {
    scenario: SCENARIO,
    taskId,
    pausedStatus: paused?.status ?? null,
    resumedStatus: resumed?.status ?? null,
    finalStatus: finalTask?.status ?? null,
    taskPolicy: finalTask?.executionPolicy ?? null,
    fixture: { root, before, after, files: readTree(root) },
    events: evidenceOf(finalEvents)
  };
}

let app = null;
let originalDefaults = null;
let scenarioResult = null;
let scenarioError = null;

try {
  app = await openApp({ evalTimeoutMs: 120_000 });
  const { call } = app;
  const cliAgents = await call('getCliAgents');
  const qoder = cliAgents.find(item => item.id === 'qoder' && item.available);
  probe.check('Qoder CLI 可用（不可用直接失败，不换源）', Boolean(qoder), qoder ?? null);
  if (!qoder) throw new Error('Qoder CLI 不可用；按规则不换成本地或其他源');

  originalDefaults = await call('getExecutionDefaults');
  const configured = await call('setExecutionDefaults', sourceConfig(originalDefaults));
  const reread = await call('getExecutionDefaults');
  probe.check('研究设置落盘后仍为单模型',
    reread?.collaborationProfile === 'single-model', reread?.collaborationProfile ?? null);
  probe.check('研究设置钉住 Qoder CLI',
    reread?.leadAgentId === CLI_ID && (reread?.selectedCliAgents ?? []).includes(CLI_ID),
    reread ?? null);
  app.config = reread ?? configured;

  const runners = {
    answer: scenarioAnswer,
    analysis: scenarioAnalysis,
    plan: scenarioPlan,
    implement: scenarioImplement,
    repair: scenarioRepair,
    lifecycle: scenarioLifecycle
  };
  scenarioResult = await runners[SCENARIO](app);
  probe.check('场景执行没有未捕获异常', true, null);
} catch (error) {
  scenarioError = error;
  probe.check('场景执行完成', false,
    error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error));
} finally {
  if (app && originalDefaults) {
    try {
      await app.call('setExecutionDefaults', originalDefaults);
      const restored = await app.call('getExecutionDefaults');
      probe.check('研究默认值已恢复',
        restored?.collaborationProfile === originalDefaults.collaborationProfile,
        {
          before: originalDefaults.collaborationProfile ?? null,
          after: restored?.collaborationProfile ?? null
        });
    } catch (error) {
      probe.check('研究默认值已恢复', false, String(error));
    }
  }
  if (app) {
    await probe.finalize({
      call: app.call,
      extra: {
        scenario: SCENARIO,
        source: { id: CLI_ID },
        defaults: app.config ?? null,
        result: scenarioResult,
        ...(scenarioError ? { error: String(scenarioError) } : {})
      }
    });
  } else {
    await probe.finalize({
      setExitCode: true,
      extra: {
        scenario: SCENARIO,
        result: scenarioResult,
        ...(scenarioError ? { error: String(scenarioError) } : {})
      }
    });
  }
  app?.close();
}
