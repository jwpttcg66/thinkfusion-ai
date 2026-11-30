/**
 * V2.1 D-03 + ADR 0012：方案评审辩论的判据。
 *
 * 这一组测的是产品决定，不是模型质量：什么计划值得辩、辩什么、辩完怎么读。
 * 两条底线要能被断言：
 * 1. 辩论不改执行语义——辩出「应该写 3 个文件」也不会让只读授权变成可写。
 * 2. 评审/辩论是可选开销——`off` 与 `auto` 的低风险档必须真的不花这次模型调用，
 *    而权限检查、安全检查、计划校验、验收条件、执行结果验证不在可关闭范围内。
 *
 * Run with: npm run test:plan-review
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  approvalWindowExpired,
  assessPlanComplexity,
  checkPlanCapabilities,
  planDecompositionWarning,
  planDebateBriefFromSummary,
  planDebateTopics,
  planReviewBudget,
  planReviewQuestion,
  planReviewRounds,
  shouldReviewPlan,
  summarizePlanDebate,
  topicsFromLeadSummary
} from '../out-test/main/engineering/plan-review.js';

function plan(steps, condition = '测试通过') {
  return {
    id: 'p1',
    title: '给 utils 增加一个函数',
    description: '新增 formatBytes 并补测试',
    steps,
    completion: { condition }
  };
}

const readOnlyPlan = plan([
  { id: 's1', tool: 'fs.list', args: { path: '.' } },
  { id: 's2', tool: 'fs.readFile', args: { path: 'src/utils.ts' } }
]);

const writePlan = plan([
  { id: 's1', tool: 'fs.readFile', args: { path: 'src/utils.ts' } },
  { id: 's2', tool: 'fs.writeFile', args: { path: 'src/utils.ts', content: 'x', overwrite: true, expectedHash: 'a'.repeat(64) } },
  { id: 's3', tool: 'test.run', args: { command: 'npm test' } }
]);

/** L2：写入面铺开了（≥3 处），影响范围需要评审。 */
const multiWritePlan = plan([
  { id: 's1', tool: 'fs.writeFile', args: { path: 'a.ts', content: 'x' } },
  { id: 's2', tool: 'fs.writeFile', args: { path: 'b.ts', content: 'x' } },
  { id: 's3', tool: 'fs.writeFile', args: { path: 'c.ts', content: 'x' } },
  { id: 's4', tool: 'fs.writeFile', args: { path: 'd.ts', content: 'x' } },
  { id: 's5', tool: 'test.run', args: { command: 'npm test' } }
]);

/** L3：删文件属高风险工具，即使只有一步。 */
const dangerPlan = plan([
  { id: 's1', tool: 'fs.remove', args: { path: 'src/legacy.ts' } },
  { id: 's2', tool: 'fs.readFile', args: { path: 'src/legacy.ts' } }
]);

/** 复杂但不危险：12 步纯读取，风险仍是 L0——步数多只推复杂度轴，不推风险（≥9 的旧长度条款会在这份计划上误判 L2）。 */
const longReadOnlyPlan = plan(
  Array.from({ length: 12 }, (_, i) => ({ id: `s${String(i + 1)}`, tool: 'fs.readFile', args: { path: `src/f${String(i)}.ts` } }))
);

/** L2 长度条款的真样本：1 处写入 + 12 步，门禁齐全（带 test.run、写了完成条件）。 */
const longSingleWritePlan = plan([
  { id: 'w1', tool: 'fs.writeFile', args: { path: 'src/utils.ts', content: 'x' } },
  ...Array.from({ length: 10 }, (_, i) => ({ id: `r${String(i + 1)}`, tool: 'fs.readFile', args: { path: `src/f${String(i)}.ts` } })),
  { id: 't1', tool: 'test.run', args: { command: 'npm test' } }
]);

/** L1 兜底档的真样本（run5 complex 真机）：只读摸底 + 基线 test.run，写盘 0，
 *  主族 test、6 步 → 落进「无写入但主族非 code.read」的 L1 分支。 */
const readOnlyTestRunPlan = plan([
  { id: 's1', tool: 'fs.tree', args: { path: '.', maxDepth: 3, maxEntries: 200 } },
  { id: 's2', tool: 'fs.readFile', args: { path: 'package.json' } },
  { id: 's3', tool: 'fs.readFile', args: { path: 'README.md' } },
  { id: 's4', tool: 'fs.readFile', args: { path: 'test/str.test.js' } },
  { id: 's5', tool: 'fs.readFile', args: { path: 'src/str.js' } },
  { id: 's6', tool: 'test.run', args: { command: 'npm test' } }
]);

