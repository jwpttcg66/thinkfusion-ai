import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { nearSessionBottom, activeSessionMessage } from '../out-test/shared/session-scroll.js';
import { sessionElapsed, sessionStatus, isConversationActive, isConversationWaiting, isConversationTerminal } from '../out-test/shared/session-progress.js';
import { buildTaskConversation, modelOutputParts } from '../out-test/shared/task-conversation.js';
import { buildParallelLanes, shouldShowParallelRail } from '../out-test/shared/parallel-lanes.js';
import { debatersFor, ownershipOf } from '../out-test/main/debate/ownership.js';
import { turnRouteOf } from '../out-test/shared/turn-route.js';

const user = (id, at) => ({ role: 'user', conversationId: 'parallel-test', messageId: id, text: id, at });
const answer = (id, channelId, at) => ({ role: 'channel', conversationId: 'parallel-test', messageId: id, channelId, text: '实际回答', at });

test('已完成工程判定、单源和重复同源回答不冒充并行运行', () => {
  for (const messages of [
    [user('u', 1), answer('routing', '__routing__', 2)],
    [user('u', 1), answer('a', 'cli:qoder', 2)],
    [user('u', 1), answer('a', 'cli:qoder', 2), answer('b', 'cli:qoder', 3)]
  ]) assert.equal(shouldShowParallelRail(buildParallelLanes({ messages }), true), false);
});

test('多源当前轮仍有实际输出才显示，完成或停止后不再显示停止操作', () => {
  const input = { messages: [user('u', 1), answer('a', 'source-a', 2)], deltas: { 'source-b': { text: '实际增量', reasoning: '', done: false } }, live: true, now: 3 };
  assert.equal(shouldShowParallelRail(buildParallelLanes(input), true), true);
  assert.equal(shouldShowParallelRail(buildParallelLanes(input), false), false);
  const finished = { ...input, deltas: { 'source-b': { text: '已结束', reasoning: '', done: true } } };
  assert.equal(shouldShowParallelRail(buildParallelLanes(finished), true), false);
});

test('旧轮多源记录不能触发新轮单源浮层，旧回答不吞掉本轮同源增量', () => {
  const messages = [user('u1', 1), answer('a', 'source-a', 2), answer('b', 'source-b', 3), user('u2', 4)];
  const turns = buildParallelLanes({ messages, deltas: { 'source-a': { text: '本轮增量', reasoning: '', done: false } }, live: true, now: 5 });
  assert.equal(turns[0].lanes.length, 2);
  assert.equal(turns[1].lanes[0].text, '本轮增量');
  assert.equal(shouldShowParallelRail(turns, true), false);
});

test('停止按钮复核当前运行条件，不再对终态无条件派发停止', () => {
  const source = readFileSync(new URL('../src/renderer/src/components/ParallelConversationRail.tsx', import.meta.url), 'utf8');
  assert.match(source, /if \(shouldShowParallelRail\(turns, props\.live\)\) props\.onInterrupt\(\)/);
  assert.doesNotMatch(source, /onClick=\{props\.onInterrupt\}/);
});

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

