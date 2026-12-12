/**
 * 真机回归：P1-06 主导选择理由必须随任务事件落盘，且遵守执行档合法池。
 *
 * 前提：ThinkFusion 已用 `npm run dev:local` 启动，CDP 9333 可用。
 * 只用默认数据目录；探针结束时取消并删除自己创建的任务，恢复原设置与临时工作区。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connect, findAppTarget, sleep } from './lib/cdp.mjs';

const ENDPOINT = process.env.CDP_ENDPOINT ?? 'http://127.0.0.1:9333/json';
const OUT_DIR = process.env.P1_06_DIR
  ?? path.resolve('../docs/delivery/verification/evidence/v4-p1-06-lead-assignment');
const TEMP_ROOT = '/private/var/folders/67/wwgq5pv14wsc30489jtftvt00000gn/T/opencode';
const TIMEOUT_MS = Number(process.env.P1_06_TIMEOUT_MS ?? 60_000);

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

const run = {
  startedAt: new Date().toISOString(),
  mode: '默认数据目录 / 附着已运行的 ThinkFusion / CDP 9333',
  checks
};

const taskIds = [];
let originalDefaults = null;
let workspace = '';
const waitForLog = async (id, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const events = await call('getTaskEvents', id);
    const found = events.find(event =>
      event.type === 'log' && typeof event.message === 'string' && event.message.includes('主导选择')
    );
    if (found) return found;
    await sleep(1000);
  }
  return null;
};
try {
  const cliAgents = await call('getCliAgents');
  const qoder = cliAgents.find(item => item.id === 'qoder' && item.available);
  check('Qoder CLI 可用', Boolean(qoder), qoder?.id ?? null);
  if (!qoder) throw new Error('没有可用的 Qoder CLI，探针无法验证 CLI 主导');

  originalDefaults = await call('getExecutionDefaults');
  await call('setExecutionDefaults', {
    ...originalDefaults,
    executionMode: 'cloud',
    selectedCliAgents: [`cli:${qoder.id}`],
    selectedCloudModels: [],
    selectedWebChannels: []
  });
  workspace = fs.mkdtempSync(path.join(TEMP_ROOT, 'tf-p1-06-'));
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'main.ts'), 'export const answer = () => 6;\n', 'utf8');

  const task = await call('submitPrompt', {
    prompt: '帮我改一下 src/main.ts',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace
  });
  const taskId = task.taskId;
  taskIds.push(taskId);
  check('工程任务已创建', Boolean(taskId), taskId);

  const log = await waitForLog(taskId, TIMEOUT_MS);
  check('主导选择理由落盘', Boolean(log), log?.message ?? null);
  check('理由写明选中 CLI', /cli:qoder/.test(log?.message ?? ''), log?.message ?? null);
  check('理由写明命中实施信号', /code/.test(log?.message ?? ''), log?.message ?? null);
  check('理由点名落选候选', /其余|无能力差异/.test(log?.message ?? ''), log?.message ?? null);
  run.logMessage = log?.message ?? null;

  // 用户点名优先：即使任务信号是 code，也不能改写成排序结果。
  await call('setExecutionDefaults', {
    ...originalDefaults,
    executionMode: 'cloud',
    leadAgentId: `cli:${qoder.id}`,
    selectedCliAgents: [`cli:${qoder.id}`],
    selectedCloudModels: [],
    selectedWebChannels: []
  });
  const pinned = await call('submitPrompt', {
    prompt: '帮我改一下 src/main.ts',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace
  });
  if (pinned?.taskId) {
    if (!taskIds.includes(pinned.taskId)) taskIds.push(pinned.taskId);
    const pinLog = await waitForLog(pinned.taskId, 30_000);
    check('用户点名不被排序覆盖', /用户点名/.test(pinLog?.message ?? ''), pinLog?.message ?? null);
  } else {
    check('用户点名不被排序覆盖', false, pinned ?? null);
  }

  // 跨类兜底守门：勾选了不存在的云端模型时失败关闭，不跳 CLI/网页。
  const fallbackConfig = {
    ...originalDefaults,
    executionMode: 'cloud',
    selectedCloudModels: ['cloud:not-installed-p1-06'],
    selectedCliAgents: [`cli:${qoder.id}`],
    selectedWebChannels: []
  };
  delete fallbackConfig.leadAgentId;
  await call('setExecutionDefaults', fallbackConfig);
  let failure = '';
  try {
    const rejected = await call('submitPrompt', {
      prompt: '分析这个项目的架构',
      permissionPreset: 'read-only',
      workspaceRoot: workspace
    });
    failure = rejected?.taskId ? `意外创建了任务 ${rejected.taskId}` : JSON.stringify(rejected);
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  check('勾选模型不可用时失败关闭，不跨类兜底',
    /Planner 不可用/.test(failure) && /不会改用网页/.test(failure), failure);
} catch (error) {
  run.error = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  check('探针执行完成', false, run.error.split('\n')[0]);
} finally {
  run.cleanupTasks = [];
  for (const id of taskIds) {
    try {
      await call('cancelTask', id);
      await call('deleteTask', id);
      run.cleanupTasks.push({ taskId: id, removed: !(await call('getTask', id)) });
    } catch (error) {
      run.cleanupTasks.push({ taskId: id, removed: false, error: String(error) });
    }
  }
  if (originalDefaults) {
    try {
      await call('setExecutionDefaults', originalDefaults);
      run.restoredDefaults = true;
    } catch (error) {
      run.restoredDefaults = false;
      run.restoreError = String(error);
    }
  }
  if (workspace) fs.rmSync(workspace, { recursive: true, force: true });
  run.finishedAt = new Date().toISOString();
  run.summary = {
    ok: checks.filter(item => item.ok).length,
    fail: checks.filter(item => !item.ok).length
  };
  fs.writeFileSync(path.join(OUT_DIR, 'live.json'), JSON.stringify(run, null, 2));
  cdp.close();
  console.log(`\n${run.summary.ok} passed, ${run.summary.fail} failed · ${OUT_DIR}/live.json`);
  if (run.summary.fail > 0) process.exitCode = 1;
}
