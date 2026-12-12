# 外观设置真机验收（2026-12-09）

## 结论

外观设置已落地：配色方案、主题、三类字体、缩放和减弱动态效果都能即时应用，
重启后保留，并可恢复默认。深色/高对比下设置页、主会话、任务工作台和交付卡可读；
首帧使用主进程窗口底色与应用前的外观，没有明显白闪。

## 环境

- 方案核对点：`main@bb9293e`
- 启动：默认数据目录、worktree `desktop-agent-macos`、CDP 9333
- 未设置 `THINKFUSION_USER_DATA`

## 真机结果

### 1. 设置页与默认值

- 设置侧栏新增「外观」；首屏为「跟随系统 / ThinkFusion 默认 / 100% / 跟随系统」。
- 默认 `colorScheme=system`、`themeId=default`、三类字体为空、`zoom=1`、
  `reducedMotion=system`；系统为浅色时 `data-color-scheme=light`。

### 2. 深色 / 高对比

- 点「深色」后 `data-color-scheme=dark`，`--bg=#111318`、`--text=#e6e8ee`。
- 点「高对比」后 `data-theme=high-contrast`；设置面板背景 `rgb(0,0,0)`，
  正文与边框使用高对比变量。
- 修复了首次深色验收发现的问题：`.diag-panel` 原来写死白底，导致设置标题和
  外观页仍是白底浅字；现在使用 `var(--bg)` / `var(--text)`，截图见
  [settings-dark.png](settings-dark.png)。
- 真实任务页在深色下可读，目标物、结论和输入区没有白底残留，见
  [task-dark.png](task-dark.png)。

### 3. 缩放

运行中切换 `window.agentAPI.setAppearance({zoom})`，在同一窗口读取 `innerWidth`：

| 缩放 | innerWidth |
| --- | --- |
| 80% | 1890 |
| 100% | 1512 |
| 150% | 1008 |

主进程 `webContents.setZoomFactor` 生效；重新打开窗口后 150% 仍为 1008。
设置页、输入区、审批/预览控件在 150% 下仍可操作。

### 4. 字体

- 设置 `uiFont=Noto Sans SC`、`codeFont=Fira Code`、`terminalFont=JetBrains Mono`。
- 根元素 `--font-ui` / `--font-code` 更新；`body` 计算字体为 `"Noto Sans SC"`；
  设置页字体样例同步变化。
- 代码字体通过全局 `pre/code` 规则落到代码块、源码预览和 Diff；终端组件读取同一份
  `terminalFont`，主窗口与独立终端共用。

### 5. 减弱动态效果

- 选择「开启」后 `data-reduced-motion=on`；
- 抽样的脉冲元素计算样式 `animationDuration=1e-06s`；
- 真实任务状态、流式正文和事件更新仍继续（只停动画/过渡，不停止状态）。

### 6. 重启恢复与复位

- 写入并重读 `~/Library/Application Support/thinkfusion-ai/appearance.json`：
  `dark + high-contrast + Noto/Fira/JetBrains + zoom 1.5 + reducedMotion on`。
- 关闭并重新启动后，设置值与 DOM 变量一致，`innerWidth=1008`（150%），
  首屏为深色，见 [restart-dark.png](restart-dark.png)。
- 点「恢复默认外观」后回到 `system / default / 空字体 / 100% / system`，
  `appearance.json` 写回默认值。验收结束已复位，未把测试外观留给用户。

## 自动化

```bash
npm run typecheck
npm run build
npm run test:appearance       # 7/7
npm run test:protocol
npm run test:capabilities
npm run test:terminal
npm run test:ui-progress
```

`test:appearance` 覆盖：坏值逐项回退、缩放档位、三类字体独立与空串回默认、
跟随系统/显式配色与动效、窗口底色/终端配色、`appearance.json` 保存/重读/坏 JSON/
恢复默认，以及设置页、preload、主进程、CSS、终端接线。

## 未覆盖

- 独立终端窗口的运行中切字体（没有真实活跃 PTY 样本；`TerminalPanel`/`AgentTerminal`
  使用同一偏好 hook，自动化断言接线）。
- 系统浅深色切换的真实事件（验收时系统为浅色；已验证「跟随系统」映射和显式模式）。
- 嵌入的第三方网页是原生 `WebContentsView`，其页面自身配色不由应用 CSS 控制；
  只验证应用侧边界和窗口底色。
