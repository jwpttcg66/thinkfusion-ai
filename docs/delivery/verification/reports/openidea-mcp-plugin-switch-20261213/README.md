# OpenIDEA MCP 内置插件开关验收（2026-12-13）

## 范围

修正两个问题：

- OpenIDEA MCP 原来藏在「添加」展开区，仍要手动点「添加 OpenIDEA」。
- MCP 页面把内置服务器和插件声明的连接分成不同分组，两个工具看起来像两套东西。

现在 OpenIDEA 是启动时自动登记的内置 MCP 插件：MCP 页直接显示，只有一个开关；
所有服务器在同一列表、同一种行布局中呈现，不再有「内置 MCP 插件 / 来自插件」分组。

## 实现

- `desktop-agent-macos/src/shared/mcp-presets.ts`：内置 OpenIDEA 预置
  `openidea --mcp-stdio`。
- `McpClientManager.ensureServer()`：启动时缺配置则自动登记，已有配置原样保留。
- `desktop-agent-macos/src/main/index.ts`：应用启动自动登记；已启用的内置插件自动重连。
- `McpSettingsSection.tsx`：删除手动添加、项目路径和移除入口；打开开关时启用并连接，
  关闭时停用并断开；服务器统一成一个列表，状态决定显示连接、刷新、断开等动作。
- 只有内置 OpenIDEA 不提供「移除」，避免用户删掉后下次启动又出现；其它服务器保留原操作。

## 自动化

```bash
npm run typecheck    # 通过
npm run test:mcp-client  # 5/5
npm run build        # 通过
```

回归覆盖：

- 启动登记只创建一条 `openidea`，默认关闭；
- 已有 OpenIDEA 配置（包括 `--project` 与启用状态）不会被 `ensureServer` 覆盖；
- 设置页没有「添加 OpenIDEA」、项目路径输入或 `saveMcpServer` 手动添加调用；
- 设置页仍通过 `setMcpServerEnabled` 与 `connectMcpServer` 驱动开关。

## 真机

使用默认数据目录 `~/Library/Application Support/thinkfusion-ai`，从任务工作树执行
`npm run dev:local`。

验证结果：

- 启动后 `mcp/servers.json` 自动出现 `openidea`，命令
  `/Applications/OpenIDEA.app/Contents/MacOS/openidea --mcp-stdio`，默认 `enabled=false`。
- MCP 页只有一个服务器列表，没有「内置 MCP 插件 / 来自插件」分组；
  OpenIDEA 与 jetbrains 使用相同行布局。
- 没有「添加 OpenIDEA」按钮、OpenIDEA 项目路径输入或移除按钮。
- 实际打开 OpenIDEA 开关后，状态变为「已连接 · 66 个工具」，显示
  `工具：66/66 已启用`；关闭开关会停用并断开。
- 重启应用时，已启用的 OpenIDEA 会自动重新连接。

截图：[window.png](../../evidence/openidea-mcp-plugin-switch-20261213/window.png)。  
窗口事实：[window.json](../../evidence/openidea-mcp-plugin-switch-20261213/window.json)。  
自动登记事实：[registration.json](../../evidence/openidea-mcp-plugin-switch-20261213/registration.json)。

## 未验证

- 只验证了 OpenIDEA MCP 的连接与 66 个工具的真实发现，没有逐个调用全部工具。
- OpenIDEA 应用未启动或其 IDE MCP Server 关闭时的失败提示未单独做真机截图；
  连接失败会在同一行显示错误，开关保持可重试。
