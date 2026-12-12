/**
 * 暂停/继续、恢复保护与检查点续跑（LT-P5-02/05 + V4 P1 M2-2）。
 *
 * - 等待态暂停→继续回到原等待状态，不重开一轮；
 * - 检查点 stale 时继续失败，任务留在 interrupted；
 * - 同一任务同时只允许一个恢复流程；
 * - M2-2：检查点 fresh 且副作用账本无未知缺口 → 直达执行（不建新一轮）；
 *   有未知缺口 / 回退开关关闭 → 仍走重规划，两条路都必须留事件。
 *
 * Run with: npm run test:task-resume
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { AgentStore } from '../out-test/main/store.js';
import { TaskManager } from '../out-test/main/task-manager.js';
import { AgentOrchestrator, hashPlan } from '../out-test/main/orchestrator.js';
import {
  collectCompletedSteps,
  decideContinuation,
  mergeReusedResults
} from '../out-test/main/context/recovery/continuation.js';
import {
  collectJournalSideEffects,
  collectReportedAndInFlightSideEffects,
  reconcileSideEffects,
  sameWorkspacePath
} from '../out-test/main/context/recovery/side-effects.js';
import {
  completedFromJournal,
  normalizeAgentJournalSteps
} from '../out-test/main/context/recovery/agent-journal.js';
import { recoverTaskContext } from '../out-test/main/context/recovery/task-recovery.js';
import { MUTATING_TOOLS } from '../out-test/shared/contracts.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-resume-'));
const workspace = path.join(dir, 'ws');
fs.mkdirSync(workspace, { recursive: true });
const store = new AgentStore(path.join(dir, 'agent-store.json'));
const events = [];
let journalSeq = 0;

function sha(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// 与主进程同口径：转发给界面的事件同时进 Journal。续跑判定读的是
// `store.listEvents()`（步骤结局、版本链），只留内存数组就测不到真路径。
function emit(event) {
  events.push(event);
  if (event.taskId) {
    store.appendEvent({ ...event, eventId: `ev_${String(++journalSeq)}`, runId: event.taskId });
  }
}
const tasks = new TaskManager(store, emit);

function orchestrator(overrides = {}) {
  return new AgentOrchestrator({
    tasks,
    store,
    adapter: () => ({ cancelWait: () => {} }),
    emit: event => events.push(event),
    dbPath: () => path.join(dir, 'journal.json'),
    ...overrides
  });
}

test('任务记录了模型成员但重建失败时，不得退回网页 adapter', () => {
  const task = tasks.create({
    prompt: '恢复源选择',
    permissionPreset: 'workspace-write',
    debateAgentIds: ['cloud:missing']
  });
  const web = { siteLabel: '网页', cancelWait: () => {} };
  const orch = orchestrator({
    adapter: () => web,
    memberAdapter: () => null
  });
  assert.throws(() => orch.adapterFor(task.taskId), /Planner 不可用|无法重建/);
});
test('等待态暂停后继续：回到原状态，不重开一轮', async () => {
  const task = tasks.create({
    prompt: '等待补充的任务',
    permissionPreset: 'workspace-write',
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'awaiting_clarification');
  const roundsBefore = tasks.listRounds(task.taskId).length;

  const orch = orchestrator();
  await orch.pause(task.taskId);
  assert.equal(tasks.get(task.taskId).status, 'paused');
  assert.equal(tasks.get(task.taskId).resumeStatus, 'awaiting_clarification');

  await orch.resume(task.taskId);
  assert.equal(tasks.get(task.taskId).status, 'awaiting_clarification');
  assert.equal(tasks.listRounds(task.taskId).length, roundsBefore);
});

test('检查点 stale：继续失败，任务保持 interrupted', async () => {
  const task = tasks.create({
    prompt: '中断任务',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'interrupted');
  const orch = orchestrator({
    contextRecovery: async () => ({ status: 'stale', reason: '来源归档 hash 不匹配' })
  });

  await assert.rejects(() => orch.resume(task.taskId), /检查点不可用/);
  assert.equal(tasks.get(task.taskId).status, 'interrupted');
  assert.ok(events.some(event =>
    event.type === 'context.event' &&
    event.event === 'context.compaction.stale' &&
    event.taskId === task.taskId
  ));
});

test('旧执行引擎任务只能查看：继续被明确拒绝，不重放旧计划', async () => {
  const task = tasks.create({
    prompt: '旧引擎任务',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'interrupted');
  const orch = orchestrator();
  await assert.rejects(() => orch.resume(task.taskId), /旧执行引擎.*只能查看/);
  assert.equal(tasks.get(task.taskId).status, 'interrupted', '拒绝恢复不能改变任务状态');
});

test('恢复失败不改原权限：只读任务继续被挡后仍是只读，不自动加权', async () => {
  const task = tasks.create({
    prompt: '只读暂停任务',
    permissionPreset: 'read-only',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'interrupted');
  const orch = orchestrator({
    contextRecovery: async () => ({ status: 'stale', reason: '检查点 hash 不匹配' })
  });
  await assert.rejects(() => orch.resume(task.taskId), /检查点不可用/);
  const after = tasks.get(task.taskId);
  assert.equal(after.permissionPreset, 'read-only', '恢复不得自动提升权限');
  assert.equal(after.status, 'interrupted');
});

test('按新方案继续：未知副作用未核对时被挡，不开新一轮也不重放', async () => {
  const task = tasks.create({
    prompt: '中断后按新方案',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'interrupted');
  const roundsBefore = tasks.listRounds(task.taskId).length;
  const orch = orchestrator({
    contextRecovery: async () => ({ status: 'blocked', reason: '在途写入结果未知' })
  });
  await assert.rejects(
    () => orch.resumeWithInstruction(task.taskId, '换个做法重跑'),
    /核对|未知|恢复被挡/
  );
  assert.equal(tasks.get(task.taskId).status, 'interrupted', '被挡时不得改状态');
  assert.equal(tasks.listRounds(task.taskId).length, roundsBefore, '被挡时不得开新轮');
  assert.ok(events.some(event =>
    event.type === 'context.event' &&
    event.event === 'context.compaction.stale' &&
    event.taskId === task.taskId
  ), '被挡原因必须落事件');
});

test('按新方案继续：副作用账本有未知/缺失项时也不重放', async () => {
  const task = tasks.create({
    prompt: '中断后账本未知',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'interrupted');
  const roundsBefore = tasks.listRounds(task.taskId).length;
  const orch = orchestrator({
    contextRecovery: async () => ({
      status: 'recovered',
      ledger: { entries: [], applied: 0, missing: 0, needsReconciliation: 1, checkedAt: Date.now() }
    })
  });
  await assert.rejects(
    () => orch.resumeWithInstruction(task.taskId, '换个做法重跑'),
    /未知|核对/
  );
  assert.equal(tasks.get(task.taskId).status, 'interrupted');
  assert.equal(tasks.listRounds(task.taskId).length, roundsBefore);
});

test('并发恢复保护：同一任务第二次继续被拒绝', async () => {
  const task = tasks.create({
    prompt: '并发恢复',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'interrupted');

  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const orch = orchestrator({
    contextRecovery: async () => {
      await gate;
      return { status: 'stale', reason: '测试用 stale' };
    }
  });

  const first = orch.resume(task.taskId);
  await assert.rejects(() => orch.resume(task.taskId), /正在执行或恢复中/);
  release();
  await assert.rejects(() => first, /检查点不可用/);
  assert.equal(tasks.get(task.taskId).status, 'interrupted');
});

test('生产 resume：可安全重试的派发意图不再被 missing 计数误挡', async () => {
  const task = tasks.create({
    prompt: '派发前崩溃',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'interrupted');
  const questions = [];
  const orch = orchestrator({
    contextRecovery: async () => recoveredRecovery({
      entries: [{
        stepId: 'step-1',
        roundId: 'round-1',
        tool: 'fs.writeFile',
        paths: ['not-created.txt'],
        status: 'missing',
        retrySafe: true,
        intent: true,
        detail: '派发意图已落库，但目标路径不存在；未发现写入，可安全重试'
      }],
      applied: 0,
      missing: 1,
      needsReconciliation: 0,
      checkedAt: Date.now()
    }),
    adapter: () => ({
      siteLabel: 'fake',
      cancelWait: () => {},
      runToolSession: async session => {
        questions.push(session.question);
        return '安全重试';
      }
    })
  });

  await orch.resume(task.taskId);
  for (let i = 0; i < 40 && questions.length === 0; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(questions.length, 1, 'retrySafe 的 missing 必须真的能通过生产 resume 门禁');
});

test('生产 resume：已派发动作只在确认无副作用时自动重试一次', async () => {
  const task = tasks.create({
    prompt: '同一动作安全重试只能一次',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  const prepared = tasks.prepareNativeAction({
    taskId: task.taskId,
    trigger: { kind: 'resume', id: 'safe-retry-active', at: Date.now() },
    inputType: 'user_prompt',
    requestText: task.userPrompt,
    permissionPreset: task.permissionPreset
  });
  assert.ok(tasks.beginNativeActionDispatch(task.taskId, prepared.action.actionId));
  tasks.transition(task.taskId, 'interrupted');

  const ledger = {
    entries: [{
      stepId: 'step-safe',
      roundId: prepared.round.roundId,
      tool: 'fs.writeFile',
      paths: ['never-created.txt'],
      status: 'missing',
      retrySafe: true,
      intent: true,
      detail: '派发意图存在，目标文件未创建，journal 证明工具未开始'
    }],
    applied: 0,
    missing: 1,
    needsReconciliation: 0,
    checkedAt: Date.now()
  };
  const launched = [];
  const orch = orchestrator({
    contextRecovery: async () => recoveredRecovery(ledger),
    adapter: () => ({
      siteLabel: 'fake',
      cancelWait: () => {},
      runToolSession: async () => '不应直接执行；runNativeRound 已被替换'
    })
  });
  orch.runNativeRound = async input => {
    launched.push(input);
    assert.equal(
      tasks.getNativeAction(task.taskId, prepared.action.actionId)?.state,
      'prepared'
    );
    assert.ok(
      tasks.beginNativeActionDispatch(task.taskId, prepared.action.actionId),
      '模拟重新武装后的动作已派发，随后进程再次退出'
    );
  };

  await orch.resume(task.taskId);
  assert.equal(launched.length, 1);
  assert.equal(
    tasks.getNativeAction(task.taskId, prepared.action.actionId)?.safeRecoveryAttempts,
    1
  );
  assert.equal(tasks.get(task.taskId).status, 'planning');

  tasks.transition(task.taskId, 'interrupted');
  await assert.rejects(() => orch.resume(task.taskId), /安全重试|不会再次调用执行器/);
  assert.equal(launched.length, 1, '第二次恢复不能再次重放同一动作');
  assert.equal(
    tasks.get(task.taskId).status,
    'interrupted',
    '重试额度用完后停在原状态等人工核对'
  );
});

test('恢复对账：completed / not_executed / conflict / unknown 是稳定四态', async () => {
  const done = path.join(workspace, 'resolution-done.txt');
  fs.writeFileSync(done, 'done', 'utf8');
  const ledger = await reconcileSideEffects([
    {
      stepId: 'done',
      roundId: 'round-resolution',
      tool: 'fs.writeFile',
      paths: ['resolution-done.txt'],
      status: 'applied',
      detail: '报告记录写入'
    },
    {
      stepId: 'not-run',
      roundId: 'round-resolution',
      tool: 'fs.writeFile',
      paths: ['resolution-never-created.txt'],
      status: 'needs_reconciliation',
      intent: true,
      detail: '派发意图存在但目标文件不存在'
    },
    {
      stepId: 'conflict',
      roundId: 'round-resolution',
      tool: 'fs.writeFile',
      paths: ['resolution-done.txt'],
      status: 'needs_reconciliation',
      intent: true,
      checks: [{
        path: 'resolution-done.txt',
        expectation: 'present',
        sha256: '0'.repeat(64),
        previousSha256: '1'.repeat(64)
      }],
      detail: '记录了写后 hash'
    },
    {
      stepId: 'unknown',
      roundId: 'round-resolution',
      tool: 'computer.click',
      paths: [],
      status: 'needs_reconciliation',
      detail: '没有可核对路径'
    }
  ], { workspaceRoot: workspace });

  const byStep = Object.fromEntries(ledger.entries.map(entry => [entry.stepId, entry]));
  assert.equal(byStep.done.resolution, 'completed');
  assert.equal(byStep['not-run'].resolution, 'not_executed');
  assert.equal(byStep['not-run'].retrySafe, true);
  assert.equal(byStep.conflict.resolution, 'conflict');
  assert.equal(byStep.unknown.resolution, 'unknown');
  assert.deepEqual(ledger.resolutions, {
    completed: 1,
    not_executed: 1,
    conflict: 1,
    unknown: 1
  });
});

test('逐类关闭自动对账：命中工具类别时停在 blocked 等人工核对', async () => {
  const task = tasks.create({
    prompt: '类别关闭自动重试',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  const prepared = tasks.prepareNativeAction({
    taskId: task.taskId,
    trigger: { kind: 'resume', id: 'auto-reconcile-disabled', at: Date.now() },
    inputType: 'user_prompt',
    requestText: task.userPrompt,
    permissionPreset: task.permissionPreset
  });
  assert.ok(tasks.beginNativeActionDispatch(task.taskId, prepared.action.actionId));
  tasks.transition(task.taskId, 'interrupted');

  const ledger = {
    entries: [{
      stepId: 'step-disabled',
      roundId: prepared.round.roundId,
      tool: 'fs.writeFile',
      paths: ['never-created.txt'],
      status: 'missing',
      resolution: 'not_executed',
      retrySafe: true,
      intent: true,
      detail: '派发意图存在，目标文件未创建'
    }],
    applied: 0,
    missing: 1,
    needsReconciliation: 0,
    resolutions: { completed: 0, not_executed: 1, conflict: 0, unknown: 0 },
    checkedAt: Date.now()
  };
  const launched = [];
  const orch = orchestrator({
    contextRecovery: async () => recoveredRecovery(ledger),
    autoReconcileDisabledTools: () => ['fs.writeFile'],
    adapter: () => ({
      siteLabel: 'fake',
      cancelWait: () => {},
      runToolSession: async () => '不应执行'
    })
  });
  orch.runNativeRound = async input => { launched.push(input); };

  await orch.resume(task.taskId);

  assert.equal(launched.length, 0, '关闭自动重试后不得派发执行器');
  assert.equal(tasks.get(task.taskId).status, 'blocked');
  assert.match(tasks.get(task.taskId).error, /fs\.writeFile/);
  assert.match(tasks.get(task.taskId).error, /关闭自动重试/);
  assert.equal(
    tasks.getNativeAction(task.taskId, prepared.action.actionId)?.state,
    'dispatching',
    '动作保持原状，等待人工核对而不是悄悄重武装'
  );
});

function danglingNativeTask(prompt, toolCall, roundId) {
  const task = tasks.create({
    prompt,
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  const prepared = tasks.prepareNativeAction({
    taskId: task.taskId,
    trigger: { kind: 'resume', id: `dangling-${roundId}`, at: Date.now() },
    inputType: 'user_prompt',
    requestText: task.userPrompt,
    permissionPreset: task.permissionPreset
  });
  tasks.patch(task.taskId, {
    nativeHistory: [{
      role: 'user',
      content: task.userPrompt
    }, {
      role: 'assistant',
      content: '先执行工具',
      tool_calls: [{
        id: toolCall.id,
        type: 'function',
        function: {
          name: toolCall.name,
          arguments: JSON.stringify(toolCall.args)
        }
      }]
    }]
  });
  assert.ok(tasks.beginNativeActionDispatch(task.taskId, prepared.action.actionId));
  tasks.transition(task.taskId, 'interrupted');
  return { task: tasks.get(task.taskId), prepared };
}

test('恢复接回 Runtime journal 已完成的结果：补齐模型历史，不重复执行工具', async () => {
  const call = {
    id: 'call-completed',
    name: 'fs_writeFile',
    args: { path: 'recovered.txt', content: 'done' }
  };
  const scenario = danglingNativeTask('接回已完成结果', call, 'completed');
  const launched = [];
  const orch = orchestrator({
    contextRecovery: async () => ({
      status: 'recovered',
      ledger: {
        entries: [],
        applied: 0,
        missing: 0,
        needsReconciliation: 0,
        checkedAt: Date.now()
      },
      journal: {
        steps: [{
          journalId: 'j-completed',
          taskId: scenario.task.taskId,
          stepId: call.id,
          callId: call.id,
          roundId: scenario.prepared.round.roundId,
          tool: 'fs.writeFile',
          args: call.args,
          status: 'COMPLETED',
          result: { path: 'recovered.txt', sha256: 'a'.repeat(64) },
          startedAt: Date.now() - 100,
          finishedAt: Date.now() - 50
        }],
        completed: []
      }
    }),
    adapter: () => ({
      siteLabel: 'fake',
      cancelWait: () => {},
      runToolSession: async () => '不应直接执行'
    })
  });
  orch.runNativeRound = async input => { launched.push(input); };

  await orch.resume(scenario.task.taskId);

  const resumed = tasks.get(scenario.task.taskId);
  assert.equal(resumed.status, 'planning');
  assert.equal(launched.length, 1, '恢复后只继续同一动作的模型回合计');
  const tool = resumed.nativeHistory.at(-1);
  assert.equal(tool.role, 'tool');
  assert.equal(tool.tool_call_id, call.id);
  assert.deepEqual(JSON.parse(tool.content), {
    path: 'recovered.txt',
    sha256: 'a'.repeat(64)
  });
  const action = tasks.getNativeAction(scenario.task.taskId, scenario.prepared.action.actionId);
  assert.equal(action.state, 'prepared');
  assert.equal(action.recoveredFrom.kind, 'runtime_journal');
  assert.equal(action.recoveredFrom.callId, call.id);
});

test('恢复接回 detached 后台作业：保留原 job id 与实际 running/lost 状态', async () => {
  const call = {
    id: 'call-background',
    name: 'shell_run',
    args: { command: 'node heartbeat.js', background: true }
  };
  for (const status of ['running', 'lost']) {
    const scenario = danglingNativeTask(`接回后台作业 ${status}`, call, `job-${status}`);
    const launched = [];
    const orch = orchestrator({
      contextRecovery: async () => ({
        status: 'recovered',
        ledger: {
          entries: [],
          applied: 0,
          missing: 0,
          needsReconciliation: 0,
          checkedAt: Date.now()
        },
        journal: {
          steps: [{
            journalId: `j-${status}`,
            taskId: scenario.task.taskId,
            stepId: call.id,
            callId: call.id,
            roundId: scenario.prepared.round.roundId,
            tool: 'shell.run',
            args: call.args,
            status: 'RUNNING',
            startedAt: Date.now() - 200
          }],
          completed: []
        }
      }),
      backgroundJobForStep: async () => ({
        id: `job-${status}`,
        taskId: scenario.task.taskId,
        rootDir: workspace,
        command: 'node heartbeat.js',
        cwd: workspace,
        pid: 4242,
        pgid: 4242,
        processIdentity: 'identity',
        startedAt: Date.now() - 150,
        logPath: path.join(workspace, 'job.log'),
        status,
        exitCode: null,
        exitSignal: null,
        finishedAt: null,
        sandboxed: false,
        sandboxReason: '测试'
      }),
      adapter: () => ({
        siteLabel: 'fake',
        cancelWait: () => {},
        runToolSession: async () => '不应直接执行'
      })
    });
    orch.runNativeRound = async input => { launched.push(input); };

    await orch.resume(scenario.task.taskId);

    const resumed = tasks.get(scenario.task.taskId);
    assert.equal(launched.length, 1);
    const tool = resumed.nativeHistory.at(-1);
    assert.equal(tool.role, 'tool');
    assert.equal(tool.tool_call_id, call.id);
    const result = JSON.parse(tool.content);
    assert.equal(result.job.id, `job-${status}`);
    assert.equal(result.job.status, status);
    assert.equal(result.recovered.source, 'job-store');
    assert.equal(result.recovered.running, status === 'running');
    assert.equal(result.job.exitCode, null, 'lost 不能被伪造成 exit 0');
    assert.equal(result.job.finishedAt, null, 'lost 不能伪造结束时间');
    const action = tasks.getNativeAction(scenario.task.taskId, scenario.prepared.action.actionId);
    assert.equal(action.state, 'prepared');
    assert.equal(action.recoveredFrom.kind, 'background_job');
    assert.equal(action.recoveredFrom.jobId, `job-${status}`);
  }
});

test('恢复接不回悬空工具调用：拒绝用残缺历史调用模型', async () => {
  const call = {
    id: 'call-orphan',
    name: 'fs_writeFile',
    args: { path: 'orphan.txt', content: 'x' }
  };
  const scenario = danglingNativeTask('无法接回', call, 'orphan');
  const launched = [];
  const orch = orchestrator({
    contextRecovery: async () => ({
      status: 'recovered',
      ledger: {
        entries: [],
        applied: 0,
        missing: 0,
        needsReconciliation: 0,
        checkedAt: Date.now()
      },
      journal: { steps: [], completed: [] }
    }),
    adapter: () => ({
      siteLabel: 'fake',
      cancelWait: () => {},
      runToolSession: async () => '不应执行'
    })
  });
  orch.runNativeRound = async input => { launched.push(input); };

  await assert.rejects(
    () => orch.resume(scenario.task.taskId),
    /无法从 Runtime journal\/后台作业接回|残缺历史/
  );
  assert.equal(launched.length, 0);
  assert.equal(tasks.get(scenario.task.taskId).status, 'interrupted');
});

test('恢复要求重规划：已准备动作不得派发，任务进入 blocked 等待新方案', async () => {
  const task = tasks.create({
    prompt: '恢复要求重规划',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  const prepared = tasks.prepareNativeAction({
    taskId: task.taskId,
    trigger: { kind: 'resume', id: 'needs-replan-prepared', at: Date.now() },
    inputType: 'user_prompt',
    requestText: task.userPrompt,
    permissionPreset: task.permissionPreset
  });
  tasks.transition(task.taskId, 'interrupted');
  const launched = [];
  const orch = orchestrator({
    contextRecovery: async () => ({
      status: 'needs_replan',
      reason: '派发时的授权或来源已经变化',
      ledger: { entries: [], applied: 0, missing: 0, needsReconciliation: 0, checkedAt: Date.now() }
    }),
    adapter: () => ({
      siteLabel: 'fake',
      cancelWait: () => {},
      runToolSession: async () => '不应执行'
    })
  });
  orch.runNativeRound = async input => { launched.push(input); };

  await orch.resume(task.taskId);
  assert.equal(launched.length, 0, 'needs_replan 时不能启动 prepared 动作');
  assert.equal(tasks.get(task.taskId).status, 'blocked');
  assert.match(tasks.get(task.taskId).error ?? '', /重新规划|新的处理方案/);
  assert.equal(
    tasks.getNativeAction(task.taskId, prepared.action.actionId)?.state,
    'prepared',
    '未派发的动作保持原状态，等用户明确给新方案'
  );
});

test('恢复要求刷新工程上下文：已准备动作不得派发', async () => {
  const task = tasks.create({
    prompt: '恢复要求刷新上下文',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  const prepared = tasks.prepareNativeAction({
    taskId: task.taskId,
    trigger: { kind: 'resume', id: 'needs-context-refresh', at: Date.now() },
    inputType: 'user_prompt',
    requestText: task.userPrompt,
    permissionPreset: task.permissionPreset
  });
  tasks.transition(task.taskId, 'interrupted');
  const launched = [];
  const orch = orchestrator({
    contextRecovery: async () => ({
      status: 'needs_context_refresh',
      reason: 'ECO 已过期',
      eco: { ok: false, reason: 'ECO 已过期' },
      ledger: { entries: [], applied: 0, missing: 0, needsReconciliation: 0, checkedAt: Date.now() }
    }),
    adapter: () => ({
      siteLabel: 'fake',
      cancelWait: () => {},
      runToolSession: async () => '不应执行'
    })
  });
  orch.runNativeRound = async input => { launched.push(input); };

  await orch.resume(task.taskId);
  assert.equal(launched.length, 0, 'needs_context_refresh 时不能启动 prepared 动作');
  assert.equal(tasks.get(task.taskId).status, 'blocked');
  assert.match(tasks.get(task.taskId).error ?? '', /上下文|重新采集/);
  assert.equal(
    tasks.getNativeAction(task.taskId, prepared.action.actionId)?.state,
    'prepared'
  );
  assert.ok(events.some(event =>
    event.type === 'context.event'
    && event.event === 'context.refresh.required'
    && event.taskId === task.taskId
  ));
});

test('unknown 动作已有报告：恢复只结算并重建收口，不重派执行器', async () => {
  const task = tasks.create({
    prompt: 'unknown 动作对账',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  const prepared = tasks.prepareNativeAction({
    taskId: task.taskId,
    trigger: { kind: 'resume', id: 'unknown-report', at: Date.now() },
    inputType: 'user_prompt',
    requestText: task.userPrompt,
    permissionPreset: task.permissionPreset
  });
  assert.ok(tasks.beginNativeActionDispatch(task.taskId, prepared.action.actionId));
  tasks.updateNativeActionState({
    taskId: task.taskId,
    actionId: prepared.action.actionId,
    state: 'unknown',
    reason: '执行器异常退出'
  });
  store.insertReport({
    protocol: 'desktop-agent/v1',
    type: 'execution_report',
    taskId: task.taskId,
    roundId: prepared.round.roundId,
    planId: `native-${prepared.round.roundId}`,
    status: 'completed',
    results: [],
    errors: [],
    nextAction: 'complete',
    createdAt: Date.now()
  });
  tasks.transition(task.taskId, 'interrupted');

  const continued = [];
  const launched = [];
  const orch = orchestrator({
    contextRecovery: async () => ({
      status: 'recovered',
      ledger: { entries: [], applied: 0, missing: 0, needsReconciliation: 0, checkedAt: Date.now() }
    }),
    adapter: () => ({
      siteLabel: 'fake',
      cancelWait: () => {},
      runToolSession: async () => '不应执行'
    })
  });
  orch.runNativeRound = async input => { launched.push(input); };
  orch.continueAfterReport = async (taskId, report) => {
    continued.push({ taskId, roundId: report.roundId });
  };

  await orch.resume(task.taskId);
  const action = tasks.getNativeAction(task.taskId, prepared.action.actionId);
  assert.equal(action.state, 'settled');
  assert.equal(action.settlement.reportRoundId, prepared.round.roundId);
  assert.deepEqual(continued, [{ taskId: task.taskId, roundId: prepared.round.roundId }]);
  assert.equal(launched.length, 0, '已有报告时不得再次调用执行器');
});

test('按新方案继续：blocked 与 budget_exhausted 也走同一副作用门禁', async () => {
  for (const status of ['blocked', 'budget_exhausted']) {
    const task = tasks.create({
      prompt: `按新方案继续 ${status}`,
      permissionPreset: 'workspace-write',
      workspaceRoot: workspace,
      executionEngine: 'single-tool-loop/v1'
    });
    tasks.transition(task.taskId, 'planning');
    tasks.transition(task.taskId, status);
    const roundsBefore = tasks.listRounds(task.taskId).length;
    const orch = orchestrator({
      contextRecovery: async () => ({
        status: 'recovered',
        ledger: {
          entries: [{
            stepId: 'step-1',
            roundId: 'round-1',
            tool: 'shell.run',
            paths: [],
            status: 'needs_reconciliation',
            detail: '在途写入结果未知'
          }],
          applied: 0,
          missing: 0,
          needsReconciliation: 1,
          checkedAt: Date.now()
        }
      })
    });
    await assert.rejects(
      () => orch.resumeWithInstruction(task.taskId, '换一个安全做法'),
      /核对|未知|shell\.run/
    );
    assert.equal(tasks.get(task.taskId).status, status);
    assert.equal(tasks.listRounds(task.taskId).length, roundsBefore);
  }
});

test('按新方案继续：与普通恢复共用并发保护', async () => {
  const task = tasks.create({
    prompt: '按新方案并发恢复',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'blocked');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const orch = orchestrator({
    contextRecovery: async () => {
      await gate;
      return { status: 'stale', reason: '测试用 stale' };
    }
  });
  const first = orch.resumeWithInstruction(task.taskId, '换一个做法');
  await assert.rejects(
    () => orch.resumeWithInstruction(task.taskId, '再换一个做法'),
    /正在执行或恢复中/
  );
  await assert.rejects(() => orch.resume(task.taskId), /正在执行或恢复中/);
  release();
  await assert.rejects(() => first, /核对|stale|恢复/);
  assert.equal(tasks.get(task.taskId).status, 'blocked');
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

// 旧 `adapterWithContext` 的两条用例随「整份计划 + ContextManager 注入提示」
// 一起退役。原生会话把历史与真实工具结果直接交给 runToolSession；同源、历史、
// session 连续性的替代覆盖见 check-native-task-production.mjs。

// --- M2-2 检查点续跑 -------------------------------------------------------

const writeStep = () => ({ id: 'step-1', tool: 'fs.writeFile', args: { path: 'note.txt', content: 'hello' }, description: '写 note.txt' });
const testStep = () => ({ id: 'step-2', tool: 'test.run', args: { command: 'npm test' }, description: '跑测试' });
const shellStep = () => ({ id: 'step-3', tool: 'shell.run', args: { command: 'echo hi' }, description: '没有路径可核对的写' });

/** 走到「已批准计划被中断」这个真机形态：有轮次、有 approved 计划、状态 interrupted。 */
function interruptedWithPlan(name, steps, overrides = {}) {
  const task = tasks.create({ prompt: name, permissionPreset: 'workspace-write', workspaceRoot: workspace });
  tasks.transition(task.taskId, 'planning');
  const round = tasks.createRound({ taskId: task.taskId, inputType: 'user_prompt', requestText: '' });
  const plan = {
    protocol: 'desktop-agent/v1', type: 'plan', taskId: task.taskId, roundId: round.roundId,
    planId: `plan-${round.roundId}`, title: '写文件并验证', description: '两步', kind: 'implementation',
    steps, completion: { condition: '文件存在且测试通过' }
  };
  store.insertPlan({
    planId: plan.planId, taskId: task.taskId, roundId: round.roundId, plan,
    contentHash: hashPlan(plan), approvalStatus: overrides.approvalStatus ?? 'approved',
    createdAt: overrides.createdAt ?? Date.now()
  });
  tasks.patch(task.taskId, { currentPlanId: plan.planId });
  tasks.transition(task.taskId, 'plan_ready');
  tasks.transition(task.taskId, 'awaiting_approval');
  tasks.transition(task.taskId, 'interrupted');
  return { taskId: task.taskId, roundId: round.roundId, stored: store.getPlan(plan.planId) };
}

