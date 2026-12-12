/**
 * 真实后台作业重启验收（场景 A / B）。
 *
 * 只使用默认数据目录和本机唯一 Electron 实例。脚本自己启动、退出、再启动
 * 同一个实例，验证后台作业跨应用进程存活，以及应用缺席期间自然结束的作业
 * 只能被如实报告为 lost。模型必须真实发起后台 shell，并通过 job.output /
 * job.kill 观察和收口；不能用独立 Runtime 测试替代。
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { captureScreenshot, createProbe, openApp } from './lib/live-harness.mjs';
import { DEFAULT_SOURCE_ID } from './lib/unattended-acceptance.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OUT_DIR = process.env.REAL_JOB_RESTART_DIR
  ? path.resolve(process.env.REAL_JOB_RESTART_DIR)
  : path.resolve(ROOT, '..', 'docs/delivery/verification/evidence/single-model/real-job-restart-20261213');
const USER_DATA = path.join(os.homedir(), 'Library', 'Application Support', 'thinkfusion-ai');
const STORE = path.join(USER_DATA, 'agent-store.json');
const JOBS = path.join(os.homedir(), 'Library', 'Application Support', 'ThinkFusion', 'jobs');
const PORT = Number(process.env.CDP_PORT ?? 9333);
const ENDPOINT = `http://127.0.0.1:${PORT}/json`;
const LOG_A = path.join(OUT_DIR, 'app-A.log');
const LOG_B = path.join(OUT_DIR, 'app-B.log');
const PROBE_A = 'REAL-JOB-A';
const PROBE_B = 'REAL-JOB-B';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
};
const sha256File = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

function listenersOn(port) {
  try {
    return execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).split('\n').map(value => value.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function processGroupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function stopJobGroup(pgid, label) {
  if (!Number.isInteger(pgid) || pgid <= 0) {
    return { label, pgid: pgid ?? null, alreadyStopped: true, groupGone: true };
  }
  if (!processGroupAlive(pgid)) {
    return { label, pgid, alreadyStopped: true, groupGone: true };
  }
  let termSent = false;
  try {
    process.kill(-pgid, 'SIGTERM');
    termSent = true;
  } catch { /* 已退出 */ }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (!processGroupAlive(pgid)) {
      return { label, pgid, termSent, groupGone: true };
    }
    await sleep(100);
  }
  let killSent = false;
  try {
    process.kill(-pgid, 'SIGKILL');
    killSent = true;
  } catch { /* 已退出 */ }
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (!processGroupAlive(pgid)) break;
    await sleep(100);
  }
  return { label, pgid, termSent, killSent, groupGone: !processGroupAlive(pgid) };
}

function processIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const value = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    return value || null;
  } catch {
    return null;
  }
}

function jobsDirForTask(taskId) {
  const hash = createHash('sha256').update(taskId).digest('hex').slice(0, 24);
  return path.join(JOBS, `task-${hash}`);
}

function jobFile(taskId, jobId, extension) {
  return path.join(jobsDirForTask(taskId), `${jobId}.${extension}`);
}

async function waitFor(read, label, timeoutMs = 120_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await read();
    if (last) return last;
    await sleep(intervalMs);
  }
  throw new Error(`等待超时：${label}${last ? `（最后值：${JSON.stringify(last)}）` : ''}`);
}

async function waitForPortFree(label, timeoutMs = 20_000) {
  await waitFor(
    () => listenersOn(PORT).length === 0 ? 'free' : null,
    `${label} 释放 CDP ${PORT}`,
    timeoutMs,
    300
  );
}

async function waitForEndpoint(timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child?.exitCode !== null && child?.exitCode !== undefined) {
      throw new Error(`Electron 启动进程提前退出（code=${String(child.exitCode)}）`);
    }
    try {
      const response = await fetch(ENDPOINT);
      if (response.ok) return await response.json();
    } catch { /* CDP 还没起来 */ }
    await sleep(300);
  }
  throw new Error(`CDP ${ENDPOINT} 没有在 ${timeoutMs}ms 内启动`);
}

