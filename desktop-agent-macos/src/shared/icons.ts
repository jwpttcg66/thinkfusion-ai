/**
 * The two page-pane glyphs, as raw path data.
 *
 * They live in shared/ because two renderers draw them: the app window's page
 * bar, and the toolbar of a detached window — which is a `data:` URL assembled
 * in the main process and has no access to React components. When the paths were
 * written twice, the detached window kept a text button while the main window
 * had an icon, and the two windows disagreed about what the same action looks
 * like.
 *
 * Both are drawn for a 16x16 viewBox at 1.3 stroke, which stays legible at 13px
 * on a retina screen — the size the bar actually uses.
 */

/** Four corner brackets opening outward: "give this page more room". */
export const ICON_EXPAND_PATHS = ['M6 2.5H2.5V6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10'];

/**
 * An arrow returning to a wall: "put it back where it came from".
 *
 * Deliberately not the inverse of the expand glyph. Enter/exit-fullscreen icon
 * pairs read as one toggle, and these two actions are not a toggle: one moves a
 * live page into another window, the other moves it back.
 */
export const ICON_DOCK_BACK_PATHS = ['M2.5 3v10', 'M13 8H6.2M9 5.2 6.2 8 9 10.8'];

/**
 * An arrow chasing its own tail clockwise: 刷新.
 *
 * A page can wedge — the site's own script stops, the probe finds nothing, and
 * the only way back is to load the document again. That needs a button someone
 * can find, not a keyboard shortcut in a window that never had one.
 *
 * One arc and one corner, not the two-arrow version: at 13px a pair of arcs
 * merges into an ellipse and stops reading as anything.
 */
export const ICON_REFRESH_PATHS = [
  'M14 8a6 6 0 1 1-6-6c1.68 0 3.3.66 4.5 1.81L14 5.33',
  'M14 2v3.33h-3.33'
];

/**
 * A panel with its right column filled: 收起 / 展开.
 *
 * This replaced a chevron. A chevron says "move this right", which describes the
 * animation rather than the thing — and next to 放大's corner brackets it read as
 * a third state of the same button. A panel shape says what the control acts on,
 * which is why every app that folds a pane uses one.
 *
 * The filled column is the side the pane sits on. It is a separate path with a
 * fill, not a thick stroke: at 13px a stroke that wide closes the outline it is
 * meant to sit inside, and the glyph turns into a blob.
 */
export const ICON_PANEL_PATHS = [
  'M4.4 3.1h7.2a2.3 2.3 0 0 1 2.3 2.3v5.2a2.3 2.3 0 0 1-2.3 2.3H4.4a2.3 2.3 0 0 1-2.3-2.3V5.4a2.3 2.3 0 0 1 2.3-2.3z'
];
export const ICON_PANEL_FILL_PATHS = [
  'M9.4 3.1h2.2a2.3 2.3 0 0 1 2.3 2.3v5.2a2.3 2.3 0 0 1-2.3 2.3H9.4z'
];

/**
 * A ring, a hub, and eight teeth: 设置.
 *
 * The ring is what makes it a gear. A hub with radial ticks — which is what the
 * first attempt drew — reads as a sun at 13px, and the sun is already taken by
 * "brightness". Teeth on the outside of a circle read as machinery at any size.
 */
export const ICON_GEAR_PATHS = [
  'M8 3.4a4.6 4.6 0 1 0 0 9.2 4.6 4.6 0 0 0 0-9.2',
  'M8 6.1a1.9 1.9 0 1 0 0 3.8 1.9 1.9 0 0 0 0-3.8',
  'M8 3.4V1.6M8 12.6v1.8M3.4 8H1.6M12.6 8h1.8M4.75 4.75 3.47 3.47M11.25 11.25l1.28 1.28M11.25 4.75l1.28-1.28M4.75 11.25l-1.28 1.28'
];

/**
 * A dial with a needle: 页面诊断.
 *
 * A full circle rather than an open arc. At 13px the arc's gap closes up and
 * the whole thing reads as a hook; the closed circle with a needle survives the
 * size, and it is the shape the app this was modelled on uses.
 */
