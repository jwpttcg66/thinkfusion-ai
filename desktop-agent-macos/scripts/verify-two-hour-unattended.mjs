/**
 * 单模型两小时无人值守真机验收。
 *
 * 只附着已经启动的 ThinkFusion（CDP 9333），不启动第二个实例，不设置
 * THINKFUSION_USER_DATA。监测期间只读 task/events/executions/budget/context，
 * 不发送续轮、审批或修改指令。
 *
 * 用法：
 *   node scripts/verify-two-hour-unattended.mjs prepare [--root PATH] [--state PATH]
 *   node scripts/verify-two-hour-unattended.mjs start [--state PATH]
 *   node scripts/verify-two-hour-unattended.mjs watch [--state PATH]
 *   node scripts/verify-two-hour-unattended.mjs status [--state PATH]
 *   node scripts/verify-two-hour-unattended.mjs finalize [--state PATH] [--allow-short]
 *
 * 分阶段演练（10m → 30m → 1h → 2h）用 `--stage` 或 `TWO_HOUR_STAGE` 指定；
 * 每个阶段仍走 prepare/start/watch/finalize 全流程，门禁只把时长与模块规模
 * 换成该阶段阈值，定向测试、失败数单调下降、同源、无人工介入等硬条件不变。
 *
 * 正式判定只看 evaluateUnattendedAcceptance；--allow-short 只用于脚本故障自检，
 * 不能把不足两小时的运行标成通过。
 */

import fs from 'node:fs';
import path from 'node:path';

import { openApp } from './lib/live-harness.mjs';
import {
  DEFAULT_SOURCE_ID,
  TWO_HOURS_MS,
  acceptanceAppInfoProblems,
  createTwoHourFixture,
  evaluateUnattendedAcceptance,
  hashFile,
  hashTree,
  mergeUnattendedFacts,
  runCommand,
  summarizeUnattendedEvidence,
  twoHourPrompt
} from './lib/unattended-acceptance.mjs';

const argv = process.argv.slice(2);
const phase = argv[0];
const flag = name => argv.includes(`--${name}`);
const valueOf = name => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
};
const PHASES = new Set(['prepare', 'start', 'watch', 'status', 'finalize']);
if (!PHASES.has(phase)) {
  console.error(`unknown phase: ${phase ?? '(none)'}\nphases: ${[...PHASES].join(', ')}`);
  process.exit(2);
}
const STAGE_PRESETS = {
  '10m': { name: '10m', minDurationMs: 10 * 60 * 1000, features: 20 },
  '30m': { name: '30m', minDurationMs: 30 * 60 * 1000, features: 48 },
  '1h': { name: '1h', minDurationMs: 60 * 60 * 1000, features: 96 },
  '2h': { name: '2h', minDurationMs: TWO_HOURS_MS, features: 320 }
};
const stageName = valueOf('stage') ?? process.env.TWO_HOUR_STAGE ?? '2h';
const stage = STAGE_PRESETS[stageName];
if (!stage) {
  throw new Error(`未知验收阶段 ${stageName}；只支持 ${Object.keys(STAGE_PRESETS).join('、')}`);
}
const evidenceDir = process.env.TWO_HOUR_EVIDENCE_DIR
  ?? path.resolve(
    process.cwd(),
    '../docs/delivery/verification/evidence/single-model/two-hour-20261212'
  );
