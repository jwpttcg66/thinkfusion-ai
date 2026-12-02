# 0014 统一工作入口与计划交付

- 状态：Proposed（T0 只落文档；代码行为未变化）
- 日期：2026-12-02
- 关联：[0008 参与者数量由任务决定](0008-participant-selection.md)、[0012 流程触发治理](0012-flow-trigger-governance.md)、[0013 规划主导的自主分配](0013-autonomous-planning-lead-assignment.md)、[统一工作模式契约](../spec/UNIFIED_WORK_MODES.md)、[实施任务书](../delivery/plans/active/V4-UNIFIED-WORK-ENTRY-TASK-BOOK.md)

## 背景

当前入口把「知识学习 / 工程工作」当成用户必须先做的选择，工程空间内又只有
「按分析 / 按实施」两档。代码已经有两层基础：

- `shared/work-item.ts` 的 `resolveWorkItem()` 把一次请求收敛成
  `deliverable = answer | implementation`；
- `conversation-runner.ts` 在首问和追问里复用 `routeTask()` / 工程路由模型，
  普通问答不进 Runtime，明确实施才 `submitWorkspace()`。

但这套决定还有三个缺口：

1. `deliverable` 在提交时按规则先写一次，工程路由模型返回后没有按最终结论更新；
   追问只覆盖会话上的单个 `routing`，没有逐轮决定记录。
2. 没有「只做计划、完成后停止」的独立交付物。现有 `AgentPlan` 必须带
   `taskId/roundId`，直接拿会话去凑这两个字段会伪造任务身份。
3. 统一入口仍由侧栏空间切换承担意图判断；知识资产也没有独立导航。

设计提案要求在不新建策略引擎、不新建第二套运行时、不重建任务模型的前提下，
补上「本轮意图 → 唯一最终决定 → 计划产物 / 实施移交」这条链。

## 决定

采用方案 B：**统一入口，按本轮意图区分分析、计划与实施；`workspaceMode`
保留为兼容字段。**

### 1. 四类本轮偏好

新增 `RequestMode = auto | analysis | plan | implementation`，由用户本轮选择：

- `auto`：沿用现有规则 + 云端/本地路由模型；不得新增第二个分类器。
- `analysis`：只读分析与回答，交付 `answer`，不建 Goal/Task/Execution。
- `plan`：必要的只读分析后产出会话级计划，交付 `plan`，交付后停止，不自动实施。
- `implementation`：表达实施意图，仍受当前权限与项目绑定约束，走现有 Runtime。

用户显式选择优先于模型判定；`auto` 才允许模型/规则形成最终决定。

### 2. 交付目标与执行阶段分开

最终决定记录三件事：

- `deliverable = answer | plan | implementation`：这一轮承诺交付什么；
- `effectiveMode = answer | analysis | plan | implementation`：实际走到哪一段；
- `authorization`：当前权限预设与会话/任务授权引用。

`deliverable = plan` 不是 `EngineeringTaskKind` 的新枚举，也不是可执行计划；
它是会话级产物，只有用户明确「按这份计划实施」后，才以引用方式交给既有
`submitWorkspace()`。

### 3. 计划是独立可结束的产物

新增会话级 `ConversationPlanArtifact`，至少记录：

`planId / version / conversationId / turnId / goal / scope / steps / risks /
acceptance / rollback / evidenceRefs / createdAt / status`。

计划阶段允许应用内持久化和已授权资料读取；禁止项目写入、安装依赖、执行有副作用
命令。计划完成后显示「计划已完成，尚未实施」，不自动进入审批或执行。

不把会话计划塞进 `AgentPlan`：后者的 `taskId/roundId` 是任务身份，不能伪造。
实施移交时把会话计划转换成既有规划输入，再由 Runtime 重新校验与审批。

### 4. 计划不是授权

计划产物、分析结论、模型建议都不是 `TaskGrant`，也不能当作可盲信的工具指令。
实施权限只来自当前会话权限、用户本轮授权和 Runtime 既有门禁。已有明确授权持续
有效；权限不足时停住并说明缺什么，不自动升级。

## 为什么不是别的方案

- **A 保留双空间，只补分析标签**：入口仍让用户预判任务类型，分析与计划仍没有
  可结束的产物；只能作为迁移期兼容，不解决主线问题。
- **C 删除旧空间类型并重写执行链**：历史会话、恢复、权限与任务事件都会同时受影响，
  短期故障面过大；当前没有独立租户或独立数据隔离需求，收益不足。

## 后果

- 侧栏空间切换不再承担新请求的业务分流；`workspaceMode` 继续可读、可写，
  但新请求以本轮 `requestMode` 和最终决定为准。
- 需要新增逐轮决定记录、会话计划产物和对应事件；事件必须进入恢复、详情检查
  与历史归约，不能只做界面状态。
- `AGENTS.md` §9 当前写的是「普通问答 / 分析 / 实施 / 待确认」四类。引入 `plan`
  后必须显式修订该条，明确计划类仍由模型/规则判定、且不扩大执行权限；
  这次修订需要在 T1 动代码前由用户确认。
- 知识跨会话复用是独立交付（T7），不能因为入口统一就宣称知识检索已完成。

## 未决事项

1. `plan` 是否只在工程空间可用，还是知识空间也可产出「研究计划」；T1 前确认。
2. `auto` 下计划类的判定是由路由模型新增一个标签，还是只由规则识别显式
   「只做计划/不要改代码」；两种都需要防把普通方案问答误判成计划。
3. 计划产物是否需要独立导出到项目文件；导出属于有副作用动作，需单独授权。

在这些事项确认前，本 ADR 保持 `Proposed`，不进入生产代码。
