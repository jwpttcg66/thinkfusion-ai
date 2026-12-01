# ADR 0012：流程触发权归系统治理，模型负责触发后的专业判断

- 状态：Accepted（2026-11-28 用户裁决；代码实施见 P0-A / P0-B，落地前本裁决即为生效基线）
- 日期：2026-11-28
- 代码基线：`main@783c604`
- 相关裁决：`63ae383`（2026-11-25 23:57「fix(v3): 辩题/辩论/审核一定由模型决定，工程正文贴底」——**本 ADR 修订其触发部分，保留其余**）
   · `ee2e3f9`（2026-11-25 同日更早，第一次做协作预算简化，被 `63ae383` 整批回退）
- 相关文档：[V4 P0 流程触发审计](../implementation/audits/V4-P0-FLOW-TRIGGER-AUDIT.md)
   · [V4 P0 流程简化任务书](../archive/implementation/plans/V4-P0-FLOW-SIMPLIFY-TASK-BOOK.md)
   · [V4.0.0 外部能力插件与后续扩展路线图](../architecture/V4-EXTERNAL-CAPABILITY-ROADMAP.md)
   · AGENTS.md §8（可观测性第一原则）、§9.1（源归属）

## 背景

`63ae383` 想解决的问题是真的：系统用 L0/步数这类启发式替模型下结论，会出现「界面写着不辩论，
但其实从没让模型看过这份计划」。它当时的解法是把**是否进入流程**也一并交给模型，于是变成：

1. **方案评审必调模型。** `plan-review.ts:285-302` 的 `shouldDebatePlan()` 对 `auto` 与 `on` 一律
   返回 `debate: true`，`assessCollaborationRisk()` 算出的等级只进 `reason` 文案，不参与是否调用；
   调用点 `orchestrator.ts:2626` 前面没有任何复杂度门禁。真机实测一条 1 步只读 L0 计划，
   五段总结耗时 5744 ms（`docs/implementation/acceptance/v4-p1-m3-4-20261128/fault.cloud-unreachable.json:631`），
   超时上限 120 s（`synthesis/lead-stage.ts:39`）。
2. **执行后审核必调模型。** `review.ts:318-331` 的 `shouldModelReviewExecution()` 恒返回 `model: true`，
   并且形参在 `63ae383` 里被改名成 `_ruleIssues`——规则审核的结论被**主动从门禁里摘掉**；
   `orchestrator.ts:948-950` 每轮无条件调 `deps.review`，`index.ts:6334-6338` 用 90 s 超时问一次模型。
3. 于是每个工程任务每轮固定两次模型调用，与任务难度无关。无人值守长任务（M3-4）按 20 轮算就是 40 次。

但 `63ae383` 把两个不同的问题混成了一个：

- **值不值得花这次模型调用**——这是成本决策，系统手里已经有结构化工程事实可以判断；
- **调用之后判断什么**（辩题、分歧、审核结论）——这才是模型领域，不该由词表或步数代劳。

「让模型参与判断」不等于「每次都必须调用模型来判断」。本 ADR 把这两层拆开。

## 决策

**总纲：系统决定是否值得花费一次模型调用；模型决定调用之后的专业判断内容。**

| 决策事项 | 新规则 |
| --- | --- |
| 是否启动方案评审 | 系统按任务风险、复杂度、目标影响、已有证据判断，必要时请求模型辅助 |
| 是否启动辩论 | 先存在实质性分歧或重大不确定性，再由模型分析是否值得辩论 |
| 辩题是什么 | 由模型提出和论证（系统不得用模板造辩题） |
| 辩论是否继续 | 根据新证据、实质分歧和目标影响决定 |
| 是否启动执行后模型审核 | 系统按风险、变更范围、验证证据决定 |
| 审核发现什么问题 | 由模型独立分析 |
| 最终是否完成 | 由统一的 Verification 与 Goal 管理机制判定，不由评审/审核单独决定 |

### `auto` / `on` / `off` 的重新定义

- `auto`：系统根据实际情况决定是否启动**可选**流程（评审、辩论、模型审核）。
- `on`：用户明确要求启动相应流程；但「评审」不自动等于「辩论」。
- `off`：关闭可选评审与辩论，**不得**关闭权限检查、必要的安全检查、基本计划校验、
  关键验收条件检查、执行结果验证（这五项与 `AGENTS.md` §8.1 最小链路同源）。

