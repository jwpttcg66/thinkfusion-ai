/**
 * 工程文件预览的共享契约与纯解析规则。
 *
 * 预览只读真实磁盘内容；渲染层提交的是「来源 + 路径 + 可选行号」，
 * 真正的根目录归属与越界判断在主进程完成。这里只放类型、schema 和
 * 不依赖文件系统的 Markdown 本地链接解析，测试可以直接跑。
 */

import { z } from 'zod';

export const FilePreviewInputSchema = z
  .object({
    /** 链接或证据里的原始路径；完整路径、相对路径都可能是。 */
    path: z.string().min(1).max(2000),
    /** 正文 / 证据 / 结论 / 协作结果 / 输出页 / 历史任务。 */
    source: z.string().min(1).max(40).optional(),
    /** 任务归属：优先按这个任务的工作树、再按工作区解析。 */
    taskId: z.string().min(1).max(120).optional(),
    /** 没有 taskId 时按会话归属解析。 */
    conversationId: z.string().min(1).max(120).optional(),
    /** 证据 id（可选，只用于追溯，不参与路径解析）。 */
    evidenceId: z.string().min(1).max(160).optional(),
    /**
     * 用户显式选择的工作区。主进程只接受已知工作区里的根，
     * 渲染层不能靠它把读取范围扩到任意目录。
     */
    workspaceRoot: z.string().min(1).max(2000).optional(),
    /** 1-based 起始行。 */
    line: z.number().int().min(1).max(10_000_000).optional(),
    /** 1-based 结束行；缺省等同起始行。 */
    endLine: z.number().int().min(1).max(10_000_000).optional(),
    /** 证据里的整文件 sha256；用于提示文件已变化、原行号可能偏移。 */
    expectedSha256: z.string().regex(/^[a-f0-9]{64}$/i).optional()
  })
  .strict();

export type FilePreviewInput = z.infer<typeof FilePreviewInputSchema>;

export type FilePreviewErrorCode =
  | 'TASK_NOT_FOUND'
  | 'CONVERSATION_NOT_FOUND'
  | 'AMBIGUOUS_WORKSPACE'
  | 'UNAUTHORIZED'
  | 'OUTSIDE_ROOT'
  | 'WORKSPACE_UNAVAILABLE'
  | 'WORKTREE_UNAVAILABLE'
  | 'NOT_FOUND'
  | 'NOT_A_FILE'
  | 'UNSUPPORTED'
  | 'TOO_LARGE'
  | 'READ_FAILED'
  | 'INVALID_REQUEST';

export interface FilePreviewWorkspaceCandidate {
  workspaceId?: string;
  name: string;
  root: string;
}

export interface FilePreviewError {
  code: FilePreviewErrorCode;
  message: string;
  /** 需要用户选工程时给出可选根；未授权时也可给，便于授权后重试。 */
  candidates?: FilePreviewWorkspaceCandidate[];
}

export interface FilePreviewLine {
  /** 文件里的真实行号（1-based）。 */
  number: number;
  text: string;
}

export type FilePreviewKind = 'source' | 'text' | 'markdown' | 'directory' | 'image';

export interface FilePreviewDirectoryEntry {
  name: string;
  path: string;
  kind: 'directory' | 'file' | 'symlink' | 'special';
}
export type FilePreviewMode = 'source' | 'rendered';

/** Markdown 默认按排版渲染；源码是显式切换项。 */
export function defaultFilePreviewMode(kind?: FilePreviewKind): FilePreviewMode {
  return kind === 'markdown' ? 'rendered' : 'source';
}

export interface FilePreviewHistory {
  /** true=已变化；false=一致；null=文件太大或没有指纹，无法判断。 */
  stale: boolean | null;
  expectedSha256?: string;
  actualSha256?: string;
  message?: string;
}

export interface FilePreviewView {
  ok: boolean;
  /** 调用方原样提交的路径，失败时也要保留。 */
  requestedPath: string;
  /** 真实读到的绝对路径；失败时没有。 */
  resolvedPath?: string;
  /** 相对匹配到的根目录展示；工作区外保留原路径。 */
  displayPath: string;
  name: string;
  /** 匹配到的根目录与名字；失败时也可能有（来自任务/会话归属）。 */
  workspaceRoot?: string;
  workspaceName?: string;
  kind?: FilePreviewKind;
  directory?: { entries: FilePreviewDirectoryEntry[]; truncated: boolean };
  /** 图片预览：主进程读盘后交给渲染层显示；渲染层从不自己读文件。 */
  image?: { mimeType: string; base64: string };
  size?: number;
  mtimeMs?: number;
  sha256?: string;
  /** 只包含实际读取的区间，行号仍是文件里的真实行号。 */
  lines?: FilePreviewLine[];
  startLine?: number;
  endLine?: number;
  totalLines?: number;
  /** 读取区间不是整个文件时为 true。 */
  truncated?: boolean;
  /** 请求定位的行/范围；超出文件时不再给，由 lineOutOfRange 说明。 */
  targetLine?: number;
  targetEndLine?: number;
  lineOutOfRange?: boolean;
  history?: FilePreviewHistory;
  error?: FilePreviewError;
}

