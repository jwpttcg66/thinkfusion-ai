import assert from 'node:assert/strict';
import test from 'node:test';
import { fromAgentEvent, fromConversationEvent, fromTraceEntry, maskSecrets, projectActivity } from '../out-test/shared/observability.js';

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
