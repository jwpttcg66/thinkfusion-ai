# P2 工作项证据关联与成果继承（2026-12-09）

依据：[长任务恢复计划书](../../../plans/active/LONG-TASK-COLLABORATION-RECOVERY.md)、
[滚动进度](../long-task-recovery-20261208/README.md)、[P1 报告](../long-task-p1-goal-binding-20261209/README.md)。

## 问题

1. **原生执行证据没有关联到计划工作项。** 工作项按会话计划 stepId 建立（`wt-<stepId>`），
   原生工具调用用运行时 `callId`；事件回写拿 `wt-${callId}` 查不到，工具成功后计划工作项
   仍停在 ready/pending。
2. **继承判定过宽。** `planGoalRevision` 把 `cancelled`/`skipped` 也列入
   `inheritedTaskIds`；显式指定受影响项时，未被选中的 `failed` 也会被继承。

## 修复

- 新增 `reconcileNativeWorkItems`：按报告的产物路径命中计划步骤 `changeTargets`，且本轮
  至少一项检查通过，才把工作项推进到 completed（先 running 再 completed，遵守状态表）；
  产物命中但检查失败记 failed；关联不明确保持原状态。
- `planGoalRevision`：只有「completed + 有证据」才可继承；`cancelled`/`skipped` 不算成果；
  `failed` 即使未被显式选中也进入受影响集合，必须重做。

## 回归

| 用例 | 覆盖 |
| --- | --- |
| `check-goal-binding` | 原生 callId 与计划 stepId 不同，工具成功后 `wt-<planStep>` 仍能完成并带产物证据 |
| `check-goal-revision` | 默认改版只继承 completed+证据；显式受影响项时未选中的 failed 不继承；澄清不抬版本也不继承无证据终态 |

`typecheck` 通过；全量 `verify` 1253/1253。

## 真机（等待态改版，通过）

任务 `af7875f7-9a41-49f0-864a-a9bd4aab4898`，关闭无人值守续轮：

1. 首轮只解析+校验，停在 `awaiting_next_round`；`report.csv` 仍未生成（v1 的 CSV 条件
   保持未满足）。解析工作项 `wt-1` 已是 `completed`，证据写着 `parsed.json` 与来源轮次；
   `parsed.json` SHA `ac0b3b71…`。
2. 等待态改 JSON：未确认时 `goal.revision.pending`、任务仍 v1；确认后目标/契约到 v2，
   `inheritedTaskIds=['wt-1']`，输出项 `wt-2` 进入受影响集合。
3. 从同一 `taskId` 开下一轮：最终 `completed`、验收 `passed`；`report.json` =
   `[{"name":"alice","score":10},{"name":"bob","score":20}]`；v2 检查通过；
   `wt-2` 为 `completed`、`goalVersion=2`，证据指向 `report.json`。
4. 解析没有重新生成：`wt-1` 仍是 `completed`、`goalVersion=1`，SHA 前后一致；
   v2 报告的 `changedPaths` 只有 `make-report.mjs`、`validate-report.mjs`、`report.json`，
   不含 `parsed.json`。改版后 4 次涉及 `parsed.json` 的调用都是读取/回归校验。

此前尝试暴露并修复的问题：终态任务改目标假通过、受影响工作项只取消不复活、
输出工作项 `targetPaths` 不跟随 v2。本次运行三项均未再出现。

## 剩余缺口

- 两小时无人值守仍暂缓。
