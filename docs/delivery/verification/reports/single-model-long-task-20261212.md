# 单模型长任务整体实施验收报告

日期 2026-12-13

计划书：[SINGLE-MODEL-LONG-TASK-IMPLEMENTATION.md](../../plans/active/SINGLE-MODEL-LONG-TASK-IMPLEMENTATION.md)

代码基线：任务分支 `task/single-model-long-task`，验收提交 `b47b882` 及其后本轮工作树修改；
合并目标为本地 `main@6f23bc5`。

## 1. 结论

整体实施计划的第 1～4 批与第 5 批的集成、回归、构建、短程真机预检已完成，
状态为 `IMPLEMENTED / TESTED / VERIFIED`。两小时无人值守按独立专项继续执行，
不计入本报告的通过结论。

本轮把“长任务能不能自己继续”和“重启后能不能安全接回”落到了同一条可核对链路上：

- 目标版本、授权、检查点、在途动作与副作用账本共同决定能否续跑；
- 后台作业使用独立进程组，应用退出后仍能按原 job id、PID/PGID 和日志接回；
- 已确认写入不重放，结果未知或产物缺失时明确停下，不把未知当干净；
- 工作区漂移、测试失败数下降、检查点压缩和最终收口使用同一份真实报告与判定。

真机重启验收最终为 **24 项通过、0 失败**；完整 `npm run verify` 为
**814 项主批次 + 213 项记忆专项，全部通过**。

## 2. 交付与落点

主要实现集中在：

- `desktop-agent-macos/src/main/context/recovery/side-effects.ts`：副作用账本；
  后台作业、作业查询和已确认停止的 `job.kill` 由 job store 对账，不再误记为
  无路径未知副作用；未确认停止的 `job.kill` 仍保留为待核对。
- `desktop-agent-macos/src/main/orchestrator.ts`：恢复与按新方案继续共用副作用门禁；
  错误信息优先列出具体工具与待核对路径。
- `desktop-agent-macos/src/main/task-manager.ts`、`native-task-runner.ts`、
  `execution/`、`context/checkpoint/`：动作身份、原子状态转移、检查点与恢复。
- `desktop-agent-macos/src/shared/`：目标契约、进展判定、验收、显式命令、
  产物新鲜度与完成判定。
- `desktop-agent-macos/scripts/check-context-recovery.mjs`、
  `check-task-resume.mjs`、`check-artifact-freshness.mjs`、
  `check-unattended-acceptance.mjs` 等回归。
- `desktop-agent-macos/scripts/verify-real-job-restart-cdp.mjs`：真实 Electron
  跨进程重启验收脚本。

完整源码改动清单见任务分支相对 `main` 的 diff；本报告只列与验收结论直接相关的落点。

## 3. 真实后台作业重启验收

证据目录：
[real-job-restart-20261213](../evidence/single-model/real-job-restart-20261213/live.json)

运行条件：

- 默认数据目录 `~/Library/Application Support/thinkfusion-ai`；
- 唯一 ThinkFusion Dev 实例，CDP `9333`；
- 应用 HEAD `b47b88286441bb08a004ff50a9812d6ecd56a697`，构建时间晚于提交，
  `stale=false`；
- 执行设置固定为 `single-model`、`cloud`、`opencode-go:deepseek-v4.1-flash`，
  无网页、无 CLI、无 fallback。

### 场景 A：应用退出期间作业继续运行

- 任务：`9a670a2a-4f5d-463f-b4e7-493f4ec49e49`；
- 作业：`job-1797115567355-0063e13a`，PID/PGID `34811`；
- 应用进程组被 `SIGKILL` 后，心跳从 5 条继续增长到 9 条，作业身份未变；
- 重启后任务为 `interrupted`；恢复后 `job.output` 仍返回同一 job id，
  `running=true`，PID/PGID 与重启前一致，日志包含应用缺席期间的真实增量；
- `job.kill` 返回 `confirmedStopped=true`、`stillRunning=false`；
- 终止后心跳停在 45 条，原进程组消失，未创建第二个后台作业。

