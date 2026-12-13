/**
 * 对内 MCP Client：连接经用户配置的本机 stdio MCP 服务器。
 *
 * 边界：
 * - 只支持 stdio（Streamable HTTP 按实际接入再扩）；
 * - 外部工具按 serverId 区分，调用逐次经过这里，记录真实参数摘要、结果与失败；
 * - 超时或子进程异常退出时标记“副作用未知”，不自动重试；
 * - 禁止配置指向 ThinkFusion 自己的 socket/代理，避免递归调用。
 */

import crypto from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  McpResourceDescriptor,
  McpServerConfig,
  McpServerView,
  McpToolCallResult,
  McpToolDescriptor
} from '../../shared/mcp';
import { toolNameHasSideEffect } from '../../shared/read-only-tool';
import { writeFileAtomic } from '../atomic-write';
import type {
  McpMemoryEnhancerConnectionLease,
  McpMemoryEnhancerConnectionRegistry
} from '../memory/enhancer';

interface ConfigFile {
  version: 1;
  servers: McpServerConfig[];
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
  sideEffect: boolean;
}

interface Session {
  /** stdio 会话才有子进程；streamable-http 为 undefined。 */
  child?: ChildProcessWithoutNullStreams;
  /** 普通 MCP 会话在 registry 里的占用释放函数。 */
  claimRelease?: () => void;
  /** 增强器独占会话；普通调用和管理操作不能复用或断开它。 */
  enhancerLease?: McpMemoryEnhancerConnectionLease;
  transport: McpServerConfig['transport'];
  url?: string;
  headers?: Record<string, string>;
  sessionId?: string;
  buffer: string;
  nextId: number;
  pending: Map<number, Pending>;
  status: McpServerView['status'];
  serverInfo?: McpServerView['serverInfo'];
  tools: McpToolDescriptor[];
  resources: McpResourceDescriptor[];
  lastError?: string;
  lastConnectedAt?: number;
  stderr: string;
}

function parseRpcMessage(text: string, contentType: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (contentType.includes('text/event-stream') || trimmed.startsWith('event:') || trimmed.startsWith('data:')) {
    for (const block of trimmed.split(/\n\n+/)) {
      const data = block
        .split('\n')
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart())
        .join('\n')
        .trim();
      if (!data) continue;
      try {
        return JSON.parse(data) as Record<string, unknown>;
      } catch {
        /* 继续找下一段 */
      }
    }
    return null;
  }
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    throw new Error('MCP HTTP 响应不是合法 JSON 或 SSE 数据');
  }
}

const MAX_TOOL_HINT_CHARS = 6000;

function digest(value: unknown): string {
  try {
    return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
  } catch {
    return 'unserializable';
  }
}

function realOrResolved(candidate: string): string {
  const resolved = path.resolve(candidate);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * 只读工具判定。
 *
 * MCP 的 tools/list 没有统一的 readOnlyHint，IDEA 也不提供 annotations。这里按
 * 工具名做保守白名单：读/搜/列/取/分析类视为只读，其余一律按有副作用处理。
 * 未知工具宁可要求走 mcp.call 审批，也不在只读任务里放行。
 */
function isReadOnlyMcpTool(name: string): boolean {
  if ([
    'analyze_calls',
    'lint_files',
    'get_file_problems',
    'get_repositories',
    'git_status',
    'search_symbol',
    'get_symbol_info'
  ].includes(name)) return true;
  if (!/^(search_|get_|list_|read_|observe_|health_|analyze_|inspect_|preview_|coverage_get_|xdebug_get_|xdebug_list_|jvm_debug_get_|jvm_debug_list_|jvm_debug_memory_)/.test(name)) {
    return false;
  }
  return !toolNameHasSideEffect(name);
}

function validateHttpUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Streamable HTTP 地址不合法：${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Streamable HTTP 只支持 http/https 地址');
  const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname);
  if (url.protocol === 'http:' && !loopback) {
    throw new Error('非本机 Streamable HTTP 必须使用 https：凭据不能走明文网络');
  }
  return url.toString();
}

