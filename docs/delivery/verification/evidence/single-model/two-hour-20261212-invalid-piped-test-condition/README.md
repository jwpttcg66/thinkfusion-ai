# 两小时无人值守运行作废记录（管道过滤改变测试条件键）

该目录保留的是 2026-12-12 启动的第六次两小时尝试，**不作为验收通过证据**。

- 任务：`b0f615b7-7b0f-4d29-ba20-cecf55f99ac5`
- 来源：`opencode-go:deepseek-v4.1-flash`
- 实际观测：4 轮、36 次模型调用、48 个完成步骤、8 个模块
- 全量测试失败数：`320 → 318 → 316 → 314 → 312`

模型交替使用裸 `npm test` 和 `npm test 2>&1 | rtk grep ...`。虽然输出过滤管道不
改变测试套件，`structuredTestFailureCondition()` 仍把它们保存为两个条件键，后续
轮次无法把 `316/314/312` 与首轮 `318` 比较，项内进展再次被漏掉。修复方向是把
`grep/rg/tail/head/sed/awk/cut/sort/uniq/wc/cat` 等只读输出过滤尾归一为同一全量
测试，并从该管道的真实 stdout 读取失败数。

任务通过产品 `cancelTask` 进入 `cancelled`；没有人工续轮、审批或 finalize，也没有
生成 `verdict.json`。修复并补回归后必须从零重跑完整两小时。