async function waitForApp(timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  let lastTargets = [];
  while (Date.now() < deadline) {
    try {
      lastTargets = await (await fetch(ENDPOINT)).json();
      const hasPage = lastTargets.some(target => target.type === 'page');
      if (hasPage) {
        try {
          return await openApp({ evalTimeoutMs: 180_000 });
        } catch (error) {
          lastError = error;
        }
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(500);
  }
  throw new Error(
    `ThinkFusion 渲染进程在 ${timeoutMs}ms 内未就绪：${lastError ? String(lastError) : 'no error'}；` +
    `targets=${JSON.stringify(lastTargets.map(target => ({ type: target.type, url: target.url, title: target.title })))}`
  );
}

function heartbeatSnapshot(file) {
  if (!fs.existsSync(file)) return { exists: false, lines: 0, lastSeq: 0, lastLine: null, sha256: null };
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n').filter(Boolean);
  const lastLine = lines.at(-1) ?? null;
  const seq = lastLine ? Number(lastLine.trim().split(/\s+/).at(-1)) : 0;
  return {
    exists: true,
    lines: lines.length,
    lastSeq: Number.isFinite(seq) ? seq : 0,
    lastLine,
    sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  };
}

function ensureNoProbeProcess() {
  const listeners = listenersOn(PORT);
  if (listeners.length > 0) throw new Error(`CDP ${PORT} 已被占用：${listeners.join(', ')}`);
}

async function buildAgent() {
  execFileSync('npm', ['run', 'build:agent'], { cwd: ROOT, stdio: 'inherit' });
  execFileSync('npm', ['run', 'ensure:ax:mac'], { cwd: ROOT, stdio: 'inherit' });
}

let child = null;
let app = null;

async function startApp(logFile, label) {
  ensureNoProbeProcess();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const log = fs.openSync(logFile, 'a');
  const env = { ...process.env };
  delete env.THINKFUSION_USER_DATA;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  child = spawn('npx', ['electron-vite', 'dev', '--noSandbox', '--remoteDebuggingPort', String(PORT)], {
    cwd: ROOT,
    env,
    detached: true,
    stdio: ['ignore', log, log]
  });
  child.unref();
  await waitForEndpoint();
  app = await waitForApp();
  const info = {
    label,
    startedAt: new Date().toISOString(),
    pid: child.pid,
    pgid: child.pid,
    head: app.version.head,
    commitTime: new Date(app.version.commitTimeMs).toISOString(),
    builtAt: app.version.builtMtimeMs ? new Date(app.version.builtMtimeMs).toISOString() : null,
    stale: app.version.stale,
    endpoint: ENDPOINT,
    userData: USER_DATA,
    log: logFile
  };
  if (info.stale) throw new Error('启动实例的构建早于当前提交，拒绝验收');
  return info;
}

async function stopApp(label, { signal: requestedSignal = 'SIGTERM' } = {}) {
  if (!child?.pid) return { label, alreadyStopped: true };
  const pgid = child.pid;
  try { app?.close(); } catch { /* 已断开 */ }
  app = null;
  let signal = requestedSignal;
  try {
    process.kill(-pgid, requestedSignal);
  } catch {
    signal = null;
  }
  if (requestedSignal === 'SIGKILL') {
    await waitForPortFree(`${label} SIGKILL 后`, 20_000);
    await waitFor(
      () => processGroupAlive(pgid) ? null : 'gone',
      `${label} SIGKILL 后应用进程组收净`,
      15_000,
      200
    );
    child = null;
    return {
      label,
      signal,
      stoppedAt: new Date().toISOString(),
      portFree: listenersOn(PORT).length === 0,
      groupGone: !processGroupAlive(pgid)
    };
  }
  let portFree = false;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (listenersOn(PORT).length === 0 && !processGroupAlive(pgid)) {
      portFree = true;
      break;
    }
    await sleep(250);
  }
  if (!portFree) {
    signal = 'SIGKILL';
    try { process.kill(-pgid, 'SIGKILL'); } catch { /* 已退出 */ }
    await waitForPortFree(`${label} SIGKILL 后`, 20_000);
  }
  child = null;
  return {
    label,
    signal,
    stoppedAt: new Date().toISOString(),
    portFree: listenersOn(PORT).length === 0,
    groupGone: !processGroupAlive(pgid)
  };
}

function taskTitle(task) {
  return String(task?.title ?? task?.goalContract?.originalRequest ?? '').trim();
}

async function selectTaskInUi(task) {
  const title = taskTitle(task);
  if (!title) return false;
  const find = () => app.evaluate(`(() => {
    const title = ${JSON.stringify(title)};
    const items = [...document.querySelectorAll('.task-item, [data-task-id]')];
    const node = items.find(item =>
      (item.getAttribute('title') ?? '').includes(title)
      || (item.textContent ?? '').includes(title)
    );
    if (!node) return false;
    if (!node.classList.contains('active')) node.click();
    return true;
  })()`);
  const found = await waitFor(async () => (await find()) ? 'found' : null, '侧栏出现探针任务', 20_000);
  if (found) await sleep(500);
  return Boolean(found);
}

async function taskEvents(taskId) {
  return (await app.call('getTaskEvents', taskId)) ?? [];
}

function shellJobEvents(events) {
  return events.filter(event =>
    event.type === 'step.completed'
    && event.tool === 'shell.run'
    && event.result?.job?.id
  );
}

function eventAfter(events, at) {
  return events.filter(event => Number(event.at ?? 0) >= at);
}

function findJobOutput(events, jobId, after = 0) {
  return eventAfter(events, after).find(event =>
    event.type === 'step.completed'
    && event.tool === 'job.output'
    && (event.result?.id === jobId || event.args?.id === jobId)
  ) ?? null;
}

function findJobKill(events, jobId, after = 0) {
  return eventAfter(events, after).find(event =>
    event.type === 'step.completed'
    && event.tool === 'job.kill'
    && (event.result?.id === jobId || event.args?.id === jobId)
  ) ?? null;
}

function findBackgroundShellStarted(events, taskId) {
  return events.find(event =>
    event.type === 'step.started'
    && event.taskId === taskId
    && event.tool === 'shell.run'
    && event.args?.background === true
  ) ?? null;
}

async function waitForJobEvent(taskId, predicate, label, timeoutMs = 180_000) {
  return waitFor(async () => {
    const events = await taskEvents(taskId);
    const found = predicate(events);
    if (found) return { events, found };
    const task = await app.call('getTask', taskId);
    if (task && ['failed', 'cancelled'].includes(task.status)) {
      throw new Error(`${label} 前任务已 ${task.status}：${JSON.stringify(events.slice(-8))}`);
    }
    return null;
  }, label, timeoutMs, 200);
}

async function submitProbe(label, prompt, workspace) {
  let task = null;
  let lastError = null;
  const probeTag = prompt.trim().split(/\s+/)[0];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      task = await app.call('submitPrompt', {
        prompt,
        permissionPreset: 'danger-full-access',
        workspaceRoot: workspace
      });
      break;
    } catch (error) {
      lastError = error;
      // 提交可能已在主进程里建出任务、只是 IPC 回包前源探测超时；
      // 先按唯一标题回收，避免同源重试制造第二个探针。
      const history = await app.call('getTaskHistory').catch(() => []);
      task = (Array.isArray(history) ? history : []).find(item =>
        taskTitle(item).startsWith(probeTag)
      ) ?? null;
      if (task) break;
      const transient = /timeout|timed out|未登录|ECONN|fetch failed|aborted|不可用/i.test(String(error));
      if (!transient || attempt === 3) throw error;
      console.log(`提交${label}遇到同源瞬时错误，第 ${attempt} 次同源重试：${String(error)}`);
      await sleep(8_000 * attempt);
    }
  }
  if (!task) throw lastError ?? new Error(`${label} 探针任务没有创建出来`);
  probe.trackTask(task.taskId);
  await app.call('setTaskAutoContinue', { taskId: task.taskId, autoContinue: false });
  probe.check(`${label} 探针任务已创建`, Boolean(task.taskId), {
    taskId: task.taskId,
    title: task.title,
    status: task.status,
    executionPolicy: task.executionPolicy
  });
  return task;
}

