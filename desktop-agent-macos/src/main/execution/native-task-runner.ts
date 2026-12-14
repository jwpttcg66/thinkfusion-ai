import { createHash } from 'node:crypto';
import type { AgentEvent, TaskGrant } from '../../shared/contracts';
import { nativeTools } from '../../shared/native-tools';
import type { NativeMessage } from '../../shared/tool-session';
import type {
  ContextHistoryItem,
  ContextManager,
  ContextSummary
} from '../../shared/context';
import { MEMORY_BLOCK_PREFIX } from '../../shared/memory';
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
  /** 本轮开始时任务绑定的目标版本；只用于事件留痕，不参与工具权限判断。 */
  goalVersion?: number;
  /** 实际规划成员 id（网页/本地/云端/CLI），用于模型调用账本与工具事件。 */
  participantId?: string;
  question: string;
  /** Provider 原生工具循环的结构化 system；CLI/网页忽略。 */
  system?: string[];
  /**
   * 轮边界统一上下文管理器。缺省/关闭时保留原历史，不伪造压缩。
   * 生产由主进程只在开关开启时注入。
   */
  contextManager?: ContextManager;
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
  /**
   * 用户在运行中插入了新指令：中止当前模型回合，但**不**取消任务。
   * 已派发的工具照常结算，后续工具不再执行；本轮按已有结果收口，
   * 下一轮用用户的新指令继续，仍在同一条会话里。
   */
  steerSignal?: AbortSignal;
  /** 有没有新指令在等（用于判断中止是不是「插入」而不是「取消」）。 */
  steerRequested?: () => boolean;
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

const NATIVE_CONTEXT_TOOL_CHARS = 6_000;
/**
 * 发送前的确定性裁剪：只压文本长度，不删消息。
 *
 * 原来原生历史把整份工具结果（含几十万字符的截图 / 读图结果）原样重发，
 * 而上下文估算看的是裁剪后的摘要副本，于是估算 3 万、实际几十万 token，
 * 远程直接 400「超过最大上下文」。这里按「工具结果的真实体积」压缩，
 * 保留最近的完整结果与所有消息顺序（调用/结果仍成对），完整原文仍在任务记录里。
 */
export interface NativeHistoryPruneOptions {
  /** 单条工具结果最多保留多少字符。 */
  maxToolChars?: number;
  /** 单条 assistant 正文最多保留多少字符。 */
  maxAssistantChars?: number;
  /** 整个历史最多保留多少字符（超过时从最早的工具体开始压成一句话）。 */
  maxTotalChars?: number;
  /** 最近多少条工具结果按 maxToolChars 保留；更早的压得更短。 */
  keepRecentToolResults?: number;
}

export interface NativeHistoryPruneResult {
  history: NativeMessage[];
  beforeChars: number;
  afterChars: number;
  clippedMessages: number;
}

function historyMessageChars(message: NativeMessage): number {
  return (message.content?.length ?? 0)
    + (message.reasoning_content?.length ?? 0)
    + (message.tool_calls ?? []).reduce(
      (sum, call) => sum + call.function.arguments.length + call.function.name.length + call.id.length,
      0
    );
}

function clipMiddleText(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.max(60, Math.floor(max * 0.6));
  const tail = Math.max(60, max - head);
  return `${text.slice(0, head)}\n…（应用压缩：原 ${String(text.length)} 字符，省略 ${String(text.length - head - tail)} 字符；完整内容在任务调用记录里）…\n${text.slice(-tail)}`;
}

/** 图片 / 二进制类工具结果再裁剪也没有可读内容，直接换成说明。 */
function looksBinaryPayload(text: string): boolean {
  if (/^data:[a-z]+\/[^;]+;base64,/i.test(text)) return true;
  if (text.length < 20_000) return false;
  const sample = text.slice(0, 4_000);
  return /^[A-Za-z0-9+/=\s]+$/.test(sample);
}

