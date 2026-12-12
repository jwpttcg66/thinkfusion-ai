# 两小时无人值守运行作废记录（定向测试失败数污染）

该目录保留的是 2026-12-12 启动的第四次两小时尝试，**不作为验收通过证据**。

- 任务：`ff84c4c3-db5e-49a8-9558-91014cb4e46d`
- 来源：`opencode-go:deepseek-v4.1-flash`
- 实际观测：6 轮、70 次模型调用、97 个完成步骤、12 个模块、3 个检查点
- 全量测试失败数：`320 → 318 → 316 → 314 → 312 → 310 → 308`
- 作废时运行跨度：约 690 秒

运行中的单模块定向测试真实输出了 `fail 0`，采集器却把任意 shell 输出里的
`fail N` 都并入两小时失败数序列，得到
`320 → 0 → 318 → … → 0 → 314 …`。最终 `failure-count-monotonic` 会因此失败，
无法用同一份采集结果证明全量测试持续改善。该问题属于验收采集门禁，不是任务本身失败。

任务通过产品 `cancelTask` 进入 `cancelled`。`state.json`、`snapshot.json`、
`task.json`、`events.json`、`executions.json`、`budget.json` 和 `context.json`
保留现场；`invalid-stop.json` 固定了污染样本与作废原因，没有生成 `verdict.json`，
也没有执行终态 finalize。修复采集器并补回归后必须从零重跑完整两小时。
