# Python `code.run` 真机核验（2026-12-09）

## 结论

**Python 执行正常，现有 `code.run` 能被当前选中的云端模型实际调用；成功的 Python
检查结果能进入最终验收。失败断言也能保留为 `step.failed` 和首轮 `partial` 报告，
但跨修复轮不会继续作为阻塞项带到最后。**

本次是验证任务，没有改执行代码。

## 环境

- 代码：`main@4e591c3`
- 启动：默认数据目录下 `electron-vite dev`（CDP 9333），未设 `THINKFUSION_USER_DATA`
- 执行来源：`opencode-go:deepseek-v4.1-flash`（云端、单模型、`workspace-write`）
- 工作区：`/tmp/tf-python-check`
- 本机解释器：`/Library/Developer/CommandLineTools/usr/bin/python3`，Python **3.9.6**
- 标准库 `json` / `csv` / `hashlib` / `statistics` 可用

## 成功路径（真实任务）

提示要求只调用一次 `code.run`（`language=python3`），读取 `data.json`、统计 3 条记录、
检查 id 唯一，并用 `assert` 断言两个条件。

事件里的真实结果：

```json
{
  "language": "python3",
  "scriptPath": ".thinkfusion/tmp/run-20261209031703-305fc7/main.py",
  "cwd": "/private/tmp/tf-python-check",
  "sandboxed": true,
  "sandboxReason": "sandbox-exec 生效，只能写授权目录与系统临时目录",
  "exitCode": 0,
  "stdout": "{\"count\": 3, \"unique\": true, \"python\": \"3.9.6\", \"executable\": \"/Library/Developer/CommandLineTools/usr/bin/python3\"}\nPYTHON_CHECK_OK\n",
  "stderr": "",
  "durationMs": 114,
  "timedOut": false,
  "truncated": false
}
```

最终验收：

- `task.completed`：`summary = 执行完成，验证通过`
- `verification.checks.run.status = passed`，`exitCode = 0`
- `output` 保留了脚本 stdout 的第一行 JSON
- `acceptance.conditions` 中 `check:run` 为 `passed`，`evidenceRefs` 指向本轮
  `report:<roundId>`
- 最终回答逐项列出 `scriptPath`、`exitCode`、`stdout`、`stderr`

## 失败路径（真实任务）

把断言改成 `assert len(rows) == 4`（数据实际 3 条）。真实结果：

- `code.run` 退出码 **1**
- `step.failed`：`code.run`，`error = 代码退出码 1`
- 首轮 `report.ready`：
  - `status = partial`
  - `verified = false`，`fullyVerified = false`
  - `checks.run = {status: failed, exitCode: 1, detail: "代码退出码 1"}`
  - `reasons = ["程序运行失败（运行命令，退出码 1）"]`

任务**没有**被错误标成完成；它停在 `report_pending`，最终原因是连续 4 轮无进展，
等待用户接受未验证或改需求。

### 这里有一个真实缺口

后续 4 轮没有工具调用，每轮 `report.ready` 都变成：

```json
{
  "status": "completed",
  "verified": true,
  "fullyVerified": true,
  "checks": { "run": { "status": "skipped" } },
  "reasons": ["本轮没有写操作，无需验证"]
}
```

原因是 `verifyExecution()` 只接收**本轮**的 `StepResult`；失败的 `code.run` 在第 1 轮，
后续空轮没有运行证据，于是各自判“无需验证”。失败项仍留在原始事件和首轮报告里，
但没有成为跨轮阻塞项，任务最后以“连续无进展”停下，而不是“Python 断言失败”。

## 权限与错误反馈

同一份 `runCode` 实现直接核验：

- `read-only`：拒绝，错误 `当前权限为「仅可查看」，不能执行代码`
- 缺少第三方包：Python 退出码 1，stderr 为 `ModuleNotFoundError: No module named ...`
- PATH 中没有 `python3`：退出码 71，stderr 为
  `sandbox-exec: execvp() of 'python3' failed: No such file or directory`
- 成功运行：`sandboxed = true`，脚本落在 `.thinkfusion/tmp/run-*/main.py`，报告返回真实路径

## 评价

已满足：

- 解释器可用，标准库足以做日志统计、JSON/CSV 对账、文件指纹和小型断言
- 所选云端来源能调用 `code.run`，不是“工具注册了但执行来源用不到”
- 用户能在事件与最终回答里看到脚本路径、退出码、stdout、stderr
- 成功运行的证据进入最终验收；`read-only` 仍拒绝执行
- 缺包/缺解释器有真实 stderr，不伪装成功

仍需补：

1. **解释器预检**：运行前显示将使用哪个 `python3`、版本是什么；目前只能靠脚本自己打印
   `sys.executable`。
2. **失败证据跨轮保留**：一次失败的 `code.run` 应作为后续修复轮的阻塞项，直到被同一
   条件的新成功结果覆盖；不能让空轮用“没有写操作”冲掉。
3. **停止原因指向失败条件**：现在是通用的“连续无进展”，应优先写“第 N 轮 Python 断言失败：
   expected 4, got 3”。

## 未覆盖

- 未随应用分发 Python；只核验本机 `python3`
- 未验证第三方依赖齐全的表格/图表任务
- 未验证 CLI 源端执行下的 `code.run`（本次是云端模型 + 应用执行）
