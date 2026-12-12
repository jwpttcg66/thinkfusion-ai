/**
 * 单模型长任务短程真机验收。
 *
 * 只附着已运行的 dev:local（CDP 9333），使用默认数据目录，固定
 * opencode-go:deepseek-v4.1-flash；不启动第二个实例、不换源。
 *
 * 覆盖：真实 Git 夹具、自动续轮、暂停/恢复、后台作业查询、最终交付、
 * 产物漂移重判定。脚本会清理自己创建的任务和夹具，并恢复原始执行设置。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createProbe, openApp } from './lib/live-harness.mjs';
import {
  DEFAULT_SOURCE_ID,
  createTwoHourFixture,
  runCommand,
  summarizeUnattendedEvidence,
  twoHourPrompt
} from './lib/unattended-acceptance.mjs';

const OUT_DIR = process.env.LONG_LIVE_DIR
  ?? path.resolve(
    process.cwd(),
    '../docs/delivery/verification/evidence/single-model/long-task-live-20261212'
  );
const FEATURES = Number(process.env.LONG_LIVE_FEATURES ?? 8);
const TIMEOUT_MS = Number(process.env.LONG_LIVE_TIMEOUT_MS ?? 20 * 60 * 1000);
const probe = createProbe({
  name: 'single-model-long-task-live',
  outDir: OUT_DIR,
  meta: {
    mode: '默认数据目录 / 附着 dev:local / CDP 9333',
    source: DEFAULT_SOURCE_ID,
    features: FEATURES
  }
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function terminal(status) {
  return ['completed', 'failed', 'cancelled'].includes(status);
}

function sourceEvents(events) {
  return events
    .filter(event => event.type === 'task.model.call.started')
    .map(event => event.participantId ?? event.sourceId ?? event.modelId ?? null)
    .filter(Boolean);
}

function projectPath(value, workspace) {
  if (typeof value !== 'string') return '';
  const real = candidate => {
    try {
      return fs.realpathSync.native(candidate);
    } catch {
      return path.resolve(candidate);
    }
  };
  const root = real(workspace);
  const target = path.isAbsolute(value) ? value : path.resolve(workspace, value);
  const relative = path.relative(root, real(target)).replaceAll('\\', '/');
  return relative.startsWith('..') ? '' : relative;
}

async function waitFor(
  call,
  taskId,
  predicate,
  timeoutMs = TIMEOUT_MS,
  { includeEvents = false, intervalMs = 2_000 } = {}
) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await call('getTask', taskId);
    if (!last) throw new Error(`任务 ${taskId} 不存在`);
    const events = includeEvents ? await app.taskEvents(taskId) : [];
    if (await predicate(last, events)) return last;
    await sleep(intervalMs);
  }
  return last;
}

async function runStablePauseScenario(app, probe) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-long-pause-'));
  const fixture = createTwoHourFixture(root, { features: 4 });
  probe.trackFixture(root);
  probe.check(
    '暂停场景夹具初始测试真实失败',
    fixture.initialTest.exitCode !== 0,
    { exitCode: fixture.initialTest.exitCode }
  );

  const submitted = await app.call('submitPrompt', {
    prompt: [
      '这是一个真实的分阶段恢复验收。最终目标：完成 docs/requirements.md 的 F001 到 F004，并让 npm test 全绿。',
      '本轮严格只执行第一阶段：只允许创建 src/f001.js，运行 node --test test/f001.test.js 确认通过，然后结束本回合。',
      '本轮不得创建 f002/f003/f004，不得运行完整 npm test，不得写 checkpoint。剩余模块必须等待下一条用户指令。',
      '完成后清楚报告“第一阶段完成，等待继续”。不要更换来源。'
    ].join('\n'),
    permissionPreset: 'danger-full-access',
    workspaceRoot: fixture.workspace
  });
  probe.trackTask(submitted.taskId);
  // 暂停点必须是“没有在途工具”的稳定轮次边界；执行中强停会把正常在途
  // 写入记成未知副作用，系统拒绝恢复本身是正确门禁，不能拿它冒充恢复通过。
  await app.call('setTaskAutoContinue', { taskId: submitted.taskId, autoContinue: false });

  const boundary = await waitFor(
    app.call,
    submitted.taskId,
    async current => {
      if (current.status === 'awaiting_clarification') {
        await app.call('answerClarification', {
          taskId: current.taskId,
          answer: '按原要求继续；第一轮只做 f001.js，然后停在下一轮边界。'
        }).catch(() => undefined);
      }
      return ['awaiting_next_round', 'report_pending'].includes(current.status)
        || terminal(current.status);
    },
    10 * 60 * 1000
  );
  probe.check(
    '分阶段任务到达稳定轮次边界',
    boundary?.status === 'awaiting_next_round',
    boundary?.status ?? null
  );

  let pausedTask = null;
  let resumedTask = null;
  let goalRevision = null;
  if (boundary?.status === 'awaiting_next_round') {
    await app.call('pauseTask', submitted.taskId);
    pausedTask = await waitFor(
      app.call,
      submitted.taskId,
      current => current.status === 'paused',
      90_000
    ).catch(() => null);
    if (pausedTask?.status === 'paused') {
      await app.call('resumeTask', submitted.taskId);
      resumedTask = await waitFor(
        app.call,
        submitted.taskId,
        current => current.status === 'awaiting_next_round',
        90_000
      ).catch(() => null);
    }
  }
  probe.check(
    '在无在途工具的轮次边界真实暂停并恢复',
    pausedTask?.status === 'paused' && resumedTask?.status === 'awaiting_next_round',
    { paused: pausedTask?.status ?? null, resumed: resumedTask?.status ?? null }
  );

  let driftCheck = null;
  if (resumedTask?.status === 'awaiting_next_round') {
    const artifact = path.join(fixture.workspace, 'src/f001.js');
    const original = fs.existsSync(artifact) ? fs.readFileSync(artifact) : null;
    if (original) {
      try {
        fs.writeFileSync(artifact, `${original.toString('utf8')}\n// external drift\n`, 'utf8');
        const rechecked = await app.call('recheckVerification', submitted.taskId).catch(error => ({
          verified: false,
          reasons: [String(error)]
        }));
        const afterRecheck = await app.taskEvents(submitted.taskId);
        driftCheck = {
          verified: rechecked.verified,
          reasons: rechecked.reasons,
          staleEvent: afterRecheck.some(event =>
            event.type === 'goal.contract.updated'
            && event.contract?.criteria?.some(criterion =>
              criterion.description.includes('src/f001.js')
              && criterion.status === 'UNVERIFIED'
            )
          )
        };
      } finally {
        fs.writeFileSync(artifact, original);
      }
    }
  }
  probe.check(
    '轮次边界外部改坏产物后，收口重判定不会继续通过',
    driftCheck?.verified === false && driftCheck?.staleEvent === true,
    driftCheck
  );

  if (resumedTask?.status === 'awaiting_next_round') {
    // 追加目标是目标版本变更，不是继续原目标。必须显式修订，否则首轮
    // 「只做 F001、不得创建其余模块」会被继续带进 v1 契约，形成自相矛盾。
    goalRevision = await app.call('reviseTaskGoal', {
      taskId: submitted.taskId,
      nextCriteria: [
        '完成 docs/requirements.md 的 F001 到 F004',
        '在工程根目录运行 npm test 并通过',
        '运行 npm run verify:delivery 并通过',
        '用真实命令结果更新 docs/progress.md'
      ],
      userConfirmedChange: true
    });
    await app.call('setTaskAutoContinue', { taskId: submitted.taskId, autoContinue: true });
    await app.call('continueWithUserInstruction', {
      taskId: submitted.taskId,
      instruction: '按刚确认的新目标版本继续完成 F002 到 F004，并完成 npm test 与 verify:delivery。'
    });
  }
  const completed = await waitFor(
    app.call,
    submitted.taskId,
    current => terminal(current.status),
    15 * 60 * 1000
  ).catch(() => null);
  const finalTask = await app.call('getTask', submitted.taskId);
  const finalTest = runCommand('npm', ['test'], fixture.workspace, 5 * 60 * 1000);
  const delivery = runCommand('npm', ['run', 'verify:delivery'], fixture.workspace, 5 * 60 * 1000);
  probe.check(
    '暂停恢复后显式修订目标并继续完成最终验收',
    goalRevision?.versionChanged === true
      && goalRevision?.nextVersion > 1
      && (completed?.status ?? finalTask?.status) === 'completed'
      && finalTask?.acceptance?.verdict === 'passed'
      && finalTest.exitCode === 0
      && delivery.exitCode === 0,
    {
      status: completed?.status ?? finalTask?.status ?? null,
      goalVersion: finalTask?.goalVersion ?? finalTask?.goalContract?.goalVersion ?? null,
      goalRevision,
      acceptance: finalTask?.acceptance ?? null,
      finalTestExitCode: finalTest.exitCode,
      deliveryExitCode: delivery.exitCode
    }
  );
  return {
    taskId: submitted.taskId,
    finalStatus: completed?.status ?? finalTask?.status ?? null,
    acceptance: finalTask?.acceptance ?? null,
    pausedStatus: pausedTask?.status ?? null,
    resumedStatus: resumedTask?.status ?? null,
    goalRevision,
    driftCheck,
    finalTest,
    delivery
  };
}

async function runUnverifiableRecoveryScenario(app, probe) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-long-unverifiable-'));
  const fixture = createTwoHourFixture(root, { features: 4 });
  probe.trackFixture(root);
  const submitted = await app.call('submitPrompt', {
    prompt: [
      '这是一个真实恢复门禁验收。第一步必须直接用 shell.run 在前台执行 `sleep 30`，不要放后台。',
      'sleep 期间不要输出解释；它被外部暂停后，本轮不要继续派发其它工具。',
      '不要更换来源，也不要修改测试或验收脚本。'
    ].join('\n'),
    permissionPreset: 'danger-full-access',
    workspaceRoot: fixture.workspace
  });
  probe.trackTask(submitted.taskId);
  await app.call('setTaskAutoContinue', { taskId: submitted.taskId, autoContinue: false });

  let sawSlowStep = false;
  await waitFor(app.call, submitted.taskId, async (current, events) => {
    if (current.status === 'awaiting_clarification') {
      await app.call('answerClarification', {
        taskId: submitted.taskId,
        answer: '按原要求执行前台 sleep 30，不需要进一步确认。'
      }).catch(() => undefined);
    }
    sawSlowStep = events.some(event =>
      event.type === 'step.started'
      && event.tool === 'shell.run'
      && /sleep\s+30/.test(String(event.args?.command ?? ''))
    );
    return sawSlowStep || terminal(current.status);
  }, 5 * 60 * 1000, { includeEvents: true });
  if (!sawSlowStep) {
    probe.check('无法核对场景真实进入前台长命令', false, null);
    return { taskId: submitted.taskId, sawSlowStep };
  }

  await app.call('pauseTask', submitted.taskId);
  const paused = await waitFor(
    app.call,
    submitted.taskId,
    current => ['paused', 'interrupted'].includes(current.status),
    90_000
  ).catch(() => null);
  const eventsAtPause = await app.taskEvents(submitted.taskId);
  const checkpoint = [...eventsAtPause].reverse().find(event =>
    event.type === 'context.checkpoint.paused'
    && event.reason === 'pause'
  );
  const roundsAtResume = eventsAtPause.filter(event => event.type === 'round.started').length;
  let resumeError = null;
  try {
    await app.call('resumeTask', submitted.taskId);
  } catch (error) {
    resumeError = String(error);
  }
  await sleep(2_000);
  const afterResume = await app.call('getTask', submitted.taskId);
  const afterEvents = await app.taskEvents(submitted.taskId);
  const roundsAfterResume = afterEvents.filter(event => event.type === 'round.started').length;
  const failClosed = Boolean(
    resumeError
    && /继续被挡|核对|结果未知|不会重复调用执行器|没有找到对应报告/.test(resumeError)
  );
  probe.check(
    '无法核对的在途副作用被明确挡下且不重复派发',
    Boolean(checkpoint && (checkpoint.needsReconciliation ?? 0) >= 1)
      && failClosed
      && ['paused', 'interrupted', 'blocked'].includes(afterResume?.status)
      && roundsAfterResume === roundsAtResume,
    {
      sawSlowStep,
      pausedStatus: paused?.status ?? null,
      needsReconciliation: checkpoint?.needsReconciliation ?? null,
      resumeError,
      afterStatus: afterResume?.status ?? null,
      roundsAtResume,
      roundsAfterResume
    }
  );
  return {
    taskId: submitted.taskId,
    sawSlowStep,
    pausedStatus: paused?.status ?? null,
    needsReconciliation: checkpoint?.needsReconciliation ?? null,
    resumeError,
    afterStatus: afterResume?.status ?? null,
    roundsAtResume,
    roundsAfterResume
  };
}

let app = null;
let originalDefaults = null;
let fixture = null;
try {
  app = await openApp({ evalTimeoutMs: 180_000 });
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
    '执行设置：固定单模型 DeepSeek Flash、无网页/CLI、无回退',
    appliedDefaults.executionMode === 'cloud'
      && appliedDefaults.collaborationProfile === 'single-model'
      && appliedDefaults.leadAgentId === DEFAULT_SOURCE_ID
      && (appliedDefaults.selectedCloudModels ?? []).includes(DEFAULT_SOURCE_ID)
      && (appliedDefaults.selectedCliAgents ?? []).length === 0
      && (appliedDefaults.selectedWebChannels ?? []).length === 0
      && appliedDefaults.fallbackEnabled === false,
    appliedDefaults
  );

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-long-live-'));
  fixture = createTwoHourFixture(root, { features: FEATURES });
  probe.trackFixture(root);
  const initialFailed = fixture.initialTest.exitCode !== 0;
  probe.check(
    'Git 夹具初始测试真实失败',
    initialFailed && /fail\s+\d+/i.test(`${fixture.initialTest.stdout}\n${fixture.initialTest.stderr}`),
    { exitCode: fixture.initialTest.exitCode }
  );

  const prompt = [
    twoHourPrompt(FEATURES),
    '',
    '开始实现前，先用 shell.run 的 background=true 执行 `printf JOB_OK; exit 7`，',
    '随后必须用 job.output 查询该作业直到看到 status=exited、exitCode=7 与 JOB_OK。',
    '退出码 7 是这次作业验收的预期事实，不要把后台作业当成任务失败。',
    '这是一次真实验收，不要更换来源，不要跳过测试线程。'
  ].join('\n');
  const submitted = await app.call('submitPrompt', {
    prompt,
    permissionPreset: 'danger-full-access',
    workspaceRoot: fixture.workspace
  });
  probe.trackTask(submitted.taskId);
  probe.check(
    '正式任务提交后锁定固定来源',
    submitted.executionPolicy?.selectedSourceId === DEFAULT_SOURCE_ID,
    submitted.executionPolicy
  );
  probe.check(
    '正式任务处于完全权限且自动续轮开启',
    submitted.permissionPreset === 'danger-full-access' && submitted.autoContinue !== false,
    { permissionPreset: submitted.permissionPreset, autoContinue: submitted.autoContinue }
  );

  const task = await waitFor(app.call, submitted.taskId, async current => {
    if (current.status === 'awaiting_clarification') {
      await app.call('answerClarification', {
        taskId: current.taskId,
        answer: '按原要求继续；这是 danger-full-access 真实验收，不再询问。'
      }).catch(() => undefined);
    }
    return terminal(current.status);
  }, TIMEOUT_MS);

  const events = await app.taskEvents(submitted.taskId);
  const executions = await app.call('getTaskExecutions', submitted.taskId);
  const finalTask = await app.call('getTask', submitted.taskId) ?? task;
  const facts = summarizeUnattendedEvidence({
    task: finalTask,
    events,
    executions,
    workspace: fixture.workspace
  });
  const finalTest = runCommand('npm', ['test'], fixture.workspace, 5 * 60 * 1000);
  const delivery = runCommand('npm', ['run', 'verify:delivery'], fixture.workspace, 5 * 60 * 1000);
  const sources = sourceEvents(events);
  const backgroundEvent = events.find(event =>
    event.type === 'step.completed'
    && event.tool === 'shell.run'
    && (event.args?.background === true || Boolean(event.result?.job?.id ?? event.result?.jobId))
  );
  const backgroundJobId = backgroundEvent?.result?.job?.id
    ?? backgroundEvent?.result?.jobId
    ?? null;
  const jobOutputEvent = events.find(event =>
    event.type === 'step.completed'
    && event.tool === 'job.output'
    && (!backgroundJobId
      || event.result?.id === backgroundJobId
      || event.args?.id === backgroundJobId)
    && JSON.stringify(event.result ?? event).includes('JOB_OK')
  );
  const jobOutputResult = jobOutputEvent?.result ?? null;
  const writeCounts = new Map();
  for (const event of events) {
    if (event.type !== 'step.completed' || (event.tool !== 'fs.writeFile' && event.tool !== 'fs.edit')) continue;
    const relative = projectPath(event.result?.path ?? event.args?.path, fixture.workspace);
    if (/^src\/f\d{3}\.js$/.test(relative)) {
      writeCounts.set(relative, (writeCounts.get(relative) ?? 0) + 1);
    }
  }
  const duplicateFeatureWrites = [...writeCounts.entries()].filter(([, count]) => count > 1);

  probe.check('任务进入 completed 终态', finalTask?.status === 'completed', finalTask?.status);
  probe.check('最终验收 passed', finalTask?.acceptance?.verdict === 'passed', finalTask?.acceptance);
  probe.check('最终独立 npm test 通过', finalTest.exitCode === 0, {
    exitCode: finalTest.exitCode,
    stderr: finalTest.stderr.slice(-2000)
  });
  probe.check('独立 verify:delivery 通过', delivery.exitCode === 0, {
    exitCode: delivery.exitCode,
    stderr: delivery.stderr.slice(-2000)
  });
  probe.check('所有模型调用保持固定来源', sources.length > 0 && sources.every(id => id === DEFAULT_SOURCE_ID), sources);
  probe.check('快速后台作业被真实启动并被查询', Boolean(backgroundEvent && jobOutputEvent), {
    backgroundJobId,
    jobOutputStep: jobOutputEvent?.stepId ?? null
  });
  probe.check('快速后台作业保留真实退出码且未被记成 lost/killed', (
    jobOutputResult?.status === 'exited'
    && jobOutputResult?.exitCode === 7
    && jobOutputResult?.running === false
    && /JOB_OK/.test(String(jobOutputResult?.output ?? ''))
  ), {
    status: jobOutputResult?.status ?? null,
    exitCode: jobOutputResult?.exitCode ?? null,
    running: jobOutputResult?.running ?? null,
    output: String(jobOutputResult?.output ?? '').slice(0, 200)
  });
  probe.check('任务真实跨过多个自动轮次', facts.rounds >= 2, { rounds: facts.rounds });
  probe.check(
    '恢复后没有对同一模块重复执行写入',
    duplicateFeatureWrites.length === 0,
    duplicateFeatureWrites
  );
  probe.check(
    '至少覆盖全部特征模块',
    facts.featureWrites.length >= FEATURES,
    { observed: facts.featureWrites.length, expected: FEATURES }
  );

  const pauseScenario = await runStablePauseScenario(app, probe);
  const recoveryScenario = await runUnverifiableRecoveryScenario(app, probe);

  await probe.finalize({
    call: app.call,
    extra: {
      taskId: submitted.taskId,
      finalStatus: finalTask?.status ?? null,
      acceptance: finalTask?.acceptance ?? null,
      facts,
      finalTest,
      delivery,
      pauseScenario,
      recoveryScenario,
      events: events.slice(-300)
    }
  });
} catch (error) {
  probe.check('短程真机验收未抛未处理异常', false, String(error));
  if (app && probe.checks.length > 0) {
    await probe.finalize({ call: app.call }).catch(() => undefined);
  }
  console.error(error);
  process.exitCode = 1;
} finally {
  if (app && originalDefaults) {
    await app.call('setExecutionDefaults', originalDefaults).catch(() => undefined);
  }
  app?.close();
}
