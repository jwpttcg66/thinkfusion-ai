# IDEA MCP 接入与对外审批 / 暂停恢复真机验收（2026-12-09）

## 环境

- 工作树：`/Users/yalla/data/localLab/thinkfusion-ai-mcp-idea-approval`
- 分支：`task/mcp-idea-approval`
- 启动：`npm run dev:local`（Electron + CDP 9333）
- 数据目录：默认 `~/Library/Application Support/thinkfusion-ai`（未设置 `THINKFUSION_USER_DATA`）
- 模型：云端单模型 `opencode-go:deepseek-v4.1-flash`
- IDEA：`IntelliJ IDEA 2026.3`，MCP Server 已启用，本机端口 `64342`
- 外部客户端：应用生成的 stdio 代理
  `~/Library/Application Support/thinkfusion-ai/mcp/thinkfusion-mcp.mjs`

## 一、ThinkFusion → IDEA（MCP Client）

### 配置入口

在真实窗口设置页执行导入（与粘贴 IDEA `Copy Stdio Config` 同一 IPC）：

```json
{
  "mcpServers": {
    "jetbrains": {
      "command": "/Applications/IntelliJ IDEA.app/Contents/MacOS/idea",
      "args": ["stdioMcpServer"],
      "env": { "IJ_MCP_SERVER_PORT": "64342" }
    }
  }
}
```

结果：

```text
id: jetbrains
status: ready
serverInfo: IntelliJ IDEA MCP Server 2026.3.0.1（协议 2025-06-18）
发现工具：91
启用工具：search_symbol, analyze_calls, get_symbol_info, get_project_modules
```

截图：`mcp-settings-idea.png`

### 真实 Java 工程任务

外部 MCP 提交只读任务 `186b6122-f986-4d03-a8ce-c9ec1fde1317`，工作区
`/Users/yalla/data/yallagitlab/LoginCenter`（Gradle 多模块：`logincenter-proto` /
`logincenter-service`），要求用 IDEA 工具分析 `LoginCenterGrpcServiceImpl.loginAuth`。

任务 `completed`。执行报告里的真实工具调用：

- `mcp.read / search_symbol`：`q=LoginCenterGrpcServiceImpl`，应用注入
  `projectPath=/Users/yalla/data/yallagitlab/LoginCenter`，返回
  `logincenter-service/src/main/java/com/yalla/logincenterservice/grpc/service/LoginCenterGrpcServiceImpl.java:47`
- `mcp.read / analyze_calls`：`symbolFqn=…LoginCenterGrpcServiceImpl.loginAuth`，
  `analysisKind=INCOMING_CALLS`，`depth=1`，`timeout=120000`，返回调用树与
  proto 生成类的 `invoke` 节点

桌面任务列表出现同一 `taskId`。截图：`desktop-idea-task-list.png`

### 边界

- 只读任务走 `mcp.read`；有副作用工具在 `mcp.read` 直接拒绝。
- `projectPath` 越界（如 `/tmp`）直接拒绝，不能借 IDEA 工具切换工程。
- 撤销 IDEA 或端口变化时会报连接/工具错误，不冒充成功。

## 二、外部客户端审批

### 批准

外部提交 `7d669945-4e87-4b52-bfbc-b58c34da2ffe`（`workspace-write`，
工作区 `/Users/yalla/data/localLab/approval-lab-tf`），要求创建 `hello.txt`。

- 收到真实 `step.approval`：`tool=fs.writeFile`，
  `argsPreview={"path":"hello.txt","content":"APPROVED-REAL"}`，任务为 `executing`
- 批准前磁盘不存在 `hello.txt`
- 调用 `thinkfusion_approve_step` 后任务完成，`hello.txt` 内容为 `APPROVED-REAL`
- 报告包含真实 `fs.writeFile`

### 拒绝

外部提交 `97702beb-c3b9-4649-9122-3721510ac8da`，要求创建 `reject.txt`。

- 收到 `fs.writeFile` 审批
- 调用 `thinkfusion_reject_step`（原因：验收拒绝）
- `reject.txt` 没有被创建；随后取消任务，终态 `cancelled`

### 控制与审批分离

新增客户端（`canControl=true`、`canApprove=false`）提交
`70e51606-a2c2-4975-ab00-ebec1a850fa6`：

- 收到审批后调用 `approve_step` 返回 `isError=true`：
  `当前客户端没有审批权限`
- 同一客户端调用 `cancel_task` 成功，任务 `cancelled`

## 三、暂停与恢复

外部提交 `c9b4a428-7b1f-4ac6-90df-20be4f371d61`，要求依次创建
`first.txt` 与 `second.txt`，每次写盘都需要审批。

- 批准并完成 `first.txt` 后暂停：状态 `paused`
- 暂停 4 秒后：`first.txt` 存在，`second.txt` 不存在，事件序号无新增
- 恢复：任务回到 `planning` 并继续
- 批准第二次写盘后任务 `completed`
- 最终 `first.txt=FIRST`（未重复写），`second.txt=SECOND`

## 四、技能设置页

真实窗口导入 `idea-java-analysis`（版本 1.0.0，2 个文件，引用检查通过），
设置页「专家与技能」显示版本、来源、文件与引用状态。截图：`imported-skill-settings.png`。

## 五、组合链路

外部提交 → 加载已导入的 `idea-java-analysis` 技能 → 调用 IDEA 工具 → 返回工程结果。

- 技能升级到 `1.1.0`（保留 `1.0.0` 副本），外部提交任务
  `f6f86e69-6c0e-4225-8467-05f0537a4136`，工作区 LoginCenter，`read-only`
- 任务快照冻结技能：
  `skill-idea-java-analysis-024e12ee / 1.1.0 / 指纹 639b8f3d…`
- 执行报告中的真实调用：`mcp.read / search_symbol` 与
  `mcp.read / analyze_calls`（serverId=`jetbrains`，projectPath 由应用注入）
- 回答包含
  `logincenter-service/src/main/java/com/yalla/logincenterservice/grpc/service/LoginCenterGrpcServiceImpl.java`
  的类声明与 `loginAuth` 方法行号、`INCOMING_CALLS` 调用关系
- 任务 `completed`；整个过程没有使用 fs/code 工具写文件
- 另提交短任务 `f893ed7f-1e6c-46a1-8f54-55776fafed23`，事件流出现真实记录：
  `本轮加载技能：idea-java-analysis v1.1.0（skill-idea-java-analysis-024e12ee，指纹 639b8f3df8ad）`

验证中发现并修复：MCP 工具返回 `ok:false` 时，本地插件原先仍按“步骤完成”记录，
模型会看到完成但结果里是错误。现在按失败步骤返回真实 error，不冒充成功。

## 自动回归

```text
npm run test:extensions-mcp → 7/7
  check-mcp-client / check-runtime-api 覆盖：
  IDEA 风格 stdio、配置导入去重、enabledTools、projectPath 绑定、
  mcp.read 拒绝副作用工具、工具级 isError/ok:false 按失败步骤返回、
  canControl/canApprove 分离
npm run test:capabilities → 18/18（mcp.read 加入清单）
npm run test:tool-gateway → 14/14
npm run test:prompt-policy → 4/4
npm run typecheck / npm run build → 通过
```

## 未覆盖

- SSE / HTTP 对内连接未实现，当前明确拒绝。
- 插件声明式清单、项目级技能作用域、E5 独立 Host 未实现。
- IDEA 调用超时仍以工具错误返回；未做自动重试。
- 真实窗口验证期间发现另一个并发任务实例也在使用默认数据目录；已停止并用本任务实例独占后重新验证。
