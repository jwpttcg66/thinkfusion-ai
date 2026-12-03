/**
 * 右侧目标物预览面板。
 *
 * 像 OpenCode 一样占用右边窗口，而不是弹窗：顶部条显示文件名与完整路径，
 * 内容区只渲染当前目标物的真实磁盘内容。Markdown 走富文本渲染，
 * 其余按文本/图片/目录显示；内容来自主进程，读不到就如实报错。
 */

import React, { useEffect, useState } from 'react';
import { artifactDisplayPath, type ArtifactPreviewView } from '../../../shared/artifact-preview';
import { MarkdownBody } from './MarkdownBody';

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
  /** 本次任务的最终产物清单；只列这些真实路径，不做工程目录树。 */
  paths?: readonly string[];
  onSelect?: (path: string) => void;
  onClose: () => void;
}) {
  const [view, setView] = useState<ArtifactPreviewView | null>(null);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');

  useEffect(() => {
    void window.agentAPI.setArtifactPane(true).catch(() => undefined);
    return () => { void window.agentAPI.setArtifactPane(false).catch(() => undefined); };
  }, []);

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
    displayPath: artifactDisplayPath(props.path, props.workspaceRoot),
    name: props.path.split(/[\\/]/u).filter(Boolean).slice(-1)[0] ?? props.path,
    kind: 'binary' as const
  };
  const patch = view?.diff ? diffText(view.diff) : '';
  const isMarkdown = /\.md$/i.test(shown.name);
  const artifacts = [...new Set(props.paths?.length ? props.paths : [props.path])];

  return (
    <aside className="artifact-preview-pane" aria-label="目标物预览">
      <div className="artifact-preview-bar">
        <span className="page-dot ok" aria-hidden="true" />
        <span className="artifact-preview-bar-name">{shown.name}</span>
        <span className="artifact-preview-bar-path" title={shown.path}>{shown.displayPath}</span>
        <button type="button" className="artifact-preview-close" aria-label="关闭目标物预览" onClick={props.onClose}>✕</button>
      </div>
      <div className="artifact-preview-main">
        <nav className="artifact-preview-artifacts" aria-label="最终产物">
          <div className="artifact-preview-artifacts-head">最终产物（{String(artifacts.length)}）</div>
          <ul>
            {artifacts.map(path => (
              <li key={path}>
                <button
                  type="button"
                  className={path === props.path ? 'active' : ''}
                  title={path}
                  onClick={() => props.onSelect?.(path)}
                >
                  {artifactDisplayPath(path, props.workspaceRoot)}
                </button>
              </li>
            ))}
          </ul>
        </nav>
        <section className="artifact-preview-content">
        <header className="artifact-preview-head">
          <h3>{shown.name}</h3>
          <p className="artifact-preview-path" title={shown.path}>{shown.path}</p>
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
            isMarkdown
              ? <MarkdownBody text={view.content} />
              : <pre className="artifact-preview-text">{view.content}</pre>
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
          {actionError ? <span className="error">{actionError}</span> : null}
        </footer>
        </section>
      </div>
    </aside>
  );
}
