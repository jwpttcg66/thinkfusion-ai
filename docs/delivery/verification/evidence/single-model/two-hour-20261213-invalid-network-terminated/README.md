# 两小时无人值守失效样本：模型通道 terminated 中断

- 任务：`f23c289c-cfd6-4751-8a11-38b1cbb8cece`
- 场景：单模型、cloud、唯一来源 `opencode-go:deepseek-v4.1-flash`
- 夹具：`/Users/yalla/data/localLab/thinkfusion-two-hour-20261213-final3/workspace`
- 运行提交：`d38f698`（修复提前记录检查点之后）
- 终态：`failed`，发生在真实运行约 82 分钟后
- 结束事件：`2026-12-13T02:19:14.796Z` 的 `task.failed`

## 真实进展

- 完成 17 轮、228 次模型调用、248 个完成步骤、34 个模块
- 完成 8 个有效检查点，组号连续为 `01` 到 `08`
- 检查点失败数：`316 → 312 → 308 → 304 → 300 → 296 → 292 → 288`
- 检查点前独立完成的全量 `npm test` 只绑定到第 `01` 至 `05` 组；第 `06` 至
  `08` 组缺少写模块之后、checkpoint 之前的独立全量测试绑定
- 没有检查点拒绝、人工推进或来源切换

## 失效原因

第 17 轮最后一条模型流以 `TypeError: terminated` 结束。该错误是上游 HTTP
流被提前关闭，属于通道瞬时故障，但当时 `classifyFault` 没有把它归入网络故障，
编排器也没有在原生轮内重连，于是直接写入 `task.failed` 终态。

## 修复

后续提交已处理：

- `NETWORK` 识别 `terminated`、`premature close`、`other side closed`；
- 原生轮遇到通道类故障时保留已落盘的工具结果与检查点，自动重连后再继续；
- 监测器用后续 `step.completed` 覆盖先前的 `step.started` 快照，避免检查点
  被误报为只有开始、没有完成。

## 结论

**不是通过证据。** `verdict.json` 的 `accepted` 为 `false`。保留完整任务、
事件、执行、预算、上下文和终态独立测试结果，用于回归通道断流恢复。
