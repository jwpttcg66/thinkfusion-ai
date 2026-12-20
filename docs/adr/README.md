# 工程智能 ADR

架构决策记录。`Accepted` 表示方案已被采纳；若代码已落地，条目标记为 `IMPLEMENTED`。实现状态总表见 [STATUS](../delivery/STATUS.md)。

| 编号 | 主题 | 状态 |
| --- | --- | --- |
| 0001 | [索引 Generation 的原子提交](0001-generation-atomicity.md) | Proposed |
| 0002 | [符号身份与边模型](0002-symbol-and-edge-identity.md) | Proposed |
| 0003 | [Engineering Evidence 的引用与冻结](0003-evidence-refs.md) | Proposed |
| 0004 | [Agentic Search 的运行时接入](0004-agentic-search-runtime.md) | Proposed |
| 0005 | [构建信任边界](0005-build-trust.md) | Proposed |
| 0006 | [Tree-sitter 运行时与打包](0006-tree-sitter-runtime.md) | Accepted（Gate 0 spike） |
| 0007 | [配置驱动的 CLI Adapter](0007-config-driven-cli-adapter.md) | Accepted |
| 0008 | [参与者数量由任务决定](0008-participant-selection.md) | Accepted |
| 0009 | [网页通道角色：知识可提问，工程只回答](0009-web-roles.md) | Accepted |
| 0010 | [上下文检查点存储：独立文件 + Journal 指针](0010-context-checkpoint-storage.md) | Accepted / IMPLEMENTED |
| 0011 | [目标契约驱动的证据闭环](0011-goal-contract-evidence-cycle.md) | Accepted（P1–P4 已接线、P5 UI 已接线；完成度与缺口见 [`../delivery/STATUS.md`](../delivery/STATUS.md) 的 GCE 段） |
| 0012 | [流程触发治理：修订 63ae383 的强制评审/审核](0012-flow-trigger-governance.md) | Accepted / IMPLEMENTED（P0-A/B/C 已随 `v4/p0-flow-simplify` 合入 `main`，合并点 `634fcaa`；四类任务真机对比见 P0-D，补记第 7 条系统/模型责任边界） |
| 0013 | [规划主导的自主分配](0013-autonomous-planning-lead-assignment.md) | Accepted（最小实现：点名 → 执行档合法池 → 能力/任务信号排序 → 落理由；不扩池、不跨类、不改用户问题） |
| 0014 | [统一工作入口与计划交付](0014-unified-work-entry-and-plan-deliverable.md) | Proposed（T0 文档完成；T1–T7 未开工，代码行为未变化） |
| 0015 | [每个源一个适配器，互不干扰](0015-per-source-adapter-isolation.md) | Accepted / IMPLEMENTED |
| 0018 | [只读流程观察入口](0018-flow-observation.md) | Accepted / IMPLEMENTED |
| 0019 | [单次工具循环硬替换模型执行协议](0019-native-tool-loop-hard-replacement.md) | Accepted（原生主链已接入；来源覆盖与验证范围见 STATUS） |
| 0020 | [分离执行结束、验收通过与接受风险](0020-flow-verification-closure.md) | Proposed（流程验证收口设计，未声明实施） |
| 0021 | [CLI 软件源采用源端独立执行](0021-cli-source-native-execution.md) | Proposed（设计已定，授权边界已裁决为方案 A；代码未实现） |
| 0022 | [多模型协议：内部分层契约，外部标准只在边界适配](0022-multi-model-protocol.md) | Proposed（设计已定；代码未实现） |

更早的 Gate 0 材料见 git 提交历史。