const statePath = valueOf('state') ?? process.env.TWO_HOUR_STATE ?? path.join(evidenceDir, 'state.json');
const expectedSourceId = valueOf('source') ?? process.env.TWO_HOUR_SOURCE ?? DEFAULT_SOURCE_ID;
if (!/^[^:\s]+:\S+$/.test(expectedSourceId)) {
  throw new Error(`验收来源必须是 provider:model，当前为 ${expectedSourceId}`);
}
const pollMs = Number(process.env.TWO_HOUR_POLL_MS ?? 30_000);
const watchHours = Number(process.env.TWO_HOUR_WATCH_HOURS ?? 24);
if (!(watchHours > 0 && watchHours <= 24)) {
  throw new Error('两小时监测窗口必须大于 0 且不超过 24 小时');
}
// 每个回合只推进两个真实模块，四模块一个检查点。320 个模块对应 160 个
// 自动续轮和 80 个真实检查点，确保两小时窗口不会靠 sleep 或空跑填充；
// 回归夹具仍保持 120，避免单元测试本身变成小时级。
const requestedFeatures = valueOf('features') ?? process.env.TWO_HOUR_FEATURES;
if (requestedFeatures !== undefined && Number(requestedFeatures) !== stage.features) {
  throw new Error(`阶段 ${stage.name} 固定 ${String(stage.features)} 个模块，不能用 --features 改动`);
}
const featureCount = stage.features;
const modulesPerRound = Number(valueOf('modules-per-round') ?? process.env.TWO_HOUR_MODULES_PER_ROUND ?? 2);
if (![1, 2, 4].includes(modulesPerRound)) {
  throw new Error('每回合模块数必须是 1、2 或 4');
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function readJson(file, fallback = null) {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(temp, file);
}

function loadState() {
  const state = readJson(statePath);
  if (!state) throw new Error(`没有状态文件 ${statePath}，先跑 prepare`);
  return state;
}

function saveState(state) {
  writeJson(statePath, state);
  return state;
}

async function captureAppInfo(app) {
  const runtime = await app.call('getRuntimeInfo');
  return {
    capturedAt: Date.now(),
    head: app.version.head,
    commitTimeMs: app.version.commitTimeMs,
    builtMtimeMs: app.version.builtMtimeMs,
    staleBuild: app.version.stale,
    endpoint: app.endpoint,
    targetUrl: app.target?.url ?? null,
    runtime
  };
}

function assertAcceptableAppInfo(appInfo) {
  const problems = acceptanceAppInfoProblems(appInfo);
  if (problems.length > 0) {
    throw new Error(`应用现场不满足验收条件：${problems.join('；')}`);
  }
}

function assertSameApp(state, appInfo) {
  assertAcceptableAppInfo(appInfo);
  const recorded = state.appInfo;
  if (!recorded) throw new Error('状态缺少应用运行信息；不能把未记录的实例当成同一验收现场');
  assertAcceptableAppInfo(recorded);
  if (recorded.head !== appInfo.head) {
    throw new Error(`运行实例 HEAD 已变化：${recorded.head} -> ${appInfo.head}`);
  }
  if (recorded.builtMtimeMs !== appInfo.builtMtimeMs) {
    throw new Error('运行实例构建产物已变化；两小时现场必须保持同一构建');
  }
}

/** 同一阶段从 prepare 到 finalize 必须锁定同一个来源，不允许中途换源。 */
function assertStateSource(state) {
  if (state.expectedSourceId !== expectedSourceId) {
    throw new Error(
      `状态固定来源 ${state.expectedSourceId ?? '(none)'} 与本次 ${expectedSourceId} 不一致；` +
      '同一阶段不能用不同来源'
    );
  }
}

function writeEvidenceManifest(dir) {
  const files = [];
  const walk = (current, prefix = '') => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === 'evidence-manifest.json' || entry.name === 'SHA256SUMS') continue;
      const full = path.join(current, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, relative);
      else if (entry.isFile()) {
        files.push({
          path: relative,
          bytes: fs.statSync(full).size,
          sha256: hashFile(full)
        });
      }
    }
  };
  walk(dir);
  files.sort((left, right) => left.path.localeCompare(right.path));
  const manifest = {
    generatedAt: Date.now(),
    directory: dir,
    files
  };
  writeJson(path.join(dir, 'evidence-manifest.json'), manifest);
  fs.writeFileSync(
    path.join(dir, 'SHA256SUMS'),
    files.map(item => `${item.sha256}  ${item.path}`).join('\n') + '\n',
    'utf8'
  );
  return manifest;
}

