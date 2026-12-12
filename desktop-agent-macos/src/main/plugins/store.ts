/**
 * 声明式插件的安装、启停、升级、回退与卸载。
 *
 * 插件清单只声明「包含哪些技能、引用哪些 MCP 连接、需要哪些权限」；连接凭据
 * 与实际 command/port 仍由用户在 MCP 客户端设置里管理。安装只检查文件与清单，
 * 不执行插件脚本；技能运行仍按任务授权。
 */

import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from '../atomic-write';
import type { SkillStore } from '../skills/store';
import type {
  PluginConnectionView,
  PluginInstallResult,
  PluginManifest,
  PluginPermissionDelta,
  PluginPermissions,
  PluginRecord,
  PluginSourceKind,
  PluginVersionRecord,
  PluginView
} from '../../shared/plugins';
import {
  parseMemoryEnhancerDeclaration,
  type MemoryEnhancerPluginDeclaration
} from '../../shared/memory-enhancer';

const INDEX_FILE = 'index.json';
const MAX_VERSIONS = 5;
const MAX_FILES = 1000;
const MAX_BYTES = 16 * 1024 * 1024;

interface PluginIndex {
  version: 1;
  plugins: PluginRecord[];
  /** `${pluginId}:${featureId}` -> enabled。 */
  preferences?: Record<string, boolean>;
}

