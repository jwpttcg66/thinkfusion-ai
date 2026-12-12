import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { READ_ONLY_TOOLS, type AgentEvent, type TaskGrant } from '../../shared/contracts';
import {
  canonicalToolName,
  changedPathsOf,
  checkToolArguments,
  type ToolCallIdentity,
  type ToolCallRequest,
  type ToolCallResult,
  type ToolCallStatus
} from '../../shared/tool-call';

export interface ToolGatewayExecution {
  ok: boolean;
  status?: string;
  result?: unknown;
  verified?: boolean;
  error?: string;
  errorCode?: string;
  durationMs?: number;
}

export type ToolGatewayExecutor = (input: {
  tool: string;
  args: Record<string, unknown>;
  identity: ToolCallIdentity;
}) => Promise<ToolGatewayExecution>;

export interface ToolGatewayOptions {
  /** 真实工具请求上限；未登记、参数错误、被拒绝也计数。 */
  /** 应用侧拒绝也要进入活动流，不能只回给模型。 */
  emit?: (event: AgentEvent) => void;
  /**
   * 暂停/取消后禁止新派发（FV-05）。
   *
   * 模型可能在被叫停后仍返回一个已经生成的工具调用；此时若直接执行，
   * 取消结果就会被迟到副作用改写。返回 true 时这次调用只登记拒绝，不落盘。
   */
  isStopped?: () => boolean;
  /**
   * 生命周期钩子（PreToolUse / PostToolUse）。
   *
   * 钩子只能收紧或改写本次调用：拒绝优先；改写只作用于 shell.run 的命令，
   * 仍然经过下面的参数校验与授权，不能越过工具白名单/权限档/路径约束。
   */
  runHook?: (input: {
    event: 'PreToolUse' | 'PostToolUse';
    tool: string;
    args: Record<string, unknown>;
    cwd?: string;
    result?: unknown;
  }) => Promise<{ permission?: 'allow' | 'deny' | 'ask' | null; reason?: string; updatedCommand?: string } | null | undefined>;
}

function sha256(buffer: Buffer | string): string {
  return createHash('sha256').update(buffer).digest('hex');
}

const PATH_FIELDS = ['path', 'cwd', 'from', 'to', 'destination', 'output', 'pathA', 'pathB'] as const;
const PATH_LIST_FIELDS = ['sources'] as const;

/**
 * 单次工具调用的应用侧入口。
 *
 * 模型看到的是业务参数；这里负责把它变成可信调用：确认工具登记、参数严格
 * 匹配、读写版本由应用绑定。模型既不能传 taskId/grant/终态，也不能猜覆盖
 * 已有文件所需的 hash。
 */
export class ToolGateway {
  /** 本任务已读到的文件版本；key 是解析后的绝对路径。 */
  private readonly readHashes = new Map<string, string>();
  /** 网关真实受理过的每一次调用；CLI 桥直接调这里，报告也必须从这里取。 */
  private readonly results: ToolCallResult[] = [];

  constructor(
    private readonly grant: TaskGrant,
    private readonly identity: Omit<ToolCallIdentity, 'callId' | 'sourceCallId'>,
    private readonly execute: ToolGatewayExecutor,
    private readonly options: ToolGatewayOptions = {}
  ) {}

  getResults(): readonly ToolCallResult[] {
    return this.results;
  }

  /**
   * 模型（尤其外部 CLI）经常传工作区内的绝对路径。权限边界仍然按授权根目录
   * 判定，但只要绝对路径确实落在根目录内，就归一化成相对路径再交给执行器；
   * 根目录外一律拒绝。完全访问模式保持原样，避免把模型给的绝对路径改窄。
   */
  private async normalizePaths(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.grant.permissionPreset === 'danger-full-access') return args;
    const root = path.resolve(this.grant.rootDir);
    const realRoot = await fs.realpath(root).catch(() => root);

