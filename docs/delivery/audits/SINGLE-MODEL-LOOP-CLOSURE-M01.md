# 单模型任务收口 M01：生产入口盘点

日期 2026-12-12

代码基线 `task/single-model-loop-closure`，从本地 `main@8fad7be` 建立；生产路径相对于
`desktop-agent-macos`。

本文件只记录能从当前代码直接确认的事实。运行期推断在标题里单独标注；没有把
「测试能证明的崩溃窗口」写成「真机已经复现」。

## 1. 从执行结果到下一动作的调用链

| 阶段 | 生产入口 | 写入 / 事实 |
| --- | --- | --- |
| 首次提交 | `orchestrator.ts` `submit()`（606） | 建任务并转 planning，随后调用 `prepareNativeAction()`（719）；不再直接 `createRound()` + `launchNativeRound()` |
| 动作与轮次落盘 | `task-manager.ts` `prepareNativeAction()`（372） | 在同一份 journal 快照里提交任务、轮次、`currentRoundId`、动作记录和排队指令消费；`AgentStore.commitTaskAndRound()`（`store.ts` 259） |
| 派发 | `orchestrator.ts` `launchNativeAction()`（1038） | 只消费已落盘动作；派发前核对终态/暂停、目标版本、主源、进程内 busy；重复状态直接返回 |
| 派发意图 | `task-manager.ts` `beginNativeActionDispatch()`（465） / `orchestrator.ts` `runNativeRound()`（764，787） | 调用执行器前把 `prepared → dispatching` 写入 journal；重复调用拿不到第二次派发权 |
| 结果 → 报告 | `orchestrator.ts` `finishNativeExecution()`（1360） | 聚合本轮真实工具结果、验证、类审批证据，写 `report.ready` 后进入 `continueAfterReport()` |
| 报告 → 审核 | `finishNativeExecution()` 内评审分支 | 规则/模型审核结果进入同一份 review 输入；未要求审核显示 `not_required`，不伪造通过 |
| 目标验收 | `goal-contract-runtime.ts` `assessReportsAgainstGoal()`（417） | 读取全部轮次的报告并集，绑定当前目标版本；显式路径标准按报告实际触碰路径匹配 |
| 完成判定 | `orchestrator.ts` `continueAfterReport()`（4334） → `buildCompletionDecision()`（4613） | 同一份输入产出 acceptance、cycle 决策、目标缺口和允许的下一动作，写 `completionDecision` 与 `task.completion.decided` |
| 下一动作 | `continueAfterReport()` 的排队指令分支（4677）与 `open_next_round` 分支（4914） | 都经 `prepareNativeAction()` + `launchNativeAction()`；重复报告先被 `completionDecision` 挡住 |
| 恢复 | `orchestrator.ts` `resumeNative()`（2869） | `prepared` 复用原动作/原轮次；`dispatching + 报告` 结算原动作并重建收口；`dispatching 无报告` 记 `unknown` 并拒绝重放 |
| 手动继续 | `resumeWithInstruction()`（2510） | 先结算能找到报告的旧动作，其余标为 superseded；用户指令作为新动作、新尝试 |
| 取消 / 换源 | `cancel()`（3400）、`switchSource()`（2133） | 未结算动作标为 superseded；已发生的结果保留在报告里 |

## 2. 确认缺陷与修复归属

| # | 代码事实：位置与触发条件 | 旧动作 | 目标动作 | 修复 |
| --- | --- | --- | --- | --- |
| 1 | 旧 `goalEvidenceSatisfied()` 只用当前轮 `results` 组装临时报告；修复/补证轮只补一项时，前面报告里的有效证据不会参与轮内判定 | 继续执行同一分析工具，或在轮尾把已满足目标判回缺口 | 轮内判定读取全部已落库报告 + 当前轮 | `goalEvidenceSatisfied()` 2379-2424 |
| 2 | 旧续轮路径先清 `pendingInstruction`，再 `createRound()`，再内存排队；三步是不同 journal 提交 | 进程在两步之间退出会丢指令、留下没有动作的轮次，或重启后重复开轮 | 指令消费、动作身份、轮次在同一次本地写入中完成 | `prepareNativeAction()` + `commitTaskAndRound()` |
| 3 | `GOAL_EVIDENCE_SATISFIED` 原先作为普通 `execute()` 错误返回，Provider 工具循环继续请求下一回合 | 正常收口被当成工具失败，诱发模型补救和无关调用 | 结果落库后确定性地退出工具循环并进入报告 | `native-provider-session.ts` 69-81；`native-task-runner.ts` 收口元数据 |
| 4 | 轮内目标判定与轮尾验收各自读报告/目标版本，可能一个用旧契约、一个用新契约 | 同一任务出现「轮内已满足、轮尾仍缺」或相反 | `AcceptanceConclusion` 绑定 `goalVersion/reportRoundId`，`CompletionDecision` 使用同一批事实 | `acceptance.ts`、`completion-decision.ts` |
| 5 | 显式路径标准只按证据类型匹配；同一轮其它检查通过即可满足，未核对报告里真正触碰的路径 | 别的文件通过测试，也被算作目标产物已生成 | 从标准文本提取路径，与 `verification.changedPaths`/工具结果路径逐项比对；不覆盖记 `UNKNOWN` | `goal-contract-runtime.ts` `pathsInRequirement` / `reportTouchedPaths` |
| 6 | 恢复路径只有「未结算」概念，不能区分已准备、已写派发意图和未知副作用 | 重启后可能直接再调执行器，或把已有报告丢掉重跑 | 按持久化状态恢复：prepared 续派、dispatching+报告结算、dispatching 无报告停住 | `resumeNative()` 3110-3200 |
| 7 | 取消、换源、用户新方案只改任务字段，旧动作仍可能留在内存队列 | 已完成目标或已换源的旧动作回流派发 | 在入口处 supersede/结算全部未结算动作 | `retireOpenNativeActions()` / `supersedeOpenNativeActions()` |
| 8 | 证据工具能力只看「有没有任意一个所需工具」；写文件标准在只读档里会被误判为可补证 | 反复派发同一缺口，直到权限拒绝 | 把路径写入/回读与观测工具分组，要求每组至少一个可用；不足时循环决策 `WAIT_USER` | `completion-decision.ts` `requiredToolGroups`、`cycle-decision.ts` `evidenceUnavailableReason` |

## 3. 运行推断与验证边界

- 代码能确认：动作记录和轮次在 `commitTaskAndRound()` 中同一次 `persist()`；派发意图在
  调用 `runNativeTask` 之前写入；恢复按动作状态分支。
- 代码不能确认：真实崩溃是否必然发生在两次 fsync 之间。该窗口由
  `scripts/check-native-action-recovery.mjs` 用「准备后重新加载 store」「派发后重新加载 store」
  「派发后无报告」三种重建状态验证，不声称是生产日志里已复现的崩溃。
- 真机只验证收尾链是否按上述事实工作；故障注入结论以定向测试为准。

