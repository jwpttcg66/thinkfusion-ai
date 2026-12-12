# 真实后台作业重启验收设计

2026-12-13 · 已执行通过

目标：证明单模型长任务的“耗时作业”在 Electron / Runtime 整体退出后，新实例能按同一任务找回原作业、读取真实状态与日志，并在需要时只终止一次原进程组；同时证明 Runtime 缺席期间自然结束的作业不会被伪造为成功。

本设计补齐 [单模型长任务实施计划](SINGLE-MODEL-LONG-TASK-IMPLEMENTATION.md) 第 3 批“重启后查询同一作业”的验收缺口。现有短程真机只验证快速后台作业启动后立即查询，没有跨应用进程重启。

## 执行结论

2026-12-13 在默认数据目录、唯一 Electron 实例、固定
`opencode-go:deepseek-v4.1-flash` 下完成 A/B 两个场景，最终 **24 项通过、0 失败**。

- 场景 A：应用进程组 `SIGKILL` 后，作业 `job-1797115567355-0063e13a`
  （PID/PGID `34811`）继续写心跳；重启后任务为 `interrupted`，恢复后
  `job.output` 返回同一作业且 `running=true`，`job.kill` 返回
  `confirmedStopped=true`，心跳停止、进程组消失，未创建第二个作业。
- 场景 B：作业 `job-1797115665631-c8ea79f3`（PID/PGID `35741`）在应用缺席期间
  自然结束，完成标记 `DONE` 的 SHA-256 为
  `283e91eb85d58ffc2ad922884b644c41b54140660f6d1fda3c403d543eedd839`；
  新实例只报告 `status=lost`、`running=false`、`exitCode=null`、`finishedAt=null`。
- `stopA.groupGone=true`、`stopB.groupGone=true`，`finalListeners=[]`；
  探针任务、夹具、作业目录与进程组均已清理。

完整证据：[live.json](../../verification/evidence/single-model/real-job-restart-20261213/live.json)；
验收报告：[single-model-long-task-20261212](../../verification/reports/single-model-long-task-20261212.md)。

## 边界

- 在整体长任务收口后、两小时无人值守正式开跑前执行。两小时样本一旦起跑，
  不得为这个探针重启正在运行的两小时任务实例。
- 使用默认数据目录和唯一 ThinkFusion Dev 实例；不设置 `THINKFUSION_USER_DATA`，不复制用户数据，不并行启动第二个实例。
- 使用独立探针任务和独立 Git 夹具；不修改正在验收的正式工程。
- 固定提交前实时选中的来源；来源不可用就保留失败证据并停止，不换源。
- 重启只终止应用进程组，不向作业自己的 `pgid` 发信号。
- 探针任务、夹具、作业和进程在结束后逐一核对并清理；清理失败必须写进报告。

## 现有自动化证据

`desktop-agent-macos/scripts/check-local-tools.mjs` 已补两条真实跨进程测试：

1. 独立 Node Runtime 通过真实 `runShell(..., background: true)` 启动作业后退出；新 Runtime 能读取同一作业的 `running`、PID、PGID 和持续日志，并能 `job.kill` 确认进程组收净。
2. 作业在原 Runtime 缺席时自然结束；新 Runtime 只报告 `lost`、空退出码、空结束时间，并保留日志，不把它伪造成 `exited`。

这两条覆盖作业模块与真实进程边界，但不能替代 Electron 重启后的任务状态、恢复门禁、模型工具调用和界面事件验收。

## 场景 A：应用重启期间作业继续运行

### 步骤

1. 启动默认数据目录的 ThinkFusion Dev，记录 `HEAD`、构建时间和当前来源。
2. 创建专用探针任务，要求模型只启动一个后台命令。命令每秒向夹具中的 `job-heartbeat.log` 追加序号，并在收到终止信号前持续运行。
3. 从 `step.completed` 事件取得 `result.job.id`、PID、PGID、`processIdentity` 和启动时间。记下作业元数据文件及日志路径。
4. 等待至少两个新心跳，证明拿到的是活进程，不是只写了一条启动记录。
5. 正常退出整个应用进程组并等待 CDP 端口释放；不得对作业 PGID 发信号。
6. 应用退出至少覆盖一个心跳周期，重新读取 `job-heartbeat.log`。序号必须继续增长，且 PID/PGID 未变。
7. 重新启动同一 default-data-dir 实例。任务若由 `executing`/`verifying` 收敛，应显示 `interrupted`；保存任务事件和界面状态。
8. 恢复或继续同一任务，只要求模型调用 `job.output` 查询已记录的 job id，再调用 `job.kill`。不得重新创建作业。
9. 断言 `job.output` 在终止前仍显示 `running: true`，PID/PGID 与原记录一致，日志包含应用退出后的心跳。
10. 断言 `job.kill` 返回 `confirmedStopped: true`，等待 2 秒后心跳序号不再增长，任务和界面没有把同一个作业重放两次。

### 通过条件

- 应用退出没有连带杀死 detached 作业。
- 新实例按原任务身份找回同一个作业，不使用网页兜底或另起作业。
- 恢复后可以读到真实增量输出，并能确认终止原进程组。
- 事件链保留原 job id、call id、step id 与结果；README 或报告列出作业元数据和日志证据。

### 失败条件

- 应用退出即作业消失，或新实例只能看到 `lost` 而无法证明进程仍在运行。
- 恢复被未知副作用门禁挡住，且界面没有给出可执行的核对入口或明确原因。
- 模型重新执行启动命令，产生第二个作业或重复副作用。
- `job.kill` 后仍有原进程组后代写入，却显示已停止。

## 场景 B：应用缺席时作业自然结束

1. 启动第二个探针作业，命令在短暂运行后写入 `job-complete.log` 并退出。
2. 在作业退出前关闭应用，确保没有存活的 Runtime 监听退出回调。
3. 新实例启动后，用同一探针任务查询原 job id。
4. 必须显示 `status: lost`、`running: false`、`exitCode: null`、`finishedAt: null`，日志与完成标记完整保留。
5. 不得自动重启该作业，不得推断退出码 0，也不得把 `lost` 当作任务成功证据。

## 证据文件

- 应用启动信息：仓库 `HEAD`、构建时间、默认数据目录、实际来源 ID。
- 任务的 `step.completed`、`job.output`、`job.kill` 事件和 job id。
- 应用重启前后的作业 JSON，PID、PGID、`processIdentity` 对照。
- 心跳/完成标记的时间线与 SHA-256。
- 重启前后任务状态、恢复事件、被挡原因（如有）和界面截图。
- 独立进程检查结果：作业在应用退出后仍存在；终止后进程组不存在。
- 清理结果：探针任务、夹具、作业目录和进程均无残留。

## 执行顺序

1. 先完成代码、测试、构建和记录。
2. 在两小时样本起跑前先完成本探针；样本运行期间不再重启该实例。
3. 用一个外部监督脚本执行 prepare → start App A → capture job → stop App A → verify heartbeat while down → start App B → query/resume → kill → evidence → cleanup。
4. 场景 B 重复一遍生命周期，只改变作业结束时序。
5. 任何一步失败都保留现场，不用单元测试结果替代 Electron 验收。