function activeModelCallAfter(events, at) {
  return events.find(event =>
    event.type === 'task.model.call.started'
    && Number(event.at ?? 0) >= at
  ) ?? null;
}

async function stopDuringLiveJob(task, jobEvent, heartbeatFile, probeLabel) {
  const jobId = jobEvent.result.job.id;
  const jobAt = Number(jobEvent.at ?? Date.now());
  const before = heartbeatSnapshot(heartbeatFile);
  let twoBeat;
  try {
    twoBeat = await waitFor(async () => {
      const current = heartbeatSnapshot(heartbeatFile);
      return current.lastSeq >= before.lastSeq + 2 ? current : null;
    }, `${probeLabel} 心跳增长两个周期`, 60_000, 200);
  } catch (error) {
    const logFile = jobFile(task.taskId, jobId, 'log');
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').slice(-2_000) : null;
    throw new Error(
      `${String(error)}；job=${JSON.stringify(jobEvent.result.job)}；` +
      `heartbeat=${JSON.stringify(before)}；jobLog=${JSON.stringify(log)}`
    );
  }
  let events = await taskEvents(task.taskId);
  let taskNow = await app.call('getTask', task.taskId);
  let forcedActiveRound = null;
  if (!['executing', 'verifying', 'planning'].includes(taskNow?.status ?? '')) {
    // 模型可能已经结束本轮，只留下一个仍在跑的后台作业。为了让重启落在
    // “任务仍在执行”的窗口，先由用户侧发一条明确的继续指令，再退出应用；
    // 这条指令只允许观察原作业，不允许新启动或终止作业。
    await pauseThenResumeWithInstruction(
      task.taskId,
      '继续观察原后台作业：只调用 job.output 查询当前状态，不要调用 job.kill，' +
      '不要调用 shell.run，不要启动新作业，也不要修改文件。'
    );
    const active = await waitFor(async () => {
      const current = await app.call('getTask', task.taskId);
      return current && ['executing', 'verifying', 'planning'].includes(current.status)
        ? current
        : null;
    }, `${probeLabel} 重新进入执行态`, 60_000, 200);
    taskNow = active;
    events = await taskEvents(task.taskId);
    forcedActiveRound = {
      status: active.status,
      at: new Date().toISOString()
    };
  }
  if (taskNow && ['executing', 'verifying', 'planning'].includes(taskNow.status)) {
    // 模型正在下一次请求时退出，重启后应由 reconcileInterrupted 收敛到 interrupted。
    const modelCall = activeModelCallAfter(events, jobAt);
    if (!modelCall) {
      events = await taskEvents(task.taskId);
      taskNow = await app.call('getTask', task.taskId);
    }
  }
  probe.check(`${probeLabel} 后台作业已真实启动`, Boolean(jobId), {
    jobId,
    pid: jobEvent.result.job.pid,
    pgid: jobEvent.result.job.pgid,
    processIdentity: jobEvent.result.job.processIdentity,
    command: jobEvent.result.job.command,
    heartbeatBefore: before,
    heartbeatAfter: twoBeat
  });
  const appGroup = child?.pid ?? null;
  probe.check(
    `${probeLabel} 作业进程组与应用进程组不同`,
    Number.isInteger(appGroup) && Number.isInteger(jobEvent.result.job.pgid)
      && appGroup !== jobEvent.result.job.pgid,
    { appGroup, jobPgid: jobEvent.result.job.pgid }
  );
  return {
    jobId,
    job: jobEvent.result.job,
    jobAt,
    before,
    during: twoBeat,
    taskStatusBeforeStop: taskNow?.status ?? null,
    activeModelCall: activeModelCallAfter(events, jobAt),
    forcedActiveRound
  };
}