export const ICON_GAUGE_PATHS = ['M8 2.6a5.4 5.4 0 1 0 0 10.8 5.4 5.4 0 0 0 0-10.8', 'M8 8l3.4-3.8'];

/** 侧栏：新建、搜索、全部展开/收起、按目标分组。 */
export const ICON_PLUS_PATHS = ['M8 3v10', 'M3 8h10'];
export const ICON_SEARCH_PATHS = [
  'M7.1 2.8a4.3 4.3 0 1 0 0 8.6 4.3 4.3 0 0 0 0-8.6',
  'M10.4 10.4 13.4 13.4'
];
export const ICON_UNFOLD_PATHS = ['M4.6 6.1 8 2.8l3.4 3.3', 'M4.6 9.9 8 13.2l3.4-3.3'];
export const ICON_TARGET_PATHS = [
  'M8 2.7a5.3 5.3 0 1 0 0 10.6 5.3 5.3 0 0 0 0-10.6',
  'M8 5.4a2.6 2.6 0 1 0 0 5.2 2.6 2.6 0 0 0 0-5.2'
];

/** 侧栏工作区与行尾操作。 */
export const ICON_CHEVRON_RIGHT_PATHS = ['M6.1 3.8 10.3 8l-4.2 4.2'];
export const ICON_FOLDER_PATHS = [
  'M2.4 4.2h4l1.2 1.5h5.9v6.1a1.1 1.1 0 0 1-1.1 1.1H3.5a1.1 1.1 0 0 1-1.1-1.1z'
];
export const ICON_MORE_FILL_PATHS = [
  'M3.2 7a1 1 0 1 0 0 2 1 1 0 0 0 0-2',
  'M8 7a1 1 0 1 0 0 2 1 1 0 0 0 0-2',
  'M12.8 7a1 1 0 1 0 0 2 1 1 0 0 0 0-2'
];

/** 终端：一个方框里一道提示符，和别处的 24px 线稿同一套坐标。 */
export const ICON_TERMINAL_PATHS = ['M3 4.2l4.2 3.8L3 11.8', 'M8.6 12.4h4.6'];

/**
 * 一张纸加一支朝下的箭头：保存文档。
 *
 * 不是磁盘——磁盘在 13px 上会糊成一格方块，而且这台机器上「保存」的结果
 * 是一份文件，不是写回某个站点。折角说明是文档，箭头说明落到本机。
 */
export const ICON_SAVE_PATHS = [
  'M3 1.9h6.1L13 5.8v8.3H3z',
  'M9.1 1.9v3.9H13',
  'M8 7.1v5.2M5.9 10.2 8 12.3l2.1-2.1'
];

/**
 * 一张折角纸加三行字：保存为 Word。
 *
 * 跟「保存文档」共用纸的轮廓，差在里面——箭头是落到本机的 Markdown，
 * 横线是排过版的文档。13px 上写「W」会糊成一坨，所以不写字母。
 */
export const ICON_SAVE_WORD_PATHS = [
  'M3 1.9h6.1L13 5.8v8.3H3z',
  'M9.1 1.9v3.9H13',
  'M5.5 8.2h5M5.5 10.2h5M5.5 12.2h3.2'
];

/**
 * One `<svg>` for a path list, so both surfaces draw byte-identical glyphs.
 *
 * `filled` paths are drawn with `fill` instead of a stroke — a shape that is
 * solid on purpose (the panel's column), not a line that happens to be thick.
 */
export function iconSvg(paths: readonly string[], size = 13, filled: readonly string[] = []): string {
  const body = paths
    .map(path => `<path d="${path}" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>`)
    .join('');
  const solids = filled.map(path => `<path d="${path}" fill="currentColor" stroke="none"/>`).join('');
  return `<svg viewBox="0 0 16 16" width="${String(size)}" height="${String(size)}" aria-hidden="true" focusable="false">${body}${solids}</svg>`;
}