`stopA.groupGone=true`，应用进程组与端口均已收净。

### 场景 B：应用缺席期间作业自然结束

- 任务：`865ff6b6-ba36-4109-97fc-a3860a6a02c2`；
- 作业：`job-1797115665631-c8ea79f3`，PID/PGID `35741`；
- 应用退出时完成标记尚不存在、进程组仍存活；应用缺席期间作业自然结束并写入
  `DONE`，SHA-256 为
  `283e91eb85d58ffc2ad922884b644c41b54140660f6d1fda3c403d543eedd839`；
- 新实例查询同一 job id，返回 `status=lost`、`running=false`、`exitCode=null`、
  `finishedAt=null`，保留完成标记与作业日志；
- 未自动重启作业，未把 `lost` 推断为退出码 0，未把任务写成成功。

### 清理

场景 A/B 的任务、夹具、作业目录、心跳进程与应用进程组均按记录清理；
`finalListeners=[]`，`9333/5173` 无监听，`stopB.groupGone=true`。

## 4. 回归与门禁

在 `desktop-agent-macos` 下执行：

- `npm run typecheck`：通过；
- `npm run test:context-recovery`：14/14；
- `npm run test:task-resume`：58/58；
- `npm run verify:real-job-restart`：24/24，0 失败；
- `npm run verify`：主批次 814/814、记忆专项 213/213，0 失败，构建与类型检查均通过。

## 5. 真机暴露并修复的问题

1. **后台作业被误判为无路径未知副作用。** 应用重启后，`shell.run background=true`
   与 `job.output/job.list/job.kill` 没有工作区路径，初次恢复被挡。现在这些动作由
   job store 按 job id 对账；未确认停止的 `job.kill` 仍进入待核对账本。回归覆盖
   journal、事件与执行报告三条收集路径。
2. **按新方案继续的错误信息只报“没有检查点指针”。** 当账本同时有具体待核对项时，
   该原因会掩盖真正的阻断来源。现在优先列出工具与路径，并保留检查点原因作为补充。
3. **真实探针需要严格工具白名单。** 一次中间运行中，模型额外调用 `code.run`，
   被“无路径副作用”保守门禁正确挡住；这不是恢复代码回归。最终探针在启动前明确
   只允许 `shell.run`/`job.output`（以及恢复后的 `job.kill`），并在失败清理时按
   记录的作业进程组强制收尾，避免把探针进程留在机器上。

## 6. 证据索引

- 重启验收：[live.json](../evidence/single-model/real-job-restart-20261213/live.json)、
  [scenarios.json](../evidence/single-model/real-job-restart-20261213/scenarios.json)
- 应用日志：[app-A.log](../evidence/single-model/real-job-restart-20261213/app-A.log)、
  [app-B.log](../evidence/single-model/real-job-restart-20261213/app-B.log)
- 任务事件：[events-A.json](../evidence/single-model/real-job-restart-20261213/events-A.json)、
  [events-B.json](../evidence/single-model/real-job-restart-20261213/events-B.json)
- 作业归档：[jobs-A](../evidence/single-model/real-job-restart-20261213/jobs-A)、
  [jobs-B](../evidence/single-model/real-job-restart-20261213/jobs-B)
- 界面截图：[a-restarted-interrupted.png](../evidence/single-model/real-job-restart-20261213/a-restarted-interrupted.png)、
  [a-after-kill.png](../evidence/single-model/real-job-restart-20261213/a-after-kill.png)、
  [b-restarted.png](../evidence/single-model/real-job-restart-20261213/b-restarted.png)

## 7. 边界

- 两小时无人值守是本报告之后的独立专项，本报告不代替其 120 分钟有效执行跨度结论。
- 本报告不覆盖其他模型/CLI/网页来源；首批验收按用户已选的 DeepSeek Flash 单模型完成。
- 未执行 `git push`；合并后由用户在本地 `main` 复核。
