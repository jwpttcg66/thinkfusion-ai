# V4 P1 模型调用与 Token 记账任务书

> **HISTORICAL**：本任务书已完成并归档，文中状态/基线只代表其记录时点。
> 当前实现状态一律以 [STATUS.md](../../../implementation/STATUS.md) 为准。


- 状态：IMPLEMENTED / TESTED / VERIFIED（短时真机；用户已选择“先记账，不限制输出”）
- 日期：2026-11-30
- 代码基线：`main@227e30b`
- 工作树：`/Users/yalla/.local/share/opencode/worktree/7a89f3/v4-p1-output-governance`
- 分支：`v4/p1-output-governance`
- 上游：`V4-P1-TASK-BOOK.md` M3-3 / STATUS 缺口 11
- 真机范围：默认数据目录；≥2 小时无人值守长跑按用户指示暂缓

## 1. 目标与边界

建立任务级模型调用与 Token 账本，让 `TaskManager.budgetView()`、预算门禁和统计页读取同一份真实事实。

本批**不做**：

- 不设置或下发 `max_tokens` / `num_predict` / 网页字符上限；
- 不改规划、五段、辩论、审核的提示词；
- 不截断模型正文；
- 不新建第二套 Budget、Runtime、Cycle Decision 或 Provider 全局计数器；
- 不把字符估算当成真实 Token；
- 不把路由阶段（任务创建前）的调用强行挂到某个任务。

## 2. 候选方案与取舍

| 方案 | 结构 | 成本 | 可测试性 | 风险 | 结论 |
| --- | --- | --- | --- | --- | --- |
| A. 原始调用事件 + 单一 reducer（选定） | `task.model.call.started/finished` 持久化，TaskManager 按 callId 归并 | 中 | 高 | 事件量增加，但可裁剪策略与 KEEP_FOREVER 可控 | 能覆盖失败/超时/重启在途，且不依赖 Provider 全局状态 |
| B. 复用 round/review/debate 事件推导 | 不新增事件，从现有 usage 字段算 | 低 | 中 | 失败调用、超时、CLI/Web 调用丢失，无法准确计数 | 只能做估算，不符合“真实记账” |
| C. Provider 全局 usageSummary | 直接读取 Provider 计数器 | 低 | 低 | 重建 Provider 后清零、跨任务混杂、无法恢复 | 否决 |

## 3. 数据契约

新增 `ModelCallPurpose`：

- `planning`
- `plan_repair`
- `plan_review_lead`
- `debate_analysis`
- `debate_challenge`
- `debate_response`
- `execution_review`

首批不纳入任务账本的调用：路由、上下文压缩、coding team、`agent.exec` 内部多轮；在 STATUS 与验收中明确列为未覆盖。

新增事件：

- `task.model.call.started`：`callId/requestId/taskId/runId/roundId/purpose/sourceType/providerId/modelId/participantId/at`
- `task.model.call.finished`：同一身份 + `status`（completed/failed/timeout/cancelled/interrupted）+ `usage` + `finishReason/truncated/outputChars/reasoningChars/error`

规则：

- `callId` 是逻辑调用身份；Provider 内部重试不重复计数。
- started 后无 finished：计 1 次 interrupted，Token 未知。
- failed/timeout/cancelled 也计调用次数。
- 所有调用都有 input/output Token 时才给任务 Token 总和；任一未知则 `tokens=null`。
- cache token 不重复累加；字符数只作观测，不参与 Token 总和。
- 新任务写 `modelCallAccountingVersion=1`；老任务无版本标记时始终保持未知，即使升级后来了部分新事件也不能把缺失历史当成 0。

## 4. 实施步骤与验收

1. **契约与纯 reducer**
   - 新增事件类型、`KEEP_FOREVER`、phase 投影、`modelCallAccountingVersion`。
   - `aggregateModelCallUsage()` 纯函数：去重、失败计数、在途计数、混合 known/unknown。
   - 验收：`test:model-call-accounting`。

