import { randomUUID } from 'node:crypto';
import {
  attachTerminal,
  closeAllTerminals,
  closeTerminal,
  listTerminals,
  openProgram,
  resizeTerminal,
  sendTerminal,
  subscribeTerminal
} from './tools/terminal';
import { cancelAllCliRuns, cancelCliRuns, cliProcessEnv } from './tools/cli-agent';
import { cancelTaskJobs } from './tools/jobs';
import { openDb } from './db';
import { assertGrant } from './policy';
import { localCapabilities, type AskUserInput, type AskUserOutcome, type LocalStepOutcome } from './local-plugins';
import { needsApproval, previewArgs, riskOf } from './step-approval';
import { buildEffectiveExecution } from './effective-args';
import { redactSecrets, type EffectiveExecution } from '../shared/redact';
import { redactComputerArgs } from './computer/types';
import {
  TaskGrantSchema,
  type StepApprovalMode,
  type TaskGrant
} from '../shared/contracts';
import type { CliAgentConfig } from '../shared/cli-agents';
import { canonicalToolName, checkToolArguments, type ToolCallStatus } from '../shared/tool-call';

const port = process.parentPort;

// 应用退出或 Runtime 被杀时收掉所有 pty：不把交互式 shell 留在后台。
process.on('exit', () => {
  cancelAllCliRuns();
  for (const unsubscribe of terminalSubscriptions.values()) unsubscribe();
  terminalSubscriptions.clear();
  closeAllTerminals();
});
process.on('SIGTERM', () => {
  cancelAllCliRuns();
  closeAllTerminals();
  process.exit(0);
});
if (!port) throw new Error('Agent must run as Electron UtilityProcess');

/** Tasks the user cancelled while a plan was executing. */
const cancelled = new Set<string>();
/** 有工具正在执行的任务：取消回执要等这一步真正收尾后再发。 */
const activeSteps = new Set<string>();
const ackedCancels = new Set<string>();

function ackCancel(taskId: string) {
  if (ackedCancels.has(taskId)) return;
  ackedCancels.add(taskId);
  port!.postMessage({ type: 'task.cancel.ack', taskId, at: Date.now() });
}

/** 界面 attach 过的终端 → 取消订阅。关会话或 Runtime 退出时必须断开。 */
const terminalSubscriptions = new Map<string, () => void>();

/**
 * 逐次审批的等待表。
 *
 * key 是 `taskId:stepId`：题面里两个 id 都来自已批准的计划，Runtime 自己生成
 * 不了，所以这里的 key 不会被伪造。
 */
type ApprovalDecision = { approved: boolean; reason?: string };
const approvalWaiters = new Map<string, (decision: ApprovalDecision) => void>();

/**
 * 等用户点头的上限。
 *
 * 到点按**拒绝**处理，不是放行：一个已经关掉窗口、去开会的人不该因为「没回话」
 * 就让一条命令跑出去。超时原因会写进报告，用户回来能看到为什么停在这儿。
 */
const STEP_APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;

function approvalKey(taskId: string, stepId: string): string {
  return `${taskId}:${stepId}`;
}

/**
 * 执行中提问的等待表。与逐次审批同一套 key：两个 id 都来自已批准的计划，
 * Runtime 自己伪造不了。
 */
const questionWaiters = new Map<string, (outcome: AskUserOutcome) => void>();

/**
 * 只读主进程能力的等待表。key 是 Runtime 自己生成的 requestId，
 * 主进程原样带回，不会被伪造。
 */
const mainCallWaiters = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
let mainCallSeq = 0;
/** 当前执行的会话与任务；只读桥用它定位目标、任务板与定时任务。 */
let activeScope: { taskId?: string; conversationId?: string } = {};

