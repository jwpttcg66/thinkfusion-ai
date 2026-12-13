# 两小时无人值守失效样本：Journal 重复快照导致高 CPU

- 任务：`7a50eed5-a3ff-4ebd-8c2d-61b344bad3a9`
- 场景：单模型、cloud、唯一来源 `opencode-go:deepseek-v4.1-flash`
- 夹具：`/Users/yalla/data/localLab/thinkfusion-two-hour-20261213-final4/workspace`
- 运行提交：`a8fb11e`
- 终态：`cancelled`，真实运行约 5 分 45 秒后主动取消
- 取消原因：正式长跑开始前必须排除主进程持续高 CPU 的卡死风险

## 观测

- 任务刚进入第一轮，尚未完成任何目标模块
- Electron 主进程持续占用单核约 50%～90%，CPU 时间增长与任务事件同步
- 默认数据目录 `agent-store.json` 达 `309.2MB`
- 其中 `task.updated` 事件占约 `259.5MB`；这些事件重复保存完整
  `nativeHistory`，该字段单项约 `234.8MB`
- 每次状态更新都会重新序列化并 fsync 整份 journal，导致大量磁盘写与高 CPU

## 结论

**不是通过证据。** `verdict.json` 的 `accepted` 为 `false`。该样本用于证明：
长任务验收前必须先修复 journal 快照膨胀，否则任务推进越久，整库重写越慢，
最终会失去响应。修复后必须使用新的构建、证据目录和夹具重新正式起跑。
