/**
 * Runtime 自己的步骤流水（`agent-journal.json`）读取与恢复对账。
 *
 * 主 Journal 只在收到 `step.started/completed` 后才有记录；进程在
 * 「写入意图之后、事件发出之前」被杀，主 Journal 什么都看不到。Runtime
 * 在真正执行工具前先写一条 RUNNING 行，正是补这个窗口的证据：
 *
 * - RUNNING + 文件不存在/仍是写前版本 → 派发前意图，可安全重试；
 * - RUNNING + 文件内容 hash 与意图一致 → 工具已执行但结果未落库，按完成采纳；
 * - RUNNING + 内容对不上/无可核对路径 → 结果未知，挡住自动续跑；
 * - COMPLETED + result_json → 结果已落库、主完成游标未推进，恢复时直接复用。
 *
 * 这里只陈述能核对的事实；读不到或解析不了的文件不会当成「没有执行」。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { StepResult, StoredPlan } from '../../../shared/contracts';
import type { SideEffectLedger } from '../../../shared/context';
import { checksForTool, sideEffectKey } from './side-effect-expectations';

export type AgentJournalStatus = 'RUNNING' | 'COMPLETED' | 'FAILED';

export interface AgentJournalStep {
  journalId: string;
  taskId: string;
  stepId: string;
  roundId?: string;
  planId?: string;
  callId?: string;
  tool: string;
  args: Record<string, unknown>;
  status: AgentJournalStatus;
  result?: unknown;
  error?: string;
  verified?: boolean;
  permissionPreset?: string;
  rootDir?: string;
  grantVersion?: number;
  approvalMode?: string;
  startedAt: number;
  finishedAt?: number;
}

export interface AgentJournalSnapshot {
  steps: AgentJournalStep[];
  /** `missing` 是正常的（新任务/还没跑过），`unreadable` 才是异常。 */
  reason?: 'missing' | 'unreadable';
  error?: string;
}

