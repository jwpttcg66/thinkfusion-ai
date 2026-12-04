/**
 * CLI 源端执行的界面级真机验收（CLI-06 应用内部分）。
 *
 * 这条脚本走**真实应用**：默认真实 userData、真实 Qoder、真实工作目录，
 * 不隔离、不复制用户库。它做四件事：
 *
 * 1. 启动 dev（含 build:agent）并连 CDP；
 * 2. 把执行默认值临时改成「单模型 · 云端档 · CLI qoder 主导」，跑一个任务
 *    （默认只写一个文件；用 `TF_UI_PROMPT` / `TF_UI_EXPECT_FILE` /
 *    `TF_UI_EXPECT_CONTENT` / `TF_UI_SCENARIO` 换任务与证据目录）；
 * 3. 断言事件里有 `cli.process.start`、argv 没有 `--mcp-config`（没有建私桥）、
 *    有 `cli.process.exit`，并且文件真的被改出来；
 * 4. 恢复执行默认值、删除探针任务、关掉 dev。
 *
 * 任何一步失败都如实记录，不改成「跳过」。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { connect } from './lib/cdp.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const EVIDENCE_ROOT = path.join(ROOT, '..', 'docs', 'delivery', 'verification', 'evidence', 'cli-native-execution-20261204');
/**
 * 任务内容可替换，默认仍是最小冒烟。
 *
 * 只证明「能写一个文件」不等于「正常任务能完成」——真实任务要读文件、跑命令、
 * 写结论，工具种类和轮次都不一样。所以把提示词与期望产物做成参数：换一组
 * `TF_UI_*` 就能用同一条断言链跑另一个场景，而不是另写一份脚本。
 */
const SCENARIO = process.env.TF_UI_SCENARIO ?? '';
const OUT_DIR = SCENARIO ? path.join(EVIDENCE_ROOT, SCENARIO) : EVIDENCE_ROOT;
const PROMPT = process.env.TF_UI_PROMPT
  ?? '在当前项目根目录新建文件 note.txt，内容写成一行 native-smoke-ok，然后结束。不要做别的事。';
const EXPECT_FILE = process.env.TF_UI_EXPECT_FILE ?? 'note.txt';
const EXPECT_CONTENT = process.env.TF_UI_EXPECT_CONTENT ?? 'native-smoke-ok';
const PORT = Number(process.env.CDP_PORT ?? 9444);
const ENDPOINT = `http://127.0.0.1:${PORT}/json`;
const REAL_USER_DATA = path.join(os.homedir(), 'Library', 'Application Support', 'thinkfusion-ai');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * 验收实例只能用**配置副本**。
 *
 * `agent-store.json` 是整份覆盖写：真身正被用户（或另一个会话的实例）开着时，
 * 验收实例写一次就会把对方的任务与事件抹掉，此前丢过两次。所以这里复制一份
 * 配置到临时目录，用 `THINKFUSION_USER_DATA` 启动，并在跑完后核对真身的
 * sha256 没变——「没碰真数据」要有证据，不能只靠脚本自觉。
 *
 * 需要复制的只有配置：任务库、CLI 注册表与能力记录、执行默认值、模型 Key。
 * 3.1G 的缓存/日志不复制。
 */
const CONFIG_FILES = [
  'agent-store.json',
  'agent-journal.json',
  'cli-agents.json',
  'cli-capabilities.json',
  'execution-defaults.json',
  'settings.json',
  'sources.json',
  'cloud-config.json',
  'api-keys.json',
  'permission-preset.json',
  'workspaces.json',
  'workspace-state.json',
  'capabilities.json',
  'profile.json',
  'collaboration-mode.json',
  'expertise.json'
];

let userDataCopy = null;
let realStoreHashBefore = null;

