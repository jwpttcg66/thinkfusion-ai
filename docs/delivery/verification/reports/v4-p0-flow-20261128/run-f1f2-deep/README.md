# run-f1f2-deep：Deep 路径（设计任务 → L3 → 辩论 → 审批 → 执行 → 独立审核）真机档案

探针：`desktop-agent-macos/scripts/p0-f1f2-deep-live.mjs`
任务：`ef509c2f-efba-4cd6-9b87-d887d33b4c0f`（工作区 `$(mktemp -d)/tf-v4-p0-f12` 夹具工程，权限档 `workspace-write`）
数据目录：默认 `~/Library/Application Support/thinkfusion-ai`（AGENTS.md §10.2，未设 `THINKFUSION_USER_DATA`）
参与源：设置里勾选的 1 个远程 API 模型 `超算 · GLM-5.3-Flash`。**没有补模型**——按 2026-11-29 用户裁决（AGENTS.md §9.1），
缺的角色由同一源兼任并如实标注，本场 lead/architect/challenger/reviewer 四个角色全部由这一个源承担。

时间一律 UTC，括号内为本地（+8）时钟。

## 1. F1（P0-A04）判定：通过

判据：`plan.kind=design` 把风险抬到 L3 → 五段方案评审产出**真辩题**（来源是主导模型的五段【辩题】段，不是模板造题）
→ 辩论引擎跑到 `completed` → 结论以快照形式进入本轮决策与审批依据。

| 时刻(UTC) | 读数 | 证据 |
| --- | --- | --- |
| 12:08:05 | `plan.ready`：`kind=design`、9 步、`concerns` 带三条待裁定分歧 | `f1-plan-debated.json` 同轮计划 |
| 12:08:07 | `model.participation.selected`：`risk=L3`、`debate=required`、`modelReview=required`；1 个参与者，`roles=[lead,architect,challenger,reviewer]`，理由尾串「可用源少于角色数，同一源兼任 architect+challenger+reviewer」 | `f1-participation-selected.json` |
| 12:11:27 | 五段结论落地并给出 **3 条辩题**（`plan.review.progress`「五段结论已出，主导模型指定 3 个辩题」）。主导模型撰写五段的过程连续静默看门狗计时，超过旧 120 秒硬墙钟仍在写 | `f1-plan-review-bridge.json`、`all-events.json` |
| 12:11:27 → 12:16:27 | 辩论会话 `8dbded35-8ef8-430c-a15c-5b6af9f70f0f` 跑第 1 轮：单源分饰反方，产出 5089 字反方陈述（input 8088 / output 19441 tokens） | `f1-debate-engine-record.json` |
| 12:18:14 | `plan.debated`：`status=completed`、`rounds=1`、`maxRounds=3`、`roundsReason=超出时间预算（300 秒），停在 1 轮`；`topics` 三条与引擎 `config.seed.topics` 逐字一致；`leadSummary` 1996 字、`summary` 2584 字 | `f1-plan-debated.json` |
| 12:18:14 | `model.decision.snapshot`：`conclusion` 即五段【结论】原文，`status=accepted`，与 `plan.debated.contributionSnapshot`（`cs:…:1795954694105`）互链 | `f1-plan-debated.json` |
| 12:18:15 | 审批门开→批准→`executing`（间隔 1 秒，无「已过期」拒绝）；随后 `step.approval` 高风险步骤自动放行 | `all-events.json` |

要点：
- 辩题来源可核对——引擎 `config.seed.topics` 是从主导模型五段的【辩题】段解析出来的（`index.ts planDebateBriefFromSummary`），
  代码里不存在模板造题路径；`leadSummary` 非空 + `topics` 非空即为「模型给题」的证据。
- #78 在这场的表现：辩论预算 300 秒到点（12:16:27）后，等待链没有拿「运行中」的半场记录去开门，而是等到引擎把在途那一轮写完
  （12:18:14 出门，多给了 107 秒），落库时 `status=completed` 且带明确停表原因。
- #76 的表现：五段汇总在 120 秒以后仍在写（`plan.review.progress` 连续到 200 秒+），没有被旧硬墙钟掐死；
  本场没有再出现「主导模型没写结论 → 评审只能跳过」。

## 2. F2（P0-A07）判定：本场未通过，已定位为审核层缺陷 #81

`fresh-8/f2-review-and-decision.json` 的读数：

| 时刻(UTC) | 读数 |
| --- | --- |
| 12:19:50 | `cycle.stage.started REVIEW`、`report.ready`（6 步启动、5 完成、1 失败：`git status --short` 在无 git 的夹具目录退出码 128） |
| 12:21:21 | `review.ready`：**`backend=rules`**，`verdict=独立评审没有完成（评审超时），已退回规则版…`，`modelReview.model=false` |
| 12:21:22 | `cycle.decision.created`：`REPAIR / open_next_round`、`requiresUser=false` |
| 12:21:22 | `review.disposition`：`rules-fallback:issue:shell.run 执行失败…` → `accepted`，带 `repairRoundId` |

