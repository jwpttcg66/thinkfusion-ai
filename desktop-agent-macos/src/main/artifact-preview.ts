/**
 * 目标物预览的主进程实现。
 *
 * 渲染层拿不到任意路径读取能力：它只能交回路径，由这里按任务的工作区范围
 * 解析、校验并读取真实文件。读不到、越界、过大都如实返回原因，不生成假预览。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { AgentEvent } from '../shared/contracts';
import {
  artifactDisplayPath,
  sameArtifactPath,
  type ArtifactPreviewInput,
  type ArtifactPreviewKind,
  type ArtifactPreviewView
} from '../shared/artifact-preview';
import { projectTaskView, type TaskView } from '../shared/task-view';

type Change = TaskView['changes'][number];

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.json', '.jsonl', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx',
  '.py', '.go', '.java', '.c', '.h', '.cc', '.cpp', '.rs', '.rb', '.php', '.sh',
  '.yml', '.yaml', '.toml', '.ini', '.env', '.xml', '.html', '.htm', '.css',
  '.scss', '.sql', '.csv', '.log', '.diff', '.patch', '.gitignore'
]);
const IMAGE_EXTENSIONS: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml'
};
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

export interface PreviewDeps {
  /** 允许读取的根目录：任务工作区、工作树、应用数据目录。 */
  roots: readonly string[];
  /** 本任务的真实改动，用于在同一路径上展示 before/after/diff。 */
  changes?: readonly Change[];
}

function withinRoot(candidate: string, roots: readonly string[]): boolean {
  return roots.some(root => {
    const rel = path.relative(path.resolve(root), candidate);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
}

/** 相对路径按允许的根目录依次解析；绝对路径只在允许范围内才算命中。 */
export function resolveArtifactPath(raw: string, roots: readonly string[]): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidates = path.isAbsolute(trimmed)
    ? [path.resolve(trimmed)]
    : roots.map(root => path.resolve(root, trimmed));
  return candidates.find(candidate => withinRoot(candidate, roots)) ?? null;
}

function kindOf(filePath: string): ArtifactPreviewKind {
  const ext = path.extname(filePath).toLowerCase();
  if (IMAGE_EXTENSIONS[ext]) return 'image';
  if (TEXT_EXTENSIONS.has(ext) || ext === '') return 'text';
  return 'binary';
}

function failed(input: ArtifactPreviewInput, reason: string): ArtifactPreviewView {
  return {
    path: input.path,
    displayPath: artifactDisplayPath(input.path, input.workspaceRoot),
    name: path.basename(input.path),
    kind: 'binary',
    reason
  };
}

function diffFor(filePath: string, changes: readonly Change[]): Change | undefined {
  return changes.find(change =>
    sameArtifactPath(change.path, filePath) || sameArtifactPath(change.path, inputDisplay(filePath))
  );
}

function inputDisplay(filePath: string): string {
  return filePath.replace(/\\/g, '/').split('/').filter(Boolean).slice(-1)[0] ?? filePath;
}

/** 从真实事件里取改动；没有事件时预览仍可用，只是没有 diff。 */
export function changesFromEvents(events: readonly AgentEvent[]): Change[] {
  return projectTaskView(events).changes;
}

export async function previewArtifact(
  input: ArtifactPreviewInput,
  deps: PreviewDeps
): Promise<ArtifactPreviewView> {
  const roots = deps.roots.map(root => path.resolve(root));
  const resolved = resolveArtifactPath(input.path, roots);
  if (!resolved) return failed(input, '目标物不在本次任务允许的工作区范围内');

  let stat: import('node:fs').Stats;
  try {
    stat = await fs.stat(resolved);
  } catch {
    return failed(input, '目标物文件不存在或读不到');
  }

  const base: ArtifactPreviewView = {
    path: resolved,
    displayPath: artifactDisplayPath(resolved, deps.roots[0]),
    name: path.basename(resolved),
    kind: 'binary',
    size: stat.size
  };

  if (stat.isDirectory()) {
    let entries: string[] = [];
    try {
      entries = (await fs.readdir(resolved)).slice(0, 200);
    } catch {
      return { ...base, kind: 'directory', reason: '目录存在，但列不出来' };
    }
    return { ...base, kind: 'directory', entries, content: entries.join('\n') };
  }

  const diff = diffFor(resolved, deps.changes ?? []);
  const withDiff = diff
    ? {
        ...(diff.before !== undefined ? { before: diff.before } : {}),
        ...(diff.after !== undefined ? { after: diff.after } : {}),
        ...(diff.patch !== undefined ? { patch: diff.patch } : {})
      }
    : undefined;

  if (stat.size > MAX_IMAGE_BYTES) {
    return { ...base, ...(withDiff ? { diff: withDiff } : {}), reason: '文件超过应用内预览上限（4 MiB），请用默认应用打开' };
  }

  const kind = kindOf(resolved);
  const mime = kind === 'image' ? IMAGE_EXTENSIONS[path.extname(resolved).toLowerCase()] : undefined;

  if (kind === 'image') {
    try {
      const buffer = await fs.readFile(resolved);
      return {
        ...base,
        kind: 'image',
        mime,
        dataUrl: `data:${mime};base64,${buffer.toString('base64')}`,
        ...(withDiff ? { diff: withDiff } : {})
      };
    } catch (error) {
      return { ...base, reason: `图片读不到：${error instanceof Error ? error.message : String(error)}` };
    }
  }

  try {
    const buffer = await fs.readFile(resolved);
    if (buffer.includes(0)) {
      return { ...base, reason: '这是二进制文件，不能按文本预览', ...(withDiff ? { diff: withDiff } : {}) };
    }
    const truncated = buffer.length > MAX_TEXT_BYTES;
    const content = (truncated ? buffer.subarray(0, MAX_TEXT_BYTES) : buffer).toString('utf8');
    return {
      ...base,
      kind: 'text',
      content,
      ...(truncated ? { truncated: true } : {}),
      ...(withDiff ? { diff: withDiff } : {})
    };
  } catch (error) {
    return { ...base, reason: `文件读不到：${error instanceof Error ? error.message : String(error)}` };
  }
}
