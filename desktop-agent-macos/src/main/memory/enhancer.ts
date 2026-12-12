/**
 * 外部记忆增强器运行时。
 *
 * 这里只做 observe / search / health / forget 的只读或治理调用，不导入
 * MemoryService，也不持久化候选。返回结果必须由宿主再次校验，当前阶段不能
 * 自动写 active、拼 system、改写 question 或生成执行证据。
 */

import { sha256Hex } from '../../shared/sha256';
import { redactSecrets } from '../../shared/redact';
import type { McpToolCallResult } from '../../shared/mcp';
import {
  MEMORY_ENHANCER_CONTRACT_VERSION,
  memoryEnhancerScopeKey,
  memoryEnhancerScopeMatches,
  normalizeMemoryEnhancerScope,
  type MemoryEnhancer,
  type MemoryEnhancerAuditEvent,
  type MemoryEnhancerCandidate,
  type MemoryEnhancerEvent,
  type MemoryEnhancerForgetResult,
  type MemoryEnhancerHealth,
  type MemoryEnhancerHit,
  type MemoryEnhancerPluginDeclaration,
  type MemoryEnhancerQuery,
  type MemoryEnhancerResult,
  type MemoryEnhancerRuntimeConfig,
  type MemoryEnhancerRuntimeStatus,
  type MemoryEnhancerScope,
  type MemoryEnhancerStatus,
  type MemoryEnhancerTransport,
  type MemoryEnhancerUsage
} from '../../shared/memory-enhancer';

const MAX_REFS = 20;
const MAX_TITLE_CHARS = 200;
const MAX_CONTENT_CHARS = 2_000;
const MAX_REASON_CHARS = 500;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

const FORBIDDEN_OUTPUT_KEYS = new Set([
  'status',
  'memoryId',
  'evidenceRefs',
  'verified',
  'injection',
  'system',
  'question'
]);

export interface MemoryEnhancerRuntimeOptions {
  pluginId: string;
  declaration: MemoryEnhancerPluginDeclaration;
  config: MemoryEnhancerRuntimeConfig;
  transport: MemoryEnhancerTransport;
  now?: () => number;
  audit?: (event: MemoryEnhancerAuditEvent) => void;
}

interface ParsedOutput<T> {
  value: T;
  acceptedItems: number;
  droppedItems: number;
}

interface InvokeInput<T> {
  operation: 'observe' | 'search' | 'health' | 'forget';
  scope?: MemoryEnhancerScope;
  tool?: string;
  args: Record<string, unknown>;
  inputItems?: number;
  taskId?: string;
  conversationId?: string;
  roundId?: string;
  callId?: string;
  allowDisabled?: boolean;
  /** 显式治理调用（forget）不受数据面 allowlist/熔断限制，但仍不能重开已关闭连接。 */
  governance?: boolean;
  /** 仅 close() 的自动清理可以穿过 closing 标记。 */
  allowClosing?: boolean;
  redacted?: boolean;
  parse(raw: unknown): ParsedOutput<T>;
}

class MemoryEnhancerTimeoutError extends Error {}
class MemoryEnhancerClosedError extends Error {}
class MemoryEnhancerOutputError extends Error {
  constructor(message: string, readonly droppedItems = 0) {
    super(message);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const redacted = redactSecrets(value).trim();
  return redacted ? redacted.slice(0, max) : null;
}

function refsOf(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const refs = raw.flatMap(item => {
    if (typeof item !== 'string') return [];
    const redacted = redactSecrets(item).trim();
    return redacted ? [redacted.slice(0, 500)] : [];
  });
  const unique = [...new Set(refs)];
  return unique.length > 0 && unique.length <= MAX_REFS ? unique : null;
}

function outputArray(raw: unknown, key: 'candidates' | 'hits'): unknown[] {
  if (Array.isArray(raw)) return raw;
  const body = asRecord(raw);
  const value = body?.[key];
  if (!Array.isArray(value)) {
    throw new MemoryEnhancerOutputError(`增强器返回缺少 ${key} 数组`);
  }
  return value;
}

function optionalString(value: unknown, max = 200): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = redactSecrets(value).trim();
  return clean ? clean.slice(0, max) : undefined;
}

function boundedConfigInteger(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(min, Math.min(max, Math.floor(value)))
    : fallback;
}