function callMain(id: string, args: unknown, timeoutMs = 30_000): Promise<unknown> {
  mainCallSeq += 1;
  const requestId = `${Date.now()}-${mainCallSeq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      mainCallWaiters.delete(requestId);
      reject(new Error(`主进程能力 ${id} 超时（${timeoutMs}ms）没有回复`));
    }, timeoutMs);
    mainCallWaiters.set(requestId, {
      resolve: value => {
        clearTimeout(timer);
        mainCallWaiters.delete(requestId);
        resolve(value);
      },
      reject: error => {
        clearTimeout(timer);
        mainCallWaiters.delete(requestId);
        reject(error);
      }
    });
    port.postMessage({
      type: 'main.call.request',
      at: Date.now(),
      requestId,
      id,
      args,
      ...(activeScope.taskId ? { taskId: activeScope.taskId } : {}),
      ...(activeScope.conversationId ? { conversationId: activeScope.conversationId } : {})
    });
  });
}
/** 单次提问的等待上限；提问次数不设固定上限，由用户与计划自己决定是否还要问。 */
const QUESTION_TIMEOUT_MS = 10 * 60 * 1000;

function rejectPendingQuestions(taskId: string, reason: AskUserOutcome['reason'] = 'cancelled') {
  for (const [key, resolve] of questionWaiters) {
    if (!key.startsWith(`${taskId}:`)) continue;
    questionWaiters.delete(key);
    resolve({ answered: false, reason });
  }
}

function askUser(
  taskId: string,
  stepId: string,
  input: AskUserInput
): Promise<AskUserOutcome> {
  const key = approvalKey(taskId, stepId);
  const expiresAt = Date.now() + Math.min(input.timeoutMs ?? QUESTION_TIMEOUT_MS, QUESTION_TIMEOUT_MS);
  return new Promise<AskUserOutcome>(resolve => {
    const timer = setTimeout(() => {
      questionWaiters.delete(key);
      resolve({ answered: false, reason: 'timeout' });
    }, Math.max(1000, expiresAt - Date.now()));

    questionWaiters.set(key, outcome => {
      clearTimeout(timer);
      questionWaiters.delete(key);
      resolve(outcome);
    });

    port.postMessage({
      type: 'step.question',
      at: Date.now(),
      taskId,
      stepId,
      tool: 'ask.user',
      question: input.question,
      ...(input.options ? { options: input.options } : {}),
      ...(input.allowFreeText === undefined ? {} : { allowFreeText: input.allowFreeText }),
      expiresAt
    });
  });
}

/** 拒绝某个任务所有还在等的步骤（用户点了取消）。 */
function rejectPending(taskId: string, reason: string) {
  for (const [key, resolve] of approvalWaiters) {
    if (!key.startsWith(`${taskId}:`)) continue;
    approvalWaiters.delete(key);
    resolve({ approved: false, reason });
  }
}

/** 等到用户答复，或者等到超时（按拒绝处理）。 */
function waitForApproval(input: {
  taskId: string;
  stepId: string;
  tool: string;
  index: number;
  total: number;
  argsPreview: string;
  risk: 'read' | 'write' | 'danger';
  /** 展开后的最终有效参数；老调用方不带也能显示卡片。 */
  effective?: EffectiveExecution;
}): Promise<ApprovalDecision> {
  const key = approvalKey(input.taskId, input.stepId);
  return new Promise<ApprovalDecision>(resolve => {
    const timer = setTimeout(() => {
      approvalWaiters.delete(key);
      resolve({ approved: false, reason: '等待确认超时（5 分钟无答复），这一步没有执行' });
    }, STEP_APPROVAL_TIMEOUT_MS);

    approvalWaiters.set(key, decision => {
      clearTimeout(timer);
      approvalWaiters.delete(key);
      resolve(decision);
    });

    port.postMessage({
      type: 'step.approval',
      at: Date.now(),
      taskId: input.taskId,
      stepId: input.stepId,
      tool: input.tool,
      index: input.index,
      total: input.total,
      argsPreview: input.argsPreview,
      risk: input.risk,
      ...(input.effective ? { effective: input.effective } : {}),
      expiresAt: Date.now() + STEP_APPROVAL_TIMEOUT_MS
    });
  });
}

port.on('message', (event: { data: unknown }) => {
  const message = event.data as { type?: string; taskId?: string; stepId?: string } | null;
  if (!message || typeof message !== 'object') return;

  if (message.type === 'task.cancel' && typeof message.taskId === 'string') {
    const taskId = message.taskId;
    cancelled.add(taskId);
    // 取消不只是「下一次循环别再执行」：正在跑的 CLI 进程组也要真的停。
    cancelCliRuns(taskId);
    // 后台作业是 detached 的，任务取消也必须收掉；它没有 pending 工具调用时
    // 仍可能正在跑构建或测试并继续写文件。
    const jobsStopped = cancelTaskJobs(taskId).catch(() => undefined);
    rejectPending(taskId, '任务已取消，这一步没有执行');
    rejectPendingQuestions(taskId, 'cancelled');
    // 主进程要等这个回执才改「已暂停/已取消」。有步骤正在跑时，回执要等
    // 这一步真正收尾（工具已中断并回报）后再发，不能只确认「请求收到了」。
    if (!activeSteps.has(taskId)) {
      void jobsStopped.finally(() => ackCancel(taskId));
    }
    return;
  }

  if (message.type === 'task.reset' && typeof message.taskId === 'string') {
    cancelled.delete(message.taskId);
    ackedCancels.delete(message.taskId);
    return;
  }

  if (message.type === 'terminal.request') {
    const request = message as { requestId?: string; op?: string; args?: Record<string, unknown> };
    const requestId = String(request.requestId ?? '');
    const op = String(request.op ?? '');
    const args = (request.args ?? {}) as Record<string, unknown>;
    const reply = (payload: { ok: boolean; result?: unknown; error?: string }) =>
      port!.postMessage({ type: 'terminal.result', requestId, ...payload });
    try {
      const sessionId = typeof args.sessionId === 'string' ? args.sessionId : '';
      if (op === 'attach') {
        const attach = attachTerminal(sessionId);
        if (!terminalSubscriptions.has(sessionId)) {
          terminalSubscriptions.set(
            sessionId,
            subscribeTerminal(sessionId, chunk => {
              port!.postMessage({
                type: 'terminal.data',
                sessionId: chunk.sessionId,
                data: chunk.data,
                dropped: chunk.dropped,
                exited: chunk.exited,
                ...(chunk.exitCode === undefined ? {} : { exitCode: chunk.exitCode })
              });
            })
          );
        }
        reply({ ok: true, result: attach });
        return;
      }
      if (op === 'write') {
        reply({ ok: true, result: sendTerminal(sessionId, String(args.data ?? ''), false) });
        return;
      }
      if (op === 'resize') {
        reply({ ok: true, result: resizeTerminal(sessionId, Number(args.cols), Number(args.rows)) });
        return;
      }
      if (op === 'close') {
        terminalSubscriptions.get(sessionId)?.();
        terminalSubscriptions.delete(sessionId);
        const closed = closeTerminal(sessionId);
        // 通知界面这个会话已经结束：面板立刻退出，不再拿死 id 去 attach。
        port!.postMessage({ type: 'terminal.ended', sessionId });
        reply({ ok: true, result: closed });
        return;
      }
      if (op === 'list') {
        reply({ ok: true, result: listTerminals() });
        return;
      }
      if (op === 'open-cli') {
        const command = typeof args.command === 'string' ? args.command : '';
        if (!command) throw new Error('打开 CLI 终端缺少可执行文件');
        const cwd = typeof args.cwd === 'string' && args.cwd ? args.cwd : process.env.HOME ?? process.cwd();
        const argv = Array.isArray(args.args)
          ? args.args.filter((item): item is string => typeof item === 'string')
          : [];
        const env = cliProcessEnv({
          envAllowlist: Array.isArray(args.envAllowlist)
            ? args.envAllowlist.filter((item): item is string => typeof item === 'string')
            : []
        });
        reply({ ok: true, result: openProgram({ file: command, args: argv, cwd, env }) });
        return;
      }
      reply({ ok: false, error: `不支持的终端操作：${op}` });
    } catch (error) {
      reply({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  if (message.type === 'main.call.result' && typeof (message as { requestId?: unknown }).requestId === 'string') {
    const raw = message as { requestId: string; ok?: unknown; result?: unknown; error?: unknown };
    const waiter = mainCallWaiters.get(raw.requestId);
    if (!waiter) return;
    if (raw.ok === true) waiter.resolve(raw.result);
    else waiter.reject(new Error(typeof raw.error === 'string' ? raw.error : '主进程能力执行失败'));
    return;
  }

  if (message.type === 'step.answer.result' && typeof message.taskId === 'string') {
    const key = approvalKey(message.taskId, String(message.stepId ?? ''));
    const resolve = questionWaiters.get(key);
    if (!resolve) return;
    questionWaiters.delete(key);
    const raw = message as { answer?: unknown; cancelled?: unknown; optionIndex?: unknown };
    if (raw.cancelled === true) {
      resolve({ answered: false, reason: 'cancelled' });
      return;
    }
    const value = typeof raw.answer === 'string' ? raw.answer : '';
    resolve({
      answered: true,
      value,
      ...(typeof raw.optionIndex === 'number' ? { optionIndex: raw.optionIndex } : {})
    });
    return;
  }

  if (message.type === 'step.approval.result' && typeof message.taskId === 'string') {
    const key = approvalKey(message.taskId, String(message.stepId ?? ''));
    const resolve = approvalWaiters.get(key);
    if (!resolve) return;
    approvalWaiters.delete(key);
    const approved = (message as { approved?: unknown }).approved === true;
    const reason = (message as { reason?: unknown }).reason;
    resolve({ approved, reason: typeof reason === 'string' ? reason : undefined });
    return;
  }

  if (message.type === 'tool.run') {
    const request = message as {
      taskId: string;
      runId: string;
      roundId: string;
      callId: string;
      tool: string;
      args: unknown;
      grant: unknown;
      dbPath: string;
      requestId: string;
      disabledCapabilities?: unknown;
      cliAgents?: unknown;
    };
    localCapabilities.setDisabled(request.disabledCapabilities ?? []);
    void runSingleTool(request);
  }
});

function errorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('授权')) return 'GRANT_INVALID';
  if (message.includes('未授权工具')) return 'TOOL_NOT_ALLOWED';
  if (message.includes('路径')) return 'PATH_DENIED';
  if (message.includes('不存在')) return 'NOT_FOUND';
  if (message.includes('超过')) return 'LIMIT_EXCEEDED';
  return 'TOOL_ERROR';
}

/**
 * 执行一次已授权的工具调用。
 *
 * 这是新执行原子的 Runtime 半边：只接受一个工具、一份业务参数和一份授权，
 * 不接收整份计划，也不从模型参数里读取 taskId/grant/终态。审批、Journal、
 * 取消与真实结果仍走现有 localCapabilities。
 */
async function runSingleTool(message: {
  taskId: string;
  runId: string;
  roundId: string;
  callId: string;
  tool: string;
  args: unknown;
  grant: unknown;
  dbPath: string;
  requestId: string;
  cliAgents?: unknown;
}) {
  const { taskId, runId, roundId, callId, requestId } = message;
  let db: ReturnType<typeof openDb> | null = null;
  const reply = (payload: {
    ok: boolean;
    status?: ToolCallStatus;
    result?: unknown;
    verified?: boolean;
    error?: string;
    errorCode?: string;
    durationMs?: number;
  }) => port!.postMessage({
    type: 'tool.result',
    at: Date.now(),
    taskId,
    requestId,
    callId,
    ...payload
  });

  try {
    const canonical = canonicalToolName(message.tool);
    if (!canonical) throw new Error(`未登记的工具：${message.tool}`);
    const checked = checkToolArguments(canonical, message.args);
    if (!checked.ok) throw new Error(checked.error);
    const grant = TaskGrantSchema.parse(message.grant) as TaskGrant;
    if (grant.taskId !== taskId) throw new Error('授权凭据与任务不匹配');
    if (!grant.rootDir) throw new Error('授权缺少根目录');
    if (grant.approvalPolicy !== 'ask') throw new Error('授权审批策略无效');
    assertGrant(grant, canonical, 1);
    if (cancelled.has(taskId)) {
      reply({ ok: false, status: 'cancelled', error: '任务已取消，这一步没有执行', errorCode: 'CANCELLED', durationMs: 0, verified: false });
      return;
    }

    const args = checked.args;
    const recordedArgs = canonical.startsWith('computer.')
      ? (redactComputerArgs(args as never) as Record<string, unknown>)
      : args;
    const approvalMode: StepApprovalMode = grant.stepApproval ?? 'mutating';
    const cliConfigs: CliAgentConfig[] = Array.isArray(message.cliAgents)
      ? (message.cliAgents as CliAgentConfig[]).filter(
          item => item && typeof item.id === 'string' && typeof item.command === 'string'
        )
      : [];
    db = openDb(message.dbPath);
    db.insertGrant({ task_id: taskId, grant_json: JSON.stringify(grant), expires_at: grant.expiresAt });

    if (needsApproval(canonical, approvalMode)) {
      const risk = riskOf(canonical);
      const decision = await waitForApproval({
        taskId,
        stepId: callId,
        tool: canonical,
        index: 1,
        total: 1,
        argsPreview: redactSecrets(previewArgs(recordedArgs as never)),
        risk,
        effective: buildEffectiveExecution({
          tool: canonical,
          args: recordedArgs,
          grant,
          cliAgents: cliConfigs,
          risk
        })
      });
      if (!decision.approved) {
        const reason = decision.reason ?? '用户拒绝执行这一步';
        const status: ToolCallStatus = cancelled.has(taskId) ? 'cancelled' : 'rejected';
        const journalId = `${taskId}:${callId}:${randomUUID()}`;
        db.insertStep({
          id: journalId,
          task_id: taskId,
          step_id: callId,
          round_id: roundId,
          plan_id: runId,
          call_id: callId,
          tool: canonical,
          args_json: JSON.stringify(recordedArgs),
          status: 'FAILED',
          verified: false,
          permission_preset: grant.permissionPreset,
          root_dir: grant.rootDir,
          grant_version: grant.grantVersion,
          approval_mode: approvalMode,
          started_at: Date.now(),
          error: reason,
          finished_at: Date.now()
        });
        port.postMessage({
          type: 'step.failed',
          at: Date.now(),
          taskId,
          stepId: callId,
          callId,
          tool: canonical,
          error: reason,
          args: recordedArgs,
          durationMs: 0,
          rejected: true
        });
        reply({ ok: false, status, error: reason, errorCode: 'STEP_REJECTED', durationMs: 0, verified: false });
        return;
      }
    }

    const journalId = `${taskId}:${callId}:${randomUUID()}`;
    const startedAt = Date.now();
    db.insertStep({
      id: journalId,
      task_id: taskId,
      step_id: callId,
      round_id: roundId,
      plan_id: runId,
      call_id: callId,
      tool: canonical,
      args_json: JSON.stringify(recordedArgs),
      status: 'RUNNING',
      permission_preset: grant.permissionPreset,
      root_dir: grant.rootDir,
      grant_version: grant.grantVersion,
      approval_mode: approvalMode,
      started_at: startedAt
    });
    activeScope = { taskId, ...(activeScope.conversationId ? { conversationId: activeScope.conversationId } : {}) };
    activeSteps.add(taskId);
    port.postMessage({
      type: 'step.started',
      at: Date.now(),
      taskId,
      roundId,
      stepId: callId,
      callId,
      tool: canonical,
      args: recordedArgs
    });

    try {
      const outcome = await localCapabilities.execute<LocalStepOutcome>(canonical, recordedArgs as never, {
        grant,
        ask: (input: AskUserInput) => askUser(taskId, callId, input),
        callMain,
        stepId: callId,
        isCancelled: () => cancelled.has(taskId),
        cliAgents: cliConfigs
      });
      const durationMs = Date.now() - startedAt;
      if (outcome.failure) {
        db.updateStep(journalId, { status: 'FAILED', verified: true, error: outcome.failure, finished_at: Date.now() });
        port.postMessage({
          type: 'step.failed',
          at: Date.now(),
          taskId,
          roundId,
          stepId: callId,
          callId,
          tool: canonical,
          error: outcome.failure,
          // 失败的测试/命令同样要留下真实 stdout、stderr 与退出码；
          // 只有错误摘要无法核对全量测试失败数，也无法从事件层证明
          // `npm test` 与 checkpoint 记录的是同一次事实。
          result: outcome.result,
          args: recordedArgs,
          durationMs
        });
        reply({
          ok: false,
          status: 'failed',
          result: outcome.result,
          error: outcome.failure,
          errorCode: outcome.errorCode,
          durationMs,
          verified: true
        });
        return;
      }
      db.updateStep(journalId, {
        status: 'COMPLETED',
        verified: outcome.verified,
        result_json: JSON.stringify(outcome.result),
        finished_at: Date.now()
      });
      port.postMessage({
        type: 'step.completed',
        at: Date.now(),
        taskId,
        roundId,
        stepId: callId,
        callId,
        tool: canonical,
        result: outcome.result,
        durationMs
      });
      reply({
        ok: true,
        status: 'completed',
        result: outcome.result,
        verified: outcome.verified,
        durationMs
      });
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error);
      const durationMs = Date.now() - startedAt;
      db.updateStep(journalId, { status: 'FAILED', verified: false, error: messageText, finished_at: Date.now() });
      port.postMessage({
        type: 'step.failed',
        at: Date.now(),
        taskId,
        roundId,
        stepId: callId,
        callId,
        tool: canonical,
        error: messageText,
        args: recordedArgs,
        durationMs
      });
      reply({
        ok: false,
        status: cancelled.has(taskId) ? 'cancelled' : 'failed',
        error: messageText,
        errorCode: cancelled.has(taskId) ? 'CANCELLED' : errorCode(error),
        durationMs,
        verified: false
      });
    } finally {
      activeSteps.delete(taskId);
      if (cancelled.has(taskId)) ackCancel(taskId);
    }
  } catch (error) {
    const messageText = error instanceof Error ? error.message : String(error);
    reply({ ok: false, status: 'failed', error: messageText, errorCode: errorCode(error), durationMs: 0, verified: false });
  } finally {
    db?.close();
  }
}
