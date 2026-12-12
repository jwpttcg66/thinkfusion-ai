# 实施计划

计划描述待做的工作，不是实现事实。状态只由 [STATUS.md](../STATUS.md) 维护；
本页只回答"有哪些计划、各自处于什么阶段"，不复制状态表。

## 活跃计划（`active/`）

仍有未闭合项、会继续推进的计划：

- [本轮来源对话实施计划书](active/TURN-SOURCE-CHAT.md)
  从输入框点名全局已启用的网页、CLI 或模型，统一收发回答。

- [插件、技能与双向 MCP 实施计划书](active/V4-EXTENSIONS-AND-MCP-TASK-BOOK.md)：
  覆盖外部技能导入、插件管理、对内 MCP Client、对外 MCP Server 及共享 Runtime。

- [本地自动记忆实施计划书](active/LOCAL-AUTO-MEMORY.md)：
  自动提取长期规则、判断作用域并落本地，验证重启召回和项目隔离。

- [全局记忆专项实施计划书](active/GLOBAL-MEMORY-ENGINEERING.md)：
  面向编程任务补齐作用域、修订、工程请求证据、任务级界面和已验证排障经验；
  内部 Memory 保持唯一事实源，外部插件只做候选与检索增强。

- [外观设置实施计划书](active/APPEARANCE-SETTINGS.md)：
  分阶段接入配色、主题、字体、缩放和动态效果，覆盖工程工作台、预览和终端。

- [工程文件预览实施计划书](active/ENGINEERING-FILE-PREVIEW.md)：
  统一正文引用、工程证据和任务交付文件的应用内只读预览。

- [长任务与协作能力恢复实施计划书](active/LONG-TASK-COLLABORATION-RECOVERY.md)
  使用真实待办验证长任务，再分阶段试点交付前审核、高风险操作前审核和按争议触发的辩论。

- [active/FLOW-VERIFICATION-CLOSURE.md](active/FLOW-VERIFICATION-CLOSURE.md)：
  流程验证与验收收口（FV-00～07）：先统一证据和收尾语义，再修复/停止、UI、恢复与固定单源真机矩阵；本文为规划。

- [active/TOOL-LOOP-HARD-REPLACEMENT.md](active/TOOL-LOOP-HARD-REPLACEMENT.md)：
  单次原生工具循环硬替换（TL-00～TL-12），删除模型生成/解析/修补整份执行协议的旧链。
  原生执行主链已有实现及固定 Qoder 真机，覆盖边界与后续缺口以 STATUS 和专项报告为准；不得把历史草稿说明当当前状态。

- [active/QODER-DIRECT-DELEGATION.md](active/QODER-DIRECT-DELEGATION.md)：
  CLI 软件源独立执行与任务委派（CLI-00～CLI-06）。CLI 自跑工具循环与原生会话、不回调
  ThinkFusion；应用负责选源、授权、进程管理、证据与验收；工程任务与子 Agent 共用执行入口。
  当前为 `DESIGN / PLANNED`；授权边界已裁决（应用执行逐次授权、CLI 源端执行按任务授权），
  生产启用待隔离/取消/证据回收实测；全部计划改完才允许真机。

- [active/V4-SINGLE-MODEL-EXECUTION-TASK-BOOK.md](active/V4-SINGLE-MODEL-EXECUTION-TASK-BOOK.md)：
  先关闭辩论及额外模型审核，再验单模型基本闭环，随后补齐长任务、上下文与恢复，最后逐项恢复协作。
  实施状态见 [STATUS](../STATUS.md)，第一交付仅做关闭配置与派发隔离。
- [active/V4-FLOW-CONVERGENCE-TASK-BOOK.md](active/V4-FLOW-CONVERGENCE-TASK-BOOK.md)：
  V4 流程收敛与工程路由整改总任务书（2026-11-30 重排）。P0-01 路由收敛、P0-02 调用链复核、
  P0-03 主链稳定已完成；**P0-04 定向验收仍为 `PARTIAL`**（见 STATUS「V4 P0 流程收敛」段）。
  ≥2 小时无人值守生产验收按用户指示暂缓，不阻塞 P1。
- [active/V4-P1-TASK-BOOK.md](active/V4-P1-TASK-BOOK.md)：
  P1 Engineering Runtime，按 M1（Goal/Task/Execution 统一）→ M2（Checkpoint 与恢复）→
  M3（Decision/Verification/持续循环）拆分。M1/M2/M3 已 `LIVE_TESTED`；
  ≥2h 无人值守终验闸门按用户指示挂起，P1-07 仍 `DESIGN`。
- [active/V4-UNIFIED-WORK-ENTRY-TASK-BOOK.md](active/V4-UNIFIED-WORK-ENTRY-TASK-BOOK.md)：
  统一工作入口、分析与计划交付（T0–T7）。T0 契约/ADR/任务书已完成；
  T1 起未开工，状态见 [STATUS](../STATUS.md)。

## 长期计划与事实底稿

这些文件定义方向、阶段边界和审计事实，不含当前完成度；状态见 STATUS：

- [V4-IMPLEMENTATION-PLAN.md](V4-IMPLEMENTATION-PLAN.md)：V4.0.0 正式功能实施计划（P0–P6），
  阶段编号与 V3 计划**不是同一套**。
- [V3-PRODUCTION-CLOSURE-PLAN.md](V3-PRODUCTION-CLOSURE-PLAN.md)：V3 生产闭环总计划（P0–P5），
  P0 已合入 `main`，已被 V4 接续，保留用于追溯阶段划分。
- [V4-RUNTIME-MCP-ROADMAP.md](../../architecture/V4-RUNTIME-MCP-ROADMAP.md)：
  Runtime API、独立 Host 与双向 MCP 的后续规划（P1-07）；按外部调用需求启动服务化。
- [V4-EXTERNAL-CAPABILITY-ROADMAP.md](../../architecture/V4-EXTERNAL-CAPABILITY-ROADMAP.md)：
  外部能力路线图。
- [V4-P0-CODE-FACT-AUDIT.md](../audits/V4-P0-CODE-FACT-AUDIT.md)：
  P0 全量代码事实审计（调用链、符合性矩阵、死代码清单），P1 任务书的事实底稿。
- [V4-P0-FLOW-TRIGGER-AUDIT.md](../audits/V4-P0-FLOW-TRIGGER-AUDIT.md) 与
  [V4-P0-FLOW-CONVERGENCE-AUDIT-20261130.md](../audits/V4-P0-FLOW-CONVERGENCE-AUDIT-20261130.md)：
  P0 流程触发与调用链审计。

## 已归档计划

已完成或已被新任务取代的阶段任务书，放在 [`archive/delivery/plans/`](../../archive/delivery/plans)：
P0 版本恢复、P1 远程整改、通道选择门禁、目标优先流程、第5项分析整合、P0 流程简化、
P1 终验脚本、P1 调用记账、路由/记忆/上下文整改。归档中的"待实现"/"ACTIVE"只代表其记录时点，
不能推断现在仍未实现；当前状态一律以 STATUS 为准。