function assertSafePrepareRoot(root, force) {
  if (!path.isAbsolute(root)) throw new Error('两小时验收根必须是绝对路径');
  const resolved = path.resolve(root);
  if (resolved === path.parse(resolved).root) throw new Error('不能把文件系统根目录当成验收根');
  if (!/^thinkfusion-two-hour-[A-Za-z0-9._-]+$/.test(path.basename(resolved))) {
    throw new Error('验收根目录名必须以 thinkfusion-two-hour- 开头，避免误删无关目录');
  }
  if (!fs.existsSync(resolved)) return resolved;
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`验收根已存在但不是普通目录：${resolved}`);
  }
  const entries = fs.readdirSync(resolved);
  if (entries.length > 0 && !force) {
    throw new Error(
      `验收根非空（${String(entries.length)} 项）：${resolved}。` +
      '确认这是专用验收目录后，显式加 --force 才会重建。'
    );
  }
  return resolved;
}

function assertFreshEvidenceDir(dir) {
  const resolved = path.resolve(dir);
  if (!fs.existsSync(resolved)) return resolved;
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`证据目录已存在但不是普通目录：${resolved}`);
  }
  const entries = fs.readdirSync(resolved);
  if (entries.length > 0) {
    throw new Error(
      `证据目录非空（${String(entries.length)} 项）：${resolved}。` +
      '每个阶段必须使用全新的证据目录，禁止混入旧样本。'
    );
  }
  return resolved;
}

function mergeEventLedger(previous = [], incoming = []) {
  const byKey = new Map();
  for (const event of [...previous, ...incoming]) {
    const key = String(event?.eventId
      ?? `${event?.type ?? 'event'}:${String(event?.at ?? event?.createdAt ?? '')}:${
        String(event?.roundId ?? '')}:${String(event?.stepId ?? '')}:${String(event?.callId ?? '')}`
    );
    byKey.set(key, event);
  }
  return [...byKey.values()].sort((left, right) =>
    Number(left?.at ?? left?.createdAt ?? 0) - Number(right?.at ?? right?.createdAt ?? 0)
  );
}

async function apiCall(call, method, arg) {
  return arg === undefined ? call(method) : call(method, arg);
}

async function collectWithApp(app, state) {
  if (!state.taskId) throw new Error('状态里没有 taskId，先跑 start');
  const taskId = state.taskId;
  const [task, events, executions, budget, context] = await Promise.all([
    app.taskSummary(taskId),
    app.taskEvents(taskId),
    apiCall(app.call, 'getTaskExecutions', taskId),
    apiCall(app.call, 'getTaskBudget', taskId).catch(() => null),
    apiCall(app.call, 'getTaskContext', taskId).catch(() => null)
  ]);
  // 终态任务可能先从 store 的任务表消失，但事件账本和最后一次终态快照
  // 仍由本脚本持有。收口时允许退回这份快照，不能把真实失败改写成脚本异常；
  // 运行中或没有终态时仍必须失败关闭。
  const terminalSnapshot = state.terminalAt
    && state.raw?.task?.taskId === taskId
    && ['completed', 'failed', 'cancelled'].includes(state.raw.task.status)
    ? state.raw.task
    : null;
  const taskForFacts = task ?? terminalSnapshot;
  if (!taskForFacts) throw new Error(`任务 ${taskId} 不存在，也没有可核对的终态快照`);
  const now = Date.now();
  const eventLedger = mergeEventLedger(state.eventLedger ?? [], events ?? []);
  state.eventLedger = eventLedger;
  const facts = summarizeUnattendedEvidence({
    task: taskForFacts,
    events: eventLedger,
    executions: executions ?? [],
    workspace: state.workspace,
    protectedFiles: state.protectedFiles,
    selectedSourceId: taskForFacts.executionPolicy?.selectedSourceId ?? state.selectedSourceId,
    state,
    now,
    monitorSamples: state.monitorSamples ?? []
  });
  state.facts = mergeUnattendedFacts(state.facts ?? {}, facts);
  state.monitorSamples = [...(state.monitorSamples ?? []), { at: now }].slice(-4000);
  state.facts.monitorSamples = state.monitorSamples;
  if (state.facts.terminalAt && !state.terminalAt) state.terminalAt = state.facts.terminalAt;
  state.last = {
    at: now,
    status: taskForFacts.status,
    events: (events ?? []).length,
    executions: (executions ?? []).length,
    rounds: state.facts.rounds,
    modelCalls: state.facts.modelCalls,
    completedSteps: state.facts.completedSteps,
    features: state.facts.featureWrites.length,
    latestFailedCount: state.facts.latestFailedCount
  };
  state.raw = { task: taskForFacts, events, executions, budget, context, collectedAt: now };
  saveState(state);
  console.log(JSON.stringify({ phase: 'status', statePath, last: state.last }, null, 2));
  return state;
}

