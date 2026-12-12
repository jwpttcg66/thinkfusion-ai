/**
 * 外观偏好：配色、主题、三类字体、缩放和减弱动态效果。
 *
 * 只放共享类型与纯函数。读写在主进程（appearance.json），渲染层通过
 * preload 的白名单接口取；缺字段、未知主题或越界缩放逐项回退，保留原有
 * 浅色外观，不改会话/任务/工程数据。
 */

export const APPEARANCE_VERSION = 1;

export type AppearanceColorScheme = 'system' | 'light' | 'dark';
export type AppearanceThemeId = 'default' | 'high-contrast';
export type AppearanceReducedMotion = 'system' | 'on' | 'off';
export type EffectiveColorScheme = 'light' | 'dark';

export interface AppearancePreferences {
  version: typeof APPEARANCE_VERSION;
  colorScheme: AppearanceColorScheme;
  themeId: AppearanceThemeId;
  /** 导航、设置、输入、会话正文用的字体栈；空串表示默认。 */
  uiFont: string;
  /** 代码块、源码预览、Diff、代码样式工具输出。 */
  codeFont: string;
  /** 内嵌和独立终端。 */
  terminalFont: string;
  /** 0.8 / 0.9 / 1 / 1.1 / 1.25 / 1.5。 */
  zoom: number;
  reducedMotion: AppearanceReducedMotion;
}

export type AppearancePatch = Partial<Omit<AppearancePreferences, 'version'>>;

export const APPEARANCE_ZOOM_STEPS = [0.8, 0.9, 1, 1.1, 1.25, 1.5] as const;

export const DEFAULT_UI_FONT =
  "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif";
export const DEFAULT_CODE_FONT =
  "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace";
export const DEFAULT_TERMINAL_FONT = DEFAULT_CODE_FONT;

export const DEFAULT_APPEARANCE: AppearancePreferences = {
  version: APPEARANCE_VERSION,
  colorScheme: 'system',
  themeId: 'default',
  uiFont: '',
  codeFont: '',
  terminalFont: '',
  zoom: 1,
  reducedMotion: 'system'
};

export const APPEARANCE_THEMES: ReadonlyArray<{
  id: AppearanceThemeId;
  label: string;
  detail: string;
}> = [
  {
    id: 'default',
    label: 'ThinkFusion 默认',
    detail: '低饱和表面，强调色保持蓝紫；浅深两套都保持当前阅读节奏。'
  },
  {
    id: 'high-contrast',
    label: '高对比',
    detail: '更深的文字与更强的边框/焦点，适合长时间核对日志和差异。'
  }
];

export const APPEARANCE_COLOR_SCHEMES: ReadonlyArray<{
  id: AppearanceColorScheme;
  label: string;
  detail: string;
}> = [
  { id: 'system', label: '跟随系统', detail: '系统换浅深色时，已打开的应用窗口即时跟随。' },
  { id: 'light', label: '浅色', detail: '固定浅色，不跟随系统。' },
  { id: 'dark', label: '深色', detail: '固定深色，不跟随系统。' }
];

export const APPEARANCE_REDUCED_MOTION: ReadonlyArray<{
  id: AppearanceReducedMotion;
  label: string;
  detail: string;
}> = [
  { id: 'system', label: '跟随系统', detail: '使用系统的减弱动态效果设置。' },
  { id: 'on', label: '开启', detail: '关闭脉冲、平滑滚动和装饰性过渡；状态与流式正文继续更新。' },
  { id: 'off', label: '关闭', detail: '保留应用自身的动效。' }
];

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value.trim().slice(0, 240) : fallback;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? value as T
    : fallback;
}

function normalizeZoom(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return 1;
  return APPEARANCE_ZOOM_STEPS.reduce((best, step) =>
    Math.abs(step - numeric) < Math.abs(best - numeric) ? step : best
  , 1);
}

/** 任何输入都能得到一个可用的外观；未知值逐项回退。 */
export function normalizeAppearance(input: unknown): AppearancePreferences {
  const raw = input && typeof input === 'object' ? input as Record<string, unknown> : {};
  return {
    version: APPEARANCE_VERSION,
    colorScheme: oneOf(raw.colorScheme, ['system', 'light', 'dark'], 'system'),
    themeId: oneOf(raw.themeId, ['default', 'high-contrast'], 'default'),
    uiFont: text(raw.uiFont),
    codeFont: text(raw.codeFont),
    terminalFont: text(raw.terminalFont),
    zoom: normalizeZoom(raw.zoom),
    reducedMotion: oneOf(raw.reducedMotion, ['system', 'on', 'off'], 'system')
  };
}

/** 合并补丁并逐项规范化；空字体串表示恢复默认字体栈。 */
export function mergeAppearance(
  current: AppearancePreferences,
  patch: AppearancePatch
): AppearancePreferences {
  return normalizeAppearance({
    ...current,
    ...patch,
    version: APPEARANCE_VERSION
  });
}

export function effectiveColorScheme(
  preferences: AppearancePreferences,
  systemDark: boolean
): EffectiveColorScheme {
  if (preferences.colorScheme === 'light') return 'light';
  if (preferences.colorScheme === 'dark') return 'dark';
  return systemDark ? 'dark' : 'light';
}

export function effectiveReducedMotion(
  preferences: AppearancePreferences,
  systemReduced: boolean
): boolean {
  if (preferences.reducedMotion === 'on') return true;
  if (preferences.reducedMotion === 'off') return false;
  return systemReduced;
}

export function fontStack(preferences: AppearancePreferences, kind: 'ui' | 'code' | 'terminal'): string {
  const value = kind === 'ui'
    ? preferences.uiFont
    : kind === 'code'
      ? preferences.codeFont
      : preferences.terminalFont;
  const fallback = kind === 'ui' ? DEFAULT_UI_FONT : kind === 'code' ? DEFAULT_CODE_FONT : DEFAULT_TERMINAL_FONT;
  return value.trim() || fallback;
}

/** 主进程给浏览器窗口用的底色；与 CSS 的 --bg 保持同一套主题。 */
export function appearanceWindowBackground(
  preferences: AppearancePreferences,
  systemDark: boolean
): string {
  const scheme = effectiveColorScheme(preferences, systemDark);
  if (preferences.themeId === 'high-contrast') {
    return scheme === 'dark' ? '#000000' : '#ffffff';
  }
  return scheme === 'dark' ? '#111318' : '#ffffff';
}

/** 终端配色：浅色主题用浅底，深色/高对比用深底，保证 ANSI 对比度。 */
export function terminalPalette(
  preferences: AppearancePreferences,
  systemDark: boolean
): { background: string; foreground: string; cursor: string; selectionBackground: string } {
  const scheme = effectiveColorScheme(preferences, systemDark);
  const highContrast = preferences.themeId === 'high-contrast';
  if (scheme === 'light' && !highContrast) {
    return {
      background: '#fbfbfc',
      foreground: '#23262d',
      cursor: '#4d6bfe',
      selectionBackground: 'rgba(77, 107, 254, 0.22)'
    };
  }
  if (highContrast) {
    return {
      background: '#000000',
      foreground: '#ffffff',
      cursor: '#ffff00',
      selectionBackground: 'rgba(255, 255, 0, 0.25)'
    };
  }
  return {
    background: '#111318',
    foreground: '#d7dae0',
    cursor: '#9db1ff',
    selectionBackground: 'rgba(157, 177, 255, 0.25)'
  };
}
