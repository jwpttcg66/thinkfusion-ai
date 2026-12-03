/**
 * Runtime Claim 的验证任务边界。
 *
 * 不自动替用户跑测试：test.run 有副作用，必须经过现有 Agent Runtime 的
 * TaskGrant / 审批链。这里只负责：
 * 1. 把 Claim 的验证意图构造成一次受约束的单工具调用；
 * 2. 用现有单次工具网关执行；
 * 3. 把真实 ExecutionReport 交给生产器生成 attestation。
 */
import { randomUUID } from 'node:crypto';
import {
  PROTOCOL,
  TaskGrantSchema,
  TEST_COMMANDS,
  type ExecutionReport,
  type StepResult,
  type TaskGrant,
  type TestCommand
} from '../../shared/contracts';
import { verifyExecution } from '../../agent/verification';
import {
  produceExecutionEvidence,
  type ExecutionEvidenceRequest,
  type ExecutionEvidenceResult
} from './execution-producer';
import type { EvidencePackStore } from './store';

export interface ClaimVerificationInput {
  debateId: string;
  roundIndex: number;
  baselinePackId?: string;
  claimId: string;
  assertionId: string;
  testId?: string;
  /** 只允许现有 test.run 支持的命令；不接受任意 shell。 */
  testCommand: TestCommand;
  rootDir: string;
  repoCommit: string;
  branch?: string;
  dirty?: boolean;
  snapshotFingerprint?: string;
  timeoutMs?: number;
}

export interface ClaimVerificationRun {
  taskId: string;
  roundId: string;
  planId: string;
  callId: string;
  args: { command: TestCommand };
  grant: TaskGrant;
}

export function buildClaimVerificationRun(
  input: ClaimVerificationInput,
  now = Date.now()
): ClaimVerificationRun {
  if (!TEST_COMMANDS.includes(input.testCommand)) {
    throw new Error(`test.run 不支持的命令：${input.testCommand}`);
  }
  const taskId = `claim-verify-${randomUUID()}`;
  const roundId = `claim-round-${randomUUID()}`;
  const planId = `claim-plan-${randomUUID()}`;
  const callId = `claim-call-${randomUUID()}`;
  const grant = TaskGrantSchema.parse({
    taskId,
    permissionPreset: 'workspace-write',
    approvalPolicy: 'ask',
    rootDir: input.rootDir,
    allowedTools: ['test.run'],
    expiresAt: now + 10 * 60 * 1000,
    maxSteps: 1,
    stepApproval: 'mutating'
  });
  return { taskId, roundId, planId, callId, args: { command: input.testCommand }, grant };
}

export interface ClaimToolResult {
  ok: boolean;
  status?: string;
  result?: unknown;
  verified?: boolean;
  error?: string;
  errorCode?: string;
  durationMs?: number;
}

export interface VerifyClaimDeps {
  runTool: (input: {
    taskId: string;
    runId: string;
    roundId: string;
    callId: string;
    tool: 'test.run';
    args: { command: TestCommand };
    grant: TaskGrant;
    timeoutMs?: number;
  }) => Promise<ClaimToolResult>;
  store: EvidencePackStore;
  now?: () => number;
}

/**
 * 执行一次验证工具调用并生成证据。调用方必须先走现有审批/Runtime；本函数
 * 不绕开 TaskGrant，也不把「工具被允许」当成「测试已通过」。
 */
export async function verifyClaim(
  input: ClaimVerificationInput,
  deps: VerifyClaimDeps
): Promise<ExecutionEvidenceResult> {
  const built = buildClaimVerificationRun(input, deps.now?.() ?? Date.now());
  const outcome = await deps.runTool({
    taskId: built.taskId,
    runId: built.planId,
    roundId: built.roundId,
    callId: built.callId,
    tool: 'test.run',
    args: built.args,
    grant: built.grant,
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {})
  });
  const stepStatus: StepResult['status'] = outcome.ok
    ? outcome.status === 'cancelled' ? 'skipped' : 'completed'
    : 'failed';
  const step: StepResult = {
    stepId: built.callId,
    tool: 'test.run',
    status: stepStatus,
    verified: outcome.verified === true,
    durationMs: outcome.durationMs ?? 0,
    args: built.args,
    ...(outcome.result !== undefined ? { result: outcome.result } : {}),
    ...(outcome.error ? { error: outcome.error } : {})
  };
  const report: ExecutionReport = {
    protocol: PROTOCOL,
    type: 'execution_report',
    taskId: built.taskId,
    roundId: built.roundId,
    planId: built.planId,
    status: outcome.ok
      ? outcome.status === 'cancelled' ? 'cancelled' : 'completed'
      : 'failed',
    results: [step],
    errors: outcome.ok ? [] : [{ stepId: built.callId, code: outcome.errorCode ?? 'TOOL_ERROR', message: outcome.error ?? '验证工具执行失败' }],
    nextAction: outcome.ok ? 'continue' : 'stop',
    createdAt: deps.now?.() ?? Date.now(),
    verification: verifyExecution([step], { plannedKinds: ['tests'] })
  };
  return produceExecutionEvidence({
    debateId: input.debateId,
    roundIndex: input.roundIndex,
    ...(input.baselinePackId ? { baselinePackId: input.baselinePackId } : {}),
    claimId: input.claimId,
    assertionId: input.assertionId,
    ...(input.testId ? { testId: input.testId } : {}),
    testCommand: input.testCommand,
    repoRoot: input.rootDir,
    repoCommit: input.repoCommit,
    ...(input.branch ? { branch: input.branch } : {}),
    ...(input.dirty !== undefined ? { dirty: input.dirty } : {}),
    ...(input.snapshotFingerprint ? { snapshotFingerprint: input.snapshotFingerprint } : {}),
    report,
    store: deps.store,
    createdAt: deps.now?.() ?? Date.now()
  } satisfies ExecutionEvidenceRequest);
}
