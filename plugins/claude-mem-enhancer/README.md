# Claude-Mem 记忆增强器

把 Claude-Mem 接到 ThinkFusion 的外部记忆增强器（`memoryEnhancer`）契约上。

## 为什么需要适配器

Claude-Mem 的 MCP 工具是 `search`、`timeline`、`get_observations`、`save_memory` 等，
没有契约要求的 `health_*` 工具，`search` 也不符合只读前缀 `search_`。因此不能直接
把 Claude-Mem 配成增强器连接，需要本目录的适配器对外暴露：

- `health_check`
- `observe_event`（写入 Claude-Mem 的 `save_memory`）
- `search_memory`（调用 Claude-Mem 的 `search` + `get_observations`）

适配器只把宿主主动发送的已脱敏事件写进 Claude-Mem；不会写 ThinkFusion 的 active 记忆。

## 前置

- 已安装 Claude-Mem（`npx claude-mem install`），或已有可用的 `claude-mem` 命令。
- 建议给增强器一个独立的 `HOME`（例如专门的运行时目录），避免和 agent hooks 混用。

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `CLAUDE_MEM_CLI` | Claude-Mem CLI 路径；默认找 `vendor/claude-mem/dist/npx-cli/index.js`，否则用 PATH 里的 `claude-mem` |
| `CLAUDE_MEM_HOME` | 传给 Claude-Mem 子进程的 `HOME`；不设则沿用当前 HOME |
| `CLAUDE_MEM_PROJECT` | 可选，写入/检索时使用的 Claude-Mem 项目名 |

## 接入

1. 在「应用」页安装本插件（目录或打包后的 `.tar.gz`），确认权限。
2. 在「MCP」页添加 stdio 连接 `claude-mem`：
   - 命令：`node`
   - 参数：`<本目录>/server/claude-mem-adapter-mcp.mjs`
   - 环境变量按需设置上面的三项。
3. 在「增强插件」页启用，把目标项目加入 allowlist；GLOBAL 默认关闭。
4. **不要**再把 `claude-mem` 当作普通 MCP 连接使用；增强器需要独占该连接。

## 数据策略

清单声明 `retention: session`、`deleteOnDisable: false`、`externalDeletion: manual`。
Claude-Mem 的数据保留与删除由它自己的运行时和 `~/.claude-mem` 配置管理。
