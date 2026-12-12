/**
 * CLI 子任务委派（CLI-04）。
 *
 * 父任务提交一句说明、一个源、一个权限档；子任务用**独立的 taskId** 走同一个
 * 执行器（配置根与会话因此独立），结果回到父任务。这里只做四件事：
 *
 * 1. 登记活跃子任务，父任务取消时能按 attemptId 传播；
 * 2. 事件重新挂到父任务上——用户在主会话里就能看到子任务真实在做什么；
 * 3. 用应用快照与 `verifyExecution` 给出父任务的验收结论，不采信子任务自报；
 * 4. 返回可核对的视图（改动、退出码、验收摘要、工具调用数）。
 */

import { randomUUID } from 'node:crypto';
import type { AgentEvent } from '../../shared/contracts';
import type { CliNativeEvidence, CliPermissionPreset } from '../../shared/cli-events';
import type { CliDelegationView } from '../../shared/cli-delegation';
import { requestedEvidenceKinds } from '../../shared/verification-evidence';
import { verifyExecution } from '../../agent/verification';
import { cliEvidenceSteps } from './cli-evidence';

/** parentTaskId → 正在跑的 attemptId 集合。 */
const activeChildren = new Map<string, Set<string>>();

function register(parentTaskId: string, attemptId: string): void {
  const set = activeChildren.get(parentTaskId) ?? new Set<string>();
  set.add(attemptId);
  activeChildren.set(parentTaskId, set);
}

function unregister(parentTaskId: string, attemptId: string): void {
  const set = activeChildren.get(parentTaskId);
  if (!set) return;
  set.delete(attemptId);
  if (set.size === 0) activeChildren.delete(parentTaskId);
}

/** 父任务取消：把还在跑的子进程全部停掉，返回真正被终止的数量。 */
export function cancelCliDelegations(
  parentTaskId: string,
  cancel: (attemptId: string) => boolean
): number {
  const set = activeChildren.get(parentTaskId);
  if (!set) return 0;
  let stopped = 0;
  for (const attemptId of [...set]) {
    if (cancel(attemptId)) stopped += 1;
  }
  return stopped;
}

export interface CliDelegationRunInput {
  parentTaskId: string;
  instruction: string;
  cliId: string;
  permissionPreset: CliPermissionPreset;
  permissionCeiling: CliPermissionPreset;
  rootDir: string;
  timeoutMs?: number;
  emit: (event: AgentEvent) => void;
  run: (args: {
    /** 子任务自己的身份：配置根与会话按它隔离。 */
    taskId: string;
    attemptId: string;
    question: string;
    rootDir: string;
    permissionPreset: CliPermissionPreset;
    parentTaskId: string;
    permissionCeiling: CliPermissionPreset;
    timeoutMs?: number;
    emit: (event: AgentEvent) => void;
  }) => Promise<CliNativeEvidence>;
}

export async function runCliDelegation(input: CliDelegationRunInput): Promise<CliDelegationView> {
  const delegationId = `delegation-${randomUUID()}`;
  const attemptId = `attempt-${randomUUID()}`;
  const startedAt = Date.now();
  register(input.parentTaskId, attemptId);
  // 子任务事件挂在父任务上：主会话能看到真实工具调用与退出，而不是一句「子任务完成」。
  const relay = (event: AgentEvent) => {
    try {
      input.emit({ ...event, taskId: input.parentTaskId } as AgentEvent);
    } catch {
      // 观测是旁路，写失败不影响执行。
    }
  };
  input.emit({
    type: 'log',
    at: startedAt,
    taskId: input.parentTaskId,
    level: 'info',
    message: `派发 CLI 子任务 ${delegationId}：${input.cliId} · ${input.permissionPreset} · ${input.rootDir}`
  });

  try {
    const evidence = await input.run({
      taskId: delegationId,
      attemptId,
      question: input.instruction,
      rootDir: input.rootDir,
      permissionPreset: input.permissionPreset,
      parentTaskId: input.parentTaskId,
      permissionCeiling: input.permissionCeiling,
      ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
      emit: relay
    });

    // 父任务验收：用真实工具/命令证据，不看子任务怎么描述自己。
    const steps = cliEvidenceSteps(evidence);
    const verification = verifyExecution(steps, {
      plannedKinds: requestedEvidenceKinds(input.instruction)
    });
    const status: CliDelegationView['status'] = evidence.cancelled
      ? 'cancelled'
      : evidence.timedOut || evidence.exitCode !== 0
        ? 'failed'
        : 'completed';
    const summary = steps.length === 0
      ? '没有可核对的执行证据'
      : `改动 ${String(verification.changedFiles)} 个文件；验收${verification.verified ? '通过' : '未通过'}` +
        `${verification.reasons.length > 0 ? `：${verification.reasons.join('；')}` : ''}`;

    const view: CliDelegationView = {
      delegationId,
      parentTaskId: input.parentTaskId,
      cliId: input.cliId,
      permissionPreset: input.permissionPreset,
      instruction: input.instruction,
      status,
      startedAt,
      endedAt: Date.now(),
      exitCode: evidence.exitCode,
      cancelled: evidence.cancelled,
      timedOut: evidence.timedOut,
      durationMs: evidence.durationMs,
      workspaceDir: evidence.cwd,
      changedPaths: evidence.changedPaths,
      verified: verification.verified,
      summary,
      toolCalls: evidence.toolCalls.length
    };
    input.emit({
      type: 'log',
      at: Date.now(),
      taskId: input.parentTaskId,
      level: view.verified ? 'info' : 'warn',
      message:
        `子任务 ${delegationId} ${status === 'completed' ? '结束' : status === 'cancelled' ? '已取消' : '失败'}：` +
        `退出码 ${String(evidence.exitCode)}，${summary}。改动在 ${evidence.cwd}。`
    });
    return view;
  } finally {
    unregister(input.parentTaskId, attemptId);
  }
}
