import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { classifyCliError, type CliErrorClassification } from '../../shared/cli-errors';
import { parseCliResultJson } from '../../shared/cli-result';
import { redactSecrets } from '../../shared/redact';
import type { ChannelStatus } from '../../shared/conversation';
import type { CliAgentConfig, CliAgentView } from '../../shared/cli-agents';
import type { CliNativeEvidence, CliPermissionPreset } from '../../shared/cli-events';
import type { SubAgent, SubAgentAnswer, SubAgentIdentity, SubAgentTask } from '../agents/types';
import { configDirArgs, prepareCliSessionConfig } from './cli-session-isolation';

/**
 * 把「CLI 软件源」包成 `SubAgent`：跟网页源、模型源并列的第三类回答源。
 *
 * 2026-11-15 用户裁决：回答源只有三类——**网页 / 模型 / CLI**，同一层级。
 * 所以 CLI 在选人、状态条、转录、汇总里都跟网页通道并列：同一句用户原话发
 * 过去，答案原样回来，进第一轮与后面的汇总/交锋材料。
 *
 * 四条刻意的边界：
 *
 * 1. **只被问，不动工程。** 不传 `permissionArgs`、工作目录固定在系统临时
 *    目录。一个答案不该顺手获得改文件的权限；改文件是 `agent.exec` 那条执行
 *    链的职责，有自己的授权与工作树。
 * 2. **不做流式。** headless 的 stdout 要到进程退出才完整，`askStream` 不实现，
 *    调用方会退回 `ask`——宁愿晚一点看到整段，也不假装在流。
 * 3. **失败要说清楚是哪一类。** 限流 / 额度 / 认证 / 网络 / 超时来自
 *    `classifyCliError`，不是把 stderr 整段糊到错误里。
 * 4. **不经过 shell。** argv 数组直接 spawn，问题原文作为单个参数。
 */

