# 步骤 11 · 上下文恢复与最终交付

本轮复跑：`test:context-checkpoint` 6、`test:context-recovery` 14、`test:goal-recovery` 5、
`test:artifact-freshness` 10、`test:delivery-artifacts` 7，全部通过。

## 1. 检查点内容与恢复

- 检查点保存目标版本、验收标准、来源、授权、下一动作、作业与证据引用：
  `shared/context.ts:ContextCheckpoint`（`summary`、`evidenceRefs`、`retainedEventIds`、
  `sourceEventIds`、`modelId`、`goalVersion` 关联字段）。
- 连续压缩、来源会话丢失、进程重启后的恢复由 `main/context/recovery/*` 与
  `test:context-recovery`（14 项）覆盖；目标版本变化由 `test:goal-recovery` 覆盖。
- 摘要只做语义压缩：`parseContextSummary()` 现在丢弃未知控制字段（步骤 8）。

## 2. 证据漂移

- `shared/artifact-freshness.ts:assessContractArtifactFreshness()` 用当前盘上哈希与
  报告/标准里的基线逐路径比较，返回 `stale[].criterionIds`：只有依赖该产物的标准失效。
- 既有回归已断言：无关标准不能接住漂移指纹并洗成新基线；产物路径按完整相对路径
  匹配，不允许 basename 串线；报告没有步骤级 sha 时首次收口绑定当时盘上版本。
- 恢复/收口报告可以据 `freshPaths` 记录复用证据，据 `stale` 记录重新验证的项。

## 3. 最终结论

- `AcceptanceConclusion`（`shared/acceptance.ts`）统一给出 verdict、逐条条件、
  未满足项、证据版本、目标版本与报告轮次；`acceptanceSentence()` 生成摘要。
- 交付物来自全部轮次报告并集（`delivery-artifacts` 回归），不只认最后一轮。
- 暂停 / 失败 / 等待 / 完成四种状态的界面与持久化：逻辑投影有回归，
  **真实窗口未在本轮核对**。

## 4. 未验证

- 真机重启 + 来源会话丢失的组合恢复：只跑了协调器/上下文回归，未做本轮真机。
- 界面四种状态的显示：未截图核对。
- 上下文默认开启范围：保持现状（默认关闭），未因本计划改变。
