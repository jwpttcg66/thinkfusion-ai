# ThinkFusion Runtime 与 MCP 长期规划

- 日期为 2026-12-01。
- 文档性质为后续架构规划，归属流程收敛任务书的 P1-07 外部能力增强。
- 本次核对范围为 `main@700ae83d44bf412d5948ff833abafe8f898293c2` 的相关代码与文档。
- 实现状态统一查看 [STATUS.md](../delivery/STATUS.md)，本文件只维护设计、依赖和验收要求。
- 配套文档包括 [流程收敛任务书](../delivery/plans/active/V4-FLOW-CONVERGENCE-TASK-BOOK.md) 与 [外部能力路线图](V4-EXTERNAL-CAPABILITY-ROADMAP.md)。

2026-12-09 补充 [插件、技能与双向 MCP 总体规划](V4-EXTENSIONS-AND-MCP-PLAN.md)及 [实施计划书](../delivery/plans/active/V4-EXTENSIONS-AND-MCP-TASK-BOOK.md)。本文继续维护 Runtime、Host 与协议细节。整体工程包的依赖及验收以实施计划书为准。

## 1. 开发顺序与启动条件

2026-12-01 用户决定先保存 MCP Server 方案并列入规划。
近期顺序为现有验收脚本整理、P0 主链定向验收、流程整合，再按外部调用需求启动 Runtime API 与 MCP。
MCP 服务化作为后续能力进入 P1-07，当前开发使用现有应用接口和 CDP 附着真机。

验收可通过 OpenIDEA 的 ThinkFusion Dev 或等价的 `npm run dev:local` 启动，沿用默认数据目录。
复用已有实例、按视觉问题需要截图、核对运行版本，可以先减少当前开发干扰。
网页登录、原生权限和系统集成仍按真实环境验证，≥2 小时无人值守验收沿用暂缓决定。

未来启动服务化前核对以下条件。

- P0 权限、上下文、证据、角色门禁和统一决策已有对应回归及真实执行证据。
- 有明确的外部 Agent、CLI、自动化或独立客户端接入需求。
- 已确定需要开放的命令、查询、权限和数据范围，按最小接口实施。
- 如需无窗口继续任务，再启动独立 Host 的进程拆分。

这些条件用于后续服务化任务的范围确定。已有开发与验收继续按当前任务书推进。

## 2. 当前代码事实

本次按相关入口核对，范围限于服务化涉及的装配、事件和持久化链。

- `desktop-agent-macos/src/main/index.ts` 的 `registerIpc` 装配桌面业务入口，`trustedUiSender` 校验桌面调用者。外部接口需要自己的身份校验，接到同一业务服务。
- 同文件装配 `ConversationRunner`、`AgentOrchestrator`、规划主导选择、审批和任务控制。它们是服务化的复用对象。
- `desktop-agent-macos/src/main/agent-manager.ts` 使用 Electron `utilityProcess` 管理执行进程。独立 Host 需要抽出进程传输接口并保留现有执行契约。
- `desktop-agent-macos/src/main/index.ts` 的 `emit` 在事件写入异常后仍继续广播。可靠外部订阅需要补齐落盘失败语义。
- `desktop-agent-macos/src/main/store.ts` 持有任务、会话、报告和事件。`appendEvent` 对流式增量合并并延迟落盘，事件还存在裁剪规则。外部事件恢复需要明确游标、保留范围和流快照语义。
- 当前 `STATUS.md` 将 P0-03 记为 `IMPLEMENTED / TESTED`，P0-04 为 `PARTIAL`，P1 终验夹具已完成 smoke，P1-06 自主选主导已有短时真机证据。服务化复用这些能力及其验证边界。

后续开工重新核对届时最新 main。以上 SHA 用于追溯本次观察。

## 3. 上游比较与方案取舍

### 3.1 DeepSeek Harness

本次参考 `deepseek-ai/deepseek-harness@841f76d3c51966375ebed9b25512ebce4ac02079`。
它通过 Cordis 组合 Agent Loop、工具、模型和持久化能力，提供 Web、headless、SDK 和 ACP 等运行配置。
Desktop 与 Host 分开，SDK 通过 stdio JSON-RPC 驱动 Agent，MCP Client 管理外部工具接入。
借鉴能力接口、进程生命周期和多入口共用运行时的边界。

[固定版本架构说明](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/docs/architecture.md)
· [SDK 服务实现](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/sdk/server/src/server.ts)
· [MCP 客户端宿主](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/mcp/mcp-client/src/host.ts)

### 3.2 OpenCode

