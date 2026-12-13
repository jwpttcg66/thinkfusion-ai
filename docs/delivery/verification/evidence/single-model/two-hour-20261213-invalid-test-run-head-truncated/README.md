# 两小时无人值守失效样本：test.run 长输出只保留头部

- 任务：`bba2a0de-ec05-4d67-aa68-e94be6ce3ed1`
- 场景：单模型、cloud、唯一来源 `opencode-go:deepseek-v4.1-flash`
- 夹具：`/Users/yalla/data/localLab/thinkfusion-two-hour-20261213/workspace`
- 运行提交：`63ce3e9`（已包含后台测试进展归因修复）
- 终态：`cancelled`。真实运行 8 轮、16 个模块、3 个检查点后主动取消，未人工续轮
- 取消原因：验收发现独立全量测试取证仍不完整，继续跑完也不能作为通过证据

## 真实进展

- 完成 8 轮、`src/f001.js` 到 `src/f016.js`
- 检查点 `01`、`02`、`03` 分别为 `316`、`312`、`308`
- 各轮独立 `npm test` 的真实失败数趋势：`320 → 314 → 312 → 310 → 308`
- 任务持续自动续轮，没有人工推进、换源或审批等待

## 失效原因

模型按预期每轮先执行独立的 `npm test`，但选择的是 `test.run` 工具。`test.run` 的
长输出实现只保留前 `64 KiB`：

```ts
if (next.length > MAX_OUTPUT) {
  truncated = true;
  return next.slice(0, MAX_OUTPUT);
}
```

Node 测试在失败明细之前打印 `ℹ tests / pass / fail` 汇总；当失败栈和模块错误很长时，
前 `64 KiB` 里没有汇总行，无法从独立测试本身取得失败数。验收侧的 `fullTestRuns`
因此把第 1 组的独立测试记成 `failed: null`，而同组检查点记录为 `316`，不能完成
“独立全量测试失败数与 checkpoint 一致”的绑定。

后续轮次模型用只读管道从日志里提取了 `314/312/310/308`，但这些命令退出码为 0，
且不是直接执行的独立全量测试；不能拿管道摘要替代独立测试，也不能用 checkpoint
内部测试替代独立测试。

## 结论

**不是通过证据。** 本样本没有 `verdict.json`，`state.json` 中 `verdict` 为 `null`。
保留此样本用于回归：

- `test.run` 长输出必须保留头部和尾部，确保 Node 的 `ℹ fail N` 汇总可读
- `test.run` 直接执行 `npm test` 是独立全量测试，但只读管道摘要不是
- checkpoint 内部测试不能替代独立全量测试