/** 一段 Markdown 本地链接解析出的文件引用。 */
export interface LocalFileReference {
  path: string;
  line?: number;
  endLine?: number;
}

export type MarkdownInlinePart =
  | { kind: 'text'; text: string }
  | { kind: 'external'; label: string; href: string }
  | { kind: 'local'; label: string; reference: LocalFileReference };

const EXTERNAL_SCHEME = /^(?:https?|ftp|mailto|tel|data|blob|ws|wss):/i;

/**
 * 把 Markdown 链接目标解析成本地文件引用；HTTP(S)、mailto 等返回 null。
 *
 * 支持：
 * - `src/a.ts`、`/abs/a.ts`、`../a.md`
 * - `src/a.ts:12`、`src/a.ts:12-20`
 * - `src/a.ts#L12`、`src/a.ts#L12-L20`、`#L12C3`
 * - 空格、中文、括号（调用方负责把平衡括号的 target 原样传进来）
 * - `file:///abs/a.ts`
 */
export function parseLocalFileReference(raw: string): LocalFileReference | null {
  let value = raw.trim();
  if (!value) return null;
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1).trim();
  if (!value || value.startsWith('#')) return null;
  if (EXTERNAL_SCHEME.test(value)) return null;

  if (/^file:/i.test(value)) {
    try {
      const url = new URL(value);
      value = `${decodeURIComponent(url.pathname)}${url.hash}`;
    } catch {
      return null;
    }
  } else if (/%[0-9a-f]{2}/i.test(value)) {
    try {
      value = decodeURIComponent(value);
    } catch {
      // 保留原样：% 不是合法转义时也可能是真实文件名。
    }
  }

  let line: number | undefined;
  let endLine: number | undefined;

  const hashRange = /#L(\d+)(?:C\d+)?(?:-L?(\d+))?$/i.exec(value);
  if (hashRange) {
    value = value.slice(0, hashRange.index);
    line = Number(hashRange[1]);
    if (hashRange[2]) endLine = Number(hashRange[2]);
  } else {
    const colonRange = /:(\d+)(?:-(\d+))?$/.exec(value);
    if (colonRange) {
      value = value.slice(0, colonRange.index);
      line = Number(colonRange[1]);
      if (colonRange[2]) endLine = Number(colonRange[2]);
    }
  }

  value = value.trim();
  if (!value) return null;
  const reference: LocalFileReference = { path: value };
  if (line && Number.isInteger(line) && line > 0) {
    reference.line = line;
    if (endLine && Number.isInteger(endLine) && endLine > 0) {
      reference.endLine = Math.max(line, endLine);
    }
  }
  return reference;
}

/**
 * 把一行 Markdown 拆成文本 / 外部链接 / 本地文件链接。
 *
 * 只认 `[label](target)`；代码块由 `shared/markdown.ts` 先分块，调用方不会
 * 把代码块内容送进来。target 允许平衡括号与空格，这样 `docs/a_(b).ts:12`
 * 不会被截断。
 */
export function splitMarkdownLinks(text: string): MarkdownInlinePart[] {
  const parts: MarkdownInlinePart[] = [];
  let plainStart = 0;
  let index = 0;
  while (index < text.length) {
    if (text[index] !== '[') {
      index += 1;
      continue;
    }
    const labelEnd = text.indexOf('](', index + 1);
    if (labelEnd < 0) break;
    let cursor = labelEnd + 2;
    let depth = 1;
    let target = '';
    while (cursor < text.length) {
      const char = text[cursor];
      if (char === '(') {
        depth += 1;
        target += char;
      } else if (char === ')') {
        depth -= 1;
        if (depth === 0) break;
        target += char;
      } else {
        target += char;
      }
      cursor += 1;
    }
    if (depth !== 0) break;
    if (index > plainStart) parts.push({ kind: 'text', text: text.slice(plainStart, index) });
    const label = text.slice(index + 1, labelEnd);
    const href = stripLinkTitle(target.trim());
    if (/^https?:\/\//i.test(href)) {
      parts.push({ kind: 'external', label, href });
    } else {
      const reference = parseLocalFileReference(href);
      if (reference) parts.push({ kind: 'local', label, reference });
      else parts.push({ kind: 'text', text: text.slice(index, cursor + 1) });
    }
    index = cursor + 1;
    plainStart = index;
  }
  if (plainStart < text.length) parts.push({ kind: 'text', text: text.slice(plainStart) });
  return parts;
}

function stripLinkTitle(target: string): string {
  // Markdown 的 `path "title"` / `path 'title'`；路径里成对引号很少见，
  // 只有末尾带引号标题时才剪掉。
  const match = /^(.*?)\s+(?:"[^"]*"|'[^']*')$/.exec(target);
  return match ? match[1] : target;
}
