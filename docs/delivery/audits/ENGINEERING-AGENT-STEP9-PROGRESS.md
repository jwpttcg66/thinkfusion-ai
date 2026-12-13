# 步骤 9 · 进展、预算与重试

实现：`desktop-agent-macos/src/shared/retry-budget.ts`；`src/shared/task-projection.ts:issueProgress()`
回归：`npm run test:task-projection`（12 项）；既有 `test:cycle-decision` 54 项。

## 1. 进展绑定同一目标版本与检查范围

- 投影问题身份包含目标版本（`g<version>:...`），换目标后旧 ID 不会被当成新进展。
- `issueProgress(previous, current)` 按 issueId 聚合：只有上一轮有、这一轮没有的问题算解决；
  同一失败换个说法、只改日志、重复补证都不会产生新 ID，因此不算进展。
- 全量测试失败数基线仍只由完整 `npm test` 建立，定向轮保留上一份全量基线
  （既有 `structuredTestFailureCount` 行为，`check-cycle-decision.mjs` 覆盖）。

## 2. 重试策略

`planRetry({key, kind, state, maxAttempts?, budgetRemaining?})`：

| 故障类型 | 动作 |
|---|---|
| `channel_stall` / `channel_timeout` / `source_unavailable` | retry（默认上限 2 次，每次计 1 预算） |
| `source_disabled` / `execution_mode_locked` | wait-user（人调整来源或权限） |
| `plan_unusable` / `task_fault` / 其它 | stop（保留证据，不换源） |
| 预算耗尽或达到上限 | stop，并说明原因 |

故障类型来自 `classifyFault()` 的结构化结果，不再解析错误文案；重试身份按
「来源 + 动作」聚合，同一失败不会无限续期。

## 3. 未完成

- 预算、等待审批、来源重试在界面上的独立状态展示：本轮未启动真机，未核对。
- `planRetry()` 已提供纯函数接口，尚未接入 orchestrator 的实际重试点。
