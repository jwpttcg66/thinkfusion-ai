import assert from 'node:assert/strict';
import test from 'node:test';
import { EMPTY_TASK_STREAM, isLive, reduceTaskStream } from '../out-test/shared/task-stream.js';

test('流按 roundId 隔离，旧轮次迟到 delta 被丢弃', () => {
  let s = reduceTaskStream(EMPTY_TASK_STREAM, { type: 'round.started', roundId: 'r1', at: 1 });
  s = reduceTaskStream(s, { type: 'round.delta', roundId: 'r1', text: 'hello', at: 2 });
  assert.equal(s.text, 'hello');
  assert.equal(isLive(s), true);
  s = reduceTaskStream(s, { type: 'round.answer', roundId: 'r1', text: 'hello', at: 3 });
  assert.equal(isLive(s), false, 'answer 后应结算');
  s = reduceTaskStream(s, { type: 'round.delta', roundId: 'r1', text: 'late', at: 4 });
  assert.equal(s.text, '', '已结算轮次的迟到 delta 必须忽略');
});

test('同一轮第一跳收口后，第二跳仍能继续 live 与 reasoning', () => {
  let s = reduceTaskStream(EMPTY_TASK_STREAM, { type: 'round.started', roundId: 'r1', at: 1 });
  s = reduceTaskStream(s, { type: 'round.delta', roundId: 'r1', streamId: 'goal', modelCallId: 'goal', text: '目标回复', at: 2 });
  s = reduceTaskStream(s, { type: 'round.answer', roundId: 'r1', modelCallId: 'goal', text: '目标回复', at: 3 });
  assert.equal(isLive(s), false);
  s = reduceTaskStream(s, { type: 'round.delta', roundId: 'r1', streamId: 'plan', modelCallId: 'plan', text: '计划半句', reasoning: '规划推理', at: 4 });
  assert.equal(s.text, '计划半句');
  assert.equal(s.reasoning, '规划推理');
  assert.equal(isLive(s), true);
  s = reduceTaskStream(s, { type: 'round.delta', roundId: 'r1', streamId: 'goal', modelCallId: 'goal', text: '迟到目标回复', at: 5 });
  assert.equal(s.text, '计划半句', '已收口目标调的迟到 delta 不得覆盖计划调');
  s = reduceTaskStream(s, { type: 'task.model.call.finished', roundId: 'r1', callId: 'plan', status: 'completed', at: 6 });
  assert.equal(isLive(s), false, '第二跳没有 round.answer，finished 也必须收口 live');
  assert.equal(s.text, '');
  s = reduceTaskStream(s, { type: 'round.delta', roundId: 'r1', streamId: 'goal', modelCallId: 'goal', text: '第二跳结束后才到的目标回复', at: 7 });
  assert.equal(isLive(s), false, '第一跳已收口，第二跳结束后到达的迟到 delta 不得复活 live');
  assert.equal(s.text, '');
});

test('多成员规划只保留第一条活跃 stream，前一条收口后才切下一条', () => {
  let s = reduceTaskStream(EMPTY_TASK_STREAM, { type: 'round.started', roundId: 'r1', at: 1 });
  s = reduceTaskStream(s, { type: 'round.delta', roundId: 'r1', streamId: 'goal', modelCallId: 'goal', text: '目标回复', at: 2 });
  s = reduceTaskStream(s, { type: 'round.answer', roundId: 'r1', modelCallId: 'goal', text: '目标回复', at: 3 });
  s = reduceTaskStream(s, { type: 'round.delta', roundId: 'r1', streamId: 'lead', modelCallId: 'lead', text: '主导计划', at: 4 });
  s = reduceTaskStream(s, { type: 'round.delta', roundId: 'r1', streamId: 'peer', modelCallId: 'peer', text: '旁听计划', at: 5 });
  assert.equal(s.streamId, 'lead');
  assert.equal(s.text, '主导计划', '主导未收口时，旁听 delta 不能抢走 singleton live');
  s = reduceTaskStream(s, { type: 'round.delta', roundId: 'r1', streamId: 'lead', modelCallId: 'lead', text: '主导计划续', at: 6 });
  assert.equal(s.text, '主导计划续');
  s = reduceTaskStream(s, { type: 'task.model.call.finished', roundId: 'r1', callId: 'lead', status: 'completed', at: 7 });
  s = reduceTaskStream(s, { type: 'round.delta', roundId: 'r1', streamId: 'peer', modelCallId: 'peer', text: '旁听计划', at: 8 });
  assert.equal(s.streamId, 'peer');
  assert.equal(s.text, '旁听计划', '前一条活跃 stream 收口后，下一条才能接续');
});

test('新一轮开始清空上一轮临时输出，终态清空全部', () => {
  let s = reduceTaskStream(EMPTY_TASK_STREAM, { type: 'round.started', roundId: 'r1', at: 1 });
  s = reduceTaskStream(s, { type: 'round.delta', roundId: 'r1', text: 'old', reasoning: 'internal', at: 2 });
  s = reduceTaskStream(s, { type: 'round.delta', roundId: 'r2', text: 'other', at: 3 });
  assert.equal(s.text, 'old', '不同轮次的 delta 必须被丢弃');
  s = reduceTaskStream(s, { type: 'round.started', roundId: 'r2', at: 4 });
  assert.equal(s.text, '');
  assert.equal(s.reasoning, '');
  s = reduceTaskStream(s, { type: 'round.delta', roundId: 'r2', text: 'new', at: 5 });
  assert.equal(s.text, 'new');
  s = reduceTaskStream(s, { type: 'task.failed', at: 6 });
  assert.deepEqual(s, EMPTY_TASK_STREAM);
});