function journalStep(event) {
  store.appendEvent({ ...event, eventId: `jc_${String(++journalSeq)}`, runId: event.taskId, at: event.at ?? Date.now() });
}

/** 上轮真跑完的一步：`step.started` 带 args，`step.completed` 带结果——没有执行报告。 */
function journalCompletedStep(input) {
  const at = Date.now();
  journalStep({
    type: 'step.started', taskId: input.taskId, roundId: input.roundId,
    stepId: input.stepId, tool: input.tool, args: input.args, at: at - 30
  });
  journalStep({
    type: 'step.completed', taskId: input.taskId, roundId: input.roundId,
    stepId: input.stepId, tool: input.tool, result: input.result, durationMs: 12, at
  });
  return at;
}

function journalStartedStep(input) {
  journalStep({
    type: 'step.started', taskId: input.taskId, roundId: input.roundId,
    stepId: input.stepId, tool: input.tool, args: input.args, at: Date.now()
  });
}

/** 按主进程口径算账本：报告 + 在途事件 → 路径核对。测试不手抄缺口。 */
async function realLedger(taskId) {
  const entries = collectReportedAndInFlightSideEffects({
    reports: store.allReportsFor(taskId),
    events: store.listEvents(taskId),
    workspaceRoot: workspace
  });
  return reconcileSideEffects(entries, { workspaceRoot: workspace });
}

