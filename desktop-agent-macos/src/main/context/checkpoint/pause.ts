/**
 * P0-4：暂停/取消时提交可恢复检查点。
 *
 * 复用 ContextCheckpoint 的归档/指针/校验事务，不新写一套存储。这里不做模型
 * 摘要：暂停点的目标是留下可核对的任务状态（目标版本、任务树 revision、
 * 副作用缺口），摘要只能来自已落库事实，不能靠模型猜。
 */

import { randomUUID } from 'node:crypto';
import type { AgentEvent, AgentTask, ExecutionReport } from '../../../shared/contracts';
import type { ContextSummary, SideEffectLedger } from '../../../shared/context';
import { hashContextSummary } from './../compaction/summary';
import { commitContextCheckpoint, type CommitCheckpointDeps } from './commit';
import { taskContextOwner } from '../recovery/task-recovery';

export interface PauseCheckpointInput {
  task: AgentTask;
  reason: 'pause' | 'cancel';
  reports: readonly ExecutionReport[];
  taskRevision: number;
  /** 暂停点的副作用账本；只记已落库报告的核对结果，不推断内容一致。 */
  ledger: SideEffectLedger;
  needsReconciliation: number;
  /** 任务事件流；只用于把摘要条目绑定到真实事件 id，不重算执行结果。 */
  events?: readonly AgentEvent[];
  /** 当前权限档实际允许的工具；用来留下可恢复的授权摘要。 */
  allowedTools?: readonly string[];
  /** 当前审批粒度；不传时如实写“未记录”。 */
  stepApproval?: string;
}

/** 暂停检查点的提交结果：就是 Journal 指针的三要素，调用方只搬运不再补写。 */
export interface PauseCheckpointOutcome {
  contextId: string;
  checkpointId: string;
  activeRunId: string;
}

