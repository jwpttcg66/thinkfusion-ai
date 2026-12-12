import React from 'react';
import { artifactDisplayPath } from '../../../shared/artifact-path';
import { useFilePreview, useFilePreviewScope } from './FilePreview';

/**
 * 目标物/路径链接。
 *
 * 路径仍按工作区显示相对形式；点击后交给统一预览控制器，由主进程按任务/
 * 会话归属解析并读取。没有预览控制器（例如隔离渲染测试）时退回纯展示。
 */
export function ArtifactLink(props: {
  path: string;
  workspaceRoot?: string | null;
  className?: string;
  title?: string;
  /** 1-based 起始行；证据链接会带。 */
  line?: number;
  endLine?: number;
  /** 证据里的整文件 sha256，用于提示文件已变化。 */
  expectedSha256?: string;
  /** 入口来源，只用于预览头标注。 */
  source?: string;
  taskId?: string;
  conversationId?: string;
}) {
  const preview = useFilePreview();
  const scope = useFilePreviewScope();
  const display = artifactDisplayPath(props.path, props.workspaceRoot);
  const className = `artifact-link${props.className ? ` ${props.className}` : ''}`;
  const title = props.title ?? props.path;

  if (!preview) {
    return <span className={className} title={title}>{display}</span>;
  }

  return (
    <button
      type="button"
      className={className}
      title={props.line ? `${title}:${String(props.line)}` : title}
      onClick={() => preview.open({
        path: props.path,
        ...(props.source ?? scope.source ? { source: props.source ?? scope.source } : {}),
        ...(props.taskId ?? scope.taskId ? { taskId: props.taskId ?? scope.taskId } : {}),
        ...(props.conversationId ?? scope.conversationId
          ? { conversationId: props.conversationId ?? scope.conversationId }
          : {}),
        ...(props.line ? { line: props.line } : {}),
        ...(props.endLine && props.endLine !== props.line ? { endLine: props.endLine } : {}),
        ...(props.expectedSha256 ? { expectedSha256: props.expectedSha256 } : {})
      })}
    >
      {display}
    </button>
  );
}
