# 长任务可重入 · 第三批：暂停恢复与派发对账（2026-12-11）

计划书：[REENTRANT-LONG-TASK.md](../../../plans/active/REENTRANT-LONG-TASK.md)

## 做了什么

### 1. 重启后重建阶段

- 恢复执行时按已落盘的阶段转移记录重建最后阶段，写 `stage.recovered`：
  `previousStage / 新轮次 / 目标版本 / 计划版本 / 证据版本 / 已记录转移次数`。
- 恢复后的新一轮记 `PLANNING`，触发原因 `RESUME`，`from` 指回重建出的最后阶段。
- 没有阶段记录的老任务不补造，仍按原有恢复入口继续。
- 阶段转移身份仍由内容派生；恢复只读历史事件，不重放、不新增旧轮的转移记录。

### 2. 与既有恢复账本共用同一份事实

- 副作用核对继续由 `collectReportedAndInFlightSideEffects` / `reconcileSideEffects`
  合并报告、主事件与 Runtime Journal：已确认写入不重放，未知写入保持等待核对，
  已确认删除不生成缺失产物误报。
- `stage.recovered` 只写重建事实与证据版本；不把阶段重建当成一次新的执行动作，
  也不清空旧证据。检查点 stale / 未知副作用仍在同一处挡住恢复。
- 恢复仍走同一来源、同一原生会话；来源重建失败保持原状态，不换源、不重放旧计划。

### 3. 竞争与重复事件

- 重复的 `stage.transition.recorded` 按 `transitionId` 去重；旧轮记录数量在恢复前后不变。
- 暂停/取消期间的阶段建议仍被拒绝；恢复期间任务状态不满足时不再继续。
- 固定工具调用次数不作为停止条件；预算、暂停、取消语义不变。

## 验证

- `check-reentrant-stages` 新增 1 条（共 16 条）：受控重启换一个进程内实例、同一份落盘数据，
  恢复后 `stage.recovered` 指回 `IMPLEMENTATION`，新一轮 `PLANNING` 触发 `RESUME`，
  旧轮转移数量不变、无重复身份，且没有重放已完成的工具调用。
- 全量 `npm run verify` 645/645；`typecheck` 通过。
- 既有 `check-context-recovery`、`check-pause-checkpoint`、`check-task-resume` 继续通过：
  已确认写入不重放、未知写入等待核对、已确认删除不生成缺失产物误报。

真机（默认数据目录；暂停后杀掉应用，再用同一目录重启并恢复；
任务 `a1b24d21-e7a3-4e96-90fa-38c6498bd429`）：

- 重启后任务仍停在 `paused`；恢复写 `stage.recovered`：
  `previousStage=IMPLEMENTATION`、`transitionCount=3`、目标版本 v1。
- 恢复后的新一轮 `PLANNING` 触发原因为 `RESUME`，且旧轮 3 条转移在恢复前后数量不变、
  身份不重复。
- `hold.txt` 全程只写一次（`holdWrites=1`），恢复没有自动重放已确认写入。
- 任务最后停在 `report_pending / needs_evidence`，原因写明「自动修复已停：这一轮没有
  任何新证据」，没有把恢复成功冒充成验收通过。
  证据：[result.json](../../evidence/reentrant-recovery-20261211/result.json)。

## 边界（本批未做）

- CLI 源端的阶段重建与其它来源共用 `stage.recovered`；源端独立执行仍按轮次边界继续，
  无法控制的源端内部动作不做轮内重建，也不补造未知事实。
- 第四批（按需独立审核、证据包与来源扩展）未做。
