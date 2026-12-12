/**
 * 定位 plan.invalid 反复出现的根因：抓完整事件对象（含 reason / plan 原文），
 * 而不是像旧矩阵只记事件类型名。
 *
 * 附着单个 dev:local 实例；默认数据目录；探针自建任务与夹具由 harness 清理。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openApp, createProbe } from './lib/live-harness.mjs';

const OUT_DIR = process.env.PLAN_DEBUG_DIR
  ?? path.resolve('../docs/delivery/verification/evidence/v4-p0-04-20261130/plan-debug');
const WS = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-plan-invalid-'));
const PROBE_TEXT = '只读列出工作区 src 目录下的文件名与各自行数，结论直接给清单。不要新建或修改任何文件。';

function fixture() {
  fs.mkdirSync(path.join(WS, 'src'), { recursive: true });
  fs.writeFileSync(path.join(WS, 'package.json'), JSON.stringify({
    name: 'plan-invalid-debug', private: true, type: 'module', scripts: { test: 'node --test' }
  }, null, 2) + '\n');
  fs.writeFileSync(path.join(WS, 'src', 'a.js'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(WS, 'src', 'b.js'), 'export const b = 2;\n');
}
fixture();

const probe = createProbe({
  name: 'plan-invalid-debug',
  outDir: OUT_DIR,
  meta: { mode: '默认数据目录 / 附着 dev:local / CDP 9333', workspace: WS }
});
const extra = { events: [], planSnapshots: [], invalidDetails: [] };
let app = null;

try {
  app = await openApp();
  extra.version = app.version;
  const { call } = app;
  const defaults = await call('getExecutionDefaults');
  const submitted = await call('submitConversation', {
    text: PROBE_TEXT,
    permissionPreset: 'read-only',
    workspaceRoot: WS,
    workspaceMode: 'engineering',
    executionConfig: defaults,
    taskKindOverride: 'execution'
  });
  const taskId = submitted?.taskId;
  probe.trackTask(taskId);
  probe.check('提交返回任务 id', Boolean(taskId), taskId ?? null);

  // 采事件直到终态或 5 分钟；每次把完整对象留下，重点看 plan.invalid / plan.ready。
  const deadline = Date.now() + 300_000;
  let stable = 0;
  let lastCount = 0;
  while (Date.now() < deadline) {
    const events = await call('getTaskEvents', taskId);
    const task = await call('getTask', taskId);
    if (events && events.length !== lastCount) {
      extra.events = events.map(event => ({
        type: event.type,
        at: event.at,
        ...(event.reason ? { reason: event.reason } : {}),
        ...(event.error ? { error: event.error } : {}),
        ...(event.plan ? { plan: event.plan } : {}),
        ...(event.roundId ? { roundId: event.roundId } : {})
      }));
      for (const event of events) {
        if (event.type === 'plan.invalid' && !extra.invalidDetails.some(item => item.at === event.at)) {
          extra.invalidDetails.push({
            at: event.at,
            reason: event.reason ?? null,
            error: event.error ?? null,
            raw: event
          });
        }
        if (event.type === 'plan.ready' && !extra.planSnapshots.some(item => item.at === event.at)) {
          extra.planSnapshots.push({ at: event.at, plan: event.plan ?? null });
        }
      }
      lastCount = events.length;
      stable = 0;
    } else {
      stable += 1;
    }
    if (['completed', 'failed', 'cancelled', 'blocked', 'report_pending'].includes(task?.status)) break;
    if (stable > 120) break; // 约 2 分钟没有新事件，停止
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  const finalTask = await call('getTask', taskId);
  extra.finalStatus = finalTask?.status ?? null;
  extra.eventCount = lastCount;
  probe.check('任务进入终态', ['completed', 'failed', 'cancelled', 'blocked', 'report_pending'].includes(extra.finalStatus), extra.finalStatus);
  probe.check('采到 plan.invalid 细节', extra.invalidDetails.length > 0, {
    count: extra.invalidDetails.length,
    first: extra.invalidDetails[0] ?? null
  });
} catch (error) {
  extra.error = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  probe.check('探针执行完成', false, extra.error.split('\n')[0]);
} finally {
  if (app) app.close();
  probe.trackFixture(WS);
  await probe.finalize({ call: app?.call ?? (async () => null), extra });
}
