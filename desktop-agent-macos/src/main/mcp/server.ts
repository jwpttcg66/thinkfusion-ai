/**
 * 对外 ThinkFusion MCP Server 的协议映射。
 *
 * 这里没有第二个任务系统：每次工具调用都进 `RuntimeApi`，与桌面共用同一份
 * 任务、授权、事件与交付。本文件只负责：
 * - MCP initialize / tools / resources 的形状；
 * - 参数校验与错误文本；
 * - 客户端 token → RuntimeCaller 的解析入口。
 */

import type { AgentTask } from '../../shared/contracts';
import type { RuntimeCaller } from '../../shared/mcp';
import type { SkillRecord } from '../../shared/skills';
import type { RuntimeApi, RuntimeDeliverable, RuntimeEventPage, RuntimeReportView, TaskSnapshot } from '../runtime-api';
import {
  RpcError,
  RPC_ERRORS,
  failure,
  isNotification,
  isRequest,
  success,
  type JsonRpcId,
  type JsonRpcRequest,
  type JsonRpcResponse
} from './protocol';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'thinkfusion', version: '1.0.0' };
const MAX_TEXT_RESULT = 200_000;

interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

interface ResourceDefinition {
  uri: string;
  name: string;
  description?: string;
  mimeType: string;
}

function textResult(payload: unknown, isError = false) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  return {
    content: [{ type: 'text', text: text.length > MAX_TEXT_RESULT ? `${text.slice(0, MAX_TEXT_RESULT)}\n…（结果超长，已截断）` : text }],
    ...(payload && typeof payload === 'object' && !Array.isArray(payload) ? { structuredContent: payload } : {}),
    ...(isError ? { isError: true } : {})
  };
}

function requireString(args: Record<string, unknown>, key: string, max = 2000): string {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) throw new RpcError(RPC_ERRORS.invalidParams, `${key} 必须是非空字符串`);
  if (value.length > max) throw new RpcError(RPC_ERRORS.invalidParams, `${key} 超过长度上限（${max}）`);
  return value;
}

function optionalString(args: Record<string, unknown>, key: string, max = 2000): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length > max) throw new RpcError(RPC_ERRORS.invalidParams, `${key} 必须是不超过 ${max} 字符的字符串`);
  return value;
}

function optionalNumber(args: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new RpcError(RPC_ERRORS.invalidParams, `${key} 必须是 ${min}–${max} 之间的数字`);
  }
  return value;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new RpcError(RPC_ERRORS.invalidParams, `${key} 必须是布尔值`);
  return value;
}

function stringArray(args: Record<string, unknown>, key: string, maxItems = 50): string[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item)) {
    throw new RpcError(RPC_ERRORS.invalidParams, `${key} 必须是字符串数组`);
  }
  if (value.length > maxItems) throw new RpcError(RPC_ERRORS.invalidParams, `${key} 超过条目上限（${maxItems}）`);
  return value as string[];
}