test('L1 兜底档（写盘 0、主族 test）的跳过理由不得谎称「小范围写入」', () => {
  // 2026-11-29 run5 complex 真机：这份计划写盘 0，plan.debated 的 skippedReason
  // 却是写死的「L1 小范围写入且验收条件已写明」——跳过留痕变成假陈述，
  // 「因为什么跳过」不可核对（ADR 0012 第 3 条）。理由必须引用真实 risk.reasons。
  const decision = shouldReviewPlan('auto', readOnlyTestRunPlan);
  assert.equal(decision.riskLevel, 'L1');
  assert.equal(decision.reviewRequired, false);
  assert.equal(decision.debateRequired, false);
  assert.match(decision.skippedReason ?? '', /主族 test/, '跳过理由要写出真实的定级依据');
  assert.doesNotMatch(decision.skippedReason ?? '', /小范围写入/, '写盘 0 的计划不得被留痕成「有写入」');
});

/** L1 但说不清范围：数据类读取需要核对结果集。 */
const dataPlan = plan([
  { id: 's1', tool: 'sqlite.query', args: { path: 'db.sqlite', sql: 'SELECT * FROM users LIMIT 50' } },
  ...Array.from({ length: 5 }, (_, i) => ({ id: `r${String(i)}`, tool: 'fs.readFile', args: { path: `src/f${String(i)}.ts` } }))
]);

/** L1 且验收条件空着：完成后无从判定，必须先看一眼。 */
const unconditionedWritePlan = {
  ...writePlan,
  completion: { condition: '' }
};

test('门禁：改文件且没有任何能观察结果的动作，点名「不会标已验证」', () => {
  const gate = checkPlanCapabilities(plan([
    { id: 's1', tool: 'fs.edit', args: { path: 'src/a.ts', oldString: 'a', newString: 'b' } }
  ]));
  assert.equal(gate.family, 'code.change');
  assert.equal(gate.missing.length, 1);
  assert.match(gate.missing[0], /不会标已验证/);
  assert.doesNotMatch(gate.missing[0], /test\.run/, '不该把某一种工具写成唯一验证手段');
});

test('门禁：改文件且用 shell.run 真编译 + 断言，不拦', () => {
  const gate = checkPlanCapabilities(plan([
    { id: 's1', tool: 'fs.writeFile', args: { path: 'src/App.java', content: 'x' } },
    { id: 's2', tool: 'shell.run', args: { command: 'javac -d out src/App.java && out=$(java -cp out App) && [ "$out" = "hello" ]' } }
  ]));
  assert.equal(gate.family, 'code.change');
  assert.deepEqual(gate.missing, []);
});

test('门禁：改文件且跑测试就通过', () => {
  const gate = checkPlanCapabilities(writePlan);
  assert.equal(gate.family, 'code.change');
  assert.deepEqual(gate.missing, []);
});

test('门禁：改界面没有截屏或构建检查要提醒', () => {
  const gate = checkPlanCapabilities(plan([
    { id: 's1', tool: 'fs.edit', args: { path: 'src/renderer/src/App.tsx', oldString: 'a', newString: 'b' } }
  ]));
  assert.ok(gate.missing.some(item => item.includes('界面')));
});

test('门禁：SQL 没有 LIMIT 要提醒，带 LIMIT 或聚合查询放行', () => {
  const unbounded = checkPlanCapabilities(plan([
    { id: 's1', tool: 'sqlite.query', args: { path: 'db.sqlite', sql: 'SELECT * FROM users' } }
  ]));
  assert.equal(unbounded.family, 'data');
  assert.ok(unbounded.missing.some(item => item.includes('LIMIT')));

  for (const sql of ['SELECT * FROM users LIMIT 20', 'SELECT count(*) FROM users', 'PRAGMA table_info(users)']) {
    const gate = checkPlanCapabilities(plan([{ id: 's1', tool: 'sqlite.query', args: { path: 'db.sqlite', sql } }]));
    assert.deepEqual(gate.missing, [], sql);
  }
});

test('门禁：只读计划不拦，主族是 code.read', () => {
  const gate = checkPlanCapabilities(readOnlyPlan);
  assert.equal(gate.family, 'code.read');
  assert.deepEqual(gate.missing, []);
});

