/**
 * 目标物预览的共享契约与纯路径规则。
 *
 * 对齐本机 DeepSeek Harness / OpenCode 的目标物口径：
 * - 目标物首先是**路径**，不是文件名或一句「已生成」；
 * - 工作区内的路径按工作区相对路径展示，工作区外的保留完整路径；
 * - 预览只从真实磁盘内容来，读不到就如实报错，不拿模型摘要冒充文件内容。
 *
 * 这个文件只放类型与纯函数；文件系统访问在 main/artifact-preview.ts。
 */

import { z } from 'zod';

export const ArtifactPreviewInputSchema = z.object({
  path: z.string().min(1).max(2000),
  taskId: z.string().min(1).max(80).optional(),
  workspaceRoot: z.string().min(1).max(2000).optional()
});

export type ArtifactPreviewInput = z.infer<typeof ArtifactPreviewInputSchema>;

export type ArtifactPreviewKind = 'text' | 'image' | 'directory' | 'binary';

export interface ArtifactPreviewView {
  /** 实际读到的绝对路径；读不到时用调用方给的原值。 */
  path: string;
  /** 工作区内相对路径；工作区外保留原路径。 */
  displayPath: string;
  name: string;
  kind: ArtifactPreviewKind;
  size?: number;
  mime?: string;
  /** 文本文件内容；超限截断时 truncated=true。 */
  content?: string;
  /** 图片 data URL，仅 kind=image 时有。 */
  dataUrl?: string;
  /** 目录列出；仅 kind=directory 时有。 */
  entries?: string[];
  /** 同一路径在本任务里的真实改动，来自执行报告而不是模型描述。 */
  diff?: { before?: string; after?: string; patch?: string };
  truncated?: boolean;
  /** 读不到 / 不在允许范围内 / 太大时的真实原因，不伪造预览。 */
  reason?: string;
}

/** 统一分隔符并去掉末尾斜杠；只用于展示与比较，不改变磁盘路径。 */
function normalizeDisplay(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * 工作区内返回相对路径，工作区外保留原路径。
 *
 * 这是 DSH / OpenCode 的常见口径：用户看的是「相对当前工程」的路径，
 * 而完整路径仍可在标题与预览头里查到。
 */
export function artifactDisplayPath(path: string, root?: string | null): string {
  const value = normalizeDisplay(path.trim());
  const base = root ? normalizeDisplay(root.trim()) : '';
  if (!base || !value) return value;
  if (value === base) return value;
  const prefix = `${base}/`;
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

/** 两条路径是否指向同一目标物：支持绝对/相对两种写法。 */
export function sameArtifactPath(left: string, right: string): boolean {
  const a = normalizeDisplay(left);
  const b = normalizeDisplay(right);
  if (!a || !b) return false;
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}
