/**
 * 全局记忆 GM02：项目/工作区身份。
 *
 * 覆盖同一基名的两个仓库、真实路径别名、受信任任务 worktree、误绑工作区、
 * 同根多工作区冲突和未知身份原因；并走真实 MemoryService 回读，证明不是
 * 只在解析器里拼出两个不同的字符串。
 *
 * Run with: npm run test:memory-identity
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { AgentStore } from '../out-test/main/store.js';
import { TaskManager } from '../out-test/main/task-manager.js';
import { AgentOrchestrator } from '../out-test/main/orchestrator.js';
import { MemoryService } from '../out-test/main/memory/service.js';
import { setMemoryService } from '../out-test/main/memory/runtime.js';
import {
  memoryIdentityIssue,
  proofOfMemoryIdentity,
  resolveMemoryIdentity
} from '../out-test/main/memory/project-root.js';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-memory-identity-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const repoA = path.join(scratch, 'team-a', 'repo');
const repoB = path.join(scratch, 'team-b', 'repo');
const worktree = path.join(scratch, 'worktrees', 'repo-task');
for (const dir of [repoA, repoB, worktree]) fs.mkdirSync(dir, { recursive: true });

const workspaces = [
  { workspaceId: 'w-a', root: repoA },
  { workspaceId: 'w-b', root: repoB }
];

test('同名仓库按完整真实路径隔离，不按目录名合并', () => {
  const a = resolveMemoryIdentity({
    workspaceId: 'w-a',
    projectRoot: repoA,
    workspaces
  });
  const b = resolveMemoryIdentity({
    workspaceId: 'w-b',
    projectRoot: repoB,
    workspaces
  });
  assert.equal(a.project.status, 'resolved');
  assert.equal(b.project.status, 'resolved');
  assert.notEqual(a.project.projectId, b.project.projectId);
  assert.equal(a.workspace.workspaceId, 'w-a');
  assert.equal(b.workspace.workspaceId, 'w-b');
});

test('真实路径别名得到同一项目身份', () => {
  const alias = path.join(scratch, 'repo-a-alias');
  fs.symlinkSync(repoA, alias, 'dir');
  const direct = resolveMemoryIdentity({
    projectRoot: repoA,
    workspaces
  });
  const linked = resolveMemoryIdentity({
    projectRoot: alias,
    workspaces
  });
  assert.equal(linked.project.projectId, direct.project.projectId);
  assert.equal(linked.project.projectRoot, fs.realpathSync(repoA));
});

test('受信任 worktree 沿用原项目 ID，并能召回原项目规则', () => {
  const base = resolveMemoryIdentity({
    workspaceId: 'w-a',
    projectRoot: repoA,
    workspaces
  });
  const tree = resolveMemoryIdentity({
    workspaceId: 'w-a',
    projectRoot: worktree,
    trustedProjectRoot: repoA,
    workspaces
  });
  assert.equal(tree.project.status, 'resolved');
  assert.equal(tree.workspace.status, 'resolved');
  assert.equal(tree.project.projectId, base.project.projectId);
  assert.equal(
    proofOfMemoryIdentity(tree).projectId,
    proofOfMemoryIdentity(base).projectId
  );

  const file = path.join(scratch, 'worktree-recall.sqlite');
  const memory = new MemoryService({ file });
  memory.remember({
    kind: 'constraint',
    scope: 'PROJECT',
    scopeId: base.project.projectId,
    projectRoot: base.project.projectRoot,
    title: '发布分支固定 release/stable',
    content: '这个项目的发布分支固定用 release/stable。',
    sourceRefs: ['message:m-identity-test'],
    confidence: 0.95,
    status: 'active'
  });
  const recall = memory.recall({
    question: '发布分支固定 release/stable',
    conversationId: 'c-worktree',
    ...proofOfMemoryIdentity(tree)
  });
  assert.ok(recall.included.some(record => record.title.includes('发布分支')));
  memory.close();

  const unproven = resolveMemoryIdentity({
    workspaceId: 'w-a',
    projectRoot: worktree,
    workspaces
  });
  assert.notEqual(unproven.project.projectId, base.project.projectId);
  assert.equal(unproven.workspace.status, 'conflict');
  assert.equal(unproven.workspace.reason, 'workspace-project-root-mismatch');
});

test('显式工作区与项目根误绑时撤回新映射，但保留已证明的项目 ID', () => {
  const identity = resolveMemoryIdentity({
    workspaceId: 'w-b',
    projectRoot: repoA,
    workspaces
  });
  assert.equal(identity.project.status, 'resolved');
  assert.equal(identity.workspace.status, 'conflict');
  assert.equal(identity.workspace.reason, 'workspace-project-root-mismatch');
  assert.equal(proofOfMemoryIdentity(identity).workspaceId, undefined);
  assert.ok(proofOfMemoryIdentity(identity).projectId);
  assert.match(memoryIdentityIssue(identity) ?? '', /workspace:conflict/);
});

test('未给工作区 ID 时只按完整真实根反查；同根多个工作区不得猜', () => {
  const one = resolveMemoryIdentity({ projectRoot: repoA, workspaces });
  assert.equal(one.workspace.status, 'resolved');
  assert.equal(one.workspace.source, 'root-inference');
  assert.equal(one.workspace.workspaceId, 'w-a');

  const ambiguous = resolveMemoryIdentity({
    projectRoot: repoA,
    workspaces: [
      ...workspaces,
      { workspaceId: 'w-a-copy', root: path.join(scratch, 'team-a', '.', 'repo') }
    ]
  });
  assert.equal(ambiguous.workspace.status, 'conflict');
  assert.equal(ambiguous.workspace.reason, 'workspace-root-ambiguous');
  assert.equal(proofOfMemoryIdentity(ambiguous).workspaceId, undefined);
});

test('未知目录/已删除工作区有可诊断原因且不进入 scope', () => {
  const missingRoot = resolveMemoryIdentity({
    projectRoot: path.join(scratch, 'missing-project'),
    workspaces
  });
  assert.equal(missingRoot.project.status, 'unknown');
  assert.equal(missingRoot.project.reason, 'root-unavailable');
  assert.equal(proofOfMemoryIdentity(missingRoot).projectId, undefined);
  assert.match(memoryIdentityIssue(missingRoot) ?? '', /project:unknown:root-unavailable/);

  const staleWorkspace = resolveMemoryIdentity({
    workspaceId: 'w-gone',
    projectRoot: repoA,
    workspaces
  });
  assert.equal(staleWorkspace.workspace.status, 'unknown');
  assert.equal(staleWorkspace.workspace.reason, 'workspace-id-unknown');
  assert.ok(proofOfMemoryIdentity(staleWorkspace).projectId);
  assert.equal(proofOfMemoryIdentity(staleWorkspace).workspaceId, undefined);
});

test('工程首问的记忆来源使用真实用户 messageId，不伪造 task: 消息', async () => {
  const dir = fs.mkdtempSync(path.join(scratch, 'native-message-identity-'));
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const emit = event => events.push(event);
  const tasks = new TaskManager(store, emit);
  const memory = new MemoryService({ file: path.join(dir, 'memory.sqlite') });
  const conversationId = 'c-message-identity';
  const prompt = '记住：工程消息身份只认真实用户消息';
  store.upsertConversation({
    conversationId,
    title: '消息身份',
    intent: 'answer',
    intentReason: 'test',
    status: 'answered',
    channels: [],
    workspaceMode: 'engineering',
    workspaceRoot: workspace,
    workspaceId: 'w-a',
    permissionPreset: 'workspace-write',
    createdAt: Date.now(),
    updatedAt: Date.now()
  });
  store.appendMessage({
    conversationId,
    messageId: 'm-real-identity',
    role: 'user',
    text: prompt,
    at: Date.now()
  });
  const adapter = {
    siteLabel: 'identity-scripted',
    concurrent: true,
    sourceType: 'cloud',
    contextMeta: { providerId: 'scripted', modelId: 'm1' },
    async getStatus() {
      return { loggedIn: true, pageReady: true, generating: false };
    },
    async runToolSession(session) {
      if (session.question.includes('执行前先核对理解')) {
        return JSON.stringify({
          goal: '核对消息身份',
          deliverables: [],
          acceptance: ['无工具回答'],
          pending: []
        });
      }
      return '消息身份已核对';
    },
    cancelWait() {}
  };
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => adapter,
    emit,
    dbPath: () => path.join(dir, 'agent-journal.json'),
    workspaces: () => [{ workspaceId: 'w-a', root: workspace }]
  });
  setMemoryService(memory);
  let task;
  try {
    task = await orchestrator.submit({
      prompt,
      permissionPreset: 'workspace-write',
      workspaceRoot: workspace,
      conversationId,
      planners: [{ id: 'scripted', label: 'scripted', adapter }]
    });
    const deadline = Date.now() + 3000;
    while (memory.listCandidates('all').length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const candidates = memory.listCandidates('all');
    assert.ok(
      candidates.some(candidate => candidate.sourceRefs.includes('message:m-real-identity')),
      JSON.stringify(candidates.map(candidate => candidate.sourceRefs))
    );
    assert.equal(
      candidates.some(candidate => candidate.sourceRefs.includes(`message:task:${task.taskId}`)),
      false,
      '没有真实消息时不能生成可自动写入的伪来源'
    );
  } finally {
    if (task) await orchestrator.cancel(task.taskId).catch(() => undefined);
    setMemoryService(null);
    memory.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
