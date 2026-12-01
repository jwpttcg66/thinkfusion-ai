# run3a：整改后首轮采集（simple 完成，normal 中断）

- 被测构建：`v4/p0-flow-simplify@0acd761` —— 含 fix #3（工具别名按真名接住并留痕）与
  fix #4（步骤上的注释键 / 运行态回声键不再顶掉整份计划，未知键报错改成可照着做的中文）。
- App 起法：`npm run dev:local`（CDP 9333，**默认数据目录**，AGENTS.md §10.2），主进程 01:26:04 启动，
  在 `0acd761`（01:25:52）之后，所以读数对应的就是这份代码。
- 采集命令：
  `P0_COMPARE_DIR=../docs/delivery/verification/evidence/v4-p0-flow-20261128/run3a-simple-normal P0_STALL_POLLS=140 node scripts/p0-path-compare-live.mjs simple normal`
- 批次状态：**不完整**。`simple` 跑完（1458.7 s 后判 stalled），`normal` 读到 286 条事件时探针抛出
  `Error: CDP timeout after 20000ms: Runtime.evaluate`（`scripts/lib/cdp.mjs:81` 的 20 秒默认值），
  进程退出码 1；`compare.json` 在脚本最后一行才写，所以整批没有汇总文件，只剩
  `simple.json` 与 `simple.events.json`。这一场中断本身催生了 run4 的采集脚本整改（见下）。

## simple（只读，L0）读数

| 项 | run2（整改前） | run3a（fix #3/#4 后） |
| --- | --- | --- |
| 事件总数 | 207 | 286 |
| 墙钟 | 989.3 s | 1458.7 s |
| 计划轮次 | 3 | 4 |
| `plan.invalid` | 2 | **1** |
| 机械修正 `log` | 0 | **2 条、含 9 次改名**（`fs.read → fs.readFile`） |
| 步骤执行 | 9 起 9 成 | 15 起 15 成 0 败 |
| 执行后审核 | 全 `rules` | 4 次全 `rules`，**模型审核 0 次 / 跳过 4 次**，每次都带 `factors` |
| 辩论 | 全跳过 | 4 次全跳过，理由同一句 L0 说明 |
| 停在哪 | stalled（`planning`），人工介入 3（放行计划 3） | stalled（`report_pending`），人工介入 8（放行计划 4 + 重判定 2 + 继续修复 2） |
| 交付事实 | 夹具 0 改动 | 夹具 0 改动、`npm test` 退出码 0（3 用例 0 失败）——只读场景本就不该改文件 |

那 1 次 `plan.invalid` 的正文已经是新文案，能照着改：
「steps.6.args.oldString：Required；…步骤里多出的字段（changes）不在计划协议里：要补充说明就写进
note；optional / skipIfMissing 这类「这一步可以不做」执行器没有对应概念，删掉它；步骤里多出的字段
（condition）…」——run2 里同一位置只会说一句「计划里出现了不受支持的工具名」。

## 这一批能证明什么

- **P0-A05（无分歧不辩论）**：4 条 `plan.debated` 全 `skipped`，理由原样写着
  「auto：L0（只读/观察类计划）……未进入方案评审，也没有为评审额外读取工程上下文」，
  且 `eco.prepared=0`——低风险不再白读工作区。
- **P0-A06（低风险且验证通过不强制模型审核）**：`review.ready` 的 `backend=rules`、
  `modelReview.model=false`，`factors` 逐项列出依据（`risk=L0 / policy.modelReview=on_demand /
  verification=passed / ruleIssues=0 / changedFiles=0 / changedLines=0 / gate.missing=0`），
  `reviewSkippedReason` 同时写明「权限检查、必要的安全检查、基本计划校验、关键验收条件检查与
  执行结果验证照常执行」——即 ADR 0012 里 `off` 也不关的那五项。
- **P0-A09（验证失败/目标不一致不得直接判完成）**：`recheckVerification` 两次拒绝按「验证完成」收尾，
  正文是「本轮验证按新口径成立……但目标契约仍有 1 条强制标准未满足或未验证（未验证）：不按
  「验证完成」收尾。要么「按当前环境继续修复」……要么「接受未验证」……重判定不替你做这个决定」。
  这是 `b029333`（重判定再过一次目标契约）那条假完成旁路被封在真机上的直接证据。
- **计划校验链的整改有效**：改名与注释键都被接住并留痕，同一场景的 `plan.invalid` 从 2 降到 1。

## 这一批不能证明什么

- **P0-A04（真实分歧仍能触发辩论）、P0-A07（高风险独立审核）仍无真机证据**：simple 场景是只读 L0，
  按新规则本就不该辩论；能触发它们的是带写操作/删除的 `complex`、`risky`，本批没跑到。
- 调用次数是否整体下降也不能只凭这一场下结论：`simple` 的墙钟反而比 run2 长（1458.7 s vs 989.3 s），
  原因是两场停在不同的地方——run2 停在 `planning`（3 轮、9 步、没走到报告），
  run3a 走到了 `report_pending`（4 轮、15 步、并触发 2 次重判定 + 2 次继续修复）。
  跑得更远当然花得更多，直接比时间会得出反向结论——所以必须凑齐四类场景同一批对照。
- `stalled` 不等于任务失败：`lastTaskStatus=report_pending`，GDC 停在 `WAIT_USER`
  （连续无进展第 2 轮），等的是用户出口，探针不代人做「接受未验证」这个决定。

## 采集环境的一个已知事实（写下来免得后来者误读）

该 dev 实例在主进程日志里刷了近万条
`Error sending from webContents: Render frame was disposed before WebFrameMain could be accessed`
——主进程向渲染层的推送落空（渲染层在源码改动后被重载，主进程还握着旧 frame）。探针读数全走
`invoke`，事件计数不受影响；但这说明 `npm run dev:local` 的热重载路径上有一处 webContents
引用没跟着换，属遗留问题，不在本次 P0 范围内。run4 起重启了 App，让四场都在同一份干净的
渲染层上跑。

## 探针因此做的整改（run4 起生效）

`scripts/p0-path-compare-live.mjs`：状态读数放宽到 `P0_READ_TIMEOUT_MS`（缺省 90 s）并重试 3 次，
放行/回答类调用只发一次（超时可能只是回包丢了，重试会把同一步批两遍），`getTask` 连续 5 次读不到
才把该场判为 `channel-fault`，并且 `compare.json` 改挂 `process.on('exit')`——**任何一场读到通道故障
都只记在案，不再带走整批数据**。