### 随本裁决一并生效的实现约束

1. **触发规则必须简单、确定、可测试。** 复用已有的结构化事实，不新建策略引擎、
   不新建第二套 Cycle Decision：`assessCollaborationRisk()`（`plan-review.ts:239-277`）、
   `checkPlanCapabilities()`（`plan-review.ts:52-97`）、`defaultPolicyForRisk()` 的
   `modelReview: 'skip' | 'on_demand' | 'required'`（`dmoca.ts:115`、`:202-243`）、
   diff 幅度（`withDiffStats`，`engineering/diff-stats.ts:157`）、`GoalFitAssessment`（`shared/goal-contract.ts:129`）。
2. **复杂度与风险分开判。** 等级只作输入；是否写盘、是否删除或不可逆、是否涉及安全/数据/权限、
   影响范围、需求明确程度、是否存在多个合理方案，各自成列，不得用「步数 ≤ N」一条兜住全部。
3. **每一次跳过都必须留下可读记录。** 跳过原因（`skippedReason`）与依据的事实要落事件、能在界面看到；
   「没评审过」与「评审后确认无分歧」是两种不同事实，禁止显示成同一种（AGENTS.md §8）。
4. **必要质量保障不得因简化而删除。** 规则审核层只能加强不能削弱；本 ADR 明确它当前缺三项：
   计划与执行的一致性、权限与安全约束、文件变更幅度（详见审计文档 §3）。
5. **`63ae383` 的下列内核保留，不在本次范围内推翻**：用户 `on` 时尊重用户意图；模型可以提出
   系统没预料到的辩题与风险；高风险任务仍需独立审核；规则审核不得冒充完整专业审核；
   `plan_ready` 阶段工程对话流自动滚动（`renderer/src/App.tsx`，属 UI，不动）。

## 需要随之修订的既有约束与文档

不改这几处，新代码会与仓库里自相矛盾的断言同时存在：

| 位置 | 现状 | 处置 |
| --- | --- | --- |
| `src/main/engineering/plan-review.ts:279-284` | 注释写「系统不得用 L0/步数启发式代替」 | 改为触发权说明（本节决策） |
| `src/main/engineering/review.ts:312-317` | 注释写「是否审核一定由模型做」 | 同上 |
| `scripts/check-plan-review.mjs:104` | 断言「on/auto 都走五段，L0 只影响风险标注不硬跳」 | 按新规则重写 |
| `scripts/check-collab-budget.mjs:59`、`:86` | 断言「L0 也进五段」「`gate.model` 恒为 true」 | 按新规则重写，并把该脚本并入 `npm run verify` |
| `scripts/check-plan-debate.mjs:19` | 断言「auto/on 都走五段」 | 按新规则重写 |
| `src/shared/dmoca.ts:199` | 注释「debate / modelReview 不得标 skip」 | 修订为「按风险可 skip，但必须留痕」 |
| `src/shared/contracts.ts:1496` | 注释「老任务…按 `auto` 处理（小计划不辩）」与代码相反 | 与实现同步 |
| `src/renderer/src/components/ResearchPanel.tsx:479-487` | 只提供 `auto`/`on`，文案「不再提供关闭」 | 恢复三档，并说明 `off` 不关哪五项 |
| `scripts/collab-budget-live.mjs:8`、`docs/archive/implementation/dmoca/V3-DMOCA-P0-ARCHITECTURE-AUDIT.md:17` | 仍在说「验证通过时不调模型」，与当前代码相反 | 标注为历史材料，不作为现状依据 |

### 修订项落地状态（2026-11-28）

上表已随 P0-A / P0-B 全部改完，行号会漂移，按名字找：

- `shouldReviewPlan()` 一次算出 `reviewRequired` 与 `debateRequired`（`shouldDebatePlan()` 已删除，
  理由记在任务书 §5.6）；ECO 上下文包准备移到评审门禁之后，跳过时不再白读工作区。
