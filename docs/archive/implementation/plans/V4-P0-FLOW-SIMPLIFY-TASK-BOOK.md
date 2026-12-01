# ThinkFusion V4 P0 工程流程简化与执行效率治理实施任务书

> **HISTORICAL**：本任务书已完成并归档，文中状态/基线只代表其记录时点。
> 当前实现状态一律以 [STATUS.md](../../../implementation/STATUS.md) 为准。


- 状态：HISTORICAL / COMPLETED（原记录 ACTIVE；本计划已合入 `main`，合并点 `634fcaa`）
- 日期：2026-11-29（2026-11-30 更新）
- 原始代码基线：`main@3653265`；当前复核基线：`main@0cf8dda`
- 实施工作树：`/Users/yalla/.local/share/opencode/worktree/7a89f3/v4-p0-r-closure`，分支 `v4/p0-r-closure`
- 优先级：P0
- 任务性质：现有工程流程整改，**不是**新建一套流程管理系统
- 事实底稿：[V4 P0 流程触发审计](../../../implementation/audits/V4-P0-FLOW-TRIGGER-AUDIT.md)
- 决策依据：[ADR 0012：流程触发治理](../../../adr/0012-flow-trigger-governance.md)
- 后续边界：[V4.0.0 外部能力插件与后续扩展路线图](../../../architecture/V4-EXTERNAL-CAPABILITY-ROADMAP.md)
- 产品目标：帮助用户开发出自己想要制造的系统

本文件只定义要做的事与验收口径。实现状态一律写在 [`../../STATUS.md`](../../../implementation/STATUS.md)。

---

## 第 0 章 前置条款：先修订裁决，再动代码

**本条款先于所有代码任务。** 目的：避免开发人员一边按旧测试维护强制调用，
一边按本任务书取消强制调用。

2026-11-28 用户裁决（已冻结为 [ADR 0012](../../../adr/0012-flow-trigger-governance.md)）：
**不整体推翻 `63ae383`，修订它的触发策略，保留它的设计意图。**

| 决策事项 | 规则 |
| --- | --- |
| 是否启动方案评审 | 系统根据任务风险、复杂度、目标影响等判断，必要时请求模型辅助 |
| 是否启动辩论 | 先有实质性分歧或重大不确定性，再由模型分析是否值得辩论 |
| 辩题是什么 | 由模型提出和论证 |
| 辩论是否继续 | 根据新证据、实质分歧和目标影响决定 |
| 是否启动执行后模型审核 | 系统根据风险、变更范围和验证证据决定 |
| 审核发现什么问题 | 由模型独立分析 |
| 最终是否完成 | 统一 Verification 与 Goal 管理机制判定 |

一句话：**系统决定是否值得花费一次模型调用；模型决定调用之后的专业判断内容。**

因此本任务书相对原始审计稿有三处修正，实施时按修正后的版本执行：

1. **不取消模型的专业判断权。** 不得用规则表代替「辩题是什么」「审核发现了什么」，
   也不得把规则审核包装成专业评审。
2. **审计稿 A03 表述已更正**：辩论并非无条件发生，`index.ts:6499-6510` 已有模型侧早退
   （五段没有辩题就不辩）。P0-A 要做的是让**五段总结本身**按需，而不是再造一层「是否辩论」判定。
3. **审计稿 A05 表述已更正**：审核结论**已经**通过 `orchestrator.ts:3615-3622` 进入统一决策。
   P0-C 因此降级为回归验证；真正要修的是「无条件调用」与「意见身份每轮漂移」两点。

前置条款的落地清单（与代码批次同批提交，但必须先改，避免测试反向锁死旧行为）：

- `scripts/check-collab-budget.mjs:86`（`assert.equal(gate.model, true)`）、
  `scripts/check-plan-review.mjs:104`、`scripts/check-plan-debate.mjs:19`；
- `plan-review.ts:285-302` 与 `review.ts:318-331` 的注释文案；
- `src/shared/dmoca.ts:199` 注释「debate / modelReview 不得标 skip」；
- `src/shared/contracts.ts:1496` 假注释「按 `auto` 处理（小计划不辩）」；
- `package.json:167` 的 `test:collab-budget` 并入 `npm run verify`。

---

## 第 1 章 核心问题与目标

### 1.1 问题

部分能力仍以固定流程方式运行：简单任务也可能触发完整方案评审；auto 仍触发主导模型五段总结；
验证已通过仍强制独立模型审核；评审与辩论边界不清；工程上下文准备被评审流程重复触发；
多个环节对同一工程事实重复判断。实测代价见审计第二节
（L0 只读计划 5744 ms、五段超时 120 s、审核超时 90 s）。

### 1.2 目标

**由任务复杂度、风险、不确定性和证据决定需要多少流程，而不是由固定阶段决定流程。**

简单任务快速完成；普通任务适度分析与计划；复杂任务充分理解、分析和设计；
有真实分歧才辩论；有必要才独立模型审核；长任务仍持续循环；
**任何必要的质量保障都不能因为流程简化而被删除。**

### 1.3 审计发现与优先级（已按代码实况校正）

