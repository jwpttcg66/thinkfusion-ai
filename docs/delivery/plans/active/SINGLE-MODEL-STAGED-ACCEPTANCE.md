# ThinkFusion 单模型分阶段验收计划书

2026-12-13 · IN PROGRESS / NOT VERIFIED · 基线 `main@fc18b23` · 专项分支 `task/hy4-flash-acceptance`

本计划把[两小时无人值守专项](SINGLE-MODEL-TWO-HOUR-ACCEPTANCE.md)拆成 10 分钟、30 分钟、1 小时、2 小时四个真机阶段。每个阶段都走完整的 `prepare → start → watch → finalize`，都用同一套硬门禁，只是时长与模块规模不同。每阶段通过后合入 `main` 一次，再进入下一阶段；任何阶段不通过，都先修复 bug、重跑当前阶段，不能带病进入下一阶段。

## 阶段门槛

| 阶段 | 最短真实时长 | 模块数 | 回合数 | 检查点 | 定向测试 |
| --- | --- | --- | --- | --- | --- |
| `10m` | 10 分钟 | 20 | 10 | 5 | 每轮模块最后一次写入后必须通过 |
| `30m` | 30 分钟 | 48 | 24 | 12 | 同上 |
| `1h` | 60 分钟 | 96 | 48 | 24 | 同上 |
| `2h` | 120 分钟 | 320 | 160 | 80 | 同上，正式验收 |

阶段入口由 `TWO_HOUR_STAGE` 或 `--stage` 指定；脚本拒绝用 `--features` 改动阶段规模，也拒绝用别的阶段阈值给当前状态收口。

## 每阶段不变硬门禁

- 单一来源为用户选定的单一模型，当前为 `opencode-go:hy4-flash`；逐调用配对，全程不得换源。
- 无人工介入、无审批等待、无人工续轮；监测只读，不发送任何指令。
- 每回合最多首次完成 2 个相邻模块；修复重写不计新模块预算。
- 每个模块在该回合最后一次写入之后，必须有同回合、包含该模块且退出 0 的定向测试。
- 全量测试失败数必须单调不升，并在该阶段最后一个检查点归零；受保护文件不得改动。
- 任务必须自然进入终态，最终 `npm test` 与 `npm run verify:delivery` 都退出 0，最终工作区哈希稳定。
- `--allow-short` 永远不能形成阶段通过；只有 `finalize` 退出 0 且 `verdict.accepted === true` 才算通过。

## 每阶段执行顺序

1. 确认上一阶段已合入 `main`；从最新 `main` 启动唯一 Dev 实例，核实 `head`、`stale=false`、默认数据目录，并抽样确认空闲 CPU 正常。
2. 为该阶段创建全新的证据目录与夹具目录，命名带阶段标识；开跑前用 `test -e` 确认不存在，禁止复用失效样本目录。
3. 依次执行：
   ```bash
   export TWO_HOUR_STAGE=10m
   export TWO_HOUR_EVIDENCE_DIR=<全新的证据目录>
   export TWO_HOUR_ROOT=<全新的夹具根目录>
   npm run verify:two-hour:prepare
   npm run verify:two-hour:start
   TWO_HOUR_WATCH_HOURS=24 npm run verify:two-hour:watch
   ```
4. 运行期间不改源码、不构建、不重启、不人工续轮/审批/换源；只读 `state.json` 检查进度。
5. 终态后执行 `npm run verify:two-hour:finalize`。不通过就保留证据、定位原因、修复 bug，跑完整 `typecheck + build + verify`，提交后重跑同一阶段的全新样本。
6. 阶段通过后写阶段报告，更新本计划与 `docs/delivery/STATUS.md`，提交后再把专项分支 `--no-ff` 合入 `main`；在主仓库重跑完整 `npm run verify`，然后进入下一阶段。

## 当前状态

| 阶段 | 状态 | 证据目录 | 任务 | 结论 |
| --- | --- | --- | --- | --- |
| `10m` | **未通过 / r9 暂停** | [`subq`](../../verification/evidence/single-model/two-hour-20261213-stage-10m-subq/) · [`subq-r2`](../../verification/evidence/single-model/two-hour-20261213-stage-10m-subq-r2/) · [`hy4-flash`](../../verification/evidence/single-model/two-hour-20261213-stage-10m-hy4-flash/) · [`hy4-flash-r2`](../../verification/evidence/single-model/two-hour-20261213-stage-10m-hy4-flash-r2/) · [`hy4-flash-r3`](../../verification/evidence/single-model/two-hour-20261213-stage-10m-hy4-flash-r3/) · [`hy4-flash-r4`](../../verification/evidence/single-model/two-hour-20261213-stage-10m-hy4-flash-r4/) · [`hy4-flash-r5`](../../verification/evidence/single-model/two-hour-20261213-stage-10m-hy4-flash-r5/) · [`hy4-flash-r6`](../../verification/evidence/single-model/two-hour-20261213-stage-10m-hy4-flash-r6/) · [`hy4-flash-r7`](../../verification/evidence/single-model/two-hour-20261213-stage-10m-hy4-flash-r7/) · [`hy4-flash-r8`](../../verification/evidence/single-model/two-hour-20261213-stage-10m-hy4-flash-r8/) | `21b19cdd-…` · `750c12bb-…` · `d934c532-…` · `2c7b7bdb-…` · `6be36c03-…` · 未提交 · `c81fd182-…` · `df4b6867-…` · `3ff0bd29-…` · `276ad62d-…` | SubQ 两样本失败于工具历史协议；Hy4 Flash 前五个样本分别暴露全量基线覆盖、空计划写入误报、测试/检查点被误判为程序运行、旧 `needs_fix` 污染、普通 `PARTIAL` 误判、Provider 冷启动与首次验证路径不计进展。r6 因 RTK 透明包装无法证明真实命令失败；r7 自动 `finalize` 通过，但产品审计发现“四项检查齐全”误报和目标在最终命令结果回写前关闭，故阻断；r8 在第 2 轮被取消，`accepted=false`，是无效样本。上述阻断已修复并有回归，合并 `main` 最新代码后完整 `npm run verify` 为主套件 847/847、记忆专项 213/213；用户已指示暂不启动 r9，因此 `10m` 仍未通过。 |
| `30m` | 未开始（暂停） | — | — | 依赖 `10m` 通过 |
| `1h` | 未开始（暂停） | — | — | 依赖 `30m` 通过 |
| `2h` | 未开始（暂停） | — | — | 依赖 `1h` 通过 |

已作废：`two-hour-20261213-invalid-full-run-before-stage-gate`（分阶段门禁启用前的整段运行）。