function candidateOf(raw: unknown, event: MemoryEnhancerEvent, declaration: MemoryEnhancerPluginDeclaration): MemoryEnhancerCandidate {
  const body = asRecord(raw);
  if (!body) throw new MemoryEnhancerOutputError('候选不是对象');
  if (Object.keys(body).some(key => FORBIDDEN_OUTPUT_KEYS.has(key))) {
    throw new MemoryEnhancerOutputError('候选携带宿主状态或执行证据字段');
  }
  const candidateId = cleanText(body.candidateId, 200);
  if (!candidateId) throw new MemoryEnhancerOutputError('候选缺少 candidateId');
  if (body.sourceEventId !== event.eventId) {
    throw new MemoryEnhancerOutputError('候选来源事件与本次外发事件不一致');
  }
  const scopeHint = normalizeMemoryEnhancerScope(body.scopeHint);
  if (!scopeHint || !memoryEnhancerScopeMatches(scopeHint, event.scope)) {
    throw new MemoryEnhancerOutputError('候选试图扩大或切换作用域');
  }
  const sourceRefs = refsOf(body.sourceRefs);
  if (!sourceRefs) throw new MemoryEnhancerOutputError('候选缺少来源引用');
  const title = cleanText(body.title, MAX_TITLE_CHARS);
  const content = cleanText(body.content, MAX_CONTENT_CHARS);
  const reason = cleanText(body.reason, MAX_REASON_CHARS);
  if (!title || !content || !reason) throw new MemoryEnhancerOutputError('候选缺少标题、内容或理由');
  if (typeof body.confidence !== 'number' || !Number.isFinite(body.confidence)) {
    throw new MemoryEnhancerOutputError('候选 confidence 不是数字');
  }
  if (typeof body.observedAt !== 'number' || !Number.isFinite(body.observedAt)) {
    throw new MemoryEnhancerOutputError('候选缺少 observedAt');
  }
  if (body.riskLevel !== 'low' && body.riskLevel !== 'medium' && body.riskLevel !== 'high') {
    throw new MemoryEnhancerOutputError('候选 riskLevel 不合法');
  }
  const riskLevel = body.riskLevel;
  return {
    candidateId,
    enhancerId: declaration.id,
    enhancerVersion: declaration.version,
    sourceEventId: event.eventId,
    sourceRefs,
    scopeHint,
    title,
    content,
    reason,
    confidence: Math.min(1, Math.max(0, body.confidence)),
    riskLevel,
    observedAt: body.observedAt,
    origin: 'external',
    reviewOnly: true
  };
}

function hitOf(raw: unknown, query: MemoryEnhancerQuery, declaration: MemoryEnhancerPluginDeclaration): MemoryEnhancerHit {
  const body = asRecord(raw);
  if (!body) throw new MemoryEnhancerOutputError('命中不是对象');
  if (Object.keys(body).some(key => FORBIDDEN_OUTPUT_KEYS.has(key))) {
    throw new MemoryEnhancerOutputError('命中携带宿主状态或执行证据字段');
  }
  const sourceMemoryId = cleanText(body.sourceMemoryId, 200);
  const sourceRef = cleanText(body.sourceRef, 500);
  const provenance = cleanText(body.provenance, 500);
  const sourceVersion = cleanText(body.sourceVersion, 80);
  const title = cleanText(body.title, MAX_TITLE_CHARS);
  const content = cleanText(body.content, MAX_CONTENT_CHARS);
  if (!sourceMemoryId || !sourceRef || !provenance || !sourceVersion || !title || !content) {
    throw new MemoryEnhancerOutputError('命中缺少来源、版本或正文');
  }
  const scope = normalizeMemoryEnhancerScope(body.scope);
  if (!scope || !memoryEnhancerScopeMatches(scope, query.scope)) {
    throw new MemoryEnhancerOutputError('命中越过查询作用域');
  }
  if (typeof body.confidence !== 'number' || !Number.isFinite(body.confidence)) {
    throw new MemoryEnhancerOutputError('命中 confidence 不是数字');
  }
  const observedAt = typeof body.observedAt === 'number' && Number.isFinite(body.observedAt)
    ? body.observedAt
    : undefined;
  const validAt = typeof body.validAt === 'number' && Number.isFinite(body.validAt)
    ? body.validAt
    : undefined;
  if (observedAt === undefined && validAt === undefined) {
    throw new MemoryEnhancerOutputError('命中缺少 observedAt / validAt');
  }
  return {
    sourceMemoryId,
    sourceRef,
    provenance,
    sourceVersion,
    scope,
    title,
    content,
    confidence: Math.min(1, Math.max(0, body.confidence)),
    ...(observedAt === undefined ? {} : { observedAt }),
    ...(validAt === undefined ? {} : { validAt }),
    origin: 'external',
    lookupOnly: true
  };
}

export class MemoryEnhancerRuntime implements MemoryEnhancer {
  readonly id: string;
  readonly version: string;
  readonly capabilities: MemoryEnhancerPluginDeclaration['capabilities'];

  private enabled: boolean;
  private closed = false;
  private closing = false;
  private failures = 0;
  private circuitUntil = 0;
  private halfOpenInFlight = false;
  private closePromise: Promise<void> | null = null;
  private readonly activeControllers = new Set<AbortController>();
  private readonly activeCalls = new Set<Promise<void>>();
  private seq = Math.floor(Math.random() * 1_000_000);
  private readonly now: () => number;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly allowedProjects: Set<string>;
  private readonly allowedWorkspaces: Set<string>;
  private readonly usedScopes = new Map<string, MemoryEnhancerScope>();

  constructor(private readonly options: MemoryEnhancerRuntimeOptions) {
    this.id = options.declaration.id;
    this.version = options.declaration.version;
    this.capabilities = [...options.declaration.capabilities];
    this.enabled = options.config.enabled;
    this.now = options.now ?? Date.now;
    this.failureThreshold = boundedConfigInteger(options.config.failureThreshold, 2, 1, 10);
    this.cooldownMs = boundedConfigInteger(options.config.cooldownMs, 60_000, 100, 10 * 60_000);
    this.allowedProjects = new Set(
      Array.isArray(options.config.allowedProjectIds) ? options.config.allowedProjectIds.filter(Boolean) : []
    );
    this.allowedWorkspaces = new Set(
      Array.isArray(options.config.allowedWorkspaceIds) ? options.config.allowedWorkspaceIds.filter(Boolean) : []
    );
  }

