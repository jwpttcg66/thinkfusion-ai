# 单模型任务收口与重复循环专项验收报告

日期 2026-12-12

计划书 [`SINGLE-MODEL-LOOP-CLOSURE.md`](../../plans/active/SINGLE-MODEL-LOOP-CLOSURE.md)

代码基线：本地 `main` `1e98bcc`；任务分支 `task/single-model-loop-closure`。

## 1. 结论

本轮完成工作包一（统一完成判定与定向补证）、工作包二（持久化下一动作、恢复与
多入口去重）和工作包三中仍可确认的剩余循环治理。执行、验证和目标均满足时不再开
额外执行轮；只缺证据时只带具名缺口补证；能力不足时停在可解释的等待位置。

真机验收共发现三条错误完成路径，均已修复并补回归：

1. 已完成目标被历史空转判定拖回执行：目标 `MET`、验证 `PASSED`、交付有证据时，
   重启仍先命中「连续无进展」，额外开轮或停在等待。
2. 失败读取被算作文件已覆盖：`fs.readFile` 失败步骤的参数仍进入 `touchedPaths`，
   不存在的文件也能让目标标准判 `MET`。
3. 多产物任务被单文件证据冒充完成：目标标准被模型概括成「各文本内容分别…」后，
   文件名从标准里消失；中文分号后的 `summary.json` 也未被路径模式识别，于是
   `plan-completed` 在只写了 `p1.txt` 时就把整条标准判成 `MET`。

修复后，同一份旧假通过报告在真机数据上重算为 `PARTIAL / UNVERIFIED`；新的多文件
任务只有在全部点名产物真实写入并回读后才 `passed`。缺口场景先连续 4 轮保持未通过，
清理冲突后用户新指令只补写缺失的 `p4.txt` 与 `summary.json`，复用前面已交付的
`p1.txt`、`p2.txt`、`p3.txt`，第 5 轮完成。

## 2. 交付文件

- `desktop-agent-macos/src/shared/native-action.ts`
- `desktop-agent-macos/src/shared/completion-decision.ts`
- `desktop-agent-macos/src/shared/contracts.ts`
- `desktop-agent-macos/src/shared/acceptance.ts`
- `desktop-agent-macos/src/shared/cycle-decision.ts`
- `desktop-agent-macos/src/shared/repair-loop.ts`
- `desktop-agent-macos/src/shared/task-conversation.ts`
- `desktop-agent-macos/src/shared/observability.ts`
- `desktop-agent-macos/src/agent/verification.ts`
- `desktop-agent-macos/src/main/store.ts`
- `desktop-agent-macos/src/main/task-manager.ts`
- `desktop-agent-macos/src/main/orchestrator.ts`
- `desktop-agent-macos/src/main/engineering/goal-contract-runtime.ts`
- `desktop-agent-macos/src/main/execution/native-task-runner.ts`
- `desktop-agent-macos/src/main/execution/native-provider-session.ts`
- `desktop-agent-macos/src/renderer/src/components/engineering/TaskProgressCard.tsx`
- `desktop-agent-macos/scripts/check-native-action-recovery.mjs`
- `desktop-agent-macos/scripts/check-cycle-decision.mjs`
- `desktop-agent-macos/scripts/check-goal-runtime.mjs`
- `desktop-agent-macos/scripts/check-native-execution.mjs`
- `docs/delivery/audits/SINGLE-MODEL-LOOP-CLOSURE-M01.md`

## 3. 三个缺陷与修复

### 3.1 完成优先于历史空转

现场：任务目标已是 `MET`、验证已 `PASSED`、报告与交付证据都在，但重启后
`decideCycleAction` 先按历史「未满足集合没变化」命中连续无进展，开额外执行轮或
停在 `stop_and_wait`。

修复：在空转判定之前增加完成出口，仅当目标 `MET`、验证 `PASSED`、无未确认交付、
无桌面动作未收口、评审无待修且无阻塞问题时返回 `COMPLETE`。

回归：`scripts/check-cycle-decision.mjs` 增加「目标已满足但历史空转」正例与
「目标未满足」反例，33 项通过。

### 3.2 失败读取不能证明文件已覆盖

现场：`second3.txt` 不存在，`fs.readFile/second3.txt` 失败，但失败步骤参数仍被
算作已触及，目标标准因此判 `MET`。

修复：`reportTouchedPaths` 只接受 `completed` 且 `verified !== false` 的步骤；
`verification.changedPaths` 只在验证成立时计入。失败步骤仍保留在报告中，但不再
作为覆盖证据。

回归：`scripts/check-goal-runtime.mjs` 增加失败读取反例，断言产生
`:path-mismatch` 且目标不满足。

### 3.3 多产物任务必须逐个交付