const TOOLS: readonly ToolDefinition[] = [
  {
    name: 'thinkfusion_submit_task',
    description:
      '在 ThinkFusion 提交一条真实工程任务。必须提供 idempotencyKey：同一个调用者重复提交同一个键只会产生一个 taskId。' +
      '桌面会看到同一条任务；返回后可用 get/wait/list_events 读取进度。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', minLength: 1, maxLength: 20000 },
        permissionPreset: { type: 'string', enum: ['read-only', 'workspace-write'] },
        workspaceRoot: { type: 'string', description: '工程根目录，必须落在客户端授权范围内' },
        skillIds: { type: 'array', items: { type: 'string' }, description: '本次任务显式选用的已导入技能' },
        goalId: { type: 'string' },
        idempotencyKey: { type: 'string', minLength: 1, maxLength: 200 }
      },
      required: ['prompt', 'permissionPreset', 'workspaceRoot', 'idempotencyKey'],
      additionalProperties: false
    }
  },
  {
    name: 'thinkfusion_get_task',
    description: '按 taskId 读取任务快照：状态、权限档、工作区、技能版本、最后事件序号。',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      required: ['taskId'],
      additionalProperties: false
    }
  },
  {
    name: 'thinkfusion_list_tasks',
    description: '列出当前客户端可见的任务（自己提交的，或授权工作区内的）。',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string' },
        workspaceRoot: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 200 }
      },
      additionalProperties: false
    }
  },
  {
    name: 'thinkfusion_wait_task',
    description: '等待任务出现新事件或进入终态；afterSequence 传上次拿到的 nextCursor。超时会如实返回 timedOut。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        afterSequence: { type: 'integer', minimum: 0 },
        timeoutMs: { type: 'integer', minimum: 0, maximum: 300000 }
      },
      required: ['taskId'],
      additionalProperties: false
    }
  },
  {
    name: 'thinkfusion_list_events',
    description: '按事件序号游标补读真实事件。游标早于保留窗口时返回 truncated=true，不伪造缺失事件。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        afterSequence: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 500 }
      },
      required: ['taskId'],
      additionalProperties: false
    }
  },
  {
    name: 'thinkfusion_get_report',
    description: '读取执行报告（全部轮次）；latest 是最近一轮。',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' }, roundId: { type: 'string' } },
      required: ['taskId'],
      additionalProperties: false
    }
  },
  {
    name: 'thinkfusion_list_deliverables',
    description: '读取全部轮次执行报告合并出的交付文件（改动路径与产物路径）。',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      required: ['taskId'],
      additionalProperties: false
    }
  },
  {
    name: 'thinkfusion_pause_task',
    description: '请求暂停任务并落检查点；返回当前快照，不宣称在途动作已停止。',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false }
  },
  {
    name: 'thinkfusion_resume_task',
    description: '继续已暂停/中断的任务；只按检查点续跑，不重放有副作用的旧动作。',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false }
  },
  {
    name: 'thinkfusion_cancel_task',
    description: '取消任务；取消可能留下无法确认的在途副作用，结果里会如实保留状态。',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false }
  },
  {
    name: 'thinkfusion_approve_step',
    description: '批准某一步工具调用；只能批准自己提交的任务。',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' }, stepId: { type: 'string' }, remember: { type: 'boolean' } },
      required: ['taskId', 'stepId'],
      additionalProperties: false
    }
  },
  {
    name: 'thinkfusion_reject_step',
    description: '拒绝某一步工具调用并给出原因。',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' }, stepId: { type: 'string' }, reason: { type: 'string' } },
      required: ['taskId', 'stepId'],
      additionalProperties: false
    }
  },
  {
    name: 'thinkfusion_approve_plan',
    description: '批准某份计划版本（旧计划链）；原生工具循环不会停在这里。',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' }, roundId: { type: 'string' }, planId: { type: 'string' } },
      required: ['taskId', 'roundId', 'planId'],
      additionalProperties: false
    }
  },
  {
    name: 'thinkfusion_list_skills',
    description: '列出已导入技能及版本；不返回本机副本绝对路径。',
    inputSchema: {
      type: 'object',
      properties: {
        includeUninstalled: { type: 'boolean' },
        enabledOnly: { type: 'boolean' }
      },
      additionalProperties: false
    }
  }
];

export interface McpSessionOptions {
  runtime: RuntimeApi;
  resolveCaller: (token: string) => RuntimeCaller | null;
  /** 便于测试与审计：协议层看到的客户端信息。 */
  onProtocolEvent?: (event: { type: string; method?: string; callerId?: string; ok?: boolean; error?: string }) => void;
}

export class McpServerSession {
  private caller: RuntimeCaller | null = null;
  private initialized = false;
  private clientInfo: Record<string, unknown> | null = null;

  constructor(private readonly options: McpSessionOptions) {}

  get callerId(): string | null {
    return this.caller?.id ?? null;
  }

  async handle(raw: unknown): Promise<JsonRpcResponse | null> {
    if (!isRequest(raw)) {
      return failure(null, RPC_ERRORS.invalidRequest, '只接受 JSON-RPC 2.0 请求');
    }
    const request = raw;
    const id = request.id ?? null;
    try {
      const result = await this.dispatch(request);
      if (isNotification(request)) return null;
      return success(id, result);
    } catch (error) {
      const rpc = error instanceof RpcError
        ? error
        : new RpcError(RPC_ERRORS.internal, error instanceof Error ? error.message : String(error));
      this.options.onProtocolEvent?.({
        type: 'error',
        method: request.method,
        ...(this.caller ? { callerId: this.caller.id } : {}),
        ok: false,
        error: rpc.message
      });
      if (isNotification(request)) return null;
      return failure(id, rpc.code, rpc.message, rpc.data);
    }
  }