export interface JournalCompletedStep {
  taskId: string;
  stepId: string;
  roundId?: string;
  planId?: string;
  result: StepResult;
  executedAt: number;
  /** `result`：Runtime 已把结果落库；`content`：文件内容 hash 证明已写出。 */
  evidence: 'result' | 'content';
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function parseArgs(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') return record(parseJson(value));
  return record(value);
}

function stepIdFromRow(row: Record<string, unknown>, taskId: string): string {
  if (typeof row.step_id === 'string' && row.step_id.trim()) return row.step_id.trim();
  const id = typeof row.id === 'string' ? row.id : '';
  const prefix = taskId ? `${taskId}:` : '';
  const rest = prefix && id.startsWith(prefix) ? id.slice(prefix.length) : id;
  return rest.split(':')[0] ?? '';
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function optionalString(key: string, value: unknown): Record<string, string> {
  const text = stringOrUndefined(value);
  return text ? { [key]: text } : {};
}

function optionalNumber(key: string, value: unknown): Record<string, number> {
  const number = numberOrUndefined(value);
  return number !== undefined ? { [key]: number } : {};
}

/** 把磁盘上的行归一成恢复能用的步骤；未知状态的行不猜。 */
export function normalizeAgentJournalSteps(rows: readonly unknown[]): AgentJournalStep[] {
  const steps: AgentJournalStep[] = [];
  for (const raw of rows) {
    const row = record(raw);
    const taskId = stringOrUndefined(row.task_id);
    const status = row.status;
    if (!taskId || (status !== 'RUNNING' && status !== 'COMPLETED' && status !== 'FAILED')) continue;
    const stepId = stepIdFromRow(row, taskId);
    const tool = stringOrUndefined(row.tool);
    if (!stepId || !tool) continue;
    const startedAt = numberOrUndefined(row.started_at) ?? 0;
    const finishedAt = numberOrUndefined(row.finished_at);
    const result = parseJson(row.result_json);
    steps.push({
      journalId: stringOrUndefined(row.id) ?? `${taskId}:${stepId}`,
      taskId,
      stepId,
      ...optionalString('roundId', row.round_id),
      ...optionalString('planId', row.plan_id),
      ...optionalString('callId', row.call_id),
      tool,
      args: parseArgs(row.args_json),
      status,
      ...(result !== undefined ? { result } : {}),
      ...optionalString('error', row.error),
      ...(typeof row.verified === 'boolean' ? { verified: row.verified } : {}),
      ...optionalString('permissionPreset', row.permission_preset),
      ...optionalString('rootDir', row.root_dir),
      ...optionalNumber('grantVersion', row.grant_version),
      ...optionalString('approvalMode', row.approval_mode),
      startedAt,
      ...(finishedAt !== undefined ? { finishedAt } : {})
    });
  }
  return steps.sort((left, right) => left.startedAt - right.startedAt);
}

/**
 * 读 Runtime journal。文件不存在是正常情况；内容读坏了要显式报 `unreadable`，
 * 不能当成「没有执行过」放行。
 */
export async function readAgentJournal(file: string | undefined): Promise<AgentJournalSnapshot> {
  if (!file) return { steps: [], reason: 'missing' };
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { steps: [], reason: 'missing' };
    return { steps: [], reason: 'unreadable', error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    const state = record(parsed);
    const rows = Array.isArray(state.steps) ? state.steps : [];
    return { steps: normalizeAgentJournalSteps(rows) };
  } catch (error) {
    return { steps: [], reason: 'unreadable', error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 只取属于当前任务（以及当前轮次/计划，若 journal 行带这些字段）的步骤。
 * 老 journal 行没有 round_id/plan_id，只能用任务创建时间划界，不能把上一轮
 * 同名 stepId 当成这一轮。
 */
export function selectJournalStepsForTask(
  steps: readonly AgentJournalStep[],
  task: { taskId: string; currentRoundId?: string; currentPlanId?: string; createdAt?: number }
): AgentJournalStep[] {
  return steps.filter(step => {
    if (step.taskId !== task.taskId) return false;
    if (step.roundId && task.currentRoundId && step.roundId !== task.currentRoundId) return false;
    if (step.planId && task.currentPlanId && step.planId !== task.currentPlanId) return false;
    if (!step.roundId && !step.planId && task.createdAt !== undefined && step.startedAt < task.createdAt) {
      return false;
    }
    return true;
  });
}

export function journalStepMatchesPlan(
  step: { taskId: string; roundId?: string; planId?: string; startedAt: number },
  plan: Pick<StoredPlan, 'taskId' | 'roundId' | 'planId' | 'createdAt'>
): boolean {
  if (step.taskId !== plan.taskId) return false;
  if (step.roundId && step.roundId !== plan.roundId) return false;
  if (step.planId && step.planId !== plan.planId) return false;
  if (!step.roundId && !step.planId && step.startedAt < plan.createdAt) return false;
  return true;
}

function stepResultOf(step: AgentJournalStep): StepResult {
  const durationMs = step.finishedAt !== undefined && step.startedAt > 0
    ? Math.max(0, step.finishedAt - step.startedAt)
    : 0;
  return {
    stepId: step.stepId,
    tool: step.tool as StepResult['tool'],
    status: 'completed',
    verified: step.verified === true,
    ...(step.result !== undefined ? { result: step.result } : {}),
    durationMs,
    args: step.args
  };
}

/**
 * 从 journal + 已核对账本得到「已经完成」的证据。
 *
 * - COMPLETED：结果已经在 Runtime journal 里，直接采纳；
 * - RUNNING 且账本证明内容 hash 一致：工具确实写完了，只是主进程没收到结果。
 *
 * FAILED 和「内容对不上」不在这里变成完成；它们由账本缺口挡住续跑。
 */
export function completedFromJournal(
  steps: readonly AgentJournalStep[],
  ledger: SideEffectLedger
): JournalCompletedStep[] {
  const byKey = new Map(ledger.entries.map(entry => [sideEffectKey(entry), entry]));
  const completed: JournalCompletedStep[] = [];
  for (const step of steps) {
    if (step.status === 'COMPLETED') {
      completed.push({
        taskId: step.taskId,
        stepId: step.stepId,
        ...(step.roundId ? { roundId: step.roundId } : {}),
        ...(step.planId ? { planId: step.planId } : {}),
        result: stepResultOf(step),
        executedAt: step.finishedAt ?? step.startedAt,
        evidence: 'result'
      });
      continue;
    }
    if (step.status !== 'RUNNING') continue;
    const entry = byKey.get(sideEffectKey(step));
    if (!entry || entry.status !== 'applied' || entry.contentChecked !== true) continue;
    const checks = checksForTool(step.tool, step.args);
    const matched = checks.find(check => check.expectation === 'present' && check.sha256);
    completed.push({
      taskId: step.taskId,
      stepId: step.stepId,
      ...(step.roundId ? { roundId: step.roundId } : {}),
      ...(step.planId ? { planId: step.planId } : {}),
      result: {
        stepId: step.stepId,
        tool: step.tool as StepResult['tool'],
        status: 'completed',
        // 文件内容 hash 已经核对过；这不是「模型自报成功」。
        verified: true,
        result: {
          path: matched?.path ?? checks[0]?.path,
          sha256: matched?.sha256,
          ...(typeof step.args.content === 'string'
            ? { bytes: Buffer.byteLength(step.args.content, 'utf8') }
            : {})
        },
        durationMs: step.finishedAt !== undefined && step.startedAt > 0
          ? Math.max(0, step.finishedAt - step.startedAt)
          : 0,
        args: step.args
      },
      executedAt: step.finishedAt ?? step.startedAt,
      evidence: 'content'
    });
  }
  return completed;
}

/**
 * 恢复时核对源/授权是否仍是派发时那一套。
 *
 * 只核对 journal 里真的记下来的字段：老行没有这些字段就不猜。
 * 源只对 `agent.exec` 有意义——CLI 自己执行工具，必须还是任务勾选的那个源。
 */
export function journalAuthorizationMismatch(
  steps: readonly AgentJournalStep[],
  task: {
    permissionPreset: string;
    workspaceRoot?: string;
    debateAgentIds?: string[];
  }
): string | null {
  const latest = [...steps]
    .filter(step => step.permissionPreset || step.rootDir || step.tool === 'agent.exec')
    .sort((left, right) => right.startedAt - left.startedAt)[0];
  if (!latest) return null;
  if (latest.permissionPreset && latest.permissionPreset !== task.permissionPreset) {
    return `派发时权限为 ${latest.permissionPreset}，当前任务权限为 ${task.permissionPreset}`;
  }
  if (
    latest.rootDir &&
    task.workspaceRoot &&
    path.resolve(latest.rootDir) !== path.resolve(task.workspaceRoot)
  ) {
    return '派发时工作目录与当前任务工作目录不一致';
  }
  if (latest.tool === 'agent.exec') {
    const cli = typeof latest.args.cli === 'string' ? latest.args.cli : '';
    const allowed = task.debateAgentIds ?? [];
    if (cli && allowed.length > 0) {
      const matched = allowed.some(id => id === cli || id === `cli:${cli}`);
      if (!matched) return `派发时使用的源 ${cli} 不在当前任务选择的源里`;
    }
  }
  return null;
}
