/**
 * 本地自动记忆：一次性任务不写入、明确长期规则自动落本地、按项目隔离和重启召回。
 *
 * 复用计划里的正反例：
 * - 「这次改完 src/b.js 后不要再跑测试」→ 不生成候选/记录；
 * - 「这个项目的集成测试统一用 ./gradlew integrationTest」→ PROJECT 自动 active；
 * - 「以后所有项目的代码评审先列会阻止合入的问题」→ GLOBAL 自动 active；
 * - 混合消息只取长期片段；
 * - 同项目重启可召回，项目 B 不继承；
 * - 重复幂等、同标题修订替代、冲突暂停召回、关闭记忆后不写。
 *
 * Run with: npm run test:auto-memory
 */
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MemoryService } from '../out-test/main/memory/service.js';
import { extractFromMessage } from '../out-test/main/memory/extract.js';
import { MEMORY_DEFAULTS } from '../out-test/shared/memory.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-auto-memory-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

let seq = 0;
function service(name) {
  seq += 1;
  return new MemoryService({ file: path.join(dir, `${name}-${String(seq)}.sqlite`) });
}

const msg = (text, overrides = {}) => ({
  conversationId: 'c1',
  messageId: `m-${String(seq)}-${Math.random().toString(36).slice(2, 8)}`,
  text,
  role: 'user',
  projectId: 'p_alpha',
  projectRoot: '/repo/alpha',
  ...overrides
});

const S = { ...MEMORY_DEFAULTS };

test('一次性任务里的「不要再」不生成候选', () => {
  const oneOff = '这次改完 src/b.js 后不要再跑测试';
  assert.equal(extractFromMessage(msg(oneOff), S).candidates.length, 0);
  const s = service('one-off');
  const result = s.extractMessage(msg(oneOff));
  assert.equal(result.stored.length, 0);
  assert.equal(s.listRecords({ status: 'active' }).length, 0);
  s.close();
});

test('带「这个项目」的普通提问不是长期规则', () => {
  const question = '这个项目集成测试用什么命令？';
  assert.equal(extractFromMessage(msg(question), S).candidates.length, 0);
});

test('明确的项目长期规则自动写入 PROJECT，无需审批', () => {
  const s = service('project');
  const text = '这个项目的集成测试统一用 ./gradlew integrationTest';
  const result = s.extractMessage(msg(text));
  assert.equal(result.stored.length, 1);
  assert.equal(result.stored[0].status, 'approved');
  const active = s.listRecords({ status: 'active' }).find(record => record.content.includes('gradlew integrationTest'));
  assert.ok(active);
  assert.equal(active.scope, 'PROJECT');
  assert.equal(active.scopeId, 'p_alpha');
  assert.ok(active.sourceRefs.some(ref => ref.startsWith('message:')));
  assert.ok(active.tags.includes('auto-written'));
  assert.ok(active.tags.length > 0, '至少保留 reason 标签');
  s.close();
});

test('明确的跨项目规则自动写入 GLOBAL，并在不同项目召回', () => {
  const s = service('global');
  const text = '以后所有项目的代码评审先列会阻止合入的问题';
  const result = s.extractMessage(msg(text));
  assert.equal(result.stored[0].status, 'approved');
  const active = s.listRecords({ status: 'active' })[0];
  assert.equal(active.scope, 'GLOBAL');
  assert.equal(active.scopeId, '');
  const a = s.recall({ question: '代码评审先列阻止合入的问题', conversationId: 'c1', projectId: 'p_alpha' });
  const b = s.recall({ question: '代码评审先列阻止合入的问题', conversationId: 'c2', projectId: 'p_beta' });
  assert.ok(a.included.some(record => record.memoryId === active.memoryId));
  assert.ok(b.included.some(record => record.memoryId === active.memoryId));
  s.close();
});

test('混合消息只提取长期片段，原消息不在测试里被删除', () => {
  const text = '以后提交信息一律用中文。这次改完 src/b.js 后不要再跑测试。';
  const result = extractFromMessage(msg(text), S);
  assert.equal(result.candidates.length, 1);
  assert.match(result.candidates[0].proposedContent, /提交信息/);
  assert.doesNotMatch(result.candidates[0].proposedContent, /src\/b\.js/);
  assert.doesNotMatch(result.candidates[0].proposedContent, /不要再跑测试/);
});

test('缺项目/工作区上下文时，明确的长期偏好进入 GLOBAL', () => {
  const unknown = extractFromMessage(
    { conversationId: 'c1', messageId: 'm1', text: '以后都不要再推送远端', role: 'user' },
    S
  );
  assert.equal(unknown.candidates.length, 1);
  assert.equal(unknown.candidates[0].proposedScope, 'GLOBAL');
  assert.equal(unknown.candidates[0].proposedScopeId, '');
});

test('项目打开时，个人默认偏好仍进入 GLOBAL 并可跨项目召回', () => {
  const s = service('personal-default');
  const result = s.extractMessage(msg('记住：默认用中文回复'));
  assert.equal(result.stored[0].status, 'approved');
  const active = s.listRecords({ status: 'active' })[0];
  assert.equal(active.scope, 'GLOBAL');
  const a = s.recall({ question: '默认用中文回复', conversationId: 'c1', projectId: 'p_alpha' });
  const b = s.recall({ question: '默认用中文回复', conversationId: 'c2', projectId: 'p_beta' });
  assert.ok(a.included.some(record => record.memoryId === active.memoryId));
  assert.ok(b.included.some(record => record.memoryId === active.memoryId));
  s.close();
});