  private requireCaller(): RuntimeCaller {
    if (!this.caller) throw new RpcError(RPC_ERRORS.unauthorized, '未授权：initialize 缺少有效 token');
    return this.caller;
  }

  private async dispatch(request: JsonRpcRequest): Promise<unknown> {
    const params = request.params ?? {};
    switch (request.method) {
      case 'initialize': {
        const meta = (params._meta ?? {}) as Record<string, unknown>;
        const thinkfusion = (meta.thinkfusion ?? {}) as Record<string, unknown>;
        const token = typeof thinkfusion.token === 'string' ? thinkfusion.token : '';
        const caller = this.options.resolveCaller(token);
        if (!caller) throw new RpcError(RPC_ERRORS.unauthorized, 'token 无效：请在客户端配置中使用 ThinkFusion 生成的 MCP 配置');
        this.caller = caller;
        this.initialized = true;
        this.clientInfo = (params.clientInfo ?? null) as Record<string, unknown> | null;
        const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        this.options.onProtocolEvent?.({ type: 'initialized', method: request.method, callerId: caller.id, ok: true });
        return {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false }
          },
          serverInfo: SERVER_INFO,
          instructions:
            'ThinkFusion 对外 MCP：提交真实工程任务并读取同一 Runtime 的状态、事件、报告和交付。' +
            '外部客户端不能申请 danger-full-access，也不能控制别人的任务。'
        };
      }
      case 'notifications/initialized':
        return undefined;
      case 'ping':
        return {};
      case 'tools/list': {
        this.requireCaller();
        return { tools: TOOLS };
      }
      case 'tools/call': {
        const caller = this.requireCaller();
        const name = requireString(params, 'name', 100);
        const rawArgs = params.arguments;
        if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
          throw new RpcError(RPC_ERRORS.invalidParams, 'arguments 必须是对象');
        }
        const args = (rawArgs ?? {}) as Record<string, unknown>;
        try {
          const result = await this.callTool(caller, name, args);
          this.options.onProtocolEvent?.({ type: 'tool', method: name, callerId: caller.id, ok: true });
          return result;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.options.onProtocolEvent?.({ type: 'tool', method: name, callerId: caller.id, ok: false, error: message });
          if (error instanceof RpcError) throw error;
          return textResult({ error: message }, true);
        }
      }
      case 'resources/list': {
        const caller = this.requireCaller();
        return { resources: this.resources(caller) };
      }
      case 'resources/read': {
        const caller = this.requireCaller();
        const uri = requireString(params, 'uri', 2000);
        return this.readResource(caller, uri);
      }
      case 'prompts/list':
      case 'notifications/cancelled':
        return { prompts: [] };
      default:
        throw new RpcError(RPC_ERRORS.methodNotFound, `未实现的方法：${request.method}`);
    }
  }

  private async callTool(caller: RuntimeCaller, name: string, args: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case 'thinkfusion_submit_task': {
        const prompt = requireString(args, 'prompt', 20_000);
        const permissionPreset = requireString(args, 'permissionPreset', 40);
        if (permissionPreset !== 'read-only' && permissionPreset !== 'workspace-write') {
          throw new RpcError(
            RPC_ERRORS.invalidParams,
            `不允许的权限档：${permissionPreset}（外部 MCP 只能是 read-only 或 workspace-write，不能使用 danger-full-access）`
          );
        }
        const workspaceRoot = requireString(args, 'workspaceRoot', 2000);
        const idempotencyKey = requireString(args, 'idempotencyKey', 200);
        const result = await this.options.runtime.submitTask(caller, {
          prompt,
          permissionPreset,
          workspaceRoot,
          idempotencyKey,
          ...(optionalString(args, 'goalId', 120) ? { goalId: optionalString(args, 'goalId', 120)! } : {}),
          ...(stringArray(args, 'skillIds') ? { skillIds: stringArray(args, 'skillIds')! } : {})
        });
        return textResult(result);
      }
      case 'thinkfusion_get_task':
        return textResult(this.options.runtime.getTask(caller, requireString(args, 'taskId', 120)));
      case 'thinkfusion_list_tasks': {
        const status = optionalString(args, 'status', 40) as AgentTask['status'] | undefined;
        return textResult(this.options.runtime.listTasks(caller, {
          ...(status ? { status } : {}),
          ...(optionalString(args, 'workspaceRoot', 2000) ? { workspaceRoot: optionalString(args, 'workspaceRoot', 2000)! } : {}),
          ...(optionalNumber(args, 'limit', 1, 200) ? { limit: optionalNumber(args, 'limit', 1, 200)! } : {})
        }));
      }
      case 'thinkfusion_wait_task': {
        const result = await this.options.runtime.waitTask(caller, requireString(args, 'taskId', 120), {
          ...(optionalNumber(args, 'afterSequence', 0, Number.MAX_SAFE_INTEGER) !== undefined
            ? { afterSequence: optionalNumber(args, 'afterSequence', 0, Number.MAX_SAFE_INTEGER)! }
            : {}),
          ...(optionalNumber(args, 'timeoutMs', 0, 300_000) !== undefined
            ? { timeoutMs: optionalNumber(args, 'timeoutMs', 0, 300_000)! }
            : {})
        });
        return textResult({ ...result, events: boundedEventPage(result.events) });
      }
      case 'thinkfusion_list_events': {
        const page = this.options.runtime.listEvents(
          caller,
          requireString(args, 'taskId', 120),
          optionalNumber(args, 'afterSequence', 0, Number.MAX_SAFE_INTEGER) ?? 0,
          optionalNumber(args, 'limit', 1, 500) ?? 100
        );
        return textResult(boundedEventPage(page));
      }
      case 'thinkfusion_get_report':
        return textResult(this.options.runtime.getReport(
          caller,
          requireString(args, 'taskId', 120),
          optionalString(args, 'roundId', 120)
        ));
      case 'thinkfusion_list_deliverables':
        return textResult(this.options.runtime.listDeliverables(caller, requireString(args, 'taskId', 120)));
      case 'thinkfusion_pause_task':
        return textResult(await this.options.runtime.pauseTask(caller, requireString(args, 'taskId', 120)));
      case 'thinkfusion_resume_task':
        return textResult(await this.options.runtime.resumeTask(caller, requireString(args, 'taskId', 120)));
      case 'thinkfusion_cancel_task':
        return textResult(await this.options.runtime.cancelTask(caller, requireString(args, 'taskId', 120)));
      case 'thinkfusion_approve_step':
        return textResult(await this.options.runtime.approveStep(caller, {
          taskId: requireString(args, 'taskId', 120),
          stepId: requireString(args, 'stepId', 120),
          ...(optionalBoolean(args, 'remember') !== undefined ? { remember: optionalBoolean(args, 'remember')! } : {})
        }));
      case 'thinkfusion_reject_step':
        return textResult(await this.options.runtime.rejectStep(caller, {
          taskId: requireString(args, 'taskId', 120),
          stepId: requireString(args, 'stepId', 120),
          ...(optionalString(args, 'reason', 1000) ? { reason: optionalString(args, 'reason', 1000)! } : {})
        }));
      case 'thinkfusion_approve_plan':
        return textResult(await this.options.runtime.approvePlan(caller, {
          taskId: requireString(args, 'taskId', 120),
          roundId: requireString(args, 'roundId', 120),
          planId: requireString(args, 'planId', 120)
        }));
      case 'thinkfusion_list_skills': {
        const skills = this.options.runtime.listSkills(caller, {
          ...(optionalBoolean(args, 'includeUninstalled') !== undefined
            ? { includeUninstalled: optionalBoolean(args, 'includeUninstalled')! }
            : {}),
          ...(optionalBoolean(args, 'enabledOnly') !== undefined
            ? { enabledOnly: optionalBoolean(args, 'enabledOnly')! }
            : {})
        });
        return textResult(skills.map(publicSkill));
      }
      default:
        throw new RpcError(RPC_ERRORS.invalidParams, `未知工具：${name}`);
    }
  }

  private resources(caller: RuntimeCaller): ResourceDefinition[] {
    const tasks = this.options.runtime.listTasks(caller, { limit: 50 });
    const resources: ResourceDefinition[] = [
      { uri: 'thinkfusion://tasks', name: '任务列表', description: '当前客户端可见的任务', mimeType: 'application/json' },
      { uri: 'thinkfusion://skills', name: '技能列表', description: '已导入技能与版本', mimeType: 'application/json' }
    ];
    for (const task of tasks) {
      resources.push({
        uri: `thinkfusion://tasks/${task.taskId}`,
        name: `任务 ${task.taskId}`,
        description: task.title,
        mimeType: 'application/json'
      });
      resources.push({
        uri: `thinkfusion://tasks/${task.taskId}/report`,
        name: `任务 ${task.taskId} 执行报告`,
        mimeType: 'application/json'
      });
      resources.push({
        uri: `thinkfusion://tasks/${task.taskId}/deliverables`,
        name: `任务 ${task.taskId} 交付文件`,
        mimeType: 'application/json'
      });
      resources.push({
        uri: `thinkfusion://tasks/${task.taskId}/events`,
        name: `任务 ${task.taskId} 事件`,
        mimeType: 'application/json'
      });
    }
    return resources;
  }

  private readResource(caller: RuntimeCaller, uri: string): { contents: Array<{ uri: string; mimeType: string; text: string }> } {
    let parsed: URL;
    try {
      parsed = new URL(uri);
    } catch {
      throw new RpcError(RPC_ERRORS.invalidParams, `资源 URI 无效：${uri}`);
    }
    if (parsed.protocol !== 'thinkfusion:') throw new RpcError(RPC_ERRORS.invalidParams, `只支持 thinkfusion:// 资源：${uri}`);
    const host = parsed.hostname;
    const segments = parsed.pathname.split('/').filter(Boolean);
    let payload: unknown;
    if (host === 'tasks' && segments.length === 0) {
      payload = this.options.runtime.listTasks(caller, { limit: 100 });
    } else if (host === 'skills') {
      payload = this.options.runtime.listSkills(caller, { enabledOnly: false }).map(publicSkill);
    } else if (host === 'tasks' && segments.length >= 1) {
      const taskId = decodeURIComponent(segments[0]);
      const suffix = segments[1];
      if (!suffix) payload = this.options.runtime.getTask(caller, taskId);
      else if (suffix === 'events') {
        payload = boundedEventPage(this.options.runtime.listEvents(
          caller,
          taskId,
          Number(parsed.searchParams.get('afterSequence') ?? 0) || 0,
          Math.min(Number(parsed.searchParams.get('limit') ?? 200) || 200, 500)
        ));
      } else if (suffix === 'report') payload = this.options.runtime.getReport(caller, taskId);
      else if (suffix === 'deliverables') payload = this.options.runtime.listDeliverables(caller, taskId);
      else throw new RpcError(RPC_ERRORS.invalidParams, `未知任务资源：${uri}`);
    } else {
      throw new RpcError(RPC_ERRORS.invalidParams, `未知资源：${uri}`);
    }
    return {
      contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(payload, null, 2) }]
    };
  }
}

