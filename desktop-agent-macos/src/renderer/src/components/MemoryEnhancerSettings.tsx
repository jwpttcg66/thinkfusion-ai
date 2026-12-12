import { useCallback, useEffect, useState } from 'react';
import type {
  MemoryEnhancerConfigView,
  MemoryEnhancerHostView
} from '../../../shared/memory-api';

const ENHANCER_STATE_LABEL: Record<MemoryEnhancerHostView['state'], string> = {
  active: '运行中（仅连接）',
  closed: '已关闭',
  'connection-conflict': '连接冲突',
  'connection-disabled': 'MCP 连接已停用',
  disabled: '外发已关闭',
  'missing-connection': '缺少 MCP 连接',
  'not-configured': '未配置（零外发）',
  'permission-review': '等待权限复核',
  'plugin-disabled': '插件已停用',
  error: '配置已启用但未运行'
};

function splitScopeIds(value: string): string[] {
  return [...new Set(value.split(/[\s,，]+/).map(item => item.trim()).filter(Boolean))];
}

export function MemoryEnhancerCard({
  item,
  busy,
  onSave
}: {
  item: MemoryEnhancerHostView;
  busy: boolean;
  onSave(config: MemoryEnhancerConfigView): Promise<void>;
}) {
  const [enabled, setEnabled] = useState(item.config?.enabled ?? false);
  const [globalOptIn, setGlobalOptIn] = useState(item.config?.globalOptIn ?? false);
  const [projects, setProjects] = useState((item.config?.allowedProjectIds ?? []).join('\n'));
  const [workspaces, setWorkspaces] = useState((item.config?.allowedWorkspaceIds ?? []).join('\n'));
  const [failureThreshold, setFailureThreshold] = useState(String(item.config?.failureThreshold ?? 2));
  const [cooldownMs, setCooldownMs] = useState(String(item.config?.cooldownMs ?? 60_000));
  const active = item.state === 'active';
  return (
    <div className="memory-item memory-enhancer-card">
      <div className="memory-item-head">
        <strong>{item.pluginName ?? item.pluginId}</strong>
        <span className={`memory-status-chip ${active ? 'is-ok' : 'is-skip'}`}>
          {ENHANCER_STATE_LABEL[item.state]}
        </span>
      </div>
      <div className="memory-enhancer-meta">
        {item.enhancerName ? `${item.enhancerName} · ` : ''}
        {item.enhancerVersion || '无版本'} · MCP {item.connectionId || '未声明'} · 能力{' '}
        {item.capabilities.length > 0 ? item.capabilities.join(' / ') : '无'}
        {item.dataPolicy
          ? ` · 外部保留 ${String(item.dataPolicy.retention)} · 删除 ${item.dataPolicy.externalDeletion}`
          : ''}
      </div>
      {item.reason && <p className="settings-hint">{item.reason}</p>}
      {item.runtime && (
        <div className="memory-enhancer-meta">
          熔断 {item.runtime.circuit} · 连续失败 {item.runtime.consecutiveFailures}
          {item.runtime.retryAfter ? ` · 重试于 ${new Date(item.runtime.retryAfter).toLocaleString()}` : ''}
        </div>
      )}
      <label className="settings-field-label">
        <input
          type="checkbox"
          checked={enabled}
          disabled={busy}
          onChange={event => setEnabled(event.target.checked)}
        />
        允许该增强器接收配置范围内的脱敏观察事件
      </label>
      <label className="settings-field-label">
        <input
          type="checkbox"
          checked={globalOptIn}
          disabled={busy || !item.allowsGlobal}
          onChange={event => setGlobalOptIn(event.target.checked)}
        />
        允许外发跨项目 GLOBAL 数据{item.allowsGlobal ? '（插件声明支持）' : '（插件未声明，不可开启）'}
      </label>
      <div className="memory-enhancer-grid">
        <label>
          <span>允许的项目 ID（每行一个）</span>
          <textarea
            className="settings-input"
            rows={3}
            value={projects}
            disabled={busy}
            onChange={event => setProjects(event.target.value)}
          />
        </label>
        <label>
          <span>允许的工作区 ID（每行一个）</span>
          <textarea
            className="settings-input"
            rows={3}
            value={workspaces}
            disabled={busy}
            onChange={event => setWorkspaces(event.target.value)}
          />
        </label>
        <label>
          <span>连续失败熔断阈值</span>
          <input
            className="settings-input"
            type="number"
            min={1}
            max={10}
            value={failureThreshold}
            disabled={busy}
            onChange={event => setFailureThreshold(event.target.value)}
          />
        </label>
        <label>
          <span>熔断冷却（毫秒）</span>
          <input
            className="settings-input"
            type="number"
            min={100}
            max={600000}
            value={cooldownMs}
            disabled={busy}
            onChange={event => setCooldownMs(event.target.value)}
          />
        </label>
      </div>
      <div className="memory-item-actions">
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => void onSave({
            enabled,
            allowedProjectIds: splitScopeIds(projects),
            allowedWorkspaceIds: splitScopeIds(workspaces),
            globalOptIn,
            failureThreshold: Number(failureThreshold),
            cooldownMs: Number(cooldownMs)
          })}
        >
          保存外发配置
        </button>
        <span className="settings-hint">
          保存后会立即重连检查；没有通过范围校验的外部数据不会发送。
        </span>
      </div>
    </div>
  );
}

