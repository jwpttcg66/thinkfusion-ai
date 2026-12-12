# V4 P0 流程收敛调用链审计（2026-11-30）

- 状态：审计完成，整改项待分批实施
- 基线：`main@0cf8ddab1c3c8882edef289007b132d9cbda7a04` + 当前任务分支的 P0-01 未合入改动
- 范围：P0-02 指定的 14 个模块与会话/工程任务生产调用点；不按目录结构推断，只追真实入口、调用、状态与失败路径
- 关联任务书：[V4 流程收敛、工程路由整改与开发计划重排](../plans/active/V4-FLOW-CONVERGENCE-TASK-BOOK.md)
- 历史快照：[V4 P0 流程触发审计](V4-P0-FLOW-TRIGGER-AUDIT.md)（记录 2026-11-28 时点，不改写）

**本文件是观察，不是完成证明。** 整改状态只写 [`../STATUS.md`](../STATUS.md)。

---

## 一、结论

P0-01 的新默认路由边界基本成立：

- 普通工程问答只选一个来源，不创建 `AgentTask`。
- 只读工程分析读取证据但不进入执行生命周期。
- 明确实施进入 `submitWorkspace`，并保留执行档与评审配置。

但下游仍有多处已验证的边界不一致。其中 F1–F7 会直接影响 P0-03「工程主链稳定」，
F8–F13 是调用面、可观测性与用户体验缺口；本轮 P0-01 不替代这些整改，也不能据此宣布 P0 全部完成。

---

## 二、当前生产调用链

```text
ConversationRunner.start / followup
  └─ 工程规则分类（一次）
       ├─ answer → pickDirectAnswerTarget → 单源直答
       │              ├─ 网页：准备视图 → 首轮重置 / 追问恢复 → 提问
       │              └─ CLI/模型：原话（+ 提取正文等数据）→ 提问
       ├─ engineering_analysis → project.scan → 单源读证据直答
       ├─ clarify → awaitUser
       └─ engineering_execution → submitWorkspace
                                   └─ AgentOrchestrator.submit
                                        └─ 计划 → Task 分解 → ECO → DMOCA
                                             → Plan Review / 可选 Debate
                                             → 审批 → 执行
                                             → Verification → Execution Review
                                             → Cycle Decision → 完成 / 修复 / 等待
```

关键事实：

1. `researchEngineering()` 对新建的四类工程路由均不再进入；旧编排函数仍在，只剩历史/异常路由可达。
2. `MemoryScopeFor()` 按是否有真实工程证据决定 `projectId`，普通问答不带项目范围。
3. 单源直答只记录一个 `answerer`，`estimatedCalls=1`，不展示候选名单为调用计划。
4. 显式网页提取在工程直达前完成，模型/CLI 收到正文数据；网页仍保留原链接与用户原话。

---

## 三、已确认缺口

| 编号 | 严重度 | 事实 | 影响 | 处置 |
|---|---|---|---|---|
| F1 | 🔴 | 追问转交把 `permissionPreset` 硬编码为 `workspace-write`；`FollowupConversationInput` 与 IPC 不接收该字段 | 从“仅可查看”追问实施会静默提权；全量权限也会被降级 | P0-03 必修：持久化首问权限或让追问显式携带 |
| F2 | 🔴 | 追问转交只传当前一句，不传前序分析、证据、附件或 conversationId | “按刚才的分析修复”把上下文丢空，任务无回溯链，记忆抽取与 trace 桥接失效 | P0-03 必修：把会话事实作为**数据**随转交，不写角色话术 |
| F3 | 🔴 | `finishPlanExecution` 在验证不全时早退，绕过 `Cycle Decision`；`resumeRepair` 传 `review=null` | 任务停在 `report_pending`，上轮审核意见不进修复轮 | P0-03 必修：收口到唯一决策出口并保留审核输入 |
| F4 | 🔴 | `shell.run` 写文件不计入 `changedFiles`，可得到 `verified=true / fullyVerified=true / changedPaths=[]` | 绕过 diff、规则审核与基于风险的模型审核，形成假证据 | P0-03 必修：从 shell 结果或执行后状态识别写操作 |
| F5 | 🔴 | 写工具集合四处不一致：计划评审/分解含 `fs.mkdir` 缺 `fs.applyPatch`，验证/审核相反 | patch 计划被判 L0，mkdir 计划被判 L2 却零改动验证通过 | P0-02/03 必修：统一工具分类，单一来源 |
| F6 | 🔴 | ECO 新鲜度只看 commit + dirty 文件数；文件内容变但 dirty 数不变会复用旧包 | 旧行号、旧摘要被当成当前证据 | P0-02/03 必修：指纹纳入文件级路径/hash 或明确失效 |
| F7 | 🔴 | ECO/DMOCA 的 `formalRolesBlocked` 只记事件，派发仍用原 participant id，且 `debatePlan` 重选主导 | 被摘除的正式角色仍产出正式决策材料 | P0-03 必修：派发前应用角色门禁 |
| F8 | 🟡 | `submitWorkspace` 总是准备 planner peers；非网页档最多三个，Fast 任务也付这份成本 | 简单改 README 也生成多份额外计划，通常只作兜底不用 | P0-02 收敛候选；保留需说明代价 |
| F9 | 🟡 | shadow hook 在普通问答直达前运行，写诗也会产出 shadow Goal/Plan | 违反 P0-01-C 对普通问答的禁止项 | P0-01 后续补：按 routing 结果决定是否 hook |
| F10 | 🟡 | Context Manager 未排除 CLI，且压缩摘要可回退到未勾选模型 | CLI 收到历史/system，违背逐字边界；未勾选源被调用 | P0-02/03 必修：入口按源类型过滤 |
| F11 | 🟡 | `normalizeDebateMode('off')` 仍回 `on`，会话辩论无视用户关闭 | 与三态设置及 ADR 0012 冲突 | P0-03 必修：区分历史兼容与当前设置 |
| F12 | 🟡 | 同一规则问题在 `rules` / `rules-fallback` / `model` 后端切换时更换 issueId | 用户旧处置丢失，重复开修复轮 | P0-03 必修：身份与后端来源解耦 |
| F13 | 🟡 | 追问期间会话状态仍是 `answered`，UI 显示空闲且“停止等待”不可用 | 用户以为可再提交，随后被 in-memory guard 拒绝 | P0-01 后续补：追问先落中间态 |
| F14 | 🔵 | 计划评审进度 maxRounds 与 `debatePlan` 实际预算可不同 | 可观测性数字不一致 | P1 可跟踪 |
| F15 | 🟡 | 遗留工程会话无 `workspaceRoot` 时，明确实施追问不 `awaitUser`，落入旧研究链 | 配置脏数据下会研究而不拦 | P0-03 边界用例 |