async function pauseThenResumeWithInstruction(taskId, instruction) {
  const task = await app.call('getTask', taskId);
  if (['paused', 'interrupted', 'budget_exhausted', 'blocked'].includes(task.status)) {
    return app.call('resumeTaskWithInstruction', { taskId, instruction });
  }
  if (['awaiting_next_round', 'report_pending', 'completed'].includes(task.status)) {
    await app.call('pauseTask', taskId);
    await waitFor(async () => {
      const current = await app.call('getTask', taskId);
      return current?.status === 'paused' ? current : null;
    }, '停住的任务进入 paused', 30_000, 200);
    return app.call('resumeTaskWithInstruction', { taskId, instruction });
  }
  throw new Error(`任务当前状态为 ${task.status}，无法用新指令继续`);
}

async function assertNoNewBackgroundJob(taskId, beforeCount, label) {
  const events = await taskEvents(taskId);
  const after = shellJobEvents(events);
  probe.check(
    `${label} 没有创建第二个后台作业`,
    after.length <= beforeCount,
    { beforeCount, afterCount: after.length, jobs: after.map(event => event.result.job.id) }
  );
  return events;
}

const probe = createProbe({
  name: 'real-job-restart-cdp',
  outDir: OUT_DIR,
  meta: {
    mode: '默认数据目录 / 唯一 Electron / 两次启动',
    source: DEFAULT_SOURCE_ID,
    userData: USER_DATA,
    jobs: JOBS
  }
});

let originalDefaults = null;
let appAInfo = null;
let appBInfo = null;
let stopA = null;
let stopB = null;
let finalized = false;
const scenarioA = { taskId: null, job: null, events: [], output: null, kill: null };
const scenarioB = { taskId: null, job: null, events: [], output: null };
const jobCleanup = [];
const jobProcessGroups = [];

