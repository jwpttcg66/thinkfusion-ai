/**
 * 工程文件预览的主进程实现。
 *
 * 渲染层只能提交「来源 + 路径 + 行号」；允许读取的根目录由这里的
 * 任务/会话/工作区记录解析，渲染层自填的 workspaceRoot 只有在命中已知
 * 工作区时才被接受。读取前做真实路径校验（绝对路径、`..`、符号链接），
 * 目录仅列出直接子项，特殊文件不读取；文本行保留真实行号。
 *
 * 不做假预览：文件不存在、越界、二进制、太大、行号超出都返回结构化错误，
 * 不拿空内容或模型摘要顶替。
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {
  type FilePreviewDirectoryEntry,
  type FilePreviewError,
  type FilePreviewErrorCode,
  type FilePreviewHistory,
  type FilePreviewInput,
  type FilePreviewKind,
  type FilePreviewLine,
  type FilePreviewView,
  type FilePreviewWorkspaceCandidate
} from '../shared/file-preview';
import { artifactDisplayPath } from '../shared/artifact-path';

export interface PreviewTaskRecord {
  taskId: string;
  workspaceRoot?: string;
  conversationId?: string;
}

export interface PreviewConversationRecord {
  conversationId: string;
  workspaceRoot?: string;
}

export interface PreviewWorkspaceRecord {
  workspaceId?: string;
  name: string;
  root: string;
}

export interface PreviewWorktreeRecord {
  dir: string;
  exists: boolean;
}

export interface FilePreviewDeps {
  getTask(taskId: string): PreviewTaskRecord | null;
  listTasks(): readonly PreviewTaskRecord[];
  getConversation(conversationId: string): PreviewConversationRecord | null;
  listWorkspaces(): readonly PreviewWorkspaceRecord[];
  getWorktree(taskId: string): Promise<PreviewWorktreeRecord | null>;
}

type RootKind = 'selected' | 'worktree' | 'workspace' | 'conversation';

interface PreviewRoot {
  root: string;
  name: string;
  kind: RootKind;
  workspaceId?: string;
}

interface ResolvedPreviewPath {
  root: PreviewRoot;
  realPath: string;
  /** realpath 后的根；macOS 的 /var → /private/var 也能正确算相对路径。 */
  displayRoot: string;
}

const MAX_DIRECTORY_ENTRIES = 300;
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
/** 图片要整份编码成 base64 过 IPC，单独限一个更小的上限。 */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon'
};
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_FULL_BYTES = 512 * 1024;
const MAX_FULL_LINES = 2000;
const WINDOW_RADIUS = 120;
const MAX_WINDOW_LINES = 400;
const BINARY_SAMPLE_BYTES = 8 * 1024;

const SOURCE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts',
  '.py', '.go', '.java', '.kt', '.kts', '.rs', '.c', '.h', '.cc', '.cpp', '.hpp',
  '.cs', '.swift', '.rb', '.php', '.sh', '.bash', '.zsh', '.ps1', '.sql',
  '.html', '.htm', '.css', '.scss', '.less', '.vue', '.svelte', '.xml',
  '.yml', '.yaml', '.toml', '.ini', '.conf', '.gradle', '.properties'
]);

const TEXT_EXTENSIONS = new Set([
  '.txt', '.log', '.csv', '.tsv', '.json', '.jsonl', '.env', '.gitignore',
  '.diff', '.patch', '.tex', '.rst'
]);

const MARKDOWN_EXTENSIONS = new Set(['.md', '.mdx']);