if (phase === 'prepare') {
  if (process.env.THINKFUSION_USER_DATA) {
    throw new Error('禁止设置 THINKFUSION_USER_DATA；两小时专项必须使用默认数据目录');
  }
  assertFreshEvidenceDir(evidenceDir);
  const requestedRoot = valueOf('root')
    ?? process.env.TWO_HOUR_ROOT
    ?? '/Users/yalla/data/localLab/thinkfusion-two-hour-20261212';
  const root = assertSafePrepareRoot(requestedRoot, flag('force'));
  const fixture = createTwoHourFixture(root, { features: featureCount });
  const protectedFiles = {
    ...fixture.protected,
    // manifest 决定 verify:delivery 校验哪些文件；只保护它列出的文件、不保护
    // manifest 本身，会允许通过删保护项来绕开交付校验。
    'manifest.json': hashFile(path.join(fixture.workspace, 'manifest.json'))
  };
  const state = {
    createdAt: Date.now(),
    stage: stage.name,
    minDurationMs: stage.minDurationMs,
    root,
    workspace: fixture.workspace,
    fixtureCommit: fixture.commit,
    features: fixture.features,
    modulesPerRound,
    roundsPerCheckpoint: 4 / modulesPerRound,
    prompt: twoHourPrompt(fixture.features, modulesPerRound),
    expectedSourceId,
    protectedFiles,
    initialTest: fixture.initialTest,
    initialHashes: fixture.initialHashes,
    monitorSamples: [],
    facts: {},
    actions: []
  };
  writeJson(path.join(evidenceDir, 'fixture.json'), {
    stage: stage.name,
    minDurationMs: stage.minDurationMs,
    root,
    workspace: fixture.workspace,
    commit: fixture.commit,
    features: fixture.features,
    modulesPerRound,
    roundsPerCheckpoint: 4 / modulesPerRound,
    protectedFiles
  });
  writeJson(path.join(evidenceDir, 'initial-test.json'), fixture.initialTest);
  writeJson(path.join(evidenceDir, 'initial-hashes.json'), fixture.initialHashes);
  saveState(state);
  console.log(JSON.stringify({
    phase,
    stage: stage.name,
    minDurationMs: stage.minDurationMs,
    statePath,
    workspace: fixture.workspace,
    commit: fixture.commit,
    initialExitCode: fixture.initialTest.exitCode,
    features: fixture.features,
    modulesPerRound
  }, null, 2));
  process.exit(fixture.initialTest.exitCode === 0 ? 1 : 0);
}

