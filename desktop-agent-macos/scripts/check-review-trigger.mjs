/**
 * ADR 0012 / 任务书 §5.4：方案评审的**触发**在编排器里到底怎么落地。
 *
 * `check-plan-review.mjs` 测的是纯函数判定（该不该评审）。这一组测判定接上流水线之后：
 * 不评审时整段不跑——尤其 ECO 不能在门禁之前读工程文件，否则 `off` 与低风险任务
 * 照样为一形式化评审付一次上下文重建的钱（2026-11-28 真机：L0 计划评审 5744ms，
 * 其中 ECO 读取占大头，而这次评审本身是白跑的）。
 * 另一条：评审 ≠ 辩论。L1 升级出来的评审只写五段、不派辩手，但五段照写，
 * 主导模型给出的辩题仍留在记录里——不能因为不派辩手就谎报「没有分歧」。
 *
 * Run with: npm run test:review-trigger
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { AgentStore } from '../out-test/main/store.js';
import { TaskManager } from '../out-test/main/task-manager.js';
import { AgentOrchestrator } from '../out-test/main/orchestrator.js';
import { buildEngineeringContextPackage } from '../out-test/shared/eco.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-review-trigger-'));
const workspace = path.join(dir, 'ws');
fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
fs.writeFileSync(path.join(workspace, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
const store = new AgentStore(path.join(dir, 'agent-store.json'));
let events = [];

// 与主进程同口径：转发给界面的事件同时进 Journal，ECO 复用判定读的就是这份事件流。
function emit(event) {
  events.push(event);
  store.appendEvent(event.taskId
    ? { ...event, eventId: `ev_${String(events.length)}`, runId: event.taskId }
    : event);
}
const tasks = new TaskManager(store, emit);

function fresh() {
  events = [];
}

function orchestrator(debatePlan) {
  return new AgentOrchestrator({
    tasks,
    store,
    adapter: () => ({ cancelWait: () => {} }),
    emit,
    dbPath: () => path.join(dir, 'journal.json'),
    debatePlan
  });
}

function step(id, tool, args) {
  return { id, tool, args, description: `${tool} ${id}` };
}

const PLANS = {
  // L0：纯只读两步
  readOnly: {
    title: '读代码', description: '只看不改', kind: 'implementation',
    steps: [step('s1', 'fs.list', { path: '.' }), step('s2', 'fs.readFile', { path: 'src/a.ts' })],
    completion: { condition: '说明清楚' }
  },
  // L1：单文件写入 + 测试（评审都不该跑）
  write: {
    title: '改一个文件', description: '写 src/a.ts 并跑测试', kind: 'implementation',
    steps: [step('s1', 'fs.writeFile', { path: 'src/a.ts', content: 'x' }), step('s2', 'test.run', { command: 'npm test' })],
    completion: { condition: '测试通过' }
  },
  // L2：写入铺开
  multiWrite: {
    title: '改四个文件', description: '批量改造并验证', kind: 'implementation',
    steps: [
      step('s1', 'fs.writeFile', { path: 'src/a.ts', content: 'x' }),
      step('s2', 'fs.writeFile', { path: 'src/b.ts', content: 'x' }),
      step('s3', 'fs.writeFile', { path: 'src/c.ts', content: 'x' }),
      step('s4', 'fs.writeFile', { path: 'src/d.ts', content: 'x' }),
      step('s5', 'test.run', { command: 'npm test' })
    ],
    completion: { condition: '测试通过' }
  },
  // L3：高风险工具
  danger: {
    title: '删文件', description: '删除旧模块', kind: 'implementation',
    steps: [step('s1', 'fs.remove', { path: 'src/a.ts' }), step('s2', 'test.run', { command: 'npm test' })],
    completion: { condition: '文件已删除且测试通过' }
  }
};

function taskWith(planDebate) {
  return tasks.create({
    prompt: '触发验收', permissionPreset: 'workspace-write', workspaceRoot: workspace, planDebate
  }).taskId;
}

function calling(ids) {
  const calls = [];
  const fn = async input => {
    calls.push(input);
    return { status: 'completed', participants: ids, topics: [], summary: '【结论】可以执行', at: Date.now() };
  };
  return { calls, fn };
}

function runReview(taskId, planShape, debatePlan, planId = 'p1') {
  return orchestrator(debatePlan).reviewPlanWithDebate(taskId, 'r1', {
    planId, taskId, roundId: 'r1', plan: { id: planId, ...planShape }
  });
}

test('auto + L0：整段跳过——不读 ECO、不调评审能力，返回可读的跳过原因', async () => {
  fresh();
  const { calls, fn } = calling(['m1']);
  const debate = await runReview(taskWith('auto'), PLANS.readOnly, fn);
  assert.equal(debate.status, 'skipped');
  assert.match(debate.skippedReason, /L0/);
  assert.equal(calls.length, 0, '不评审就不能调用评审能力');
  assert.equal(events.some(event => event.type === 'eco.context.prepared'), false,
    'ECO 必须在评审门禁之后，否则跳过评审也白读一遍工程上下文');
  assert.equal(events.some(event => event.type === 'plan.review.progress'), false);
});

test('off + L3：高风险也按用户设置关闭，并点名哪些检查没关', async () => {
  fresh();
  const { calls, fn } = calling(['m1']);
  const debate = await runReview(taskWith('off'), PLANS.danger, fn);
  assert.equal(debate.status, 'skipped');
  assert.match(debate.skippedReason, /设置关闭/);
  assert.match(debate.skippedReason, /权限检查/);
  assert.match(debate.skippedReason, /执行结果验证/);
  assert.equal(calls.length, 0);
  assert.equal(events.some(event => event.type === 'eco.context.prepared'), false);
});

test('auto + L1 有验收条件：不评审（规则审核与执行验证负责收口）', async () => {
  fresh();
  const { fn } = calling(['m1']);
  const debate = await runReview(taskWith('auto'), PLANS.write, fn);
  assert.equal(debate.status, 'skipped');
  assert.match(debate.skippedReason, /L1/);
});

test('auto + L2：评审真的跑起来，带 ECO 证据与 debateRequired=true', async () => {
  fresh();
  const { calls, fn } = calling(['m1', 'm2', 'm3']);
  const debate = await runReview(taskWith('auto'), PLANS.multiWrite, fn);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].debateRequired, true);
  assert.ok(calls[0].signal instanceof AbortSignal, '评审必须拿到任务停止信号');
  assert.equal(calls[0].signal.aborted, false);
  assert.ok(Array.isArray(calls[0].ecoEvidence), 'ECO 证据要以材料身份交给评审');
  assert.equal(debate.status, 'completed');
  const prepared = events.filter(event => event.type === 'eco.context.prepared').at(-1);
  assert.ok(prepared?.package, '评审跑起来就必须留下上下文包事件');
  // §2 不得静默减员：三个候选成员要么派出去、要么在进度里说得出为什么没派。
  assert.ok(events.some(event => event.type === 'model.participation.selected'));
});

test('on + L0：用户意图优先，评审照跑；但评审不等于辩论由判定给出', async () => {
  fresh();
  const { calls, fn } = calling(['m1']);
  await runReview(taskWith('on'), PLANS.readOnly, fn);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].debateRequired, true, 'on 是用户显式开启完整流水线');
});

test('方案评审正常结束后释放任务停止信号，不泄漏 AbortController', async () => {
  fresh();
  const { fn } = calling(['m1']);
  const o = orchestrator(fn);
  const taskId = taskWith('on');
  await o.reviewPlanWithDebate(taskId, 'r1', {
    planId: 'p1', taskId, roundId: 'r1', plan: { id: 'p1', ...PLANS.readOnly }
  });
  assert.equal(o.taskAbortControllers.size, 0);
});

test('任务取消会真正 abort 在途五段评审，且不留下新信号', async () => {
  fresh();
  let seenSignal;
  let release;
  const fn = async input => {
    seenSignal = input.signal;
    return new Promise(resolve => { release = resolve; });
  };
  const o = orchestrator(fn);
  const taskId = taskWith('on');
  tasks.transition(taskId, 'planning');
  const pending = o.reviewPlanWithDebate(taskId, 'r1', {
    planId: 'p1', taskId, roundId: 'r1', plan: { id: 'p1', ...PLANS.readOnly }
  });
  const deadline = Date.now() + 2000;
  while (!seenSignal && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(seenSignal instanceof AbortSignal);
  await o.cancel(taskId);
  assert.equal(seenSignal.aborted, true);
  release({ status: 'completed', participants: ['m1'], topics: [], summary: '【结论】可以执行', at: Date.now() });
  await pending;
  assert.equal(o.taskAbortControllers.size, 0);
});

test('未接入评审能力时不假装评审过：skippedReason 点名「未经评审」', async () => {
  fresh();
  const debate = await runReview(taskWith('auto'), PLANS.multiWrite, undefined);
  assert.equal(debate.status, 'skipped');
  assert.match(debate.skippedReason, /没有接入辩论能力/);
});

test('评审能力已接入但没有可用成员时必须失败关闭，不能跳过后续审批', async () => {
  fresh();
  await assert.rejects(
    () => runReview(taskWith('auto'), PLANS.multiWrite, async () => null),
    /没有可用成员|未经评审/
  );
});
test('web 规划源不占评审参与者名额，实际评审只记录模型/CLI', async () => {
  fresh();
  const taskId = tasks.create({
    prompt: '网页主导的工程评审', permissionPreset: 'workspace-write', workspaceRoot: workspace,
    planDebate: 'auto', debateAgentIds: ['web:chatgpt', 'm1']
  }).taskId;
  const { calls, fn } = calling(['m1']);
  await runReview(taskId, PLANS.multiWrite, fn);
  const selected = events.filter(event => event.type === 'model.participation.selected').at(-1);
  assert.deepEqual(selected?.participants.map(item => item.participantId), ['m1']);
  assert.deepEqual(calls[0].debateAgentIds, ['m1']);
});
test('ECO 复用：上一轮的包没过期就沿用，不重读已核验的文件', async () => {
  fresh();
  const taskId = taskWith('auto');
  const goalVersion = tasks.get(taskId).goalVersion;
  const previous = buildEngineeringContextPackage({
    workId: taskId,
    stage: 'planning',
    role: 'architect',
    architectureSummary: '上一轮已核验的工程上下文',
    goalVersion,
    resources: [{
      resourceId: 'f:a.ts', kind: 'file', pathOrLabel: 'src/a.ts',
      verified: true, factClass: 'verified_fact', digest: 'deadbeef', size: 20
    }],
    repository: { workingTreeState: 'bound' },
    now: Date.now() - 1000
  });
  assert.equal(previous.sufficiency, 'sufficient', '前置条件：上一轮的包确实够用');
  emit({ type: 'eco.context.prepared', at: Date.now() - 900, taskId, package: previous });
  const before = events.filter(event => event.type === 'eco.context.requested').length;

  const { fn } = calling(['m1', 'm2']);
  await runReview(taskId, PLANS.multiWrite, fn);

  const prepared = events.filter(event => event.type === 'eco.context.prepared').at(-1);
  assert.equal(prepared.package.contextVersion, previous.contextVersion,
    '复用就得不抬版本：抬了版本等于对外宣称重读过上下文');
  assert.equal(prepared.package.contextPackageId, previous.contextPackageId);
  assert.equal(events.filter(event => event.type === 'eco.context.requested').length, before,
    '包够用就不该再发补充读取请求');
  assert.ok(events.some(event =>
    event.type === 'log' && /复用上一轮上下文包/.test(event.message ?? '')
  ), '复用这件事要对用户可见，不能悄悄换一份包');
});

test('包过期时明确作废后重建，不静默沿用旧证据', async () => {
  fresh();
  const taskId = taskWith('auto');
  const staleGoal = tasks.get(taskId).goalVersion + 3;
  const previous = buildEngineeringContextPackage({
    workId: taskId, stage: 'planning', role: 'architect',
    architectureSummary: '旧目标的上下文', goalVersion: staleGoal,
    resources: [{ resourceId: 'f:a.ts', kind: 'file', pathOrLabel: 'src/a.ts', verified: true, factClass: 'verified_fact' }],
    now: Date.now() - 1000
  });
  emit({ type: 'eco.context.prepared', at: Date.now() - 900, taskId, package: previous });

  const { fn } = calling(['m1', 'm2']);
  await runReview(taskId, PLANS.multiWrite, fn);

  const invalidated = events.filter(event => event.type === 'eco.context.invalidated').at(-1);
  assert.ok(invalidated, '过期必须发作废事件，否则界面还以为是同一份证据');
  assert.match(invalidated.reason, /目标版本/);
  const prepared = events.filter(event => event.type === 'eco.context.prepared').at(-1);
  assert.notEqual(prepared.package.contextPackageId, previous.contextPackageId);
});

// 编排器的「跳过也留痕」是 §8 的硬要求：界面上要答得出这次计划有没有被评审过。
// 这一段走完整计划轮代价太大（要假适配器与完整 Runtime 报告），按仓库既有做法
// 直接锁住调用点的结构：无条件 emit + 把判定结果透传给评审能力。
test('跳过也留痕：plan.debated 无条件发出，debateRequired 透传给评审能力', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const source = readFileSync(join(root, 'src/main/orchestrator.ts'), 'utf8');
  const callAt = source.indexOf('const debate = await this.reviewPlanWithDebate(');
  assert.ok(callAt > 0, '计划轮收尾处应当调用 reviewPlanWithDebate');
  // 窗口要罩住评审后的两条收尾：完全权限直接执行，人工档才 transition。
  // 两条分支都必须在自动批准/等待人工之前设置 approvalOpenedAt。
  // 计划收尾后又加了「单模型高风险计划恢复人工审批」分支，窗口要覆盖到
  // 最后的 else；原来的 2200 字会把人工档截断在半句上。
  const after = source.slice(callAt, callAt + 5000);
  assert.match(after, /type: 'plan\.debated'/, '评审结果（含 skipped）必须落事件');
  assert.match(
    after,
    /if \(planGate\.autoApprovePlan && !seededWork\.blocked\) \{[\s\S]*?approvalOpenedAt: Date\.now\(\)[\s\S]*?autoApprovePlan\(/,
    '完全权限的直达执行也要从评审结束起算审批窗'
  );
  assert.match(
    after,
    /else \{[\s\S]*?transition\(taskId, 'awaiting_approval'[\s\S]*?approvalOpenedAt: Date\.now\(\)/,
    '人工审批档必须在门开之后设置审批窗，避免评审耗时吃掉窗口'
  );
  assert.doesNotMatch(after, /if \(debate\)/, '返回类型已不是 null，不该再有条件留痕');
  assert.match(source, /debateRequired: decision\.debateRequired/, '评审/辩论解耦的判定要传到能力入口');
  // ECO 读取只能出现在评审门禁之后（reviewRequired 为假就先 return）。
  const gate = source.indexOf('if (!decision.reviewRequired)');
  const ecoRead = source.indexOf('const previous = projectEcoFromEvents(');
  const ecoPrepared = source.indexOf("type: 'eco.context.prepared'");
  assert.ok(gate > 0 && ecoRead > gate && ecoPrepared > ecoRead,
    '评审门禁必须先于 ECO：先判要不要评审，再决定读不读工程上下文');
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

/**
 * 设置开关要真能走到判定里（2026-11-28 真机缺口）：
 * 工程任务提交链路以前没读 `config.debateMode`，界面也只有 auto/on 两项——
 * 存了 off 的用户会被悄悄改回 on，设置看着能点其实从不生效。
 */
test('评审开关的两端接线：提交链路读设置、界面留得住 off、不辩时五段仍记录', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const index = readFileSync(join(root, 'src/main/index.ts'), 'utf8');
  const panel = readFileSync(join(root, 'src/renderer/src/components/ResearchPanel.tsx'), 'utf8');
  assert.match(index, /planDebate: config\?\.debateMode \?\? 'auto'/);
  assert.match(index, /if \(!debateRequired\)/, '评审不等于辩论：不派辩手时要有明确出口');
  // 不辩不等于没分歧：主导模型提出的辩题仍要留在五段原文里，界面上说得出为什么没辩。
  assert.match(index, /按风险判定只做方案评审、不派辩手/);
  for (const mode of ['auto', 'on', 'off']) {
    assert.ok(panel.includes(`value="${mode}"`), `评审档位少了 ${mode}，存了 off 会被改回 on`);
  }
});
