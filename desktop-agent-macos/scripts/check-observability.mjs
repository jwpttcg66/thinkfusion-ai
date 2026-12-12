import assert from 'node:assert/strict';
import test from 'node:test';
import { activityDescription, fromAgentEvent, fromConversationEvent, fromTraceEntry, maskSecrets, projectActivity } from '../out-test/shared/observability.js';

test('AgentEvent 投影：reasoning 与 tool 分类/阶段/身份正确', () => {
  const reasoning = fromAgentEvent({
    type: 'round.delta', at: 10, taskId: 't', roundId: 'r', streamId: 's',
    text: 'answer', reasoning: 'think', mode: 'snapshot', providerId: 'cloud', modelId: 'm',
    eventId: 'e1', sequence: 1, runId: 't', phase: 'planning'
  });
  assert.equal(reasoning.category, 'reasoning');
  assert.equal(reasoning.phase, 'streaming');
  assert.equal(reasoning.actor.type, 'model');
  assert.equal(reasoning.actor.provider, 'cloud');

  const tool = fromAgentEvent({
    type: 'step.preparing', at: 11, taskId: 't', roundId: 'r', stepId: 's1', callId: 's1',
    tool: 'fs.readFile', args: { path: 'a' }, eventId: 'e2', sequence: 2, runId: 't'
  });
  assert.equal(tool.category, 'tool');
  assert.equal(tool.phase, 'preparing');
  assert.equal(tool.callId, 's1');

  const answer = fromAgentEvent({
    type: 'round.answer', at: 12, taskId: 't', roundId: 'r', modelCallId: 'goal',
    text: '目标回复', purpose: 'goal_analysis', eventId: 'e3', sequence: 3, runId: 't'
  });
  assert.equal(answer.callId, 'goal');
});

test('模型调用事件投影保留用途、终态与成员身份', () => {
  const started = fromAgentEvent({
    type: 'task.model.call.started', at: 1, taskId: 't', roundId: 'r', callId: 'c', requestId: 'c',
    purpose: 'planning', sourceType: 'cloud', participantId: 'lead', eventId: 'm1', sequence: 1, runId: 't'
  });
  assert.equal(started.category, 'planning');
  assert.equal(started.phase, 'started');
  assert.equal(started.actor.id, 'lead');

  for (const [status, phase] of [['completed', 'completed'], ['failed', 'failed'], ['timeout', 'failed'], ['cancelled', 'cancelled'], ['interrupted', 'failed']]) {
    const finished = fromAgentEvent({
      type: 'task.model.call.finished', at: 2, taskId: 't', roundId: 'r', callId: 'c', requestId: 'c',
      purpose: 'execution_review', sourceType: 'cloud', status, participantId: 'reviewer',
      providerId: 'cloud', modelId: 'glm-test', eventId: `m2-${status}`, sequence: 2, runId: 't'
    });
    assert.equal(finished.category, 'review');
    assert.equal(finished.phase, phase);
    assert.equal(finished.actor.type, 'model');
    assert.equal(finished.actor.id, 'reviewer');
    assert.equal(finished.actor.model, 'glm-test');
  }
});

test('Trace / Conversation 可投影到同一事件，按 sequence 去重排序', () => {
  const trace = fromTraceEntry({
    seq: 3, at: 30, conversationId: 'c', turn: 1, step: 0, kind: 'step', phase: 'end',
    stage: 'answer', status: 'ok', actorId: 'm', reasoning: 'why'
  }, { taskId: 't' });
  assert.equal(trace.category, 'reasoning');
  assert.equal(trace.sequence, 3);

  const conv = fromConversationEvent(
    { type: 'conversation.updated', at: 20, conversation: { conversationId: 'c', status: 'answered' } },
    { eventId: 'c1', sequence: 1 }
  );
  assert.equal(conv.category, 'lifecycle');

  const list = projectActivity([trace, trace, conv]);
  assert.equal(list.length, 2);
  assert.deepEqual(list.map(e => e.sequence), [1, 3]);
});


test('同一 stream 的 reasoning 增量合并为一条活动', () => {
  const a = fromAgentEvent({ type: 'round.delta', at: 1, taskId: 't', roundId: 'r', streamId: 's', reasoning: 'a', eventId: 'e1', sequence: 1, runId: 't' });
  const b = fromAgentEvent({ type: 'round.delta', at: 2, taskId: 't', roundId: 'r', streamId: 's', reasoning: 'ab', eventId: 'e2', sequence: 2, runId: 't' });
  const c = fromAgentEvent({ type: 'round.delta', at: 3, taskId: 't', roundId: 'r2', streamId: 's2', reasoning: 'x', eventId: 'e3', sequence: 3, runId: 't' });
  const list = projectActivity([a, b, c]);
  assert.equal(list.length, 2);
  assert.equal(list[0].payload.reasoning, 'ab');
});


test('检查器/导出前敏感字段脱敏', () => {
  const masked = maskSecrets({ apiKey: 'secret', nested: { token: 'x', safe: 1 } });
  assert.equal(masked.apiKey, '***');
  assert.equal(masked.nested.token, '***');
  assert.equal(masked.nested.safe, 1);
});


test('阶段开始完成跳过如实投影，系统来源不再统称任务编排', () => {
  for (const [type, phase] of [['cycle.stage.started', 'started'], ['cycle.stage.completed', 'completed'], ['cycle.stage.skipped', 'skipped']]) {
    const raw = { type, taskId: 't', at: 1, stage: 'ANALYSIS', reason: '没有单独执行', roundId: 'r', eventId: 'e', sequence: 2 };
    const event = fromAgentEvent(raw);
    assert.equal(event.phase, phase);
    assert.equal(event.actor.label, '阶段状态');
    assert.equal(event.roundId, 'r');
    assert.deepEqual(event.payload, raw);
    assert.match(activityDescription(event), /工程分析/);
  }
  for (const [type, label] of [['task.updated', '任务状态'], ['work.task.status', '子任务状态'], ['cycle.subtask.snapshot', '执行快照'], ['cycle.decision.created', '循环决策'], ['report.ready', '执行验证']]) {
    assert.equal(fromAgentEvent({ type, taskId: 't', at: 1 }).actor.label, label);
  }
});

test('关闭辩论与规则审核不能展示成执行了模型协作', () => {
  const skipped = fromAgentEvent({ type: 'plan.debated', at: 1, taskId: 't', debate: { status: 'skipped', skippedReason: '单模型策略关闭', participants: [], topics: [] } });
  assert.equal(skipped.phase, 'skipped');
  assert.match(activityDescription(skipped), /辩论已跳过：单模型策略关闭/);
  const rules = fromAgentEvent({ type: 'review.ready', at: 2, taskId: 't', backend: 'rules' });
  assert.equal(rules.actor.label, '规则检查');
  assert.equal(rules.phase, 'completed');
  assert.match(activityDescription(rules), /不代表模型审核已执行/);
  assert.equal(fromAgentEvent({ type: 'review.ready', at: 2, taskId: 't', backend: 'model' }).actor.label, '模型审核');
});


test('执行衔接不是工具调用，不生成永远进行中的空工具记录', () => {
  const raw = { type: 'execution.bridge', taskId: 't', roundId: 'r', at: 1, action: 'execute' };
  const event = fromAgentEvent(raw);
  assert.equal(event.category, 'lifecycle');
  assert.equal(event.actor.label, '执行衔接');
  assert.deepEqual(event.payload, raw);
});
