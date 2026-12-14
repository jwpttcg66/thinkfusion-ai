/**
 * 外观设置：偏好规范化、持久化与接线。
 *
 * 覆盖：
 * 1. 缺字段/未知主题/越界缩放逐项回退，保留浅色默认；
 * 2. 字体空串回默认，三类字体互不影响；
 * 3. 跟随系统/显式浅深色、减弱动效的生效值；
 * 4. appearance.json 保存、重读和恢复默认；坏 JSON 不阻止启动；
 * 5. 设置页、preload、主进程、CSS 与终端读同一份偏好。
 *
 * Run with: npm run test:appearance
 */
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  APPEARANCE_VERSION,
  DEFAULT_APPEARANCE,
  DEFAULT_CODE_FONT,
  DEFAULT_UI_FONT,
  appearanceWindowBackground,
  effectiveColorScheme,
  effectiveReducedMotion,
  fontStack,
  mergeAppearance,
  normalizeAppearance,
  terminalPalette
} from '../out-test/shared/appearance.js';
import { AppearanceStore } from '../out-test/main/appearance-store.js';

const dir = mkdtempSync(join(tmpdir(), 'tf-appearance-'));
after(() => rmSync(dir, { recursive: true, force: true }));

test('默认与坏值逐项回退：未知主题、越界缩放、空字体', () => {
  const defaults = normalizeAppearance(null);
  assert.equal(defaults.version, APPEARANCE_VERSION);
  assert.equal(defaults.colorScheme, 'system');
  assert.equal(defaults.themeId, 'default');
  assert.equal(defaults.zoom, 1);
  assert.equal(defaults.reducedMotion, 'system');
  assert.equal(defaults.uiFont, '');

  const bad = normalizeAppearance({
    colorScheme: 'neon',
    themeId: 'purple',
    zoom: 99,
    reducedMotion: 'sometimes',
    uiFont: 7,
    codeFont: '   Fira Code   '
  });
  assert.equal(bad.colorScheme, 'system');
  assert.equal(bad.themeId, 'default');
  assert.equal(bad.zoom, 1.5);
  assert.equal(bad.reducedMotion, 'system');
  assert.equal(bad.uiFont, '');
  assert.equal(bad.codeFont, 'Fira Code');
});

test('缩放只落在允许档位，最近档为结果', () => {
  assert.equal(normalizeAppearance({ zoom: 0.79 }).zoom, 0.8);
  assert.equal(normalizeAppearance({ zoom: 0.94 }).zoom, 0.9);
  assert.equal(normalizeAppearance({ zoom: 1.06 }).zoom, 1.1);
  assert.equal(normalizeAppearance({ zoom: 1.22 }).zoom, 1.25);
  assert.equal(normalizeAppearance({ zoom: 1.4 }).zoom, 1.5);
  assert.equal(normalizeAppearance({ zoom: Number.NaN }).zoom, 1);
});

test('字体空串回默认；界面/代码/终端互相独立', () => {
  const custom = mergeAppearance(DEFAULT_APPEARANCE, {
    uiFont: 'Noto Sans SC',
    codeFont: 'Fira Code',
    terminalFont: 'JetBrains Mono'
  });
  assert.equal(fontStack(custom, 'ui'), 'Noto Sans SC');
  assert.equal(fontStack(custom, 'code'), 'Fira Code');
  assert.equal(fontStack(custom, 'terminal'), 'JetBrains Mono');
  const empty = mergeAppearance(custom, { uiFont: '', codeFont: '', terminalFont: '' });
  assert.equal(fontStack(empty, 'ui'), DEFAULT_UI_FONT);
  assert.equal(fontStack(empty, 'code'), DEFAULT_CODE_FONT);
});

test('配色与减弱动效：跟随系统与显式设置', () => {
  assert.equal(effectiveColorScheme({ ...DEFAULT_APPEARANCE, colorScheme: 'system' }, true), 'dark');
  assert.equal(effectiveColorScheme({ ...DEFAULT_APPEARANCE, colorScheme: 'system' }, false), 'light');
  assert.equal(effectiveColorScheme({ ...DEFAULT_APPEARANCE, colorScheme: 'light' }, true), 'light');
  assert.equal(effectiveColorScheme({ ...DEFAULT_APPEARANCE, colorScheme: 'dark' }, false), 'dark');
  assert.equal(effectiveReducedMotion({ ...DEFAULT_APPEARANCE, reducedMotion: 'system' }, true), true);
  assert.equal(effectiveReducedMotion({ ...DEFAULT_APPEARANCE, reducedMotion: 'system' }, false), false);
  assert.equal(effectiveReducedMotion({ ...DEFAULT_APPEARANCE, reducedMotion: 'on' }, false), true);
  assert.equal(effectiveReducedMotion({ ...DEFAULT_APPEARANCE, reducedMotion: 'off' }, true), false);
});