| 编号 | 发现 | 代码位置 | 优先级 | 批次 |
| --- | --- | --- | --- | --- |
| A01 | auto 仍强制进入五段评审（auto 与 on 无行为差别） | `plan-review.ts:285-302`、`orchestrator.ts:2626` | P0 | P0-A |
| A02 | 验证通过也强制模型审核；规则发现不参与决策（`_ruleIssues` 未用） | `review.ts:318-341` | P0 | P0-B |
| A03 | 评审与辩论共用一个强制入口 | `orchestrator.ts:2742-2936` | P0 | P0-A |
| A04 | ECO 在 `decision.debate` 闸门之前，`off` 也照付 | `orchestrator.ts:2748` vs `:2751-2932` vs `:2933` | P0 | P0-A |
| A05 | 审核结论未并入统一决策 —— **不成立**，已并入；真实缺口是意见身份带时间戳导致跨轮无法去重 | `orchestrator.ts:3615-3622`（已并入）、`review.ts:59/356/406`（`rules:${at}` / `model:${at}`） | P0 | P0-B |
| A06 | STATUS 快照停留在 M3-3（`STATUS.md:3` 仍写「合入 M3-3（合并点 bf03d1f）」） | `docs/implementation/STATUS.md` | P0 | P0-D |
| A07 | 子任务汇总节点状态不一定随叶子完成而收敛 | `task-decomposition.ts`、`subtask-cycle.ts` | P1 | 不在本任务书 |
| A08 | 两小时自然运行、Token 记账、指定关闭通道落点仍有缺口 | M3-4 验收记录 | P1 | 不在本任务书 |

新增（原审计未列出，由本次代码复核发现）：

| 编号 | 发现 | 代码位置 | 批次 |
| --- | --- | --- | --- |
| A09 | `off` 在界面上不可达，且三元表达式会把已存储的 `off` 回写成 `on` | `ResearchPanel.tsx:480-482` | P0-A |
| A10 | 审核超时/降级路径（`backend:'rules'` 兜底）无任何测试覆盖 | `review.ts:333-360`、`index.ts:6331-6341` | P0-B |

---

## 第 2 章 保留与不做

### 2.1 不重写（只重新划分职责）

`shared/cycle-decision.ts`、`Orchestrator.decideAndEmit()`、`shared/task-budget.ts`、
`shared/task-continue.ts`、`shared/task-fault.ts`、`shared/task-decomposition.ts`、
`shared/subtask-cycle.ts`、`main/context/`、`main/engineering/review.ts`、
`main/engineering/plan-review.ts`；63ae383 的「模型决定辩题与专业结论」内核；
`App.tsx` 的 `plan_ready` 自动滚动（不在 P0 范围，保持现状）。

### 2.2 本次明确不做

1. 不新建行为观察平台；2. 不新建第二套流程评价系统；3. 不新建第二套 Cycle Engine；
4. 不重新实现 Goal、Task、Execution；5. 不重写预算系统；6. 不重写长任务 Checkpoint；
7. 不把多模型辩论作为默认产品能力；8. 不删除已有 Evidence、Verification 和规则审核能力；
9. 不进行 Magpie、OpenViking、Cognee 等外部插件开发；10. 不实施 Fast Decision Brain。

第 9、10 条的正式边界与阶段归属写在
[外部能力路线图](../../../architecture/V4-EXTERNAL-CAPABILITY-ROADMAP.md)（P3–P7），
本任务书不为其预留代码结构、不增加当前开发负担。

---

## 第 3 章 总体流程规范

### 3.1 三种执行路径

| 路径 | 适用 | 流程 | 不强制 | 必须保留 |
| --- | --- | --- | --- | --- |
| **Fast** | 目标明确、范围小、风险低、可逆、验证方式明确 | 理解 → 必要分析 → 执行 → 验证 → 结果 | 五段总结、多模型辩论、独立模型审核、重复计划评审 | 权限检查、工具执行结果、必要验证、Evidence |
| **Standard** | 多文件修改、普通 Bug 修复、常规功能开发、有一定依赖与不确定性 | 理解 → 分析 → 计划 → 执行 → 验证 → 按需审核 → 结论 | 辩论（仅真实重要分歧时触发） | 同上 + 规则审核全量 |
| **Deep** | 架构调整、高风险修改、复杂故障、多方案冲突、关键需求不确定、影响面大 | 理解 → 深度分析 → 设计 → 必要评审 → 必要辩论 → 计划 → 执行 → 验证 → 独立审核 → 结论 | — | 同上；**Deep 不能成为默认路径** |

路径选择是**规则先判、模型只在必要处补判断**，与路线图第四章的第二大脑（经验驱动的快慢路径）
不是同一套机制，本任务书不得以第二大脑为名实施。

### 3.2 复杂度与风险不得混为一谈

很大的只读检索任务复杂度高但风险低；改一行生产库配置复杂度低但风险高。
因此**不得仅凭步骤数量**决定是否辩论或审核。至少使用：修改范围、影响范围、是否写入、
是否涉及删除或不可逆操作、是否涉及安全/数据/权限、需求明确程度、是否存在多个合理方案、
是否存在无法通过规则验证的不确定性。

复用现有实现，不新写一套打分：`assessCollaborationRisk()`（plan-review.ts:239-277）、
`checkPlanCapabilities()`（plan-review.ts:52-97）、`defaultPolicyForRisk()`（dmoca.ts:202-243）、
diff 规模（`withDiffStats`，diff-stats.ts:157）、目标标准承接（`GoalFitAssessment`，goal-contract.ts:129）。

---

## 第 4 章 P0-01 真实调用链审计与流程收敛（阶段 A，已完成）

审计范围、当前/目标调用链、冗余清单、保留清单、受影响文件、回归测试清单
均已落在 [V4-P0-FLOW-TRIGGER-AUDIT.md](../../../implementation/audits/V4-P0-FLOW-TRIGGER-AUDIT.md)。
删除与收敛规则沿用原任务书：同一事实不得被多模块重复计算；同一决策不得由多个 Orchestrator
各自决定；不产生新证据、不改变决策、不影响执行的重复调用应删除；
已有规则能明确判定的事项不必再调模型；**不能证明价值的环节不因历史存在而默认保留**。

