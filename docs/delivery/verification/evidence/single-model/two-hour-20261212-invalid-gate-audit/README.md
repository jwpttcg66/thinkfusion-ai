# 两小时无人值守运行作废记录（完成门禁审计发现绕过路径）

该目录保留的是 2026-12-12 启动的第三次两小时尝试，**不作为验收通过证据**。

- 任务：`73ef27c4-60f5-4e42-82a4-c3fa8e3b7499`
- 来源：`opencode-go:deepseek-v4.1-flash`
- 作废时观测：16 轮、约 30 个模块、失败数 `320→290`，同源、无人工介入
- 停止原因：完成门禁审计复现了尾部命令重置退出码、伪造 checkpoint 输出、
  否定词反转和无关 `echo` 污染等绕过路径。需要先修门禁并补回归，不能把
  可能假通过的产品用于最终两小时验收。

任务通过产品 `cancelTask` 进入 `cancelled`，随后通过 `deleteTask` 删除；
删除回执见 `cleanup.json`。`state.json`、`snapshot.json`、`task.json`、
`events.json` 与 `executions.json` 保留现场，未生成最终 `verdict.json`。
