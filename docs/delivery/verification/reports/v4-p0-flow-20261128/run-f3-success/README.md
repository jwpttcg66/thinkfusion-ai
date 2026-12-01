# run-F3：工程成功交付正向链真机验证（P0-F3）

- 日期：2026-11-29（P0 收尾批次 F1~F4 的第三项，见 [EVIDENCE §6 第 12 条](../EVIDENCE.md)）
- 被测构建：本 worktree `v4/p0-flow-simplify@d1459c1`——源码与已合入 main 的 `634fcaa` 一致
  （其后的 `d1459c1` 仅改文档），即被测代码就是合并进 main 的那一份
- 数据目录：默认 `~/Library/Application Support/thinkfusion-ai`（AGENTS.md §10.2）；
  夹具 `/var/folders/…/T/tf-v4-p0-f3/`，跑前重建
- 探针：`desktop-agent-macos/scripts/p0-f3-success-live.mjs`（独立量：开跑前与跑完各在夹具里
  真跑一遍 `npm test`，并对目录拍内容快照对差集；不抄执行报告的验证结论）
- 证据：`f3-record.json`（判定与计数）、`f3-events.json`（105 条全量事件）、任务 `9eaf669b`

## 要闭合什么

run1~run6 已证到「失败 → 修复 → 按指引重写」（EVIDENCE §4、§6 第 12 条），缺的是链的尾段：
**真实代码变更落盘 → 测试独立复跑通过 → 任务走到 completed（GoalFit 结论）**。
A02 判「部分」的最后一格就是它。

## 场景设计：把「失败」做进夹具，把「成功」做成唯一活路

- `test/math.test.js` 预置且引用尚不存在的 `src/math.mjs`——开跑前 `npm test` 退出码 **1**
  （1 失败）。失败一环是夹具事实，不靠模型发挥；
- 任务只要求**新建** `src/math.mjs` 让测试变绿，全部写盘落在新文件上——绕开 run6d 现场的
  `fs.writeFile` 落已有文件 EEXIST / overwrite 指引不服从陷阱（那是既有文件编辑场景的能力
  方差边界，ADR 0012 补记第 7 条仍然成立，本场景不推翻它）；
- 明令不许改测试文件，成功判据由探针独立复跑给出。

## 判定：五条全绿

| 判据 | 读数 | 依据 |
| --- | --- | --- |
| 终态 completed | `completed`，墙钟 285.7 s，105 事件 | `task.completed`（phase=delivery） |
| 真实代码变更落盘 | **增 1 个文件：`+src/math.mjs`**（改 0 / 删 0，快照差集） | `f3-record.json` `deliverable` |
| 测试独立复跑由红转绿 | 开跑前退出码 1（1 失败）→ 跑完退出码 **0**（2 用例 0 失败） | 探针在夹具里两轮 `npm test` |
| GoalFit 结论 | `goal.fit`：`fit=met / gceFit=MET`，唯一 MUST 标准逐字含「`src/math.mjs` 存在并导出 add/mul；test 未被改；`code.diagnostics` 无 error；`npm test` 退出码 0」，evidenceRefs 落到具体文件与命令 | events `goal.fit` |
| 计划形状合理 | 1 轮 7 步：`fs.list, fs.readFile×2, fs.mkdir, fs.writeFile, code.diagnostics, test.run`——先摸底再写，写后诊断+测试；**7 起 7 成 0 败** | `plan.ready` / `step.*` |

辅助读数：模型审核 **backend=model 真调用 1 次**（issues 0 / needsFix 0——审核无异议放行）；
辩论跳过 1 次，原因 `auto：L1（小范围写入 2 步），验收条件已写明，未进入额外方案评审`
（写入计数已含 `fs.mkdir`，#61 修复后的文案口径）。

人工介入（代用户点的头，全部入册）：计划批准 1（`550bebc0`）、步骤放行 2（`fs.mkdir` risk=write、
`test.run` risk=danger）、`recheckVerification` 1 次（返回 `verified=true`，reasons 里如实带着
「完成检查未齐全：编译、运行未通过/未执行」——夹具是纯 .mjs 无编译步，MUST 标准里写明了这条不适用）。

## 三条如实记录的观察（不在 F3 判定范围内）

1. **完成收口走的是 `recheckVerification`，不是自然 autoContinue。** 事件序列：报告落库 →
   `review.ready`（模型审核通过）→ 任务停 `report_pending` → 探针 3 秒轮询内点了重判定 →
   `goal.contract.updated` + `goal.fit`（MET）→ `task.completed`。autoContinue 的自然完成判定
   （M3-4 E 段那类）没来得及触发。重判定路径（`orchestrator.ts:1211-1277`）按设计是**重算**本轮验证，
   不新开周期，因此本场没有 `cycle.decision.created` / `cycle.snapshot`——这不是缺陷，但意味着
   「自然路径下从 report_pending 自动走到 completed」仍未被本场采样（M3-4 E 段采的是
   REPAIR→open_next_round 的自动续轮，COMPLETE→finish_completed 的自动收口归 P1-01 长跑样本）。
2. **`approvePlan` 的 CDP 回包丢了。** 探针 `sendOnce` 发出后 90 秒超时（渲染层忙于同步渲染大计划），
   但主进程实际已收到——紧随的 `execution.bridge` 与 7 步执行都是放行后的形状。回包丢失、
   主进程已收，正是 `sendOnce`（只发一次）设计要覆盖的形态，无需重发。
3. **模型审核在 L1 上就真调用了**（与 A06 的 run5 normal 现场一致：按风险、变更范围、验证证据
   决定，不是只看 L3）。这不构成 A07 的正向样本——A07 要的是**被接受的 L3 计划**触发独立审核，
   归 F2 的设计任务采集。

## 与 run6d 的关系

同一默认数据目录、同对端模型配置。run6d normal 的写盘失败是 `fs.writeFile` 落**已有文件**；
本场写盘全部落**新文件**，一次写对。两场合起来读：写盘能力在、既有文件编辑场景的指引服从
是方差项（ADR 0012 第 7 条边界不变）；「成功交付正向链」在系统侧各环（计划校验、步骤执行、
模型审核、重判定、GoalFit、完成收口）已可真机走通。
