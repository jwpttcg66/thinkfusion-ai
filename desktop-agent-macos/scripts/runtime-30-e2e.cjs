/**
 * 30 步真实 Runtime 故障注入（LT-P6-04 真机部分）。
 *
 * 执行链已改为单工具 IPC：这里连续调用 runTool 30 次，再按真实结果构造
 * ExecutionReport。目标不变：
 * - 第一组：28 次真实写文件 + 1 次读回 + 1 次读不存在文件；
 * - 第二组：30 次真实写文件，全部成功；
 * - 用真实报告跑一次副作用核对。
 *
 * 运行：
 *   npm run build:test
 *   ./node_modules/.bin/electron scripts/runtime-30-e2e.cjs
 */
const { app } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const here = __dirname;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-runtime-30-'));
const workspace = path.join(root, 'workspace');
fs.mkdirSync(workspace, { recursive: true });

function grantOf(taskId) {
  return {
    taskId,
    permissionPreset: 'workspace-write',
    approvalPolicy: 'ask',
    rootDir: workspace,
    allowedTools: ['fs.writeFile', 'fs.readFile'],
    expiresAt: Date.now() + 10 * 60 * 1000,
    maxSteps: 30,
    stepApproval: 'off'
  };
}

const failureSteps = [];
for (let index = 1; index <= 28; index += 1) {
  failureSteps.push({
    id: `write-${index}`,
    tool: 'fs.writeFile',
    args: { path: `step-${String(index).padStart(2, '0')}.txt`, content: `step ${index}` }
  });
}
failureSteps.push({ id: 'read-back', tool: 'fs.readFile', args: { path: 'step-28.txt' } });
failureSteps.push({ id: 'missing-read', tool: 'fs.readFile', args: { path: 'does-not-exist.txt' } });

const successSteps = Array.from({ length: 30 }, (_, index) => ({
  id: `ok-${index + 1}`,
  tool: 'fs.writeFile',
  args: { path: `ok-${String(index + 1).padStart(2, '0')}.txt`, content: `ok ${index + 1}` }
}));

async function runSteps(runTool, taskId, roundId, planId, steps, dbPath) {
  const results = [];
  const errors = [];
  const grant = grantOf(taskId);
  for (const [index, step] of steps.entries()) {
    const callId = `${taskId}-call-${index + 1}`;
    let outcome;
    try {
      outcome = await runTool({
        taskId,
        runId: planId,
        roundId,
        callId,
        tool: step.tool,
        args: step.args,
        grant,
        dbPath,
        timeoutMs: 60_000
      });
    } catch (error) {
      outcome = { ok: false, error: error instanceof Error ? error.message : String(error), errorCode: 'TOOL_ERROR' };
    }
    const status = outcome.ok ? (outcome.status === 'cancelled' ? 'skipped' : 'completed') : 'failed';
    results.push({
      stepId: step.id,
      tool: step.tool,
      status,
      verified: outcome.verified === true,
      durationMs: outcome.durationMs ?? 0,
      args: step.args,
      ...(outcome.result !== undefined ? { result: outcome.result } : {}),
      ...(outcome.error ? { error: outcome.error } : {})
    });
    if (!outcome.ok) {
      errors.push({ stepId: step.id, code: outcome.errorCode ?? 'TOOL_ERROR', message: outcome.error ?? '工具执行失败' });
      break;
    }
  }
  const completed = results.filter(item => item.status === 'completed').length;
  const failed = results.filter(item => item.status === 'failed').length;
  return {
    protocol: 'desktop-agent/v1',
    type: 'execution_report',
    taskId,
    roundId,
    planId,
    status: failed > 0 ? (completed > 0 ? 'partial' : 'failed') : 'completed',
    results,
    errors,
    nextAction: failed > 0 ? 'stop' : 'continue',
    createdAt: Date.now()
  };
}

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  try {
    const { runTool } = require(path.join(here, '../out-test/main/agent-manager.js'));
    const { recoverTaskContext } = require(path.join(here, '../out-test/main/context/recovery/task-recovery.js'));

    const failureTaskId = 'runtime-30-failure';
    const failure = await runSteps(
      runTool,
      failureTaskId,
      'round-failure',
      'plan-failure',
      failureSteps,
      path.join(root, 'failure-journal.db')
    );

    const successTaskId = 'runtime-30-success';
    const success = await runSteps(
      runTool,
      successTaskId,
      'round-success',
      'plan-success',
      successSteps,
      path.join(root, 'success-journal.db')
    );

    const written = fs.readdirSync(workspace).filter(name => name.endsWith('.txt')).length;
    const sample = fs.readFileSync(path.join(workspace, 'step-28.txt'), 'utf8');
    const okSample = fs.readFileSync(path.join(workspace, 'ok-30.txt'), 'utf8');

    const recovered = await recoverTaskContext({
      taskId: failureTaskId,
      title: '30 步真实 Runtime 验收',
      userPrompt: '30 步',
      status: 'interrupted',
      permissionPreset: 'workspace-write',
      workspaceRoot: workspace,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      maxRounds: 20,
      maxSteps: 30,
      timeoutMs: 1000
    }, [failure, success], {
      store: { find: async () => null },
      archive: { verify: async () => false }
    });

    const result = {
      failure: {
        status: failure.status,
        results: failure.results.length,
        completed: failure.results.filter(item => item.status === 'completed').length,
        failed: failure.results.filter(item => item.status === 'failed').length,
        errorCode: failure.errors[0]?.code,
        failedStep: failure.errors[0]?.stepId
      },
      success: {
        status: success.status,
        results: success.results.length,
        completed: success.results.filter(item => item.status === 'completed').length,
        failed: success.results.filter(item => item.status === 'failed').length
      },
      files: { written, sample, okSample },
      recovery: {
        status: recovered.status,
        applied: recovered.ledger.applied,
        missing: recovered.ledger.missing,
        needsReconciliation: recovered.ledger.needsReconciliation
      }
    };
    console.log(`RUNTIME_30_RESULT=${JSON.stringify(result)}`);
    const pass = failure.status === 'partial'
      && failure.results.length === 30
      && failure.results.filter(item => item.status === 'completed').length === 29
      && failure.results.filter(item => item.status === 'failed').length === 1
      && success.status === 'completed'
      && success.results.filter(item => item.status === 'completed').length === 30
      && written === 58
      && sample === 'step 28'
      && okSample === 'ok 30'
      && recovered.ledger.applied >= 50;
    app.exit(pass ? 0 : 1);
  } catch (error) {
    console.error('RUNTIME_30_ERROR', error && error.stack ? error.stack : error);
    app.exit(2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
