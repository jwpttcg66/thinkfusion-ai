# V4 P1 终验脚本与夹具任务书

> **HISTORICAL**：本任务书已完成并归档，文中状态/基线只代表其记录时点。
> 当前实现状态一律以 [STATUS.md](../../../implementation/STATUS.md) 为准。


- 状态：HISTORICAL / COMPLETED（原记录 ACTIVE；终验脚本已合入并 smoke 验证）
- 日期：2026-11-30
- 基线：`main@0cf8dda`
- 工作树：`/Users/yalla/.local/share/opencode/worktree/7a89f3/v4-p1-final-acceptance-harness`
- 分支：`v4/p1-final-acceptance-harness`
- 依据：V4 实施计划 §4.9、P1 任务书 M3 完成条件、AGENTS.md §8/§10

## 1. 目标

准备可重复的 P1 终验工具，但不启动两小时长跑：

1. 生成真实小型 Git 工程夹具，包含多个需求、首轮失败、可修复代码、测试与交付文档。
2. 提供分阶段 CDP 脚本：准备、启动、暂停、重启登记、恢复、延长预算、修订目标、采集、收尾。
3. 提供纯判定器与运行清单，明确 ≥2 小时、多轮、失败修复、上下文压缩、暂停重启、用户介入、最终 GoalFit/测试/交付等门槛。
4. 用短时 smoke 真机验证脚本接线与清理，不把 smoke 误记为 P1 终验通过。

## 2. 边界

- 不改产品代码、模型提示词、预算默认值或执行策略。
- 只用默认数据目录；不设置 `THINKFUSION_USER_DATA`，不复制用户数据。
- 状态文件只保存 taskId/conversationId/workspace/动作与判定，不保存模型正文或原始事件。
- 收尾只删除本探针创建的任务/会话/工作区；基线差异不能触发删除用户数据。
- smoke 模式必须输出 `p1Accepted=false`，真实终验未满 2 小时也不得通过。

## 3. 交付物

- `scripts/lib/p1-final-acceptance.mjs`：夹具生成、状态读写、事实归纳、判定器。
- `scripts/verify-v4-p1-final-acceptance.mjs`：分阶段 CDP 入口。
- `scripts/check-p1-final-acceptance.mjs`：夹具与判定器回归。
- 运行清单与 smoke 汇总。

## 4. 实施与验收

1. **纯工具**
   - 验收：夹具含 Git 仓库、故意失败测试、多需求；判定器对缺证据/不足 2 小时/smoke 均拒绝。
2. **CDP 分阶段脚本**
   - 验收：prepare/start/status/pause/resume/extend-budget/revise-goal/finalize/smoke 参数校验；基线采集在任何可抛断言之前；只清理探针 ID。
3. **回归**
   - `test:p1-final-acceptance`、typecheck、`npm run verify` 全绿。
4. **真机 smoke**
   - 默认数据目录启动 Dev，跑一个短时只读探针，验证状态、采集、summary 与自动清理；不运行两小时任务。

## 5. 完成条件

- 工具可在真实运行前独立检查并输出缺口；
- smoke 真机通过且 `p1Accepted=false`；
- 不改变产品行为；
- 中文提交、合入 `main`、不推送、不自动清理工作树。