/** 一次问答的上限。超过就没在答题了，多半是卡在登录或网络。 */
export const CLI_ANSWER_TIMEOUT_MS = 240_000;
/** 只留尾部：回答是文本，不是日志。 */
const MAX_CAPTURE_CHARS = 400_000;
const KILL_GRACE_MS = 5000;
/** 与执行链相同的环境白名单：少一个 HOME 就可能找不到 CLI 自己的凭据。 */
const BASE_ENV = ['HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'TZ', 'TERM', 'LC_ALL'];

const running = new Map<string, { child: ChildProcess; markCancelled: () => void }>();

export interface CliAnswerOutcome {
  /** 已脱敏、已从结构化结果里取出的正文。 */
  text: string;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
  stderrTail: string;
  cliVersion: string | null;
  /** CLI 自己回报的停止原因；没有回报就不填，不拿退出码猜。 */
  finishReason?: string;
  /** CLI 自己的会话 id；支持 resume 的适配器用它续聊。 */
  sessionId?: string;
  errorClassification: CliErrorClassification | null;
}

export interface CliAnswerDeps {
  /** 注册表此刻的状态；关掉、找不到可执行文件、能力降级都在这里体现。 */
  view(cliId: string): CliAgentView | undefined;
  /** 真的跑一次 CLI。`requestId` 同时是取消键。 */
  run(input: {
    cliId: string;
    task: string;
    requestId: string;
    timeoutMs?: number;
    /** 已核对的 CLI 原生会话 id；支持 resume 的适配器才使用。 */
    resumeSessionId?: string;
  }): Promise<CliAnswerOutcome>;
  /** 终止一次正在跑的问答。 */
  cancel(requestId: string): boolean;
  /**
   * 原生工具循环：CLI 只通过应用私有 MCP 代理调用工具。
   * 没有这一项表示该 CLI 尚未验证原生工具传输。
   */
  runToolSession?: (input: {
    cliId: string;
    task: string;
    rootDir: string;
    mcpConfig: string;
    requestId: string;
    /** 任务 id；原生工具会话按它隔离 CLI 用户级配置。 */
    taskId?: string;
    /** 已核对连续性的原生会话 id；没有就开新会话。 */
    resumeSessionId?: string;
    timeoutMs?: number;
  }) => Promise<CliToolSessionOutcome>;
  /** 源端执行是否就绪；未配置时表示该 CLI 只能走应用执行。 */
  nativeReady?: (input: { cliId: string; preset: CliPermissionPreset }) => { ok: boolean; reason?: string };
  /**
   * 源端独立执行：CLI 用自己的工具跑完，执行期间不回调应用。
   * 没有这一项表示只支持应用执行（MCP 桥）。
   */
  runNative?: (input: {
    cliId: string;
    task: string;
    rootDir: string;
    taskId: string;
    roundId?: string;
    permissionPreset: CliPermissionPreset;
    resumeSessionId?: string;
    timeoutMs?: number;
    signal: AbortSignal;
  }) => Promise<CliNativeEvidence>;
}

export interface CliToolSessionOutcome {
  text: string;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
  stderrTail: string;
  finishReason?: string;
  sessionId?: string;
  toolUses: number;
  errorClassification: CliErrorClassification | null;
}

function trimTail(text: string): string {
  return text.length > MAX_CAPTURE_CHARS ? text.slice(text.length - MAX_CAPTURE_CHARS) : text;
}

function answerEnv(config: CliAgentConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of [...BASE_ENV, ...(config.envAllowlist ?? [])]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function terminate(child: ChildProcess, signal: NodeJS.Signals): void {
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

/**
 * 真的跑一次问答。
 *
 * 只有 spawn 本身失败才 reject；其余情况一律 resolve 一个带原因的结果，
 * 让「这一家为什么没答」能作为通道失败显示在转录里，而不是整轮挂掉。
 */
export function runCliAnswer(
  config: CliAgentConfig,
  input: { task: string; requestId: string; timeoutMs?: number; resumeSessionId?: string }
): Promise<CliAnswerOutcome> {
  const timeoutMs = Math.max(1000, Math.min(input.timeoutMs ?? CLI_ANSWER_TIMEOUT_MS, 1_800_000));
  const started = Date.now();
  const args = config.args.map(arg => arg.split('{task}').join(input.task));
  // 同源续聊：适配器声明了 resumeArgs 才沿用旧会话；否则新会话并如实记录
  // 一个新的 sessionId，下一轮不会假装续上了上一轮。
  let sessionId = input.resumeSessionId;
  if (sessionId && config.resumeArgs && config.resumeArgs.length > 0) {
    args.push(...config.resumeArgs.map(arg => arg.split('{sessionId}').join(sessionId!)));
  } else if (config.newSessionArgs && config.newSessionArgs.length > 0) {
    sessionId = randomUUID();
    args.push(...config.newSessionArgs.map(arg => arg.split('{sessionId}').join(sessionId!)));
  }
  // permissionArgs 故意不加：回答不该顺手拿到写盘权限。
  // answerArgs 只放该 CLI 的“纯回答”参数（例如 Qoder 的 --tools ''），
  // 让没有审批 UI 的规划/回答进程不要去尝试 Bash。
  args.push(...(config.answerArgs ?? []));

  let child: ChildProcess;
  try {
    child = spawn(config.command, args, {
      cwd: os.tmpdir(),
      env: answerEnv(config),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true
    });
  } catch (error) {
    return Promise.reject(error);
  }

  return new Promise<CliAnswerOutcome>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    /** 用户点了「停止等待」：这是取消，不是失败，两者不能混成一类错误。 */
    const markCancelled = () => {
      cancelled = true;
      terminate(child, 'SIGTERM');
      const force = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) terminate(child, 'SIGKILL');
      }, KILL_GRACE_MS);
      force.unref?.();
    };
    running.set(input.requestId, { child, markCancelled });

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running.delete(input.requestId);
      const parsed = parseCliResultJson(stdout);
      const text = redactSecrets(
        parsed && typeof parsed.result === 'string' ? parsed.result : trimTail(stdout)
      );
      const finishReason = parsed && typeof parsed.stop_reason === 'string'
        ? parsed.stop_reason
        : parsed && typeof parsed.stopReason === 'string'
          ? parsed.stopReason
          : undefined;
      const reportedSession = parsed && typeof parsed.session_id === 'string'
        ? parsed.session_id
        : parsed && typeof parsed.sessionId === 'string'
          ? parsed.sessionId
          : undefined;
      const finalSession = reportedSession ?? sessionId;
      const stderrTail = redactSecrets(trimTail(stderr).slice(-8000));
      resolve({
        text,
        exitCode,
        timedOut,
        cancelled,
        durationMs: Date.now() - started,
        stderrTail,
        cliVersion: config.version ?? null,
        ...(finishReason ? { finishReason } : {}),
        ...(finalSession ? { sessionId: finalSession } : {}),
        errorClassification: classifyCliError({
          exitCode,
          signal,
          timedOut,
          cancelled,
          parsed,
          stderrTail
        })
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate(child, 'SIGTERM');
      const force = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) terminate(child, 'SIGKILL');
      }, KILL_GRACE_MS);
      force.unref?.();
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = trimTail(stdout + chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = trimTail(stderr + chunk.toString('utf8'));
    });
    child.on('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running.delete(input.requestId);
      const code = (error as NodeJS.ErrnoException).code;
      reject(
        code === 'ENOENT'
          ? new Error(`找不到可执行文件「${config.command}」：GUI 应用的 PATH 可能不含它，请在设置里填绝对路径`)
          : error
      );
    });
    child.on('exit', (code, signal) => finish(code, signal));
  });
}

