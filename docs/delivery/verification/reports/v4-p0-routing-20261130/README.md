# V4 P0-01 路由整改真机验收（2026-11-30）

- 结果：27 项判定，27 通过，0 失败
- 原始数据：[live.json](../../evidence/v4-p0-routing-20261130/live.json)
- 运行方式：`npm run dev:local`（ThinkFusion Dev + CDP 9333，默认数据目录）
- 时间窗：`2026-11-30T07:50:06.772Z` → `2026-11-30T07:51:09.295Z`
- 回答源：Qoder CLI `qoder`，版本 `1.1.101`（只读可用性与版本，不改用户设置）
- 执行档：本轮探针显式传 `cloud + selectedCliAgents:['cli:qoder'] + 空 API/网页勾选`，不借用未选源

## 已验证

### 路由预览（纯函数，无副作用）

| 输入 | 期望 | 实测 |
|---|---|---|
| 帮我写一首唐诗 | answer | answer |
| 分析当前项目结构 | engineering_analysis | engineering_analysis |
| 写一个 Python 脚本 | engineering_execution | engineering_execution |
| 帮我改一下这个文件 | engineering_execution | engineering_execution |
| 请编写一篇 Go 入门文章 | answer | answer |

### 普通问答首轮 + 追问

- 状态 `answered`，`taskId` 为空，路由 `answer`。
- 轨迹无 `project.scan`，对话无 `__routing__` 判定卡。
- `modelRoute.answerers` 只有 `cli:qoder`，`estimatedCalls=1`，理由写明单源直答。
- 记忆轨迹全部为 `master-agent`，无项目记忆范围。
- 追问仍是单源、无任务、无工程证据，仍不出现工程判定卡。

### 项目只读分析

- 状态 `answered`，`taskId` 为空。
- `engineeringEvidence` 真实来自夹具：`src/index.ts`、`package.json`。
- 只记录一个回答源；记忆轨迹全部为 `engineering`。

### 无回答源

- 显式清空 CLI / API / 网页勾选后如实 `failed`。
- 错误原文：`普通问答没有可用的回答源：请检查本轮勾选的模型、CLI 或网页通道。`
- 没有静默换源。

## 清理

探针在同一默认数据目录内完成，结束时删除了本次会话并删除临时夹具
`/var/folders/67/wwgq5pv14wsc30489jtftvt00000gn/T/tf-p0-routing-3KRolW`；
`../../evidence/v4-p0-routing-20261130/live.json` 的 `cleanup` 段逐项记录 `deleted:true / removed:true`。
没有设置 `THINKFUSION_USER_DATA`，没有复制用户数据目录。

## 边界

本批只验收 P0-01 路由边界。真实辩论、高风险独立审核、写任务成功交付三项既有缺口
仍按 [P0 任务书](../../../plans/active/V4-FLOW-CONVERGENCE-TASK-BOOK.md) 与
[流程收敛审计](../../../audits/V4-P0-FLOW-CONVERGENCE-AUDIT-20261130.md) 另行验收；
本次真机不作为它们已通过的证据。
