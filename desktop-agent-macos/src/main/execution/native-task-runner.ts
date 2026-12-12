import type { AgentEvent, TaskGrant } from '../../shared/contracts';
import { nativeTools } from '../../shared/native-tools';
import type { NativeMessage } from '../../shared/tool-session';
import type { CliNativeEvidence } from '../../shared/cli-events';
import type { PlanningAdapter } from '../adapters/browser/page-driver';
import { modelCallFinished, modelCallStarted, safeEmit } from '../model-call-accounting';
import { runTool as defaultRunTool } from '../agent-manager';
import { startCliToolBridge } from './cli-tool-bridge';
import { ToolGateway } from './tool-gateway';
import { runConfiguredHooks } from '../hooks/runtime';
import { ExecutionModeLockedError } from '../../shared/task-fault';
import type { ToolCallResult } from '../../shared/tool-call';
import type { ModelUsage } from '../providers/types';
import {
  STAGE_PROPOSAL_TOOL,
  type StageProposal,
  type StageProposalDecision
} from '../../shared/reentrant-stage';

/** 模型/应用桥接拿到同轮阶段建议工具；独立 CLI 源端执行不经过这里。 */
export function stageSwitchTools(
  sourceType: string,
  tools: ReturnType<typeof nativeTools>
): ReturnType<typeof nativeTools> {
  return sourceType === 'cli'
    ? tools
    : [...tools, STAGE_PROPOSAL_TOOL as unknown as ReturnType<typeof nativeTools>[number]];
}

/** 工具派发前后的安全点；阶段切换只允许发生在这里（影子记录当前不改调度）。 */
export interface NativeSafePoint {
  phase: 'before-dispatch' | 'after-result';
  tool: string;
  args: Record<string, unknown>;
  sourceCallId?: string;
  status?: ToolCallResult['status'];
  result?: unknown;
}

export interface NativeTaskRunnerInput {
  taskId: string;
  runId: string;
  roundId: string;
  /** 实际规划成员 id（网页/本地/云端/CLI），用于模型调用账本与工具事件。 */
  participantId?: string;
  question: string;
  /** Provider 原生工具循环的结构化 system；CLI/网页忽略。 */
  system?: string[];
  rootDir: string;
  grant: TaskGrant;
  planner: PlanningAdapter;
  dbPath: string;
  emit: (event: AgentEvent) => void;
  signal: AbortSignal;
  history?: NativeMessage[];
  sessionId?: string;
  /**
   * 任务已锁定的执行模式。第一轮不传（按能力自由选择）；之后必须沿用，
   * 因为源端会话与 MCP 桥会话不能互认。
   */
  lockedMode?: 'native' | 'bridge';
  /** 每完成一次模型回合或拿到 CLI session 就落一份恢复锚点。 */
  onCheckpoint?: (checkpoint: {
    history: NativeMessage[];
    sessionId?: string;
    mode: 'native' | 'bridge';
  }) => void;
  /** 测试注入；生产默认走 agent-manager 的单次工具 IPC。 */
  runTool?: typeof defaultRunTool;
  /** 阶段协调器在安全点收事实；不改写工具参数，也不替模型做下一步决定。 */
  onSafePoint?: (point: NativeSafePoint) => void;
  /** 模型提出阶段调整；应用校验后返回决定，不在这里直接改状态。 */
  onStageProposal?: (proposal: StageProposal) => StageProposalDecision;
  /**
   * 本轮已采到的真实证据是否已经满足目标。满足后不再执行后续工具，
   * 让模型基于现有证据收尾；返回 null 表示尚未满足或没有目标契约。
   */
  onProgress?: (results: readonly ToolCallResult[]) => {
    satisfied: boolean;
    reason: string;
    evidenceRefs?: string[];
  } | null;
  /** 每个真实模型回合结束后的送达事实；记忆等旁路用它逐调用收口。 */
  onModelCallFinished?: (call: NativeModelCallEvidence) => void;
}

export interface NativeModelCallEvidence {
  taskId: string;
  roundId: string;
  callId: string;
  providerId?: string;
  modelId?: string;
  systemHash?: string;
  supportsSystemHash?: boolean;
  usage?: ModelUsage | null;
  error?: string;
}

