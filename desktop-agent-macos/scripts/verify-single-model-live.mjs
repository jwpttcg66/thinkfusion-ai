/**
 * SM-01 真机：单模型配置、派发隔离与低风险小改闭环。
 *
 * 前提：ThinkFusion 已用 `npm run dev:local` 启动，CDP 9333 可用；
 * 用户当前选中的 `cli:qoder` 可用。本探针不换源，源不可用就直接失败。
 *
 * 只使用默认数据目录；探针结束时删除自己创建的 task、会话与夹具，
 * 并把执行前的研究默认值恢复。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openApp, createProbe } from './lib/live-harness.mjs';

const CLI_ID = 'cli:qoder';
const OUT_DIR = process.env.SINGLE_MODEL_DIR
  ?? path.resolve(process.cwd(), '../docs/delivery/verification/evidence/single-model/sm-01-20261202');
const TIMEOUT_MS = Number(process.env.SINGLE_MODEL_TIMEOUT_MS ?? 480_000);
const FORBIDDEN_PURPOSES = new Set([
  'planning_selection',
  'planning_consultation',
  'plan_review_lead',
  'debate_analysis',
  'debate_challenge',
  'debate_response',
  'execution_review'
]);

const probe = createProbe({
  name: 'single-model-sm01-live',
  outDir: OUT_DIR,
  meta: {
    mode: '默认数据目录 / 附着已运行 dev:local / CDP 9333 / 固定 Qoder CLI',
    source: CLI_ID
  }
});

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function writeFixture(root) {
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }, null, 2)
  );
  const testSource = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { readFileSync } from 'node:fs';",
    '',
    "test('value file is ready', () => {",
    "  const value = readFileSync(new URL('./value.txt', import.meta.url), 'utf8').trim();",
    "  assert.equal(value, 'READY');",
    '});',
    ''
  ].join('\n');
  fs.writeFileSync(path.join(root, 'value.test.js'), testSource);
  return testSource;
}

async function waitForTask(call, taskId) {
  const deadline = Date.now() + TIMEOUT_MS;
  let rechecked = false;
  let task = null;
  let lastEventPoll = 0;
  let consecutiveTimeouts = 0;
  let sawApproval = false;
  while (Date.now() < deadline) {
    try {
      task = await call('getTask', taskId);
      consecutiveTimeouts = 0;
    } catch (error) {
      if (!/CDP timeout/.test(String(error))) throw error;
      consecutiveTimeouts += 1;
      if (consecutiveTimeouts > 5) throw error;
      await sleep(3000);
      continue;
    }
    if (!task) throw new Error(`任务 ${taskId} 不存在`);

    if (task.status === 'awaiting_approval') sawApproval = true;

    if (Date.now() - lastEventPoll >= 4000) {
      lastEventPoll = Date.now();
      try {
        const events = await call('getTaskEvents', taskId);
        if (events.some(event => event.type === 'step.approval')) sawApproval = true;
      } catch { /* 下一轮按最新事件重试 */ }
    }

    if (
      (task.status === 'report_pending' || task.status === 'awaiting_next_round')
      && !rechecked
    ) {
      rechecked = true;
      try {
        await call('recheckVerification', taskId);
      } catch { /* 下一轮按任务状态重试 */ }
    }

    if (['completed', 'failed', 'cancelled', 'blocked'].includes(task.status)) return { task, sawApproval };
    if (task.status === 'awaiting_clarification' || task.status === 'paused') return { task, sawApproval };
    await sleep(1500);
  }
  return { task, sawApproval };
}

let app = null;
let originalDefaults = null;
let root = '';
let taskId = '';
let currentDefaults = null;
let capturedEvents = [];
let finalTask = null;

