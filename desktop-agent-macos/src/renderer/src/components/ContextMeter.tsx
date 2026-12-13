import React, { useEffect, useRef, useState } from 'react';
import type { ContextStateView } from '../../../shared/context-state';

export function formatContextTokens(value: number): string {
  const rounded = Math.max(0, Math.round(value));
  if (rounded >= 1_000_000) {
    return `${(rounded / 1_000_000).toFixed(1).replace(/\.0$/, '')}m`;
  }
  if (rounded >= 100_000) return `${String(Math.round(rounded / 1000))}k`;
  if (rounded >= 1000) return `${(rounded / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(rounded);
}

function formatPercent(ratio: number | null): string | null {
  if (ratio === null || !Number.isFinite(ratio)) return null;
  return `${String(Math.min(100, Math.max(0, Math.round(ratio * 100))))}%`;
}

/**
 * 上下文容量条。
 *
 * 口径：`usedTokens` 与窗口/可用上限独立更新；未知分母只显示 token，不画假百分比。
 * `~` 表示估算值，不是 Provider 计费值。`inline` 只给任务栏看，不嵌交互控件；
 * `composer` 才带可展开的详情面板。
 */
export function ContextMeter({
  state,
  variant = 'composer'
}: {
  state: ContextStateView | null;
  variant?: 'composer' | 'inline';
}) {
  const usage = state?.usage ?? null;
  const compaction = state?.compaction ?? null;
  const [open, setOpen] = useState(false);
  const [showRunning, setShowRunning] = useState(false);
  const [showCommitted, setShowCommitted] = useState(false);
  const wrapRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (compaction?.phase !== 'running') {
      setShowRunning(false);
      return;
    }
    const timer = setTimeout(() => setShowRunning(true), 300);
    return () => clearTimeout(timer);
  }, [compaction?.phase, compaction?.startedAt]);

  useEffect(() => {
    if (compaction?.phase !== 'committed' || compaction.finishedAt === null) {
      setShowCommitted(false);
      return;
    }
    setShowCommitted(true);
    const timer = setTimeout(() => setShowCommitted(false), 5000);
    return () => clearTimeout(timer);
  }, [compaction?.phase, compaction?.finishedAt]);

  useEffect(() => {
    if (!open) return;
    function onDown(event: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  if (!usage && (!compaction || compaction.phase === 'idle')) return null;

  const usedTokens = usage?.usedTokens ?? null;
  const contextWindow = usage?.contextWindow ?? null;
  const inputLimit = usage?.inputLimit ?? null;
  const denominator = inputLimit ?? contextWindow;
  const ratio = usage?.usageRatio
    ?? (usedTokens !== null && denominator !== null && denominator > 0 ? usedTokens / denominator : null);
  const percent = formatPercent(ratio);
  const estimated = usage?.estimated ?? true;
  const level = usage?.level ?? 'unknown';
  const running = compaction?.phase === 'running' && showRunning;
  const failed = compaction?.phase === 'failed';
  const stale = compaction?.phase === 'stale';
  const committed = compaction?.phase === 'committed' && showCommitted;
  const unknown = usedTokens !== null && denominator === null;

  const tokenText = usedTokens === null
    ? null
    : `${estimated ? '~' : ''}${formatContextTokens(usedTokens)}`;
  const denominatorText = denominator === null
    ? null
    : `${formatContextTokens(denominator)}${inputLimit !== null ? ' 可用' : ' 窗口'}`;
  const usageText = tokenText === null
    ? null
    : `${tokenText}${denominatorText ? ` / ${denominatorText}` : ''}${percent ? ` · ${percent}` : ''}`;

  const primaryText = running
    ? `压缩中${usageText ? ` · ${usageText}` : ''}`
    : failed
      ? `压缩失败${usageText ? ` · ${usageText}` : ''}`
      : stale
        ? `上次压缩未完成${usageText ? ` · ${usageText}` : ''}`
        : usageText ?? '上下文未记录';
  const inlineText = running
    ? '压缩中'
    : failed
      ? '压缩失败'
      : stale
        ? '摘要过期'
        : committed
          ? '已压缩'
          : percent ?? tokenText ?? '上下文';

  const title = [
    running ? '正在压缩上下文' : null,
    failed ? '上下文压缩失败' : null,
    stale ? '上次压缩未完成' : null,
    usedTokens !== null ? `已用 ${tokenText} tokens` : null,
    inputLimit !== null ? `可用输入 ${formatContextTokens(inputLimit)}` : null,
    contextWindow !== null ? `模型窗口 ${formatContextTokens(contextWindow)}` : null,
    percent ? `预算水位 ${percent}` : null,
    compaction?.reason ?? null,
    unknown ? '当前通道没有提供窗口容量，不计算百分比。' : null,
    '估算值，不是 Provider 计费值。'
  ].filter(Boolean).join('\n');

  const className = [
    'context-meter',
    `is-${level}`,
    running ? 'is-running' : '',
    failed ? 'is-failed' : '',
    stale ? 'is-stale' : '',
    unknown ? 'is-unknown' : '',
    variant === 'inline' ? 'is-inline' : ''
  ].filter(Boolean).join(' ');
  const ringStyle = {
    '--context-percent': `${percent === null ? 0 : Number.parseInt(percent, 10)}%`
  } as React.CSSProperties;
  const ring = <span className="context-meter-ring" style={ringStyle} aria-hidden="true" />;
  const label = <span className="context-meter-label">{variant === 'inline' ? inlineText : primaryText}</span>;

  if (variant === 'inline') {
    return (
      <span className={className} title={title} aria-label={title.replace(/\n/g, '；')}>
        {ring}
        {label}
      </span>
    );
  }

  return (
    <span className="context-meter-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`${className} context-meter-trigger`}
        title={title}
        aria-label={title.replace(/\n/g, '；')}
        aria-expanded={open}
        aria-busy={running}
        onClick={() => setOpen(value => !value)}
      >
        {ring}
        {label}
        {committed && <span className="context-meter-status">已压缩</span>}
        {unknown && <span className="context-meter-status">容量未知</span>}
      </button>
      {open && (
        <span className="context-meter-popover" role="dialog" aria-label="上下文容量">
          <b>{running ? '正在压缩上下文' : failed ? '上下文压缩失败' : stale ? '上次压缩未完成' : '上下文容量'}</b>
          {tokenText && <span className="context-meter-popover-line">已用：{tokenText} tokens</span>}
          {inputLimit !== null && (
            <span className="context-meter-popover-line">可用输入：{formatContextTokens(inputLimit)}</span>
          )}
          {contextWindow !== null && (
            <span className="context-meter-popover-line">模型窗口：{formatContextTokens(contextWindow)}</span>
          )}
          {percent && <span className="context-meter-popover-line">预算水位：{percent}</span>}
          {compaction && (compaction.beforeTokens !== null || compaction.afterTokens !== null) && (
            <span className="context-meter-popover-line">
              最近压缩：{compaction.beforeTokens === null ? '未记录' : `~${formatContextTokens(compaction.beforeTokens)}`}
              {' → '}
              {compaction.afterTokens === null ? '未记录' : `~${formatContextTokens(compaction.afterTokens)}`}
            </span>
          )}
          {(failed || stale) && (
            <span className="context-meter-popover-line">原因：{compaction?.reason ?? '未记录'}</span>
          )}
          <span className="context-meter-popover-line muted">估算值，不是 Provider 计费值；未知容量不计算百分比。</span>
        </span>
      )}
    </span>
  );
}