function boundedEvent(event: unknown): unknown {
  if (!event || typeof event !== 'object') return event;
  const raw = event as Record<string, unknown>;
  const out: Record<string, unknown> = { ...raw };
  // task.updated 里带完整 AgentTask（可能含 nativeHistory 与 sourceFacts）；
  // 对外只保留状态摘要，避免一次读事件把整段历史与内部字段带出去。
  if (out.task && typeof out.task === 'object') {
    const task = out.task as Record<string, unknown>;
    out.task = {
      taskId: task.taskId,
      title: task.title,
      status: task.status,
      permissionPreset: task.permissionPreset,
      ...(task.workspaceRoot ? { workspaceRoot: task.workspaceRoot } : {}),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      ...(task.error ? { error: task.error } : {}),
      ...(task.currentRoundId ? { currentRoundId: task.currentRoundId } : {})
    };
  }
  for (const key of ['text', 'answerText', 'delta']) {
    const value = out[key];
    if (typeof value === 'string' && value.length > 4000) {
      out[key] = `${value.slice(0, 4000)}…（已截断）`;
    }
  }
  return out;
}

function boundedEventPage(page: RuntimeEventPage): RuntimeEventPage {
  return { ...page, events: page.events.map(boundedEvent) as RuntimeEventPage['events'] };
}

/** 对外只暴露技能事实，不暴露本机副本绝对路径。 */
function publicSkill(skill: SkillRecord) {  return {
    id: skill.id,
    name: skill.name,
    description: skill.description,
    version: skill.current.version,
    fingerprint: skill.current.fingerprint,
    enabled: skill.enabled,
    scope: skill.scope,
    sourceKind: skill.sourceKind,
    importedAt: skill.importedAt,
    updatedAt: skill.updatedAt,
    uninstalled: Boolean(skill.uninstalled),
    references: skill.current.references
  };
}

export type { RuntimeDeliverable, RuntimeEventPage, RuntimeReportView, TaskSnapshot };
