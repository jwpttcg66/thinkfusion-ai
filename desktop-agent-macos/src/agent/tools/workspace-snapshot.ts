/**
 * 运行前后工作区快照：用真实文件差集回答「这次到底改了什么」。
 *
 * 不只看 git status 的路径集合：同一文件改了内容但状态码不变时，size/mtime 也会变，
 * 否则 2026-11-30 审计里那种「dirty 数不变但内容变了」会被当成没改。
 * CLI 与 shell 共用这一份实现，避免两个执行口给出两种 changedPaths 口径。
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface WorkspaceSnapshot {
  git: boolean;
  /** 是否遍历完快照范围内的条目。 */
  complete: boolean;
  head: string | null;
  /** path → `status|size|mtimeMs` */
  entries: Map<string, string>;
}

function runGit(cwd: string, args: string[]): string | null {
  const run = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024
  });
  return run.status === 0 ? String(run.stdout) : null;
}

const FALLBACK_SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'out', 'build', 'coverage', '.next', '.cache',
  '.turbo', 'target', '.venv', 'venv', '__pycache__'
]);
const FALLBACK_MAX_ENTRIES = 4000;

/**
 * 非 git 工作区的兜底快照。
 *
 * 源端 CLI 执行没有逐工具结果，改动路径只能靠运行前后快照。以前快照只读
 * `git status`，临时目录/非 git 项目会得到空 diff，交付路径整个丢失。
 * 这里按有界遍历记录路径、大小与 mtime；git 仓库仍走原逻辑。
 */
function fallbackSnapshot(cwd: string): WorkspaceSnapshot {
  const entries = new Map<string, string>();
  let complete = true;
  let limitReached = false;
  const walk = (dir: string, rel: string, depth: number): void => {
    if (depth > 12) {
      complete = false;
      return;
    }
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      complete = false;
      return;
    }
    items.sort((left, right) => left.name.localeCompare(right.name));
    for (const item of items) {
      if (limitReached) return;
      if (FALLBACK_SKIP_DIRS.has(item.name)) continue;
      const full = path.join(dir, item.name);
      const next = rel ? `${rel}/${item.name}` : item.name;
      if (item.isDirectory()) { walk(full, next, depth + 1); continue; }
      if (!item.isFile()) continue;
      if (entries.size >= FALLBACK_MAX_ENTRIES) {
        complete = false;
        limitReached = true;
        return;
      }
      try {
        const stat = fs.statSync(full);
        entries.set(next, `??|${stat.size}|${stat.mtimeMs}`);
      } catch {
        complete = false;
      }
    }
  };
  walk(cwd, '', 0);
  return { git: false, complete, head: null, entries };
}

export function snapshotWorkspace(cwd: string): WorkspaceSnapshot {
  const raw = runGit(cwd, ['status', '--porcelain=v1', '-z']);
  if (raw === null) return fallbackSnapshot(cwd);
  const parts = raw.split('\0').filter(Boolean);
  const entries = new Map<string, string>();
  for (let index = 0; index < parts.length; index += 1) {
    const entry = parts[index];
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const file = entry.slice(3);
    let size = -1;
    let mtime = -1;
    try {
      const stat = fs.statSync(path.join(cwd, file));
      size = stat.size;
      mtime = stat.mtimeMs;
    } catch {
      // 删除的文件 stat 不到，状态码本身已经说明它变了。
    }
    entries.set(file, `${status}|${size}|${mtime}`);
    if (status[0] === 'R' || status[0] === 'C') {
      const from = parts[index + 1];
      if (from) entries.set(from, `${status}|-1|-1`);
      index += 1;
    }
  }
  return { git: true, complete: true, head: runGit(cwd, ['rev-parse', 'HEAD'])?.trim() ?? null, entries };
}

export function changedPathsBetween(before: WorkspaceSnapshot, after: WorkspaceSnapshot, cwd: string): string[] {
  const changed = new Set<string>();
  for (const [file, signature] of after.entries) {
    if (before.entries.get(file) !== signature) changed.add(file);
  }
  for (const file of before.entries.keys()) {
    if (!after.entries.has(file) && (after.git || after.complete || missingOnDisk(cwd, file))) changed.add(file);
  }
  if (before.head && after.head && before.head !== after.head) {
    const diff = runGit(cwd, ['diff', '--name-only', before.head, after.head]);
    for (const line of (diff ?? '').split('\n')) {
      if (line.trim()) changed.add(line.trim());
    }
  }
  return [...changed].sort();
}

/**
 * 运行前后真正被删除的路径。
 *
 * 源端 CLI 用 `rm` / 自己的删除工具改文件，不会产生 `fs.remove` 步骤；
 * 结论只按 `fs.remove` 判删除，会把已经删掉的旧文件继续算成当前交付。
 * 从快照差集取候选，并确认路径确实不存在。
 */
export function removedPathsBetween(before: WorkspaceSnapshot, after: WorkspaceSnapshot, cwd: string): string[] {
  return changedPathsBetween(before, after, cwd).filter(file => missingOnDisk(cwd, file));
}

function missingOnDisk(cwd: string, file: string): boolean {
  try {
    fs.lstatSync(path.join(cwd, file));
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

/**
 * 改动文件的内容指纹。
 *
 * 只比 size/mtime 不够：同一毫秒内、大小相同的重写会看起来没变，而「dirty 数不变、
 * 路径相同、内容不同」必须仍算一次变更（FV-02）。这里只给实际改动过的文件算
 * sha256，并且限制单文件大小，避免每次 shell 调用都把它们整库哈希一遍。
 */
export function fingerprintChanged(cwd: string, paths: readonly string[]): Record<string, string> {
  const fingerprints: Record<string, string> = {};
  for (const file of paths) {
    try {
      const target = path.isAbsolute(file) ? file : path.resolve(cwd, file);
      const stat = fs.statSync(target);
      if (!stat.isFile() || stat.size > 8 * 1024 * 1024) continue;
      fingerprints[file] = createHash('sha256').update(fs.readFileSync(target)).digest('hex');
    } catch {
      // 删除/不可读的文件没有内容指纹；状态变化本身已说明它变了。
    }
  }
  return fingerprints;
}
