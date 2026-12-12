/**
 * 工程文件预览：右侧只读侧栏 + 全局打开入口。
 *
 * 内容只来自主进程 `readFilePreview`；这里不做路径拼接、不读本地文件。
 * 快速连点用请求序号只保留最后一次响应；打开前记住焦点，关闭后还给原链接。
 */

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import type {
  FilePreviewInput,
  FilePreviewMode,
  FilePreviewView,
  FilePreviewWorkspaceCandidate
} from '../../../shared/file-preview';
import { defaultFilePreviewMode } from '../../../shared/file-preview';
import { MarkdownBody } from './MarkdownBody';

interface FilePreviewController {
  open: (input: FilePreviewInput) => void;
  close: () => void;
  isOpen: boolean;
  show: () => void;
  hide: () => void;
}

interface FilePreviewScopeValue {
  taskId?: string;
  conversationId?: string;
  workspaceRoot?: string;
  source?: string;
}

const ControllerContext = createContext<FilePreviewController | null>(null);
const ScopeContext = createContext<FilePreviewScopeValue>({});

export function useFilePreview(): FilePreviewController | null {
  return useContext(ControllerContext);
}

export function useFilePreviewScope(): FilePreviewScopeValue {
  return useContext(ScopeContext);
}

/** 给一段正文/卡片声明归属；嵌套时子作用域覆盖父作用域。 */
export function FilePreviewScope(props: FilePreviewScopeValue & { children: React.ReactNode }) {
  const parent = useContext(ScopeContext);
  const value = useMemo<FilePreviewScopeValue>(
    () => ({
      ...parent,
      ...(props.taskId ? { taskId: props.taskId } : {}),
      ...(props.conversationId ? { conversationId: props.conversationId } : {}),
      ...(props.workspaceRoot ? { workspaceRoot: props.workspaceRoot } : {}),
      ...(props.source ? { source: props.source } : {})
    }),
    [parent, props.taskId, props.conversationId, props.workspaceRoot, props.source]
  );
  return <ScopeContext.Provider value={value}>{props.children}</ScopeContext.Provider>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeInput(input: FilePreviewInput): FilePreviewInput {
  const line = input.line && input.line > 0 ? Math.floor(input.line) : undefined;
  const endLine = input.endLine && input.endLine > 0 ? Math.floor(input.endLine) : line;
  return {
    path: input.path,
    ...(input.source ? { source: input.source } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.conversationId ? { conversationId: input.conversationId } : {}),
    ...(input.evidenceId ? { evidenceId: input.evidenceId } : {}),
    ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
    ...(line ? { line } : {}),
    ...(line && endLine && endLine > line ? { endLine } : {}),
    ...(input.expectedSha256 ? { expectedSha256: input.expectedSha256 } : {})
  };
}

export function FilePreviewProvider(props: { children: React.ReactNode }) {
  const [isOpen, setIsOpen] = useState(false);
  const [input, setInput] = useState<FilePreviewInput | null>(null);
  const [view, setView] = useState<FilePreviewView | null>(null);
  const [loading, setLoading] = useState(false);
  const [transportError, setTransportError] = useState('');
  const requestRef = useRef<FilePreviewInput | null>(null);
  const seqRef = useRef(0);
  const backStack = useRef<FilePreviewInput[]>([]);
  const forwardStack = useRef<FilePreviewInput[]>([]);
  const lastFocus = useRef<HTMLElement | null>(null);
  const paneWasOpen = useRef(false);

  const load = useCallback((next: FilePreviewInput, push: boolean) => {
    const normalized = normalizeInput(next);
    if (push && requestRef.current) {
      backStack.current.push(requestRef.current);
      forwardStack.current = [];
    }
    requestRef.current = normalized;
    const seq = ++seqRef.current;
    setInput(normalized);
    setView(null);
    setTransportError('');
    setLoading(true);
    window.agentAPI.readFilePreview(normalized)
      .then(result => {
        if (seq !== seqRef.current) return;
        setView(result);
        setLoading(false);
      })
      .catch(error => {
        if (seq !== seqRef.current) return;
        setTransportError(errorText(error));
        setLoading(false);
      });
  }, []);

  const open = useCallback((next: FilePreviewInput) => {
    if (!isOpen) {
      lastFocus.current = document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    }
    setIsOpen(true);
    load(next, true);
  }, [isOpen, load]);

  const close = useCallback(() => {
    setIsOpen(false);
    seqRef.current += 1;
    requestRef.current = null;
    backStack.current = [];
    forwardStack.current = [];
    setInput(null);
    setView(null);
    setLoading(false);
    setTransportError('');
    const target = lastFocus.current;
    lastFocus.current = null;
    // 等面板卸载后再还焦点，避免焦点落到即将被移除的节点上。
    window.setTimeout(() => target?.focus(), 0);
  }, []);

  const back = useCallback(() => {
    const previous = backStack.current.pop();
    if (!previous) return;
    if (requestRef.current) forwardStack.current.push(requestRef.current);
    load(previous, false);
  }, [load]);

  const forward = useCallback(() => {
    const next = forwardStack.current.pop();
    if (!next) return;
    if (requestRef.current) backStack.current.push(requestRef.current);
    load(next, false);
  }, [load]);

  const show = useCallback(() => setIsOpen(true), []);
  const hide = useCallback(() => {
    lastFocus.current = null;
    setIsOpen(false);
  }, []);
  useEffect(() => {
    if (isOpen === paneWasOpen.current) return;
    paneWasOpen.current = isOpen;
    void window.agentAPI.setFilePreviewPane(isOpen).catch(() => undefined);
    return undefined;
  }, [isOpen]);

  useEffect(() => () => {
    if (paneWasOpen.current) void window.agentAPI.setFilePreviewPane(false).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, close]);

  // 切换会话/任务时关闭预览：旧会话的待返回结果不能再落在新会话上。
  useEffect(() => {
    const onSessionChange = () => {
      if (requestRef.current) close();
    };
    window.addEventListener('thinkfusion:session-change', onSessionChange);
    return () => window.removeEventListener('thinkfusion:session-change', onSessionChange);
  }, [close]);

  const controller = useMemo<FilePreviewController>(
    () => ({ open, close, isOpen, show, hide }),
    [open, close, isOpen, show, hide]
  );

  return (
    <ControllerContext.Provider value={controller}>
      {props.children}
      {isOpen && (input ? (
        <FilePreviewPane
          input={input}
          view={view}
          loading={loading}
          transportError={transportError}
          canBack={backStack.current.length > 0}
          canForward={forwardStack.current.length > 0}
          onClose={close}
          onBack={back}
          onForward={forward}
          onOpenChild={path => load({
            path,
            taskId: input.taskId,
            conversationId: input.conversationId,
            workspaceRoot: input.workspaceRoot,
            source: input.source
          }, true)}
          onRetry={workspaceRoot => load({ ...input, workspaceRoot }, false)}
        />
      ) : (
        <aside className="file-preview-pane" aria-label="工程文件预览">
          <p className="file-preview-empty">选择文件链接以预览。</p>
        </aside>
      ))}
    </ControllerContext.Provider>
  );
}

const SOURCE_LABELS: Record<string, string> = {
  body: '正文引用',
  evidence: '工程证据',
  deliverable: '交付文件',
  collaboration: '协作结果',
  output: '输出页',
  task: '任务结论',
  history: '历史任务'
};

function FilePreviewPane(props: {
  input: FilePreviewInput;
  view: FilePreviewView | null;
  loading: boolean;
  transportError: string;
  canBack: boolean;
  canForward: boolean;
  onClose: () => void;
  onBack: () => void;
  onForward: () => void;
  onOpenChild: (path: string) => void;
  onRetry: (workspaceRoot: string) => void;
}) {
  const [copied, setCopied] = useState('');
  const [actionError, setActionError] = useState('');
  const [markdownMode, setMarkdownMode] = useState<FilePreviewMode>('source');
  const targetRef = useRef<HTMLDivElement | null>(null);

  const shown = props.view ?? {
    ok: true,
    requestedPath: props.input.path,
    displayPath: props.input.path,
    name: props.input.path.split(/[\\/]/u).filter(Boolean).slice(-1)[0] ?? props.input.path
  };
  const requestedLine = props.input.line;
  const workspaceCandidates = props.view?.error?.candidates ?? [];
  const isMarkdown = props.view?.ok === true && props.view.kind === 'markdown';
  const lineRange = requestedLine
    ? props.input.endLine && props.input.endLine > requestedLine
      ? `${String(requestedLine)}-${String(props.input.endLine)} 行`
      : `${String(requestedLine)} 行`
    : '';

  useEffect(() => {
    // Markdown 默认按排版阅读；需要看行号/目标行时再切「源码」。
    setMarkdownMode(defaultFilePreviewMode(props.view?.ok ? props.view.kind : undefined));
  }, [isMarkdown, props.input.path]);

  useEffect(() => {
    if (props.loading || !props.view?.ok) return;
    const node = targetRef.current;
    if (!node) return;
    const frame = window.requestAnimationFrame(() => {
      node.scrollIntoView({ block: 'center' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [props.loading, props.view, props.input.path, props.input.line]);

  const copyPath = async () => {
    setActionError('');
    try {
      const result = await window.agentAPI.copyFilePath(
        props.view?.resolvedPath ?? props.input.path
      );
      if (!result.ok) {
        setActionError('没有复制成功');
        return;
      }
      setCopied('已复制');
      window.setTimeout(() => setCopied(''), 1600);
    } catch (error) {
      setActionError(errorText(error));
    }
  };

  const kindLabel = shown.kind === 'directory'
    ? '目录'
    : shown.kind === 'image'
    ? '图片'
    : shown.kind === 'markdown'
    ? 'Markdown'
    : shown.kind === 'source'
      ? '源码'
      : shown.kind === 'text'
        ? '文本'
        : '文件';

  return (
    <aside className="file-preview-pane" aria-label="工程文件预览">
      <div className="file-preview-bar">
        <button
          type="button"
          className="file-preview-icon-btn"
          onClick={props.onClose}
          title="返回会话"
          aria-label="返回会话"
        >
          ←
        </button>
        <span className="file-preview-bar-name" title={shown.displayPath}>{shown.name}</span>
        <span className="file-preview-bar-path" title={shown.displayPath}>{shown.displayPath}</span>
        {lineRange ? <span className="file-preview-line-badge">{lineRange}</span> : null}
        <button
          type="button"
          className="file-preview-icon-btn"
          onClick={props.onBack}
          disabled={!props.canBack}
          title="上一个引用"
          aria-label="上一个引用"
        >
          ‹
        </button>
        <button
          type="button"
          className="file-preview-icon-btn"
          onClick={props.onForward}
          disabled={!props.canForward}
          title="下一个引用"
          aria-label="下一个引用"
        >
          ›
        </button>
        <button
          type="button"
          className="file-preview-icon-btn"
          onClick={() => void copyPath()}
          title="复制路径"
          aria-label="复制路径"
        >
          ⧉
        </button>
        <button
          type="button"
          className="file-preview-icon-btn"
          onClick={props.onClose}
          title="关闭预览"
          aria-label="关闭预览"
        >
          ✕
        </button>
      </div>

      <section className="file-preview-content">
        <header className="file-preview-head">
          <div>
            <h3>{shown.name}</h3>
            <p className="file-preview-path" title={shown.displayPath}>{shown.displayPath}</p>
          </div>
          <div className="file-preview-meta">
            {props.input.source ? (
              <span className="badge">{SOURCE_LABELS[props.input.source] ?? props.input.source}</span>
            ) : null}
            {shown.kind ? <span className="badge">{kindLabel}</span> : null}
            {isMarkdown ? (
              <span className="file-preview-mode" role="group" aria-label="Markdown 预览方式">
                <button
                  type="button"
                  className={markdownMode === 'rendered' ? 'is-active' : ''}
                  onClick={() => setMarkdownMode('rendered')}
                >
                  渲染
                </button>
                <button
                  type="button"
                  className={markdownMode === 'source' ? 'is-active' : ''}
                  onClick={() => setMarkdownMode('source')}
                >
                  源码
                </button>
              </span>
            ) : null}
            {shown.workspaceName ? <span className="muted">{shown.workspaceName}</span> : null}
            {typeof shown.size === 'number' ? <span className="muted">{shown.size} 字节</span> : null}
            {typeof shown.totalLines === 'number' ? <span className="muted">{shown.totalLines} 行</span> : null}
            {copied ? <span className="file-preview-copied">{copied}</span> : null}
            {actionError ? <span className="error">{actionError}</span> : null}
          </div>
        </header>

        <div className="file-preview-status">
          {props.view?.truncated ? (
            <span className="warn-note">只显示目标附近的片段，行号仍是文件里的真实行号。</span>
          ) : null}
          {props.view?.lineOutOfRange ? (
            <span className="warn-note">请求的行号超出文件范围，无法定位到原行。</span>
          ) : null}
          {props.view?.history?.stale === true ? (
            <span className="warn-note">{props.view.history.message ?? '文件已变化，原行号可能偏移。'}</span>
          ) : null}
          {props.view?.history?.stale === null ? (
            <span className="muted">{props.view.history.message ?? '无法判断文件是否变化。'}</span>
          ) : null}
          {isMarkdown && markdownMode === 'rendered' && props.view?.targetLine ? (
            <span className="muted">
              已定位第 {String(props.view.targetLine)} 行；切换到「源码」可看行号与高亮。
            </span>
          ) : null}
        </div>

        <div className="file-preview-body">
          {props.loading ? <p className="muted">正在从磁盘读取…</p> : null}
          {props.transportError ? <p className="error">{props.transportError}</p> : null}
          {!props.loading && props.view && !props.view.ok ? (
            <FailedView
              view={props.view}
              candidates={workspaceCandidates}
              onRetry={props.onRetry}
            />
          ) : null}
          {!props.loading && props.view?.ok ? (
            props.view.directory ? (
              <>
                {props.view.directory.entries.length > 0 ? (
                  <ul className="file-preview-directory" aria-label="目录内容">
                    {props.view.directory.entries.map(item => (
                      <li key={item.name}>
                        <button
                          type="button"
                          disabled={item.kind === 'symlink' || item.kind === 'special'}
                          onClick={() => props.onOpenChild(item.path)}
                        >
                          <span>{item.name}</span>
                          <small>{item.kind === 'directory' ? '目录 ›' : item.kind === 'file' ? '文件' : item.kind === 'symlink' ? '符号链接' : '特殊文件'}</small>
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : <p className="muted">目录为空。</p>}
                {props.view.directory.truncated && <p className="muted">仅显示这次读取的前 {props.view.directory.entries.length} 项。</p>}
              </>
            ) : props.view.image ? (
              <div className="file-preview-image-wrap">
                <img
                  className="file-preview-image"
                  src={`data:${props.view.image.mimeType};base64,${props.view.image.base64}`}
                  alt={props.view.name}
                />
                <p className="muted">
                  {props.view.image.mimeType} · {props.view.size ?? 0} 字节
                  {props.view.sha256 ? ` · sha256 ${props.view.sha256.slice(0, 12)}` : ''}
                </p>
              </div>
            ) : props.view.lines && props.view.lines.length > 0 ? (
              isMarkdown && markdownMode === 'rendered' ? (
                <div className="file-preview-markdown">
                  <FilePreviewScope
                    taskId={props.input.taskId}
                    conversationId={props.input.conversationId}
                    source="body"
                  >
                    <MarkdownBody text={props.view.lines.map(line => line.text).join('\n')} />
                  </FilePreviewScope>
                </div>
              ) : (
                <div className="file-preview-code" role="region" aria-label="文件内容">
                  {props.view.lines.map(line => {
                    const target = isTargetLine(line.number, props.view);
                    return (
                      <div
                        key={line.number}
                        ref={target ? targetRef : undefined}
                        className={`file-preview-line${target ? ' is-target' : ''}`}
                        data-line={line.number}
                      >
                        <span className="file-preview-ln">{line.number}</span>
                        <span className="file-preview-text">{line.text === '' ? ' ' : line.text}</span>
                      </div>
                    );
                  })}
                </div>
              )
            ) : (
              <p className="muted">文件是空的。</p>
            )
          ) : null}
        </div>
      </section>
    </aside>
  );
}

function isTargetLine(number: number, view: FilePreviewView | null): boolean {
  if (!view?.targetLine) return false;
  const end = view.targetEndLine ?? view.targetLine;
  return number >= view.targetLine && number <= end;
}

function FailedView(props: {
  view: FilePreviewView;
  candidates: readonly FilePreviewWorkspaceCandidate[];
  onRetry: (workspaceRoot: string) => void;
}) {
  const code = props.view.error?.code ?? 'READ_FAILED';
  return (
    <div className="file-preview-failure">
      <p className="file-preview-failure-title">
        {code === 'UNAUTHORIZED'
          ? '这个引用属于另一个工程'
          : code === 'AMBIGUOUS_WORKSPACE'
            ? '需要选择工程'
            : code === 'OUTSIDE_ROOT'
              ? '路径不在允许读取的范围内'
              : '打不开这个文件'}
      </p>
      <p className="file-preview-path" title={props.view.requestedPath}>{props.view.requestedPath}</p>
      <p className="error">{props.view.error?.message ?? '没有可用的预览结果'}</p>
      {props.candidates.length > 0 ? (
        <div className="file-preview-candidates">
          <p className="muted">选择工程后重试原引用（保留行号）：</p>
          <ul>
            {props.candidates.map(candidate => (
              <li key={`${candidate.root}:${candidate.name}`}>
                <button type="button" onClick={() => props.onRetry(candidate.root)}>
                  {candidate.name}
                  <span className="muted">{candidate.root}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