async function readDirectoryPreview(input: FilePreviewInput, resolved: ResolvedPreviewPath): Promise<FilePreviewView> {
  const entries: FilePreviewDirectoryEntry[] = [];
  let truncated = false;
  try {
    const directory = await fs.opendir(resolved.realPath);
    try {
      const relative = path.relative(resolved.displayRoot, resolved.realPath);
      for (let item = await directory.read(); item; item = await directory.read()) {
        if (entries.length === MAX_DIRECTORY_ENTRIES) {
          truncated = true;
          break;
        }
        const kind = item.isDirectory() ? 'directory' : item.isFile() ? 'file' : item.isSymbolicLink() ? 'symlink' : 'special';
        entries.push({ name: item.name, path: path.join(resolved.root.root, relative, item.name), kind });
      }
    } finally {
      await directory.close();
    }
  } catch {
    return failure(input, error('READ_FAILED', `无法读取目录：${input.path}`), resolved.root);
  }
  entries.sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name));
  return {
    ok: true,
    requestedPath: input.path,
    resolvedPath: resolved.realPath,
    displayPath: artifactDisplayPath(resolved.realPath, resolved.displayRoot),
    name: path.basename(resolved.realPath),
    workspaceRoot: resolved.root.root,
    workspaceName: resolved.root.name,
    kind: 'directory',
    directory: { entries, truncated }
  };
}

export async function readFilePreview(
  input: FilePreviewInput,
  deps: FilePreviewDeps
): Promise<FilePreviewView> {
  const context = await resolvePreviewContext(input, deps);
  if ('error' in context) {
    return failure(input, context.error, context.workspace);
  }

  const resolved = await resolvePreviewPath(
    input.path,
    context.roots,
    deps.listWorkspaces()
  );
  if ('error' in resolved) return failure(input, resolved.error, resolved.workspace);

  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(resolved.realPath);
  } catch {
    return failure(input, error('NOT_FOUND', `文件不存在或读不到：${input.path}`), resolved.root);
  }
  if (stat.isDirectory()) return readDirectoryPreview(input, resolved);
  if (!stat.isFile()) {
    return failure(
      input,
      error('NOT_A_FILE', `当前预览仅支持目录、源码、文本与 Markdown：${input.path}`),
      resolved.root
    );
  }
  if (stat.size > MAX_FILE_BYTES) {
    return failure(
      input,
      error(
        'TOO_LARGE',
        `文件 ${String(stat.size)} 字节，超过应用内预览上限 ${String(MAX_FILE_BYTES)} 字节`
      ),
      resolved.root
    );
  }

  const kind = kindOf(resolved.realPath);
  const target = normalizedTarget(input);
  const base: FilePreviewView = {
    ok: true,
    requestedPath: input.path,
    resolvedPath: resolved.realPath,
    displayPath: artifactDisplayPath(resolved.realPath, resolved.displayRoot),
    name: path.basename(resolved.realPath),
    workspaceRoot: resolved.root.root,
    workspaceName: resolved.root.name,
    kind,
    size: stat.size,
    mtimeMs: stat.mtimeMs
  };

  try {
    // 图片按二进制整份读，交给渲染层用 data URL 显示；不尝试当文本解码。
    const mimeType = IMAGE_MIME[path.extname(resolved.realPath).toLowerCase()];
    if (kind === 'image' && mimeType) {
      if (stat.size > MAX_IMAGE_BYTES) {
        return failure(
          input,
          error('TOO_LARGE', `图片 ${String(stat.size)} 字节，超过预览上限 ${String(MAX_IMAGE_BYTES)} 字节`),
          resolved.root
        );
      }
      const buffer = await fs.readFile(resolved.realPath);
      const sha256 = createHash('sha256').update(buffer).digest('hex');
      return {
        ...base,
        sha256,
        image: { mimeType, base64: buffer.toString('base64') },
        ...(input.expectedSha256 ? { history: historyOf(input.expectedSha256, sha256) } : {})
      };
    }
    if (stat.size <= MAX_BUFFERED_BYTES) {
      const buffer = await fs.readFile(resolved.realPath);
      if (looksBinary(buffer)) {
        return failure(
          input,
          error('UNSUPPORTED', '这是二进制文件，当前预览只支持源码、文本与 Markdown'),
          resolved.root
        );
      }
      const text = buffer.toString('utf8');
      const allLines = splitLines(text);
      const sha256 = createHash('sha256').update(buffer).digest('hex');
      const window = lineWindow(allLines.length, target, stat.size);
      return {
        ...base,
        sha256,
        lines: sliceLines(allLines, window.startLine, window.endLine),
        startLine: window.startLine,
        endLine: window.endLine,
        totalLines: allLines.length,
        ...(window.truncated ? { truncated: true } : {}),
        ...windowTargetFields(target, allLines.length),
        ...(input.expectedSha256
          ? { history: historyOf(input.expectedSha256, sha256) }
          : {})
      };
    }

    const sample = await readSample(resolved.realPath, BINARY_SAMPLE_BYTES);
    if (looksBinary(sample)) {
      return failure(
        input,
        error('UNSUPPORTED', '这是二进制文件，当前预览只支持源码、文本与 Markdown'),
        resolved.root
      );
    }
    // 大文件不整份读进内存：只保留目标行附近的窗口，同时数出总行数。
    const streamed = await readLargeLines(resolved.realPath, target);
    return {
      ...base,
      lines: streamed.lines,
      startLine: streamed.startLine,
      endLine: streamed.endLine,
      totalLines: streamed.totalLines,
      truncated: true,
      ...windowTargetFields(target, streamed.totalLines),
      ...(input.expectedSha256
        ? {
            history: {
              stale: null,
              expectedSha256: input.expectedSha256.toLowerCase(),
              message: '文件较大，未计算整文件指纹，无法判断原行号是否偏移'
            }
          }
        : {})
    };
  } catch (cause) {
    return failure(
      input,
      error('READ_FAILED', `读取失败：${cause instanceof Error ? cause.message : String(cause)}`),
      resolved.root
    );
  }
}