本次参考 `anomalyco/opencode@4f1b1661c9e0983d17645a66dd2f7c5f6a60f089`。
该版本拆分 core、protocol、server 等包，服务进程支持普通、常驻和 stdio 模式。
业务 API 与事件订阅独立，事件使用 SSE；MCP Client 与服务侧的 MCP 管理入口负责外部工具连接。
借鉴稳定服务入口、实例连接和类型契约。业务 stdio 服务与对外 MCP 的协议各自定义。

[固定版本服务进程](https://github.com/anomalyco/opencode/blob/4f1b1661c9e0983d17645a66dd2f7c5f6a60f089/packages/cli/src/server-process.ts)
· [事件接口](https://github.com/anomalyco/opencode/blob/4f1b1661c9e0983d17645a66dd2f7c5f6a60f089/packages/server/src/handlers/event.ts)
· [MCP 客户端](https://github.com/anomalyco/opencode/blob/4f1b1661c9e0983d17645a66dd2f7c5f6a60f089/packages/core/src/mcp/client.ts)

上游资料是设计参考。完整 Git 克隆和归档下载在本次研究时超时，本地参考目录只保留已核实文件、完整目录索引与固定提交信息，尚无上游产品运行验收。

### 3.3 方案选择

- MCP 直接封装 CDP 可以驱动现有窗口，但业务接口会受 renderer、页面结构与窗口生命周期影响。保留 CDP 负责界面诊断。
- 共享应用服务、Runtime API 与独立 Host 能让桌面、CLI、SDK 和 MCP 共用执行及事件，作为目标方案。
- 整体移植 Cordis、Effect 或上游 Agent Loop 涉及运行语义与恢复迁移。本规划采用现有 TypeScript 模块逐步抽取服务边界。

## 4. 目标架构

```mermaid
flowchart TD
    Desktop[桌面界面] --> API[Runtime API 与 SDK]
    CLI[CLI 与业务验收] --> API
    External[外部 Agent] --> MCPServer[ThinkFusion MCP Server]
    MCPServer --> API
    API --> Services[应用服务]
    Services --> Runtime[现有 Engineering Runtime]
    Runtime --> Store[任务 事件 证据 检查点]
    Runtime --> Worker[模型 CLI Native 工具]
    Runtime --> MCPClient[MCP Client Manager]
    MCPClient --> Tools[外部 MCP Server]
    Runtime --> Capability[浏览器与原生能力 Host]
```

应用服务负责提交、查询、控制、审批和证据读取。
Electron IPC、Runtime API 和 MCP 是这些服务的适配入口。
既有 AgentOrchestrator、ConversationRunner、Cycle Decision、TaskManager、AgentStore 和检查点继续持有相应业务职责。

普通问答和分析可以直接交付答案，只有确需实施的请求进入工程任务生命周期。
知识集合、来源、索引和记忆作为上下文资产保留。流程整合的命名和迁移由对应任务书处理。

## 5. Runtime API 与事件契约

以下操作名为建议接口，开工时按现有 schema 收敛，实际契约集中维护。

- Runtime 提供版本、实例身份、健康和能力查询。
- Conversation / Run 提供提交、快照、有界等待和中断。
- Task 提供查询、暂停、恢复、取消、追加指令和目标修订。
- Evidence 提供事件分页、报告、Diff 和交付文件读取。
- Interaction 提供审批和用户问题的读取与响应。

提交保留原始用户输入，携带附件引用、会话回链、工作区、有效执行配置及权限。
按调用者身份和幂等键持久化创建结果，重试返回同一操作身份。
提交快速返回 operationId、runId 或 taskId，通过后续等待观察进度。
客户端超时或断开只终止本次等待。任务取消走显式命令，并等待真实请求、进程和工具收尾。

快照携带 revision 与事件游标。读取快照、建立订阅和补发历史必须有一致的衔接边界。
客户端按 eventId / sequence 去重。游标超过保留范围时返回明确的重新同步结果。
保留 taskId、runId、roundId、stepId、callId 和 sequence，每次模型调用独立记录开始及结束。

关键状态与业务事件先可靠提交，再向客户端广播。
流式增量可以有界缓冲并定期保存完整流快照，最终内容与调用终态落盘。
异常重启后未结算调用标记为 interrupted。心跳只表示连接存活。
持久化失败要让客户端看到明确失败或降级状态，写操作不得被错误报告为已可靠提交。

版本握手包含 buildId、schemaVersion、dataDirectoryId 和可用能力。
客户端与 Host 版本不兼容时明确拒绝相关操作，交由升级流程处理。

## 6. 对外 MCP Server

首版提供正式 stdio 入口，建议命令为 `thinkfusion mcp`。
适配进程发现并连接已有 Host，Host 缺失时按明确配置启动一次。
多个 MCP 客户端共享同一 Runtime，业务数据由 Runtime 统一写入。
stdout 只输出协议帧，诊断进入受控日志。

工具优先覆盖提交、状态、等待、暂停、恢复、取消、事件、报告和交付文件。
资源使用稳定 URI 与 artifactId，大文件有界分页读取。
资源 URI 示例包括 `tf://runs/{runId}`、`tf://tasks/{taskId}/report` 和 `tf://artifacts/{artifactId}`。

执行档、选源、工作区和权限统一在服务端校验。
审批响应绑定具体 approvalId、taskId 和计划版本，调用者必须具有相应授权。
保留机器可读 schema，用户问题原样进入既有链路。

后续提供 Streamable HTTP，使用官方 SDK 协商协议版本。
默认绑定 loopback，校验身份和 Origin，限制请求与资源范围。
内部 Runtime SSE 和 MCP Streamable HTTP 分别遵守自身契约。
具体协议与 SDK 版本在实施时重新核对。

[MCP 传输参考](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

## 7. 对内 MCP Client

Client Manager 管理每个已配置服务的连接、鉴权、健康、工具目录和资源目录。
工具以 serverId 区分，接入现有工具注册、权限、执行和事件链。
模型选源与外部工具授权分别检查，工具不能充当未勾选模型或网页源的隐式代理。

调用关联真实 callId、参数、结果与取消。目录变化后重新发现，进行中的调用固定所用 schema。
副作用结果在断连后无法确认时记录 outcome_unknown，恢复先核对结果。
只读调用可按策略重试，写调用须有可验证的幂等保证后才自动重放。
阻止同一 Runtime 通过自身 MCP Server 递归调用自己。
凭据不进入命令行参数、普通日志或任务事件。

## 8. Host 与能力生命周期

同一数据目录由一个 Runtime 持有写锁。
发现信息标记 endpoint、进程身份、instanceId 和 buildId，凭据经受限文件或私有通道交付。
桌面关闭时可以 detach，任务仍由 Host 持有。停止或升级 Host 时先停止接收新命令，再检查点、终止在途副作用并落盘。
旧锁处理必须核对进程和实例身份。

现有执行子进程抽出 WorkerTransport，兼容 Electron utilityProcess 与 Node 子进程载体。
工具 schema、取消、stdout/stderr、审批和执行报告共用契约。

Browser Capability Host 持有网页会话和登录上下文。
纯 API、CLI 与文件任务可以无窗口执行，网页任务按站点实际条件确认后台运行能力。
确需前台时报告原因，不能承诺所有网页任务无窗口完成。

Native Capability Host 提供原生能力与凭据适配。
现有 safeStorage 密文需要兼容读取，先验证 CredentialProvider 与 Electron broker 或 OS 凭据方案，再迁移装配。
能力不可用时明确点名，沿用选源失败关闭规则。

## 9. 验收与清理

- 业务验收通过 SDK / Runtime API 核对真实模型调用、文件变化、审核、决策、恢复与交付物。
- 界面验收通过现有 CDP / 后续 UI Driver 驱动真实用户入口，核对消息身份、页签、滚动与任务事件。
- 系统集成验收覆盖网页登录、原生权限、应用控制和截图等需要真实系统环境的能力。

使用默认数据目录并复用已有实例。测试资产带 testRunId 与清理清单，清理只处理有明确归属的探针数据。
报告记录 commit/buildId、入口、实际数据目录、运行身份、事件游标、断言、交付物、取证文件、未覆盖项及清理结果。
有业务证据时按对应业务验收标记，有渲染证据时再标记界面验收。

## 10. 分阶段落地与验收门槛

1. 抽取应用服务边界，桌面 IPC 先调用同一服务。验收现有提交、审批、暂停和选源行为一致。
2. 定义 Runtime API / SDK，实现幂等提交、快照、事件游标、版本握手和可靠落盘语义。验收重试不重复建任务，断线能补读事实。
3. 在确需无窗口运行时抽出独立 Host、实例发现、写锁与 WorkerTransport。验收关闭窗口任务继续、重开重连、旧数据恢复及单写者。
4. 提供对外 stdio MCP Server，再按接入需求扩展 Streamable HTTP。验收双客户端共享 Runtime，权限一致，取消真实终止。
5. 按外部工具需求接入 MCP Client Manager。验收连接失败可追踪，未知副作用先核对，自调用受阻。
6. 将业务验收迁到 SDK，界面验收附着窗口，统一证据报告和清理。验收测试不会无条件重启实例或触发截图。

每阶段在届时最新 main 的独立 worktree 实施，按任务运行测试/typecheck、默认数据目录真机、中文提交与串行合并。
已提交任务的后续修改继续使用原 worktree，合并后保留 worktree，推送由用户执行。
回退时复用旧 IPC 与新 API 共用的应用服务，切换运行载体前释放数据目录锁。
数据格式迁移按版本兼容，迁移前保留可恢复数据。
