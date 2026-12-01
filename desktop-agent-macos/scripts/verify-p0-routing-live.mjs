/**
 * V4 P0-01 真机验收（附着模式，默认数据目录）。
 *
 * 前提：ThinkFusion 已用 `npm run dev:local` 启动，CDP 9333 可用。
 * 脚本不启动第二个 Electron、不设置 THINKFUSION_USER_DATA、不复制用户数据。
 *
 * 验收内容：
 * 1. 纯函数路由预览覆盖普通写作 / 项目分析 / 明确实施 / 模糊修改。
 * 2. 工程空间普通写作 + 追问：单源、无任务、无工程扫描、无项目记忆注入。
 * 3. 项目架构分析：按需读真实文件，单源直答，不创建任务。
 * 4. 约定的回答源不可用时直接失败，不静默换源。
 * 5. 探针会话与临时夹具在结束时清理。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connect, findAppTarget, sleep } from './lib/cdp.mjs';

const ENDPOINT = process.env.CDP_ENDPOINT ?? 'http://127.0.0.1:9333/json';
const OUT_DIR = process.env.P0_ROUTING_DIR
  ?? path.resolve('../docs/delivery/verification/evidence/v4-p0-routing-20261130');
const TIMEOUT_MS = Number(process.env.P0_ROUTING_TIMEOUT_MS ?? 600_000);
// IPC 调用本身只该花秒级；长耗时留给下面的状态轮询，避免一次 evaluate 挂死整批证据。
const EVAL_TIMEOUT_MS = Number(process.env.P0_ROUTING_EVAL_TIMEOUT_MS ?? 60_000);

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail: detail ?? null });
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail === undefined ? '' : ` · ${JSON.stringify(detail)}`}`);
}

const targets = await (await fetch(ENDPOINT)).json();
// dev:local 的渲染进程 URL 是 localhost:5173，不是打包后的 file:。
const app = findAppTarget(targets)
  ?? targets.find(target => target.type === 'page'
    && (target.title === 'ThinkFusion' || target.url.includes('localhost:5173')));
if (!app) throw new Error(`CDP ${ENDPOINT} 没有 ThinkFusion 渲染进程`);
const cdp = await connect(app);
const call = async (method, arg) => {
  const expression = arg === undefined
    ? `window.agentAPI.${method}()`
    : `window.agentAPI.${method}(${JSON.stringify(arg)})`;
  return cdp.evaluate(expression, EVAL_TIMEOUT_MS);
};

const PROBE_TEXTS = new Set([
  '帮我写一首唐诗',
  '再写一首，短一点',
  '分析这个项目的架构，并说明 src/index.ts 导出了什么'
]);
async function cleanupKnownProbes() {
  const existing = await call('getConversations');
  for (const item of existing ?? []) {
    if (!PROBE_TEXTS.has(item.title)) continue;
    try { await call('deleteConversation', item.conversationId); } catch { /* 已删或通道忙，下面复查 */ }
  }
}

const fsMeta = fs.existsSync(OUT_DIR);
fs.mkdirSync(OUT_DIR, { recursive: true });
const run = {
  startedAt: new Date().toISOString(),
  endpoint: ENDPOINT,
  mode: '默认数据目录 / 附着已运行的 ThinkFusion / CDP 9333',
  outDirExistedBeforeRun: fsMeta,
  checks,
  previews: [],
  scenarios: [],
  cleanup: []
};

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-p0-routing-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'p0-routing-fixture', private: true, type: 'module', scripts: { test: 'node --test' }
  }, null, 2) + '\n');
  fs.writeFileSync(path.join(root, 'src', 'index.ts'), [
    'export function answer() {',
    '  return "fixture-answer";',
    '}',
    ''
  ].join('\n'));
  return root;
}