- `shouldModelReviewExecution()` 读 `defaultPolicyForRisk().modelReview`，规则结论回到判断里
  （`_ruleIssues` 改回 `ruleIssues`），跳过与调用都带 `factors` 依据；
  规则层补上计划一致性、越界写入、不可逆命令三项，变更幅度进结论文本。
- `issueId` 去掉时间戳与序号（`structureReviewIssues`），用户的拒绝/暂缓在喂给
  `decideCycleAction` 之前由 `applyReviewDispositions` 叠回。但**光叠回列表不够**（P0-C 补）：
  决策读的 `needsFix` 当时仍是评审原文的布尔值，`emitAcceptedDispositions` 还会把整份问题
  盖成「已采纳」——两处都在把用户表过态的条目重新算成新账。现在统一走
  `reviewDecisionInput()`（`pending`+`accepted` 才 actionable，`riskOpen` 独立决定收尾结论
  是否带风险），自动采纳只并 `pending` 项。真机无限修复循环的根因到这一步才闭合。
- 三处旧断言（`check-plan-review` / `check-collab-budget` / `check-plan-debate`）按新规则重写，
  新增 `check-review-trigger.mjs`（编排器级 10 条）、`check-exec-review.mjs`（审核触发与降级 21 条）
  与 `check-unified-decision.mjs`（处置回流进唯一决策出口 11 条），三者均已并入 `npm run verify`。
  `check-review-closure.mjs` 的评审原文解析用例改用 L3 计划：低风险的计划根本不会调模型，
  留在原fixture 上只会测到跳过分支。
- 界面：`ResearchPanel` 恢复 `auto`/`on`/`off` 三档并说明 `off` 不关哪五项；
  `CollaborationResultPanel` 每次评审显示「模型审核：已调用/未调用 + 依据」。
- 归档材料（`docs/archive/**`）不改内容，只在需要时按上表读作历史。

## 后果

正面：

- 简单任务的固定开销从「每轮 2 次模型调用 + 全份 ECO」降为按风险计费；
- 评审/辩论/审核三件事各自有独立、可测试的触发条件，不再共用一个强制入口；
- 跳过与否成为界面上可核对的事实，而不是日志里的一句话。

代价与风险：

- 触发判断错了就会漏审。缓解：设计类计划、含不可逆/高危工具、`checkPlanCapabilities` 缺判据、
  用户 `on`、验证与目标不一致——这几类无条件进入必要评审与审核；其余跳过全部留痕。
- 多了一层策略代码，可能长成新的复杂引擎。缓解：策略收敛成纯函数 + 表驱动断言，
  实现前必须能指出复用了哪个既有模块，不能凭空新增事实来源。
- 已合并行为被改动，历史上「模型替系统决定」的实现（`63ae383`）会在 git 里留下反转痕迹。
  本 ADR 即是那次反转的正式说明，后来者读这里，不要读提交信息猜。

## 真机采样的补记（2026-11-29，P0-D）

裁决本身没改，改的是它对验收的要求。六批真机数据（[验收目录](../implementation/acceptance/v4-p0-flow-20261128/EVIDENCE.md)）
暴露出三条只看代码看不出来的事实：

1. **「必要评审可达」有一个隐含前提：被接受的计划里真的有写盘或设计步骤。**
   run1 四场、run2 两场、run3a 一场，**没有一份被接受的计划含 `fs.writeFile/fs.edit/fs.remove`**——
   模型确实按协议先出只读取证轮（「第 1 轮只读取证」），但续轮的计划多次因
   「不受支持的工具名」「`Unrecognized key(s): note/status/step`」整份作废，退到最后是一份只读计划。
   后果：`debate:'required'` / `modelReview:'required'` 这两个 L3 分支在真机上从未被触发，
   本 ADR 表格里「高风险任务仍必审」是**规则上的仍必审**。所以 P0-A07 的验收必须先看
   `writeStepRounds>0`，否则测到的只是跳过分支——`check-review-closure.mjs` 改用 L3 计划做 fixture
   是同一个道理，只是真机这一侧还没有对应样本。
