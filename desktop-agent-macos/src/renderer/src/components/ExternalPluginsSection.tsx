import React, { useEffect, useState } from 'react';
import type { PluginView } from '../../../shared/plugins';

/**
 * 声明式插件：技能 + MCP 连接声明。
 *
 * 连接凭据与实际 command/port 不在这里填写；插件只按 connection id 引用
 * 「MCP 客户端」里已经配置的服务器。安装只检查清单与文件，不执行脚本。
 */
export function ExternalPluginsSection(props: {
  /** 搜索框过滤：id / 名称 / 描述。 */
  search?: string;
  /** 「浏览目录」选中的路径，填进安装输入框。 */
  suggestedPath?: string;
  /** 「添加」是否展开安装入口。 */
  showAdd?: boolean;
} = {}) {
  const [plugins, setPlugins] = useState<PluginView[]>([]);
  const [loading, setLoading] = useState(true);
  const [sourcePath, setSourcePath] = useState('');
  const [upgradePaths, setUpgradePaths] = useState<Record<string, string>>({});
  const [acceptReview, setAcceptReview] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');

  const reload = async () => {
    try {
      setPlugins(await window.agentAPI.listPlugins());
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void reload();
  }, []);

  useEffect(() => {
    if (props.suggestedPath) setSourcePath(props.suggestedPath);
  }, [props.suggestedPath]);

  const install = async () => {
    const value = sourcePath.trim();
    if (!value) {
      setError('先填写插件目录或 .tar.gz 插件包路径');
      return;
    }
    setBusy('install');
    setError('');
    setNote('');
    try {
      const result = await window.agentAPI.installPlugin(value);
      setSourcePath('');
      const delta = result.permissionDelta;
      const changed = [
        delta.addedTools.length > 0 ? `新增工具 ${delta.addedTools.join('、')}` : '',
        delta.filesystemChanged ? `文件权限 ${delta.previousFilesystem ?? '无'} → ${result.view.current.manifest.permissions.filesystem}` : ''
      ].filter(Boolean).join('；');
      setNote(
        `${result.upgraded ? '已升级' : '已安装'}「${result.view.name}」${result.view.current.version}` +
          (changed ? `；${changed}` : '') +
          (result.needsPermissionReview ? '。新增权限，确认后才能启用。' : '')
      );
      if (result.view.missingConnections.length > 0) {
        setError(`缺少必需连接：${result.view.missingConnections.join('、')}。请先在「MCP 客户端」配置。`);
      }
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy('');
    }
  };

  const run = async (id: string, action: () => Promise<unknown>, message: string) => {
    setBusy(id);
    setError('');
    setNote('');
    try {
      await action();
      setNote(message);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy('');
    }
  };

  const text = (props.search ?? '').trim().toLowerCase();
  const visible = text
    ? plugins.filter(plugin =>
        [plugin.id, plugin.name, plugin.description].some(value => value.toLowerCase().includes(text)))
    : plugins;

  return (
    <section className="settings-section plugin-group">
      <h4 className="plugin-group-title">声明式插件</h4>
      <p className="settings-lead">
        插件清单（`thinkfusion-plugin.json`）声明稳定 id、版本、兼容范围、包含的技能、需要的 MCP 连接和权限。
        连接的实际命令与端口仍在「MCP 客户端」配置，插件只按 connection id 引用，不保存凭据。
      </p>
      <p className="settings-hint">
        安装只检查清单与文件，不执行脚本；启用/升级/回退会同步插件技能的启用状态。历史任务继续使用创建时冻结的技能版本。
      </p>

      {props.showAdd !== false && (
      <div className="settings-field">
        <span className="settings-field-label">安装 / 升级</span>
        <div className="settings-account">
          <input
            className="settings-name-input"
            value={sourcePath}
            spellCheck={false}
            placeholder="插件目录（含 thinkfusion-plugin.json）或 .tar.gz"
            aria-label="插件来源路径"
            onChange={event => setSourcePath(event.target.value)}
          />
          <button className="btn" type="button" disabled={busy === 'install'} onClick={() => void install()}>
            {busy === 'install' ? '安装中…' : '安装'}
          </button>
        </div>
        {note && <p className="settings-hint">{note}</p>}
        {error && <p className="settings-error">{error}</p>}
      </div>
      )}

      <div className="settings-field">
        <span className="settings-field-label">已安装插件</span>
        <p className="settings-muted">{loading ? '读取中…' : `${visible.length} 个插件`}</p>
        <div className="settings-list">
          {visible.map(plugin => (
            <div className={`capability-row${plugin.enabled ? '' : ' off'}`} key={plugin.id}>
              <div className="capability-body">
                <div className="capability-head">
                  <b>{plugin.name}</b>
                  <code>{plugin.id}</code>
                  <button
                    type="button"
                    className="settings-switch"
                    role="switch"
                    aria-checked={plugin.enabled}
                    aria-label={`${plugin.name}：${plugin.enabled ? '已启用' : '已停用'}`}
                    disabled={busy === plugin.id || (!plugin.enabled && plugin.needsPermissionReview && !acceptReview[plugin.id])}
                    onClick={() => void run(
                      plugin.id,
                      () => window.agentAPI.setPluginEnabled({
                        id: plugin.id,
                        enabled: !plugin.enabled,
                        acceptPermissions: acceptReview[plugin.id] === true
                      }),
                      plugin.enabled ? '已停用插件；新任务不能再选它的技能。' : '已启用插件。'
                    )}
                  />
                  <span className="capability-permission">
                    {plugin.enabled ? '已启用' : '已停用'} · v{plugin.current.version}
                    {plugin.sourceKind === 'package' ? ' · 包' : ' · 目录'}
                  </span>
                </div>
                <p>{plugin.description || '（没有描述）'}</p>
                {plugin.reviewReason && <p className="settings-error">{plugin.reviewReason}</p>}
                {plugin.missingConnections.length > 0 && (
                  <p className="settings-error">缺少必需连接：{plugin.missingConnections.join('、')}（去「MCP 客户端」配置）</p>
                )}

                <p className="settings-muted">
                  权限：文件 {plugin.current.manifest.permissions.filesystem} · MCP 工具{' '}
                  {plugin.current.manifest.permissions.mcpTools.length > 0
                    ? plugin.current.manifest.permissions.mcpTools.join(', ')
                    : '未声明'}
                </p>
                <p className="settings-muted">
                  连接：{plugin.connections.length === 0
                    ? '无'
                    : plugin.connections.map(item => `${item.id}（${item.configured ? '已配置' : '未配置'}${item.required ? '，必需' : ''}）`).join('；')}
                </p>
                <p className="settings-muted">
                  技能：{plugin.skills.length === 0
                    ? '无'
                    : plugin.skills.map(item => `${item.name} v${item.version}${item.enabled ? '' : '（停用）'}`).join('；')}
                </p>
                <p className="settings-muted">
                  版本：{plugin.versions.map(item => item.version).join(' / ')} · 来源 {plugin.sourcePath}
                </p>

                <div className="settings-account">
                  {plugin.needsPermissionReview && (
                    <label className="settings-muted">
                      <input
                        type="checkbox"
                        checked={Boolean(acceptReview[plugin.id])}
                        onChange={event => setAcceptReview(prev => ({ ...prev, [plugin.id]: event.target.checked }))}
                      />
                      我已核对新增权限
                    </label>
                  )}
                  <button
                    className="btn secondary"
                    type="button"
                    disabled={busy === plugin.id || plugin.versions.length < 2}
                    onClick={() => void run(plugin.id, () => window.agentAPI.rollbackPlugin(plugin.id), '已回退到上一版本；新任务使用旧版。')}
                  >
                    回退
                  </button>
                  <button
                    className="btn ghost"
                    type="button"
                    disabled={busy === plugin.id}
                    onClick={() => void run(plugin.id, () => window.agentAPI.uninstallPlugin(plugin.id), '已卸载；历史任务记录保留。')}
                  >
                    卸载
                  </button>
                </div>

                <div className="settings-account">
                  <input
                    className="settings-name-input"
                    value={upgradePaths[plugin.id] ?? ''}
                    spellCheck={false}
                    placeholder="升级包路径（目录或 .tar.gz）"
                    aria-label={`${plugin.name} 升级包路径`}
                    onChange={event => setUpgradePaths(prev => ({ ...prev, [plugin.id]: event.target.value }))}
                  />
                  <button
                    className="btn secondary"
                    type="button"
                    disabled={busy === plugin.id || !(upgradePaths[plugin.id] ?? '').trim()}
                    onClick={() => void run(
                      plugin.id,
                      async () => {
                        const result = await window.agentAPI.upgradePlugin({
                          id: plugin.id,
                          sourcePath: (upgradePaths[plugin.id] ?? '').trim()
                        });
                        setUpgradePaths(prev => ({ ...prev, [plugin.id]: '' }));
                        return result;
                      },
                      '已导入新版本；新任务使用新版，旧任务仍用冻结版本。'
                    )}
                  >
                    升级
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
        {visible.length === 0 && !loading && (
          <p className="settings-muted">{plugins.length === 0 ? '还没有安装声明式插件。' : '没有匹配的插件。'}</p>
        )}
      </div>
    </section>
  );
}
