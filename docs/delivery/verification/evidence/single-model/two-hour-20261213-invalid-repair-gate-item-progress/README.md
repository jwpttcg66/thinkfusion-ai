# 两小时无人值守失效样本：修复闸门漏算项内进展

- 任务：`f89ca422-875e-4b28-b1e5-baa64ebf85e4`
- 场景：单模型、cloud、唯一来源 `opencode-go:deepseek-v4.1-flash`
- 夹具：`/Users/yalla/data/localLab/thinkfusion-two-hour-20261213-final6/workspace`
- 运行提交：`0be02d7`（修复测试条件身份交替之后）
- 采样时间：2026-12-13 11:27～11:46（Asia/Shanghai）
- 终态：`cancelled`。第 4 轮被修复闸门误停后，人工取消并归档
- 判定：**不是通过证据**，`verdict.json` 的 `accepted` 为 `false`

## 真实进展

- 4 轮、38 次模型调用、57 次工具步骤（50 次完成、7 次失败）
- 真实写入 `src/f001.js` 到 `src/f008.js`
- 记录检查点 `01`、`02`，失败数分别为 `316`、`312`

| 轮次 | 新写入模块 | 独立全量测试失败数 |
| --- | --- | ---: |
| 初始 | — | 320 |
| 1 | F001～F002 | 318 |
| 2 | F003～F004 | 316 |
| 3 | F005～F006 | 314 |
| 4 | F007～F008 | 312 |

全量测试失败数每轮下降 2；受保护测试与验收脚本哈希未变化，来源没有切换，
没有审批等待。

## 失效原因

第 4 轮的 `cycle.decision.created` 同时记录了两件互相矛盾的事实：

- 统一周期判定已识别项内进展：`progress.progressAdvanced=true`，
  失败测试数 `314 → 312`，`failedTestsDelta=-2`；
- 修复闸门仍把这一轮判成“只是重写了同一批文件”，决策理由为
  “验证结论仍与上一轮相同（部分通过）”。

旧实现先调用 `guardRepairRound()`，再计算统一周期进展。修复闸门只比较
`evidenceFacts`、验证总状态、未满足条件集合和评审问题；当总状态仍是
`PARTIAL`、条件集合又没有减少时，项内失败数下降无法进入闸门，于是任务在
仍有真实进展时被停在 `stop_and_wait`。

现场可直接核对：

- [`events.json`](events.json) 最后一条 `cycle.decision.created`
- [`task.json`](task.json) 的 `completionDecision.reason`
- [`verdict.json`](verdict.json) 的 `accepted=false` 与
  `actualEngineeringProgressSpanMs=267377`

## 修复

提交 `4b6d461` 将统一周期进展的计算前置，并把
`progress.progressAdvanced` 作为修复闸门的显式输入：

- 项内进展成立时，同一验证缺口不再阻止预算内的下一轮修复；
- 项内进展不成立或为 `false` 时，仍按原规则在重复缺口处停下；
- 老调用方不传该字段时保持原行为；
- `test:repair-loop` 从 48 项增至 51 项，覆盖放行、继续停下和兼容旧调用方
  三种分支。

## 结论

**不是通过证据。** 保留完整任务、事件、执行、检查点、终态测试和判定结果，
用于回归“修复闸门必须与统一周期判定消费同一份项内进展”，不得仅凭验证总状态
或未满足条件集合不变就停止自动修复。
