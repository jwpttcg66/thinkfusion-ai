import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeTaskEvent, phaseOfEvent } from '../out-test/shared/task-events.js';

const started = (sequence, id = 'e1') => ({
  type: 'round.started', taskId: 't', roundId: 'r', roundNumber: 1, inputType: 'user_prompt',
  at: 100, eventId: id, sequence, runId: 't', phase: 'planning'
});

test('事件按 sequence 排序，重复 eventId 不重复插入', () => {
  const a = started(2, 'e2');
  const b = started(1, 'e1');
  let list = mergeTaskEvent([a], b);
  assert.deepEqual(list.map(e => e.sequence), [1, 2]);
  list = mergeTaskEvent(list, a);
  assert.equal(list.length, 2);
});

test('模型调用事件按真实用途归入规划或评审阶段', () => {
  const call = {
    type: 'task.model.call.started', at: 1, taskId: 't', callId: 'c', requestId: 'c',
    sourceType: 'cloud', purpose: 'planning'
  };
  assert.equal(phaseOfEvent(call), 'planning');
  assert.equal(phaseOfEvent({ ...call, purpose: 'goal_analysis' }), 'understanding');
  assert.equal(phaseOfEvent({ ...call, purpose: 'plan_repair' }), 'planning');
  assert.equal(phaseOfEvent({ ...call, purpose: 'plan_review_lead' }), 'review');
  assert.equal(phaseOfEvent({ ...call, purpose: 'debate_challenge' }), 'review');
  assert.equal(phaseOfEvent({ ...call, purpose: 'execution_review' }), 'review');
  assert.equal(phaseOfEvent({ type: 'round.answer', purpose: 'goal_analysis' }), 'understanding');
  assert.equal(phaseOfEvent({ type: 'round.delta', purpose: 'goal_analysis' }), 'understanding');
  assert.equal(phaseOfEvent({ type: 'round.peer', purpose: 'planning' }), 'planning');
});

test('phase 映射覆盖关键阶段', () => {
  assert.equal(phaseOfEvent('round.answer'), 'planning');
  assert.equal(phaseOfEvent('plan.ready'), 'approval');
  assert.equal(phaseOfEvent('step.completed'), 'execution');
  assert.equal(phaseOfEvent('report.ready'), 'verification');
  assert.equal(phaseOfEvent('review.ready'), 'review');
  assert.equal(phaseOfEvent('task.failed'), 'terminal');
});

test('同一 stream 的流式片段只保留最新快照，不再逐条堆积', () => {
  let list = [];
  for (let i = 1; i <= 500; i += 1) {
    list = mergeTaskEvent(list, {
      type: 'round.delta', at: 1000 + i, taskId: 't1', runId: 't1', roundId: 'r1',
      streamId: 's1', text: `片段${String(i)}`, sequence: i
    });
  }
  assert.equal(list.length, 1, '500 个同 stream 片段只留 1 条');
  assert.equal(list[0].text, '片段500');
  list = mergeTaskEvent(list, {
    type: 'round.delta', at: 2000, taskId: 't1', runId: 't1', roundId: 'r1',
    streamId: 's2', text: '另一个成员', sequence: 501
  });
  assert.equal(list.length, 2, '不同 stream 各自保留一条');
});

test('顺序到达的事件直接追加；乱序才排序，不改变原有顺序语义', () => {
  const first = { type: 'log', at: 10, taskId: 't1', message: 'a', eventId: 'e1', sequence: 1 };
  const second = { type: 'log', at: 20, taskId: 't1', message: 'b', eventId: 'e2', sequence: 2 };
  const late = { type: 'log', at: 15, taskId: 't1', message: 'late', eventId: 'e3', sequence: 0 };
  let list = mergeTaskEvent([], first);
  list = mergeTaskEvent(list, second);
  assert.deepEqual(list.map(item => item.message), ['a', 'b']);
  list = mergeTaskEvent(list, late);
  assert.deepEqual(list.map(item => item.sequence), [0, 1, 2]);
  assert.equal(mergeTaskEvent(list, second).length, 3, '重复 eventId 不追加');
});
