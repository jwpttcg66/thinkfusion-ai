# V4 P0 流程触发审计（真实调用链）

- 状态：已完成（只读审计，不含实施）
- 日期：2026-11-28
- 基线：`main@783c604`（V4 P1 M3-4 合并点）
- 范围：仅 P0 涉及的调用链——计划轮方案评审、执行后审核、ECO 准备、统一决策入口，
  以及锁定这些行为的测试与文档。不审计整个工程（AGENTS.md §7）。
- 依据：[架构决议 0012：流程触发治理](../../adr/0012-flow-trigger-governance.md)
  · [实施任务书](../../archive/delivery/plans/V4-P0-FLOW-SIMPLIFY-TASK-BOOK.md)
- 证据来源：源码逐行核对 + 上一次真机验收事件流
  [`../verification/evidence/v4-p1-m3-4-20261128/`](../verification/evidence/v4-p1-m3-4-20261128/)

本文件是「某一时点的观察」。实施后请更新 [`../STATUS.md`](../STATUS.md)，不要改本文件的结论。

---

## 一、当前调用链（事实）

### 1.1 计划轮：方案评审与辩论

```
Orchestrator.driveRound / 计划收尾
  └─ orchestrator.ts:2626  const debate = await this.reviewPlanWithDebate(taskId, roundId, stored)
       │                    ← 无条件调用，调用方不看任何风险结论
       └─ reviewPlanWithDebate()  orchestrator.ts:2742
            ├─ :2748  decision = shouldDebatePlan(task.planDebate, stored.plan)
            ├─ :2751–2932  ECO 工程上下文准备（含 eco.context.requested :2673 /
            │              eco.context.prepared :2887 / eco.context.invalidated :2789）
            │              ← 在 :2933 的 decision.debate 闸门之前，因此 planDebate='off' 也照付 ECO
            ├─ :2933  if (!decision.debate) → status:'skipped'（唯一的跳过出口）
            └─ :2968  emitProgress('started', …) → 主导模型写五段【结论/一致/分歧/存疑/辩题】
                       └─ index.ts:6480 planDebateBriefFromSummary() 解析辩题
                       └─ index.ts:6499–6510 五段没有辩题 → 不辩论（模型侧已有早退）
```