export function MemoryEnhancerSettings({
  search = '',
  onOpenApps
}: {
  search?: string;
  onOpenApps?: () => void;
} = {}) {
  const api = window.agentAPI.memory;
  const [items, setItems] = useState<MemoryEnhancerHostView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');

  const reload = useCallback(async () => {
    try {
      setItems(await api.listEnhancers());
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const save = async (item: MemoryEnhancerHostView, config: MemoryEnhancerConfigView) => {
    setBusy(true);
    setError('');
    setNote('');
    try {
      const next = await api.saveEnhancerConfig(item.pluginId, config);
      setItems(next);
      setNote(`已保存 ${item.pluginName ?? item.pluginId} 的外发配置`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const needle = search.trim().toLowerCase();
  const visible = needle
    ? items.filter(item =>
        [item.pluginId, item.pluginName ?? '', item.enhancerName ?? '', item.connectionId]
          .some(value => value.toLowerCase().includes(needle)))
    : items;

  return (
    <section className="settings-section plugin-group memory-enhancer-settings">
      <h4 className="plugin-group-title">外部记忆增强插件</h4>
      <p className="settings-lead">
        增强器宿主已经可用。插件声明 <code>memoryEnhancer</code> 并配置专用 MCP
        连接后，会在这里出现逐插件设置；默认不启用、零外发。
      </p>
      <p className="settings-hint">
        外部增强器只有候选/检索权限，不能写入 active 记忆、不能注入问答、不能生成执行证据。
        项目与工作区必须逐项 opt-in；GLOBAL 还要求插件声明和宿主开关同时打开。
      </p>
      <div className="settings-account">
        <button type="button" className="btn secondary" disabled={loading || busy} onClick={() => void reload()}>
          刷新状态
        </button>
        {onOpenApps && (
          <button type="button" className="btn ghost" onClick={onOpenApps}>
            去应用页安装
          </button>
        )}
      </div>
      {note && <p className="settings-hint">{note}</p>}
      {error && <p className="settings-error">{error}</p>}
      {loading && <p className="settings-muted">读取增强插件…</p>}
      {!loading && visible.length === 0 && (
        <div className="settings-section">
          <p className="settings-muted">
            {needle
              ? '没有匹配的增强插件。'
              : '没有安装或声明带 memoryEnhancer 清单的增强插件。'}
          </p>
          {!needle && (
            <p className="settings-hint">
              先在「应用」页安装插件，再到「MCP」页配置插件声明的专用连接。完成后刷新这里，
              会出现启用开关、项目/工作区 allowlist、GLOBAL 双开关和熔断参数。
            </p>
          )}
        </div>
      )}
      {visible.length > 0 && (
        <div className="settings-list">
          {visible.map(item => (
            <MemoryEnhancerCard
              key={item.pluginId}
              item={item}
              busy={busy}
              onSave={config => save(item, config)}
            />
          ))}
        </div>
      )}
    </section>
  );
}