Fast / Standard / Deep 三条链路的逐环节表（触发条件、输入、执行者、输出、持久化、后继动作、
终止条件、实际价值）在 P0-D 真机验收时按事件流补全到验收目录，不在本文件预填未验证内容。

---

## 第 5 章 P0-02 方案评审按需触发（批次 P0-A）

重点文件：`src/main/engineering/plan-review.ts`、`src/main/orchestrator.ts`、
`src/main/index.ts`、`src/renderer/src/components/ResearchPanel.tsx`、`src/shared/contracts.ts`。

### 5.1 拆分入口

把 `shouldDebatePlan()`（当前控制整条流水线：理解计划 → 五段总结 → 解析分歧与辩题 → 是否辩论）
拆成两个明确决策，不再共用一个强制入口：

- `shouldReviewPlan()`：是否有必要进行额外方案审查；
- `shouldDebatePlan()`：是否存在真实分歧，值得多模型辩论。

引入独立策略结构 `PlanReviewDecision`：`reviewRequired`、`debateRequired`、`riskLevel`、
`complexityLevel`、`reasons`、`evidenceRefs`、`skippedReason`。
**这是评审策略结果，不是第二套 Cycle Decision**，不得自行决定任务状态或是否开下一轮。

### 5.2 触发策略

`auto`（默认，也是当前唯一实际生效路径）——由规则和结构化工程事实决定：

- L0：不调用五段总结；
- L1：默认不调用完整评审，发现风险或不确定性才升级；
- L2：根据影响范围和实际风险决定是否评审；
- L3：默认进入针对性评审；
- 高风险：无论步骤多少都必须执行对应风险检查。

等级只能作为输入，不能替代风险分析。

`on`：用户明确开启则进入方案评审，但**「评审」不自动等于「辩论」**；保留用户的明确意图，
不退化成按需判断（ADR 0012）。

`off`：用户明确关闭**可选**评审与辩论。不能关闭：权限检查、必要的安全检查、
基本计划校验、关键验收条件检查、执行结果验证。同时修复 A09，让 `off` 在界面上真的能选。

### 5.3 辩论触发条件

必须至少存在以下一种：两个或更多合理方案之间存在实质冲突；关键技术选择存在不确定性；
不同模型提出不同的可验证主张；高风险决策需要独立挑战；方案可能明显偏离用户目标。
**不得因为有多个模型就自动产生辩论。** 辩题仍由主导模型在五段里提出（保留 63ae383 内核）。

### 5.4 ECO 上下文准备调整

ECO 的工程理解能力保留，**改的是触发时机与读取范围**，不删除。要求：

- ECO 准备移到评审决策之后（当前在 `orchestrator.ts:2751-2932`，早于 `:2933` 的闸门）；
- 先识别是否真的需要工程事实；只读取与本次决策有关的资源；
- 已有且未过期的上下文包直接复用；无评审需求时不为评审额外读文件；
- 上下文不足时按实际需要补充；任何读取如实记录来源与版本（`eco.context.*` 事件保持现状）。

### 5.5 测试要求（10 条）

1 简单只读任务不触发五段总结；2 简单文件修改不触发辩论；3 普通多文件任务只触发必要评审；
4 高风险任务进入必要评审；5 真实分歧触发辩论；6 无分歧时不辩论；7 用户 On 生效；
8 用户 Off 生效；9 不因关闭评审而跳过必要安全检查；10 评审上下文复用，不重复读取同一批文件。

### 5.6 P0-A 实施结果（2026-11-28，状态 IMPLEMENTED + TESTED）

落地位置：`shouldReviewPlan()` / `assessPlanComplexity()` / `PlanReviewDecision` 在
`plan-review.ts`；调用点在 `orchestrator.reviewPlanWithDebate()` 开头（ECO 之前）；
`debateRequired` 透传给 `index.ts` 的 `debatePlan` 能力实现。

**与本章的一处有意偏差**：没有保留 `shouldDebatePlan()` 作为第二个入口，而是由
`shouldReviewPlan()` 一次算出 `reviewRequired` 与 `debateRequired` 两个互相独立的布尔。
理由：风险、复杂度、门禁、DMOCA 策略这四样输入对两个问题是共用的，拆成两个函数会把同一套
事实算两遍，界面上还会出现两份可能对不上的理由。拆分语义没有丢——L1 升级出来的评审
`reviewRequired: true` 而 `debateRequired: false`，即「看一眼，不派辩手」。
**辩题内容仍 100% 归模型**：`topicsFromLeadSummary()` 只从主导五段的【辩题】段解析，
没有该段时 `planDebateTopics()` 返回空数组（不得用步数模板造议题）。

十项测试对应关系（`npm run test:plan-review` / `test:review-trigger`，均已并入 `verify`）：

