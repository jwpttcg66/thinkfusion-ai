# SM-01 单模型关闭配置与派发隔离验收

日期：2026-12-02

## 版本与环境

- 代码：`task/single-model-sm01`，基于 `main@20f8728`
- 启动：`npm run dev:local`，CDP `127.0.0.1:9333`，默认数据目录
- 源：`cli:qoder`，Qoder CLI `1.1.103`，`/Users/yalla/.qoder/entry/qoder`
- 任务：`9af377e3-19b5-4e6b-abda-ba1c45937197`
- 证据：[live.json](../../../evidence/single-model/sm-01-20261202/live.json)

探针没有换源。Qoder 不可用时会直接失败，不用网页、云端或其他 CLI 顶替。

## 真机结果

真机判定 **22/22 通过，0 失败**。

- 夹具初始 `npm test` 真实失败，退出码 `1`。
- 任务以 `danger-full-access` 提交，创建时和重读时都保存
  `profile=single-model`、`selectedSourceId=cli:qoder`、`origin=preference`。
- 任务最终为 `completed`；全程没有出现 `awaiting_approval` 或步骤审批事件。
- 实际模型调用只有两次：`goal_analysis` 与 `planning`，都来自 `cli:qoder`。
- 协作咨询、旁听、方案评审/辩论、执行后模型审核调用均为 `0`。
- `plan.debated` 明确记录 `skipped`；执行后审核为 `backend=rules`，
  `modelReview.model=false`，低风险任务没有被误报为必需审核缺口。
- 真实创建了 `value.txt`，内容为 `READY`；执行报告记录 `value.txt` 变更，
  `npm test` 退出码 `0`，探针在磁盘上复跑仍为 `0`。
- 测试文件没有被修改，`plan.invalid` 为 `0`。
- 探针任务与临时夹具均已删除，研究默认值已恢复。

## 自动化回归

- `npm run typecheck`：通过
- `npm run test:single-model`：18/18
- `npm run test:protocol`：79/79
- `npm run test:approval-policy`：10/10
- `npm run verify`：1064/1064

单模型专项测试在 adapter/ask 调用口计数，覆盖配置持久化、旧任务兼容、
两条工程入口、并发派发、恢复取源、必需审核缺口、会话辩论/追加研究，
以及完全权限直达执行与人工审批档的分流。

## 实现边界

- 单模型仍可多次调用同一个选定主源，用于目标分析、规划、修复、执行决策和必要摘要；
  关闭的是额外模型协作与审核调用，不是权限、安全、计划校验、规则审核、真实测试或执行验证。
- 完全权限的计划从 `plan_ready` 直接进入执行，不再先公开落到 `awaiting_approval`；
  `workspace-write` 与 `read-only` 仍保留人工确认。
- 高风险原策略要求独立模型审核而单模型关闭该调用时，任务停在 `blocked`，
  不能通过恢复、继续修复或接受未验证绕过。
- Qoder 真机回吐的 `unverified`、`successCriteria`、`passCriteria`、`intent`、
  `verification`、单值 `dependsOn` 与 `oldText/newText/expectSha256` 只做无歧义归一；
  `optional`、`fallback`、`condition` 等执行意图键仍严格拒绝。

## 未覆盖

- 本报告只验收 SM-01；SM-02 的基本闭环、失败修复与暂停恢复未在本阶段展开。
- SM-03～SM-06 的长任务推进、上下文压缩、崩溃恢复与联合验收仍未开始。
- 高风险“必需独立审核缺失后阻塞”的完整真机链路留待后续专项；SM-01 只验证不会绕过该缺口。
