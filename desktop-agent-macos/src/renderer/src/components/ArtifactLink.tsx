import React from 'react';
import { artifactDisplayPath } from '../../../shared/artifact-preview';

/**
 * 目标物链接：路径是主体，点击打开应用内预览。
 *
 * 对齐 DSH / OpenCode：显示工作区相对路径（工作区外保留完整路径），
 * title 里始终保留原始完整路径；预览只读真实磁盘内容。
 */
export function ArtifactLink(props: {
  path: string;
  workspaceRoot?: string | null;
  onPreview: (path: string) => void;
  label?: string;
  className?: string;
  title?: string;
}) {
  const display = artifactDisplayPath(props.path, props.workspaceRoot);
  return (
    <button
      type="button"
      className={`artifact-link${props.className ? ` ${props.className}` : ''}`}
      title={props.title ?? props.path}
      aria-label={`预览目标物 ${props.path}`}
      onClick={() => props.onPreview(props.path)}
    >
      <code>{props.label ?? display}</code>
    </button>
  );
}
