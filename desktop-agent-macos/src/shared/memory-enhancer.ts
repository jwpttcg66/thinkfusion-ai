/**
 * 外部记忆增强器的只读契约。
 *
 * 外部服务只能观察已脱敏、范围明确的事件，或返回带来源的补充命中。它不是
 * 第二份 Memory：没有 active 写入、scope 判定、问题改写、system 注入或执行
 * 证据能力。所有返回值都按不可信输入处理，是否采纳仍由宿主决定。
 */

import type { MemoryRiskLevel, MemoryScope } from './memory';
import { toolNameHasSideEffect } from './read-only-tool';

export const MEMORY_ENHANCER_CONTRACT_VERSION = 1;

export type MemoryEnhancerCapability = 'observe' | 'search' | 'graph' | 'profile';

export type MemoryEnhancerOperation = 'observe' | 'search' | 'health' | 'forget' | 'close';

export type MemoryEnhancerStatus =
  | 'ok'
  | 'disabled'
  | 'closed'
  | 'scope-denied'
  | 'invalid-input'
  | 'unsupported'
  | 'timeout'
  | 'circuit-open'
  | 'failed'
  | 'invalid-output';

export interface MemoryEnhancerScope {
  scope: MemoryScope;
  scopeId: string;
  projectId?: string;
  workspaceId?: string;
}

export interface MemoryEnhancerToolBindings {
  health: string;
  observe?: string;
  search?: string;
  delete?: string;
}

export interface MemoryEnhancerDataPolicy {
  /** 外部副本保留时长；session 表示连接关闭时由外部服务自行丢弃。 */
  retention: 'session' | number;
  /**
   * true 时，本运行实例关闭前会对外发过的范围调用删除工具；删除策略为 manual
   * 时仍需宿主自行清理。无删除工具的插件应设为 false。
   */
  deleteOnDisable: boolean;
  externalDeletion: 'tool' | 'manual';
}

export interface MemoryEnhancerPluginDeclaration {
  schemaVersion: 1;
  id: string;
  name: string;
  version: string;
  connectionId: string;
  capabilities: MemoryEnhancerCapability[];
  tools: MemoryEnhancerToolBindings;
  /** 只有宿主显式 globalOptIn 时才有意义；插件声明本身不能授予 GLOBAL 外发。 */
  allowsGlobal: boolean;
  /** 增强器独占此 MCP 连接；超时/关闭不得断开同时服务其他工具的共享会话。 */
  dedicatedConnection: boolean;
  timeoutMs: number;
  maxResults: number;
  maxEventChars: number;
  dataPolicy: MemoryEnhancerDataPolicy;
}

export interface MemoryEnhancerEvent {
  eventId: string;
  eventType: 'task' | 'tool' | 'test' | 'observation' | 'note';
  scope: MemoryEnhancerScope;
  summary: string;
  sourceRefs: string[];
  occurredAt: number;
  taskId?: string;
  conversationId?: string;
  roundId?: string;
  callId?: string;
  commit?: string;
  providerId?: string;
  modelId?: string;
}

export interface MemoryEnhancerQuery {
  queryId: string;
  text: string;
  scope: MemoryEnhancerScope;
  now?: number;
  taskId?: string;
  roundId?: string;
  callId?: string;
}

export interface MemoryEnhancerCandidate {
  candidateId: string;
  enhancerId: string;
  enhancerVersion: string;
  sourceEventId: string;
  sourceRefs: string[];
  scopeHint: MemoryEnhancerScope;
  title: string;
  content: string;
  reason: string;
  confidence: number;
  riskLevel: MemoryRiskLevel;
  observedAt: number;
  /** 外部候选只能进入复核区；不能成为 internal Memory 的 active 记录。 */
  origin: 'external';
  reviewOnly: true;
}

export interface MemoryEnhancerHit {
  sourceMemoryId: string;
  sourceRef: string;
  provenance: string;
  sourceVersion: string;
  scope: MemoryEnhancerScope;
  title: string;
  content: string;
  confidence: number;
  observedAt?: number;
  validAt?: number;
  /** 补充线索，不覆盖内部召回阈值、冲突策略或注入顺序。 */
  origin: 'external';
  lookupOnly: true;
}

