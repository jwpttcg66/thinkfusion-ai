# 验收报告

验收报告记录特定任务、代码基线和场景；不能替代当前状态板，也不能把一个场景的通过外推为
整项能力已完成。当前状态以 [STATUS.md](../../STATUS.md) 为准。

本目录只放人写的结论 `.md`。同一场景的原始产物（`live.json`、截图、`dev.log`）在
[`../evidence/<场景>/`](../evidence/README.md)，报告用相对路径 `../../evidence/<场景>/…` 引用。

## 流程验证设计核对

- [flow-verification-design-20261204/README.md](flow-verification-design-20261204/README.md)：FV-00 文档、自动化与默认窗口只读核对；不是待实施矩阵通过证明。

## 专项能力

| 能力 | 报告 |
| --- | --- |
| 协作预算与按需评审 | [collaboration-budget/ACCEPTANCE.md](collaboration-budget/ACCEPTANCE.md) |
| V3 P0 整改（角色门禁/分解/版本/恢复/快照） | [v3-p0-remediation/ACCEPTANCE.md](v3-p0-remediation/ACCEPTANCE.md) |
| V3 P1 整改（按需探索/子任务循环/三场景快照/工作流/版本链） | [v3-p1-remediation/ACCEPTANCE.md](v3-p1-remediation/ACCEPTANCE.md) |
| 动态多模型协作（DMOCA） | [dmoca/ACCEPTANCE.md](dmoca/ACCEPTANCE.md) |
| Goal-Driven Cycle | [gdc/ACCEPTANCE.md](gdc/ACCEPTANCE.md) |
| Goal/TDL/ECO | [goal-tdl-eco/ACCEPTANCE.md](goal-tdl-eco/ACCEPTANCE.md) |
| GTEC 分阶段质量整改 | [gtec-phased/ACCEPTANCE.md](gtec-phased/ACCEPTANCE.md) |
| 长任务与上下文 | [long-task-context/ACCEPTANCE.md](long-task-context/ACCEPTANCE.md) |
| 主活动区 U7 | [main-activity/U7-ACCEPTANCE.md](main-activity/U7-ACCEPTANCE.md) |
| 全轮交付文件 | [main-activity/DELIVERABLES-LIVE.md](main-activity/DELIVERABLES-LIVE.md) |
| 目标契约证据闭环（GCE） | [gce/ACCEPTANCE.md](gce/ACCEPTANCE.md) |
| 全局记忆 M2 | [evidence/global-memory/M2/M2-REPORT.md](../evidence/global-memory/M2/M2-REPORT.md) |
| 主活动区 P7 | [evidence/main-activity/P7/P7-REPORT.md](../evidence/main-activity/P7/P7-REPORT.md) |

## V4 P0：版本、流程与路由

| 任务 | 报告 |
| --- | --- |
| P0-1 版本链核对 | [p0-1-version-chain-20261127/EVIDENCE.md](p0-1-version-chain-20261127/EVIDENCE.md) |
| P0-2 重规划门禁 | [p0-2-replan-gate-20261127/EVIDENCE.md](p0-2-replan-gate-20261127/EVIDENCE.md) |
| P0-3 在途命令真中断 | [p0-3-shell-interrupt-20261127/EVIDENCE.md](p0-3-shell-interrupt-20261127/EVIDENCE.md) |
| P0-4 暂停检查点 | [p0-4-pause-checkpoint-20261127/EVIDENCE.md](p0-4-pause-checkpoint-20261127/EVIDENCE.md) |
| P0-5 当前基线重启恢复 | [p0-5-current-baseline-20261127/SUMMARY.md](p0-5-current-baseline-20261127/SUMMARY.md) |
| P0 流程简化与 F1/F2/F3 收尾 | [v4-p0-flow-20261128/EVIDENCE.md](v4-p0-flow-20261128/EVIDENCE.md) |
| P0-R 源归属与规划可靠性收尾 | [v4-p0-r-closure-20261129/README.md](v4-p0-r-closure-20261129/README.md) |
| P0 主链稳定（2026-11-30） | [v4-p0-main-chain-20261130/README.md](v4-p0-main-chain-20261130/README.md) |
| P0 普通问答直答与路由整改 | [v4-p0-routing-20261130/README.md](v4-p0-routing-20261130/README.md) |
| P0-04 定向验收（`PARTIAL`） | [v4-p0-04-20261130/README.md](v4-p0-04-20261130/README.md) |
| 简单问答修复 | [v4-simple-answer-fix-20261130/README.md](v4-simple-answer-fix-20261130/README.md) |

