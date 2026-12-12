# 对内 Streamable HTTP 与 IDEA 分析优先开关真机验收（2026-12-09）

## 环境

- 工作树：`/Users/yalla/data/localLab/thinkfusion-ai-declarative-plugin`
- 分支：`task/declarative-plugin`
- 启动：`npm run dev:local`（Electron + CDP 9333）
- 数据目录：默认 `~/Library/Application Support/thinkfusion-ai`
- IDEA：2026.3，stdio 端口 64342，Streamable HTTP 端点
  `http://127.0.0.1:64342/stream`
- 模型：`opencode-go:deepseek-v4.1-flash`

## 一、对内 Streamable HTTP

### 配置与发现

从设置页导入：

```json
{
  "mcpServers": {
    "idea-http": {
      "type": "streamable-http",
      "url": "http://127.0.0.1:64342/stream"
    }
  }
}
```

连接结果：

```text
transport: streamable-http
serverInfo: IntelliJ IDEA MCP Server 2026.3.0.1（协议 2025-06-18）
tools: 91
启用工具: search_symbol, analyze_calls, get_symbol_info
```

截图：`mcp-streamable-http.png`

真实任务 `c98defe3-9f5c-4a1c-9b7f-9eca63822bc2` 在 match-integrate 工程调用：

```text
mcp.read(serverId="idea-http", tool="search_symbol",
         arguments={ q: "VipRoomService", limit: 20 })
```

返回 `match-integrate-service/src/main/java/com/yalla/match/vip/service/VipRoomService.java:55` 等真实位置，任务 `completed`。

### 失败与协议细节

自动回归 `check-mcp-http` 覆盖：

- `initialize` 返回 `Mcp-Session-Id`，后续 `tools/list` / `tools/call` 自动带上；
- 自定义 `Authorization` 头真实发送；
- SSE 形式的 `tools/call` 响应可解析；
- 401 与成功连接区分（401 报 `HTTP 401`，不标副作用未知）；
- 非本机 `http://` 端点被拒绝，要求 https；
- 配置导入支持 `type=streamable-http` 与 `headers`，视图只显示头名。

### stdio 回归

同一轮真机中，IDEA stdio（serverId `jetbrains`）继续可用：Java 优先开关任务
`9bf557f4-0f9f-431a-914d-2247aad07b8d` 通过 `mcp.read / search_symbol`
（serverId=`jetbrains`）完成。

## 二、IDEA Java 分析优先开关

插件 `idea-java-analysis` 清单声明：

```json
{
  "features": [{
    "id": "java-semantic-analysis",
    "label": "优先使用 IDEA 分析 Java 工程"
  }],
  "connections": [{ "id": "jetbrains", "name": "IntelliJ IDEA MCP", "required": true }],
  "permissions": {
    "mcpTools": ["search_symbol", "analyze_calls", "get_symbol_info"],
    "filesystem": "read-only"
  }
}
```

设置页「外部插件 → IDEA Java 分析」显示该开关。截图：
`idea-preference-switch.png`

### 开启

任务 `9bf557f4-0f9f-431a-914d-2247aad07b8d`，提示词只有
「查 VipRoomService 的定义位置，回答文件路径和行号。」，未点名 IDEA、未选技能。

事件记录：

```text
Java 分析优先链路：使用 IDEA MCP（serverId=jetbrains，
工具 search_symbol, analyze_calls, get_symbol_info）
```

真实工具步骤包含 `mcp.read(serverId="jetbrains", tool="search_symbol")`，任务 `completed`。

### 显式指定其它工具

提示词「不要使用 IDEA，用本地代码搜索查 VipRoomService 的定义位置」，
任务 `3ffef0f5-5187-4c96-8b8a-517b9682fd9d`：

```text
Java 分析优先链路未使用：用户显式指定了其它分析工具；本轮不使用 IDEA 优先链路
```

实际步骤为 `code.search`、`fs.search`、`fs.readFile`，没有 `mcp.read`，任务 `completed`。

### 关闭

关闭开关后，同样提示词的任务 `67870cfe-1cc1-495c-8a3f-ce4ee6a9ef6b`：

```text
Java 分析优先链路未使用：未开启「优先使用 IDEA 分析 Java 工程」，或没有启用的 IDEA 分析插件
```

实际步骤为 `code.search`、`fs.find`、`fs.readFile`，没有 `mcp.read`，任务 `completed`。

### 连接缺失

临时移除 `jetbrains` 服务器后，同类任务事件：

```text
Java 分析优先链路未使用：IDEA MCP 未配置或已停用（serverId=jetbrains）
```

提示词系统段同时写明不要声称使用 IDEA，并向用户说明原因。

## 三、自动回归

```text
npm run test:extensions-mcp → 15/15
  check-mcp-http：Streamable HTTP 握手/session/鉴权/SSE/401/https 约束
  check-plugin-lifecycle：插件生命周期 + Java 优先开关（开启、显式覆盖、关闭、缺失）
  check-mcp-client / check-mcp-socket / check-runtime-api / check-skill-import
npm run typecheck / npm run build → 通过
```

## 未覆盖

- SSE 专用传输（`type=sse`）未接入；当前只做 Streamable HTTP 与 stdio。
- Streamable HTTP 的服务器主动通知 GET 流未实现；请求/响应与 SSE 响应已支持。
- 远程 https 服务器、凭据撤销与跨用户鉴权未做真机。
- 插件/技能分发签名、依赖解析未实现。
