# Qoder 会话隔离与报告完成度验收

基线：`main@9c77b78`；工作分支 `task/qoder-session-isolation`。

## 缺陷与证据

### 1. 旧任务目标被 Qoder 注入

任务 `382049a5-e43f-4c0c-8625-ad496deecec1` 的 Qoder 会话
`/Users/yalla/.qoder/projects/-private-tmp-tf-tool-loop-live-7mVx45/845d0779-2456-4ea1-91d9-c529f44ea830.jsonl`
第 24 行 thinking 明确引用：

> Remaining active task objective: 读取 /app/project/README.md 并总结内容

随后模型调用 `mcp__thinkfusion__fs_readFile { path: "/app/project/README.md" }`，
返回 `ENOENT`。同一问题的另一个会话没有该注入，说明来源是 Qoder 用户级插件/会话
状态，而不是 ThinkFusion 请求。

处理：每个任务使用独立配置根
`userData/cli-isolation/qoder/<taskId>`，只复制 `.auth` 与 `settings.json.model`；
不复制 plugins / hooks / mcpServers。新任务显式 `--session-id`，恢复沿用同一配置根
与 `--resume`。没有用 `--append-system-prompt` 或提示词覆盖来掩盖问题。

真实 CLI 单独核验（临时目录，未改用户数据）：隔离根内只有 `.auth` 与
`settings.json`，Qoder 1.1.105 返回 `result=OK`、`session_id` 为指定值，输出中没有
`plugin_tf523` / 旧 objective system-reminder。

### 2. 已验证完成仍被反复开修复轮

任务 `c88651fe-c33b-4618-b585-f64bf2542871` 共产生 13 份报告，第 1 轮已经写出
`hello.html` 并回读成功，但报告因一次 `app.open` 参数错误（同轮稍后重试成功）
和一次截图权限失败被判 `partial`；规则评审把两条失败都列为待修问题，
`cycle.decision` 连续 `REPAIR`。

任务 `382049a5-…` 第 1 轮写 `test.txt` 与回读都成功，只因多读了一次
`/app/project/README.md` 失败被判 `partial`。

处理：

- `assessExecutionCompletion()` 统一判定报告完成度：更晚的相同调用成功算已恢复；
  未恢复的写失败阻塞；已有真实写入/检查证据时，非写辅助失败不阻塞；
  只读任务没有交付证据时的读取失败仍然阻塞。
- 报告 `status` 与 `nextAction` 使用同一判定。
- 规则评审只把阻塞失败列为待修问题；已恢复/辅助失败保留在报告与活动流中，
  但不再触发修复轮。
- `ToolGateway` 允许同内容 `fs.writeFile` 幂等重发；完全权限档不再在网关层
  要求先读，交给文件系统工具绑定 `expectedHash` 后原子覆盖。

## 自动化验证

```
npm run verify
```

结果：类型检查通过；1108 项回归全通过。

定向覆盖：

- `test:cli-answer`：Qoder 新任务使用任务级配置根与显式 session id；
  同一任务恢复沿用原 session 与配置根；缺少 `taskId` 明确拒绝。
- `test:repair-loop`：失败读取 + 成功写入/回读、截图/app.open 辅助失败不阻塞；
  未恢复写失败、只读失败仍阻塞；失败写入相同调用重试成功按已恢复处理。
- `test:exec-review`：已恢复/辅助失败不进入规则评审待修项。
- `test:tool-gateway`：同内容重发幂等；完全权限覆盖不要求先读。

## 真机验收

启动方式：从本任务工作树执行 `npm run dev:local`（CDP 9333），先停掉旧实例，
未并行开第二套数据。数据目录固定为默认
`~/Library/Application Support/thinkfusion-ai`；执行档固定
`executionMode=cloud`、单模型、`leadAgentId=cli:qoder`、完全权限，未换源。

### 任务 A：新建文本文件

`735f5e16-9df3-4945-96f5-712bb8c93b2c`
（`在当前工作区新建 hello.txt…写完读一遍确认内容`）

- 1 轮完成；2 个工具步骤全部完成，0 失败。
- `report.status=completed`、`nextAction=complete`、`verified=true`、
  `fullyVerified=true`、`changedFiles=1`。
- 交付物：`/private/tmp/tf-qoder-verify-20261203a/hello.txt`，内容为
  `hello from qoder isolation`。
- Qoder 会话：`cli-isolation/qoder/735f5e16…/projects/.../473c137b-….jsonl`，
  搜索不到 `/app/project`、`Remaining active task objective`、`plugin_tf523`。
- 隔离配置根只有 `.auth`、`settings.json`（仅 `model`）和 Qoder 自己生成的空
  `plugins/`；没有用户级插件文件。

### 任务 B：生成网页

`af7ea74b-30a2-4dd3-be44-5c2d5edba08f`
（`生成一个 hello world 网页，文件名 hello.html，浏览器可以打开`）

- 第 1 轮：写 `hello.html` 成功，后续 `shell.run ls/open` 成功，但没有回读；
  报告 `completed` 但 `verified=false`，规则评审要求补验证 → 开 1 轮修复。
- 第 2 轮：再次写同一个 `hello.html`（内容相同）成功，随后 `fs.readFile` 回读成功；
  报告 `completed` / `verified=true` / `fullyVerified=true`，决策 `COMPLETE`。
- 证明网关的幂等写入修复在真机生效：同内容重写已有文件没有再报
  “目标文件已存在，必须先读取它再修改”。
- Qoder 会话 `a33245a1-…` 同样没有旧任务 objective / 用户插件注入。

两轮里的失败步骤全部是 0；第 1 轮的修复是模型没有回读造成的正常验证补证，
不是截图权限/app.open 失败触发的无限修复轮。缺陷样本 `c88651fe…` 的 13 轮
循环未在新基线复现。