function sha256(value: Buffer | string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function normalizeRelative(raw: string): string | null {
  const cleaned = raw.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!cleaned || cleaned.startsWith('/') || /^[A-Za-z]:\//.test(cleaned)) return null;
  const parts = cleaned.split('/');
  if (parts.some(part => part === '..' || part === '' || part === '.')) return null;
  return parts.join('/');
}

function safeVersion(value: string): string {
  const clean = value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean || '0.0.0';
}

function numericVersion(value: string): number[] {
  const matched = /^(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
  if (!matched) return [];
  return matched.slice(1, 4).map(Number);
}

function compareVersions(a: string, b: string): number {
  const left = numericVersion(a);
  const right = numericVersion(b);
  if (left.length === 0 || right.length === 0) return a.localeCompare(b);
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

function satisfiesRange(version: string, range: string): boolean {
  const conditions = range.trim().split(/\s+/).filter(Boolean);
  if (conditions.length === 0) return true;
  for (const condition of conditions) {
    if (condition.startsWith('^')) {
      const base = condition.slice(1);
      const major = numericVersion(base)[0];
      if (compareVersions(version, base) < 0) return false;
      if (Number.isFinite(major) && compareVersions(version, `${major + 1}.0.0`) >= 0) return false;
      continue;
    }
    if (condition.startsWith('~')) {
      const base = condition.slice(1);
      const parts = numericVersion(base);
      if (compareVersions(version, base) < 0) return false;
      if (parts.length >= 2 && compareVersions(version, `${parts[0]}.${parts[1] + 1}.0`) >= 0) return false;
      continue;
    }
    const op = /^(>=|<=|>|<|=)/.exec(condition)?.[1] ?? '=';
    const target = condition.slice(op.length);
    const cmp = compareVersions(version, target);
    if (op === '>=' && cmp < 0) return false;
    if (op === '<=' && cmp > 0) return false;
    if (op === '>' && cmp <= 0) return false;
    if (op === '<' && cmp >= 0) return false;
    if (op === '=' && cmp !== 0) return false;
  }
  return true;
}

function realOrResolved(value: string): string {
  const resolved = path.resolve(value);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function walkFiles(root: string): Array<{ abs: string; rel: string }> {
  const out: Array<{ abs: string; rel: string }> = [];
  let total = 0;
  const visit = (dir: string) => {
    for (const name of fs.readdirSync(dir)) {
      if (name === '.git' || name === 'node_modules') continue;
      const abs = path.join(dir, name);
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) throw new Error(`插件目录里不允许符号链接：${path.relative(root, abs)}`);
      if (stat.isDirectory()) visit(abs);
      else if (stat.isFile()) {
        total += stat.size;
        if (out.length >= MAX_FILES) throw new Error(`插件文件数超过上限（${MAX_FILES}）`);
        if (total > MAX_BYTES) throw new Error(`插件总体积超过上限（${MAX_BYTES} 字节）`);
        out.push({ abs, rel: path.relative(root, abs).split(path.sep).join('/') });
      } else throw new Error(`插件目录里只允许普通文件：${path.relative(root, abs)}`);
    }
  };
  visit(root);
  return out;
}

function extractArchive(archive: string): { root: string; cleanup: () => void } {
  const lower = archive.toLowerCase();
  if (!lower.endsWith('.tar.gz') && !lower.endsWith('.tgz')) {
    throw new Error('插件包当前支持目录或 .tar.gz / .tgz');
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-plugin-pack-'));
  const cleanup = () => fs.rmSync(temp, { recursive: true, force: true });
  try {
    const listed = spawnSync('tar', ['-tzf', archive], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (listed.error || listed.status !== 0) throw new Error(`插件包不是有效的 tar.gz：${String(listed.stderr ?? listed.error)}`);
    const entries = String(listed.stdout ?? '').split('\n').map(line => line.trim()).filter(Boolean);
    for (const entry of entries) {
      if (entry.startsWith('/') || /^[A-Za-z]:\//.test(entry) || entry.split('/').some(part => part === '..')) {
        throw new Error(`插件包内不允许绝对路径或 ..：${entry}`);
      }
    }
    const extracted = spawnSync('tar', ['-xzf', archive, '-C', temp], { encoding: 'utf8' });
    if (extracted.error || extracted.status !== 0) throw new Error(`解压插件包失败：${String(extracted.stderr ?? extracted.error)}`);
    const direct = path.join(temp, 'thinkfusion-plugin.json');
    if (fs.existsSync(direct)) return { root: temp, cleanup };
    const entries2 = fs.readdirSync(temp).filter(name => !name.startsWith('.'));
    if (entries2.length === 1) {
      const nested = path.join(temp, entries2[0]);
      if (fs.statSync(nested).isDirectory() && fs.existsSync(path.join(nested, 'thinkfusion-plugin.json'))) {
        return { root: nested, cleanup };
      }
    }
    throw new Error('插件包里没有找到根目录 thinkfusion-plugin.json');
  } catch (error) {
    cleanup();
    throw error;
  }
}

function validateManifest(raw: unknown, appVersion: string): PluginManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('thinkfusion-plugin.json 必须是对象');
  const value = raw as Record<string, unknown>;
  if (value.schemaVersion !== 1) throw new Error('插件清单 schemaVersion 必须是 1');
  const id = typeof value.id === 'string' ? value.id.trim() : '';
  if (!/^[a-z0-9][a-z0-9._-]{1,60}$/.test(id)) throw new Error('插件 id 只能使用小写字母、数字、点、下划线与短横线（2–61 字符）');
  const name = typeof value.name === 'string' && value.name.trim() ? value.name.trim().slice(0, 120) : id;
  const version = typeof value.version === 'string' ? value.version.trim() : '';
  if (!numericVersion(version).length) throw new Error('插件 version 必须是 x.y.z');
  const description = typeof value.description === 'string' ? value.description.trim().slice(0, 500) : '';
  const compatibility = value.compatibility && typeof value.compatibility === 'object' && !Array.isArray(value.compatibility)
    ? value.compatibility as Record<string, unknown>
    : {};
  const range = typeof compatibility.thinkfusion === 'string' ? compatibility.thinkfusion.trim() : '';
  if (range && !satisfiesRange(appVersion, range)) {
    throw new Error(`插件要求 ThinkFusion ${range}，当前 ${appVersion}`);
  }
  const rawSkills = Array.isArray(value.skills) ? value.skills : [];
  const skills = rawSkills.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('skills 必须是 { path } 数组');
    const rel = normalizeRelative(String((item as Record<string, unknown>).path ?? ''));
    if (!rel) throw new Error('技能路径必须是插件目录内的相对路径');
    return { path: rel };
  });
  const rawConnections = Array.isArray(value.connections) ? value.connections : [];
  const seenConnections = new Set<string>();
  const connections = rawConnections.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('connections 必须是对象数组');
    const entry = item as Record<string, unknown>;
    const connectionId = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!/^[a-z0-9][a-z0-9._-]{1,40}$/.test(connectionId)) throw new Error(`连接 id 不合法：${connectionId}`);
    if (seenConnections.has(connectionId)) throw new Error(`连接 id 重复：${connectionId}`);
    seenConnections.add(connectionId);
    return {
      id: connectionId,
      name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim().slice(0, 120) : connectionId,
      required: entry.required !== false
    };
  });
  const rawPermissions = value.permissions && typeof value.permissions === 'object' && !Array.isArray(value.permissions)
    ? value.permissions as Record<string, unknown>
    : {};
  const mcpTools = Array.isArray(rawPermissions.mcpTools)
    ? [...new Set(rawPermissions.mcpTools.map(item => {
        if (typeof item !== 'string' || !item || item.length > 200) throw new Error('permissions.mcpTools 必须是非空字符串数组');
        return item;
      }))]
    : [];
  const filesystem = rawPermissions.filesystem === 'workspace-write' || rawPermissions.filesystem === 'danger-full-access'
    ? rawPermissions.filesystem
    : 'read-only';
  const rawFeatures = Array.isArray(value.features) ? value.features : [];
  const seenFeatures = new Set<string>();
  const features = rawFeatures.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('features 必须是对象数组');
    const entry = item as Record<string, unknown>;
    const featureId = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!/^[a-z0-9][a-z0-9._-]{1,40}$/.test(featureId)) throw new Error(`feature id 不合法：${featureId}`);
    if (seenFeatures.has(featureId)) throw new Error(`feature id 重复：${featureId}`);
    seenFeatures.add(featureId);
    return {
      id: featureId,
      label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim().slice(0, 120) : featureId,
      ...(typeof entry.description === 'string' && entry.description.trim()
        ? { description: entry.description.trim().slice(0, 300) }
        : {})
    };
  });
  const memoryEnhancer = value.memoryEnhancer === undefined
    ? undefined
    : parseMemoryEnhancerDeclaration(value.memoryEnhancer, connections, mcpTools);
  return {
    schemaVersion: 1,
    id,
    name,
    version,
    ...(description ? { description } : {}),
    ...(range ? { compatibility: { thinkfusion: range } } : {}),
    skills,
    connections,
    features,
    ...(memoryEnhancer ? { memoryEnhancer } : {}),
    permissions: { mcpTools, filesystem }
  };
}

