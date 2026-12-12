/**
 * F1/F2 同场真机复验：只读权限继承 + 前序事实 + 会话回链。
 *
 * 前提：ThinkFusion 已用 `npm run dev:local` 启动，CDP 9333 可用。
 * 只使用默认数据目录；结束时删除本探针创建的会话、任务和临时夹具。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connect, findAppTarget, sleep } from './lib/cdp.mjs';

const ENDPOINT = process.env.CDP_ENDPOINT ?? 'http://127.0.0.1:9333/json';
const OUT_DIR = process.env.MAIN_CHAIN_DIR
  ?? path.resolve('../docs/delivery/verification/evidence/v4-p0-main-chain-20261130');
const TIMEOUT_MS = Number(process.env.MAIN_CHAIN_TIMEOUT_MS ?? 420_000);

const targets = await (await fetch(ENDPOINT)).json();
const app = findAppTarget(targets)
  ?? targets.find(target => target.type === 'page'
    && (target.title === 'ThinkFusion' || target.url.includes('localhost:5173')));
if (!app) throw new Error(`CDP ${ENDPOINT} 没有 ThinkFusion 渲染进程`);
const cdp = await connect(app);
const call = async (method, arg) => {
  const expression = arg === undefined
    ? `window.agentAPI.${method}()`
    : `window.agentAPI.${method}(${JSON.stringify(arg)})`;
  return cdp.evaluate(expression, 60_000);
};

fs.mkdirSync(OUT_DIR, { recursive: true });
const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail: detail ?? null });
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail === undefined ? '' : ` · ${JSON.stringify(detail)}`}`);
}

const run = { startedAt: new Date().toISOString(), mode: '默认数据目录 / 附着已运行的 ThinkFusion / CDP 9333', checks };
let conversationId = '';
let taskId = '';
let root = '';

try {
  const options = await call('getExecutionOptions');
  const local = (options.debateCandidates ?? []).find(item => item.type === 'local' && item.available);
  assert.ok(local, '没有可用本地模型，探针无法执行');
  run.selectedSource = local.label;
  const config = {
    executionMode: 'local',
    selectedCloudModels: [],
    selectedCliAgents: [],
    selectedWebChannels: []
  };

  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-main-chain-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'index.ts'), 'export function answer() { return "fixture"; }\n');

  const priorAnswer = '前序探针结论：src/index.ts 的 answer 函数需要补空值检查';
  const started = await call('submitConversation', {
    text: '分析这个项目的架构',
    workspaceMode: 'engineering',
    workspaceRoot: root,
    permissionPreset: 'read-only',
    taskKindOverride: 'analysis',
    executionConfig: config
  });
  conversationId = started.conversationId;
  const deadline = Date.now() + TIMEOUT_MS;
  let conversation = started;
  while (Date.now() < deadline) {
    conversation = await call('getConversation', conversationId);
    if (['answered', 'failed', 'cancelled'].includes(conversation.status)) break;
    await sleep(1500);
  }
  check('工程分析回答完成', conversation.status === 'answered', conversation.status);
  check('工程分析不建任务', !conversation.taskId);
  check('工程分析读到真实文件', (conversation.engineeringEvidence ?? []).some(item => item.path === 'src/index.ts'));
  check('首问权限为 read-only', conversation.permissionPreset === 'read-only', conversation.permissionPreset);

  const handed = await call('followupConversation', {
    conversationId,
    text: '按刚才的分析修复',
    executionConfig: config,
    taskKindOverride: 'execution'
  });
  check('追问触发工程任务', Boolean(handed.taskId), handed.taskId ?? null);
  taskId = handed.taskId ?? '';
  if (!taskId) {
    const waitTask = Date.now() + 60_000;
    while (Date.now() < waitTask) {
      const current = await call('getConversation', conversationId);
      if (current.taskId) { taskId = current.taskId; break; }
      await sleep(1000);
    }
  }
  check('任务已创建', Boolean(taskId), taskId);

  if (taskId) {
    const task = await call('getTask', taskId);
    check('任务继承 read-only 权限', task?.permissionPreset === 'read-only', task?.permissionPreset);
    check('任务带回会话 id', task?.conversationId === conversationId, task?.conversationId);
    check('任务带上前序事实', (task?.sourceFacts ?? []).some(item =>
      item.startsWith('channel:') && item.includes('src/index.ts')), task?.sourceFacts);
    check('任务带上工程证据路径', (task?.sourceFacts ?? []).some(item => item.includes('src/index.ts')), task?.sourceFacts);
    run.task = {
      taskId,
      permissionPreset: task?.permissionPreset,
      conversationId: task?.conversationId,
      sourceFacts: task?.sourceFacts
    };
  }
} catch (error) {
  run.error = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  check('探针执行完成', false, run.error.split('\n')[0]);
} finally {
  if (taskId) {
    try { await call('deleteTask', taskId); run.taskDeleted = true; }
    catch (error) { run.taskDeleted = false; run.taskDeleteError = String(error); }
  }
  if (conversationId) {
    try {
      await call('deleteConversation', conversationId);
      run.conversationDeleted = !(await call('getConversation', conversationId));
    } catch (error) {
      run.conversationDeleted = false;
      run.conversationDeleteError = String(error);
    }
  }
  if (root) fs.rmSync(root, { recursive: true, force: true });
  run.fixtureRemoved = root ? !fs.existsSync(root) : null;
  run.finishedAt = new Date().toISOString();
  run.summary = { ok: checks.filter(item => item.ok).length, fail: checks.filter(item => !item.ok).length };
  fs.writeFileSync(path.join(OUT_DIR, 'live.json'), JSON.stringify(run, null, 2));
  cdp.close();
  console.log(`\n${run.summary.ok} passed, ${run.summary.fail} failed · ${OUT_DIR}/live.json`);
  if (run.summary.fail > 0) process.exitCode = 1;
}
