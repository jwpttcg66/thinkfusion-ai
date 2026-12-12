/**
 * 外观设置：配色、主题、三类字体、缩放和减弱动态效果。
 *
 * 所有值由主进程持久化并广播；这里不直接写 localStorage。字体输入在
 * 失焦/回车或点「保存字体」时提交，避免每敲一个字符就写盘。
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  APPEARANCE_COLOR_SCHEMES,
  APPEARANCE_REDUCED_MOTION,
  APPEARANCE_THEMES,
  APPEARANCE_ZOOM_STEPS,
  DEFAULT_CODE_FONT,
  DEFAULT_TERMINAL_FONT,
  DEFAULT_UI_FONT,
  type AppearancePatch,
  type AppearancePreferences,
  type AppearanceColorScheme,
  type AppearanceReducedMotion,
  type AppearanceThemeId
} from '../../../shared/appearance';

export function AppearanceSettingsSection(props: {
  appearance: AppearancePreferences;
  onChange: (patch: AppearancePatch) => Promise<string>;
  onReset: () => Promise<string>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [uiFont, setUiFont] = useState(props.appearance.uiFont);
  const [codeFont, setCodeFont] = useState(props.appearance.codeFont);
  const [terminalFont, setTerminalFont] = useState(props.appearance.terminalFont);

  useEffect(() => {
    setUiFont(props.appearance.uiFont);
    setCodeFont(props.appearance.codeFont);
    setTerminalFont(props.appearance.terminalFont);
  }, [props.appearance.uiFont, props.appearance.codeFont, props.appearance.terminalFont]);

  const dirtyFonts = uiFont !== props.appearance.uiFont
    || codeFont !== props.appearance.codeFont
    || terminalFont !== props.appearance.terminalFont;

  const submit = async (patch: AppearancePatch) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setSaved('');
    const reason = await props.onChange(patch);
    setBusy(false);
    if (reason) {
      setError(`尚未持久化：${reason}`);
      return;
    }
    setSaved('已保存，重启后保留');
  };

  const saveFonts = async () => {
    await submit({ uiFont, codeFont, terminalFont });
  };

  const reset = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    setSaved('');
    const reason = await props.onReset();
    setBusy(false);
    if (reason) {
      setError(`恢复默认失败：${reason}`);
      return;
    }
    setSaved('已恢复默认外观');
  };

  const themeCards = useMemo(() => APPEARANCE_THEMES.map(theme => ({
    ...theme,
    active: props.appearance.themeId === theme.id
  })), [props.appearance.themeId]);

  return (
    <section className="settings-section appearance-section">
      <h3>外观</h3>
      <p className="settings-lead">
        配色、主题、字体、缩放和动效即时应用，并保存在这台机器上；只重置外观，不影响会话、任务和工程数据。
      </p>

      <div className="settings-field">
        <span className="settings-field-label">配色方案</span>
        <div className="settings-choices" role="group" aria-label="配色方案">
          {APPEARANCE_COLOR_SCHEMES.map(item => (
            <button
              key={item.id}
              type="button"
              className={`settings-choice${props.appearance.colorScheme === item.id ? ' active' : ''}`}
              disabled={busy}
              aria-pressed={props.appearance.colorScheme === item.id}
              onClick={() => void submit({ colorScheme: item.id as AppearanceColorScheme })}
            >
              <b>{item.label}</b>
              <span>{item.detail}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="settings-field">
        <span className="settings-field-label">主题</span>
        <div className="appearance-theme-grid">
          {themeCards.map(theme => (
            <button
              key={theme.id}
              type="button"
              className={`appearance-theme-card${theme.active ? ' is-active' : ''}`}
              disabled={busy}
              aria-pressed={theme.active}
              onClick={() => void submit({ themeId: theme.id as AppearanceThemeId })}
            >
              <span className={`appearance-theme-swatch is-${theme.id}`} aria-hidden>
                <i /><i /><i />
              </span>
              <span className="appearance-theme-copy">
                <b>{theme.label}</b>
                <span>{theme.detail}</span>
              </span>
            </button>
          ))}
        </div>
      </div>

      <div className="settings-field">
        <span className="settings-field-label">字体</span>
        <div className="appearance-font-list">
          <FontRow
            label="界面字体"
            hint="导航、设置、输入区、会话正文和 Markdown 排版。"
            value={uiFont}
            fallback={DEFAULT_UI_FONT}
            sample="ThinkFusion 会话中文 English 123"
            onChange={setUiFont}
          />
          <FontRow
            label="代码字体"
            hint="代码块、源码预览、Diff 和代码样式的工具输出。"
            value={codeFont}
            fallback={DEFAULT_CODE_FONT}
            sample="const total = rows.length; // 代码 123"
            mono
            onChange={setCodeFont}
          />
          <FontRow
            label="终端字体"
            hint="内嵌终端和独立终端共用；会话与历史输出保持不变。"
            value={terminalFont}
            fallback={DEFAULT_TERMINAL_FONT}
            sample="$ npm test -- --grep 外观"
            mono
            onChange={setTerminalFont}
          />
        </div>
        <div className="appearance-font-actions">
          <button className="btn secondary" type="button" disabled={busy || !dirtyFonts} onClick={() => void saveFonts()}>
            保存字体
          </button>
          <span className="settings-muted">留空即恢复默认字体栈；保存后立即生效。</span>
        </div>
      </div>

      <div className="settings-field">
        <span className="settings-field-label">缩放</span>
        <div className="appearance-zoom-row" role="group" aria-label="缩放">
          {APPEARANCE_ZOOM_STEPS.map(step => (
            <button
              key={step}
              type="button"
              className={`appearance-zoom-btn${props.appearance.zoom === step ? ' is-active' : ''}`}
              disabled={busy}
              aria-pressed={props.appearance.zoom === step}
              onClick={() => void submit({ zoom: step })}
            >
              {Math.round(step * 100)}%
            </button>
          ))}
        </div>
        <p className="settings-hint">嵌入的第三方网页保留自身缩放；应用窗口、预览和终端同时更新边界。</p>
      </div>

      <div className="settings-field">
        <span className="settings-field-label">减弱动态效果</span>
        <div className="settings-choices" role="group" aria-label="减弱动态效果">
          {APPEARANCE_REDUCED_MOTION.map(item => (
            <button
              key={item.id}
              type="button"
              className={`settings-choice${props.appearance.reducedMotion === item.id ? ' active' : ''}`}
              disabled={busy}
              aria-pressed={props.appearance.reducedMotion === item.id}
              onClick={() => void submit({ reducedMotion: item.id as AppearanceReducedMotion })}
            >
              <b>{item.label}</b>
              <span>{item.detail}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="appearance-footer">
        <button className="btn ghost" type="button" disabled={busy} onClick={() => void reset()}>
          恢复默认外观
        </button>
        {saved ? <span className="appearance-saved">{saved}</span> : null}
        {error ? <span className="settings-error">{error}</span> : null}
      </div>
    </section>
  );
}

function FontRow(props: {
  label: string;
  hint: string;
  value: string;
  fallback: string;
  sample: string;
  mono?: boolean;
  onChange: (value: string) => void;
}) {
  const preview = props.value.trim() || props.fallback;
  return (
    <div className="appearance-font-row">
      <div className="appearance-font-copy">
        <b>{props.label}</b>
        <span>{props.hint}</span>
      </div>
      <input
        className="appearance-font-input"
        value={props.value}
        placeholder={props.fallback}
        spellCheck={false}
        aria-label={props.label}
        onChange={event => props.onChange(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter') (event.currentTarget as HTMLInputElement).blur();
        }}
      />
      <span
        className={`appearance-font-sample${props.mono ? ' is-mono' : ''}`}
        style={{ fontFamily: preview }}
      >
        {props.sample}
      </span>
    </div>
  );
}
