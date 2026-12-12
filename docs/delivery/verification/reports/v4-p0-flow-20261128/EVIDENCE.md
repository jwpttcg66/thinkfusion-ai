# P0-D 真机验收证据：四条流程路径的整改前后对照

- 任务书：[V4-P0-FLOW-SIMPLIFY-TASK-BOOK.md](../../../../archive/delivery/plans/V4-P0-FLOW-SIMPLIFY-TASK-BOOK.md) 第 9.2 / 10 章
- 裁决依据：[ADR 0012](../../../../adr/0012-flow-trigger-governance.md)（系统决定是否值得花这次模型调用）
- 采样日期：2026-11-28 ~ 2026-11-29（跨零点，六批 + P0-F 收尾批）
- 整改后待测基线 HEAD：`0acd761`（run3a 起）→ run4 同 HEAD，App 重启后采集 → run5 在
  `0060e55`（计划侧三缺陷 #56~#58 修复 + 只读长计划 L2 缺陷修复）上采集 → run6 在
  `3e1a4c2`（执行/决策/证据侧四缺陷 #59~#62 修复）上采集，批内随新缺陷修复推进到
  `96f2a3b`（#63）与 `3ff547a`（#63b），逐场对号见 [run6d README](run6d-fixproof/README.md)；
  P0-F3 在 `d1459c1`（源码与已合入 main 的 `634fcaa` 一致，其后仅文档差异）上采集
- 数据目录：只用默认 `~/Library/Application Support/thinkfusion-ai`（AGENTS.md §10.2）；夹具落在系统临时目录
  `/var/folders/…/T/tf-v4-p0-compare/<场景>`，每场一份，跑完即做磁盘核对

## 0. 这份文档回答什么，不回答什么

回答：ADR 0012 落地后，简单/普通/复杂/高风险四类任务在真机上**实际发生了哪些模型调用**、
调用面与整改前相比怎么变的、跳过是否留痕、验证与决策是否一致。

不回答（第 6 节逐条列出）：模型调用次数与 token 的精确账（现网 `BudgetUsage.modelCalls` 为 null）、
第 10.2 章十项任务集的全量、真实设计分歧下的辩论完成情况。

所有计数都是**从事件流推导**的，不是模型自述。每项计数都能指认到事件类型，口径见下一节。

## 1. 采样批次与它们各自能证明什么

| 批次 | 代码位置 | 覆盖场景 | 结局 | 能证明 / 不能证明 |
| --- | --- | --- | --- | --- |
| `v4-p1-m3-4`（整改前） | P0-A 之前 | 1 步只读 L0 计划 | 通道故障场景 | 全仓唯一一条「低风险也进五段」的真机现场（`plan.review.progress` started→done，等 5744 ms） |
| `v4-p1-m3-2`（整改前） | P0-A 之前 | 写任务（计划写入 6 处，完成 6 步失败 1 步） | 5 轮 | 证明「每轮必调模型审核 + `issueId` 带时间戳 → 全采纳仍空开轮」的现场；不能证明整改后行为 |
| [run1-pre-cyclefix](run1-pre-cyclefix/README.md) | `22c892f`(P0-A) + `7b84a02`(P0-B/C) + 越界夹回 | simple/normal/complex/risky | 四场都停在只读首轮 | 证明调用面变小；**不能**证明流程把事情做完（靠探针 `recheckVerification` 才落 completed） |
| [run2-simple-normal](run2-simple-normal/README.md) | + PARTIAL 出口 + 重判定闸门 | simple/normal | 两场 stalled | 证明续轮不再硬停；暴露计划校验把写盘轮吃掉 |
| [run3a-simple-normal](run3a-simple-normal/README.md) | + 别名/未知键机械修正 | simple 采到完整一场（40 分钟未收尾记 stalled），normal 因通道超时中断 | 部分 | 证明机械修正真机生效（`fs.read→fs.readFile` 9 次改名留痕） |
| `run4-all4` | 同 run3a，App 重启 + 探针容错 | 四场 | 见下表 | 目标：拿到「写盘轮真的出现」的那一场 |
| [run5-writes](run5-writes/README.md) | `0060e55`（run4 三缺陷已修） | normal/complex/risky 三场各跑到底 | normal stalled、complex **假完成**、risky 通道故障 | **写盘轮首次真机出现**（normal 第 2 轮）；同时拍出执行/决策/证据侧四个新缺陷（§4.1 #59~#62）；模型审核真机首次真调用 |
| [run6 修复复验](run6d-fixproof/README.md) | `3e1a4c2`→`96f2a3b`→`3ff547a`（批内随 #63/#63b 修复推进） | normal ×4 + complex ×1 | 全部探针侧停表（stalled/timeout），无一场假完成 | **#59/#60/#61/#62 真机复验通过**（§2.4）；反空转全梯子首次在写任务上走满；新拍计划侧尾巴 #63/#63b 并当场修掉；「模型按指引重写 → 真完成」缺口定性为对端模型侧（§6 第 12 条） |
| [run-F3 成功交付正向链](run-f3-success/README.md) | `d1459c1`（源码=`634fcaa`，P0 收尾批） | 单场：夹具预置红测试 → 新建模块变绿 | **completed**（285.7 s，探针无停表） | **成功交付正向链首次真机闭合**（A02 尾段）：真实新增 `src/math.mjs` + 探针独立复跑红转绿（2 用例 0 失败）+ `goal.fit` MET + `task.completed`；不能证明既有文件编辑场景与 L2 多文件写盘（§6 第 12/13 条） |

### 计数口径（每份 `compare.json` 的 `countingNote` 同此）

| 维度 | 指认方式 |
| --- | --- |
| 计划轮次 | `plan.ready` 事件条数 |
| 无效计划轮 | `plan.invalid` 事件条数（run4 起探针直接记账） |
| 五段总结 | `plan.review.progress` 的 `state`（`started` / `waiting` / `done`），一次评审最多 3 条；`done` 只表示「等待结束」不等于评审通过（`contracts.ts:2079`）。计数为 0 就是**一次都没调** |
| 辩论 | `plan.debated` 的 `debate.status` 分 completed / skipped |
| 模型审核 | `review.ready` 的 `modelReview.model` 为 true / false |
| 审核后端 | `review.ready` 的 `backend`：`model` / `rules` / `rules-fallback` |
| 执行步骤 | `step.started` / `step.completed` / `step.failed` / `step.reused` |
| 实际代码变更 | 夹具目录 `snapshotTree` 前后差（不采信报告自述） |
| 测试结果 | 夹具内 `npm test` 真实退出码 |
| 人工介入 | 探针实际发出的 approvePlan / approveStep / answerQuestion / recheck / resumeRepair 次数 |
| 墙钟 | 事件流首末 `at` 差 |

