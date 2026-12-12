# V4 目标优先工程流程任务书

> **HISTORICAL**：本任务书已完成并归档，文中状态/基线只代表其记录时点。
> 当前实现状态一律以 [STATUS.md](../../../delivery/STATUS.md) 为准。


- 状态：IMPLEMENTED / AUTOMATED_TESTED / VERIFIED（短时真机）
- 日期：2026-11-30
- 基线：`main@f97680e`
- 工作树：`/Users/yalla/.local/share/opencode/worktree/7a89f3/v4-goal-first-flow`
- 分支：`v4-goal-first-flow`
- 设计依据：`docs/product/PRODUCT_ARCHITECTURE_BASELINE_V4.md` §5.1、`docs/delivery/plans/V4-IMPLEMENTATION-PLAN.md` §4.6

## 1. 目标

把工程新任务从“一次 Planner 调用同时理解目标并生成计划”改成 V4 的两阶段流程：

1. 用户原话逐字交给主导模型，先理解目标并给出真实回复；
2. 系统基于该回复与既有机器可读计划契约生成 `desktop-agent/v1` 计划；
3. 计划仍走既有审批、执行、评审、验证与目标闭环。

## 2. 边界

- 第一跳不拼角色、阶段、格式、工具字典、system、context、expertise 或 collaborationPlan。
- 第二跳是计划生成，允许保留工具契约、权限规则、输出 schema 与失败处理；主导回复只作为标明来源的数据。
- 不改网页/CLI 的会话规则，不补未勾选源，不新增第二套 Planner 或 Budget。
- 不设置输出上限，不把长输出问题混入本任务。
- 只改新任务首轮；修复轮、报告轮、澄清回答轮仍走既有计划生成路径。

## 3. 数据与事件

- `ModelCallPurpose` 新增 `goal_analysis`。
- 第一跳复用 `task.model.call.started/finished`，Token/usage 按通道真实回报。
- started 事件记录实际输入的 `inputChars` 与 SHA-256 `inputHash`，用于真机核对原话直达；计划调用另记 `leadResponseHash`，证明第二跳依据第一跳真实回复。均不复制 prompt/回复正文。
- 第一跳回复写入 `AgentRound.answerText` 并发带 `purpose: goal_analysis` 的 `round.answer`，用户可见。
- 第二跳不发 `round.answer`，计划卡以 `plan.ready` 为准；规划输出仍在带 `purpose: planning` 的独立成员卡与活动流中可查。
- 成员投影按 `roundId + memberId + purpose` 分卡，模型调用 finished 负责收口计划生成卡，不能让它停留在“输出中”。
- live 与 `modelTrace` 按 `modelCallId` 结算；第一跳 answer 不再吞掉第二跳 reasoning/输出。
- 成员卡与统计 UI 使用含 purpose 的稳定 key，显示“目标理解 / 计划生成”，统计改称“输出通道”不冒充独立模型数。
- `goal_analysis` 事件阶段为 `understanding`，活动流分类为 planning。

## 4. 实施与验收

1. **协议数据**
   - `buildInitialPrompt` 接收可选 `leadResponse`，仅作为第二跳规划数据。
   - 验收：`test:protocol`。

2. **编排器两阶段**
   - `submit()` 先发原话；拿到非空回复后才构建计划 prompt。
   - 第一跳不经过 Context Manager，不注入 system/context。
   - 第二跳沿用原 `askRound`、旁听、排队、超时、取消与记账逻辑。
   - 空回复明确失败且不进第二跳；第一跳取消不发起计划调用。
   - 验收：`test:peer-settle` 覆盖网页、CLI、Provider、空回复与取消。

3. **记账与投影**
   - `goal_analysis` 进入现有任务账本，不新建计数器。
   - 两跳按 purpose 分卡，finished 事件收口计划生成卡。
   - 验收：`test:model-call-accounting`、`test:task-events`、`test:task-members`、`test:task-conversation`、`test:observability`。

4. **回归与真机**
   - `npm run verify` 全绿。
   - 默认数据目录短时 Qoder/云端探针：第一跳输入字符数与 SHA-256 等于用户问题；第二跳在真实回复后开始且 `leadResponseHash` 对得上；两次调用均成对记账。
   - 探针结束自动删除任务、会话与临时工作区，并逐项回查删除结果；只保存判定汇总。

## 5. 完成条件

- 第一跳没有任何附加提示词或系统上下文；
- 第一跳真实回复先于 `plan.ready` 出现；
- 第二跳计划包含第一跳回复；
- 任务调用数包含 `goal_analysis + planning`，Token 未知/已知语义保持；
- typecheck、相关回归、`npm run verify` 与真机验收通过；
- 提交信息中文，合入 `main`，不推送。

## 6. 实际完成状态（2026-11-30）

- `IMPLEMENTED`：两阶段调用、用途事件、输入/回复哈希、成员卡与 live 收口均已落地。
- `AUTOMATED_TESTED`：最终 `npm run verify` 全绿；专项覆盖网页、CLI、Provider、空回复、取消、修复/报告/补充回答轮、多成员流式与迟到增量。
- `VERIFIED（短时真机）`：默认数据目录下云端 14 项、Qoder 14 项判定全部通过；两次探针的任务、会话与临时工作区均删除并回查成功。见[验收汇总](../../../delivery/verification/reports/v4-goal-first-flow-20261130/README.md)。
- 未覆盖：网页主导通道、≥2 小时自然长跑、输出上限与新预算策略。
