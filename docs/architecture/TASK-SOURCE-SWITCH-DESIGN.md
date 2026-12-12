# 任务中途手动换源设计

状态：规划。实施与验收见 [任务书](../delivery/plans/active/TASK-SOURCE-SWITCH.md)。

## 问题

任务创建时会把主源冻结：`executionPolicy.selectedSourceId`（旧任务用
`debateAgentIds[0]`）。之后 `adapterFor(taskId)` 只按这个 id 重建适配器，任务页
也没有换源入口。用户点「本轮来源」只影响新会话，已创建任务不读它。

结果是：任务跑到一半原来源不可用（额度和限流除外，任何原因都算），用户只能新建
任务重新授权，不能带着已有工作区、轮次与证据继续。这和“不得静默换源”不冲突：
缺的是**用户明确发起的换源**。

## 决策

采用**任务级、用户显式触发、只影响后续轮次**的换源。

- 没有“自动推荐换源”或失败后自动切换；模型、恢复链路、预算都不能调用这个入口。
- 换源只改任务主源和参与成员，不改工作区、权限档、预算、目标与已落盘的轮次/报告。
- 换源后旧来源的原生会话、消息历史与检查点必须清空：不同来源的 session 不能互认，
  旧来源的上下文也不能冒充新来源的上下文。任务记录与文件保留。
- 换源写入 `AgentTask.sourceSwitches` 并发出 `task.source.switched` 事件；活动流、
  流程观察和事件详情都能核对原来源、新来源、原因与被移除成员。

## 允许的落点

只在不跑工具循环、且下一动作会重新规划的落点允许：

`report_pending`、`awaiting_next_round`、`paused`、`interrupted`、`blocked`、
`budget_exhausted`。

拒绝：

- `planning` / `executing` / `verifying` / 暂停与取消在途：会与当前工具循环抢来源；
- `plan_ready` / `awaiting_approval`：计划由旧来源生成，换源后批准等于换源执行旧计划；
- `paused.resumeStatus === 'awaiting_clarification'`：问题由旧来源提出，新来源没有上下文；
- `awaiting_clarification`：同上；
- `completed` / `failed` / `cancelled`：任务已结束，没有可继续轮次；
- 存在 `approvalStatus === 'pending'` 的当前计划：先确认或拒绝。

## 来源解析

换源与提交共用同一套门禁：

1. `validateTurnSource` 核对来源存在、启用、登录/探活可用；
2. `applyTurnSource` 把执行配置裁到唯一来源；
3. `pickPlanningAdapter` 解析真实规划成员，不跨类回退；
4. 核对目标适配器具备 `runToolSession`；只回答的网页来源不能接管工程任务。

任何一步失败都明确报出目标来源与原因，不静默换成默认源。

## 成员处置

只换主源，不顺带扩大或缩小协作范围：

- 单模型策略：成员收敛为新主源；旧成员逐条进入 `removedMembers`，原因写明“单模型策略只保留主源”；
- 其他策略：保留同类成员（模型之间可协作），移除不同类成员（网页与模型不混用），
  逐条返回原因；
- 旧主源是被替换，不计入“移除的协作者”。

界面在换源成功回执里显示被移除成员；收起的成员不会静默消失。

## 原生会话与恢复

换源时清空：

- `nativeHistory`
- `nativeSessionId`
- `nativeCheckpoint`
- `nativeExecutionMode`

原因：`nativeCheckpoint` 目前只核对 CLI 源、模式、目录、权限档、版本与指纹，
不记录云端/本地模型身份；即使识别出 CLI 变更，旧历史也不应交给新来源。清空后
下一轮按新来源重新开始；暂停/中断恢复仍先走副作用核对，不自动重放。

## 可观测性

- `task.source.switched`：`taskId`、`from`、`to`、标签、原因、`sessionReset`、
  `removedMembers`；
- `task.updated`：任务记录更新（含 `sourceSwitches`）；
- 活动流：一条“任务主源已换：A → B”的旁注，详情写明原因、会话重置与移除成员；
- 任务头：当前主源与「换源」按钮；不满足状态时按钮禁用并给出原因。

## 不做

- 不做自动推荐换源；
- 不做“换源后自动重跑上一轮”；
- 不改任务工作区、权限档、预算或目标；
- 不把旧来源的原生会话迁移给新来源。
