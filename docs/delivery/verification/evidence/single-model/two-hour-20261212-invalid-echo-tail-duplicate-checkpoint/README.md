# 两小时无人值守运行作废记录（echo 退出码尾部与重复检查点）

该目录保留的是 2026-12-12 启动的两小时尝试，**不作为验收通过证据**。

- 任务：`c549bc1a-2112-4342-9b20-2950084b364a`
- 来源：`opencode-go:deepseek-v4.1-flash`
- 实际观测：7 轮、57 次模型调用、72 个完成步骤、14 个模块
- 全量测试失败数：`320 → 318 → 316 → 314 → 312 → 310 → 308 → 306`

任务在现场仍显示 `report_pending`，后续已经进入错误等待。监测器只采到了
`318 → 316`，因为模型使用了合法的取证命令：

```bash
npm test >/tmp/npmtest-0506.log 2>&1; echo "NPM_TEST_REAL_EXIT=$?"; grep -E '^(ℹ|#) (tests|pass|fail|suites|duration_ms)' /tmp/npmtest-0506.log
```

`normalizeTestCommand()` 没有去掉分号后的 `echo $?` 与只读 `grep` 尾部，后续
`314/312/310/308/306` 被当成另一种测试条件，项内进展再次被漏掉并触发误停。

同一现场还暴露了检查点覆盖：模型多次启动 `record-checkpoint.mjs 01`，又先写
`03`、后写 `02`。当时的夹具脚本直接覆盖同组文件，最终只有三份文件，且
`checkpoint-02.json` 时间晚于 `checkpoint-03.json`。这会破坏严格组号和时间线。

任务通过产品 `cancelTask` 进入 `cancelled`；没有人工续轮、审批或 finalize，
也没有生成 `verdict.json`。修复真实退出码尾部归一化、检查点重复/跳组拒绝并补
回归后，必须从零重跑完整两小时。