/** 「停止等待」：终止一个还在跑的 CLI 回答进程。返回是否真有进程被掐。 */
export function cancelCliAnswer(requestId: string): boolean {
  const entry = running.get(requestId);
  if (!entry) return false;
  entry.markCancelled();
  return true;
}

/**
 * 跑一次原生工具循环。
 *
 * CLI 只负责模型回合；工具通过私有 MCP 代理回到主进程网关。stdout 按
 * stream-json 逐行解析，保留真实 tool_use 次数、session 与停止原因；
 * 不把 CLI 的 tool_result 当作应用执行事实（应用事实来自网关事件）。
 */
export function runCliToolSession(
  config: CliAgentConfig,
  input: {
    task: string;
    rootDir: string;
    mcpConfig: string;
    requestId: string;
    /** 任务 id；同一任务跨轮必须落到同一个隔离配置根。 */
    taskId?: string;
    /** 隔离根，通常由主进程指向 userData/cli-isolation。 */
    isolationRoot?: string;
    resumeSessionId?: string;
    timeoutMs?: number;
  }
): Promise<CliToolSessionOutcome> {
  const timeoutMs = Math.max(1000, Math.min(input.timeoutMs ?? CLI_ANSWER_TIMEOUT_MS, 1_800_000));
  const started = Date.now();
  const template = config.toolSessionArgs ?? [];
  if (template.length === 0) {
    return Promise.reject(new Error(`${config.label} 尚未验证原生工具传输，不能用于实施`));
  }
  const args = template.map(arg => arg.split('{task}').join(input.task));
  if (!template.some(arg => arg.includes('{task}'))) args.push(input.task);
  args.push('--mcp-config', input.mcpConfig);
  let isolatedConfigDir: string | null = null;
  if (config.sessionIsolation) {
    if (!input.isolationRoot) {
      return Promise.reject(new Error(`${config.label} 配置了任务级会话隔离，但没有提供隔离目录`));
    }
    if (!input.taskId) {
      return Promise.reject(new Error(`${config.label} 需要 taskId 才能隔离会话配置，拒绝使用用户级配置`));
    }
    try {
      isolatedConfigDir = prepareCliSessionConfig(config, {
        isolationRoot: input.isolationRoot,
        taskId: input.taskId
      });
    } catch (error) {
      return Promise.reject(error);
    }
    args.push(...configDirArgs(config, isolatedConfigDir));
  }
  if (input.resumeSessionId) {
    const resume = (config.resumeArgs ?? []).map(arg => arg.split('{sessionId}').join(input.resumeSessionId!));
    if (resume.length === 0) {
      return Promise.reject(new Error(`${config.label} 未配置原生会话恢复参数，不能假装从原会话继续`));
    }
    args.push(...resume);
  } else if (config.newSessionArgs?.length) {
    // 显式给新会话一个 id：即使用户级配置里还留着「最近一次会话」，也不会被
    // `--continue` / CLI 自己的恢复逻辑捡起来。
    const sessionId = randomUUID();
    args.push(...config.newSessionArgs.map(arg => arg.split('{sessionId}').join(sessionId)));
  }
  const env = answerEnv(config);
  // 用环境变量指定配置根的 CLI：任务目录覆盖用户级目录，避免插件/其他 MCP 跟进来。
  const envKey = config.sessionIsolation?.configDirEnv;
  if (envKey && isolatedConfigDir) env[envKey] = isolatedConfigDir;
  // MCP 代理自己的 env 已带 ELECTRON_RUN_AS_NODE；不要把它注入 CLI 本体，
  // 否则以 Electron 运行时实现的 CLI 可能被改成 Node 模式。

  let child: ChildProcess;
  try {
    child = spawn(config.command, args, {
      cwd: input.rootDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true
    });
  } catch (error) {
    return Promise.reject(error);
  }

  return new Promise<CliToolSessionOutcome>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let finalText = '';
    let assistantText = '';
    let finishReason: string | undefined;
    let sessionId: string | undefined;
    let toolUses = 0;

    const markCancelled = () => {
      cancelled = true;
      terminate(child, 'SIGTERM');
      const force = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) terminate(child, 'SIGKILL');
      }, KILL_GRACE_MS);
      force.unref?.();
    };
    running.set(input.requestId, { child, markCancelled });

    const consumeLine = (line: string) => {
      if (!line.trim()) return;
      let event: Record<string, any>;
      try { event = JSON.parse(line) as Record<string, any>; } catch { return; }
      if (typeof event.session_id === 'string') sessionId = event.session_id;
      if (event.type === 'result') {
        if (typeof event.result === 'string') finalText = event.result;
        if (typeof event.stop_reason === 'string') finishReason = event.stop_reason;
      }
      if (event.type === 'assistant' && event.message && Array.isArray(event.message.content)) {
        for (const item of event.message.content) {
          if (item?.type === 'text' && typeof item.text === 'string') assistantText += item.text;
          if (item?.type === 'tool_use') toolUses += 1;
        }
      }
    };

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running.delete(input.requestId);
      const text = redactSecrets((finalText || assistantText).trim());
      const stderrTail = redactSecrets(trimTail(stderr).slice(-8000));
      resolve({
        text,
        exitCode,
        timedOut,
        cancelled,
        durationMs: Date.now() - started,
        stderrTail,
        ...(finishReason ? { finishReason } : {}),
        ...(sessionId ? { sessionId } : {}),
        toolUses,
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

    const timer = setTimeout(() => {
      timedOut = true;
      terminate(child, 'SIGTERM');
      const force = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) terminate(child, 'SIGKILL');
      }, KILL_GRACE_MS);
      force.unref?.();
    }, timeoutMs);

    let buffered = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      let index = buffered.indexOf('\n');
      while (index >= 0) {
        consumeLine(buffered.slice(0, index));
        buffered = buffered.slice(index + 1);
        index = buffered.indexOf('\n');
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = trimTail(stderr + chunk.toString('utf8'));
    });
    child.on('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running.delete(input.requestId);
      reject(error);
    });
    child.on('exit', (code, signal) => {
      if (buffered.trim()) consumeLine(buffered);
      finish(code, signal);
    });
  });
}

