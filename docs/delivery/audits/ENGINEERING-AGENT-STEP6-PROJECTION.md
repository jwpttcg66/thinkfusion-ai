# 步骤 6 · 统一验证、审核和修复的消费口径

实现：`desktop-agent-macos/src/shared/task-projection.ts`
接入：`src/main/engineering/review.ts`（`ruleReview()` 新增 `issueRecords`）
回归：`npm run test:task-projection`（9 项）；`test:exec-review` 35、`test:acceptance` 20、
`test:cycle-decision` 54、`test:repair-loop` 51 全通过。

## 1. 稳定问题身份

`issueId = g<目标版本>:<验收项 ID|->:<code>:<conditionKey>`

- 验证问题只从结构化输入生成：`checks.*` 的 failed/stale、`plannedKinds` 里没有有效结果的检查、
  `unresolvedChecks`；不再解析中文 reason。
- 验收问题来自步骤 5 的逐项结果：`acceptance-unmet`（进修复）、`acceptance-evidence`（补证）、
  `acceptance-pending`（待确认）。
- 审核返回同一套结构化记录：验证记录 + 执行失败（`tool-failed`，按 stepId）。

## 2. 同一失败只出现一次

`mergeIssues()` 按 `issueId` 聚合，不同来源只追加 `references` 与证据引用。
回归断言：验证与审核对同一次 `npm test` 失败只得到
`g2:-:tests-failed:tests:npm test` 一个问题，两条来源引用。

## 3. 下一动作分流（projectTask）

| 情况 | 动作 |
|---|---|
| 检查失败 / 验收未满足 / 历史未通过 | repair（先修复） |
| 要求的检查没跑 / 验收证据不足 | supplement-evidence（只补证） |
| 阶段完成或仍有后续项 | continue |
| 全部验收项满足且目标 MET | complete |
| 验收待确认 | pending（不猜） |
| 预算耗尽 / 取消 | stop |

## 4. 未完成

- `projectTask()` 已提供给消费者，但 orchestrator 的轮次决策尚未切换为唯一读取它；
  当前 `decideCycleAction` 仍按原输入工作。切换需要真机窗口验证，本轮未启动真机。
- `verification-evidence.ts` / `explicit-commands.ts` 的逐条迁移继续按台账批次进行。
- 旧报告与差异记录在切换前后都保留，可回退。