function recoveredRecovery(ledger, journal) {
  return {
    status: 'recovered', pointerSource: 'task-fields', checkpointId: 'cp-1', contextId: 'ctx-1',
    ledger, ...(journal ? { journal } : {}), summary: { constraints: [], openIssues: [], evidence: [] }
  };
}

// 旧 AgentPlan 的“直达续跑/重规划”用例已退役。新引擎恢复只沿用同一来源的
// 原生调用与结果历史；覆盖见 check-native-task-production.mjs。

test('F03 结果已落库：Runtime journal COMPLETED 没有主事件/报告，续跑仍复用', () => {
  const scenario = interruptedWithPlan('F03 journal 结果', [writeStep(), testStep()]);
  const journalSteps = normalizeAgentJournalSteps([{
    id: `${scenario.taskId}:step-1:u1`, task_id: scenario.taskId, step_id: 'step-1',
    round_id: scenario.roundId, plan_id: scenario.stored.planId,
    tool: 'fs.writeFile', args_json: JSON.stringify({ path: 'f03.txt', content: 'abc' }),
    status: 'COMPLETED', verified: true,
    result_json: JSON.stringify({ path: 'f03.txt', bytes: 3 }),
    started_at: Date.now() - 10, finished_at: Date.now()
  }]);
  const ledger = { entries: [], applied: 0, missing: 0, needsReconciliation: 0, checkedAt: 1 };
  const completed = completedFromJournal(journalSteps, ledger);
  assert.deepEqual(completed.map(item => item.stepId), ['step-1']);

  const verdict = decideContinuation({
    taskId: scenario.taskId,
    recovery: recoveredRecovery(ledger, { steps: journalSteps, completed }),
    enabled: true,
    plan: scenario.stored,
    planHashMatches: hashPlan(scenario.stored.plan) === scenario.stored.contentHash,
    reports: [],
    events: [],
    gateBlocks: false,
    requiresReplan: false
  });
  assert.equal(verdict.mode, 'continue');
  assert.deepEqual(verdict.reusedStepIds, ['step-1'], '结果已落库的步骤不能重放');
  assert.deepEqual(verdict.pendingStepIds, ['step-2']);
  assert.deepEqual(verdict.journalCompletedStepIds, ['step-1']);
  assert.equal(verdict.completed.get(`${scenario.roundId}:step-1`).source, 'journal');
});