test('off 关的是可选评审：说得出是设置关的，并点名哪些检查没被关掉', () => {
  const decision = shouldReviewPlan('off', dangerPlan);
  assert.equal(decision.reviewRequired, false);
  assert.equal(decision.debateRequired, false);
  assert.match(decision.skippedReason ?? '', /设置关闭/);
  // 任务书 §5.1：关闭评审不得顺带关掉权限/安全/计划校验/验收条件/结果验证。
  assert.match(decision.skippedReason ?? '', /权限检查/);
  assert.match(decision.skippedReason ?? '', /执行结果验证/);
  assert.equal(checkPlanCapabilities(dangerPlan).missing.length > 0, true, '门禁与评审模式无关，off 时照样报缺判据');
});

test('auto：简单只读 L0 不评审、不辩论，不再为一次形式化评审烧掉五段', () => {
  const decision = shouldReviewPlan('auto', readOnlyPlan);
  assert.equal(decision.riskLevel, 'L0');
  assert.equal(decision.reviewRequired, false);
  assert.equal(decision.debateRequired, false);
  assert.match(decision.skippedReason ?? '', /L0/);
});

test('auto：单文件写入 L1 默认不评审；缺验收条件才升级，且升级只到评审不到辩论', () => {
  const plain = shouldReviewPlan('auto', writePlan);
  assert.equal(plain.riskLevel, 'L1');
  assert.equal(plain.reviewRequired, false);
  assert.equal(plain.debateRequired, false);

  // 完成条件没写：完成后无从判定 → 评审看一眼，但不派辩手。
  const noCondition = shouldReviewPlan('auto', unconditionedWritePlan);
  assert.equal(noCondition.riskLevel, 'L1');
  assert.equal(noCondition.reviewRequired, true);
  assert.equal(noCondition.debateRequired, false);
  assert.match(noCondition.reasons.join('；'), /完成条件未写明/);

  // 数据类：结果集范围需要核对。
  const data = shouldReviewPlan('auto', dataPlan);
  assert.equal(data.reviewRequired, true);
  assert.equal(data.debateRequired, false);
});

test('auto：多文件写入 L2 与高风险 L3 才进入评审并允许辩论', () => {
  const multi = shouldReviewPlan('auto', multiWritePlan);
  assert.equal(multi.riskLevel, 'L2');
  assert.equal(multi.reviewRequired, true);
  assert.equal(multi.debateRequired, true);

  const danger = shouldReviewPlan('auto', dangerPlan);
  assert.equal(danger.riskLevel, 'L3');
  assert.equal(danger.reviewRequired, true);
  assert.equal(danger.debateRequired, true);
});

test('on 是用户意图：只读计划也走五段，但辩题仍由模型定', () => {
  const decision = shouldReviewPlan('on', readOnlyPlan);
  assert.equal(decision.reviewRequired, true);
  assert.equal(decision.debateRequired, true);
  assert.match(decision.reasons.join('；'), /结论\/一致\/分歧\/存疑\/辩题/);
  assert.match(decision.reasons.join('；'), /仍由模型/);
  // 评审开不开由系统判，辩题是什么绝不从计划结构编造。
  assert.deepEqual(planDebateTopics(writePlan), []);
});

test('复杂度是另一根轴：长只读计划复杂度高、风险仍 L0，不因此评审', () => {
  assert.equal(assessPlanComplexity(longReadOnlyPlan).level, 'medium');
  const decision = shouldReviewPlan('auto', longReadOnlyPlan);
  assert.equal(decision.complexityLevel, 'medium');
  assert.equal(decision.riskLevel, 'L0');
  assert.equal(decision.reviewRequired, false);
});

test('auto：长度条款只在确有写入时抬 L2——12 步只读不抬，1 写入 + 12 步才抬', () => {
  // 先确认这份样本走的是长度条款而不是门禁条款：门禁齐全（test.run 在、完成条件写了）。
  assert.deepEqual(checkPlanCapabilities(longSingleWritePlan).missing, []);
  const longWrite = shouldReviewPlan('auto', longSingleWritePlan);
  assert.equal(longWrite.riskLevel, 'L2');
  assert.equal(longWrite.reviewRequired, true);
  assert.match(longWrite.reasons.join('；'), /写入 1 \/ 共 12 步/);
});

test('判定依据要能被逐条回查：风险、复杂度、门禁、策略都进 evidenceRefs', () => {
  const refs = shouldReviewPlan('auto', multiWritePlan).evidenceRefs;
  assert.ok(refs.includes('risk=L2'));
  assert.ok(refs.includes('complexity=high'));
  assert.ok(refs.includes('plan.completion=written'));
  assert.ok(refs.some(item => item.startsWith('policy.debate=')));
  assert.ok(refs.some(item => item.startsWith('gate.family=')));
});