| # | 用例 | 落点 |
| --- | --- | --- |
| 1 | auto + L0 不评审、不读 ECO | `check-review-trigger.mjs`「auto + L0：整段跳过」 |
| 2 | auto + L1 有验收条件不评审 | 同上「auto + L1 有验收条件」 |
| 3 | auto + L2 多文件写入只进必要评审 | 「auto + L2：评审真的跑起来」 |
| 4 | auto + L3 高风险必评审 | `check-plan-review.mjs`「L2 与高风险 L3」 |
| 5 | 真实分歧才辩论（辩题由模型给） | 「议题只从主导五段【辩题】解析」+ `check-review-trigger.mjs`「on + L0」 |
| 6 | 无分歧不辩论 | 「五段写「无」辩题：不编造辩论」「辩题段写「无」…也不辩论」 |
| 7 | 用户 On 生效 | 「on 是用户意图」+「评审开关的两端接线」 |
| 8 | 用户 Off 生效 | 「off + L3：高风险也按用户设置关闭」 |
| 9 | 关闭评审不关安全检查 | `off` 的 `skippedReason` 点名权限检查/执行结果验证；门禁与 mode 无关 |
| 10 | 评审上下文复用 | 「ECO 复用：上一轮的包没过期就沿用」+「包过期时明确作废后重建」 |

A09 一并修复：设置界面此前只有 auto/on 两项且会把已存的 `off` 显示成 `on`，工程任务提交链路
也从未读 `config.debateMode`——`off` 在真机上根本不可达。现三档齐全并接通 `task:submit`。


---

## 第 6 章 P0-03 执行后审核按需触发（批次 P0-B）

重点文件：`src/main/engineering/review.ts`、`src/main/orchestrator.ts`、`src/main/index.ts`、
`src/shared/contracts.ts`、`src/shared/dmoca.ts`。

### 6.1 两级审核

**第一层 规则审核（必须保留，且只能加强）**：执行失败、命令退出码、验证结果、Evidence 完整性、
计划与实际执行的一致性、权限和安全约束、文件变更、必要测试是否执行。
规则审核**不负责**评价无法用结构化事实判断的代码质量。

对照现状：`ruleReview()`（review.ts:115-161）已覆盖失败步骤、验证理由、旧版 observable-action
兜底、缺失退出码、轮内去重；**缺三项需要补上**：计划与实际执行的一致性、权限与安全约束、
文件变更规模（接 `withDiffStats`，diff-stats.ts:157-176）。

**第二层 模型审核（按风险与不确定性触发）**：
触发——高风险修改、架构变更、关键逻辑变更、安全敏感代码、规则无法判断的重要问题、
真实存在的设计或实现不确定性、验证结果与交付目标不一致。
默认跳过——简单低风险任务、规则检查通过、验证证据充分、没有可执行问题、没有新的重要不确定性。

实现上必须：让 `shouldModelReviewExecution()` 的第三形参（当前 `_ruleIssues`，被忽略）真正参与判断；
并参考 `defaultPolicyForRisk()` 已有的 `modelReview: 'skip' | 'on_demand' | 'required'`（dmoca.ts:115、
:202-243，当前完全未被 review 读取）。

### 6.2 模型审核不能只看验证是否通过

验证通过不代表代码正确。决策至少需要：任务复杂度、风险级别、代码变更范围、规则审核结果、
Verification 结果、Evidence、关键业务逻辑影响。**既不能 `verified === true` 就永远跳过，
也不能无论什么任务都强制调用。**

### 6.3 审核结果规则

模型审核必须输出：发现的问题、严重程度、证据位置、是否阻塞交付、是否需要修复、是否需要重新验证。
低风险建议不得自动成为阻塞问题；模型提出的问题必须能定位到具体代码、证据或验收标准；
**没有明确依据的问题不得触发无限修复循环**——本条的机制级修复是 A05 的真实根因：
`issueId` 现在带 `Date.now()` 前缀（review.ts:356 `rules:${at}`、`:406` `model:${at}` →
`:59` 拼装），同一问题跨轮必然换 ID。需要把身份改为稳定形式（去掉时间戳，保留
taskId/roundId 之外的语义键），使跨轮去重与「已解决问题不得重新打开」真的可判定。

处置状态对齐 `ReviewIssueDetail.disposition`（contracts.ts:1650-1664，现为
accepted/rejected/deferred/pending）。原任务书要求的 fixed/verified/duplicate 三态：
**在 P0-B 里先决定是扩枚举还是映射**，扩枚举要同时改 UI 投影与旧任务读取兼容，不得擅自二选一。

### 6.4 测试要求（7 条 + A10）

低风险且验证通过：规则审核即可，不调用模型；低风险但验证失败：保留必要修复；
高风险且验证通过：仍可触发独立模型审核；高风险且验证失败：进入必要修复；
模型审核超时：按规则结果降级，明确标记审核未完成；模型审核提出无依据建议：不能自动进入阻塞修复；
有新的重要风险证据：允许升级审核。**另加**：审核超时/降级路径此前零覆盖（A10），必须补测；
`issueId` 跨两轮稳定且 disposition 不被重置。

### 6.5 P0-B 实施结果（2026-11-28，状态 IMPLEMENTED + TESTED）

落点（行号会漂，按名字找）：

