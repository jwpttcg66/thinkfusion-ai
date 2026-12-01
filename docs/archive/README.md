# 历史文档归档

这里保存已完成、已取代或仅对历史背景有用的材料。归档是为了保留决策和证据，
**不是**继续约束当前实现。目录保持与 [`docs/`](../README.md) 相同的层级镜像，便于对照。

## 分类

| 目录 | 内容 | 当前对应 |
| --- | --- | --- |
| `delivery/plans/` | 已完成或已被取代的阶段任务书（版本恢复、远程整改、通道门禁、目标优先流程、第5项分析整合、P0 流程简化、P1 终验/记账、路由整改）。每份顶部有 `HISTORICAL` 横幅 | [delivery/plans/](../delivery/plans/README.md) |
| `delivery/legacy-v3/` | 早期 P0–P6 任务书、旧完成度审计、早期运行时记录 | — |
| `delivery/audits/` | 已完成的设计评审、迁移审计、回滚演练 | [delivery/audits/](../delivery/audits/README.md) |
| `delivery/{gdc,dmoca,goal-tdl-eco,main-activity,gtec-phases,global-consistency,task-decomposition,long-task-context}/` | 各阶段进度与早期实现记录 | [delivery/STATUS.md](../delivery/STATUS.md) |
| `delivery/{incidents,investigations}/` | 历史故障与专项调查记录 | — |
| `architecture/` | 2026-11-24 的长任务/检查点设计快照、旧 V3 全局架构与迁移计划、V1 领域设计提案 | [architecture/](../architecture/README.md) |
| `spec/task-books/` | 已完成或已由代码/新任务取代的实施任务书 | [spec/](../spec/README.md) |
| `spec/global-memory/` | 全局记忆 M2/M3 阶段任务与历史状态快照 | [spec/GLOBAL_MEMORY.md](../spec/GLOBAL_MEMORY.md) |
| `spec/reference/` | 按日期/外部版本形成的工具对照、代码智能研究、过程可见性记录 | — |
| `operations/` | 早期长任务多阶段灰度提案 | [operations/](../operations/README.md) |

## 如何使用历史材料

- 先看标题下的 `HISTORICAL` 标记，确认其基线与适用日期。
- 路径、类型或状态与当前代码不一致时，以当前代码、测试和 [STATUS](../delivery/STATUS.md) 为准。
- 不把历史截图、旧基线数字或旧任务里的「待实现」复制到当前文档。
- 需要恢复旧决策时优先引用对应 ADR，不要重新抄写整份历史设计。