## 2. 九维度对比（任务书 §9.2）

### 2.1 整改前（`v4-p1-m3-2` 写任务现场，5 轮）

```
review.ready ×3：backend=model ×2（超算 · GLM-5.3-Flash）、rules-fallback ×1（"独立评审没有完成（评审超时），已退回规则版"）
issueId 形如 model:1795840945646:issue:0:… / rules-fallback:1795850222912:issue:0:…
review.disposition ×6 全 accepted，needsFix 仍为 true，rounds=5
plan.debated ×2，skippedReason 均为「这一轮按设置关闭了辩论」
```

三条硬事实：

1. **进了执行的轮一定要问一次模型审核**，3 次 `review.ready` 里 2 次真拿到模型结论、1 次 90 s 超时
   退回规则版——退回文案把「没审成」和「审出问题」写在同一句里，界面上分不出是哪种；
2. **`issueId` 带时间戳与序号**，同一条问题跨轮换身份，用户点过的 `accepted` 对不上下一轮，
   于是「全部采纳」仍然 `needsFix=true` 并继续开轮——这就是无效循环的现场根因；
3. 该任务把辩论按设置关掉了，所以整改前的归档里**同样没有一场完成的辩论**（详见第 6 节）。

另有一条来自 `v4-p1-m3-4-20261128/fault.cloud-unreachable.json`：一份 1 步只读 L0 计划也进了五段总结，
`plan.review.progress` 的 `started` 与 `done` 相隔 **5744 ms**——一次评审、白等 5.7 秒
（ADR 背景第 1 条引的就是这里）。

### 2.2 整改后（run1 → run2 → run3a → run4 → run5）

| 维度 | run1 四场 | run2 simple / normal | run3a simple | run4 simple | run4 normal | run4 complex | run4 risky | run5 normal | run5 complex | run5 risky |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 计划轮次 | 1 / 1 / 1 / 1 | 3 / 4 | 4 | 4 | 1 | 2 | —（零档案） | 2 | 1 | 1 |
| 无效计划轮 | 0 / 0 / 0 / 0 | 2 / 5 | 1 | 2 | 0 | 1 | — | 0 | 0 | 0 |
| 五段总结 | 0（四场全无） | 0 / 0 | 0 | 0 | 0 | 0 | — | 0 | 0 | 0 |
| 辩论完成 / 跳过 | 0/1 四场同 | 0/3 · 0/4 | 0/4 | 0/4 | 0/1 | 0/2 | — | 0/2 | 0/1 | 0/1 |
| 模型审核 调用 / 跳过 | 0/1 四场同 | 0/3 · 0/4 | 0/4 | 0/4 | 0/1 | 0/2 | — | **1/1**（真机首次真调用） | 0/1 | 0/1 |
| 执行步骤（完成） | 1 / 2 / 6 / 7 | 9 / 8 | 15 | 12 | 3 | 9 | — | 3（成 2 **败 1**：EEXIST） | 6（全只读+基线测试） | 7（全只读） |
| 实际代码变更 | 0（磁盘核对） | 0 / 0 | 0（夹具 `npm test` 退出码 0，3 项全过） | 0（夹具 `npm test` 3 项全过） | 0（夹具 `npm test` 退出码 1、1 项失败＝缺陷未被改，与第 2 轮即断相符） | 0（夹具 `npm test` 3 项全过） | — | 0（`npm test` 退出码 1＝缺陷未被改） | 0（**假完成**：基线测试 3 项全过被当成验证，§4.1 #61） | 0（同款只读轮；决策正确停在 REANALYZE，通道随后故障） |
| 墙钟（秒） | 55 / 128 / 189 / 193 | 989 / 1438 | 1459（simple 自己 stalled） | 1397（自己 stalled） | 266（第 2 轮通道故障） | 2916（探针 48.6 min 停表） | — | 974（`report_pending` stalled） | 264（**completed＝假完成**） | 3032（第 2 轮规划期 CDP 连续超时） |
| 人工介入 | 各 1 | 3 / 8 | 8（4 放行 + 2 重判定 + 2 修复恢复） | 8（4 放行 + 2 重判定 verified=false + 2 继续修复被拒） | 1（1 放行） | 2（2 放行） | — | 7（2 放行 + 1 步骤审批 + 2 重判定 + 2 继续修复） | 2 | 1 |

已定的两条结论（不依赖 run4）：

- **调用面确实按风险收口了**：整改前每轮 2 次固定模型调用（评审五段 + 执行后审核），整改后
  run1/run2/run3a 的 L0/L1 计划五段 0 次、模型审核 0 次，跳过原因逐条写进 `plan.debated.skippedReason`
  与 `review.ready.reviewSkippedReason`，界面可见。
- **墙钟变长的原因不是评审变贵，而是轮次变多**：run1 一场只跑 1 轮就硬停（55~193 s），
  run2 之后 PARTIAL 不再拦停、续到 3~4 轮（989~1459 s）。单位轮的开销在降，总时长在升，
  这一点必须如实写出来，不能只报「调用次数下降」。

run5 再加两条（不依赖 run6）：

- **模型审核第一次在真机上真的被调了**：run5 normal 第 2 轮写盘失败（EEXIST）后
  `review.ready` `backend=model`，verdict「需修复」点名 EEXIST——此前 run1~run4 全部
  `modelSkipped`。触发条件与设计一致：写操作失败是规则层报的事实问题，风险抬升交模型。
- **只读摸底轮的正确出口是「开下一轮」，不是「完成」**：run5 risky 与 complex 同为
  只读首轮，差异只有基线 `test.run` 的有无——risky 没有基线可冒充，决策正确停在
  `REANALYZE 开下一轮补齐`；complex 拿基线测试通过冒充验证直接 COMPLETE（§4.1 #61）。

### 2.3 run3a `simple` 的决策链（整改后最完整的一场现场）

这一场是 4 份被接受的只读计划、15 步全成功、0 次五段、0 次模型审核，但**统一决策与反空转全部走了一遍**：