test('议题只从主导五段【辩题】解析，与知识问答一致', () => {
  const summary = [
    '【结论】计划可以完成 hello 输出。',
    '【一致】需要写文件并运行。',
    '【分歧】是否先跑测试。',
    '【存疑】没有。',
    '【辩题】',
    '1. 覆盖 utils 是否必要？',
    '2. 测试命令是否够验？'
  ].join('\n');
  assert.deepEqual(topicsFromLeadSummary(summary), [
    '覆盖 utils 是否必要？',
    '测试命令是否够验？'
  ]);
  const brief = planDebateBriefFromSummary(writePlan, summary);
  assert.equal(brief.source, 'model');
  assert.equal(brief.leadSummary, summary);
  assert.equal(brief.topics.length, 2);
  assert.match(brief.expressTarget, /五段结论中的议题/);
});

test('五段写「无」辩题：不编造辩论', () => {
  const summary = [
    '【结论】计划足够。',
    '【一致】步骤清楚。',
    '【分歧】没有。',
    '【存疑】没有。',
    '【辩题】无'
  ].join('\n');
  assert.deepEqual(topicsFromLeadSummary(summary), []);
  const brief = planDebateBriefFromSummary(writePlan, summary);
  assert.equal(brief.source, 'none');
  assert.equal(brief.topics.length, 0);
});

test('辩题段写「无」、存疑有内容：也不辩论', () => {
  const summary = [
    '【结论】计划可以执行。',
    '【一致】步骤清楚。',
    '【分歧】没有。',
    '【存疑】观点A未附实际执行输出与退出码，不能作为已验证证据。',
    '【辩题】无。'
  ].join('\n');
  assert.deepEqual(topicsFromLeadSummary(summary), []);
  const brief = planDebateBriefFromSummary(writePlan, summary);
  assert.equal(brief.source, 'none');
  assert.equal(brief.topics.length, 0);
});

test('辩题段整段缺失时才用存疑兜底', () => {
  const summary = [
    '【结论】计划可以执行。',
    '【一致】步骤清楚。',
    '【分歧】没有。',
    '【存疑】没有实际命令输出，无法证明跑过。'
  ].join('\n');
  assert.deepEqual(topicsFromLeadSummary(summary), ['核实：没有实际命令输出，无法证明跑过。']);
});

