/**
 * 外部技能（SKILL.md / 技能目录）的导入、受管理副本与版本记录。
 *
 * 三条不可让步的边界：
 * - 导入只处理文件，不执行技能里的脚本；
 * - 技能目录里的符号链接、绝对路径、`..` 一律拒绝，受管理副本只写在自己的目录里；
 * - 同名技能按来源区分 id，升级保留旧版本，任务创建时冻结版本。
 */

import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from '../atomic-write';
import type {
  SkillFileEntry,
  SkillImportResult,
  SkillListFilter,
  SkillRecord,
  SkillReferenceIssue,
  SkillSourceKind,
  SkillVersionRecord,
  TaskSkillBinding
} from '../../shared/skills';
import { parseFrontmatter } from '../expertise/frontmatter';
import { projectIdFor } from '../../shared/project-id';
import type { SkillImportOptions, SkillPreview, SkillScope } from '../../shared/skills';

const MAX_FILES = 500;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_SKILL_BODY_CHARS = 20_000;
const MAX_VERSIONS = 5;
const INDEX_FILE = 'index.json';

interface SkillIndex {
  version: 1;
  skills: SkillRecord[];
}

function sha256(buffer: Buffer | string): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function slug(value: string): string {
  const clean = value
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return clean || 'skill';
}

function safeVersion(value: string): string {
  const clean = value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean || '0.0.1';
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 只接受相对、可规范化且不越界的 POSIX 路径。 */
function normalizeRelative(raw: string): string | null {
  const cleaned = raw.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!cleaned || cleaned.startsWith('/') || /^[A-Za-z]:\//.test(cleaned)) return null;
  const parts = cleaned.split('/');
  if (parts.some(part => part === '..' || part === '' || part === '.')) return null;
  return parts.join('/');
}

function markdownTargets(body: string): string[] {
  const targets: string[] = [];
  const pattern = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body))) {
    const value = match[1].replace(/^<|>$/g, '');
    if (!value || value.startsWith('#')) continue;
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value)) continue;
    targets.push(value);
  }
  return [...new Set(targets)];
}

function referencedRelative(raw: string): string | null {
  let value = raw.split('#')[0]?.split('?')[0] ?? '';
  try {
    value = decodeURIComponent(value);
  } catch {
    return null;
  }
  return normalizeRelative(value);
}

function walkFiles(root: string): Array<{ abs: string; rel: string }> {
  const out: Array<{ abs: string; rel: string }> = [];
  const visit = (dir: string) => {
    for (const name of fs.readdirSync(dir)) {
      if (name === '.git' || name === 'node_modules') continue;
      const abs = path.join(dir, name);
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) throw new Error(`技能目录里不允许符号链接：${path.relative(root, abs)}`);
      if (stat.isDirectory()) visit(abs);
      else if (stat.isFile()) out.push({ abs, rel: path.relative(root, abs).split(path.sep).join('/') });
      else throw new Error(`技能目录里只允许普通文件：${path.relative(root, abs)}`);
      if (out.length > MAX_FILES) throw new Error(`技能文件数超过上限（${MAX_FILES}）`);
    }
  };
  visit(root);
  return out;
}

function fingerprintOf(files: readonly SkillFileEntry[]): string {
  const lines = [...files]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map(file => `${file.path}\0${file.sha256}`)
    .join('\n');
  return sha256(lines);
}

function samePath(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  return path.resolve(a) === path.resolve(b);
}

function realpathLoose(value: string): string {
  let current = path.resolve(value);
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...tail.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(value);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function workspaceInside(root: string, candidate: string): boolean {
  const realRoot = realpathLoose(root);
  const realCandidate = realpathLoose(candidate);
  const rel = path.relative(realRoot, realCandidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function run(command: string, args: string[], cwd?: string): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024
  });
  if (result.error) throw new Error(`执行 ${command} 失败：${result.error.message}`);
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? ''
  };
}

function assertSafeArchiveEntries(entries: readonly string[]): void {
  for (const entry of entries) {
    const normalized = entry.replaceAll('\\', '/');
    if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) {
      throw new Error(`技能包内不允许绝对路径：${entry}`);
    }
    if (normalized.split('/').some(part => part === '..')) {
      throw new Error(`技能包内不允许 .. 路径：${entry}`);
    }
  }
}

