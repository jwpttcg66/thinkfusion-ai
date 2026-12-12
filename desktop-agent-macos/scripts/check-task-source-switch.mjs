/**
 * 任务中途手动换源。
 *
 * 原来错在哪：任务创建时把主源冻结，之后没有入口能改；任务页的「本轮来源」
 * 选完也不会用于已创建任务。用户只能新建任务重新授权，做不到“这条任务换一个
 * 能用的来源继续”。
 *
 * 这里守四件事：
 * - 只在没有工具循环、没有待确认旧计划、下一动作会重新规划的落点允许换源；
 * - 换源只改主源，不静默删协作者；不兼容成员逐条返回原因；
 * - 旧来源的原生会话/历史/检查点必须清掉，不能交给新来源冒充续会；
 * - 换源要落审计记录与真实事件，界面能看见。
 *
 * Run: npm run test:task-source-switch
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { AgentStore } from '../out-test/main/store.js';
import { TaskManager } from '../out-test/main/task-manager.js';
import { AgentOrchestrator } from '../out-test/main/orchestrator.js';
import { SwitchTaskSourceSchema } from '../out-test/shared/schemas.js';
import {
  canSwitchTaskSource,
  deriveTaskMembersAfterSourceSwitch,
  taskSourceIdFor,
  taskSourceSwitchBlocker
} from '../out-test/shared/task-source-switch.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const planner = (label, calls = []) => ({
  siteLabel: label,
  sourceType: 'cloud',
  concurrent: true,
  async getStatus() {
    return { loggedIn: true, pageReady: true, generating: false };
  },
  async runToolSession() {
    calls.push(label);
    return '完成';
  },
  cancelWait() {}
});

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-source-switch-'));
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const tasks = new TaskManager(store, event => events.push(event));
  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => planner('default'),
    memberAdapter: id => planner(`rebuilt:${id}`),
    memberLabel: id => ({ 'web:a': '网页 A', 'web:b': '网页 B' })[id] ?? id,
    emit: event => events.push(event),
    dbPath: () => path.join(dir, 'journal.json')
  });
  return { workspace, store, events, tasks, orchestrator, dir };
}

function taskAt(tasks, input) {
  const task = tasks.create({
    prompt: '继续改',
    permissionPreset: 'workspace-write',
    workspaceRoot: input.workspaceRoot,
    executionEngine: 'single-tool-loop/v1',
    ...(input.executionPolicy ? { executionPolicy: input.executionPolicy } : {}),
    debateAgentIds: input.debateAgentIds
  });
  return tasks.patch(task.taskId, {
    status: 'report_pending',
    ...(input.nativeSessionId ? { nativeSessionId: input.nativeSessionId } : {}),
    ...(input.nativeHistory ? { nativeHistory: input.nativeHistory } : {}),
    ...(input.nativeCheckpoint ? { nativeCheckpoint: input.nativeCheckpoint } : {}),
    ...(input.nativeExecutionMode ? { nativeExecutionMode: input.nativeExecutionMode } : {})
  });
}

// ---------------------------------------------------------------- 允许的落点

test('只在下一动作会重新规划的落点允许换源', () => {
  for (const status of ['report_pending', 'awaiting_next_round', 'paused', 'interrupted', 'blocked', 'budget_exhausted']) {
    assert.equal(canSwitchTaskSource(status), true, `${status} 应该允许换源`);
    assert.equal(taskSourceSwitchBlocker(status), null);
  }
  for (const status of ['planning', 'executing', 'verifying', 'plan_ready', 'awaiting_approval', 'awaiting_clarification', 'completed', 'failed', 'cancelled']) {
    assert.equal(canSwitchTaskSource(status), false, `${status} 不该允许换源`);
    assert.ok(taskSourceSwitchBlocker(status), `${status} 必须给用户一句原因`);
  }
});

test('网页来源在任务里用 web: 前缀记录，三类模型用完整 id', () => {
  assert.equal(taskSourceIdFor('web', 'gemini'), 'web:gemini');
  assert.equal(taskSourceIdFor('cli', 'cli:qoder'), 'cli:qoder');
  assert.equal(taskSourceIdFor('cloud', 'provider:model'), 'provider:model');
  assert.equal(taskSourceIdFor('local', 'ollama:qwen3'), 'ollama:qwen3');
});

// ---------------------------------------------------------------- 成员处置

test('换模型主源保留其他模型协作者，网页协作者逐条说明移除原因', () => {
  const result = deriveTaskMembersAfterSourceSwitch({
    members: ['web:a', 'web:b', 'cloud:x', 'local:y'],
    oldLead: 'web:a',
    newLead: 'cloud:z',
    singleModel: false
  });
  assert.deepEqual(result.ids, ['cloud:z', 'cloud:x', 'local:y']);
  assert.deepEqual(result.removed.map(item => item.id), ['web:b']);
  assert.match(result.removed[0].why, /不保留网页成员/);
});

test('单模型策略只保留新主源，旧协作者不静默消失而是返回原因', () => {
  const result = deriveTaskMembersAfterSourceSwitch({
    members: ['cli:a', 'cloud:x'],
    oldLead: 'cli:a',
    newLead: 'cloud:z',
    singleModel: true
  });
  assert.deepEqual(result.ids, ['cloud:z']);
  assert.deepEqual(result.removed, [{ id: 'cloud:x', why: '单模型策略只保留主源' }]);
});

// ---------------------------------------------------------------- 边界

test('换源输入只收一个明确来源，多余键拒', () => {
  assert.equal(SwitchTaskSourceSchema.safeParse({
    taskId: 't',
    source: { kind: 'cli', id: 'cli:qoder' }
  }).success, true);
  assert.equal(SwitchTaskSourceSchema.safeParse({
    taskId: 't',
    source: { kind: 'cli', id: 'cli:qoder' },
    model: 'x'
  }).success, false);
  assert.equal(SwitchTaskSourceSchema.safeParse({
    taskId: 't',
    source: { kind: 'web', id: 'gemini', label: 'Gemini' }
  }).success, true);
  assert.equal(SwitchTaskSourceSchema.safeParse({ taskId: 't', source: { kind: 'bogus', id: 'x' } }).success, false);
});

// ---------------------------------------------------------------- 编排器落库

test('换源更新主源、清理旧原生会话并留下审计事件', async () => {
  const { workspace, tasks, orchestrator, events } = harness();
  const task = taskAt(tasks, {
    workspaceRoot: workspace,
    executionPolicy: { version: 1, profile: 'existing', selectedSourceId: 'web:a', origin: 'submission' },
    debateAgentIds: ['web:a', 'web:b', 'cloud:x'],
    nativeSessionId: 'session-a',
    nativeHistory: [{ role: 'user', content: '旧来源历史' }],
    nativeCheckpoint: { mode: 'bridge', cwd: workspace, permissionPreset: 'workspace-write', fingerprint: 'f' },
    nativeExecutionMode: 'bridge'
  });
  const calls = [];
  const result = await orchestrator.switchSource({
    taskId: task.taskId,
    sourceId: 'cloud:z',
    sourceLabel: '云端 Z',
    planner: planner('云端 Z', calls),
    reason: '原来源不可用'
  });
  const next = tasks.get(task.taskId);
  assert.equal(next.executionPolicy.selectedSourceId, 'cloud:z');
  assert.equal(next.executionPolicy.profile, 'existing', '换源不能改协作档');
  assert.deepEqual(next.debateAgentIds, ['cloud:z', 'cloud:x']);
  assert.equal(next.nativeSessionId, undefined);
  assert.equal(next.nativeHistory, undefined);
  assert.equal(next.nativeCheckpoint, undefined);
  assert.equal(next.nativeExecutionMode, undefined);
  assert.equal(result.from, 'web:a');
  assert.equal(result.to, 'cloud:z');
  assert.equal(result.fromLabel, '网页 A');
  assert.deepEqual(result.removedMembers.map(item => item.id), ['web:b']);
  assert.equal(result.removedMembers[0].label, '网页 B');
  assert.equal(result.sessionReset, true);
  assert.equal(next.sourceSwitches.length, 1);
  assert.equal(next.sourceSwitches[0].reason, '原来源不可用');
  assert.ok(events.some(event => event.type === 'task.source.switched'
    && event.taskId === task.taskId
    && event.from === 'web:a'
    && event.to === 'cloud:z'
    && event.sessionReset === true));
  assert.ok(events.some(event => event.type === 'task.updated' && event.task.taskId === task.taskId));
});

test('旧任务没有 executionPolicy 时只改成员列表，不凭空补策略', async () => {
  const { workspace, tasks, orchestrator } = harness();
  const task = taskAt(tasks, {
    workspaceRoot: workspace,
    debateAgentIds: ['cli:a']
  });
  await orchestrator.switchSource({
    taskId: task.taskId,
    sourceId: 'cli:b',
    sourceLabel: 'CLI B',
    planner: planner('CLI B')
  });
  const next = tasks.get(task.taskId);
  assert.equal(next.executionPolicy, undefined);
  assert.deepEqual(next.debateAgentIds, ['cli:b']);
});

test('单模型任务换源后只留新主源', async () => {
  const { workspace, tasks, orchestrator } = harness();
  const task = taskAt(tasks, {
    workspaceRoot: workspace,
    executionPolicy: { version: 1, profile: 'single-model', selectedSourceId: 'cli:a', origin: 'preference' },
    debateAgentIds: ['cli:a']
  });
  await orchestrator.switchSource({
    taskId: task.taskId,
    sourceId: 'cli:b',
    sourceLabel: 'CLI B',
    planner: planner('CLI B')
  });
  assert.deepEqual(tasks.get(task.taskId).debateAgentIds, ['cli:b']);
});

test('同一来源、正在执行的任务都明确拒绝，不写假记录', async () => {
  const { workspace, tasks, orchestrator } = harness();
  const task = taskAt(tasks, {
    workspaceRoot: workspace,
    executionPolicy: { version: 1, profile: 'existing', selectedSourceId: 'cli:a', origin: 'submission' },
    debateAgentIds: ['cli:a']
  });
  await assert.rejects(
    () => orchestrator.switchSource({
      taskId: task.taskId,
      sourceId: 'cli:a',
      planner: planner('CLI A')
    }),
    /已经是任务当前主源/
  );
  tasks.patch(task.taskId, { status: 'executing' });
  await assert.rejects(
    () => orchestrator.switchSource({
      taskId: task.taskId,
      sourceId: 'cli:b',
      planner: planner('CLI B')
    }),
    /正在执行|结束再换源/
  );
  assert.equal(tasks.get(task.taskId).sourceSwitches, undefined);
});

test('待确认的旧计划与暂停在澄清态时拒绝换源', async () => {
  const { workspace, store, tasks, orchestrator } = harness();
  const withPlan = taskAt(tasks, {
    workspaceRoot: workspace,
    executionPolicy: { version: 1, profile: 'existing', selectedSourceId: 'cli:a', origin: 'submission' },
    debateAgentIds: ['cli:a']
  });
  store.insertPlan({
    planId: 'plan-pending',
    taskId: withPlan.taskId,
    roundId: 'round-1',
    plan: {},
    contentHash: 'hash',
    approvalStatus: 'pending',
    createdAt: Date.now()
  });
  tasks.patch(withPlan.taskId, { status: 'awaiting_next_round', currentPlanId: 'plan-pending' });
  await assert.rejects(
    () => orchestrator.switchSource({
      taskId: withPlan.taskId,
      sourceId: 'cli:b',
      planner: planner('CLI B')
    }),
    /待确认的计划/
  );
  assert.equal(tasks.get(withPlan.taskId).executionPolicy.selectedSourceId, 'cli:a');

  const clarifying = taskAt(tasks, {
    workspaceRoot: workspace,
    executionPolicy: { version: 1, profile: 'existing', selectedSourceId: 'cli:a', origin: 'submission' },
    debateAgentIds: ['cli:a']
  });
  tasks.patch(clarifying.taskId, { status: 'paused', resumeStatus: 'awaiting_clarification' });
  await assert.rejects(
    () => orchestrator.switchSource({
      taskId: clarifying.taskId,
      sourceId: 'cli:b',
      planner: planner('CLI B')
    }),
    /等你补充信息/
  );
});

// ---------------------------------------------------------------- 接线守卫

test('换源解析与提交走同一条来源门禁，不退回网页或旧协议', () => {
  const main = read('src/main/index.ts');
  assert.match(main, /ipcMain\.handle\('task:switch-source'/);
  assert.match(main, /taskSourceSwitchResolver = async source/);
  assert.match(main, /validateTurnSource\(source\)/);
  assert.match(main, /applyTurnSource\(normalizeExecutionConfig\(\{\}\), validated\)/);
  assert.match(main, /pickPlanningAdapter\(\{/);
  assert.match(main, /runToolSession/, '换源必须核对目标来源能执行工程工具');
  assert.match(main, /taskSourceIdFor\(validated\.kind, validated\.id\)/, '解析结果必须与点名来源一致，不能静默换成同类其他模型');
  assert.doesNotMatch(main, /task:switch-source[\s\S]{0,800}adapterFor\(/, '换源解析不能写死网页适配器');

  const preload = read('src/preload/index.ts');
  assert.match(preload, /switchTaskSource:[\s\S]{0,200}task:switch-source/);
  const contracts = read('src/shared/contracts.ts');
  assert.match(contracts, /switchTaskSource\(input:/);
  assert.match(contracts, /type: 'task\.source\.switched'/);
  const renderer = read('src/renderer/src/App.tsx');
  assert.match(renderer, /switchTaskSource\(\{/);
  assert.match(renderer, /sourceSwitch=\{\{/);
});
