/**
 * 渲染层外观应用与订阅。
 *
 * 主进程负责持久化、窗口底色/缩放和跨窗口广播；这里只把共享偏好映射成
 * DOM 属性与 CSS 变量。独立终端窗口没有 agentAPI，用 tfTerminal 的只读外观接口。
 */

import { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_APPEARANCE,
  effectiveColorScheme,
  effectiveReducedMotion,
  fontStack,
  normalizeAppearance,
  type AppearancePreferences
} from '../../shared/appearance';

const DARK_QUERY = '(prefers-color-scheme: dark)';
const REDUCED_QUERY = '(prefers-reduced-motion: reduce)';

export function applyAppearanceToDocument(preferences: AppearancePreferences): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const dark = typeof window.matchMedia === 'function' && window.matchMedia(DARK_QUERY).matches;
  const reduced = typeof window.matchMedia === 'function' && window.matchMedia(REDUCED_QUERY).matches;
  const scheme = effectiveColorScheme(preferences, dark);

  root.dataset.theme = preferences.themeId;
  root.dataset.colorScheme = scheme;
  root.dataset.reducedMotion = effectiveReducedMotion(preferences, reduced) ? 'on' : 'off';
  root.style.colorScheme = scheme;
  root.style.setProperty('--font-ui', fontStack(preferences, 'ui'));
  root.style.setProperty('--font-code', fontStack(preferences, 'code'));
  root.style.setProperty('--font-terminal', fontStack(preferences, 'terminal'));
}

async function readAppearance(): Promise<AppearancePreferences> {
  try {
    if (window.agentAPI?.getAppearance) return normalizeAppearance(await window.agentAPI.getAppearance());
    if (window.tfTerminal?.appearance) return normalizeAppearance(await window.tfTerminal.appearance());
  } catch {
    // 读不到就用默认外观；不能让设置故障阻止窗口渲染。
  }
  return { ...DEFAULT_APPEARANCE };
}

function subscribeAppearance(listener: (preferences: AppearancePreferences) => void): () => void {
  if (window.agentAPI?.onAppearanceChanged) return window.agentAPI.onAppearanceChanged(listener);
  if (window.tfTerminal?.onAppearanceChanged) return window.tfTerminal.onAppearanceChanged(listener);
  return () => undefined;
}

export function useAppearance(): AppearancePreferences {
  const [preferences, setPreferences] = useState<AppearancePreferences>({ ...DEFAULT_APPEARANCE });
  const latest = useRef(preferences);

  useEffect(() => {
    let live = true;
    /**
     * 同步更新 latest 再应用。
     *
     * 原来 latest 只在 React 重渲染时更新；外观事件到达后，系统深浅色的
     * matchMedia 回调会在同一次渲染之前触发，拿旧的 latest 把刚应用的深色
     * 又覆盖回浅色——设置已是深色，界面仍是浅色（真机 2026-12-12）。
     */
    const apply = (next: AppearancePreferences) => {
      latest.current = next;
      setPreferences(next);
      applyAppearanceToDocument(next);
    };
    // 先订阅再读一次：读取是异步的，如果先读后订阅，中间到达的外观变更会丢。
    const unsubscribe = subscribeAppearance(apply);
    void readAppearance().then(next => {
      if (!live) return;
      apply(next);
    });
    const dark = window.matchMedia?.(DARK_QUERY);
    const reduced = window.matchMedia?.(REDUCED_QUERY);
    const reapply = () => applyAppearanceToDocument(latest.current);
    dark?.addEventListener?.('change', reapply);
    reduced?.addEventListener?.('change', reapply);
    return () => {
      live = false;
      unsubscribe();
      dark?.removeEventListener?.('change', reapply);
      reduced?.removeEventListener?.('change', reapply);
    };
  }, []);

  return preferences;
}
