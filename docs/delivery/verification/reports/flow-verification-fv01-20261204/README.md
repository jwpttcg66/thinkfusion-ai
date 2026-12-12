# FV-01 真机验收：执行结束与验收通过分开

任务书：[流程验证与验收收口](../../../plans/active/FLOW-VERIFICATION-CLOSURE.md) 第 3 节。
分支 `task/fv-01-acceptance`，worktree `thinkfusion-ai-fv01`，从 `main@ee2a6fb` 创建。
代码提交：`e8f6050`（结论契约、终态接线与旧任务兼容）、`a2dedfb`（真机发现的 printf 回显修复）。
验收日期：2026-12-04。

## 启动与选源

- `npm run build:agent` 后用 `electron-vite dev --noSandbox --remoteDebuggingPort 9333` 启动，
  与 `npm run dev:local` 是同一套启动方式。
- 默认数据目录 `~/Library/Application Support/thinkfusion-ai`；未设置 `THINKFUSION_USER_DATA`，
  未使用 `--user-data-dir`，没有第二套数据。启动前先停掉占用 9333 的旧窗口并确认端口无监听。
- 执行档：`executionMode=cloud`、`single-model`、完全权限，主导与唯一执行源 `cli:qoder` 1.1.105
  （`selectedCliAgents=["cli:qoder"]`，`fallbackEnabled=false`）。未换源、未补模型、未启用网页源。
- 活动流原话：`执行策略：单模型 · 主源 cli:qoder · 来源 submission；已关闭旁听、协作咨询、
  方案模型评审/辩论、执行后模型审核与额外协作者`。

## 场景与结果

| 场景 | 任务 | 观察到的结果 | 结论 |
| --- | --- | --- | --- |
| 正常写任务（改 `package.json` 的 test 脚本并真跑 `npm test`） | `0a3632ff-d176-40b3-b8de-c56fb1153720` | `completed`，验收 `passed`；摘要「执行完成，验证通过」；结论卡「验收结论：验收通过」，目标物 `package.json` 可见 | PASS |
| 确定失败的测试（只读夹具，跑 `npm test` 后报告原文） | `9983550a-f0d8-4cdf-a763-3193f4a8eeda` | 停在 `report_pending`，验收 `failed`，`check:tests=failed`；没有自动收成通过 | PASS |
| 用户明确接受当前缺口 | 同上 | 点击「接受未验证并结束」后 `completed`，验收 `risk_accepted`；记录 `acceptedBy=user`、`conditionIds=["check:tests"]`、`evidenceVersion=be565761-…:1796353746064`；摘要「执行完成（已接受风险（保留缺口：测试））」，失败条件仍在 | PASS |
| 老任务只读查看（磁盘无 `acceptance`） | `06691e47-47b2-4c48-bcd2-793bba7b72e4` | 显示「验收结论：历史任务，验收状态未知」，未从 `completed` 反推通过；磁盘仍未写入 `acceptance` | PASS |

失败样本两轮报告都被读成真实失败：执行 Agent 分别用 `npm test 2>&1; echo "EXIT_CODE=$?"` 和
`npm test 2>&1; echo "---EXIT:$?"` 回显退出码，检查项仍是 `failed`、退出码 1；修复闸门在第二轮
无新证据时停下等人，没有自动完成。

## 逐条核对（23 项全过）

渲染进程就绪、固定源 `cli:qoder`、正常任务完成/验收通过/摘要一致/事件携带验收结论/界面展示、
失败任务未自动通过/验收非 passed/测试条件 failed、接受按钮可见、接受后完成且 `risk_accepted`、
接受记录绑定用户与证据版本、失败条件保留、界面显示保留缺口、老任务可打开且验收未知、
磁盘回读（正常=passed、接受风险=risk_accepted、老任务=未写入）、老任务未被回填。
逐项结果见证据 `live-result.json` 的 `checks`（23 个键全部 `ok: true`），运行日志见
`live-run-after-fix.txt`。

## 真机中发现并修复的问题

修复前（`e8f6050`）同一个真机样本 `5484595e-7a2b-40ca-a0a9-8ad97212e0da` 暴露：
执行 Agent 把失败测试重跑成 `npm test 2>&1; printf '\n__EXIT__=%s\n' "$?"`，外壳退出码变成
printf 的 0，`checks.tests` 被记成 `passed`，任务随即以「验收通过」收尾——与 FV-01
「完全权限 + 必要测试失败不能验收通过」相反。

问题不在验收结论契约，而在验证层只认 `echo` 的退出码回显，`printf` 是同一漏洞的另一半。
`a2dedfb` 扩展现有 `maskedExitCode`：识别 printf 的唯一占位符并读回真实值，多占位符或读不到值时
按未验证处理；`repair-loop` 的换壳归一化同步覆盖 printf；`check-verify` /
`check-repair-loop` 增加 printf 包装的失败、通过、读不到值样本。
修复后 `npm run verify` 1135/1135。修复前样本见 `prefix-printf-false-pass.json`。

说明：修复后的这次真机里，执行 Agent 换成了 `echo` 包装，printf 路径由自动化回归覆盖，
没有在本次真机里再次自然出现；不把回归测试当成第二次真机观察。

## 已知缺口（移交 FV-02，不在本任务修）

- 退出码回显只覆盖命令末尾的 `echo` / `printf`。若把回显再重定向（如
  `printf 'x=%s\n' "$?" >/dev/null`）或使用多个占位符，仍可能按外壳 0 判通过。
  这属于条件级证据与命令归一化范围（FV-02），本次未扩展。
- 「本轮没有写操作」时 `verification.verified` 仍可能为 true，即使报告里的测试项失败
  （失败样本报告就是 `verified=true, checks.tests=failed`）。验收条件层已经按
  `check:tests=failed` 判成 `failed`，没有被误读成通过；但 `verification` 字段自身语义
  仍不自洽，留给 FV-02 按条件级证据统一。
- V01～V15 的其它场景（内容条件、旧证据过期、恢复/取消、界面连续流水等）分别属于
  FV-02～FV-05，本报告不宣称那些场景已验证。

## 证据

- [运行结果（修复后）](../../evidence/flow-verification-fv01-20261204/live-result.json)
- [运行日志（修复后）](../../evidence/flow-verification-fv01-20261204/live-run-after-fix.txt)
- [运行日志（修复前，printf 被误判）](../../evidence/flow-verification-fv01-20261204/live-run-before-fix.txt)
- [修复前样本报告（printf 包装）](../../evidence/flow-verification-fv01-20261204/prefix-printf-false-pass.json)
- [dev.log.txt](../../evidence/flow-verification-fv01-20261204/dev.log.txt)
- 截图：`01-pass-task.png`、`02-fail-accepted.png`（老任务截图含用户历史标题，未入库；
  该场景以 `live-result.json` 的 `old-task-viewable` / `old-task-acceptance-unknown` 与磁盘回读为证）