| 改动 | 位置 | 说明 |
| --- | --- | --- |
| 审核触发判据 | `review.ts: shouldModelReviewExecution()` | 读 `defaultPolicyForRisk(risk).modelReview`：L3 `required` 必审；L0–L2 `on_demand` 按升级信号审。`_ruleIssues` 改回 `ruleIssues` 并真的参与判断 |
| 升级信号 | 同上 | 验证未过、规则有事实问题、计划内不可逆命令、写到工作区外、变更范围 ≥6 文件或 ≥400 行、diff 取不到、风险 L2、计划缺判据 |
| 判定依据 | 同上（`factors`） | `risk/policy/verification/ruleIssues/changedFiles/changedLines/gate.missing` 逐条结构化，跳过与调用都留痕 |
| 规则层补三项 | `review.ts: collectExecutionFacts()` + `ruleReview()` | 计划要求写却零落盘、计划外文件写入、计划外不可逆命令、越界写入；变更幅度写进 `summary` |
| 计划内动作不误报 | `collectExecutionFacts()` | 计划里本来就写了的 `rm -rf` 只作升级审核的证据，不进待修列表——否则每轮凭空造一条待修项，修复轮关不掉 |
| 意见身份 | `review.ts: structureReviewIssues()` + `issueSlug()` | `issueId = 来源:issue:原文摘要`，去掉时间戳与序号 |
| 处置回流 | `review.ts: applyReviewDispositions()` → `orchestrator.ts: finishPlanExecution()` | 在发 `review.ready` 之前叠回用户点过的拒绝/暂缓，`decideCycleAction` 读到的已是回流后的列表 |
| 审核归属可见 | `contracts.ts: review.ready`、`collaboration-result.ts: ReviewView`、`CollaborationResultPanel.tsx` | 事件带 `modelReview{model,reason,factors}` 与 `reviewSkippedReason`；面板每次评审显示「模型审核：已调用/未调用 + 依据」，鼠标悬停看逐条 factors |
| 工作区入参 | `index.ts` 的 `review` 依赖 | 传 `task.workspaceRoot`，拿不到时越界项不判（不猜） |

§6.4 的 7 条 + A10 + A05 与用例对应关系（`scripts/check-exec-review.mjs`，21 条全绿）：

| 要求 | 用例 |
| --- | --- |
| 低风险且验证通过不调模型 | 「低风险且验证通过：规则审核即可，不调用模型（P0-A06）」 |
| 判定依据可回查 | 「跳过模型审核的依据要能逐条回查」 |
| 规则结论参与判断 | 「规则层发现事实问题时升级审核」 |
| 高风险仍独立审核 | 「高风险但验证通过：仍可触发独立模型审核（P0-A07）」 |
| 审核发现问题形成可执行修复 | 同上（断言 `issueDetails[0].issueId` 与描述） |
| 变更范围/验证不一致升级 | 「变更范围大…」「拿不到 diff 统计时不算通过…」 |
| 新的重要风险证据升级审核 | 「有新的重要风险证据（写在工作区外）」 |
| 规则层三项补测 | 「计划要求写文件却一个都没落盘」「计划里写了的不可逆命令不算执行偏差」「计划外的不可逆命令是执行偏差」「外部 CLI 改的文件不能被当成计划外写入误报」「变更幅度写进规则结论」 |
| 超时降级（A10） | 「模型审核超时：按规则结果降级并明写审核未完成」 |
| 调用抛错、返回空 | 「模型审核抛错…」「模型审核返回空内容…」 |
| 无依据建议不自动阻塞 | 「模型提出的无依据建议不得自动成为阻塞问题（§6.4）」 |
| `issueId` 跨轮稳定 + disposition 不被重置（A05） | 「issueId 不带时间戳…」「审核结论里的身份也要稳定…」「用户点过的拒绝/暂缓要能叠回本轮问题列表」「pending 之外的处置不再是 pending」「源码结构锁：处置回流必须在喂给统一决策之前发生」 |

`scripts/check-collab-budget.mjs` 原来断言「验证通过也一定问模型」（`gate.model === true`），
已按 ADR 0012 重写为「L0 只读不调模型、L3 必审」，并在 `package.json` 里新增
`test:exec-review` 并入 `npm run verify`。真机侧 `scripts/collab-budget-live.mjs` 增加
`review-skip-has-provenance`：只有 `backend=rules` 不算通过，必须读得到「按风险跳过」的依据
（没有可用模型时同样是 `rules`，两者是不同事实）。

顺带修掉的两处：老报告没有 numstat 结果时规则结论不再写「+0/-0」（改成「行数未记录」，
与 `diff-stats.ts` 的口径一致）；`reviewExecution` 超时降级分支此前零覆盖，现已覆盖
超时/抛错/空返回三条。

### 6.6 未纳入本次范围

- **`off` 档不下推到执行后审核**：`debateMode='off'` 语义是关可选评审与辩论，ADR 0012 明写
  它不得关闭「执行结果验证」；审核触发仍按风险判。真要做用户侧的审核开关需要新的配置字段
  与 UI 文案，属 P1。
- **`ReviewDisposition` 三态扩展（fixed/verified/duplicate）**：§6.3 要求在 P0-B 里先决定
  「扩枚举还是映射」。本次选择**映射**：`fixed` 由「问题在下一轮报告里不再出现 + 该 issueId
  有 accepted 处置」推导，`duplicate` 由稳定 `issueId` 的跨轮去重天然成立，`verified` 复用
  `verificationRefs`。扩枚举要同时改 UI 投影与旧任务读取兼容，收益不及风险。
- 规则层不判代码质量（§6.1 边界）：变更幅度只作触发依据与结论陈述，不直接生成待修项。

---

## 第 7 章 P0-04 统一决策与执行动作（批次 P0-C，回归不改造）

重点文件：`src/shared/cycle-decision.ts`、`src/main/orchestrator.ts`、`src/main/task-manager.ts`。

当前生产链已经通过 `decideAndEmit()` 调用 `decideCycleAction()`（orchestrator.ts:3367），
M3-1 至 M3-4 已完成这部分。**不重做。** 只检查：计划评审是否绕开决策策略强制执行；
审核结果是否通过统一输入进入决策；自动续轮是否服从统一决策；预算是否服从统一门禁；
通道故障是否正确落点；用户取消与暂停是否拥有最终优先权。

保留统一 `CycleNextAction`：`finish_completed`、`open_next_round`、`stop_and_wait`、
`pause_budget`、`fail_delivery`、`abort`。所有动作经统一分发，**不得在各调用方重新判断一次
是否完成或是否继续**。