export function pruneNativeHistoryForSend(
  history: readonly NativeMessage[],
  options: NativeHistoryPruneOptions = {}
): NativeHistoryPruneResult {
  const maxToolChars = options.maxToolChars ?? NATIVE_CONTEXT_TOOL_CHARS;
  const maxAssistantChars = options.maxAssistantChars ?? NATIVE_CONTEXT_TOOL_CHARS;
  const maxTotalChars = options.maxTotalChars ?? 240_000;
  const keepRecent = Math.max(1, options.keepRecentToolResults ?? 8);
  const beforeChars = history.reduce((sum, message) => sum + historyMessageChars(message), 0);
  const out: NativeMessage[] = history.map(message => ({ ...message }));
  const toolTotal = out.filter(message => message.role === 'tool').length;
  let toolIndex = 0;
  for (const message of out) {
    if (message.role === 'tool') {
      toolIndex += 1;
      const fromEnd = toolTotal - toolIndex + 1;
      const label = message.name ?? message.tool_call_id ?? 'tool';
      const original = message.content ?? '';
      if (looksBinaryPayload(original)) {
        message.content = `[较早的图片/二进制工具结果已省略：${label}，原 ${String(original.length)} 字符；完整内容在任务调用记录里，需要时可重新读取]`;
      } else if (fromEnd > keepRecent) {
        message.content = `[较早的工具结果已压缩：${label}，原 ${String(original.length)} 字符；完整内容在任务调用记录里]\n` +
          clipMiddleText(original, Math.max(400, Math.floor(maxToolChars / 4)));
      } else {
        message.content = clipMiddleText(original, maxToolChars);
      }
      if (message.reasoning_content) message.reasoning_content = clipMiddleText(message.reasoning_content, 1_000);
    } else if (message.role === 'assistant') {
      message.content = clipMiddleText(message.content ?? '', maxAssistantChars);
      if (message.tool_calls) {
        message.tool_calls = message.tool_calls.map(call => ({
          ...call,
          function: { ...call.function, arguments: clipMiddleText(call.function.arguments, 2_000) }
        }));
      }
      if (message.reasoning_content) message.reasoning_content = clipMiddleText(message.reasoning_content, 1_000);
    } else if (message.role === 'user') {
      message.content = clipMiddleText(message.content ?? '', 40_000);
    }
  }
  // 总量仍超：从最早的工具体继续压到一句话；顺序与配对都不变。
  let total = out.reduce((sum, message) => sum + historyMessageChars(message), 0);
  for (const message of out) {
    if (total <= maxTotalChars) break;
    if (message.role !== 'tool') continue;
    const note = `[较早的工具结果已省略：${message.name ?? message.tool_call_id ?? 'tool'}；完整内容在任务调用记录里]`;
    if (message.content.length > note.length) {
      total -= message.content.length - note.length;
      message.content = note;
    }
  }
  const afterChars = out.reduce((sum, message) => sum + historyMessageChars(message), 0);
  return {
    history: out,
    beforeChars,
    afterChars,
    clippedMessages: out.filter((message, index) => message.content !== (history[index]?.content ?? '')).length
  };
}

const NATIVE_CONTEXT_SUMMARY_LABEL = '[上下文压缩摘要]';

interface NativeHistoryGroup {
  item: ContextHistoryItem;
  messages: NativeMessage[];
}

interface GroupedNativeHistory {
  groups: NativeHistoryGroup[];
  safe: boolean;
  reason?: string;
}

function clipNativeContextText(value: string, max = NATIVE_CONTEXT_TOOL_CHARS): string {
  if (value.length <= max) return value;
  const half = Math.max(120, Math.floor(max / 2));
  return `${value.slice(0, half)}\n…（原始 ${String(value.length)} 字符已裁剪，完整内容仍在任务调用记录）…\n${value.slice(-half)}`;
}

function nativeMessageForSummary(message: NativeMessage): string {
  if (message.role === 'tool') {
    return `[tool ${message.tool_call_id ?? message.name ?? 'unknown'}] ${clipNativeContextText(message.content)}`;
  }
  if (message.role === 'assistant') {
    const calls = (message.tool_calls ?? []).map(call =>
      `调用 ${call.id} ${call.function.name}(${clipNativeContextText(call.function.arguments, 2_000)})`
    );
    return [
      `[assistant] ${message.content || '(无正文)'}`,
      ...calls
    ].join('\n');
  }
  return `[user] ${message.content}`;
}

function nativeGroupItem(index: number, messages: NativeMessage[]): ContextHistoryItem {
  const assistant = messages.find(message => message.role === 'assistant');
  const calls = assistant?.tool_calls ?? [];
  const text = messages.map(nativeMessageForSummary).join('\n');
  const fingerprint = createHash('sha256')
    .update(JSON.stringify(messages))
    .digest('hex')
    .slice(0, 12);
  const role = calls.length === 0 && assistant ? 'assistant' as const
    : messages[0]?.role === 'user' ? 'user' as const
      : undefined;
  return {
    eventId: `native:${String(index)}:${fingerprint}`,
    kind: calls.length > 0 ? 'tool' : 'message',
    ...(role ? { role } : {}),
    text,
    at: index,
    ...(calls.length > 0 ? { toolCallId: calls.map(call => call.id).join(',') } : {}),
    sourceRef: `native-history:${String(index)}`
  };
}