test('生产五段汇总接入任务调用账本，失败也留下一次调用', () => {
  const index = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');
  const lead = index.slice(index.indexOf('const leadAsk = buildPlanReviewLeadAsk'), index.indexOf('const brief = planDebateBriefFromSummary'));
  assert.match(lead, /recordModelCall\(/);
  assert.match(lead, /Promise\.race\(/);
  assert.match(lead, /任务已取消或暂停/);
  assert.match(lead, /purpose: 'plan_review_lead'/);
  assert.match(lead, /describe:[\s\S]*usage:/);
});

test('五段提示词不写死网页源；主导模型失败要停任务而非跳过', async () => {
  const { LEAD_SUMMARY_SYSTEM } = await import('../out-test/main/synthesis/lead-stage.js');
  const text = LEAD_SUMMARY_SYSTEM.join('\n');
  assert.match(text, /多份回答/);
  assert.match(text, /可能来自网页、模型或命令行/);
  assert.doesNotMatch(text, /多个网页 AI/);

  const { readFileSync } = await import('node:fs');
  const { dirname, join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const index = readFileSync(join(root, 'src/main/index.ts'), 'utf8');
  const orchestrator = readFileSync(join(root, 'src/main/orchestrator.ts'), 'utf8');
  // 方案评审只探云/本地模型，不探网页。
  assert.match(index, /excludeWeb: true/);
  // 主导五段失败/超时带标记抛出，编排器不把它降级成 skipped 继续审批。
  assert.match(index, /code = 'LEAD_SUMMARY_FAILED'/);
  assert.match(orchestrator, /LEAD_SUMMARY_FAILED/);
  assert.match(orchestrator, /按设置不降级到其它来源，任务不继续执行/);
});

test('多步含 shell：不按结构套「步骤拆分/系统动作」模板', () => {
  const big = plan([
    { id: 's1', tool: 'fs.writeFile', args: { path: 'A.java', content: 'x' } },
    { id: 's2', tool: 'shell.run', args: { command: 'javac A.java' } },
    { id: 's3', tool: 'shell.run', args: { command: 'java A' } },
    { id: 's4', tool: 'fs.readFile', args: { path: 'A.java' } },
    { id: 's5', tool: 'code.run', args: { language: 'java', code: 'class A {}' } }
  ]);
  assert.deepEqual(planDebateTopics(big), []);
});

test('交给辩手的材料只有计划数据，没有评审话术', () => {
  const question = planReviewQuestion(writePlan);
  assert.match(question, /给 utils 增加一个函数/);
  assert.match(question, /fs\.writeFile/);
  assert.match(question, /测试通过/);
  assert.doesNotMatch(question, /请判断/);
  assert.doesNotMatch(question, /步骤编号/);
});

test('辩论结论取最后一轮立场，失败的成员必须点名', () => {
  const summary = summarizePlanDebate({
    topics: ['覆盖写是否必要'],
    rounds: [
      { index: 1, messages: [{ author: 'a', kind: 'statement', text: '第一轮观点' }] },
      {
        index: 2,
        messages: [{ author: 'a', kind: 'rebuttal', text: '第二轮收敛后的观点' }],
        failures: [{ agentId: 'b', detail: '超时' }]
      }
    ]
  });
  assert.match(summary, /第二轮收敛后的观点/);
  assert.doesNotMatch(summary, /第一轮观点/);
  assert.match(summary, /b（超时）/);
  assert.match(summary, /不代表他们/);
});

test('一场没说话的空辩论不许被当成「评审通过」', () => {
  assert.match(summarizePlanDebate({ rounds: [], topics: [] }), /不能据此判断/);
  assert.match(
    summarizePlanDebate({ rounds: [{ index: 1, messages: [] }], topics: [] }),
    /没有留下发言/
  );
});

// 轮次不再是全局写死 2：2 轮只有「表态 + 质疑」，被质疑方没机会回应。
// 这里锁住「按计划规模定轮次」，以及预算必须跟着轮次走。
test('轮次按等级收紧：L1 写入默认最多 1 轮', () => {
  const verdict = planReviewRounds(writePlan, 1);
  assert.equal(verdict.rounds, 1);
  assert.equal(verdict.risk, 'L1');
  assert.match(verdict.reason, /最多 1 轮/);
  assert.match(verdict.reason, /按分歧收敛/);
});

test('设计文档给 3 轮：观点编号评审，质疑需要回应才算收口', () => {
  const design = {
    ...plan([{ id: 's1', tool: 'fs.readFile', args: { path: 'a.md' } }]),
    kind: 'design',
    design: { document: '设计正文', viewpoints: ['观点一', '观点二'] }
  };
  const verdict = planReviewRounds(design, 2);
  assert.equal(verdict.rounds, 3);
  assert.equal(verdict.risk, 'L3');
  assert.match(verdict.reason, /设计文档|L3/);
});

test('简单只读 L0 上限 1；缺判据写入升到 L2 上限 2', () => {
  assert.equal(planReviewRounds(readOnlyPlan, 1).rounds, 1);
  assert.equal(planReviewRounds(readOnlyPlan, 1).risk, 'L0');
  // 写入但无观察动作 → 缺判据 → L2
  const bareWrite = plan([
    { id: 's1', tool: 'fs.writeFile', args: { path: 'a.ts', content: 'x' } }
  ]);
  const verdict = planReviewRounds(bareWrite, 1);
  assert.equal(verdict.risk, 'L2');
  assert.equal(verdict.rounds, 2);
});

test('多方评审可在等级内多一轮，但封顶 3', () => {
  const twoSteps = plan([
    { id: 's1', tool: 'fs.readFile', args: { path: 'a.ts' } },
    { id: 's2', tool: 'fs.readFile', args: { path: 'b.ts' } }
  ]);
  // L0 只读：即使 3 人也不抬轮次（人数克制；是否开辩仍看五段辩题）
  assert.equal(planReviewRounds(twoSteps, 3).rounds, 1);
  const design = {
    ...plan([{ id: 's1', tool: 'fs.readFile', args: { path: 'a.md' } }]),
    kind: 'design',
    design: { document: '设计正文', viewpoints: ['观点一'] }
  };
  assert.equal(planReviewRounds(design, 3).rounds, 3);
});

test('预算跟着轮次走：3 轮不能还停在 180 秒，否则第三轮被直接砍掉', () => {
  const two = planReviewBudget(2);
  const three = planReviewBudget(3);
  assert.equal(two.totalMs, 180_000);
  assert.equal(three.totalMs, 300_000);
  // 等待必须长于预算：引擎到点会收尾，卡在同一秒会被误判成超时。
  assert.ok(two.waitMs > two.totalMs);
  assert.ok(three.waitMs > three.totalMs);
  assert.equal(three.stageTimeoutMs, 120_000);
});

test('只有质疑轮时，结论如实标注「没有回应轮」，不把质疑当收敛意见', () => {
  const summary = summarizePlanDebate({
    topics: ['改完怎么验证'],
    rounds: [
      { index: 0, phase: 'analysis', messages: [{ author: 'a', kind: 'statement', text: '这个计划可行' }] },
      { index: 1, phase: 'challenge', messages: [{ author: 'b', kind: 'rebuttal', text: '没有验证步骤，不能算完成' }] }
    ]
  });
  assert.match(summary, /没有回应轮/);
  assert.match(summary, /被评审方尚未答复/);
  assert.match(summary, /没有验证步骤/);
  assert.doesNotMatch(summary, /这个计划可行/, '不该把第一轮表态当结论');
});

test('有回应轮时取回应轮，而不是把中间的质疑当结论', () => {
  const summary = summarizePlanDebate({
    topics: ['改完怎么验证'],
    rounds: [
      { index: 0, phase: 'analysis', messages: [{ author: 'a', kind: 'statement', text: '第一轮表态' }] },
      { index: 1, phase: 'challenge', messages: [{ author: 'b', kind: 'rebuttal', text: '中间质疑' }] },
      { index: 2, phase: 'response', messages: [{ author: 'a', kind: 'concession', text: '补上运行断言后接受' }] }
    ]
  });
  assert.match(summary, /补上运行断言后接受/);
  assert.doesNotMatch(summary, /中间质疑/, '质疑不是结论');
  assert.doesNotMatch(summary, /没有回应轮/);
});

test('老记录没有 phase 字段：按 index 兜底仍能认出回应轮', () => {
  const summary = summarizePlanDebate({
    topics: [],
    rounds: [
      { index: 0, messages: [{ author: 'a', kind: 'statement', text: '表态' }] },
      { index: 1, messages: [{ author: 'b', kind: 'rebuttal', text: '质疑' }] },
      { index: 2, messages: [{ author: 'a', kind: 'concession', text: '老记录的回应' }] }
    ]
  });
  assert.match(summary, /老记录的回应/);
});

test('多写入目标但没有 decomposition：可见提示，不是硬失败', () => {
  const base = {
    protocol: 'desktop-agent/v1',
    type: 'plan',
    taskId: 't1',
    roundId: 'r1',
    title: '两处改动',
    description: '说明',
    kind: 'implementation',
    steps: [
      { id: 's1', tool: 'fs.writeFile', args: { path: 'a.txt', content: 'a' } },
      { id: 's2', tool: 'fs.writeFile', args: { path: 'b.txt', content: 'b' } }
    ],
    completion: { condition: '两个文件都在' }
  };
  assert.match(planDecompositionWarning(base) ?? '', /没有 decomposition/);
  assert.equal(
    planDecompositionWarning({
      ...base,
      decomposition: [{ id: 't1', title: '创建 a', stepIds: ['s1'] }, { id: 't2', title: '创建 b', stepIds: ['s2'] }]
    }),
    null
  );
  assert.equal(
    planDecompositionWarning({ ...base, steps: [{ id: 's1', tool: 'fs.writeFile', args: { path: 'a.txt', content: 'a' } }] }),
    null
  );
});

test('审批窗从审批门打开起算：评审跑十几分钟不再吃掉窗口（任务 3de8a930 教训）', () => {
  const createdAt = 1_000_000;
  // 未开门（工作流直接落库即开窗）：回退 createdAt，落库 9 分钟可批、11 分钟过期
  assert.equal(approvalWindowExpired({ createdAt }, createdAt + 9 * 60_000), false);
  assert.equal(approvalWindowExpired({ createdAt }, createdAt + 11 * 60_000), true);
  // Deep 路径：落库后评审 15 分钟才转 awaiting_approval——窗口从开门时刻起算
  const openedAt = createdAt + 15 * 60_000;
  assert.equal(approvalWindowExpired({ createdAt, approvalOpenedAt: openedAt }, openedAt + 5 * 60_000), false);
  assert.equal(approvalWindowExpired({ createdAt, approvalOpenedAt: openedAt }, openedAt + 11 * 60_000), true);
});
