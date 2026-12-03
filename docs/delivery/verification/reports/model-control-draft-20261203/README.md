# 交互图与执行链草稿合入核对

日期：2026-12-03。工作树 `/Users/yalla/.codex/worktrees/model-control-policy/thinkfusion-ai`，
分支 `codex/model-control-policy`。用户明确要求未完成草稿也合入 main，之后另起分支继续。

## 范围

- 把架构书中的 ASCII 图替换为 Mermaid，明确旧链整体删除、历史只读、有界补证。
- 完整交互图 TSX 放在 docs/architecture/diagrams，包含运行说明，宿主副本与仓库源码逐字一致。
- 恢复原生工具 schema、会话循环、Provider 接口/适配和可选透传方法草稿，未接 Orchestrator 主入口。
- 修正原生 assistant.tool_calls 缺少 type 的类型错误；未登记工具拒绝派发。
- 五项原型回归加入 verify，源错误不修协议、取消不再发请求、正文旧协议不执行。
- 更新 STATUS、ADR、任务书及草稿接续说明；不宣称 Runtime/CLI/权限/恢复已迁移。

## 检查

`npm run verify`：typecheck、89 项协议检查、1128 项回归通过。
交互图在 Canvas 宿主 SDK 环境通过 TypeScript 检查；仓库源码与宿主文件 cmp 一致。
Canvas 不加入 ThinkFusion 运行依赖，原型也没有接通新生产入口。
文档链接和 git diff --check 通过。

## 真机边界

默认数据目录，dev:local 真实窗口启动/只读检查通过，无错误覆盖层；用户来源仍为 cloud/cli:qoder，
没有新增任务或模型调用。见 [只读记录](../../evidence/model-control-draft-20261203/live-readonly.json)。
这是已存在产品的启动回归，不是原生工具执行的 live 验收。
新循环的工具网关、TaskGrant/预算、Runtime 单次 IPC、CLI 桥接、恢复和交付仍未完成，不能启用。

## 集成准备

main 工作区发现同一份原始草稿副本。逐文件与本任务原 stash 的 tracked/untracked 内容核对，
12 个路径全部一致，没有发现其他改动。将仅去除这个重复副本，合入已修正并验证的任务分支；
本任务原 stash 仍保留，后续从 main 接续，不重复应用。

[接续说明](../../../../architecture/TOOL-LOOP-DRAFT-HANDOFF.md)。
