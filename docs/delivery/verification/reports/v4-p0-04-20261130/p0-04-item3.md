# P0-04 定向真机（第 3 项）结果（2026-12-01）

## 结论
**PARTIAL，不宣称通过。** 只读/普通问答/追问/结果展示/审核事件/无进展停手/只读档约束/修复轮/规划主导/权限门禁等已验证；**写任务交付链路未通过**：模型反复产出不合规计划，含写步被放行后仍失败，工作区零改动、测试红，产品正确停手。按 AGENTS.md §3，不能说"能完成或明确停止"中的"能完成"；它**明确停止并说明原因**了，但目标未达成。

## 已通过
- 路由五场景 27/27；普通问答 9/9 + 结果展示真机 10/10；追问回链 10/10（F1/F2）。
- **只读档现在正确**：`simple` 只读任务产出纯读计划（`fs.list`/`fs.find`/`fs.tree`/`fs.readFile`...），`含写盘 0`，不再「仅可查看」拒绝；步骤全部 `step.completed`；`npm test 退出码 0`。本轮 run5 证据 `run5/compare.json`。
- 系统化修复（已合入 main，均有单测）：修复轮 `PLAN_SHAPE`+30 步上限+禁协议外字段；只读硬约束扩展到**全部规划轮**（首轮/报告轮/修复轮）；CLI 会话权限结构化带过去（`cliPermissionArgsFor`）；**思考不冒充正文**。
- 工程事件链完整：`plan.ready`→`step.*`→`report.ready`→`review.ready`→`cycle.decision.created`→`goal.fit`；`review.disposition`；`plan.review.*`（L1 通常 L0/跳过，**L3 高风险会模型审核**，run6 `modelCalled>0`）；**无进展检测**（`noProgress` streak→`WAIT_USER` `stop_and_wait`）；预算 `maxRounds=20`；`resumeRepair`/`continueWithUserInstruction` 在验证不完整时能 `已开轮`；`step.approval`/`放行步骤`。

## 未通过：写任务交付（normal，run8）
`normal`（workspace-write，修 `countWords` 连续空格 + `npm test`）：
- `plan.invalid`（模型协议外字段/缺必填，产品修复轮后多数恢复，但每轮都有 1-2 条）。
- `含写盘 1`：模型用 `fs.writeFile` 改**已存在** `src/wordcount.js`，**未读 sha256、未 `overwrite`/`expectedHash`、未用 `fs.edit`**。
- `step.approval 放行步骤 fs.writeFile` → **`step.failed`**：「目标文件已存在且内容不同：`fs.writeFile` 只负责新建。先 `fs.readFile` 取 sha256 再 `overwrite:true`+`expectedHash`，或用 `fs.edit`/`fs.applyPatch`。」
- **交付事实 `改 0 / 增 0 / 删 0`；`npm test` 退出码 1（3 用例 1 失败）；`stalled`**；`重判定 verified=false` 因目标未满足；修复轮也没产出合法编辑步。

## 产品 vs 模型
- **产品侧正确**：schema 与运行时一致（`fs.writeFile` 不覆盖已存在、`overwrite` 需 `expectedHash`、`fs.edit` 需 `expectedHash`；规则 10"先读后写"）；权限门禁；无进展停手；明确报错。
- **模型侧**：模型（run8 为 `user:超算:SCNet-Max`；run5 为 Qoder CLI）不稳定地守协议、不按规则 10 先读、不改成 `fs.edit`。这不是这次可修的产品 bug；上一轮系统化定位也已证明。`agent.exec` 这条 CLI 执行链未被这些任务触发。

## 真实辩论 / 高风险 / 暂停恢复
- **真实辩论收敛**：本轮未单独采到 `debateEvents completed>0`；多数 L0/L1 计划 `plan.debated skipped`（auto）。（代码 + 单测覆盖，但真机辩论收敛未通过。）
- **高风险审核**：`risky`（run6）触发 **L3 + 模型审核（modelCalled>0）**、`step.approval` danger，但任务未交付；`simple` L0 为规则审核。高风险**审核被触发**，但整条任务未通过。
- **暂停/取消/恢复**：产品有专用探针（`verify-p0-4-pause-checkpoint-cdp`、`verify-p0-3-interrupt-cdp`、`verify-p0-5-restart-cdp`）与 `resumeRepair`/`continueWithUserInstruction`/`resume` 路径 + 单测；本轮未在这些探针上重跑，且它们会 spawn 自己实例，与当前 app 单实例锁冲突。**真机通过未采**。

## 环境注
单实例锁被旧 `ThinkFusion .` 占用会让新 `dev:local` 退出；本轮已清理 `SingletonLock` 后恢复 CDP。CDP `Runtime.evaluate` 偶发超时、长跑停滞为环境/产品症状，不据此改代码。