async function resolvePreviewContext(
  input: FilePreviewInput,
  deps: FilePreviewDeps
): Promise<{ roots: PreviewRoot[] } | { error: FilePreviewError; workspace?: PreviewRoot }> {
  const roots: PreviewRoot[] = [];
  const known = deps.listWorkspaces().map(workspace => ({
    workspaceId: workspace.workspaceId,
    name: workspace.name,
    root: path.resolve(workspace.root)
  }));
  const addRoot = (
    root: string,
    name: string,
    kind: RootKind,
    workspaceId?: string
  ): void => {
    const resolved = path.resolve(root);
    if (roots.some(item => item.root === resolved)) return;
    roots.push({ root: resolved, name, kind, ...(workspaceId ? { workspaceId } : {}) });
  };
  const workspaceNameFor = (root: string): string =>
    known.find(item => item.root === path.resolve(root))?.name ?? path.basename(root) ?? '工程';

  let task: PreviewTaskRecord | null = null;
  if (input.taskId) {
    task = deps.getTask(input.taskId);
    if (!task) {
      return {
        error: error('TASK_NOT_FOUND', `任务不存在或已删除：${input.taskId}`)
      };
    }
    let worktree: PreviewWorktreeRecord | null = null;
    try {
      worktree = await deps.getWorktree(input.taskId);
    } catch {
      worktree = null;
    }
    if (worktree && !worktree.exists) {
      return {
        error: error(
          'WORKTREE_UNAVAILABLE',
          `任务工作树已经不存在，无法按原归属读取：${input.path}（工作树 ${worktree.dir}）`
        )
      };
    }
    if (worktree?.exists) {
      addRoot(worktree.dir, '任务工作树', 'worktree');
    }
    if (task.workspaceRoot) {
      addRoot(task.workspaceRoot, workspaceNameFor(task.workspaceRoot), 'workspace');
    }
    if (task.conversationId) {
      const conversation = deps.getConversation(task.conversationId);
      if (conversation?.workspaceRoot) {
        addRoot(conversation.workspaceRoot, workspaceNameFor(conversation.workspaceRoot), 'conversation');
      }
    }
  } else if (input.conversationId) {
    const conversation = deps.getConversation(input.conversationId);
    if (!conversation) {
      return {
        error: error('CONVERSATION_NOT_FOUND', `会话不存在或已删除：${input.conversationId}`)
      };
    }
    if (conversation.workspaceRoot) {
      addRoot(conversation.workspaceRoot, workspaceNameFor(conversation.workspaceRoot), 'conversation');
    } else {
      const related = unique(
        deps.listTasks()
          .filter(item => item.conversationId === input.conversationId && item.workspaceRoot)
          .map(item => path.resolve(item.workspaceRoot as string))
      );
      for (const root of related) addRoot(root, workspaceNameFor(root), 'workspace');
      if (related.length > 1) {
        return {
          error: error(
            'AMBIGUOUS_WORKSPACE',
            '这条会话关联了多个工程，请选择要预览的工程',
            candidatesOf(known, roots)
          )
        };
      }
    }
  }

  if (input.workspaceRoot) {
    const selected = path.resolve(input.workspaceRoot);
    const knownMatch = known.find(item => item.root === selected);
    const existingMatch = roots.find(item => item.root === selected);
    if (!knownMatch && !existingMatch) {
      return {
        error: error(
          'UNAUTHORIZED',
          '这个路径属于尚未授权的工作区；请选择工程后再预览',
          candidatesOf(known, roots)
        )
      };
    }
    const name = knownMatch?.name ?? existingMatch?.name ?? workspaceNameFor(selected);
    // 用户显式选择优先：同一相对路径在两个工程都存在时，按用户这次的选择。
    const selectedRoot: PreviewRoot = {
      root: selected,
      name,
      kind: 'selected',
      ...(knownMatch?.workspaceId ?? existingMatch?.workspaceId
        ? { workspaceId: knownMatch?.workspaceId ?? existingMatch?.workspaceId }
        : {})
    };
    const rest = roots.filter(item => item.root !== selected);
    roots.length = 0;
    roots.push(selectedRoot, ...rest);
  }

  if (roots.length === 0) {
    return {
      error: error(
        'AMBIGUOUS_WORKSPACE',
        '这条引用没有可用的工程归属；请选择工程后再预览',
        candidatesOf(known, roots)
      )
    };
  }
  // 工作树优先于主工作区；同 root 只留一次。
  roots.sort((left, right) => rootPriority(left.kind) - rootPriority(right.kind));
  return { roots };
}