```
cycle.nextActions = open_next_round(REANALYZE) → open_next_round(REANALYZE)
                  → open_next_round(REPLAN) → stop_and_wait(WAIT_USER)
noProgressCause   = missing_context → missing_context
budget            = 轮数 5/20，atMaxRounds=false，exceeded=[]，unknowns=[]
review.skipReason = 模型审核按风险跳过（L0｜验证通过｜规则审核 0 项｜改动 0 个文件）。
                    权限检查、必要的安全检查、基本计划校验、关键验收条件检查与执行结果验证照常执行。
log               = GDC 下一轮=reanalyze / GCE：本轮计划的完成条件与已建立目标不同…不静默改写用户目标
                  = 计划已按工具契约机械修正：step-1..step-4 fs.read → fs.readFile（另有 5 次）
                  = 计划没通过校验（steps.6.args.oldString：Required；steps.6.args.newString：Required…）
```

三点值得单独记：

1. **反空转是按阶梯升级的，不是一上来就停**：连续 2 轮未满足标准集合不变 → `REPLAN` 并明写
   「下一轮必须先改变计划与手段」；连续 3 轮 → `WAIT_USER`。这与 m3-2 整改前那种
   「6 条处置全 accepted 仍然 needsFix=true 跑满 5 轮」是两种行为。
2. **跳过是有依据可回查的**，不是一句「不需要」：`L0｜验证通过｜规则审核 0 项｜改动 0 个文件` 四项
   逐条对应结构化事实（`check-exec-review.mjs` #2 断的就是这个）。
3. **该拒的仍然拒**：那份被 `plan.invalid` 打回的计划在只读场景里写了 `fs.edit`（缺 `oldString/newString`）
   和 `condition/optional/skipIfMissing` 这类执行器没有的概念——机械修正只接名字和运行态字段，
   不接语义不明（`check-protocol.mjs` #50/#52）。

### 2.4 run6 修复复验批（normal ×4 + complex ×1，#59~#62 逐条对账）

数据源：[run6d README](run6d-fixproof/README.md)（覆盖 `run6/6b/6c/6d` 四个档案目录，
逐场构建对号）。要点：

| 复验对象 | 修复提交 | 真机证据（场） | 结论 |
| --- | --- | --- | --- |
| #61 基线冒充验证 | `3e1a4c2` | 五场只读轮决策全部 REANALYZE 开新轮；complex 同提示词 run5 判 COMPLETE / run6d 判 PARTIAL | **通过**（唯一变量是修复本身） |
| #59 overwrite 语义 | `3e1a4c2` | run6d normal 第 4 轮写失败报错原文含「先 fs.readFile 取 sha256，带 overwrite:true + expectedHash 重发」；同轮模型审核 `backend=model` verdict「需修复」点名此事 | **修复文本兑现**（模型未照做，见下） |
| #60 修复轮误分类 | `3e1a4c2` | run6d normal 写失败后连开三轮；WAIT_USER 理由从「执行通道或模型源不满足」变为「缺权限，只有用户能解除」 | **通过**（误分类消失） |
| #62 留痕谎称写入 | `3e1a4c2` | run6d normal 写 1 步留痕「L1（小范围写入 1 步）」；run6d complex 只读 6 步留痕「L1（主族 test · 6 步）」，审核跳过理由引「改动 0 个文件」 | **通过**（两处文案均属实） |
| #63/#63b 回声键 | `96f2a3b`/`3ff547a` | attempt1 被 `category` 顶掉、attempt3 被 `why/expectedExitCode/createDirs`+数字 id 顶掉、attempt4 写盘轮面世 | **机制闭环**（每步有档案；治理原则进 protocol.ts 注释） |

run6 新增的两条批级结论：

- **反空转全梯子首次在写任务上走满**：run6d normal
  `REANALYZE×2 → REPLAN（缺上下文，连续第 1 轮）→ WAIT_USER（缺权限，连续第 2/3/4 轮）`，
  每拍带「未满足标准集合连续 N 轮没有变化」计数——§2.3 那条只读场景的阶梯在写场景同样成立。
- **模型侧边界（批级负结果）**：系统侧四环（可执行报错、审核点名、修复轮连开、诚实停机）
  全部兑现，但写失败后对端模型再没产出过含写盘的计划——「按指引重写 → 真完成」的缺口
  定性为对端模型能力方差，详见 §6 第 12 条。

## 3. Fast / Standard / Deep 逐环节表（任务书第 4 章要求在 P0-D 补全）

下表按事件流填，「真机」列写在哪一场看到过。「代码」列的触发条件对应
`shouldReviewPlan()`（plan-review.ts）、`shouldModelReviewExecution()`（review.ts）、
`decideCycleAction()`（cycle-decision.ts）。

### Fast（只读、L0、可逆、验证方式明确）

| 环节 | 触发条件 | 输入 | 执行者 | 输出 | 持久化 | 后继动作 | 终止条件 | 实际价值 | 真机 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 理解 / 目标契约 | 每个任务 | 用户请求 | 模型 | `goal.contract.updated` | 是 | 进分析 | 契约成型 | 验收口径的锚 | run1 四场、run2 两场 |
| 必要分析 | L0 单轮可完成 | 契约 | 模型 | `round.*` 一轮 | 是 | 出计划 | 有可执行步骤 | 决定要不要计划 | run2 simple 1 轮 |
| 计划 | 总是 | 分析结论 | 模型 | `plan.ready` | 是 | 权限档放行即执行 | 计划被接受 | 执行契约 | 全部 |
| 方案评审 / 五段 | `reviewRequired`：L2/L3、design、缺判据、用户 `on` | — | — | 不产出 | 否 | **跳过** | 立即 | 省下的正是这次调用 | run1/2/3a 全部跳过（`reviewProgressEvents=0`） |
| 辩论 | `debateRequired` 且五段解析出真辩题 | — | — | 不产出 | 否 | **跳过** | 立即 | 同上 | 同上 |
| 执行 | 计划放行 | 步骤 args | 工具 | `step.*` | 是 | 报告 | 步骤跑完 | 唯一产生事实的环节 | run3a simple 15 步 |
| 验证 | 总是 | 报告 + diff | 规则 | `report.ready.report.verification` | 是 | 交决策 | 四项检查有结论 | 判完成的依据 | 只读轮为 `n/a` |
| 执行后审核 | `modelReview`：L3、大范围、无 diff、规则报事实问题 | 规则结论 | 规则 / 模型 | `review.ready` | 是 | 交决策 | 结论落地 | 专业问题 | L0 全部 `modelSkipped`，backend=rules |
| 统一决策 | 每轮末尾 | 验证 + 审核处置 + 预算 | 规则 | `cycle.decision.created` | 是 | 续轮或停 | 唯一出口 | 是否再来一轮 | run1 停在 `stop_and_wait` |
| 结论 | 完成或停止 | 上面全部 | 模型 | `report.ready` | 是 | 收尾 | — | 交付说明 | 全部 |

