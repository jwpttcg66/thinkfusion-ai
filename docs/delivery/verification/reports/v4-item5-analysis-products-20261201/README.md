# 第5项第二/三步验收：分析产物回填 + UI 移交建议

- 日期：2026-12-01
- 基线：`main@17b7c78`（第4项合入点）+ 本任务分支 `v4/item5-analysis-products`
- 证据：`../../evidence/v4-item5-analysis-products-20261201/live.json`（16 项判定，0 未通过）+ 本文件
- 口径：默认数据目录，附着单个 `dev:local` 实例（CDP 9333），不隔离用户数据；探针自建会话由公共 harness 收尾删除并复查

## 要验什么

第5项第二步把回答完成后的真实分析产物回填进 `Conversation.analysis.sources`；
第三步在结果卡显示"分析建议"，且只陈述建议、不替用户进入工程实施。

## 前提修正（相对设计文档）

`WorkItem` 是会话**提交时**的瞬时纯函数产物，此刻回答还没产生，`sources` 必然为空
（设计 §3 本就写"本层只声明字段、不采集"）。因此落点为：

1. 提交时把 `resolveWorkItem` 的 `analysis` 声明（needed / recommendation，sources 空）落到 `Conversation`；
2. 回答收口时由 `collectAnalysisProduct()` 从**既有事实**回填 `sources`：answered 通道、抓取页面、
   工程读过的文件、Synthesis 的 claim 消息 id。不新采集、不读盘、不调模型；recommendation 只透传。

## 真机场景

- 提问：`研究一下 Redis 连接数的常见做法`（knowledge 空间，Qoder CLI 真实回答）
- 提交时：`analysis={needed:true,sources:[],recommendation:answer_only}`，intent=research，0 任务
- 收口后：`analysis.sources=["channel:cli:qoder"]`，recommendation 仍 `answer_only`（未升格）
- UI：切到"知识学习"tab → 点开会话 → 结果卡显示
  `分析建议：分析已直接给出答案；若要据此改动项目，请明确说出要改什么。（依据 1 项真实来源）`
- 清理：探针会话 `b7723ed7…` removed=true

## 判定（16/16）

| 组 | 判定 |
|---|---|
| 前置 | 有可用 Qoder CLI；提交返回会话 id；研究问题不建任务 |
| 提交态 | intent=research；analysis.needed=true；sources 为空（回答未发生） |
| 收口态 | status=answered；sources 非空且带 `channel:` 前缀；recommendation=answer_only 未升格；提交 sources 数 0 → 收口 1（确有回填） |
| UI | 切到知识学习 tab；侧栏点开会话；结果卡存在；显示"分析建议"；不写"已进入工程实施" |

## 自动化

- `test:work-item` 16/16（含 `collectAnalysisProduct` 的去重、前缀、空白丢弃、不升格、源码守卫）
- `test:collaboration-result` 20/20（含 `analysisHandoffOf` 三态文案、投影派生、面板只渲染投影文案）
- 两份脚本首次纳入 `verify`；全量 `verify` 1033/1033（原 997 + 36）
- typecheck 三份 tsconfig 全绿

## 未覆盖 / 边界

- 只验了 research 意图 + 单通道（CLI）。compare / extract 的分析产物回填走同一纯函数（单测覆盖
  页面 / 文件 / claim 三类来源），真机未逐类采样。
- 移交建议文案的三态由单测覆盖；真机只采到 `answer_only` 一态。
- 第四步「知识跨会话复用」是评估结论，不是实现：记忆召回已通过 `memoryScopeFor` 接线，
  知识索引独立管理保持缺口，见 STATUS「第5项」行。
