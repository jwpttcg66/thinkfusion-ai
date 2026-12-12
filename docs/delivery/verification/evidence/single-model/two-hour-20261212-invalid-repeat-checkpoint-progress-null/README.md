# 两小时无人值守失效样本：重复检查点后测试进展变空

- 任务：`6d9cc4bf-02a7-4c1b-9ea9-f6424c71966b`
- 场景：单模型、cloud、唯一来源 `opencode-go:deepseek-v4.1-flash`
- 夹具：`/Users/yalla/data/localLab/thinkfusion-two-hour-20261212/workspace`
- 起始提交：`7acc42c`
- 终态：`cancelled`，于 2026-12-13 通过真实 renderer API 取消；未人工续轮、未改源、未重启应用

## 真实进展

- 完成 5 轮、10 个模块（`src/f001.js` 到 `src/f010.js`）
- 已生成检查点 `artifacts/checkpoint-01.json`、`artifacts/checkpoint-02.json`
- 独立全量测试失败数：`318 → 316 → 314 → 312 → 310`
- 每轮都实际运行了独立 `npm test`，不是用检查点内部测试替代

## 失效原因

第 3 轮在检查点 `01` 已存在后再次运行：

```text
node scripts/record-checkpoint.mjs 01
```

夹具按预期拒绝并返回 `CHECKPOINT_REFUSED=already-exists`（退出码 1）。这是模型违反“已存在组不得重跑”的重复检查点调用，本身应记录为失败。

但从第 3 轮开始，进展事实中的 `latestFailedCount` 被冲成 `null`：

- 第 3 轮：`failedTestsKey = test.run:.../workspace:npm test`，`failedTests = null`
- 第 4 轮：仍为 `null`，决策 `REPLAN`，原因分类 `repeated_call`
- 第 5 轮：仍为 `null`，决策 `WAIT_USER`，原因分类 `repeated_call`

同一轮及后续轮次的真实全量测试失败数仍在下降（`316 → 314 → 312 → 310`），却被判定为连续无进展。这是产品侧的进展提取/归因缺陷：重复检查点失败被误当成“全量测试失败数未知”，覆盖了最近一次可信测试基线。

## 结论

**不是通过证据。** 本样本没有 `verdict.json`，`state.json` 中 `verdict` 为 `null`，任务在 `report_pending` 时被取消。保留此样本用于回归以下事实：

- `318 → 316 → 314 → 312 → 310` 的测试进展不能被检查点拒绝打断
- 重复检查点 `01` 必须继续记为失败，但不能在没有新事实时误停
- 跳组、越序、补写旧组仍必须拒绝
- 检查点内部测试不能替代独立全量测试
