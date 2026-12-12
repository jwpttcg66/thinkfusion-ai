# P1 原生任务的目标契约与改版重绑（2026-12-09）

依据：[长任务恢复计划书](../../../plans/active/LONG-TASK-COLLABORATION-RECOVERY.md)、
[滚动进度](../long-task-recovery-20261208/README.md)。

## 目的

原生工具循环不生成 `AgentPlan`，`ensureGoalContract` 没有入口，`reviseGoal` 也没有
可重绑定的工作项。P1 的最小实施包：**已确认目标/计划的原生任务，在首次派发前由应用
建立 v1 契约与工作项**，之后改目标时按现有目标实体、修订确认和工作项事件重绑。

## 实现

- `bindConfirmedGoalAndWork`（提交时、首次派发前）：
  - 有 `acceptedConversationPlan` 或目标标准时，用 `goalContractFromPlan` 建 v1 契约；
  - 用已确认计划的步骤 + 验收条件生成工作项事件（`work.breakdown.created` /
    `work.task.upserted`），工作项只跟踪进度、依赖与验收，工具仍由原生循环逐次调用；
  - 幂等：已有契约或已有工作项时跳过，不重复造树。
- `questionWithConfirmedGoal`：继续任务、按新方案继续、修复轮都会把当前目标版本与
  已确认标准作为数据附在问题后，改版后模型不会只按旧原话继续。
- `reviseGoal` 现有逻辑不变：未确认只发 `goal.revision.pending`、不抬版本；确认后
  更新目标实体、契约与受影响工作项（`work.breakdown.replanned`）。

## 回归

| 用例 | 覆盖 |
| --- | --- |
| `check-goal-binding` | 提交后读到 v1 契约与工作项；未确认时 v1 不变；确认后 v2、受影响工作项抬版本、未受影响保留 v1 |
| `check-task-resume` | 继续任务的问题里带当前目标版本与标准 |
| `check-task-continue` | 用户指令仍是问题主体，目标标准只作为附加数据 |

`typecheck` 通过；全量 `verify` 1248/1248。

## 真机

任务 `9a94459e-8130-48c8-a1ee-bf430e128646`：会话计划确认后转交，v1 契约与工作项在首次
派发前建立；等 `report.csv` 写入后暂停，目标改 JSON 先返回待确认、确认后到 v2，再继续。

| 项 | 结果 |
| --- | --- |
| v1 契约 | 提交后读到 v1 契约（3 条标准来自已确认计划）和工作项 |
| 未确认变更 | `goal.revision.pending`、`requiresUserConfirmation=true`，任务仍是 v1 |
| 确认后 | 目标/契约都到 v2，标准替换为 JSON；`work.breakdown.replanned` 落事件 |
| 最终交付 | `completed`、验收 `passed`；`report.json` = `[{"name":"alice","score":10},{"name":"bob","score":20}]`；`report.csv` 不再存在 |
| 目标物并集 | `report.csv`（v1）与 `report.json`（v2）都在历史交付里，当前交付是 JSON |

第一次运行（`e2f36012`，修复前）模型也交付了正确 JSON 并跑通 5/5 校验，但 v1 阶段一条被
替代脚本留下的失败 `code.run` 被跨轮携带，任务停在 `WAIT_USER` 直到预算耗尽。修复
`34d5eb9`：目标确认改版后，未通过检查只从改版后的报告归集；v1 报告仍在历史与并集里。
修复后重跑即通过。

## 剩余缺口

- 两小时无人值守仍暂缓。
- **成果继承未覆盖**：原生循环目前不把工具结果回写成工作项完成，改版时
  `inheritedTaskIds=[]`，所有工作项都算受影响。本轮验到了「改版后按新标准交付」，
  尚未验到「已完成且不受影响的成果被继承」。
