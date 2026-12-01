/**
 * V4 通道选择门禁真机探针（默认数据目录，CDP 9333）。
 *
 * 只验证提交前行为，不向模型发问题：
 * - 会话转交工程：显式勾选已关闭网页源，必须点名该源并拒绝；
 * - 工程新建任务：同一份默认配置临时切到该源，也必须同样拒绝；
 * - 空勾选名单必须拒绝，不能解释成全部源。
 *
 * 探针会恢复原执行默认值、保持活动源与源开关不变，只删除探针会话/误建任务，仅保存判定汇总。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, sleep } from './lib/cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENDPOINT = process.env.CDP_ENDPOINT ?? 'http://127.0.0.1:9333/json';
const OUT_DIR = process.env.CHANNEL_GATE_OUT_DIR
  ?? path.join(ROOT, '..', 'docs', 'delivery', 'verification', 'evidence', 'v4-channel-selection-gate-20261130');
const evidence = {
  startedAt: new Date().toISOString(),
  endpoint: ENDPOINT,
  checks: {},
  cleanup: null,
  error: null
};
let cdp;
let originalDefaults = null;
let originalActiveSourceId = null;
let originalSourceEnabled = null;
let baselineTaskIds = new Set();
let baselineConversationIds = new Set();
let baselinesCaptured = false;
const strayConversationIds = new Set();
const strayTaskIds = new Set();

async function ev(expression, timeoutMs = 30_000) {
  return cdp.evaluate(expression, timeoutMs);
}

function note(name, ok, detail) {
  evidence.checks[name] = { ok: Boolean(ok), detail: detail ?? null, at: new Date().toISOString() };
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function callApi(expression) {
  return ev(`(() => {
    const pending = window.__channelGatePending ?? [];
    window.__channelGatePending = pending;
    const call = window.agentAPI.${expression}.then(
      value => ({ ok: true, value }),
      error => ({ ok: false, error: String(error?.message ?? error) })
    );
    pending.push(call);
    return Promise.race([
      call,
      new Promise(resolve => setTimeout(() => resolve({ ok: false, error: 'CDP 等待超时；底层 IPC 可能仍在运行' }), 30_000))
    ]);
  })()`, 40_000);
}

function rejected(result) {
  return result?.ok === false || !result?.value?.taskId;
}

async function collectProbeRecords() {
  if (!baselinesCaptured) return;
  const conversations = await ev('window.agentAPI.getConversations()').catch(() => []);
  for (const item of conversations) {
    if (baselineConversationIds.has(item.conversationId)) continue;
    const messages = await ev(`window.agentAPI.getConversationMessages(${JSON.stringify(item.conversationId)})`).catch(() => []);
    if (messages.some(message => String(message.text ?? '').includes('通道门禁探针：'))) {
      strayConversationIds.add(item.conversationId);
    }
  }
  const tasks = await ev('window.agentAPI.getTaskHistory()').catch(() => []);
  for (const task of tasks) {
    if (baselineTaskIds.has(task.taskId)) continue;
    const full = await ev(`window.agentAPI.getTask(${JSON.stringify(task.taskId)})`).catch(() => null);
    if (String(full?.userPrompt ?? full?.prompt ?? '').includes('通道门禁探针：')) {
      strayTaskIds.add(task.taskId);
    }
  }
}

try {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const targets = await (await fetch(ENDPOINT)).json();
  const target = targets.find(item => item.type === 'page' && item.url.startsWith('file:')) ?? targets.find(item => item.type === 'page');
  assert.ok(target, '找不到 ThinkFusion 渲染进程');
  cdp = await connect(target);
  assert.equal(await ev(`typeof window.agentAPI?.submitConversation === 'function'`), true);
  await ev('window.__channelGatePending = []');
  baselineTaskIds = new Set((await ev('window.agentAPI.getTaskHistory()').catch(() => [])).map(task => task.taskId));
  baselineConversationIds = new Set((await ev('window.agentAPI.getConversations()').catch(() => [])).map(item => item.conversationId));
  baselinesCaptured = true;

  const sourceState = await ev('window.agentAPI.getSources()');
  const sources = sourceState?.sources ?? [];
  assert.ok(sources.length > 0, '没有网页源可用于验收');
  originalDefaults = await ev('window.agentAPI.getExecutionDefaults()');
  originalActiveSourceId = sourceState?.activeId ?? null;
  originalSourceEnabled = sources.map(source => ({ id: source.id, enabled: source.enabled !== false }));

  const closed = sources.find(source => source.enabled === false);
  assert.ok(closed, '需要一条原本已关闭的网页源；探针不改源开关，以免销毁页面视图');
  const defaultSource = sources.find(source => source.enabled !== false && source.planning)
    ?? sources.find(source => source.enabled !== false && source.id !== closed.id);
  assert.ok(defaultSource && defaultSource.id !== closed.id, '需要一条不同的默认启用源来证明没有误报它');

  const handoff = await callApi(`submitConversation(${JSON.stringify({
    text: '通道门禁探针：不要执行，只验证提交前来源选择。',
    permissionPreset: 'read-only',
    workspaceMode: 'engineering',
    taskKindOverride: 'execution',
    executionConfig: {
      ...originalDefaults,
      executionMode: 'web',
      leadAgentId: undefined,
      selectedWebChannels: [closed.id],
      selectedCloudModels: [],
      selectedCliAgents: []
    }
  })})`);
  if (handoff?.value?.taskId) strayTaskIds.add(handoff.value.taskId);
  if (handoff?.value?.conversationId) strayConversationIds.add(handoff.value.conversationId);
  await collectProbeRecords();
  const handoffError = String(handoff?.error ?? handoff?.value?.error ?? '');
  note('handoff-closed-source-rejected', rejected(handoff)
    && handoffError.includes(closed.label)
    && handoffError.includes('还没启用')
    && !handoffError.includes(defaultSource.label),
  `error=${handoffError.slice(0, 240)}`);

  const emptySelection = await callApi(`submitConversation(${JSON.stringify({
    text: '通道门禁探针：空名单。',
    permissionPreset: 'read-only',
    workspaceMode: 'engineering',
    taskKindOverride: 'execution',
    executionConfig: {
      ...originalDefaults,
      executionMode: 'web',
      leadAgentId: undefined,
      selectedWebChannels: [],
      selectedCloudModels: [],
      selectedCliAgents: []
    }
  })})`);
  if (emptySelection?.value?.taskId) strayTaskIds.add(emptySelection.value.taskId);
  if (emptySelection?.value?.conversationId) strayConversationIds.add(emptySelection.value.conversationId);
  await collectProbeRecords();
  const emptyError = String(emptySelection?.error ?? emptySelection?.value?.error ?? '');
  note('handoff-empty-selection-rejected', rejected(emptySelection) && emptyError.includes('没有勾选网页通道'),
    `error=${emptyError.slice(0, 240)}`);

  await ev(`window.agentAPI.setExecutionDefaults(${JSON.stringify({
    ...originalDefaults,
    executionMode: 'web',
    leadAgentId: undefined,
    selectedWebChannels: [closed.id],
    selectedCloudModels: [],
    selectedCliAgents: []
  })})`);
  const direct = await callApi(`submitPrompt(${JSON.stringify({
    prompt: '通道门禁探针：新建任务入口。',
    permissionPreset: 'read-only'
  })})`);
  if (direct?.value?.taskId) strayTaskIds.add(direct.value.taskId);
  const directError = String(direct?.error ?? direct?.value?.error ?? '');
  note('task-submit-closed-source-rejected', rejected(direct)
    && directError.includes(closed.label)
    && directError.includes('还没启用')
    && !directError.includes(defaultSource.label),
  `error=${directError.slice(0, 240)}`);

  await collectProbeRecords();
  note('no-probe-task-created', strayTaskIds.size === 0, `probeTasks=${String(strayTaskIds.size)}`);
} catch (error) {
  evidence.error = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error(evidence.error);
  process.exitCode = 1;
} finally {
  if (cdp) {
    // Node 侧等待超时不等于 IPC 取消；先在页面内等所有已发起的调用收口，再按
    // 基线差异清扫可能迟到创建的会话/任务，避免 finally 之后留下孤儿。
    let pendingCallsSettled = true;
    try {
      await ev('Promise.allSettled(window.__channelGatePending ?? [])', 120_000);
    } catch (error) {
      pendingCallsSettled = false;
      evidence.pendingCleanupError = error instanceof Error ? error.message : String(error);
    }
    await sleep(500);
    await collectProbeRecords();
    if (originalDefaults) {
      await ev(`window.agentAPI.setExecutionDefaults(${JSON.stringify(originalDefaults)})`).catch(() => null);
    }
    for (const taskId of strayTaskIds) {
      await ev(`window.agentAPI.cancelTask(${JSON.stringify(taskId)})`).catch(() => null);
      await ev(`window.agentAPI.deleteTask(${JSON.stringify(taskId)})`).catch(() => null);
    }
    for (const conversationId of strayConversationIds) {
      await ev(`window.agentAPI.deleteConversation(${JSON.stringify(conversationId)})`).catch(() => null);
    }
    const sourceStateAfter = await ev('window.agentAPI.getSources()').catch(() => null);
    const remainingConversations = new Set((await ev('window.agentAPI.getConversations()').catch(() => [])).map(item => item.conversationId));
    const remainingTasks = new Set((await ev('window.agentAPI.getTaskHistory()').catch(() => [])).map(task => task.taskId));
    const defaultsRestored = originalDefaults
      ? JSON.stringify(await ev('window.agentAPI.getExecutionDefaults()').catch(() => null)) === JSON.stringify(originalDefaults)
      : true;
    const sourceEnabledAfter = (sourceStateAfter?.sources ?? []).map(source => ({ id: source.id, enabled: source.enabled !== false }));
    evidence.cleanup = {
      baselinesCaptured,
      pendingCallsSettled,
      defaultsRestored,
      activeSourceRestored: originalActiveSourceId === null || sourceStateAfter?.activeId === originalActiveSourceId,
      sourcesUnchanged: JSON.stringify(sourceEnabledAfter) === JSON.stringify(originalSourceEnabled),
      conversationsDeleted: [...strayConversationIds].every(id => !remainingConversations.has(id)),
      tasksDeleted: [...strayTaskIds].every(id => !remainingTasks.has(id))
    };
    note('probe-cleaned', Object.values(evidence.cleanup).every(Boolean), JSON.stringify(evidence.cleanup));
    if (!Object.values(evidence.cleanup).every(Boolean)) process.exitCode = 1;
    cdp.close();
  }
  fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(evidence, null, 2));
}

const failed = Object.values(evidence.checks).filter(check => !check.ok);
if (!evidence.error && failed.length > 0) {
  console.error(`\n${String(failed.length)} 项通道门禁判定未通过；报告 ${OUT_DIR}`);
  process.exitCode = 1;
} else if (!evidence.error) {
  console.log(`\n通道门禁真机验收通过；报告 ${OUT_DIR}`);
}
