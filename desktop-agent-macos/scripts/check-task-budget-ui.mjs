/**
 * P1：预算统计页只读主进程的权威核算，不在渲染层或预览里另算模型用量。
 *
 * Run: npm run test:task-budget-ui
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(path.join(ROOT, rel), 'utf8');

function ipcHandler(source, channel) {
  const start = source.indexOf(`ipcMain.handle('${channel}'`);
  assert.ok(start >= 0, `主进程没有注册 ${channel}`);
  const next = source.indexOf('ipcMain.handle(', start + 10);
  return source.slice(start, next < 0 ? source.length : next);
}

const previewDir = mkdtempSync(path.join(os.tmpdir(), 'tf-task-budget-ui-'));
const previewEntry = path.join(previewDir, 'mock-api.cjs');
esbuild.buildSync({
  entryPoints: [path.join(ROOT, 'src/renderer/src/mock-api.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: previewEntry,
  logLevel: 'silent'
});
const require = createRequire(import.meta.url);
const { createMockApi, mockTaskBudgetView } = require(previewEntry);

test.after(() => {
  rmSync(previewDir, { recursive: true, force: true });
});

test('task:budget:get 校验调用方与 taskId，并直接返回 TaskManager.budgetView', () => {
  const body = ipcHandler(read('src/main/index.ts'), 'task:budget:get');
  assert.match(body, /trustedUiSender\(event\)/);
  assert.match(body, /TaskIdSchema\.parse\(taskId\)/);
  assert.match(body, /return tasks\.budgetView\(/);
  assert.doesNotMatch(body, /orchestrator\.|store\.append|store\.upsert|tasks\.extendBudget|emitAgentEvent/);
});

test('preload 与 AgentApi 类型暴露同一个只读 getTaskBudget', () => {
  const preload = read('src/preload/index.ts');
  const apiType = read('src/shared/task-budget-api.ts');
  assert.match(preload, /getTaskBudget:[\s\S]*?ipcRenderer\.invoke\('task:budget:get', taskId\)/);
  assert.match(apiType, /declare module '\.\/contracts'/);
  assert.match(apiType, /getTaskBudget\(taskId: string\): Promise<TaskBudgetView>/);
});

test('TaskStats 读取权威状态，任务或事件变化时刷新，并如实显示加载与失败', () => {
  const stats = read('src/renderer/src/components/engineering/TaskStats.tsx');
  assert.match(stats, /window\.agentAPI\.getTaskBudget\(task\.taskId\)/);
  assert.match(stats, /setBudgetLoading\(true\)/);
  assert.match(stats, /setBudgetError\(/);
  assert.match(stats, /读取中/);
  assert.match(stats, /预算读取失败/);
  assert.match(stats, /budgetRevision/);
  assert.match(stats, /\}, \[task\.taskId, budgetRevision\]\)/);
  assert.match(stats, /budgetTaskId\.current !== task\.taskId/);
  assert.match(stats, /budgetLoading && !budgetView/);
  assert.doesNotMatch(stats, /budgetStateOf\(/);
  assert.doesNotMatch(stats, /aggregateModelCallUsage\(/);
});

test('只记账不设输出上限时，模型调用与 Token 用量仍要显示出来', () => {
  const stats = read('src/renderer/src/components/engineering/TaskStats.tsx');
  assert.match(stats, /const measured = used === null \? '未记账' : String\(used\)/);
  assert.match(stats, /if \(limit === null\) return measured/);
});

test('预览核算复用共享模型调用归并器，并按任务账本版本区分新旧任务', () => {
  assert.equal(typeof mockTaskBudgetView, 'function', '预览没有提供统一预算读数');
  const base = {
    taskId: 't1',
    title: '预算预览',
    userPrompt: '预算预览',
    status: 'planning',
    permissionPreset: 'read-only',
    workspaceRoot: '/preview',
    createdAt: 1,
    updatedAt: 1,
    maxRounds: 20,
    maxSteps: 30,
    timeoutMs: 1000,
    modelCallAccountingVersion: 1
  };
  const events = [
    { type: 'task.model.call.started', at: 2, taskId: 't1', callId: 'c1', requestId: 'c1', purpose: 'planning', sourceType: 'cloud' },
    { type: 'task.model.call.finished', at: 3, taskId: 't1', callId: 'c1', requestId: 'c1', purpose: 'planning', sourceType: 'cloud', status: 'completed', usage: { inputTokens: 100, outputTokens: 20 } },
    { type: 'task.model.call.finished', at: 4, taskId: 't1', callId: 'c1', requestId: 'c1', purpose: 'planning', sourceType: 'cloud', status: 'completed', usage: { inputTokens: 999, outputTokens: 999 } }
  ];
  const view = mockTaskBudgetView(base, events, 2);
  assert.deepEqual(view.state.usage, { rounds: 2, modelCalls: 1, tokens: 120 });

  const old = mockTaskBudgetView({ ...base, modelCallAccountingVersion: undefined }, [], 2);
  assert.deepEqual(old.state.usage, { rounds: 2, modelCalls: null, tokens: null });
});

test('预览 getTaskBudget 与 setTaskBudget 使用同一读数，未知任务明确失败', async () => {
  const api = createMockApi();
  const before = await api.getTaskBudget('task-demo');
  assert.equal(before.state.usage.rounds, 1);
  assert.equal(before.state.usage.modelCalls, null, '旧预览任务没有账本版本，不能假装 0 次调用');

  const updated = await api.setTaskBudget({ taskId: 'task-demo', maxRounds: 30 });
  const after = await api.getTaskBudget('task-demo');
  assert.equal(after.budget.maxRounds, 30);
  assert.deepEqual(after.state.usage, updated.state.usage);
  assert.deepEqual(after.gate, updated.gate);
  await assert.rejects(() => api.getTaskBudget('missing-task'), /missing-task/);
});

test('预览源码不再硬编码模型调用与 Token 为 null', () => {
  const mock = read('src/renderer/src/mock-api.ts');
  assert.match(mock, /aggregateModelCallUsage\(/);
  assert.doesNotMatch(mock, /modelCalls:\s*null/);
  assert.doesNotMatch(mock, /tokens:\s*null/);
});
