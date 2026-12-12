import React, { useEffect, useMemo, useState } from 'react';
import type { McpServerView } from '../../../shared/mcp';

/** OpenIDEA 官方 stdio 桥接入口（文档推荐的免 token 接法）。 */
const OPENIDEA_MCP_COMMAND = '/Applications/OpenIDEA.app/Contents/MacOS/openidea';

const STATUS_LABEL: Record<McpServerView['status'], string> = {
  disabled: '已停用',
  disconnected: '未连接',
  connecting: '连接中',
  ready: '已连接',
  error: '连接失败'
};

/**
 * 对内 MCP 服务管理。
 *
 * 设置页只展示来自真实连接的事实：服务器状态、协议版本、实际发现的工具。
 * 未连接时工具列表为空，不把配置里写的工具名当成已发现。
 */
export function McpSettingsSection(props: { search?: string; showAdd?: boolean } = {}) {
  const [servers, setServers] = useState<McpServerView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string>('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [configText, setConfigText] = useState('');
  const [openIdeaProject, setOpenIdeaProject] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [pluginServerIds, setPluginServerIds] = useState<Set<string>>(new Set());

  const reload = async () => {
    try {
      const list = await window.agentAPI.listMcpServers();
      setServers(list);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void reload();
    void window.agentAPI.listPlugins()
      .then(list => setPluginServerIds(new Set(list.flatMap(plugin => plugin.connections.map(item => item.id)))))
      .catch(() => setPluginServerIds(new Set()));
  }, []);

  const importConfig = async () => {
    const text = configText.trim();
    if (!text) {
      setError('先粘贴 stdio 配置 JSON');
      return;
    }
    setBusy('import');
    setError('');
    setNote('');
    try {
      const imported = await window.agentAPI.importMcpServers(text);
      setConfigText('');
      setNote(`已复制 ${imported.length} 个服务器到本机配置；点「连接」后才会发现真实工具。`);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy('');
    }
  };

  const run = async (id: string, action: () => Promise<unknown>, success: string) => {
    setBusy(id);
    setError('');
    setNote('');
    try {
      await action();
      setNote(success);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy('');
    }
  };

  const addOpenIdea = async () => {
    const project = openIdeaProject.trim();
    await run(
      'preset-openidea',
      () => window.agentAPI.saveMcpServer({
        id: 'openidea',
        name: 'OpenIDEA',
        transport: 'stdio',
        command: OPENIDEA_MCP_COMMAND,
        args: ['--mcp-stdio', ...(project ? ['--project', project] : [])]
      }),
      '已添加 OpenIDEA；点「连接」后才会发现工具。'
    );
  };

  const setTools = async (server: McpServerView, tools: string[] | null, message: string) => {
    await run(server.id, () => window.agentAPI.setMcpServerTools(server.id, tools), message);
  };

  const toggleTool = async (server: McpServerView, tool: string, checked: boolean) => {
    const all = server.tools.map(item => item.name);
    const enabled = server.enabledTools ?? all;
    const next = checked
      ? [...new Set([...enabled, tool])]
      : enabled.filter(item => item !== tool);
    const isAll = next.length === all.length && all.every(item => next.includes(item));
    await setTools(
      server,
      isAll ? null : next,
      isAll ? '已改为使用全部已发现工具。' : `已更新工具范围：${next.length}/${all.length}。`
    );
  };

  const totalTools = useMemo(
    () => servers.reduce((sum, item) => sum + item.tools.length, 0),
    [servers]
  );
  const text = (props.search ?? '').trim().toLowerCase();
  const visible = text
    ? servers.filter(server => [server.id, server.name].some(value => value.toLowerCase().includes(text)))
    : servers;
  const fromPlugins = visible.filter(server => pluginServerIds.has(server.id));
  const standalone = visible.filter(server => !pluginServerIds.has(server.id));
  /** 一行真实状态：不编造耗时，只转述视图里的字段。 */
  const statusLine = (server: McpServerView): string => {
    const tools = server.tools.length === 0 ? '工具不可用' : `${server.tools.length} 个工具`;
    const detail = server.lastError ? ` · ${server.lastError}` : '';
    return `${STATUS_LABEL[server.status]} · ${tools}${detail}`;
  };

  return (
    <section className="settings-section plugin-group">
      <h4 className="plugin-group-title">MCP 服务器</h4>
      <p className="settings-lead">
        ThinkFusion 作为 MCP Client，调用 IDEA 或外部 MCP 服务器提供的工具。支持 stdio 与
        Streamable HTTP（http/https），连接后显示服务器实际发现的工具，选中哪些工具就只允许
        任务调用哪些。非本机 HTTP 端点必须使用 https，凭据只存本机 0600 配置。SSE 专用传输暂未接入。
      </p>
      <p className="settings-hint">
        IDEA：Settings → AI → MCP Server → Copy Stdio Config / Copy HTTP Stream Config，把复制到的 JSON
        粘到下面（HTTP 类型用 `"type": "streamable-http"` 和 `url`）。导入后点「连接」。
      </p>

      {props.showAdd !== false && (
      <div className="settings-field">
        <span className="settings-field-label">OpenIDEA 本地 MCP</span>
        <p className="settings-hint">
          先在 OpenIDEA 打开 Settings → Agents → MCP → IDE Server 并启用，再用这里连接本机
          OpenIDEA 的搜索、符号、运行、Git 等 IDE 工具。使用官方 stdio 桥接（--mcp-stdio），
          不需要 token；项目路径不填时使用启动目录。
        </p>
        <div className="settings-account">
          <input
            className="settings-name-input"
            value={openIdeaProject}
            onChange={event => setOpenIdeaProject(event.target.value)}
            placeholder="/path/to/project（可选）"
            aria-label="OpenIDEA 项目路径"
          />
          <button className="btn" type="button" disabled={busy === 'preset-openidea'} onClick={() => void addOpenIdea()}>
            {busy === 'preset-openidea' ? '添加中…' : '添加 OpenIDEA'}
          </button>
        </div>
      </div>
      )}

      {props.showAdd !== false && (
      <div className="settings-field">
        <span className="settings-field-label">复制 stdio 配置</span>
        <textarea
          className="settings-name-input"
          rows={6}
          spellCheck={false}
          value={configText}
          aria-label="MCP stdio 配置 JSON"
          placeholder={'{\n  "mcpServers": {\n    "jetbrains": { "command": "...", "args": [], "env": {} },\n    "idea-http": { "type": "streamable-http", "url": "http://127.0.0.1:64342/stream" }\n  }\n}'}
          onChange={event => setConfigText(event.target.value)}
        />
        <div className="settings-account">
          <button className="btn" type="button" disabled={busy === 'import'} onClick={() => void importConfig()}>
            {busy === 'import' ? '复制中…' : '复制配置'}
          </button>
        </div>
        {note && <p className="settings-hint">{note}</p>}
        {error && <p className="settings-error">{error}</p>}
      </div>
      )}

      <div className="settings-field">
        <span className="settings-field-label">已配置服务器</span>
        <p className="settings-muted">
          {loading ? '读取中…' : `${visible.length} 个服务器 · ${totalTools} 个已发现工具`}
        </p>
        {[['服务器', standalone], ['来自插件', fromPlugins]].map(([label, group]) => group.length === 0 ? null : (
          <React.Fragment key={String(label)}>
            <h5 className="capability-group-title">{String(label)}</h5>
            <div className="settings-list">
          {(group as McpServerView[]).map(server => {
            const isOpen = expanded.has(server.id);
            const all = server.tools.map(item => item.name);
            const enabled = server.enabledTools ?? all;
            const toolCount = server.enabledTools ? server.enabledTools.length : all.length;
            return (
              <div className={`capability-row${server.enabled ? '' : ' off'}`} key={server.id}>
                <div className="capability-body">
                  <div className="capability-head">
                    <b>{server.name}</b>
                    <code>{server.id}</code>
                    <button
                      type="button"
                      className="settings-switch"
                      role="switch"
                      aria-checked={server.enabled}
                      aria-label={`${server.name}：${server.enabled ? '已启用' : '已停用'}`}
                      disabled={busy === server.id}
                      onClick={() => void run(
                        server.id,
                        () => window.agentAPI.setMcpServerEnabled(server.id, !server.enabled),
                        server.enabled ? '已停用并断开；配置与凭据保留。' : '已启用；点「连接」后才会发现工具。'
                      )}
                    />
                  </div>
                  <p className="settings-muted">{statusLine(server)}</p>
                  <p className="settings-muted">
                    {server.transport === 'streamable-http'
                      ? `Streamable HTTP · ${server.url ?? ''}`
                      : `${server.command} ${server.args.join(' ')}`}
                  </p>
                  {server.envKeys.length > 0 && <p className="settings-muted">环境变量键：{server.envKeys.join(', ')}</p>}
                  {server.headerKeys.length > 0 && <p className="settings-muted">HTTP 头键：{server.headerKeys.join(', ')}</p>}
                  {server.lastError && <p className="settings-error">{server.lastError}</p>}
                  <p className="settings-muted">
                    工具：{server.tools.length === 0 ? '连接后显示实际目录' : `${toolCount}/${server.tools.length} 已启用`}
                  </p>
                  <div className="settings-account">
                    {server.status !== 'ready' ? (
                      <button
                        className="btn"
                        type="button"
                        disabled={busy === server.id || !server.enabled}
                        onClick={() => void run(server.id, () => window.agentAPI.connectMcpServer(server.id), '已连接并刷新工具目录。')}
                      >
                        连接
                      </button>
                    ) : (
                      <>
                        <button
                          className="btn secondary"
                          type="button"
                          disabled={busy === server.id}
                          onClick={() => void run(server.id, () => window.agentAPI.refreshMcpServer(server.id), '已重新发现工具。')}
                        >
                          刷新工具
                        </button>
                        <button
                          className="btn ghost"
                          type="button"
                          disabled={busy === server.id}
                          onClick={() => void run(server.id, () => window.agentAPI.disconnectMcpServer(server.id), '已断开连接。')}
                        >
                          断开
                        </button>
                      </>
                    )}
                    <button
                      className="btn ghost"
                      type="button"
                      disabled={busy === server.id}
                      onClick={() => setExpanded(prev => {
                        const next = new Set(prev);
                        if (next.has(server.id)) next.delete(server.id);
                        else next.add(server.id);
                        return next;
                      })}
                    >
                      {isOpen ? '收起工具' : '选择工具'}
                    </button>
                    <button
                      className="btn ghost"
                      type="button"
                      disabled={busy === server.id}
                      onClick={() => void run(server.id, () => window.agentAPI.removeMcpServer(server.id), '已移除服务器配置。')}
                    >
                      移除
                    </button>
                  </div>

                  {isOpen && (
                    <div className="settings-field">
                      {server.tools.length === 0 ? (
                        <p className="settings-hint">还没有发现工具：先连接服务器。</p>
                      ) : (
                        <>
                          <div className="settings-account">
                            <button
                              className="btn secondary"
                              type="button"
                              disabled={busy === server.id}
                              onClick={() => void setTools(server, null, '已改为使用全部已发现工具。')}
                            >
                              全部启用
                            </button>
                            <button
                              className="btn ghost"
                              type="button"
                              disabled={busy === server.id}
                              onClick={() => void setTools(server, [], '已停用全部工具；任务不能再调用这个服务器。')}
                            >
                              全部停用
                            </button>
                          </div>
                          <div className="settings-list">
                            {server.tools.map(tool => {
                              const checked = enabled.includes(tool.name);
                              return (
                                <div className={`capability-row${checked ? '' : ' off'}`} key={tool.name}>
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    disabled={busy === server.id}
                                    aria-label={`${tool.name}：${checked ? '已启用' : '未启用'}`}
                                    onChange={event => void toggleTool(server, tool.name, event.target.checked)}
                                  />
                                  <div className="capability-body">
                                    <div className="capability-head">
                                      <b>{tool.name}</b>
                                    </div>
                                    <p>{tool.description || '（服务器没有提供说明）'}</p>
                                    <details>
                                      <summary className="settings-muted">查看参数 schema</summary>
                                      <pre className="settings-muted">{JSON.stringify(tool.inputSchema, null, 2)}</pre>
                                    </details>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
            </div>
          </React.Fragment>
        ))}
        {visible.length === 0 && !loading && (
          <p className="settings-muted">{servers.length === 0 ? '还没有配置 MCP 服务器。' : '没有匹配的服务器。'}</p>
        )}
      </div>
    </section>
  );
}
