/**
 * V4 P1 终验分阶段 CDP 探针（默认数据目录，不启动第二个 Electron）。
 *
 * 用法：
 *   node scripts/verify-v4-p1-final-acceptance.mjs prepare [--state PATH]
 *   node scripts/verify-v4-p1-final-acceptance.mjs start
 *   node scripts/verify-v4-p1-final-acceptance.mjs status
 *   node scripts/verify-v4-p1-final-acceptance.mjs pause
 *   node scripts/verify-v4-p1-final-acceptance.mjs resume
 *   node scripts/verify-v4-p1-final-acceptance.mjs restart --confirmed
 *   node scripts/verify-v4-p1-final-acceptance.mjs extend-budget
 *   node scripts/verify-v4-p1-final-acceptance.mjs revise-goal
 *   node scripts/verify-v4-p1-final-acceptance.mjs finalize [--smoke] [--keep]
 *
 * 不在脚本内伪造重启：restart 只有在外部确实重启过应用并显式 --confirmed 时才记一条动作。
 * finalize 的判定永远由 evaluateP1Acceptance 给出；smoke 强制 p1Accepted=false。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connect, findAppTarget, listTargets } from './lib/cdp.mjs';
import {
  FIXTURE_PROMPT,
  createFixture,
  evaluateP1Acceptance,
  hashWorkspace,
  mergeFacts,
  summarizeEvidence
} from './lib/p1-final-acceptance.mjs';

const argv = process.argv.slice(2);
const phase = argv[0];
const flag = name => argv.includes(`--${name}`);
const valueOf = name => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
};
const PHASES = [
  'prepare', 'start', 'status', 'pause', 'resume', 'restart',
  'extend-budget', 'revise-goal', 'finalize', 'smoke'
];
if (!PHASES.includes(phase)) {
  console.error(`unknown phase: ${phase ?? '(none)'}\nphases: ${PHASES.join(', ')}`);
  process.exit(2);
}

const defaultState = () => path.join(os.tmpdir(), 'thinkfusion-p1-final-state.json');
const statePath = valueOf('state') ?? process.env.P1_FINAL_STATE ?? defaultState();

function loadState() {
  if (!fs.existsSync(statePath)) throw new Error(`没有状态文件 ${statePath}，先跑 prepare`);
  return JSON.parse(fs.readFileSync(statePath, 'utf8'));
}

function saveState(state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
  console.log(JSON.stringify({ phase, statePath, state }, null, 2));
}

async function apiCall(cdp, method, arg) {
  const expression = arg === undefined
    ? `window.agentAPI.${method}()`
    : `window.agentAPI.${method}(${JSON.stringify(arg)})`;
  return cdp.evaluate(expression, 60_000);
}

async function withCdp(fn) {
  const targets = await listTargets();
  const app = findAppTarget(targets)
    ?? targets.find(item => item.type === 'page'
      && (item.title === 'ThinkFusion' || item.url.includes('localhost:5173')));
  if (!app) throw new Error('找不到 ThinkFusion 渲染进程；先启动 npm run dev:local');
  const cdp = await connect(app);
  try { return await fn(cdp); }
  finally { cdp.close(); }
}

function record(state, type, extra = {}) {
  state.actions.push({ type, at: Date.now(), ...extra });
}

async function collect(cdp, state) {
  const taskId = state.taskId;
  if (!taskId) throw new Error('状态里没有 taskId，先跑 start');
  const [task, events, executions, budget, context] = await Promise.all([
    apiCall(cdp, 'getTask', taskId),
    apiCall(cdp, 'getTaskEvents', taskId),
    apiCall(cdp, 'getTaskExecutions', taskId),
    apiCall(cdp, 'getTaskBudget', taskId).catch(() => null),
    apiCall(cdp, 'getTaskContext', taskId).catch(() => null)
  ]);
  const facts = summarizeEvidence({
    events: events ?? [],
    task: task ?? null,
    budget: budget ?? null,
    context,
    executions: executions ?? [],
    state: state,
    now: Date.now()
  });
  state.facts = mergeFacts(state.facts ?? {}, facts);
  state.last = { task, events: (events ?? []).length, executions: (executions ?? []).length };
  return facts;
}

if (phase === 'prepare' || phase === 'smoke') {
  const root = valueOf('root') ?? path.join(os.tmpdir(), 'thinkfusion-p1-final');
  const fixture = createFixture(root);
  const state = {
    createdAt: Date.now(),
    startedAt: Date.now(),
    root,
    workspace: fixture.workspace,
    fixtureCommit: fixture.commit,
    baselineHashes: hashWorkspace(fixture.workspace),
    actions: [],
    facts: {},
    smoke: phase === 'smoke'
  };
  saveState(state);
  process.exit(0);
}

if (phase === 'start') {
  const state = loadState();
  const result = await withCdp(async cdp => {
    const options = await apiCall(cdp, 'getExecutionOptions');
    const cli = (options.debateCandidates ?? []).find(item => item.cli && item.available);
    const task = await apiCall(cdp, 'submitPrompt', {
      prompt: FIXTURE_PROMPT,
      permissionPreset: 'workspace-write',
      workspaceRoot: state.workspace,
      ...(cli ? { debateAgentIds: [cli.id] } : {})
    });
    return task;
  });
  state.taskId = result.taskId;
  state.startedAt = Date.now();
  record(state, 'start', { taskId: result.taskId });
  saveState(state);
  process.exit(0);
}

if (phase === 'status') {
  const state = loadState();
  await withCdp(async cdp => { await collect(cdp, state); });
  saveState(state);
  process.exit(0);
}

if (phase === 'pause' || phase === 'resume') {
  const state = loadState();
  await withCdp(async cdp => {
    await apiCall(cdp, phase === 'pause' ? 'pauseTask' : 'resumeTask', state.taskId);
    await collect(cdp, state);
  });
  record(state, phase, { taskId: state.taskId });
  saveState(state);
  process.exit(0);
}

if (phase === 'restart') {
  const state = loadState();
  if (!flag('confirmed')) {
    throw new Error('restart 不能由 CDP 伪造；外部确实重启应用后加 --confirmed 才记动作');
  }
  record(state, 'restart', { taskId: state.taskId });
  saveState(state);
  process.exit(0);
}

if (phase === 'extend-budget') {
  const state = loadState();
  const rounds = Number(valueOf('rounds') ?? 2);
  await withCdp(async cdp => {
    await apiCall(cdp, 'setTaskBudget', { taskId: state.taskId, maxRounds: rounds });
    await collect(cdp, state);
  });
  record(state, 'extend-budget', { taskId: state.taskId, rounds });
  saveState(state);
  process.exit(0);
}

if (phase === 'revise-goal') {
  const state = loadState();
  const criteria = valueOf('criteria')?.split('|').filter(Boolean)
    ?? ['R1/R2/R3 通过 npm test 与 verify:delivery，保留真实输出与交付文件'];
  await withCdp(async cdp => {
    const result = await apiCall(cdp, 'reviseTaskGoal', {
      taskId: state.taskId,
      nextCriteria: criteria,
      userConfirmedChange: true
    });
    record(state, 'revise-goal', { versionChanged: result.versionChanged, kind: result.kind });
    await collect(cdp, state);
  });
  saveState(state);
  process.exit(0);
}

if (phase === 'finalize') {
  const state = loadState();
  state.endedAt = Date.now();
  const smokeFinal = state.smoke || flag('smoke');
  if (!smokeFinal && state.taskId) {
    await withCdp(async cdp => {
      await collect(cdp, state);
      if (!flag('keep')) {
        await apiCall(cdp, 'deleteTask', state.taskId).catch(() => undefined);
        state.cleanedTask = true;
      }
    });
  }
  if (!flag('keep') && state.workspace) {
    fs.rmSync(state.workspace, { recursive: true, force: true });
    state.cleanedWorkspace = !fs.existsSync(state.workspace);
  }
  const verdict = evaluateP1Acceptance(state.facts ?? {}, { smoke: smokeFinal });
  state.verdict = verdict;
  saveState({ ...state, verdict });
  console.log(JSON.stringify({ verdict, statePath }, null, 2));
  process.exit(verdict.p1Accepted ? 0 : 1);
}
