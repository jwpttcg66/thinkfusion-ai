# SM-05 持久化及恢复验收

- 分支/工作树：`task/single-model-sm05`，基线 `main@05cf284`（已含 SM-04）。
- 启动方式：`npm run dev:local` 等价入口（`npm run build:agent && electron-vite dev --noSandbox --remoteDebuggingPort 9333`）。
- 数据目录：默认 `~/Library/Application Support/thinkfusion-ai`，未设 `THINKFUSION_USER_DATA`、未开第二套数据。
- 执行档：单模型，主源固定 `cli:qoder`，网页源为空；任务成员只记录 `cli:qoder`。
- 探针脚本：`desktop-agent-macos/scripts/verify-sm05-recovery-cdp.mjs`。
- 机器证据：`docs/delivery/verification/evidence/single-model/sm-05-20261203/`（`evidence.json`、`EVIDENCE.md`、6 张截图）；
  本地 `dev.log` 也在同目录，按仓库 `.gitignore` 的 `*.log` 规则未入库。
- 探针工作区保留在 `/Users/yalla/Downloads/sm05-live-20261203/`，便于复核文件与时间；探针任务验收后已删除。

## 结论

SM-05 达到 `IMPLEMENTED / TESTED / VERIFIED（2026-12-03 真机）`。

- 派发前意图、步骤身份与实际授权已持久化到 Runtime journal。
- 文件内容 hash 能区分“已完成”“确定未写”“写坏/未知”，不再只看路径存在。
- 暂停/重启后可续跑时复用已完成步骤，不重跑；不可确认时退回重规划，不直达续跑。
- 取消不会自动续跑，也不会自动撤销用户文件；迟到报告只记录事实，不覆盖终态。
- 崩溃后不宣称在途外部进程已停止；结果未知的 shell 只进入对账，不自动重放。

## A. 暂停在派发边界 → 检查点续跑

工作流三步：`fs.writeFile a.txt` → `fs.writeFile b.txt` → `fs.writeFile c.txt`。
在 step-2 已弹出逐步骤审批、尚未执行时暂停。

真机结果：

- 任务成员为 `["cli:qoder"]`；恢复后仍为同一主源。
- `agent-journal.json`：
  - step-1 `COMPLETED`、`verified=true`，带 `step_id/round_id/plan_id/call_id`、`permission_preset=workspace-write`、`root_dir`、`grant_version=1`、`approval_mode=mutating` 与参数。
  - step-2 `FAILED`（审批被暂停拒绝），参数仍在，可用于内容 hash 对账。
- 暂停检查点 `needsReconciliation=0`，open issue 明确写出：
  - `[applied] step-1 ... 文件内容 hash 与记录一致`
  - `[missing] step-2 ... 未发现写入，可安全重试`
- `context.resume.continued` 携带
  `reusedStepIds=["step-1"]`、`journal.completedStepIds=["step-1"]`、
  `journal.retrySafeStepIds=["step-2"]`、`journal.intentStepIds=["step-2"]`。
- 恢复后 step-1 只发过一次 `step.started`，并发出 `step.reused`；报告里 `reusedFrom` 指向本次检查点。
- 续跑报告 `completed`，`a.txt/b.txt/c.txt` 内容均与预期一致。

## B. 取消长命令 → 迟到报告不改状态

`danger-full-access` 下执行 `sleep 8` 后写 `late-marker.txt`，执行中取消。

真机结果：

- 终态保持 `cancelled`，等待完整 9 秒后仍是 `cancelled`。
- 迟到报告已落库：`status=failed`，shell 结果 `interrupted=true`、`signal=SIGTERM`；这是“被用户中断”的真实执行事实，不是任务失败终态。
- `late-marker.txt` 与下一步目标文件都没有出现；没有 `context.resume.continued`。
- journal shell 行带完整身份与授权字段，状态 `FAILED`、`verified=true`。

## C1. 执行中强制退出 → interrupted + 副作用未知

`danger-full-access` 下执行 `sleep 6` 后写 `late-marker.txt`，在 shell 执行中 SIGKILL。

真机结果：

- 重启后任务为 `interrupted`，没有自动续跑。
- journal shell 行为 `RUNNING`，带 `step_id/round_id/plan_id/call_id`、`permission_preset=danger-full-access`、`root_dir`、`grant_version=1`、`approval_mode=off`。
- **实际观察到迟到写入**：Runtime 被强杀后，独立进程组里的 shell 仍跑完并写出了 `interrupted/late-marker.txt`。系统没有把它写成“已停止”；任务保持 `interrupted`。
- 点继续只产生 `context.resume.replanned`，没有 `context.resume.continued`。原因包含“没有可核对的检查点指针，无法确定上次跑到哪一步”；shell 本身也没有可核对路径，恢复不能按路径存在认定完成。

残留限制（如实记录）：当前没有“重启时回收崩溃前独立 shell 进程组”的实现。崩溃后外部命令可能继续写盘；恢复入口不会直达续跑，但需要用户核对工作区后再决定。该限制不阻断 SM-05 的“未知先对账”结论，也不能被写成 exactly-once。

## C2. 暂停后强制退出 → paused 持久化并续跑

工作流两步：`fs.writeFile a.txt` → `fs.writeFile b.txt`。step-1 完成后在 step-2 审批边界暂停，随后 SIGKILL。

真机结果：

- 重启后任务仍为 `paused`，检查点指针没有丢。
- journal 在重启后仍可读：step-1 `COMPLETED/verified=true`，step-2 `FAILED` 且参数完整。
- 继续任务走 `context.resume.continued`，复用 step-1，step-2 按可安全重试重新派发。
- 报告 `completed`，`a.txt` 内容未被重写，`b.txt` 由恢复后的执行写出。

## 自动化与边界

本轮实际执行：

- `npm run typecheck`：通过。
- 定向恢复测试：`check-context-recovery` / `check-pause-checkpoint` / `check-task-resume` / `check-context-checkpoint` 共 **56/56**。
- 源归属守卫：`check-cli-answer-source` **28/28**（新增“workflow:run 单模型只记主源”断言）。
- 全量 `npm run verify`：**1094/1094**。

故障窗口覆盖口径：

- F01 派发前意图已落库、未执行：真机 A（暂停拒绝审批）+ 定向单测，可安全重试。
- F02 工具已执行但结果未落库：定向单测覆盖内容 hash 一致采纳、不一致阻塞；真机 A 覆盖内容 hash 对账。
- F03 结果已落库、完成游标未推进：真机 A/C2 的 journal `COMPLETED` 复用 + 定向单测。
- F04 摘要/归档/Journal 提交失败：定向单测覆盖拒绝半成品指针。
- F05 暂停/取消后迟到回包：真机 B（取消）与 A/C2（暂停）覆盖状态不漂移；定向单测覆盖迟到回包不覆盖 `paused/cancelled`。

没有把受控单测写成真机证据；C1 的迟到写入是真实运行观察，按未知副作用处理，而不是宣称崩溃后副作用一定停止。