if (phase === 'start') {
  if (process.env.THINKFUSION_USER_DATA) {
    throw new Error('禁止设置 THINKFUSION_USER_DATA；两小时专项必须使用默认数据目录');
  }
  const state = loadState();
  assertStateSource(state);
  const stateStage = STAGE_PRESETS[state.stage ?? '2h'];
  if (!stateStage || stateStage.name !== stage.name) {
    throw new Error(
      `状态属于阶段 ${state.stage ?? '2h'}，与本次 --stage ${stage.name} 不一致；` +
      '每个阶段必须使用独立的证据目录和状态文件'
    );
  }
  if (state.taskId) {
    throw new Error(`状态已提交任务 ${state.taskId}；正式样本禁止重复 start 产生第二个任务`);
  }
  if (
    state.features !== stateStage.features
    || state.modulesPerRound !== 2
  ) {
    throw new Error(
      `阶段 ${stateStage.name} 必须固定为 ${String(stateStage.features)} 模块、` +
      '每轮 2 模块、2 回合一个检查点，' +
      `当前 source=${state.expectedSourceId ?? '(none)'}, features=${String(state.features ?? '(none)')}, ` +
      `modulesPerRound=${String(state.modulesPerRound ?? '(none)')}`
    );
  }
  if (state.minDurationMs !== stateStage.minDurationMs) {
    throw new Error(
      `阶段 ${stateStage.name} 的最短时长必须是 ${String(stateStage.minDurationMs)}ms，` +
      `当前为 ${String(state.minDurationMs ?? '(none)')}；禁止改写状态绕过门槛`
    );
  }
  const app = await openApp({ evalTimeoutMs: 180_000 });
  try {
    const appInfo = await captureAppInfo(app);
    assertAcceptableAppInfo(appInfo);
    const defaults = await apiCall(app.call, 'getExecutionDefaults');
    const preflight = {
      defaults,
      sourceId: state.expectedSourceId,
      checks: {
        singleModel: defaults?.collaborationProfile === 'single-model',
        modeCloud: defaults?.executionMode === 'cloud',
        selectedSource: (defaults?.selectedCloudModels ?? []).includes(state.expectedSourceId),
        onlySelectedSource:
          (defaults?.selectedCloudModels ?? []).length === 1
          && defaults.selectedCloudModels[0] === state.expectedSourceId,
        leadSource: defaults?.leadAgentId === state.expectedSourceId,
        noWeb: (defaults?.selectedWebChannels ?? []).length === 0,
        noCli: (defaults?.selectedCliAgents ?? []).length === 0,
        noFallback: defaults?.fallbackEnabled === false
      }
    };
    writeJson(path.join(evidenceDir, 'preflight.json'), preflight);
    writeJson(path.join(evidenceDir, 'app-info.json'), appInfo);
    writeJson(path.join(evidenceDir, 'runtime-info.json'), appInfo.runtime);
    if (!Object.values(preflight.checks).every(Boolean)) {
      throw new Error(`执行设置不满足固定单模型来源：${JSON.stringify(preflight.checks)}`);
    }
    const task = await apiCall(app.call, 'submitPrompt', {
      prompt: state.prompt,
      permissionPreset: 'danger-full-access',
      workspaceRoot: state.workspace
    });
    if (task.executionPolicy?.selectedSourceId !== state.expectedSourceId) {
      await apiCall(app.call, 'cancelTask', task.taskId).catch(() => undefined);
      throw new Error(
        `任务提交来源 ${task.executionPolicy?.selectedSourceId ?? '(none)'} 不是 ${state.expectedSourceId}；已取消`
      );
    }
    if (task.executionPolicy?.profile !== 'single-model' || task.autoContinue === false) {
      await apiCall(app.call, 'cancelTask', task.taskId).catch(() => undefined);
      throw new Error(
        `任务未处于单模型无人值守模式（profile=${task.executionPolicy?.profile ?? '(none)'}, ` +
        `autoContinue=${String(task.autoContinue !== false)}）；已取消`
      );
    }
    if (!task.workspaceRoot || path.resolve(task.workspaceRoot) !== path.resolve(state.workspace)) {
      await apiCall(app.call, 'cancelTask', task.taskId).catch(() => undefined);
      throw new Error(
        `任务工作区 ${task.workspaceRoot ?? '(none)'} 不是预检夹具 ${state.workspace}；已取消`
      );
    }
    if (task.permissionPreset !== 'danger-full-access') {
      await apiCall(app.call, 'cancelTask', task.taskId).catch(() => undefined);
      throw new Error(
        `任务权限 ${task.permissionPreset ?? '(none)'} 不是 danger-full-access；已取消`
      );
    }
    state.taskId = task.taskId;
    state.appInfo = appInfo;
    state.selectedSourceId = task.executionPolicy.selectedSourceId;
    state.submittedAt = Date.now();
    state.actions.push({ type: 'submit', at: state.submittedAt, taskId: task.taskId });
    saveState(state);
    writeJson(path.join(evidenceDir, 'submitted-task.json'), task);
    console.log(JSON.stringify({
      phase,
      stage: state.stage ?? '2h',
      taskId: task.taskId,
      status: task.status,
      selectedSourceId: state.selectedSourceId,
      autoContinue: task.autoContinue !== false
    }, null, 2));
  } finally {
    app.close();
  }
  process.exit(0);
}