function rootPriority(kind: RootKind): number {
  switch (kind) {
    case 'selected': return 0;
    case 'worktree': return 1;
    case 'workspace': return 2;
    case 'conversation': return 3;
    /* v8 ignore next -- closed union */
    default: return 9;
  }
}

async function resolvePreviewPath(
  rawPath: string,
  roots: readonly PreviewRoot[],
  knownWorkspaces: readonly PreviewWorkspaceRecord[]
): Promise<ResolvedPreviewPath | { error: FilePreviewError; workspace?: PreviewRoot }> {
  const value = rawPath.trim();
  if (!value || value.includes('\0')) {
    return { error: error('INVALID_REQUEST', '路径为空或包含非法字符') };
  }

  if (path.isAbsolute(value)) {
    const lexical = path.resolve(value);
    const containing = roots
      .filter(root => within(lexical, root.root))
      .sort((left, right) => right.root.length - left.root.length);
    if (containing.length === 0) {
      return {
        error: error(
          'UNAUTHORIZED',
          `这个路径属于尚未授权的工作区；请选择工程后再预览：${value}`,
          candidatesOf(knownWorkspaces, roots)
        )
      };
    }
    const root = containing[0];
    const real = await realpathOrNull(lexical);
    if (!real) {
      return { error: error('NOT_FOUND', `文件不存在或读不到：${value}`), workspace: root };
    }
    const realRoot = (await realpathOrNull(root.root)) ?? root.root;
    if (!within(real, realRoot)) {
      return {
        error: error(
          'OUTSIDE_ROOT',
          `符号链接指向工作区外，拒绝读取：${value}`,
          candidatesOf(knownWorkspaces, roots)
        ),
        workspace: root
      };
    }
    return { root, realPath: real, displayRoot: realRoot };
  }

  const candidates: ResolvedPreviewPath[] = [];
  let notAFile: PreviewRoot | null = null;
  let escaped: PreviewRoot | null = null;
  for (const root of roots) {
    const lexical = path.resolve(root.root, value);
    if (!within(lexical, root.root)) {
      escaped ??= root;
      continue;
    }
    const real = await realpathOrNull(lexical);
    if (!real) continue;
    const realRoot = (await realpathOrNull(root.root)) ?? root.root;
    if (!within(real, realRoot)) {
      escaped ??= root;
      continue;
    }
    try {
      const stat = await fs.stat(real);
      if (!stat.isFile() && !stat.isDirectory()) {
        notAFile ??= root;
        continue;
      }
    } catch {
      continue;
    }
    candidates.push({ root, realPath: real, displayRoot: realRoot });
  }

  if (candidates.length === 0) {
    if (escaped) {
      return {
        error: error(
          'OUTSIDE_ROOT',
          `路径逃出允许读取的工作区：${value}`,
          candidatesOf(knownWorkspaces, roots)
        ),
        workspace: escaped
      };
    }
    if (notAFile) {
      return {
        error: error('NOT_A_FILE', `当前预览仅支持目录、源码、文本与 Markdown：${value}`),
        workspace: notAFile
      };
    }
    return {
      error: error(
        'NOT_FOUND',
        `在归属工程里没有找到这个文件：${value}`,
        candidatesOf(knownWorkspaces, roots)
      )
    };
  }

  const selected = candidates.find(item => item.root.kind === 'selected');
  if (selected) return selected;
  const worktree = candidates.find(item => item.root.kind === 'worktree');
  if (worktree) return worktree;
  if (candidates.length === 1) return candidates[0];

  return {
    error: error(
      'AMBIGUOUS_WORKSPACE',
      `相对路径在多个工程里都存在，请选择工程：${value}`,
      candidates.map(item => rootCandidate(item.root))
    )
  };
}

