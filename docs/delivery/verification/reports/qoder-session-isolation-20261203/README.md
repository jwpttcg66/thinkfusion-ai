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

真机必须使用默认数据目录 `~/Library/Application Support/thinkfusion-ai`，
固定 `cli:qoder`，不换源。最新基线真机结果记录在本任务合并前的验收记录里；
没有真机证据时不把本项标为 `VERIFIED`。
