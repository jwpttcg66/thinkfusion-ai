# 验收原始证据

本目录只收机器产出的原始产物：事件流 JSON、截图、`dev.log`、`diff`。它们记录**一次具体运行**，
不代表同一场景在所有版本、机器和配置下都通过，也不写结论——结论在
[`../reports/`](../reports/README.md) 里。

失效样本目录可附带 `README.md`，只用于标明“本样本不是通过证据”、终止原因和
后续修复线索，不能在证据目录宣告场景最终通过。正式验收结论仍只写
`../reports/`，当前实现状态仍只写 [`../../STATUS.md`](../../STATUS.md)。

目录按「一次运行」组织，名字与报告目录同名。单模型相关运行收在
`single-model/<运行名>/` 两层目录中；早期能力/阶段证据仍按下面的一层主题目录归档：

- **场景证据**（带日期的）— 与 `../reports/<场景>/` 一一对应，报告用
  `../../evidence/<场景>/<文件>` 引用。没有报告的场景（目前只有 `v4-item5-20261201`）
  也放这里，索引里标注「无报告」。
- **能力/阶段证据**（不带日期的）— 早期按能力主题归集的批次，见下表。

## 能力与阶段批次

| 主题 | 证据目录 |
| --- | --- |
| 辩论质量 / 回归 | [debate-quality/](debate-quality) |
| 协作预算 | [collaboration-budget/](collaboration-budget) |
| DMOCA | [dmoca/](dmoca) |
| GDC | [gdc/](gdc) |
| Goal/TDL/ECO | [goal-tdl-eco/](goal-tdl-eco) |
| GTEC | [gtec-phased/](gtec-phased) |
| 主活动区 / U7 | [main-activity/](main-activity) |
| TDL | [task-decomposition/](task-decomposition) |
| 全局记忆 | [global-memory/](global-memory) |
| UI 布局 | [ui-layout/](ui-layout) |
| V3 审计快照 | [v3-audits/](v3-audits) |
| 全权限免审批 | [approval-full-access-20261126/](approval-full-access-20261126) |
| 聊天滚动 | [chat-scroll-20261126/](chat-scroll-20261126) |
| 跳过辩论 | [debate-skip-20261126/](debate-skip-20261126) |
| 内联时间线 | [inline-timeline-20261127/](inline-timeline-20261127) |
| 流式文档 R3 | [stream-doc-20261127-r3/](stream-doc-20261127-r3) |
| 长流程 | [long-flow-20261126/](long-flow-20261126)、[r2](long-flow-20261126-r2) |
| 阶段 A / C / D1D2 | [stage-a/](stage-a)、[stage-c/](stage-c)、[stage-d1d2/](stage-d1d2) |

## 放哪

产物只进本目录，报告目录里一个产物文件都不放（`reports/` 只有人写的 `.md`）。
脚本的默认输出路径由 `desktop-agent-macos/scripts/check-docs-paths.mjs` 守着：
写到 `reports/` 下、写到 `verification/` 根上、主题目录不存在，都会让 `verify` 变红。

同一次运行只存一份，不要把证据正文复制进状态板，也不要复制进报告。
