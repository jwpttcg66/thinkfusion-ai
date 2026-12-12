/**
 * CLI 子任务委派的共享形状（CLI-04）。
 *
 * 边界：
 *
 * 1. 父任务提交的是「一句人话」「源」「权限档」，不提交计划或工具协议；
 * 2. 权限只能收窄，不能超过父任务上限；
 * 3. 结果由父任务按真实证据验收，子任务自报「完成」不算；
 * 4. 父任务取消必须传播到子进程。
 */

import type { CliPermissionPreset } from './cli-events';

export interface CliDelegationRequest {
  /** 父任务 id。 */
  taskId: string;
  /** 交给子任务的说明，逐字发给 CLI。 */
  instruction: string;
  cliId: string;
  /** 省略时继承父任务权限档；高于父任务上限会被拒绝。 */
  permissionPreset?: CliPermissionPreset;
  timeoutMs?: number;
}

export interface CliDelegationView {
  delegationId: string;
  parentTaskId: string;
  cliId: string;
  permissionPreset: CliPermissionPreset;
  instruction: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  startedAt: number;
  endedAt?: number;
  exitCode: number | null;
  cancelled: boolean;
  timedOut: boolean;
  durationMs: number;
  /** 子任务实际工作目录。 */
  workspaceDir: string;
  /** 由应用快照算出的改动路径，不抄 CLI 自报。 */
  changedPaths: string[];
  /** 父任务的验收结论：子任务自报完成不改变它。 */
  verified: boolean;
  /** 验收摘要（为什么通过/未通过）。 */
  summary: string;
  /** 事件里可核对的工具调用数；拿不到记 0 并在摘要里写明。 */
  toolCalls: number;
}