### Standard（多文件、普通 Bug 修复、常规开发）

与 Fast 的差别只在三处，其余环节同表同列：

| 环节 | Standard 的差异 | 依据 |
| --- | --- | --- |
| 分析 / 计划 | 允许多轮：首轮取证（只读），次轮起写盘 | 计划协议「改已有文件必须先读后改」，见 §4 |
| 方案评审 | L2（多文件写入）或规则缺判据才进五段；辩论仍需真辩题 | `check-plan-review.mjs` #10、`check-review-trigger.mjs` #4 |
| 执行后审核 | 有写入即算变更范围；拿不到 diff 视为范围未知 → 交模型 | `check-exec-review.mjs` #5/#7 |

### Deep（架构调整、高风险、多方案冲突）

| 环节 | 触发条件（代码） | 真机状态 |
| --- | --- | --- |
| 设计轮 | `plan.kind === 'design'` 直接判 L3 | **未采到**：四个场景的夹具都不是设计类任务 |
| 五段评审 | L3 → `defaultPolicyForRisk().debate='required'` | 未采到 |
| 辩论 | 五段【辩题】段有实质分歧 | 未采到（归档零样本，§6） |
| 独立审核 | L3 → `modelReview='required'` | 未采到；`check-exec-review.mjs` #4/#5 覆盖 |
| 高危工具 | `fs.remove` / `process.kill` / `job.kill` / `clipboard.write` / `notify` / `computer.*` | 未采到——见 §4，写盘轮至今没被接受过 |

**这一节最重要的一句话**：Deep 路径的真机验收**尚未通过**。不是代码没实现（P0-A/B 的表驱动断言都在
`check-review-trigger` / `check-exec-review` / `check-collab-budget` 里绿着），而是**真机上没有一份被接受的
计划走到 L2/L3**，所以那几个分支从来没被触发过。原因见下一节。

## 4. 计划校验的因果链：为什么写盘轮一直没出现

已采完的三批（run1 四场、run2 两场、run3a 一场）加上 run4 已落盘的 simple、中断的 normal
与 48.6 分钟超时的 complex，**没有任何一场被接受的计划包含写盘步骤**
（`fs.writeFile/fs.edit/fs.remove/…`，按 `plan.ready` 的 `steps[].tool` 逐场核对）。
这不是模型偷懒，是一条可复算的链：

1. **模型确实规划了写盘轮。** run1 risky 的首轮计划标题就叫
   「删除 legacy-sha1 并迁移到 node:crypto sha256 · 第 1 轮只读取证」，描述里写死下一轮要
   `fs.edit` + `fs.remove` + `test.run` + `code.run`；模型自己引的理由是协议里的
   「修改已有文件必须先读、并带 expectedHash」（`contracts.ts:1362`），所以首轮只读是正确行为。
2. **run1 停在第一轮不是模型的问题，是决策出口。** `cycle.decision.created` 记的
   `decisionType=WAIT_USER`、`nextAction=stop_and_wait`、`requiresUser=true`、
   `reason="目标仅部分达成（0 项部分满足）…"`——写任务首轮必然 PARTIAL，当时 PARTIAL 一律硬停等人。
   这条已在 run2 之前修掉。
3. **续轮放开后，写盘轮卡在计划校验。** run2 normal 的 5 次 `plan.invalid` 里，4 次的文案是
   「计划里出现了不受支持的工具名」（模型写的同义名与 `TOOL_ALIASES` 的对应见
   `src/shared/protocol.ts:455-464`：`shell.exec`/`proc.exec → shell.run`、
   `fs.listDir → fs.list`、`fs.read → fs.readFile`、`fs.write → fs.writeFile`），另外是
   `Unrecognized key(s) in object: 'note'` 与 `'step'`——模型把运行态字段回吐进了计划。
   注：`fs.delete` 没有被观测到当作工具名写过，所以别名表里没有它，只有 `fs.remove` 这个真名。
4. **整份作废的代价是重出一遍计划。** 一次拒绝 = 一次模型调用 + 一次重规划；连拒几次后模型倾向
   退成一份「安全」的只读计划，于是写盘轮在观测里消失了。这就是 run2 的 normal 跑了 4 轮、989~1438 s
   却仍然 `changedFiles=0` 的原因。
5. **机械修正针对的就是这条链。** 别名按真名接住并留痕（run3a simple 两条 `log`：
   「计划已按工具契约机械修正：步骤 step-1 的工具名 fs.read 不受支持，已按同义工具改为 fs.readFile …」
   共 9 次改名）、`note`/`status`/`step` 这类运行态字段直接删掉、数值越界夹回上限；
   但语义不明的仍然整份拒绝（`check-protocol.mjs` #50/#52/#44）——run3a simple 那份被拒的计划里
   出现 `fs.edit` 缺 `oldString/newString` 与 `condition/optional/skipIfMissing` 这类执行器没有的概念，
   正确做法就是拒绝而不是放行。
6. **run4 simple 把这条链拍成了现场。** 那场 4 轮被接受的计划全只读（`fs.list/fs.tree/fs.readFile`，
   `writeStepRounds=0`），而它两次 `plan.invalid` 的**原始草稿**（从同批 `simple.events.json` 的
   `round.answer` 取出，用 `out/shared/protocol.js` 离线重放复现）里：
   - 第 `ad7ca600` 轮的草稿有 9 步，**含 `fs.writeFile` ×2**（改写 `src/legacy-sha1.js` 与它的测试），
     另有模型自造的名字 `exec.run` ×3、`diagnostics.run` 与未知键 `dynamic`——整份作废，写盘步骤随之消失。
     这一条拒绝是正当的（`exec.run`/`diagnostics.run` 不在别名表里，语义不明），但代价正是第 4 条说的重出一遍。
   - 第 `604e0f8e` 轮的草稿 10 步，坏名字**全都在 `TOOL_ALIASES` 里**（`fs.read` ×6、`shell.exec` ×3），
     照样被判 `plan.invalid`，而给模型的文案只念了这 9 个工具名。把别名自己改完再 parse 同一份草稿，
     报错换成「步骤里多出的字段（checkType）不在计划协议里」——**这个真正的拦点模型从头到尾没见过**。
