/**
 * CLI 源端共用执行器（ADR 0021）。
 *
 * 职责只有一件事：把「一个任务交给某个 CLI，让它用自己的工具跑完」变成
 * 可核对的事实。**不建 MCP 桥、不做逐工具回调、不解析 CLI 正文里的指令。**
 *
 * 边界：
 *
 * 1. 启动前校验能力记录（版本 + 参数指纹）、权限档、工作目录、期限与预算；
 *    任一不满足就抛错，不换源、不静默降级、不用更宽的权限档替代。
 * 2. 事件只来自真实观测：进程、stdout/stderr、源真的回报了的工具调用/结果、
 *    会话 id、工作区 diff、退出。缺失的类型不生成假事件。
 * 3. 取消先停派发，再 SIGTERM 进程组，宽限后 SIGKILL，并等真实退出；
 *    界面不能先显示「已取消」。
 * 4. 同一工作目录不允许并发两个 CLI 进程写入；重复启动直接拒绝。
 *
 * 这里按 `eventFormat` 选择解析器，不按 CLI 品牌分支；品牌差异全部在
 * `CliAgentConfig.nativeExecution` 与源配置里。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentEvent } from '../../shared/contracts';
import type { CliAgentConfig } from '../../shared/cli-agents';
import type { CliNativeEvidence, CliPermissionPreset, CliToolCallCapture } from '../../shared/cli-events';
import { classifyCliError } from '../../shared/cli-errors';
import { parseCliResultJson } from '../../shared/cli-result';
import { redactSecrets } from '../../shared/redact';
import { changedPathsBetween, fingerprintChanged, removedPathsBetween, snapshotWorkspace } from '../../agent/tools/workspace-snapshot';
import { resolveNativeCapability } from '../cli-capabilities';
import { configDirArgs, prepareCliSessionConfig } from './cli-session-isolation';

export const CLI_NATIVE_DEFAULT_TIMEOUT_MS = 900_000;
export const CLI_NATIVE_MAX_TIMEOUT_MS = 1_800_000;
const KILL_GRACE_MS = 5000;
const MAX_CAPTURE_CHARS = 400_000;
const MAX_OUTPUT_EVENTS = 500;
const MAX_TOOL_OUTPUT_CHARS = 4000;

/** 与执行链相同的环境白名单：少一个 HOME 就可能找不到 CLI 自己的凭据。 */
const BASE_ENV = ['HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'TZ', 'TERM', 'LC_ALL'];

const PRESET_RANK: Record<CliPermissionPreset, number> = {
  'read-only': 0,
  'workspace-write': 1,
  'danger-full-access': 2
};

export interface CliNativeRunInput {
  /** 已解析可执行文件与版本的配置快照。 */
  config: CliAgentConfig;
  taskId: string;
  runId: string;
  roundId?: string;
  attemptId?: string;
  /** 用户原话或父任务委派说明，逐字不改。 */
  question: string;
  rootDir: string;
  permissionPreset: CliPermissionPreset;
  timeoutMs?: number;
  budget?: { maxToolCalls?: number; wallClockMs?: number };
  /** 任务级配置隔离根，通常是 userData/cli-isolation。 */
  isolationRoot?: string;
  resumeSessionId?: string;
  /** 子任务必须携带父任务 id 与权限上限。 */
  parentTaskId?: string;
  permissionCeiling?: CliPermissionPreset;
  signal?: AbortSignal;
  emit?: (event: AgentEvent) => void;
  /** 测试注入：拿到真实子进程，便于断言进程组与取消。 */
  onSpawn?: (child: ChildProcess) => void;
  /** 仅验证流程使用：跳过能力记录门禁，见 `prepareCliNativeArgs` 说明。 */
  verification?: boolean;
}

interface RunHandle {
  child: ChildProcess;
  cancel: () => void;
}

const running = new Map<string, RunHandle>();
const activeRoots = new Map<string, string>();

export function cliNativeRunning(attemptId: string): boolean {
  return running.has(attemptId);
}

/** 取消一次源端执行；返回是否真有进程被终止。 */
export function cancelCliNative(attemptId: string): boolean {
  const handle = running.get(attemptId);
  if (!handle) return false;
  handle.cancel();
  return true;
}

/** 该目录是否已有源端执行在跑；同一工作目录不允许并发写入。 */
export function cliNativeBusyAt(rootDir: string): boolean {
  // 必须和 runCliNative 用同一套 key（macOS 的 /var 是 /private/var 的软链，
  // 只用 path.resolve 会出现「同一个目录两个 key」，并发检查就形同虚设）。
  return activeRoots.has(realRoot(rootDir));
}

function realRoot(rootDir: string): string {
  try {
    return fs.realpathSync(rootDir);
  } catch {
    return path.resolve(rootDir);
  }
}

/**
 * 启动前检查。返回展开后的 argv 与配置根，任何一项不满足都抛错。
 *
 * 单独导出是为了让守卫用例能直接断言「未验证能力拒绝启动」等负向路径，
 * 而不必真的起进程。
 */
export function prepareCliNativeArgs(
  config: CliAgentConfig,
  input: {
    taskId: string;
    question: string;
    permissionPreset: CliPermissionPreset;
    rootDir: string;
    resumeSessionId?: string;
    isolationRoot?: string;
    parentTaskId?: string;
    permissionCeiling?: CliPermissionPreset;
    timeoutMs?: number;
  },
  /**
   * 只给「验证源端能力」这一个流程用：验证本身要跑一次真实 CLI，而这次运行
   * 还没有能力记录。除 `cli-agents.ts:verifyCliNativeExecution` 外，任何
   * 生产调用都不得传这个开关；守卫用例会检查它没有被别处使用。
   */
  options: { skipCapabilityGate?: boolean } = {}
): { args: string[]; configDir: string | null; timeoutMs: number } {
  const native = config.nativeExecution;
  if (!native) {
    throw new Error(`${config.label} 没有源端执行配置，不能直接执行；如需实施请走应用执行（MCP 桥）`);
  }
  if (config.headless === 'unsupported') {
    throw new Error(`${config.label} 不支持非交互执行，不能开放源端执行`);
  }
  if (!path.isAbsolute(input.rootDir)) {
    throw new Error(`源端执行需要绝对工作目录：${input.rootDir}`);
  }
  if (!fs.existsSync(input.rootDir) || !fs.statSync(input.rootDir).isDirectory()) {
    throw new Error(`工作目录不存在或不是目录：${input.rootDir}`);
  }
  if (input.parentTaskId) {
    if (!input.permissionCeiling) {
      throw new Error('子任务必须给权限上限，拒绝以父任务未声明的权限运行');
    }
    if (PRESET_RANK[input.permissionPreset] > PRESET_RANK[input.permissionCeiling]) {
      throw new Error(
        `子任务权限「${input.permissionPreset}」超过父任务上限「${input.permissionCeiling}」，拒绝启动`
      );
    }
  }
  const permissionArgs = native.permissionArgs[input.permissionPreset];
  if (!permissionArgs) {
    throw new Error(
      `${config.label} 的「${input.permissionPreset}」权限档没有源端执行实测参数，拒绝用其他档替代`
    );
  }
  const nativeReady = options.skipCapabilityGate
    ? { verified: true }
    : resolveNativeCapability(config, config.version ?? null, 'native-execution', input.permissionPreset);
  if (!nativeReady.verified) {
    throw new Error(`${config.label} 源端执行未验证：${nativeReady.reason ?? '缺少实测记录'}`);
  }
  /**
   * 隔离按权限档核对：read-only / workspace-write 必须有该档的隔离实测记录
   * （允许的动作生效、越界写入被拒）。`danger-full-access` 按用户裁决可以直接
   * 运行，但它没有文件系统边界——界面与事件必须明示「CLI 能访问工作区外资源」，
   * 不能把「没有边界」写成「已验证隔离」。
   */
  const needsIsolation = input.permissionPreset !== 'danger-full-access';
  const isolationReady = options.skipCapabilityGate || !needsIsolation
    ? { verified: true }
    : resolveNativeCapability(config, config.version ?? null, 'isolation', input.permissionPreset);
  if (!isolationReady.verified) {
    throw new Error(
      `${config.label} 的「${input.permissionPreset}」档没有宿主隔离实测记录，拒绝启动：${isolationReady.reason ?? '缺少实测记录'}`
    );
  }
  if (native.eventFormat !== 'text' && !options.skipCapabilityGate) {
    const eventsReady = resolveNativeCapability(config, config.version ?? null, 'events');
    if (!eventsReady.verified) {
      throw new Error(`${config.label} 的原生事件格式未验证：${eventsReady.reason ?? '缺少实测记录'}`);
    }
  }

  const configDir = prepareCliSessionConfig(config, {
    isolationRoot: input.isolationRoot ?? path.join(process.env.TMPDIR ?? '/tmp', 'thinkfusion-cli-isolation'),
    taskId: input.taskId
  });

  const args = native.args.map(arg => arg.split('{task}').join(input.question));
  if (!native.args.some(arg => arg.includes('{task}'))) args.push(input.question);
  args.push(...permissionArgs);
  args.push(...configDirArgs(config, configDir));
  if (input.resumeSessionId) {
    if (!native.capabilities.includes('session-resume') || !config.resumeArgs?.length) {
      throw new Error(`${config.label} 未验证源端会话续跑，不能假装从原会话继续`);
    }
    const resumed = options.skipCapabilityGate
      ? { verified: true }
      : resolveNativeCapability(config, config.version ?? null, 'session-resume');
    if (!resumed.verified) {
      throw new Error(`${config.label} 的会话续跑未验证：${resumed.reason ?? '缺少实测记录'}`);
    }
    args.push(...config.resumeArgs.map(arg => arg.split('{sessionId}').join(input.resumeSessionId!)));
  } else if (config.newSessionArgs?.length) {
    const sessionId = randomUUID();
    args.push(...config.newSessionArgs.map(arg => arg.split('{sessionId}').join(sessionId)));
  }
  const timeoutMs = Math.max(
    1000,
    Math.min(input.timeoutMs ?? CLI_NATIVE_DEFAULT_TIMEOUT_MS, CLI_NATIVE_MAX_TIMEOUT_MS)
  );
  return { args, configDir, timeoutMs };
}

function runEnv(config: CliAgentConfig, configDir: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of [...BASE_ENV, ...(config.envAllowlist ?? [])]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  // 用环境变量指定配置根的 CLI：任务目录必须覆盖用户级目录，否则插件/
  // hooks/其他 MCP 会跟着进来。变量名由源配置决定，不在这里按品牌写分支。
  const envKey = config.sessionIsolation?.configDirEnv;
  if (envKey && configDir) env[envKey] = configDir;
  return env;
}

function trimTail(text: string): string {
  return text.length > MAX_CAPTURE_CHARS ? text.slice(text.length - MAX_CAPTURE_CHARS) : text;
}

function terminateGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    // detached: true 让子进程自己是进程组组长；负号才是「整棵树」。
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // 已经退出。
    }
  }
}

