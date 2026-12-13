/**
 * Context Manager 基础实现（LT-P1-01）。
 *
 * P1 只做“请求前组装 + 预算估算 + Usage 校准”；不裁剪、不摘要、不写检查点。
 * 开关关闭时，调用方不应使用它。
 */

import type {
  BudgetDecision,
  ContextBudget,
  ContextEventPayload,
  ContextEventType,
  ContextHistoryItem,
  ContextManager,
  ContextSummary,
  FinalizeContextInput,
  PrepareContextInput,
  PreparedContext
} from '../../shared/context';
import { contextOwnerKey } from '../../shared/context';
import { buildContext, type BuiltContext, type ContextBuildInput } from './builder';
import { decideBudget, computeContextBudget, type ContextBudgetInput } from './budget';
import { TokenEstimator } from './estimator';
import { pruneContextHistory } from './compaction/pruner';
import {
  providerContextCapability,
  type ProviderContextInput
} from './adapters/provider-context';

export interface ContextManagerOptions {
  estimator?: TokenEstimator;
  /**
   * Provider 能力来源。P1 由调用方注入；P1-05 只归一化，不探测 Provider。
   */
  capabilityOf?: (input: PrepareContextInput) => ProviderContextInput | null;
  /** 额外上下文（摘要/记忆）由调用方提供；Memory 只进 system。 */
  extrasOf?: (input: PrepareContextInput) => {
    summary?: string;
    memory?: string[];
    retainedEventIds?: string[];
  };
  /** 上下文事件回调；由主进程转成持久化 AgentEvent。 */
  onEvent?: (input: {
    type: ContextEventType;
    owner: PrepareContextInput['owner'];
    runId: string;
    payload: ContextEventPayload;
  }) => void;
  /**
   * LT-P3/P5：摘要与检查点提交。
   *
   * 不注入时只组装不压缩（P1 行为）。摘要失败/校验失败/提交失败都保留
   * 未压缩上下文，不把半成品摘要送进模型。
   */
  compaction?: {
    /** 历史超过这个条数就尝试压缩；默认 24。 */
    triggerAfter?: number;
    /** 最近多少条不压缩；默认 8。 */
    retainRecent?: number;
    /** 单条工具结果进模型前最多保留的字符数；默认 4000。 */
    maxToolResultChars?: number;
    summarize: (input: {
      owner: PrepareContextInput['owner'];
      runId: string;
      history: ContextHistoryItem[];
      evidenceRefs: string[];
      providerId: string;
      modelId: string;
    }) => Promise<{
      summary: ContextSummary;
      summaryHash: string;
      sourceEventIds: string[];
      modelId: string;
    }>;
    commit: (input: {
      owner: PrepareContextInput['owner'];
      runId: string;
      contextId: string;
      history: readonly ContextHistoryItem[];
      /** 压缩后保留在模型输入里的最近事件；检查点按它记录。 */
      retainedEventIds: string[];
      summary: ContextSummary;
      summaryHash: string;
      modelId: string;
      inputTokensBefore: number;
      /** 预计提交后的输入估算；用于事件与“必须实际缩减”判定。 */
      inputTokensAfter: number;
    }) => Promise<{
      checkpointId: string;
      retainedEventIds?: string[];
      /** true 表示提交方已把 committed 事件与指针一起持久化，Manager 不再重复发。 */
      eventPersisted?: boolean;
    } | null>;
  };
  /** LT-P5-03：按 Journal 活动指针恢复；未注入时返回 null。 */
  recover?: (input: { owner: PrepareContextInput['owner']; runId: string }) => Promise<PreparedContext | null>;
}

interface LastContext {
  built: BuiltContext;
  budget: ContextBudgetInput;
  decision: BudgetDecision;
}

export class DefaultContextManager implements ContextManager {
  private readonly estimator: TokenEstimator;
  private readonly last = new Map<string, LastContext>();
  /** 上次成功压缩时的历史条数；避免每个请求都重复摘要旧历史。 */
  private readonly compactedAt = new Map<string, number>();
  /** 当前 run 已提交的摘要；续轮和恢复后的 prepare 都要继续把它送入模型。 */
  private readonly summaryByRun = new Map<string, ContextSummary>();