try {
  app = await openApp({ evalTimeoutMs: 120_000 });
  const { call, cdp } = app;

  const cliAgents = await call('getCliAgents');
  const qoder = cliAgents.find(item => item.id === 'qoder' && item.available);
  probe.check('Qoder CLI 可用（不可用则直接失败，不换源）', Boolean(qoder), qoder ?? null);
  if (!qoder) throw new Error('Qoder CLI 不可用；按规则不换成本地或其他源');

  originalDefaults = await call('getExecutionDefaults');
  currentDefaults = await call('setExecutionDefaults', {
    ...originalDefaults,
    executionMode: 'cloud',
    selectedCloudModels: [],
    selectedCliAgents: [CLI_ID],
    selectedWebChannels: [],
    leadAgentId: CLI_ID,
    collaborationProfile: 'single-model',
    debateMode: 'on'
  });
  const rereadDefaults = await call('getExecutionDefaults');
  probe.check('设置落盘后重读仍是单模型', rereadDefaults.collaborationProfile === 'single-model', rereadDefaults.collaborationProfile);
  probe.check('设置钉住 Qoder CLI', rereadDefaults.leadAgentId === CLI_ID, rereadDefaults.leadAgentId);

  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-sm01-'));
  probe.trackFixture(root);
  const originalTest = writeFixture(root);
  let initialTestExit = 0;
  try {
    execFileSync('npm', ['test'], { cwd: root, stdio: 'pipe' });
  } catch (error) {
    initialTestExit = error?.status ?? 1;
  }
  probe.check('夹具初始测试真实失败', initialTestExit !== 0, initialTestExit);
  const prompt = [
    '当前 value.test.js 失败，因为它要读取的 value.txt 还不存在。',
    '请新建 value.txt，内容必须是 READY，然后运行 npm test 使测试通过。',
    '只新建 value.txt，不要修改测试文件或 package.json。',
    '计划步骤只使用协议字段；验证只允许 test.run 执行 npm test，不要运行 node --check 或 node -e。',
    '不要添加 optional、fallback、successCriteria、passCriteria、intent 等协议外字段。'
  ].join('');
  const submitted = await call('submitPrompt', {
    prompt,
    permissionPreset: 'danger-full-access',
    workspaceRoot: root
  });
  taskId = submitted?.taskId ?? '';
  probe.trackTask(taskId);
  probe.check('提交返回任务 id', Boolean(taskId), taskId);
  probe.check('任务创建时保存单模型策略',
    submitted?.executionPolicy?.profile === 'single-model'
      && submitted.executionPolicy.selectedSourceId === CLI_ID,
    submitted?.executionPolicy ?? null);

  const { task, sawApproval } = await waitForTask(call, taskId);
  const events = await call('getTaskEvents', taskId);
  capturedEvents = events;
  finalTask = await call('getTask', taskId);

  probe.check('任务进入真实终态', task?.status === 'completed', task?.status ?? null);
  probe.check('完全权限下没有计划/步骤审批', sawApproval === false, sawApproval);
  probe.check('重读任务仍保留单模型策略',
    finalTask?.executionPolicy?.profile === 'single-model'
      && finalTask.executionPolicy.selectedSourceId === CLI_ID,
    finalTask?.executionPolicy ?? null);

  const started = events.filter(event => event.type === 'task.model.call.started');
  const forbidden = started.filter(event => FORBIDDEN_PURPOSES.has(event.purpose));
  probe.check('没有协作/辩论/方案评审/执行后模型审核调用',
    forbidden.length === 0,
    forbidden.map(event => ({ purpose: event.purpose, participantId: event.participantId })));
  probe.check('实际模型调用都来自 Qoder CLI',
    started.length > 0 && started.every(event => event.sourceType === 'cli' && event.participantId === CLI_ID),
    started.map(event => ({ purpose: event.purpose, sourceType: event.sourceType, participantId: event.participantId })));

  const planDebate = [...events].reverse().find(event => event.type === 'plan.debated');
  probe.check('方案评审明确跳过',
    planDebate?.debate?.status === 'skipped'
      && /单模型/.test(planDebate.debate.skippedReason ?? ''),
    planDebate?.debate ?? null);

  const review = [...events].reverse().find(event => event.type === 'review.ready');
  probe.check('执行后审核由规则完成，模型未调用',
    review?.backend === 'rules'
      && review?.modelReview?.model === false
      && /单模型/.test(review?.modelReview?.reason ?? ''),
    review ? { backend: review.backend, modelReview: review.modelReview, modelReviewRequired: review.modelReviewRequired } : null);
  probe.check('低风险任务没有被误报为必需审核缺口',
    review?.modelReviewRequired !== true,
    review?.modelReviewRequired ?? null);

  const report = [...events].reverse().find(event => event.type === 'report.ready')?.report;
  probe.check('执行报告记录了真实测试通过',
    report?.verification?.checks?.tests?.status === 'passed',
    report?.verification?.checks?.tests ?? null);
  probe.check('执行报告包含真实文件改动',
    (report?.verification?.changedPaths ?? []).includes(path.join(root, 'value.txt'))
      || (report?.verification?.changedPaths ?? []).includes('value.txt'),
    report?.verification?.changedPaths ?? null);

  const fixed = fs.readFileSync(path.join(root, 'value.txt'), 'utf8');
  probe.check('磁盘上的 value.txt 已修复', fixed.trim() === 'READY', fixed);
  probe.check('测试文件未被改写',
    fs.readFileSync(path.join(root, 'value.test.js'), 'utf8') === originalTest,
    null);
  let testExit = null;
  try {
    execFileSync('npm', ['test'], { cwd: root, stdio: 'pipe' });
    testExit = 0;
  } catch (error) {
    testExit = error?.status ?? 1;
  }
  probe.check('探针复跑 npm test 通过', testExit === 0, testExit);

  const completedSteps = new Set(
    events.filter(event => event.type === 'step.completed').map(event => event.stepId)
  );
  const testedSteps = events.filter(event =>
    event.type === 'step.preparing'
      && (event.tool === 'shell.run' || event.tool === 'test.run')
      && /(?:npm\s+test|node\s+--test)/.test(String(event.args?.command ?? ''))
      && completedSteps.has(event.stepId)
  );
  probe.check('模型真实执行过测试命令', testedSteps.length > 0, testedSteps.length);
  const invalidPlans = events.filter(event => event.type === 'plan.invalid');
  const invalidErrors = invalidPlans.map(event => String(event.error ?? ''));
  probe.check('计划判废均已修复，没有同一错误反复阻断',
    task?.status === 'completed'
      && invalidErrors.every((error, index) => invalidErrors.indexOf(error) === index),
    { taskStatus: task?.status ?? null, invalidCount: invalidPlans.length, errors: invalidErrors });
} catch (error) {
  probe.check('探针执行完成', false, error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error));
} finally {
  if (app && originalDefaults) {
    try {
      await app.call('setExecutionDefaults', originalDefaults);
      const restored = await app.call('getExecutionDefaults');
      probe.check('研究默认值已恢复', restored.collaborationProfile === originalDefaults.collaborationProfile, {
        before: originalDefaults.collaborationProfile ?? null,
        after: restored.collaborationProfile ?? null
      });
    } catch (error) {
      probe.check('研究默认值已恢复', false, String(error));
    }
  }
  if (app) {
    await probe.finalize({
      call: app.call,
      extra: {
        taskId,
        defaults: currentDefaults,
        taskStatus: finalTask?.status ?? null,
        taskPolicy: finalTask?.executionPolicy ?? null,
        events: capturedEvents.map(event => {
          if (event.type === 'plan.invalid') return { type: event.type, at: event.at, error: event.error };
          if (event.type === 'plan.ready') return { type: event.type, at: event.at, plan: event.plan };
          if (event.type === 'log') return { type: event.type, at: event.at, level: event.level, message: event.message };
          if (event.type === 'task.model.call.started') {
            return { type: event.type, at: event.at, purpose: event.purpose, sourceType: event.sourceType, participantId: event.participantId };
          }
          if (event.type === 'task.model.call.finished') {
            return { type: event.type, at: event.at, purpose: event.purpose, status: event.status, error: event.error };
          }
          if (event.type === 'plan.debated') return { type: event.type, at: event.at, debate: event.debate };
          if (event.type === 'review.ready') {
            return { type: event.type, at: event.at, backend: event.backend, modelReview: event.modelReview, modelReviewRequired: event.modelReviewRequired };
          }
          if (event.type === 'report.ready') {
            return { type: event.type, at: event.at, verification: event.report?.verification ?? null };
          }
          if (event.type === 'task.updated') return { type: event.type, at: event.at, status: event.task?.status };
          return { type: event.type, at: event.at };
        })
      }
    });
  } else {
    await probe.finalize({ setExitCode: true });
  }
  app?.close();
}
