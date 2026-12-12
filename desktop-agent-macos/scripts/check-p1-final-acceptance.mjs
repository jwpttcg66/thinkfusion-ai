import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createFixture,
  evaluateP1Acceptance,
  hashWorkspace,
  mergeFacts,
  summarizeEvidence
} from './lib/p1-final-acceptance.mjs';

const fullFacts = () => ({
  durationMs: 7_200_001,
  rounds: 4,
  executions: 4,
  decisions: 4,
  failedSteps: 1,
  repairRounds: 2,
  contextCompactions: 1,
  pauseEvents: 1,
  resumeEvents: 1,
  restarts: 1,
  userInterventions: 2,
  userModifiedRequirement: true,
  budgetPauses: 1,
  noProgressEvents: 0,
  finalGoalFit: 'met',
  finalStatus: 'completed',
  deliveryVerified: true,
  deliverables: ['docs/design.md', 'src/calc.js']
});

test('夹具是真实 Git 工程，含多个需求与首轮失败测试', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-p1-fixture-'));
  try {
    const fixture = createFixture(root);
    assert.equal(fixture.commit.length >= 7, true);
    assert.equal(fs.existsSync(path.join(fixture.workspace, '.git')), true);
    const requirements = fs.readFileSync(path.join(fixture.workspace, 'docs/requirements.md'), 'utf8');
    assert.match(requirements, /R1/);
    assert.match(requirements, /R2/);
    assert.match(requirements, /R3/);
    const testRun = spawnSync(process.execPath, ['test/calc.test.js'], { cwd: fixture.workspace, encoding: 'utf8' });
    assert.equal(testRun.status, 1, `夹具首轮必须真实失败；status=${String(testRun.status)} stdout=${testRun.stdout} stderr=${testRun.stderr}`);
    assert.match(testRun.stdout + testRun.stderr, /median|empty|mean/);
    const hashes = hashWorkspace(fixture.workspace);
    assert.ok(hashes.some(item => item.path === 'src/calc.js'));
    assert.ok(hashes.every(item => /^[a-f0-9]{64}$/.test(item.sha256)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('完整事实满足 P1 终验门槛', () => {
  const result = evaluateP1Acceptance(fullFacts());
  assert.equal(result.p1Accepted, true);
  assert.deepEqual(result.missing, []);
});

test('不足两小时、缺修复/压缩/重启/介入/交付都不得通过', () => {
  const variants = [
    { durationMs: 7_199_999 },
    { failedSteps: 0, repairRounds: 0 },
    { contextCompactions: 0 },
    { pauseEvents: 0, resumeEvents: 0, restarts: 0 },
    { userInterventions: 0, userModifiedRequirement: false },
    { deliveryVerified: false, deliverables: [] },
    { budgetPauses: 0, noProgressEvents: 0 },
    { finalGoalFit: null }
  ];
  for (const patch of variants) {
    const result = evaluateP1Acceptance({ ...fullFacts(), ...patch });
    assert.equal(result.p1Accepted, false, JSON.stringify(patch));
    assert.ok(result.missing.length > 0);
  }
});

test('smoke 即使事实齐全也不能冒充 P1 终验通过', () => {
  const result = evaluateP1Acceptance(fullFacts(), { smoke: true });
  assert.equal(result.p1Accepted, false);
  assert.ok(result.missing.includes('smoke-mode-not-final-acceptance'));
});

test('事件归纳保留多轮执行、压缩、暂停恢复和最终 GoalFit', () => {
  const events = [
    { type: 'round.started', taskId: 't', roundId: 'r1', at: 1, inputType: 'user_prompt' },
    { type: 'round.started', taskId: 't', roundId: 'r2', at: 2, inputType: 'plan_repair' },
    { type: 'step.failed', taskId: 't', roundId: 'r1', at: 3 },
    { type: 'context.event', taskId: 't', at: 4, event: 'context.compaction.committed' },
    { type: 'context.event', taskId: 't', at: 5, event: 'context.checkpoint.paused' },
    { type: 'context.event', taskId: 't', at: 6, event: 'context.resume.continued' },
    { type: 'cycle.decision.created', taskId: 't', at: 7, nextAction: 'open_next_round' },
    { type: 'task.budget.exhausted', taskId: 't', at: 8 },
    { type: 'goal.fit', taskId: 't', at: 9, fit: 'gap', gceFit: 'PARTIAL' },
    { type: 'goal.fit', taskId: 't', at: 10, fit: 'met', gceFit: 'MET' }
  ];
  const state = { startedAt: 1, endedAt: 10, actions: [{ type: 'revise-goal', versionChanged: true }, { type: 'restart' }] };
  const facts = summarizeEvidence({
    events,
    task: { status: 'completed' },
    budget: { state: { usage: { modelCalls: 9 } } },
    context: null,
    executions: [
      { executionId: 'e1', deliverables: ['src/calc.js'], fullyVerified: false },
      { executionId: 'e2', deliverables: ['docs/design.md'], fullyVerified: true }
    ],
    state,
    now: 10
  });
  assert.equal(facts.durationMs, 9);
  assert.equal(facts.rounds, 2);
  assert.equal(facts.executions, 2);
  assert.equal(facts.failedSteps, 1);
  assert.equal(facts.repairRounds, 1);
  assert.equal(facts.contextCompactions, 1);
  assert.equal(facts.pauseEvents, 1);
  assert.equal(facts.resumeEvents, 1);
  assert.equal(facts.restarts, 1);
  assert.equal(facts.userModifiedRequirement, true);
  assert.equal(facts.budgetPauses, 1);
  assert.equal(facts.finalGoalFit, 'met');
  assert.deepEqual(facts.deliverables, ['docs/design.md', 'src/calc.js']);
});

test('多次 status 快照按最大值与并集合并，不丢早期事实', () => {
  const merged = mergeFacts(
    { rounds: 3, executions: 2, deliverables: ['a.ts'], contextCompactions: 1, finalGoalFit: 'gap' },
    { rounds: 2, executions: 4, deliverables: ['b.ts'], contextCompactions: 0, finalGoalFit: 'met' }
  );
  assert.equal(merged.rounds, 3);
  assert.equal(merged.executions, 4);
  assert.deepEqual(merged.deliverables, ['a.ts', 'b.ts']);
  assert.equal(merged.contextCompactions, 1);
  assert.equal(merged.finalGoalFit, 'met');
});