function identityOf(cliId: string, label: string): SubAgentIdentity {
  return {
    id: `cli:${cliId}`,
    label,
    kind: 'provider',
    role: 'CLI 软件源（被问的通道，不是页面）'
  };
}

function failureOf(outcome: CliAnswerOutcome): string | null {
  if (outcome.cancelled) return '这次提问被取消了';
  if (outcome.timedOut) return `超过 ${Math.round(CLI_ANSWER_TIMEOUT_MS / 1000)} 秒没有答完，已终止`;
  const classified = outcome.errorClassification;
  if (classified) {
    const evidence = classified.evidence ? `（${classified.evidence}）` : '';
    return `${classified.kind}${evidence}`;
  }
  if (outcome.exitCode !== null && outcome.exitCode !== 0) {
    const tail = outcome.stderrTail.trim().split('\n').filter(Boolean).slice(-2).join(' ');
    return `退出码 ${outcome.exitCode}${tail ? `：${tail}` : ''}`;
  }
  if (!outcome.text.trim()) return '没有输出任何回答';
  return null;
}

/**
 * 源端执行的失败判定：只看进程事实。
 *
 * 空正文不算失败——CLI 可能只改文件不回话，事实由 diff 与验收报告给出；
 * 反过来，正文写得再像「完成了」也不能抵消非零退出码或超时。
 */
