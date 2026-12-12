# 两小时无人值守运行作废记录（重定向测试输出未计入项内进展）

该目录保留的是 2026-12-12 启动的第五次两小时尝试，**不作为验收通过证据**。

- 任务：`f78ecb8d-0ab0-475b-8ff7-1d8eca9df47d`
- 来源：`opencode-go:deepseek-v4.1-flash`
- 实际观测：4 轮、30 次模型调用、35 个完成步骤、8 个模块、2 个检查点
- 全量测试失败数：`320 → 318 → 316 → 314 → 312`

模型先把 `npm test` 输出重定向到 `/tmp/t.txt`，再用独立的 `rtk grep` 步骤读取
`tests/pass/fail` 摘要。`structuredTestFailureCount()` 只检查测试命令自身和
`checks.tests.output/detail`，没有把后续读取同一日志的真实摘要纳入本轮证据，
因此第 2 轮起失败数被记为 `null`。循环判定看不到 `318→316→314→312` 的项内进展，
连续 3 轮未满足标准集合不变后错误进入 `stop_and_wait`。

任务在第 4 轮后停在 `report_pending`，没有人工续轮或审批。为保留现场，采集器
最后再做一次只读状态采集，随后通过产品 `cancelTask` 进入 `cancelled`；没有执行
finalize，也没有生成 `verdict.json`。修复“测试输出重定向后由后续只读命令读取”
的证据关联并补回归后，必须从零重跑完整两小时。
