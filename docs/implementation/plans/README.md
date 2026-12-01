# 实施计划

计划描述待做的工作，不是当前实现事实。状态只由
[`../STATUS.md`](../STATUS.md) 维护。

## 当前计划

- [active/V4-ITEM5-ANALYSIS-INTEGRATION-DESIGN.md](active/V4-ITEM5-ANALYSIS-INTEGRATION-DESIGN.md)：
  **七项清单第 5 项「整合分析与实施流程」的设计 + 实施进度索引**（用户要求实施前先定流程结构与空间命名）。
  定统一目标入口（answer / implementation 两种出口）、分析阶段职责、五类意图接入、
  空间两值不动（分析是阶段不是空间）、知识资产独立管理。四步已全部落地（统一入口 /
  分析产物回填 / UI 移交建议 / 知识复用评估）；实现状态见 [`../STATUS.md`](../STATUS.md)「第5项」行。
- [../../architecture/V4-RUNTIME-MCP-ROADMAP.md](../../architecture/V4-RUNTIME-MCP-ROADMAP.md)：
  Runtime API、独立 Host 与双向 MCP 的后续规划，归属 P1-07。先整理现有验收、完成主链定向验收与流程整合，按外部调用需求启动服务化；当前实现状态见 STATUS。
- [active/V4-FLOW-CONVERGENCE-TASK-BOOK.md](active/V4-FLOW-CONVERGENCE-TASK-BOOK.md)：
   **V4.0.0 流程收敛、工程路由整改与开发计划重排（2026-11-30，当前 P0 主线）**，
   计划基线 `main@0cf8dda`，当前实现基线 `main@e5414bc`：P0-01 路由收敛 → P0-02 全局调用链复核 → P0-03 主链稳定 →
   P0-04 定向验收 → P1 工程能力推进；≥2 小时生产验收暂缓，不阻塞 P1。
- [active/V4-ROUTING-MEMORY-CONTEXT-FIX-TASK-BOOK.md](active/V4-ROUTING-MEMORY-CONTEXT-FIX-TASK-BOOK.md)：
   P0-01 的有限整改任务书，覆盖普通问答直答、只读工程分析、项目记忆范围与汇总记忆传递。
- [V4-IMPLEMENTATION-PLAN.md](V4-IMPLEMENTATION-PLAN.md)：**V4.0.0 正式功能实施计划（当前主线）**，
  计划基线 `main@0cf8dda`，当前实现基线 `main@e5414bc`，P0 架构事实统一 → P1 Engineering Runtime 与长任务（按 M1/M2/M3 里程碑交付）→
  P2 质量治理 → P3 Goal–Evidence 闭环 → P4 三场景 → P5 Native/External → P6 工作台与验收。
  不含实现状态，状态见 [`../STATUS.md`](../STATUS.md)；阶段编号与 V3 计划**不是同一套**。
- [../audits/V4-P0-CODE-FACT-AUDIT.md](../audits/V4-P0-CODE-FACT-AUDIT.md)：
  P0 全量代码事实审计（模块调用链、符合性矩阵、对象关系、死代码清单），P1 任务书的事实底稿。
- [active/V4-P0-FLOW-SIMPLIFY-TASK-BOOK.md](active/V4-P0-FLOW-SIMPLIFY-TASK-BOOK.md)：
  **V4 P0 工程流程简化与执行效率治理**（已合入 `main`，合并点 `634fcaa`；收尾批次
  P0-F1~F4 见 [STATUS](../STATUS.md) 的 P0 段）：P0-A 方案评审按需触发 →
  P0-B 执行后审核按需触发 → P0-C 统一决策回归 → P0-D 真机对比与文档闭合；
  第 0 章为前置裁决（修订 63ae383 的强制触发，保留模型专业判断权，见
  [ADR 0012](../../adr/0012-flow-trigger-governance.md)）。
  事实底稿见 [../audits/V4-P0-FLOW-TRIGGER-AUDIT.md](../audits/V4-P0-FLOW-TRIGGER-AUDIT.md)
  与 [V4 P0 流程收敛调用链审计](../audits/V4-P0-FLOW-CONVERGENCE-AUDIT-20261130.md)（2026-11-30）。
- [active/V4-P1-TASK-BOOK.md](active/V4-P1-TASK-BOOK.md)：P1 按 M1（Goal/Task/Execution 统一）→
  M2（Checkpoint 与恢复）→ M3（Decision/Verification/持续循环，判定点）拆分的任务书；
  M1/M2/M3 已 `LIVE_TESTED`（见 STATUS）；P0 收尾并合入后进入 P1，≥2h 无人值守闸门按用户指示暂缓。
- [V3-PRODUCTION-CLOSURE-PLAN.md](V3-PRODUCTION-CLOSURE-PLAN.md)：V3 全局生产闭环总计划（P0–P5），
  定义方向、架构、阶段边界与验收口径；其 P0（版本一致性与长任务中断恢复）已合入 `main`。
  已被 V4 计划接续，保留用于追溯 V3 期间的阶段划分。
- [active/P0-VERSION-RECOVERY-TASK-BOOK.md](active/P0-VERSION-RECOVERY-TASK-BOOK.md)：
  V3 总计划 P0（版本一致性与长任务中断恢复）任务书，已完成并合入 `main`；保留用于追溯当时的任务口径。
- [active/P1-REMEDIATION-PLAN.md](active/P1-REMEDIATION-PLAN.md)：远程审计整改项。
  P0/P1 两批已闭合，文中保留落地结论与仍未闭合的边界（P2 不在本计划内）。

## 已完成计划

已关闭的阶段任务书、审计任务书和一次性研发计划移入
[`../../archive/README.md`](../../archive/README.md)。归档中的“待实现”只代表其记录时点，
不能推断现在仍未实现。