interface PreparedSource {
  root: string;
  skillFile: string;
  sourceKind: SkillSourceKind;
  sourcePath: string;
  sourceRealPath: string;
  sourceRef?: string;
  sourceCommit?: string;
  packageFile?: string;
  cleanup?: () => void;
}

function findSkillRoot(extracted: string): string {
  const direct = path.join(extracted, 'SKILL.md');
  if (fs.existsSync(direct)) return extracted;
  const entries = fs.readdirSync(extracted).filter(name => !name.startsWith('.'));
  if (entries.length === 1) {
    const nested = path.join(extracted, entries[0]);
    if (fs.statSync(nested).isDirectory() && fs.existsSync(path.join(nested, 'SKILL.md'))) return nested;
  }
  throw new Error('技能包里没有找到根目录 SKILL.md');
}

function extractArchive(archive: string, format: 'tar.gz' | 'zip'): { root: string; cleanup: () => void } {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-skill-pack-'));
  const cleanup = () => fs.rmSync(temp, { recursive: true, force: true });
  try {
    if (format === 'tar.gz') {
      const listed = run('tar', ['-tzf', archive]);
      if (!listed.ok) throw new Error(`技能包不是有效的 tar.gz：${listed.stderr.trim()}`);
      assertSafeArchiveEntries(listed.stdout.split('\n').map(line => line.trim()).filter(Boolean));
      const extracted = run('tar', ['-xzf', archive, '-C', temp]);
      if (!extracted.ok) throw new Error(`解压技能包失败：${extracted.stderr.trim()}`);
    } else {
      const listed = run('unzip', ['-Z1', archive]);
      if (!listed.ok) throw new Error(`技能包不是有效的 zip：${listed.stderr.trim()}`);
      assertSafeArchiveEntries(listed.stdout.split('\n').map(line => line.trim()).filter(Boolean));
      const extracted = run('unzip', ['-q', archive, '-d', temp]);
      if (!extracted.ok) throw new Error(`解压技能包失败：${extracted.stderr.trim()}`);
    }
    return { root: findSkillRoot(temp), cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

function readPackageManifest(root: string): Record<string, string> | null {
  for (const name of ['thinkfusion-skill.json', 'skill.json']) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      throw new Error(`${name} 不是合法 JSON`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${name} 必须是对象`);
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>)
        .filter(([, value]) => typeof value === 'string')
        .map(([key, value]) => [key, value as string])
    );
  }
  return null;
}

function prepareSource(sourcePath: string, options: SkillImportOptions): PreparedSource {
  const absolute = path.resolve(sourcePath);
  let sourceReal: string;
  try {
    if (fs.lstatSync(absolute).isSymbolicLink()) throw new Error('技能来源不能是符号链接');
    sourceReal = fs.realpathSync(absolute);
  } catch (error) {
    if (error instanceof Error && error.message === '技能来源不能是符号链接') throw error;
    throw new Error(`技能来源不存在：${sourcePath}`);
  }
  const stat = fs.lstatSync(sourceReal);
  if (stat.isSymbolicLink()) throw new Error('技能来源不能是符号链接');
  if (!stat.isFile() && !stat.isDirectory()) throw new Error('技能来源只能是 SKILL.md、技能目录、技能包或仓库');

  const requested = options.sourceKind ?? 'auto';
  if (requested === 'repository' || (requested === 'auto' && options.ref)) {
    const probe = run('git', ['-C', stat.isDirectory() ? sourceReal : path.dirname(sourceReal), 'rev-parse', '--show-toplevel']);
    if (!probe.ok) throw new Error('仓库导入需要来源位于一个 git 仓库内');
    const repoRoot = fs.realpathSync(probe.stdout.trim());
    const ref = (options.ref ?? 'HEAD').trim() || 'HEAD';
    const resolved = run('git', ['-C', repoRoot, 'rev-parse', '--verify', `${ref}^{commit}`]);
    if (!resolved.ok) throw new Error(`仓库里找不到版本：${ref}`);
    const commit = resolved.stdout.trim();
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-skill-repo-'));
    const cleanup = () => fs.rmSync(temp, { recursive: true, force: true });
    try {
      const archived = spawnSync('git', ['-C', repoRoot, 'archive', '--format=tar', commit], {
        maxBuffer: 64 * 1024 * 1024
      });
      if (archived.error) throw new Error(`导出仓库版本失败：${archived.error.message}`);
      if (archived.status !== 0) throw new Error(`导出仓库版本失败：${String(archived.stderr ?? '')}`);
      const tarFile = path.join(temp, 'skill.tar');
      fs.writeFileSync(tarFile, archived.stdout);
      const extractDir = path.join(temp, 'content');
      fs.mkdirSync(extractDir, { recursive: true });
      const extracted = run('tar', ['-xf', tarFile, '-C', extractDir]);
      if (!extracted.ok) throw new Error(`解压仓库版本失败：${extracted.stderr.trim()}`);
      const root = findSkillRoot(extractDir);
      return {
        root,
        skillFile: path.join(root, 'SKILL.md'),
        sourceKind: 'repository',
        sourcePath: absolute,
        sourceRealPath: repoRoot,
        sourceRef: ref,
        sourceCommit: commit,
        cleanup
      };
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  if (stat.isFile()) {
    const lower = sourceReal.toLowerCase();
    if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
      const extracted = extractArchive(sourceReal, 'tar.gz');
      return {
        root: extracted.root,
        skillFile: path.join(extracted.root, 'SKILL.md'),
        sourceKind: 'package',
        sourcePath: absolute,
        sourceRealPath: sourceReal,
        packageFile: sourceReal,
        cleanup: extracted.cleanup
      };
    }
    if (lower.endsWith('.zip')) {
      const extracted = extractArchive(sourceReal, 'zip');
      return {
        root: extracted.root,
        skillFile: path.join(extracted.root, 'SKILL.md'),
        sourceKind: 'package',
        sourcePath: absolute,
        sourceRealPath: sourceReal,
        packageFile: sourceReal,
        cleanup: extracted.cleanup
      };
    }
    if (!lower.endsWith('.md')) throw new Error('技能文件必须是 SKILL.md，或 .tar.gz / .tgz / .zip 技能包');
    return {
      root: path.dirname(sourceReal),
      skillFile: sourceReal,
      sourceKind: 'file',
      sourcePath: absolute,
      sourceRealPath: sourceReal
    };
  }

  if (!fs.existsSync(path.join(sourceReal, 'SKILL.md'))) throw new Error('技能目录根部缺少 SKILL.md');
  const manifest = readPackageManifest(sourceReal);
  return {
    root: sourceReal,
    skillFile: path.join(sourceReal, 'SKILL.md'),
    sourceKind: manifest ? 'package' : 'directory',
    sourcePath: absolute,
    sourceRealPath: sourceReal,
    ...(manifest ? { packageFile: sourceReal } : {})
  };
}

export interface SkillStoreOptions {
  /** 受管理副本与索引的根目录；通常是 userData/skills。 */
  rootDir: string;
}

export class SkillStore {
  private readonly indexFile: string;

  constructor(private readonly options: SkillStoreOptions) {
    this.indexFile = path.join(options.rootDir, INDEX_FILE);
  }

  private load(): SkillIndex {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexFile, 'utf8')) as Partial<SkillIndex>;
      return {
        version: 1,
        skills: Array.isArray(parsed.skills)
          ? parsed.skills.filter(item => item && typeof item.id === 'string' && item.current)
          : []
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, skills: [] };
      // 索引坏了不能假装没有技能：先留证据，再从空索引开始，用户能重新导入。
      try {
        fs.renameSync(this.indexFile, `${this.indexFile}.corrupt-${Date.now()}`);
      } catch {
        /* best effort */
      }
      return { version: 1, skills: [] };
    }
  }

  private save(index: SkillIndex): void {
    fs.mkdirSync(this.options.rootDir, { recursive: true, mode: 0o700 });
    writeFileAtomic(this.indexFile, JSON.stringify(index, null, 2), 0o600);
  }

  list(filter: SkillListFilter = {}): SkillRecord[] {
    const skills = this.load().skills
      .filter(item => (filter.includeUninstalled ? true : !item.uninstalled))
      .filter(item => (filter.enabledOnly ? item.enabled && !item.uninstalled : true))
      .filter(item => {
        if (!filter.projectRoot) return true;
        if (item.scope === 'user') return true;
        return Boolean(item.projectRoot && workspaceInside(item.projectRoot, filter.projectRoot));
      });
    return skills.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): SkillRecord | null {
    return this.load().skills.find(item => item.id === id) ?? null;
  }

  /**
   * 导入一份 SKILL.md、技能目录、技能包（tar.gz/zip）或指定版本的仓库内容。
   *
   * `sourcePath` 必须是本机路径；仓库导入只读取本地 git 仓库，不访问网络，
   * 也不执行任何脚本。项目级技能必须给出 projectRoot。
   */
  import(sourcePath: string, options: SkillScope | SkillImportOptions = 'user'): SkillImportResult {
    const opts: SkillImportOptions = typeof options === 'string' ? { scope: options } : options;
    const scope: SkillScope = opts.scope ?? 'user';
    let projectRoot: string | undefined;
    if (scope === 'project') {
      if (!opts.projectRoot) throw new Error('项目级技能必须指定工程根目录');
      try {
        projectRoot = fs.realpathSync(path.resolve(opts.projectRoot));
      } catch {
        throw new Error(`工程根目录不存在：${opts.projectRoot}`);
      }
      if (!fs.statSync(projectRoot).isDirectory()) throw new Error(`工程根目录不是目录：${opts.projectRoot}`);
    }
    const prepared = prepareSource(sourcePath, opts);
    try {
      const raw = fs.readFileSync(prepared.skillFile, 'utf8');
      const parsed = parseFrontmatter(raw);
      if (!parsed.ok) throw new Error('SKILL.md 开头不是完整的 --- frontmatter');
      if (!parsed.body.trim()) throw new Error('SKILL.md 正文是空的，没有可加载的方法');
      const manifest = readPackageManifest(prepared.root);
      const frontName = (parsed.fields.name || '').trim();
      const manifestName = (manifest?.name || '').trim();
      if (frontName && manifestName && frontName !== manifestName) {
        throw new Error(`技能包名称与 SKILL.md 不一致：${manifestName} / ${frontName}`);
      }
      const frontVersion = (parsed.fields.version || '').trim();
      const manifestVersion = (manifest?.version || '').trim();
      if (frontVersion && manifestVersion && safeVersion(frontVersion) !== safeVersion(manifestVersion)) {
        throw new Error(`技能包版本与 SKILL.md 不一致：${manifestVersion} / ${frontVersion}`);
      }
      const name = (manifestName || frontName || path.basename(prepared.sourceKind === 'file' ? prepared.skillFile : prepared.root, '.md')).trim();
      const description = (manifest?.description || parsed.fields.description || '').trim();
      const version = safeVersion(manifestVersion || frontVersion || '0.0.1');

      // 引用检查：Markdown 链接只允许技能目录内的相对文件；缺失不阻止导入，
      // 但必须逐条记录，任务加载时由调用方显示。
      const references: SkillReferenceIssue[] = [];
      const referenced: string[] = [];
      for (const target of markdownTargets(parsed.body)) {
        const rel = referencedRelative(target);
        if (!rel) {
          references.push({ raw: target, reason: '引用了绝对路径或包含 ..，已拒绝' });
          continue;
        }
        referenced.push(rel);
        const abs = path.join(prepared.root, ...rel.split('/'));
        if (!isInside(prepared.root, abs)) {
          references.push({ raw: target, reason: '引用越过技能目录' });
        } else if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
          references.push({ raw: target, reason: '引用的文件不存在' });
        }
      }

      // 单文件导入时，把正文真正引用到的同目录文件一起复制；目录/包/仓库复制全部。
      const files: Array<{ abs: string; rel: string }> = prepared.sourceKind === 'file'
        ? [{ abs: prepared.skillFile, rel: 'SKILL.md' }]
        : walkFiles(prepared.root);
      if (prepared.sourceKind === 'file') {
        for (const rel of referenced) {
          const abs = path.join(prepared.root, ...rel.split('/'));
          if (!isInside(prepared.root, abs)) continue;
          try {
            const refStat = fs.lstatSync(abs);
            if (refStat.isSymbolicLink()) {
              references.push({ raw: rel, reason: '引用指向符号链接，已拒绝复制' });
              continue;
            }
            if (refStat.isFile()) files.push({ abs, rel });
          } catch {
            /* 不存在已在上面记录 */
          }
        }
      }

      const entries: SkillFileEntry[] = [];
      let total = 0;
      for (const file of files) {
        const buffer = fs.readFileSync(file.abs);
        total += buffer.length;
        if (total > MAX_TOTAL_BYTES) throw new Error(`技能总体积超过上限（${MAX_TOTAL_BYTES} 字节）`);
        entries.push({ path: file.rel, bytes: buffer.length, sha256: sha256(buffer) });
      }
      const fingerprint = fingerprintOf(entries);
      const sourceKey = opts.identityKey
        ? `plugin:${opts.identityKey}`
        : `${prepared.sourceRealPath}${projectRoot ? `\0${projectRoot}` : ''}`;
      const id = `skill-${slug(name)}-${sha256(sourceKey).slice(0, 8)}`;
      const managedDir = path.join(this.options.rootDir, id, `${version}-${fingerprint.slice(0, 8)}`);

      // 先复制到受管理目录，再更新索引；反过来的话索引会指向一个不存在的版本。
      fs.rmSync(managedDir, { recursive: true, force: true });
      fs.mkdirSync(managedDir, { recursive: true, mode: 0o700 });
      for (const file of files) {
        const target = path.join(managedDir, ...file.rel.split('/'));
        if (!isInside(managedDir, target)) throw new Error('复制目标越出受管理目录');
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        fs.copyFileSync(file.abs, target);
      }

      const now = Date.now();
      const current: SkillVersionRecord = {
        version,
        fingerprint,
        dir: managedDir,
        importedAt: now,
        files: entries,
        bytes: total,
        references: { ok: references.length === 0, issues: references }
      };
      const index = this.load();
      const existing = index.skills.find(item => item.id === id);
      const upgraded = Boolean(existing && existing.current.fingerprint !== fingerprint);
      const versions = existing
        ? [current, ...existing.versions.filter(item => item.fingerprint !== fingerprint)].slice(0, MAX_VERSIONS)
        : [current];
      const record: SkillRecord = {
        id,
        name,
        description,
        scope,
        enabled: true,
        sourceKind: prepared.sourceKind,
        sourcePath: prepared.sourcePath,
        sourceRealPath: prepared.sourceRealPath,
        ...(projectRoot ? { projectRoot, projectId: projectIdFor(projectRoot) } : {}),
        ...(prepared.sourceRef ? { sourceRef: prepared.sourceRef } : {}),
        ...(prepared.sourceCommit ? { sourceCommit: prepared.sourceCommit } : {}),
        ...(prepared.packageFile ? { packageFile: prepared.packageFile } : {}),
        ...(opts.pluginId ? { pluginId: opts.pluginId } : {}),
        ...(opts.pluginVersion ? { pluginVersion: opts.pluginVersion } : {}),
        importedAt: existing?.importedAt ?? now,
        updatedAt: now,
        current,
        versions
      };
      index.skills = [record, ...index.skills.filter(item => item.id !== id)];
      this.save(index);
      return { record, upgraded };
    } finally {
      prepared.cleanup?.();
    }
  }

  preview(id: string): SkillPreview {
    const record = this.get(id);
    if (!record) throw new Error(`技能不存在：${id}`);
    if (record.uninstalled) throw new Error(`技能已卸载：${record.name}`);
    const file = path.join(record.current.dir, 'SKILL.md');
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      throw new Error(`技能副本读不到：${(error as Error).message}`);
    }
    const parsed = parseFrontmatter(raw);
    const body = parsed.ok ? parsed.body : raw;
    return {
      record,
      body: body.length > MAX_SKILL_BODY_CHARS ? `${body.slice(0, MAX_SKILL_BODY_CHARS)}\n\n…（已截断）` : body,
      truncated: body.length > MAX_SKILL_BODY_CHARS
    };
  }

  enable(id: string): SkillRecord {
    return this.patchRecord(id, record => {
      if (record.uninstalled) throw new Error(`技能已卸载，不能启用：${id}`);
      record.enabled = true;
    });
  }

  disable(id: string): SkillRecord {
    return this.patchRecord(id, record => {
      record.enabled = false;
    });
  }

  /**
   * 卸载：删除受管理副本，但保留墓碑记录。历史任务冻结的是版本与路径，
   * 卸载后它们会被如实报告为不可用，而不是被悄悄替换成另一个版本。
   */
  uninstall(id: string): SkillRecord {
    return this.patchRecord(id, record => {
      for (const version of record.versions) {
        if (isInside(this.options.rootDir, version.dir)) {
          fs.rmSync(version.dir, { recursive: true, force: true });
        }
      }
      record.enabled = false;
      record.uninstalled = true;
      record.uninstalledAt = Date.now();
    });
  }

  private patchRecord(id: string, mutate: (record: SkillRecord) => void): SkillRecord {
    const index = this.load();
    const record = index.skills.find(item => item.id === id);
    if (!record) throw new Error(`技能不存在：${id}`);
    mutate(record);
    record.updatedAt = Date.now();
    this.save(index);
    return record;
  }

  /**
   * 任务创建时解析技能 id 并冻结版本。
   *
   * 找不到、已卸载、已停用都直接报错。少加载一份技能却照样执行，等于把
   * 用户明确选择的方法悄悄丢掉。
   */
  resolveForTask(ids: readonly string[], workspaceRoot?: string): TaskSkillBinding[] {
    const index = this.load();
    const bindings: TaskSkillBinding[] = [];
    for (const id of [...new Set(ids)]) {
      const record = index.skills.find(item => item.id === id);
      if (!record) throw new Error(`技能不存在：${id}`);
      if (record.uninstalled) throw new Error(`技能已卸载：${record.name}（${id}）`);
      if (!record.enabled) throw new Error(`技能已停用：${record.name}（${id}）`);
      if (record.scope === 'project') {
        if (!workspaceRoot) {
          throw new Error(`项目级技能「${record.name}」需要工程工作区；当前任务没有工作区`);
        }
        if (!record.projectRoot || !workspaceInside(record.projectRoot, workspaceRoot)) {
          throw new Error(
            `项目级技能「${record.name}」属于 ${record.projectRoot ?? '未知工程'}，` +
            `不能用于当前工作区 ${workspaceRoot}`
          );
        }
      }
      if (!fs.existsSync(path.join(record.current.dir, 'SKILL.md'))) {
        throw new Error(`技能副本缺失：${record.name} ${record.current.version}（${record.current.dir}）`);
      }
      bindings.push({
        id: record.id,
        name: record.name,
        version: record.current.version,
        fingerprint: record.current.fingerprint,
        dir: record.current.dir,
        scope: record.scope,
        sourceKind: record.sourceKind,
        sourcePath: record.sourcePath,
        ...(record.sourceRef ? { sourceRef: record.sourceRef } : {}),
        ...(record.sourceCommit ? { sourceCommit: record.sourceCommit } : {}),
        ...(record.projectRoot ? { projectRoot: record.projectRoot } : {}),
        ...(record.pluginId ? { pluginId: record.pluginId } : {}),
        ...(record.pluginVersion ? { pluginVersion: record.pluginVersion } : {})
      });
    }
    return bindings;
  }

  /**
   * 读任务冻结版本的正文。文件不在时返回原因，不返回别的版本。
   */
  readForTask(binding: TaskSkillBinding): { ok: true; body: string; truncated: boolean } | { ok: false; reason: string } {
    const file = path.join(binding.dir, 'SKILL.md');
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      return {
        ok: false,
        reason: `技能副本读不到（${binding.name} v${binding.version}）：${(error as Error).message}`
      };
    }
    // 指纹不一致说明目录被换过，不能把另一份内容当成任务冻结的版本。
    const digest = sha256(raw);
    const expected = binding.fingerprint;
    const record = this.get(binding.id);
    const known = record?.versions.find(item => item.fingerprint === expected && path.resolve(item.dir) === path.resolve(binding.dir));
    if (known) {
      const fileEntry = known.files.find(item => item.path === 'SKILL.md');
      if (fileEntry && fileEntry.sha256 !== digest) {
        return { ok: false, reason: `技能副本已变化，与任务冻结的指纹不一致：${binding.name} v${binding.version}` };
      }
    }
    const parsed = parseFrontmatter(raw);
    const body = parsed.ok ? parsed.body : raw;
    const truncated = body.length > MAX_SKILL_BODY_CHARS;
    return {
      ok: true,
      body: truncated ? `${body.slice(0, MAX_SKILL_BODY_CHARS)}\n\n…（技能正文超长，已截断）` : body,
      truncated
    };
  }
}
