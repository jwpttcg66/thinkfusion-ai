# 步骤 3 · 执行事实与证据接口

契约：`desktop-agent-macos/src/shared/execution-fact.ts`
回归：`npm run test:execution-fact`（9 项）

## 1. 最小记录

`ExecutionFact`（版本 1）字段：`factId`（稳定身份）、`taskId`、`roundId`、
`stepId`、`callId`、`tool`、`program`、`argv`、`command`、`cwd`、
`workspaceVersion`、`startedAt`、`endedAt`、`durationMs`、`outcome`、
`exitCode`、`signal`、`exitOf`、`stdout/stderr` 引用、`artifacts`、
`checkScope`、`reportRef`、`legacy`、`conflicts`。

- 报告新增可选字段 `ExecutionReport.executionFacts`；旧报告没有该字段。
- `factsFromReport()`：新报告直接读取；旧报告按 `results` 推导并标 `legacy:true`，
  缺失字段保持 `undefined`，不补默认值。
- `factVerifiability()`：`verifiable`（状态已知或有数值退出码）、`pending`
  （执行过但没有退出码）、`inconclusive`（连执行状态都无法确定）。

## 2. 执行状态

`outcome` 区分：`executed`、`not-executed`、`rejected`、`cancelled`、
`timed-out`、`unknown`。网关调用用 `factFromCall()` 保留 `rejected/cancelled`，
不把它们压成普通失败。

## 3. 退出码归属与覆盖范围

- `exitOf`：`job`（带后台作业 id） / `shell`（shell 命令文本） / `process`（程序）。
- `checkScope`：`full` / `targeted` / `unknown`，与 `exitCode` 分开写入。
  工具没有声明范围时是 `unknown`，不把「跑过」当成「全量跑过」。

## 4. 去重与迟到事件

`factKey()` 优先 `callId`，旧报告退回 `stepId`。`mergeFacts()`：
已结算结果只结算一次（后到的 `unknown` 不覆盖已知状态）；不同退出码不改写
第一次结算，而是记录 `conflicts`；时间取最早开始、最晚结束；缺失字段由后到
事实补齐。

## 5. 真实失败样本

- 步骤 1 的 `echo npm test`：事实记录 `tool=shell.run`、`command=echo npm test`、
  `exitOf.shell`、退出码 0。它证明了「shell 执行了这条命令」，但不能证明测试跑过；
  覆盖结论由 `checkScope=unknown` 与后续模型验收承担。
- `true || npm test`：同上，事实不会因为命令文本里有 `npm test` 就声称测试执行。
- `npm test | tee log`：事实保留外壳退出码与 `exitOf.shell`；子命令结果缺失时
  `checkScope=unknown`，验证层要求补证。
- 旧报告（无 `executionFacts`）：推导事实 `legacy:true`、`exitCode:undefined`，
  进入当前验收前是 `pending`，不能当通过。

## 6. 回退

删除 `executionFacts` 字段的读取即可回到旧路径；原始报告与已写入的事实引用不被
改写。迁移顺序：先读兼容 → 再写新字段 → 最后切换消费者（步骤 4～6）。
