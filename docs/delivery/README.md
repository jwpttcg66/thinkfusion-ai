# 交付：状态、计划、验收

本目录回答「现在做到哪、接下来做什么、凭什么说做完了」。产品目标见 [product/](../product/README.md)，
设计见 [architecture/](../architecture/README.md)，契约见 [spec/](../spec/README.md)。

## 结构

```text
delivery/
├── STATUS.md              唯一实现状态板（当前能力、已知缺口）
├── plans/                 实施计划与任务书
│   └── active/            仍有未闭合项的计划
├── features/              已落地能力的专项说明
├── audits/                针对具体代码范围的现状审计
└── verification/          验收证据
    ├── reports/           按场景写的验收报告（结论 + 复现步骤）
    └── evidence/          原始产物（JSON、截图、dev.log）
```

**报告与证据的区别**：`reports/` 是人写的结论（这个场景验过没有、结论是什么）；
`evidence/` 是机器写出来的原始产物（事件流、截图、日志）。报告引用证据，不复制证据内容。

## 先读

| 问题 | 入口 |
| --- | --- |
| 当前实现/测试/缺口是什么 | [STATUS.md](STATUS.md)（唯一状态来源） |
| 接下来要做什么 | [plans/README.md](plans/README.md) |
| 某个场景真机验过没有 | [verification/reports/README.md](verification/reports/README.md) |
| 原始证据在哪 | [verification/evidence/README.md](verification/evidence/README.md) |
| 某能力边界是什么 | [features/README.md](features/README.md)；契约以 [spec/](../spec/README.md) 为准 |
| 代码范围审计 | [audits/README.md](audits/README.md) |
| 历史任务书/快照 | [../archive/README.md](../archive/README.md) |

## 长期计划（不含当前完成度）

- [plans/V4-IMPLEMENTATION-PLAN.md](plans/V4-IMPLEMENTATION-PLAN.md)：V4.0.0 正式功能实施计划（P0–P6，当前主线）。
- [plans/V3-PRODUCTION-CLOSURE-PLAN.md](plans/V3-PRODUCTION-CLOSURE-PLAN.md)：V3 生产闭环总计划（P0–P5），
  P0 已合入 `main`；阶段编号与 V4 不同，保留用于追溯。
- [plans/V3-GOAL-CONTRACT-EVIDENCE-TASK-BOOK.md](plans/V3-GOAL-CONTRACT-EVIDENCE-TASK-BOOK.md)：目标契约证据闭环 P0–P5 任务书。
- [plans/GCE-TEST-PLAN.md](plans/GCE-TEST-PLAN.md)：目标契约证据闭环的分层测试与真机验收矩阵；仅 DESIGN。

## 使用顺序

1. 以 `STATUS.md` 确认当前状态与缺口。
2. 未完成的工作从 `plans/active/` 读取；已完成的任务书在 [archive/delivery/plans/](../archive/delivery/plans/)。
3. 通过 `features/` 查看已实现能力的边界；契约本身以 [spec/](../spec/README.md) 为准。
4. 验收报告只能用于核对其明确覆盖的场景。
5. 历史材料只能解释决策经过，不得作为当前状态或接口依据。

不要在此目录复制 `STATUS.md` 的完整状态表，也不要把旧任务书恢复成新的状态来源。