用户意图优先：取消后不得被自动续轮覆盖；暂停后不得被故障处理覆盖；明确修改目标后不得继续执行
旧目标计划；关闭自动续轮后不得偷偷开启下一轮；预算耗尽不得继续执行。

验收：同一份 Cycle Decision 结果必须同时决定事件记录、任务状态、下一轮是否创建、
用户是否需要介入、最终交付结论；并记录审核来源归属（`backend: 'model' | 'rules'`）可追溯。

### 7.1 P0-C 实施结果（2026-11-28，状态 IMPLEMENTED + TESTED）

单一出口本身（M3-1～M3-4）未重做，本轮只补**回归缺口**。审计时发现两处「回流只做了一半」：

1. **`needsFix` 绕过了处置回流**。`applyReviewDispositions` 把用户点过的拒绝/暂缓叠回了
   `issueDetails`，但喂给 `decideCycleAction` 的三个数各算各的：`blockingIssues`/`unresolved`
   过滤了处置，`needsFix` 仍是评审原文的布尔值。结果用户把每条问题都判成误报之后，
   `input.review.needsFix ||` 这一条照样把任务拖进下一轮——A05 只关了一半。
2. **修复轮把用户表态改写掉**。`emitAcceptedDispositions()` 无条件把整份问题列表写成
   `accepted`（理由「已并入下一轮修复计划」）。只要本轮因别的原因开了修复轮，
   上一轮被拒绝/暂缓的条目也会被盖成已采纳，`applyReviewDispositions` 又是后写覆盖，
   于是「用户意图优先」在最后一环失效。

落点（行号会漂，按名字找）：

| 改动 | 位置 | 说明 |
| --- | --- | --- |
| 唯一评审口径 | `review.ts: reviewDecisionInput()` | 由处置后的 `issueDetails` 一次算出 `needsFix`/`blockingIssues`/`unresolved`/`riskOpen`；`pending`+`accepted` 才算 actionable，`rejected`+`deferred` 不再触发修复轮；无 `issueDetails` 的旧评审按原文布尔透传 |
| 决策入参 | `orchestrator.ts: continueAfterReport()` | `review: reviewDecision`，删掉原先两处内联 filter；`actionableReview` 改读 `riskOpen`——暂缓不再自动开轮，但收尾结论仍写「带风险」 |
| needsFix 取值 | 同上 `finishPlanExecution()` | 本地 `review.needsFix` 用处置后的值；`review.ready` 事件仍记 `verdict.needsFix`（评审自己的声明），处置是后续 `review.disposition` 事件，两者不互相覆盖 |
| 自动采纳收窄 | `orchestrator.ts: emitAcceptedDispositions()` | 只并 `pending` 项；无 `issueDetails` 的旧评审按已有 disposition 事件的 issueId 排除；跳过时补一条 info 日志说明并了几条、按什么口径没并 |
| 取消优先 | `orchestrator.ts: finishPlanExecution()` | 现状已满足（`report.status === 'cancelled'` 的 return 早于 `continueAfterReport`），本轮以源码锁守住，不再靠人记 |
| 来源回查 | `collaboration-result.ts` | `backend: event.backend ?? 'unknown'`——字段是后加的，老事件读出来要如实标 unknown，不能显示空白，也不能猜成 `model` |

要求 → 用例（`scripts/check-unified-decision.mjs`，11 条，已并入 `verify` 与 `test:all`）：

| §7 要求 | 用例 |
| --- | --- |
| 审核结果通过统一输入进入决策 | 「评审结论并入唯一出口：未处置的高危问题仍然开修复轮」 |
| 已解决问题不得无依据重新打开（A05） | 「用户判为误报（rejected）的问题不得再单独开一轮」 |
| 用户意图优先（暂缓） | 「暂缓（deferred）不再自动开轮，但收尾结论仍是『带风险』」 |
| 处置不等于放行 | 「采纳（accepted）的问题仍要修」 |
| 不冒充处置过 | 「旧评审没有 issueDetails：按原文布尔判定」 |
| 审核来源归属可追溯 | 「跳过模型审核的依据从事件投影到结果视图」「历史事件没有 backend/modelReview：投影写 unknown」 |
| 不得在各调用方重新判断一次 | 四条源码锁：口径只有一处 / 事件留原文 / 取消先于决策 / 自动采纳只并 pending |

`scripts/check-exec-review.mjs` 的「pending 之外的处置不再是 pending」用例原先在测试里另抄
一份 filter（与生产口径各写各的），现改为直接断言 `reviewDecisionInput()` 的返回值。

未纳入本次范围：`deferred` 目前既不触发修复轮也不进 `unresolved`，但它仍出现在面板与
`riskOpen` 里——若后续要区分「延后到下个版本」与「延后到下一轮」，应扩 disposition 枚举
而不是复用 deferred，见 §6.6 的映射结论。

---

## 第 8 章 P0-05 / P0-06 意见约束与文档闭合

### 8.1 评审与审核贡献约束（P0-05，随 P0-B 一起落）

每条重要意见至少具备：issueId、来源、关联目标或任务、证据、严重程度、处理建议、处理状态。
处理规则：同一问题不得重复建立多个待处理事项；已解决问题不得无依据重新打开；
低风险建议不自动阻塞；没有证据的主观意见不得直接触发修复；
只有与当前 Goal 或 Requirement 有关的问题才能影响完成判断；
每次审核必须说明新增了什么事实或改变了什么结论。

