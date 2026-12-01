# OpenIDEA 运行配置复测（2026-12-01）

## 现象

在 OpenIDEA 里运行 `ThinkFusion Dev` 时，Debug 控制台只有：

```
Could not read source map for file:///opt/homebrew/lib/node_modules/npm/node_modules/walk-up-path/dist/commonjs/index.js: ENOENT ...
Could not read source map for file:///opt/homebrew/lib/node_modules/npm/node_modules/isexe/dist/commonjs/index.min.js: ENOENT ...
Session finished
```

看起来像「跑不起来」。

## 根因

OpenIDEA 自身是 Electron，派生子进程继承 `ELECTRON_RUN_AS_NODE=1`。用同样环境在 shell 复现：

```
ELECTRON_RUN_AS_NODE=1 npm run dev
→ TypeError: Cannot read properties of undefined (reading 'setName')
  at out/main/index.js:47566  (electron.app.setName)
```

Electron 被当普通 Node 启动，主进程立刻退出；`NODE_OPTIONS` 又让 npm 反复尝试读取不存在的 `.map`，把真正的异常埋在警告里。

## 修复

`.openidea/run.toml` 两个配置都用 `env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS npm run ...` 启动，并在配置里写明原因。

## 真机复测

- 入口：OpenIDEA → Run → Run（选中的 `desktop-agent-macos: npm run dev`，即 `.openidea/run.toml` 的 `ThinkFusion Dev`）。
- 控制台：`build the electron main process successfully` → `build the electron preload files successfully` → `dev server running ... http://localhost:5173/` → `start electron app...`；只剩两条 `safeStorage` 弃用警告，无 source-map 警告、无 `Session finished`。
- 进程：`electron-vite dev` 与 `ThinkFusion.app/Contents/MacOS/ThinkFusion .` 持续存活。
- 窗口：ThinkFusion 主窗口正常渲染，知识/工程两个工作区与输入框可见；侧栏会话可点开。
- 截图（临时证据，含默认数据目录的会话标题）：`/private/var/folders/67/wwgq5pv14wsc30489jtftvt00000gn/T/opencode/openidea-console-after.png`、`thinkfusion-openidea-run.png`。

后续所有任务收尾的真机复测都按 AGENTS.md §10 走 OpenIDEA 的这条 Run 配置，不再从对话 shell 直接起第二个 Electron 实例。