test('窗口底色与终端配色随主题/深浅变化', () => {
  assert.equal(appearanceWindowBackground(DEFAULT_APPEARANCE, false), '#ffffff');
  assert.equal(appearanceWindowBackground(DEFAULT_APPEARANCE, true), '#111318');
  assert.equal(appearanceWindowBackground({ ...DEFAULT_APPEARANCE, colorScheme: 'dark' }, false), '#111318');
  assert.equal(
    appearanceWindowBackground({ ...DEFAULT_APPEARANCE, themeId: 'high-contrast', colorScheme: 'light' }, true),
    '#ffffff'
  );
  assert.equal(
    appearanceWindowBackground({ ...DEFAULT_APPEARANCE, themeId: 'high-contrast', colorScheme: 'dark' }, false),
    '#000000'
  );
  const light = terminalPalette({ ...DEFAULT_APPEARANCE, colorScheme: 'light' }, true);
  const dark = terminalPalette({ ...DEFAULT_APPEARANCE, colorScheme: 'dark' }, false);
  assert.notEqual(light.background, dark.background);
  assert.match(light.background, /^#[0-9a-f]{6}$/i);
  assert.match(dark.background, /^#[0-9a-f]{6}$/i);
});

test('appearance.json：保存、重读、坏 JSON 回退、恢复默认', () => {
  const file = join(dir, 'appearance.json');
  const store = new AppearanceStore(file);
  assert.deepEqual(store.read(), DEFAULT_APPEARANCE);

  const saved = store.save({ colorScheme: 'dark', themeId: 'high-contrast', zoom: 1.25, uiFont: 'Noto Sans SC' });
  assert.equal(saved.colorScheme, 'dark');
  assert.equal(saved.themeId, 'high-contrast');
  assert.equal(saved.zoom, 1.25);
  assert.equal(saved.uiFont, 'Noto Sans SC');

  const reread = new AppearanceStore(file);
  assert.deepEqual(reread.read(), saved);

  writeFileSync(file, '{ not json', 'utf8');
  assert.deepEqual(new AppearanceStore(file).read(), DEFAULT_APPEARANCE);

  const reset = new AppearanceStore(file).reset();
  assert.deepEqual(reset, DEFAULT_APPEARANCE);
  const onDisk = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(onDisk.version, APPEARANCE_VERSION);
  assert.equal(onDisk.colorScheme, 'system');
});

test('设置页/preload/主进程/CSS/终端共用同一份外观偏好', () => {
  const read = file => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
  const settings = read('renderer/src/components/SettingsPanel.tsx');
  const section = read('renderer/src/components/AppearanceSettingsSection.tsx');
  const preload = read('preload/index.ts');
  const terminalPreload = read('preload/terminal.ts');
  const main = read('main/index.ts');
  const css = read('renderer/src/style.css');
  const terminal = read('renderer/src/components/TerminalPanel.tsx');
  const agentTerminal = read('renderer/src/components/AgentTerminal.tsx');

  assert.match(settings, /id: 'appearance'/);
  assert.match(settings, /<AppearanceSettingsSection/);
  assert.match(section, /配色方案/);
  assert.match(section, /界面字体/);
  assert.match(section, /代码字体/);
  assert.match(section, /终端字体/);
  assert.match(section, /恢复默认外观/);
  assert.match(preload, /getAppearance: \(\) => ipcRenderer\.invoke\('appearance:get'\)/);
  assert.match(preload, /setAppearance: patch => ipcRenderer\.invoke\('appearance:set', patch\)/);
  assert.match(preload, /onAppearanceChanged/);
  assert.match(terminalPreload, /terminal:appearance/);
  assert.match(main, /'appearance:get'/);
  assert.match(main, /'appearance:set'/);
  assert.match(main, /'appearance:reset'/);
  assert.match(main, /nativeTheme\.themeSource/);
  assert.match(main, /setZoomFactor\(appearance\.zoom\)/);
  assert.match(css, /\[data-color-scheme='dark'\]/);
  // 左侧目录区原来写死浅色，深色只改变量不生效；这里逐项守住深色覆盖。
  for (const selector of [
    "\\[data-color-scheme='dark'\\] \\.sidebar \\{",
    "\\[data-color-scheme='dark'\\] \\.task-item \\{",
    "\\[data-color-scheme='dark'\\] \\.task-item\\.active",
    "\\[data-color-scheme='dark'\\] \\.workspace-search",
    "\\[data-color-scheme='dark'\\] \\.ws-row",
    "\\[data-color-scheme='dark'\\] \\.folder-row",
    "\\[data-color-scheme='dark'\\] \\.side-icon"
  ]) {
    assert.match(css, new RegExp(selector), `缺少深色覆盖：${selector}`);
  }
  assert.match(css, /\[data-theme='high-contrast'\]/);
  assert.match(css, /\[data-reduced-motion='on'\]/);
  assert.match(css, /--font-code/);
  assert.match(terminal, /useAppearance/);
  assert.match(terminal, /fontStack\(appearance, 'terminal'\)/);
  assert.match(agentTerminal, /useAppearance/);
});
