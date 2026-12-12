import { useCallback, useEffect, useMemo, useState } from 'react';
import type { MemoryRecord, MemoryUsageEvent } from '../../../shared/memory';
import type {
  MemoryAuditEntry,
  MemoryConflictGroup,
  MemoryEnhancerHostView,
  MemoryStatusView
} from '../../../shared/memory-api';
import { isUsageDelivered } from '../../../shared/memory-usage-view';
import { MemoryEnhancerCard } from './MemoryEnhancerSettings';

/**
 * 设置 · 全局记忆。
 *
 * 四件事必须能在这里做完，否则「可观测 / 可治理」只是一句话：
 * 1. 看到库的状态（ready / degraded、记录数、迁移结果）；
 * 2. 关掉记忆（关闭后不读、不写、不注入）；
 * 3. 在审计中查看自动纳入与跳过记录；
 * 4. 治理记录（纠错、否定、过期、归档、删除）与冲突裁决。
 *
 * 这里的文案刻意不写「模型已使用记忆」——最多只能说「已注入（Provider
 * 层已确认拼装）」，见 `docs/spec/GLOBAL_MEMORY.md` §1.3。
 */
export function MemoryPanel() {
  const api = window.agentAPI.memory;
  const [status, setStatus] = useState<MemoryStatusView | null>(null);
  const [records, setRecords] = useState<MemoryRecord[]>([]);
  const [conflicts, setConflicts] = useState<MemoryConflictGroup[]>([]);
  const [audit, setAudit] = useState<MemoryAuditEntry[]>([]);
  const [usage, setUsage] = useState<MemoryUsageEvent[]>([]);
  const [enhancers, setEnhancers] = useState<MemoryEnhancerHostView[]>([]);
  const [tab, setTab] = useState<'records' | 'conflicts' | 'enhancers' | 'audit'>('records');
  const [filter, setFilter] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    try {
      const [nextStatus, nextRecords, nextConflicts, nextAudit, nextUsage, nextEnhancers] = await Promise.all([
        api.status(),
        api.listRecords(),
        api.conflicts(),
        api.audit(30),
        api.listUsage({ limit: 500 }),
        api.listEnhancers()
      ]);
      setStatus(nextStatus);
      setRecords(nextRecords);
      setConflicts(nextConflicts);
      setAudit(nextAudit);
      setUsage(nextUsage);
      setEnhancers(nextEnhancers);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [api]);

  useEffect(() => { void reload(); }, [reload]);

  const run = useCallback(async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }, [reload]);

  const govern = useCallback((label: string, action: () => Promise<unknown>) =>
    run(async () => {
      const result = await action();
      if (result === null || result === false) {
        throw new Error(`${label}未执行：记忆已关闭或记忆库不可用`);
      }
    }), [run]);

  const patch = useCallback((next: Partial<MemoryStatusView['settings']>) =>
    run(async () => { await api.setSettings(next); }), [api, run]);

  const visibleRecords = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return records;
    return records.filter(r =>
      r.title.toLowerCase().includes(needle) || r.content.toLowerCase().includes(needle)
    );
  }, [filter, records]);

  const usageByMemory = useMemo(() => {
    const map = new Map<string, { count: number; confirmed: number; lastAt: number }>();
    for (const event of usage) {
      if (!isUsageDelivered(event.status)) continue;
      for (const memoryId of event.memoryIds) {
        const current = map.get(memoryId) ?? { count: 0, confirmed: 0, lastAt: 0 };
        map.set(memoryId, {
          count: current.count + 1,
          confirmed: current.confirmed + (event.status === 'provider-confirmed' ? 1 : 0),
          lastAt: Math.max(current.lastAt, event.timestamp)
        });
      }
    }
    return map;
  }, [usage]);

  if (!status) {
    if (error) {
      return (
        <div className="settings-body memory-panel">
          <div className="memory-status is-degraded">
            <div className="memory-status-head">
              <strong>记忆库读取失败</strong>
            </div>
            <p className="settings-error">{error}</p>
            <button type="button" className="btn" onClick={() => void reload()}>重试</button>
          </div>
        </div>
      );
    }
    return <div className="settings-body"><p className="settings-hint">正在读取记忆库…</p></div>;
  }

  const degraded = status.state === 'degraded';
  const governanceDisabled = degraded || !status.enabled || busy;
  return (
    <div className="settings-body memory-panel">
      <div className={`memory-status${degraded ? ' is-degraded' : ''}`}>
        <div className="memory-status-head">
          <strong>{degraded ? '记忆库不可用（降级）' : status.enabled ? '记忆已开启' : '记忆已关闭'}</strong>
          <span className="muted">{status.file}</span>
        </div>
        {degraded && <p className="settings-error">{status.detail ?? '原因未知'}；回答不受影响，但不会注入记忆。</p>}
        <div className="memory-status-grid">
          <span>记录 <b>{status.records}</b></span>
          <span>{status.enabled ? '自动纳入 · 无需逐条评审' : '记忆已关闭'}</span>
          <span>schema <b>v{status.schemaVersion}</b></span>
          <span>迁移 <b>{status.migration}</b></span>
        </div>
        {status.migrationDetail && <p className="settings-hint">{status.migrationDetail}</p>}
      </div>

      <div className="settings-field">
        <label className="settings-field-label">
          <input
            type="checkbox"
            checked={status.settings.enabled}
            disabled={degraded || busy}
            onChange={event => void patch({ enabled: event.target.checked })}
          />
          启用全局记忆（关闭后不读取、不写入、不注入）
        </label>
        <label className="settings-field-label">
          <input
            type="checkbox"
            checked={status.settings.inject}
            disabled={degraded || busy}
            onChange={event => void patch({ inject: event.target.checked })}
          />
          允许注入模型请求（关闭后仍可管理与导出）
        </label>
        <p className="settings-hint">
          长期信息自动入库，不需要逐条审批。召回只按相关性和当前模型的物理上下文窗口裁剪，不设固定条数或字数配额。
        </p>
      </div>

      {error && <p className="settings-error">{error}</p>}
      {note && <p className="settings-hint">{note}</p>}

      <div className="memory-tabs">
        {([
          ['records', `记录 ${records.length}`],
          ['conflicts', `冲突 ${conflicts.length}`],
          ['enhancers', `增强插件 ${enhancers.length}`],
          ['audit', '审计']
        ] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={`btn${tab === id ? ' is-active' : ''}`}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
        <button type="button" className="btn" disabled={busy} onClick={() => void reload()}>刷新</button>
        <button
          type="button" className="btn" disabled={governanceDisabled}
          onClick={() => void run(async () => {
            // 主进程写文件：Blob + a[download] 在 Electron 里不一定落地。
            const result = await api.exportToFile();
            setNote(`已导出 ${result.records} 条记录、${result.candidates} 条候选到 ${result.path}`);
          })}
        >
          导出
        </button>
      </div>

      {tab === 'records' && (
        <div className="memory-list">
          <input
            className="settings-input memory-search"
            placeholder="按标题或内容搜索"
            value={filter}
            onChange={event => setFilter(event.target.value)}
          />
          {visibleRecords.map(record => (
            <div key={record.memoryId} className="memory-item">
              <div className="memory-item-head">
                <strong>{record.title}</strong>
                <span className="muted">
                  {record.scope}{record.scopeId ? `:${record.scopeId}` : ''} · {record.kind} · {record.status} · {record.riskLevel}
                  {record.tags.length > 0 ? ` · ${record.tags.join(' / ')}` : ''}
                </span>
              </div>
              <p className="memory-item-body">{record.content}</p>
              <div className="memory-item-source">
                {record.sourceRefs.length > 0 ? `来源：${record.sourceRefs.join(' · ')}` : '来源未记录'}
                {usageByMemory.has(record.memoryId)
                  ? ` · 近期注入 ${String(usageByMemory.get(record.memoryId)?.count ?? 0)} 次` +
                    (usageByMemory.get(record.memoryId)?.confirmed
                      ? `（Provider 确认 ${String(usageByMemory.get(record.memoryId)?.confirmed)} 次）`
                      : '')
                  : ' · 最近 500 条用量中未出现'}
              </div>
              <div className="memory-item-actions">
                {record.status !== 'active' && <span className="settings-hint">当前状态：{record.status}</span>}
                <button type="button" className="btn" disabled={governanceDisabled}
                  onClick={() => void govern('否定', async () => api.refute(record.memoryId))}>否定</button>
                <button type="button" className="btn" disabled={governanceDisabled}
                  onClick={() => void govern('过期', async () => api.expire(record.memoryId))}>过期</button>
                <button type="button" className="btn" disabled={governanceDisabled}
                  onClick={() => void govern('归档', async () => api.archive(record.memoryId))}>归档</button>
                <button type="button" className="btn memory-danger" disabled={governanceDisabled}
                  onClick={() => {
                    if (!window.confirm(`删除「${record.title}」？删除会留审计，但记录本身不再可恢复。`)) return;
                    void govern('删除', async () => api.deleteRecord(record.memoryId));
                  }}>删除</button>
              </div>
            </div>
          ))}
          {visibleRecords.length === 0 && <p className="settings-hint">没有匹配的记录。</p>}
        </div>
      )}

      {tab === 'conflicts' && (
        <div className="memory-list">
          {conflicts.length === 0 && <p className="settings-hint">没有冲突。同 scope 同 key 的多条 active，或无法确认目标的未决修订，会在这里暂停召回并等待治理。</p>}
          {conflicts.map(group => (
            <div key={`${group.scope}|${group.scopeId}|${group.normalizedKey}`} className="memory-item">
              <div className="memory-item-head">
                <strong>{group.normalizedKey}</strong>
                <span className="muted">{group.scope}:{group.scopeId} · {group.memoryIds.length} 条</span>
              </div>
              {group.memoryIds.map(id => {
                const record = records.find(r => r.memoryId === id);
                return (
                  <div key={id} className="memory-conflict-row">
                    <span>{record?.title ?? id}</span>
                    <span className="muted">{record?.content?.slice(0, 60)}</span>
                    <button type="button" className="btn" disabled={governanceDisabled}
                      onClick={() => void govern('否定', async () => api.refute(id))}>否定这条</button>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}

      {tab === 'enhancers' && (
        <div className="memory-list">
          <p className="settings-hint">
            外部增强器只有候选/检索权限，不能写入 active 记忆、不能注入问答、不能生成执行证据。
            没有配置时保持零外发；项目与工作区必须逐项 opt-in。
          </p>
          {enhancers.length === 0 && (
            <>
              <p className="settings-hint">
                没有安装或声明外部记忆增强插件，所以当前没有项目/工作区 allowlist、
                GLOBAL 开关或熔断参数可编辑。
              </p>
              <p className="settings-hint">
                先在「设置 → 插件」安装带 <code>memoryEnhancer</code> 清单和专用 MCP
                连接的插件；安装后回到这里，会出现对应插件的配置卡。
              </p>
            </>
          )}
          {enhancers.map(item => (
            <MemoryEnhancerCard
              key={item.pluginId}
              item={item}
              busy={busy}
              onSave={config => run(async () => {
                const next = await api.saveEnhancerConfig(item.pluginId, config);
                setEnhancers(next);
                setNote(`已保存 ${item.pluginName ?? item.pluginId} 的外发配置`);
              })}
            />
          ))}
        </div>
      )}

      {tab === 'audit' && (
        <div className="memory-list">
          {audit.length === 0 && <p className="settings-hint">还没有审计记录。</p>}
          {audit.map(entry => (
            <div key={`${entry.at}-${entry.action}-${entry.memoryId ?? ''}`} className="memory-audit-row">
              <span className="muted">{new Date(entry.at).toLocaleString()}</span>
              <span>{entry.action}</span>
              <span className="muted">{entry.memoryId ?? ''}</span>
              <span className="muted">{entry.detail ?? ''}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
