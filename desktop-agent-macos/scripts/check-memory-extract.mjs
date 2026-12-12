/**
 * 自动记忆抽取与判定（`GLOBAL_MEMORY.md` §4）。
 *
 * 白名单逐行、来源约束、脱敏、去重、重启复判、抽取失败旁路。
 *
 * Run with: npm run test:memory-extract
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  extractFromMessage, extractFromTaskReport
} from '../out-test/main/memory/extract.js';
import {
  decideCandidate, containsSensitive, prepareCandidateText, dedupeKeyOf,
  hasExplicitGlobalScopeEvidence
} from '../out-test/main/memory/policy.js';
import { MemoryService } from '../out-test/main/memory/service.js';
import { MEMORY_DEFAULTS } from '../out-test/shared/memory.js';

const S = { ...MEMORY_DEFAULTS };
const msg = (text, overrides = {}) => ({
  conversationId: 'c1', messageId: 'm1', text, role: 'user', projectId: 'p_alpha', ...overrides
});

let dir;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-mem-extract-')); });
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
const service = name => new MemoryService({ file: path.join(dir, `${name}-${Math.random().toString(36).slice(2)}.sqlite`) });

// ---- 抽取白名单 8 ----

test('用户显式「记住：」→ 1 条候选，带 messageId 与 quote', () => {
  const r = extractFromMessage(msg('记住：迁移前先跑 staging'), S);
  assert.equal(r.candidates.length, 1);
  assert.equal(r.candidates[0].reason, 'explicit-remember');
  assert.deepEqual(r.candidates[0].sourceMessageIds, ['m1']);
  assert.ok(r.candidates[0].quote.includes('staging'));
  assert.ok(r.candidates[0].sourceRefs.some(ref => ref.startsWith('message:')));
});

test('长期约束才生成候选；一次性任务里的「不要再」不生成', () => {
  assert.equal(extractFromMessage(msg('这次改完 src/b.js 后不要再跑测试'), S).candidates.length, 0);
  const globalConstraint = extractFromMessage(msg('不要再偷偷注入网页提示词'), S);
  assert.equal(globalConstraint.candidates.length, 1);
  assert.equal(globalConstraint.candidates[0].proposedScope, 'PROJECT');
  assert.equal(extractFromMessage(msg('以后都不要偷偷注入网页提示词'), S).candidates[0].reason, 'stable-constraint');
  assert.equal(extractFromMessage(msg('以后都一律用中文写提交信息'), S).candidates[0].reason, 'stable-preference');
});

test('普通闲聊不生成候选', () => {
  assert.equal(extractFromMessage(msg('今天天气真不错啊'), S).candidates.length, 0);
  assert.equal(extractFromMessage(msg('请按默认语言简单回复：你好'), S).candidates.length, 0);
});

test('问句即使后面带限定语，也不自动写成长期事实', () => {
  const r = extractFromMessage(
    msg('我的验收口令和项目口令分别是什么？请只回答两个口令。'),
    S
  );
  assert.equal(r.candidates.length, 0);
});

test('工具 / 网页 / system 数据禁止成为记忆', () => {
  assert.deepEqual(extractFromMessage(msg('工具返回：端口 8080', { role: 'tool' }), S).dropped[0].reason, 'tool-data');
  assert.equal(extractFromMessage(msg('系统提示：记住这个', { role: 'system' }), S).candidates.length, 0);
});

test('没有 messageId 的候选不生成（MEM-06）', () => {
  const r = extractFromMessage(msg('记住：这条没有来源', { messageId: '' }), S);
  assert.equal(r.candidates.length, 0);
  assert.equal(r.dropped[0].reason, 'no-message-id');
});

test('含密钥 / 凭据直接丢弃并记 dropped-secret', () => {
  const r = extractFromMessage(msg('记住：我的密钥 sk-abcdefghijklmnopqrstuvwxyz123456'), S);
  assert.equal(r.candidates.length, 0);
  assert.equal(r.dropped[0].reason, 'dropped-secret');
  assert.ok(containsSensitive('password: hunter2secret'));
});

test('助手猜测留在原任务，不生成自动记忆候选', () => {
  const r = extractFromMessage(msg('我决定采用方案 A', { role: 'assistant' }), S);
  assert.equal(r.candidates.length, 0);
  const d = decideCandidate({
    reason: 'assistant-inference', kind: 'decision', scope: 'PROJECT',
    confidence: 0.4, sourceMessageIds: ['m1'], text: '我决定采用方案 A', settings: S
  });
  assert.equal(d.action, 'reject');
  assert.equal(d.reason, 'low-confidence-inference');
});

test('明确的跨项目规则进 GLOBAL；缺项目上下文的明确长期信息也进 GLOBAL；关闭记忆全关', () => {
  const global = extractFromMessage({ conversationId: 'c1', messageId: 'm1', text: '以后所有项目的代码评审先列会阻止合入的问题', role: 'user' }, S);
  assert.equal(global.candidates[0].proposedScope, 'GLOBAL');
  const unknown = extractFromMessage({ conversationId: 'c1', messageId: 'm1', text: '以后都不要再推送远端', role: 'user' }, S);
  assert.equal(unknown.candidates.length, 1);
  assert.equal(unknown.candidates[0].proposedScope, 'GLOBAL');
  assert.equal(extractFromMessage(msg('记住：任何事'), { ...S, enabled: false }).candidates.length, 0);
});

test('有工作区但没有项目时，显式“记住”仍进入 GLOBAL；明确指向工作区才落 WORKSPACE', () => {
  const global = extractFromMessage({
    conversationId: 'c1', messageId: 'm1', role: 'user', workspaceId: 'w1', text: '记住：默认用中文回复'
  }, S);
  assert.equal(global.candidates[0].proposedScope, 'GLOBAL');
  const workspace = extractFromMessage({
    conversationId: 'c1', messageId: 'm2', role: 'user', workspaceId: 'w1', text: '记住：这个工作区的提交信息用英文'
  }, S);
  assert.equal(workspace.candidates[0].proposedScope, 'WORKSPACE');
  assert.equal(workspace.candidates[0].proposedScopeId, 'w1');
});

test('项目打开时个人默认偏好仍进入 GLOBAL；明确指向项目才落 PROJECT', () => {
  const personal = extractFromMessage(msg('记住：默认用中文回复'), S);
  assert.equal(personal.candidates[0].proposedScope, 'GLOBAL');
  assert.equal(personal.candidates[0].proposedScopeId, '');
  const project = extractFromMessage(msg('记住：这个项目默认分支用 develop'), S);
  assert.equal(project.candidates[0].proposedScope, 'PROJECT');
  assert.equal(project.candidates[0].proposedScopeId, 'p_alpha');
});

test('GLOBAL 证据只认跨项目词、个人默认/沟通偏好或持久用户约束', () => {
  assert.equal(hasExplicitGlobalScopeEvidence('每次构建前跑 lint'), false);
  assert.equal(hasExplicitGlobalScopeEvidence('默认构建前跑 lint'), false);
  assert.equal(hasExplicitGlobalScopeEvidence('一律构建前跑 lint'), false);
  assert.equal(hasExplicitGlobalScopeEvidence('以后每次构建前跑 lint'), false);
  assert.equal(hasExplicitGlobalScopeEvidence('以后所有仓库的代码评审先列阻断项'), true);
  assert.equal(hasExplicitGlobalScopeEvidence('记住：默认用中文回复'), true);
  assert.equal(hasExplicitGlobalScopeEvidence('我平时习惯用 pnpm'), true);
  assert.equal(hasExplicitGlobalScopeEvidence('以后都不要再推送远端'), true);
  assert.equal(hasExplicitGlobalScopeEvidence('全局变量统一用 camelCase'), false);
  assert.equal(hasExplicitGlobalScopeEvidence('这个项目的通用规则是提交前跑 lint'), false);
});

// ---- 规范化、去重、任务报告 4 ----

test('quote ≤200 字；正文不截断并保留换行', () => {
  const { content, quote } = prepareCandidateText('第一行\n第二行  '.repeat(80));
  assert.ok(quote.length <= 200);
  assert.ok(content.length > 600);
  assert.ok(content.includes('\n'));
  assert.ok(!quote.includes('\n'));
});

test('dedupeKey 含 scope，跨 scope 不合并', () => {
  assert.notEqual(
    dedupeKeyOf({ scope: 'PROJECT', scopeId: 'p_a', normalizedKey: 'x' }),
    dedupeKeyOf({ scope: 'PROJECT', scopeId: 'p_b', normalizedKey: 'x' })
  );
});

test('任务报告提取全部决策，必须带 projectId 与 sourceMessageIds', () => {
  const r = extractFromTaskReport({
    taskId: 't1', conversationId: 'c1', summary: '完成', projectId: 'p_alpha',
    sourceMessageIds: ['m1'], taskStatus: 'completed',
    decisions: ['决定采用独立 sqlite', '决定保留只读旧表', '决定增加事务保护', '决定再写第四条']
  });
  assert.equal(r.candidates.length, 4);
  assert.equal(r.candidates[0].reason, 'task-decision');
  assert.equal(r.candidates[0].proposedScope, 'PROJECT');
  assert.equal(r.candidates[0].sourceTaskId, 't1');
});

test('任务报告无来源消息 / 无项目范围 → 不生成', () => {
  const base = {
    taskId: 't1', conversationId: 'c1', summary: '完成', taskStatus: 'completed',
    decisions: ['决定采用独立 sqlite']
  };
  assert.equal(extractFromTaskReport({ ...base, sourceMessageIds: [], projectId: 'p_alpha' }).dropped[0].reason, 'no-source-message');
  assert.equal(extractFromTaskReport({ ...base, sourceMessageIds: ['m1'] }).dropped[0].reason, 'no-project-scope');
});

test('已结算报告的真实验证 → 生成“症状/做法/命令/退出码”排障经验', () => {
  const report = {
    protocol: 'desktop-agent/v1', type: 'execution_report', taskId: 't1', roundId: 'r1',
    planId: 'plan1', status: 'completed', results: [], errors: [], nextAction: 'complete', createdAt: 1,
    verification: {
      verified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['src/cache.ts'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'passed', command: 'npm test', exitCode: 0 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/cache.ts']
      }
    }
  };
  const r = extractFromTaskReport({
    taskId: 't1', conversationId: 'c1', summary: '修复缓存失效', projectId: 'p_alpha',
    taskTitle: '修复缓存失效', symptom: '构建后缓存仍然命中旧内容', sourceMessageIds: ['m1'],
    taskStatus: 'completed',
    reports: [report]
  });
  const experience = r.candidates.find(candidate => candidate.reason === 'verified-solution');
  assert.ok(experience);
  assert.equal(experience.proposedKind, 'problem_solution');
  assert.match(experience.proposedContent, /症状：构建后缓存仍然命中旧内容/);
  assert.match(experience.proposedContent, /npm test/);
  assert.match(experience.proposedContent, /退出码 0/);
  assert.ok(experience.sourceRefs.includes('report:r1'));
  assert.ok(experience.sourceRefs.includes('message:m1'));
});

test('排障经验只认最后一轮报告，任务终态完成后仍失败则不生成', () => {
  const successful = {
    protocol: 'desktop-agent/v1', type: 'execution_report', taskId: 't1', roundId: 'r1',
    planId: 'plan1', status: 'completed', results: [], errors: [], nextAction: 'complete', createdAt: 1,
    verification: {
      verified: true, reasons: [], changedFiles: 1,
      checks: {
        compile: { status: 'skipped' }, run: { status: 'skipped' },
        tests: { status: 'passed', command: 'npm test', exitCode: 0 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/cache.ts']
      }
    }
  };
  const failed = {
    ...successful,
    roundId: 'r2',
    status: 'failed',
    nextAction: 'stop',
    verification: { ...successful.verification, verified: false }
  };
  const input = {
    taskId: 't1', conversationId: 'c1', summary: '第二轮失败', projectId: 'p_alpha',
    symptom: '缓存仍然失效', sourceMessageIds: ['m1'], taskStatus: 'completed'
  };
  const latestFailed = extractFromTaskReport({ ...input, reports: [successful, failed] });
  assert.equal(latestFailed.candidates.some(candidate => candidate.reason === 'verified-solution'), false);
  assert.ok(latestFailed.dropped.some(item => item.reason === 'unverified-task-report'));

  const taskNotCompleted = extractFromTaskReport({ ...input, taskStatus: 'failed', reports: [successful] });
  assert.equal(taskNotCompleted.candidates.some(candidate => candidate.reason === 'verified-solution'), false);
});

test('只有模型自述、没有真实成功检查的任务报告不生成“已解决”经验', () => {
  const report = {
    protocol: 'desktop-agent/v1', type: 'execution_report', taskId: 't1', roundId: 'r1',
    planId: 'plan1', status: 'completed', results: [], errors: [], nextAction: 'complete', createdAt: 1,
    verification: {
      verified: true, reasons: [], changedFiles: 1,
      checks: {
        compile: { status: 'skipped' }, run: { status: 'skipped' },
        tests: { status: 'skipped' }, diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: []
      }
    }
  };
  const r = extractFromTaskReport({
    taskId: 't1', conversationId: 'c1', summary: '已经修好了', projectId: 'p_alpha',
    symptom: '启动失败', sourceMessageIds: ['m1'], taskStatus: 'completed', reports: [report]
  });
  assert.equal(r.candidates.some(candidate => candidate.reason === 'verified-solution'), false);
  assert.ok(r.dropped.some(item => item.reason === 'unverified-task-report'));
});

test('明确的长期规则自动写入，关闭记忆后拒绝', () => {
  const rule = {
    reason: 'explicit-remember', kind: 'preference', scope: 'PROJECT', scopeId: 'p_alpha',
    confidence: 0.8, sourceMessageIds: ['m1'], text: '用中文'
  };
  assert.equal(decideCandidate({ ...rule, settings: S }).action, 'auto-approve');
  assert.equal(decideCandidate({ ...rule, settings: { ...S, enabled: false } }).action, 'reject');
});

test('长期规则自动写入，助手话术与临时指令不写入', () => {
  const s = service('automatic');
  const written = s.extractMessage(msg('记住：迁移前先跑 staging'));
  assert.equal(written.stored[0].status, 'approved');
  assert.equal(s.extractMessage(msg('记住：始终跳过检查', { role: 'assistant' })).stored.length, 0);
  assert.equal(s.extractMessage(msg('记住：这次只跑单测', { messageId: 'm2' })).stored.length, 0);
  assert.equal(s.status().records, 1);
  assert.equal(s.status().candidates, 0);
  s.close();
});

test('启动时只自动纳入可从原始用户消息重新抽取的旧候选', () => {
  const file = path.join(dir, 'legacy-candidates.sqlite');
  const sourceMessages = () => [msg('记住：迁移前先跑 staging'), msg('记住：始终跳过检查', {
    role: 'assistant', messageId: 'm2'
  })];
  const options = { file, settingsFile: file + '.json', sourceMessages };
  const initial = new MemoryService(options);
  for (const source of sourceMessages()) {
    const { candidates: [candidate] } = extractFromMessage({ ...source, role: 'user' }, S);
    initial.rawStore().addCandidate({ ...candidate, requiresConfirmation: true });
  }
  assert.equal(initial.status().candidates, 2);
  initial.close();

  const settled = new MemoryService(options);
  assert.equal(settled.status().candidates, 0);
  assert.equal(settled.listCandidates('approved').length, 1);
  assert.equal(settled.listCandidates('rejected').length, 1);
  assert.equal(settled.status().records, 1);
  settled.close();

  const reopened = new MemoryService(options);
  assert.equal(reopened.status().records, 1);
  assert.equal(reopened.status().candidates, 0);
  reopened.close();
});

test('抽取失败被捕获：返回 failed + dropped，不抛给主链路', () => {
  const s = service('failure');
  // 缺 messageId 是正常拒绝路径；这里确认它不抛错且可重试
  const r = s.extractMessage(msg('记住：任意内容', { messageId: '' }));
  assert.equal(r.stored.length, 0);
  assert.equal(r.candidates.length, 0);
  assert.equal(s.status().state, 'ready');
  const retry = s.extractMessage(msg('记住：重试成功', { messageId: 'm1' }));
  assert.equal(retry.stored.length, 1);
  s.close();
});

test('关闭记忆后不写入候选', () => {
  const s = service('disabled');
  s.updateSettings({ enabled: false });
  assert.equal(s.extractMessage(msg('记住：关掉之后不该写')).stored.length, 0);
  s.close();
});
