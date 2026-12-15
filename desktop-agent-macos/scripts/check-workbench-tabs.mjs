/**
 * 工程工作台三页：共用调用身份、轨迹去重、输出前置、统计只算消耗。
 * Run: npm run test:workbench-tabs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  buildTrajectory,
  groupModelCalls,
  groupToolCalls,
  summarizeModelCalls,
  summarizeToolCalls,
  verificationFailures
} from '../out-test/shared/workbench-activity.js';

const event = (overrides) => ({
  eventId: `e-${Math.random().toString(36).slice(2)}`,
  taskId: 't1',
  runId: 'run1',
  roundId: 'r1',
  sequence: 1,
  occurredAt: 100,
  actor: { type: 'tool', id: 'tool', label: 'tool' },
  category: 'tool',
  phase: 'started',
  payload: {},
  ...overrides
});

const step = (type, overrides = {}) => event({
  callId: 'c1',
  stepId: 's1',
  category: 'tool',
  phase: type === 'step.completed' ? 'completed' : type === 'step.failed' ? 'failed' : 'started',
  payload: { type, tool: 'fs.writeFile', stepId: 's1', callId: 'c1', ...(overrides.payload ?? {}) },
  ...overrides,
  callId: overrides.callId ?? 'c1',
  stepId: overrides.stepId ?? 's1'
});

test('一次工具调用只归一条：准备/开始/完成折进同一条，跨轮同 callId 不串组', () => {
  const rows = groupToolCalls([
    step('step.preparing'),
    step('step.started'),
    step('step.completed', { payload: { type: 'step.completed', tool: 'fs.writeFile', stepId: 's1', callId: 'c1', durationMs: 12 } }),
    step('step.started', { roundId: 'r2', eventId: 'r2-start' }),
    step('step.completed', { roundId: 'r2', eventId: 'r2-done', payload: { type: 'step.completed', tool: 'fs.writeFile', stepId: 's1', callId: 'c1', durationMs: 8 } })
  ]);
  assert.equal(rows.length, 2, '同一 callId 出现在两轮要保留两条');
  assert.equal(rows[0].status, 'completed');
  assert.equal(rows[0].durationMs, 12);
  assert.equal(rows[0].roundId, 'r1');
  assert.equal(rows[1].roundId, 'r2');
});

test('执行失败与派发前拒绝分开计数', () => {
  const rows = groupToolCalls([
    step('step.started', { payload: { type: 'step.started', tool: 'shell.run', stepId: 's1', callId: 'c1' } }),
    step('step.failed', { payload: { type: 'step.failed', tool: 'shell.run', stepId: 's1', callId: 'c1', error: 'exit 1' } }),
    step('step.approval-resolved', { callId: 'c2', payload: { type: 'step.approval-resolved', stepId: 's2', approved: false, reason: '用户拒绝' } })
  ]);
  const summary = summarizeToolCalls(rows).find(row => row.tool === 'shell.run');
  assert.equal(summary?.failed, 1);
  assert.equal(summary?.rejected, 0, '执行失败不算派发前拒绝');
  assert.ok(rows.some(row => row.rejected), '审批拒绝要有独立状态');
});

test('模型调用按轮次和调用 id 归组；无结束记录保持未知，Token 缺失不补 0', () => {
  const rows = groupModelCalls([
    event({ callId: 'm1', category: 'review', phase: 'started', payload: { type: 'task.model.call.started', callId: 'm1', purpose: 'tool_loop', modelId: 'm' } }),
    event({ callId: 'm1', category: 'review', phase: 'completed', occurredAt: 160, payload: { type: 'task.model.call.finished', callId: 'm1', purpose: 'tool_loop', modelId: 'm', status: 'completed', usage: { inputTokens: 4, outputTokens: 6 } } }),
    event({ callId: 'm1', category: 'review', phase: 'started', roundId: 'r2', payload: { type: 'task.model.call.started', callId: 'm1', purpose: 'tool_loop', modelId: 'm' } })
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].tokens, 10, '没有 totalTokens 时按输入+输出汇总');
  assert.equal(rows[1].tokens, null);
  const summary = summarizeModelCalls(rows);
  assert.equal(summary[0].tokenCalls, 1);
  assert.equal(summary[0].calls, 2);
});

test('轨迹是一条时间线：阶段、工具、轮次/决策标记按发生顺序，工具不重复', () => {
  const events = [
    { type: 'stage.transition.recorded', at: 10, taskId: 't1', workId: 't1', cycleId: 'c', eventId: 'st1', runId: 'run1', sequence: 1, record: { transitionId: 'tr1', taskId: 't1', workId: 't1', cycleId: 'c', runId: 'run1', roundId: 'r1', stage: 'IMPLEMENTATION', from: 'PLANNING', stageInstance: 1, trigger: 'INTERNAL', reason: '', evidenceRefs: [], at: 10 } },
    { type: 'round.started', at: 5, taskId: 't1', roundId: 'r1', roundNumber: 1, inputType: 'user_prompt', eventId: 'rs1', runId: 'run1', sequence: 0 },
    { type: 'cycle.decision.created', at: 20, taskId: 't1', roundId: 'r1', decisionType: 'REPAIR', reason: '验证失败', eventId: 'd1', runId: 'run1', sequence: 2 }
  ];
  const activity = [
    event({ eventId: 'a1', callId: 'c1', stepId: 's1', category: 'tool', payload: { type: 'step.started', tool: 'shell.run', stepId: 's1', callId: 'c1' } }),
    event({ eventId: 'a2', callId: 'c1', stepId: 's1', category: 'tool', payload: { type: 'step.completed', tool: 'shell.run', stepId: 's1', callId: 'c1', durationMs: 5 } }),
    event({ eventId: 'a3', occurredAt: 5, category: 'lifecycle', payload: { type: 'round.started', roundNumber: 1, inputType: 'user_prompt' } }),
    event({ eventId: 'a4', occurredAt: 20, category: 'lifecycle', payload: { type: 'cycle.decision.created', decisionType: 'REPAIR', reason: '验证失败' } })
  ];
  const nodes = buildTrajectory(events, activity);
  assert.equal(nodes.filter(node => node.kind === 'tool').length, 1, '一次调用只出现一条');
  assert.equal(nodes[0].kind, 'marker');
  assert.ok(nodes.some(node => node.kind === 'stage'));
  const cycle = nodes.find(node => node.kind === 'marker' && node.label.includes('循环决策'));
  assert.ok(cycle);
  assert.match(cycle.label, /需要修复/);
  assert.doesNotMatch(cycle.label, /REPAIR/);
});

test('轨迹显示下一动作、目标收口与完成判定，并能看到具名缺口', () => {
  const events = [
    {
      type: 'task.completion.decided',
      at: 30,
      taskId: 't1',
      eventId: 'cd1',
      runId: 'run1',
      sequence: 3,
      decision: {
        taskId: 't1',
        evidenceVersion: 'g1:r1:1',
        exit: 'failed',
        nextAction: 'open_next_round',
        reason: '目标还差一项',
        acceptance: { verdict: 'unverified', conditions: [], unmet: [], evidenceVersion: 'g1:r1:1', evaluatedAt: 30, source: 'current' },
        unmet: [],
        goalFit: null,
        missingEvidence: [{ description: '生成 reports/out.json', missingObservation: '回读 reports/out.json', allowedScope: '只补这一项', requiredTools: ['fs.writeFile'] }],
        review: 'passed',
        decidedAt: 30
      }
    }
  ];
  const activity = [
    event({ eventId: 'a1', occurredAt: 5, category: 'lifecycle', payload: { type: 'task.next_action.prepared', action: { actionId: 'act-1', trigger: { kind: 'initial' }, goalVersion: 1 } } }),
    event({ eventId: 'a2', occurredAt: 20, category: 'delivery', payload: { type: 'goal.evidence.satisfied', reason: '文件已写入并回读', evidenceRefs: ['evidence:1'], blockedCallCount: 2 } }),
    event({ eventId: 'a3', occurredAt: 30, category: 'delivery', payload: { type: 'task.completion.decided', decision: events[0].decision } })
  ];
  const nodes = buildTrajectory(events, activity);
  assert.ok(nodes.some(node => node.label === '下一动作已准备'), '轨迹要能定位动作记录');
  assert.ok(nodes.some(node => node.label === '轮内目标证据已满足'), '轨迹要显示轮内收口事实');
  const decision = nodes.find(node => node.label?.startsWith('完成判定'));
  assert.ok(decision, '轨迹要有完成判定节点');
  assert.match(decision.detail, /reports\/out\.json/);
  assert.match(decision.detail, /下一动作：先修复再进下一轮/);
  assert.doesNotMatch(decision.detail, /下一动作：开下一轮/);
  assert.doesNotMatch(decision.detail, /open_next_round|missing_evidence/);
});

test('页签与输出首屏顺序：主对话保留、交付在原始事件之前、统计不移入逐轮/恢复卡', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const bar = fs.readFileSync(path.join(root, 'src/renderer/src/components/engineering/EngineeringWorkbenchBar.tsx'), 'utf8');
  assert.match(bar, /id: 'conversation'/);
  assert.match(bar, /id: 'trajectory'/);
  assert.match(bar, /id: 'output'/);
  assert.match(bar, /id: 'stats'/);
  const app = fs.readFileSync(path.join(root, 'src/renderer/src/App.tsx'), 'utf8');
  const delivery = app.indexOf('className="card delivery"');
  const raw = app.indexOf('className="card wb-raw"');
  assert.ok(delivery >= 0 && raw > delivery, '交付摘要要排在原始事件详情之前');
  const stats = app.slice(app.indexOf("workbenchTab === 'stats'"), app.indexOf("workbenchTab === 'stats'") + 1200);
  assert.doesNotMatch(stats, /ExecutionHistory|TaskContextCard/, '统计页只保留聚合与明细入口');
});


test('主对话不被轨迹污染：对话页签渲染 TaskConversation，轨迹只在轨迹页', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const app = fs.readFileSync(path.join(root, 'src/renderer/src/App.tsx'), 'utf8');
  const conversation = app.indexOf("workbenchTab === 'conversation' && (\n              <>\n                <GoalRevisionConfirm");
  assert.ok(conversation >= 0, '对话页签要保留原来的目标卡与主对话');
  const conversationBlock = app.slice(conversation, conversation + 4000);
  assert.match(conversationBlock, /<TaskConversation/);
  const trajectory = app.indexOf("workbenchTab === 'trajectory' && (");
  assert.ok(trajectory >= 0);
  const trajectoryBlock = app.slice(trajectory, trajectory + 4000);
  assert.match(trajectoryBlock, /<TaskTrajectory/);
  assert.doesNotMatch(trajectoryBlock, /<TaskConversation/);
});

test('任务工作台不叠加会话级轨迹/统计面板，切页走统一滚动恢复', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const app = fs.readFileSync(path.join(root, 'src/renderer/src/App.tsx'), 'utf8');
  assert.match(
    app,
    /showingConversation && activeConversation && !linkedTask && conversationTab === 'trajectory'/
  );
  assert.match(
    app,
    /showingConversation && activeConversation && !linkedTask && conversationTab === 'stats'/
  );
  assert.doesNotMatch(app, /onClick=\{\(\) => setConversationTab\('(?:trajectory|stats)'\)\}/);
});


test('验证失败也进入失败分布：工具都完成时统计不能显示 0 失败', () => {
  const rows = verificationFailures([
    {
      type: 'report.ready', at: 1, taskId: 't1', roundId: 'r1', eventId: 'rep1', runId: 'run1', sequence: 1,
      report: {
        verification: {
          verified: false,
          checks: {
            compile: { status: 'skipped' },
            tests: { status: 'failed' },
            run: { status: 'skipped' },
            diagnostics: { status: 'skipped' }
          }
        }
      }
    }
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].label, '验证 · 测试');
  assert.equal(rows[0].failed, 1);
  assert.equal(rows[0].eventId, 'rep1');
});
