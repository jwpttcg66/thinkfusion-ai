# 代码审计

此处只收按明确范围完成、能指向代码和测试的专项审计。审计是某一时点的观察，不是永久事实。

- [global-memory/GLOBAL_MEMORY_AUDIT.md](global-memory/GLOBAL_MEMORY_AUDIT.md)：全局记忆实现范围审计。
- [GCE-P0-CURRENT-SYSTEM-AUDIT.md](GCE-P0-CURRENT-SYSTEM-AUDIT.md)：目标契约证据闭环 P0 现状、真实事件/投影/缺口审计。
- [V4-P0-CODE-FACT-AUDIT.md](V4-P0-CODE-FACT-AUDIT.md)：V4 P0 全量代码事实审计
  （模块调用链、六层符合性矩阵、对象关系、死代码清单；基线 `main@bd5a883`），
  V4 P1 任务书的事实底稿。
- [V4-P0-FLOW-TRIGGER-AUDIT.md](V4-P0-FLOW-TRIGGER-AUDIT.md)：V4 P0 流程触发审计
  （方案评审/辩论/ECO/执行后审核的真实调用链、冗余清单、实测成本、受影响文件与回归测试清单；
  基线 `main@783c604`），P0 流程简化任务书的事实底稿；并更正原审计稿 A03/A05 两处前提。
- 其他已关闭的迁移、设计一致性和根因审计已转入
  [`../../archive/README.md`](../../archive/README.md)。

要查看当前结果与剩余风险，读 [`../STATUS.md`](../STATUS.md)，不要从历史审计推断现状。