export interface NativeTaskRunResult {
  text: string;
  results: ToolCallResult[];
  /** CLI 是否通过私有 MCP 桥执行；Provider 路径与源端执行为 false。 */
  usedCliBridge: boolean;
  /**
   * 本轮实际的执行路径。`native` = CLI 自己跑工具循环（无应用网关结果，
   * 事实来自 `cli` 证据）；`bridge` = CLI 经私有 MCP 桥；`provider` = 模型。
   */
  executionPath: 'native' | 'bridge' | 'provider';
  /** 源端执行的完整事实；只有 `executionPath === 'native'` 时才有。 */
  cli?: CliNativeEvidence;
  /** 轮内目标证据收口信号；它只停止后续无关工具，不等同于工具失败。 */
  goalClosure?: {
    reason: string;
    evidenceRefs: string[];
    blockedCalls: number;
  };
  history: NativeMessage[];
  sessionId?: string;
}

/**
 * 一次原生工具循环的生产编排。
 *
 * 模型只输出正文与工具调用；每个工具调用都经 ToolGateway 校验、绑定版本、
 * 交 Runtime 单次执行，结果落盘后才回到模型。这里不解析任何整份执行协议。
 */
export async function runNativeTask(input: NativeTaskRunnerInput): Promise<NativeTaskRunResult> {
  const runTool = input.runTool ?? defaultRunTool;
  const sourceType = input.planner.sourceType ?? (input.planner.concurrent ? 'cloud' : 'web');
  const context: { providerId?: string; modelId?: string } = input.planner.contextMeta ?? {};
  const gateway = new ToolGateway(
    input.grant,
    {
      taskId: input.taskId,
      runId: input.runId,
      roundId: input.roundId,
      ...(input.participantId ? { participantId: input.participantId } : {}),
      sourceType,
      ...((context.providerId ?? input.participantId)
        ? { sourceId: context.providerId ?? input.participantId }
        : {})
    },
    async call => runTool({
      taskId: input.taskId,
      runId: input.runId,
      roundId: input.roundId,
      callId: call.identity.callId,
      tool: call.tool,
      args: call.args,
      grant: input.grant,
      dbPath: input.dbPath,
      timeoutMs: 600_000
    }),
    {
      // 任务被暂停/取消时，signal 先中止；迟到的工具调用只能登记拒绝，不能执行。
      isStopped: () => input.signal.aborted,
      emit: event => input.emit(event),
      // 生命周期钩子：用户配置的 rtk 等钩子按事件执行，只收紧/改写本次调用。
      runHook: hook => runConfiguredHooks({
        event: hook.event,
        tool: hook.tool,
        args: hook.args,
        ...(hook.cwd ? { cwd: hook.cwd } : {}),
        taskId: input.taskId,
        roundId: input.roundId,
        ...(hook.result !== undefined ? { result: hook.result } : {})
      })
    }
  );

  // 先判断走哪条路，再决定建不建桥：源端已就绪就不要先起一个用不上的
  // MCP 代理（那会让「执行期间不回调」变成假话）。
  const nativeReadiness = sourceType === 'cli'
    ? input.planner.nativeExecutionReady?.(input.grant.permissionPreset) ?? {
        ok: false,
        reason: '这个来源没有声明源端执行能力'
      }
    : { ok: false, reason: '' };
  const lockedMode = input.lockedMode;
  if (sourceType === 'cli' && lockedMode === 'native' && !nativeReadiness.ok) {
    // 模式在上一轮已经锁定：不能悄悄改走 MCP 桥，也不能拿另一条链路的
    // session id 假装续跑。停成中断，让用户补齐能力或选择新尝试。
    throw new ExecutionModeLockedError(
      `执行模式已锁定为 CLI 源端，但当前不可用（${nativeReadiness.reason ?? '未验证'}）；不会自动改走应用执行（MCP 桥）`
    );
  }
  const useNative = sourceType === 'cli' && lockedMode !== 'bridge' && nativeReadiness.ok;
  if (sourceType === 'cli' && !useNative) {
    safeEmit(input.emit, {
      type: 'log',
      at: Date.now(),
      taskId: input.taskId,
      level: 'info',
      message: lockedMode === 'bridge'
        ? '本任务的执行模式已锁定为应用执行（MCP 桥），本轮沿用；不会改走源端执行。'
        : `CLI 源端执行未启用（${nativeReadiness.reason ?? '未验证'}），本轮走应用执行（MCP 桥）；不会静默改用更宽权限。`
    });
  }
  const bridge = sourceType === 'cli' && !useNative
    ? await startCliToolBridge({
        grant: input.grant,
        gateway,
        allowedTools: input.grant.allowedTools,
        ...(input.onStageProposal ? { onStageProposal: input.onStageProposal } : {})
      })
    : null;  // 把「能不能同轮切阶段」写成事实：应用执行与 MCP 桥接有工具边界；
  // CLI 源端独立执行没有可观测交接点，只能等轮次边界。界面不靠猜。
  safeEmit(input.emit, {
    type: 'stage.switch.capability',
    at: Date.now(),
    taskId: input.taskId,
    roundId: input.roundId,
    sourceType,
    executionPath: useNative ? 'native' : bridge ? 'bridge' : 'provider',
    sameRound: !useNative,
    reason: useNative
      ? 'CLI 源端独立执行没有可观测的暂停/交接点；阶段调整在轮次边界生效'
      : bridge
        ? 'CLI 经应用桥接执行：工具有应用边界，可同轮提出阶段调整'
        : '应用执行：工具派发与结果落库边界可同轮切换阶段'
  });
  const history: NativeMessage[] = input.history ? [...input.history] : [];
  let goalSatisfied: { reason: string; evidenceRefs: string[] } | null = null;
  let blockedAfterClosure = 0;
  let currentCall = '';
  let sessionId: string | undefined = input.sessionId;
  let cliEvidence: CliNativeEvidence | undefined;
  const checkpoint = () => {
    input.onCheckpoint?.({
      history: [...history],
      mode: useNative ? 'native' : 'bridge',
      ...(sessionId ? { sessionId } : {})
    });
  };
  try {
    const text = await input.planner.runToolSession?.({
      taskId: input.taskId,
      question: input.question,
      ...(input.system && input.system.length > 0 ? { system: input.system } : {}),
      rootDir: input.rootDir,
      tools: stageSwitchTools(sourceType, nativeTools(input.grant.allowedTools)),
      signal: input.signal,
      history,
      ...(input.history?.length ? { history } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(bridge ? { mcpConfig: bridge.mcpConfig } : {}),
      roundId: input.roundId,
      permissionPreset: input.grant.permissionPreset,
      ...(useNative
        ? { cliEvidence: (evidence: CliNativeEvidence) => { cliEvidence = evidence; } }
        : {}),
      execute: async (name, args, sourceCallId, argumentError) => {
        const safeArgs = args && typeof args === 'object' ? args as Record<string, unknown> : {};
        if (goalSatisfied) {
          blockedAfterClosure += 1;
          return {
            error: `目标证据已满足：${goalSatisfied.reason}。请直接基于现有证据给出结论，不要继续执行分析工具。`,
            rejected: true,
            errorCode: 'GOAL_EVIDENCE_SATISFIED'
          };
        }
        // 阶段建议不是执行工具：不过 ToolGateway/Runtime，不让模型借它改状态。
        if (name === 'stage_propose' || name === 'stage.propose') {
          if (!input.onStageProposal) {
            return { accepted: false, code: 'TASK_STOPPING', message: '当前来源没有可用的阶段协调器' };
          }
          const proposal: StageProposal = {
            stage: String(safeArgs.stage ?? '') as StageProposal['stage'],
            reason: String(safeArgs.reason ?? ''),
            evidenceRefs: Array.isArray(safeArgs.evidenceRefs)
              ? safeArgs.evidenceRefs.filter((item): item is string => typeof item === 'string')
              : []
          };
          return input.onStageProposal(proposal);
        }
        input.onSafePoint?.({
          phase: 'before-dispatch',
          tool: name,
          args: safeArgs,
          ...(sourceCallId ? { sourceCallId } : {})
        });
        const result = await gateway.call({
          nativeName: name,
          args,
          ...(sourceCallId ? { sourceCallId } : {}),
          ...(argumentError ? { argumentError } : {})
        });
        input.onSafePoint?.({
          phase: 'after-result',
          tool: name,
          args: safeArgs,
          ...(sourceCallId ? { sourceCallId } : {}),
          status: result.status,
          ...(result.status === 'completed' && result.result !== undefined ? { result: result.result } : {}),
          ...(result.error ? { error: result.error } : {})
        });
        if (result.status === 'completed' && input.onProgress) {
          const progress = input.onProgress(gateway.getResults());
          if (progress?.satisfied) {
            // onProgress 的证据引用是可选的；收口记录必须给出数组，缺省按空数组保存，
            // 不能把“没有引用”当成 undefined 传给报告格式。
            goalSatisfied = {
              reason: progress.reason,
              evidenceRefs: progress.evidenceRefs ?? []
            };
            safeEmit(input.emit, {
              type: 'log',
              at: Date.now(),
              taskId: input.taskId,
              level: 'info',
              message: `目标证据已满足：${progress.reason}。后续分析工具不再执行，要求模型收尾。`
            });
          }
        }
        if (result.status === 'completed') return result.result;
        return {
          error: result.error ?? '工具执行失败',
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
          ...(result.status === 'rejected' ? { rejected: true } : {})
        };
      },
      modelStarted: (id, modelId) => {
        currentCall = id;
        safeEmit(input.emit, modelCallStarted({
          taskId: input.taskId,
          roundId: input.roundId,
          callId: id,
          requestId: id,
          purpose: 'tool_loop',
          sourceType,
          ...(input.participantId ? { participantId: input.participantId } : {}),
          ...(context.providerId ? { providerId: context.providerId } : {}),
          ...(modelId ?? context.modelId ? { modelId: modelId ?? context.modelId } : {})
        }));
      },
      modelFinished: (id, usage, error, evidence) => {
        safeEmit(input.emit, modelCallFinished({
          taskId: input.taskId,
          roundId: input.roundId,
          callId: id,
          requestId: id,
          purpose: 'tool_loop',
          sourceType,
          ...(input.participantId ? { participantId: input.participantId } : {}),
          ...(context.providerId ? { providerId: context.providerId } : {}),
          ...(context.modelId ? { modelId: context.modelId } : {}),
          status: error ? 'failed' : 'completed',
          usage: usage ?? null,
          ...(error ? { error } : {})
        }));
        try {
          input.onModelCallFinished?.({
            taskId: input.taskId,
            roundId: input.roundId,
            callId: id,
            ...(evidence?.providerId ?? context.providerId
              ? { providerId: evidence?.providerId ?? context.providerId }
              : {}),
            ...(evidence?.modelId ?? context.modelId
              ? { modelId: evidence?.modelId ?? context.modelId }
              : {}),
            ...(evidence?.systemHash ? { systemHash: evidence.systemHash } : {}),
            ...(evidence?.supportsSystemHash === undefined
              ? {}
              : { supportsSystemHash: evidence.supportsSystemHash }),
            usage: usage ?? null,
            ...(error ? { error } : {})
          });
        } catch {
          // 记忆等旁路收口失败不能改写模型调用结果。
        }
      },
      output: (chunk, reasoning, modelId) => {
        if (!chunk && !reasoning) return;
        input.emit({
          type: 'round.delta',
          at: Date.now(),
          taskId: input.taskId,
          roundId: input.roundId,
          streamId: currentCall || `native-${Date.now()}`,
          purpose: 'tool_loop',
          ...(input.participantId ? { participantId: input.participantId } : {}),
          ...(chunk ? { text: chunk, reset: true, mode: 'snapshot' as const } : {}),
          ...(reasoning ? { reasoning } : {}),
          ...(context.providerId ? { providerId: context.providerId } : {}),
          ...(modelId ?? context.modelId ? { modelId: modelId ?? context.modelId } : {})
        });
      },
      saveHistory: next => {
        history.splice(0, history.length, ...next);
        checkpoint();
      },
      saveSession: id => {
        sessionId = id;
        checkpoint();
      }
    }) ?? (() => {
      throw new Error(`${input.planner.siteLabel} 不支持原生工具调用，拒绝回退旧执行协议`);
    })();
    input.emit({
      type: 'round.answer',
      at: Date.now(),
      taskId: input.taskId,
      roundId: input.roundId,
      text,
      purpose: 'tool_loop',
      ...(currentCall ? { modelCallId: currentCall } : {}),
      ...(input.participantId ? { participantId: input.participantId } : {})
    });
    // 该变量只在 execute 回调里赋值；显式标注一次，避免 TS 把闭包内赋值后的
    // 变量误收窄成 null。
    const closure = goalSatisfied as { reason: string; evidenceRefs: string[] } | null;
    return {
      text,
      results: [...gateway.getResults()],
      usedCliBridge: Boolean(bridge),
      executionPath: useNative ? 'native' : bridge ? 'bridge' : 'provider',
      ...(cliEvidence ? { cli: cliEvidence } : {}),
      ...(closure
        ? {
            goalClosure: {
              reason: closure.reason,
              evidenceRefs: [...closure.evidenceRefs],
              blockedCalls: blockedAfterClosure
            }
          }
        : {}),
      history: [...history],
      ...(sessionId ? { sessionId } : {})
    };
  } finally {
    await bridge?.close();
  }
}
