import React from 'react';
import { artifactDisplayPath } from '../../../shared/artifact-path';

/**
 * 目标物链接样式。
 *
 * 只把路径渲染成链接外观并保留完整路径；预览与打开动作已按用户要求回退，
 * 这里不接任何点击行为，也不调用主进程。
 */
export function ArtifactLink(props: {
  path: string;
  workspaceRoot?: string | null;
  className?: string;
  title?: string;
}) {
  const display = artifactDisplayPath(props.path, props.workspaceRoot);
  return (
    <span
      className={`artifact-link${props.className ? ` ${props.className}` : ''}`}
      title={props.title ?? props.path}
    >
      {display}
    </span>
  );
}