现场：任务要求写 `p1.txt` 至 `p4.txt` 和 `summary.json` 并逐个回读。模型只写了
`p1.txt`，随后 `fs.writeFile p2.txt` 被 `GOAL_EVIDENCE_SATISFIED` 拒绝；任务仍以
1 轮、3 次模型调用、2 个工具步骤收口为 `completed / passed`。盘上只有 `p1.txt`。

根因与修复：

- 路径模式只认空格、英文标点后的文件名，中文分号后的 `summary.json` 整个漏掉；
  改为完整路径 token 的否定环视匹配。
- 目标理解把多文件任务概括成「各文本内容分别…」时文件名会消失；新增
  `outputPathsInRequirement`，只从用户原话提取「最近动作是写入」的路径，
  不把只读输入当作交付物，并为缺失路径生成单独的产物标准。
- 证据判定不再接受任意单个产物替代全部产物；全轮累计每条路径的
  `changedPaths + readbackPaths`，最后写入该路径的报告必须验证成立，且用户要求
  回读时必须有写后回读。
- `verifyExecution` 新增结构化 `readbackPaths`，让「同轮一个写入失败、其他产物
  已写好并回读」时仍可按路径复用已有交付，不要求整轮重做。

回归：`scripts/check-goal-runtime.mjs` 覆盖中文标点路径、只读输入排除、少写一个
文件不能完成、全部写完后跨轮收口、整轮有失败写入但其他产物可复用五种情况；
29 项通过。

### 3.4 旧假通过样本复核

- `976c6f6b-357a-452c-89ae-d499432f4dc5`：修复前 1 轮、3 次模型调用、2 个步骤
  （只写并回读 `p1.txt`）即 `passed`。用修复后的判定读取该任务真实契约与报告
  重算，结果为 `fit=PARTIAL`、目标 `UNVERIFIED`、没有 `PASSED` 证据链接。
- `c6ec7f49-8034-453c-8023-3a8a758f2841`、`78eed688-0e88-4415-b35e-77ace35c4054`
  是修复前同类假通过样本，保留作缺陷证据，不作为通过样本。

## 4. 门禁结果

命令与结果：

- `npm run typecheck`：通过。
- `npm run verify`：706 项通过，0 失败。
- `npm run build`：通过（main/preload/renderer 与 agent 构建）。
- 定向套件：`check-native-action-recovery`、`check-native-task-production`、
  `check-native-task-runner`、`check-task-fault`、`check-task-resume`、
  `check-task-continue`、`check-acceptance`、`check-goal-runtime`、
  `check-goal-binding`、`check-cycle-decision`、`check-unified-decision`、
  `check-reentrant-stages`、`check-workbench-tabs`、`check-native-execution`、
  `check-task-conversation`、`check-observability`、`check-ui-progress` 全部通过。
- 全量 `npm test` 的 `check-web-orchestration.mjs` 3 项既有失败已在 `main`
  工作区复现，与本专项改动无关；`check-window-state.mjs` 需先执行
  `npm run build:adapter`，属于运行顺序问题。

## 5. 真机验收

启动方式：任务 worktree 的 `desktop-agent-macos` 下执行
`env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS npm run dev:local`（CDP 9333）。
使用默认数据目录 `~/Library/Application Support/thinkfusion-ai`，验证时只有一个
ThinkFusion 实例；来源固定为用户已选的 `opencode-go:deepseek-v4.1-flash`，单模型，
没有切换来源。所有场景均通过运行中 app 的 `getTaskEvents/getTask` 读取，并与
`agent-store.json`、盘上产物对账。

