# run2：越界夹回与 PARTIAL 出口之后、工具名修正之前（simple / normal）

采集时间 2026-11-29 00:24–01:04（`compare.json` 的 `startedAt` / `finishedAt` 为 UTC
16:24:04–17:04:35），代码状态为
`b029333`（PARTIAL 改开下一轮 + 重判定再过目标契约）与 `18d57c1`（数值越界夹回）已生效，
`55d3c97`（工具别名机械修正）**尚未**生效。所以这一轮读的是「流程不再空转」，
但计划校验的第三类病因还留在现场。

- 通道：`超算 · GLM-5.3-Flash`，`executionMode=cloud`，`debateMode=null`（auto 缺省）。
- 探针：`P0_COMPARE_DIR=…/run2-simple-normal node scripts/p0-path-compare-live.mjs simple normal`，
  其余用缺省参数。
- 静默 100 次轮询（3 s × 100 = 5 分钟）即停止观察并记 `stalled`，两条都停在这里；
  `normal` 的最后一条决策是 `stop_and_wait`。
- 交付事实不看执行报告，跑完直接量盘 + 在夹具里真跑 `npm test`。

## 读数

| 场景 | 墙钟 | 事件 | 计划轮 | 通过的计划用了哪些工具 | 方案评审 | 辩论 | 模型审核 | 人工介入 | 磁盘 | 夹具 `npm test` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| simple（只读 L0） | 989 s | 207 | 3 | `fs.list,fs.tree` / `fs.list,fs.tree` / `fs.tree,fs.readFile×4` | 跳过 3 | 完成 0 / 跳过 3 | 调 0 / 跳 3 | 批准计划 3 | 改 0 增 0 删 0，行差 0 | exit 0（3 用例 0 失败） |
| normal（改一个文件 L1） | 1438 s | 270 | 4 | `fs.list,fs.readFile×2` / `fs.readFile,fs.tree` / `fs.readFile` / `fs.readFile,fs.search` | 跳过 4 | 完成 0 / 跳过 4 | 调 0 / 跳 4 | 批准计划 4、重判定 2、继续修复 2 | 改 0 增 0 删 0，行差 0 | **exit 1（3 用例 1 失败）** |

`normal` 的失败断言就是要修的那个 bug：`actual: 3, expected: 2`（`test/wordcount.test.js:6`）——
连续空格仍被算成词。也就是说这一轮**任务没做成**，但流程本身第一次没有替模型宣布成功：
每轮决策都是 `open_next_round`，理由写的是「目标还差证据：1 项未验证」，
第 3 轮升级成 `REPLAN`（未满足标准集合连续 2 轮没变），第 4 轮落到
`WAIT_USER / stop_and_wait`（连续 3 轮没变，停止自动循环等用户决定）。这就是 `b029333` 要的出口。

## 这一轮真正暴露的东西：写操作的计划一条都没通过校验

`normal` 有 5 次 `plan.invalid`，报文的原文只有两类：

1. 三次整份只报「计划里出现了不受支持的工具名」——**一步一句，既不给写错的名字也不给真名**；
2. 两次报未知键：`steps.0：Unrecognized key(s) in object: 'note'`、`… 'step'`。

回到原始报文数模型写的名字：`shell.exec` 24 处、`proc.exec` 9 处、`fs.listDir` 4 处
（真名 `shell.run` / `fs.list`）；`simple` 另有 `fs.read` 36 处（真名 `fs.readFile`，
它当时被 `normalizePlanShape` 里一张静默别名表悄悄改掉了，所以没进 invalid）。
模型想用 `test.run` 跑测试、想用写工具改 `src/wordcount.js`，但这些步骤只要和一个别名同处一份计划，
整份就被拒；于是能通过的只剩读文件——上表「通过的计划用了哪些工具」那一列全是 `fs.*` 读操作。

风险停在 L0，正是 `方案评审 / 辩论 / 模型审核` 三列全为 0 的原因。**这四个数字在这轮不能算
ADR 0012 验收项 P0-A04 / P0-A06 / P0-A07 的证据**：它们证明的是「L0 不再白烧调用」，
没有证明「该烧的时候烧得起来」。

## 因此这一轮的定性

- 可以证明：调用面按风险收敛（评审/辩论/模型审核在只读任务上全 0）、空转有出口且理由可核对。
- 不能证明：任务把用户要的东西做出来了（`normal` 磁盘零改动、测试仍红）。
- 修因：`55d3c97`（别名按真名接住并留痕、报错念出写错的名字）与其后的「未知键」修正
  （`note` 接为注释、回吐的 `status`/`step` 删掉、`optional` 仍拒但给出下一步写法）。
  两类读数合起来要等 run3。