export interface MemoryEnhancerHealth {
  status: 'ok' | 'degraded' | 'unavailable';
  checkedAt: number;
  version?: string;
  detail?: string;
}

export interface MemoryEnhancerForgetResult {
  deleted: number;
  externalDeletion: 'tool' | 'manual';
}

export interface MemoryEnhancerUsage {
  usageId: string;
  contractVersion: number;
  enhancerId: string;
  enhancerVersion: string;
  operation: MemoryEnhancerOperation;
  status: MemoryEnhancerStatus;
  startedAt: number;
  durationMs: number;
  scope?: MemoryEnhancerScope;
  taskId?: string;
  conversationId?: string;
  roundId?: string;
  callId?: string;
  payloadHash?: string;
  inputItems?: number;
  outputItems?: number;
  acceptedItems?: number;
  droppedItems?: number;
  redacted?: boolean;
  reason?: string;
}

export interface MemoryEnhancerAuditEvent {
  usage: MemoryEnhancerUsage;
  pluginId?: string;
  tool?: string;
  circuitBefore?: 'closed' | 'open' | 'half-open';
  circuitAfter?: 'closed' | 'open' | 'half-open';
}

export interface MemoryEnhancerResult<T> {
  ok: boolean;
  value: T;
  usage: MemoryEnhancerUsage;
  reason?: string;
}

export interface MemoryEnhancerTransportRequest {
  operation: MemoryEnhancerOperation;
  tool: string;
  args: Record<string, unknown>;
  timeoutMs: number;
  signal: AbortSignal;
}

/** MCP/stdio 或测试内存传输都只实现这一个调用面。 */
export interface MemoryEnhancerTransport {
  call(request: MemoryEnhancerTransportRequest): Promise<unknown>;
  close?(): void | Promise<void>;
}

/** 宿主可调用的增强器面；实现不得获得 active Memory 写入权。 */
export interface MemoryEnhancer {
  readonly id: string;
  readonly version: string;
  readonly capabilities: MemoryEnhancerCapability[];
  observe?(event: MemoryEnhancerEvent): Promise<MemoryEnhancerResult<MemoryEnhancerCandidate[]>>;
  search?(query: MemoryEnhancerQuery): Promise<MemoryEnhancerResult<MemoryEnhancerHit[]>>;
  health(): Promise<MemoryEnhancerResult<MemoryEnhancerHealth | null>>;
  forget?(scope: MemoryEnhancerScope): Promise<MemoryEnhancerResult<MemoryEnhancerForgetResult>>;
  close(): Promise<void>;
}

export interface MemoryEnhancerRuntimeConfig {
  enabled: boolean;
  /** 第一轮试点必须逐项目/工作区 opt-in；空数组表示不允许任何项目数据外发。 */
  allowedProjectIds: string[];
  allowedWorkspaceIds: string[];
  /** 与插件 allowsGlobal 同时为 true 才允许 GLOBAL。 */
  globalOptIn: boolean;
  failureThreshold: number;
  cooldownMs: number;
}

export interface MemoryEnhancerRuntimeStatus {
  enabled: boolean;
  closed: boolean;
  circuit: 'closed' | 'open' | 'half-open';
  consecutiveFailures: number;
  retryAfter?: number;
  dataPolicy: MemoryEnhancerDataPolicy;
}

const CAPABILITIES = new Set<MemoryEnhancerCapability>(['observe', 'search', 'graph', 'profile']);
const READ_ONLY_TOOL = /^(?:search_|read_|get_|list_|observe_|health_)/;
const DELETE_TOOL = /^delete_/;
const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,60}$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?$/;
const SCOPE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

