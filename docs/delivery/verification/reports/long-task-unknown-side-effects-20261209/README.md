# P0 未知副作用恢复门禁（2026-12-09）

依据：[长任务恢复计划书](../../../plans/active/LONG-TASK-COLLABORATION-RECOVERY.md)、
[滚动进度](../long-task-recovery-20261208/README.md)。

## 目的

Qoder 反例：源端写入已发生但结果未知时，手动「继续」又派发了一次同源写入，
记录从一条变成两条。本轮把恢复门禁补齐到两条入口：

- `resume()`：暂停/中断后的普通「继续任务」；
- `resumeWithInstruction()`：停住后「按新方案继续」。

判据共用副作用账本：结果未知（`needs_reconciliation`）或产物缺失（`missing`）的
条目必须先在界面上核对，不能自动重放。已确认的副作用（`applied`）仍可继续，
沿用原来源与原权限。

## 实现

- `resumeNative` 在恢复前检查账本；有未知/缺失条目时抛错并落
  `context.compaction.stale` 事件，事件带逐条 `items`（工具、路径、原因）。
  `resumeWithInstruction` 原有判定保留，两条入口同一口径。
- 上下文状态投影新增 `pendingItems`，任务上下文卡逐条显示「待核对：工具 · 路径；原因」。
- 阻断时任务状态不变、不创建新一轮、不派发工具。

## 回归

| 用例 | 覆盖 |
| --- | --- |
| `check-task-resume` | 普通继续：未知副作用被挡、产物缺失被挡、已确认副作用放行且不提权 |
| `check-task-resume` | 按新方案继续：未知副作用、账本未知均被挡（原有） |
| `check-context-state` | 恢复门禁事件逐条投影；没有明细不编造 |

`typecheck` 通过；全量 `verify` 1245/1245。

## 真机

任务 `41821225-0d6d-41ff-b1e7-7b2890e9c7d1`：提交
`sh -c "sleep 40; echo late > late.txt"`，`shell.run` 已 `step.started`、结果未落时
`SIGKILL` 应用；重启后任务为 `interrupted`。

| 项 | 结果 |
| --- | --- |
| 普通「继续」 | 被挡：`继续被挡：上次执行有 1 个操作结果未知或产物缺失（shell.run：没有可核对路径）` |
| 「按新方案继续」 | 被挡：`上次执行的结果还没有核对完，不能按新方案继续：任务字段与事件流都没有检查点指针` |
| 第二次派发 | 无：`shell.run` 的 `step.started` 重启前后都是 1 |
| 待核对项 | 事件 `context.compaction.stale` 带 `items`：`shell.run`、`暂停或中断时这一步在途、报告未落，也没有可核对路径` |
| 任务状态 | 保持 `interrupted`，没有自动重放 |

证据：[result.json](../../evidence/long-task-unknown-side-effects-20261209/result.json)。

已确认副作用可继续的自动化正例见 `check-task-resume`（`applied=1` 时放行、权限不变）；
DeepSeek 真机暂停→重启→恢复的正例已在第二批 `e8faabf1` 记录。

## 剩余缺口

- Qoder 源端原反例的逐条复跑依赖该源可用；本轮先以同一恢复判定和自动化反例收口。
- 两小时无人值守仍暂缓。