  status(): MemoryEnhancerRuntimeStatus {
    const at = this.now();
    return {
      enabled: this.enabled,
      closed: this.closed,
      circuit: this.circuitAt(at),
      consecutiveFailures: this.failures,
      ...(this.failures >= this.failureThreshold && at < this.circuitUntil
        ? { retryAfter: this.circuitUntil }
        : {}),
      dataPolicy: { ...this.options.declaration.dataPolicy }
    };
  }

  async observe(event: MemoryEnhancerEvent): Promise<MemoryEnhancerResult<MemoryEnhancerCandidate[]>> {
    if (!event || typeof event !== 'object') {
      return this.localFailure('observe', 'invalid-input', '事件缺失或形状不合法', {});
    }
    const scope = normalizeMemoryEnhancerScope(event.scope);
    if (!scope) return this.localFailure('observe', 'invalid-input', '事件作用域不完整或冲突', event);
    if (typeof event.eventId !== 'string' || typeof event.summary !== 'string' || !Array.isArray(event.sourceRefs)) {
      return this.localFailure('observe', 'invalid-input', '事件摘要或来源引用形状不合法', event, scope);
    }
    if (!['task', 'tool', 'test', 'observation', 'note'].includes(event.eventType)) {
      return this.localFailure('observe', 'invalid-input', '事件类型不合法', event, scope);
    }
    if (typeof event.eventId !== 'string' || !SAFE_ID.test(event.eventId)) {
      return this.localFailure('observe', 'invalid-input', 'eventId 只能是稳定的标识字符', event, scope);
    }
    const sourceRefs = event.sourceRefs.flatMap(ref => {
      if (typeof ref !== 'string') return [];
      const redacted = redactSecrets(ref).trim();
      return redacted ? [redacted] : [];
    });
    const taskId = optionalString(event.taskId);
    const conversationId = optionalString(event.conversationId);
    const roundId = optionalString(event.roundId);
    const callId = optionalString(event.callId);
    const commit = optionalString(event.commit);
    const providerId = optionalString(event.providerId);
    const modelId = optionalString(event.modelId);
    const normalized: MemoryEnhancerEvent = {
      eventId: event.eventId,
      eventType: event.eventType,
      scope,
      summary: redactSecrets(event.summary),
      sourceRefs: [...new Set(sourceRefs)],
      occurredAt: event.occurredAt,
      ...(taskId ? { taskId } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(roundId ? { roundId } : {}),
      ...(callId ? { callId } : {}),
      ...(commit ? { commit } : {}),
      ...(providerId ? { providerId } : {}),
      ...(modelId ? { modelId } : {})
    };
    const eventInvalid = this.validateEvent(normalized);
    if (eventInvalid) return this.localFailure('observe', eventInvalid.status, eventInvalid.reason, event, scope);
    if (!this.options.declaration.capabilities.includes('observe') || !this.options.declaration.tools.observe) {
      return this.localFailure('observe', 'unsupported', '插件没有声明 observe 能力', event, scope);
    }
    const redacted = normalized.summary !== event.summary
      || normalized.sourceRefs.length !== event.sourceRefs.length
      || normalized.sourceRefs.some((ref, index) => ref !== event.sourceRefs[index]);
    return this.invoke({
      operation: 'observe',
      scope,
      tool: this.options.declaration.tools.observe,
      args: { event: normalized },
      inputItems: 1,
      ...(event.taskId ? { taskId: event.taskId } : {}),
      ...(event.conversationId ? { conversationId: event.conversationId } : {}),
      ...(event.roundId ? { roundId: event.roundId } : {}),
      ...(event.callId ? { callId: event.callId } : {}),
      redacted,
      parse: raw => {
        const items = outputArray(raw, 'candidates');
        if (items.length > this.options.declaration.maxResults) {
          throw new MemoryEnhancerOutputError(
            `候选超过 maxResults=${String(this.options.declaration.maxResults)}`,
            items.length
          );
        }
        const value: MemoryEnhancerCandidate[] = [];
        let invalid = 0;
        for (const item of items) {
          try {
            value.push(candidateOf(item, normalized, this.options.declaration));
          } catch {
            invalid += 1;
          }
        }
        if (invalid > 0) {
          throw new MemoryEnhancerOutputError(`候选包含 ${String(invalid)} 条越界或脏数据`, items.length);
        }
        return { value, acceptedItems: value.length, droppedItems: 0 };
      }
    });
  }

  async search(query: MemoryEnhancerQuery): Promise<MemoryEnhancerResult<MemoryEnhancerHit[]>> {
    if (!query || typeof query !== 'object') {
      return this.localFailure('search', 'invalid-input', '查询缺失或形状不合法', {});
    }
    const scope = normalizeMemoryEnhancerScope(query.scope);
    if (!scope) return this.localFailure('search', 'invalid-input', '查询作用域不完整或冲突', query);
    if (typeof query.text !== 'string') {
      return this.localFailure('search', 'invalid-input', '查询文本不是字符串', query, scope);
    }
    if (typeof query.queryId !== 'string' || !SAFE_ID.test(query.queryId)) {
      return this.localFailure('search', 'invalid-input', 'queryId 为空或含不稳定字符', query, scope);
    }
    const text = redactSecrets(query.text).trim();
    if (!text || text.length > this.options.declaration.maxEventChars) {
      return this.localFailure('search', 'invalid-input', '查询为空或超过外发长度上限', query, scope);
    }
    if (!this.options.declaration.capabilities.includes('search') || !this.options.declaration.tools.search) {
      return this.localFailure('search', 'unsupported', '插件没有声明 search 能力', query, scope);
    }
    const taskId = optionalString(query.taskId);
    const roundId = optionalString(query.roundId);
    const callId = optionalString(query.callId);
    const normalized: MemoryEnhancerQuery = {
      queryId: query.queryId,
      text,
      scope,
      ...(typeof query.now === 'number' && Number.isFinite(query.now) ? { now: query.now } : { now: this.now() }),
      ...(taskId ? { taskId } : {}),
      ...(roundId ? { roundId } : {}),
      ...(callId ? { callId } : {})
    };
    return this.invoke({
      operation: 'search',
      scope,
      tool: this.options.declaration.tools.search,
      args: {
        queryId: normalized.queryId,
        query: normalized.text,
        scope: normalized.scope,
        now: normalized.now,
        maxResults: this.options.declaration.maxResults
      },
      inputItems: 1,
      ...(query.taskId ? { taskId: query.taskId } : {}),
      ...(query.roundId ? { roundId: query.roundId } : {}),
      ...(query.callId ? { callId: query.callId } : {}),
      redacted: text !== query.text,
      parse: raw => {
        const items = outputArray(raw, 'hits');
        if (items.length > this.options.declaration.maxResults) {
          throw new MemoryEnhancerOutputError(
            `命中超过 maxResults=${String(this.options.declaration.maxResults)}`,
            items.length
          );
        }
        const value: MemoryEnhancerHit[] = [];
        let invalid = 0;
        for (const item of items) {
          try {
            value.push(hitOf(item, normalized, this.options.declaration));
          } catch {
            invalid += 1;
          }
        }
        if (invalid > 0) {
          throw new MemoryEnhancerOutputError(`命中包含 ${String(invalid)} 条越界或脏数据`, items.length);
        }
        return { value, acceptedItems: value.length, droppedItems: 0 };
      }
    });
  }

  async health(): Promise<MemoryEnhancerResult<MemoryEnhancerHealth | null>> {
    return this.invoke({
      operation: 'health',
      tool: this.options.declaration.tools.health,
      args: { contractVersion: MEMORY_ENHANCER_CONTRACT_VERSION },
      parse: raw => {
        const body = asRecord(raw);
        if (!body) throw new MemoryEnhancerOutputError('health 不是对象');
        const status = body.status;
        if (status !== 'ok' && status !== 'degraded' && status !== 'unavailable') {
          throw new MemoryEnhancerOutputError('health.status 不合法');
        }
        const checkedAt = typeof body.checkedAt === 'number' && Number.isFinite(body.checkedAt)
          ? body.checkedAt
          : this.now();
        const version = cleanText(body.version, 80);
        const detail = cleanText(body.detail, 500);
        return {
          value: {
            status,
            checkedAt,
            ...(version ? { version } : {}),
            ...(detail ? { detail } : {})
          },
          acceptedItems: 1,
          droppedItems: 0
        };
      }
    });
  }

  async forget(scopeInput: MemoryEnhancerScope): Promise<MemoryEnhancerResult<MemoryEnhancerForgetResult>> {
    return this.forgetWithOptions(scopeInput, false);
  }

  private async forgetWithOptions(
    scopeInput: MemoryEnhancerScope,
    allowClosing: boolean
  ): Promise<MemoryEnhancerResult<MemoryEnhancerForgetResult>> {
    const scope = normalizeMemoryEnhancerScope(scopeInput);
    if (!scope) return this.localFailure('forget', 'invalid-input', '删除作用域不完整或冲突', {});
    if (this.closed || (this.closing && !allowClosing)) {
      return this.localFailure('forget', 'closed', '增强器连接已关闭', {});
    }
    const policy = this.options.declaration.dataPolicy;
    const tool = this.options.declaration.tools.delete;
    if (policy.externalDeletion !== 'tool' || !tool) {
      const usage = this.localUsage(
        'forget',
        'unsupported',
        this.now(),
        scope,
        'externalDeletion=manual，需在外部服务手动删除'
      );
      this.audit(usage);
      return {
        ok: false,
        value: { deleted: 0, externalDeletion: 'manual' },
        usage,
        reason: 'externalDeletion=manual，需在外部服务手动删除'
      };
    }
    return this.invoke({
      operation: 'forget',
      scope,
      tool,
      args: { scope },
      allowDisabled: true,
      governance: true,
      allowClosing,
      parse: raw => {
        const body = asRecord(raw);
        const deleted = body?.deleted;
        if (typeof deleted !== 'number' || !Number.isInteger(deleted) || deleted < 0) {
          throw new MemoryEnhancerOutputError('forget 返回缺少非负整数 deleted');
        }
        return {
          value: { deleted, externalDeletion: 'tool' },
          acceptedItems: 1,
          droppedItems: 0
        };
      }
    });
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this.closeOnce();
    return this.closePromise;
  }

  private async closeOnce(): Promise<void> {
    this.closing = true;
    this.enabled = false;
    this.halfOpenInFlight = false;
    for (const controller of this.activeControllers) controller.abort();
    this.activeControllers.clear();
    await Promise.allSettled([...this.activeCalls]);
    const startedAt = this.now();
    let status: MemoryEnhancerStatus = 'ok';
    let reason: string | undefined;
    try {
      const policy = this.options.declaration.dataPolicy;
      if (policy.deleteOnDisable && policy.externalDeletion === 'tool' && this.options.declaration.tools.delete) {
        const failures: string[] = [];
        for (const scope of this.usedScopes.values()) {
          const result = await this.forgetWithOptions(scope, true);
          if (!result.ok) failures.push(`${scope.scope}:${scope.scopeId}:${result.usage.status}`);
        }
        this.usedScopes.clear();
        if (failures.length > 0) {
          status = 'failed';
          reason = `关闭时清理外部副本失败：${failures.join('、')}`;
        }
      }
      try {
        await this.options.transport.close?.();
      } catch (error) {
        status = 'failed';
        reason = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 1_000);
        // 关闭失败不重开连接；后续调用保持 closed。
      }
    } finally {
      this.closing = false;
      this.closed = true;
      const usage: MemoryEnhancerUsage = {
        usageId: `enh_${String(startedAt)}_${String(++this.seq)}`,
        contractVersion: MEMORY_ENHANCER_CONTRACT_VERSION,
        enhancerId: this.options.declaration.id,
        enhancerVersion: this.options.declaration.version,
        operation: 'close',
        status,
        startedAt,
        durationMs: Math.max(0, this.now() - startedAt),
        ...(reason ? { reason } : {})
      };
      this.audit(usage);
    }
  }

