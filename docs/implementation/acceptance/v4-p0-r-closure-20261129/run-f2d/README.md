# P0-R F2d：Qoder CLI 正向链已成立，后续修复轮另归 P1

- 任务：`85412d2c-a043-4fcd-80b9-fa22f2e57806`
- 执行档：显式选择 `cli:qoder`（Qoder CLI 1.1.101），不补其它模型
- 直接 CLI 探针：`qoder -p '只回复两个字：正常' --output-format json`，20.7 秒进程结束、API 2.6 秒、返回 `正常`；CLI 本身可用。

## P0 门槛读数

| 门槛 | 事件 | 结果 |
| --- | --- | --- |
| 设计计划 | `plan.ready kind=design`，11 步只读 | 通过 |
| L3 与单源兼任 | `model.participation.selected risk=L3`，`cli:qoder` 兼任 lead/architect/challenger/reviewer | 通过 |
| 真实辩题与辩论 | `plan.debated status=completed`，3 条模型辩题，结论进 `model.decision.snapshot` | F1 通过 |
| 独立模型审核 | `review.ready backend=model reviewer=Qoder CLI`，`needsFix=true` | 通过 |
| 审核处置 | `review.disposition accepted repairRoundId=435e54b1…` | 通过 |
| 统一决策 | `cycle.decision.created REPAIR/open_next_round`，Goal Fit `PARTIAL` | F2 通过 |

因此 P0-A04 / P0-A07 的真机正向门槛已经成立；后续任务是否修到完成属于 A08/P1，不反向否定本次审核链证据。

## 后续修复轮（不属 P0-F2 门槛）

- 修复轮计划出现 `plan.invalid`：Qoder 写了 `intent/successCriteria/contract/strategy`、`shell.exec`、缺失 `content/path` 等协议外字段。
- 第一次修正重试与恢复后的继续都被外层 120 秒静默看门狗停成 `interrupted`；直接 CLI 探针证明不是 Qoder 完全不响应，而是非流式等待没有 delta 时被误杀。
- 修复提交 `06d5440`：声明自管超时的 CLI/Provider 不再叠加外层静默看门狗，由适配器自己的 600 秒总上限负责。
- 本任务最终 `interrupted`，不计入 A08“按审核意见修到完成”；该样本留作 P1 输出/计划契约治理输入。
