# 产品路线

产品总目标与总体架构约束以
[PRODUCT_ARCHITECTURE_BASELINE_V4.md](PRODUCT_ARCHITECTURE_BASELINE_V4.md)（V4.0.0）为基准；
当前实现的取舍说明见 [PRODUCT.md](PRODUCT.md)。当前代码能力、验收事实与缺口只维护在
[delivery/STATUS.md](../delivery/STATUS.md)。本页只定义优先顺序，不复制状态表或完成度数字。

## 优先级原则

1. 先保证一次真实任务的端到端正确性、事件可追溯和交付物完整。
2. 对已实现能力优先补运行边界、失败处理和真实场景验收，不先扩建平行架构。
3. 新能力复用现有 Collaboration、TaskManager、AgentStore、Evidence、Memory 和 Runtime 边界。
4. 没有运行时代码/验收证据的方向标记为设计，不以文档任务书代替完成。

## 近期工作方向

- 收敛 General / Knowledge / Engineering 的结果投影、来源引用和实际交付呈现。
- 统一工作入口，按本轮意图区分普通问答、只分析、计划与已授权实施；
  计划作为可结束产物，不自动越界执行。
- 补齐知识索引的跨会话复用与时效产品体验。
- 长任务上下文能力继续保持可配置；扩大真实恢复验证后，再评估默认开启策略。
- 完成发布签名、公证、迁移与回滚等发布门禁。

具体未完成项、优先级和证据链接统一见 [STATUS.md](../delivery/STATUS.md)。
目标契约证据闭环（GCE）的设计与批次见 [架构说明](../architecture/V3-GOAL-CONTRACT-EVIDENCE-CYCLE.md) 与
[任务书](../delivery/plans/V3-GOAL-CONTRACT-EVIDENCE-TASK-BOOK.md)；该轨道的 P1–P5 已按批次接线，
剩余缺口（小时级长跑验收、token/模型调用计数不回报）以
[STATUS.md 的 GCE 段](../delivery/STATUS.md) 为准，本页不再重复声明其完成度。

V3 全局生产闭环（P0–P5）的方向、阶段边界与验收口径见
[总计划](../delivery/plans/V3-PRODUCTION-CLOSURE-PLAN.md)，其 P0（版本一致性与长任务中断恢复）已合入 `main`。
当前主线是 [V4.0.0 正式功能实施计划](../delivery/plans/V4-IMPLEMENTATION-PLAN.md)（P0–P6，基线 `main@173b85a`）；
两套阶段编号不同，勿按编号对应。

## 后续候选方向

以下是候选，不代表已承诺排期或已实现；外部能力插件与后续扩展的阶段边界、
接入验收与「当前不做」清单统一放在
[architecture/V4-EXTERNAL-CAPABILITY-ROADMAP.md](../architecture/V4-EXTERNAL-CAPABILITY-ROADMAP.md)，
本页不复制其阶段表：

- 可复用的 Workflow Definition / Plugin 执行定义；
- Java 结构化 AST、类型绑定和调用图；
- 更多 Provider 与工具能力。

新增候选必须先确认与现有系统边界兼容，不新建第二套协作调度、任务状态、Journal、审批或验证系统。