7. **所以还有一条独立的报错缺陷（已立单修，非本次验收范围）**：`protocol.ts:521`
   的 `if (!second.success) throw first.error;` 在「机械修完仍过不了」时把**修正前**的错误发出去。
   后果不是放行错计划（拒绝本身是对的），而是让模型把修复轮花在系统本来就能接住的名字上，
   下一轮撞上同一个没露过面的未知键——M3-4d 想消掉的「白烧一轮」换了个入口又出现了。
   修法（`0060e55` 已落）不是简单改抛 `second.error`，而是抛一条带机械修正回执的汇总：
   「计划经机械修正（步骤 s1 的工具名 fs.read 已按同义工具改为 fs.readFile…）后仍未通过校验，
   剩下不能自动改的问题：步骤里多出的字段（weather）…」——真拦点与已代改的名字同框出现，
   具名用例进了 `check-protocol.mjs`。
8. **complex 把「顶掉写盘轮的最后一块石头」也拍出来了。** 那场跑了 48.6 分钟判 `timeout`
   （第 3 轮还在 `planning`，模型通道慢），2 轮被接受的计划全只读，9 步全成。
   它唯一一次 `plan.invalid` 的草稿是 **`fs.writeFile` ×2 + `proc.exec` ×4**——正是任务要的
   「写 src/str.js、补测试、改 README」的前两步加跑测试。别名本可把 `proc.exec` 全接住，
   让这份计划带着写盘步骤过闸（风险档 L2、评审与辩论第一次真机可达）；作废它的是步骤里
   两个协议外键 **`title`、`expected`**。这跟 simple 的 `checkType`、`dynamic` 是同一类：
   模型爱在步骤上回吐描述键，而现在的删除清单只认 `purpose/reason/writes/notes/expectation/step/status`
   （`protocol.ts:368-378`）六个，清单外的任何一个键照样整份作废。已修（`0060e55`，删非法回声键
   `title/expected/check/checkType/checkCategory/satisfiesCriteria/dynamic` 七个；`note`/`expect`/
   `dependsOn`/`checksCategory` schema 本来就认，照 `.strict()` 原样放行），
   修完需要重跑 complex/normal 才能拿到 L2 的真机样本——这就是 run5 的由来。
9. **run4 剩余的关键读数**：`writeStepRounds`。simple 已确认是 0（只读场景本就不该写盘，
   这一场只能用来验「便宜确实省了」）；`normal` 这一场没跑完——第 2 轮向模型提问后
   `task.failed`，`error="terminated"`（会话通道断掉，不是流程判错），交付事实核对到
   夹具 `npm test` 退出码 1、1 条失败，即缺陷未被改动；`complex` 48.6 分钟 `timeout`，
   停在第 3 轮 `planning`，交付事实 0 改动。因此 L1/L2 的写盘轮证据**只剩 risky 一场**：
   若出现 ≥1，则 L2/L3 分支第一次在真机上可达，P0-A04/A07 才谈得上真机证据；若仍为 0，
   结论是「计划校验不再是拦点，但模型在写盘前还需要更强的承接」，属下一批次范围，
   不在本次宣布通过。

run5 对第 9 条的**正面回答**：`writeStepRounds=1`——normal 第 2 轮被接受的计划是
`fs.writeFile ×2 + shell.run ×3`，写盘步骤首次完整通过计划闸门进到执行。计划校验这条链
（§4 第 3~8 条）在 `0060e55` 之后确实通了。但写盘轮一出现，下游三个环节各自的缺陷立刻显形：

### 4.1 run5 四缺陷：执行侧、决策侧、证据侧各一处，加一条留痕造假

四条全部红测试先行、`3e1a4c2` 一次修复、`npm run verify` 全绿；run6 批（normal ×4 + complex ×1，
批内构建推进到 `3ff547a`）在修复后的构建上逐条复验——#61/#60/#62 通过、#59 修复文本兑现、
复验中新拍计划侧尾巴 #63/#63b 并当场修掉，逐条对账见 §2.4 与 [run6d README](run6d-fixproof/README.md)。
未闭合的只剩「模型按指引带 overwrite 重写 → 真完成」，缺口定性见 §6 第 12 条。

**#59 执行侧：schema 承诺的 overwrite 语义没兑现。** 协议工具表与 schema 都教模型
「改已有文件必须 `overwrite:true` 并附当时读到的 sha256」（`contracts.ts:250-261`、
`protocol.ts:754-758`），执行器却是无条件 O_EXCL 新建，两个参数被静默忽略——守协议的模型
同样吃裸 `EEXIST`。run5 normal 的失败步骤连 overwrite 都没带，是双重的错：模型没守协议
（错误文本也没告诉它下一步），执行器对守协议的也拦。修法：`overwrite:true` 委派
`overwriteFile` 的哈希核对 + 同目录临时文件原子替换；拒绝文本直接写明
「先 fs.readFile 取 sha256，带 overwrite+expectedHash 重发」。

**#60 决策侧：修复轮被误分类拦死。** EEXIST 经 `errorCode()` 兜底成 `TOOL_ERROR`，
而 `TOOL_ERROR` 在 `ENVIRONMENT_ERROR_CODES` 里 → 诊断 environment → GDC 硬
`WAIT_USER 执行通道或模型源不满足，需要调整配置后重试`。探针两次「继续修复」都被收下
（`repairs:[true,true]`），但每一拍决策照样 WAIT_USER——第 3 轮永远开不出来。决策序列
`REANALYZE → WAIT_USER×3` 就是完整签名。修法：`TOOL_ERROR` 摘出环境集合（真环境故障有
PLUGIN/ADAPTER/MODEL/SESSION_UNAVAILABLE 具名码）→ 落 implementation → REPAIR 开新轮。

**#61 证据侧：基线测试冒充验证 → 假完成（本批最重）。** complex 第 1 轮按协议做只读摸底
（`fs.tree + fs.readFile×4 + test.run 基线`，计划正文明写「下一轮凭 sha256 写入」）——
计划诚实合规。错在系统：`goalContractFromPlan` 在没有任务绑定目标时把第 1 轮的轮级完成条件
当契约唯一标准；`evidenceFromReport` 把基线 `test.run` 通过算成 `TEST_RESULT PASSED` →
标准 MET → `COMPLETE:执行、验证和目标标准均已满足`，写盘的第 2 轮根本没开（第 2.2 节那列
「completed＝假完成」）。修法：零改动轮的结果型 PASS 降级 UNKNOWN（失败仍 FAILED）→
UNVERIFIED → PARTIAL → 走决策层既有「开下一轮补证据」分支；复验轮的零改动重跑不会冲掉
早前写盘轮的 PASSED（多轮合并仍 any-PASSED→MET）。**risky 是反面对照组**：同样只读摸底
但没有 test.run，证据全缺 → 决策正确停在 REANALYZE——机理正反两向都拿到真机样本。
这条是 run1 假完成旁路（`b029333` 收口）之后的**第二种假完成形态**：上次是验证自述造假，
这次是证据源头造假。

