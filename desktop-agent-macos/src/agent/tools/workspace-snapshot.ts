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

export function snapshotWorkspace(cwd: string): WorkspaceSnapshot {
  const raw = runGit(cwd, ['status', '--porcelain=v1', '-z']);
  if (raw === null) return { git: false, head: null, entries: new Map() };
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
  return { git: true, head: runGit(cwd, ['rev-parse', 'HEAD'])?.trim() ?? null, entries };
}

export function changedPathsBetween(before: WorkspaceSnapshot, after: WorkspaceSnapshot, cwd: string): string[] {
  if (!before.git || !after.git) return [];
  const changed = new Set<string>();
  for (const [file, signature] of after.entries) {
    if (before.entries.get(file) !== signature) changed.add(file);
  }
  for (const file of before.entries.keys()) {
    if (!after.entries.has(file)) changed.add(file);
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
