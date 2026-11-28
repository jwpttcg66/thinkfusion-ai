/**
 * CB：辩论/审核按需门禁 + 核心意见去重。
 * Run: npm run test:collab-budget
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assessCollaborationRisk,
  shouldReviewPlan
} from '../out-test/main/engineering/plan-review.js';
import {
  shouldModelReviewExecution,
  reviewExecution
} from '../out-test/main/engineering/review.js';
import {
  dedupeOpinions,
  selectKeyOpinions
} from '../out-test/shared/collaboration-result.js';

const plan = (steps, extra = {}) => ({
  id: 'p',
  title: 't',
  description: 'd',
  steps,
  completion: { condition: 'ok' },
  ...extra
});

test('风险定级：只读 L0；带测试的单文件写入 L1；裸写入缺判据 L2；设计 L3', () => {
  assert.equal(
    assessCollaborationRisk(plan([
      { id: '1', tool: 'fs.list', args: { path: '.' } }
    ])).level,
    'L0'
  );
  assert.equal(
    assessCollaborationRisk(plan([
      { id: '1', tool: 'fs.writeFile', args: { path: 'a.ts', content: 'x' } },
      { id: '2', tool: 'test.run', args: { command: 'npm test' } }
    ])).level,
    'L1'
  );
  assert.equal(
    assessCollaborationRisk(plan([
      { id: '1', tool: 'fs.writeFile', args: { path: 'a.ts', content: 'x' } }
    ])).level,
    'L2'
  );
  assert.equal(
    assessCollaborationRisk(plan([], {
      kind: 'design',
      design: { document: 'doc', viewpoints: ['a'] }
    })).level,
    'L3'
  );
});

test('方案评审按风险触发：auto 下 L0 不进五段，on 才按用户意图进，off 整段关（ADR 0012）', () => {
  const read = plan([{ id: '1', tool: 'fs.readFile', args: { path: 'a' } }]);
  assert.equal(shouldReviewPlan('auto', read).reviewRequired, false);
  assert.equal(shouldReviewPlan('on', read).reviewRequired, true);
  assert.equal(shouldReviewPlan('off', read).reviewRequired, false);
  const design = plan([{ id: '1', tool: 'fs.readFile', args: { path: 'a.md' } }], {
    kind: 'design',
    design: { document: 'doc', viewpoints: ['a'] }
  });
  assert.equal(shouldReviewPlan('auto', design).reviewRequired, true);
});

test('模型审核按风险触发：L0 只读且验证通过不再问模型；L3 仍必审（ADR 0012）', async () => {
  const readPlan = plan([{ id: '1', tool: 'fs.list', args: { path: '.' } }]);
  const reportOk = {
    status: 'completed',
    results: [{ tool: 'fs.list', status: 'completed', args: { path: '.' }, result: { entries: [] } }],
    errors: [],
    verification: {
      verified: true,
      reasons: [],
      changedFiles: 0,
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'skipped' },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: []
      }
    }
  };
  const gate = shouldModelReviewExecution(reportOk, readPlan, []);
  assert.equal(gate.model, false, `L0 低风险且验证通过应当跳过：${gate.reason}`);
  assert.match(gate.skippedReason ?? '', /权限检查/);
  assert.ok(gate.factors.includes('policy.modelReview=on_demand'));

  // 跳过必须留下可见痕迹：结论里写得清「没问模型」，不能被读成「模型说没问题」。
  let asked = 0;
  const skipped = await reviewExecution(reportOk, readPlan, {
    ask: async () => {
      asked += 1;
      return '【结论】通过';
    }
  });
  assert.equal(asked, 0);
  assert.equal(skipped.backend, 'rules');
  assert.match(skipped.verdict, /未调用模型/);

  // 高风险（设计类）不受这条影响：独立审核仍然必需（P0-A07）。
  const design = plan([{ id: '1', tool: 'fs.writeFile', args: { path: 'a.md' } }], {
    kind: 'design',
    design: { document: 'doc', viewpoints: ['a'] }
  });
  assert.equal(shouldModelReviewExecution(reportOk, design, []).model, true);
});

test('意见去重：同文案只留一条；补充摘要有上限', () => {
  const core = [
    { opinionId: '1', author: 'A', position: 'support', statement: '应写测试', sourceRefs: [], evidenceRefs: [], targetRefs: [] },
    { opinionId: '2', author: 'B', position: 'support', statement: '应写测试', sourceRefs: [], evidenceRefs: [], targetRefs: [] }
  ];
  const supplements = Array.from({ length: 20 }, (_, i) => ({
    opinionId: `s${String(i)}`,
    author: `M${String(i)}`,
    position: 'supplement',
    statement: `补充看法 ${String(i)} 关于目录列表`,
    sourceRefs: [],
    evidenceRefs: [],
    targetRefs: []
  }));
  assert.equal(dedupeOpinions(core).length, 1);
  const selected = selectKeyOpinions({ core, supplements });
  assert.ok(selected.rawCount >= 21);
  assert.ok(selected.supplementCount <= 6);
  assert.ok(selected.opinions.length <= 12 + 6);
});
