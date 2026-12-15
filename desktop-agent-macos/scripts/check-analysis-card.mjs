/**
 * 知识卡片：稳定身份、归属、复用条件与引用材料。
 * Run with: npm run test:analysis-card
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  analysisCardId,
  buildAnalysisCard,
  cardFromExecutionReport,
  cardReferenceMaterial,
  cardReuseDecision,
  mergeAnalysisCards,
  sourceStillValid
} from '../out-test/shared/analysis-card.js';
import { collectAnalysisProduct } from '../out-test/shared/work-item.js';

const ownership = { conversationId: 'conv-1' };

function card(overrides = {}) {
  return buildAnalysisCard({
    question: '为什么连接池会耗尽？',
    conclusion: '连接没有归还',
    findings: [
      { text: 'finally 里缺少 release', evidenceRefs: ['file:src/pool.ts:42'], confirmed: true }
    ],
    openItems: ['是否还有别的泄漏点'],
    sources: ['file:src/pool.ts:42', 'channel:deepseek'],
    ownership,
    at: 100,
    ...overrides
  });
}

test('卡片身份稳定：同一会话、同一问题与来源得到同一个 id', () => {
  const first = analysisCardId({ conversationId: 'conv-1', question: 'q', sources: ['b', 'a'] });
  const second = analysisCardId({ conversationId: 'conv-1', question: 'q', sources: ['a', 'b'] });
  assert.equal(first, second, '来源顺序不影响身份');
  assert.notEqual(first, analysisCardId({ conversationId: 'conv-2', question: 'q', sources: ['a', 'b'] }));
  assert.notEqual(first, analysisCardId({ conversationId: 'conv-1', question: 'q2', sources: ['a', 'b'] }));
});

test('相同内容复用旧卡；内容变化生成新卡并记录取代关系', () => {
  const first = card();
  const again = card({ previous: first, at: 200 });
  assert.equal(again.cardId, first.cardId);
  assert.equal(again.createdAt, first.createdAt, '复用时不在刷新时间');
  assert.equal(again.updatedAt, first.updatedAt);
  const changed = card({
    previous: first,
    at: 300,
    conclusion: '连接在异常分支里没有归还',
    findings: [
      { text: '异常分支缺少 release', evidenceRefs: ['file:src/pool.ts:88'], confirmed: true }
    ],
    sources: ['file:src/pool.ts:88']
  });
  assert.notEqual(changed.fingerprint, first.fingerprint);
  assert.equal(changed.supersedes, first.cardId);
  assert.equal(changed.updatedAt, 300);
});

test('归属：来自工程任务时记录 taskId/runId/roundId/项目作用域', () => {
  const owned = card({
    ownership: {
      conversationId: 'conv-1',
      taskId: 'task-1',
      runId: 'run-1',
      roundId: 'round-1',
      stageInstance: 2,
      projectId: '/repo'
    },
    goalVersion: 3,
    planVersion: 'plan-7'
  });
  assert.deepEqual(
    [owned.ownership.taskId, owned.ownership.runId, owned.ownership.roundId, owned.ownership.stageInstance, owned.ownership.projectId],
    ['task-1', 'run-1', 'round-1', 2, '/repo']
  );
  assert.equal(owned.goalVersion, 3);
  assert.equal(owned.planVersion, 'plan-7');
});

test('复用条件：目标/计划版本变化或来源失效时不复用，并指出受影响的发现', () => {
  const base = card();
  assert.equal(cardReuseDecision(base).reusable, true);
  assert.equal(cardReuseDecision(base, { goalVersion: 2 }).reusable, true, '卡片没记版本时不凭空判失效');
  const versioned = card({ goalVersion: 1, planVersion: 'p1' });
  const changedGoal = cardReuseDecision(versioned, { goalVersion: 2, planVersion: 'p1' });
  assert.equal(changedGoal.reusable, false);
  assert.match(changedGoal.reason, /目标版本/);
  const stale = cardReuseDecision(versioned, {
    goalVersion: 1,
    planVersion: 'p1',
    knownSourceRefs: new Set(['channel:deepseek'])
  });
  assert.equal(stale.reusable, false);
  assert.equal(stale.staleFindings, 1);
  assert.equal(sourceStillValid('file:src/pool.ts:42', new Set(['file:src/pool.ts:9'])), true, '同一文件的不同行仍算该文件存在');
  assert.equal(sourceStillValid('message:m1', new Set(['message:m2'])), false);
});

test('引用材料只包含卡片事实与证据，不塞命令', () => {
  const text = cardReferenceMaterial(card());
  assert.match(text, /引用分析卡片/);
  assert.match(text, /问题：为什么连接池会耗尽/);
  assert.match(text, /证据：file:src\/pool\.ts:42/);
  assert.match(text, /未确认：/);
});

test('collectAnalysisProduct：卡片随分析产物回填，普通问答不返回', () => {
  const analysis = { needed: true, sources: [], recommendation: 'answer_only' };
  const product = collectAnalysisProduct({ analysis, cards: [card()] });
  assert.equal(product?.cards?.length, 1);
  assert.equal(product?.cards?.[0].cardId, card().cardId);
  assert.equal(collectAnalysisProduct({ analysis: undefined, cards: [card()] }), undefined);
});


test('执行报告 → 卡片：只写真实检查、改动与缺口，并带任务/轮次归属', () => {
  const reportCard = cardFromExecutionReport({
    report: {
      roundId: 'round-9',
      results: [],
      verification: {
        verified: false,
        reasons: ['测试失败（npm test，退出码 1）', '本轮没有写操作，无需验证'],
        changedPaths: ['src/a.ts'],
        checks: {
          compile: { status: 'passed', command: 'tsc --noEmit', exitCode: 0 },
          run: { status: 'skipped' },
          tests: { status: 'failed', command: 'npm test', exitCode: 1 },
          diagnostics: { status: 'passed', errors: 0, warnings: 0 }
        },
        unresolvedChecks: [{ command: 'npm test', reason: '测试未通过' }]
      },
      errors: [{ code: 'TOOL_ERROR', message: '一步失败' }]
    },
    taskId: 'task-1',
    conversationId: 'conv-1',
    runId: 'run-1',
    projectId: '/repo',
    goalVersion: 2,
    planVersion: 'plan-3',
    stageInstance: 2,
    at: 500
  });
  assert.ok(reportCard);
  assert.deepEqual(
    [reportCard.ownership.taskId, reportCard.ownership.runId, reportCard.ownership.roundId, reportCard.ownership.stageInstance],
    ['task-1', 'run-1', 'round-9', 2]
  );
  assert.equal(reportCard.goalVersion, 2);
  assert.equal(reportCard.planVersion, 'plan-3');
  assert.ok(reportCard.findings.some(item => item.evidenceRefs.includes('cmd:tsc --noEmit#0')));
  assert.ok(reportCard.findings.some(item => item.evidenceRefs.includes('file:src/a.ts')));
  assert.ok(reportCard.openItems.some(item => item.includes('测试失败')));
  assert.ok(!reportCard.openItems.some(item => item.includes('无需验证')), '事实说明不算缺口');
  assert.match(reportCard.conclusion, /未通过/);
});

test('没有可写内容的报告不造卡片；同 id 卡片合并只留最新', () => {
  assert.equal(cardFromExecutionReport({
    report: { roundId: 'r', results: [], verification: { verified: true, reasons: ['本轮没有写操作，无需验证'] } },
    taskId: 't', conversationId: 'c', at: 1
  }), null);
  const older = card({ at: 100 });
  const newer = { ...older, updatedAt: 999, conclusion: '更新后的结论' };
  const merged = mergeAnalysisCards([older], [newer]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].conclusion, '更新后的结论');
  const other = card({ at: 200, question: '另一个问题' });
  assert.equal(mergeAnalysisCards(merged, [other]).length, 2);
});