`shouldDebatePlan()`（[plan-review.ts:285](../../../desktop-agent-macos/src/main/engineering/plan-review.ts#L285)）的实际语义：

| mode | 返回 | 说明 |
| --- | --- | --- |
| `off` | `debate:false` | 唯一关闭路径，且 ECO 仍然要跑 |
| `auto` | `debate:true` | 风险等级 L0–L3 **只写进 reason 文案**，不改变结论 |
| `on` | `debate:true` | 与 auto 只差一句 reason |

结论：**`auto` 与 `on` 在当前代码里没有行为差别**，风险分级不影响是否调用模型。

### 1.2 执行后：规则审核与模型审核

```
approve() → 执行完成
  └─ orchestrator.ts:948  if (this.deps.review) { const verdict = await this.deps.review(report, plan, task) }
       └─ index.ts:6331  reviewExecution(report, plan, { ask: reviewer.ask(stage:'challenge', timeoutMs:90_000) })
            ├─ review.ts:339  base = ruleReview(report, plan)          ← 只查执行事实
            ├─ review.ts:341  gate = shouldModelReviewExecution(report, plan, base.issues)
            │      └─ review.ts:318  恒返回 model:true；第三形参写成 _ruleIssues 且未被读取
            │                        未参考 dmoca.ts:202 defaultPolicyForRisk().modelReview（该字段已存在）
            └─ review.ts:356/406  issueId 前缀 = `rules:${at}` / `model:${at}`（review.ts:406）
                                   └─ structureReviewIssues() review.ts:59
                                        issueId = `${reviewKey}:issue:${index}:${title}`
                                        → 时间戳进入身份，下一轮同一问题必然换 ID
```

审核结论**确实**已经进入统一决策：`orchestrator.ts:3615-3622` 把
`review.needsFix` / `blockingIssues`（`severity==='high' && disposition!=='rejected'`）/
`unresolved` 喂给 `decideAndEmit()`。所以「审核与决策脱钩」这一条不成立，
真正的问题是两个：**无条件调用模型**，以及**意见身份每轮漂移导致无法去重**。

### 1.3 界面入口

`planDebate` 在契约里是三态（[contracts.ts:1498](../../../desktop-agent-macos/src/shared/contracts.ts#L1498)
`'auto' | 'on' | 'off'`），但渲染层只出现两处（`ResearchPanel.tsx:480`、`:482`）：

```tsx
value={config.debateMode === 'auto' ? 'auto' : 'on'}
onChange={… debateMode: event.target.value as 'auto' | 'on'}
```

结论：**`off` 在界面上不可达**，并且这个三元表达式会把已存储的 `off` 显示并回写成 `on`。
用户目前没有任何入口关闭方案评审。

---

## 二、实测成本（同一份真机事件流）

| 观测 | 数值 | 出处 |
| --- | --- | --- |
| 1 步只读、L0 风险计划的方案评审耗时 | 5744 ms | `acceptance/v4-p1-m3-4-20261128/fault.cloud-unreachable.json:631` |
| 主导模型五段摘要超时上限 | 120 s | `src/main/synthesis/lead-stage.ts:39` |
| 执行后模型审核超时上限 | 90 s | `src/main/index.ts:6334-6338` |
| 该计划真实风险等级 | L0（`code.read` 族，≤5 步无写操作） | `assessCollaborationRisk`，plan-review.ts:239-277 |

一个只读计划轮的最坏情况：ECO 准备 + 120 s 五段摘要 +（有辩题时）多模型辩论 +
90 s 执行后审核，全部为强制项，与 L0 风险不匹配。

---

## 三、冗余调用清单

| 编号 | 冗余 | 判定依据 | 处置 |
| --- | --- | --- | --- |
| R1 | 计划轮无条件 `reviewPlanWithDebate`（orchestrator.ts:2626） | L0 只读计划也付 5744 ms | 改为 `shouldReviewPlan()` 风险驱动，跳过的写 `skippedReason` |
| R2 | ECO 在 `decision.debate` 闸门之前（:2751–2932 早于 :2933） | `off` 也要付 ECO | 把 ECO 准备移到评审决策之后；未过期包复用 |
| R3 | 执行后无条件模型审核（review.ts:318 恒 true） | 与 `defaultPolicyForRisk()` 已有的 skip/on_demand/required 冲突 | 风险 + 变更范围 + 验证证据驱动 |
| R4 | 规则发现不影响是否问模型（形参 `_ruleIssues`） | 有硬规则问题时省不掉调用；无规则问题时高置信度可省 | 恢复该形参的实际作用 |
| R5 | `issueId` 带 `Date.now()` 前缀（review.ts:356/406 → :59） | 跨轮同一问题身份漂移 → 反复重开 → 修复循环空转 | 身份去掉时间戳，改为稳定哈希 |

## 四、必须保留（不是冗余）

- `ruleReview()` 全部现有检查：失败步骤、验证理由、旧版 observable-action 兜底、缺失退出码、轮内去重。规则层是事实层，模型层不得替代它（ADR 0012）。
- 63ae383 的内核：五段由主导模型写、辩题由模型提出、是否辩论由模型决定（index.ts:6499-6510 早退保留）。
- `plan.review.progress` / `plan.debated` / `review.disposition` 事件与详情入口（AGENTS.md §8）。
- `orchestrator.ts:3615-3622` 审核结论并入统一决策的接线。
- `App.tsx` 的 `plan_ready` 自动滚动（63ae383 附带改动，不在 P0 范围）。

---

## 五、与任务书前提不符的两处（已按代码实况更正）

| 任务书 | 原表述 | 实况 | 影响 |
| --- | --- | --- | --- |
| A03 | 辩论在 auto 路径下自动触发、无实质分歧也辩 | 五段摘要确实无条件；但**辩论本身已有模型侧早退**（无辩题 → `index.ts:6499-6510` 跳过） | P0-A 只需把「是否要五段」变成按需，不必再造一层「是否辩论」判定 |
| A05 | 执行后审核结论未并入统一决策 | **已并入**（`orchestrator.ts:3615-3622` 供 `decideAndEmit`） | P0-C 降级为回归验证，不做改造；真正要修的是 R3/R5 |

---

## 六、需要随之修订（否则测试与文档会继续锁死旧行为）

| 位置 | 现内容 | 问题 |
| --- | --- | --- |
| `scripts/check-collab-budget.mjs:86` | `assert.equal(gate.model, true)` | 把「恒调用」当成契约锁住 |
| `scripts/check-plan-review.mjs:104`、`scripts/check-plan-debate.mjs:19` | 断言 auto 一定评审 | 同上 |
| `package.json:167` | `test:collab-budget` 不在 `npm run verify` | 关键闸门不在验证链里 |
| `plan-review.ts:285-302`、`review.ts:318-331` 的注释 | 写着「模型决定是否通过」「五段一定由模型决定」 | 描述的是强制调用，与新裁决冲突 |
| `src/shared/dmoca.ts:199` | 注释「debate / modelReview 不得标 skip」 | 直接禁止 P0 想要的分级 |
| `src/shared/contracts.ts:1496` | 注释「按 `auto` 处理（小计划不辩）」 | auto 实际从不跳过，注释是假的 |
| `ResearchPanel.tsx:480-482` | 只有 auto/on，且把 off 回写成 on | `off` 不可达 |

---

## 七、受影响文件清单（实施时逐个确认）

主进程：`src/main/orchestrator.ts`（:2626、:2742-2936、:948、:3615-3622）、
`src/main/engineering/plan-review.ts`、`src/main/engineering/review.ts`、
`src/main/index.ts`（:6321-6341、:6480-6510、:7051）。
共享层：`src/shared/contracts.ts`（:1496-1498、:1650-1664）、`src/shared/dmoca.ts`、
`src/shared/cycle-decision.ts`（只读复用，不改算法）。
渲染层：`src/renderer/src/components/ResearchPanel.tsx`。
测试：`scripts/check-plan-review.mjs`、`scripts/check-plan-debate.mjs`、
`scripts/check-collab-budget.mjs`、`package.json`（并入 verify）。

## 八、回归测试清单（P0 完成门槛）

1. L0 只读小计划：`auto` 不调用模型评审，事件里能看到 `reviewRequired:false` 与 `skippedReason`。
2. L2/L3 计划：`auto` 仍然评审，理由带风险等级与命中的具体条件。
3. `off`：既跳过评审也跳过 ECO；权限检查、计划校验、验收条件、执行结果验证仍照常发生。
4. `on`：尊重用户意图强制评审（不退化为按需）。
5. ECO 在未评审路径下不被准备；未过期包被复用时不重复准备。
6. 模型审核跳过时：`backend:'rules'` 落事件，规则问题仍进统一决策。
7. `issueId` 稳定：同一问题跨两轮身份一致，`disposition` 不被重置为 pending。
8. 审核超时（>90 s）：退回规则层结论，任务不被判死，缺口写进 verdict。
9. 用户取消/暂停优先于评审与审核结论（回归，不改代码）。
10. `npm run verify` 包含 `test:collab-budget` 且全绿。

以上每条都必须同时在真机上取到证据（AGENTS.md §10），验收口径见任务书 P0-A01…P0-A12。
