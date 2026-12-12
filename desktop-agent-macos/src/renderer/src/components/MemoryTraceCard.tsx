import { useEffect, useMemo, useState } from 'react';
import { describeInjection, type MemoryUsageEvent } from '../../../shared/memory';
import {
  formatContextWindow,
  normalizeMemoryUsageQuery,
  sourceTypeLabel,
  summarizeMemoryUsage,
  usageMatchesQuery,
  type MemoryUsageQuery
} from '../../../shared/memory-usage-view';

/**
 * 对话 / 工程轨迹 · 逐请求记忆证据。
 *
 * 这里回答：注给了哪个请求、请求时命中了什么、为什么跳过、来源是否确认。
 * L3 只证明适配器把记忆块拼进并交给传输层，不证明模型采用；页面不写
 * 「模型已使用记忆」。工程任务必须按 taskId 查询，不能借会话宽查询串任务。
 */
export function MemoryTraceCard({
  conversationId,
  taskId,
  roundId,
  refreshKey = 0
}: {
  conversationId?: string;
  taskId?: string;
  roundId?: string;
  /** 变化的信号（消息条数 / 事件数）。新请求落库后重新读取。 */
  refreshKey?: number;
}) {
  const [events, setEvents] = useState<MemoryUsageEvent[]>([]);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);

  const query = useMemo<MemoryUsageQuery | undefined>(() => {
    const next: MemoryUsageQuery = {};
    if (conversationId) next.conversationId = conversationId;
    if (taskId) next.taskId = taskId;
    if (roundId) next.roundId = roundId;
    return normalizeMemoryUsageQuery(next);
  }, [conversationId, roundId, taskId]);

  useEffect(() => {
    if (!query) {
      setEvents([]);
      setError(null);
      return;
    }
    let alive = true;
    setEvents([]);
    setError(null);
    setLoading(true);
    window.agentAPI.memory
      .listUsage(query)
      .then(next => {
        if (!alive) return;
        // 旧主进程若忽略对象查询，也不能把同会话另一个任务的命中混进来。
        setEvents(next.filter(event => usageMatchesQuery(event, query)));
        setError(null);
      })
      .catch(cause => {
        if (!alive) return;
        setEvents([]);
        setError(cause instanceof Error ? cause.message : String(cause));
        setOpen(true);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [query, refreshKey, retry]);

  if (!query) return null;
  if (loading && events.length === 0 && !error) return null;
  if (events.length === 0 && !error && !loading) return null;

  const summary = summarizeMemoryUsage(events);
  return (
    <section className="chat-memory-trace" aria-label="记忆请求证据">
      <button
        type="button"
        className="chat-memory-summary"
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
      >
        <span className="chat-memory-summary-main">
          <span>记忆请求 {summary.total}</span>
          <span className="memory-summary-ok">Provider 确认 {summary.providerConfirmed}</span>
          <span>已提交未确认 {summary.submitted}</span>
          <span>跳过 {summary.skipped}</span>
          {summary.failed > 0 && <span className="memory-summary-fail">失败 {summary.failed}</span>}
        </span>
        <span className="muted">{open ? '收起明细' : '展开逐请求明细'}</span>
      </button>

      {open && (
        <div className="chat-memory-body">
          {error && (
            <div className="chat-memory-error" role="alert">
              <span>读取记忆证据失败：{error}</span>
              <button
                type="button"
                className="btn ghost"
                disabled={loading}
                onClick={() => setRetry(value => value + 1)}
              >
                {loading ? '重试中…' : '重试'}
              </button>
            </div>
          )}

          {events.map(event => (
            <MemoryUsageItem key={`${event.requestId}:${event.callId ?? ''}`} event={event} />
          ))}

          <p className="settings-hint">
            确认级别只说明记忆块是否随请求送达；模型是否遵循记忆需另做行为验证。
            命中详情来自请求时快照，之后修改或删除原记录不会改写这里。
          </p>
        </div>
      )}
    </section>
  );
}

function MemoryUsageItem({ event }: { event: MemoryUsageEvent }) {
  const failed = event.status.startsWith('failed/');
  const snapshot = event.memorySnapshot ?? [];
  const omitted = event.omitted ?? [];
  return (
    <article className={`chat-memory-item${failed ? ' is-failed' : ''}`}>
      <div className="chat-memory-row">
        <span
          className={`memory-dot ${event.providerConfirmed ? 'ok' : event.status === 'skipped' ? 'skip' : failed ? 'fail' : 'warn'}`}
          aria-hidden="true"
        />
        <strong>{describeInjection(event)}</strong>
        <span className={`memory-status-chip is-${statusTone(event)}`}>{statusLabel(event)}</span>
      </div>

      <div className="chat-memory-row chat-memory-meta">
        <span>{event.injectionPoint}</span>
        <span>{sourceTypeLabel(event.sourceType)}</span>
        {event.turn !== undefined && <span>第 {event.turn} 问</span>}
        {(event.providerId || event.modelId) && (
          <span>{[event.providerId, event.modelId].filter(Boolean).join(' / ')}</span>
        )}
        <span>{formatContextWindow(event)}</span>
      </div>

      <div className="chat-memory-row chat-memory-id-row">
        <span>请求 <code>{event.requestId}</code></span>
        {event.taskId && <span>任务 <code title={event.taskId}>{shortId(event.taskId)}</code></span>}
        {event.roundId && <span>轮次 <code title={event.roundId}>{shortId(event.roundId)}</code></span>}
        {event.callId && <span>调用 <code title={event.callId}>{shortId(event.callId)}</code></span>}
      </div>

      <div className="chat-memory-row muted">
        命中 {event.memoryIds.length} 条 · {event.charCount} 字
        {omitted.length > 0 ? ` · 排除 ${omitted.length} 条` : ''}
      </div>

      {snapshot.length > 0 && (
        <details className="chat-memory-detail">
          <summary>请求时命中的记忆 · {snapshot.length} 条</summary>
          <ul className="chat-memory-hit-list">
            {snapshot.map(item => (
              <li key={item.memoryId}>
                <div className="chat-memory-hit-head">
                  <strong>{item.title}</strong>
                  <span className="muted">
                    {item.scope}{item.scopeId ? `:${item.scopeId}` : ''}
                    {item.score !== undefined ? ` · 相关度 ${item.score.toFixed(3)}` : ''}
                  </span>
                </div>
                <div className="chat-memory-hit-proof">
                  <span>来源：{item.sourceRefs.length > 0 ? item.sourceRefs.join(' · ') : '未记录'}</span>
                  <span>
                    内容指纹 <code title={item.contentHash}>{shortHash(item.contentHash)}</code>
                    {item.updatedAt ? ` · 版本 ${new Date(item.updatedAt).toLocaleString()}` : ''}
                  </span>
                  <span>记忆 ID <code>{item.memoryId}</code></span>
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}

      {snapshot.length === 0 && event.memoryIds.length > 0 && (
        <details className="chat-memory-detail">
          <summary>旧请求没有请求时快照</summary>
          <p className="muted">只能看到当时记录的 ID：{event.memoryIds.join(', ')}</p>
        </details>
      )}

      {omitted.length > 0 && (
        <details className="chat-memory-detail">
          <summary>相关但未进入请求 · {omitted.length} 条</summary>
          <ul className="chat-memory-omitted-list">
            {omitted.map(item => (
              <li key={`${item.memoryId}:${item.reason}`}>
                <strong>{item.title ?? item.memoryId}</strong>
                {item.scope && (
                  <span className="muted">
                    {scopeLabel(item.scope)}{item.scopeId ? `：${item.scopeId}` : ''}
                  </span>
                )}
                <span>{omissionReason(item.reason)}</span>
                {item.score !== undefined && <span className="muted">相关度 {item.score.toFixed(3)}</span>}
                <code title={item.memoryId}>{item.title ? shortId(item.memoryId) : ''}</code>
              </li>
            ))}
          </ul>
        </details>
      )}

      {event.skipReason && <div className="chat-memory-row muted">跳过原因：{skipReasonLabel(event.skipReason)}</div>}
      <div className="chat-memory-row chat-memory-hashes muted">
        <span>L1 <code title={event.contextHash}>{shortHash(event.contextHash)}</code></span>
        <span>L2 <code title={event.submittedSystemHash}>{shortHash(event.submittedSystemHash)}</code></span>
        <span>L3 <code title={event.providerSystemHash}>{shortHash(event.providerSystemHash)}</code></span>
      </div>
    </article>
  );
}

function statusTone(event: MemoryUsageEvent): 'ok' | 'submitted' | 'skip' | 'fail' {
  if (event.status === 'provider-confirmed') return 'ok';
  if (event.status === 'injected') return 'submitted';
  if (event.status === 'skipped') return 'skip';
  return 'fail';
}

function statusLabel(event: MemoryUsageEvent): string {
  if (event.status === 'provider-confirmed') return '已确认';
  if (event.status === 'injected') return '已提交';
  if (event.status === 'skipped') return '已跳过';
  return '失败';
}

function omissionReason(reason: string): string {
  switch (reason) {
    case 'scope':
      return '作用域不匹配';
    case 'expired':
      return '已过期';
    case 'superseded':
      return '已被替代';
    case 'refuted':
      return '已被否定';
    case 'conflict':
      return '存在冲突';
    case 'scope-precedence':
      return '被更具体作用域覆盖';
    case 'stale':
      return '证据已过期';
    case 'candidate':
      return '仍是候选';
    case 'archived':
      return '已归档';
    case 'below-threshold':
    case 'low-score':
      return '低于相关度阈值';
    case 'budget':
      return '上下文空间不足';
    default:
      return reason;
  }
}

function skipReasonLabel(reason: string): string {
  switch (reason) {
    case 'memory-disabled':
      return '记忆总开关已关闭';
    case 'injection-disabled':
      return '注入开关已关闭';
    case 'web-verbatim':
      return '网页原话通道不注入';
    case 'cli-no-system-turn':
      return 'CLI 通道没有 system 回合';
    case 'no-recall':
      return '没有相关记忆可注入';
    case 'memory-store-degraded':
      return '记忆库不可用（已降级）';
    case 'no-memory-scope':
      return '调用方没有提供记忆身份';
    default:
      return reason;
  }
}

function scopeLabel(scope: 'GLOBAL' | 'PROJECT' | 'WORKSPACE'): string {
  if (scope === 'GLOBAL') return '全局';
  if (scope === 'PROJECT') return '项目';
  return '工作区';
}

function shortHash(hash: string | undefined): string {
  return hash ? hash.slice(0, 10) : '—';
}

function shortId(id: string): string {
  return id.length > 18 ? `${id.slice(0, 10)}…${id.slice(-4)}` : id;
}
