/**
 * 外部记忆增强器的生产宿主。
 *
 * 清单声明和“插件已启用”都不能代表用户同意外发。只有本文件里的显式配置
 * 同时打开增强器、项目/工作区 allowlist（GLOBAL 还需要双开关）时，才会为
 * 对应 MCP 连接申请独占 lease。没有配置、连接或真实服务时保持零外发，
 * 内置 Memory 不受影响。
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../atomic-write';
import type { McpServerConfig } from '../../shared/mcp';
import type { PluginRecord } from '../../shared/plugins';
import type {
  MemoryEnhancerAuditEvent,
  MemoryEnhancerCapability,
  MemoryEnhancerDataPolicy,
  MemoryEnhancerEvent,
  MemoryEnhancerPluginDeclaration,
  MemoryEnhancerResult,
  MemoryEnhancerRuntimeConfig,
  MemoryEnhancerRuntimeStatus,
  MemoryEnhancerScope
} from '../../shared/memory-enhancer';
import {
  McpMemoryEnhancerConnectionRegistry,
  MemoryEnhancerRuntime,
  type McpMemoryEnhancerCaller
} from './enhancer';

export interface MemoryEnhancerHostConfigEntry {
  enabled: boolean;
  allowedProjectIds: string[];
  allowedWorkspaceIds: string[];
  globalOptIn: boolean;
  failureThreshold?: number;
  cooldownMs?: number;
}

interface MemoryEnhancerConfigFile {
  version: 1;
  enhancers: Record<string, MemoryEnhancerHostConfigEntry>;
}

export interface MemoryEnhancerHostPlugin {
  id: string;
  enabled: boolean;
  uninstalled?: boolean;
  needsPermissionReview?: boolean;
  current: {
    version: string;
    manifest: {
      memoryEnhancer?: MemoryEnhancerPluginDeclaration;
    };
  };
}

export type MemoryEnhancerHostState =
  | 'active'
  | 'closed'
  | 'connection-conflict'
  | 'connection-disabled'
  | 'disabled'
  | 'missing-connection'
  | 'not-configured'
  | 'permission-review'
  | 'plugin-disabled'
  | 'error';

export interface MemoryEnhancerHostStatus {
  pluginId: string;
  pluginName?: string;
  enhancerId: string;
  enhancerName?: string;
  enhancerVersion: string;
  connectionId: string;
  allowsGlobal: boolean;
  capabilities: MemoryEnhancerCapability[];
  dataPolicy?: MemoryEnhancerDataPolicy;
  config: MemoryEnhancerHostConfigEntry | null;
  state: MemoryEnhancerHostState;
  reason?: string;
  runtime?: MemoryEnhancerRuntimeStatus;
}

export interface MemoryEnhancerReportObservation {
  eventId: string;
  scope: MemoryEnhancerScope;
  occurredAt: number;
  taskId: string;
  roundId: string;
  reportStatus: 'completed' | 'partial' | 'failed' | 'cancelled';
  verification: {
    verified: boolean;
    compile: 'passed' | 'failed' | 'skipped';
    run?: 'passed' | 'failed' | 'skipped';
    tests: 'passed' | 'failed' | 'skipped';
    diagnostics: 'passed' | 'failed' | 'skipped';
    changedFiles: number;
  };
  sourceRefs: string[];
}

export interface MemoryEnhancerHostOptions {
  file: string;
  plugins: () => readonly PluginRecord[];
  server: (id: string) => McpServerConfig | null;
  registry: McpMemoryEnhancerConnectionRegistry;
  caller: McpMemoryEnhancerCaller;
  audit: (event: MemoryEnhancerAuditEvent) => void;
  now?: () => number;
}

interface ActiveRuntime {
  pluginId: string;
  declaration: MemoryEnhancerPluginDeclaration;
  config: MemoryEnhancerRuntimeConfig;
  signature: string;
  runtime: MemoryEnhancerRuntime;
}

const SAFE_SCOPE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const MAX_SCOPE_IDS = 500;

function uniqueScopeIds(raw: unknown, label: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`${label} 必须是字符串数组`);
  const values = raw.map(item => {
    if (typeof item !== 'string' || !SAFE_SCOPE_ID.test(item.trim())) {
      throw new Error(`${label} 含不稳定 id`);
    }
    return item.trim();
  });
  const unique = [...new Set(values)];
  if (unique.length > MAX_SCOPE_IDS) throw new Error(`${label} 超过 ${String(MAX_SCOPE_IDS)} 条上限`);
  return unique;
}

function boundedInteger(raw: unknown, fallback: number, min: number, max: number, label: string): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new Error(`${label} 必须是 ${String(min)}–${String(max)} 的整数`);
  }
  return raw;
}

function parseConfigEntry(raw: unknown, pluginId: string): MemoryEnhancerHostConfigEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`增强器配置 ${pluginId} 必须是对象`);
  }
  const value = raw as Record<string, unknown>;
  if (typeof value.enabled !== 'boolean') throw new Error(`增强器配置 ${pluginId}.enabled 必须是布尔值`);
  if (typeof value.globalOptIn !== 'boolean') throw new Error(`增强器配置 ${pluginId}.globalOptIn 必须是布尔值`);
  return {
    enabled: value.enabled,
    allowedProjectIds: uniqueScopeIds(value.allowedProjectIds, `增强器配置 ${pluginId}.allowedProjectIds`),
    allowedWorkspaceIds: uniqueScopeIds(value.allowedWorkspaceIds, `增强器配置 ${pluginId}.allowedWorkspaceIds`),
    globalOptIn: value.globalOptIn,
    failureThreshold: boundedInteger(value.failureThreshold, 2, 1, 10, `增强器配置 ${pluginId}.failureThreshold`),
    cooldownMs: boundedInteger(value.cooldownMs, 60_000, 100, 10 * 60_000, `增强器配置 ${pluginId}.cooldownMs`)
  };
}

export class MemoryEnhancerHost {
  private readonly active = new Map<string, ActiveRuntime>();
  private readonly issues = new Map<string, { state: MemoryEnhancerHostState; reason: string }>();
  private readonly observed = new Set<string>();
  private closed = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly options: MemoryEnhancerHostOptions) {}

  private schedule<T>(work: () => Promise<T>): Promise<T> {
    const running = this.queue.then(work, work);
    this.queue = running.then(() => undefined, () => undefined);
    return running;
  }

  private loadConfig(): MemoryEnhancerConfigFile {
    let parsed: Partial<MemoryEnhancerConfigFile>;
    try {
      parsed = JSON.parse(fs.readFileSync(this.options.file, 'utf8')) as Partial<MemoryEnhancerConfigFile>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { version: 1, enhancers: {} };
      }
      try {
        fs.renameSync(this.options.file, `${this.options.file}.corrupt-${Date.now()}`);
      } catch {
        /* best effort */
      }
      return { version: 1, enhancers: {} };
    }
    if (parsed.version !== 1 || !parsed.enhancers || typeof parsed.enhancers !== 'object' || Array.isArray(parsed.enhancers)) {
      throw new Error('memory-enhancers.json 版本或 enhancers 字段不合法');
    }
    const enhancers: Record<string, MemoryEnhancerHostConfigEntry> = {};
    for (const [pluginId, value] of Object.entries(parsed.enhancers)) {
      if (!SAFE_SCOPE_ID.test(pluginId)) throw new Error(`增强器配置插件 id 不合法：${pluginId}`);
      enhancers[pluginId] = parseConfigEntry(value, pluginId);
    }
    return { version: 1, enhancers };
  }

  /** 只写无敏感内容的配置；生产 UI 通过 IPC 调用后必须再执行 reconcile()。 */
  saveConfigEntry(pluginId: string, raw: unknown): void {
    if (!SAFE_SCOPE_ID.test(pluginId)) throw new Error('增强器插件 id 不合法');
    const entry = parseConfigEntry(raw, pluginId);
    let file: MemoryEnhancerConfigFile = { version: 1, enhancers: {} };
    try {
      file = this.loadConfig();
    } catch {
      file = { version: 1, enhancers: {} };
    }
    file.enhancers[pluginId] = entry;
    fs.mkdirSync(path.dirname(this.options.file), { recursive: true, mode: 0o700 });
    writeFileAtomic(this.options.file, JSON.stringify(file, null, 2), 0o600);
  }

  statuses(): MemoryEnhancerHostStatus[] {
    const config = (() => {
      try {
        return this.loadConfig().enhancers;
      } catch {
        return {};
      }
    })();
    const plugins = this.options.plugins().filter(item => !item.uninstalled);
    const byPlugin = new Map(plugins.map(item => [item.id, item]));
    const ids = new Set([
      ...plugins.filter(item => item.current.manifest.memoryEnhancer).map(item => item.id),
      ...Object.keys(config)
    ]);
    return [...ids].sort().flatMap<MemoryEnhancerHostStatus>(pluginId => {
      const plugin = byPlugin.get(pluginId);
      const declaration = plugin?.current.manifest.memoryEnhancer;
      const common = {
        pluginId,
        ...(plugin?.name ? { pluginName: plugin.name } : {}),
        enhancerId: declaration?.id ?? pluginId,
        ...(declaration?.name ? { enhancerName: declaration.name } : {}),
        enhancerVersion: declaration?.version ?? '',
        connectionId: declaration?.connectionId ?? '',
        allowsGlobal: declaration?.allowsGlobal ?? false,
        capabilities: declaration ? [...declaration.capabilities] : [],
        ...(declaration?.dataPolicy ? { dataPolicy: { ...declaration.dataPolicy } } : {}),
        config: config[pluginId] ?? null
      };
      if (!declaration) {
        return [{
          ...common,
          state: 'not-configured' as const,
          reason: '插件没有声明 memoryEnhancer'
        }];
      }
      const active = this.active.get(pluginId);
      const runtime = active?.declaration.id === declaration.id
        ? active?.runtime.status()
        : undefined;
      if (active) {
        return [{
          ...common,
          state: 'active' as const,
          ...(runtime ? { runtime } : {})
        }];
      }
      const issue = this.issues.get(pluginId);
      if (issue) {
        return [{
          ...common,
          state: issue.state,
          reason: issue.reason
        }];
      }
      const state = this.closed
        ? 'closed'
        : !config[pluginId]
          ? 'not-configured'
          : !plugin.enabled
            ? 'plugin-disabled'
            : plugin.needsPermissionReview
              ? 'permission-review'
              : !this.options.server(declaration.connectionId)
                ? 'missing-connection'
                : !this.options.server(declaration.connectionId)?.enabled
                  ? 'connection-disabled'
                  : config[pluginId].enabled
                    ? 'error'
                    : 'disabled';
      return [{
        ...common,
        state,
        ...(!config[pluginId]
          ? { reason: '没有显式增强器配置，默认不外发' }
          : config[pluginId].enabled
            ? { reason: '配置已启用，但 runtime 尚未建立；请刷新或检查增强器审计' }
            : { reason: '增强器配置未启用' })
      }];
    });
  }

  reconcile(): Promise<void> {
    return this.schedule(async () => {
      if (this.closed) return;
      this.issues.clear();
      let config: Record<string, MemoryEnhancerHostConfigEntry>;
      try {
        config = this.loadConfig().enhancers;
      } catch {
        config = {};
      }
      const plugins = this.options.plugins()
        .filter(item => !item.uninstalled && item.current.manifest.memoryEnhancer)
        .sort((a, b) => a.id.localeCompare(b.id));

      for (const [pluginId, current] of [...this.active]) {
        const plugin = plugins.find(item => item.id === pluginId);
        const entry = config[pluginId];
        const declaration = plugin?.current.manifest.memoryEnhancer;
        const signature = plugin && declaration && entry
          ? this.signature(plugin, declaration, entry)
          : '';
        if (
          !plugin ||
          !declaration ||
          !entry ||
          !plugin.enabled ||
          plugin.needsPermissionReview ||
          !entry.enabled ||
          !this.options.server(declaration.connectionId)?.enabled ||
          signature !== current.signature
        ) {
          await current.runtime.close();
          this.active.delete(pluginId);
        }
      }

      const claimed = new Set([...this.active.values()].map(item => item.declaration.connectionId));
      for (const plugin of plugins) {
        const declaration = plugin.current.manifest.memoryEnhancer;
        const entry = config[plugin.id];
        if (!declaration || !entry || !entry.enabled || !plugin.enabled || plugin.needsPermissionReview) continue;
        const server = this.options.server(declaration.connectionId);
        if (!server?.enabled) continue;
        const signature = this.signature(plugin, declaration, entry);
        const current = this.active.get(plugin.id);
        if (current?.signature === signature) continue;
        if (claimed.has(declaration.connectionId)) {
          this.issues.set(plugin.id, {
            state: 'connection-conflict',
            reason: `MCP 连接 ${declaration.connectionId} 已被另一个增强器独占`
          });
          continue;
        }
        try {
          const lease = this.options.registry.acquireExclusive(declaration);
          const transport = this.options.registry.createTransport(this.options.caller, lease);
          const runtime = new MemoryEnhancerRuntime({
            pluginId: plugin.id,
            declaration,
            config: {
              enabled: entry.enabled,
              allowedProjectIds: entry.allowedProjectIds,
              allowedWorkspaceIds: entry.allowedWorkspaceIds,
              globalOptIn: entry.globalOptIn,
              failureThreshold: entry.failureThreshold ?? 2,
              cooldownMs: entry.cooldownMs ?? 60_000
            },
            transport,
            ...(this.options.now ? { now: this.options.now } : {}),
            audit: event => this.options.audit(event)
          });
          this.active.set(plugin.id, {
            pluginId: plugin.id,
            declaration,
            config: {
              enabled: entry.enabled,
              allowedProjectIds: entry.allowedProjectIds,
              allowedWorkspaceIds: entry.allowedWorkspaceIds,
              globalOptIn: entry.globalOptIn,
              failureThreshold: entry.failureThreshold ?? 2,
              cooldownMs: entry.cooldownMs ?? 60_000
            },
            signature,
            runtime
          });
          claimed.add(declaration.connectionId);
          this.issues.delete(plugin.id);
        } catch (error) {
          this.issues.set(plugin.id, {
            state: 'error',
            reason: error instanceof Error ? error.message : String(error)
          });
          // 冲突或连接准备失败只靠 statuses()/审计暴露，不影响内置 Memory。
        }
      }
    });
  }

  private signature(
    plugin: PluginRecord,
    declaration: MemoryEnhancerPluginDeclaration,
    config: MemoryEnhancerHostConfigEntry
  ): string {
    return JSON.stringify({
      pluginId: plugin.id,
      pluginVersion: plugin.current.version,
      declaration,
      config
    });
  }

  private eventSummary(input: MemoryEnhancerReportObservation): string {
    const v = input.verification;
    return [
      `工程报告 ${input.reportStatus}`,
      `验证${v.verified ? '通过' : '未通过'}`,
      `编译 ${v.compile}`,
      `测试 ${v.tests}`,
      `诊断 ${v.diagnostics}`,
      ...(v.run ? [`运行 ${v.run}`] : []),
      `改动文件 ${String(v.changedFiles)}`
    ].join('；');
  }

  async observeTaskReport(
    input: MemoryEnhancerReportObservation
  ): Promise<Array<MemoryEnhancerResult<unknown>>> {
    if (this.closed) return [];
    const results: Array<MemoryEnhancerResult<unknown>> = [];
    for (const item of this.active.values()) {
      const dedupeKey = `${item.pluginId}|${input.eventId}`;
      if (this.observed.has(dedupeKey)) continue;
      if (!item.runtime.observe) continue;
      const event: MemoryEnhancerEvent = {
        eventId: input.eventId,
        eventType: 'task',
        scope: input.scope,
        summary: this.eventSummary(input),
        sourceRefs: [...new Set(input.sourceRefs)].slice(0, 20),
        occurredAt: input.occurredAt,
        taskId: input.taskId,
        roundId: input.roundId
      };
      try {
        const result = await item.runtime.observe(event);
        this.observed.add(dedupeKey);
        if (this.observed.size > 5_000) {
          const oldest = this.observed.values().next().value;
          if (oldest) this.observed.delete(oldest);
        }
        results.push(result);
      } catch {
        // 外部增强失败不能回写任务结果；运行时自身会留下审计并熔断。
      }
    }
    return results;
  }

  close(): Promise<void> {
    this.closed = true;
    return this.schedule(async () => {
      const current = [...this.active.values()];
      this.active.clear();
      await Promise.allSettled(current.map(item => item.runtime.close()));
    });
  }
}