**本阶段不建设新的 Issue Registry 平台**，优先复用 `ReviewIssueDetail`、`review.disposition`、
Evidence 和 Task 结构。

### 8.2 实现状态与证据文档修正（P0-06，随 P0-D 一起做）

`STATUS.md:3` 仍写「合入 M3-3（合并点 bf03d1f）」，而 main 已合入 M3-4（`783c604`）。
必须同步 10 项：Main HEAD、当前分支、M3-4 状态、无人值守续轮、用户继续下一轮、
通道故障恢复、任务预算、未完成的长任务生产验收、Token 记账缺口、指定关闭通道的真实落点缺口。

文档更新要求：更新 `STATUS.md`、`V4-P1-TASK-BOOK.md` 的状态与剩余缺口、`plans/README.md`、
`audits/README.md`、`adr/README.md`；新增本次 P0 审计记录与实施任务书（本文件）；
新增外部能力路线图（已建）；不覆盖历史验收报告；**每个结论绑定对应提交与证据**。
顺手修正一处失效链接：`plans/README.md:12` 的 `../../audits/…` 应为 `../audits/…`；
`ROADMAP.md:23` 把 GCE 写成 `DESIGN/NOT STARTED` 已与实况不符，按 STATUS 口径改正。

---

## 第 9 章 实施阶段与批次映射

| 阶段（原任务书） | 批次 | 本任务书章节 | 出口 |
| --- | --- | --- | --- |
| A 代码事实复核 | 前置 | 第 0/4 章 | 审计文件已入库，所有入口与调用者已核对（不依据历史文档） |
| B 方案评审简化 | P0-A | 第 5 章 | 5.5 十条测试 + verify 全绿 |
| C 执行后审核简化 | P0-B | 第 6 章 + 8.1 | 6.4 测试 + verify 全绿 |
| D 统一决策回归 | P0-C | 第 7 章 | 回归断言全绿，无改造 |
| E 真实任务验收 | P0-D | 第 9.2 + 第 10 章 | 三条路径真机通过 + 文档闭合 |

每批完成后先跑相关自动化测试，再进入下一批；**不要一次性大改**，避免同时改多个模块引入新问题。

### 9.2 P0-D 真机对比要求

必须完成简单、普通、复杂、高风险四类任务的对比测试，比较整改前后的：模型调用次数、
五段总结次数、辩论次数、模型审核次数、工程执行时间、实际代码变更、测试结果、验收质量、
无效循环次数。**不能仅凭调用次数减少就宣布成功。**

只用默认数据目录 `~/Library/Application Support/thinkfusion-ai`（AGENTS.md §10.2），
证据落在 `docs/implementation/acceptance/v4-p0-flow-<日期>/`。

---

## 第 10 章 验收标准

### 10.1 功能验收

| 编号 | 验收项目 | 完成标准 | 归属批次 |
| --- | --- | --- | --- |
| P0-A01 | 简单任务 | 不进入无必要的完整评审 | P0-A |
| P0-A02 | 普通任务 | 适度分析和必要验证 | P0-A/B |
| P0-A03 | 复杂任务 | 保留深度分析和必要设计 | P0-A |
| P0-A04 | 真实分歧 | 能触发辩论 | P0-A |
| P0-A05 | 无真实分歧 | 不触发辩论 | P0-A |
| P0-A06 | 低风险验证通过 | 不强制模型审核 | P0-B |
| P0-A07 | 高风险任务 | 必要独立审核仍然存在 | P0-B |
| P0-A08 | 审核发现问题 | 能形成可执行修复 | P0-B |
| P0-A09 | 验证失败 | 不能直接判定目标完成 | P0-C |
| P0-A10 | 自动续轮 | 服从统一 Cycle Decision | P0-C |
| P0-A11 | 用户暂停/取消 | 不被自动执行覆盖 | P0-C |
| P0-A12 | 预算耗尽 | 正确暂停并允许追加后恢复 | P0-C |

### 10.2 质量验收（十项真实任务集）

1 只读代码理解；2 单文件小修改；3 多文件功能开发；4 普通 Bug 修复；5 架构方案比较；
6 高风险修改；7 真实设计分歧；8 模型通道故障；9 中途修改目标；10 长任务暂停恢复。

每个任务必须留存：原始请求、路径选择、事件流、模型调用记录、执行记录、代码 Diff、
验证结果、最终结论。

### 10.3 P0 完成门槛（须同时满足）

相关自动化测试通过；原有长任务能力无回归；真机 Fast / Standard / Deep 三条路径正常；
必要辩论仍然有效；必要独立审核仍然有效；简单任务不再承担强制评审和审核；
用户可以中途干预；统一 Cycle Decision 结果与实际执行完全一致；
STATUS 与任务书更新；真实验收证据入库。

---

## 第 11 章 必须防止的三个错误

1. **不要把所有模型审核都删掉。** 有些复杂代码问题无法仅靠编译和测试发现，
   高风险任务仍需独立审查。
2. **不要用 L0/L1/L2/L3 直接决定所有行为。** 风险与复杂度必须分开判断。
3. **不要把简化流程变成新的复杂策略引擎。** 规则应尽量简单、确定、可测试，优先复用现有模块。

## 第 12 章 后续阶段准入

P0 完成后不应立即扩展插件或第二大脑。优先继续：Goal-First 核心对象与生命周期、
Task DAG 与动态调度、Execution 独立生命周期、Evidence 与 Goal Completion 闭环、
长任务两小时生产验收（A08）、Native Java 工程理解。
已有基础功能只补缺口，不重写。外部插件与 Fast Decision Brain 归
[路线图](../../../architecture/V4-EXTERNAL-CAPABILITY-ROADMAP.md) P3–P7，不进当前主线。