function permissionRank(value: PluginPermissions['filesystem']): number {
  return value === 'danger-full-access' ? 2 : value === 'workspace-write' ? 1 : 0;
}

function permissionDelta(previous: PluginPermissions | undefined, next: PluginPermissions): PluginPermissionDelta {
  if (!previous) {
    return {
      addedTools: [...next.mcpTools],
      removedTools: [],
      filesystemChanged: next.filesystem !== 'read-only',
      ...(next.filesystem !== 'read-only' ? { previousFilesystem: 'read-only' } : {})
    };
  }
  const prev = new Set(previous.mcpTools);
  const nextSet = new Set(next.mcpTools);
  return {
    addedTools: next.mcpTools.filter(item => !prev.has(item)),
    removedTools: previous.mcpTools.filter(item => !nextSet.has(item)),
    filesystemChanged: previous.filesystem !== next.filesystem,
    previousFilesystem: previous.filesystem
  };
}

function retentionRank(policy: MemoryEnhancerPluginDeclaration['dataPolicy']): number {
  return policy.retention === 'session' ? 0 : policy.retention + 1;
}

/**
 * 只报告会让外部增强器获得更多数据或更长保留期的变化。移除能力、降低上限、
 * 缩短保留期或收紧删除策略都不要求重新授权。
 */
