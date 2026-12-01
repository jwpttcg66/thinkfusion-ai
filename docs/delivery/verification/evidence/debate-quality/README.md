# 辩论质量与回归产物

`npm run report:debate-eval`、`npm run report:debate-regression` 带 `TF_REPORT=1` 跑时，
把机器生成的报告写到本目录：

- `DEBATE_QUALITY.md` — 固定回放的达标线统计（`scripts/check-debate-eval.mjs`）。
- `DEBATE_REGRESSION.md` — TF-D-001 ~ TF-D-010 的结构断言结果（`scripts/check-debate-regression.mjs`）。

这两个文件是**生成物**，每次重跑都会整体覆盖，不写结论、不手工编辑；结论写在
[`../../reports/`](../../reports/README.md) 里。不带 `TF_REPORT=1` 时产物落在
`desktop-agent-macos/out-test/`，不进版本库。