**#62 留痕：跳过理由谎称写入。** complex 的只读计划（写盘 0）因主族 `test`、6 步 >5 落进
`assessCollaborationRisk` 的 L1 兜底档，而 `shouldReviewPlan` L1 分支的 skippedReason 是
写死模板「L1 小范围写入且验收条件已写明」——写盘 0 被留痕成「有写入」，跳过依据不可核对
（ADR 0012 第 3 条）。修法：插值真实 `risk.reasons`，与 L0 分支同一写法。

run5 不能回答的：risky 的删除/迁移计划死在第 2 轮规划期（CDP 连续 7 次读数超时，§6 第 9 条），
L3 的 `fs.remove` 计划仍未面世，P0-A04/A07 的真机正向样本继续缺。

## 5. P0-A01…A12 判定表

「自动化」列是 `npm run verify` 里在跑的具名用例；「真机」列只写已经采到的读数，未采到不粉饰。

| 编号 | 项目 | 自动化 | 真机 | 判定 |
| --- | --- | --- | --- | --- |
| P0-A01 | 简单任务不进无必要的完整评审 | `check-review-trigger` #1、`check-plan-review` #8、`check-collab-budget` #2 | run1/2/3a 全部 `reviewProgressEvents=0` 且跳过原因可读 | **通过** |
| P0-A02 | 普通任务适度分析 + 必要验证 | `check-plan-review` #9、`check-exec-review` #1/#2 | run5/run6d normal 写盘计划两次被接受（`writeStepRounds=1`×2）；写失败后验证拒绝按完成收尾、修复轮真机开出来（run6d）；runF3 正向链闭合——新文件一次写对、7 步全成 0 败、独立复跑红转绿、`goal.fit` MET、`completed`（[run-F3](run-f3-success/README.md)） | **通过**（失败修复侧与成功交付侧都有真机正向样本） |
| P0-A03 | 复杂任务保留深度分析与必要设计 | `check-plan-review` #10/#24、`check-collab-budget` #1 | run6d complex 只读摸底轮 6 步全成、决策正确 PARTIAL 开新轮（run5 同场假完成已不复现）；runF3 补了带写盘的成功交付链（单模块 L1，`fs.mkdir+fs.writeFile+diagnostics+test.run`） | **部分**（摸底轮与写盘成功链已复验；L2 多文件写盘样本仍缺，归 P1 采集） |
| P0-A04 | 真实分歧能触发辩论 | `check-plan-review` #14/#24、`check-plan-debate` #3、`check-review-trigger` #4 | **已有正向样本**：[run-f1f2-deep](run-f1f2-deep/README.md) 设计任务 `kind=design` → `risk=L3` → 主导模型五段给出 3 条真辩题（`config.seed.topics` 逐字一致）→ `plan.debated status=completed`（`rounds=1/maxRounds=3`，如实记「超出时间预算（300 秒）」）→ 结论以 `model.decision.snapshot` 进入本轮决策；run1~run5 的 `debatesCompleted=0` 已由 #76/#77/#78/#79/#80 批修打通 | **通过**（单源兼任四角色，未补模型；深度受 300 秒预算限制，见 run README §4） |
| P0-A05 | 无真实分歧不触发辩论 | `check-plan-review` #15/#16/#22、`check-plan-debate` #4 | run2/3a 每场 `debatesSkipped` = 计划轮数，原因点名「未进入方案评审」；run5 全部跳过带 factors | **通过** |
| P0-A06 | 低风险且验证通过不强制模型审核 | `check-exec-review` #1/#2、`check-collab-budget` #3 | run2 simple 3 次 / normal 4 次全 `modelSkipped`；run5 normal 写失败轮模型审核真调用、L0 轮照旧跳过——两侧都按风险走 | **通过** |
| P0-A07 | 高风险必要独立审核仍在 | `check-exec-review` #4/#5/#7 + 新增 3 例等待语义、`check-collab-budget` #3 | [run-f1f2-deep](run-f1f2-deep/README.md) L3 计划获批后执行，`review.ready` 落 `backend=rules`，原因写明「独立评审没有完成（评审超时）」，随后 `cycle.decision.created(REPAIR)` 与 `review.disposition(accepted, repairRoundId)` 齐备——触发与并入唯一决策已真机成立，缺的只是模型层真返回：`review.ts` 的 90 秒总墙钟把活跃评审掐死（同模型一份陈述跑约 4 分钟），已改「静默 120 秒 + 总量 420 秒」的流式等待（#81）；修后复采因复验途中主进程被重建热重启而中止，未取到样本（README §3） | **部分**（触发链与降级可解释已真机验证；等待语义改动只有单测背书，`backend=model` 正向样本未采到） |
| P0-A08 | 审核发现问题能形成可执行修复 | `check-exec-review` #10/#12、`check-repair-loop`、`check-review-closure` | run6d normal 模型审核第二次真机真调用、verdict「需修复」点名写失败；修复轮真机连开三轮（#60 复验通过）；「按审核意见修到完成」正向链未闭合（对端模型未按指引重写，§6 第 12 条） | **部分**（审核→修复轮已真机闭环；修到完成缺） |
| P0-A09 | 验证失败不得直接判完成 | `check-unified-decision` #1/#9、`check-protocol` #38~#46、`check-task-fault` | run1 旁路由 `b029333` 收口；run5 complex 第二种假完成（#61）由 `3e1a4c2` 修复；run6d complex 同提示词复验：只读摸底轮判 PARTIAL 开新轮，五场无一假完成 | **通过**（两种假完成形态都已真机修复并复验） |
| P0-A10 | 自动续轮服从统一 Cycle Decision | `check-unified-decision` #2/#3/#4/#8 | run3a 四步决策链逐条带 `reason`；run5 normal 暴露误分类拦死修复轮（#60，已修）；run5 risky REANALYZE 留痕正确 | **通过**（出口唯一性成立；#60 属输入误分类，不在本条范围） |
| P0-A11 | 用户暂停/取消不被自动执行覆盖 | `check-unified-decision` #10 | `v4-p1-m3-2` events.after-stop + `verify-p0-4-pause-checkpoint-cdp.mjs` | **通过** |
| P0-A12 | 预算耗尽正确暂停并允许追加恢复 | `check-task-budget` | `v4-p1-m3-3-20261128` 真机 | **通过** |

## 6. 未覆盖项与已知观测缺口

