# Hy4 Flash 10m r4：提交前 Planner 探活失败

- 阶段：`10m`
- 时间：2026-12-13
- 来源：`opencode-go:hy4-flash`
- 任务：未提交（`taskId=null`）
- 结论：不通过，不计入阶段通过计数

## 现象

`prepare` 已完成，`preflight.json` 中单模型、云端档、唯一来源、主导来源、无网页、
无 CLI、无 fallback 全部为 true。随后 `start` 在提交任务前失败：

```text
云端 Planner 不可用（opencode-go:hy4-flash）：本轮勾选的源均不可用；不会改用网页、其他模型或未勾选 CLI。
```

失败后单独读取 `getProviderHealth()`，`opencode-go.available=true`，说明这是冷启动/代理
刚恢复时的瞬时探活失败，而不是配置或来源被更换。本样本没有任何任务、事件或工作区写入。

## 修复

规划前 Provider 探活增加一次有限重试，并给每次探活设置带清理的超时。持续失败仍按失败关闭，
不会切换 Provider、模型或网页来源。回归见 `scripts/check-planning-health.mjs`。

本目录只保留失败启动现场；正式重跑使用全新 `r5` 证据目录与夹具。