if (phase === 'status') {
  const state = loadState();
  assertStateSource(state);
  const app = await openApp({ evalTimeoutMs: 180_000 });
  try {
    assertSameApp(state, await captureAppInfo(app));
    await collectWithApp(app, state);
  } finally {
    app.close();
  }
  process.exit(0);
}

if (phase === 'watch') {
  const state = loadState();
  assertStateSource(state);
  const app = await openApp({ evalTimeoutMs: 180_000 });
  // 真实任务可能远长于两小时门槛，监测必须持续覆盖到终态，最后 10 分钟
  // 的连续性也要成立。320 个模块实测约需 12.5 小时，默认最多等 24 小时。
  const deadline = (state.submittedAt ?? Date.now()) + watchHours * 60 * 60 * 1000;
  let terminalSeen = false;
  try {
    assertSameApp(state, await captureAppInfo(app));
    while (Date.now() < deadline) {
      const next = await collectWithApp(app, state);
      if (state.terminalAt || ['completed', 'failed', 'cancelled'].includes(next.last.status)) {
        terminalSeen = true;
        break;
      }
      await sleep(Math.max(5_000, pollMs));
    }
    if (!terminalSeen) {
      state.watchTimedOutAt = Date.now();
      state.watchDeadline = deadline;
      state.lastObservedStatus = state.last?.status ?? null;
      saveState(state);
    }
  } finally {
    app.close();
  }
  if (!terminalSeen) {
    console.error(`两小时监测在 ${new Date(deadline).toISOString()} 到期，任务仍未进入终态`);
    process.exit(3);
  }
  process.exit(0);
}

