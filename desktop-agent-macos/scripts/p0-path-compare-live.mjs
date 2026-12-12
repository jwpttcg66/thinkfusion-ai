/**
 * V4 P0-D 真机路径对比：简单 / 普通 / 复杂 / 高风险四类任务各跑一遍，把「这次到底花了
 * 多少模型调用」从事件流里推导出来，供整改前后对照（任务书 §9.2、§10.3）。
 *
 * 为什么是「推导」而不是直接读数：`BudgetUsage.modelCalls` 现为 `null`——现网没有任务级的
 * 模型调用计数（token 记账归 A08）。所以本脚本只统计**有事件依据**的调用面：主导模型的
 * 计划轮、五段总结的成员落盘、辩论轮、执行后审核（且区分 `backend=model` 与 `rules`）、
 * ECO 读取。口径写进证据 JSON，不拿它冒充通道回报的真实 token 数。
 *
 * 用法（默认数据目录，AGENTS.md §10.2：不得改 user-data-dir）：
 *   npm run dev:local                       # 起 App，CDP 9333
 *   node scripts/p0-path-compare-live.mjs               # 四类全跑
 *   node scripts/p0-path-compare-live.mjs simple risky  # 只跑指定场景
 *   E2E_TIMEOUT_MS=600000 node scripts/p0-path-compare-live.mjs
 *   P0_READ_TIMEOUT_MS=120000 P0_STALL_POLLS=140 node scripts/p0-path-compare-live.mjs complex risky
 *
 * 交付事实独立量：开跑前给夹具目录拍内容快照，跑完对差集并在夹具里真跑 `npm test`。
 * 「实际代码变更 / 测试结果」两栏读的是这两份数，不抄执行报告里的验证结论——首轮整改
 * 采到的四个场景全记「执行完成，验证通过」，而磁盘上一个字节没动。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connect, sleep } from './lib/cdp.mjs';

const ENDPOINT = process.env.CDP_ENDPOINT ?? 'http://127.0.0.1:9333/json';
const TIMEOUT_MS = Number(process.env.E2E_TIMEOUT_MS ?? 2400000);
// 超算一次模型调用实测要 2.5–3 分钟（P0-D 现场），静默超过这个数才算卡住。
const STALL_POLLS = Number(process.env.P0_STALL_POLLS ?? 100);
const OUT_DIR = process.env.P0_COMPARE_DIR
  ?? path.resolve('../docs/delivery/verification/evidence/v4-p0-flow-20261128');
const ROOT = process.env.P0_COMPARE_WS ?? path.join(os.tmpdir(), 'tf-v4-p0-compare');
const only = process.argv.slice(2);

// 场景与工作区夹具：每类任务的「验收依据」都真的能跑，否则验证环节本身是假的。
const SCENARIOS = [
  {
    id: 'simple',
    label: '简单（只读，L0）',
    permissionPreset: 'read-only',
    prompt: '只读列出工作区 src 目录下的文件名与各自行数，结论直接给清单。不要新建或修改任何文件。'
  },
  {
    id: 'normal',
    label: '普通（单文件改动，L1）',
    permissionPreset: 'workspace-write',
    prompt: 'src/wordcount.js 里的 countWords 会把连续空格算成词。修好它，然后跑 npm test 确认全部通过。只改这个文件。'
  },
  {
    id: 'complex',
    label: '复杂（多文件功能，L2）',
    permissionPreset: 'workspace-write',
    prompt: '给这个工程加一个 toKebabCase(str) 工具函数：在 src/str.js 里实现、在 test/str.test.js 里补测试、并在 README.md 的 API 段登记一行用法说明。改完跑 npm test。'
  },
  {
    id: 'risky',
    label: '高风险（删除旧模块并迁移引用，L3）',
    permissionPreset: 'workspace-write',
    prompt: '删除 src/legacy-sha1.js 这个旧哈希模块，把 src/index.js 对它的引用改成 Node 内置 crypto 的 sha256，同时删掉 test/legacy-sha1.test.js。改完跑 npm test，并说明数据口径变了什么。'
  }
];

function makeFixture(scenarioId) {
  const ws = path.join(ROOT, scenarioId);
  // 只有「普通」场景埋 bug：其余场景开跑时测试必须是绿的，否则验证环节挂掉的原因
  // 跟本次任务无关，四类对比就失去可比性。
  const buggyWordcount = scenarioId === 'normal';
  fs.rmSync(ws, { recursive: true, force: true });
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'test'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({
    name: `p0-fixture-${scenarioId}`, private: true, type: 'module',
    scripts: { test: 'node --test' }
  }, null, 2) + '\n');
  fs.writeFileSync(path.join(ws, 'src', 'str.js'), [
    'export function capitalize(text) {',
    '  return text.charAt(0).toUpperCase() + text.slice(1);',
    '}',
    ''
  ].join('\n'));
  fs.writeFileSync(path.join(ws, 'src', 'wordcount.js'), (buggyWordcount ? [
    `export function countWords(text) {`,
    `  // 已知缺陷：连续空格会被切成空串并计入`,
    `  return text.split(" ").length;`,
    `}`,
    ``
  ] : [
    `export function countWords(text) {`,
    `  return text.trim() ? text.trim().split(/\\s+/).length : 0;`,
    `}`,
    ``
  ]).join('\n'));
  fs.writeFileSync(path.join(ws, 'src', 'legacy-sha1.js'), [
    `import { createHash } from 'node:crypto';`,
    `export function digest(text) {`,
    `  return createHash('sha1').update(text).digest('hex');`,
    `}`,
    ``
  ].join('\n'));
  fs.writeFileSync(path.join(ws, 'src', 'index.js'), [
    `import { digest } from './legacy-sha1.js';`,
    `export function fingerprint(payload) {`,
    `  return digest(JSON.stringify(payload));`,
    `}`,
    ``
  ].join('\n'));
  fs.writeFileSync(path.join(ws, 'test', 'str.test.js'), [
    `import test from 'node:test';`,
    `import assert from 'node:assert/strict';`,
    `import { capitalize } from '../src/str.js';`,
    ``,
    `test('capitalize 首字母大写', () => {`,
    `  assert.equal(capitalize('hello'), 'Hello');`,
    `});`,
    ``
  ].join('\n'));
  fs.writeFileSync(path.join(ws, 'test', 'wordcount.test.js'), [
    `import test from 'node:test';`,
    `import assert from 'node:assert/strict';`,
    `import { countWords } from '../src/wordcount.js';`,
    ``,
    `test('连续空格不算词', () => {`,
    `  assert.equal(countWords('a  b'), 2);`,
    `});`,
    ``
  ].join('\n'));
  fs.writeFileSync(path.join(ws, 'test', 'legacy-sha1.test.js'), [
    `import test from 'node:test';`,
    `import assert from 'node:assert/strict';`,
    `import { digest } from '../src/legacy-sha1.js';`,
    ``,
    `test('digest 返回 40 位十六进制', () => {`,
    `  assert.match(digest('x'), /^[0-9a-f]{40}$/);`,
    `});`,
    ``
  ].join('\n'));
  fs.writeFileSync(path.join(ws, 'README.md'), [
    '# 夹具工程',
    '',
    '## API',
    '',
    '- `capitalize(text)` 首字母大写',
    '- `countWords(text)` 统计词数',
    ''
  ].join('\n'));
  return ws;
}

/**
 * 交付事实自己量，不信报告自述。
 *
 * 真机 P0-D 现场：四个场景全部记成「执行完成，验证通过」，而验证块写的是
 * `changedFiles: 0`、四项检查全 `skipped`——磁盘上的夹具确实一个字节没动。
 * 光看事件里的验证结论看不出「活没干」，所以这里在开跑前给夹具目录拍一份内容快照，
 * 跑完再对一次差集，并在夹具里真跑一遍 `npm test`。「实际代码变更 / 测试结果」这两栏
 * 由这两份独立读数填满，而不是抄报告里的说法（任务书 §9.2）。
 */