function sha256(file) {
  if (!fs.existsSync(file)) return null;
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function isolateUserData() {
  fs.mkdirSync(REAL_USER_DATA, { recursive: true });
  realStoreHashBefore = sha256(path.join(REAL_USER_DATA, 'agent-store.json'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-native-ui-userdata-'));
  for (const name of CONFIG_FILES) {
    const from = path.join(REAL_USER_DATA, name);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dir, name));
  }
  // 能力记录按 (cliId, capability, version, os, fingerprint, preset) 绑定；
  // 真身里可能还是旧的单维记录。允许用一份新记录覆盖/补齐副本，才能验收
  // 「按权限档开放」之后的链路。
  const extra = process.env.TF_UI_CAPABILITIES;
  if (extra && fs.existsSync(extra)) {
    const target = path.join(dir, 'cli-capabilities.json');
    const base = fs.existsSync(target)
      ? JSON.parse(fs.readFileSync(target, 'utf8'))
      : { records: [] };
    const keyOf = record =>
      [record.cliId, record.capability, record.version, record.os, record.fingerprint, record.preset ?? ''].join('|');
    const seen = new Set((base.records ?? []).map(keyOf));
    const more = JSON.parse(fs.readFileSync(extra, 'utf8'));
    for (const record of more.records ?? []) {
      if (seen.has(keyOf(record))) continue;
      base.records.push(record);
      seen.add(keyOf(record));
    }
    fs.writeFileSync(target, `${JSON.stringify(base, null, 2)}\n`, 'utf8');
  }
  return dir;
}

let child = null;
let cdp = null;
let taskId = null;
let backupDefaults = null;

const evidence = { startedAt: new Date().toISOString(), checks: {}, events: [], shots: [], taskId: null, taskStatus: null };
function note(name, ok, detail) {
  evidence.checks[name] = { ok: Boolean(ok), detail: detail ?? null, at: new Date().toISOString() };
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

function workRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-native-ui-'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'ui@thinkfusion.local'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'ThinkFusion UI'], { cwd: root });
  fs.writeFileSync(path.join(root, 'README.md'), '# native ui probe\n');
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
  return root;
}

/**
 * 用户在用的实例不影响这次验收：它写的是真身，我们写副本。
 *
 * 但要把「有几个实例在跑」记下来——如果一会儿发现真身被改了，这条记录
 * 是判断「谁写的」的第一条线索。不再直接拒绝：拒绝会让人误以为必须关掉
 * 用户正在用的应用才能验收，而隔离就没有这个前提。
 */
function otherInstances() {
  try {
    const raw = execFileSync('pgrep', ['-f', 'ThinkFusion.app/Contents/MacOS/ThinkFusion'], { encoding: 'utf8' }).trim();
    return raw.split(/\s+/).filter(Boolean).filter(pid => Number(pid) !== process.pid);
  } catch {
    return [];
  }
}

const DEV_LOG = path.join(OUT_DIR, 'ui-dev.log');

async function startDev() {
  const others = otherInstances();
  evidence.otherInstances = others;
  execFileSync('npm', ['run', 'build:agent'], { cwd: ROOT, stdio: 'inherit' });
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const log = fs.openSync(DEV_LOG, 'w');
  const env = { ...process.env };
  userDataCopy = isolateUserData();
  env.THINKFUSION_USER_DATA = userDataCopy;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  child = spawn('npx', ['electron-vite', 'dev', '--noSandbox', '--remoteDebuggingPort', String(PORT)], {
    cwd: ROOT, env, detached: true, stdio: ['ignore', log, log]
  });
  child.unref();
}

/**
 * 渲染进程的地址以 vite 自己打印的为准。
 *
 * 5173 被占时 electron-vite 会换到 5174，主进程从 `ELECTRON_RENDERER_URL` 读；
 * 脚本硬编码端口只会在被占的那天失败。这里读日志，不猜。
 */
async function waitDevUrl(timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = fs.readFileSync(DEV_LOG, 'utf8');
      const found = text.match(/Local:\s+(http:\/\/localhost:\d+)\/?/);
      if (found) return found[1];
    } catch { /* 日志还没写出来 */ }
    await sleep(500);
  }
  throw new Error('vite 没有打印出渲染进程地址');
}

/** 页面真的能取到 HTML 才算 dev 起来了；`ERR_FAILED` 时这里连不上。 */
async function waitDevServing(url, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch { /* 还没监听 */ }
    await sleep(500);
  }
  throw new Error(`dev 地址打不开：${url}`);
}

async function stopDev() {
  if (!child?.pid) return;
  try { process.kill(-child.pid, 'SIGTERM'); } catch { /* exited */ }
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try { process.kill(-child.pid, 0); } catch { return; }
    await sleep(300);
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* exited */ }
}