    const normalize = async (value: string): Promise<string> => {
      if (!path.isAbsolute(value)) return value;
      const resolved = path.resolve(value);
      // macOS 的 `/var` 是 `/private/var` 的符号链接：授权根可能是真实路径，
      // 模型给的却是链接路径。按词法路径与 realpath 各判一次，命中哪个就按哪个
      // 求相对路径；两者都不在根内才拒绝。
      const candidates = new Set<string>([resolved]);
      try {
        candidates.add(await fs.realpath(resolved));
      } catch {
        const parent = path.dirname(resolved);
        try {
          candidates.add(path.join(await fs.realpath(parent), path.basename(resolved)));
        } catch {
          // 父目录也不存在：只按词法路径判断，交给执行器的越界检查兜底。
        }
      }
      for (const candidate of candidates) {
        for (const base of [root, realRoot]) {
          const relative = path.relative(base, candidate);
          if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
            return (relative || '.').split(path.sep).join('/');
          }
        }
      }
      throw new Error(`路径越过授权根目录：${value}`);
    };

    const next = { ...args };
    for (const key of PATH_FIELDS) {
      const value = next[key];
      if (typeof value === 'string' && value.trim()) next[key] = await normalize(value);
    }
    for (const key of PATH_LIST_FIELDS) {
      const value = next[key];
      if (Array.isArray(value)) {
        next[key] = await Promise.all(
          value.map(item => (typeof item === 'string' && item.trim() ? normalize(item) : Promise.resolve(item)))
        );
      }
    }
    return next;
  }

  private filePathOf(args: Record<string, unknown>): string | null {
    const raw = args.path;
    if (typeof raw !== 'string' || !raw.trim()) return null;
    if (this.grant.permissionPreset === 'danger-full-access') {
      return path.resolve(path.isAbsolute(raw) ? raw : path.join(this.grant.rootDir, raw));
    }
    if (path.isAbsolute(raw)) throw new Error('只允许使用授权目录内的相对路径');
    if (raw === '.') return path.resolve(this.grant.rootDir);
    const parts = raw.split(/[\\/]/);
    if (parts.some(part => !part || part === '.' || part === '..')) {
      throw new Error('路径包含非法片段');
    }
    return path.resolve(this.grant.rootDir, raw);
  }

  private async currentHash(file: string): Promise<string | null> {
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile()) return null;
      return sha256(await fs.readFile(file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  /**
   * 覆盖写/编辑已有文件时，expectedHash 只能来自应用记录的实际读取版本。
   * 没有读过或读后被改过都拒绝，不把「模型说它读过」当事实。
   */
  private async bindExpectedHash(tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!['fs.writeFile', 'fs.edit', 'fs.applyPatch'].includes(tool)) return args;
    const file = this.filePathOf(args);
    if (!file) return args;
    const current = await this.currentHash(file);
    if (current === null) {
      // 新文件不需要 hash；同时清掉模型可能带上的 overwrite。
      const next = { ...args };
      delete next.expectedHash;
      if (tool === 'fs.writeFile') delete next.overwrite;
      return next;
    }
    // 完全权限档的本意就是允许改文件；文件系统工具会用 expectedHash 做
    // 哈希核对 + 原子替换。这里再要求「先读」会把重跑同一任务卡死
    // （2026-12-03 真机：hello.html 已生成，后续每轮重写都被网关拒绝）。
    if (this.grant.permissionPreset === 'danger-full-access') {
      return { ...args, expectedHash: current };
    }
    // 内容相同就是同一条写操作重发，直接按幂等放行；文件系统工具会返回
    // `unchanged:true`，不产生一次假失败，也不把任务拖进修复轮。
    if (tool === 'fs.writeFile' && typeof args.content === 'string') {
      try {
        if ((await fs.readFile(file, 'utf8')) === args.content) {
          return { ...args, expectedHash: current };
        }
      } catch {
        // 读不出来就继续走下面的「必须先读取」安全拒绝。
      }
    }
    const read = this.readHashes.get(file);
    if (!read) {
      throw new Error(`目标文件已存在，必须先读取它再修改：${String(args.path)}`);
    }
    if (read !== current) {
      throw new Error(`读取后文件已变化，拒绝沿用旧版本：${String(args.path)}`);
    }
    return { ...args, expectedHash: current };
  }

  private rememberRead(tool: string, args: Record<string, unknown>, result: unknown): void {
    if (!['fs.readFile', 'fs.stat', 'fs.search'].includes(tool)) return;
    if (!result || typeof result !== 'object') return;
    const value = result as Record<string, unknown>;
    const file = this.filePathOf(args);
    if (!file) return;
    const hash = typeof value.sha256 === 'string'
      ? value.sha256
      : Array.isArray(value.matches) && value.matches.length === 1
        && value.matches[0] && typeof value.matches[0] === 'object'
        && typeof (value.matches[0] as Record<string, unknown>).sha256 === 'string'
        ? String((value.matches[0] as Record<string, unknown>).sha256)
        : null;
    if (hash) this.readHashes.set(file, hash);
  }

  private rememberWrite(tool: string, args: Record<string, unknown>, result: unknown): void {
    if (!['fs.writeFile', 'fs.edit', 'fs.applyPatch', 'fs.appendFile'].includes(tool)) return;
    if (!result || typeof result !== 'object') return;
    const value = result as Record<string, unknown>;
    const file = this.filePathOf(args);
    if (!file) return;
    if (typeof value.sha256 === 'string') this.readHashes.set(file, value.sha256);
    else this.readHashes.delete(file);
  }

  async call(input: {
    nativeName: string;
    args: unknown;
    sourceCallId?: string;
    argumentError?: string;
  }): Promise<ToolCallResult> {
    const result = await this.callInternal(input);
    this.results.push(result);
    return result;
  }

  private async callInternal(input: {
    nativeName: string;
    args: unknown;
    sourceCallId?: string;
    argumentError?: string;
  }): Promise<ToolCallResult> {
    const startedAt = Date.now();
    const callId = `call-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const canonical = canonicalToolName(input.nativeName);
    const reject = (
      tool: string,
      args: Record<string, unknown>,
      error: string,
      errorCode: string
    ): ToolCallResult => {
      const result: ToolCallResult = {
        call: {
          ...this.identity,
          callId,
          ...(input.sourceCallId ? { sourceCallId: input.sourceCallId } : {}),
          tool: tool as never,
          args,
          requestedAt: startedAt
        },
        status: 'rejected',
        error,
        errorCode,
        verified: false,
        durationMs: 0
      };
      try {
        this.options.emit?.({
          type: 'step.failed',
          at: Date.now(),
          taskId: this.identity.taskId,
          roundId: this.identity.roundId,
          stepId: callId,
          callId,
          tool,
          error,
          args,
          durationMs: 0
        });
      } catch {
        // 观测旁路失败不能改变拒绝事实。
      }
      return result;
    };
    const base = {
      taskId: this.identity.taskId,
      runId: this.identity.runId,
      roundId: this.identity.roundId,
      participantId: this.identity.participantId,
      sourceType: this.identity.sourceType,
      sourceId: this.identity.sourceId
    };
    // 暂停/取消先禁止新派发：在途模型迟到的工具调用只能登记为拒绝，
    // 不能继续落盘，否则取消结果会被之后的副作用覆盖。
    if (this.options.isStopped?.()) {
      return reject(
        input.nativeName,
        {},
        '任务已暂停或取消，这次工具调用没有执行',
        'TASK_STOPPED'
      );
    }
    if (!canonical) {
      return reject(input.nativeName, {}, `未登记的原生工具：${input.nativeName}`, 'TOOL_NOT_REGISTERED');
    }
    if (!this.grant.allowedTools.includes(canonical)) {
      return reject(canonical, {}, `未授权工具：${canonical}`, 'TOOL_NOT_ALLOWED');
    }
    if (
      this.grant.permissionPreset === 'read-only'
      && !(READ_ONLY_TOOLS as readonly string[]).includes(canonical)
    ) {
      return reject(canonical, {}, '当前权限为“仅可查看”，禁止文件修改与命令执行', 'TOOL_NOT_ALLOWED');
    }
    if (input.argumentError) {
      return reject(canonical, {}, `工具参数不是合法 JSON：${input.argumentError}`, 'TOOL_ARGS_INVALID');
    }
    if (!input.args || typeof input.args !== 'object' || Array.isArray(input.args)) {
      return reject(canonical, {}, '工具参数必须是对象', 'TOOL_ARGS_INVALID');
    }
    let args = { ...(input.args as Record<string, unknown>) };
    try {
      args = await this.normalizePaths(args);
      this.filePathOf(args);
    } catch (error) {
      return reject(
        canonical,
        args,
        error instanceof Error ? error.message : String(error),
        'PATH_DENIED'
      );
    }
    try {
      args = await this.bindExpectedHash(canonical, args);
    } catch (error) {
      return reject(
        canonical,
        args,
        error instanceof Error ? error.message : String(error),
        'OBSERVATION_REQUIRED'
      );
    }
    const checked = checkToolArguments(canonical, args);
    if (!checked.ok) {
      return reject(canonical, {}, checked.error, 'TOOL_ARGS_INVALID');
    }
    args = checked.args;

    // 钩子在参数校验/路径绑定之后、真正执行之前运行：拒绝即停止；
    // 对 shell.run 的改写只替换命令文本，后面仍按同一套授权执行。
    const hookCwd = typeof args.cwd === 'string' ? args.cwd : this.grant.rootDir;
    if (this.options.runHook) {
      const hook = await this.options.runHook({
        event: 'PreToolUse',
        tool: canonical,
        args,
        cwd: hookCwd
      }).catch(() => ({ permission: 'deny' as const, reason: '钩子运行失败，已按拒绝处理' }));
      if (hook?.permission === 'deny') {
        return reject(canonical, args, hook.reason ?? '钩子拒绝了这次调用', 'HOOK_DENIED');
      }
      if (hook?.updatedCommand && canonical === 'shell.run' && typeof args.command === 'string') {
        args = { ...args, command: hook.updatedCommand };
      }
    }

    const call: ToolCallRequest = {
      ...base,
      callId,
      ...(input.sourceCallId ? { sourceCallId: input.sourceCallId } : {}),
      tool: canonical,
      args,
      requestedAt: startedAt
    };
    try {
      const outcome = await this.execute({ tool: canonical, args, identity: call });
      if (!outcome.ok) {
        const status: ToolCallStatus = outcome.status === 'cancelled'
          ? 'cancelled'
          : outcome.status === 'rejected'
            ? 'rejected'
            : 'failed';
        return {
          call,
          status,
          ...(outcome.result !== undefined ? { result: outcome.result } : {}),
          error: outcome.error ?? '工具执行失败',
          ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
          verified: outcome.verified === true,
          durationMs: outcome.durationMs ?? Date.now() - startedAt
        };
      }
      this.rememberRead(canonical, args, outcome.result);
      this.rememberWrite(canonical, args, outcome.result);
      if (this.options.runHook) {
        void this.options.runHook({
          event: 'PostToolUse',
          tool: canonical,
          args,
          cwd: hookCwd,
          result: outcome.result
        }).catch(() => undefined);
      }
      const changedPaths = changedPathsOf(outcome.result);
      return {
        call,
        status: 'completed',
        result: outcome.result,
        verified: outcome.verified === true,
        durationMs: outcome.durationMs ?? Date.now() - startedAt,
        ...(changedPaths.length > 0 ? { changedPaths } : {})
      };
    } catch (error) {
      const failed: ToolCallResult = {
        call,
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
        errorCode: 'TOOL_ERROR',
        verified: false,
        durationMs: Date.now() - startedAt
      };
      try {
        this.options.emit?.({
          type: 'step.failed',
          at: Date.now(),
          taskId: base.taskId,
          roundId: base.roundId,
          stepId: callId,
          callId,
          tool: canonical,
          error: failed.error ?? '工具执行失败',
          args,
          durationMs: failed.durationMs
        });
      } catch {
        // 观测旁路失败不能改变失败事实。
      }
      return failed;
    }
  }
}