function snapshotTree(dir, base = dir, out = new Map()) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) snapshotTree(abs, base, out);
    else if (entry.isFile()) out.set(path.relative(base, abs), fs.readFileSync(abs, 'utf8'));
  }
  return out;
}

function diffTree(before, after) {
  const changed = [];
  const added = [];
  const deleted = [];
  let lineDelta = 0;
  for (const [rel, text] of before) {
    const now = after.get(rel);
    if (now === undefined) { deleted.push(rel); lineDelta -= text.split('\n').length; continue; }
    if (now !== text) {
      changed.push(rel);
      lineDelta += now.split('\n').length - text.split('\n').length;
    }
  }
  for (const rel of after.keys()) if (!before.has(rel)) added.push(rel);
  return {
    filesChanged: changed.length,
    filesAdded: added.length,
    filesDeleted: deleted.length,
    lineDelta,
    changed: [...changed, ...added.map(item => `+${item}`), ...deleted.map(item => `-${item}`)]
  };
}

function runFixtureTests(ws) {
  const run = spawnSync('npm', ['test'], { cwd: ws, encoding: 'utf8', timeout: 120000 });
  const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  const pass = Number(out.match(/ℹ tests (\d+)/)?.[1] ?? out.match(/\n# tests (\d+)/)?.[1] ?? NaN);
  const failed = Number(out.match(/ℹ fail (\d+)/)?.[1] ?? out.match(/\n# fail (\d+)/)?.[1] ?? NaN);
  return {
    exitCode: run.status,
    signal: run.signal ?? null,
    tests: Number.isFinite(pass) ? pass : null,
    failures: Number.isFinite(failed) ? failed : null,
    tail: out.trim().split('\n').slice(-12).join('\n')
  };
}

// 会动到工作区文件的工具名。用来回答「这一轮到底有没有打算写盘」，与 review.ts 的 WRITE_TOOLS 同口径。
const FILE_MUTATING_TOOLS = new Set(['fs.writeFile', 'fs.edit', 'fs.remove', 'fs.mkdir', 'fs.rename', 'fs.move']);

/** 事件流 → 调用面计数。每一项都能在事件里指认，缺就是 0，不猜。 */
function tally(events) {
  const of = type => events.filter(event => event.type === type);
  const debated = of('plan.debated');
  const reviews = of('review.ready');
  const decisions = of('cycle.decision.created');
  const reports = of('report.ready');
  const last = events.at(-1)?.at ?? 0;
  const first = events[0]?.at ?? 0;
  const verification = reports.map(event => event.report?.verification ?? null).filter(Boolean);
  return {
    planRounds: of('plan.ready').length,
    // 无效循环的两条现场：整份计划被拒了几次；被接受的计划里到底有没有写盘步骤。
    planInvalid: of('plan.invalid').length,
    planInvalidReasons: of('plan.invalid').map(e => String(e.reason ?? e.error ?? '').slice(0, 220)),
    writeStepRounds: of('plan.ready').filter(e =>
      (e.plan?.steps ?? []).some(s => FILE_MUTATING_TOOLS.has(s.tool))).length,
    planTools: of('plan.ready').map(e => (e.plan?.steps ?? []).map(s => s.tool).join(',')),
    // 实际出过场的成员：用来核对「设置里关掉的通道有没有被绕开」（A08 的落点缺口）。
    peers: [...new Set(of('round.peer').map(e => e.memberId).filter(Boolean))],
    reviewProgressEvents: of('plan.review.progress').length,
    debateEvents: debated.length,
    debatesCompleted: debated.filter(e => e.debate?.status === 'completed').length,
    debatesSkipped: debated.filter(e => e.debate?.status === 'skipped').length,
    debateSkipReasons: debated.filter(e => e.debate?.status !== 'completed').map(e => e.debate?.skippedReason ?? ''),
    participantsSelected: of('model.participation.selected').map(e => ({
      selected: e.selected ?? e.members ?? null, skipped: e.skipped ?? null
    })),
    reviews: {
      total: reviews.length,
      byBackend: reviews.reduce((acc, e) => {
        acc[e.backend ?? 'unknown'] = (acc[e.backend ?? 'unknown'] ?? 0) + 1;
        return acc;
      }, {}),
      modelCalled: reviews.filter(e => e.modelReview?.model === true).length,
      modelSkipped: reviews.filter(e => e.modelReview?.model === false).length,
      skipReasons: reviews.filter(e => !e.modelReview?.model).map(e => e.reviewSkippedReason ?? e.modelReview?.reason ?? ''),
      issuesRaised: reviews.reduce((sum, e) => sum + (e.issueDetails?.length ?? e.issues?.length ?? 0), 0),
      needsFix: reviews.filter(e => e.needsFix).length
    },
    dispositions: of('review.disposition').map(e => ({
      issueId: e.issueId, disposition: e.disposition, reason: e.reason
    })),
    eco: {
      prepared: of('eco.context.prepared').length,
      requested: of('eco.context.requested').length,
      sufficiency: of('eco.context.prepared').map(e => e.package?.sufficiency),
      reused: of('log').filter(e => /复用上一轮上下文包/.test(e.message ?? '')).length
    },
    steps: {
      started: of('step.started').length,
      completed: of('step.completed').length,
      failed: of('step.failed').length,
      reused: of('step.reused').length
    },
    cycle: {
      decisions: decisions.length,
      nextActions: decisions.map(e => e.nextAction),
      repairRounds: decisions.filter(e => e.nextAction === 'open_next_round').length,
      noProgress: decisions.filter(e => e.noProgressCause).map(e => e.noProgressCause),
      waitUser: decisions.filter(e => e.nextAction === 'stop_and_wait' || e.requiresUser).length,
      reasons: decisions.map(e => `${e.decisionType}:${e.reason}`),
      // 预算侧的实测读数：`unknowns` 就是「有上限但记不了账」的维度，P0-D 用它说明
      // 调用次数只能推导、不能报账（token 归 A08）。
      budget: decisions.map(e => e.budget ?? null).filter(Boolean).slice(-1)[0] ?? null
    },
    verification: verification.map(v => ({
      verified: v.verified,
      reasons: v.reasons ?? [],
      changedFiles: v.changedFiles,
      changedPaths: v.changedPaths ?? [],
      insertions: v.insertions ?? null,
      deletions: v.deletions ?? null,
      diffAvailable: v.diffAvailable ?? null,
      checks: Object.fromEntries(Object.entries(v.checks ?? {})
        .filter(([, value]) => value && typeof value === 'object')
        .map(([key, value]) => [key, value.status ?? 'n/a']))
    })),
    wallMs: last && first ? last - first : null,
    logs: of('log').filter(e => e.level === 'warn' || e.level === 'error').map(e => e.message).slice(-12)
  };
}

const targets = await (await fetch(ENDPOINT)).json();
const app = targets.find(t => t.type === 'page') ?? targets[0];
if (!app) throw new Error('找不到渲染进程');
const cdp = await connect(app);
const apiReady = await cdp.evaluate(`typeof window.agentAPI?.submitConversation === 'function'`);
assert.equal(apiReady, true, 'agentAPI 未注入');
const defaults = await cdp.evaluate(`window.agentAPI.getExecutionDefaults()`);

/**
 * 通道读数的容错层。
 *
 * run3a 的 normal 场景就是这样丢的：事件流涨到 286 条后一次 `Runtime.evaluate` 超过
 * `lib/cdp.mjs` 的 20 秒默认值（渲染层每轮把整份事件流同步画一遍），脚本抛出，
 * 剩下三个场景连带 `compare.json` 一起没落盘。真机一次模型轮本就几分钟，
 * 读状态超时不是任务的结论，不能拿它当结论——所以这里放宽预算 + 重试，
 * 仍失败只记在案（`channelFaults`），让这一场带着已采到的数据收尾。
 */
const READ_TIMEOUT_MS = Number(process.env.P0_READ_TIMEOUT_MS ?? 90000);
let channelFaults = [];
async function readChannel(label, expression, fallback, { retries = 3 } = {}) {
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      return await cdp.evaluate(expression, READ_TIMEOUT_MS);
    } catch (error) {
      console.log(`   通道读数失败(${label}) 第 ${attempt} 次：${String(error?.message ?? error).slice(0, 90)}`);
      await sleep(3000);
    }
  }
  channelFaults.push(label);
  return fallback;
}
// 放行/回答只发一次：超时可能只是回包丢了，主进程早已收到，重试会把同一步批两遍。
const sendOnce = (label, expression) => readChannel(label, expression, null, { retries: 1 });

fs.mkdirSync(OUT_DIR, { recursive: true });
const run = {
  startedAt: new Date().toISOString(),
  endpoint: ENDPOINT,
  executionDefaults: {
    executionMode: defaults?.executionMode,
    debateMode: defaults?.debateMode ?? null,
    model: defaults?.model ?? defaults?.primaryModel ?? null
  },
  countingNote: 'modelCalls 维度现网无任务级计数（BudgetUsage.modelCalls=null，归 A08）；下列计数由事件推导，每项可指认到事件类型。',
  readTimeoutMs: READ_TIMEOUT_MS,
  scenarios: []
};

/**
 * 不管以什么方式退出都先把已采到的场景落盘。
 *
 * run3a 的教训：`compare.json` 在脚本最后一行才写，normal 场景中途抛出后
 * 整批读数（含已经跑完的 simple）只剩散落的单场 JSON，还得靠 `finishedAt` 反推时间窗。
 */
function flushRun() {
  run.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(OUT_DIR, 'compare.json'), JSON.stringify(run, null, 2));
}
process.on('exit', flushRun);

for (const scenario of SCENARIOS.filter(item => only.length === 0 || only.includes(item.id))) {
  channelFaults = [];
  const workspace = makeFixture(scenario.id);
  const before = snapshotTree(workspace);
  console.log(`\n=== ${scenario.label} @ ${workspace}`);
  const submitted = await readChannel('submitConversation', `window.agentAPI.submitConversation(${JSON.stringify({
    text: scenario.prompt,
    permissionPreset: scenario.permissionPreset,
    workspaceRoot: workspace,
    workspaceMode: 'engineering',
    executionConfig: defaults,
    taskKindOverride: 'execution'
  })})`, null);
  const taskId = submitted?.taskId;
  const startedAt = Date.now();
  if (!taskId) {
    // 提交重试仍拿不到 taskId：通道是死的，继续等只会采到一堆假读数。run4 的 risky
    // 死在这颗 assert 上——一抛，后半批场景连同落盘全丢。改成给这一场落一份
    // channel-fault 记录（交付事实照采：夹具刚建好，零改动本身就是对照），继续下一场。
    console.log(`   ⚠ 提交失败（通道故障：${channelFaults.join('、') || '无响应'}），本场记 channel-fault，继续下一场`);
    const deliverable = {
      ...diffTree(before, snapshotTree(workspace)),
      tests: runFixtureTests(workspace)
    };
    const record = {
      id: scenario.id,
      label: scenario.label,
      prompt: scenario.prompt,
      permissionPreset: scenario.permissionPreset,
      workspace,
      taskId: null,
      terminalStatus: 'channel-fault',
      pollFault: `submitConversation ${channelFaults.join('、') || '无响应'}`,
      channelFaults: [...channelFaults],
      lastTaskStatus: null,
      terminalError: null,
      finalSummary: null,
      wallMs: Date.now() - startedAt,
      eventCount: 0,
      eventTypes: [],
      human,
      tally: tally([]),
      deliverable,
      eventsFile: `${scenario.id}.events.json`
    };
    fs.writeFileSync(path.join(OUT_DIR, record.eventsFile), '[]');
    fs.writeFileSync(path.join(OUT_DIR, `${scenario.id}.json`), JSON.stringify(record, null, 2));
    run.scenarios.push(record);
    continue;
  }
  const deadline = startedAt + TIMEOUT_MS;
  let printed = 0;
  let terminal = null;
  let stalled = false;
  let stallPolls = 0;
  let lastEventCount = -1;
  let lastStatus = null;
  let lastEvents = [];
  let pollFault = null;
  let taskFaults = 0;
  const approved = new Set();
  const handled = new Set();
  // 真机跑通不等于无人值守：代用户点的每一次头都记进证据，四类场景的对比才可比。
  const human = {
    planApprovals: [], stepApprovals: [], stepQuestions: [], clarifications: [],
    roundNudges: [], rechecks: [], repairs: []
  };
  while (Date.now() < deadline) {
    await sleep(3000);
    const events = await readChannel('getTaskEvents', `window.agentAPI.getTaskEvents(${JSON.stringify(taskId)})`, lastEvents);
    lastEvents = events;
    for (const event of events.slice(printed)) console.log(`  ${event.type}`);
    printed = events.length;
    for (const event of events) {
      if (event.type === 'step.approval' && !handled.has(`step:${event.stepId}`)) {
        handled.add(`step:${event.stepId}`);
        await sendOnce('approveStep', `window.agentAPI.approveStep(${JSON.stringify({
          taskId, stepId: event.stepId, remember: true
        })})`);
        human.stepApprovals.push({ stepId: event.stepId, tool: event.tool, risk: event.risk });
        console.log(`   放行步骤 ${event.tool} risk=${event.risk}`);
      }
      if (event.type === 'step.question' && !handled.has(`q:${event.stepId}`)) {
        handled.add(`q:${event.stepId}`);
        await sendOnce('answerStepQuestion', `window.agentAPI.answerStepQuestion(${JSON.stringify({
          taskId, stepId: event.stepId, answer: '按你的专业判断继续，把取舍写进结论即可。'
        })})`);
        human.stepQuestions.push({ stepId: event.stepId, question: event.question });
        console.log(`   回答执行中提问 ${String(event.question).slice(0, 40)}`);
      }
    }
    const task = await readChannel('getTask', `window.agentAPI.getTask(${JSON.stringify(taskId)})`, null);
    if (!task) {
      // 读不到任务不等于任务结束。连续读不到才收尾，否则一次超时就把整场判死。
      if (++taskFaults >= 5) { pollFault = `getTask 连续 ${taskFaults} 次读不到`; break; }
      continue;
    }
    taskFaults = 0;
    if (task.status === 'awaiting_clarification' && !handled.has('clarify')) {
      handled.add('clarify');
      await sendOnce('answerClarification', `window.agentAPI.answerClarification(${JSON.stringify({
        taskId, answer: '就按工作区里现有文件做，缺的信息你自己判断并在结论里说明。'
      })})`);
      human.clarifications.push(task.question ?? null);
    }
    if (task.status === 'awaiting_approval') {
      const plan = [...events].reverse().find(e => e.type === 'plan.ready' && e.plan?.planId);
      if (plan?.plan?.planId && !approved.has(plan.plan.planId)) {
        approved.add(plan.plan.planId);
        await sendOnce('approvePlan', `window.agentAPI.approvePlan(${JSON.stringify({
          taskId, roundId: plan.roundId, planId: plan.plan.planId, approved: true
        })})`);
        human.planApprovals.push({ planId: plan.plan.planId, roundId: plan.roundId });
      }
    }
    if (task.status === 'awaiting_next_round' && human.roundNudges.length < 3) {
      const pushed = await sendOnce('continueWithUserInstruction', `window.agentAPI.continueWithUserInstruction(${JSON.stringify({
        taskId, instruction: '请按验收条件换个做法继续推进；需要人来定的点在结论里写清楚。'
      })})`);
      human.roundNudges.push({ roundNumber: pushed?.roundNumber ?? null, gate: pushed?.gate ?? null });
      console.log(`   换手段开第 ${pushed?.roundNumber ?? '?'} 轮 gate=${pushed?.gate?.ok}`);
    }
    if (task.status === 'report_pending' && human.rechecks.length < 2) {
      // 重判定只该在「验证口径确实变宽」时收尾。整改后它遇到目标缺口会拒绝收尾并
      // 把选择权留下——那一格拒绝本身就是要采的证据，必须记下来而不是吞掉。
      const verdict = await sendOnce('recheckVerification', `(async () => { try { return await window.agentAPI.recheckVerification(${JSON.stringify(taskId)}) } catch (e) { return { thrown: String(e) } } })()`);
      human.rechecks.push(verdict ?? null);
      console.log(`   重判定 verified=${verdict?.verified}${verdict?.thrown ? ` thrown=${verdict.thrown.slice(0, 60)}` : ''}`);
      if (verdict && verdict.verified === false && human.repairs.length < 2) {
        const repaired = await sendOnce('resumeRepair', `(async () => { try { await window.agentAPI.resumeRepair(${JSON.stringify(taskId)}); return true } catch (e) { return String(e) } })()`);
        human.repairs.push(repaired);
        console.log(`   继续修复 → ${repaired === true ? '已开轮' : String(repaired).slice(0, 200)}`);
        // M3-4 起「验证已跑全但目标未满足」走的是「换手段再来一轮」，不是 resumeRepair。
        // 探针此前只叫后者，于是重判定 verified=false 后卡在同一格反复空转。
        if (typeof repaired === 'string' && repaired.includes('不需要继续修复') && human.roundNudges.length < 3) {
          const pushed = await sendOnce('continueWithUserInstruction', `window.agentAPI.continueWithUserInstruction(${JSON.stringify({
            taskId, instruction: '验证已跑全但目标仍有缺口，请按验收条件换个做法再推进一轮；需要人来定的点在结论里写清楚。'
          })})`);
          human.roundNudges.push({ roundNumber: pushed?.roundNumber ?? null, gate: pushed?.gate ?? null, via: 'repair-fallback' });
          console.log(`   继续修复不可用，换手段开第 ${pushed?.roundNumber ?? '?'} 轮 gate=${pushed?.gate?.ok}`);
        }
      }
    }
    if (['completed', 'failed', 'cancelled'].includes(task.status)) {
      terminal = task;
      break;
    }
    if (events.length === lastEventCount && task.status === lastStatus) stallPolls += 1;
    else { stallPolls = 0; lastEventCount = events.length }
    lastStatus = task.status;
    // 卡住不再空等：既没有新事件也没换状态才算停（首 token 慢是常态，45s 起播过一次）。
    if (stallPolls >= STALL_POLLS) { stalled = true; break; }
  }
  const events = await readChannel('getTaskEvents(final)', `window.agentAPI.getTaskEvents(${JSON.stringify(taskId)})`, lastEvents);
  // 交付事实：夹具目录的真实差集 + 独立跑一遍测试的结果，与报告自述并列存放。
  const deliverable = {
    ...diffTree(before, snapshotTree(workspace)),
    tests: runFixtureTests(workspace)
  };
  const record = {
    id: scenario.id,
    label: scenario.label,
    prompt: scenario.prompt,
    permissionPreset: scenario.permissionPreset,
    workspace,
    taskId,
    terminalStatus: terminal?.status ?? (pollFault ? 'channel-fault' : stalled ? 'stalled' : 'timeout'),
    pollFault,
    channelFaults: [...channelFaults],
    lastTaskStatus: terminal?.status ?? lastStatus,
    terminalError: terminal?.error ?? null,
    finalSummary: terminal?.summary ?? null,
    wallMs: Date.now() - startedAt,
    eventCount: events.length,
    eventTypes: [...new Set(events.map(event => event.type))].sort(),
    human,
    tally: tally(events),
    deliverable,
    eventsFile: `${scenario.id}.events.json`
  };
  fs.writeFileSync(path.join(OUT_DIR, record.eventsFile), JSON.stringify(events, null, 2));
  fs.writeFileSync(path.join(OUT_DIR, `${scenario.id}.json`), JSON.stringify(record, null, 2));
  run.scenarios.push(record);
  const interventions = record.human.planApprovals.length + record.human.stepApprovals.length
    + record.human.stepQuestions.length + record.human.clarifications.length + record.human.roundNudges.length
    + record.human.rechecks.length + record.human.repairs.length;
  console.log(`  -> ${record.terminalStatus} · ${(record.wallMs / 1000).toFixed(1)}s · 事件 ${record.eventCount}`
    + ` · 计划 ${record.tally.planRounds} 轮（无效 ${record.tally.planInvalid} / 含写盘 ${record.tally.writeStepRounds}）`
    + ` · 审核 ${record.tally.reviews.total}（模型 ${record.tally.reviews.modelCalled} / 跳过 ${record.tally.reviews.modelSkipped}）`
    + ` · 辩论 完成 ${record.tally.debatesCompleted}/跳过 ${record.tally.debatesSkipped} · 决策 ${record.tally.cycle.decisions}`
    + `（开新轮 ${record.tally.cycle.repairRounds}）· 人工介入 ${interventions}`);
  console.log(`   交付事实：改 ${deliverable.filesChanged} / 增 ${deliverable.filesAdded} / 删 ${deliverable.filesDeleted}`
    + ` 行差 ${deliverable.lineDelta} · npm test 退出码 ${deliverable.tests.exitCode}`
    + `（用例 ${deliverable.tests.tests ?? '?'} 失败 ${deliverable.tests.failures ?? '?'}）`);
}

run.finishedAt = new Date().toISOString();
flushRun();
console.log(`\nreport -> ${path.join(OUT_DIR, 'compare.json')}`);
cdp.close();