async function waitConversation(id, predicate, label) {
  const deadline = Date.now() + TIMEOUT_MS;
  let last = null;
  while (Date.now() < deadline) {
    last = await call('getConversation', id);
    if (!last) throw new Error(`会话 ${id} 在 ${label} 阶段消失`);
    if (await predicate(last)) return last;
    await sleep(1500);
  }
  throw new Error(`会话 ${id} 在 ${label} 阶段超时：${last?.status}`);
}

async function collect(id, label) {
  return {
    label,
    conversation: await call('getConversation', id),
    messages: await call('getConversationMessages', id),
    memoryUsage: await call('memory.listUsage', id),
    trace: await call('getTrace', { conversationId: id, limit: 500 })
  };
}

let root = '';
try {
  await cleanupKnownProbes();
  const defaults = await call('getExecutionDefaults');
  const cliAgents = await call('getCliAgents');
  const qoder = cliAgents.find(item => item.id === 'qoder' && item.available);
  if (!qoder) throw new Error(`Qoder CLI 不可用：${JSON.stringify(cliAgents.map(item => ({ id: item.id, available: item.available, reason: item.reason })))}`);
  const qoderConfig = {
    ...defaults,
    executionMode: 'cloud',
    selectedCliAgents: [`cli:${qoder.id}`],
    selectedCloudModels: [],
    selectedWebChannels: []
  };
  run.defaults = defaults;
  run.selectedSource = { id: qoder.id, available: qoder.available, version: qoder.version };

  // 1. 纯函数预览：不建会话、不污染任何网页账号。
  root = fixture();
  const previews = [
    ['帮我写一首唐诗', 'answer'],
    ['分析当前项目结构', 'engineering_analysis'],
    ['写一个 Python 脚本', 'engineering_execution'],
    ['帮我改一下这个文件', 'engineering_execution'],
    ['请编写一篇 Go 入门文章', 'answer']
  ];
  for (const [text, expected] of previews) {
    const routing = await call('routeConversation', {
      text, workspaceMode: 'engineering', hasProject: true
    });
    run.previews.push({ text, expected, routing });
    check(`预览路由：${text}`, routing?.taskKind === expected, routing?.taskKind);
  }

  // 2. 普通问答 + 追问。
  const ordinary = await call('submitConversation', {
    text: '帮我写一首唐诗',
    workspaceMode: 'engineering',
    workspaceRoot: root,
    executionConfig: qoderConfig
  });
  const ordinaryDone = await waitConversation(ordinary.conversationId,
    item => ['answered', 'failed', 'cancelled'].includes(item.status), '普通问答');
  run.scenarios.push(await collect(ordinary.conversationId, 'ordinary-initial'));
  check('普通问答状态 answered', ordinaryDone.status === 'answered', ordinaryDone.status);
  check('普通问答不建工程任务', !ordinaryDone.taskId, ordinaryDone.taskId ?? null);
  check('普通问答路由为 answer', ordinaryDone.routing?.taskKind === 'answer', ordinaryDone.routing?.taskKind);
  check('普通问答无工程证据', (ordinaryDone.engineeringEvidence?.length ?? 0) === 0);
  check('普通问答只记录一个回答源', ordinaryDone.modelRoute?.answerers?.length === 1, ordinaryDone.modelRoute);
  check('普通问答预计一次调用', ordinaryDone.modelRoute?.estimatedCalls === 1);
  check('普通问答选择理由为单源', /单源直答/.test(ordinaryDone.modelRoute?.reason ?? ''), ordinaryDone.modelRoute?.reason);
  const ordinaryData = run.scenarios.at(-1);
  check('普通问答没有工程扫描步骤', !(ordinaryData.trace?.entries ?? []).some(entry =>
    entry.stage === 'tool' && entry.reason === 'project.scan'));
  check('普通问答没有路由判定卡消息', !(ordinaryData.messages ?? []).some(message =>
    message.channelId === '__routing__'));
  check('普通问答记忆作用域为 master-agent', (ordinaryData.memoryUsage ?? []).every(item =>
    item.injectionPoint === 'master-agent'), (ordinaryData.memoryUsage ?? []).map(item => item.injectionPoint));

  const beforeFollowup = ordinaryData.messages.filter(message => message.role === 'channel').length;
  await call('followupConversation', {
    conversationId: ordinary.conversationId,
    text: '再写一首，短一点',
    executionConfig: qoderConfig
  });
  await waitConversation(ordinary.conversationId, async () => {
    const messages = await call('getConversationMessages', ordinary.conversationId);
    return messages.filter(message => message.role === 'channel').length > beforeFollowup;
  }, '普通追问回答');
  run.scenarios.push(await collect(ordinary.conversationId, 'ordinary-followup'));
  const followup = run.scenarios.at(-1);
  check('追问仍为 answer', followup.conversation?.routing?.taskKind === 'answer');
  check('追问仍不建任务', !followup.conversation?.taskId);
  check('追问仍无工程证据', (followup.conversation?.engineeringEvidence?.length ?? 0) === 0);
  check('追问仍只有一个回答源', followup.conversation?.modelRoute?.answerers?.length === 1);

  // 3. 项目只读分析：扫描真实文件后单源直答。
  const analysis = await call('submitConversation', {
    text: '分析这个项目的架构，并说明 src/index.ts 导出了什么',
    workspaceMode: 'engineering',
    workspaceRoot: root,
    taskKindOverride: 'analysis',
    executionConfig: qoderConfig
  });
  const analysisDone = await waitConversation(analysis.conversationId,
    item => ['answered', 'failed', 'cancelled'].includes(item.status), '工程分析');
  run.scenarios.push(await collect(analysis.conversationId, 'project-analysis'));
  const analysisData = run.scenarios.at(-1);
  check('工程分析状态 answered', analysisDone.status === 'answered', analysisDone.status);
  check('工程分析不建工程任务', !analysisDone.taskId, analysisDone.taskId ?? null);
  check('工程分析读取了真实证据', (analysisDone.engineeringEvidence?.length ?? 0) > 0,
    (analysisDone.engineeringEvidence ?? []).map(item => item.path));
  check('工程分析证据来自夹具文件', (analysisDone.engineeringEvidence ?? []).some(item =>
    item.path === 'src/index.ts'));
  check('工程分析只记录一个回答源', analysisDone.modelRoute?.answerers?.length === 1, analysisDone.modelRoute);
  check('工程分析记忆作用域为 engineering', (analysisData.memoryUsage ?? []).every(item =>
    item.injectionPoint === 'engineering'), (analysisData.memoryUsage ?? []).map(item => item.injectionPoint));

  // 4. 显式空网页勾选 + 无 API/CLI：如实失败，不换源。
  const noSource = await call('submitConversation', {
    text: '帮我写一首唐诗',
    workspaceMode: 'engineering',
    workspaceRoot: root,
    executionConfig: {
      ...qoderConfig, selectedCliAgents: [], selectedCloudModels: [], selectedWebChannels: []
    }
  });
  const noSourceDone = await waitConversation(noSource.conversationId,
    item => ['answered', 'failed', 'cancelled'].includes(item.status), '无回答源');
  run.scenarios.push(await collect(noSource.conversationId, 'no-source'));
  check('无可用源时失败而不是换源', noSourceDone.status === 'failed', noSourceDone.status);
  check('失败原因点名没有回答源', /没有可用的回答源/.test(noSourceDone.error ?? ''), noSourceDone.error);
} catch (error) {
  run.error = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  check('探针执行完成', false, run.error.split('\n')[0]);
} finally {
  for (const item of run.scenarios) {
    const id = item.conversation?.conversationId;
    if (!id) continue;
    try {
      const result = await call('deleteConversation', id);
      const stillThere = await call('getConversation', id);
      run.cleanup.push({ id, deleted: !stillThere, result });
    } catch (error) {
      run.cleanup.push({ id, deleted: false, error: String(error) });
    }
  }
  if (root) {
    fs.rmSync(root, { recursive: true, force: true });
    run.cleanup.push({ fixture: root, removed: !fs.existsSync(root) });
  }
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