  private validateEvent(event: MemoryEnhancerEvent): { status: MemoryEnhancerStatus; reason: string } | null {
    if (!SAFE_ID.test(event.eventId)) return { status: 'invalid-input', reason: 'eventId 为空或含不稳定字符' };
    if (!event.summary.trim()) return { status: 'invalid-input', reason: '事件摘要为空' };
    if (event.summary.length > this.options.declaration.maxEventChars) {
      return { status: 'invalid-input', reason: '事件摘要超过外发长度上限' };
    }
    if (!Array.isArray(event.sourceRefs) || event.sourceRefs.length === 0 || event.sourceRefs.length > MAX_REFS) {
      return { status: 'invalid-input', reason: '事件必须带 1–20 条来源引用' };
    }
    if (event.sourceRefs.some(ref => ref.length > 500)) {
      return { status: 'invalid-input', reason: '单条来源引用超过 500 字符' };
    }
    if (!Number.isFinite(event.occurredAt)) return { status: 'invalid-input', reason: '事件时间不合法' };
    return null;
  }

  private scopeDenial(scope: MemoryEnhancerScope): string | null {
    if (scope.scope === 'GLOBAL') {
      if (!this.options.declaration.allowsGlobal) return '插件未声明 GLOBAL 能力';
      if (!this.options.config.globalOptIn) return '宿主未显式开启 GLOBAL 外发';
      return null;
    }
    if (scope.scope === 'PROJECT' && !this.allowedProjects.has(scope.scopeId)) {
      return '项目未加入本增强器试点';
    }
    if (scope.scope === 'WORKSPACE' && !this.allowedWorkspaces.has(scope.scopeId)) {
      return '工作区未加入本增强器试点';
    }
    if (scope.scope === 'WORKSPACE' && scope.projectId && !this.allowedProjects.has(scope.projectId)) {
      return '工作区关联项目未加入本增强器试点';
    }
    return null;
  }

