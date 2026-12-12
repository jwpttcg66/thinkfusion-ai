/**
 * V4 P0-C：统一决策回归（任务书 §7）。
 *
 * M3-1 已经把「两个判定出口」并成一套，P0-B 又让评审结论带上了处置回流。
 * 本文件不重做这两件事，只守住它们接起来之后的三条底线：
 * 1. **唯一出口真的收到回流后的口径**——用户在结果面板点过「拒绝/暂缓」的问题，
 *    必须既不再触发修复轮（否则就是任务书 A05 的无限修复），又仍然把收尾结论
 *    留在「带风险」那一侧（否则等于替用户把风险抹平）。
 * 2. **用户意图优先于评审结论**——取消在评审之后仍然直接收口，修复轮不得把用户
 *    已经表过态的条目自动改写成「已采纳」。
 * 3. **这一轮的结论是谁给的要能回查**——`backend` 与模型审核归属从事件一路到面板，
 *    历史事件缺字段时投影写 `unknown`，不编造「调用过模型」。
 *
 * Run with: npm run test:unified-decision
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import {
  applyReviewDispositions,
  reviewDecisionInput,
  structureReviewIssues
} from '../out-test/main/engineering/review.js';
import { decideCycleAction } from '../out-test/shared/cycle-decision.js';
import { projectEngineeringCollaborationResult } from '../out-test/shared/collaboration-result.js';

const CLEAN_DELIVERY = { execution: 'COMPLETED', verification: 'PASSED', goal: 'MET' };

/** 除评审之外一切干净的判定输入：这样「为什么开修复轮」只可能来自评审那三个数。 */
function cycleInput(review) {
  return {
    goalStatus: 'ACTIVE',
    goalFit: {
      goalId: 'goal:w1', goalVersion: 1, fit: 'MET',
      met: 1, partial: 0, unmet: 0, unverified: 0, waived: 0,
      blockingRisks: [], evidenceCompleteness: 1, notes: []
    },
    delivery: CLEAN_DELIVERY,
    review,
    budget: { atMaxRounds: false },
    task: {},
    progress: { fingerprint: 'f1', repeated: 0, criterionStalled: false },
    diagnosis: 'none'
  };
}

/** 一条规则层问题（默认 pending）+ 可选的历史处置事件，折成决策口径。 */
function decisionOf(disposition) {
  const issues = structureReviewIssues(['构建产物里没有测试报告，无法核对是否真跑过'], 'rules');
  const hydrated = disposition
    ? applyReviewDispositions(issues, [
      { type: 'review.disposition', at: 2, issueId: issues[0].issueId, disposition, reason: '按用户决定处理' }
    ])
    : issues;
  return { issues: hydrated, decision: reviewDecisionInput(hydrated, true) };
}

test('评审结论并入唯一出口：未处置的高危问题仍然开修复轮', () => {
  const { decision } = decisionOf(undefined);
  assert.equal(decision.needsFix, true);
  assert.equal(decision.unresolved, 1);
  assert.equal(decideCycleAction(cycleInput(decision)).decision, 'REPAIR');
  assert.equal(decideCycleAction(cycleInput(decision)).nextAction, 'open_next_round');
});

test('用户判为误报（rejected）的问题不得再单独开一轮（任务书 A05）', () => {
  const { issues, decision } = decisionOf('rejected');
  assert.equal(issues[0].disposition, 'rejected', '前置条件：处置确实叠回来了');
  // 评审原文仍写着「需修复」——needsFix 不能照抄原文，否则拒绝等于没点。
  assert.deepEqual(decision, { needsFix: false, blockingIssues: 0, unresolved: 0, riskOpen: false });
  const outcome = decideCycleAction(cycleInput(decision));
  assert.notEqual(outcome.decision, 'REPAIR');
  assert.equal(outcome.nextAction, 'finish_completed', '全被否决的问题不该把任务拖进下一轮');
});

test('暂缓（deferred）不再自动开轮，但收尾结论仍是「带风险」', () => {
  const { decision } = decisionOf('deferred');
  assert.equal(decision.needsFix, false, '用户说本轮不做，系统不能再自作主张开一轮');
  assert.equal(decision.riskOpen, true, '风险不因为不修就消失：结论要写带风险交付');
  assert.equal(decideCycleAction(cycleInput(decision)).nextAction, 'finish_completed');
});

test('采纳（accepted）的问题仍要修：处置不等于放行', () => {
  const { decision } = decisionOf('accepted');
  assert.equal(decision.needsFix, true);
  assert.equal(decideCycleAction(cycleInput(decision)).decision, 'REPAIR');
});

test('旧评审没有 issueDetails：按原文布尔判定，不冒充处置过', () => {
  assert.deepEqual(reviewDecisionInput(undefined, true), {
    needsFix: true, blockingIssues: 0, unresolved: 0, riskOpen: true
  });
  assert.deepEqual(reviewDecisionInput(undefined, false), {
    needsFix: false, blockingIssues: 0, unresolved: 0, riskOpen: false
  });
});

// ---------------------------------------------------------------------------
// 审核来源的回查链路（§8：能力必须有事件 + 持久化 + 详情入口）
// ---------------------------------------------------------------------------

