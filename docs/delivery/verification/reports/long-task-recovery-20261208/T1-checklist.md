# T1 四条调用链验收清单

日期：2026-12-08。依据：[长任务与协作能力恢复实施计划书](../../../plans/active/LONG-TASK-COLLABORATION-RECOVERY.md)。
基线：`main@e069618`。状态：T1 实现与历史证据核对，不代表新真机已通过。

## 0. 基线与来源

- 当前执行默认：`cloud / single-model / opencode-go:deepseek-v4.1-flash`（默认数据目录）。
- 计划书写的是「沿用已验收的 Qoder」；本轮实际默认源已换为 DeepSeek。按 AGENTS §9.1
  「调试、复现与验收不得换源」，T2 使用当前实际源 DeepSeek，并在报告中写明与计划书的差异；
  不自行切回 Qoder。
- 本轮不启动两小时无人值守终验；阶段验收按真实任务/探针记录。

## 1. 会话 → 任务

| 项 | 内容 |
| --- | --- |
| 现行入口 | `src/main/conversation-runner.ts:1837` 追问分流；`:1910` `submitWorkspace`；`:1916` 传 `acceptedConversationPlan`；`:1928` 记录 taskId；`src/main/orchestrator.ts:571` 冻结快照；`src/main/task-manager.ts:112` 深拷贝；`EngineeringWorkbenchBar.tsx:66` 任务头显示版本 |
| 已实现行为 | 自动档由模型给 `plan_intent/plan_version`，应用核对 `planId/version` 后绑定；新请求不继承旧计划；版本被替换/不存在/讨论会澄清；显式「实施」沿用当前 ready 计划 |
| 已有证据 | [计划交接真机报告](../plan-handoff-20261204/README.md)（复现旧缺口 + 修复后 v2 交付/新请求）；[逐轮决定报告](../turn-decisions-20261204/README.md)（记录 taskId/planVersion） |
| 自动回归 | `check-routing-model`、`check-runner`、`check-task-handoff-ui` |
| 待覆盖 | 长任务中目标/计划版本在**执行期间被修订**时的重绑定；不同来源下的计划交接（本轮只有 DeepSeek） |

## 2. 执行 → 验证 → 修复

| 项 | 内容 |
| --- | --- |
| 现行入口 | `src/main/execution/native-task-runner.ts`（工具循环）；`src/main/execution/tool-gateway.ts`（单次授权与版本）；`src/main/orchestrator.ts:835` `finishNativeExecution`；`:848` `verifyExecution`；`:851` `assessExecutionCompletion`；`:2525` `shouldOpenRepairRound`；`:2635` `decideCycleAction` |
| 已实现行为 | 报告中保留真实参数/结果/退出码；检查跑在最后修改前会标 `stale`；代码改动四项检查；修复按未满足条件是否减少决定；无进展有界停止；取消/暂停后迟到工具不落盘 |
| 已有证据 | [FV-02/03 真机矩阵](../flow-verification-final-qoder-20261204/README.md)；[FV-06 报告](../flow-verification-fv06-20261204/README.md)；[CLI 源端验收](../../evidence/cli-native-execution-20261204/qoder-SUMMARY.md) |
| 自动回归 | `check-verify`、`check-repair-loop`、`check-cycle-decision`、`check-unified-decision`、`check-tool-gateway`、`check-native-task-production`、`check-delivery-artifacts` |
| 待覆盖 | 长任务多轮中「同一轮内多个失败项逐步减少」的真实样本；DeepSeek 应用执行路径下的修复轮；预算耗尽/人工暂停在长任务中的组合 |

## 3. 暂停/中断 → 恢复

| 项 | 内容 |
| --- | --- |
| 现行入口 | `src/main/orchestrator.ts:1798` `pause`；`:1832` `commitPauseCheckpoint`；`:1845` `resume`；`:2292` 取消检查点；`src/main/context/checkpoint/pause.ts:33`；`src/main/context/recovery/continuation.ts:260` `decideContinuation`；`side-effects.ts:103` 归集、`:271` 核对 |
| 已实现行为 | 暂停先落请求态并中止在途调用；检查点记录已完成/在途/结果未知；恢复先核对副作用，已确认完成不重放；旧引擎任务拒绝恢复；恢复保留原源/权限 |
| 已有证据 | [FV 最终矩阵 V12/V13](../flow-verification-final-qoder-20261204/README.md)；`check-pause-checkpoint`、`check-task-resume`、`check-context-recovery` 的历史通过记录 |
| 自动回归 | 上述四个脚本 + `check-native-task-lifecycle`、`check-checkpoint-pointer` |
| 待覆盖 | **长任务运行中真实暂停/恢复**（不只是短命令）；DeepSeek 应用执行路径下的恢复；重启后继续本轮长任务的可核对样本 |

## 4. 多轮结果 → 最终结论

| 项 | 内容 |
| --- | --- |
| 现行入口 | `src/shared/task-conversation.ts:1847` `buildConclusion`；`:1776` `deliverablesOfReport`；`src/shared/flow-observation.ts:21` `projectFlowObservation`；`src/agent/tools/workspace-snapshot.ts:138` `removedPathsBetween` |
| 已实现行为 | 目标物取全部轮次并集；删除/移动撤销旧路径并保留删除事实；验收条件按真实检查；流程观察与主会话共用同一结论；老任务不反推通过 |
| 已有证据 | [FV-04/06 报告](../flow-verification-final-qoder-20261204/README.md)；[General/Knowledge 报告](../general-knowledge-20261204/README.md)；[逐轮决定报告](../turn-decisions-20261204/README.md) |
| 自动回归 | `check-task-conversation`、`check-flow-observation`、`check-collaboration-result`、`check-delivery-artifacts` |
| 待覆盖 | 长任务多轮中「前轮交付、后轮只验证」的真实样本；长任务收尾时验收条件与最终交付的逐条对照 |

## 5. T2 真实任务候选

用一个临时但真实的多步工程任务覆盖四条链：创建一个小型 CLI 工具（模块 + 测试 + README），
先跑测试、修复失败、再补一个依赖前一步的改动；执行中暂停/恢复一次；收尾核对交付文件与检查。
任务在默认数据目录、当前 DeepSeek 源、`danger-full-access` 下运行，记录 task/round/call、检查、
暂停检查点与最终结论。另准备一个确定失败的样本用于有界停止和接受风险。

## 6. 当前阻断/风险

- 尚未在最终代码上跑本轮长任务真机；T2 之前不得把本清单当成通过证据。
- 计划书要求 Qoder，实际默认源是 DeepSeek；按 §9.1 不换源，差异记录在 T2 报告。
- 两小时终验暂缓；跨来源适用性未覆盖。