function validateServer(input: unknown): McpServerConfig {
  if (!input || typeof input !== 'object') throw new Error('MCP 服务器配置必须是对象');
  const raw = input as Record<string, unknown>;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!/^[a-z0-9][a-z0-9._-]{1,40}$/.test(id)) {
    throw new Error('serverId 只能使用小写字母、数字、点、下划线与短横线（2–41 字符）');
  }
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 120) : id;
  const transport = raw.transport === 'streamable-http' ? 'streamable-http' : 'stdio';
  const rawUrl = typeof raw.url === 'string' ? raw.url.trim() : '';
  const url = transport === 'streamable-http' ? validateHttpUrl(rawUrl) : undefined;
  const command = transport === 'stdio' && typeof raw.command === 'string' ? raw.command.trim() : '';
  if (transport === 'stdio' && (!command || command.length > 500)) throw new Error('command 必须是非空字符串（≤500 字符）');
  const args = transport === 'stdio' && Array.isArray(raw.args) ? raw.args : [];
  if (args.length > 50 || args.some(item => typeof item !== 'string' || item.length > 1000)) {
    throw new Error('args 必须是最多 50 条、每条不超过 1000 字符的字符串数组');
  }
  const env = raw.env && typeof raw.env === 'object' && !Array.isArray(raw.env)
    ? Object.fromEntries(Object.entries(raw.env as Record<string, unknown>).map(([key, value]) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`环境变量名不合法：${key}`);
        if (typeof value !== 'string' || value.length > 4000) throw new Error(`环境变量 ${key} 必须是字符串（≤4000 字符）`);
        return [key, value];
      }))
    : undefined;
  const enabledTools = raw.enabledTools === undefined || raw.enabledTools === null
    ? undefined
    : Array.isArray(raw.enabledTools)
      ? [...new Set(raw.enabledTools.map(item => {
          if (typeof item !== 'string' || !item || item.length > 200) throw new Error('enabledTools 必须是非空字符串数组');
          return item;
        }))]
      : (() => { throw new Error('enabledTools 必须是字符串数组或 null'); })();
  const headers = raw.headers && typeof raw.headers === 'object' && !Array.isArray(raw.headers)
    ? Object.fromEntries(Object.entries(raw.headers as Record<string, unknown>).map(([key, value]) => {
        if (!/^[A-Za-z0-9-]{1,80}$/.test(key)) throw new Error(`HTTP 头名不合法：${key}`);
        if (typeof value !== 'string' || value.length > 8000) throw new Error(`HTTP 头 ${key} 必须是字符串（≤8000 字符）`);
        return [key, value];
      }))
    : undefined;
  if (enabledTools && enabledTools.length > 300) throw new Error('enabledTools 超过 300 条上限');
  const now = Date.now();
  return {
    id,
    name,
    transport,
    command,
    args: args as string[],
    ...(env && Object.keys(env).length > 0 ? { env } : {}),
    ...(url ? { url } : {}),
    ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
    ...(enabledTools ? { enabledTools } : {}),
    enabled: raw.enabled !== false,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : now,
    updatedAt: now
  };
}

export interface McpClientManagerOptions {
  /** 配置与审计所在目录，通常是 userData/mcp。 */
  rootDir: string;
  /** 测试注入；生产使用 node:child_process.spawn。 */
  spawn?: typeof spawn;
  /** 生产宿主共享的连接占用登记；未注入时保持单 MCP Client 的旧行为。 */
  connectionRegistry?: McpMemoryEnhancerConnectionRegistry;
}