  constructor(private readonly options: ContextManagerOptions = {}) {
    this.estimator = options.estimator ?? new TokenEstimator();
  }

  async prepare(input: PrepareContextInput): Promise<{
    context: PreparedContext;
    question: string;
    contextLines: string[];
    systemLines: string[];
  }> {
    const extras = this.options.extrasOf?.(input) ?? {};
    const compactionKey = `${contextOwnerKey(input.owner)}:${input.runId}`;
    const carriedSummary = this.summaryByRun.get(compactionKey);
    const maxToolResultChars = Math.max(200, this.options.compaction?.maxToolResultChars ?? 4_000);
    // 先裁剪大输出再估算/摘要：摘要模型不该先吃一遍完整 stdout，再让人去裁剪。
    const prunedInput = pruneContextHistory(input.history, { maxResultChars: maxToolResultChars });
    const history = prunedInput.history;
    const buildInput: ContextBuildInput = {
      ...input,
      history,
      ...(extras.summary || carriedSummary
        ? { summary: extras.summary ?? JSON.stringify(carriedSummary) }
        : {}),
      ...(extras.memory && extras.memory.length > 0 ? { memory: extras.memory } : {}),
      ...(extras.retainedEventIds ? { retainedEventIds: extras.retainedEventIds } : {})
    };
    let built = buildContext(buildInput);

    const capability = this.options.capabilityOf
      ? this.options.capabilityOf(input)
      : null;
    const normalized = capability
      ? providerContextCapability(capability)
      : providerContextCapability({
          providerId: input.providerId,
          modelId: input.modelId,
          source: 'unknown'
        });

    const configLimit = normalized.source === 'config' ? normalized.contextWindow : null;
    const budgetFor = (tokens: number): ContextBudget => computeContextBudget({
      providerId: input.providerId,
      modelId: input.modelId,
      contextWindow: normalized.source === 'config' ? null : normalized.contextWindow,
      maxOutputTokens: normalized.maxOutputTokens,
      estimatedInputTokens: tokens,
      ...(configLimit !== null ? { configuredInputLimit: configLimit } : {})
    });

    let estimated = this.estimator.estimateLines(
      [...built.systemLines, ...built.contextLines, built.question],
      input.modelId
    );
    let budget = budgetFor(estimated);
    let decision = decideBudget(budget);
    let compactionStatus: PreparedContext['compactionStatus'] = 'not-needed';
    let checkpointId: string | undefined;
    let compactedSummary: ContextSummary | undefined = carriedSummary;
    let overflow: boolean | undefined;
    let compactionFailure: string | undefined;

    const compaction = this.options.compaction;
    const grownSinceCompaction = input.history.length - (this.compactedAt.get(compactionKey) ?? 0);
    const wantsCompaction = Boolean(compaction) && (
      (input.history.length > (compaction?.triggerAfter ?? 24)
        && grownSinceCompaction >= (compaction?.retainRecent ?? 8))
      || decision.level === 'compaction'
      || decision.level === 'overflow'
    );
    if (compaction && wantsCompaction) {
      const retainRecent = Math.max(1, compaction.retainRecent ?? 8);
      const head = history.slice(0, Math.max(0, history.length - retainRecent));
      const tail = history.slice(Math.max(0, history.length - retainRecent));
      // 未配对工具调用不压缩：它们的调用/结果还没成对，压掉就查不回去了。
      const paired = (item: ContextHistoryItem) => item.kind !== 'tool' || Boolean(item.toolCallId);
      const compressible = head.filter(paired);
      const unpaired = head.filter(item => !paired(item));
      if (compressible.length >= 4) {
        const owner = input.owner;
        this.options.onEvent?.({
          type: 'context.compaction.started',
          owner,
          runId: input.runId,
          payload: {
            contextId: built.contextId,
            ownerType: owner.ownerType,
            ownerId: owner.ownerId,
            estimatedTokens: estimated,
            contextWindow: normalized.contextWindow,
            inputLimit: decision.inputLimit,
            usageRatio: decision.usageRatio,
            level: decision.level,
            sourceEventIdsPreview: compressible.slice(0, 20).map(item => item.eventId)
          }
        });
        try {
          const summarized = await compaction.summarize({
            owner,
            runId: input.runId,
            history: compressible,
            evidenceRefs: input.evidenceRefs,
            providerId: input.providerId,
            modelId: input.modelId
          });
          this.options.onEvent?.({
            type: 'context.compaction.summary.ready',
            owner,
            runId: input.runId,
            payload: {
              contextId: built.contextId,
              ownerType: owner.ownerType,
              ownerId: owner.ownerId,
              modelId: summarized.modelId,
              reason: summarized.summaryHash,
              sourceEventIdsPreview: summarized.sourceEventIds.slice(0, 20)
            }
          });
          const kept = [...unpaired, ...tail];
          const trial = buildContext({
            ...buildInput,
            history: kept,
            summary: JSON.stringify(summarized.summary),
            retainedEventIds: kept.map(item => item.eventId)
          });
          const trialEstimated = this.estimator.estimateLines(
            [...trial.systemLines, ...trial.contextLines, trial.question],
            input.modelId
          );
          // 摘要比原历史还长时不能拿它替换：那会把“压缩”做成放大。
          // 此时不提交检查点，原有效指针保持不变，由调用方决定是否继续。
          if (trialEstimated >= estimated) {
            throw new Error(
              `摘要未实际缩减上下文：压缩前 ${String(estimated)}，压缩后 ${String(trialEstimated)}`
            );
          }
          const committed = await compaction.commit({
            owner,
            runId: input.runId,
            contextId: built.contextId,
            history: compressible,
            retainedEventIds: [...unpaired, ...tail].map(item => item.eventId),
            summary: summarized.summary,
            summaryHash: summarized.summaryHash,
            modelId: summarized.modelId,
            inputTokensBefore: estimated,
            inputTokensAfter: trialEstimated
          });
          if (!committed) throw new Error('检查点未提交');
          checkpointId = committed.checkpointId;
          compactedSummary = summarized.summary;
          this.summaryByRun.set(compactionKey, summarized.summary);
          const tokensBefore = estimated;
          built = trial;
          estimated = trialEstimated;
          budget = budgetFor(estimated);
          decision = decideBudget(budget);
          compactionStatus = 'committed';
          this.compactedAt.set(compactionKey, input.history.length);
          if (decision.level === 'overflow') {
            const retryMax = Math.max(400, Math.floor(maxToolResultChars / 3));
            const retry = pruneContextHistory(kept, {
              maxResultChars: retryMax,
              clipAssistantMessages: true
            });
            built = buildContext({
              ...buildInput,
              history: retry.history,
              summary: JSON.stringify(summarized.summary),
              retainedEventIds: retry.history.map(item => item.eventId)
            });
            estimated = this.estimator.estimateLines(
              [...built.systemLines, ...built.contextLines, built.question],
              input.modelId
            );
            budget = budgetFor(estimated);
            decision = decideBudget(budget);
            if (decision.level === 'overflow') {
              overflow = true;
              compactionFailure = `摘要并裁剪后仍超容量：估算 ${String(estimated)}，上限 ${String(decision.inputLimit ?? '未知')}`;
              compactionStatus = 'failed';
              this.options.onEvent?.({
                type: 'context.compaction.failed',
                owner,
                runId: input.runId,
                payload: {
                  contextId: built.contextId,
                  ownerType: owner.ownerType,
                  ownerId: owner.ownerId,
                  reason: compactionFailure
                }
              });
            }
          }
          if (!committed.eventPersisted) {
            this.options.onEvent?.({
              type: 'context.compaction.committed',
              owner,
              runId: input.runId,
              payload: {
                contextId: built.contextId,
                checkpointId,
                ownerType: owner.ownerType,
                ownerId: owner.ownerId,
                modelId: summarized.modelId,
                inputTokensBefore: tokensBefore,
                inputTokensAfter: estimated,
                contextWindow: normalized.contextWindow,
                inputLimit: decision.inputLimit,
                usageRatio: decision.usageRatio,
                level: decision.level,
                sourceEventIdsPreview: summarized.sourceEventIds.slice(0, 20)
              }
            });
          }
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          compactionFailure = reason;
          this.options.onEvent?.({
            type: 'context.compaction.failed',
            owner,
            runId: input.runId,
            payload: {
              contextId: built.contextId,
              ownerType: owner.ownerType,
              ownerId: owner.ownerId,
              reason
            }
          });
          // 摘要失败/校验失败/提交失败：保留未压缩上下文，不阻塞请求。
          compactionStatus = 'failed';
          if (decision.level === 'overflow') {
            // 摘要失败但输入已超容量：只做一次确定性裁剪，仍超就停下，
            // 不能拿「失败后继续用原输入」把超容量请求无限发出去。
            const retryMax = Math.max(400, Math.floor(maxToolResultChars / 3));
            const retry = pruneContextHistory(history, {
              maxResultChars: retryMax,
              clipAssistantMessages: true
            });
            if (retry.pruned > 0) {
              built = buildContext({
                ...buildInput,
                history: retry.history,
                retainedEventIds: retry.history.map(item => item.eventId)
              });
              estimated = this.estimator.estimateLines(
                [...built.systemLines, ...built.contextLines, built.question],
                input.modelId
              );
              budget = budgetFor(estimated);
              decision = decideBudget(budget);
            }
            if (decision.level === 'overflow') {
              overflow = true;
              compactionFailure = `${reason}；裁剪后仍超容量：估算 ${String(estimated)}，上限 ${String(decision.inputLimit ?? '未知')}`;
            }
          }
        }
      }
    }

    if (!compaction && decision.level === 'overflow') {
      overflow = true;
      compactionFailure = `上下文超容量且未启用压缩：估算 ${String(estimated)}，上限 ${String(decision.inputLimit ?? '未知')}`;
    }

    this.last.set(built.contextId, { built, budget, decision });

    if (this.options.onEvent) {
      const owner = input.owner;
      const common: ContextEventPayload = {
        contextId: built.contextId,
        ownerType: owner.ownerType,
        ownerId: owner.ownerId,
        ...(checkpointId ? { checkpointId } : {}),
        estimatedTokens: estimated,
        contextWindow: normalized.contextWindow,
        inputLimit: decision.inputLimit,
        usageRatio: decision.usageRatio,
        level: decision.level
      };
      this.options.onEvent({
        type: 'context.prepared',
        owner,
        runId: input.runId,
        payload: common
      });
      if (decision.level === 'warning' || decision.level === 'compaction' || decision.level === 'overflow') {
        this.options.onEvent({
          type: 'context.budget.warning',
          owner,
          runId: input.runId,
          payload: common
        });
      }
    }

    const context: PreparedContext = {
      contextId: built.contextId,
      owner: input.owner,
      ...(input.owner.ownerType === 'agent-task'
        ? { taskId: input.owner.taskId }
        : { conversationId: input.owner.conversationId }),
      runId: input.runId,
      ...(checkpointId ? { checkpointId } : {}),
      includedEventIds: built.includedEventIds,
      retainedEventIds: built.retainedEventIds,
      evidenceRefs: built.evidenceRefs,
      estimatedTokens: estimated,
      contextWindow: normalized.contextWindow,
      compactionStatus,
      ...(overflow ? { overflow } : {}),
      ...(compactionFailure ? { compactionFailure } : {}),
      ...(compactedSummary ? { summary: compactedSummary } : {})
    };

    return {
      context,
      question: built.question,
      contextLines: built.contextLines,
      systemLines: built.systemLines
    };
  }

  async finalize(input: FinalizeContextInput): Promise<void> {
    const record = this.last.get(input.contextId);
    if (!record) return;
    const actual = input.usage?.inputTokens ?? null;
    record.budget.actualInputTokens = actual;
    if (actual !== null && actual > 0) {
      this.estimator.recordUsage(input.modelId, record.budget.estimatedInputTokens, actual);
    }
  }

  async recover(input: { owner: PrepareContextInput['owner']; runId: string }): Promise<PreparedContext | null> {
    if (!this.options.recover) return null;
    const recovered = await this.options.recover(input);
    if (recovered?.summary) {
      this.summaryByRun.set(`${contextOwnerKey(input.owner)}:${input.runId}`, recovered.summary);
    }
    return recovered;
  }

  /** 供调用方/测试读取预算决策；不持久化。 */
  lastBudget(contextId: string): BudgetDecision | null {
    return this.last.get(contextId)?.decision ?? null;
  }
}