链路的形状是对的（审核 → 唯一决策 → 处置并入下一轮），但 **A07 要的是「独立模型审核真调用」**：
`review.ts:738` 的 `Promise.race` 与 `index.ts:6343` 的 `reviewer.ask({timeoutMs: 90_000})` 都是 90 秒总墙钟，
而本场同一个模型光写一份辩方陈述就吐了 19441 token、跑了约 4 分钟。也就是说在 L3 设计任务上，
模型审核**必然**超时降级，正向样本永远采不到——不是触发逻辑的问题（`modelReview=required` 已判定要审、也确实发起了调用），
是等待语义把它掐死了。

修复（#81，随本场档案同批入库）：`review.ts` 新增 `collectReviewStream`，与 #76 同语义——
流还在动就续表，连续静默满 `REVIEW_IDLE_MS`(120s) 或总量满 `REVIEW_MAX_MS`(420s) 才停；
半份评审不冒充完整结论（仍按「本次没审成」降级，原因写进 `reviewSkippedReason`）；
外层 race 退为兜底 `REVIEW_MAX_MS+30s`。回归在 `scripts/check-exec-review.mjs` 的三条新用例（活跃流不被掐断 / 静默到点抛原因 / 总上限仍停表）。

复验见 §3。

## 3. fresh-9：修后复验（已中止，A07 仍为「部分」）

App 以修后构建重启（`out/main/index.js` 含 `collectReviewStream`），第 8 轮计划由重启后的恢复链路自动续跑，
12:31:05 `plan.ready` → 12:34:26 仍在写五段（>120 秒活跃流，再次印证 #76）。
判据本是 `review.ready.backend=model` → `review.disposition` → `cycle.decision.created` 三者齐备。

**这场复验的读数无效，且已按用户指示中止**，原因记录在此以免下次再踩：12:34:34 我为 #81 出的构建
重写了 `out/main/index.js`，electron-vite 随即重启主进程，正在跑的五段流随之作废——事件停在一个 `waiting`
心跳上，既不报错也不出结论。重启后第 8 轮的审批窗又因为 #80 的口径（`approvalOpenedAt` 缺省回退
`createdAt`，12:31:05 + 10 分钟）在 12:41 关掉，任务无法合规续跑，只能取消。**结论：#81 的修复本身有
单元测试背书（24/24），但它「在真机上不再掐死活跃流」这句话目前没有证据**，A07 因此保持「部分」。
要采这个样本，必须等一次干净重启之后再提交新任务，而不是给在途任务热更新构建。

## 4. 已知边界与不是缺陷的说明

1. **辩论只跑了 1/3 轮**。`planReviewBudget` 总预算 300 秒，单源一份陈述就要 3~4 分钟，
   规划轮次（`planReviewRounds` 给到 3）在这类模型上跑不满。引擎如实记了停表原因，没有伪造成「分歧已收敛」
   （`plan.review.bridge` 明确写着「第 1 轮表态结束：仍有 0 条争议未解决 → 进入第 2 轮质疑」，随后被预算截住）。
   预算取值属 Deep 路径效果调优，不在 P0 收口范围内，留待 P1 与无人值守时长一起评估。
2. **`plan.invalid` 的 `onFailure`/`fallback` 拒绝不是新缺陷**。12:24:20 那一次是执行意图类未知键，
   `protocol.ts` 的既有裁决写明「删掉等于把模型的话改成必然执行，照旧整份拒绝并念出键名」，
   报错也给了可照做的下一步（写进 note）。本场 7 轮共 1 次判废、0 次与 `contextRequests` 形状相关——
   这正是 #77 的复验读数（整改前同一形状连烧 3 轮）。
3. **本场 3 次 `task.fault.stopped`（03:37、03:42、11:06 UTC）是模型通道静默 120 秒**，落 `interrupted` 后可续跑，
   属通道质量而非流程缺陷；重启后的恢复链路把第 8 轮自主续上了，没有停在死点。
4. **`fresh-7/` 是观察通道故障的假终态**（探针连续 5 次读不到 `getTask` 判 `channel-fault`，读数全 0），
   保留作环境证据，不作为系统结论。
5. 探针自身的读数走 CDP `Runtime.evaluate`（90 s × 3 次重试、写操作只发一次），
   keeper 与监视器都改成「每次轮询新建一条一次性 CDP 连接 + 每分钟心跳」，
   长连接静默死亡不再被误读成任务停滞。

## 5. 档案索引

| 文件 | 内容 |
| --- | --- |
| `f1-plan-debated.json` | `plan.debated` 全量事件（topics / leadSummary / rounds / 快照） |
| `f1-participation-selected.json` | `model.participation.selected`（L3、四角色同源兼任标注） |
| `f1-debate-engine-record.json` | 辩论引擎记录（`config.seed.topics`、单源计划、`stopReason`、轮内消息与 token 用量） |
| `f1-plan-review-bridge.json` | 评审阶段跃迁留痕 |
| `f2-review-and-decision.json` | `review.ready` / `cycle.decision.created` / `review.disposition` / `report.ready` |
| `all-events.json` | 该任务全部事件（195 条，截至 12:20 UTC 快照） |
| `fresh-7/` | 观察通道故障导致的假 `channel-fault` 记录 |
| `fresh-9/` | 修后复验（探针输出 `f1f2-record.json` / `f1f2-events.json`） |
| `../attempt*`、`f1f2-*.attempt3-lead-timeout.json` | 整改前的三份缺陷现场（五段硬墙钟、辩论截断、参与单角色） |
