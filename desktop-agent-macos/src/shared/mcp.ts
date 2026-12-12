/**
 * 双向 MCP 的共享契约。
 *
 * 这里只放跨进程/跨入口的类型：对外 MCP 的调用者权限、对内 MCP 服务器配置与
 * 发现结果。JSON-RPC 与协议细节留在 `main/mcp/protocol`，不污染界面层。
 */

import type { PermissionPreset } from './contracts';

export type RuntimeCallerKind = 'desktop' | 'mcp' | 'internal';

/**
 * 一次调用的身份与权限范围。
 *
 * 对外 MCP 连接必须有 token。范围由应用配置文件决定，客户端不能在请求里
 * 提高权限或扩大工作区；desktop 调用者沿用桌面自身的全量范围。
 */
export interface RuntimeCaller {
  id: string;
  kind: RuntimeCallerKind;
  label?: string;
  /** 允许提交/访问的工作区根目录；desktop 忽略该字段。 */
  allowedWorkspaces: readonly string[];
  /** 对外客户端允许申请的最高权限档；永远不能是 danger-full-access。 */
  maxPermissionPreset: PermissionPreset;
  canSubmit: boolean;
  /** 是否允许暂停、恢复、取消。 */
  canControl: boolean;
  /** 是否允许批准/拒绝工具步骤。与 canControl 分开：能暂停不等于能替用户批准写盘。 */
  canApprove: boolean;
  /** 是否允许导入/启停技能、配置对内 MCP 服务器。只给 desktop。 */
  allowInternalTools: boolean;
}

export interface RuntimeCallerView {
  id: string;
  kind: RuntimeCallerKind;
  label?: string;
  allowedWorkspaces: string[];
  maxPermissionPreset: PermissionPreset;
  canSubmit: boolean;
  canControl: boolean;
  canApprove: boolean;
  allowInternalTools: boolean;
}

export type McpTransport = 'stdio' | 'streamable-http';

export interface McpServerConfig {
  id: string;
  name: string;
  transport: McpTransport;
  /** stdio 必填；streamable-http 时为空。 */
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** streamable-http 端点；stdio 时为空。 */
  url?: string;
  /** streamable-http 请求头（凭据）；只存本机 0600 配置，视图只显示键名。 */
  headers?: Record<string, string>;
  /** 省略 = 使用发现到的全部工具；数组 = 只允许这些工具；空数组 = 一个都不启用。 */
  enabledTools?: string[];
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

/** 对界面/外部客户端的视图：凭据值一律打码，只告诉用户配了哪些键。 */
export interface McpServerView extends Omit<McpServerConfig, 'env' | 'headers'> {
  envKeys: string[];
  headerKeys: string[];
  status: 'disabled' | 'disconnected' | 'connecting' | 'ready' | 'error';
  serverInfo?: {
    name?: string;
    version?: string;
    protocolVersion?: string;
  };
  tools: McpToolDescriptor[];
  resources: McpResourceDescriptor[];
  lastError?: string;
  lastConnectedAt?: number;
}

export interface McpToolDescriptor {
  serverId: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpResourceDescriptor {
  serverId: string;
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpToolCallResult {
  serverId: string;
  tool: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  /** 超时/进程退出导致副作用无法确认时为 true，调用方不得自动重试。 */
  sideEffectUnknown?: boolean;
  durationMs: number;
}

export interface McpClientEntry {
  id: string;
  label?: string;
  /** 只保存 token 的 sha256；比对时用常量时间比较。 */
  tokenHash: string;
  allowedWorkspaces: string[];
  maxPermissionPreset: PermissionPreset;
  canSubmit: boolean;
  canControl: boolean;
  canApprove: boolean;
}