async function waitFor(read, label, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await sleep(500);
  }
  throw new Error(`等待超时：${label}`);
}

const ev = (expression, timeoutMs = 30000) => cdp.evaluate(expression, timeoutMs);

async function main() {
  if (fs.existsSync(path.join(REAL_USER_DATA, 'agent-store.json'))) {
    note('default-store-present', true, '真身存在（验收用它的配置副本）');
  } else {
    note('default-store-present', false, '没有找到真实 agent-store.json');
    throw new Error('真实 userData 不存在，拒绝伪造配置');
  }
  const repo = workRepo();
  evidence.workspace = repo;
  try {
    await startDev();
    evidence.userData = userDataCopy;
    note('userdata-isolated', Boolean(userDataCopy), `${path.basename(String(userDataCopy))}（真身 sha256 ${String(realStoreHashBefore).slice(0, 12)}…）`);
    const devUrl = await waitDevUrl();
    await waitDevServing(devUrl);
    // CDP 端点比窗口先就绪：`/json` 能返回 200 时列表里可能一个 page 都没有。
    // 拿第一帧当结论会直接判死，这里必须等到窗口自己建出来。
    const pages = await waitFor(async () => {
      const list = await fetch(ENDPOINT).then(response => response.json()).catch(() => []);
      evidence.targets = list.map(item => ({ type: item.type, url: item.url }));
      const candidates = list.filter(item => item.type === 'page');
      return candidates.length > 0 ? candidates : null;
    }, 'CDP 页面目标', 120000);
    // 首次 loadURL 可能撞上 vite 重新预打包（日志里那条 ERR_FAILED），窗口停在
    // 错误页、preload 的 API 探不到。连接不等于可用，所以连上之后再显式导航一次，
    // 探不到就再导航——这是唯一能自愈的办法，放大等待时间只会让失败更晚。
    for (const candidate of pages) {
      const probe = await connect(candidate);
      let ready = false;
      for (let attempt = 0; attempt < 4 && !ready; attempt += 1) {
        if (!candidate.url.startsWith(devUrl)) {
          await probe.send('Page.navigate', { url: devUrl }, 20000).catch(() => undefined);
        }
        ready = Boolean(await waitFor(async () => {
          try { return (await probe.evaluate('typeof window.agentAPI', 5000)) === 'object' ? 'ready' : null; } catch { return null; }
        }, 'agentAPI', 15000).catch(() => null));
      }
      if (ready) { cdp = probe; evidence.rendererUrl = candidate.url; break; }
      probe.close();
    }
    if (!cdp) throw new Error('没有找到注入 agentAPI 的渲染进程');
    note('renderer-ready', true, evidence.rendererUrl ?? 'CDP 已连接');

    // 光设了环境变量不算隔离：得看真跑起来的进程用的是哪个 userData。
    // Electron 的 helper 进程命令行里带 `--user-data-dir=`，这是可核对的。
    const runningWithCopy = (() => {
      try {
        // BSD pgrep 不认 `--`，pattern 不能以短横线开头，所以只匹配 `user-data-dir=…` 这一段。
        return execFileSync('pgrep', ['-fl', `user-data-dir=${String(userDataCopy)}`], { encoding: 'utf8' }).trim().length > 0;
      } catch {
        return false;
      }
    })();
    note('app-uses-copy', runningWithCopy, runningWithCopy ? '进程命令行指向副本' : '进程没有指向副本，拒绝继续写数据');
    if (!runningWithCopy) throw new Error('应用没有使用隔离副本，拒绝在真身上跑任务');

    const qoder = await ev(`window.agentAPI.getCliAgents()`);
    const card = (qoder ?? []).find(item => item.id === 'qoder');
    note('cli-visible', Boolean(card), card ? `${card.label} ${card.version ?? ''}` : '设置里没有 qoder');
    note('native-capability-verified', card?.nativeExecutionStatus === 'verified', String(card?.nativeExecutionStatus));

    backupDefaults = await ev(`window.agentAPI.getExecutionDefaults()`);
    fs.writeFileSync(path.join(OUT_DIR, 'ui-defaults-backup.json'), `${JSON.stringify(backupDefaults, null, 2)}\n`);
    await ev(`window.agentAPI.setExecutionDefaults(${JSON.stringify({
      executionMode: 'cloud',
      collaborationProfile: 'single-model',
      // 成员 id 带 `cli:` 前缀：名单按它对齐，写成裸 `qoder` 会让勾选池为空，
      // 任务在提交那一刻就报「勾选的源均不可用」——那是脚本的错，不是链路坏了。
      selectedCliAgents: ['cli:qoder'],
      leadAgentId: 'cli:qoder',
      selectedCloudModels: [],
      selectedWebChannels: []
    })})`);

    const prompt = PROMPT;
    const task = await ev(`window.agentAPI.submitPrompt(${JSON.stringify({
      prompt,
      permissionPreset: 'danger-full-access',
      workspaceRoot: repo
    })})`, 60000);
    taskId = task.taskId;
    evidence.taskId = taskId;
    note('task-submitted', Boolean(taskId), taskId);

    // 走 IPC 提交不会让界面自动切过去（那是渲染层自己的状态）。验收要看的是
    // 「用户能不能看见」，所以这里真的点一下侧栏那条任务，让应用自己渲染对话。
    const opened = await ev(`(() => {
      const expect = ${JSON.stringify(EXPECT_FILE)};
      const items = [...document.querySelectorAll('.task-item')];
      const target = items.find(el => (el.querySelector('.task-title')?.textContent ?? '').includes(expect)) ?? items[0];
      if (!target) return null;
      target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return target.querySelector('.task-title')?.textContent ?? '';
    })()`);
    note('task-opened-in-ui', Boolean(opened), String(opened).slice(0, 60));

    // 等任务落地：成功、失败、或停在待确认都算观察结束。
    const terminal = new Set(['completed', 'failed', 'cancelled', 'report_pending', 'verifying']);
    const finished = await waitFor(async () => {
      const state = await ev(`window.agentAPI.getTask(${JSON.stringify(taskId)})`);
      if (!state) return null;
      evidence.taskStatus = state.status;
      return terminal.has(state.status) ? state : null;
    }, '任务进入可观察终态', 8 * 60 * 1000);
    note('task-settled', true, finished.status);

    // 隔离要**在任务还存在的时候**核对：任务删掉之后再查真身，等于查了个寂寞。
    // 真身里有 taskId 就说明这次真的写进用户库了；副本里有才证明这份读取有效。
    const realStorePath = path.join(REAL_USER_DATA, 'agent-store.json');
    const realStoreMidRun = fs.existsSync(realStorePath) ? fs.readFileSync(realStorePath, 'utf8') : '';
    const copyStorePath = path.join(String(userDataCopy), 'agent-store.json');
    const copyStoreMidRun = fs.existsSync(copyStorePath) ? fs.readFileSync(copyStorePath, 'utf8') : '';
    note('copy-store-has-probe', copyStoreMidRun.includes(String(taskId)), '副本里有本任务');
    note('real-store-no-probe-midrun', !realStoreMidRun.includes(String(taskId)),
      realStoreMidRun.includes(String(taskId)) ? '真身里出现了本任务' : '真身里没有本任务');

    const events = (await ev(`window.agentAPI.getTaskEvents(${JSON.stringify(taskId)})`)) ?? [];
    // 证据里只留能复核的事实：进程参数、退出码、工具名、会话 id、决策理由。
    // `cli.output` 是一行行 stream-json，全文几百 KB，留头部足以说明格式。
    evidence.events = events.map(item => ({
      type: item.type,
      at: item.at,
      ...(item.type === 'cli.process.start'
        ? { cliId: item.cliId, version: item.version, cwd: item.cwd, argv: item.argv }
        : {}),
      ...(item.type === 'cli.process.exit'
        ? { exitCode: item.exitCode, cancelled: item.cancelled, timedOut: item.timedOut, durationMs: item.durationMs }
        : {}),
      ...(item.type === 'cli.tool.call' ? { name: item.name } : {}),
      ...(item.type === 'cli.session' ? { sessionId: item.sessionId } : {}),
      ...(item.type === 'review.ready'
        ? {
            verdict: item.verdict,
            needsFix: item.needsFix,
            reviewer: item.reviewer,
            skipped: item.reviewSkippedReason ?? null,
            issues: (item.issues ?? []).slice(0, 6)
          }
        : {}),
      ...(item.type === 'report.ready'
        ? {
            reportStatus: item.report?.status ?? null,
            nextAction: item.report?.nextAction ?? null,
            verificationStatus: item.report?.verification?.status ?? null,
            verificationReasons: (item.report?.verification?.reasons ?? []).slice(0, 5)
          }
        : {}),
      ...(item.type === 'cli.output' ? { text: String(item.text ?? '').slice(0, 160) } : {}),
      ...(item.type === 'cycle.decision.created'
        ? { decisionType: item.decisionType, reason: item.reason, nextAction: item.nextAction }
        : {})
    }));
    const starts = evidence.events.filter(item => item.type === 'cli.process.start');
    const rounds = evidence.events.filter(item => item.type === 'round.started').length;
    evidence.rounds = rounds;
    note('one-process-per-round', starts.length <= rounds,
      `${String(starts.length)} 个进程 / ${String(rounds)} 轮`);
    // 验收清单 D03：同一个任务里的第二次运行必须回报同一个会话 id，
    // 否则「续跑」只是又开了一个新会话，历史上下文的连续性无从谈起。
    const sessions = [...new Set(evidence.events
      .filter(item => item.type === 'cli.session')
      .map(item => String(item.sessionId)))];
    evidence.sessionIds = sessions;
    note('session-continuity', sessions.length <= 1,
      sessions.length === 0 ? '没有会话事件（标未知）' : sessions.join(' / '));
    const start = events.find(item => item.type === 'cli.process.start');
    const exit = events.find(item => item.type === 'cli.process.exit');
    const argv = start?.argv ?? [];
    note('native-process-started', Boolean(start), start ? `${start.cliId}@${start.version} · ${start.cwd}` : '没有 cli.process.start');
    note('no-private-mcp-bridge', !argv.some(item => String(item).includes('--mcp-config')), argv.join(' ').slice(0, 300));
    note('native-process-exited', Boolean(exit), exit ? `exit=${String(exit.exitCode)} cancelled=${String(exit.cancelled)}` : '没有 cli.process.exit');
    const toolCall = events.find(item => item.type === 'cli.tool.call');
    note('real-tool-events', Boolean(toolCall), toolCall ? `${toolCall.name}` : '没有工具事件（标未知）');

    /**
     * 写文档类交付不该被再开一轮。
     *
     * 2026-12-04 真机这条任务跑了 2 轮：第 1 轮写完 `note.txt` 被判「改了文件但
     * 没有独立的构建 / 测试 / 运行断言」，第 2 轮只回读一遍就收尾。修好后应用
     * 自己在进程结束后回读改动文件，第 1 轮就该算交付——这条断言盯的就是它。
     */
    if (process.env.TF_UI_DELEGATE !== '1') {
      const needsFixRounds = evidence.events.filter(item => item.type === 'review.ready' && item.needsFix === true).length;
      note('single-round-doc-delivery', rounds <= 1 && needsFixRounds === 0,
        `${String(rounds)} 轮，其中 needsFix ${String(needsFixRounds)} 轮`);
    }

    /**
     * 可选：同一任务里派一个真实 CLI 子任务（CLI-04 产品闭环）。
     *
     * 只看 IPC 返回不够：入口要在界面上，子任务事件要挂到父任务、父任务要拿
     * 真实证据验收，执行模式要随任务锁定。这些都写进同一条证据。
     */
    if (process.env.TF_UI_DELEGATE === '1') {
      const beforeDelegation = Date.now();
      const entryVisible = String(await ev('document.body.innerText')).includes('派 CLI 子任务');
      note('delegation-entry-visible', entryVisible, entryVisible ? '任务头有「派 CLI 子任务」' : '界面上没有入口');
      const delegation = await ev(
        `window.agentAPI.delegateCliSubtask(${JSON.stringify({
          taskId,
          instruction:
            '在当前项目根目录创建 delegate.js，内容是一行 console.log("delegated-ok")；' +
            '然后运行 node delegate.js 确认输出 delegated-ok。只做这一件事。',
          cliId: 'qoder',
          permissionPreset: 'danger-full-access'
        })})`,
        8 * 60 * 1000
      );
      evidence.delegation = delegation;
      note('delegation-completed', delegation?.status === 'completed',
        `${delegation?.status ?? '无返回'} · ${delegation?.summary ?? ''}`);
      note('delegation-verified', delegation?.verified === true, delegation?.summary ?? '没有验收结论');
      note('delegation-changed-file', (delegation?.changedPaths ?? []).includes('delegate.js'),
        (delegation?.changedPaths ?? []).join('、') || '没有改动');
      const afterEvents = (await ev(`window.agentAPI.getTaskEvents(${JSON.stringify(taskId)})`)) ?? [];
      const childStarts = afterEvents.filter(item => item.type === 'cli.process.start' && item.at >= beforeDelegation);
      note('delegation-events-on-parent', childStarts.length >= 1,
        `${String(childStarts.length)} 个子任务进程事件挂到父任务`);
      const afterTask = await ev(`window.agentAPI.getTask(${JSON.stringify(taskId)})`);
      note('mode-locked-native', afterTask?.nativeExecutionMode === 'native',
        String(afterTask?.nativeExecutionMode ?? '未记录'));
      note('checkpoint-bound', Boolean(afterTask?.nativeCheckpoint?.fingerprint),
        JSON.stringify(afterTask?.nativeCheckpoint ?? null).slice(0, 200));
      const delegateFile = path.join(repo, 'delegate.js');
      note('delegation-file-exists', fs.existsSync(delegateFile),
        fs.existsSync(delegateFile) ? fs.readFileSync(delegateFile, 'utf8').trim().slice(0, 80) : '没有写出来');
    }

    const noteFile = path.join(repo, EXPECT_FILE);
    const wrote = fs.existsSync(noteFile) && fs.readFileSync(noteFile, 'utf8').includes(EXPECT_CONTENT);
    note('file-changed-by-cli', wrote, wrote ? `${EXPECT_FILE}: ${fs.readFileSync(noteFile, 'utf8').trim().slice(0, 80)}` : `${EXPECT_FILE} 没有写出期望内容`);
    evidence.fileContent = fs.existsSync(noteFile) ? fs.readFileSync(noteFile, 'utf8').trim().slice(0, 2000) : null;
    evidence.workspaceFiles = fs.readdirSync(repo).filter(name => !name.startsWith('.')).sort();
    evidence.taskStatusFinal = (await ev(`window.agentAPI.getTask(${JSON.stringify(taskId)})`))?.status ?? null;

    // 界面级证据不能只看 IPC：对话里必须真的出现这条任务、CLI 成员和工具步骤。
    // 文本读出来存档，截图才有可核对的内容而不是一张欢迎页。
    const uiText = String(await ev('document.body.innerText') ?? '');
    evidence.uiText = uiText.slice(0, 6000);
    const sawTaskText = uiText.includes(EXPECT_FILE);
    const sawCli = /qoder/i.test(uiText);
    note('conversation-in-ui', sawTaskText && sawCli,
      sawTaskText ? (sawCli ? '对话里有任务正文与 Qoder' : '有任务正文，没看到 Qoder') : '对话里没有任务正文');
    evidence.uiHints = {
      tool: /Write|Bash/i.test(uiText),
      exit: /退出码|exit/i.test(uiText),
      changedPaths: uiText.includes(EXPECT_FILE)
    };

    // 截图前先滚到对话顶部：最该被看到的「CLI 源端执行开始 / 调用工具」在最上面，
    // 停在底部只会拍到结论，看的人得信我们而不是信画面。对话外面套了几层可滚动
    // 容器（App 的 .scroll、对话区、报告卡各有各的），只归零「最近的那个」还是会
    // 停在中段，所以从这里往上把所有滚动祖先一起归零，并把每个位置读回来记账。
    const scrolls = await ev(`(() => {
      const out = [];
      let node = document.querySelector('.chat-feed');
      const seen = new Set();
      const zero = el => {
        if (!el || seen.has(el)) return;
        seen.add(el);
        if (el.scrollHeight > el.clientHeight + 1) {
          el.scrollTop = 0;
          out.push([el.className || el.tagName, el.scrollTop]);
        }
      };
      while (node && node !== document.body) { zero(node); node = node.parentElement; }
      for (const el of document.querySelectorAll('.scroll')) zero(el);
      zero(document.scrollingElement);
      return out;
    })()`);
    evidence.scrollTopsAfterReset = scrolls;
    await sleep(600);

    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, 20000);
    const file = path.join(OUT_DIR, 'ui-task.png');
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
    evidence.shots.push(path.relative(ROOT, file));

    // 折叠状态下只能看到结论，看不到进程与工具。B06 要的是「用户能看到」，
    // 所以展开所有 details/详情再留一张，并把展开后的文本一起存证。
    const openedCount = await ev(`(() => {
      let n = 0;
      for (const el of document.querySelectorAll('details')) { if (!el.open) { el.open = true; n += 1; } }
      for (const el of document.querySelectorAll('button')) {
        if ((el.textContent ?? '').trim() === '详情') { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); n += 1; }
      }
      return n;
    })()`);
    await sleep(1500);
    const expandedText = String(await ev('document.body.innerText') ?? '');
    evidence.uiExpandedText = expandedText.slice(0, 12000);
    evidence.expandedSections = openedCount;
    const shot2 = await cdp.send('Page.captureScreenshot', { format: 'png' }, 20000);
    const file2 = path.join(OUT_DIR, 'ui-task-expanded.png');
    fs.writeFileSync(file2, Buffer.from(shot2.data, 'base64'));
    evidence.shots.push(path.relative(ROOT, file2));
    note('steps-visible-after-expand', /Write|退出码|qoder/i.test(expandedText),
      `展开 ${String(openedCount)} 处`);
    // 页头那句「N 次工具调用」必须把 CLI 自己发起的调用算进去，否则同一屏里
    // 一边写 0 次、一边列着「CLI 调用工具：Write」。
    const counter = /(\d+)\s*次工具调用/.exec(expandedText);
    const counted = Number(counter?.[1] ?? 0);
    note('tool-call-count-visible', counted >= 1, `${String(counted)} 次`);

    // 关键画面单独留一张：把「CLI 源端执行开始」滚到视口中间再拍，
    // 免得整份证据里只有结论、没有源端启动与工具调用。
    const cliLine = await ev(`(() => {
      const hit = [...document.querySelectorAll('body *')].find(el =>
        el.children.length === 0
        && (el.textContent ?? '').trim().startsWith('CLI 源端执行开始'));
      if (!hit) return null;
      hit.scrollIntoView({ block: 'center' });
      return hit.textContent.trim().slice(0, 100);
    })()`);
    await sleep(700);
    const shot3 = await cdp.send('Page.captureScreenshot', { format: 'png' }, 20000);
    const file3 = path.join(OUT_DIR, 'ui-task-cli-steps.png');
    fs.writeFileSync(file3, Buffer.from(shot3.data, 'base64'));
    evidence.shots.push(path.relative(ROOT, file3));
    note('cli-steps-captured', Boolean(cliLine), cliLine ?? '没有找到 CLI 源端执行行');

    assert.ok(start, '必须出现 cli.process.start');
    assert.ok(wrote, 'CLI 必须真的写出文件');
    // 前面每条 note 都是断言而不是日志：有一条没过就以非零退出，
    // 不然「未通过」只写在证据文件里，流水线上看起来仍是绿的。
    const failed = Object.entries(evidence.checks).filter(([, value]) => !value.ok).map(([name]) => name);
    if (failed.length > 0) throw new Error(`验收未通过：${failed.join('、')}`);
  } finally {
    if (cdp && backupDefaults) {
      await ev(`window.agentAPI.setExecutionDefaults(${JSON.stringify(backupDefaults)})`).catch(() => undefined);
    }
    if (cdp && taskId) {
      await ev(`window.agentAPI.deleteTask(${JSON.stringify(taskId)})`).catch(() => undefined);
    }
    if (cdp) cdp.close();
    await stopDev();
    // 「没碰真数据」必须可验证，但 sha256 不是好判据：用户自己的实例也在跑，
    // 它一写字节就变，我们无法归因。真正的判据是**真身里有没有本任务的痕迹**——
    // taskId 与探针工作目录都不该出现。sha256 仍记账，只作旁证。
    const realStoreFile = path.join(REAL_USER_DATA, 'agent-store.json');
    const after = sha256(realStoreFile);
    const realStoreText = fs.existsSync(realStoreFile) ? fs.readFileSync(realStoreFile, 'utf8') : '';
    const leakedTask = Boolean(taskId) && realStoreText.includes(String(taskId));
    const leakedWorkspace = Boolean(evidence.workspace) && realStoreText.includes(String(evidence.workspace));
    const others = evidence.otherInstances ?? [];
    note('real-store-isolated', !leakedTask && !leakedWorkspace,
      leakedTask ? '真身里出现了本任务的 taskId'
        : leakedWorkspace ? '真身里出现了探针工作目录'
          : `真身没有本任务痕迹（sha256 ${after === realStoreHashBefore ? '未变' : '变了，见 realStore 字段'}）`);
    evidence.realStore = {
      before: realStoreHashBefore,
      after,
      changed: after !== realStoreHashBefore,
      otherInstances,
      probeTaskFound: leakedTask,
      probeWorkspaceFound: leakedWorkspace
    };
    // sha256 只作旁证：这台机器上主工作区的实例会持续写同一份库，字节变化无法
    // 归因到本次验收（2026-12-04 就因此误报过一次）。真正的判据是上面两条
    // 「真身里没有本任务」——那是任务还在的时候就查的，删掉任务也抹不掉。
    evidence.finishedAt = new Date().toISOString();
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, 'ui-evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`);
    const checks = Object.entries(evidence.checks);
    const lines = [
      '# CLI 源端执行界面级真机证据',
      '',
      `- 时间：${evidence.startedAt} → ${evidence.finishedAt}`,
      `- 提示词：${PROMPT}`,
      `- 任务：${evidence.taskId ?? '未创建'}（终态 ${evidence.taskStatusFinal ?? evidence.taskStatus ?? '未知'}）`,
      `- 工作目录：${evidence.workspace}`,
      `- 产物：${(evidence.workspaceFiles ?? []).join('、') || '无'}`,
      `- 轮次：${String(evidence.rounds ?? 0)} 轮`,
      '',
      '| 检查 | 结果 | 细节 |',
      '| --- | --- | --- |',
      ...checks.map(([name, value]) => `| ${name} | ${value.ok ? '通过' : '未通过'} | ${String(value.detail ?? '').replace(/\|/g, '/')} |`),
      '',
      '每轮评审（needsFix 决定要不要再开一轮）：',
      '',
      ...(evidence.events.filter(item => item.type === 'review.ready').length > 0
        ? evidence.events
            .filter(item => item.type === 'review.ready')
            .map(item => `- ${String(item.verdict ?? '')} · needsFix=${String(item.needsFix)}：${(item.issues ?? []).join(' / ').slice(0, 300)}`)
        : ['- 没有评审事件']),
      '',
      '每轮决策（决定为什么还要再跑一轮）：',
      '',
      ...(evidence.events.filter(item => item.type === 'cycle.decision.created').length > 0
        ? evidence.events
            .filter(item => item.type === 'cycle.decision.created')
            .map(item => `- ${String(item.decisionType)}：${String(item.reason ?? '')}（下一步 ${String(item.nextAction ?? '')}）`)
        : ['- 没有决策事件']),
      '',
      'CLI 进程：',
      '',
      ...(evidence.events.filter(item => item.type === 'cli.process.start').length > 0
        ? evidence.events
            .filter(item => item.type === 'cli.process.start')
            .map(item => `- ${String(item.cliId)}@${String(item.version)} · ${(item.argv ?? []).join(' ').slice(0, 400)}`)
        : ['- 没有进程事件']),
      '',
      '事件序列（节选）：',
      '',
      ...evidence.events.filter(item => String(item.type).startsWith('cli.')).map(item => `- ${item.type}`),
      '',
      '截图（与本文件同目录）：',
      '',
      ...evidence.shots.map(item => `- ${path.basename(item)}`),
      ''
    ];
    fs.writeFileSync(path.join(OUT_DIR, 'ui-SUMMARY.md'), `${lines.join('\n')}\n`);
    console.log(`[ui] 证据：${path.join(OUT_DIR, 'ui-SUMMARY.md')}`);
  }
}

await main();