function nativeFailureOf(evidence: CliNativeEvidence): string | null {
  if (evidence.cancelled) return '这次执行被取消了';
  if (evidence.timedOut) return `超过 ${Math.round(CLI_ANSWER_TIMEOUT_MS / 1000)} 秒没有完成，已终止进程组`;
  const classified = evidence.errorClassification;
  if (classified) {
    const detail = classified.evidence ? `（${classified.evidence}）` : '';
    return `${classified.kind}${detail}`;
  }
  if (evidence.exitCode !== null && evidence.exitCode !== 0) {
    const tail = evidence.stderrTail.trim().split('\n').filter(Boolean).slice(-2).join(' ');
    return `退出码 ${evidence.exitCode}${tail ? `：${tail}` : ''}`;
  }
  return null;
}

export class CliAnswerAgent implements SubAgent {
  readonly identity: SubAgentIdentity;
  readonly id: string;
  readonly label: string;

  private seq = 0;
  /** 正在等待的请求：停止时要把它们全部掐掉。 */
  private readonly pending = new Set<string>();

  constructor(readonly cliId: string, private readonly deps: CliAnswerDeps) {
    const view = deps.view(cliId);
    this.id = `cli:${cliId}`;
    this.label = view?.label ?? `CLI ${cliId}`;
    this.identity = identityOf(cliId, this.label);
  }

  /** 选人策略与报错文案靠它区分「软件源」，不用 instanceof 猜。 */
  get sourceType(): 'cli' {
    return 'cli';
  }

  async health(): Promise<ChannelStatus> {
    const view = this.deps.view(this.cliId);
    if (!view) {
      return {
        id: this.id,
        label: this.label,
        sourceType: 'cli',
        available: false,
        loggedIn: false,
        pageReady: false,
        generating: false,
        detail: '注册表里没有这个 CLI'
      };
    }
    return {
      id: this.id,
      label: view.label,
      sourceType: 'cli',
      available: view.available,
      // CLI 没有「登录页面」这两个概念。这里写的是「不缺这两样」，
      // 真正的原因在 detail 里（关掉了 / 没装 / 能力未验证）。
      loggedIn: view.available,
      pageReady: view.available,
      generating: false,
      ...(view.reason ? { detail: view.reason } : {})
    };
  }

  async ask(task: SubAgentTask): Promise<SubAgentAnswer> {
    const requestId = task.requestId ?? `${this.id}-${++this.seq}-${Date.now()}`;
    if (task.signal?.aborted) throw new Error('这次提问被取消了');
    const onAbort = () => this.deps.cancel(requestId);
    task.signal?.addEventListener('abort', onAbort, { once: true });
    const started = Date.now();
    this.pending.add(requestId);
    /**
     * CLI 只有一个 stdin 提示，没有 system 轮次。辩论 / 汇总的材料（别人的
     * 回答、辩题、角色要求）必须随提示一起发过去，否则它只看到一句辩题、
     * 拿不到要交锋的内容。
     *
     * 第一轮没有 system / context：这一句就是用户原话，逐字不改——「问什么
     * 发什么」那条硬规则在 CLI 上同样成立。网页通道不受影响：它永远只收到
     * question（见 `SubAgentTask` 的字段注释）。
     */
    const material = [...(task.system ?? []), ...(task.context ?? [])].filter(part => part.trim());
    const prompt = material.length === 0 ? task.question : [...material, task.question].join('\n\n');
    let outcome: CliAnswerOutcome;
    try {
      outcome = await this.deps.run({
        cliId: this.cliId,
        task: prompt,
        requestId,
        timeoutMs: task.timeoutMs,
        ...(task.resumeSessionId ? { resumeSessionId: task.resumeSessionId } : {})
      });
    } finally {
      this.pending.delete(requestId);
      task.signal?.removeEventListener('abort', onAbort);
    }
    const failure = failureOf(outcome);
    // 只报原因，不带自己的名字：上层显示时已经写了「Claude CLI：…」，
    // 这里再加一次会变成「Claude CLI：Claude CLI：RATE_LIMITED」。
    if (failure) {
      const error = new Error(failure) as Error & { code?: 'timeout' | 'cancelled' };
      if (outcome.timedOut) error.code = 'timeout';
      else if (outcome.cancelled) error.code = 'cancelled';
      throw error;
    }
    return {
      agentId: this.id,
      text: outcome.text,
      ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
      receivedAt: Date.now(),
      attribution: {
        requestId,
        note: `cli:${this.cliId}${outcome.cliVersion ? `@${outcome.cliVersion}` : ''}`
      },
      stage: task.stage,
      requestId,
      // 进程输出里没有 token 用量；null 不是 0。
      usage: null,
      ...(outcome.finishReason ? { finishReason: outcome.finishReason } : {}),
      latencyMs: outcome.durationMs > 0 ? outcome.durationMs : Date.now() - started
    };
  }