function memoryEnhancerExpansion(
  previous: MemoryEnhancerPluginDeclaration | undefined,
  next: MemoryEnhancerPluginDeclaration | undefined
): string[] {
  if (!next) return [];
  if (!previous) {
    return [
      '新增外部记忆增强器',
      ...(next.allowsGlobal ? ['允许 GLOBAL 外发'] : [])
    ];
  }

  const reasons: string[] = [];
  if (previous.id !== next.id) {
    reasons.push(`增强器 ${previous.id} → ${next.id}`);
  }
  if (previous.connectionId !== next.connectionId) {
    reasons.push(`MCP 连接 ${previous.connectionId} → ${next.connectionId}`);
  }
  const previousCapabilities = new Set(previous.capabilities);
  const addedCapabilities = next.capabilities.filter(item => !previousCapabilities.has(item));
  if (addedCapabilities.length > 0) {
    reasons.push(`增强器能力 ${addedCapabilities.join('、')}`);
  }
  for (const tool of ['health', 'observe', 'search', 'delete'] as const) {
    const before = previous.tools[tool];
    const after = next.tools[tool];
    if (after && after !== before) {
      reasons.push(`增强器工具 ${tool}: ${before ?? '未绑定'} → ${after}`);
    }
  }
  if (!previous.allowsGlobal && next.allowsGlobal) {
    reasons.push('允许 GLOBAL 外发');
  }
  if (next.timeoutMs > previous.timeoutMs) {
    reasons.push(`调用超时 ${String(previous.timeoutMs)}ms → ${String(next.timeoutMs)}ms`);
  }
  if (next.maxResults > previous.maxResults) {
    reasons.push(`最大返回数 ${String(previous.maxResults)} → ${String(next.maxResults)}`);
  }
  if (next.maxEventChars > previous.maxEventChars) {
    reasons.push(`外发长度上限 ${String(previous.maxEventChars)} → ${String(next.maxEventChars)}`);
  }
  if (retentionRank(next.dataPolicy) > retentionRank(previous.dataPolicy)) {
    const label = (policy: MemoryEnhancerPluginDeclaration['dataPolicy']) =>
      policy.retention === 'session' ? 'session' : `${String(policy.retention)} 天`;
    reasons.push(`外部保留 ${label(previous.dataPolicy)} → ${label(next.dataPolicy)}`);
  }
  if (previous.dataPolicy.deleteOnDisable && !next.dataPolicy.deleteOnDisable) {
    reasons.push('关闭时不再自动删除外部副本');
  }
  if (previous.dataPolicy.externalDeletion === 'tool' && next.dataPolicy.externalDeletion === 'manual') {
    reasons.push('外部删除从工具改为人工');
  }
  return reasons;
}


export interface PluginStoreOptions {
  rootDir: string;
  appVersion: string;
  skills: SkillStore;
  /** 连接 id 是否已在 MCP 客户端配置里存在。 */
  connectionExists: (id: string) => boolean;
}

export class PluginStore {
  private readonly indexFile: string;

  constructor(private readonly options: PluginStoreOptions) {
    this.indexFile = path.join(options.rootDir, INDEX_FILE);
  }