## V4 P1：Runtime、治理与记账

| 任务 | 报告 |
| --- | --- |
| M1 执行历史 / 目标实体化与分组 / 变更影响面 | [v4-p1-m1-20261127/SUMMARY.md](v4-p1-m1-20261127/SUMMARY.md) |
| M2-1 检查点指针一致性与恢复路径打点 | [v4-p1-m2-1-20261128/SUMMARY.md](v4-p1-m2-1-20261128/SUMMARY.md) |
| M2-2 检查点续跑 / 不可核对时重规划 / 残留回收 | [v4-p1-m2-2-20261128/SUMMARY.md](v4-p1-m2-2-20261128/SUMMARY.md) |
| M2-3 上下文状态卡 | [v4-p1-m2-3-20261128/SUMMARY.md](v4-p1-m2-3-20261128/SUMMARY.md) |
| M3-1 决策函数收敛 | [v4-p1-m3-1-20261128/SUMMARY.md](v4-p1-m3-1-20261128/SUMMARY.md) |
| M3-2 反空转激活 | [v4-p1-m3-2-20261128/SUMMARY.md](v4-p1-m3-2-20261128/SUMMARY.md) |
| M3-3 Budget Manager 收敛 | [v4-p1-m3-3-20261128/EVIDENCE.md](v4-p1-m3-3-20261128/EVIDENCE.md) |
| M3-4 持续循环 | [v4-p1-m3-4-20261128/SUMMARY.md](v4-p1-m3-4-20261128/SUMMARY.md) |
| P1 终验脚本（smoke，`p1Accepted=false` 为预期） | [v4-p1-final-acceptance-harness/README.md](v4-p1-final-acceptance-harness/README.md) |
| P1-02 模型调用与 Token 记账 | [v4-p1-model-accounting-20261130/README.md](v4-p1-model-accounting-20261130/README.md) |
| P1-06 自主选规划主导 | [v4-p1-06-lead-assignment/README.md](v4-p1-06-lead-assignment/README.md) |
| 通道选择门禁 | [v4-channel-selection-gate-20261130/README.md](v4-channel-selection-gate-20261130/README.md) |
| 目标优先工程流程 | [v4-goal-first-flow-20261130/README.md](v4-goal-first-flow-20261130/README.md) |

## 会话与流程整合

| 任务 | 报告 |
| --- | --- |
| 会话结果展示与结论 | [conversation-result-display-20261201/README.md](conversation-result-display-20261201/README.md) |
| 网页源出厂全关 + 源窗口默认收起 | [sources-default-off-20261202/README.md](sources-default-off-20261202/README.md) |
| 七项第5项第一步：统一目标入口（只留原始产物，无报告） | [evidence/v4-item5-20261201/live.json](../evidence/v4-item5-20261201/live.json) |
| 七项第5项：分析产物回填与移交建议 | [v4-item5-analysis-products-20261201/README.md](v4-item5-analysis-products-20261201/README.md) |
| 真机验收 harness | [live-harness-20261201/README.md](live-harness-20261201/README.md) |
| Openidea 运行环境 | [openidea-run-env-20261201/README.md](openidea-run-env-20261201/README.md) |

历史阶段报告已移入 [archive](../../../archive/README.md)。