  async runToolSession(session: import('../../shared/tool-session').ToolSession): Promise<string> {
    if (!this.deps.runToolSession && !this.deps.runNative) {
      throw new Error(`${this.label} 尚未验证原生工具传输，不能用于实施；不会回退旧执行协议`);
    }
    const requestId = `${this.id}-${++this.seq}-${Date.now()}`;
    if (session.signal.aborted) throw new Error('任务已停止');
    const onAbort = () => this.deps.cancel(requestId);
    session.signal.addEventListener('abort', onAbort, { once: true });
    this.pending.add(requestId);
    session.modelStarted(requestId, this.id);
    try {
      // 源端执行优先：CLI 自己跑工具循环。没有能力记录就走应用执行，
      // 但这条路径由调用方（native-task-runner）显式选择并记日志，
      // 不在这里静默改道。
      const preset = session.permissionPreset;
      const nativeReady = preset && this.deps.runNative
        ? this.deps.nativeReady?.({ cliId: this.cliId, preset }) ?? { ok: false, reason: '没有能力记录' }
        : { ok: false, reason: '本轮没有权限档' };
      if (preset && nativeReady.ok && this.deps.runNative) {
        const evidence = await this.deps.runNative({
          cliId: this.cliId,
          task: session.question,
          rootDir: session.rootDir,
          // 源端执行必须有任务身份（配置隔离与会话绑定都靠它）；
          // 没有 taskId 时用本次请求 id 兜底，绝不落回用户级配置。
          taskId: session.taskId ?? requestId,
          ...(session.roundId ? { roundId: session.roundId } : {}),
          permissionPreset: preset,
          ...(session.sessionId ? { resumeSessionId: session.sessionId } : {}),
          timeoutMs: CLI_ANSWER_TIMEOUT_MS,
          signal: session.signal
        });
        session.cliEvidence?.(evidence);
        const failure = nativeFailureOf(evidence);
        if (failure) {
          session.modelFinished(requestId, null, failure);
          throw new Error(failure);
        }
        session.modelFinished(requestId, null);
        session.output(evidence.text);
        if (evidence.sessionId) session.saveSession(evidence.sessionId);
        return evidence.text;
      }
      if (!this.deps.runToolSession) {
        throw new Error(`${this.label} 源端执行未就绪（${nativeReady.reason ?? '未验证'}），且没有应用执行配置`);
      }
      const outcome = await this.deps.runToolSession({
        cliId: this.cliId,
        task: session.question,
        rootDir: session.rootDir,
        mcpConfig: session.mcpConfig ?? '',
        requestId,
        ...(session.taskId ? { taskId: session.taskId } : {}),
        ...(session.sessionId ? { resumeSessionId: session.sessionId } : {}),
        timeoutMs: CLI_ANSWER_TIMEOUT_MS
      });
      const failure = failureOf(outcome as unknown as CliAnswerOutcome);
      if (failure) throw new Error(failure);
      session.modelFinished(requestId, null);
      session.output(outcome.text);
      if (outcome.sessionId) session.saveSession(outcome.sessionId);
      return outcome.text;
    } catch (error) {
      session.modelFinished(requestId, null, error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.pending.delete(requestId);
      session.signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * 源端执行是否就绪。`native-task-runner` 用它在**建桥之前**决定走哪条路，
   * 避免先起一个 MCP 桥再发现应当走源端。
   */
  nativeExecutionReady(preset: CliPermissionPreset): { ok: boolean; reason?: string } {
    if (!this.deps.runNative) return { ok: false, reason: '没有配置源端执行器' };
    return this.deps.nativeReady?.({ cliId: this.cliId, preset }) ?? { ok: false, reason: '没有能力记录' };
  }

  cancel(requestId: string): void {
    this.deps.cancel(requestId);
    this.pending.delete(requestId);
  }

  /** 「停止等待」：这个来源上还在跑的问答全部终止。 */
  cancelAll(): void {
    for (const requestId of this.pending) this.deps.cancel(requestId);
    this.pending.clear();
  }
}
