# 目标物路径与预览

日期：2026-12-03

## 1. 对齐口径

本机 DeepSeek Harness 把交付分成两类真实事实：

- `presented files[]`：声明的目标物，核心字段是 `path`（相对会话工作目录或绝对路径）；
- `workspace/changes`：观察到的改动，`{ path, display, added, deleted, binary?, oversized? }`，
  并可按 `index` 取 `{ before, after, hunks }` 的真实 diff；Web UI 提供 `open` / `reveal` 原生动作。

OpenCode 侧本仓库没有独立的改动文件契约；CLI 结果按通用 JSON 解析。可对齐的是同一条交互约定：
**目标物以路径表达，点击后看真实文件/改动，不以模型摘要代替。**

因此本实现只做三件事：

1. 目标物始终带路径（工作区内相对路径 + 原始完整路径可查）；
2. 点击目标物在右侧面板打开预览（像 OpenCode 一样占用右边窗口，不是弹窗），内容来自磁盘，不是模型描述；
3. 保留 `open`（默认应用）与 `reveal`（Finder）两个真实动作，越界路径一律拒绝。

## 2. 数据来源与边界

- 路径来自全部轮次执行报告的并集（`changes` + `artifacts` + 编译/运行产物），
  最后一轮只验证时不得把前几轮目标物冲掉；
- `display` 由 `artifactDisplayPath()` 按任务工作区计算，工作区外保留完整路径；
- 预览允许范围：任务工作区、任务工作树、应用数据里的 `captures` / `snapshots`；
  相对路径按这些根目录解析，绝对路径越界即拒绝，不开放任意文件读取；
- 文本文件上限 256 KiB，图片 4 MiB，超限显示真实原因并引导用默认应用打开；
- 同一路径若执行报告有 `before` / `after` / `patch`，预览里同时展示这份真实 diff。

## 3. 接线

- `shared/artifact-preview.ts`：契约、路径展示与匹配纯函数；
- `main/artifact-preview.ts`：路径解析、范围校验、磁盘读取、真实 diff 合并；
- `main/index.ts`：`artifact:preview` / `artifact:reveal` / `artifact:open` 三个窄 IPC；
- `preload/index.ts` / `shared/contracts.ts` / `renderer/src/mock-api.ts`：白名单 API 同步；
- `renderer/src/components/ArtifactLink.tsx`：把三处只读路径变成可点击目标物链接；
- `renderer/src/components/ArtifactPreview.tsx`：右侧预览面板（顶部条 + Markdown 富文本/文本/图片/目录 + 真实 diff + open/reveal），面板内不列目标物清单；入口是主会话与输出页里的目标物链接；
- 三处出口都已接线：工程流结论卡、协作结果面板、输出页「最终交付」。

## 4. 明确不做

- 不让模型生成预览内容、摘要或猜测路径；
- 不新增第二套任务/事件/Runtime；
- 不改执行档、源选择与模型调用；
- 不提供任意路径读取或写入通道。