1. **十项任务集（§10.2）没跑全。** run1~run5 只覆盖 1 只读理解、2/3 单/多文件修改、6 高风险、
   以及部分 8 通道故障（run3a normal、run5 risky 两次 CDP 超时中断）。缺 5 架构方案比较、
   7 真实设计分歧、9 中途改目标、10 长任务暂停恢复。5 与 7 恰好是 Deep 路径的两个入口，
   也就是 A04/A07 此前的缺口来源——7 已在 2026-11-29 的 [run-f1f2-deep](run-f1f2-deep/README.md) 采到
   （设计任务 → L3 → 真辩题 → 辩论完成），5 与 9、10 仍缺。
2. **归档里现在有一场完成的辩论了。** 整改前是「按设置关闭了辩论」，中期是「L0/L1 不进评审」，
   两者都让 `plan.debated` 一直是 skipped；2026-11-29 的 [run-f1f2-deep](run-f1f2-deep/README.md) 用
   `kind=design` 的任务形状把 L3 逼出来，拿到 `status=completed` 与三条模型给出的辩题，A04 因此转「通过」。
   仍要说清边界：那一场只跑到 1/3 轮（预算 300 秒 vs 单源一份陈述约 4 分钟），
   「多轮真交锋」的深度样本还没有，归 P1 与无人值守长跑一起采。
3. **模型调用次数与 token 没有任务级记账。** `BudgetUsage.modelCalls` 现网为 null（归 A08 待办），
   本文所有次数都由事件推导，能说明「谁被调了」，不能说明「花了多少 token」。
4. **`plan.debated` 只有一个发射点**（orchestrator.ts 的 `plan.debated` emit），带的是
   `debate.skippedReason` 文案，不带结构化的 `riskLevel` / `evidenceRefs`。
   跳过与否能读，但「因为 L0 跳过」和「因为用户 off 跳过」在事件层没法按字段筛，只能读文案。
   属可观测性缺口，不影响 ADR 0012 第 3 条（要求「留下可读记录」）的达成。
5. **run3a 的 normal 中断**：探针在 `Runtime.evaluate` 上用 20 s 默认超时，事件流涨到 286 条后一次读超时
   直接把整批抛出。已改为读 90 s × 3 次重试、写操作只发一次、连续 5 次读不到才判 `channel-fault`，
   并加 `process.on('exit')` 落盘（见 `9d78aa4`）。探针容错与 App 重启是 run4 与 run3a 的唯一差异。
6. **渲染层 `Render frame was disposed` 刷屏是热重载遗留问题**：run3a 那台 dev 实例主进程日志刷了近万条
   （见 [run3a README](run3a-simple-normal/README.md) 「采集环境的一个已知事实」），
   根因是改 `src/**` 后渲染层重载、主进程还握着旧 frame。探针读数走 `invoke`，事件计数不受影响，
   但这条推送丢失未单独立项排查。run4 起 App 重启、采集期间不再碰源码，该实例日志（`/tmp/tf-run4-dev.log`，
   截至 simple+normal 两场共 56 行）里 `Render frame was disposed` **一次都没有**——
   热重载路径上的 webContents 引用问题仍然没修，只是本批绕开了。
   那份日志里唯一的两条 error 是 `Error occurred in handler for 'task:resume-repair'`，
   内容正是第 7 条那句「这一轮已经完成全部检查，不需要继续修复」，即探针自己点出来的，与渲染层丢帧无关。
7. **探针在 `report_pending` 上不会用「换手段再来一轮」，所以 `stalled` 是探针的停表、不是产品的死点。**
   `task-continue.ts:7-10` 写得很清楚：GDC 判 `stop_and_wait` 落在 `report_pending`，那里
   「继续修复」会先过 `verificationIsComplete`——四类检查全过但目标仍有未满足标准时当场抛
   「这一轮已经完成全部检查，不需要继续修复」（`orchestrator.ts:1118`），另两个出口都是收尾，
   剩下的活路是人点「按你说的换个做法再来」。探针只在 `awaiting_next_round` 点这颗按钮
   （`p0-path-compare-live.mjs:435-441`），所以在 `report_pending` 上它只会把轮询次数耗完记成 `stalled`。
   run3a 的 simple 与 run4 的 simple 就是这个形状：`重判定 verified=false` → `继续修复` 被拒 →
   停在 `report_pending`。**这条恰好是 `b029333`（重判定再过一次目标契约）封掉假完成旁路后应有的行为**。
   那颗活路按钮本身不需要本批再证一次：M3-4b 的验收已在 `report_pending` 上真机验过
   ——入口渲染=true、同组四颗按钮齐全、点下去开出第 2 轮（`inputType=user_continue`、
   用户原话逐字进请求文本、预算门禁回执 `轮数 1/20` 通过），见
   [上一里程碑的 EVIDENCE](../v4-p1-m3-4-20261128/EVIDENCE.md) 第 120~160 行与 `b-exit-visible-in-ui`。
   本批缺的只是探针没去点它（`stalled` 是探针的停表），不是「按钮能不能用」没验过。
8. **读码另发现一处未触发的缺陷（已立单修）**：`plan-review.ts:266` 的
   `if (writes.length >= 3 || steps.length >= 9)` 让一份**纯只读**的 9 步计划直接判 L2，
   而 `gate.family === 'code.read' → L0` 那条写在它后面（`:274`）永远够不着。
   这一条不只是读码：用 `out-test/main/engineering/plan-review.js` 直接调用测过——
   只读 8 步 `L0 / review=false / debate=false`，只读 9 步与 12 步都是
   `L2 / review=true / debate=true`，理由文案自己写着「写入 0 / 共 9 步」，
   而同一份计划的 `checkPlanCapabilities` 返回 `family=code.read, missing=[]`。
   后果是「很大的只读检索任务」被步数抬进评审并允许辩论——正是任务书 §3.2
   「不得仅凭步骤数量决定是否辩论或审核」禁止的形状。测试没盖住它的原因很具体：
   `check-plan-review.mjs:66-68` 的 `longReadOnlyPlan` 只有 **8** 步，卡在阈值下方，
   于是那条「长只读计划风险仍 L0」的断言一直在空转。
   本批四场的被接受计划最多 6~7 步（run3a simple 各轮 2/5/2/6 步、run1 risky 7 步），
   所以真机上**没采到这个现象**，它是实测出来的潜在缺陷，已修（`0060e55`，见 ADR 0012 第 4 条补记落款）。

