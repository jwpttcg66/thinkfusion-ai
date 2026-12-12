# 长任务与上下文压缩架构

本文说明上下文管理在现有任务/会话链路中的职责和流程，不重定义任务状态、事件类型或检查点 schema。
规范唯一来源见 [LONG_TASK_CONTEXT_CONTRACTS.md](../spec/LONG_TASK_CONTEXT_CONTRACTS.md)，存储决策见
[ADR 0010](../adr/0010-context-checkpoint-storage.md)，当前实现状态见
[delivery/STATUS.md](../delivery/STATUS.md)。

## 1. 设计边界

- Context Manager 只负责请求前的上下文组装、预算、确定性裁剪、摘要和检查点恢复；它不调度任务、不审批工具、不执行副作用。
- TaskManager / ConversationRunner 持有任务和会话生命周期；AgentStore 持有主 Journal；Execution Runtime 持有真实工具执行结果。
- Memory 是跨会话记忆，Evidence 是本轮可核验材料，Context Summary 是模型输入压缩表示。三者不能互相冒充。
- 原始问题逐字不改。Memory 只进 system；Web 保持原话，CLI 不伪造 system turn。
- Provider 上下文窗口/Usage 未知时保留 `null`，不能构造百分比或费用。
- 摘要生成/校验/提交失败时保留旧上下文；只有试算证明实际缩减后才允许切换指针。
  原输入已超容量时只做一次确定性裁剪，仍超容量就停止发送，不能无限溢出重试。

## 2. 请求准备链路

```text
owner + current question + scoped history
  → entry policy（Master / Collaboration / Engineering / Debate）
  → ContextBuilder + TokenEstimator + BudgetManager
  → deterministic tool-output pruning
  → threshold reached: summarize immutable source range
  → archive source events + write prepared checkpoint
  → Journal pointer + committed event (single authoritative commit)
  → send summary + retained recent history to supported Provider
```

Web 没有可注入的 system/context 时维持网页原话语义。CLI 不伪造 system turn；规划上下文作为数据
随提示传入，用户原话不改。工程 Provider 规划器和模型池入口可使用 Context Manager；进入评审前须等
本轮并行模型收尾，避免未完成输出与评审并行。

## 3. 检查点与恢复

1. 来源事件先归档，完整 `sourceEventIds` 留在检查点；展示事件只允许预览。
2. 检查点文件原子写入；Journal owner 指针是唯一提交权威，文件缓存不是权威。
3. 恢复按 owner、runId、checkpointId 核验文件、摘要 hash 和来源归档。
4. 主 Journal 事件仍是**完成事实**的权威：`step.started/completed/failed`、执行报告和
   检查点指针都从主事件流读取；摘要只用于模型输入，不充当执行事实。
5. Runtime 的 `agent-journal.json` 是**派发意图账本**，补主事件流看不到的两个窗口：
   - 意图已落库、`step.started` 还没发出就被杀；
   - 工具已执行、结果还没回主进程。
   每行带 `step_id / round_id / plan_id / call_id` 与当时的
   `permission_preset / root_dir / grant_version / approval_mode`。
6. 恢复对账只在有明确预期时核对文件内容 hash：
   - journal `COMPLETED` 且有结果 → 直接采纳完成，不重跑；
   - `RUNNING` 且文件内容与派发参数/结果 hash 一致 → 按完成采纳；
   - 文件不存在或仍是写前版本 → 标“未发现写入，可安全重试”；
   - hash 不一致、无可核对路径、读不到 journal → `needs_reconciliation` / `blocked`。
   “路径存在”最多说明路径还在，不能单独声称内容正确。
7. 已完成报告只按路径核对，不再拿当时的 hash 对最终工作区：后续步骤可能合法地改同一
   文件，旧 hash 会把“已完成”误判成“写坏”。删除/移动按目标语义核对（源应消失、目标应存在）。
8. journal 读坏返回 `blocked`，不能当成“什么都没发生”；派发时的权限、工作目录或源
   与当前任务不一致返回 `needs_replan`，不直接续跑。
9. 指针不匹配或文件/归档过期时返回 stale，停止自动恢复；摘要永远不是执行事实，不自动重做已完成写操作。
10. 崩溃不保证收回所有外部副作用：在途 shell 由独立进程组启动，Runtime 被 SIGKILL 后
   可能继续跑完并写盘。恢复必须把这类步骤当“未知”挡住直达续跑，不能宣称副作用已停止；
    重启回收独立进程组仍是已知限制。
11. CLI 原生会话只保存 session id，不复制凭据；没有核对 resume 参数的 CLI 必须明确停止，
   不能把重新发问当作恢复原会话。

存储布局、崩溃窗口和事务顺序见 [CONTEXT_CHECKPOINT_STORAGE.md](../archive/architecture/CONTEXT_CHECKPOINT_STORAGE-2026-11-24.md)。

## 4. 代码职责

| 组件 | 位置 | 职责 |
| --- | --- | --- |
| Builder / Budget / Estimator / Manager | `desktop-agent-macos/src/main/context/` | 输入装配、预算决策、压缩协调 |
| Pruner / Summarizer / Summary Validator | `src/main/context/compaction/` | 大工具结果裁剪、摘要生成和校验 |
| Checkpoint / Archive / Commit | `src/main/context/checkpoint/` | 文件归档、Journal 原子提交和恢复读取 |
| Task recovery / side-effect ledger | `src/main/context/recovery/` | 检查点校验与副作用核对 |
| Entry policy | `src/main/context/entry-policy.ts` | Master/Collaboration/Engineering/Debate 的上下文范围 |
| Provider preparation | `src/main/execution/`、`src/main/orchestrator.ts` | 支持上下文的模型请求适配 |

## 5. 当前运行限制

- Context Manager 默认关闭；运维环境变量优先于 `context-manager.json`，默认值保持关闭。
- 未知 Provider 上下文窗口仍按保守策略处理，但不显示伪造使用率。
- Web 与 CLI 按原话/无 system turn 契约执行，不注入内部历史。
- 功能状态、测试与剩余缺口统一见 [STATUS.md](../delivery/STATUS.md)；详细的早期设计快照归档于
  [`../archive/architecture/`](../archive/architecture)。
