# 工程文件预览真机记录（2026-12-09）

## 范围

按 [工程文件预览实施计划](../../../plans/active/ENGINEERING-FILE-PREVIEW.md) 验收：

- 正文/证据本地文件链接、结论与交付物、输出页共用右侧只读侧栏；
- 单行/行范围定位、真实行号、复制路径、关闭后焦点恢复；
- 主进程按任务工作树 → 任务工作区 → 会话/已知工作区解析；
- 越界、符号链接、目录、二进制、无效行号等返回结构化状态；
- 渲染层自填 `workspaceRoot` 不能扩权。

## 启动方式

在任务 worktree 的 `desktop-agent-macos` 下执行：

```bash
env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS npm run dev:local
```

等价于 `.openidea/run.toml` 的 **ThinkFusion Dev**（CDP 9333）。
未设置 `THINKFUSION_USER_DATA`，使用默认数据目录
`~/Library/Application Support/thinkfusion-ai`。

## 真机结果

窗口截图：[window.png](window.png)。

### 1. 工程证据 → 源码预览

- 打开会话「读取工作区的 README.md 和 src/greet.js…」，证据卡列出 4 条真实路径。
- 点击 `src/greet.js:1`：
  - 右侧栏出现，文件名 `greet.js`，显示相对路径 `src/greet.js`；
  - 头部标注「工程证据」「源码」「code · 31 字节 · 1 行」；
  - 内容为真实磁盘内容 `exports.greet = () => "hello";`；
  - 第 1 行高亮（`file-preview-line is-target`）。

### 2. 文件名点击与焦点恢复

- 从结论卡目标物点击文件名 `src/greet.js`（点击的是文件名按钮，不是「目标物」标签或图标）：
  - 右侧栏打开同一文件；
  - 文件图标本身没有点击行为，符合「文件名进去预览」的口径。
- 按 Escape：
  - 侧栏关闭；
  - `document.activeElement` 回到原来的文件名按钮（`artifact-link chat-deliverable-link`，文本 `src/greet.js`）。

### 3. 输出页交付物

- 打开任务输出页，目标物 `src/greet.js` 链接；
- 点击后打开同一文件，内容与证据入口一致；
- 标题保留完整绝对路径，显示路径为相对路径。

### 4. 行范围与越权（运行中 IPC）

在真实窗口的渲染进程里调用 preload 接口：

- `README.md` + `line: 2`：`ok=true`，`startLine=1`、`endLine=2`、`targetLine=2`，两行都带真实行号。
- `/etc/hosts`：`ok=false`，`code=UNAUTHORIZED`，返回 2 个可选择的工程候选，**没有返回 `lines`**。
- `../../../etc/hosts`：`ok=false`，`code=OUTSIDE_ROOT`，**没有返回 `lines`**。

### 5. Markdown 默认渲染

- `.md` 文件默认走 Markdown 排版，不再只显示源码文本；头部提供「渲染 / 源码」切换。
- 带行号的证据仍可在「源码」里看到真实行号与高亮；切到渲染时头部提示「已定位第 N 行」。
- 自动化断言：`defaultFilePreviewMode('markdown') === 'rendered'`，侧栏包含 `<MarkdownBody>` 与切换按钮。
- 默认数据里没有可点击的 `.md` 交付入口，**未在真机窗口里点选 Markdown 渲染**；此项只到 `TESTED`，不写成 `VERIFIED`。

### 6. 运行状态

- 渲染进程控制台与 dev 日志未出现未捕获异常；
- 验证结束后已停止本次 dev 实例，未留下第二个窗口。

## 自动化

通过：

```bash
npm run typecheck
npm run build
npm run test:file-preview        # 11/11
npm run test:artifact-link      # 2/2
npm run test:task-handoff-ui    # 8/8
npm run test:task-conversation  # 79/79
npm run test:collaboration-result
npm run test:protocol
npm run test:security
npm run test:capabilities
npm run test:docs-paths
```

## 未覆盖

- 默认数据目录只有一个已知工作区，**跨工程成功授权后的重试**由 `test:file-preview` 覆盖，未在真机点选；
- 图片/PDF/目录浏览、历史快照、外部编辑器不在首版范围；
- 任务工作树失效、超大文件窗口、符号链接逃逸、二进制文件由自动化覆盖，未在真机逐个点击。
