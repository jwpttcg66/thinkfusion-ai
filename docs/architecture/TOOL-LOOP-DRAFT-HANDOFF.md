# 执行链草稿接续说明

2026-12-03：用户要求将未完成草稿也合入 main，随后从 main 新建分支继续。
本草稿是未接入生产入口的基础原型，不是旧执行链替换完成，不标为新执行能力 VERIFIED。

## 已保存的源码

| 路径（desktop-agent-macos 下） | 内容 |
| --- | --- |
| src/shared/tool-session.ts | 原生消息、工具定义、业务参数、结果和回调接口草稿 |
| src/shared/native-tools.ts | 从现有工具 args 导出模型可见 schema 的原型，不暴露当前调用身份/hash |
| src/main/execution/native-provider-session.ts | 原生调用→execute 回调→结果持久化回调→下一模型回合的循环原型 |
| src/main/providers/types.ts | 可选原生 toolTurn 接口 |
| src/main/providers/openai-compatible.ts | OpenAI-compatible 原生 tools / tool_calls 消息适配草稿 |
| src/main/providers/ollama.ts | Ollama 原生工具消息适配与工具能力检查草稿 |
| src/main/execution/provider-sub-agent.ts | Provider 与原生会话循环的连接方法 |
| src/main/agents/types.ts、adapters/browser/page-driver.ts | 可选原生执行接口，未改变现有主入口 |
| src/main/execution/provider-planning-adapter.ts、subagent-planning-adapter.ts | 可选接口透传，不支持时明确拒绝，不回退旧协议 |
| scripts/check-native-execution.mjs | 草稿纯回归：参数边界、结果回传、正文不执行、未登记工具、取消/源错误 |

草稿恢复时修正 OpenAI assistant.tool_calls 缺少 type 字段的类型错误，按原生消息结构规范化。
完整项目检查结果见本次接续验收报告；类型/纯回归通过不代表真实源、权限、Runtime 或恢复接线完成。

## 没有做、不能直接启用的部分

1. Orchestrator 仍未改为新循环，生产提交/转交/恢复不会调用这些新方法。
2. execute 回调还没有正式的统一工具网关；不能自行提供一个绕过 TaskGrant 的执行函数上线。
3. Runtime 单次 IPC 尚未替换旧 task.run/plan.steps 控制面。
4. Qoder/其他 CLI 的原生工具桥接未实现、未真机验证；新增类型不表示 CLI 已支持新实施能力。
5. 新循环没有独立预算/无进展策略，必须接既有预算与状态逻辑，不可直接用 for 循环无限执行。
6. 工具 schema 导出只是原型，严格约束完整性、工具业务查询 id 与系统身份区分仍需逐项校验。
7. 原生 history 的持久化、上下文压缩、审批、暂停取消、崩溃核对与安全恢复尚未接线。
8. 真实报告、Criterion 验收、交付并集、code.run 写入证据和审核策略仍需按任务书迁移。
9. 旧协议生成/解析/修复链尚未删除，当前实现仍未符合新架构终态。

## 接续方法

从包含本草稿的最新 main 新建任务 worktree/分支，按 TL-01～TL-12 继续。
原型可调整、重写或删除，不能为了保留原型违反强制标准。
不从旧 stash 再重复应用代码；stash 仅保留历史备份，不是新的事实来源。
新执行入口只有在授权、预算、事件、验证与恢复闸门满足后才能接通；不得增加旧链 fallback。
所有新源真机测试继续遵循当前用户选源，不因原型方便换源。

[架构书](TOOL-LOOP-FINAL-ARCHITECTURE.md) ·
[实施任务书](../delivery/plans/active/TOOL-LOOP-HARD-REPLACEMENT.md) ·
[强制标准](../spec/MODEL-TOOL-INTERACTION-STANDARD.md)
