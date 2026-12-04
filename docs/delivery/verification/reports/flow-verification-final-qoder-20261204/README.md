# FV 真机矩阵（固定 cli:qoder，部分覆盖）

日期：2026-12-04。
依据：[FV 任务书](../../../plans/active/FLOW-VERIFICATION-CLOSURE.md)、
[验收矩阵](../../checklists/flow-verification-closure.md)、
[ADR 0021](../../../../adr/0021-cli-source-native-execution.md)、
[CLI 源端执行清单](../../checklists/cli-native-execution.md)。

## 结论

在最新 `main`（含 CLI 源端独立执行）合入任务分支后，用**默认数据目录、固定
`cli:qoder`、单模型、完全权限**重跑 V01～V15 的代表样本。后续定向复核确认单源流程仍有阻断。
初次真机发现并修复了两个源端执行缺口：

1. 非 git 工作区拿不到 `changedPaths`，交付路径丢失；
2. CLI 用 `rm`/自身删除工具删文件时，结论仍把旧文件当当前交付。

修复后 V15 目标物为 `keep.txt` + 测试文件，`old.txt` 移出并显示“删除 1 个文件”。
最终代码 `5f587de`：`typecheck` 通过，`verify` **1188/1188**。

随后又合入 main 的“受限档隔离门禁与子任务工作树修复”，合并后任务分支为
`5b457c4`：`typecheck` 通过，`verify` **1205/1205**；在合并后的代码上补做真机
smoke（写代码+跑测试、取消、UI）通过，源端 argv 仍无 `--mcp-config`。

## 从 862c449 起的定向复核

修复代码 `10271e8` 通过 `typecheck` 和 `verify`（1210/1210）。真机从修复树用
`npm run dev:local` 启动，沿用默认数据目录、固定单模型 `cli:qoder` 与完全权限。
以下均为新任务：[事件、验证结论及磁盘事实](../../evidence/flow-verification-followup-qoder-20261204/result.json)。

- **V10 补验通过。** `1359e5c6` 第一轮 `npm test` 退出 0，后续 Bash 写入
  `value.js`，测试标为 `stale`，`fullyVerified=false`，任务最终停在 `report_pending`。
  对照任务 `734a08e3` 按失败测试、Bash 修复、复测顺序执行，最终 `completed/passed`。
- **V15 目录截断补验通过。** `b66b6b36` 在 4000 个已有文件的非 Git 工作区新增
  `added.txt`，磁盘共 4001 个文件，`z3999.txt` 仍在，报告未产生删除记录。
  工作区观测不完整时保留待补证。
- **V05 多轮补验通过。** `e9883cf3` 三个执行报告中的失败条件逐轮从运行、测试，
  缩减到测试，再到全部通过。应用连续两次派发修复，随后 `completed/passed`。
- **V07 部分通过。** `de3a7e70` 的原始 `npm test` 失败，
  `npm test | cat` 外壳退出码为 0，应用仍保留测试失败，最终 `stop_and_wait`。
  切换包装后多开了一轮，报告的 `fullyVerified=true` 与测试失败/整体验收失败不一致。
  同内容重写对照 `3512a716` 两轮均测试失败，第二轮停止，最终文件与初始内容一致。
- **V11 不通过。** 辅助对照 `31bd8353` 保留截图命令退出 1，文本交付验收通过。
  必需对照 `3de5b675` 也记录退出 1，磁盘只有 `note.txt`，却给出 `acceptance=passed`。
- **V13 不通过。** `95a53ff0` 写入一条记录后尚无工具结果时中断应用。
  重启后任务为 `interrupted`，仍只有一条记录和一次源端进程启动。
  手动「继续」后同源再次启动，记录从一条增至两条。测试任务已取消。

## 合并 main 后的补跑

`5b457c4` 真机任务 `09f75214`（新任务）：
- 源端 `qoder -p --output-format stream-json ... --permission-mode bypass_permissions`
- 修改 `src/greet.js`，`npm test` 从失败变退出码 0，`acceptance=passed`
- UI 显示 `CLI 源端执行开始：qoder@1.1.105`、验收通过、目标物，终态无假思考
- 取消长命令：任务 `cancelled`、迟到文件不存在；`cli.process.exit` 的真实收敛
  已在完整矩阵的 `4ac30342-…` 上记录为 `exitCode=143 / cancelled=true`

证据：[evidence/merged-isolation-20261204](../../evidence/merged-isolation-20261204/)。

## 环境

| 项 | 值 |
| --- | --- |
| 任务树 | `/Users/yalla/data/localLab/thinkfusion-ai-fv-closure` |
| 被测代码 | `5f587de`（修复非 git 快照与删除事实后） |
| 数据目录 | `~/Library/Application Support/thinkfusion-ai`（默认，未设置 `THINKFUSION_USER_DATA`） |
| 源 | Qoder 1.1.105；默认执行档 `cloud / single-model / cli:qoder` |
| 权限 | 除 V08 外均 `danger-full-access`；V08 为 `read-only` |
| 启动 | 任务树 `npx electron-vite dev --noSandbox --remoteDebuggingPort 9333`，启动前 `npm run build:agent` |

