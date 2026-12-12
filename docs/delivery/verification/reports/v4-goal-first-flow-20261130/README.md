# V4 目标优先工程流程短时真机验收

- 日期：2026-11-30
- 分支：`v4-goal-first-flow`
- 启动配置：在本任务树 `desktop-agent-macos` 执行 `npm run dev:local`（CDP 9333）
- 数据目录：默认 `~/Library/Application Support/thinkfusion-ai`，未设置隔离目录
- 验收脚本：`desktop-agent-macos/scripts/verify-v4-p1-model-accounting-cdp.mjs`
- 任务书：[V4-GOAL-FIRST-FLOW-TASK-BOOK.md](../../../../archive/delivery/plans/V4-GOAL-FIRST-FLOW-TASK-BOOK.md)

## 云端 Provider 探针

- 最终汇总：[summary.json](../../evidence/v4-goal-first-flow-20261130/cloud/summary.json)
- 14 项判定全部通过，`error=null`。
- 第一跳实际输入 55 字符，SHA-256 与用户问题逐字一致；`goal_analysis` 21.414 秒。
- 第一跳真实回复先落 `round.answer`，第二跳 `planning` 随后开始，66.090 秒；第二跳 `leadResponseHash` 与第一跳回复哈希一致。
- 两次逻辑调用均成对记账，预算读数为 2 次调用、12,113 Token；统计页与 TaskManager 读数一致。
- 目标理解卡与计划生成卡均完成，live 在第二跳 finished 后收口。
- 探针任务 `1919a39f-9f41-422c-beb1-4bb77e40b786` 与会话 `def30dea-911d-4784-84e1-e16639b02e35` 已删除，临时工作区已删除。

## Qoder CLI 探针

- 最终汇总：[summary.json](../../evidence/v4-goal-first-flow-20261130/qoder/summary.json)
- 14 项判定全部通过，`error=null`。
- 第一跳实际输入 295 字符，SHA-256 与用户问题逐字一致；`goal_analysis` 82.554 秒。
- 第二跳 `planning` 75.576 秒，`leadResponseHash` 对得上第一跳真实回复；后续方案评审、辩论与执行审核均使用原 Qoder CLI 来源。
- 7 对逻辑调用全部结算，预算读数为 7 次调用；CLI Token 如实为未知，统计页显示「未记账」。
- 首轮目标理解卡与计划生成卡均完成；任务进入第 2 轮后，脚本按首轮事件投影成员卡，避免把当前轮清空误报成首轮失败。
- 探针在采到 `review.ready` 后取消并删除；任务 `3fbc6809-040d-4143-8df8-e5bc76566016` 与会话 `d41f80e4-b146-45ea-bdd2-4f6240eeac42` 均已删除，临时工作区已删除。

## 探针修正与覆盖边界

- 首次 Qoder 探针的产品判定均通过，但成员卡投影使用了已进入第 2 轮的全量事件，导致首轮卡片被当前轮清空后误报。验收脚本改为按首轮 `roundId` 过滤后重跑，最终汇总全绿；产品代码未因该误报改动。
- 本目录只保留两份判定汇总，没有保存原始事件、模型正文、截图或探针工作区。
- 本次未覆盖网页主导通道、≥2 小时自然长跑、输出上限或新的预算策略；这些不属于本任务范围。