2. **归档里没有任何一场完成的辩论。** 整改前（`v4-p1-m3-1`/`m3-2`）`plan.debated` 全部写着
   「这一轮按设置关闭了辩论」，整改后写着「L0 为只读/观察类计划，未进入方案评审」——原因不同，
   结果都是 `debatesCompleted=0`。因此第 132 行的「真实分歧仍能触发辩论」（P0-A04）目前**只有
   表驱动断言支撑，真机正向样本为 0**，不能算通过；§10.3「必要辩论仍然有效」这条门槛在补齐
   带真实分歧的设计类任务之前是挂起状态。跳过留痕本身是达标的（第 3 条实现约束），缺的是正向路径。
3. **跳过留痕的强度只到「文案可读」，没到「字段可筛」。** `plan.debated` 只有一个发射点，
   带的是 `debate.skippedReason` 散文，`shouldReviewPlan()` 算出的 `riskLevel` 与 `evidenceRefs`
   没有并进事件。界面能读、人能核，但没法按「因为 L0 跳过」还是「因为用户 off 跳过」做统计。
   本 ADR 第 3 条要求的是前者，已满足；要升级到后者，补的应该是事件字段，**不是再写一套判定引擎**。
4. **触发条件里还留着一条「只凭步数」的分支，与本裁决冲突。** `assessCollaborationRisk()`
   写作 `if (writes.length >= 3 || steps.length >= 9)` 判 L2，而 `gate.family === 'code.read'` → L0
   那条在它后面，所以一份九步纯只读计划会被步数单独抬进「评审 + 允许辩论」——正是任务书 §3.2
   「不得仅凭步骤数量决定是否辩论或审核」禁止的形状。测试也拦不住：`check-plan-review.mjs` 的
   `longReadOnlyPlan` 只有 8 步，卡在阈值下方，那条「长只读计划风险仍 L0」的断言一直在空转。
   按本 ADR 的分工，复杂度是另一根轴（`assessPlanComplexity`），长度不该进风险等级；
   修复为「长度分支只在确有写入时生效」并把 fixture 抬到 12 步让断言真的咬住
   （已修：`0060e55`，条件改为 `writes.length >= 3 || (writes.length > 0 && steps.length >= 9)`，
   `longReadOnlyPlan` 12 步断言 L0、新增「1 写入 + 12 步 → L2 且理由是长度条款」具名用例）。
5. **完成依据与跳过依据同权：材料必须可核对到「改动之后的真实运行」，基线运行不算验证。**
   run5 `complex` 是本 ADR 视角外的一个反面现场：模型第 1 轮按协议做只读摸底（计划诚实），
   但系统把第 1 轮的轮级完成条件播种成目标契约唯一标准，又把摸底轮里的**基线** `npm test`
   通过记成验证证据 → 标准 MET → `COMPLETE`——0 改动「完成」了一个写任务。这不违反本 ADR
   的触发条款（该跳的都跳对了），违反的是同一条精神：**系统做出的每一个判定（跳过、放行、
   完成）都必须有可核对的依据**。修复（`3e1a4c2`）：零改动轮的结果型证据降级为 UNKNOWN，
   判定落 PARTIAL 开下一轮；反面对照 run5 `risky`（同样只读、无基线测试）决策正确停在
   REANALYZE，证明判定的分岔只由证据真实性决定。
6. **留痕文案必须插值真实依据，不能用写死的模板。** 第 3 条说「文案可读」已达标——run5
   发现它还能造假：L1 兜底档的 skippedReason 是写死的「L1 小范围写入且验收条件已写明」，
   而落进这一档的 complex 计划写盘 0，「有写入」是模板自己说的，不是计划说的。已修
   （`3e1a4c2`）：L1 文案与 L0 同一写法，插值 `risk.reasons` 真实定级依据。经验写成一句：
   留痕是给用户核对的，核对的就是「系统为什么这么判」——模板里凡是断言事实的部分
   （写了几个文件、几步、什么族）都必须来自当时的真实计算结果。
