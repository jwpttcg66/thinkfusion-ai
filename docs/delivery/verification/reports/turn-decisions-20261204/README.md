# 逐轮决定记录真机验收

日期：2026-12-04～05。性质：统一工作入口缺口的收口任务。
依据：[STATUS](../../../STATUS.md)、[V4 统一工作入口任务书](../../../plans/active/V4-UNIFIED-WORK-ENTRY-TASK-BOOK.md)。

## 结论

「谁判的、判成什么、绑定了哪版计划、进了哪个任务」现在按轮保存在会话上：

- General 两轮问答：两条决定，`source=rule`，`taskKind=answer`，各自保留用户原话与理由。
- Knowledge 只做计划：一条决定，`source=user_selected`，`taskKind=plan`，
  记录 `planId/planVersion`，没有创建工程任务。
- Engineering 显式实施：一条决定，`source=user_selected`，`taskKind=engineering_execution`，
  记录实际进入的 `taskId`。

结果面板新增「本轮决定（N）」折叠区，重新打开会话后可直接核对；数据来自
`conversation.turnDecisions`，不是界面猜的。

## 环境

| 项 | 值 |
| --- | --- |
| 任务树 | `/Users/yalla/data/localLab/thinkfusion-ai-turn-decisions` |
| 数据目录 | `~/Library/Application Support/thinkfusion-ai`（默认） |
| 实际源 | `opencode-go:deepseek-v4.1-flash`（用户更换后的源） |
| 执行档 | `cloud / single-model` |
| 检查 | `typecheck` 通过；`verify` 1221/1221 |

## 真机结果

证据：[result.json](../../evidence/turn-decisions-20261204/result.json)

| 场景 | 会话 | 观察 |
| --- | --- | --- |
| General 首问+追问 | 新会话 | `turnDecisions` 2 条：`answer/rule`；用户原话、理由逐条可取；结果面板显示「本轮决定（2）」 |
| Knowledge 只做计划 | 新会话 | 1 条 `plan/user_selected`，`planId=2578cc85…`、`version=1`；`taskId` 为空 |
| Engineering 显式实施 | 新会话 | 1 条 `engineering_execution/user_selected`，`taskId=0525bd62…`；随后取消任务，仅验证决定记录 |

## 实现

- `Conversation.turnDecisions?: ConversationTurnDecision[]`，最多 30 条；
  字段为用户原话、空间、taskKind、source、reason、readsProject、planId/planVersion、taskId。
- 首问、追问、计划、直接 handoff 四条入口都写同一份记录；计划 ready 时补版本，
  任务创建后补 taskId，不另起一条。
- `CollaborationResultView` 带出 `turnDecisions`；结果面板新增「本轮决定」折叠区。
- 老会话没有该字段，按空数组读取，不补造历史决定。

## 回归

- `check-runner`：知识首问+计划两条决定、`planId/planVersion`。
- `check-routing-model`：自动确认 v2 的决定带 `taskKind/source/planId/planVersion/taskId`。
- `check-collaboration-result`：投影透传决定，面板渲染来源/计划/任务。
- `verify` 1221/1221。

## 边界

- 逐轮决定是应用事实，不是模型输出；模型不能填写或修改。
- 只验证用户当前源 `opencode-go:deepseek-v4.1-flash`，未扩源；FV-07 仍未做。
- Engineering 场景创建任务后立即取消，只核对决定记录，不宣称该任务交付。