async function cleanupStaleProbes() {
  const tasks = await app.call('getTaskHistory');
  const stale = (Array.isArray(tasks) ? tasks : []).filter(task => {
    const title = taskTitle(task);
    return title.includes(PROBE_A) || title.includes(PROBE_B);
  });
  for (const task of stale) {
    await app.call('cancelTask', task.taskId).catch(() => undefined);
    await app.call('deleteTask', task.taskId).catch(() => undefined);
    const dir = jobsDirForTask(task.taskId);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
  if (stale.length > 0) {
    console.log(`清理历史探针任务 ${stale.length} 个：${stale.map(task => task.taskId).join(', ')}`);
  }
}

try {
  if (!fs.existsSync(STORE)) throw new Error(`默认任务库不存在：${STORE}`);
  ensureNoProbeProcess();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(LOG_A, '');
  await buildAgent();
  appAInfo = await startApp(LOG_A, 'A');
  probe.check('应用 A 使用当前 HEAD 构建', appAInfo.stale === false, appAInfo);
  await cleanupStaleProbes();

  originalDefaults = await app.call('getExecutionDefaults');
  const desiredDefaults = {
    ...originalDefaults,
    executionMode: 'cloud',
    collaborationProfile: 'single-model',
    selectedCloudModels: [DEFAULT_SOURCE_ID],
    selectedCliAgents: [],
    selectedWebChannels: [],
    leadAgentId: DEFAULT_SOURCE_ID,
    fallbackEnabled: false,
    privacyMode: 'allow-cloud',
    debateMode: 'off',
    followUpRounds: 0
  };
  const appliedDefaults = await app.call('setExecutionDefaults', desiredDefaults);
  probe.check(
    '执行设置固定为单模型 DeepSeek Flash，无网页/CLI/回退',
    appliedDefaults.executionMode === 'cloud'
      && appliedDefaults.collaborationProfile === 'single-model'
      && appliedDefaults.leadAgentId === DEFAULT_SOURCE_ID
      && (appliedDefaults.selectedCloudModels ?? []).includes(DEFAULT_SOURCE_ID)
      && (appliedDefaults.selectedCliAgents ?? []).length === 0
      && (appliedDefaults.selectedWebChannels ?? []).length === 0
      && appliedDefaults.fallbackEnabled === false,
    appliedDefaults
  );

  // 场景 A：作业跨应用退出继续运行，新实例查询后只终止原进程组。
  const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-real-job-a-'));
  const heartbeatA = path.join(rootA, 'job-heartbeat.log');
  const scriptA = path.join(rootA, 'heartbeat.sh');
  fs.writeFileSync(
    scriptA,
    [
      '#!/bin/sh',
      'i=0',
      'while :; do',
      '  i=$((i+1))',
      '  ts=$(date +%s)',
      `  echo "$ts $i" >> ${shellQuote(heartbeatA)}`,
      '  echo "HEARTBEAT $i"',
      '  sleep 1',
      'done',
      ''
    ].join('\n'),
    { mode: 0o755 }
  );
  fs.writeFileSync(path.join(rootA, 'README.md'), '# real job restart probe A\n');
  probe.trackFixture(rootA);
  const commandA = `sh ${shellQuote(scriptA)}`;
  const taskA = await submitProbe(
    '场景 A',
    [
      `${PROBE_A} 真实后台作业重启验收。`,
      '这是自动化验收，必须严格遵守工具白名单：本轮只允许调用 shell.run 和 job.output。',
      '禁止调用 code.run、env.read、fs.list、fs.stat、test.run、git.*、mcp.call 等任何探索工具；第一条工具调用必须直接是 shell.run，不要先探测环境。',
      '严格只做以下事情：立刻调用 shell.run，background=true，命令必须是下面这一条，cwd 使用工作区根目录。',
      `命令：${commandA}`,
      '拿到后台 job 结果后，不要调用 job.kill，不要启动第二个作业，不要修改文件。',
      '继续调用 job.output 观察这个 job，至少再调用一次；本轮不要结束，等我给出下一条指令。'
    ].join('\n'),
    rootA
  );
  scenarioA.taskId = taskA.taskId;
  jobProcessGroups.push({ label: '场景 A', taskId: taskA.taskId });
  const startedA = await waitForJobEvent(
    taskA.taskId,
    events => shellJobEvents(events)[0] ?? null,
    '场景 A 后台 shell.run 完成启动'
  );
  jobProcessGroups.at(-1).pgid = startedA.found.result.job.pgid;
  scenarioA.events = startedA.events;
  scenarioA.job = await stopDuringLiveJob(taskA, startedA.found, heartbeatA, '场景 A');
  // 场景 A 要让任务停在“模型/工具仍可能在跑”的窗口：优雅退出会给
  // 在途模型调用收尾机会，任务可能先落到 awaiting_next_round。这里强制
  // 结束应用进程组，模拟真实崩溃；后台作业是自己的进程组，不受影响。
  stopA = await stopApp('A', { signal: 'SIGKILL' });
  const downStart = heartbeatSnapshot(heartbeatA);
  await sleep(4_000);
  const downEnd = heartbeatSnapshot(heartbeatA);
  scenarioA.down = { start: downStart, end: downEnd };
  probe.check(
    '应用 A 退出后后台作业继续写心跳',
    downEnd.lastSeq >= downStart.lastSeq + 2,
    { start: downStart, end: downEnd }
  );
  const jobMeta = readJson(jobFile(taskA.taskId, scenarioA.job.jobId, 'json'));
  scenarioA.metaBeforeRestart = jobMeta;
  probe.check(
    '应用 A 退出后作业身份仍在',
    processGroupAlive(jobMeta.pgid)
      && processIdentity(jobMeta.pid) === jobMeta.processIdentity,
    {
      pgid: jobMeta.pgid,
      pid: jobMeta.pid,
      expectedIdentity: jobMeta.processIdentity,
      actualIdentity: processIdentity(jobMeta.pid)
    }
  );

  fs.writeFileSync(LOG_B, '');
  appBInfo = await startApp(LOG_B, 'B');
  probe.check('应用 B 使用当前 HEAD 构建', appBInfo.stale === false, appBInfo);
  const taskAAfterRestart = await waitFor(async () => {
    const value = await app.call('getTask', taskA.taskId);
    return value && value.status === 'interrupted' ? value : null;
  }, '场景 A 重启后任务标 interrupted', 60_000);
  const restartedA = {
    status: taskAAfterRestart.status,
    error: taskAAfterRestart.error ?? null,
    title: taskAAfterRestart.title ?? null
  };
  scenarioA.restart = restartedA;
  probe.check(
    '场景 A 重启后任务状态为 interrupted',
    restartedA.status === 'interrupted',
    restartedA
  );
  await selectTaskInUi(taskAAfterRestart).catch(() => false);
  const shotA = await captureScreenshot(app.cdp, OUT_DIR, 'a-restarted-interrupted.png').catch(() => null);
  if (shotA) scenarioA.screenshotAfterRestart = shotA;
  const resumeAtA = Date.now();
  const aInstruction = [
    '这是后台作业重启恢复验收。原作业 id 是',
    scenarioA.job.jobId,
    '。',
    '工具白名单：只允许 job.output 和 job.kill。',
    '严格只调用 job.output 查询这个 id，确认它仍在运行；然后只调用 job.kill，signal=TERM，终止这个 id。',
    '禁止调用 code.run、env.read、fs.list、fs.stat、test.run、git.* 等探索工具。',
    '不得调用 shell.run，不得重新启动作业，不得把原作业当成新作业。',
    '完成后按实际结果报告；不要执行其它命令。'
  ].join(' ');
  await pauseThenResumeWithInstruction(taskA.taskId, aInstruction);
  const aResume = await waitForJobEvent(
    taskA.taskId,
    events => {
      const output = findJobOutput(events, scenarioA.job.jobId, resumeAtA);
      const kill = findJobKill(events, scenarioA.job.jobId, resumeAtA);
      return output && kill ? { output, kill, events } : null;
    },
    '场景 A 恢复后出现 job.output 与 job.kill',
    180_000
  );
  scenarioA.output = aResume.found.output;
  scenarioA.kill = aResume.found.kill;
  scenarioA.eventsAfterResume = aResume.events;
  const aOutput = scenarioA.output.result ?? {};
  const aKill = scenarioA.kill.result ?? {};
  const heartbeatAtKill = heartbeatSnapshot(heartbeatA);
  await sleep(2_000);
  const heartbeatAfterKill = heartbeatSnapshot(heartbeatA);
  probe.check(
    '场景 A 恢复后 job.output 读取的是原作业且仍在运行',
    aOutput.id === scenarioA.job.jobId
      && aOutput.running === true
      && aOutput.pid === jobMeta.pid
      && aOutput.pgid === jobMeta.pgid
      && Number.isInteger(aOutput.pgid),
    {
      outputJobId: aOutput.id ?? null,
      running: aOutput.running ?? null,
      pid: aOutput.pid ?? null,
      pgid: aOutput.pgid ?? null,
      originalPid: jobMeta.pid,
      originalPgid: jobMeta.pgid
    }
  );
  probe.check(
    '场景 A job.output 含应用退出期间的真实增量输出',
    /HEARTBEAT\s+\d+/.test(String(aOutput.output ?? ''))
      && Number(aOutput.bytes ?? 0) > 0,
    {
      bytes: aOutput.bytes ?? null,
      outputHead: String(aOutput.output ?? '').slice(0, 400)
    }
  );
  probe.check(
    '场景 A job.kill 确认原进程组已停止',
    aKill.id === scenarioA.job.jobId
      && aKill.confirmedStopped === true
      && aKill.stillRunning === false,
    aKill
  );
  probe.check(
    '场景 A 终止后心跳不再增长',
    heartbeatAfterKill.lastSeq <= heartbeatAtKill.lastSeq,
    { atKill: heartbeatAtKill, afterKill: heartbeatAfterKill }
  );
  probe.check(
    '场景 A 终止后原进程组已消失',
    !processGroupAlive(jobMeta.pgid),
    { pgid: jobMeta.pgid, alive: processGroupAlive(jobMeta.pgid) }
  );
  await assertNoNewBackgroundJob(taskA.taskId, 1, '场景 A 恢复');
  const shotAKill = await captureScreenshot(app.cdp, OUT_DIR, 'a-after-kill.png').catch(() => null);
  if (shotAKill) scenarioA.screenshotAfterKill = shotAKill;

  // 场景 B：作业在原应用缺席时自然结束，新实例只能报告 lost，不能伪造退出码。
  const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-real-job-b-'));
  const completeB = path.join(rootB, 'job-complete.log');
  const scriptB = path.join(rootB, 'complete.sh');
  fs.writeFileSync(
    scriptB,
    `#!/bin/sh\nsleep 90\nprintf DONE > ${shellQuote(completeB)}\necho COMPLETE_MARKER\nexit 0\n`,
    { mode: 0o755 }
  );
  fs.writeFileSync(path.join(rootB, 'README.md'), '# real job restart probe B\n');
  probe.trackFixture(rootB);
  const commandB = `sh ${shellQuote(scriptB)}`;
  const taskB = await submitProbe(
    '场景 B',
    [
      `${PROBE_B} 自然结束后台作业重启验收。`,
      '这是自动化验收，必须严格遵守工具白名单：本轮只允许调用 shell.run。',
      '禁止调用 code.run、env.read、fs.list、fs.stat、test.run、git.*、mcp.call 或 job.output；第一条工具调用必须直接是 shell.run，不要先探测环境。',
      '严格只做以下事情：立刻调用 shell.run，background=true，命令必须是下面这一条，cwd 使用工作区根目录。',
      `命令：${commandB}`,
      '拿到后台 job 结果后立即结束本轮，只报告 job id；不要调用 job.output 或 job.kill，不要启动第二个作业，不要修改文件。',
      '这次作业会在应用缺席时自然结束，后续由用户指令再查询。'
    ].join('\n'),
    rootB
  );
  scenarioB.taskId = taskB.taskId;
  jobProcessGroups.push({ label: '场景 B', taskId: taskB.taskId });
  const startedB = await waitForJobEvent(
    taskB.taskId,
    events => shellJobEvents(events)[0] ?? null,
    '场景 B 后台 shell.run 完成启动'
  );
  jobProcessGroups.at(-1).pgid = startedB.found.result.job.pgid;
  scenarioB.events = startedB.events;
  const jobB = startedB.found.result.job;
  scenarioB.job = { jobId: jobB.id, job: jobB };
  const metaB = readJson(jobFile(taskB.taskId, jobB.id, 'json'));
  scenarioB.metaBeforeStop = metaB;
  // 先让模型结束本轮、任务落到等待态，再关闭应用；否则 SIGTERM 可能正好
  // 打在一个没有机会收尾的模型请求上，任务会被记成 failed 而不是可恢复状态。
  const idleB = await waitFor(async () => {
    const current = await app.call('getTask', taskB.taskId);
    if (!current) return null;
    return ['awaiting_next_round', 'report_pending', 'completed', 'failed', 'interrupted'].includes(current.status)
      ? current
      : null;
  }, '场景 B 任务在作业运行期间结束本轮', 60_000, 200);
  scenarioB.beforeStopTask = {
    status: idleB.status,
    error: idleB.error ?? null
  };
  probe.check(
    '场景 B 关闭应用前任务已结束本轮',
    ['awaiting_next_round', 'report_pending'].includes(idleB.status),
    scenarioB.beforeStopTask
  );
  if (!['awaiting_next_round', 'report_pending'].includes(idleB.status)) {
    throw new Error(`场景 B 任务未在作业结束前进入等待态：${JSON.stringify(scenarioB.beforeStopTask)}`);
  }
  const stopBInfo = await stopApp('B-first');
  scenarioB.stop = stopBInfo;
  probe.check(
    '场景 B 应用在作业自然结束前退出',
    !fs.existsSync(completeB) && processGroupAlive(metaB.pgid),
    { completeExists: fs.existsSync(completeB), pgid: metaB.pgid, groupAlive: processGroupAlive(metaB.pgid) }
  );
  await waitFor(
    () => fs.existsSync(completeB) ? 'done' : null,
    '场景 B 作业在应用缺席期间自然结束',
    100_000,
    500
  );
  scenarioB.completeAfterDown = {
    exists: fs.existsSync(completeB),
    text: fs.existsSync(completeB) ? fs.readFileSync(completeB, 'utf8') : null,
    sha256: fs.existsSync(completeB) ? sha256File(completeB) : null,
    groupAlive: processGroupAlive(metaB.pgid)
  };
  probe.check(
    '场景 B 作业在应用缺席期间自然结束并保留完成标记',
    scenarioB.completeAfterDown.exists
      && scenarioB.completeAfterDown.text === 'DONE'
      && scenarioB.completeAfterDown.groupAlive === false,
    scenarioB.completeAfterDown
  );

  appBInfo = await startApp(LOG_B, 'B-second');
  const taskBAfterRestart = await app.call('getTask', taskB.taskId);
  scenarioB.restart = {
    status: taskBAfterRestart?.status ?? null,
    error: taskBAfterRestart?.error ?? null,
    title: taskBAfterRestart?.title ?? null
  };
  probe.check(
    '场景 B 重启后任务没有把自然结束的作业当成成功',
    ['interrupted', 'awaiting_next_round', 'report_pending', 'blocked', 'paused'].includes(
      taskBAfterRestart?.status ?? ''
    ),
    scenarioB.restart
  );
  await selectTaskInUi(taskBAfterRestart).catch(() => false);
  const shotB = await captureScreenshot(app.cdp, OUT_DIR, 'b-restarted.png').catch(() => null);
  if (shotB) scenarioB.screenshotAfterRestart = shotB;
  const resumeAtB = Date.now();
  const bInstruction = [
    '这是后台作业自然结束后的重启查询验收。原作业 id 是',
    jobB.id,
    '。',
    '工具白名单：只允许 job.output。',
    '严格只调用 job.output 查询这个 id，报告实际状态；不要调用 job.kill，不要调用 shell.run，不要重新启动任何作业。',
    '禁止调用 code.run、env.read、fs.list、fs.stat、test.run、git.* 等探索工具。',
    '如果状态是 lost，如实报告 lost，不能推断退出码为 0。'
  ].join(' ');
  await pauseThenResumeWithInstruction(taskB.taskId, bInstruction);
  const bResume = await waitForJobEvent(
    taskB.taskId,
    events => {
      const output = findJobOutput(events, jobB.id, resumeAtB);
      return output ? { output, events } : null;
    },
    '场景 B 恢复后出现 job.output',
    120_000
  );
  scenarioB.output = bResume.found.output;
  scenarioB.eventsAfterResume = bResume.found.events;
  const bOutput = scenarioB.output.result ?? {};
  probe.check(
    '场景 B 新实例查询原 job 显示 lost 且不伪造退出码',
    bOutput.id === jobB.id
      && bOutput.status === 'lost'
      && bOutput.running === false
      && bOutput.exitCode === null
      && bOutput.finishedAt === null,
    bOutput
  );
  probe.check(
    '场景 B 完成标记与作业日志仍完整保留',
    fs.existsSync(completeB)
      && fs.readFileSync(completeB, 'utf8') === 'DONE'
      && fs.existsSync(jobFile(taskB.taskId, jobB.id, 'log')),
    {
      complete: fs.existsSync(completeB),
      jobLog: fs.existsSync(jobFile(taskB.taskId, jobB.id, 'log')),
      completeSha256: fs.existsSync(completeB) ? sha256File(completeB) : null
    }
  );
  await assertNoNewBackgroundJob(taskB.taskId, 1, '场景 B 恢复');
  probe.check(
    '场景 B 没有把 lost 作业当作任务完成',
    !['completed'].includes((await app.call('getTask', taskB.taskId))?.status ?? ''),
    { status: (await app.call('getTask', taskB.taskId))?.status ?? null }
  );

  // 归档作业 JSON/日志与任务事件，随后由 createProbe 删除任务和夹具。
  for (const [name, scenario] of [['A', scenarioA], ['B', scenarioB]]) {
    const dir = jobsDirForTask(scenario.taskId);
    const target = path.join(OUT_DIR, `jobs-${name}`);
    fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(target, { recursive: true });
    if (fs.existsSync(dir)) fs.cpSync(dir, target, { recursive: true });
    const metaFile = jobFile(scenario.taskId, scenario.job.jobId, 'json');
    const logFile = jobFile(scenario.taskId, scenario.job.jobId, 'log');
    scenario.meta = fs.existsSync(metaFile) ? readJson(metaFile) : null;
    scenario.log = fs.existsSync(logFile)
      ? { path: logFile, sha256: sha256File(logFile), bytes: fs.statSync(logFile).size }
      : null;
    writeJson(path.join(OUT_DIR, `events-${name}.json`), scenario.eventsAfterResume ?? scenario.events);
  }
  writeJson(path.join(OUT_DIR, 'scenarios.json'), {
    appA: appAInfo,
    appB: appBInfo,
    stopA,
    scenarioA,
    scenarioB
  });

  await probe.finalize({
    call: app.call,
    extra: {
      appA: appAInfo,
      appB: appBInfo,
      stopA,
      scenarioA,
      scenarioB,
      heartbeatA: heartbeatSnapshot(heartbeatA),
      completeB: fs.existsSync(completeB)
        ? { text: fs.readFileSync(completeB, 'utf8'), sha256: sha256File(completeB) }
        : null
    }
  });
  finalized = true;
} catch (error) {
  probe.check('真实后台作业重启验收未抛未处理异常', false, String(error));
  console.error(error);
  if (app && !finalized) {
    await probe.finalize({ call: app.call }).catch(() => undefined);
    finalized = true;
  }
  process.exitCode = 1;
} finally {
  if (app) {
    if (originalDefaults) {
      await app.call('setExecutionDefaults', originalDefaults).catch(() => undefined);
    }
    try { app.close(); } catch { /* 已断开 */ }
    app = null;
  }
  if (child?.pid) {
    stopB = await stopApp('final').catch(error => ({ error: String(error) }));
  }
  // 探针失败时也可能停在“作业仍在跑”的窗口。先停应用，再只按记录下来的
  // 作业进程组收尾；不能因为删除作业目录就把真实进程留在机器上。
  for (const job of jobProcessGroups) {
    try {
      const stopped = await stopJobGroup(job.pgid, job.label);
      jobCleanup.push({ name: `${job.label} 进程组`, taskId: job.taskId, ...stopped });
    } catch (error) {
      jobCleanup.push({ name: `${job.label} 进程组`, taskId: job.taskId, error: String(error) });
    }
  }
  try {
    const liveFile = path.join(OUT_DIR, 'live.json');
    if (fs.existsSync(liveFile)) {
      const live = readJson(liveFile);
      for (const [name, scenario] of [['A', scenarioA], ['B', scenarioB]]) {
        if (!scenario.taskId) continue;
        const dir = jobsDirForTask(scenario.taskId);
        const existed = fs.existsSync(dir);
        if (existed) fs.rmSync(dir, { recursive: true, force: true });
        jobCleanup.push({ name, dir, existed, removed: !fs.existsSync(dir) });
      }
      live.jobCleanup = jobCleanup;
      live.stopB = stopB;
      live.finalListeners = listenersOn(PORT);
      writeJson(liveFile, live);
    }
  } catch (error) {
    console.error('写清理证据失败', error);
  }
}
