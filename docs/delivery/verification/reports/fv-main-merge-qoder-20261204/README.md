# 合并 main 后固定 qoder 真机复核

日期：2026-12-04。性质：合并后定向真机复核，不是新的 FV 任务。
依据：[FV-06 真机收口](../flow-verification-fv06-20261204/README.md)、
[CLI 源端执行验收清单](../../checklists/cli-native-execution.md)。

## 目的

把最新 `main`（已合入 CLI 源端独立执行与 ADR 0021）合入 `task/fv-closure` 后，
确认 FV-02～FV-06 的验收口径与 CLI 源端执行能一起工作。仍然只用 `cli:qoder`，
不使用其他来源，不设置 `THINKFUSION_USER_DATA`，不复制用户数据。

## 环境

| 项 | 值 |
| --- | --- |
| 任务树 | `/Users/yalla/data/localLab/thinkfusion-ai-fv-closure` |
| 合并后任务分支 | `46f7ddc`（合并 `main`） |
| 数据目录 | `~/Library/Application Support/thinkfusion-ai`（默认） |
| 执行档 | `cloud` / `single-model` / `leadAgentId=cli:qoder` / `selectedCliAgents=["cli:qoder"]` |
| 源 | Qoder 1.1.105，能力记录 `native-execution`/`events`/`cancel`/`session-resume` 均为 pass |
| 权限 | `danger-full-access` |
| 自动检查 | `typecheck` 通过；`verify` 1185/1185 |

## 真机结果

任务 1：`09f75214-0c31-445e-a5d1-14de1f6abdac`
（会话 `08f655c1-4ca8-4b68-b1eb-2411cc6309f0`）

- 源端进程真实启动，argv 含 `-p --output-format stream-json ... --session-id`，
  不含 `--mcp-config`（未建私有 MCP 桥）。
- 初测失败 → CLI 修改 `src/greet.js` → 复测 `npm test` 退出码 0。
- 应用报告 `tests=passed`，任务 `completed`，`acceptance=passed`。
- UI 显示 `CLI 源端执行开始：qoder@1.1.105`、验收通过、目标物 `src/greet.js`；
  终态没有“思考中 · 已写”。

任务 2：`f600970a-c5f5-41bf-9f54-6cafd26b1bb3`（取消长命令）

- 运行中取消后任务为 `cancelled`，`late.txt` 未生成。
- `cli.process.exit`：`exitCode=143`、`cancelled=true`、`timedOut=false`，
  在取消后约 1.8 秒真实收敛。
- 没有换源，没有提升权限。

## 结论

合并 `main` 后，固定 `cli:qoder` 的源端执行、验收结论、UI 投影与取消收敛均正常。
本轮只改变来源变量以外的合并内容；没有使用其他来源，不构成 FV-07 扩源验收。

证据：[evidence/merged-main-qoder-20261204](../../evidence/merged-main-qoder-20261204/)。