test('F02 工具已执行但结果未落库：内容 hash 与意图一致 → 按完成复用', async () => {
  const scenario = interruptedWithPlan('F02 journal 内容一致', [writeStep(), testStep()]);
  fs.writeFileSync(path.join(workspace, 'f02-match.txt'), 'hello', 'utf8');
  const journalSteps = normalizeAgentJournalSteps([{
    id: `${scenario.taskId}:step-1:u2`, task_id: scenario.taskId, step_id: 'step-1',
    round_id: scenario.roundId, plan_id: scenario.stored.planId,
    tool: 'fs.writeFile',
    args_json: JSON.stringify({ path: 'f02-match.txt', content: 'hello' }),
    status: 'RUNNING', started_at: Date.now()
  }]);
  const ledger = await reconcileSideEffects(
    collectReportedAndInFlightSideEffects({ reports: [], events: [], journalSteps }),
    { workspaceRoot: workspace }
  );
  assert.equal(ledger.entries[0].status, 'applied');
  assert.equal(ledger.entries[0].contentChecked, true);

  const completed = completedFromJournal(journalSteps, ledger);
  assert.deepEqual(completed.map(item => item.stepId), ['step-1']);
  assert.equal(completed[0].result.verified, true);

  const verdict = decideContinuation({
    taskId: scenario.taskId,
    recovery: recoveredRecovery(ledger, { steps: journalSteps, completed }),
    enabled: true,
    plan: scenario.stored,
    planHashMatches: hashPlan(scenario.stored.plan) === scenario.stored.contentHash,
    reports: [],
    events: [],
    gateBlocks: false,
    requiresReplan: false
  });
  assert.equal(verdict.mode, 'continue');
  assert.deepEqual(verdict.reusedStepIds, ['step-1']);
  assert.deepEqual(verdict.pendingStepIds, ['step-2']);
});

test('F02 内容不一致：路径存在也不能算完成，挡住自动续跑', async () => {
  const scenario = interruptedWithPlan('F02 journal 内容不一致', [writeStep(), testStep()]);
  fs.writeFileSync(path.join(workspace, 'f02-tampered.txt'), 'tampered', 'utf8');
  const journalSteps = normalizeAgentJournalSteps([{
    id: `${scenario.taskId}:step-1:u3`, task_id: scenario.taskId, step_id: 'step-1',
    round_id: scenario.roundId, plan_id: scenario.stored.planId,
    tool: 'fs.writeFile',
    args_json: JSON.stringify({ path: 'f02-tampered.txt', content: 'hello' }),
    status: 'RUNNING', started_at: Date.now()
  }]);
  const ledger = await reconcileSideEffects(
    collectReportedAndInFlightSideEffects({ reports: [], events: [], journalSteps }),
    { workspaceRoot: workspace }
  );
  assert.equal(ledger.entries[0].status, 'needs_reconciliation');
  assert.notEqual(ledger.entries[0].contentChecked, true);
  assert.deepEqual(completedFromJournal(journalSteps, ledger), []);

  const verdict = decideContinuation({
    taskId: scenario.taskId,
    recovery: recoveredRecovery(ledger, { steps: journalSteps, completed: [] }),
    enabled: true,
    plan: scenario.stored,
    planHashMatches: hashPlan(scenario.stored.plan) === scenario.stored.contentHash,
    reports: [],
    events: [],
    gateBlocks: false,
    requiresReplan: false
  });
  assert.equal(verdict.mode, 'replan');
  assert.match(verdict.reasons.join('；'), /结局未核对/);
});

test('F01 派发前意图已落库、文件不存在：可安全重试，不挡住续跑', async () => {
  const scenario = interruptedWithPlan('F01 journal 未派发', [writeStep(), testStep()]);
  const journalSteps = normalizeAgentJournalSteps([{
    id: `${scenario.taskId}:step-1:u4`, task_id: scenario.taskId, step_id: 'step-1',
    round_id: scenario.roundId, plan_id: scenario.stored.planId,
    tool: 'fs.writeFile',
    args_json: JSON.stringify({ path: 'f01-missing.txt', content: 'hello' }),
    status: 'RUNNING', started_at: Date.now()
  }]);
  const ledger = await reconcileSideEffects(
    collectReportedAndInFlightSideEffects({ reports: [], events: [], journalSteps }),
    { workspaceRoot: workspace }
  );
  assert.equal(ledger.entries[0].status, 'missing');
  assert.equal(ledger.entries[0].retrySafe, true);

  const verdict = decideContinuation({
    taskId: scenario.taskId,
    recovery: recoveredRecovery(ledger, { steps: journalSteps, completed: [] }),
    enabled: true,
    plan: scenario.stored,
    planHashMatches: hashPlan(scenario.stored.plan) === scenario.stored.contentHash,
    reports: [],
    events: [],
    gateBlocks: false,
    requiresReplan: false
  });
  assert.equal(verdict.mode, 'continue', '未派发的意图可以重试，不应该被 missing 挡住');
  assert.deepEqual(verdict.reusedStepIds, []);
  assert.deepEqual(verdict.pendingStepIds, ['step-1', 'step-2']);
  assert.deepEqual(verdict.journalRetrySafeStepIds, ['step-1']);
});

test('暂停报告后到：本轮没跑过的 skipped 步骤不算副作用缺口', async () => {
  fs.writeFileSync(path.join(workspace, 'note.txt'), 'hello', 'utf8');
  const later = { id: 'step-2', tool: 'fs.writeFile', args: { path: 'later.txt', content: 'x' }, description: '还没轮到就停了' };
  const scenario = interruptedWithPlan('取消报告里的 skipped', [writeStep(), later]);
  // Runtime 收到停止请求后的收场报告：没轮到的步骤带**原参数**记成 skipped
  // （见 src/agent/index.ts 主循环）。按写操作核对会把这份「计划」当成已改过的文件，
  // 判成 missing，于是暂停后再也续不上——真机 M2-2 就是死在这里。
  store.insertReport({
    protocol: 'desktop-agent/v1', type: 'execution_report', taskId: scenario.taskId,
    roundId: scenario.roundId, planId: scenario.stored.planId, status: 'cancelled',
    nextAction: 'stop', errors: [], createdAt: Date.now(),
    results: [
      { stepId: 'step-1', tool: 'fs.writeFile', status: 'completed', verified: true, durationMs: 5, args: { path: 'note.txt', content: 'hello' }, result: { path: 'note.txt', bytes: 5 } },
      { stepId: 'step-2', tool: 'fs.writeFile', status: 'skipped', verified: false, durationMs: 0, error: '任务已取消', args: later.args }
    ]
  });

  const ledger = await realLedger(scenario.taskId);
  assert.equal(ledger.entries.some(item => item.stepId === 'step-2'), false, '这一步没动过手，不该进账本');
  assert.deepEqual(ledger.entries.map(item => item.stepId), ['step-1']);
  assert.equal(ledger.missing, 0);
  assert.equal(ledger.applied, 1);
});

