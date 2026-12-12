# Runtime API 与双向 MCP 契约（E1/E2/E3/E4 首版）

日期：2026-12-09
状态：已实现并自动回归；真机验收记录见
[V4 插件、技能与双向 MCP 验收](../delivery/verification/reports/extensions-mcp-20261209/README.md)。

本文件只记录**当前代码事实**，不重复产品规划。规划见
[V4-EXTENSIONS-AND-MCP-PLAN.md](V4-EXTENSIONS-AND-MCP-PLAN.md)。

## 1. 入口与单写者

```text
桌面 IPC ───────────────┐
外部 MCP Client         │
  └ stdio 代理 → Unix socket
                         ↓
                 RuntimeApi（main/runtime-api.ts）
                         ↓
              AgentStore / TaskManager / AgentOrchestrator
```

- 唯一写入方仍是桌面主进程。对外 MCP 的 socket 由主进程持有，客户端只是第二个
  调用方；没有第二个 `agent-store.json` 写入者。
- 共享入口为 `RuntimeApi`。桌面 `task:submit` 与对外 MCP 提交都走同一个
  `submitTaskFromRaw`，选源、执行档、预算和授权规则没有第二套。
- 对外入口：`userData/mcp/thinkfusion.sock`（0600）+ 生成的
  `userData/mcp/thinkfusion-mcp.mjs` stdio 代理。客户端配置写入
  `userData/mcp/server.json`（0600），格式为：

```json
{
  "mcpServers": {
    "thinkfusion": {
      "command": "node",
      "args": ["<userData>/mcp/thinkfusion-mcp.mjs"]
    }
  }
}
```

代理在 `initialize` 的 `_meta.thinkfusion.token` 中附带本机 token；协议层不在
工具参数里传凭据。

## 2. 调用者与范围

| 来源 | token | 工作区 | 权限档 | 控制 / 审批 |
| --- | --- | --- | --- | --- |
| 桌面 | 不需要 | 全部 | 三档 | 全部任务 / 全部审批 |
| 本机 MCP 默认客户端 | `access.json` 生成 | 默认用户 home | `workspace-write` | 只控制自己提交的任务；可审批 |
| 自定义 MCP 客户端 | 单独 token | 显式配置 | 默认 `read-only` | 默认关闭；`canApprove` 单独配置 |

- 外部客户端**永远不能**申请 `danger-full-access`；申请即拒绝，错误文本点名该档。
- 外部提交必须带 `idempotencyKey` 与 `workspaceRoot`。工作区必须经 realpath 后
  落在授权根内；不存在或不是目录直接拒绝。
- 读取：自己提交的任务，或授权工作区内的任务。控制：只允许自己提交的任务，
  防止只读/旁路客户端取消别人的任务。
- **控制与审批分开**：`canControl` 允许暂停/恢复/取消；`canApprove` 才允许
  批准/拒绝工具步骤。旧客户端没有该字段时按 `canControl` 兼容，新客户端默认 false。
- token 只写入 0600 文件 `userData/mcp/access.json` 与 `server.json`；审计与普通
  日志只记录 `callerId`，不记录 token。

## 3. 幂等、游标与快照

- 幂等键：`(callerId, idempotencyKey)`，索引持久化在
  `userData/mcp/runtime-index.json`（0600，最多 2000 条）。
  - 同键同内容 → 返回原 `taskId`，`idempotentReplay=true`；
  - 同键不同内容 → 明确冲突，不新建任务。
- 事件游标：任务内 `sequence`（`AgentStore.nextSequence`）。
  - `list_events(afterSequence, limit)` 返回 `nextCursor`；
  - 游标早于仍保留的最老序号时 `truncated=true`，不伪造缺失事件；
  - `wait_task` 在出现新事件或进入终态时返回，超时如实 `timedOut=true`。
- 任务快照包含：状态、权限档、工作区、创建/更新时间、来源、冻结技能版本、
  最后事件序号、是否终态。

## 4. 交付文件

`list_deliverables` 取**全部轮次**执行报告的并集：

- `report.verification.changedPaths` → `kind=changed`；
- 每步真实结果的 `path` / `changedPath` / `files[]` → `kind=artifact`；
- 每条交付记录带产生它的 `rounds[]`。

不读模型摘要，也不只看最后一轮；修复轮没有新文件时，之前轮次的目标物仍在。

## 5. 技能导入、作用域与任务冻结

