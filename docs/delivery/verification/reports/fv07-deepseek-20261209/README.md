# FV-07 第二来源真机矩阵：DeepSeek（云端 API）核心样本

日期：2026-12-09。性质：真机验收报告（进行中骨架，结果随最终真机提交补入）。
依据：[FV-07 任务书](../../../plans/active/FLOW-VERIFICATION-CLOSURE.md#9-fv-07按授权扩展来源覆盖)、
[核心矩阵](../../checklists/flow-verification-closure.md#核心矩阵)、
[FV-06 单源报告](../flow-verification-fv06-20261204/README.md)。

## 范围与结论

用户已明确授权第二来源为 **DeepSeek 云端 API**（`opencode-go:deepseek-v4.1-flash`）。
本轮只跑约定的核心样本 **V01 / V03 / V06 / V09 / V12 / V13**；其余编号未执行，
不得由本报告外推为「DeepSeek 全矩阵 VERIFIED」。

- FV-07 核心样本 V01/V03/V06/V09/V12/V13：**PASS**（最终代码 `164da6a` 上重跑，16 项检查全部通过）。
- 未执行：V02、V04、V05、V07、V08、V10、V11、V14、V15；≥2h 终验；本地模型与 CLI 来源。
- 不声称 `danger-full-access` 是隔离环境；该档仍是完全权限。

## 代码与环境

| 项 | 值 |
| --- | --- |
| 任务树 | `/Users/yalla/data/localLab/thinkfusion-ai-fv07-deepseek`（分支 `task/fv07-deepseek`） |
| 被测代码 | `164da6a`（修复失败检查被当成已验证、验收只读最后一轮证据；真机证据随后一次提交补入） |
| 启动方式 | 任务树内 `npx electron-vite dev --noSandbox --remoteDebuggingPort 9444`；启动前 `npm run build:agent` |
| 数据目录 | `~/Library/Application Support/thinkfusion-ai`（默认；未设置 `THINKFUSION_USER_DATA`，未复制第二套数据） |
| 执行档 | `executionMode=cloud`、`collaborationProfile=single-model`、`leadAgentId=opencode-go:deepseek-v4.1-flash`、`selectedCliAgents=[]`、`fallbackEnabled=false` |
| 源 | DeepSeek 云端 API（`opencode-go:deepseek-v4.1-flash`），本轮所有任务同一源，失败不换源 |
| 权限 | `danger-full-access`（V08 限权样本本轮未执行） |
| 工作区 | `/tmp/fv07b/{code,fail,cancel}`（可丢弃样本；`fail` 目录为只读权限，用于永久失败样本） |

证据目录：[evidence/fv07-deepseek-20261209](../../evidence/fv07-deepseek-20261209/)（`result.json`、`dev.log`）。

## 核心矩阵

| 编号 | 场景 | 结论 | 任务 | 实际观察 |
| --- | --- | --- | --- | --- |
| V01 | 只读分析现有文件 | PASS | 会话 `a3353bde-6ec9-4039-ad55-b177e42f5df2` | `answered`；未建任务（`taskId=null`）；真实读取 `src/greet.js`、`README.md`、`package.json`、`test/greet.test.js`；工作区文件 hash 未变 |
| V03 | 代码修改 + 真实测试 | PASS | `daef9823-e3df-427d-b5b8-0e7ecbb83efa` | `completed`；改 `src/greet.js` 为 `hello-fv07`；`npm test` 真实退出码 0、`tests=passed`；验收 `passed` |
| V06 | 永久失败、无新事实 | PASS | `1734ab36-4345-46a6-84e8-052cdc409985` | 停在 `report_pending`；验收 `failed`；未满足条件 `verification=unverified、check:tests=failed、delivery=failed`。5 轮决策 `REPAIR→REPAIR→REPAIR→REPLAN→WAIT_USER`：后面 4 轮没有工具调用、检查全 skipped，跨轮合并仍保留第 1 轮真实失败，没有写成完成 |
| V09 | 失败后用户接受风险 | PASS | `1734ab36-4345-46a6-84e8-052cdc409985` | 接受后 `completed`；验收 `risk_accepted`；`riskAcceptance.conditionIds` 覆盖 `verification、check:tests、delivery`，失败事实原样保留 |
| V12 | 取消在途长命令 | PASS | `b98a8810-60db-4f46-9fa6-9ffca048607d` | `cancelled`；取消后 `late.txt` 未生成，没有迟到写入 |
| V13 | 写完后重启 | PASS | `daef9823-e3df-427d-b5b8-0e7ecbb83efa` | 重启后同一 taskId 仍为 `completed`，验收 `passed`，交付路径可回查 |

## 执行过程

- 每次真机前先停掉任务树自己的 dev 实例；脚本只认 `cwd` 属于本任务树的进程和专用
  CDP 端口（9444），不会误杀别的 worktree 会话。
- 中途一次运行在 V01 之后被外部 SIGTERM 杀掉（`dev.log` 里 Network service crash /
  exit_code=15，CDP socket closed），与本任务代码无关；停掉外部实例后在干净环境重跑。
- 另一次启动时 5173 被无关应用占用，dev server 落到 5174；脚本的渲染进程匹配条件只写了
  5173，导致「找不到渲染进程」。改为匹配任意本机 dev 端口后重跑通过。
- 以上都是验收脚本/环境问题，不计入产品通过，也不拿被中断的那次结果冒充本轮。

## 真机暴露并修复的缺陷

1. **无写操作时，真实失败的检查被判成「已验证」**（`src/agent/verification.ts`）。
   V06 让模型跑一次注定失败的测试并报告原文；旧实现因为「本轮没有写操作」记
   `verified=true / fullyVerified=true`，理由还写「无需验证」。下一轮没有工具调用、
   全部检查 `skipped` 时，这份失败证据被冲掉，任务直接 `completed/passed`。
   现在：没有写操作且真实执行过的检查失败时，`verified` 与 `fullyVerified` 都是 false，
   不再输出「无需验证」。
2. **验收只读最后一轮报告**（`src/shared/acceptance.ts`）。
   最后一轮的 `skipped` 会冲掉前面轮次的 `failed`。现在每类检查取「最近一次真正执行过
   （passed/failed）」的那一轮；交付证据也改为全部轮次并集（§8.2）。结论文案直接点名
   「前面轮次执行过的测试未通过，最后一轮没有重新验证」。
3. **交付结论（周期判定）只读最后一轮**（`src/shared/repair-loop.ts`、`src/main/orchestrator.ts`）。
   `deliveryFromReport` 新增可选的全部轮次报告：前面轮次的失败检查或过期检查不会被
   最后一轮的空跑抹掉；`decideCycleAction` 据此进入修复或等人，而不是 `COMPLETE`。

## 回归

| 检查 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过（main / agent / renderer 三份 tsconfig） |
| 定向回归 `check-verify` / `check-acceptance` / `check-repair-loop` | 119/119 通过 |
| `npm run verify` | 1229/1229 通过，退出码 0 |

集成说明：合入 `main` 时 `main` 已包含同日的「工程文件预览」合并（`f41d3b6`），
该改动在渲染层与文件预览 IPC，不涉及 `verifyExecution`、验收与周期判定；合并后
`main` 上全量 `verify` 1229/1229 通过。本报告的核心样本仍以被测提交 `164da6a` 为准。

新增回归覆盖：

- `check-verify`：没有写操作时，真实失败的测试不能报「无需验证」。
- `check-acceptance`：最后一轮 `skipped` 不能冲掉上一轮 `failed`；`check:tests` 仍为 failed、
  `verification` 为 unverified。
- `check-repair-loop`：跨两轮合并后交付结论仍为 `FAILED`；单轮比较保持本轮回合事实。

## 剩余缺口

- 本报告只覆盖核心样本；V02/V04/V05/V07/V08/V10/V11/V14/V15 未在 DeepSeek 来源上执行。
- ≥2h 无人值守终验仍未执行。
- 本地模型、CLI 来源的第二来源矩阵未执行；CLI 受限档宿主隔离仍需单独验收。
- 长任务恢复 T4 的「过期证据不再直接完成」将在下件真实任务上复验（本报告的跨轮合并是前置修复）。