## 第 13 章 P0-R：源归属与规划可靠性收尾（2026-11-29）

用户裁决：流程触发与选源仍属 P0；模型输出长度、任务级 token/调用记账与 Deep 效果调优属 P1-02，另行推进，不混入本批。

### 13.1 代码修复

- 会话提交只在网页/混合档探网页；云端/本地不再调用 `ensureChannelSnapshot()`。
- 云端工程分流只试用户点名/勾选的模型；选中源全部失败后返回 `null`，不再遍历全部 Provider。
- 方案评审与执行审核只使用任务记录的成员；显式空名单保持为空，不再解释成“全部候选”；必要评审无可用成员时失败关闭并点名原因，不自动批准。
- CLI 与 API 模型同属模型源，可兼任五段总结、辩手和 reviewer；非流式 CLI 不使用静默看门狗误杀。
- 任务记录了模型/CLI 成员但重启重建失败时，点名报 `Planner 不可用`，不再退回网页。
- Provider/CLI 的超时和用户取消都通过稳定 `requestId`/`AbortSignal` 落到真实进程；审核期间用户停止后任务不再被拖回 `verifying`。
- 没有可用审核调用口时，`review.ready` 的 `modelReview.model` 必须为 `false`，不能谎称模型已调用。
- Provider 规划恢复总上限（默认 600 秒，与任务超时对齐）；完整快照按 150ms 节流，收尾只补最终快照。
- 网页规划的 `onPartial` 接入规划看门狗；健康长回答不再因无 `round.delta` 被误判静默。
- CLI 规划使用外层 `requestId` 贯穿运行与取消；`AbortSignal` 能真正终止 CLI 进程；CLI 审核/辩论按非流式固定时限运行，不套静默看门狗。
- 网页主导任务保留 web 规划源用于重启恢复，用户显式勾选的 CLI/模型仍可作为审核候选。
- F2 探针把 `backend=model` 作为正向判据，不再只数 `modelReview.model=true`。

### 13.2 验收

- 自动化：typecheck、P0 相关脚本与 `npm run verify`。
- 真机：默认数据目录、干净重启后新建设计任务，F2 必须出现 `review.ready backend=model` → `review.disposition` → `cycle.decision.created`。
- 真机证据目录：`docs/implementation/acceptance/v4-p0-r-closure-20261129/`。
- 仍归 P1：A03 的 L2 多文件写盘采集、A08 的“按审核意见修到完成”、任务级 token/调用记账、Deep 输出长度调优。
- 用户 2026-11-29 指示：P0 完成并合入 `main` 后进入 P1；≥2 小时无人值守长跑暂时不跑。

### 13.3 结果

- 自动化：最终 `npm run verify` 通过；独立复审无剩余阻断。
- 真机：Qoder CLI 任务 `85412d2c…` 采到设计计划、L3 单源兼任、辩论 completed、`review.ready backend=model`、`review.disposition` 与 `cycle.decision.created(REPAIR)`，F1/F2 通过。
- 边界：默认 GLM 输出过长未形成计划归 P1-02；Qoder 修复轮修到完成归 A08/P1；≥2 小时长跑按用户指示暂缓。

## 第 14 章 P0-Routing：普通问答与工程生命周期解耦（2026-11-30）

当前 P0 总任务书见 [V4 流程收敛、工程路由整改与开发计划重排](../../../implementation/plans/active/V4-FLOW-CONVERGENCE-TASK-BOOK.md)；
本章只记录既有 P0 简化任务中的路由整改边界。

用户裁决：这是当前 V4 流程复杂化的 P0 阻塞项，但只做有限整改，不重建路由引擎。

### 14.1 整改边界

- 普通知识、写作、闲聊默认直接回答，不调用路由模型，不创建 Goal/Task/Execution。
- 需要项目上下文时按需读取项目；项目读取与“是不是工程任务”分开判断。
- 明确实施请求才进入 Engineering Runtime；真正歧义才澄清。
- 普通问答只选一个回答源，不进入多模型编排、五段总结、辩论或独立审核。
- 高风险工程修改仍保留权限、安全、验证与必要独立审核。
- 记忆范围按实际需要决定：普通问答不注入项目记忆；工程分析才带 `projectId`。
- 最终汇总、最终意见与追加研究汇总继续携带记忆范围；CLI/Web 的跳过边界不变。

### 14.2 验收

- 普通知识/写作：直接回答，无路由模型调用、无工程任务、无项目扫描/项目记忆。
- 项目架构/代码缺陷：按需读项目，直接分析，不自动修改。
- 明确修复/新建/编写：进入 Engineering Runtime。
- 模糊修改要求：必要时澄清，不擅自执行。
- 高风险工程修改：仍触发必要独立审核。
- 本批不替代真实辩论、高风险审核、写任务成功交付等 P0-F1～F4 真机缺口；最终 P0 收尾必须与它们一起验收。
- 本批完成不等于 P0-02/P0-03 完成；[流程收敛调用链审计](../../../implementation/audits/V4-P0-FLOW-CONVERGENCE-AUDIT-20261130.md) 记录的 F1–F15 需另行整改与验收。

## 最终工程原则

ThinkFusion 的流程应该由问题决定，而不是由流程规定问题。
简单任务不应被复杂机制拖慢；复杂任务不能为了效率牺牲必要分析；
高风险任务不能为了减少模型调用而省略独立验证；辩论和审核必须产生可追踪的工程价值；
所有流程最终都必须服务于用户目标和真实工程交付。
