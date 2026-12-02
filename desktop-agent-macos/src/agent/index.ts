import { randomUUID } from 'node:crypto';
import { buildEvidenceLedger } from '../shared/engineering-evidence';
import { planEvidenceKinds } from '../shared/verification-evidence';
import { verifyExecution } from './verification';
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
import { openDb } from './db';
import { assertGrant } from './policy';
import { localCapabilities, type AskUserInput, type AskUserOutcome, type LocalStepOutcome } from './local-plugins';
import { needsApproval, previewArgs, riskOf } from './step-approval';
import { buildEffectiveExecution } from './effective-args';
import { resolveExpectedHashReference } from './tools/expected-hash';
import { redactSecrets, type EffectiveExecution } from '../shared/redact';
import { redactComputerArgs } from './computer/types';
import {
  PlanSchema,
  TaskGrantSchema,
  type AgentPlan,
  type ExecutionReport,
  type StepApprovalMode,
  type StepResult,
  type TaskGrant
} from '../shared/contracts';
import type { CliAgentConfig } from '../shared/cli-agents';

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
/** 每份计划最多问 3 次：再多就是在拿提问拖住计划。 */
const MAX_QUESTIONS_PER_TASK = 3;
const questionCounts = new Map<string, number>();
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
  const used = questionCounts.get(taskId) ?? 0;
  if (used >= MAX_QUESTIONS_PER_TASK) {
    return Promise.resolve({ answered: false, reason: 'budget' });
  }
  questionCounts.set(taskId, used + 1);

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
    cancelled.add(message.taskId);
    // 取消不只是「下一次循环别再执行」：正在跑的 CLI 进程组也要真的停。
    cancelCliRuns(message.taskId);
    rejectPending(message.taskId, '任务已取消，这一步没有执行');
    rejectPendingQuestions(message.taskId, 'cancelled');
    // 主进程要等这个回执才改「已暂停/已取消」。有步骤正在跑时，回执要等
    // 这一步真正收尾（工具已中断并回报）后再发，不能只确认「请求收到了」。
    if (!activeSteps.has(message.taskId)) ackCancel(message.taskId);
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

  if (message.type === 'task.run') {
    const request = message as {
      taskId: string;
      plan: unknown;
      grant: unknown;
      dbPath: string;
      disabledCapabilities?: unknown;
      cliAgents?: unknown;
    };
    // 开关从主进程随每次执行下发（Runtime 自己读不到 userData）。缺字段
    // 表示全部启用，老计划、老验收脚本因此不用改。
    localCapabilities.setDisabled(request.disabledCapabilities ?? []);
    void runTask(request);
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

async function runTask(message: {
  taskId: string;
  plan: unknown;
  grant: unknown;
  dbPath: string;
  cliAgents?: unknown;
}) {
  const { taskId, dbPath } = message;
  const extra = message as { roundId?: string; planId?: string };
  let db: ReturnType<typeof openDb> | null = null;
  // Hoisted so a failure report can still name the round and plan when they are
  // known, instead of always reporting empty ids.
  let roundId = extra.roundId ?? '';
  let planId = extra.planId ?? '';

  try {
    // --- validate -------------------------------------------------------
    const plan = PlanSchema.parse(message.plan) as AgentPlan;
    const grant = TaskGrantSchema.parse(message.grant) as TaskGrant;
    const conversationId = (message as { conversationId?: unknown }).conversationId;
    activeScope = {
      taskId,
      ...(typeof conversationId === 'string' && conversationId ? { conversationId } : {})
    };

    if (grant.taskId !== taskId) throw new Error('授权凭据与任务不匹配');
    if (!grant.rootDir) throw new Error('授权缺少根目录');
    if (grant.approvalPolicy !== 'ask') throw new Error('授权审批策略无效');
    if (plan.taskId !== taskId) throw new Error('计划与任务不匹配');
    if (plan.steps.length > grant.maxSteps) throw new Error('步骤数超过授权上限');

    const usedTools = [...new Set(plan.steps.map(step => step.tool))];
    for (const tool of usedTools) {
      if (!grant.allowedTools.includes(tool)) throw new Error(`未授权工具：${tool}`);
    }
    for (const step of plan.steps) assertGrant(grant, step.tool, plan.steps.length);

    // A report has to be attributable to the plan that was approved, so both ids
    // must exist before anything runs. The round can be taken from the plan it
    // came from; the plan id cannot be invented, and a report without it is
    // rejected by the caller — better to fail here than after doing the work.
    if (extra.roundId && extra.roundId.length > 0) roundId = extra.roundId;
    else roundId = plan.roundId;
    if (!planId) throw new Error('执行请求缺少 planId，无法将结果归属到已批准的计划');
    if (roundId !== plan.roundId) throw new Error('执行请求的 roundId 与计划不匹配');

    // --- execute --------------------------------------------------------
    db = openDb(dbPath);
    const now = Date.now();
    db.insertTask({ id: taskId, title: plan.title, status: 'RUNNING', created_at: now, updated_at: now });
    db.insertGrant({ task_id: taskId, grant_json: JSON.stringify(grant), expires_at: grant.expiresAt });
    port.postMessage({ type: 'task.started', at: Date.now(), taskId });

    const results: StepResult[] = [];
    const errors: ExecutionReport['errors'] = [];
    let aborted = false;
    const approvalMode: StepApprovalMode = grant.stepApproval ?? 'mutating';
    const total = plan.steps.length;
    // 同一份快照既用于审批卡展开参数，也用于真正执行；两边必须一致。
    const cliConfigs: CliAgentConfig[] = Array.isArray(message.cliAgents)
      ? (message.cliAgents as CliAgentConfig[]).filter(
          item => item && typeof item.id === 'string' && typeof item.command === 'string'
        )
      : [];
    // 检查点续跑（M2-2）：主进程已经核对过「这一步上一轮真跑成功了」，这里只负责
    // 不再跑第二遍。只接受命中当前计划步骤 id 的项——拿一份旧步骤清单来跳过，
    // 等于把本轮该做的步骤静默吞掉。
    const planStepIds = new Set(plan.steps.map(step => step.id));
    const reused = new Map<string, { checkpointId?: string; executedAt: number }>();
    const reusedInput = (message as { reusedSteps?: unknown }).reusedSteps;
    if (Array.isArray(reusedInput)) {
      for (const item of reusedInput as Array<{ stepId?: unknown; checkpointId?: unknown; executedAt?: unknown }>) {
        const stepId = typeof item?.stepId === 'string' ? item.stepId : '';
        if (!stepId || !planStepIds.has(stepId)) continue;
        reused.set(stepId, {
          ...(typeof item.checkpointId === 'string' && item.checkpointId ? { checkpointId: item.checkpointId } : {}),
          executedAt: typeof item.executedAt === 'number' ? item.executedAt : 0
        });
      }
    }

    for (const [index, step] of plan.steps.entries()) {
      const resolvedArgs = resolveExpectedHashReference(
        step.args as Record<string, unknown>,
        results
      );
      const recordedArgs = (step.tool.startsWith('computer.')
        ? redactComputerArgs(resolvedArgs as typeof step.args)
        : resolvedArgs) as typeof step.args;
      if (cancelled.has(taskId)) {
        aborted = true;
        results.push({ stepId: step.id, tool: step.tool, status: 'skipped', verified: false, durationMs: 0, error: '任务已取消', args: recordedArgs });
        continue;
      }

      const reuse = reused.get(step.id);
      if (reuse) {
        // 不写 RUNNING 步骤流水：这一步本轮确实没有执行；它的执行事实留在上一份报告里。
        results.push({
          stepId: step.id,
          tool: step.tool,
          status: 'skipped',
          verified: false,
          durationMs: 0,
          args: recordedArgs,
          reusedFrom: { checkpointId: reuse.checkpointId ?? '', executedAt: reuse.executedAt }
        });
        port.postMessage({
          type: 'step.reused',
          at: Date.now(),
          taskId,
          stepId: step.id,
          tool: step.tool,
          ...(roundId ? { roundId } : {}),
          ...(reuse.checkpointId ? { checkpointId: reuse.checkpointId } : {}),
          executedAt: reuse.executedAt
        });
        continue;
      }

      // 逐次审批：在「这一步真的动手」之前问，而不是在整份计划提交时问。
      // 用户这时能看到前几步的真实结果与这一刀的参数，判断依据比批准整份计划多。
      if (needsApproval(step.tool, approvalMode)) {
        const risk = riskOf(step.tool);
        const decision = await waitForApproval({
          taskId,
          stepId: step.id,
          tool: step.tool,
          index: index + 1,
          total,
          // 参数预览也可能含用户粘进来的 Key，先脱敏再给界面。
          argsPreview: redactSecrets(previewArgs(recordedArgs)),
          risk,
          effective: buildEffectiveExecution({
            tool: step.tool,
            args: recordedArgs as unknown as Record<string, unknown>,
            grant,
            cliAgents: cliConfigs,
            risk
          })
        });

        if (!decision.approved) {
          const reason = decision.reason ?? '用户拒绝执行这一步';
          const journalId = `${taskId}:${step.id}:${randomUUID()}`;
          db.insertStep({
            id: journalId,
            task_id: taskId,
            step_id: step.id,
            round_id: roundId,
            plan_id: planId,
            call_id: step.id,
            tool: step.tool,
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
          // 用户主动取消时状态是 cancelled，不该再算成「执行失败」。
          const isCancel = cancelled.has(taskId);
          if (isCancel) aborted = true;
          results.push({
            stepId: step.id,
            tool: step.tool,
            status: isCancel ? 'skipped' : 'failed',
            verified: false,
            durationMs: 0,
            error: reason
          });
          errors.push({ stepId: step.id, code: 'STEP_REJECTED', message: reason });
          port.postMessage({
            type: 'step.failed',
            at: Date.now(),
            taskId,
            stepId: step.id,
            tool: step.tool,
            error: reason,
            args: recordedArgs,
            durationMs: 0
          });
          break;
        }
      }

      const stepStarted = Date.now();
      const journalId = `${taskId}:${step.id}:${randomUUID()}`;
      // 派发意图必须先于工具和 step.started 落库：进程在这之后被杀，
      // 主事件流什么都看不到，但恢复仍能知道「这一步打算做什么、用什么授权」。
      db.insertStep({
        id: journalId,
        task_id: taskId,
        step_id: step.id,
        round_id: roundId,
        plan_id: planId,
        call_id: step.id,
        tool: step.tool,
        args_json: JSON.stringify(recordedArgs),
        status: 'RUNNING',
        permission_preset: grant.permissionPreset,
        root_dir: grant.rootDir,
        grant_version: grant.grantVersion,
        approval_mode: approvalMode,
        started_at: stepStarted
      });
      port.postMessage({ type: 'step.started', at: Date.now(), taskId, stepId: step.id, tool: step.tool, args: recordedArgs });
      activeSteps.add(taskId);

      try {
        // 能力插件是唯一的分派入口：宿主不认识任何具体工具，未装载与已停用
        // 都由注册表明确报错。退出码算不算失败、写文件要不要回读，由插件自己
        // 在 LocalStepOutcome 里交代。
        const outcome = await localCapabilities.execute<LocalStepOutcome>(step.tool, resolvedArgs, {
          grant,
          ask: (input: AskUserInput) => askUser(taskId, step.id, input),
          callMain,
          stepId: step.id,
          isCancelled: () => cancelled.has(taskId),
          // 配置由主进程下发；Runtime 只按 id 找，不接受模型指定可执行文件。
          cliAgents: cliConfigs
        });
        const { result, verified, failure: stepFailure } = outcome;

        const durationMs = Date.now() - stepStarted;
        if (stepFailure) {
          results.push({ stepId: step.id, tool: step.tool, status: 'failed', verified: true, result, error: stepFailure, durationMs, args: recordedArgs });
          errors.push({ stepId: step.id, code: outcome.errorCode, message: stepFailure });
          db.updateStep(journalId, { status: 'FAILED', verified: true, error: stepFailure, finished_at: Date.now() });
          port.postMessage({ type: 'step.failed', at: Date.now(), taskId, stepId: step.id, tool: step.tool, error: stepFailure, args: recordedArgs, durationMs });
          break;
        }
        results.push({ stepId: step.id, tool: step.tool, status: 'completed', verified, result, durationMs, args: recordedArgs });
        db.updateStep(journalId, { status: 'COMPLETED', verified, result_json: JSON.stringify(result), finished_at: Date.now() });
        port.postMessage({ type: 'step.completed', at: Date.now(), taskId, stepId: step.id, tool: step.tool, result, durationMs });
      } catch (error) {
        const messageText = error instanceof Error ? error.message : String(error);
        const durationMs = Date.now() - stepStarted;
        results.push({ stepId: step.id, tool: step.tool, status: 'failed', verified: false, error: messageText, durationMs, args: recordedArgs });
        errors.push({ stepId: step.id, code: errorCode(error), message: messageText });
        db.updateStep(journalId, { status: 'FAILED', verified: false, error: messageText, finished_at: Date.now() });
        port.postMessage({ type: 'step.failed', at: Date.now(), taskId, stepId: step.id, tool: step.tool, error: messageText, args: recordedArgs, durationMs });
        break; // Stop the plan; the planner decides whether to retry.
      } finally {
        activeSteps.delete(taskId);
        // 步骤已经收尾：此刻才可以说「在途工具已终止」，主进程据此落最终状态。
        if (cancelled.has(taskId)) ackCancel(taskId);
      }
    }

    const executed = results.filter(item => item.status === 'completed');
    const failed = results.filter(item => item.status === 'failed');

    const status: ExecutionReport['status'] = aborted
      ? 'cancelled'
      : failed.length > 0
        ? executed.length > 0
          ? 'partial'
          : 'failed'
        : 'completed';

    // 证据账本从真实步骤结果里抽，不重新描述一遍执行过程：文件读没读到、
    // 命令退出码是什么，都以这里为准。抽不出可核对事实的步骤不记。
    questionCounts.delete(taskId);
    const argsById = new Map(plan.steps.map(step => [
      step.id,
      step.tool.startsWith('computer.') ? redactComputerArgs(step.args) : step.args
    ]));
    const ledger = buildEvidenceLedger(
      results.map(item => ({
        tool: item.tool,
        args: argsById.get(item.stepId),
        result: item.result,
        status: item.status
      }))
    );

    const verification = verifyExecution(results, { plannedKinds: planEvidenceKinds(plan.steps) });
    const report: ExecutionReport = {
      protocol: 'desktop-agent/v1',
      type: 'execution_report',
      taskId,
      roundId: roundId,
      planId,
      status,
      results,
      errors,
      nextAction: status === 'completed' ? 'continue' : 'stop',
      createdAt: Date.now(),
      verification,
      ...(ledger.refs.length > 0 ? { evidence: ledger } : {})
    };

    db.updateTask(taskId, { status: status.toUpperCase(), updated_at: Date.now() });
    port.postMessage({ type: 'task.report', taskId, report });
    cancelled.delete(taskId);
    ackedCancels.delete(taskId);
  } catch (error) {
    const messageText = error instanceof Error ? error.message : String(error);
    const report: ExecutionReport = {
      protocol: 'desktop-agent/v1',
      type: 'execution_report',
      taskId,
      roundId,
      planId,
      status: 'failed',
      results: [],
      errors: [{ code: errorCode(error), message: messageText }],
      nextAction: 'stop',
      createdAt: Date.now()
    };
    port.postMessage({ type: 'task.report', taskId, report });
  } finally {
    db?.close();
  }
}
