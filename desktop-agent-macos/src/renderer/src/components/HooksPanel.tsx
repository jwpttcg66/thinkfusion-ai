import React, { useEffect, useState } from 'react';
import type { HookEntryView } from '../../../shared/hooks';

/**
 * 钩子设置。
 *
 * 只展示真实配置里的钩子：来自用户 hooks.json（与 Codex / Claude 同形，
 * 可以直接放 rtk 的命令钩子）。本版本执行 PreToolUse / PostToolUse；
 * 其它事件可以配置，但会明确标为「本版本不执行」。
 */
export function HooksPanel() {
  const [entries, setEntries] = useState<HookEntryView[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [configPath, setConfigPath] = useState('');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState('');
  const [note, setNote] = useState('');

  const reload = async () => {
    try {
      const result = await window.agentAPI.reloadHooks();
      setEntries(result.entries);
      setErrors(result.errors);
      setConfigPath(result.path);
    } catch (error) {
      setErrors([error instanceof Error ? error.message : String(error)]);
    }
  };

  useEffect(() => {
    void reload();
  }, []);

  const save = async () => {
    setBusy(true);
    setNote('');
    try {
      const result = await window.agentAPI.saveHooks(text);
      setEntries(result.entries);
      setErrors(result.errors);
      if (result.errors.length === 0) {
        setText('');
        setNote('已保存到钩子配置。');
      }
    } catch (error) {
      setErrors([error instanceof Error ? error.message : String(error)]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-section">
      <header className="plugin-page-head">
        <div>
          <h3>钩子</h3>
          <p className="settings-lead plugin-subtitle">
            通过配置和已启用的插件管理生命周期钩子。钩子是外部命令：事件以 JSON 写入 stdin，
            输出决定放行、拒绝或改写参数。
          </p>
        </div>
        <div className="settings-account">
          <button className="btn ghost" type="button" disabled={busy} onClick={() => void reload()}>
            刷新
          </button>
        </div>
      </header>

      {errors.length > 0 && (
        <div className="settings-field">
          {errors.map((error, index) => <p className="settings-error" key={`${String(index)}-${error}`}>{error}</p>)}
        </div>
      )}

      <div className="settings-field">
        <h4 className="plugin-group-title">来自配置</h4>
        <div className="capability-row plugin-row">
          <span className="plugin-row-icon" aria-hidden>⚙</span>
          <div className="capability-body">
            <div className="capability-head">
              <b>用户配置</b>
              <span className="plugin-row-scope">{entries.length} 个钩子</span>
            </div>
            {configPath && <p className="plugin-row-meta">{configPath}</p>}
          </div>
          <button
            type="button"
            className="btn ghost"
            aria-expanded={open}
            onClick={() => setOpen(value => !value)}
          >
            {open ? '收起' : '展开'}
          </button>
        </div>
        {open && (
          <div className="settings-list" style={{ marginTop: 8 }}>
            {entries.length === 0 && <p className="settings-muted">还没有配置钩子。</p>}
            {entries.map((entry, index) => (
              <div className="capability-row plugin-row" key={`${entry.event}-${entry.command}-${String(index)}`}>
                <span className="plugin-row-icon" aria-hidden>⌘</span>
                <div className="capability-body">
                  <div className="capability-head">
                    <b>{entry.event}</b>
                    <span className="plugin-row-scope">
                      {entry.dispatched ? '本版本执行' : '本版本不执行'} · 超时 {entry.timeoutSec}s
                    </span>
                  </div>
                  <p className="plugin-row-desc"><code>{entry.command}</code></p>
                  <p className="plugin-row-meta">匹配工具：{entry.matcher ?? '全部'}</p>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="settings-field">
        <span className="settings-field-label">添加 / 编辑配置（JSON）</span>
        <textarea
          className="settings-name-input"
          rows={8}
          spellCheck={false}
          value={text}
          aria-label="钩子配置 JSON"
          placeholder={'{\n  "hooks": {\n    "PreToolUse": [\n      { "matcher": "shell.run", "hooks": [ { "type": "command", "command": "rtk hook codex" } ] }\n    ]\n  }\n}'}
          onChange={event => setText(event.target.value)}
        />
        <div className="settings-account">
          <button className="btn" type="button" disabled={busy || !text.trim()} onClick={() => void save()}>
            {busy ? '保存中…' : '保存'}
          </button>
        </div>
        {note && <p className="settings-hint">{note}</p>}
      </div>
    </section>
  );
}
