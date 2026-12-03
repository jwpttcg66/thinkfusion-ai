/**
 * 应用内目标物预览窗口。
 *
 * 只读真实磁盘内容：主进程按任务工作区解析路径并返回文本/图片/目录，
 * 读不到就显示真实原因。这里不生成摘要，不把模型输出当文件内容。
 */

import React, { useEffect, useState } from 'react';
import type { ArtifactPreviewView } from '../../../shared/artifact-preview';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function diffText(diff: NonNullable<ArtifactPreviewView['diff']>): string {
  if (diff.patch) return diff.patch;
  if (diff.before !== undefined || diff.after !== undefined) {
    return [
      diff.before !== undefined ? `改之前\n${diff.before}` : '',
      diff.after !== undefined ? `改之后\n${diff.after}` : ''
    ].filter(Boolean).join('\n\n');
  }
  return '';
}

export function ArtifactPreview(props: {
  path: string;
  taskId?: string;
  workspaceRoot?: string;
  onClose: () => void;
}) {
  const [view, setView] = useState<ArtifactPreviewView | null>(null);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');

  useEffect(() => {
    let live = true;
    setView(null);
    setError('');
    setActionError('');
    const input = {
      path: props.path,
      ...(props.taskId ? { taskId: props.taskId } : {}),
      ...(props.workspaceRoot ? { workspaceRoot: props.workspaceRoot } : {})
    };
    window.agentAPI.previewArtifact(input)
      .then(result => { if (live) setView(result); })
      .catch(cause => { if (live) setError(errorText(cause)); });
    return () => { live = false; };
  }, [props.path, props.taskId, props.workspaceRoot]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') props.onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props.onClose]);

  async function act(kind: 'reveal' | 'open'): Promise<void> {
    setActionError('');
    const input = {
      path: props.path,
      ...(props.taskId ? { taskId: props.taskId } : {}),
      ...(props.workspaceRoot ? { workspaceRoot: props.workspaceRoot } : {})
    };
    try {
      const result = kind === 'reveal'
        ? await window.agentAPI.revealArtifact(input)
        : await window.agentAPI.openArtifact(input);
      if (!result.ok) setActionError(result.error ?? '没有成功打开目标物');
    } catch (cause) {
      setActionError(errorText(cause));
    }
  }

  const shown = view ?? {
    path: props.path,
    displayPath: props.path,
    name: props.path.split(/[\\/]/u).filter(Boolean).slice(-1)[0] ?? props.path,
    kind: 'binary' as const
  };
  const patch = view?.diff ? diffText(view.diff) : '';

  return (
    <div className="artifact-preview-backdrop" role="presentation" onMouseDown={event => {
      if (event.target === event.currentTarget) props.onClose();
    }}>
      <section className="artifact-preview" role="dialog" aria-modal="true" aria-label="目标物预览">
        <header className="artifact-preview-head">
          <div>
            <h3>目标物预览</h3>
            <p className="artifact-preview-path" title={shown.path}>
              {shown.displayPath}
              {shown.displayPath !== shown.path ? <span className="muted"> · {shown.path}</span> : null}
            </p>
          </div>
          <button type="button" className="icon-button" aria-label="关闭预览" onClick={props.onClose}>✕</button>
        </header>
        <div className="artifact-preview-meta">
          <span className="badge">{shown.kind === 'image' ? '图片' : shown.kind === 'directory' ? '目录' : shown.kind === 'text' ? '文本' : '文件'}</span>
          {typeof shown.size === 'number' ? <span className="muted">{String(shown.size)} 字节</span> : null}
          {shown.truncated ? <span className="muted">内容已截断，完整文件请用默认应用打开</span> : null}
        </div>
        <div className="artifact-preview-body">
          {error ? <p className="error">{error}</p> : null}
          {view?.reason ? <p className="error">{view.reason}</p> : null}
          {view?.kind === 'image' && view.dataUrl ? (
            <img className="artifact-preview-image" src={view.dataUrl} alt={shown.name} />
          ) : null}
          {patch ? (
            <div className="artifact-preview-diff">
              <h4>真实改动</h4>
              <pre>{patch}</pre>
            </div>
          ) : null}
          {view?.kind === 'text' && view.content !== undefined ? (
            <pre className="artifact-preview-text">{view.content}</pre>
          ) : null}
          {view?.kind === 'directory' && view.entries ? (
            <ul className="artifact-preview-entries">
              {view.entries.map(entry => <li key={entry}><code>{entry}</code></li>)}
            </ul>
          ) : null}
          {!view && !error ? <p className="muted">正在从磁盘读取目标物…</p> : null}
        </div>
        <footer className="artifact-preview-actions">
          <button type="button" onClick={() => void act('reveal')}>在 Finder 中显示</button>
          <button type="button" onClick={() => void act('open')}>用默认应用打开</button>
          <button type="button" className="primary" onClick={props.onClose}>关闭</button>
          {actionError ? <span className="error">{actionError}</span> : null}
        </footer>
      </section>
    </div>
  );
}