export class McpClientManager {
  private readonly configFile: string;
  private readonly auditFile: string;
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly options: McpClientManagerOptions) {
    this.configFile = path.join(options.rootDir, 'servers.json');
    this.auditFile = path.join(options.rootDir, 'client-audit.jsonl');
  }

  private assertOrdinaryOperation(id: string, operation: string): void {
    this.options.connectionRegistry?.assertMcpAvailable(id, `mcp-client:${operation}`);
    const session = this.sessions.get(id);
    if (session?.enhancerLease) {
      throw new Error(
        `MCP 连接 ${id} 正由记忆增强器 ${session.enhancerLease.enhancerId} 独占；请先停用增强器再${operation}`
      );
    }
  }

  private load(): ConfigFile {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.configFile, 'utf8')) as Partial<ConfigFile>;
      return {
        version: 1,
        servers: Array.isArray(parsed.servers)
          ? parsed.servers.filter(item => item && typeof item.id === 'string' &&
              (typeof item.command === 'string' || typeof item.url === 'string'))
          : []
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, servers: [] };
      try {
        fs.renameSync(this.configFile, `${this.configFile}.corrupt-${Date.now()}`);
      } catch {
        /* best effort */
      }
      return { version: 1, servers: [] };
    }
  }

  private save(data: ConfigFile): void {
    fs.mkdirSync(this.options.rootDir, { recursive: true, mode: 0o700 });
    writeFileAtomic(this.configFile, JSON.stringify(data, null, 2), 0o600);
  }

  private assertNotSelf(config: Pick<McpServerConfig, 'command' | 'args' | 'url'>): void {
    const text = [config.command, ...config.args, config.url ?? ''].join(' ').toLowerCase();
    // 只拦 ThinkFusion 自己的 MCP 入口。不能笼统拦 `mcp-stdio`：
    // OpenIDEA 的官方 stdio 配置就是 `openidea --mcp-stdio`，误拦会让 IDE 工具接不进来。
    if (
      text.includes('thinkfusion-mcp.mjs') ||
      text.includes('thinkfusion.sock') ||
      /(^|\s)thinkfusion(?:\.js)?\s+mcp(\s|$)/.test(text) ||
      text.includes(path.join('mcp', 'server.json').toLowerCase())
    ) {
      throw new Error('不能把 ThinkFusion 自己的 MCP 入口配置为对内服务器：会形成递归调用');
    }
  }

  saveServer(input: unknown): McpServerView {
    const config = validateServer(input);
    this.assertOrdinaryOperation(config.id, '修改配置');
    this.assertNotSelf(config);
    const data = this.load();
    const existing = data.servers.find(item => item.id === config.id);
    const merged: McpServerConfig = {
      ...config,
      ...(config.enabledTools === undefined && existing?.enabledTools
        ? { enabledTools: [...existing.enabledTools] }
        : {}),
      createdAt: existing?.createdAt ?? config.createdAt
    };
    data.servers = [
      merged,
      ...data.servers.filter(item => item.id !== config.id)
    ];
    this.save(data);
    this.disconnect(config.id);
    return this.view(merged);
  }

  /** 内置 MCP 插件：不存在时登记；已存在时完整保留用户现有配置与开关。 */
  ensureServer(input: unknown): McpServerView {
    const config = validateServer(input);
    const existing = this.getServer(config.id);
    return existing ? this.view(existing) : this.saveServer(config);
  }

  removeServer(id: string): void {
    this.assertOrdinaryOperation(id, '删除服务器');
    const data = this.load();
    data.servers = data.servers.filter(item => item.id !== id);
    this.save(data);
    this.disconnect(id);
  }

  /** 启用/停用一个服务器；停用时断开连接。凭据与其他字段原样保留。 */
  setEnabled(id: string, enabled: boolean): McpServerView {
    this.assertOrdinaryOperation(id, '切换启用状态');
    const data = this.load();
    const config = data.servers.find(item => item.id === id);
    if (!config) throw new Error(`MCP 服务器不存在：${id}`);
    config.enabled = enabled;
    config.updatedAt = Date.now();
    this.save(data);
    if (!enabled) this.disconnect(id);
    return this.view(config);
  }

  /** null = 使用全部发现到的工具；数组 = 只允许这些工具。 */
  setEnabledTools(id: string, tools: string[] | null): McpServerView {
    this.assertOrdinaryOperation(id, '修改工具范围');
    const data = this.load();
    const config = data.servers.find(item => item.id === id);
    if (!config) throw new Error(`MCP 服务器不存在：${id}`);
    if (tools === null) {
      delete config.enabledTools;
    } else {
      if (!Array.isArray(tools) || tools.some(item => typeof item !== 'string' || !item || item.length > 200)) {
        throw new Error('工具列表必须是非空字符串数组');
      }
      config.enabledTools = [...new Set(tools)];
    }
    config.updatedAt = Date.now();
    this.save(data);
    return this.view(config);
  }

  /**
   * 导入客户端配置。只接受 stdio 形状：
   * `{"mcpServers":{"name":{"command":"...","args":[],"env":{}}}}`。
   * SSE / HTTP 需要先明确远程鉴权与撤销策略，不在这里静默转换。
   */
  importConfig(input: unknown): McpServerView[] {
    let parsed = input;
    if (typeof parsed === 'string') {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        throw new Error('配置不是合法 JSON');
      }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('配置必须是 JSON 对象');
    const raw = parsed as Record<string, unknown>;
    const servers = raw.mcpServers && typeof raw.mcpServers === 'object' && !Array.isArray(raw.mcpServers)
      ? raw.mcpServers as Record<string, unknown>
      : typeof raw.command === 'string'
        ? { 'mcp-server': raw }
        : null;
    if (!servers) throw new Error('配置里没有 mcpServers（也没有直接给 command）');
    const entries = Object.entries(servers);
    if (entries.length === 0) throw new Error('配置里没有任何 MCP 服务器');
    if (entries.length > 20) throw new Error('一次最多导入 20 个 MCP 服务器');

    const data = this.load();
    const used = new Set(data.servers.map(item => item.id));
    const results: McpServerView[] = [];
    for (const [key, value] of entries) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`服务器 ${key} 的配置不是对象`);
      const item = value as Record<string, unknown>;
      const type = typeof item.type === 'string' ? item.type : 'stdio';
      const isHttp = type === 'streamable-http' || type === 'http';
      if (!isHttp && type !== 'stdio') {
        throw new Error(`服务器 ${key} 的传输 ${type} 未支持：请用 stdio 或 streamable-http`);
      }
      if (!isHttp && typeof item.url === 'string') {
        throw new Error(`服务器 ${key} 给了 url 但类型是 stdio：请把 type 设为 streamable-http`);
      }
      const base = key
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 36) || 'mcp';
      const args = isHttp ? [] : Array.isArray(item.args) ? item.args : [];
      const url = isHttp ? String(item.url ?? item.serverUrl ?? '') : undefined;
      const sameCommand = (server: McpServerConfig) =>
        isHttp
          ? server.transport === 'streamable-http' && server.url === url
          : server.transport === 'stdio' && server.command === item.command && JSON.stringify(server.args) === JSON.stringify(args);
      // 同一个配置重新粘贴时应更新原记录，而不是再建一个 -2 副本。
      let id = base;
      const existing = data.servers.find(item => item.id === base);
      if (existing && !sameCommand(existing)) {
        let suffix = 2;
        while (used.has(id)) id = `${base.slice(0, 34)}-${suffix++}`;
      } else if (!existing) {
        let suffix = 2;
        while (used.has(id)) id = `${base.slice(0, 34)}-${suffix++}`;
      }
      used.add(id);
      const config = this.saveServer(isHttp
        ? {
            id,
            name: key,
            transport: 'streamable-http',
            url,
            ...(item.headers ? { headers: item.headers } : {}),
            enabled: item.disabled !== true
          }
        : {
            id,
            name: key,
            command: item.command,
            args,
            ...(item.env ? { env: item.env } : {}),
            enabled: item.disabled !== true
          });
      results.push(config);
    }
    return results;
  }

  listServers(): McpServerView[] {
    return this.load().servers.map(config => this.view(config));
  }

  getServer(id: string): McpServerConfig | null {
    return this.load().servers.find(item => item.id === id) ?? null;
  }

  private view(config: McpServerConfig): McpServerView {
    const session = this.sessions.get(config.id);
    return {
      id: config.id,
      name: config.name,
      transport: config.transport,
      command: config.command,
      args: [...config.args],
      ...(config.url ? { url: config.url } : {}),
      enabled: config.enabled,
      ...(config.enabledTools ? { enabledTools: [...config.enabledTools] } : {}),
      createdAt: config.createdAt,
      updatedAt: config.updatedAt,
      envKeys: Object.keys(config.env ?? {}),
      headerKeys: Object.keys(config.headers ?? {}),
      status: !config.enabled ? 'disabled' : session?.status ?? 'disconnected',
      ...(session?.serverInfo ? { serverInfo: session.serverInfo } : {}),
      tools: session?.tools ?? [],
      resources: session?.resources ?? [],
      ...(session?.lastError ? { lastError: session.lastError } : {}),
      ...(session?.lastConnectedAt ? { lastConnectedAt: session.lastConnectedAt } : {})
    };
  }

  async connect(id: string): Promise<McpServerView> {
    return this.connectInternal(id);
  }

  private async connectInternal(
    id: string,
    enhancerLease?: McpMemoryEnhancerConnectionLease
  ): Promise<McpServerView> {
    const config = this.getServer(id);
    if (!config) throw new Error(`MCP 服务器不存在：${id}`);
    if (!config.enabled) throw new Error(`MCP 服务器已停用：${config.name}`);
    if (enhancerLease) this.options.connectionRegistry?.assertLease(enhancerLease);
    this.assertNotSelf(config);
    const existing = this.sessions.get(id);
    if (existing?.status === 'ready') {
      if (existing.enhancerLease !== enhancerLease) {
        throw new Error(
          enhancerLease
            ? `MCP 连接 ${id} 已由其他调用方占用，不能交给增强器 ${enhancerLease.enhancerId}`
            : `MCP 连接 ${id} 已由记忆增强器 ${existing.enhancerLease?.enhancerId} 独占`
        );
      }
      return this.view(config);
    }
    // 增强器可能还在 connecting。先核对 registry / 会话占用，再决定是否
    // 断开旧会话；否则普通 connect 会先杀掉增强器在途的 initialize，之后
    // 才在 reserveMcp 处发现 lease 冲突，留下一个已断开的增强器会话。
    if (!enhancerLease) this.assertOrdinaryOperation(id, '连接');
    if (existing) this.disconnectSession(id);

    let releaseClaim: (() => void) | undefined;
    if (!enhancerLease && this.options.connectionRegistry) {
      releaseClaim = this.options.connectionRegistry.reserveMcp(id, `mcp-client:${id}`);
    }

    const session: Session = {
      ...(releaseClaim ? { claimRelease: releaseClaim } : {}),
      ...(enhancerLease ? { enhancerLease } : {}),
      transport: config.transport,
      ...(config.url ? { url: config.url } : {}),
      ...(config.headers ? { headers: { ...config.headers } } : {}),
      buffer: '',
      nextId: 1,
      pending: new Map(),
      status: 'connecting',
      tools: [],
      resources: [],
      stderr: ''
    };
    if (config.transport === 'stdio') {
      const spawnFn = this.options.spawn ?? spawn;
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawnFn(config.command, config.args, {
          env: { ...process.env, ...(config.env ?? {}) },
          stdio: ['pipe', 'pipe', 'pipe']
        }) as ChildProcessWithoutNullStreams;
      } catch (error) {
        releaseClaim?.();
        throw new Error(`启动 MCP 服务器失败：${(error as Error).message}`);
      }
      session.child = child;
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', chunk => this.consume(config, session, chunk));
      child.stderr.on('data', chunk => {
        session.stderr = `${session.stderr}${chunk}`.slice(-4000);
      });
      child.on('error', error => {
        session.status = 'error';
        session.lastError = `进程错误：${error.message}`;
        this.rejectAll(session, new Error(session.lastError), true);
      });
      child.on('exit', (code, signal) => {
        session.status = 'error';
        session.lastError = `MCP 服务器退出（code ${code ?? 'null'}, signal ${signal ?? 'null'}）`;
        this.rejectAll(session, new Error(`${session.lastError}；在途调用结果未知，不自动重试`), true);
      });
    }
    this.sessions.set(id, session);

    try {
      const init = await this.request(session, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'thinkfusion', version: '1.0.0' }
      }, 15_000, false);
      const info = init as Record<string, unknown>;
      session.serverInfo = {
        ...(typeof info.serverInfo === 'object' && info.serverInfo
          ? {
              ...(typeof (info.serverInfo as Record<string, unknown>).name === 'string'
                ? { name: (info.serverInfo as Record<string, unknown>).name as string }
                : {}),
              ...(typeof (info.serverInfo as Record<string, unknown>).version === 'string'
                ? { version: (info.serverInfo as Record<string, unknown>).version as string }
                : {})
            }
          : {}),
        ...(typeof info.protocolVersion === 'string' ? { protocolVersion: info.protocolVersion } : {})
      };
      this.notify(session, 'notifications/initialized', {});
      const toolList = await this.request(session, 'tools/list', {}, 15_000, false) as { tools?: unknown[] };
      session.tools = Array.isArray(toolList.tools)
        ? toolList.tools.flatMap(item => {
            if (!item || typeof item !== 'object') return [];
            const tool = item as Record<string, unknown>;
            if (typeof tool.name !== 'string') return [];
            return [{
              serverId: id,
              name: tool.name,
              description: typeof tool.description === 'string' ? tool.description.slice(0, 1000) : '',
              inputSchema: tool.inputSchema && typeof tool.inputSchema === 'object'
                ? tool.inputSchema as Record<string, unknown>
                : { type: 'object' }
            }];
          })
        : [];
      try {
        const resourceList = await this.request(session, 'resources/list', {}, 15_000, false) as { resources?: unknown[] };
        session.resources = Array.isArray(resourceList.resources)
          ? resourceList.resources.flatMap(item => {
              if (!item || typeof item !== 'object') return [];
              const resource = item as Record<string, unknown>;
              if (typeof resource.uri !== 'string') return [];
              return [{
                serverId: id,
                uri: resource.uri,
                name: typeof resource.name === 'string' ? resource.name : resource.uri,
                ...(typeof resource.description === 'string' ? { description: resource.description.slice(0, 500) } : {}),
                ...(typeof resource.mimeType === 'string' ? { mimeType: resource.mimeType } : {})
              }];
            })
          : [];
      } catch {
        // 服务器不提供 resources 是合法能力差异，不把连接标成失败。
        session.resources = [];
      }
      session.status = 'ready';
      session.lastConnectedAt = Date.now();
      session.lastError = undefined;
      return this.view(config);
    } catch (error) {
      session.status = 'error';
      session.lastError = error instanceof Error ? error.message : String(error);
      this.disconnectSession(id);
      throw new Error(`连接 MCP 服务器失败：${session.lastError}`);
    }
  }

  async refresh(id: string): Promise<McpServerView> {
    this.assertOrdinaryOperation(id, '刷新连接');
    this.disconnect(id);
    return this.connect(id);
  }

  disconnect(id: string, lease?: McpMemoryEnhancerConnectionLease): void {
    const session = this.sessions.get(id);
    if (!session) return;
    if (lease) {
      if (session.enhancerLease !== lease) {
        throw new Error(`MCP 连接 ${id} 不属于这个记忆增强器 lease，拒绝断开`);
      }
    } else if (session.enhancerLease) {
      throw new Error(
        `MCP 连接 ${id} 正由记忆增强器 ${session.enhancerLease.enhancerId} 独占；普通断开被拒绝`
      );
    }
    this.disconnectSession(id);
  }

  private disconnectSession(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    session.claimRelease?.();
    session.claimRelease = undefined;
    this.rejectAll(session, new Error('MCP 连接已关闭，在途调用结果未知'), true);
    if (session.child) {
      try {
        session.child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
    } else if (session.url && session.sessionId) {
      // Streamable HTTP 会话结束时尽力通知服务器撤销；失败不影响本地断开。
      void fetch(session.url, {
        method: 'DELETE',
        headers: {
          'mcp-session-id': session.sessionId,
          ...(session.headers ?? {})
        }
      }).catch(() => undefined);
    }
  }

  disconnectAll(): void {
    for (const [id, session] of [...this.sessions]) {
      if (session.enhancerLease) this.options.connectionRegistry?.release(session.enhancerLease);
      this.disconnectSession(id);
    }
  }

  async callTool(
    serverId: string,
    tool: string,
    args: Record<string, unknown>,
    scope: { rootDir?: string; mode?: 'read' | 'write' } = {},
    enhancerLease?: McpMemoryEnhancerConnectionLease
  ): Promise<McpToolCallResult> {
    const started = Date.now();
    const config = this.getServer(serverId);
    if (!config) throw new Error(`MCP 服务器不存在：${serverId}`);
    if (!config.enabled) throw new Error(`MCP 服务器已停用：${config.name}`);
    if (config.enabledTools && !config.enabledTools.includes(tool)) {
      throw new Error(`工具未启用：${serverId}/${tool}；请在 MCP 服务设置里勾选后再调用`);
    }
    if (scope.mode === 'read' && !isReadOnlyMcpTool(tool)) {
      throw new Error(`只读调用不能使用 ${serverId}/${tool}：该工具可能有副作用，请改用 mcp.call 并逐次审批`);
    }
    if (enhancerLease) {
      this.options.connectionRegistry?.assertLease(enhancerLease);
      if (enhancerLease.serverId !== serverId) {
        throw new Error(`记忆增强器 lease 属于 ${enhancerLease.serverId}，不能调用 ${serverId}`);
      }
    } else {
      const existing = this.sessions.get(serverId);
      if (existing?.enhancerLease) {
        throw new Error(
          `MCP 连接 ${serverId} 已由记忆增强器 ${existing.enhancerLease.enhancerId} 独占`
        );
      }
    }
    if (!this.sessions.get(serverId) || this.sessions.get(serverId)?.status !== 'ready') {
      await this.connectInternal(serverId, enhancerLease);
    }
    const session = this.sessions.get(serverId);
    if (!session) throw new Error(`MCP 服务器未连接：${serverId}`);
    if (session.enhancerLease !== enhancerLease) {
      throw new Error(
        enhancerLease
          ? `MCP 连接 ${serverId} 已被其他调用方替换，增强器 lease 失效`
          : `MCP 连接 ${serverId} 已被记忆增强器独占`
      );
    }
    const descriptor = session.tools.find(item => item.name === tool);
    if (!descriptor) {
      throw new Error(`MCP 服务器 ${serverId} 没有工具 ${tool}；请先刷新发现`);
    }
    const effective = this.bindProjectPath(descriptor, args, scope.rootDir);
    try {
      const result = await this.request(session, 'tools/call', { name: tool, arguments: effective }, 120_000, true);
      const isError = Boolean(
        result && typeof result === 'object' && (result as Record<string, unknown>).isError === true
      );
      if (isError) {
        const content = (result as Record<string, unknown>).content;
        const text = Array.isArray(content)
          ? content
              .map(item => (item && typeof item === 'object' && typeof (item as Record<string, unknown>).text === 'string')
                ? String((item as Record<string, unknown>).text)
                : '')
              .filter(Boolean)
              .join('\n')
          : '';
        const output: McpToolCallResult = {
          serverId,
          tool,
          ok: false,
          error: text || `MCP 工具 ${tool} 返回 isError`,
          durationMs: Date.now() - started
        };
        this.audit(serverId, tool, effective, output);
        return output;
      }
      const output: McpToolCallResult = { serverId, tool, ok: true, result, durationMs: Date.now() - started };
      this.audit(serverId, tool, effective, output);
      return output;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const unknown = /超时|退出|关闭|未知/.test(message);
      const output: McpToolCallResult = {
        serverId,
        tool,
        ok: false,
        error: message,
        ...(unknown ? { sideEffectUnknown: true } : {}),
        durationMs: Date.now() - started
      };
      this.audit(serverId, tool, effective, output);
      if (unknown) {
        // 副作用无法确认：断开连接，让下一次调用重新握手，避免续用坏会话。
        this.disconnect(serverId, enhancerLease);
      }
      return output;
    }
  }

  /** 给 Provider 原生工具循环的数据提示；只是工具契约，不写成角色/阶段指令。 */
  toolHints(): string[] {
    const tools: Array<{ serverId: string; tool: McpToolDescriptor }> = [];
    const configs = new Map(this.load().servers.map(config => [config.id, config]));
    for (const [serverId, session] of this.sessions) {
      // 增强器的连接只服务 observe/search/health/forget，不能把工具暴露给主模型。
      if (session.enhancerLease) continue;
      if (session.status !== 'ready') continue;
      const enabledTools = configs.get(serverId)?.enabledTools;
      for (const tool of session.tools) {
        if (enabledTools && !enabledTools.includes(tool.name)) continue;
        tools.push({ serverId, tool });
      }
    }
    if (tools.length === 0) return [];
    const lines = [
      '【可用的对内 MCP 工具】只读分析用 mcp.read，有副作用的工具用 mcp.call（逐次审批）；参数为 { serverId, tool, arguments }，arguments 必须符合对应 inputSchema。'
    ];
    let used = lines[0].length;
    for (const item of tools.slice(0, 40)) {
      const signature = JSON.stringify(item.tool.inputSchema);
      const line = `- ${item.serverId} / ${item.tool.name}: ${item.tool.description.replace(/\s+/g, ' ').slice(0, 200)}\n  inputSchema: ${signature}`;
      if (used + line.length > MAX_TOOL_HINT_CHARS) {
        lines.push(`- …其余 ${tools.length - lines.length + 1} 个工具未列出（提示长度上限）`);
        break;
      }
      lines.push(line);
      used += line.length;
    }
    return lines;
  }

  private bindProjectPath(
    descriptor: McpToolDescriptor,
    args: Record<string, unknown>,
    rootDir: string | undefined
  ): Record<string, unknown> {
    const effective = { ...args };
    const properties = descriptor.inputSchema && typeof descriptor.inputSchema === 'object'
      ? (descriptor.inputSchema.properties as Record<string, unknown> | undefined) ?? {}
      : {};
    const acceptsProjectPath = Object.prototype.hasOwnProperty.call(properties, 'projectPath');
    if (!acceptsProjectPath) {
      if (effective.projectPath !== undefined) {
        throw new Error(`工具 ${descriptor.name} 不接受 projectPath；不要用它切换工程`);
      }
      return effective;
    }
    if (!rootDir) {
      throw new Error(`工具 ${descriptor.name} 需要授权工程，但本轮任务没有工作区`);
    }
    const root = realOrResolved(rootDir);
    const given = effective.projectPath;
    if (given === undefined || given === null || given === '') {
      effective.projectPath = root;
      return effective;
    }
    if (typeof given !== 'string') throw new Error('projectPath 必须是字符串');
    const resolved = realOrResolved(path.resolve(root, given));
    const rel = path.relative(root, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`projectPath 与本轮授权工程不一致：${given}`);
    }
    effective.projectPath = resolved;
    return effective;
  }

  private audit(serverId: string, tool: string, args: Record<string, unknown>, result: McpToolCallResult): void {
    try {
      fs.mkdirSync(this.options.rootDir, { recursive: true, mode: 0o700 });
      fs.appendFileSync(this.auditFile, `${JSON.stringify({
        at: Date.now(),
        serverId,
        tool,
        argsDigest: digest(args),
        ok: result.ok,
        ...(result.error ? { error: result.error } : {}),
        ...(result.sideEffectUnknown ? { sideEffectUnknown: true } : {}),
        durationMs: result.durationMs
      })}\n`, { mode: 0o600 });
    } catch {
      /* 审计失败不改变调用结果 */
    }
  }

  private request(session: Session, method: string, params: Record<string, unknown>, timeoutMs: number, sideEffect: boolean): Promise<unknown> {
    const id = session.nextId++;
    if (!session.child) return this.httpRequest(session, id, method, params, timeoutMs, sideEffect);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pending.delete(id);
        reject(new Error(`MCP 调用超时（${method}，${timeoutMs}ms）；无法确认对方是否已处理`));
      }, timeoutMs);
      session.pending.set(id, { resolve, reject, timer, method, sideEffect });
      session.child!.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  private notify(session: Session, method: string, params: Record<string, unknown>): void {
    if (session.child) {
      session.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
      return;
    }
    void this.httpPost(session, { jsonrpc: '2.0', method, params }).catch(error => {
      session.lastError = `HTTP 通知失败（${method}）：${error instanceof Error ? error.message : String(error)}`;
    });
  }

  private async httpPost(
    session: Session,
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<{ status: number; message: Record<string, unknown> | null }> {
    if (!session.url) throw new Error('Streamable HTTP 会话缺少 url');
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(session.sessionId ? { 'mcp-session-id': session.sessionId } : {}),
      ...(session.headers ?? {})
    };
    const response = await fetch(session.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      ...(signal ? { signal } : {})
    });
    const sessionId = response.headers.get('mcp-session-id');
    if (sessionId) session.sessionId = sessionId;
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`HTTP ${response.status}${text ? `：${text.slice(0, 400)}` : ''}`);
    }
    if (response.status === 202) return { status: 202, message: null };
    const text = await response.text();
    const contentType = response.headers.get('content-type') ?? '';
    return { status: response.status, message: parseRpcMessage(text, contentType) };
  }

  private httpRequest(
    session: Session,
    id: number,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    sideEffect: boolean
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort();
        session.pending.delete(id);
        reject(new Error(`MCP 调用超时（${method}，${timeoutMs}ms）；无法确认对方是否已处理`));
      }, timeoutMs);
      session.pending.set(id, { resolve, reject, timer, method, sideEffect });
      void this.httpPost(session, { jsonrpc: '2.0', id, method, params }, controller.signal)
        .then(({ status, message }) => {
          if (message) this.settleHttp(session, id, message);
          else this.rejectHttp(session, id, `MCP HTTP ${status} 没有返回 JSON-RPC 响应（可能需要 SSE 流）`);
        })
        .catch(error => {
          if (controller.signal.aborted) return;
          this.rejectHttp(session, id, `HTTP 请求失败：${error instanceof Error ? error.message : String(error)}`);
        });
    });
  }

  private settleHttp(session: Session, id: number, message: Record<string, unknown>): void {
    const pending = session.pending.get(id);
    if (!pending) return;
    session.pending.delete(id);
    clearTimeout(pending.timer);
    if (message.error && typeof message.error === 'object') {
      const error = message.error as Record<string, unknown>;
      pending.reject(new Error(typeof error.message === 'string' ? error.message : 'MCP HTTP 调用失败'));
    } else {
      pending.resolve(message.result);
    }
  }

  private rejectHttp(session: Session, id: number, message: string): void {
    const pending = session.pending.get(id);
    if (!pending) return;
    session.pending.delete(id);
    clearTimeout(pending.timer);
    session.lastError = message;
    pending.reject(new Error(message));
  }

  private rejectAll(session: Session, error: Error, sideEffectUnknown: boolean): void {
    for (const pending of session.pending.values()) {
      clearTimeout(pending.timer);
      const suffix = sideEffectUnknown && pending.sideEffect ? '；副作用未知，不要自动重试' : '';
      pending.reject(new Error(`${error.message}${suffix}`));
    }
    session.pending.clear();
  }

  private consume(config: McpServerConfig, session: Session, chunk: string): void {
    const child = session.child;
    if (!child) return;
    session.buffer += chunk;
    let index: number;
    while ((index = session.buffer.indexOf('\n')) >= 0) {
      const line = session.buffer.slice(0, index).trim();
      session.buffer = session.buffer.slice(index + 1);
      if (!line) continue;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        session.lastError = `MCP 服务器 ${config.id} 返回了无法解析的消息`;
        continue;
      }
      // 服务器发来的通知没有 id：不回复。
      if (typeof message.method === 'string' && message.id === undefined) continue;
      // 服务器发来的请求（sampling 等）当前不支持，明确拒绝，不假装成功。
      if (typeof message.method === 'string' && message.id !== undefined) {
        child.stdin.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: `ThinkFusion 不支持服务器发起的 ${String(message.method)} 请求` }
        })}\n`);
        continue;
      }
      if (typeof message.id !== 'number') continue;
      const pending = session.pending.get(message.id);
      if (!pending) continue;
      session.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error && typeof message.error === 'object') {
        const error = message.error as Record<string, unknown>;
        pending.reject(new Error(typeof error.message === 'string' ? error.message : 'MCP 调用失败'));
      } else {
        pending.resolve(message.result);
      }
    }
  }
}
