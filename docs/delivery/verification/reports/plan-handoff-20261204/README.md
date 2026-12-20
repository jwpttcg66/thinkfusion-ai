# 自动档计划交接真机验收

日期：2026-12-04。性质：第一阶段「自动档计划交接」真机报告。
依据：[实施计划书](../../../plans/active/PLAN-HANDOFF.md)、
[AGENTS.md §9](../../../../../AGENTS.md)。

## 结论

首个实施包「自动档自然语言确认 v2」与「新请求不继承旧计划」已完成：

- 改动前 `main@a13be8c` 真机复现：同一会话生成计划 v1、修订 v2，自动档发送
  「按第二版开始做」后创建了任务，但 `acceptedConversationPlan` 为空，计划版本没有交接。
- 任务分支修复后：同一流程创建的任务冻结了 v2，任务头显示「会话计划 v2」，
  执行端只产生 v2 要求的 `beta.txt`，`note.txt` 未创建，任务 `completed`、`acceptance=passed`。
- 新请求：会话已有 v2 时发送「另一件新的事」，任务创建但 `acceptedConversationPlan` 为空，
  `delta.txt` 内容为 `delta-ok`，任务 `completed/passed`。
- 版本引用不成立/继续讨论：自动回归覆盖，均不建任务、不写项目。

## 环境

| 项 | 值 |
| --- | --- |
| 任务树 | `/Users/yalla/data/localLab/thinkfusion-ai-plan-handoff` |
| 复现代码 | `main@a13be8c`（改动前） |
| 修复代码 | 任务分支 `task/plan-handoff`（提交见 STATUS） |
| 数据目录 | `~/Library/Application Support/thinkfusion-ai`（默认，未隔离） |
| 源 | Qoder 1.1.105；`cloud / single-model / cli:qoder` |
| 权限 | `danger-full-access`（计划模式只生成计划；实施任务按现有授权链） |
| 检查 | `typecheck` 通过；`verify` 1219/1219 |

## 真机结果

### 复现（改动前）

证据：[result-repro.json](../../evidence/plan-handoff-20261204/result-repro.json)

- 计划 v1 ready、修订后 v2 ready。
- 自动档「按第二版开始做」：模型分流 `engineering_execution`，创建任务；
  任务 `acceptedConversationPlan` 为空。
- 结论：缺口在**计划版本绑定**，不是路由或任务创建。

### 确认 v2（修复后）

证据：[result-fix.json](../../evidence/plan-handoff-20261204/result-fix.json)、
[result-inspect.json](../../evidence/plan-handoff-20261204/result-inspect.json)

- 会话 `92da56af-700d-453f-9ae5-044d5eb06719`，任务 `7ad72eda-f773-4e20-9543-f7380e77b8fd`。
- 模型判定：`planIntent=confirm`、`planVersion=2`，应用核对后
  `planRef.planId=4f102816-…`、`version=2`。
- 任务 `acceptedConversationPlan.version=2`，目标物为 v2 的 `beta.txt`。
- 任务 `completed`、`acceptance=passed`；`beta.txt` 内容 `beta-ok`，`note.txt` 不存在。
- 主会话显示「会话计划 v2」、交付文件；任务头显示已绑定版本。

### 新请求不继承旧计划

证据：[result-fix.json](../../evidence/plan-handoff-20261204/result-fix.json)、
[result-B-resume.json](../../evidence/plan-handoff-20261204/result-B-resume.json)

- 会话 `f0ab44f6-…` 已有计划 v2；发送「这是一件新的事：创建 delta.txt…不要沿用之前的计划」。
- 模型判定 `planIntent=new`；任务 `3ffb0053-…` 创建，`acceptedConversationPlan` 为空。
- 任务 `completed`、`acceptance=passed`；`delta.txt` 内容 `delta-ok`。
- 注：首次脚本在任务执行中停止应用，任务转 `interrupted`；随后在默认数据目录恢复同一任务，
  完成并复核，未重放已确认的写入。

## 代码改动

- 分类问句增加会话计划上下文（当前/历史版本、状态、目标），模型只回
  `plan_intent` 与 `plan_version`，不回 planId。
- 应用按会话里的真实计划核对版本：
  - 当前 ready 且版本一致 → `planRef`；
  - 版本已被替换 → 澄清，不建任务；
  - 版本不存在 → 澄清，指出当前可执行版本；
  - `new` → 不绑定旧计划；
  - `discuss` → 收口为分析，不建任务；
  - 模型没给 plan_intent 但句子明显指向计划 → 要求确认版本。
- 任务交接只接受应用核对通过的 `planRef`；显式「实施」继续使用当前 ready 计划。
- 会话系统消息记录判定来源、理由、绑定版本和任务 ID；`conversation.routing` 保存
  `planIntent` / `planVersion` / `planRef`。

## 自动回归

`check-routing-model` 覆盖：

- 解析 `plan_intent` / `plan_version`，非法值留 null；
- 问句带计划上下文，不夹带整份步骤；
- 自动档 confirm v2 绑定 v2 快照；
- 新请求不继承旧计划；
- 引用已替换 v1 → 不建任务，提示确认当前版本；
- 引用不存在 v3 → 不建任务；
- 继续讨论 → 不建任务；
- 显式「实施」既有用例继续通过。

## 边界

- 本轮只验证固定 `cli:qoder`，未做 FV-07 第二来源。
- 计划内容由模型生成；本次验收核对的是版本绑定、实际执行和交付，不评价计划文本质量。
- `danger-full-access` 没有文件系统边界；本报告不声称隔离。
- 第二阶段 General / Knowledge 与第三阶段 FV-07 未执行。
