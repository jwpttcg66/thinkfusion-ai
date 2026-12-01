# 验收原始证据

本目录收的是机器产出的原始产物：事件流 JSON、截图、`dev.log`。它们记录**一次具体运行**，
不代表同一场景在所有版本、机器和配置下都通过，也不写结论——结论在
[`../reports/`](../reports/README.md) 里。

原先分散在 `spec/evidence/`（按 spec 阶段）与 `implementation/evidence/`（按能力主题）的两批证据
已合并到这里，统一按主题存放。

| 主题 | 证据目录 | 来源 |
| --- | --- | --- |
| 辩论质量 / 回归 | [debate-quality/](debate-quality) | 能力 |
| 协作预算 | [collaboration-budget/](collaboration-budget) | 能力 |
| DMOCA | [dmoca/](dmoca) | 能力 |
| GDC | [gdc/](gdc) | 能力 |
| Goal/TDL/ECO | [goal-tdl-eco/](goal-tdl-eco) | 能力 |
| GTEC | [gtec-phased/](gtec-phased) | 能力 |
| 主活动区 / U7 | [main-activity/](main-activity) | 能力 |
| TDL | [task-decomposition/](task-decomposition) | 能力 |
| 全局记忆 | [global-memory/](global-memory) | 能力 |
| UI 布局 | [ui-layout/](ui-layout) | 能力 |
| V3 审计快照 | [v3-audits/](v3-audits) | 能力 |
| 全权限免审批 | [approval-full-access-20261126/](approval-full-access-20261126) | 交互阶段 |
| 聊天滚动 | [chat-scroll-20261126/](chat-scroll-20261126) | 交互阶段 |
| 跳过辩论 | [debate-skip-20261126/](debate-skip-20261126) | 交互阶段 |
| 内联时间线 | [inline-timeline-20261127/](inline-timeline-20261127) | 交互阶段 |
| 流式文档 R3 | [stream-doc-20261127-r3/](stream-doc-20261127-r3) | 交互阶段 |
| 长流程 | [long-flow-20261126/](long-flow-20261126)、[r2](long-flow-20261126-r2) | 交互阶段 |
| 阶段 A / C / D1D2 | [stage-a/](stage-a)、[stage-c/](stage-c)、[stage-d1d2/](stage-d1d2) | 交互阶段 |

## 新证据放哪

本目录只收**没有对应场景报告**、按能力主题归档的证据。一次具体场景的产物
（`live.json`、截图、`dev.log`）放在它的报告目录 `../reports/<场景>/` 里，
与写结论的 `README.md` 同址、用相对路径互相引用——产物脱离那次运行的报告就没有上下文。

两种位置都不写结论，也不要为同一次运行在两处各存一份。脚本的默认输出路径由
`desktop-agent-macos/scripts/check-docs-paths.mjs` 守住：写到 `verification/reports`
或 `verification/evidence` 根上、指向不存在的主题目录，都会让 `verify` 变红。

不要把证据正文复制进状态板。