function recordOf(raw: unknown, label: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${label}必须是对象`);
  return raw as Record<string, unknown>;
}

function boundedInteger(raw: unknown, fallback: number, min: number, max: number, label: string): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new Error(`${label}必须是 ${String(min)}–${String(max)} 的整数`);
  }
  return raw;
}

function requiredString(raw: unknown, label: string, max = 200): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error(`${label}必须是非空字符串`);
  const value = raw.trim();
  if (value.length > max) throw new Error(`${label}超过 ${String(max)} 字符`);
  return value;
}

export function memoryEnhancerToolIsReadOnly(tool: string): boolean {
  if (!READ_ONLY_TOOL.test(tool)) return false;
  return !toolNameHasSideEffect(tool);
}

/**
 * 解析并收紧插件清单里的增强器声明。
 *
 * 连接与 MCP 工具必须先在同一个插件清单中声明；增强器不能借一个未声明的
 * 连接扩大权限。读操作工具名也采用保守前缀，避免把写工具误接进观察链。
 */
export function parseMemoryEnhancerDeclaration(
  raw: unknown,
  connections: ReadonlyArray<{ id: string; required: boolean }>,
  declaredMcpTools: ReadonlyArray<string>
): MemoryEnhancerPluginDeclaration {
  const value = recordOf(raw, 'memoryEnhancer');
  if (value.schemaVersion !== 1) throw new Error('memoryEnhancer.schemaVersion 必须是 1');
  if (value.dedicatedConnection !== true) {
    throw new Error('memoryEnhancer.dedicatedConnection 必须为 true，避免断开共享 MCP 连接');
  }
  const id = requiredString(value.id, 'memoryEnhancer.id', 61);
  if (!ID_PATTERN.test(id)) {
    throw new Error('memoryEnhancer.id 只能使用小写字母、数字、点、下划线与短横线（2–61 字符）');
  }
  const version = requiredString(value.version, 'memoryEnhancer.version', 80);
  if (!VERSION_PATTERN.test(version)) throw new Error('memoryEnhancer.version 必须是 x.y.z');
  const name = value.name === undefined ? id : requiredString(value.name, 'memoryEnhancer.name', 120);
  const connectionId = requiredString(value.connectionId, 'memoryEnhancer.connectionId', 41);
  const connection = connections.find(item => item.id === connectionId);
  if (!connection) throw new Error(`memoryEnhancer 引用了未声明的连接：${connectionId}`);
  if (!connection.required) throw new Error(`memoryEnhancer 的连接必须标记为 required：${connectionId}`);

  if (!Array.isArray(value.capabilities) || value.capabilities.length === 0) {
    throw new Error('memoryEnhancer.capabilities 必须是非空数组');
  }
  if (value.capabilities.length > CAPABILITIES.size) {
    throw new Error(`memoryEnhancer.capabilities 最多 ${String(CAPABILITIES.size)} 项`);
  }
  const capabilities = [...new Set(value.capabilities.map(item => {
    if (typeof item !== 'string' || !CAPABILITIES.has(item as MemoryEnhancerCapability)) {
      throw new Error(`memoryEnhancer 能力不支持：${String(item)}`);
    }
    return item as MemoryEnhancerCapability;
  }))];

  const rawTools = recordOf(value.tools, 'memoryEnhancer.tools');
  const health = requiredString(rawTools.health, 'memoryEnhancer.tools.health');
  const observe = rawTools.observe === undefined
    ? undefined
    : requiredString(rawTools.observe, 'memoryEnhancer.tools.observe');
  const search = rawTools.search === undefined
    ? undefined
    : requiredString(rawTools.search, 'memoryEnhancer.tools.search');
  const remove = rawTools.delete === undefined
    ? undefined
    : requiredString(rawTools.delete, 'memoryEnhancer.tools.delete');
  if (capabilities.includes('observe') && !observe) {
    throw new Error('声明 observe 能力时必须绑定 memoryEnhancer.tools.observe');
  }
  if (capabilities.includes('search') && !search) {
    throw new Error('声明 search 能力时必须绑定 memoryEnhancer.tools.search');
  }
  if (observe && !capabilities.includes('observe')) {
    throw new Error('绑定 observe 工具时必须声明 observe 能力');
  }
  if (search && !capabilities.includes('search')) {
    throw new Error('绑定 search 工具时必须声明 search 能力');
  }

  const declaredTools = new Set(declaredMcpTools);
  for (const tool of [health, observe, search, remove].filter((item): item is string => Boolean(item))) {
    if (!declaredTools.has(tool)) throw new Error(`memoryEnhancer 工具未在 permissions.mcpTools 声明：${tool}`);
  }
  for (const tool of [health, observe, search].filter((item): item is string => Boolean(item))) {
    if (!memoryEnhancerToolIsReadOnly(tool)) {
      throw new Error(`memoryEnhancer 读操作必须使用只读前缀（search_/read_/get_/list_/observe_/health_）：${tool}`);
    }
  }
  if (remove && !DELETE_TOOL.test(remove)) {
    throw new Error(`memoryEnhancer.tools.delete 必须以 delete_ 开头：${remove}`);
  }

  const rawPolicy = recordOf(value.dataPolicy, 'memoryEnhancer.dataPolicy');
  const retention = rawPolicy.retention === 'session'
    ? 'session'
    : boundedInteger(rawPolicy.retention, 30, 0, 3650, 'memoryEnhancer.dataPolicy.retention');
  if (typeof rawPolicy.deleteOnDisable !== 'boolean') {
    throw new Error('memoryEnhancer.dataPolicy.deleteOnDisable 必须是布尔值');
  }
  const externalDeletion = rawPolicy.externalDeletion === 'tool' ? 'tool' : rawPolicy.externalDeletion === 'manual' ? 'manual' : null;
  if (!externalDeletion) throw new Error('memoryEnhancer.dataPolicy.externalDeletion 必须是 tool 或 manual');
  if (externalDeletion === 'tool' && !remove) {
    throw new Error('externalDeletion=tool 时必须声明 memoryEnhancer.tools.delete');
  }

  return {
    schemaVersion: 1,
    id,
    name,
    version,
    connectionId,
    capabilities,
    tools: {
      health,
      ...(observe ? { observe } : {}),
      ...(search ? { search } : {}),
      ...(remove ? { delete: remove } : {})
    },
    allowsGlobal: value.allowsGlobal === true,
    dedicatedConnection: value.dedicatedConnection === true,
    timeoutMs: boundedInteger(value.timeoutMs, 3_000, 500, 15_000, 'memoryEnhancer.timeoutMs'),
    maxResults: boundedInteger(value.maxResults, 10, 1, 50, 'memoryEnhancer.maxResults'),
    maxEventChars: boundedInteger(value.maxEventChars, 4_000, 200, 8_000, 'memoryEnhancer.maxEventChars'),
    dataPolicy: {
      retention,
      deleteOnDisable: rawPolicy.deleteOnDisable,
      externalDeletion
    }
  };
}

export function normalizeMemoryEnhancerScope(raw: unknown): MemoryEnhancerScope | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.scope !== 'GLOBAL' && value.scope !== 'PROJECT' && value.scope !== 'WORKSPACE') return null;
  if (typeof value.scopeId !== 'string') return null;
  const scopeId = value.scopeId.trim();
  if (scopeId && !SCOPE_ID_PATTERN.test(scopeId)) return null;
  if (value.scope === 'GLOBAL') {
    if (scopeId !== '') return null;
    return { scope: 'GLOBAL', scopeId: '' };
  }
  if (!scopeId) return null;
  if (value.scope === 'PROJECT') {
    if (value.projectId !== undefined && value.projectId !== scopeId) return null;
    return { scope: 'PROJECT', scopeId, projectId: scopeId };
  }
  if (value.workspaceId !== undefined && value.workspaceId !== scopeId) return null;
  const projectId = typeof value.projectId === 'string' ? value.projectId.trim() : '';
  if (!projectId || !SCOPE_ID_PATTERN.test(projectId)) return null;
  return {
    scope: 'WORKSPACE',
    scopeId,
    workspaceId: scopeId,
    projectId
  };
}

export function memoryEnhancerScopeKey(scope: MemoryEnhancerScope): string {
  if (scope.scope === 'GLOBAL') return 'GLOBAL|';
  return `${scope.scope}|${scope.scopeId}|${scope.projectId ?? ''}`;
}

export function memoryEnhancerScopeMatches(
  left: MemoryEnhancerScope,
  right: MemoryEnhancerScope
): boolean {
  return memoryEnhancerScopeKey(left) === memoryEnhancerScopeKey(right);
}