2. **规划/旁听记账**
   - `PlanningAdapter` 增加可选 `callMeta(requestId)`，返回 usage、字符数、结束原因。
   - ProviderPlanningAdapter / SubAgentPlanningAdapter 保留 `SubAgentAnswer` 元数据。
   - Orchestrator `askPage/askPeer` 发 started/finished。
   - 验收：`test:provider-planning`、`test:peer-settle`。

3. **评审/五段记账**
   - 执行审核与五段 lead 保留 usage，每次真实调用使用独立 callId 发事件。
   - 验收：`test:exec-review`、`test:plan-review`、`test:review-trigger`。

4. **辩论记账**
   - `DebateOrchestrator` 通过依赖回调把每个发言的 usage/结束状态转成任务调用事件。
   - 同一发言只记一次；失败发言也计数。
   - 验收：`test:debate*`。

5. **TaskManager 与 UI 单一读点**
   - `budgetView/extendBudget` 使用同一 reducer。
   - 新增只读 `task:budget:get`；`TaskStats` 不再用硬编码 null 重算。
   - mock API 使用同一共享 reducer。
   - 验收：`test:task-budget`、`test:model-call-accounting`、`test:task-budget-ui`。

6. **真机**
   - 真实工程任务至少包含 planning + execution review；优先 Qoder CLI（调用数真实、Token 未知），另用短云端任务验证 Token 已知路径。
   - 统计页显示真实调用数；云端样本显示 Token 总和；CLI/Web 样本显示“未记账”。
   - 事件可从 Journal 重放，重启后读数不丢。

## 5. 完成条件

- typecheck 与 `npm run verify` 通过；
- 新事件可从 Journal 重放，TaskManager 与 UI 读数一致；
- 不改变任何模型输出长度或提示词；
- 真机报告写明启动配置、任务 ID、调用数、Token 已知/未知、未覆盖调用类型；
- STATUS 更新为 IMPLEMENTED / TESTED / VERIFIED 或如实 PARTIAL。

## 6. 当前实施记录（2026-11-30）

- 原始事实：`task.model.call.started/finished` 进入任务 Journal，并加入 `KEEP_FOREVER`；`callId` 是逻辑调用身份，Provider 内部重试不重复计数。
- 单一归并：`shared/model-call-accounting.ts` 按 `callId` 去重；started 无 finished 计 interrupted；任一调用 Token 未知则任务 `tokens=null`。`TaskManager.budgetView/extendBudget` 是唯一读点。
- 已覆盖：规划主导/旁听、计划修正、五段汇总、方案评审辩论、执行审核。
- 未覆盖（明确排除）：任务创建前的路由、上下文压缩、coding team、`agent.exec` 内部多轮；CLI/Web 的 Token 保持未知。
- 输出治理边界：本批不设置请求输出上限；只透传 OpenAI/Ollama 已回报的 `finishReason/truncated`，没有回报就不推断。
- UI：新增只读 `task:budget:get`；统计页与预览共用同一归并结果，不再用硬编码 null 重算。
- 可观测性：模型调用事件按用途进入 planning/review 阶段，活动流保留 started/completed/failed/cancelled 终态与成员身份。
- 停止语义：规划排队/在途超时共用有界 stop Promise；排队超时不会迟到发问，适配器忽略取消也会发一条 timeout 终态，首个停止原因不被后续取消覆盖。审核/五段同样有界结算，迟到 chunk 不再刷新活动。
- 自动化：`npm run verify` 通过；新增 `test:model-call-accounting`、`test:task-budget-ui`，并扩展 planning/review/debate/provider/observability 回归。
- 真机：Qoder 与短云端样本均通过，证据见 [验收记录](../../../implementation/acceptance/v4-p1-model-accounting-20261130/README.md)；≥2 小时长跑仍按用户指示暂缓。
- 已知边界：`DebateOrchestrator.stop()` 不立即 abort 在途 Provider 调用，因此用户停止后调用会在底层返回/超时时才结算；不会伪造提前 cancelled。