- 支持导入 `SKILL.md`、技能目录、`.tar.gz` / `.tgz` / `.zip` 技能包，以及本地 git
  仓库的指定 ref / branch / commit。仓库导入记录原始 `sourceRef` 与解析出的完整
  `sourceCommit`；技能包记录原始包路径。
- 技能包可带 `thinkfusion-skill.json` 或 `skill.json`（name/version/description）；
  清单与 SKILL.md 的名称/版本冲突时整包拒绝，不猜哪一个对。
- 检查：Markdown 相对引用不得越界；符号链接、绝对路径、`..` 一律拒绝；压缩包
  条目先校验再解压；单目录最多 500 个文件、总大小 8 MB；正文注入上限 20k 字符。
- 受管理副本：`userData/skills/<skillId>/<version>-<fingerprint8>/`；索引
  `userData/skills/index.json`（0600）。
- **作用域**：
  - `user`：所有工程可用；
  - `project`：记录 `projectRoot`（realpath）与 `projectId`（与 code-index / memory
    同一算法）。任务解析时工作区必须在 `projectRoot` 内，否则拒绝并点名所属工程。
  - 同名技能按来源与作用域区分 id；两个工程各自导入同名技能不会互相覆盖。
- 设置页「专家与技能 → 导入的技能」支持作用域、工程根目录、来源类型、仓库 ref、
  预览正文、启停、卸载；任务输入框只列当前工程可用的用户级 + 项目级技能。
- 任务创建时把技能解析成 `AgentTask.selectedSkills`（id/name/version/fingerprint/dir、
  scope、sourceKind、sourcePath、sourceRef/commit、projectRoot），执行时只读冻结副本。
  技能升级后新任务用新版；旧任务恢复仍读旧副本，副本缺失时如实报不可用。
- 停用/卸载只影响新任务；历史任务的冻结绑定继续可查，文件被卸载后明确报不可用。
- 导入阶段不执行技能里的任何脚本。

## 6. 对内 MCP Client（ThinkFusion → IDEA / 外部服务器）

- 配置：`userData/mcp/servers.json`（0600），支持 stdio 与 Streamable HTTP；
  环境变量/HTTP 头值保存其中，界面视图只显示键名。设置页「MCP 客户端」可粘贴
  IDEA 的 `Copy Stdio Config` / `Copy HTTP Stream Config`、连接、查看真实工具目录、
  勾选允许的工具、断开与移除。
- IDEA 2026.3 的 stdio 配置形状（示例端口以本机 MCP Server 设置页为准）：

```json
{
  "mcpServers": {
    "jetbrains": {
      "command": "/Applications/IntelliJ IDEA.app/Contents/MacOS/idea",
      "args": ["stdioMcpServer"],
      "env": { "IJ_MCP_SERVER_PORT": "<IDEA MCP 端口>" }
    }
  }
}
```

- 传输：
  - stdio：spawn → 换行分隔 JSON-RPC；
  - Streamable HTTP：POST JSON-RPC，服务端 `Mcp-Session-Id` 自动回传，响应支持
    `application/json` 与 `text/event-stream`；非本机 http 端点必须 https。
  SSE 专用传输与服务器主动通知 GET 流尚未接入。
- 连接：`initialize` → `notifications/initialized` → `tools/list` →
  `resources/list`（不支持 resources 不视为失败）。
- 工具范围：配置里的 `enabledTools` 省略 = 使用全部已发现工具；数组 = 只允许
  这些工具；空数组 = 一个都不启用。未启用的工具调用直接拒绝。
- 工程绑定：对声明了 `projectPath` 的工具，应用强制使用本轮任务的授权工作区；
  模型给的 `projectPath` 必须落在授权根内，否则拒绝。不接受 `projectPath` 的
  工具如果收到该字段也拒绝，不能用它切换工程。
- 风险边界：`mcp.read` 只允许只读工具（按工具名保守白名单判定）；有副作用或
  未知的工具必须走 `mcp.call`，按网关的有副作用动作逐次审批。
- 调用：按 `serverId + tool` 校验工具存在，超时 120 秒；结果、失败、耗时写入
  `userData/mcp/client-audit.jsonl`（参数只记摘要）。服务器返回 `isError=true`
  视为工具失败，不冒充成功。
- 超时、子进程退出或连接关闭导致无法确认副作用时，返回
  `sideEffectUnknown=true` 并断开连接；**不自动重试**。
- 禁止把 `thinkfusion-mcp.mjs`、`thinkfusion.sock` 或 `mcp/server.json` 配置为
  对内服务器，避免递归调用。
