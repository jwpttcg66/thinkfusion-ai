# 长任务可重入 · 边界收口：CLI 同轮切换能力（2026-12-11）

关联计划：[REENTRANT-LONG-TASK.md](../../../plans/active/REENTRANT-LONG-TASK.md)

## 做了什么

### 1. CLI 应用桥接（MCP）支持同轮阶段建议

- `stage_propose` 工具描述移到共享层；CLI 桥接的工具清单在启用协调器时暴露它，
  源端独立执行不暴露。
- MCP `tools/call` 收到 `stage_propose` 时转给协调器校验，不再进 ToolGateway/Runtime；
  返回 `accepted / rejected` 与原因，模型据此继续。
- 同一套校验：目标变更需用户确认、每轮上限、重复拒绝、暂停/取消拒绝。

### 2. 能力写进事件，不靠界面猜

- 新增 `stage.switch.capability`：
  - 应用执行 / CLI 应用桥接：`sameRound=true`，理由写明有工具边界；
  - CLI 源端独立执行：`sameRound=false`，理由写明「没有可观测的暂停/交接点，
    阶段调整在轮次边界生效」。
- 主对话显示「阶段切换能力 · CLI 源端执行 / CLI 应用桥接 · 可同轮切换 / 只在轮次边界切换」。
- 源端独立执行的内部动作仍不可被应用中断；这不是静默缺失，而是逐条可见的能力事实。

### 3. 恢复边界

- `stage.recovered` 与 `RESUME` 阶段来自事件重建，不区分来源；CLI 源端恢复仍按
  轮次边界继续，不重放已完成调用。
- 源端内部动作无法被应用逐次观测的部分保持未知，不用摘要补造。

## 验证

- `check-native-task-runner` 新增 2 条（共 5 条）：
  - Provider 能力事件 `sameRound=true`；CLI 源端能力事件 `sameRound=false`、理由含
    「轮次边界」；
  - CLI 桥接工具清单只有启用协调器时才含 `stage_propose`。
- 全量 `npm run verify` 649/649；`typecheck` 通过。

真机（默认数据目录；Qoder CLI 1.1.110；任务 `86f11186-c6c2-427a-98f9-b9d262198b7d`）：

- 先在同一来源做一次真实非交互验证（`verifyCliAgent('qoder')`），版本 1.1.110 通过；
- 任务完成；`stage.switch.capability` 记录 `sourceType=cli`、`executionPath=bridge`、
  `sameRound=true`，理由「CLI 经应用桥接执行：工具有应用边界，可同轮提出阶段调整」；
- 阶段按目标理解 → 计划 → 执行 → 验证 → 审核记录，桥接工具清单包含 `stage_propose`
  （本次模型没有主动调用，未伪造建议事件）。
  证据：[result.json](../../evidence/reentrant-cli-boundary-20261211/result.json)。

## 仍未做的边界

- **MCP 审核来源**：事件已支持 `requestedSource='mcp'`，但当前设置里没有可指定的
  「审核 server + 工具」，本批没有伪造一个；要启用需要先明确用哪个 MCP 审核工具。
- **计划阶段独立审核**：原生工具循环没有独立计划产物，继续沿用现有方案评审/辩论入口；
  不为原生流程另造一套计划审核协议。