  private circuitAt(at: number): 'closed' | 'open' | 'half-open' {
    if (this.failures < this.failureThreshold) return 'closed';
    if (at < this.circuitUntil) return 'open';
    return 'half-open';
  }

  private async invoke<T>(input: InvokeInput<T>): Promise<MemoryEnhancerResult<T>> {
    const startedAt = this.now();
    const usageId = `enh_${String(startedAt)}_${String(++this.seq)}`;
    const baseScope = input.scope;
    const baseUsage: MemoryEnhancerUsage = {
      usageId,
      contractVersion: MEMORY_ENHANCER_CONTRACT_VERSION,
      enhancerId: this.options.declaration.id,
      enhancerVersion: this.options.declaration.version,
      operation: input.operation,
      status: 'failed',
      startedAt,
      durationMs: 0,
      ...(baseScope ? { scope: baseScope } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.roundId ? { roundId: input.roundId } : {}),
      ...(input.callId ? { callId: input.callId } : {}),
      payloadHash: sha256Hex(JSON.stringify(input.args)),
      ...(input.inputItems === undefined ? {} : { inputItems: input.inputItems }),
      ...(input.redacted === undefined ? {} : { redacted: input.redacted })
    };

    if (this.closed) {
      return this.completeFailure(baseUsage, 'closed', '增强器连接已关闭', input.operation, baseScope);
    }
    if (this.closing && !input.allowClosing) {
      return this.completeFailure(baseUsage, 'closed', '增强器正在关闭', input.operation, baseScope);
    }
    if (!input.allowDisabled && !this.enabled) {
      return this.completeFailure(baseUsage, 'disabled', '增强器已停用', input.operation, baseScope);
    }
    if (!input.tool) {
      return this.completeFailure(baseUsage, 'unsupported', '操作没有绑定工具', input.operation, baseScope);
    }
    if (baseScope && !input.governance) {
      const denied = this.scopeDenial(baseScope);
      if (denied) return this.completeFailure(baseUsage, 'scope-denied', denied, input.operation, baseScope);
    }

    const circuitBefore = this.circuitAt(startedAt);
    if (!input.governance && circuitBefore === 'open') {
      return this.completeFailure(baseUsage, 'circuit-open', '熔断中，等待冷却后再试', input.operation, baseScope);
    }
    if (!input.governance && circuitBefore === 'half-open') {
      if (this.halfOpenInFlight) {
        return this.completeFailure(baseUsage, 'circuit-open', '半开探测已在执行', input.operation, baseScope);
      }
      this.halfOpenInFlight = true;
    }
    if (baseScope && (input.operation === 'observe' || input.operation === 'search')) {
      this.usedScopes.set(memoryEnhancerScopeKey(baseScope), { ...baseScope });
    }

    const controller = new AbortController();
    this.activeControllers.add(controller);
    let settleCall!: () => void;
    const callDone = new Promise<void>(resolve => { settleCall = resolve; });
    this.activeCalls.add(callDone);
    try {
      const raw = await this.withTimeout(controller, this.options.declaration.timeoutMs, () =>
        this.options.transport.call({
          operation: input.operation,
          tool: input.tool!,
          args: input.args,
          timeoutMs: this.options.declaration.timeoutMs,
          signal: controller.signal
        })
      );
      if (this.closed || (this.closing && !input.allowClosing)) {
        throw new MemoryEnhancerClosedError('增强器已关闭，忽略迟到结果');
      }
      const parsed = input.parse(raw);
      if (!input.governance) {
        this.failures = 0;
        this.circuitUntil = 0;
        this.halfOpenInFlight = false;
      }
      const usage: MemoryEnhancerUsage = {
        ...baseUsage,
        status: 'ok',
        durationMs: Math.max(0, this.now() - startedAt),
        outputItems: parsed.acceptedItems + parsed.droppedItems,
        acceptedItems: parsed.acceptedItems,
        droppedItems: parsed.droppedItems
      };
      this.audit(usage, input.tool, circuitBefore, this.circuitAt(this.now()));
      return { ok: true, value: parsed.value, usage };
    } catch (error) {
      const cancelledByClose = error instanceof MemoryEnhancerClosedError
        || ((this.closed || this.closing) && !input.allowClosing);
      if (!input.governance && !cancelledByClose) {
        this.halfOpenInFlight = false;
        this.failures += 1;
        if (this.failures >= this.failureThreshold) {
          this.failures = this.failureThreshold;
          this.circuitUntil = this.now() + this.cooldownMs;
        }
      }
      const status: MemoryEnhancerStatus = cancelledByClose
        ? 'closed'
        : error instanceof MemoryEnhancerTimeoutError
          ? 'timeout'
          : error instanceof MemoryEnhancerOutputError
            ? 'invalid-output'
            : 'failed';
      const reason = error instanceof Error ? error.message : String(error);
      const usage: MemoryEnhancerUsage = {
        ...baseUsage,
        status,
        durationMs: Math.max(0, this.now() - startedAt),
        ...(error instanceof MemoryEnhancerOutputError && error.droppedItems > 0
          ? { outputItems: error.droppedItems, acceptedItems: 0, droppedItems: error.droppedItems }
          : {}),
        reason: redactSecrets(reason).slice(0, 1_000)
      };
      this.audit(usage, input.tool, circuitBefore, this.circuitAt(this.now()));
      return {
        ok: false,
        value: [] as unknown as T,
        usage,
        reason: usage.reason
      };
    } finally {
      this.activeControllers.delete(controller);
      this.activeCalls.delete(callDone);
      settleCall();
      controller.abort();
    }
  }

