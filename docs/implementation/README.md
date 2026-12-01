# 实施文档

## 先读

| 问题 | 入口 |
| --- | --- |
| 当前实现/测试/缺口是什么 | [STATUS.md](STATUS.md)（唯一状态来源） |
| 接下来要做什么 | [plans/README.md](plans/README.md)（活跃计划在 `plans/active/`） |
| 某个场景真机验过没有 | [acceptance/README.md](acceptance/README.md) |
| 原始证据在哪 | [evidence/README.md](evidence/README.md) |
| 某能力边界是什么 | [features/README.md](features/README.md)；契约以 `docs/spec/` 为准 |
| 代码范围审计 | [audits/README.md](audits/README.md) |
| 历史任务书/快照 | [../archive/README.md](../archive/README.md) |

## 计划与设计（不含当前完成度）

- [plans/V4-IMPLEMENTATION-PLAN.md](plans/V4-IMPLEMENTATION-PLAN.md)：V4.0.0 正式功能实施计划（P0–P6，当前主线）。
- [plans/V3-PRODUCTION-CLOSURE-PLAN.md](plans/V3-PRODUCTION-CLOSURE-PLAN.md)：V3 生产闭环总计划（P0–P5），
  其 P0 已合入 `main`；阶段编号与 V4 不同，保留用于追溯。
- [V3-GOAL-CONTRACT-EVIDENCE-TASK-BOOK.md](V3-GOAL-CONTRACT-EVIDENCE-TASK-BOOK.md)：目标契约证据闭环 P0–P5 任务书。
- [GCE-TEST-PLAN.md](GCE-TEST-PLAN.md)：目标契约证据闭环的分层测试与真机验收矩阵；仅 DESIGN。

## 使用顺序

1. 以 `STATUS.md` 确认当前状态与缺口。
2. 当前未完成的工作从 `plans/active/` 读取；已完成的任务书在 `archive/implementation/plans/`。
3. 通过 `features/` 查看已实现能力的边界；契约本身以 `docs/spec/` 为准。
4. 验收报告只能用于核对其明确覆盖的场景。
5. 历史材料只能解释决策经过，不得作为当前状态或接口依据。

不要在此目录复制 `STATUS.md` 的完整状态表，也不要把旧任务书恢复成新的状态来源。
