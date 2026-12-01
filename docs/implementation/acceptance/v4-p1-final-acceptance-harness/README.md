# V4 P1 终验脚本与夹具

状态：`IMPLEMENTED / TESTED / VERIFIED（smoke）`。≥2 小时无人值守终验**未启动**。

## 交付物

- `scripts/lib/p1-final-acceptance.mjs`：真实 Git 夹具生成、状态读写、事实归纳、`evaluateP1Acceptance`。
- `scripts/verify-v4-p1-final-acceptance.mjs`：分阶段 CDP 入口（prepare/start/status/pause/resume/restart/extend-budget/revise-goal/finalize）。
- `scripts/check-p1-final-acceptance.mjs`：夹具与判定器回归；`npm run test:p1-final-acceptance`。
- `docs/implementation/../../../archive/implementation/plans/V4-P1-FINAL-ACCEPTANCE-HARNESS-TASK-BOOK.md`：任务书与边界。

## 门禁

`evaluateP1Acceptance` 要求：真实时长 ≥2h、多轮/多执行、决策记录、失败与修复、上下文压缩、暂停/重启登记/恢复、用户介入、需求修订、预算暂停或无进展事件、最终 GoalFit、任务 completed、交付已验证。`smoke` 模式强制 `p1Accepted=false`。

## smoke 真机证据

```
node scripts/verify-v4-p1-final-acceptance.mjs smoke --root <temp> --state <temp>/state.json
node scripts/verify-v4-p1-final-acceptance.mjs finalize --state <temp>/state.json --smoke
```

结果：`p1Accepted=false`，`exit=1`，缺失项含 `real-duration-at-least-two-hours` 与 `smoke-mode-not-final-acceptance`；夹具工作区已清理。smoke 只验证脚本接线与清理，不冒充 P1 终验通过。

自动化：`test:p1-final-acceptance` 6/6，全量 `verify` 981/981（2026-11-30）。