  private withTimeout<T>(controller: AbortController, timeoutMs: number, call: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        controller.abort();
        reject(new MemoryEnhancerTimeoutError(`增强器调用超时（${String(timeoutMs)}ms），不会自动重试`));
      }, timeoutMs);
      Promise.resolve()
        .then(call)
        .then(value => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        })
        .catch(error => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        });
    });
  }

  private localFailure<T>(
    operation: 'observe' | 'search' | 'health' | 'forget',
    status: MemoryEnhancerStatus,
    reason: string,
    source: { taskId?: string; conversationId?: string; roundId?: string; callId?: string },
    scope?: MemoryEnhancerScope
  ): MemoryEnhancerResult<T> {
    const usage = this.localUsage(operation, status, this.now(), scope, reason);
    const taskId = optionalString(source.taskId);
    const conversationId = optionalString(source.conversationId);
    const roundId = optionalString(source.roundId);
    const callId = optionalString(source.callId);
    const withContext: MemoryEnhancerUsage = {
      ...usage,
      ...(taskId ? { taskId } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(roundId ? { roundId } : {}),
      ...(callId ? { callId } : {})
    };
    this.audit(withContext);
    return { ok: false, value: [] as unknown as T, usage: withContext, reason };
  }

  private localUsage(
    operation: 'observe' | 'search' | 'health' | 'forget',
    status: MemoryEnhancerStatus,
    startedAt: number,
    scope: MemoryEnhancerScope | undefined,
    reason: string
  ): MemoryEnhancerUsage {
    return {
      usageId: `enh_${String(startedAt)}_${String(++this.seq)}`,
      contractVersion: MEMORY_ENHANCER_CONTRACT_VERSION,
      enhancerId: this.options.declaration.id,
      enhancerVersion: this.options.declaration.version,
      operation,
      status,
      startedAt,
      durationMs: 0,
      ...(scope ? { scope } : {}),
      reason: redactSecrets(reason).slice(0, 1_000)
    };
  }

  private completeFailure<T>(
    usage: MemoryEnhancerUsage,
    status: MemoryEnhancerStatus,
    reason: string,
    operation: 'observe' | 'search' | 'health' | 'forget',
    scope?: MemoryEnhancerScope
  ): MemoryEnhancerResult<T> {
    const finalUsage: MemoryEnhancerUsage = {
      ...usage,
      operation,
      status,
      durationMs: Math.max(0, this.now() - usage.startedAt),
      reason: redactSecrets(reason).slice(0, 1_000),
      ...(scope ? { scope } : {})
    };
    this.audit(finalUsage);
    return { ok: false, value: [] as unknown as T, usage: finalUsage, reason: finalUsage.reason };
  }

  private audit(
    usage: MemoryEnhancerUsage,
    tool?: string,
    circuitBefore?: 'closed' | 'open' | 'half-open',
    circuitAfter?: 'closed' | 'open' | 'half-open'
  ): void {
    try {
      this.options.audit?.({
        usage: { ...usage, ...(usage.scope ? { scope: { ...usage.scope } } : {}) },
        pluginId: this.options.pluginId,
        ...(tool ? { tool } : {}),
        ...(circuitBefore ? { circuitBefore } : {}),
        ...(circuitAfter ? { circuitAfter } : {})
      });
    } catch {
      // 审计失败不能改变外部调用结果，也不能阻塞主任务。
    }
  }
}