test('重复表达幂等：同一规则只保留一条 active', () => {
  const s = service('dedupe');
  const text = '这个项目的集成测试统一用 ./gradlew integrationTest';
  s.extractMessage(msg(text));
  s.extractMessage(msg(text));
  const active = s.listRecords({ status: 'active' }).filter(record => record.content.includes('gradlew integrationTest'));
  assert.equal(active.length, 1);
  s.close();
});

test('同标题明确修订：旧版本被 superseded，只召回新版本', () => {
  const s = service('revision');
  const firstText = '记住：集成测试命令 ./gradlew integrationTest';
  const secondText = '记住：集成测试命令 ./gradlew integrationTest --info';
  s.extractMessage(msg(firstText));
  const first = s.listRecords({ status: 'active' }).find(record => record.content.includes('gradlew integrationTest'));
  assert.ok(first);
  s.extractMessage(msg(secondText, { messageId: 'm-rev' }));
  const all = s.listRecords({ limit: 200 });
  const old = all.find(record => record.memoryId === first.memoryId);
  const current = all.find(record => record.status === 'active' && record.content.includes('--info'));
  assert.equal(old.status, 'superseded');
  assert.ok(current);
  assert.equal(current.supersedes.includes(first.memoryId), true);
  const recall = s.recall({ question: '集成测试命令 gradlew integrationTest', conversationId: 'c1', projectId: 'p_alpha' });
  assert.ok(recall.included.some(record => record.memoryId === current.memoryId));
  assert.ok(!recall.included.some(record => record.memoryId === first.memoryId));
  assert.ok(recall.omitted.some(item => item.memoryId === first.memoryId && item.reason === 'superseded'));
  s.close();
});

test('项目隔离与重启：同项目召回，另一个项目不继承', () => {
  const file = path.join(dir, 'restart.sqlite');
  const a = new MemoryService({ file });
  const text = '这个项目的发布分支统一用 release/stable';
  a.extractMessage(msg(text));
  const active = a.listRecords({ status: 'active' })[0];
  assert.ok(active);
  a.close();

  const b = new MemoryService({ file });
  const same = b.recall({ question: '发布分支用哪个', conversationId: 'c2', projectId: 'p_alpha' });
  const other = b.recall({ question: '发布分支用哪个', conversationId: 'c3', projectId: 'p_beta' });
  assert.ok(same.included.some(record => record.memoryId === active.memoryId));
  assert.ok(!other.included.some(record => record.memoryId === active.memoryId));
  b.close();
});

test('冲突 active 两条同 key：全部暂停召回并记录 conflict', () => {
  const s = service('conflict');
  const input = {
    kind: 'preference', scope: 'PROJECT', scopeId: 'p_alpha',
    title: '提交信息语言', normalizedKey: '提交信息语言', status: 'active'
  };
  s.remember({ ...input, content: '提交信息用中文' });
  s.remember({ ...input, content: '提交信息用英文' });
  const recall = s.recall({ question: '提交信息语言', conversationId: 'c1', projectId: 'p_alpha' });
  assert.equal(recall.included.length, 0);
  assert.equal(recall.omitted.filter(item => item.reason === 'conflict').length, 2);
  s.close();
});

test('关闭记忆时不写；重新开启后新消息自动纳入', () => {
  const s = service('settings');
  const text = '这个项目的集成测试统一用 ./gradlew integrationTest';
  s.updateSettings({ enabled: false });
  assert.equal(s.extractMessage(msg(text)).stored.length, 0);
  assert.equal(s.listRecords({ status: 'active' }).length, 0);
  s.updateSettings({ enabled: true });
  assert.equal(s.extractMessage(msg(text, { messageId: 'm2' })).stored[0].status, 'approved');
  assert.equal(s.listRecords({ status: 'active' }).length, 1, '开启后自动纳入，无需评审');
  s.close();
});

test('记忆中心显示自动纳入理由/范围/来源；不再暴露固定条数/字数/写入开关', () => {
  const panel = fs.readFileSync(
    new URL('../src/renderer/src/components/MemoryPanel.tsx', import.meta.url),
    'utf8'
  );
  assert.match(panel, /自动纳入/);
  assert.doesNotMatch(panel, /autoWriteRules|budgetChars|maxRecords|单次注入上限|单次注入预算/);
  assert.doesNotMatch(panel, /待审候选|confirmCandidate|rejectCandidate/);
  assert.match(panel, /record\.tags/);
});

test('所有对话入口都带当前项目作用域，普通问答不再禁用项目记忆', () => {
  const runner = fs.readFileSync(
    new URL('../src/main/conversation-runner.ts', import.meta.url),
    'utf8'
  );
  assert.match(
    runner,
    /private memoryScopeFor\(conversation: Conversation, injectionPoint: string\): MemoryTaskScope/
  );
  assert.doesNotMatch(runner, /memoryScopeFor\([^)]*,\s*false\s*\)/);
  assert.match(runner, /\.\.\.\(projectRoot \? \{ projectId: projectIdForRoot\(projectRoot\) \} : \{\}\)/);
});