function normalizedTarget(input: FilePreviewInput): { start?: number; end?: number } {
  if (!input.line) return {};
  const start = input.line;
  const end = Math.max(start, input.endLine ?? start);
  return { start, end };
}

function lineWindow(
  totalLines: number,
  target: { start?: number; end?: number },
  size: number
): { startLine: number; endLine: number; truncated: boolean } {
  if (totalLines <= 0) return { startLine: 1, endLine: 0, truncated: false };
  if (!target.start && size <= MAX_FULL_BYTES && totalLines <= MAX_FULL_LINES) {
    return { startLine: 1, endLine: totalLines, truncated: false };
  }
  if (!target.start) {
    return { startLine: 1, endLine: Math.min(totalLines, 200), truncated: totalLines > 200 };
  }
  const start = Math.max(1, Math.min(target.start, totalLines) - WINDOW_RADIUS);
  const requestedEnd = Math.min(totalLines, Math.max(target.end ?? target.start, target.start));
  let end = Math.min(totalLines, Math.max(requestedEnd, target.start) + WINDOW_RADIUS);
  if (end - start + 1 > MAX_WINDOW_LINES) {
    end = Math.min(totalLines, start + MAX_WINDOW_LINES - 1);
  }
  return { startLine: start, endLine: end, truncated: start > 1 || end < totalLines };
}

function windowTargetFields(
  target: { start?: number; end?: number },
  totalLines: number
): Pick<FilePreviewView, 'targetLine' | 'targetEndLine' | 'lineOutOfRange'> {
  if (!target.start) return {};
  const outOfRange = target.start > totalLines || (target.end ?? target.start) > totalLines;
  return {
    ...(target.start <= totalLines ? { targetLine: target.start } : {}),
    ...(target.end !== undefined && target.end <= totalLines ? { targetEndLine: target.end } : {}),
    ...(outOfRange ? { lineOutOfRange: true } : {})
  };
}

function sliceLines(lines: readonly string[], startLine: number, endLine: number): FilePreviewLine[] {
  if (endLine < startLine) return [];
  return lines.slice(startLine - 1, endLine).map((text, index) => ({
    number: startLine + index,
    text: text.replace(/\r$/u, '')
  }));
}

function splitLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function kindOf(file: string): FilePreviewKind {
  const extension = path.extname(file).toLowerCase();
  if (MARKDOWN_EXTENSIONS.has(extension)) return 'markdown';
  if (SOURCE_EXTENSIONS.has(extension)) return 'source';
  if (IMAGE_MIME[extension]) return 'image';
  return 'text';
}