- 已连接且已启用的工具以数据形式注入原生工具循环的 system；模型通过
  `mcp.read` / `mcp.call`（serverId/tool/arguments）调用。

## 7. 声明式插件

- 插件来源：本地目录或 `.tar.gz` / `.tgz`，根部必须有 `thinkfusion-plugin.json`。
- 清单字段：`schemaVersion=1`、稳定 `id`、`name`、`version`、可选
  `compatibility.thinkfusion` 范围、`skills[].path`、`connections[]`、
  `permissions.mcpTools` 与 `permissions.filesystem`。
- 安装检查清单、兼容范围、技能路径（必须在插件目录内且含 SKILL.md）、
  符号链接、文件数与体积；安装不执行插件脚本。
- 连接只声明 `connection id`，实际 command/args/env 仍由用户在「MCP 客户端」
  配置；视图显示每个连接是否已配置，缺失的必需连接明确标红。
- 插件技能导入 SkillStore 时使用稳定身份键 `pluginId:相对路径`，升级不换技能 id；
  技能记录 `pluginId` / `pluginVersion`，任务 `selectedSkills` 一并冻结。
- 启停：停用插件会停用它的技能，新任务不能选择；历史任务冻结版本仍可核对。
- 升级：新增工具或提高文件权限时 `needsPermissionReview=true`，插件自动停用、
  技能停用；必须显式确认权限后才能启用。未新增权限时沿用原启用状态。
- 回退：选择上一版本，重新导入其技能并指回旧版本；旧任务冻结的新版本副本仍保留。
- 卸载：插件标记墓碑、停用其技能但保留副本，历史任务恢复仍能读冻结版本；
  新任务不再看到插件技能；重新安装会清除墓碑并恢复启用。
- 功能开关：清单可声明 `features[]`。`java-semantic-analysis` 开关只决定 Java
  语义查询的工具优先级，不放宽任务授权。开启时当前工程有 Java 源文件且问题涉及
  符号/定义/引用/调用链，system 数据点名 `mcp.read(serverId=jetbrains)` 的只读
  语义工具；用户显式指定其它工具优先；IDEA 未配置/停用时写明原因。
  实际选择或未使用原因写入任务事件。

## 8. 实现位置

| 能力 | 文件 |
| --- | --- |
| 共享应用服务 | `desktop-agent-macos/src/main/runtime-api.ts` |
| 对外 MCP 会话 | `desktop-agent-macos/src/main/mcp/server.ts` |
| socket 宿主与代理 | `desktop-agent-macos/src/main/mcp/socket-server.ts` |
| 客户端 token/范围 | `desktop-agent-macos/src/main/mcp/access.ts` |
| 对内 MCP Client | `desktop-agent-macos/src/main/mcp/client-manager.ts` |
| 技能导入 | `desktop-agent-macos/src/main/skills/store.ts` |
| 设置页 MCP 客户端 | `desktop-agent-macos/src/renderer/src/components/McpSettingsSection.tsx` |
| 设置页导入技能 | `desktop-agent-macos/src/renderer/src/components/ImportedSkillsSection.tsx` |
| 声明式插件存储 | `desktop-agent-macos/src/main/plugins/store.ts` |
| 设置页外部插件 | `desktop-agent-macos/src/renderer/src/components/ExternalPluginsSection.tsx` |
| 任务冻结字段 | `desktop-agent-macos/src/shared/contracts.ts`（`selectedSkills` / `origin`） |

## 9. 已知缺口（不得当成已完成）

- E5 独立 Host、关窗续跑、实例发现（对内 Streamable HTTP 已实现）未实现。
- 对外 MCP 未做跨用户鉴权：同机同用户进程可读 0600 配置；当前定位是同用户本地接入。
- 技能已支持用户级/项目级、技能包与本地仓库指定版本；远程仓库下载、依赖解析与
  技能包签名未实现。任务输入框已能选用技能，但还没有“按匹配策略自动推荐”。
- 声明式插件已支持目录/包安装、启停、升级、回退、权限复核与连接声明；
  依赖解析、远程插件源与签名未实现。
- 对内 MCP 已支持 stdio 与 Streamable HTTP；SSE 专用传输、服务器主动通知 GET 流、
  远程 https 服务真机与凭据撤销未做。
- 工具风险按名称白名单保守判定；MCP 协议没有统一的 readOnlyHint，未知工具一律
  按有副作用处理。
- 对外逐步审批的本机真机录音见对应验收报告；未做远程身份隔离。
