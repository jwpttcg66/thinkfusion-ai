/**
 * 只读原生工具链真机验收：Qoder 传工作区内绝对路径时不能误拒。
 *
 * 前提：ThinkFusion 已用 `npm run dev:local` 启动，CDP 9333 可用；
 * 用户固定选中的 `cli:qoder` 可用。源不可用就失败停住，不换源。
 * 只使用默认数据目录；结束删除自己登记的任务与夹具。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProbe, openApp } from './lib/live-harness.mjs';

const CLI_ID = 'cli:qoder';
const OUT_DIR = process.env.TOOL_LOOP_READONLY_DIR
  ?? path.resolve(process.cwd(), '../docs/delivery/verification/evidence/tool-loop/readonly-20261203');
const TIMEOUT_MS = Number(process.env.TOOL_LOOP_READONLY_TIMEOUT_MS ?? 300_000);
const MARKER = 'TOOL_LOOP_READONLY_9C41';

const probe = createProbe({
  name: 'tool-loop-readonly-live',
  outDir: OUT_DIR,
  meta: {
    mode: '默认数据目录 / 附着 dev:local / CDP 9333 / 固定 Qoder CLI',
    source: CLI_ID
  }
});

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function hashTree(root) {
  const out = {};
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) {
        out[path.relative(root, file)] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      }
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
}

function sourceConfig(defaults) {
  return {
    ...defaults,
    executionMode: 'cloud',
    selectedCloudModels: [],
    selectedCliAgents: [CLI_ID],
    selectedWebChannels: [],
    leadAgentId: CLI_ID,
    collaborationProfile: 'single-model',
    debateMode: 'on'
  };
}

async function waitTask(call, taskId) {
  const deadline = Date.now() + TIMEOUT_MS;
  let last = null;
  while (Date.now() < deadline) {
    last = await call('getTask', taskId);
    if (!last) throw new Error(`任务 ${taskId} 不存在`);
    if (last.status === 'awaiting_clarification') {
      await call('answerClarification', {
        taskId,
        answer: '只读查看，不需要修改任何文件；请直接用绝对路径读取 README.md 并报告标记。'
      }).catch(() => {});
    }
    if (['completed', 'failed', 'cancelled', 'blocked', 'paused', 'report_pending'].includes(last.status)) {
      return last;
    }
    await sleep(1000);
  }
  return last;
}

let app = null;
let originalDefaults = null;
try {
  app = await openApp({ evalTimeoutMs: 120_000 });
  const { call } = app;
  const qoder = (await call('getCliAgents')).find(item => item.id === 'qoder' && item.available);
  probe.check('Qoder CLI 可用（不可用直接失败，不换源）', Boolean(qoder), qoder ?? null);
  if (!qoder) throw new Error('Qoder CLI 不可用；按规则不换源');

  originalDefaults = await call('getExecutionDefaults');
  await call('setExecutionDefaults', sourceConfig(originalDefaults));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-tool-loop-readonly-'));
  probe.trackFixture(root);
  fs.writeFileSync(path.join(root, 'README.md'), `# 只读夹具\n\n唯一标记：${MARKER}\n`, 'utf8');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'readonly-fixture', private: true }, null, 2) + '\n');
  const before = hashTree(root);

  const submitted = await call('submitPrompt', {
    prompt: [
      `只读检查：请把绝对路径 ${path.join(root, 'README.md')} 原样作为 path 参数读取，`,
      `并原样说出文件里的唯一标记。不要修改任何文件，不要执行写入命令。`
    ].join(''),
    permissionPreset: 'read-only',
    workspaceRoot: root
  });
  const taskId = submitted?.taskId ?? '';
  probe.trackTask(taskId);
  probe.check('提交返回任务 id', Boolean(taskId), taskId);

  const task = await waitTask(call, taskId);
  const events = await call('getTaskEvents', taskId);
  const finalTask = await call('getTask', taskId);
  const after = hashTree(root);
  const steps = events.filter(event => event.type === 'step.started' || event.type === 'step.completed' || event.type === 'step.failed');
  const failed = steps.filter(event => event.type === 'step.failed');
  const pathDenied = failed.filter(event => /相对路径|越过授权根目录|PATH_DENIED/.test(event.error ?? ''));
  const readSteps = steps.filter(event => event.type === 'step.completed' && event.tool === 'fs.readFile');
  const readPaths = steps
    .filter(event => event.tool === 'fs.readFile' && typeof event.args?.path === 'string')
    .map(event => event.args.path);
  const report = [...events].reverse().find(event => event.type === 'report.ready')?.report;
  const started = events.filter(event => event.type === 'task.model.call.started');
  const repairRounds = events.filter(event => event.type === 'round.started' && event.inputType === 'execution_report');
  const answer = events.filter(event => event.type === 'round.answer').map(event => event.text ?? '').join('\n');

  probe.check('只读任务真实完成', task?.status === 'completed', task?.status ?? null);
  probe.check('真实读取了 README.md', readSteps.length > 0,
    readSteps.map(event => ({ tool: event.tool, path: event.args?.path })));
  probe.check('绝对路径没有触发路径拒绝', pathDenied.length === 0,
    pathDenied.map(event => ({ tool: event.tool, error: event.error, path: event.args?.path })));
  probe.check('读取参数已归一化为相对路径',
    readPaths.includes('README.md') && readPaths.every(item => !path.isAbsolute(item)),
    readPaths);
  probe.check('报告记录到真实工具结果', (report?.results?.length ?? 0) > 0,
    report?.results?.map(item => ({ tool: item.tool, status: item.status })) ?? null);
  probe.check('只读任务没有写盘', JSON.stringify(before) === JSON.stringify(after),
    { before: Object.keys(before), after: Object.keys(after) });
  probe.check('只读任务没有开修复轮', repairRounds.length === 0, repairRounds.map(event => event.roundId));
  probe.check('全部模型调用来自 Qoder CLI',
    started.length > 0 && started.every(event => event.sourceType === 'cli' && event.participantId === CLI_ID),
    started.map(event => ({ sourceType: event.sourceType, participantId: event.participantId })));
  probe.check('回答包含真实标记', answer.includes(MARKER), answer.slice(0, 500));
  probe.check('任务要么完成要么如实停在可解释状态',
    ['completed', 'failed', 'blocked', 'report_pending'].includes(finalTask?.status),
    { status: finalTask?.status ?? null, summary: finalTask?.summary ?? null, error: finalTask?.error ?? null });

  await probe.finalize({
    call,
    extra: {
      source: { id: CLI_ID },
      taskId,
      taskStatus: finalTask?.status ?? null,
      summary: finalTask?.summary ?? null,
      report: report ? {
        status: report.status,
        results: report.results?.map(item => ({ tool: item.tool, status: item.status, args: item.args })),
        verification: report.verification
      } : null,
      steps: steps.map(event => ({
        type: event.type,
        tool: event.tool ?? null,
        path: event.args?.path ?? null,
        error: event.error ?? null
      }))
    }
  });
} catch (error) {
  probe.check('场景执行完成', false, error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error));
  await probe.finalize({
    ...(app ? { call: app.call } : { setExitCode: true }),
    extra: { error: String(error) }
  });
} finally {
  if (app && originalDefaults) {
    try {
      await app.call('setExecutionDefaults', originalDefaults);
      probe.check('研究默认值已恢复', true, null);
    } catch (error) {
      probe.check('研究默认值已恢复', false, String(error));
    }
  }
  app?.close();
}
