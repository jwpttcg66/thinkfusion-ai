# 步骤 1 · 固定基线并复现错误

基线：`main@9b61397`（2026-12-13）。任务分支 `task/engineering-agent-overall`。
探针：`desktop-agent-macos/scripts/probe-engineering-step1.mjs`
（`npm run build:test && node scripts/probe-engineering-step1.mjs`）。
本页记录源码可复现的行为；真机窗口行为未在本轮验证。

## 1. 调用链

命令从工具调用到终态判定的实际路径（文件均相对 `desktop-agent-macos/src`）：

1. **注册**：`agent/tools/*` 声明 `test.run`、`shell.run`、`code.run`、`code.diagnostics` 等工具与参数。
2. **授权**：`main/ToolGateway`（`tool-gateway.ts`）、`agent/policy.ts`、`agent/step-approval.ts`
   决定这次调用是否获权、在哪个工作区执行。
3. **执行**：`agent/index.ts` 原生工具循环调用 Runtime，返回 `StepResult`
   （`tool`、`status`、`args`、`result{ exitCode, stdout, stderr, timedOut, cwd, changedPaths }`）。
4. **证据分类**：`shared/verification-evidence.ts`
   `stepEvidenceKinds()` → `shellEvidenceKinds()`（正则判断 compile/tests/run/diagnostics）、
   `maskedExitCode()`（从 `$?`/`PIPESTATUS` 回显与管道推断真实退出码）、
   `requestedEvidenceKinds()`（从用户原话推断要求）。
5. **验证**：`agent/verification.ts` `verifyExecution()` 汇总
   `checks.{compile,run,tests,diagnostics}`、`verified`、`fullyVerified`、`reasons`；
   `assessExecutionCompletion()` 给出 blocking/auxiliary 失败。
6. **目标契约**：`main/engineering/goal-contract-runtime.ts`
   `evidenceFromReport()` 生成证据链接，`commandAttemptsFor()` 再次调用 `maskedExitCode()` 判定显式命令。
7. **审核**：`main/engineering/review.ts` `ruleReview()` 读取 `report.verification`
   并把 `blockingReasons()` 原样并入 issues，同时用 `stepEvidenceKinds()` 判断「有没有可观察动作」。
8. **修复循环**：`shared/repair-loop.ts` `evidenceFacts()`、`commandOutcomes()`、
   `shouldOpenRepairRound()`（第三次调用 `maskedExitCode()`）。
9. **决策**：`shared/cycle-decision.ts` `decideCycleAction()` 与
   `shared/completion-decision.ts` 把以上结果映射为 `CONTINUE / REPAIR / COMPLETE / ...`。

同一份执行记录在 4、5、6、7、8 处被分别解释，这就是「同一失败多次出现」的结构原因。

## 2. 最小样本（今日行为 → 预期行为）

| # | 样本 | 今日行为 | 预期 | 最早偏差 |
|---|---|---|---|---|
| 1 | `shell.run: echo npm test`，退出 0 | `tests: passed`，`verified=true` | 无测试证据，`tests` 应为未提供 | `shared/verification-evidence.ts` `shellEvidenceKinds()`：`SHELL_TEST` 对命令文本匹配，未证明执行 |
| 2 | `shell.run: true || npm test`，退出 0 | `tests: passed`，`verified=true` | 无测试证据（短路未执行） | 同上：正则不分析短路/条件结构 |
| 3 | `shell.run: npm test | tee test.log`，外壳 0，stdout `1 test failed` | `maskedExitCode=null` → `tests: failed`，`verified=false`（已按契约处理） | `maskedExitCode()` 管道分支；缺子命令真实结果时保持未知，符合计划 |
| 4 | 用户要求「跑测试并确认旧版本数据仍能读取」，只跑 `test.run: npm test` 成功 | `tests: passed`，`verified=true`，`fullyVerified=true`；`requestedEvidenceKinds` 只有 `tests` | 模型验收指出业务项缺证据，只允许补对应验证 | 不存在验收项层；`requestedEvidenceKinds()` 只识别测试/编译/运行/诊断，不绑定用户点名的业务条件 |
| 5 | 同一失败：`fs.edit` + `test.run npm test` 退出 1 | 验证给出 4 条 reasons；审核再出现同样 4 条 + `test.run 执行失败：未知原因`（共 5 条） | 同一问题 ID、一次修复派发 | `main/engineering/review.ts` `ruleReview()`：直接复制验证 reasons，并对同一步骤另报「执行失败」 |

样本 5 的修复事实指纹（`repair-loop.evidenceFacts`）为
`write:fs.edit:completed:…`、`check:tests:failed`、`changed:src/a.ts`，
说明修复闸门本身只看到一条失败事实，重复发生在审核问题文本层。

## 3. 分界

- **源码可复现**：样本 1～5（探针输出见上表）。
- **历史真机已见**：STATUS.md 记载的 10m 样本中「定向测试 0 失败被写成新的全量基线」、
  「计划外改动误报」、「运行 npm test 被当成运行程序」。
- **当前仍待实测**：真实窗口中的审核卡与修复派发次数；本轮不启动真机。

## 4. 回归入口

`desktop-agent-macos/scripts/probe-engineering-step1.mjs` 可随时重跑；
后续步骤改变行为时以本页表格为对照，并在步骤 6 把样本转成断言。