7. **系统侧职责到「诚实停机 + 可执行指引」为止；指引服从是对端模型侧的事。** run6 批
   （normal ×4 + complex ×1）把这条边界拍实：写盘吃 EEXIST 后，系统交付了可执行报错
   （「先 fs.readFile 取 sha256，带 overwrite:true + expectedHash 重发」）、模型审核点名
   （`backend=model`「需修复」）、修复轮连开三轮、每拍理由带连续无进展计数——系统侧四环
   全部兑现。但对端模型收到指引后**再没产出过含写盘的计划**；同一对端在别的场能出写盘计划，
   说明是能力方差不是能力缺失。曾考虑把 currentSha256 预填进报错文本，**否决**：哈希必须钉在
   「模型真正读过」的版本上，预填会削弱先读后写的安全设计。本 ADR 的裁决对象始终是系统
   （要不要花这次调用、判定凭什么依据）；对端模型不服从指引导致的正向链缺口，记录为采集边界，
   不追认成系统缺陷。

另有一条正面证据可以坐实第 98~103 行的判断：整改前 `v4-p1-m3-2` 的 `issueId` 是
`model:1795840945646:issue:0:…` 这种带时间戳的形状，6 条处置全 `accepted` 却仍然 `needsFix=true`、
连开 5 轮；`issueId` 去时间戳并让处置回流统一决策之后，run3a `simple` 的决策链是
`REANALYZE → REANALYZE → REPLAN → WAIT_USER`，按「未满足标准集合是否变化」逐级升级而不是空转。
无限修复循环的根因到 `reviewDecisionInput()` 这一步在真机上闭合。

8. **P0-R：源归属与“实际调用”必须是可核对事实，不能用候选名单冒充。**
   2026-11-29 复核发现：会话提交仍全域探网页；云端分流会补用未勾选 Provider；空候选被
   解释成全部；CLI 虽在 DMOCA 里兼任 reviewer/challenger，实际审核/辩论候选又把它过滤掉；
   重启重建失败会退回网页；没有审核调用口时 `modelReview.model` 仍写 `true`。P0-R 把这些
   都收回到任务记录的成员 id：空名单不补源、CLI 可兼任、重建失败点名报错、事件只记录真实
   调用。规划链路同时补总上限与快照节流、网页 onPartial 看门狗、CLI 取消 id 一致性；必要评审无候选时失败关闭，非流式 CLI 不套流式静默看门狗；用户取消审核时真实进程停止且任务落点不被改写。
   模型输出长度与 token/调用记账仍归 P1-02；本批不截断模型正文，也不新建第二套决策引擎。

## 2026-11-30 补充裁决：普通问答与工程生命周期解耦

工程空间只是工作上下文，不代表每条消息都要创建工程任务。入口按三个问题分别判断：
用户意图、是否需要项目证据、是否需要进入 Engineering Runtime。

- 普通知识、写作、闲聊直接回答：不调用路由模型，不创建 Goal/Task/Execution，
  不进入 Shadow Plan、多模型编排、汇总、辩论或独立审核。
- 项目架构、代码含义、缺陷审计按需读取真实证据后直接分析，不创建执行任务、不擅自写文件。
- 明确修改、修复、开发、测试才进入现有 Engineering Runtime；权限、安全、基本验证和
  高风险独立审核不因流程简化而削弱。
- 其余工程请求仍由对应模型辅助分流；词表只在模型超时、报错、非法 JSON 时兜底。
  本裁决不新建 Intent Router 或第二套 Cycle Decision。
- 普通问答不注入项目记忆；真实工程分析才带 `projectId`。汇总、最终意见和追加研究汇总
  必须继续携带记忆范围，CLI/Web 的既有跳过边界不变。

实施与验收见 [V4 流程收敛任务书](../implementation/plans/active/V4-FLOW-CONVERGENCE-TASK-BOOK.md)
和 [P0-01 路由整改任务书](../archive/implementation/plans/V4-ROUTING-MEMORY-CONTEXT-FIX-TASK-BOOK.md)。
≥2 小时无人值守生产验收暂缓，不阻塞 P1 工程能力开发。

## 验收口径

见 [V4 P0 流程简化任务书](../archive/implementation/plans/V4-P0-FLOW-SIMPLIFY-TASK-BOOK.md) 第十章：
简单任务不进无必要的完整评审（P0-A01）、真实分歧仍能触发辩论（P0-A04）、无分歧不辩论（P0-A05）、
低风险且验证通过不强制模型审核（P0-A06）、高风险独立审核仍在（P0-A07）、
验证失败不得直接判完成（P0-A09）。调用次数下降本身不算通过，必须同时交付四类任务的真实证据。