| 场景 | 任务 | 轮次 | 模型调用 / 报告步骤 | 下一动作 | 结论与盘上事实 |
| --- | --- | --- | --- | --- | --- |
| 执行、验证、目标均满足 | `c63d89d5-12b8-4fa8-bd3d-2a9586d5d805` | 1 | 6 / 5（1 个审批超时失败） | `initial`：`settled` | `passed / finish_completed`，`goal=MET`；`note.txt` 为 `native loop ok` |
| 能力不足明确等待 | `1f65b3ab-4a0f-427a-a0d5-7b50eebfa14e` | 1 | 7 / 10（4 个失败） | `initial`：`superseded` | 决策 `stop_and_wait`，缺 `fs.writeFile/fs.edit` 的具名原因；`result.txt` 不存在。后续清理时取消任务 |
| 取消与迟到动作 | `f4359637-71f7-4eb0-87f9-f3408bfd7dc6` | 2 | 10 / 15（11 个失败） | 首个 `settled`，第二个 `superseded` | 最终取消；`../outside-report.json` 与 `work/outside-report.json` 均不存在 |
| 暂停、恢复与目标升版 | `c472e02b-d900-4b50-a25a-3d409a679e9c` | 2 | 7 / 11（8 个失败） | 旧 `superseded`，新 `settled` | 目标由 v1 升 v2；新动作独立完成，`passed / finish_completed`；`final.txt` 为 `done` |
| 已准备动作恢复复用 | `a885f8ee-e5a1-4ae4-bd22-58c7dcf9a382` | 2 | 6 / 3 | 两个动作均 `settled` | `prepared` 恢复复用原动作与原轮次，未新建轮；恢复后只新增 1 次模型调用。该任务后来暴露 3.1 的空转问题并在清理时取消 |
| 已确认写入后崩溃 | `a885f8ee-e5a1-4ae4-bd22-58c7dcf9a382` | 2 | 6 / 3 | 同上 | 重启后事件数、模型调用、报告数、动作结算均未变化；`resume.txt` 哈希不变，无重放 |
| 已派发且报告已落盘 | `1d70b0f2-930f-49a6-a3ba-88aad86ccf9c` | 1 | 3 / 2 | `initial`：`settled` | 恢复为 `completed / passed`；3 次模型调用不变，按报告结算，无执行器调用 |
| 已派发但报告缺失 | `fa972271-3c70-40bb-84ca-611534af521b` | 1 | 3 / 0 | `initial`：`unknown` | 恢复报「可能已经派发」，任务保持 `interrupted`；模型调用与轮次不增加，无重放 |
| 验证通过但目标缺证据 | `2af02b5e-74bb-4394-a41c-e1bdc4104128` | 2 | 13 / 19（3 个失败） | 两个动作均 `settled` | 第 1 轮 `missing_evidence / open_next_round`，第 2 轮只带具名缺口补证；最终 `passed`；`out4.txt` 为 `seed4-ok\nsecond4-ok\n`，`second4.txt` 为 `second4-ok\n` |
| 多文件真实写入与汇总 | `25081a74-7abf-4b17-b3ea-ec2d62eb618a` | 1 | 11 / 10 | `initial`：`settled` | 1 次 `goal.evidence.satisfied`，`passed / finish_completed`；`p1~p4.txt` 与 `summary.json` 全部存在，内容分别为 one/two/three/four 和指定 JSON |
| 缺一项不能完成，补齐后收口 | `9a11b21c-463b-46cd-b4e2-cffd163c86c8` | 5 | 27 / 22（11 个失败） | 5 个动作均 `settled` | 前 4 轮因 `p4.txt` 是冲突目录持续未通过，决策依次 `open_next_round`、`open_next_round`、`open_next_round`、`stop_and_wait`，`goalFit=PARTIAL` 且缺口点名 `p1.txt~p4.txt`；清理后用户新指令只补写 `p4.txt` 与 `summary.json`，第 5 轮复用前 3 个文件并 `passed`，盘上 5 个产物全部正确 |

补充观察：

- `c63d89d5` 的失败 `shell.run` 有真实退出原因，未被写成通过；其余写入/回读仍按
  真实结果收口。
- `25081a74` 与 `9a11b21c` 的模型调用都逐次执行 `fs.writeFile` 后立即
  `fs.readFile`，没有用 `shell.run`、`code.run`、`git` 或 `patch` 绕过限制。
- `9a11b21c` 第 5 轮报告只有 4 个步骤：写/读 `p4.txt`、写/读 `summary.json`；
  前面轮次的 `p1.txt`、`p2.txt`、`p3.txt` 由全轮证据复用，没有重写。
- 轨迹、输出和统计读取的是同一份 `getTaskEvents` 投影与同一个 `completionDecision`，
  没有另设完成判定。

## 6. 收尾指标

- 当前目标满足后的异常执行轮：0。`c63d89d5`、`25081a74` 均 1 轮完成；
  `9a11b21c` 完成轮之后没有额外执行轮；完成优先回归测试保护历史空转路径。
- 同一自动动作重复派发：0。正常任务只有一条
  `prepared → dispatching → settled`；取消、目标更新与恢复中的旧动作均为
  `superseded`，没有第二次调用执行器。
- 已确认写入重放：0。`a885f8ee` 与 `1d70b0f2` 重启后事件、调用数与产物哈希均不变。
- 有进展长任务：可继续。`2af02b5e` 两轮完成定向补证；`25081a74` 一次连续写入
  5 个产物；`9a11b21c` 在阻塞解除后只补缺口并复用已交付文件。
- 合法用户新指令：`9a11b21c` 第 5 轮作为 `user_continue` 新动作记录并独立结算，
  没有折叠成旧动作。
- 明确等待、用户取消和失败分别记录：`stop_and_wait`（1f65b3ab、9a11b21c 前段）、
  `task.cancelled`（f4359637、a885f8ee）和 `open_next_round` 失败轮分别留痕。

## 7. 未覆盖与回退

- 固定工作流仍走自己的应用步骤序列；本专项只确认它共享报告、验证与收口门禁，没有把
  工作流改成模型动作协议。
- Provider、CLI 应用桥接与 CLI 源端执行的实际覆盖分别以现有能力清单为准；未启用来源
  不冒充已验证。
- 回退按入口进行：动作记录只服务派发去重与恢复；撤回时保留报告、目标事实和历史动作，
  下一次判定按有效证据重算，不改写已发生的历史。