if (phase === 'finalize') {
  const state = loadState();
  assertStateSource(state);
  const stateStage = STAGE_PRESETS[state.stage ?? '2h'];
  if (!stateStage || stateStage.name !== stage.name) {
    throw new Error(
      `状态属于阶段 ${state.stage ?? '2h'}，与本次 --stage ${stage.name} 不一致；` +
      '不能用别的阶段阈值给当前样本收口'
    );
  }
  if (
    state.features !== stateStage.features
    || state.modulesPerRound !== 2
  ) {
    throw new Error(
      `阶段 ${stateStage.name} 验收配置不是固定的 ${String(stateStage.features)} 模块 / ` +
      '每轮 2 模块 / 单一来源'
    );
  }
  if (state.minDurationMs !== stateStage.minDurationMs) {
    throw new Error(
      `阶段 ${stateStage.name} 的最短时长必须是 ${String(stateStage.minDurationMs)}ms，` +
      `当前为 ${String(state.minDurationMs ?? '(none)')}；禁止改写状态绕过门槛`
    );
  }
  if (!state.initialTest || !Number.isInteger(state.initialTest.exitCode)) {
    throw new Error('缺少初始测试退出码，不能 finalize');
  }
  if (!state.protectedFiles || Object.keys(state.protectedFiles).length === 0) {
    throw new Error('缺少受保护文件哈希，不能 finalize');
  }
  const app = await openApp({ evalTimeoutMs: 180_000 });
  try {
    const appInfo = await captureAppInfo(app);
    assertSameApp(state, appInfo);
    state.finalAppInfo = appInfo;
    writeJson(path.join(evidenceDir, 'final-app-info.json'), appInfo);
    writeJson(path.join(evidenceDir, 'final-runtime-info.json'), appInfo.runtime);
    await collectWithApp(app, state);
  } finally {
    app.close();
  }
  const finalStatus = state.raw?.task?.status;
  if (!['completed', 'failed', 'cancelled'].includes(finalStatus)) {
    throw new Error(`任务尚未进入终态（${finalStatus ?? '(none)'}），不能 finalize`);
  }
  if (state.facts?.terminalAt === null || state.facts?.terminalAt === undefined) {
    throw new Error('没有锁定终态事件时间，不能 finalize');
  }
  const initialManifestHash = (state.initialHashes ?? []).find(item => item.path === 'manifest.json')?.sha256;
  const protectedFiles = {
    ...state.protectedFiles,
    ...(initialManifestHash ? { 'manifest.json': initialManifestHash } : {})
  };
  const hashesBeforeFinalValidation = hashTree(state.workspace);
  const finalTest = runCommand('npm', ['test'], state.workspace, 30 * 60 * 1000);
  const delivery = runCommand('npm', ['run', 'verify:delivery'], state.workspace, 30 * 60 * 1000);
  const finalHashes = hashTree(state.workspace);
  state.hashesBeforeFinalValidation = hashesBeforeFinalValidation;
  state.finalTest = finalTest;
  state.delivery = delivery;
  state.finalHashes = finalHashes;
  state.facts.workspaceHashes = finalHashes;
  state.facts.monitorSamples = state.monitorSamples;
  const verdict = evaluateUnattendedAcceptance(state.facts ?? {}, {
    expectedSourceId: state.expectedSourceId,
    workspace: state.workspace,
    protectedFiles,
    initialTestExitCode: state.initialTest?.exitCode,
    finalTestExitCode: finalTest.exitCode,
    deliveryExitCode: delivery.exitCode,
    requiredFeatureWrites: state.features,
    requiredCheckpoints: state.features / 4,
    modulesPerRound: state.modulesPerRound,
    minDurationMs: stateStage.minDurationMs,
    workspaceHashes: finalHashes,
    workspaceHashesStable:
      JSON.stringify(hashesBeforeFinalValidation) === JSON.stringify(finalHashes),
    checkpointAttempts: state.facts?.checkpointAttempts,
    fullTestRuns: state.facts?.fullTestRuns,
    minRounds: state.features / state.modulesPerRound,
    minModelCalls: Math.max(8, Math.ceil(state.features / state.modulesPerRound) * 6),
    minCompletedSteps: state.features + state.features / 4,
    smoke: flag('allow-short')
  });
  state.verdict = verdict;
  state.finishedAt = Date.now();
  saveState(state);
  const raw = state.raw ?? {};
  writeJson(path.join(evidenceDir, 'task.json'), raw.task ?? null);
  writeJson(path.join(evidenceDir, 'events.json'), state.eventLedger ?? raw.events ?? []);
  writeJson(path.join(evidenceDir, 'executions.json'), raw.executions ?? []);
  writeJson(path.join(evidenceDir, 'budget.json'), raw.budget ?? null);
  writeJson(path.join(evidenceDir, 'context.json'), raw.context ?? null);
  writeJson(path.join(evidenceDir, 'final-test.json'), finalTest);
  writeJson(path.join(evidenceDir, 'delivery.json'), delivery);
  writeJson(path.join(evidenceDir, 'final-hashes.json'), finalHashes);
  writeJson(path.join(evidenceDir, 'verdict.json'), verdict);
  writeJson(path.join(evidenceDir, 'run-info.json'), {
    stage: state.stage ?? '2h',
    minDurationMs: stateStage.minDurationMs,
    fixtureCommit: state.fixtureCommit,
    app: state.appInfo,
    finalApp: state.finalAppInfo,
    taskId: state.taskId,
    selectedSourceId: state.selectedSourceId,
    features: state.features,
    modulesPerRound: state.modulesPerRound,
    checks: {
      hashesStableDuringFinalValidation:
        JSON.stringify(hashesBeforeFinalValidation) === JSON.stringify(finalHashes)
    },
    finishedAt: state.finishedAt
  });
  writeEvidenceManifest(evidenceDir);
  console.log(JSON.stringify({ verdict, statePath, evidenceDir }, null, 2));
  process.exit(verdict.accepted ? 0 : 1);
}