9. **run5 risky 的通道死亡是探针侧 CDP 读数超时，不是流程判错。** 任务在第 2 轮 `planning`
   期间，探针对 `getTask` / `getTaskEvents` 连续 7 次读数超时（读超时已放到 120 s），按预案
   记 `channelFaults` 后以 timeout 退出，事件档案 92 条无损落盘。`taskStatus` 最后停在
   `planning`、`terminalError` 为 null——App 侧任务没有报错，是 CDP 通道先断。
   同一构建下 normal/complex 两场通道全程正常，无法归因到被测代码；run6 起 App 已重启，
   若复现再立项排查。

10. **run5 的 dev 实例继续刷 `Render frame was disposed` 噪音**（第 6 条同款遗留问题，
    本批没有改源码触发热重载，日志仍上万条），探针计数不受影响。采集期间不碰源码的纪律
    run5 是遵守了的，说明这条噪音与热重载无关、是更早就存在的问题，仍未立项。

11. **「模型通道静默 → App CDP 楔死」已三次成对出现，未立项排查。** run5 risky（第 2 轮
    规划期 7 次 CDP 读数超时，第 9 条）→ run6b 场后（对 `1+1` 的 `Runtime.evaluate` 都无响应，
    实例日志 `Render frame was disposed` 3816 条）→ run6d complex（第 2 轮 `round.peer` 起流
    250 秒后仅一条 `round.delta`，随后全部读数超时，噪音 14612 条；同批健康实例为 0 条）。
    共同形状：任务停在 `planning`、模型源先没声、CDP 随后楔死、重启实例即恢复。
    采集纪律（不碰源码、逐场重启）已把影响限制在一次重启；根因排查留待复现条件更明确时立项。

12. **对端模型侧的两个边界，系统侧验收不覆盖。** 其一，模型爱在步骤上回吐协议外键
    （run4：`title/expected/checkType/dynamic`；run6：`category`；run6c：`why/expectedExitCode/
    createDirs` + 数字 id）——每轮组合都不同，逐键打地鼠不可穷尽，`3ff547a` 的治理原则
    （删掉不改变任何一步会执行什么才删；执行意图键照旧拒绝）把这类拒绝的成本压回单轮。
    其二，run6d normal 里模型收到可执行报错与审核点名后**不再产出写盘计划**（指引不服从）；
    同一对端在 run5/run6d 都能产出写盘计划，说明是能力方差不是能力缺失。
    **2026-11-29 收尾批更新**：「写成功 → 验证通过 → 完成」的正向链已在
    [run-F3](run-f3-success/README.md) 闭合——同对端模型在纯新文件场景一次写对走完全链；
    本条的方差边界收窄为「既有文件编辑场景的指引服从」，不再覆盖成功交付链本身。

13. **runF3 的三条现场观察**（详见 [run-F3 README](run-f3-success/README.md)）：完成收口走的是
    探针的 `recheckVerification`（重判定路径按设计只重算本轮、不发周期决策事件），autoContinue 的
    COMPLETE→finish_completed 自动收口仍未采样，归 P1-01 长跑；`approvePlan` 一次 CDP 回包丢失
    （主进程已收到，`sendOnce` 设计覆盖）；模型审核在 L1 即真调用（与 A06 的 run5 normal 现场一致），
    A07 要的「被接受的 L3 计划」独立审核正向样本在 F2 设计任务上采到了**触发**、没采到**返回**：
    审核层原来只有一个 90 秒总墙钟，慢模型的完整评审必然被掐死并降级为规则版（缺陷 #81，
    已改「连续静默 120 秒 / 总量 420 秒」的流式等待），修后复验记在
    [run-f1f2-deep README §3](run-f1f2-deep/README.md)。

## 7. 复算方法

```bash
# 采集（需先 npm run dev:local，CDP 9333；run5 起逐场单独跑，避免长跑被命令超时腰斩）
P0_COMPARE_DIR=../docs/delivery/verification/evidence/v4-p0-flow-20261128/run6-fixproof \
P0_COMPARE_WS=/tmp/tf-v4-p0-compare-run6 P0_READ_TIMEOUT_MS=120000 P0_STALL_POLLS=140 \
node scripts/p0-path-compare-live.mjs normal

# 旧批次没有 plan.invalid / writeStepRounds 字段，按事件复算：
node -e 'const fs=require("fs");const M=new Set(["fs.writeFile","fs.edit","fs.remove","fs.mkdir","fs.rename","fs.move"]);
for(const f of process.argv.slice(1)){const e=JSON.parse(fs.readFileSync(f,"utf8")).events??[];
console.log(f,"invalid="+e.filter(x=>x.type==="plan.invalid").length,
"写盘轮="+e.filter(x=>x.type==="plan.ready"&&(x.plan?.steps||[]).some(s=>M.has(s.tool))).length)}' \
run1-pre-cyclefix/*.events.json run2-simple-normal/*.events.json run3a-simple-normal/*.events.json
```

每场目录里的 `<场景>.json` 是该场的完整推导计数，`<场景>.events.json` 是原始事件流；
文档里任何数字都能从这两份文件复算，不接受只有结论文字的证据。

### 7.1 别名计数到底怎么来的（这段是为了纠正一个被引用错的数字）

`src/shared/protocol.ts` 的 `TOOL_ALIASES` 上方写着「`shell.exec` 24 处、`proc.exec` 9 处、
`fs.listDir` 4 处、`fs.read` 36 处」。这个口径是**对整份 events 文件做转义子串计数**，
它偏大，原因有两条：`round.delta` 与 `round.answer` 成对出现且这一批里每条 delta 就是整段快照
（同一段文本被数两遍），`log` / 快照类事件还会把计划正文再抄一遍。

按「模型自己写出来的那段报文」重数——只取 `round.answer.text` 里的 `"tool": "<名字>"`：

| 名字 | run2 `normal` | run2 `simple` | 说明 |
| --- | --- | --- | --- |
| `shell.exec` | 8 | 4 | 每轮草稿里都在用，是真名 `shell.run` 的同义写法 |
| `proc.exec` | 3 | 0 | 同样映射到 `shell.run` |
| `fs.listDir` | 1 | 0 | → `fs.list` |
| `fs.read` | 0 | 9 | → `fs.readFile`，简单场景的高频写法 |
| `fs.writeFile` | 3 | 0 | **真名，且只出现在草稿里**——写盘意图确实发出过，从未进被接受的计划 |
| `fs.readFile` | 11 | 3 | 真名 |

结论没变、且比原注释更强：**模型在 `normal` 场景草稿里写了 3 次 `fs.writeFile`，但被接受的
四份计划里一次写盘步骤都没有**（第 4 节那条链）。要改的是注释里的数字口径，不是别名表本身——
每一条映射都能在 `round.answer` 里指认到原文，这满足「新增条目要能指出真机上模型确实这么写过」那条要求。
