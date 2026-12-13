# 步骤 5 · 同一模型逐项验收

实现：`desktop-agent-macos/src/shared/goal-acceptance.ts`
投影：`src/shared/acceptance.ts`（`AcceptanceInput.modelAcceptance`）
回归：`npm run test:goal-acceptance`（9 项）

## 1. 验收项与版本

- `acceptanceItemsFromContract()` 从目标标准生成稳定 ID `ac-<criterionId>`，
  携带 `goalVersion`、用户/计划来源、优先级、检查类别与产物路径。
- 模型建议的新增项由 `suggestedAcceptanceItems()` 生成，`userConfirmed=false`；
  `confirmedItems()` 只有用户确认后才纳入正式范围，模型不能自行扩大目标。

## 2. 模型输入与输出

- `AcceptanceRequestPayload`：原始要求、目标版本、逐项要求、证据引用
  （`AcceptanceEvidenceRef`）、显式失败、检查范围。
- 模型输出是业务字段：`itemId`、`status`（satisfied/unmet/insufficient-evidence）、
  `reason`、`evidenceRefs`、`gaps`、可选 `suggestions`。没有授权、终态或批量指令。
- `acceptanceEvidence()` 只列当前目标版本、当前任务的真实证据。

## 3. 应用校验（validateModelAcceptance）

| 校验 | 结果 |
|---|---|
| 未知 / 重复 / 漏答验收项 | pending（invalid-output），逐项记录问题 |
| 空理由 | invalid-output |
| 引用不存在的证据 | `evidence-not-found`，该项降级 |
| 引用旧目标版本 | `stale-evidence`，该项降级 |
| 引用其它任务 | `foreign-evidence`，该项降级 |
| 模型称满足但证据退出码非零 / 无退出码 | `claim-conflicts-with-facts`，拒绝收口 |
| 输出无效或模型不可用 | 「验收待确认」，不猜结论 |

模型原始判断保留在 `modelStatus`，应用校验后的 `status` 单独记录，差异可查。

## 4. 统一投影

`evaluateAcceptance()` 把每条验收项并进同一份 `AcceptanceCondition`
（`model-acceptance:<itemId>`），验收卡、状态机与最终结论读同一份结果；
`acceptanceTrace()` 提供界面回溯用的 verdict、证据引用、问题与待补项。

## 5. 防护样本

- 模型指出「旧版本数据仍能读取」缺证据 → needs-evidence，保留具体补项。
- 引用不存在 / 旧版本 / 别的任务的证据 → 拒绝。
- 模型称通过但测试退出码 1 → 降级为证据不足。
- 建议项未经用户确认 → 不进入范围。

## 6. 未验证

- 真实模型的验收调用接线与真机窗口展示：本轮未启动真机；模型调用载荷已定义，
  运行时接线在后续批次完成。
- 分阶段长任务验收保持暂停，未执行 10m 及以上窗口。
