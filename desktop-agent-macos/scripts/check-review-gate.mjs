/**
 * 审核结果进入任务决策：必需审核缺失、空结论、发现与总评矛盾、输入分区。
 * Run: npm run test:review-gate
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildReviewMaterial,
  reviewExecution,
  structureReviewIssues
} from '../out-test/main/engineering/review.js';
import { buildGoalEvidenceQuestion } from '../out-test/shared/repair-loop.js';
import { AgentStore } from '../out-test/main/store.js';
import { TaskManager } from '../out-test/main/task-manager.js';
import { AgentOrchestrator } from '../out-test/main/orchestrator.js';

const plan = (kind = 'design') => ({
  protocol: 'desktop-agent/v1',
  type: 'plan',
  taskId: 't1',
  roundId: 'r1',
  planId: 'p1',
  title: '设计任务',
  description: '',
  kind,
  steps: [],
  completion: { condition: '完成设计' }
});

const report = (overrides = {}) => ({
  protocol: 'desktop-agent/v1',
  type: 'execution_report',
  taskId: 't1',
  roundId: 'r1',
  planId: 'p1',
  status: 'completed',
  results: [],
  errors: [],
  nextAction: 'complete',
  createdAt: 1,
  verification: {
    verified: true,
    fullyVerified: true,
    reasons: [],
    changedFiles: 0,
    changedPaths: [],
    checks: {
      compile: { status: 'skipped' },
      tests: { status: 'skipped' },
      run: { status: 'skipped' },
      diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
      changedFiles: []
    }
  },
  ...overrides
});

test('必需独立审核但没有可用来源：标记缺失，不能当作已审', async () => {
  const verdict = await reviewExecution(report(), plan('design'));
  assert.equal(verdict.reviewRequired, true);
  assert.equal(verdict.reviewStatus, 'source_unavailable');
  assert.equal(verdict.requiredMissing, true);
  assert.equal(verdict.modelReview?.model, false);
});

test('必需独立审核调用报错：call_failed + requiredMissing，保留规则结果', async () => {
  const verdict = await reviewExecution(report(), plan('design'), {
    ask: async () => { throw new Error('通道中断'); }
  });
  assert.equal(verdict.reviewStatus, 'call_failed');
  assert.equal(verdict.requiredMissing, true);
  assert.equal(verdict.backend, 'rules');
});

test('模型返回空内容：没有有效结论，不算审核完成', async () => {
  const verdict = await reviewExecution(report(), plan('design'), {
    ask: async () => '   '
  });
  assert.equal(verdict.reviewStatus, 'no_valid_conclusion');
  assert.equal(verdict.requiredMissing, true);
  assert.equal(verdict.modelReview?.model, true);
  assert.match(verdict.modelReview?.reason ?? '', /空内容|有效结论/);
});

test('发现与总评矛盾：保留发现并按需修复，不让「通过」吞掉', async () => {
  const verdict = await reviewExecution(report(), plan('design'), {
    ask: async () => '缺少必需的边界验证，建议补一组失败路径测试。\n【结论】通过'
  });
  assert.equal(verdict.contradiction, true);
  assert.equal(verdict.needsFix, true);
  assert.ok(verdict.issues.some(item => item.includes('缺少必需的边界验证')));
  assert.match(verdict.verdict, /矛盾/);
});

test('不需要模型审核时不伪造必需缺失', async () => {
  const readPlan = {
    ...plan('implementation'),
    steps: [{ id: 's1', tool: 'fs.readFile', args: { path: 'a.txt' } }]
  };
  const verdict = await reviewExecution(report(), readPlan);
  assert.equal(verdict.reviewRequired, false);
  assert.ok(!verdict.requiredMissing);
  assert.notEqual(verdict.reviewStatus, 'completed');
});

test('审核材料把目标、实际执行、实际变更、验证证据分开；不把已发生调用冒充计划', () => {
  const nativePlan = {
    ...plan('implementation'),
    description: '原生工具循环无独立计划；目标标准：百度首页已显示',
    steps: [{ id: 's1', tool: 'shell.run', args: { command: 'open https://www.baidu.com' }, description: '已发生的调用' }]
  };
  const material = buildReviewMaterial(report({
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: ['本轮没有写操作，无需验证'],
      changedFiles: 1,
      changedPaths: ['a.txt'],
      insertions: 2,
      deletions: 0,
      checks: {
        compile: { status: 'skipped' },
        tests: { status: 'skipped' },
        run: { status: 'skipped' },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['a.txt']
      }
    }
  }), nativePlan);
  assert.match(material, /【当前目标】/);
  assert.match(material, /百度首页已显示/);
  assert.match(material, /【已确认计划】\n本轮没有独立计划/);
  assert.doesNotMatch(material, /【计划步骤】/);
  assert.match(material, /【真实执行结果】/);
  assert.match(material, /【实际变更】/);
  assert.match(material, /a\.txt/);
  assert.match(material, /【验证判定】/);
});

test('审核发现带复验方式和应回到的阶段', () => {
  const [issue] = structureReviewIssues(['缺少页面截图；复验：重新截图并核对地址'], 'model');
  assert.equal(issue.targetStage, 'VERIFICATION');
  assert.match(issue.reverify ?? '', /重新截图/);
});

test('目标证据提问只点名缺项，不重发原任务', () => {
  const question = buildGoalEvidenceQuestion(['百度首页已显示', '地址为 www.baidu.com'], report());
  assert.match(question, /只补它们/);
  assert.doesNotMatch(question, /^打开本地浏览器/);
  assert.ok(question.includes('百度首页已显示'));
  assert.ok(question.includes('地址为 www.baidu.com'));
});

test('协调器：必需审核缺失时停在 blocked，保留报告与验证', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-review-gate-'));
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const emit = event => {
    events.push(event);
    if (event.taskId) store.appendEvent({ ...event, eventId: `ev_${String(events.length)}`, runId: event.taskId });
  };
  const tasks = new TaskManager(store, emit);
  const adapter = {
    siteLabel: 'scripted-review',
    concurrent: true,
    sourceType: 'cloud',
    contextMeta: { providerId: 'scripted', modelId: 'm1' },
    async getStatus() { return { loggedIn: true, pageReady: true, generating: false }; },
    async runToolSession(session) {
      await session.execute('fs_writeFile', { path: 'out.txt', content: 'ok' }, 'write-1');
      await session.execute('fs_readFile', { path: 'out.txt' }, 'read-1');
      session.saveHistory([
        { role: 'user', content: session.question },
        { role: 'assistant', content: '完成' }
      ]);
      session.output('完成', '', 'm1');
      return '完成';
    },
    cancelWait() {}
  };
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => adapter,
    emit,
    dbPath: () => path.join(dir, 'agent-journal.json'),
    runTool: async input => {
      const file = path.join(input.grant.rootDir, String(input.args.path));
      if (input.tool === 'fs.writeFile') {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, String(input.args.content), 'utf8');
        return { ok: true, status: 'completed', verified: true, result: { path: input.args.path, bytes: 1 } };
      }
      if (input.tool === 'fs.readFile') {
        const content = fs.readFileSync(file, 'utf8');
        return { ok: true, status: 'completed', verified: true, result: { path: input.args.path, content, lines: 1 } };
      }
      return { ok: false, status: 'rejected', error: 'unsupported' };
    },
    review: async () => ({
      reviewer: '独立模型',
      backend: 'model',
      reviewStatus: 'source_unavailable',
      reviewRequired: true,
      requiredMissing: true,
      verdict: '必需独立审核未完成',
      issues: [],
      needsFix: true,
      at: Date.now()
    })
  });
  // 让审核计划是 L3（桌面控制），确保策略要求独立审核。
  const task = await orchestrator.submit({
    prompt: '写一个文件并回读',
    permissionPreset: 'danger-full-access',
    workspaceRoot: workspace,
    planners: [{ id: 'scripted', label: 'scripted', adapter }]
  });
  // runNativeTask 里没有桌面工具；这里只验证协调器如何处理审核结论。
  const deadline = Date.now() + 5000;
  let current = tasks.get(task.taskId);
  while (!['blocked', 'completed', 'report_pending', 'failed', 'cancelled'].includes(current.status)) {
    if (Date.now() > deadline) throw new Error(`任务没有收敛：${current.status}`);
    await new Promise(resolve => setTimeout(resolve, 20));
    current = tasks.get(task.taskId);
  }
  assert.equal(current.status, 'blocked', JSON.stringify({
    status: current.status,
    error: current.error,
    reviews: events.filter(event => event.type === 'review.ready').map(event => event.verdict)
  }));
  assert.ok(events.some(event => event.type === 'report.ready'), '报告与验证必须保留');
  assert.match(current.error ?? '', /独立审核/);
});

test('单模型明确关闭模型审核：策略决定，不伪装必需审核缺失', async () => {
  const verdict = await reviewExecution(report(), plan('design'), {
    modelReviewDisabledReason: '本轮按单模型执行策略关闭了执行后模型审核'
  });
  assert.equal(verdict.reviewRequired, false);
  assert.ok(!verdict.requiredMissing);
  assert.equal(verdict.reviewStatus, 'not_required');
  assert.equal(verdict.modelReview?.model, false);
  assert.match(verdict.reviewSkippedReason ?? '', /单模型/);
});


test('目标证据已满足后不再执行后续工具：同轮直接收尾', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-goal-done-'));
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const emit = event => {
    events.push(event);
    if (event.taskId) store.appendEvent({ ...event, eventId: `ev_${String(events.length)}`, runId: event.taskId });
  };
  const tasks = new TaskManager(store, emit);
  let extraResult = null;
  const adapter = {
    siteLabel: 'scripted-goal-done',
    concurrent: true,
    sourceType: 'cloud',
    contextMeta: { providerId: 'scripted', modelId: 'm1' },
    async getStatus() { return { loggedIn: true, pageReady: true, generating: false }; },
    async runToolSession(session) {
      if (session.question.includes('执行前先核对理解')) {
        return '{"goal":"把 out.txt 写好","deliverables":["out.txt"],"acceptance":["out.txt 内容正确"],"pending":[]}';
      }
      await session.execute('fs_writeFile', { path: 'out.txt', content: 'ok' }, 'write-1');
      await session.execute('fs_readFile', { path: 'out.txt' }, 'read-1');
      extraResult = await session.execute('fs_writeFile', { path: 'extra.txt', content: 'extra' }, 'write-2');
      session.saveHistory([
        { role: 'user', content: session.question },
        { role: 'assistant', content: '完成' }
      ]);
      return '完成';
    },
    cancelWait() {}
  };
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => adapter,
    emit,
    dbPath: () => path.join(dir, 'agent-journal.json'),
    runTool: async input => {
      const file = path.join(input.grant.rootDir, String(input.args.path));
      if (input.tool === 'fs.writeFile') {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, String(input.args.content), 'utf8');
        return { ok: true, status: 'completed', verified: true, result: { path: input.args.path, bytes: 1 } };
      }
      if (input.tool === 'fs.readFile') {
        const content = fs.readFileSync(file, 'utf8');
        return { ok: true, status: 'completed', verified: true, result: { path: input.args.path, content, lines: 1 } };
      }
      return { ok: false, status: 'rejected', error: 'unsupported' };
    }
  });
  const task = await orchestrator.submit({
    prompt: '把 out.txt 写好',
    permissionPreset: 'danger-full-access',
    workspaceRoot: workspace,
    planners: [{ id: 'scripted', label: 'scripted', adapter }]
  });
  const deadline = Date.now() + 8000;
  let current = tasks.get(task.taskId);
  while (!['completed', 'report_pending', 'blocked', 'failed', 'cancelled'].includes(current.status)) {
    if (Date.now() > deadline) throw new Error(`任务没有收敛：${current.status}`);
    await new Promise(resolve => setTimeout(resolve, 20));
    current = tasks.get(task.taskId);
  }
  assert.equal(extraResult?.errorCode, 'GOAL_EVIDENCE_SATISFIED', JSON.stringify(extraResult));
  assert.ok(!fs.existsSync(path.join(workspace, 'extra.txt')), '满足目标后不能再执行后续写入');
  assert.equal(current.status, 'completed', JSON.stringify({ status: current.status, error: current.error }));
});