/** 逐行读取：不依赖 CLI 的行缓冲边界。 */
function lineReader(onLine: (line: string) => void): (chunk: string, flush?: boolean) => void {
  let buffer = '';
  return (chunk, flush) => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      onLine(line);
      index = buffer.indexOf('\n');
    }
    if (flush && buffer.trim()) {
      onLine(buffer);
      buffer = '';
    }
  };
}

export async function runCliNative(input: CliNativeRunInput): Promise<CliNativeEvidence> {
  const { config } = input;
  const attemptId = input.attemptId ?? randomUUID();
  const prepared = prepareCliNativeArgs(config, {
    taskId: input.taskId,
    question: input.question,
    permissionPreset: input.permissionPreset,
    rootDir: input.rootDir,
    ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
    ...(input.isolationRoot ? { isolationRoot: input.isolationRoot } : {}),
    ...(input.parentTaskId ? { parentTaskId: input.parentTaskId } : {}),
    ...(input.permissionCeiling ? { permissionCeiling: input.permissionCeiling } : {}),
    ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {})
  }, { skipCapabilityGate: input.verification === true });
  const rootKey = realRoot(input.rootDir);
  if (activeRoots.has(rootKey)) {
    throw new Error('同一工作目录已有 CLI 源端执行在运行，拒绝并发写入');
  }
  const started = Date.now();
  const before = snapshotWorkspace(input.rootDir);
  const emit = (event: AgentEvent) => {
    try {
      input.emit?.(event);
    } catch {
      // 观测是旁路；事件写失败不能改写真实执行。
    }
  };
  emit({
    type: 'cli.process.start',
    at: started,
    taskId: input.taskId,
    ...(input.roundId ? { roundId: input.roundId } : {}),
    attemptId,
    cliId: config.id,
    version: config.version ?? null,
    argv: [config.command, ...prepared.args].map(item => redactSecrets(item)),
    cwd: input.rootDir,
    permissionPreset: input.permissionPreset
  });
  if (input.permissionPreset === 'danger-full-access') {
    // 完全权限没有文件系统边界：这件事必须写在用户能看到的事件里，
    // 不能只藏在配置注释里，也不能被当成「已验证隔离」。
    emit({
      type: 'log',
      at: Date.now(),
      taskId: input.taskId,
      ...(input.roundId ? { roundId: input.roundId } : {}),
      level: 'warn',
      message: 'CLI 以「完全权限」运行：可读写工作区外的文件并执行任意命令；本次不是沙箱。'
    });
  }

  let child: ChildProcess;
  try {
    child = spawn(config.command, prepared.args, {
      cwd: input.rootDir,
      env: runEnv(config, prepared.configDir),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true
    });
  } catch (error) {
    activeRoots.delete(rootKey);
    throw error;
  }
  activeRoots.set(rootKey, attemptId);
  input.onSpawn?.(child);

  const result = await new Promise<CliNativeEvidence>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let text = '';
    let assistantText = '';
    let sessionId: string | undefined;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let outputEvents = 0;
    let outputTruncated = false;
    let budgetExceeded = false;
    let usageTokens: number | null = null;
    const toolCalls = new Map<string, CliToolCallCapture>();

    const cancel = (reason: 'user' | 'budget') => {
      if (settled) return;
      if (reason === 'user') cancelled = true;
      terminateGroup(child, 'SIGTERM');
      const force = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) terminateGroup(child, 'SIGKILL');
      }, KILL_GRACE_MS);
      force.unref?.();
    };

    const emitOutput = (stream: 'stdout' | 'stderr', line: string) => {
      if (!line.trim()) return;
      if (outputEvents >= MAX_OUTPUT_EVENTS) {
        if (!outputTruncated) {
          outputTruncated = true;
          emit({
            type: 'cli.output',
            at: Date.now(),
            taskId: input.taskId,
            ...(input.roundId ? { roundId: input.roundId } : {}),
            attemptId,
            stream,
            text: `（已有 ${String(MAX_OUTPUT_EVENTS)} 条输出事件，后续只保留尾部，不再逐行显示）`
          });
        }
        return;
      }
      outputEvents += 1;
      emit({
        type: 'cli.output',
        at: Date.now(),
        taskId: input.taskId,
        ...(input.roundId ? { roundId: input.roundId } : {}),
        attemptId,
        stream,
        text: redactSecrets(line).slice(0, 2000)
      });
    };

    const noteSession = (id: string) => {
      if (!id || sessionId === id) return;
      sessionId = id;
      emit({
        type: 'cli.session',
        at: Date.now(),
        taskId: input.taskId,
        ...(input.roundId ? { roundId: input.roundId } : {}),
        attemptId,
        sessionId: id,
        resumed: Boolean(input.resumeSessionId)
      });
    };

    let lastSnapshot = before;
    let workspaceObservationIncomplete = !before.complete;
    const activeToolIds = new Set<string>();
    let batchCalls: CliToolCallCapture[] = [];
    const batchChanges = new Set<string>();
    const observeWorkspace = (next = snapshotWorkspace(input.rootDir)): string[] => {
      workspaceObservationIncomplete ||= !next.complete || next.git !== lastSnapshot.git;
      const changes = changedPathsBetween(lastSnapshot, next, input.rootDir);
      lastSnapshot = next;
      return changes;
    };

    const noteToolCall = (id: string, name: string, args: unknown) => {
      if (toolCalls.has(id)) return;
      const capture: CliToolCallCapture = {
        id,
        name,
        input: args && typeof args === 'object' && !Array.isArray(args)
          ? (args as Record<string, unknown>)
          : null,
        startedAt: Date.now()
      };
      if (activeToolIds.size === 0) {
        batchCalls = [];
        batchChanges.clear();
      }
      activeToolIds.add(id);
      batchCalls.push(capture);
      for (const file of observeWorkspace()) batchChanges.add(file);
      toolCalls.set(id, capture);
      emit({
        type: 'cli.tool.call',
        at: capture.startedAt,
        taskId: input.taskId,
        ...(input.roundId ? { roundId: input.roundId } : {}),
        attemptId,
        toolCallId: id,
        name,
        ...(capture.input ? { input: capture.input } : {})
      });
      const maxToolCalls = input.budget?.maxToolCalls;
      if (typeof maxToolCalls === 'number' && toolCalls.size > maxToolCalls && !budgetExceeded) {
        budgetExceeded = true;
        emit({
          type: 'log',
          at: Date.now(),
          taskId: input.taskId,
          level: 'warn',
          message: `CLI 工具调用超过预算 ${String(maxToolCalls)} 次，停止本次尝试`
        });
        cancel('budget');
      }
    };

    const noteToolResult = (id: string, output: string, isError: boolean) => {
      const capture = toolCalls.get(id) ?? {
        id,
        name: 'unknown',
        input: null,
        startedAt: Date.now()
      };
      capture.output = redactSecrets(output).slice(0, MAX_TOOL_OUTPUT_CHARS);
      capture.isError = isError;
      capture.endedAt = Date.now();
      if (!activeToolIds.delete(id)) workspaceObservationIncomplete = true;
      for (const file of observeWorkspace()) batchChanges.add(file);
      // 并发调用共享同一个观测窗口。窗口内有变更时，不能断定窗口内的任一检查
      // 覆盖了变更后的版本；后续独立窗口仍可通过复测补证。
      if (activeToolIds.size === 0) {
        const observed = [...batchChanges];
        for (const call of batchCalls) call.workspaceChangedPaths = observed;
      }
      toolCalls.set(id, capture);
      emit({
        type: 'cli.tool.result',
        at: capture.endedAt,
        taskId: input.taskId,
        ...(input.roundId ? { roundId: input.roundId } : {}),
        attemptId,
        toolCallId: id,
        name: capture.name,
        isError,
        ...(capture.workspaceChangedPaths?.length ? { workspaceChangedPaths: capture.workspaceChangedPaths } : {}),
        ...(capture.output ? { output: capture.output } : {})
      });
    };

    const consumeJsonEvent = (line: string) => {
      let event: Record<string, any>;
      try {
        event = JSON.parse(line) as Record<string, any>;
      } catch {
        // 结构化输出里混进 CLI 自己的警告行：照实显示，不当事件。
        emitOutput('stdout', line);
        return;
      }
      if (typeof event.session_id === 'string') noteSession(event.session_id);
      const message = event.message;
      const content = Array.isArray(message?.content) ? message.content : null;
      if (event.type === 'assistant' && content) {
        for (const item of content) {
          if (item?.type === 'text' && typeof item.text === 'string') {
            assistantText += item.text;
            emitOutput('stdout', item.text);
          }
          if (item?.type === 'tool_use' && typeof item.id === 'string' && typeof item.name === 'string') {
            noteToolCall(item.id, item.name, item.input);
          }
        }
        return;
      }
      if (event.type === 'user' && content) {
        for (const item of content) {
          if (item?.type !== 'tool_result' || typeof item.tool_use_id !== 'string') continue;
          const raw = typeof item.content === 'string'
            ? item.content
            : Array.isArray(item.content)
              ? item.content
                  .map((part: any) => (typeof part?.text === 'string' ? part.text : ''))
                  .filter(Boolean)
                  .join('\n')
              : '';
          noteToolResult(item.tool_use_id, raw, Boolean(item.is_error));
        }
        return;
      }
      if (event.type === 'result') {
        if (typeof event.result === 'string') text = event.result;
        const tokens = typeof event.usage?.total_tokens === 'number'
          ? event.usage.total_tokens
          : typeof event.usage?.output_tokens === 'number'
            ? event.usage.output_tokens
            : null;
        if (tokens !== null) usageTokens = tokens;
        return;
      }
      // 其他结构化类型（system/init 等）不冒充工具或正文：保留真实原文。
      emitOutput('stdout', line);
    };

    const stdoutLines = lineReader(line => {
      const format = config.nativeExecution?.eventFormat ?? 'text';
      if (format === 'stream-json') consumeJsonEvent(line);
      else emitOutput('stdout', line);
    });
    const stderrLines = lineReader(line => emitOutput('stderr', line));

    running.set(attemptId, { child, cancel: () => cancel('user') });
    const onAbort = () => cancel('user');
    input.signal?.addEventListener('abort', onAbort, { once: true });
    if (input.signal?.aborted) cancel('user');

    const timer = setTimeout(() => {
      timedOut = true;
      terminateGroup(child, 'SIGTERM');
      const force = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) terminateGroup(child, 'SIGKILL');
      }, KILL_GRACE_MS);
      force.unref?.();
    }, prepared.timeoutMs);

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
      running.delete(attemptId);
      activeRoots.delete(rootKey);
      const after = snapshotWorkspace(input.rootDir);
      const changedPaths = changedPathsBetween(before, after, input.rootDir);
      const removedPaths = removedPathsBetween(before, after, input.rootDir);
      const trailingWorkspaceChanges = observeWorkspace(after);
      workspaceObservationIncomplete ||= activeToolIds.size > 0;
      // 进程退出后应用自己读一遍改动文件：这是「交付物到底在盘上是什么」的
      // 唯一一手事实。纯文档 / 数据交付没有可跑的检查，这份指纹就是回读证据。
      const changedSha256 = changedPaths.length > 0
        ? fingerprintChanged(input.rootDir, changedPaths)
        : {};
      const finalText = redactSecrets((text || assistantText).trim());
      const stdoutTail = redactSecrets(trimTail(stdout).slice(-8000));
      const stderrTail = redactSecrets(trimTail(stderr).slice(-8000));
      if (changedPaths.length > 0) {
        emit({
          type: 'cli.workspace.changed',
          at: Date.now(),
          taskId: input.taskId,
          ...(input.roundId ? { roundId: input.roundId } : {}),
          attemptId,
          paths: changedPaths,
          removedPaths
        });
      }
      emit({
        type: 'cli.evidence',
        at: Date.now(),
        taskId: input.taskId,
        ...(input.roundId ? { roundId: input.roundId } : {}),
        attemptId,
        exitCode,
        signal: signal ?? null,
        timedOut,
        cancelled,
        changedPaths,
        removedPaths,
        stdoutTail,
        stderrTail
      });
      emit({
        type: 'cli.process.exit',
        at: Date.now(),
        taskId: input.taskId,
        ...(input.roundId ? { roundId: input.roundId } : {}),
        attemptId,
        exitCode,
        signal: signal ?? null,
        timedOut,
        cancelled,
        durationMs: Date.now() - started
      });
      resolve({
        cliId: config.id,
        attemptId,
        version: config.version ?? null,
        permissionPreset: input.permissionPreset,
        exitCode,
        signal: signal ?? null,
        timedOut,
        cancelled,
        durationMs: Date.now() - started,
        text: finalText,
        ...(sessionId ? { sessionId } : {}),
        cwd: input.rootDir,
        changedPaths,
        removedPaths,
        ...(Object.keys(changedSha256).length > 0 ? { changedSha256 } : {}),
        trailingWorkspaceChanges,
        workspaceObservationIncomplete,
        toolCalls: [...toolCalls.values()],
        usage: { modelCalls: null, toolCalls: toolCalls.size, tokens: usageTokens },
        stdoutTail,
        stderrTail,
        errorClassification: classifyCliError({
          exitCode,
          signal,
          timedOut,
          cancelled,
          parsed: null,
          stderrTail
        })
      });
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      const raw = chunk.toString('utf8');
      stdout = trimTail(stdout + raw);
      stdoutLines(raw);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const raw = chunk.toString('utf8');
      stderr = trimTail(stderr + raw);
      stderrLines(raw);
    });
    child.on('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
      running.delete(attemptId);
      activeRoots.delete(rootKey);
      reject(error);
    });
    child.on('exit', (code, signal) => {
      stdoutLines('', true);
      stderrLines('', true);
      if (!text && (config.nativeExecution?.eventFormat ?? 'text') === 'json') {
        const parsed = parseCliResultJson(stdout);
        if (parsed && typeof parsed.result === 'string') text = parsed.result;
      }
      finish(code, signal);
    });
  }).finally(() => {
    activeRoots.delete(rootKey);
  });
  return result;
}