/**
 * 把 OpenAI 风格的原生历史折成可压缩单元。
 *
 * 一个 assistant.tool_calls 和它紧邻的全部 tool 结果是不可拆的原子组：
 * 只留调用或只留结果都会让 Provider 拒绝下一轮。只要发现孤立结果、缺失结果
 * 或重复 callId，整轮宁可退回原历史，不猜哪半边安全。
 */
function groupNativeHistory(history: readonly NativeMessage[]): GroupedNativeHistory {
  const groups: NativeHistoryGroup[] = [];
  let index = 0;
  while (index < history.length) {
    const message = history[index]!;
    if (message.role === 'tool') {
      return {
        groups,
        safe: false,
        reason: `历史第 ${String(index + 1)} 条工具结果没有紧邻的 assistant 调用，不压缩`
      };
    }
    if (message.role === 'assistant' && (message.tool_calls?.length ?? 0) > 0) {
      const calls = message.tool_calls ?? [];
      const callIds = calls.map(call => call.id);
      if (callIds.some(id => !id) || new Set(callIds).size !== callIds.length) {
        return { groups, safe: false, reason: 'assistant 工具调用 id 缺失或重复，不压缩' };
      }
      let end = index + 1;
      while (end < history.length && history[end]!.role === 'tool') end += 1;
      const results = history.slice(index + 1, end);
      const resultIds = results.map(result => result.tool_call_id ?? '');
      const expected = [...callIds].sort();
      const actual = [...resultIds].sort();
      if (
        resultIds.some(id => !id)
        || actual.length !== expected.length
        || actual.some((id, position) => id !== expected[position])
      ) {
        return {
          groups,
          safe: false,
          reason: `历史第 ${String(index + 1)} 条的调用与工具结果未完整成对，不压缩`
        };
      }
      const messages = history.slice(index, end);
      groups.push({ item: nativeGroupItem(groups.length, messages), messages });
      index = end;
      continue;
    }
    const messages = [message];
    groups.push({ item: nativeGroupItem(groups.length, messages), messages });
    index += 1;
  }
  return { groups, safe: true };
}

function injectNativeContextSummary(
  system: readonly string[] | undefined,
  summary: ContextSummary
): string[] {
  const lines = [...(system ?? [])];
  let memoryIndex = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index]!.includes(MEMORY_BLOCK_PREFIX)) {
      memoryIndex = index;
      break;
    }
  }
  const summaryLine = `${NATIVE_CONTEXT_SUMMARY_LABEL}\n${JSON.stringify(summary)}`;
  // 记忆块必须保持 system 的最后一段；摘要插在它前面，和普通记忆注入共用
  // 同一个 L3 哈希边界。
  lines.splice(memoryIndex >= 0 ? memoryIndex : lines.length, 0, summaryLine);
  return lines;
}