export interface McpMemoryEnhancerCaller {
  callTool(
    serverId: string,
    tool: string,
    args: Record<string, unknown>,
    scope?: { rootDir?: string; mode?: 'read' | 'write' },
    lease?: McpMemoryEnhancerConnectionLease
  ): Promise<McpToolCallResult>;
  disconnect(serverId: string, lease?: McpMemoryEnhancerConnectionLease): void;
}

export interface McpMemoryEnhancerConnectionLease {
  readonly serverId: string;
  readonly enhancerId: string;
}

interface McpConnectionClaim {
  kind: 'enhancer' | 'mcp';
  ownerId: string;
  lease?: McpMemoryEnhancerConnectionLease;
}

/**
 * 宿主级 MCP 连接占用登记。
 *
 * 增强器清单里的 `dedicatedConnection` 只是声明，不能证明 serverId 没有被
 * 普通工具或另一个增强器使用。宿主必须先在这里登记占用，再由这里发放不可
 * 伪造的 lease；transport 只接受当前有效的 lease，超时或关闭也只释放自己的
 * lease，不会碰后来交给其他调用方的连接。
 */
export class McpMemoryEnhancerConnectionRegistry {
  private readonly claims = new Map<string, McpConnectionClaim>();
  private readonly leases = new WeakSet<McpMemoryEnhancerConnectionLease>();

  acquireExclusive(
    declaration: Pick<
      MemoryEnhancerPluginDeclaration,
      'id' | 'connectionId' | 'dedicatedConnection'
    >
  ): McpMemoryEnhancerConnectionLease {
    const serverId = declaration.connectionId.trim();
    const enhancerId = declaration.id.trim();
    if (!serverId || !enhancerId) throw new Error('增强器独占 MCP 连接缺少 serverId 或 enhancerId');
    if (declaration.dedicatedConnection !== true) {
      throw new Error('记忆增强器必须声明 dedicatedConnection=true，不能使用共享 MCP 连接');
    }
    const existing = this.claims.get(serverId);
    if (existing?.kind === 'enhancer') {
      throw new Error(
        `MCP 连接 ${serverId} 已被增强器 ${existing.ownerId} 独占；增强器 ${enhancerId} 不能复用`
      );
    }
    if (existing?.kind === 'mcp') {
      throw new Error(
        `MCP 连接 ${serverId} 已由普通 MCP（${existing.ownerId}）占用；不能授予增强器 ${enhancerId} 独占权`
      );
    }
    const lease: McpMemoryEnhancerConnectionLease = Object.freeze({ serverId, enhancerId });
    this.claims.set(serverId, { kind: 'enhancer', ownerId: enhancerId, lease });
    this.leases.add(lease);
    return lease;
  }