function looksBinary(buffer: Buffer): boolean {
  if (buffer.length === 0) return false;
  const sample = buffer.subarray(0, Math.min(buffer.length, BINARY_SAMPLE_BYTES));
  let suspicious = 0;
  for (const byte of sample) {
    if (byte === 0) return true;
    if (byte === 9 || byte === 10 || byte === 13) continue;
    if (byte < 7 || (byte > 13 && byte < 32)) suspicious += 1;
  }
  return suspicious / sample.length > 0.05;
}

async function readSample(file: string, bytes: number): Promise<Buffer> {
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function readLargeLines(
  file: string,
  target: { start?: number; end?: number }
): Promise<{ lines: FilePreviewLine[]; startLine: number; endLine: number; totalLines: number }> {
  const from = target.start ? Math.max(1, target.start - WINDOW_RADIUS) : 1;
  const requestedTo = target.start
    ? Math.max(target.end ?? target.start, target.start) + WINDOW_RADIUS
    : 200;
  const to = Math.min(requestedTo, from + MAX_WINDOW_LINES - 1);
  const kept: FilePreviewLine[] = [];
  const tail: FilePreviewLine[] = [];
  let total = 0;
  const stream = createReadStream(file, { encoding: 'utf8' });
  const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const text of reader) {
    total += 1;
    const line = { number: total, text };
    if (total >= from && total <= to) kept.push(line);
    tail.push(line);
    if (tail.length > MAX_WINDOW_LINES) tail.shift();
  }
  if (kept.length === 0 && total > 0) {
    // 目标行超出文件末尾时仍然给用户看文件：保留最后一段，并标 lineOutOfRange。
    kept.push(...tail);
  }
  return {
    lines: kept,
    startLine: kept[0]?.number ?? 1,
    endLine: kept[kept.length - 1]?.number ?? 0,
    totalLines: total
  };
}

function historyOf(expected: string, actual: string): FilePreviewHistory {
  const stale = expected.toLowerCase() !== actual.toLowerCase();
  return {
    stale,
    expectedSha256: expected.toLowerCase(),
    actualSha256: actual,
    ...(stale ? { message: '文件内容已变化，证据里的原行号可能偏移' } : {})
  };
}

function failure(
  input: FilePreviewInput,
  issue: FilePreviewError,
  workspace?: PreviewRoot
): FilePreviewView {
  return {
    ok: false,
    requestedPath: input.path,
    displayPath: input.path,
    name: path.basename(input.path) || input.path,
    ...(workspace
      ? { workspaceRoot: workspace.root, workspaceName: workspace.name }
      : {}),
    error: issue
  };
}

function error(
  code: FilePreviewErrorCode,
  message: string,
  candidates?: FilePreviewWorkspaceCandidate[]
): FilePreviewError {
  return { code, message, ...(candidates && candidates.length > 0 ? { candidates } : {}) };
}

function candidatesOf(
  known: readonly PreviewWorkspaceRecord[],
  roots: readonly PreviewRoot[]
): FilePreviewWorkspaceCandidate[] {
  const candidates: FilePreviewWorkspaceCandidate[] = [];
  const seen = new Set<string>();
  const push = (candidate: FilePreviewWorkspaceCandidate): void => {
    const root = path.resolve(candidate.root);
    if (seen.has(root)) return;
    seen.add(root);
    candidates.push({ ...candidate, root });
  };
  for (const workspace of known) {
    push({
      ...(workspace.workspaceId ? { workspaceId: workspace.workspaceId } : {}),
      name: workspace.name,
      root: workspace.root
    });
  }
  for (const root of roots) push(rootCandidate(root));
  return candidates;
}

function rootCandidate(root: PreviewRoot): FilePreviewWorkspaceCandidate {
  return {
    ...(root.workspaceId ? { workspaceId: root.workspaceId } : {}),
    name: root.name,
    root: root.root
  };
}

async function realpathOrNull(file: string): Promise<string | null> {
  try {
    return await fs.realpath(file);
  } catch {
    return null;
  }
}

function within(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}
