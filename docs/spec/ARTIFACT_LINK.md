# 目标物链接

日期：2026-12-03（2026-12-09 恢复应用内只读预览）

## 结论

目标物首先是**真实路径**。工作区内按相对路径展示，工作区外保留完整路径。

2026-12-09 按[工程文件预览实施计划](../../delivery/plans/active/ENGINEERING-FILE-PREVIEW.md)恢复应用内只读预览：

- 点击正文本地文件链接、工程证据、结论卡、协作结果、输出页和历史任务的目标物，打开右侧只读侧栏；
- 支持源码、普通文本与 Markdown；Markdown 默认按排版渲染，可切到「源码」看行号与目标行高亮；
- 路径归属由主进程按任务工作树、任务工作区、会话与已知工作区解析；
- 授权目录可查看一层子项并继续打开支持的文件和子目录；符号链接和特殊文件在列表中不可打开。
- 图片、PDF、历史快照、外部编辑器与文件编辑不在当前范围。

## 1. 对齐口径

本机 DeepSeek Harness 把交付分成两类真实事实：`presented files[].path` 是声明的目标物，
`workspace/changes` 是观察到的改动（`path` / `display` / diff）。OpenCode 侧本仓库没有独立的
改动文件契约，可对齐的是同一条约定：目标物以路径表达，不以模型摘要代替。

## 2. 接线

- `shared/artifact-path.ts`：`artifactDisplayPath()` 纯展示规则；
- `shared/file-preview.ts`：预览请求/返回类型、结构化错误、Markdown 本地链接解析；
- `main/file-preview.ts`：按任务/会话/已知工作区解析根目录，校验真实路径与符号链接，有界读取；
- `preload/index.ts`：`readFilePreview` / `setFilePreviewPane` / `copyFilePath` 白名单 IPC；
- `renderer/src/components/ArtifactLink.tsx`：目标物路径链接；
- `renderer/src/components/FilePreview.tsx`：右侧只读侧栏；
- 出口：工程流结论卡、协作结果面板、输出页「最终交付」、正文本地链接、工程证据卡。

## 3. 明确不做

- 不做图片与 PDF 预览；
- 不打开外部编辑器、不在 Finder 中显示、不编辑文件内容；
- 不读取历史快照；预览显示当前磁盘内容，证据指纹不一致时提示原行号可能偏移；
- 不新增模型调用，不执行文件内容；
- 渲染层不能通过自填 `workspaceRoot` 扩大读取范围。
