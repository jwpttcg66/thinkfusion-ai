# 证据：长任务 T2 第四批真机（同一任务 失败→修复→复验，2026-12-09）

被测：`task/long-task-t2`，默认数据目录，DeepSeek 云端 API，单模型，`danger-full-access`。

流程（最终版本）：

1. 第一轮：写 `README.md`、运行 `npm test` 并报告失败；提示词明确「不要修改源码」。
2. 任务创建后关闭无人值守续轮（`setTaskAutoContinue=false`），第一轮失败后停在
   `awaiting_next_round`，不在原提示词约束下自动空转。
3. 用 `continueWithUserInstruction` 在同一任务上给出「修正 multiply 并复验」的指令，
   观察第二轮是否真正修复、复验通过并收尾。

`result.json`：最终正例的检查结果（第一轮失败、同一任务、轮数、每轮 tests/changedPaths、
目标物并集、应用外复跑测试）。
`result-attempt1-auto-repair.json`：早期尝试（未关无人值守）的证据——原提示词「不要改源码」
让自动修复轮无法生效，模型反复重写 README，最终停在 `report_pending`；说明自动修复不能
违背用户原话，需要用户显式指令。该次尝试也暴露了脚本缺少「应用退出即中止」检查，
后续已加端口存活性断言。
