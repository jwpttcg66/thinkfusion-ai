# ADR 0022：多模型协议采用内部分层契约，外部标准只在边界适配

- 状态：Proposed（设计已定；代码未实现）
- 日期：2026-12-16
- 基线：`main@4424fbc`
- 关联：[多模型协议设计](../architecture/MULTI-MODEL-PROTOCOL.md)、
  [DMOCA](../architecture/V3-DYNAMIC-MULTI-MODEL-ORCHESTRATION.md)、
  [Runtime 与 MCP 长期规划](../architecture/V4-RUNTIME-MCP-ROADMAP.md)、
  [模型与工具交互强制标准](../spec/MODEL-TOOL-INTERACTION-STANDARD.md)、
  `AGENTS.md` §2/§6/§9/§10

## 背景

ThinkFusion 已经能同时使用网页页面、本地 / 云端模型和 CLI 软件源，也有 DMOCA 的参与决策、贡献版本与决策快照。但每个来源的接口、能力声明和失败语义是分别定义的：

- `ModelProvider`（web/local/cloud）与 `BrowserAdapter`（页面）、`ToolSession`（CLI）各自有一套请求 / 响应形状；`SubAgent` 虽是共同参与者接口，`SubAgentAnswer` 却仍继承网页层的 `AdapterAnswer`，`PlanningAdapter` 也定义在 `adapters/browser/page-driver.ts`；
- 一次回答同时出现在 `round.delta`、`round.peer`、`round.answer`、`task.model.call.finished` 与 DMOCA 投影里，关联字段靠各自约定；
- 能力声明至少有五套词表（`ProviderCapabilities`、`AgentCapabilities`/`CapabilityId`、CLI 能力、DMOCA `ModelCapabilityView`、网页 `ProviderProfile`）；
- 取消语义已有三态（`abort` / `give-up` / `none`），但超时、部分完成、进程退出没有统一记录；
- 未来对外接 A2A、对内接 MCP 时，内部没有一份可以逐字段对照的协议。

这带来的不是「少一个接口」，而是新来源接入成本、跨来源比较不可靠、失败归因不清，以及外部协议状态机可能污染核心。

## 决定

采用**内部分层协议（MMP）**，外部协议只在边界适配：

1. 分五层：Access 来源描述、Invoke 请求 / 响应、Contribution 贡献、Collaboration 轮次 / 决策、Interop 互操作边界。核心语义只在 Access–Collaboration。**不使用 L0–L4 编号**，因为仓库的 GCE 分层与协作风险等级已经占用。
2. 应用是协议的唯一作者与解释者。模型只提供内容；关联标识、状态、授权、验收由应用持有。模型回的控制字段一律忽略（强制标准 §2–§4）。
3. Invoke 沿用现有 `ModelProvider` / `BrowserAdapter` / `ToolSession` 的事实，归一化为 `ModelRequest` / `ModelResponse`；不要求所有来源实现同一套内部方法，只要求产出同一份响应契约。响应必须携带应用生成的 `callId`，与 `task.model.call.*` 账本可 join。
4. Contribution/Collaboration 复用 `src/shared/dmoca.ts` 的 `ContributionArtifactView` / `ContributionSnapshotView` / `DecisionSnapshotView` 与 `assertDecisionSnapshotIntegrity`，新增字段只能可选，不另造贡献或决策类型。
5. 事件与持久化不新建 Journal：MMP 是 `task.model.call.*`、`round.*`、`model.participation.selected/observed`、`model.decision.snapshot` 的投影，字段只做增量扩展，并标明每条事实的权威事件。
6. 共享层不依赖主进程：MMP 类型放在 `src/shared` 时不得 import `src/main`。`ModelUsage` 与错误码当前在 `main/providers/types.ts`，P1 前必须下沉或定义 shared 镜像并显式映射。
7. 数据边界进入协议：材料携带 `trust` 与 `sensitivity`；`local-only` 不外发；网页只收用户明确附带的材料；网页、文件、工具结果与模型输出永远只当数据；`secret` 不进预览与事件。
8. 外部协议映射固定为：模型传输用 OpenAI-compatible / Ollama；工具与上下文用 MCP；外部 Agent 互操作未来用 A2A；CLI 用自身原生事件；`desktop-agent/v1` 仍是工程计划执行协议。ACP 已并入 A2A，不单独实现。
9. 每个适配器必须通过共享一致性套件（关联、取消隔离、超时、部分、未知用量、空输出、无控制字段、网页输入投影、不跨源兜底、原文留存、数据边界、敏感内容），断言不按模型名特判。
10. 回退只允许是**读时投影开关**；不得保留第二套执行路径或把旧执行链当生产 fallback（ADR 0019）。

## 替代方案

| 方案 | 不采用的原因 |
| --- | --- |
| 维持现状：各源接口 + 事件拼装 | 能力、失败、贡献身份继续分散；每接一个源都要多处重复；外部协议无对应物 |
| 全面采用 A2A 作为统一协议 | 本地模型与网页页面不是独立 HTTP Agent，需要额外服务器包装；A2A 任务状态与现有 Journal / Cycle 重复；规范仍在演进，锁定风险高。仅在外部 Agent 成为一等公民时作为边界使用 |
| 模型间自述 JSON 协议（提案 / 批评 / 投票） | 违反 `AGENTS.md` §6.3 与强制标准 §2：模型不得生成控制协议或决定终态；投票不产生证据；不可信 JSON 不能驱动状态机 |

## 后果

正面：

- 新来源只需实现自己的适配器并产出同一响应契约；能力声明与失败语义只有一套。
- 决策可核对：贡献不可变、版本被钉住、分歧与未解问题随结论保留。
- 数据边界显式化：本地专用、云端许可、网页限制、敏感内容不再靠调用方自觉。
- 外部协议可替换：A2A / MCP 演进只影响 Interop。
- 可测试性提高：一套夹具覆盖所有来源，回归不按模型名写特判。

负面与风险：

- 多一层归一化，字段映射不完整时会退化成最小公倍数；用「字段对不上就标未记录」缓解，不补造。
- 一致性套件需要持续维护，否则声明了能力却不能用。
- 迁移期间两套投影并存，必须用开关控制，且不得让旧路径成为隐藏回退。
- 共享类型下沉会触及现有 `tool-session.ts` 的反向依赖，需要单独核对影响面。

需要后续跟进：

- P0 完成映射表与夹具；P1 只读投影；P2 三源接入；P3 贡献 / 决策统一；P4 再按独立任务书接 MCP / A2A。
- 真机验收属于实现阶段；本 ADR 不声明已验证。

## 失效条件

出现以下任一情况应重新评估：

- 外部 Agent 成为主要参与者，且必须跨进程 / 跨组织发现与认证：Interop 层应直接采用 A2A，而不是自建互操作层。
- 一致性套件证明各来源的语义无法归一（例如某源根本不存在「单次调用」概念）：需要按来源保留专用契约，并写新的 ADR 说明差异，而不是硬压。
- 现有事件已经无法承载 MMP 字段，必须新增事件族：先核对 `contracts.ts` 的既有语义，确需新增时按可观测性要求同时接持久化、恢复与详情检查。
- 数据边界规则与既有 `PrivacyMode` 或来源策略冲突：以用户可见的隐私设置为准，修协议而不是绕过它。
