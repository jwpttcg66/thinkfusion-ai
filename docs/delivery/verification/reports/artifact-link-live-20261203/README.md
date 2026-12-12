# 目标物链接真机验收

日期：2026-12-03

这份历史报告和原始证据来自 `f6e7039`，其基线为 `2781560`。
2026-12-09 主线恢复了右侧只读预览，当前验收口径见
[工程文件预览真机记录](../engineering-file-preview-20261209/README.md)。

## 版本与环境

- 启动：`desktop-agent-macos` 下 `npm run dev:local`（CDP 9333）
- 数据目录：默认 `~/Library/Application Support/thinkfusion-ai`，没有设置 `THINKFUSION_USER_DATA`
- 任务：已有真实任务「本机编写一个java，输出本机时间」（没有新建任务、没有改源）
- 源：任务原有来源，未因验收切换

## 验收点

| 项 | 结果 | 证据 |
|---|---|---|
| 输出页「最终交付」里的目标物是链接样式 | 通过 | `.artifact-link` 为 `SPAN`，颜色 `#4d6bfe`、`text-decoration: underline`；`live.json.output.links` |
| 链接带路径 | 通过 | 工作区内显示 `java-time-demo/LocalTimeDemo.java`，完整路径 `/Users/yalla/Downloads/...` 在 `title` |
| 主会话对话流也有同样的目标物链接 | 通过 | `live.json.chat.links`，截图 `02` |
| 预览/打开能力已回退 | 通过 | 页面 `.artifact-preview` 数量 0，`window.agentAPI.previewArtifact` 为 `undefined` |
| 最终结论仍带全部目标物 | 通过 | 输出页「目标物（2）」列出 `java-time-demo` 与 `java-time-demo/LocalTimeDemo.java` |

截图：[输出页](../../evidence/artifact-link-live-20261203/01-output-artifact-links.png) ·
[对话流](../../evidence/artifact-link-live-20261203/02-conversation-artifact-links.png) ·
[原始数据](../../evidence/artifact-link-live-20261203/live.json)

## 验证脚本

`desktop-agent-macos/scripts/verify-artifact-link-live.mjs`：附着已有 `dev:local` 实例，
只读 DOM 与截图，不提交任务、不清理用户文件。在 `desktop-agent-macos` 运行
`node scripts/verify-artifact-link-live.mjs <新证据目录> [历史任务标题片段]`。
输出写入新目录，历史证据原样保留。

## 清理

验收只读取已有任务与默认数据目录；没有新建任务、没有改文件、没有切换源。
验收结束后停止本次 `dev:local` 实例。

## 2026-12-10 主线复验

从 `e5a3477`（应用源码与 `f72a972` 相同）用默认数据目录启动 `dev:local`。
侧栏未找到原 Java 任务，改用已有 Go HTTP 服务任务。未提交新任务或切换模型。
该任务状态为已取消，仍保留五个目标物。对话结论显示 5 个链接，输出页的结论和产出区合计 10 个链接。
目标物在两处均可见，部分输出页链接的悬停标题包含绝对路径。
点击输出页的 `main.go` 能打开当前只读侧栏。旧任务的临时工作区已不存在，
本次未读到文件正文。实际文件内容的预览证据见上方 12 月 9 日记录。

[对话页](../../evidence/artifact-link-live-20261210-go/02-conversation-artifact-links.png) ·
[输出页](../../evidence/artifact-link-live-20261210-go/01-output-artifact-links.png) ·
[CDP 记录](../../evidence/artifact-link-live-20261210-go/live.json)