test('复用步骤照旧算副作用：reusedFrom 的 skipped 路径消失要报 missing', async () => {
  const scenario = interruptedWithPlan('复用步的旧路径没了', [writeStep()]);
  store.insertReport({
    protocol: 'desktop-agent/v1', type: 'execution_report', taskId: scenario.taskId,
    roundId: scenario.roundId, planId: scenario.stored.planId, status: 'completed',
    nextAction: 'complete', errors: [], createdAt: Date.now(),
    results: [{
      stepId: 'step-1', tool: 'fs.writeFile', status: 'skipped', verified: false, durationMs: 0,
      args: { path: 'gone-after-reuse.txt' }, reusedFrom: { checkpointId: 'cp-1', executedAt: 1 }
    }]
  });

  const ledger = await realLedger(scenario.taskId);
  assert.equal(ledger.entries.length, 1, '带 reusedFrom 的 skipped 是上一轮真写过的路径，必须留在账本里');
  assert.equal(ledger.missing, 1);
});

test('判定函数：理由逐条列全，缺指针/未批准/hash 不符同时出现', () => {
  const scenario = interruptedWithPlan('多条拦路理由', [writeStep()]);
  const ledger = { entries: [], applied: 0, missing: 0, needsReconciliation: 0, checkedAt: Date.now() };
  const verdict = decideContinuation({
    taskId: scenario.taskId,
    recovery: { status: 'recovered', ledger },
    enabled: true,
    plan: { ...scenario.stored, approvalStatus: 'pending' },
    planHashMatches: false,
    reports: [],
    events: [],
    gateBlocks: true,
    requiresReplan: true
  });
  assert.equal(verdict.mode, 'replan');
  assert.ok(verdict.reasons.some(line => line.includes('未批准')));
  assert.ok(verdict.reasons.some(line => line.includes('hash 不一致')));
  assert.ok(verdict.reasons.some(line => line.includes('门禁未确认')));
  assert.ok(verdict.reasons.some(line => line.includes('版本链')));
  assert.equal(verdict.reasons.length, 4, '要一次列全部理由，界面才答得出「为什么没给我续跑」');
});

test('判定函数：无指针判 none、缺文件判 missing，都不放行续跑', () => {
  const scenario = interruptedWithPlan('无指针与缺文件', [writeStep()]);
  const noPointer = decideContinuation({
    taskId: scenario.taskId, recovery: null, enabled: true, plan: scenario.stored,
    planHashMatches: true, reports: [], events: [], gateBlocks: false, requiresReplan: false
  });
  assert.equal(noPointer.mode, 'replan');
  assert.match(noPointer.reasons[0], /未注入上下文恢复能力/);

  const staleLedger = {
    entries: [{ stepId: 'step-1', roundId: scenario.roundId, tool: 'fs.writeFile', paths: ['gone.txt'], status: 'missing', detail: '' }],
    applied: 0, missing: 1, needsReconciliation: 0, checkedAt: Date.now()
  };
  const fileGone = decideContinuation({
    taskId: scenario.taskId, recovery: recoveredRecovery(staleLedger), enabled: true,
    plan: scenario.stored, planHashMatches: true, reports: [], events: [], gateBlocks: false, requiresReplan: false
  });
  assert.equal(fileGone.mode, 'replan');
  assert.match(fileGone.reasons[0], /已不存在/);
});

test('判定函数：步骤全部跑完时不续跑，转重规划做校验收尾', () => {
  const scenario = interruptedWithPlan('都跑完了', [writeStep()]);
  journalCompletedStep({
    taskId: scenario.taskId, roundId: scenario.roundId, stepId: 'step-1',
    tool: 'fs.writeFile', args: { path: 'note.txt', content: 'hello' },
    result: { path: 'note.txt', bytes: 5 }
  });
  const ledger = {
    entries: [{ stepId: 'step-1', roundId: scenario.roundId, tool: 'fs.writeFile', paths: ['note.txt'], status: 'applied', detail: '' }],
    applied: 1, missing: 0, needsReconciliation: 0, checkedAt: Date.now()
  };
  const verdict = decideContinuation({
    taskId: scenario.taskId, recovery: recoveredRecovery(ledger), enabled: true,
    plan: scenario.stored, planHashMatches: true, reports: [],
    events: store.listEvents(scenario.taskId), gateBlocks: false, requiresReplan: false
  });
  assert.equal(verdict.mode, 'replan');
  assert.match(verdict.reasons[0], /都已执行完/);
});

test('步骤结局认定：只看同一轮的 started+completed，同名步骤不跨轮误认', () => {
  const scenario = interruptedWithPlan('跨轮同名步骤', [writeStep()]);
  // 上一轮跑过 step-1（计划已换到当前轮），本轮没跑——不能当成本轮已完成。
  journalCompletedStep({
    taskId: scenario.taskId, roundId: 'round-old', stepId: 'step-1',
    tool: 'fs.writeFile', args: { path: 'note.txt', content: 'hello' }, result: { path: 'note.txt', bytes: 5 }
  });
  const byEvents = collectCompletedSteps({
    plan: scenario.stored, reports: [], events: store.listEvents(scenario.taskId)
  });
  assert.equal(byEvents.size, 0);

  // started 之后没有 completed/failed：结局未知，同样不算完成。
  journalStep({
    type: 'step.started', taskId: scenario.taskId, roundId: scenario.roundId,
    stepId: 'step-1', tool: 'fs.writeFile', args: { path: 'note.txt' }
  });
  assert.equal(collectCompletedSteps({
    plan: scenario.stored, reports: [], events: store.listEvents(scenario.taskId)
  }).size, 0);

  // 完成事件之后又失败：不能只取 completed 那一条。
  journalStep({
    type: 'step.completed', taskId: scenario.taskId, roundId: scenario.roundId,
    stepId: 'step-1', tool: 'fs.writeFile', result: { path: 'note.txt', bytes: 5 }, durationMs: 3
  });
  journalStep({
    type: 'step.failed', taskId: scenario.taskId, roundId: scenario.roundId,
    stepId: 'step-1', tool: 'fs.writeFile', error: '写坏了'
  });
  assert.equal(collectCompletedSteps({
    plan: scenario.stored, reports: [], events: store.listEvents(scenario.taskId)
  }).size, 0);
});

test('收尾还原：没有证据的复用条目保留 skipped，缺口不能被判成已完成', () => {
  const report = {
    protocol: 'desktop-agent/v1', type: 'execution_report', taskId: 't1', roundId: 'r1', planId: 'p1',
    status: 'completed', nextAction: 'complete', errors: [], createdAt: Date.now(),
    results: [{ stepId: 'step-1', tool: 'fs.writeFile', status: 'skipped', verified: false, durationMs: 0, reusedFrom: { checkpointId: 'cp-1', executedAt: 1 } }]
  };
  const merged = mergeReusedResults(report, new Map());
  assert.equal(merged.results[0].status, 'skipped');
  assert.equal(mergeReusedResults(report, null).results[0].status, 'skipped');
});


