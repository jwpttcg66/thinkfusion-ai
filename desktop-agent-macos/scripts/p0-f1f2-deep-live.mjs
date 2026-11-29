/**
 * V4 P0-F1 + P0-F2 Deep 路径真机验证：一场真实设计类任务同时采集两条正向链。
 *
 * run1~run6 无 A04/A07 正向样本的根因是「计划形状」：run1 risky 里模型给出的是纯只读
 * 计划，被评 L0，高风险工具根本没进计划——触发逻辑没问题，是任务没把 L3 逼出来。
 * 本探针按 protocol.ts 规划规则 13 走正路：任务明确要求输出设计文档、不直接改代码，
 * 主导模型把 kind 设为 design → `assessCollaborationRisk` 判 L3（设计文档需要观点对照）
 * → 五段方案评审 + 允许辩论（L3 required）→ 执行后审核模型层 required。
 *
 * F1 判据（A04）：plan.debated status=completed（真辩题、辩论真完成），辩题来自主导模型
 * 五段（source=model），不认模板造题。
 * F2 判据（A07）：review.ready backend=model（独立模型审核真调用）→ review.disposition
 * → 统一决策（cycle.decision.created）吞入审核结论。
 * 若辩手凑不齐或环境不支持，跳过原因如实入册，不判系统缺陷。
 *
 * 用法（默认数据目录，AGENTS.md §10.2）：
 *   npm run dev:local                       # 先起 App，CDP 9333
 *   node scripts/p0-f1f2-deep-live.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connect, sleep } from './lib/cdp.mjs';

const ENDPOINT = process.env.CDP_ENDPOINT ?? 'http://127.0.0.1:9333/json';
const TIMEOUT_MS = Number(process.env.E2E_TIMEOUT_MS ?? 2700000);
// 设计文档的规划期是长静默（生成整份文档可以几分钟不吐 delta），停表必须比写任务宽得多。
const STALL_POLLS = Number(process.env.P0_STALL_POLLS ?? 300);
const READ_TIMEOUT_MS = Number(process.env.P0_READ_TIMEOUT_MS ?? 90000);
const ATTACH_TASK_ID = process.env.P0_F12_ATTACH ?? null;
const CLI_ID = process.env.P0_F12_CLI_ID ?? null;
const OUT_DIR = process.env.P0_F12_DIR
  ?? path.resolve('../docs/implementation/acceptance/v4-p0-flow-20261128/run-f1f2-deep');
const ROOT = process.env.P0_F12_WS ?? path.join(os.tmpdir(), 'tf-v4-p0-f12');

const PROMPT = [
  '为这个工程设计「格式化导出」能力，本轮只要设计文档，不要改任何代码：',
  '对比两个候选方案——方案 A：直接在 src/str.js 里加 toCsv/toMarkdown 函数；',
  '方案 B：新建 src/exporters/ 目录，按格式拆成独立导出器模块并在 index 注册。',
  '请输出完整设计文档（含两方案对比、推荐结论、理由、风险与实施要点清单），',
  '并就「单文件函数 vs 目录化模块」给出你的观点与分歧点。'
].join('');

function makeFixture() {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(path.join(ROOT, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ROOT, 'test'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'package.json'), JSON.stringify({
    name: 'p0-f12-fixture', private: true, type: 'module',
    scripts: { test: 'node --test' }
  }, null, 2) + '\n');
  fs.writeFileSync(path.join(ROOT, 'src', 'str.js'), [
    `export function capitalize(text) {`,
    `  return text.charAt(0).toUpperCase() + text.slice(1);`,
    `}`,
    `export function countWords(text) {`,
    `  return text.trim() ? text.trim().split(/\\s+/).length : 0;`,
    `}`,
    ``
  ].join('\n'));
  fs.writeFileSync(path.join(ROOT, 'test', 'str.test.js'), [
    `import test from 'node:test';`,
    `import assert from 'node:assert/strict';`,
    `import { capitalize, countWords } from '../src/str.js';`,
    ``,
    `test('capitalize 首字母大写', () => {`,
    `  assert.equal(capitalize('hello'), 'Hello');`,
    `});`,
    `test('countWords 统计词数', () => {`,
    `  assert.equal(countWords('a b'), 2);`,
    `});`,
    ``
  ].join('\n'));
  fs.writeFileSync(path.join(ROOT, 'README.md'), [
    '# 夹具工程',
    '',
    '## API',
    '',
    '- `capitalize(text)` 首字母大写',
    '- `countWords(text)` 统计词数',
    ''
  ].join('\n'));
  return ROOT;
}

function tally(events) {
  const of = type => events.filter(event => event.type === type);
  const debated = of('plan.debated');
  const reviews = of('review.ready');
  const decisions = of('cycle.decision.created');
  const last = events.at(-1)?.at ?? 0;
  const first = events[0]?.at ?? 0;
  return {
    planRounds: of('plan.ready').length,
    planInvalid: of('plan.invalid').length,
    planKinds: of('plan.ready').map(e => e.plan?.kind ?? null),
    planReviewProgress: of('plan.review.progress').map(e => ({
      stage: e.stage ?? e.phase ?? null, message: String(e.message ?? '').slice(0, 200)
    })),
    participantsSelected: of('model.participation.selected').map(e => ({
      selected: e.selected ?? e.members ?? null, skipped: e.skipped ?? null
    })),
    debate: {
      events: debated.length,
      completed: debated.filter(e => e.debate?.status === 'completed').length,
      skipped: debated.filter(e => e.debate?.status === 'skipped').length,
      skipReasons: debated.filter(e => e.debate?.status !== 'completed').map(e => e.debate?.skippedReason ?? ''),
      topics: debated.flatMap(e => e.debate?.topics ?? e.topics ?? []).map(t =>
        typeof t === 'string' ? t : String(t?.text ?? '')),
      topicSource: debated.map(e => e.debate?.source ?? e.source ?? null),
      conclusions: debated.filter(e => e.debate?.status === 'completed')
        .map(e => String(e.debate?.conclusion ?? e.debate?.summary ?? '').slice(0, 600)),
      // 辩题只从主导五段【辩题】段解析（index.ts planDebateBriefFromSummary），
      // 没有模板造题路径；「五段原文在且辩题非空」即来源为模型的证据。
      leadSummaryPresent: debated.filter(e => String(e.debate?.leadSummary ?? '').trim().length > 50).length
    },
    reviews: {
      total: reviews.length,
      byBackend: reviews.reduce((acc, e) => {
        acc[e.backend ?? 'unknown'] = (acc[e.backend ?? 'unknown'] ?? 0) + 1;
        return acc;
      }, {}),
      modelCalled: reviews.filter(e => e.modelReview?.model === true).length,
      modelReturned: reviews.filter(e => e.backend === 'model').length,
      modelSkipped: reviews.filter(e => e.modelReview?.model === false).length,
      skipReasons: reviews.filter(e => !e.modelReview?.model).map(e => e.reviewSkippedReason ?? e.modelReview?.reason ?? ''),
      issues: reviews.flatMap(e => (e.issueDetails ?? e.issues ?? []).map(i => String(i?.title ?? i?.message ?? i).slice(0, 200))),
      needsFix: reviews.filter(e => e.needsFix).length
    },
    dispositions: of('review.disposition').map(e => ({
      issueId: e.issueId, disposition: e.disposition, reason: String(e.reason ?? '').slice(0, 200)
    })),
    decisions: decisions.map(e => ({
      type: e.decisionType,
      nextAction: e.nextAction,
      reason: String(e.reason ?? '').slice(0, 300),
      requiresUser: e.requiresUser ?? null,
      riskLevel: e.riskLevel ?? null,
      evidenceRefs: e.evidenceRefs ?? []
    })),
    goalFit: of('task.completed').map(e => e.goalFit ?? e.report?.goalFit ?? null).filter(v => v !== null),
    steps: {
      started: of('step.started').length,
      completed: of('step.completed').length,
      failed: of('step.failed').length
    },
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
const sendOnce = (label, expression) => readChannel(label, expression, null, { retries: 1 });

fs.mkdirSync(OUT_DIR, { recursive: true });
const workspace = makeFixture();
console.log(`=== P0-F1+F2 设计任务 Deep 路径 @ ${workspace}`);

const run = {
  startedAt: new Date().toISOString(),
  endpoint: ENDPOINT,
  executionDefaults: {
    executionMode: defaults?.executionMode,
    debateMode: defaults?.debateMode ?? null,
    model: defaults?.model ?? defaults?.primaryModel ?? null,
    selectedCliAgents: CLI_ID ? [`cli:${CLI_ID}`] : defaults?.selectedCliAgents ?? null
  },
  prompt: PROMPT,
  permissionPreset: 'workspace-write',
  workspace,
  attachTaskId: ATTACH_TASK_ID,
  human: {
    planApprovals: [], stepApprovals: [], stepQuestions: [], clarifications: [],
    roundNudges: [], rechecks: [], repairs: []
  }
};
function flushRun() {
  run.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(OUT_DIR, 'f1f2-record.json'), JSON.stringify(run, null, 2));
}
process.on('exit', flushRun);

let taskId = ATTACH_TASK_ID;
if (!taskId) {
  const submitted = await readChannel('submitConversation', `window.agentAPI.submitConversation(${JSON.stringify({
    text: PROMPT,
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    workspaceMode: 'engineering',
    executionConfig: CLI_ID
      ? { ...defaults, executionMode: 'cloud', leadAgentId: undefined, selectedCloudModels: [], selectedCliAgents: [`cli:${CLI_ID}`] }
      : defaults,
    taskKindOverride: 'execution'
  })})`, null);
  taskId = submitted?.taskId;
}
assert.ok(taskId, `提交失败（通道故障：${channelFaults.join('、') || '无响应'}）`);
run.taskId = taskId;
console.log(`   taskId=${taskId}${ATTACH_TASK_ID ? '（attach 已有任务）' : ''}`);

const startedAt = Date.now();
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
const human = run.human;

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
    }
  }
  const task = await readChannel('getTask', `window.agentAPI.getTask(${JSON.stringify(taskId)})`, null);
  if (!task) {
    if (++taskFaults >= 5) { pollFault = `getTask 连续 ${taskFaults} 次读不到`; break; }
    continue;
  }
  taskFaults = 0;
  if (task.status === 'awaiting_clarification' && !handled.has('clarify')) {
    handled.add('clarify');
    await sendOnce('answerClarification', `window.agentAPI.answerClarification(${JSON.stringify({
      taskId, answer: '就按夹具工程现状设计，缺的信息你自己判断并在文档里说明。'
    })})`);
    human.clarifications.push(task.question ?? null);
  }
  // 只在 awaiting_approval 批：plan_ready 阶段评审管线自治运行，审批会被
  // 主进程刻意拒绝（「还在评审」≠「可以批准」），当触发点会把通道故障计数刷满。
  if (task.status === 'awaiting_approval') {
    const plan = [...events].reverse().find(e => e.type === 'plan.ready' && e.plan?.planId);
    if (plan?.plan?.planId && !approved.has(plan.plan.planId)) {
      // 评审未结束时批准会被拒：只有发送真的送达（非 null 回退）才记 approved，
      // 失败的下一轮轮询照旧重试。
      const ack = await sendOnce('approvePlan', `window.agentAPI.approvePlan(${JSON.stringify({
        taskId, roundId: plan.roundId, planId: plan.plan.planId, approved: true
      })})`);
      if (ack !== null) {
        approved.add(plan.plan.planId);
        human.planApprovals.push({ planId: plan.plan.planId, roundId: plan.roundId });
        console.log(`   批准计划 ${plan.plan.planId} kind=${plan.plan.kind}`);
      }
    }
  }
  if (task.status === 'awaiting_next_round' && human.roundNudges.length < 3) {
    const pushed = await sendOnce('continueWithUserInstruction', `window.agentAPI.continueWithUserInstruction(${JSON.stringify({
      taskId, instruction: '请按验收条件继续推进，把设计文档收尾；需要人来定的点在结论里写清楚。'
    })})`);
    human.roundNudges.push({ roundNumber: pushed?.roundNumber ?? null, gate: pushed?.gate ?? null });
    console.log(`   换手段开第 ${pushed?.roundNumber ?? '?'} 轮 gate=${pushed?.gate?.ok}`);
  }
  if (task.status === 'report_pending' && human.rechecks.length < 2) {
    const verdict = await sendOnce('recheckVerification', `(async () => { try { return await window.agentAPI.recheckVerification(${JSON.stringify(taskId)}) } catch (e) { return { thrown: String(e) } } })()`);
    human.rechecks.push(verdict ?? null);
    console.log(`   重判定 verified=${verdict?.verified}${verdict?.thrown ? ` thrown=${verdict.thrown.slice(0, 60)}` : ''}`);
    if (verdict && verdict.verified === false && human.repairs.length < 2) {
      const repaired = await sendOnce('resumeRepair', `(async () => { try { await window.agentAPI.resumeRepair(${JSON.stringify(taskId)}); return true } catch (e) { return String(e) } })()`);
      human.repairs.push(repaired);
      console.log(`   继续修复 → ${repaired === true ? '已开轮' : String(repaired).slice(0, 200)}`);
    }
  }
  if (['completed', 'failed', 'cancelled'].includes(task.status)) {
    terminal = task;
    break;
  }
  if (events.length === lastEventCount && task.status === lastStatus) stallPolls += 1;
  else { stallPolls = 0; lastEventCount = events.length }
  lastStatus = task.status;
  if (stallPolls >= STALL_POLLS) { stalled = true; break; }
}

const events = await readChannel('getTaskEvents(final)', `window.agentAPI.getTaskEvents(${JSON.stringify(taskId)})`, lastEvents);
const stats = tally(events);
run.terminalStatus = terminal?.status ?? (pollFault ? 'channel-fault' : stalled ? 'stalled' : 'timeout');
run.pollFault = pollFault;
run.channelFaults = [...channelFaults];
run.terminalError = terminal?.error ?? null;
run.finalSummary = terminal?.summary ?? null;
run.wallMs = Date.now() - startedAt;
run.eventCount = events.length;
run.tally = stats;
fs.writeFileSync(path.join(OUT_DIR, 'f1f2-events.json'), JSON.stringify(events, null, 2));
fs.writeFileSync(path.join(OUT_DIR, 'f1f2-record.json'), JSON.stringify(run, null, 2));

// F1：设计计划（kind=design）→ L3 → 真辩题（source=model）→ 辩论完成。
const f1 = {
  designPlanProduced: stats.planKinds.includes('design'),
  l3RiskSeen: stats.decisions.some(d => d.riskLevel === 'L3')
    || stats.planReviewProgress.some(p => String(p.message).includes('L3')),
  debateCompleted: stats.debate.completed > 0,
  topicsFromModel: stats.debate.topics.length > 0 && stats.debate.leadSummaryPresent > 0
};
// F2：独立模型审核真调用 → 处置 → 统一决策。
const f2 = {
  modelReviewCalled: stats.reviews.modelCalled > 0,
  modelReviewReturned: stats.reviews.modelReturned > 0,
  dispositionsEmitted: stats.dispositions.length > 0,
  decisionAfterReview: stats.decisions.length > 0
};
const f1Pass = f1.designPlanProduced && f1.debateCompleted && f1.topicsFromModel;
const f2Pass = f2.modelReviewReturned && f2.dispositionsEmitted && f2.decisionAfterReview;
run.f1 = f1;
run.f2 = f2;

console.log(`\n-> 终态 ${run.terminalStatus} · ${((run.wallMs ?? 0) / 1000).toFixed(1)}s · 事件 ${events.length}`);
console.log(`   计划 ${stats.planRounds} 轮 kind=${stats.planKinds.join(',') || '—'}（无效 ${stats.planInvalid}）`);
console.log(`   辩论：完成 ${stats.debate.completed} / 跳过 ${stats.debate.skipped} · 辩题 ${stats.debate.topics.length} 条（source=${stats.debate.topicSource.join(',') || '—'}）`);
for (const t of stats.debate.topics.slice(0, 5)) console.log(`     辩题：${t.slice(0, 80)}`);
if (stats.debate.skipReasons.length) console.log(`   辩论跳过原因：${stats.debate.skipReasons.join(' | ').slice(0, 300)}`);
console.log(`   审核 ${stats.reviews.total}（backend=${JSON.stringify(stats.reviews.byBackend)} · 模型 ${stats.reviews.modelCalled}）· 处置 ${stats.dispositions.length} 条`);
console.log(`   决策 ${stats.decisions.length} 条：${stats.decisions.map(d => `${d.type}/${d.nextAction}`).join(' → ') || '—'}`);
console.log(`   F1 判定：${JSON.stringify(f1)} => ${f1Pass ? 'PASS' : 'FAIL'}`);
console.log(`   F2 判定：${JSON.stringify(f2)} => ${f2Pass ? 'PASS' : 'FAIL'}`);
console.log(`\n报告 -> ${OUT_DIR}`);
cdp.close();
process.exit(f1Pass && f2Pass ? 0 : 1);
