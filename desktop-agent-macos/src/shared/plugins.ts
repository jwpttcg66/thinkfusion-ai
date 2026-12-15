/**
 * 声明式插件契约。
 *
 * 插件是分发单位：清单声明版本、兼容范围、包含的技能、需要的 MCP 连接和权限。
 * 清单不携带凭据；连接的实际 command/port 仍由用户在「MCP 客户端」里配置，
 * 插件只按 connection id 引用。
 */

import type { MemoryEnhancerPluginDeclaration } from './memory-enhancer';

export type PluginSourceKind = 'directory' | 'package';

export interface PluginPermissions {
  /** 允许任务通过 mcp.read/call 使用的工具名；空数组表示不声明工具权限。 */
  mcpTools: string[];
  /** 插件声明的文件系统能力上限，仅用于安装时核对，不代替任务授权。 */
  filesystem: 'read-only' | 'workspace-write' | 'danger-full-access';
}

export interface PluginConnectionDeclaration {
  /** 引用 userData/mcp/servers.json 里的 serverId。 */
  id: string;
  name: string;
  required: boolean;
}

export interface PluginSkillDeclaration {
  /** 相对插件根目录的技能目录，必须包含 SKILL.md。 */
  path: string;
}

/** 插件声明可由用户开关的行为偏好；开关只影响工具选择，不放宽任务授权。 */
export interface PluginFeatureDeclaration {
  id: string;
  label: string;
  description?: string;
}

export interface PluginManifest {
  schemaVersion: 1;
  id: string;
  name: string;
  version: string;
  description?: string;
  /** 例如 `>=0.3.0 <0.4.0`；省略表示不限制。 */
  compatibility?: { thinkfusion?: string };
  skills: PluginSkillDeclaration[];
  connections?: PluginConnectionDeclaration[];
  features?: PluginFeatureDeclaration[];
  /** 可选外部记忆增强器；只声明只读工具，不获得 active Memory 写入权。 */
  memoryEnhancer?: MemoryEnhancerPluginDeclaration;
  permissions: PluginPermissions;
}

export interface PluginVersionRecord {
  version: string;
  dir: string;
  fingerprint: string;
  installedAt: number;
  manifest: PluginManifest;
  /** 插件技能在 SkillStore 里的 id，按声明路径顺序。 */
  skillIds: string[];
  /** 实际导入的技能版本（id -> version）。 */
  skillVersions: Record<string, string>;
  compatibilityOk: boolean;
}

export interface PluginRecord {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  sourceKind: PluginSourceKind;
  sourcePath: string;
  installedAt: number;
  updatedAt: number;
  current: PluginVersionRecord;
  versions: PluginVersionRecord[];
  /** 升级新增了工具/文件权限，必须重新确认后才能启用。 */
  needsPermissionReview?: boolean;
  reviewReason?: string;
  uninstalled?: boolean;
  uninstalledAt?: number;
}

export interface PluginPermissionDelta {
  addedTools: string[];
  removedTools: string[];
  filesystemChanged: boolean;
  previousFilesystem?: string;
  /** 新版本扩大 memoryEnhancer 声明的数据面或外部保留权限。 */
  memoryEnhancerExpansion?: string[];
}

export interface PluginInstallResult {
  record: PluginRecord;
  version: PluginVersionRecord;
  upgraded: boolean;
  permissionDelta: PluginPermissionDelta;
  needsPermissionReview: boolean;
}

export interface PluginConnectionView extends PluginConnectionDeclaration {
  configured: boolean;
}

export interface PluginPreferenceView extends PluginFeatureDeclaration {
  enabled: boolean;
}

export interface PluginView extends Omit<PluginRecord, 'current' | 'versions'> {
  current: PluginVersionRecord;
  versions: Array<{ version: string; installedAt: number }>;
  connections: PluginConnectionView[];
  missingConnections: string[];
  skills: Array<{ id: string; name: string; version: string; enabled: boolean }>;
  preferences: PluginPreferenceView[];
}

/**
 * 把一次真实 MCP 调用归属到启用插件。
 *
 * 只按插件清单里声明的 connection id 匹配；停用、卸载或没声明这条连接的插件
 * 都不算参与。找不到就返回 null，让调用方保留普通 MCP 调用事实，不猜归属。
 */
export function pluginForMcpConnection(
  plugins: readonly PluginRecord[],
  serverId: string,
  tool?: string
): PluginRecord | null {
  if (!serverId) return null;
  const connected = plugins.filter(plugin =>
    plugin.enabled &&
    !plugin.uninstalled &&
    (plugin.current.manifest.connections ?? []).some(connection => connection.id === serverId)
  );
  if (!tool) return connected.length === 1 ? connected[0] : null;
  const matched = connected.filter(plugin =>
    (plugin.current.manifest.permissions.mcpTools ?? []).includes(tool)
  );
  return matched.length === 1 ? matched[0] : null;
}