  /**
   * 登记普通 MCP 调用方的占用。任何会连接或调用同一 serverId 的普通工具都必须
   * 先登记，返回的函数在会话释放时调用。
   */
  assertMcpAvailable(serverIdInput: string, ownerId = 'mcp-client'): void {
    const serverId = serverIdInput.trim();
    if (!serverId) throw new Error('普通 MCP 占用检查缺少 serverId');
    const existing = this.claims.get(serverId);
    if (existing?.kind === 'enhancer') {
      throw new Error(
        `MCP 连接 ${serverId} 已由记忆增强器 ${existing.ownerId} 独占；普通 MCP（${ownerId}）不能复用`
      );
    }
  }

  reserveMcp(serverIdInput: string, ownerId = 'mcp-client'): () => void {
    const serverId = serverIdInput.trim();
    if (!serverId) throw new Error('普通 MCP 占用登记缺少 serverId');
    const existing = this.claims.get(serverId);
    if (existing?.kind === 'enhancer') {
      throw new Error(
        `MCP 连接 ${serverId} 已由记忆增强器 ${existing.ownerId} 独占；普通 MCP（${ownerId}）不能复用`
      );
    }
    if (existing?.kind === 'mcp') {
      throw new Error(`MCP 连接 ${serverId} 已由普通 MCP（${existing.ownerId}）占用`);
    }
    const claim: McpConnectionClaim = { kind: 'mcp', ownerId };
    this.claims.set(serverId, claim);
    return () => {
      if (this.claims.get(serverId) === claim) this.claims.delete(serverId);
    };
  }

  assertLease(lease: McpMemoryEnhancerConnectionLease): void {
    if (!this.leases.has(lease)) throw new Error('MCP 连接独占权无效或已释放');
    const claim = this.claims.get(lease.serverId);
    if (claim?.kind !== 'enhancer' || claim.lease !== lease) {
      throw new Error(`MCP 连接 ${lease.serverId} 的独占权已失效`);
    }
  }

  release(lease: McpMemoryEnhancerConnectionLease): boolean {
    if (!this.leases.has(lease)) return false;
    const claim = this.claims.get(lease.serverId);
    if (claim?.kind !== 'enhancer' || claim.lease !== lease) return false;
    this.claims.delete(lease.serverId);
    this.leases.delete(lease);
    return true;
  }

  disconnect(
    caller: Pick<McpMemoryEnhancerCaller, 'disconnect'>,
    lease: McpMemoryEnhancerConnectionLease
  ): boolean {
    if (!this.leases.has(lease)) return false;
    const claim = this.claims.get(lease.serverId);
    if (claim?.kind !== 'enhancer' || claim.lease !== lease) return false;
    try {
      // 先断开会话，断连期间 lease 仍有效，McpClientManager 才能核对“这是谁在断开”。
      caller.disconnect(lease.serverId, lease);
    } finally {
      this.release(lease);
    }
    return true;
  }

  createTransport(
    caller: McpMemoryEnhancerCaller,
    lease: McpMemoryEnhancerConnectionLease
  ): McpMemoryEnhancerTransport {
    return new McpMemoryEnhancerTransport(caller, this, lease);
  }
}

/** 把宿主登记过的独占 MCP 连接适配成增强器 transport；超时会断开会话，不自动重试。 */
export class McpMemoryEnhancerTransport implements MemoryEnhancerTransport {
  private lease: McpMemoryEnhancerConnectionLease;
  private closed = false;

  constructor(
    private readonly caller: McpMemoryEnhancerCaller,
    private readonly registry: McpMemoryEnhancerConnectionRegistry,
    lease: McpMemoryEnhancerConnectionLease
  ) {
    this.registry.assertLease(lease);
    this.lease = lease;
  }

  private ensureLease(): void {
    if (this.closed) throw new Error('增强器 MCP transport 已关闭，不能重新申请连接');
    try {
      this.registry.assertLease(this.lease);
    } catch {
      this.lease = this.registry.acquireExclusive({
        id: this.lease.enhancerId,
        connectionId: this.lease.serverId,
        dedicatedConnection: true
      });
    }
  }

  private disconnectOwned(): void {
    this.registry.disconnect(this.caller, this.lease);
  }

  async call(request: Parameters<MemoryEnhancerTransport['call']>[0]): Promise<unknown> {
    this.ensureLease();
    if (request.signal.aborted) {
      this.disconnectOwned();
      throw new Error('增强器调用已取消，不会发起 MCP 请求');
    }
    const abort = () => this.disconnectOwned();
    request.signal.addEventListener('abort', abort, { once: true });
    try {
      const result = await this.caller.callTool(
        this.lease.serverId,
        request.tool,
        request.args,
        { mode: request.operation === 'forget' ? 'write' : 'read' },
        this.lease
      );
      if (!result.ok) {
        throw new Error(result.error ?? `MCP 工具失败：${this.lease.serverId}/${request.tool}`);
      }
      return unwrapMcpResult(result.result);
    } finally {
      request.signal.removeEventListener('abort', abort);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.disconnectOwned();
  }
}

function unwrapMcpResult(raw: unknown): unknown {
  const body = asRecord(raw);
  if (!body) return raw;
  if (body.structuredContent !== undefined) return body.structuredContent;
  if (Array.isArray(body.content)) {
    const text = body.content.flatMap(item => {
      const entry = asRecord(item);
      return entry && typeof entry.text === 'string' ? [entry.text] : [];
    }).join('\n').trim();
    if (text) {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        return text;
      }
    }
  }
  return raw;
}
