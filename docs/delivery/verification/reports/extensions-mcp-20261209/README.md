# 插件、技能与双向 MCP 真机验收（2026-12-09）

## 环境

- 工作树：`/Users/yalla/data/localLab/thinkfusion-ai-extensions-mcp`
- 分支：`task/extensions-mcp`
- 启动方式：`npm run dev:local`（Electron + CDP 9333）
- 数据目录：默认 `~/Library/Application Support/thinkfusion-ai`（未设置 `THINKFUSION_USER_DATA`）
- 模型来源：设置中的云端单模型 `opencode-go:deepseek-v4.1-flash`（`executionMode=cloud`）
- 外部客户端：独立 Node 进程，使用应用生成的 stdio 代理
  `~/Library/Application Support/thinkfusion-ai/mcp/thinkfusion-mcp.mjs`

## 已通过

### 1. 对外入口与文件权限

```text
srw-------  thinkfusion.sock
-rw-------  access.json
-rw-------  server.json
-rw-------  runtime-index.json
-rwxr-xr-x  thinkfusion-mcp.mjs
```

独立客户端 `initialize` 返回：

```json
{"name":"thinkfusion","version":"1.0.0"}
```

`tools/list` 返回 14 个工具：提交、查询、等待、事件、报告、交付、暂停/恢复/取消、
批准/拒绝步骤、批准计划、技能列表。

### 2. 外部提交真实任务，桌面看见同一 taskId

外部客户端提交：

```json
{
  "prompt": "只读检查：读取仓库根目录 README.md，回答文件是否存在以及第一行标题。不要修改任何文件。",
  "permissionPreset": "read-only",
  "workspaceRoot": "/Users/yalla/data/localLab/thinkfusion-ai-extensions-mcp",
  "idempotencyKey": "real-device-1796796195320"
}
```

- `taskId`: `c270c971-628a-442d-888a-127eb8fa5549`
- 初始 `planning` → `executing` → `completed`，`origin.callerId=local-default`
- 执行报告含真实 `fs.stat` / `fs.readFile` 结果（README.md，1056 字节，sha256 已记录）
- 用同一 `idempotencyKey` 与同一内容重放：返回同一 `taskId`，`idempotentReplay=true`
- 桌面任务列表同时出现该任务，见 `desktop-task-list.png`
- 只读任务的 `list_deliverables` 返回 `[]`：读取到的输入文件不再被当成交付物

### 3. 技能导入、任务冻结与升级

导入真实目录技能 `skill-tf-real-skill-check-b403a85e`（含 `references/note.md`）：

- 版本 `1.0.0`，2 个文件，引用检查 `ok=true`
- 外部提交任务 `095adfca-f96d-4e0e-bd3d-71a2f0af13eb` 并传入该 `skillId`
- 任务快照的 `skills` 字段记录该技能 `1.0.0` 与指纹
- `round.answer` 中出现技能正文要求的标记 `TF-SKILL-LOADED-REAL`，说明冻结版本正文
  确实进入本轮 system；同轮真实执行了 `fs.list`
- 升级到 `2.0.0` 后：
  - 技能列表显示当前 `2.0.0`
  - 旧任务仍显示 `1.0.0`，旧版本目录保留
- 停用后外部用同一 `skillId` 提交，返回明确错误：
  `技能已停用：tf-real-skill-check（skill-tf-real-skill-check-b403a85e）`，没有创建任务
- 验收结束后卸载测试技能并删除只读测试客户端；历史任务记录保留

### 4. 取消真实执行中的任务

外部提交 `workspace-write` 任务：

```text
taskId: da57001b-33f0-4077-b4c8-d483062caa65
```

观察到 `executing` 后调用 `thinkfusion_cancel_task`，任务进入 `cancelled`，
`error=用户取消任务`。随后检查没有残留的 `tsc --noEmit` / `npm run typecheck` 进程。

### 5. 另一个客户端不能越权

新增只读客户端（`canSubmit=false`、`canControl=false`、`maxPermissionPreset=read-only`），
用它的 token 连接代理提交任务：

```json
{"error":"当前客户端没有提交任务权限"}
```

随后删除该测试客户端。

### 6. 最终代码复跑（事件边界）

最后一次代码修改（交付文件过滤读取结果、对外事件去掉 `nativeHistory`/`sourceFacts`）
之后重新启动应用，用同一代理读取既有任务事件：

```text
TEXT_BYTES 37367
HAS_NATIVE_HISTORY false
HAS_SOURCE_FACTS false
HAS_EVENT true
```

同时确认只读任务的 `list_deliverables` 返回 `[]`。应用退出后释放 socket 与单实例锁。

## 自动回归

```text
npm run test:extensions-mcp  → 12/12
  check-skill-import.mjs      → 2/2
  check-runtime-api.mjs       → 2/2
  check-mcp-client.mjs        → 1/1
  check-mcp-socket.mjs        → 1/1（真实 socket + 代理进程）
npm run typecheck             → 通过
npm test 相关旧回归           → tool-gateway 14/14、capabilities 18/18、
                                 native-task-runner、native-task-lifecycle、cli-tool-bridge 通过
npm run build                 → 通过
```

## 未覆盖 / 未实现

- E5 独立 Host、关窗续跑、实例发现、Streamable HTTP：未实现。
- 对内 MCP Client 只有自动回归（真实子进程 stdio、发现、调用、崩溃标记未知），
  没有在设置页配置后由真实任务调用；界面入口未做。
- 技能导入目前没有设置页面板，验收通过主进程 API 导入。
- 未做真实“两个项目同名技能”验收；自动回归覆盖同名不同来源得到不同 id。
- 未做真实暂停/恢复、步骤审批（只读与取消任务没有触发逐次审批）。
- 对外 MCP 是同用户本机接入，不是跨用户鉴权；0600 文件是可依赖的边界。
