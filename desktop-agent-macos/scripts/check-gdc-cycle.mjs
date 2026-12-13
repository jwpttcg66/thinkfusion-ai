/**
 * GDC-P2/P3/P4/P5：循环派生、产物 supersedes、事件重放恢复、预算摘要。
 * Run: npm run test:gdc-cycle
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  projectConversationGoalWorkbench,
  projectGoalDrivenWorkbench,
  projectWorkCycleFromEvents
} from '../out-test/shared/goal-driven-cycle.js';
import { activeCycleConclusionType } from '../out-test/shared/cycle-labels.js';

const taskId = 'task-gdc';

const baseEvents = [
  { type: 'round.started', at: 1, taskId, roundId: 'r1', roundNumber: 1, inputType: 'user' },
  {
    type: 'plan.ready',
    at: 2,
    taskId,
    roundId: 'r1',
    plan: {
      planId: 'p1',
      taskId,
      roundId: 'r1',
      title: '列出目录',
      description: 'd',
      completion: '列出文件名',
      steps: [{ id: 's1', tool: 'fs.list', args: {} }]
    }
  },
  {
    type: 'plan.debated',
    at: 3,
    taskId,
    roundId: 'r1',
    planId: 'p1',
    debate: {
      status: 'skipped',
      topics: [],
      participants: [],
      summary: '',
      skippedReason: '无争议',
      at: 3
    }
  },
  { type: 'step.started', at: 5, taskId, stepId: 's1', tool: 'fs.list' },
  { type: 'step.completed', at: 6, taskId, stepId: 's1', tool: 'fs.list', result: { entries: ['a'] } },
  {
    type: 'report.ready',
    at: 7,
    taskId,
    roundId: 'r1',
    report: {
      status: 'completed',
      results: [],
      verification: { verified: true, fullyVerified: true, reasons: [] }
    }
  },
  {
    type: 'review.ready',
    at: 8,
    taskId,
    roundId: 'r1',
    reviewer: 'rules',
    backend: 'rules',
    verdict: '需修复',
    issues: ['缺详情'],
    issueDetails: [{
      issueId: 'iss-1',
      title: '缺详情',
      description: '缺详情',
      severity: 'medium',
      disposition: 'pending'
    }],
    needsFix: true
  }
];

test('循环：无争议辩论标记 skipped；needsFix 回退到实现', () => {
  const cycle = projectWorkCycleFromEvents({ workId: taskId, events: baseEvents });
  assert.equal(cycle.debateSkipped, true);
  assert.ok(cycle.stages.some(item => item.stage === 'design_debate' && item.status === 'skipped'));
  assert.equal(cycle.conclusionType, 'needs_fix');
  assert.ok(cycle.rollback);
  assert.equal(cycle.rollback.to, 'implementation');
  assert.equal(cycle.currentStage, 'implementation');
});

test('循环结论跟随本轮决策：正常差证据续轮不再钉成 needs_fix', () => {
  assert.equal(activeCycleConclusionType({ decision: 'REANALYZE' }), 'in_progress');
  assert.equal(activeCycleConclusionType({ decision: 'REPLAN' }), 'in_progress');
  assert.equal(activeCycleConclusionType({ decision: 'REPAIR' }), 'needs_fix');
  assert.equal(activeCycleConclusionType({ decision: 'REANALYZE', reviewNeedsFix: true }), 'needs_fix');
  assert.equal(activeCycleConclusionType({ decision: 'REDESIGN' }), 'needs_redesign');
  assert.equal(activeCycleConclusionType({ decision: 'WAIT_USER' }), 'blocked');
});

test('产物：第二份计划 supersedes 第一份', () => {
  const events = [
    ...baseEvents,
    {
      type: 'plan.ready',
      at: 20,
      taskId,
      roundId: 'r2',
      plan: {
        planId: 'p2',
        taskId,
        roundId: 'r2',
        title: '修复轮计划',
        description: 'd',
        completion: '补详情',
        steps: [{ id: 's2', tool: 'fs.list', args: {} }]
      }
    }
  ];
  const view = projectGoalDrivenWorkbench({
    workId: taskId,
    originalRequest: '列出文件',
    events,
    summary: '修复中'
  });
  const plans = view.artifacts.filter(item => item.artifactType === 'plan');
  assert.equal(plans.length, 2);
  assert.equal(plans[0].status, 'superseded');
  assert.equal(plans[1].supersedesArtifactId, plans[0].artifactId);
});

test('决策：review.disposition 进入 decisions；同事件重放一致', () => {
  const events = [
    ...baseEvents,
    {
      type: 'review.disposition',
      at: 9,
      taskId,
      roundId: 'r1',
      issueId: 'iss-1',
      disposition: 'accepted',
      reason: '并入修复'
    }
  ];
  const a = projectGoalDrivenWorkbench({
    workId: taskId,
    originalRequest: '列出文件',
    events,
    summary: '修复中'
  });
  const b = projectGoalDrivenWorkbench({
    workId: taskId,
    originalRequest: '列出文件',
    events,
    summary: '修复中'
  });
  assert.equal(a.decisions.length, 1);
  assert.equal(a.decisions[0].decision, 'accepted');
  assert.equal(a.cycle.cycleId, b.cycle.cycleId);
  assert.equal(a.cycle.currentStage, b.cycle.currentStage);
  assert.deepEqual(
    a.artifacts.map(item => item.artifactId),
    b.artifacts.map(item => item.artifactId)
  );
});

test('预算：roundCount 来自 round.started；接近上限时 nextAction 提示', () => {
  const events = Array.from({ length: 7 }, (_, index) => ({
    type: 'round.started',
    at: index + 1,
    taskId,
    roundId: `r${String(index + 1)}`,
    roundNumber: index + 1,
    inputType: 'user'
  }));
  const cycle = projectWorkCycleFromEvents({ workId: taskId, events });
  assert.equal(cycle.budget.roundCount, 7);
  assert.equal(cycle.budget.nearLimit, true);
  assert.match(cycle.nextAction, /接近迭代预算/);
});

test('General：只回答而没有结论文本时不谎称已通过', () => {
  const view = projectConversationGoalWorkbench({
    conversationId: 'c1',
    originalRequest: '1+1等于几？',
    status: 'answered',
    hasConclusion: false
  });
  assert.ok(view.cycle.stages.every(item =>
    item.stage !== 'implementation' || item.status === 'skipped'));
  assert.ok(view.cycle.stages.some(item => item.stage === 'planning' && item.status === 'skipped'));
  assert.notEqual(view.cycle.conclusionType, 'accepted');
  assert.equal(view.cycle.conclusionSummary, '');
});

test('General：有真实结论文本才标记会话已通过', () => {
  const view = projectConversationGoalWorkbench({
    conversationId: 'c2',
    originalRequest: '1+1等于几？',
    status: 'answered',
    hasConclusion: true
  });
  assert.equal(view.cycle.conclusionType, 'accepted');
  assert.equal(view.cycle.conclusionSummary, '已形成会话结论');
});

// V4 P1 M3-1：编排决策的用例已并入 `scripts/check-cycle-decision.mjs`（场景 → decideCycleAction
// 映射）。这里原来另写了一份四出口断言，等于给同一规则两处锚点，改一处就会漏另一处。

test('时间线：cycle.snapshot / goal.fit 进入对话笔记', async () => {
  const { buildTaskConversation } = await import('../out-test/shared/task-conversation.js');
  const entries = buildTaskConversation([
    {
      type: 'cycle.snapshot',
      at: 100,
      taskId,
      cycleId: 'cycle:x',
      cycleNumber: 1,
      currentStage: 'review',
      conclusionType: 'needs_fix',
      nextAction: '修复',
      debateSkipped: true,
      decision: 'repair',
      budget: { roundCount: 2, maxIterations: 8, nearLimit: false }
    },
    {
      type: 'goal.fit',
      at: 101,
      taskId,
      fit: 'gap',
      notes: ['仍有待修项']
    }
  ], { prompt: 'q', status: 'planning' });
  const decision = entries.find(item => item.kind === 'note' && String(item.text).includes('循环决策'));
  assert.ok(decision);
  assert.match(decision.text, /循环决策 · 需要修复 · 当前阶段：审核 · 本轮结论：需要修复，修完再进下一轮/);
  assert.match(decision.detail, /下一步：修复/);
  assert.doesNotMatch(decision.text, /repair|needs_fix|open_next_round/);
  assert.ok(entries.some(item => item.kind === 'note' && String(item.text).includes('目标符合度')));
});

test('完成判定：本轮验收未通过且继续下一轮时，不显示成终态明确失败', async () => {
  const { buildTaskConversation } = await import('../out-test/shared/task-conversation.js');
  const entries = buildTaskConversation([
    {
      type: 'task.completion.decided',
      at: 100,
      taskId,
      decision: {
        taskId,
        evidenceVersion: 'g1:r1:1',
        exit: 'failed',
        nextAction: 'open_next_round',
        reason: '本轮定向测试仍有失败',
        acceptance: { verdict: 'failed', conditions: [], unmet: [], evidenceVersion: 'g1:r1:1', evaluatedAt: 100, source: 'current' },
        unmet: [],
        goalFit: null,
        missingEvidence: [],
        review: 'not_required',
        decidedAt: 100
      }
    }
  ], { prompt: 'q', status: 'executing' });
  const decision = entries.find(item => item.kind === 'note' && String(item.text).includes('完成判定'));
  assert.ok(decision);
  assert.match(decision.text, /当前验收未通过，待修复 · 下一动作 先修复再进下一轮/);
  assert.doesNotMatch(decision.text, /下一动作 开下一轮/);
  assert.doesNotMatch(decision.text, /明确失败|open_next_round/);
});

test('完成：task.completed 后 stage=done 且 accepted', () => {
  const events = [
    ...baseEvents.filter(event => event.type !== 'review.ready'),
    {
      type: 'review.ready',
      at: 8,
      taskId,
      roundId: 'r1',
      reviewer: 'rules',
      backend: 'rules',
      verdict: '通过',
      issues: [],
      needsFix: false
    },
    { type: 'task.completed', at: 10, taskId, summary: '完成' }
  ];
  const cycle = projectWorkCycleFromEvents({ workId: taskId, events, summary: '完成' });
  assert.equal(cycle.status, 'completed');
  assert.equal(cycle.currentStage, 'done');
  assert.equal(cycle.conclusionType, 'accepted');
});

test('完成优先于旧 repair snapshot：不得残留需修复', () => {
  const events = [
    ...baseEvents,
    {
      type: 'cycle.snapshot',
      at: 9,
      taskId,
      cycleId: 'cycle:x',
      cycleNumber: 1,
      currentStage: 'implementation',
      conclusionType: 'needs_fix',
      nextAction: '返回实现阶段修复',
      debateSkipped: true,
      decision: 'repair',
      budget: { roundCount: 1, maxIterations: 8, nearLimit: false }
    },
    {
      type: 'review.ready',
      at: 10,
      taskId,
      roundId: 'r2',
      reviewer: 'rules',
      backend: 'rules',
      verdict: '通过',
      issues: [],
      needsFix: false
    },
    {
      type: 'cycle.snapshot',
      at: 11,
      taskId,
      cycleId: 'cycle:x',
      cycleNumber: 1,
      currentStage: 'implementation',
      conclusionType: 'needs_fix',
      nextAction: '返回实现阶段修复',
      debateSkipped: true,
      decision: 'complete',
      budget: { roundCount: 2, maxIterations: 8, nearLimit: false }
    },
    { type: 'task.completed', at: 12, taskId, summary: '执行完成，验证通过' }
  ];
  const cycle = projectWorkCycleFromEvents({
    workId: taskId,
    events,
    summary: '执行完成，验证通过'
  });
  assert.equal(cycle.status, 'completed');
  assert.equal(cycle.currentStage, 'done');
  assert.equal(cycle.conclusionType, 'accepted');
  assert.match(cycle.nextAction, /无需下一轮/);
  assert.equal(cycle.rollback, undefined);
});

test('真实 cycle.stage.* 事件优先于旧事件派生，跳过必须有原因', () => {
  const events = [
    { type: 'round.started', at: 1, taskId, roundId: 'r1', roundNumber: 1, inputType: 'user' },
    { type: 'cycle.stage.started', at: 2, taskId, workId: taskId, cycleId: 'cycle:c', stage: 'GOAL_REASONING' },
    { type: 'cycle.stage.completed', at: 3, taskId, workId: taskId, cycleId: 'cycle:c', stage: 'GOAL_REASONING' },
    { type: 'cycle.stage.skipped', at: 4, taskId, workId: taskId, cycleId: 'cycle:c', stage: 'DESIGN_DEBATE', reason: '无实质争议' },
    { type: 'cycle.stage.started', at: 5, taskId, workId: taskId, cycleId: 'cycle:c', stage: 'IMPLEMENTATION' },
    { type: 'cycle.stage.completed', at: 6, taskId, workId: taskId, cycleId: 'cycle:c', stage: 'IMPLEMENTATION' },
    { type: 'cycle.stage.started', at: 7, taskId, workId: taskId, cycleId: 'cycle:c', stage: 'REVIEW' }
  ];
  const cycle = projectWorkCycleFromEvents({ workId: taskId, events });
  const byStage = Object.fromEntries(cycle.stages.map(item => [item.stage, item]));
  assert.equal(byStage.goal_reasoning.status, 'done');
  assert.equal(byStage.design_debate.status, 'skipped');
  assert.equal(byStage.design_debate.reason, '无实质争议');
  assert.equal(byStage.implementation.status, 'done');
  assert.equal(byStage.review.status, 'active');
});