export async function commitPauseCheckpoint(
  input: PauseCheckpointInput,
  deps: CommitCheckpointDeps
): Promise<PauseCheckpointOutcome> {
  const owner = taskContextOwner(input.task);
  const runId = input.task.runId ?? input.task.taskId;
  const contextId = `pause:${runId}:${String(Date.now())}`;
  const checkpointId = `cp_${randomUUID()}`;
  const events = input.events ?? [];
  const completedEventId = (roundId: string, stepId: string): string | undefined => {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]!;
      if (
        event.type === 'step.completed'
        && event.roundId === roundId
        && event.stepId === stepId
        && event.eventId
      ) {
        return event.eventId;
      }
    }
    return undefined;
  };
  const completed = input.reports.flatMap(report =>
    report.results
      .filter(step => step.status === 'completed')
      .map(step => {
        const eventId = completedEventId(report.roundId, step.stepId);
        return {
          text: `${step.tool}：${step.stepId}`,
          certainty: 'verified' as const,
          eventIds: eventId ? [eventId] : []
        };
      })
  );
  const ledger = input.ledger;
  const evidence: ContextSummary['evidence'] = [];
  const evidenceKeys = new Set<string>();
  const addEvidence = (item: ContextSummary['evidence'][number]) => {
    if (evidenceKeys.has(item.ref)) return;
    evidenceKeys.add(item.ref);
    evidence.push(item);
  };
  for (const entry of ledger.entries.filter(item => item.paths.length > 0)) {
    const hash = entry.observedSha256
      ?? entry.checks?.find(check => check.expectation === 'present' && check.sha256)?.sha256;
    addEvidence({
      ref: `${entry.stepId}:${entry.tool}:${entry.paths.join('|')}`,
      kind: 'file',
      path: entry.paths[0],
      ...(hash ? { hash } : {}),
      eventIds: []
    });
  }
  // 报告里的证据账本是执行器当时留下的真实事实；暂停检查点只搬运引用，
  // 不因为“文件还在”就替它升级成内容一致。
  for (const report of input.reports) {
    addEvidence({
      ref: `report:${report.roundId}`,
      kind: 'assertion',
      eventIds: []
    });
    for (const step of report.results) {
      const eventId = completedEventId(report.roundId, step.stepId);
      addEvidence({
        ref: `step:${report.roundId}:${step.stepId}`,
        kind: 'assertion',
        eventIds: eventId ? [eventId] : []
      });
    }
    for (const [index, ref] of (report.evidence?.refs ?? []).entries()) {
      if (ref.kind === 'file') {
        addEvidence({
          ref: `report:${report.roundId}:file:${String(index)}:${ref.path}`,
          kind: 'file',
          path: ref.path,
          ...(ref.sha256 ? { hash: ref.sha256 } : {}),
          eventIds: []
        });
      } else if (ref.kind === 'command') {
        addEvidence({
          ref: `report:${report.roundId}:command:${String(index)}:${ref.command}#${String(ref.exitCode ?? 'null')}`,
          kind: 'test',
          eventIds: []
        });
      } else {
        addEvidence({
          ref: `report:${report.roundId}:url:${String(index)}:${ref.url}`,
          kind: 'assertion',
          eventIds: []
        });
      }
    }
  }
  const contract = input.task.goalContract;
  const openCriteria = (contract?.criteria ?? [])
    .filter(item => item.status !== 'MET' && item.status !== 'WAIVED');
  for (const criterion of openCriteria) {
    for (const ref of criterion.evidenceRefs) {
      addEvidence({
        ref: `goal:${criterion.criterionId}:${ref}`,
        kind: 'assertion',
        eventIds: []
      });
    }
  }
  const openIssues = [
    ...ledger.entries.map(entry =>
      `[${entry.status}${entry.resolution ? `/${entry.resolution}` : ''}] ${entry.stepId} ${entry.tool}：${entry.detail}`
    ),
    ...openCriteria.map(item =>
      `[验收项 ${item.status}] ${item.description}`
    ),
    ...(contract?.openQuestions ?? []).map(question =>
      `[目标待澄清] ${question}`
    ),
    ...(contract?.blockingRisks ?? []).map(risk =>
      `[目标阻塞风险] ${risk}`
    )
  ];
  if (!contract && input.task.goalCriteria?.length) {
    openIssues.push(...input.task.goalCriteria.map(criteria =>
      `[验收项未记录状态] ${criteria}`
    ));
  }
  const source = input.task.executionPolicy?.selectedSourceId
    ?? input.task.debateAgentIds?.[0]
    ?? '未记录';
  const policy = input.task.executionPolicy
    ? `profile=${input.task.executionPolicy.profile}；origin=${input.task.executionPolicy.origin}；version=${String(input.task.executionPolicy.version)}`
    : '未记录';
  const allowedTools = input.allowedTools ?? [];
  const currentStep = ledger.entries.find(entry => entry.status === 'needs_reconciliation')
    ?? ledger.entries.at(-1);
  const summary: ContextSummary = {
    goal: input.task.userPrompt,
    constraints: [
      `目标版本 v${String(input.task.goalVersion ?? 1)}`,
      `任务树 revision ${String(input.taskRevision)}`,
      `暂停原因：${input.reason}`,
      `工具执行状态：已完成 ${String(completed.length)} 步；副作用核对 applied ${String(ledger.applied)} / missing ${String(ledger.missing)} / needs_reconciliation ${String(ledger.needsReconciliation)}`,
      `对账结论：completed ${String(ledger.resolutions?.completed ?? 0)} / not_executed ${String(ledger.resolutions?.not_executed ?? 0)} / conflict ${String(ledger.resolutions?.conflict ?? 0)} / unknown ${String(ledger.resolutions?.unknown ?? 0)}`,
      `目标契约：${contract ? `${contract.status}；验收项 ${String(contract.criteria.length)} 项，未完成 ${String(openCriteria.length)} 项` : '未记录；验收项状态按未验证处理'}`,
      `来源：${source}；执行策略：${policy}`,
      `权限档：${input.task.permissionPreset}；审批粒度：${input.stepApproval ?? '未记录'}；允许工具 ${String(allowedTools.length)} 项：${allowedTools.length > 0 ? allowedTools.join(', ') : '未记录'}`,
      `工作区：${input.task.workspaceRoot ?? '未记录'}；授权：Runtime 逐次授权，检查点未保存过期时间与授权版本`
    ],
    completed,
    decisions: [],
    evidence,
    openIssues,
    currentStep: currentStep
      ? `${currentStep.stepId} ${currentStep.tool}（${currentStep.status}）`
      : null,
    nextActions: [
      '恢复前重新核对目标契约、任务树、副作用与证据',
      ...openCriteria.slice(0, 5).map(item => `核对未完成验收项：${item.description}`)
    ],
    risks: input.needsReconciliation > 0
      ? [`${String(input.needsReconciliation)} 项写入没有可核对路径，恢复时需要人工核对`]
      : [
          ...(contract?.blockingRisks ?? []).map(risk => `目标阻塞风险：${risk}`)
        ],
    stopConditions: [
      '目标版本、任务树 revision 或副作用账本与检查点不一致时停在 blocked 等用户确认',
      ...(openCriteria.length > 0
        ? [`仍有 ${String(openCriteria.length)} 项验收项未完成，不能把暂停检查点当成任务已交付`]
        : [])
    ]
  };
  const summaryHash = hashContextSummary(summary);
  await commitContextCheckpoint({
    owner,
    runId,
    contextId,
    checkpoint: {
      contractVersion: 1,
      checkpointId,
      owner,
      taskId: input.task.taskId,
      runId,
      contextId,
      sourceStartSeq: 0,
      sourceEndSeq: 0,
      sourceEventIds: [],
      summary,
      summaryHash,
      retainedEventIds: [],
      evidenceRefs: summary.evidence.map(item => item.ref),
      modelId: 'deterministic-pause-checkpoint',
      inputTokensBefore: null,
      inputTokensAfter: null,
      status: 'prepared',
      createdAt: Date.now()
    },
    sourceEvents: []
  }, deps);
  return { contextId, checkpointId, activeRunId: runId };
}