const taskId = 't-unified';

test('跳过模型审核的依据从事件投影到结果视图：backend 与 modelReview 都在', () => {
  const view = projectEngineeringCollaborationResult({
    taskId,
    status: 'completed',
    summary: '规则审核即可',
    events: [
      {
        type: 'review.ready',
        at: 10,
        taskId,
        roundId: 'r1',
        reviewer: '本机规则',
        backend: 'rules',
        verdict: '规则审核通过，未调用模型（L1 低风险且验证通过）。报告 completed',
        issues: [],
        issueDetails: [],
        needsFix: false,
        modelReview: { model: false, reason: 'L1 低风险且验证通过', factors: ['risk=L1', 'policy.modelReview=on_demand'] },
        reviewSkippedReason: '模型审核按风险跳过（L1｜验证通过｜规则审核 0 项｜改动 1 个文件）'
      },
      { type: 'task.completed', at: 20, taskId, summary: '规则审核即可' }
    ]
  });
  const review = view.reviews[0];
  assert.equal(review.backend, 'rules');
  assert.equal(review.modelReview.model, false, '「这次没问模型」要能从视图里读出来');
  assert.match(review.skippedReason, /按风险跳过/);
});

test('历史事件没有 backend/modelReview：投影写 unknown，不编造调用记录', () => {
  const view = projectEngineeringCollaborationResult({
    taskId,
    status: 'completed',
    summary: '老任务',
    events: [
      {
        type: 'review.ready',
        at: 10,
        taskId,
        roundId: 'r1',
        reviewer: 'model',
        verdict: '【结论】通过',
        issues: [],
        needsFix: false
      },
      { type: 'task.completed', at: 20, taskId, summary: '老任务' }
    ]
  });
  const review = view.reviews[0];
  assert.equal(review.backend, 'unknown', '字段是后加的：老事件要如实标 unknown，而不是显示空白或猜成 model');
  assert.equal(review.modelReview, undefined, '没记就是没记，不能补一个「已调用」');
});

// ---------------------------------------------------------------------------
// 源码锁：函数测试证明不了调用点（口径分叉只会在这里发生）
// ---------------------------------------------------------------------------

const orch = readFileSync(new URL('../src/main/orchestrator.ts', import.meta.url), 'utf8');

test('守卫：进统一决策的评审口径只有一处，旧的手抄 filter 必须删掉', () => {
  assert.match(orch, /review: reviewDecision,/, '决策入参没有用回流后的口径');
  assert.match(orch, /const reviewDecision = reviewDecisionInput\(review\?\.issueDetails/, '口径没有在 continueAfterReport 里算');
  assert.ok(
    !orch.includes("item.severity === 'high' && item.disposition !== 'rejected'"),
    'orchestrator 里还留着一份 blockingIssues 的手抄过滤——两处口径迟早不一致'
  );
  assert.ok(
    !/item\.disposition === 'pending' \|\| item\.disposition === 'deferred'/.test(orch),
    'orchestrator 里还留着一份 unresolved 的手抄过滤'
  );
});

test('守卫：needsFix 取的是处置后的值，事件里仍留评审原文的声明', () => {
  assert.match(orch, /needsFix: reviewDecision\.needsFix,/, '本地 review.needsFix 仍是评审原文的布尔值');
  // review.ready 记的是「评审说了什么」；用户的处置是后续 review.disposition 事件，两者不能互相覆盖。
  const emitAt = orch.indexOf("type: 'review.ready'");
  assert.ok(emitAt > 0);
  assert.match(orch.slice(emitAt, emitAt + 700), /needsFix: verdict\.needsFix/, '事件把评审原文的结论改写成了系统口径');
});

test('守卫：取消在评审结论之前收口，用户意图不被修复轮覆盖', () => {
  const cancelAt = orch.indexOf('if (afterReview === \'paused\' || this.taskIsStopping(afterReview))');
  const decidedAt = orch.indexOf('await this.continueAfterReport(taskId, report, review)');
  assert.ok(cancelAt > 0 && decidedAt > cancelAt, '暂停/取消必须先于统一决策落点，否则评审结论能把已取消的任务再开一轮');
  assert.ok(
    orch.indexOf('if (TERMINAL.includes(this.tasks.get(taskId).status)) return;') < decidedAt,
    '终态任务在评审前就要收口'
  );
});

test('守卫：修复轮的自动采纳只并未处置项，并说明跳过了几条', () => {
  const bodyAt = orch.indexOf('private emitAcceptedDispositions(');
  assert.ok(bodyAt > 0);
  const body = orch.slice(bodyAt, bodyAt + 2600);
  assert.match(body, /detail\.disposition === 'pending'/, '结构化问题：已表过态的条目仍被盖成 accepted');
  assert.match(body, /decided\.has\(issueId\)/, '旧版没有 issueDetails 的评审：已有处置的仍被盖成 accepted');
  assert.match(body, /按用户已做的处置/, '跳过这件事要对用户可见，不能悄悄少写事件');
  assert.ok(!/for \(const detail of details\) \{\s*\n\s*this\.deps\.emit\(\{\s*\n\s*type: 'review\.disposition'/.test(body),
    '仍在无条件把整份问题列表写成已采纳');
});