test('会话状态的「进行中 / 等人 / 终态」只有一份判据', () => {
  assert.equal(isConversationActive('thinking'), true);
  assert.equal(isConversationActive('collecting'), true);
  assert.equal(isConversationActive('synthesizing'), true);
  // 历史值：当前没有代码会写它，但旧数据读回来时要按进行中处理。
  assert.equal(isConversationActive('comparing'), true);
  assert.equal(isConversationActive('awaiting_user'), false);
  assert.equal(isConversationActive('answered'), false);

  assert.equal(isConversationWaiting('awaiting_user'), true);
  assert.equal(isConversationWaiting('thinking'), false);

  assert.equal(isConversationTerminal('answered'), true);
  assert.equal(isConversationTerminal('failed'), true);
  assert.equal(isConversationTerminal('cancelled'), true);
  assert.equal(isConversationTerminal('thinking'), false);

  // 防回归：四处消费方不许再各写一份字面量名单。
  const read = file => readFileSync(new URL('../src/' + file, import.meta.url), 'utf8');
  for (const file of [
    'main/conversation-runner.ts',
    'main/index.ts',
    'renderer/src/App.tsx',
    'renderer/src/components/ConversationView.tsx'
  ]) {
    assert.doesNotMatch(read(file), /\['thinking', 'collecting', 'comparing', 'synthesizing'\]/, file);
  }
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


test('计划协议与解释分开展示，流式未闭合 JSON 不铺进正文', () => {
  const json = '{"protocol":"desktop-agent/v1","type":"plan","steps":[]}';
  const mixed = ['前序说明', '```json', json, '```', '后续说明'].join('\n');
  const parts = modelOutputParts(mixed, 'planning');
  assert.match(parts.body, /前序说明/);
  assert.match(parts.body, /后续说明/);
  assert.doesNotMatch(parts.body, /desktop-agent/);
  assert.match(parts.protocol, /desktop-agent/);
  assert.equal(modelOutputParts('\u0060\u0060\u0060json\n{"pro', 'planning').body, '');
  assert.equal(modelOutputParts('{"pro', 'planning').body, '');
  const example = '\u0060\u0060\u0060json\n{"value":1}\n\u0060\u0060\u0060';
  assert.equal(modelOutputParts(example, 'goal_analysis').body, example);
  const normal = '普通解释\n\u0060\u0060\u0060java\nclass Demo {}\n\u0060\u0060\u0060';
  assert.equal(modelOutputParts(normal).body, normal);
});

test('输入框允许用 @ 点名，保留底栏模型与 CLI 及任务换源入口', () => {
  const input = readFileSync(new URL('../src/renderer/src/components/TaskInput.tsx', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../src/renderer/src/App.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(input, /turnSource|本轮来源|className="label">技能</);
  assert.match(input, /setMenu\(menu === 'models' \? 'none' : 'models'\)[\s\S]*?className="label">模型与 CLI</);
  assert.doesNotMatch(input, /onChooseModels/);
  assert.match(input, /onChooseSkills=\{.*setMenu\('skills'\)/);
  assert.match(app, /turnSource: mentionedSource/);
  assert.match(input, /aria-label="@ 候选"/);
  assert.match(app, /window\.agentAPI\.switchTaskSource\(/);
});

const executionConfig = patch => ({
  executionMode: 'cloud',
  fallbackEnabled: false,
  privacyMode: 'allow-cloud',
  ...patch
});
const sourceMap = map => id => map[id];

test('执行阶段归属：一类方式只用一类成员，混合按规则择一', () => {
  const src = sourceMap({ w: 'web', l: 'local', c: 'cloud', q: 'cli' });
  // 显式点名
  assert.equal(ownershipOf(executionConfig({ leadAgentId: 'l' }), [], new Set(), src).mode, 'local');
  assert.equal(ownershipOf(executionConfig({ leadAgentId: 'c' }), [], new Set(), src).mode, 'cloud');
  // CLI 归云端一类
  assert.equal(ownershipOf(executionConfig({ leadAgentId: 'q' }), [], new Set(), src).mode, 'cloud');
  // 网页不能主导：点了网页也按执行档继续挑模型
  assert.equal(ownershipOf(executionConfig({ leadAgentId: 'w' }), [], new Set(), src).mode, 'cloud');
  // 混合择一：云端优先，其次本地，都没有时云端兜底并说明网页不能主导
  assert.equal(ownershipOf(executionConfig({ executionMode: 'hybrid' }), [], new Set(['l', 'c']), src).mode, 'cloud');
  assert.equal(ownershipOf(executionConfig({ executionMode: 'hybrid' }), [], new Set(['l']), src).mode, 'local');
  assert.match(
    ownershipOf(executionConfig({ executionMode: 'hybrid' }), [], new Set(), src).reason,
    /网页只能作为来源/
  );
  assert.equal(ownershipOf(executionConfig({ executionMode: 'local' }), [], new Set(), src).mode, 'local');
});

test('辩手名单只取与归属同类的成员，网页永不进场', () => {
  const src = sourceMap({ w: 'web', l: 'local', c: 'cloud' });
  assert.deepEqual(debatersFor('local', [], new Set(['w', 'l', 'c']), src), ['l']);
  assert.deepEqual(debatersFor('cloud', [], new Set(['w', 'l', 'c']), src), ['c']);
});

test('一轮路由只有一个派生视图：工程判定、任务类型与交付形态同源', () => {
  const routing = { taskKind: 'engineering_execution', source: 'model', reason: '要改文件', stages: ['execution'] };
  const route = turnRouteOf({ workspaceMode: 'engineering', intent: 'workspace', routing });
  assert.equal(route.engineering, true);
  assert.equal(route.taskKind, 'engineering_execution');
  assert.equal(route.deliverable, 'implementation');
  assert.equal(route.source, 'model');
  assert.equal(route.reason, '要改文件');

  const plain = turnRouteOf({ intent: 'answer', intentReason: '默认问答' });
  assert.equal(plain.engineering, false);
  assert.equal(plain.taskKind, 'answer');
  assert.equal(plain.deliverable, 'answer');

  const plan = turnRouteOf({ intent: 'research', routing: { taskKind: 'plan', source: 'rule', reason: '只做计划' } });
  assert.equal(plan.deliverable, 'plan');
});
