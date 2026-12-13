# 两小时无人值守失效样本：修复轮命令重跑已存在检查点

- 任务：`4ba6cc2e-e43b-4dd4-9fe4-c739dd61077d`
- 场景：单模型、cloud、唯一来源 `opencode-go:deepseek-v4.1-flash`
- 夹具：`/Users/yalla/data/localLab/thinkfusion-two-hour-20261213-final/workspace`
- 运行提交：`61dfff5`（长输出取证修复之后）
- 终态：`cancelled`。真实运行 6 轮、10 个模块、3 个检查点后主动取消
- 取消原因：出现 `CHECKPOINT_REFUSED`，继续跑完也不能作为通过证据

## 真实进展

- 完成 6 轮、`src/f001.js` 到 `src/f010.js`
- 检查点 `01`、`02`、`03` 的失败数分别为 `316`、`314`、`312`
- 独立 `npm test` 失败数趋势：`320 → 318 → 316 → 314 → 312 → 310`
- 任务持续自动续轮，没有人工推进、换源或审批等待

## 失效原因

第 2 轮报告把 `node scripts/record-checkpoint.mjs 01` 归类成 `checks.run`，
理由是该命令属于 `node <脚本>.mjs` 形态。第 3 轮修复提示因此写出：

```text
必须用同一条命令重新执行（不能用其他检查替代）：
1. 运行：node scripts/record-checkpoint.mjs 01
```

模型按要求重跑已存在的组，脚本返回 `CHECKPOINT_REFUSED=already-exists`。
验收规则规定任何 `CHECKPOINT_REFUSED`、重复组或跳组尝试都失败关闭，所以
本样本在第 3 轮已经确定不能通过。

同时观察到上下文压缩两次失败：

- 第一次：摘要生成超过 60 秒超时；
- 第二次：模型把 `native:12:…` 缩写成 `native:12`，校验器按完整 ID 查找失败。

## 修复

后续提交已修复：

- `record-checkpoint` 不再归入 run/tests 证据，修复轮不会再要求重跑检查点；
- 修复轮对历史报告里的检查点命令做防御性过滤；
- 摘要超时从 60 秒放宽到 120 秒；
- 唯一命中的 `native:N` 短事件 ID 在落盘前还原成完整 ID，歧义引用仍然拒绝。

## 结论

**不是通过证据。** `verdict.json` 中 `accepted=false`，`finalize` 退出码 1。
保留此样本用于回归：

- 辅助检查点命令不能成为修复轮的运行重跑项；
- 任何 `CHECKPOINT_REFUSED` 都必须让样本失败；
- 上下文摘要必须能承受长任务的多轮压缩。