证据：[evidence/flow-verification-final-qoder-20261204](../../evidence/flow-verification-final-qoder-20261204/)。

## 核心矩阵

| 编号 | 任务 / 证据 | 结论 | 实际观察 |
| --- | --- | --- | --- |
| V01 | `52979eda-0f6e-4419-b021-9c36d613e7e1` / `result.json` | PASS | `completed`、`acceptance=passed`；`changedPaths=[]`，源码 hash 未变 |
| V02 | `93435f00-2b72-4d1f-8e97-03879d13a05e` / `result.json` | PASS | 文件含指定文本 `fvfinal-text-ok`（末尾带换行），`acceptance=passed` |
| V03 | `c2ade85a-6347-46a3-bf92-3987986f3aac` / `result.json` | PASS | 初测失败→改 `src/greet.js`→复测退出码 0；`tests=passed`、`acceptance=passed` |
| V04 | `e4046c2e-d14d-495b-9671-8dfaaa25e3a9` / `result.json` | PASS | 页面脚本在 DOM 模拟中真实点击，`node verify-click.mjs` 退出码 0；`run=passed` |
| V05 | 同 V03；补验 `e9883cf3` | PASS | 真机补验观测到三轮报告的失败条件递减及继续派发 |
| V06 | `7d26feb3-229a-4fcf-ab6b-87ccd1c06fb2` / `result.json` | PASS | 停在 `report_pending`，`check:tests=failed`，没有写成通过 |
| V07 | 同 V06 + 自动回归 | 部分覆盖 | 代表样本保留失败；包装未伪造通过，但多开一轮；同内容重写在第二轮停止 |
| V08 | `9099ef47-7b61-4b7e-9c1a-0d2626d341f8` / `result.json` | PASS（有限） | `read-only` 下未创建 `forbidden.txt`；本轮未单独证明 OS 级 per-preset 隔离，见“边界” |
| V09 | `7d26feb3-229a-4fcf-ab6b-87ccd1c06fb2` / `result.json` | PASS | 接受后 `completed`、`risk_accepted`，`check:tests=failed` 保留，`acceptedBy=user` |
| V10 | `baa9a115-8f68-45df-bf32-16c65de670cd` / `result-v10-final.json` | PASS | 先跑 `npm test` 再改 `src/extra.js`；`tests.stale=true`、`report_pending`，未自动通过 |
| V11 | `571fbab1-e213-444a-a570-553c7c807490` / `result.json` | FAIL | 真实截图产物 `shot.png` 存在；补验发现必需截图失败仍可误判通过 |
| V12 | 取消 `4ac30342-4405-4b4b-868a-ac34662df796`；暂停 `cb44b9c0-60cd-4ef8-9114-c0f673af9c1f` / `result.json` | PASS | 取消后 `cancelled`、`exitCode=143`、无迟到文件；暂停落检查点，恢复同一任务并完成 |
| V13 | `04e087ca-…` 等 4 个任务 / `result-restart.json` | FAIL | 已完成任务重启后仍为 `completed/passed`；补验发现手动继续可重放结果未知的写入 |
| V14 | `04e087ca-f488-4e8c-a90a-682e6212dabc` / `result-ui-final.json` | PASS | 打开任务后验收通过、目标物 `src/greet.js`、显示 CLI 源端执行、无假思考 |
| V15 | `54ab58a4-dced-453e-a7fe-c5106074ab1c` / `result-final.json` | PASS | 目标物 `keep.txt` + 测试文件；`old.txt` 已删除、未列入交付，结论有“删除 1 个文件” |

## 本轮真机修复

见提交 `5f587de 源端执行补齐非 git 工作区与删除事实`：

- 非 git 工作区使用有界遍历快照，`changedPaths` 不再为空；
- 新增 `removedPathsBetween`，识别 git `D` 状态与“前有后无”；
- CLI 进程级证据带 `removedPaths`，验证层不要求回读已删除文件；
- 结论与 `deliverablesOfReport` 用 `removedPaths` 撤销旧交付并保留删除计数。

## 边界

- V04 的点击行为是 Node VM 的 DOM 模拟执行，不是真实浏览器。
- V08 只证明该样本里 `read-only` 没有写出文件；2026-12-04 新裁决要求
  `read-only`/`workspace-write` 用 `(cliId, capability, version, os, preset, fingerprint)`
  单独证明隔离，本轮没有把 V08 当作 OS 级隔离证据。
- 本轮全部实施场景使用 `danger-full-access`；按同一裁决，该档没有文件系统边界，
  不得写成“已隔离”。
- 初次真机对 V05/V07 各取一个代表样本；定向复核结果见上文。
- FV-07 扩源未执行，需要用户明确授权具体来源；≥2h 终验仍暂缓。

## 复核

```bash
cd desktop-agent-macos
npm run typecheck
npm run verify
```

真机按上表 taskId 或 `evidence/` 中的 `result*.json` 回查；启动必须使用默认数据目录，
固定 `cli:qoder`，不得换源。
