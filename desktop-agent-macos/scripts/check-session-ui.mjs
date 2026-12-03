import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { nearSessionBottom, activeSessionMessage } from '../out-test/shared/session-scroll.js';
import { sessionElapsed, sessionStatus } from '../out-test/shared/session-progress.js';
import { buildTaskConversation } from '../out-test/shared/task-conversation.js';

test('阅读历史时没有用户消息可见，也能定位到此前最近一轮', () => {
  assert.equal(activeSessionMessage([{ id: 'first', top: -1500 }, { id: 'second', top: -500 }, { id: 'third', top: 900 }], 0), 'second');
  assert.equal(activeSessionMessage([{ id: 'first', top: 100 }], 0), 'first');
  assert.equal(activeSessionMessage([], 0), null);
});

test('滚动阈值覆盖短内容、贴底和已经离开最新区域', () => {
  assert.equal(nearSessionBottom({ top: 0, height: 300, viewport: 700 }), true);
  assert.equal(nearSessionBottom({ top: 252, height: 1000, viewport: 700 }), true);
  assert.equal(nearSessionBottom({ top: 150, height: 1000, viewport: 700 }), false);
});

test('会话转交后，任务暂停和等待确认优先于会话已回答，不再假完成', () => {
  assert.deepEqual(sessionStatus('paused', 'answered'), { label: '已暂停', ticking: false });
  assert.deepEqual(sessionStatus('awaiting_approval', 'answered'), { label: '等待确认计划', ticking: false });
  assert.deepEqual(sessionStatus('executing', 'answered'), { label: '正在执行', ticking: true });
  assert.deepEqual(sessionStatus(null, 'awaiting_user'), { label: '等待补充信息', ticking: false });
});

test('终态和暂停耗时固定在事实时间，恢复后才使用当前时间', () => {
  assert.equal(sessionElapsed(1000, 3500, 9000), 2500);
  assert.equal(sessionElapsed(1000, 3500, 12000), 2500);
  assert.equal(sessionElapsed(1000, null, 12000), 11000);
  assert.equal(sessionElapsed(null, 3500, 9000), null);
  assert.equal(sessionElapsed(5000, 3500, 9000), 0);
});

test('模型活动流保留真实调用关联，输出和 reasoning 不因展示重构丢失', () => {
  const entries = buildTaskConversation([
    { type: 'round.started', taskId: 't', roundId: 'r', at: 1 },
    { type: 'round.delta', taskId: 't', roundId: 'r', participantId: 'cli:qoder', modelCallId: 'actual-call', purpose: 'planning', text: '完整正文', reasoning: '真实思考', at: 2 }
  ]);
  const entry = entries.find(item => item.kind === 'member');
  assert.ok(entry);
  assert.equal(entry.callId, 'actual-call');
  assert.equal(entry.roundId, 'r');
  assert.equal(entry.text, '完整正文');
  assert.equal(entry.reasoning, '真实思考');
});

test('主容器独占滚动，模型全文不再被前端硬截断，胶囊不伪造固定进度', () => {
  const read = file => readFileSync(new URL('../src/' + file, import.meta.url), 'utf8');
  const conversation = read('renderer/src/components/ConversationView.tsx');
  const task = read('renderer/src/components/engineering/TaskConversation.tsx');
  const capsule = read('renderer/src/components/TaskPlanCapsule.tsx');
  assert.doesNotMatch(conversation, /scrollTop\s*=|scrollIntoView|ResizeObserver/);
  assert.doesNotMatch(task, /body\.slice\(0, 4000\)|json\.slice\(0, 4000\)/);
  assert.doesNotMatch(capsule, /stageIndex\s*\/\s*stageTotal|Math\.max\(doneCount/);
  const app = read('renderer/src/App.tsx');
  assert.match(app, /events=\{linkedTask \? events : \[\]\}/);
  const scrollOwner = read('renderer/src/hooks/useSessionScroll.ts');
  assert.doesNotMatch(scrollOwner, /if \(top < previousTop/);
});