---

## 四、生产触发台账（摘要）

| 调用点 | 触发 | 是否产生新事实 | 是否改变决策 | 跳过条件 | 终止条件 |
|---|---|---|---|---|---|
| 普通问答直达 | 工程规则 `answer` | 否 | 否 | 无可用源、取消 | 回答落库或失败 |
| 工程分析直达 | `engineering_analysis` | 是：文件片段/统计 | 不授权写入 | 读工程失败 | 回答落库或失败 |
| `submitWorkspace` | 明确实施 | 否：仅任务状态 | 创建生命周期 | 无项目、无规划源 | 任务创建或失败 |
| `buildShadowPlan` | 首次实施 / shadow 模式全部会话 | 否 | 首次注入建议 | 异常吞掉 | 立即结束 |
| Goal/Task/Execution | Orchestrator.submit | 否：生命周期元数据 | 控制审批与预算 | 普通/分析直达 | 终态 |
| Task 分解 | 接受计划后 | 否：工作分解 | 覆盖不足可阻审批 | 单一交付目标 | 种树完成/NEEDS_ANALYSIS |
| ECO | 评审需要时 | 是：文件事实与版本 | 角色门禁、评审证据 | 评审跳过、包有效 | 包落库 |
| DMOCA | 计划评审选人 | 否 | 派发与角色 | L0 早退 | 选择事件 |
| Plan Review | 每个解析的计划；内部判是否调模型 | 是：模型判断 | 审批参考 | off/L0/低风险 L1 | 五段或 skip |
| Debate | 真实辩题 + 成员 | 是：论点与裁决 | 最终意见 | off/无辩题/无成员 | 收敛/预算/取消 |
| Execution Review | 报告落库后 | 是：规则+模型判断 | 喂给 Cycle Decision | 低风险可跳模型 | verdict |
| Cycle Decision | `continueAfterReport` | 否 | 唯一权威下一步 | 取消/暂停/F3 早退 | 完成/开轮/等待/失败 |
| Context Manager | Provider 规划、ExecutionPool | 通常否；压缩产生摘要 | 改模型输入 | 默认关闭/Web | prepare/finalize |
| Verification | 执行结束/recheck | 是：派生验证事实 | 完成与审核门禁 | 外层异常 | verified/unverified |

---

## 五、保留而非冗余

- 规则审核层全部检查；模型层不得替代。
- 五段由模型写、辩题由模型提；系统只决定值不值得调用。
- `plan.debated`、`review.ready`、`review.disposition`、`cycle.decision.created` 的可追溯事件。
- 已有 Goal / Task / Execution / Evidence 与检查点恢复机制；不重写。
- 工程证据读取与项目文件工具；不删除工程理解能力。

---

## 六、实施顺序建议

1. 先完成 P0-01 单源路由整改的提交与真机验收。
2. 新任务分支处理 F1–F7：权限、上下文、唯一决策出口、shell 写证据、工具分类、ECO 指纹、角色门禁。
3. 处理 F8–F13：planner peers 收敛、shadow hook、Context Manager 源边界、debate off、issueId、追问状态。
4. 再做 P0-04 定向真机：Fast/Standard/Deep、真实辩论、高风险审核、写任务成功交付、暂停恢复。
5. P1 继续按任务书顺序推进；≥2 小时生产验收在上述稳定后重启。

**禁止把本审计的“已确认缺口”写成已完成整改。**