test('继续（不是按新方案）：账本有未知副作用时被挡，不派发第二轮', async () => {
  const task = tasks.create({
    prompt: '中断后普通继续',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'interrupted');
  const roundsBefore = tasks.listRounds(task.taskId).length;
  const orch = orchestrator({
    contextRecovery: async () => ({
      status: 'recovered',
      contextId: 'ctx-1',
      checkpointId: 'cp-1',
      ledger: {
        entries: [{
          stepId: 'step-1', roundId: 'round-1', tool: 'shell.run',
          paths: ['out/report.json'], status: 'needs_reconciliation', detail: '在途写入结果未知'
        }],
        applied: 0, missing: 0, needsReconciliation: 1, checkedAt: Date.now()
      }
    })
  });
  await assert.rejects(() => orch.resume(task.taskId), /继续被挡|核对|未知/);
  assert.equal(tasks.get(task.taskId).status, 'interrupted', '被挡时不得改状态');
  assert.equal(tasks.listRounds(task.taskId).length, roundsBefore, '被挡时不得开新一轮');
  const blocked = events.filter(event =>
    event.type === 'context.event' && event.event === 'context.compaction.stale' && event.taskId === task.taskId
  ).at(-1);
  assert.ok(blocked, '挡住原因必须落事件');
  assert.equal(blocked.context.items?.[0]?.tool, 'shell.run');
  assert.deepEqual(blocked.context.items?.[0]?.paths, ['out/report.json']);
});

test('继续：产物缺失也挡住，不自动重放', async () => {
  const task = tasks.create({
    prompt: '中断后产物缺失',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'interrupted');
  const orch = orchestrator({
    contextRecovery: async () => ({
      status: 'recovered',
      ledger: {
        entries: [{ stepId: 'step-1', tool: 'fs.writeFile', paths: ['gone.txt'], status: 'missing', detail: '产物已不存在' }],
        applied: 0, missing: 1, needsReconciliation: 0, checkedAt: Date.now()
      }
    })
  });
  await assert.rejects(() => orch.resume(task.taskId), /继续被挡|核对|缺失/);
  assert.equal(tasks.get(task.taskId).status, 'interrupted');
});

test('继续：副作用已确认时放行，沿用原来源与原权限', async () => {
  const task = tasks.create({
    prompt: '中断后副作用已确认',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'interrupted');
  const questions = [];
  const orch = orchestrator({
    contextRecovery: async () => ({
      status: 'recovered',
      ledger: {
        entries: [{ stepId: 'step-1', tool: 'fs.writeFile', paths: ['ok.txt'], status: 'applied', detail: '内容一致' }],
        applied: 1, missing: 0, needsReconciliation: 0, checkedAt: Date.now()
      }
    }),
    adapter: () => ({
      siteLabel: 'fake',
      cancelWait: () => {},
      runToolSession: async session => { questions.push(session.question); return '继续完成'; }
    })
  });
  await orch.resume(task.taskId);
  for (let i = 0; i < 40 && questions.length === 0; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(questions.length, 1, '已确认的副作用应允许继续执行');
  assert.equal(tasks.get(task.taskId).permissionPreset, 'workspace-write', '不得自动提权');
});

test('继续执行会把当前已确认目标带给模型，改版后不再只按旧原话继续', async () => {
  const task = tasks.create({
    prompt: '读取数据并生成报告',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1',
    goalVersion: 2,
    goalCriteria: ['报告改为 CSV 输出']
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'interrupted');
  const questions = [];
  const orch = orchestrator({
    contextRecovery: async () => ({
      status: 'recovered',
      ledger: { entries: [], applied: 0, missing: 0, needsReconciliation: 0, checkedAt: Date.now() }
    }),
    adapter: () => ({
      siteLabel: 'fake',
      cancelWait: () => {},
      runToolSession: async session => { questions.push(session.question); return '按 v2 继续'; }
    })
  });
  await orch.resume(task.taskId);
  for (let i = 0; i < 40 && questions.length === 0; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(questions.length, 1);
  assert.match(questions[0], /当前目标 v2/);
  assert.match(questions[0], /报告改为 CSV 输出/);
});

// --- 回放：恢复账本的误报（2026-12-11 评审复现） ---------------------------

test('回放：已完成的本机 HTTP 检查（变更清单为空）不算待核对', async () => {
  const scenario = interruptedWithPlan('HTTP 只读检查', [shellStep()]);
  store.insertReport({
    protocol: 'desktop-agent/v1', type: 'execution_report', taskId: scenario.taskId,
    roundId: scenario.roundId, planId: scenario.stored.planId, status: 'completed',
    nextAction: 'complete', errors: [], createdAt: Date.now(),
    results: [{
      stepId: 'step-3', tool: 'shell.run', status: 'completed', verified: true, durationMs: 5,
      args: { command: 'curl -s http://127.0.0.1:8080/health' },
      result: { exitCode: 0, stdout: 'ok', changedPaths: [] }
    }]
  });
  const ledger = await realLedger(scenario.taskId);
  assert.equal(ledger.entries.length, 0, '变更清单明确为空时没有副作用可核对');
  assert.equal(ledger.needsReconciliation, 0);
});

test('回放：没有变更清单的完成步骤仍保留待核对（不能假装没写）', async () => {
  const scenario = interruptedWithPlan('未知写入', [shellStep()]);
  store.insertReport({
    protocol: 'desktop-agent/v1', type: 'execution_report', taskId: scenario.taskId,
    roundId: scenario.roundId, planId: scenario.stored.planId, status: 'completed',
    nextAction: 'complete', errors: [], createdAt: Date.now(),
    results: [{
      stepId: 'step-3', tool: 'shell.run', status: 'completed', verified: true, durationMs: 5,
      args: { command: 'node build.js' },
      result: { exitCode: 0, stdout: 'built' }
    }]
  });
  const ledger = await realLedger(scenario.taskId);
  assert.equal(ledger.needsReconciliation, 1, '没有变更清单就不能认定没写');
});

test('回放：临时文件创建后已确认删除，不再列为缺失/待核对', async () => {
  const scenario = interruptedWithPlan('临时文件', [writeStep()]);
  const round2 = tasks.createRound({ taskId: scenario.taskId, inputType: 'user_prompt', requestText: '' });
  store.insertReport({
    protocol: 'desktop-agent/v1', type: 'execution_report', taskId: scenario.taskId,
    roundId: scenario.roundId, planId: scenario.stored.planId, status: 'completed',
    nextAction: 'continue', errors: [], createdAt: Date.now() - 10,
    results: [{
      stepId: 'step-1', tool: 'fs.writeFile', status: 'completed', verified: true, durationMs: 3,
      args: { path: 'tmp-report.txt', content: 'x' },
      result: { path: 'tmp-report.txt' }
    }],
    verification: {
      verified: true, reasons: [], changedFiles: 1, changedPaths: ['tmp-report.txt'],
      checks: {
        compile: { status: 'skipped' }, run: { status: 'skipped' }, tests: { status: 'skipped' },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 }, changedFiles: ['tmp-report.txt']
      }
    }
  });
  store.insertReport({
    protocol: 'desktop-agent/v1', type: 'execution_report', taskId: scenario.taskId,
    roundId: round2.roundId, planId: scenario.stored.planId, status: 'completed',
    nextAction: 'complete', errors: [], createdAt: Date.now(),
    results: [{
      stepId: 'step-2', tool: 'fs.remove', status: 'completed', verified: true, durationMs: 2,
      args: { path: 'tmp-report.txt' },
      result: { path: 'tmp-report.txt', removed: true }
    }]
  });
  const ledger = await realLedger(scenario.taskId);
  assert.equal(ledger.missing, 0, '已确认删除的路径不该报缺失');
  assert.equal(ledger.needsReconciliation, 0, '删除已确认，不该再留待核对');
});

test('回放：报告未落库时，已完成的编辑按事件内容 hash 核对而不是只看路径', async () => {
  const scenario = interruptedWithPlan('事件已完成', [writeStep()]);
  const round2 = tasks.createRound({ taskId: scenario.taskId, inputType: 'user_prompt', requestText: '' });
  const before = 'before\n';
  const after = 'after\n';
  const beforeHash = sha(before);
  const afterHash = sha(after);
  const target = path.join(workspace, 'event-done.txt');
  fs.writeFileSync(target, after, 'utf8');
  journalStep({
    type: 'step.started', taskId: scenario.taskId, roundId: round2.roundId,
    stepId: 'call-1', tool: 'fs.edit',
    args: {
      path: 'event-done.txt',
      oldString: before,
      newString: after,
      expectedHash: beforeHash
    },
    at: Date.now() - 20
  });
  journalStep({
    type: 'step.completed', taskId: scenario.taskId, roundId: round2.roundId,
    stepId: 'call-1', tool: 'fs.edit',
    result: { path: 'event-done.txt', previousSha256: beforeHash, sha256: afterHash },
    durationMs: 5, at: Date.now() - 10
  });
  const ledger = await realLedger(scenario.taskId);
  const entry = ledger.entries.find(item => item.stepId === 'call-1');
  assert.ok(entry, '已完成的调用要进账本');
  assert.equal(entry.status, 'applied', '文件内容与事件记录的写后 hash 一致才算完成');
  assert.equal(entry.contentChecked, true);
  assert.equal(entry.observedSha256, afterHash);
  assert.equal(ledger.needsReconciliation, 0);

  fs.writeFileSync(target, 'tampered\n', 'utf8');
  const tampered = await realLedger(scenario.taskId);
  const changed = tampered.entries.find(item => item.stepId === 'call-1');
  assert.equal(changed.status, 'needs_reconciliation', '事件里的写后 hash 被丢掉会把漂移误判成完成');
  assert.notEqual(changed.contentChecked, true);

  fs.writeFileSync(target, before, 'utf8');
  const rolledBack = await realLedger(scenario.taskId);
  const unchanged = rolledBack.entries.find(item => item.stepId === 'call-1');
  assert.equal(unchanged.status, 'needs_reconciliation', '文件回到写前版本也不能证明编辑发生过');
  assert.match(unchanged.detail, /写前版本/);
  assert.notEqual(unchanged.contentChecked, true);
});

test('回放：只有 step.started 的 fs.edit 且文件仍是写前版本，不得当成已应用', async () => {
  const before = 'before\n';
  const beforeHash = sha(before);
  const scenario = interruptedWithPlan('编辑未落结果', [{
    id: 'step-1',
    tool: 'fs.edit',
    args: {
      path: 'edit-started-only.txt',
      oldString: before,
      newString: 'after\n',
      expectedHash: beforeHash
    },
    description: '修改文件'
  }, testStep()]);
  fs.writeFileSync(path.join(workspace, 'edit-started-only.txt'), before, 'utf8');
  journalStartedStep({
    taskId: scenario.taskId,
    roundId: scenario.roundId,
    stepId: 'step-1',
    tool: 'fs.edit',
    args: {
      path: 'edit-started-only.txt',
      oldString: before,
      newString: 'after\n',
      expectedHash: beforeHash
    }
  });

  const ledger = await realLedger(scenario.taskId);
  const entry = ledger.entries.find(item => item.stepId === 'step-1');
  assert.ok(entry, '已派发但未落结果的编辑必须进入恢复账本');
  assert.equal(entry.status, 'needs_reconciliation');
  assert.equal(entry.retrySafe, true, '文件仍是写前版本，可以安全重试');
  assert.equal(entry.observedSha256, beforeHash);
  assert.notEqual(entry.contentChecked, true);

  const verdict = decideContinuation({
    taskId: scenario.taskId,
    recovery: recoveredRecovery(ledger),
    enabled: true,
    plan: scenario.stored,
    planHashMatches: hashPlan(scenario.stored.plan) === scenario.stored.contentHash,
    reports: [],
    events: store.listEvents(scenario.taskId),
    gateBlocks: false,
    requiresReplan: false
  });
  assert.equal(verdict.mode, 'continue', '未发现写入的意图可以重试，不能直接续跑旧结果');
  assert.deepEqual(verdict.reusedStepIds, []);
  assert.deepEqual(verdict.pendingStepIds, ['step-1', 'step-2']);
  assert.deepEqual(verdict.journalRetrySafeStepIds, ['step-1']);
});

test('回放：事件里明确的空变更清单不再待核对；失败步骤仍保留', async () => {
  const scenario = interruptedWithPlan('事件 HTTP', [shellStep()]);
  const round2 = tasks.createRound({ taskId: scenario.taskId, inputType: 'user_prompt', requestText: '' });
  journalStep({
    type: 'step.started', taskId: scenario.taskId, roundId: round2.roundId,
    stepId: 'call-http', tool: 'shell.run', args: { command: 'curl -s http://127.0.0.1:8080/health' }, at: Date.now() - 20
  });
  journalStep({
    type: 'step.completed', taskId: scenario.taskId, roundId: round2.roundId,
    stepId: 'call-http', tool: 'shell.run',
    result: { exitCode: 0, stdout: 'ok', changedPaths: [] }, durationMs: 5, at: Date.now() - 10
  });
  journalStep({
    type: 'step.started', taskId: scenario.taskId, roundId: round2.roundId,
    stepId: 'call-test', tool: 'test.run', args: { command: 'npm test' }, at: Date.now() - 8
  });
  journalStep({
    type: 'step.failed', taskId: scenario.taskId, roundId: round2.roundId,
    stepId: 'call-test', tool: 'test.run', error: '命令退出码 1', at: Date.now() - 5
  });
  const ledger = await realLedger(scenario.taskId);
  assert.ok(!ledger.entries.some(item => item.stepId === 'call-http'), '空变更清单的完成步骤不产生缺口');
  assert.equal(ledger.needsReconciliation, 1, '失败且没有路径的步骤仍是未知');
});

test('回放：临时截图写入后删除（路径写法不同）不再算缺失产物', async () => {
  const scenario = interruptedWithPlan('临时截图', [writeStep()]);
  const round2 = tasks.createRound({ taskId: scenario.taskId, inputType: 'user_prompt', requestText: '' });
  store.insertReport({
    protocol: 'desktop-agent/v1', type: 'execution_report', taskId: scenario.taskId,
    roundId: scenario.roundId, planId: scenario.stored.planId, status: 'completed',
    nextAction: 'continue', errors: [], createdAt: Date.now() - 10,
    results: [{
      stepId: 'shot-1', tool: 'screen.capture', status: 'completed', verified: true, durationMs: 4,
      args: { path: 'tmp/shot.png' },
      result: { path: `${workspace}/tmp/shot.png`, bytes: 10 }
    }]
  });
  store.insertReport({
    protocol: 'desktop-agent/v1', type: 'execution_report', taskId: scenario.taskId,
    roundId: round2.roundId, planId: scenario.stored.planId, status: 'completed',
    nextAction: 'complete', errors: [], createdAt: Date.now(),
    results: [{
      stepId: 'clean-1', tool: 'fs.remove', status: 'completed', verified: true, durationMs: 2,
      args: { path: 'tmp/shot.png' },
      result: { path: 'tmp/shot.png', removed: true }
    }]
  });
  const ledger = await realLedger(scenario.taskId);
  assert.equal(ledger.missing, 0, '已删除的截图不能算缺失');
  assert.equal(ledger.needsReconciliation, 0);
});

test('回放：无路径副作用不能用空工作区快照确认没有发生', async () => {
  const entries = [{
    stepId: 'call-1', roundId: 'round-1', tool: 'test.run',
    paths: [], status: 'needs_reconciliation', detail: '失败且没有路径'
  }];
  const clean = await reconcileSideEffects(entries, { workspaceRoot: workspace, observedChanges: [] });
  assert.equal(clean.entries[0].status, 'needs_reconciliation');
  assert.match(clean.entries[0].detail, /工作区外/);
  assert.equal(clean.needsReconciliation, 1);

  const dirty = await reconcileSideEffects(entries, { workspaceRoot: workspace, observedChanges: ['src/a.js'] });
  assert.equal(dirty.entries[0].status, 'needs_reconciliation', '解释不了的改动不能归因到某一步');

  // 观测到的改动已被有路径记录的条目解释：无路径调用没有贡献。
  const explained = await reconcileSideEffects([
    ...entries,
    { stepId: 'call-2', roundId: 'round-1', tool: 'fs.edit', paths: ['src/a.js'], status: 'needs_reconciliation', detail: '' }
  ], { workspaceRoot: workspace, observedChanges: ['src/a.js'] });
  assert.equal(explained.entries.find(item => item.stepId === 'call-1').status, 'needs_reconciliation');
  assert.match(explained.entries.find(item => item.stepId === 'call-1').detail, /工作区外/);
});

test('回放：后续轮次空快照不能清掉上一轮的无路径未知副作用', async () => {
  const entries = [
    {
      stepId: 'round-1-opaque',
      roundId: 'round-1',
      tool: 'shell.run',
      paths: [],
      status: 'needs_reconciliation',
      detail: '上一轮没有变更清单'
    },
    {
      stepId: 'round-2-opaque',
      roundId: 'round-2',
      tool: 'test.run',
      paths: [],
      status: 'needs_reconciliation',
      detail: '本轮没有变更清单'
    }
  ];
  const ledger = await reconcileSideEffects(entries, {
    workspaceRoot: workspace,
    observedChanges: [],
    observedRoundId: 'round-2'
  });
  assert.equal(
    ledger.entries.find(item => item.stepId === 'round-1-opaque').status,
    'needs_reconciliation',
    '本轮空快照只能证明本轮没有写入，不能跨轮清旧账'
  );
  assert.equal(
    ledger.entries.find(item => item.stepId === 'round-2-opaque').status,
    'needs_reconciliation',
    '空快照不能证明外部/不透明工具没有副作用'
  );

  const noRound = await reconcileSideEffects(entries, {
    workspaceRoot: workspace,
    observedChanges: [],
    observedRoundId: null
  });
  assert.ok(noRound.entries.every(item => item.status === 'needs_reconciliation'), '轮次不明时保持保守');
});

test('生产恢复入口：快照只核对自己的轮次，跨轮旧账保持待确认', async () => {
  const task = tasks.create({
    prompt: '跨轮恢复快照',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  const taskEvents = [
    {
      type: 'step.completed',
      at: 10,
      taskId: task.taskId,
      roundId: 'round-1',
      stepId: 'round-1-opaque',
      tool: 'shell.run',
      args: { command: 'opaque-work' },
      result: { stdout: 'done', changedPaths: undefined },
      durationMs: 1
    },
    {
      type: 'context.checkpoint.paused',
      at: 20,
      taskId: task.taskId,
      roundId: 'round-2',
      roundChangedPaths: []
    },
    {
      type: 'step.completed',
      at: 30,
      taskId: task.taskId,
      roundId: 'round-2',
      stepId: 'round-2-opaque',
      tool: 'shell.run',
      args: { command: 'opaque-work-2' },
      result: { stdout: 'done' },
      durationMs: 1
    }
  ];
  const recovery = await recoverTaskContext(task, [], {
    agentJournal: async () => ({ steps: [], reason: 'missing' }),
    eventsForTask: () => taskEvents
  });
  assert.equal(recovery.status, 'none');
  assert.equal(
    recovery.ledger?.entries.find(item => item.stepId === 'round-1-opaque')?.status,
    'needs_reconciliation',
    'round-2 的空快照不能替 round-1 证明没有副作用'
  );
  assert.equal(
    recovery.ledger?.entries.find(item => item.stepId === 'round-2-opaque')?.status,
    'needs_reconciliation',
    '本轮空快照也不能替无路径副作用作证'
  );
});

test('回放：报告写入后事件删除，删除顺序参与同一账本', async () => {
  const task = tasks.create({
    prompt: '报告写后事件删除',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  const round1 = tasks.createRound({ taskId: task.taskId, inputType: 'user_prompt', requestText: '' });
  const round2 = tasks.createRound({ taskId: task.taskId, inputType: 'user_prompt', requestText: '' });
  const reports = [{
    protocol: 'desktop-agent/v1',
    type: 'execution_report',
    taskId: task.taskId,
    roundId: round1.roundId,
    planId: `plan-${round1.roundId}`,
    status: 'completed',
    nextAction: 'continue',
    errors: [],
    createdAt: 100,
    results: [{
      stepId: 'write-1',
      tool: 'fs.writeFile',
      status: 'completed',
      verified: true,
      durationMs: 1,
      args: { path: 'event-delete.txt', content: 'x' },
      result: { path: 'event-delete.txt', bytes: 1 }
    }]
  }];
  const taskEvents = [{
    type: 'step.completed',
    taskId: task.taskId,
    roundId: round2.roundId,
    stepId: 'delete-1',
    tool: 'fs.remove',
    args: { path: 'event-delete.txt' },
    result: { path: 'event-delete.txt', removed: true },
    durationMs: 1,
    at: 200
  }];
  const entries = collectReportedAndInFlightSideEffects({
    reports,
    events: taskEvents
  });
  assert.equal(
    entries.some(entry => entry.paths.includes('event-delete.txt') && entry.status === 'missing'),
    false,
    '后到的事件删除必须能消掉报告里的写入'
  );
  assert.equal(entries.some(entry => entry.tool === 'fs.remove'), true);
});

test('回放：同后缀的不同相对路径不能合并', async () => {
  assert.equal(sameWorkspacePath('src/tmp.txt', 'tmp.txt'), false);
  assert.equal(
    sameWorkspacePath(`${workspace}/tmp/report.json`, 'tmp/report.json', workspace),
    true
  );
  assert.equal(
    sameWorkspacePath('/tmp/unrelated/report.json', 'tmp/report.json', workspace),
    false,
    '工作区外绝对路径不能借后缀冒充工作区产物'
  );
  const task = tasks.create({
    prompt: '后缀路径',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  const round1 = tasks.createRound({ taskId: task.taskId, inputType: 'user_prompt', requestText: '' });
  const round2 = tasks.createRound({ taskId: task.taskId, inputType: 'user_prompt', requestText: '' });
  const reports = [
    {
      protocol: 'desktop-agent/v1',
      type: 'execution_report',
      taskId: task.taskId,
      roundId: round1.roundId,
      planId: `plan-${round1.roundId}`,
      status: 'completed',
      nextAction: 'continue',
      errors: [],
      createdAt: 100,
      results: [{
        stepId: 'write-src',
        tool: 'fs.writeFile',
        status: 'completed',
        verified: true,
        durationMs: 1,
        args: { path: 'src/tmp.txt', content: 'x' },
        result: { path: 'src/tmp.txt' }
      }]
    },
    {
      protocol: 'desktop-agent/v1',
      type: 'execution_report',
      taskId: task.taskId,
      roundId: round2.roundId,
      planId: `plan-${round2.roundId}`,
      status: 'completed',
      nextAction: 'complete',
      errors: [],
      createdAt: 200,
      results: [{
        stepId: 'delete-root',
        tool: 'fs.remove',
        status: 'completed',
        verified: true,
        durationMs: 1,
        args: { path: 'tmp.txt' },
        result: { path: 'tmp.txt', removed: true }
      }]
    }
  ];
  const entries = collectReportedAndInFlightSideEffects({
    reports,
    events: [],
    workspaceRoot: workspace
  });
  const srcWrite = entries.find(entry => entry.stepId === 'write-src');
  assert.ok(srcWrite);
  assert.deepEqual(srcWrite.paths, ['src/tmp.txt'], '删除 tmp.txt 不能把 src/tmp.txt 的写入消掉');
});

test('回放：无法追踪的 mutating 工具在没有可核对路径时都只能待人工确认', async () => {
  const trackedJobTools = new Set(['job.list', 'job.output']);
  const journalSteps = normalizeAgentJournalSteps(MUTATING_TOOLS.map((tool, index) => ({
    id: `mutating-${String(index)}`,
    task_id: 'all-mutating',
    step_id: `step-${String(index)}`,
    round_id: 'round-mutating',
    plan_id: 'plan-mutating',
    tool,
    args_json: JSON.stringify({}),
    status: 'RUNNING',
    started_at: 1000 + index
  })));
  const entries = collectJournalSideEffects(journalSteps);
  assert.equal(entries.length, MUTATING_TOOLS.length - trackedJobTools.size);
  assert.ok(!entries.some(entry => trackedJobTools.has(entry.tool)));
  const ledger = await reconcileSideEffects(entries, {
    workspaceRoot: workspace,
    observedChanges: []
  });
  assert.equal(ledger.applied, 0, '空工作区快照不能证明外部副作用没发生');
  assert.equal(ledger.missing, 0);
  assert.equal(ledger.needsReconciliation, MUTATING_TOOLS.length - trackedJobTools.size);
  assert.ok(ledger.entries.every(entry => entry.retrySafe !== true));
  for (const tool of ['computer.click', 'mcp.call', 'app.open', 'process.kill', 'term.send']) {
    assert.ok(ledger.entries.some(entry => entry.tool === tool), `${tool} 必须进入恢复账本`);
  }

  const externalPath = collectJournalSideEffects(normalizeAgentJournalSteps([{
    id: 'external-path',
    task_id: 'all-mutating',
    step_id: 'step-external-path',
    round_id: 'round-mutating',
    plan_id: 'plan-mutating',
    tool: 'app.open',
    args_json: JSON.stringify({ path: '/Applications/Safari.app' }),
    status: 'RUNNING',
    started_at: 2000
  }]));
  assert.deepEqual(externalPath[0].paths, [], '应用路径不能冒充工作区文件副作用');
  assert.equal(externalPath[0].checks, undefined);
  const externalLedger = await reconcileSideEffects(externalPath, {
    workspaceRoot: workspace,
    observedChanges: [],
    exists: async () => true
  });
  assert.equal(externalLedger.entries[0].status, 'needs_reconciliation');
  assert.notEqual(externalLedger.entries[0].retrySafe, true);
});

test('回放：报告输入逆序不影响最终账本；删除后的重建会取代旧删除', async () => {
  const task = tasks.create({
    prompt: '报告顺序稳定性',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  const round1 = tasks.createRound({ taskId: task.taskId, inputType: 'user_prompt', requestText: '' });
  const round2 = tasks.createRound({ taskId: task.taskId, inputType: 'user_prompt', requestText: '' });
  const base = (roundId, stepId, tool, path, createdAt) => ({
    protocol: 'desktop-agent/v1',
    type: 'execution_report',
    taskId: task.taskId,
    roundId,
    planId: `plan-${stepId}`,
    status: 'completed',
    nextAction: 'continue',
    errors: [],
    createdAt,
    results: [{
      stepId,
      tool,
      status: 'completed',
      verified: true,
      durationMs: 1,
      args: { path },
      result: tool === 'fs.remove' ? { path, removed: true } : { path }
    }]
  });
  const write = base(round1.roundId, 'write-1', 'fs.writeFile', 'ordered.txt', 100);
  const remove = base(round2.roundId, 'delete-1', 'fs.remove', 'ordered.txt', 200);
  const forward = collectReportedAndInFlightSideEffects({
    reports: [write, remove],
    events: [],
    workspaceRoot: workspace
  });
  const reversed = collectReportedAndInFlightSideEffects({
    reports: [remove, write],
    events: [],
    workspaceRoot: workspace
  });
  const simplified = rows => rows
    .map(row => ({ stepId: row.stepId, tool: row.tool, paths: row.paths }))
    .sort((left, right) => left.stepId.localeCompare(right.stepId));
  assert.deepEqual(simplified(reversed), simplified(forward));
  assert.equal(forward.some(row => row.stepId === 'write-1'), false, '后到删除应取代早先写入');

  const removeFirst = base(round1.roundId, 'delete-first', 'fs.remove', 'rebuilt.txt', 100);
  const eventWrite = {
    type: 'step.completed',
    taskId: task.taskId,
    roundId: round2.roundId,
    stepId: 'write-after-delete',
    tool: 'fs.writeFile',
    result: { path: 'rebuilt.txt' },
    at: 200
  };
  const rebuilt = collectReportedAndInFlightSideEffects({
    reports: [removeFirst],
    events: [eventWrite],
    workspaceRoot: workspace
  });
  assert.equal(rebuilt.some(row => row.stepId === 'delete-first'), false, '后到写入应取代旧删除');
  assert.equal(rebuilt.some(row => row.stepId === 'write-after-delete'), true);
});

test('回放：completed 事件无 args 时用 step.started 参数保留删除语义', async () => {
  const task = tasks.create({
    prompt: 'started 参数配对',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  tasks.transition(task.taskId, 'planning');
  const round = tasks.createRound({ taskId: task.taskId, inputType: 'user_prompt', requestText: '' });
  const taskEvents = [
    {
      type: 'step.started',
      at: 10,
      taskId: task.taskId,
      roundId: round.roundId,
      stepId: 'delete-paired',
      tool: 'fs.remove',
      args: { path: 'paired.txt' }
    },
    {
      type: 'step.completed',
      at: 20,
      taskId: task.taskId,
      roundId: round.roundId,
      stepId: 'delete-paired',
      tool: 'fs.remove',
      result: { path: 'paired.txt', removed: true }
    }
  ];
  const entries = collectReportedAndInFlightSideEffects({
    reports: [],
    events: taskEvents,
    workspaceRoot: workspace
  });
  const remove = entries.find(row => row.stepId === 'delete-paired');
  assert.ok(remove);
  assert.deepEqual(remove.checks, [{ path: 'paired.txt', expectation: 'absent' }]);
  const ledger = await reconcileSideEffects(entries, {
    workspaceRoot: workspace,
    exists: async file => file.endsWith('/paired.txt') ? false : true
  });
  assert.equal(ledger.entries.find(row => row.stepId === 'delete-paired').status, 'applied');
});

test('回放：明确空 changedPaths 的完成报告会压制同步骤遗留 RUNNING journal', async () => {
  const task = tasks.create({
    prompt: '空变更压制 journal',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  const journalSteps = normalizeAgentJournalSteps([{
    id: 'stale-journal',
    task_id: task.taskId,
    step_id: 'quiet-step',
    round_id: 'quiet-round',
    plan_id: 'quiet-plan',
    tool: 'shell.run',
    args_json: JSON.stringify({ command: 'printf quiet' }),
    status: 'RUNNING',
    started_at: 1
  }]);
  const reports = [{
    protocol: 'desktop-agent/v1',
    type: 'execution_report',
    taskId: task.taskId,
    roundId: 'quiet-round',
    planId: 'quiet-plan',
    status: 'completed',
    nextAction: 'complete',
    errors: [],
    createdAt: 2,
    results: [{
      stepId: 'quiet-step',
      tool: 'shell.run',
      status: 'completed',
      verified: true,
      durationMs: 1,
      args: { command: 'printf quiet' },
      result: { stdout: 'quiet', changedPaths: [] }
    }]
  }];
  const entries = collectReportedAndInFlightSideEffects({
    reports,
    events: [],
    journalSteps,
    workspaceRoot: workspace
  });
  assert.equal(entries.some(row => row.stepId === 'quiet-step'), false);
  assert.deepEqual(entries, []);
});

test('回放：失败的只读 journal 行不产生写副作用缺口', () => {
  const journalSteps = normalizeAgentJournalSteps([{
    id: 't1:read-1:u1',
    task_id: 't1',
    step_id: 'read-1',
    round_id: 'round-1',
    tool: 'fs.readFile',
    args_json: JSON.stringify({ path: 'missing.txt' }),
    status: 'FAILED',
    error: 'ENOENT',
    started_at: 1,
    finished_at: 2
  }, {
    id: 't1:write-1:u2',
    task_id: 't1',
    step_id: 'write-1',
    round_id: 'round-1',
    tool: 'fs.writeFile',
    args_json: JSON.stringify({ path: 'out.txt', content: 'x' }),
    status: 'RUNNING',
    started_at: 3
  }]);
  const entries = collectJournalSideEffects(journalSteps);
  assert.deepEqual(entries.map(entry => entry.stepId), ['write-1']);
});

test('继续有历史的任务：发继续说明而不是重发整段原任务；没有历史才发原话', async () => {
  const questions = [];
  const orch = orchestrator({
    contextRecovery: async () => ({
      status: 'recovered',
      ledger: { entries: [], applied: 0, missing: 0, needsReconciliation: 0, checkedAt: Date.now() }
    }),
    adapter: () => ({
      siteLabel: 'fake', cancelWait: () => {},
      runToolSession: async session => { questions.push(session.question); return '继续完成'; }
    })
  });
  const withHistory = tasks.create({ prompt: '原始任务', permissionPreset: 'workspace-write', workspaceRoot: workspace, executionEngine: 'single-tool-loop/v1' });
  tasks.patch(withHistory.taskId, { nativeHistory: [{ role: 'user', content: '原始任务' }, { role: 'assistant', content: '做了一半' }] });
  tasks.transition(withHistory.taskId, 'planning');
  tasks.transition(withHistory.taskId, 'interrupted');
  await orch.resume(withHistory.taskId);
  for (let i = 0; i < 40 && questions.length === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 25));
  assert.match(questions[0] ?? '', /^继续上次执行/, '有历史时不重发原任务');
  assert.doesNotMatch(questions[0] ?? '', /^原始任务/, '避免从头重做');

  questions.length = 0;
  const fresh = tasks.create({ prompt: '从未执行的任务', permissionPreset: 'workspace-write', workspaceRoot: workspace, executionEngine: 'single-tool-loop/v1' });
  tasks.transition(fresh.taskId, 'planning');
  tasks.transition(fresh.taskId, 'interrupted');
  await orch.resume(fresh.taskId);
  for (let i = 0; i < 40 && questions.length === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 25));
  assert.match(questions[0] ?? '', /^从未执行的任务/, '没有历史时必须给原任务');
});