async function compactNativeHistory(
  input: NativeTaskRunnerInput,
  history: readonly NativeMessage[]
): Promise<{
  history: NativeMessage[];
  system?: string[];
  committed: boolean;
}> {
  const manager = input.contextManager;
  if (!manager || history.length === 0) {
    return { history: [...history], ...(input.system ? { system: input.system } : {}), committed: false };
  }
  const contextMeta = input.planner.contextMeta;
  const providerId = contextMeta?.providerId ?? input.participantId;
  const modelId = contextMeta?.modelId;
  if (!providerId || !modelId) {
    safeEmit(input.emit, {
      type: 'log',
      at: Date.now(),
      taskId: input.taskId,
      level: 'warn',
      message: '本轮上下文压缩已跳过：来源没有同时给出 providerId/modelId，不能伪造摘要来源。'
    });
    return { history: [...history], ...(input.system ? { system: input.system } : {}), committed: false };
  }
  const grouped = groupNativeHistory(history);
  if (!grouped.safe) {
    safeEmit(input.emit, {
      type: 'log',
      at: Date.now(),
      taskId: input.taskId,
      level: 'warn',
      message: `本轮上下文压缩已跳过：${grouped.reason ?? '原生工具调用与结果未安全成对'}。`
    });
    return { history: [...history], ...(input.system ? { system: input.system } : {}), committed: false };
  }
  const owner = {
    ownerType: 'agent-task' as const,
    ownerId: input.taskId,
    taskId: input.taskId,
    runId: input.runId
  };
  try {
    // 进程重启后内存里的摘要会消失；先按同一个 run 的活动检查点找回。
    // stale/不可读不阻止本轮，只表示不能把旧摘要当成本轮事实。
    await manager.recover({ owner, runId: input.runId });
  } catch (error) {
    safeEmit(input.emit, {
      type: 'log',
      at: Date.now(),
      taskId: input.taskId,
      level: 'warn',
      message: `上下文检查点恢复失败：${error instanceof Error ? error.message : String(error)}`
    });
  }
  const prepared = await manager.prepare({
    owner,
    taskId: input.taskId,
    runId: input.runId,
    roundId: input.roundId,
    question: input.question,
    context: [],
    system: input.system ?? [],
    history: grouped.groups.map(group => group.item),
    evidenceRefs: [],
    providerId,
    modelId
  });
  if (prepared.context.overflow) {
    throw new Error(
      `原生上下文压缩后仍超容量：${prepared.context.compactionFailure ?? '来源未给出可继续的输入预算'}`
    );
  }
  if (!prepared.context.summary) {
    return { history: [...history], ...(input.system ? { system: input.system } : {}), committed: false };
  }
  if (prepared.context.compactionStatus !== 'committed') {
    return {
      history: [...history],
      system: injectNativeContextSummary(input.system, prepared.context.summary),
      committed: false
    };
  }
  const retained = new Set(prepared.context.retainedEventIds);
  const selected = grouped.groups.filter(group => retained.has(group.item.eventId));
  if (selected.length !== retained.size) {
    safeEmit(input.emit, {
      type: 'log',
      at: Date.now(),
      taskId: input.taskId,
      level: 'warn',
      message: '检查点已提交但原生历史映射不完整；本轮保留原历史，不发送残缺调用。'
    });
    return { history: [...history], ...(input.system ? { system: input.system } : {}), committed: false };
  }
  const nextHistory = selected.flatMap(group => group.messages.map(message =>
    message.role === 'tool'
      ? { ...message, content: clipNativeContextText(message.content) }
      : message
  ));
  return {
    history: nextHistory,
    system: injectNativeContextSummary(input.system, prepared.context.summary),
    committed: true
  };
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
  // 先按真实体积裁剪，再做上下文估算与派发：估算看的就是实际会发出去的内容。
  const sendPrune = pruneNativeHistoryForSend(history);
  if (sendPrune.afterChars < sendPrune.beforeChars) {
    history.splice(0, history.length, ...sendPrune.history);
    safeEmit(input.emit, {
      type: 'log',
      at: Date.now(),
      taskId: input.taskId,
      level: 'info',
      message: `发送前裁剪原生历史：${String(sendPrune.beforeChars)} → ${String(sendPrune.afterChars)} 字符（${String(sendPrune.clippedMessages)} 条消息被压缩；完整内容仍在任务记录里）。`
    });
  }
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
    const compacted = await compactNativeHistory(input, history);
    if (compacted.committed) {
      history.splice(0, history.length, ...compacted.history);
      // 先在任务里落回可恢复的原生历史，再把同一份历史交给本轮的来源。
      // 这样摘要提交与应用崩溃之间不存在「模型看过新历史、任务却只有旧历史」。
      checkpoint();
    }
    const sessionSystem = compacted.system;
    // 插入新指令时只中止当前模型回合：任务本身没有取消，已派发的工具照常结算。
    const steerable = input.steerSignal && typeof (AbortSignal as { any?: unknown }).any === 'function'
      ? AbortSignal.any([input.signal, input.steerSignal])
      : input.signal;
    let text: string;
    try {
      text = await input.planner.runToolSession?.({
      taskId: input.taskId,
      question: input.question,
      ...(sessionSystem && sessionSystem.length > 0 ? { system: sessionSystem } : {}),
      rootDir: input.rootDir,
      tools: stageSwitchTools(sourceType, nativeTools(input.grant.allowedTools)),
      signal: steerable,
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
    } catch (error) {
      if (input.signal.aborted || !input.steerRequested?.()) throw error;
      safeEmit(input.emit, {
        type: 'log',
        at: Date.now(),
        taskId: input.taskId,
        level: 'info',
        message: '已按你的新指令停下当前模型回合；已完成的工具结果保留，下一轮按新指令执行。'
      });
      text = '';
    }
    if (text || !input.steerRequested?.()) {
      input.emit({
        type: 'round.answer',
        at: Date.now(),
        taskId: input.taskId,
        roundId: input.roundId,
        text,
        purpose: 'tool_loop',
        ...(input.goalVersion !== undefined ? { goalVersion: input.goalVersion } : {}),
        ...(currentCall ? { modelCallId: currentCall } : {}),
        ...(input.participantId ? { participantId: input.participantId } : {})
      });
    }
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