  private load(): PluginIndex {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexFile, 'utf8')) as Partial<PluginIndex>;
      return {
        version: 1,
        plugins: Array.isArray(parsed.plugins) ? parsed.plugins.filter(item => item && typeof item.id === 'string' && item.current) : [],
        preferences: parsed.preferences && typeof parsed.preferences === 'object' ? parsed.preferences : {}
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, plugins: [], preferences: {} };
      try {
        fs.renameSync(this.indexFile, `${this.indexFile}.corrupt-${Date.now()}`);
      } catch {
        /* best effort */
      }
      return { version: 1, plugins: [], preferences: {} };
    }
  }

  private save(index: PluginIndex): void {
    fs.mkdirSync(this.options.rootDir, { recursive: true, mode: 0o700 });
    writeFileAtomic(this.indexFile, JSON.stringify(index, null, 2), 0o600);
  }

  list(includeUninstalled = false): PluginRecord[] {
    return this.load().plugins
      .filter(item => (includeUninstalled ? true : !item.uninstalled))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): PluginRecord | null {
    return this.load().plugins.find(item => item.id === id) ?? null;
  }

  view(record: PluginRecord): PluginView {
    const connections: PluginConnectionView[] = (record.current.manifest.connections ?? []).map(item => ({
      ...item,
      configured: this.options.connectionExists(item.id)
    }));
    const missingConnections = connections.filter(item => item.required && !item.configured).map(item => item.id);
    const skills = record.current.skillIds.map(id => {
      const skill = this.options.skills.get(id);
      return {
        id,
        name: skill?.name ?? '（技能副本缺失）',
        version: record.current.skillVersions[id] ?? skill?.current.version ?? '',
        enabled: Boolean(skill?.enabled && !skill.uninstalled)
      };
    });
    const preferences = (record.current.manifest.features ?? []).map(feature => ({
      ...feature,
      enabled: this.preferenceEnabled(record.id, feature.id)
    }));
    return {
      id: record.id,
      name: record.name,
      description: record.description,
      enabled: record.enabled,
      sourceKind: record.sourceKind,
      sourcePath: record.sourcePath,
      installedAt: record.installedAt,
      updatedAt: record.updatedAt,
      current: record.current,
      versions: record.versions.map(item => ({ version: item.version, installedAt: item.installedAt })),
      connections,
      missingConnections,
      skills,
      preferences,
      ...(record.needsPermissionReview ? { needsPermissionReview: true } : {}),
      ...(record.reviewReason ? { reviewReason: record.reviewReason } : {}),
      ...(record.uninstalled ? { uninstalled: true } : {}),
      ...(record.uninstalledAt ? { uninstalledAt: record.uninstalledAt } : {})
    };
  }

  /** 偏好开关不改变任务授权，只影响 Java 语义分析的工具选择。 */
  preferenceEnabled(pluginId: string, featureId: string): boolean {
    return Boolean(this.load().preferences?.[`${pluginId}:${featureId}`]);
  }

  setPreference(pluginId: string, featureId: string, enabled: boolean): PluginRecord {
    const index = this.load();
    const record = index.plugins.find(item => item.id === pluginId);
    if (!record) throw new Error(`插件不存在：${pluginId}`);
    if (!(record.current.manifest.features ?? []).some(item => item.id === featureId)) {
      throw new Error(`插件没有声明这个功能开关：${featureId}`);
    }
    index.preferences = {
      ...(index.preferences ?? {}),
      [`${pluginId}:${featureId}`]: enabled
    };
    record.updatedAt = Date.now();
    this.save(index);
    return record;
  }

  install(sourcePath: string): PluginInstallResult {
    const absolute = path.resolve(sourcePath);
    let sourceReal: string;
    try {
      if (fs.lstatSync(absolute).isSymbolicLink()) throw new Error('插件来源不能是符号链接');
      sourceReal = fs.realpathSync(absolute);
    } catch (error) {
      if (error instanceof Error && error.message === '插件来源不能是符号链接') throw error;
      throw new Error(`插件来源不存在：${sourcePath}`);
    }
    const stat = fs.lstatSync(sourceReal);
    let root: string;
    let sourceKind: PluginSourceKind;
    let cleanup: (() => void) | undefined;
    let packagePath: string | undefined;
    if (stat.isDirectory()) {
      root = sourceReal;
      sourceKind = 'directory';
    } else {
      const extracted = extractArchive(sourceReal);
      root = extracted.root;
      cleanup = extracted.cleanup;
      sourceKind = 'package';
      packagePath = sourceReal;
    }
    try {
      const manifestFile = path.join(root, 'thinkfusion-plugin.json');
      if (!fs.existsSync(manifestFile)) throw new Error('插件目录根部缺少 thinkfusion-plugin.json');
      const manifest = validateManifest(JSON.parse(fs.readFileSync(manifestFile, 'utf8')), this.options.appVersion);
      const files = walkFiles(root);
      for (const skill of manifest.skills) {
        const dir = path.join(root, ...skill.path.split('/'));
        if (!isInside(root, dir) || !fs.existsSync(path.join(dir, 'SKILL.md'))) {
          throw new Error(`插件技能路径无效或缺少 SKILL.md：${skill.path}`);
        }
      }
      const fingerprint = sha256(files
        .sort((a, b) => a.rel.localeCompare(b.rel))
        .map(file => `${file.rel}\0${sha256(fs.readFileSync(file.abs))}`)
        .join('\n'));
      const managedDir = path.join(this.options.rootDir, manifest.id, `${safeVersion(manifest.version)}-${fingerprint.slice(0, 8)}`);
      fs.rmSync(managedDir, { recursive: true, force: true });
      fs.mkdirSync(managedDir, { recursive: true, mode: 0o700 });
      for (const file of files) {
        const target = path.join(managedDir, ...file.rel.split('/'));
        if (!isInside(managedDir, target)) throw new Error('复制目标越出插件受管理目录');
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        fs.copyFileSync(file.abs, target);
      }

      const skillIds: string[] = [];
      const skillVersions: Record<string, string> = {};
      for (const skill of manifest.skills) {
        const skillDir = path.join(managedDir, ...skill.path.split('/'));
        const imported = this.options.skills.import(skillDir, {
          scope: 'user',
          sourceKind: 'plugin',
          pluginId: manifest.id,
          pluginVersion: manifest.version,
          identityKey: `${manifest.id}:${skill.path}`
        });
        const skillId = imported.record.id;
        skillIds.push(skillId);
        skillVersions[skillId] = imported.record.current.version;
      }

      const now = Date.now();
      const versionRecord: PluginVersionRecord = {
        version: manifest.version,
        dir: managedDir,
        fingerprint,
        installedAt: now,
        manifest,
        skillIds,
        skillVersions,
        compatibilityOk: true
      };
      const index = this.load();
      const existing = index.plugins.find(item => item.id === manifest.id);
      const previousPermissions = existing?.current.manifest.permissions;
      const memoryExpansion = memoryEnhancerExpansion(
        existing?.current.manifest.memoryEnhancer,
        manifest.memoryEnhancer
      );
      const baseDelta = permissionDelta(previousPermissions, manifest.permissions);
      const delta: PluginPermissionDelta = {
        ...baseDelta,
        ...(memoryExpansion.length > 0 ? { memoryEnhancerExpansion: memoryExpansion } : {})
      };
      const needsReview = Boolean(existing && (
        delta.addedTools.length > 0 ||
        permissionRank(manifest.permissions.filesystem) > permissionRank(existing?.current.manifest.permissions.filesystem ?? 'read-only') ||
        memoryExpansion.length > 0
      ));
      const versions = existing
        ? [versionRecord, ...existing.versions.filter(item => item.fingerprint !== fingerprint)].slice(0, MAX_VERSIONS)
        : [versionRecord];
      const record: PluginRecord = {
        id: manifest.id,
        name: manifest.name,
        description: manifest.description ?? '',
        enabled: needsReview ? false : existing && !existing.uninstalled ? existing.enabled : true,
        sourceKind,
        sourcePath: packagePath ?? absolute,
        installedAt: existing?.installedAt ?? now,
        updatedAt: now,
        current: versionRecord,
        versions,
        ...(needsReview
          ? {
              needsPermissionReview: true,
              reviewReason: `升级新增权限或扩大权限：${
                [
                  ...delta.addedTools,
                  ...memoryExpansion,
                  ...(permissionRank(manifest.permissions.filesystem) > permissionRank(previousPermissions?.filesystem ?? 'read-only')
                    ? ['文件系统权限']
                    : [])
                ].join('、') || '文件系统权限'
              }；确认后才能启用`
            }
          : {}),
      };
      // 插件停用或因新增权限待确认时，贡献的技能也不能被新任务选中。
      for (const skillId of record.current.skillIds) {
        if (record.enabled) this.options.skills.enable(skillId);
        else this.options.skills.disable(skillId);
      }
      index.plugins = [record, ...index.plugins.filter(item => item.id !== record.id)];
      this.save(index);
      return {
        record,
        version: versionRecord,
        upgraded: Boolean(existing),
        permissionDelta: delta,
        needsPermissionReview: needsReview
      };
    } finally {
      cleanup?.();
    }
  }

  setEnabled(id: string, enabled: boolean, options: { acceptPermissions?: boolean } = {}): PluginRecord {
    const index = this.load();
    const record = index.plugins.find(item => item.id === id);
    if (!record) throw new Error(`插件不存在：${id}`);
    if (record.uninstalled) throw new Error(`插件已卸载：${record.name}`);
    if (enabled && record.needsPermissionReview && !options.acceptPermissions) {
      throw new Error(record.reviewReason ?? '插件升级新增权限，必须确认后才能启用');
    }
    for (const skillId of record.current.skillIds) {
      const skill = this.options.skills.get(skillId);
      if (!skill) continue;
      if (enabled) {
        if (!fs.existsSync(path.join(skill.current.dir, 'SKILL.md'))) {
          throw new Error(`插件技能副本缺失：${skill.name} ${skill.current.version}`);
        }
        this.options.skills.enable(skillId);
      } else {
        this.options.skills.disable(skillId);
      }
    }
    record.enabled = enabled;
    if (enabled) {
      delete record.needsPermissionReview;
      delete record.reviewReason;
    }
    record.updatedAt = Date.now();
    this.save(index);
    return record;
  }

  upgrade(id: string, sourcePath: string): PluginInstallResult {
    const existing = this.get(id);
    if (!existing) throw new Error(`插件不存在：${id}`);
    const result = this.install(sourcePath);
    if (result.record.id !== id) throw new Error(`升级包 id 与现有插件不一致：${result.record.id} / ${id}`);
    return result;
  }

  /** 回退到上一个版本：重新导入上一版技能并让当前指针指回去。 */
  rollback(id: string): PluginRecord {
    const index = this.load();
    const record = index.plugins.find(item => item.id === id);
    if (!record) throw new Error(`插件不存在：${id}`);
    if (record.uninstalled) throw new Error(`插件已卸载：${record.name}`);
    const previous = record.versions.find(item => item.version !== record.current.version);
    if (!previous) throw new Error('没有可回退的上一版本');
    const skillIds: string[] = [];
    const skillVersions: Record<string, string> = {};
    for (const declaration of previous.manifest.skills) {
      const skillDir = path.join(previous.dir, ...declaration.path.split('/'));
      if (!fs.existsSync(path.join(skillDir, 'SKILL.md'))) {
        throw new Error(`上一版本技能副本缺失：${declaration.path}`);
      }
      const imported = this.options.skills.import(skillDir, {
        scope: 'user',
        sourceKind: 'plugin',
        pluginId: record.id,
        pluginVersion: previous.version,
        identityKey: `${record.id}:${declaration.path}`
      });
      this.options.skills.enable(imported.record.id);
      skillIds.push(imported.record.id);
      skillVersions[imported.record.id] = imported.record.current.version;
    }
    record.current = { ...previous, skillIds, skillVersions };
    record.enabled = true;
    delete record.needsPermissionReview;
    delete record.reviewReason;
    record.updatedAt = Date.now();
    this.save(index);
    return record;
  }

  uninstall(id: string): PluginRecord {
    const index = this.load();
    const record = index.plugins.find(item => item.id === id);
    if (!record) throw new Error(`插件不存在：${id}`);
    // 只停用技能、保留副本：历史任务恢复时仍能核对并使用当时冻结的版本。
    for (const skillId of record.current.skillIds) {
      try { this.options.skills.disable(skillId); } catch { /* 已缺失就在视图里如实显示 */ }
    }
    record.enabled = false;
    record.uninstalled = true;
    record.uninstalledAt = Date.now();
    record.updatedAt = Date.now();
    this.save(index);
    return record;
  }
}
