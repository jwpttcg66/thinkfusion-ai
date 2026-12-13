# 步骤 8 · 审核、完整性与上下文摘要

回归：`npm run test:context-summary` 13/13；`test:context-compaction`、`test:context-recovery`
各 7 项；`test:exec-review`、`test:debate-rubric`、`test:debate-completeness` 为既有覆盖。

## 生产入口与消费方

| 模块 | 入口 | 用途 | 异常回退 |
|---|---|---|---|
| `main/engineering/review.ts` | `reviewExecution()` / `ruleReview()` | 工程审核：规则事实 + 模型意见 | 模型不可用标 `source_unavailable/call_failed`，不伪造结论 |
| `main/debate/judges.ts` | `judgeDebate()` / `judgeClaim()` 等 | 研究辩论判断 | 维度缺证据记 UNVERIFIED |
| `main/debate/standard-rubric.ts` | 评分标准 | 研究质量度量 | 不进入工程终态 |
| `main/debate/completeness.ts` | 完整性复核 | 研究回答完整性 | 不影响执行事实 |
| `main/context/compaction/summarizer.ts` | `summarizeHistory()` | 上下文压缩 | 超时抛 `SummaryTimeoutError`；校验失败抛 `SummaryValidationError`，不提交半成品 |

## 本轮改动

`parseContextSummary()` 以前把模型返回的整个 JSON 原样当作 `ContextSummary`：
虽然字段带类型，但 `authorized`、`taskStatus`、`grant`、`verified` 这类额外字段会随
检查点一起持久化。现在只保留已知摘要字段，其余丢弃；缺失字段由
`validateContextSummary()` 逐条给出原因，而不是抛 `TypeError`。

新增回归：控制字段不能搭车；非对象 JSON 仍报错。既有回归已覆盖：
无证据的「已验证」被拒、不存在的事件/证据引用被拒、superseded 必须写
supersededBy、短事件 ID 唯一命中才还原、超时不留半成品。

## 目标版本与恢复

- 检查点保留 `goalVersion` 相关的摘要语义与证据引用；目标版本、授权、
  持久动作和作业状态由应用记录恢复（`context-checkpoint` / `context-recovery` 回归）。
- 摘要错误或审核输出异常不会清除执行事实，也不会让目标提前通过：
  摘要只提供语义压缩，收口仍读报告与验收投影。

## 未验证

- 研究、只做计划、普通会话、工程四类任务的真实窗口回归：本轮未启动真机。
