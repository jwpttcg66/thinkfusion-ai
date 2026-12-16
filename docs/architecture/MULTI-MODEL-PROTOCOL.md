# 多模型协议（Multi-Model Protocol, MMP）

**状态：** `DESIGN`。本文定义目标契约与取舍，不声明任何一层已经实现。
实现状态只看 [delivery/STATUS.md](../delivery/STATUS.md)。
**基线：** 最后核对代码的提交是 `main@4424fbc`（2026-12-16）；本文档自身的提交不算代码基线。
**ADR：** [0022 多模型协议：内部分层契约，外部标准只在边界适配](../adr/0022-multi-model-protocol.md)。
**相关：** [ARCHITECTURE.md](ARCHITECTURE.md)（as-built）、
[DMOCA](V3-DYNAMIC-MULTI-MODEL-ORCHESTRATION.md)、
[V4-RUNTIME-MCP-ROADMAP.md](V4-RUNTIME-MCP-ROADMAP.md)、
[模型与工具交互强制标准](../spec/MODEL-TOOL-INTERACTION-STANDARD.md)、
ADR [0007](../adr/0007-config-driven-cli-adapter.md) / [0008](../adr/0008-participant-selection.md) /
[0009](../adr/0009-web-roles.md) / [0015](../adr/0015-per-source-adapter-isolation.md) /
[0021](../adr/0021-cli-source-native-execution.md)。

---

## 1. 问题：多模型已经有了，协议还没有

ThinkFusion 的模型来源、参与决策和贡献快照都已经在代码里，但它们是**分别长出来的**，同一个概念在不同层用不同字段表达：

| 层 | 现有事实 | 位置 |
| --- | --- | --- |
| 本地 / 云端 / 网页 Provider | `ModelProvider`：`capabilities()` / `listModels()` / `health()` / `generate()` / `toolTurn?()` / `stream?()` / `streamChunks?()` / `cancel(requestId)` | `desktop-agent-macos/src/main/providers/types.ts` |
| 网页页面 | `ProviderSubAgent` over `BrowserAdapter`：`status()` / `ask(AdapterAsk)` / `newConversation?()` / `deleteConversation?()` / `cancel(requestId)` / `cancelAll?()` | `desktop-agent-macos/src/main/agents/provider-agent.ts`、`src/main/adapters/browser/types.ts` |
| 参与者与规划接口 | `SubAgent`：`ask` / `askStream?` / `runToolSession?` / `health` / `cancel` / `cancelAll?` / `newConversation?` / `deleteConversation?`；`PlanningAdapter`：`sendMessage` / `waitForAnswer` / `getStatus` / `newConversation` / `cancelWait` / `callMeta?` / `runToolSession?` / `nativeExecutionReady?` | `src/main/agents/types.ts`、`src/main/adapters/browser/page-driver.ts` |
| CLI 软件源 | `ToolSession` + `CliDelegationRequest/View` + 源端执行事实 | `src/shared/tool-session.ts`、`src/shared/cli-delegation.ts`、ADR 0021 |
| 调用账本 | `task.model.call.started` / `task.model.call.finished`（`callId`、`requestId`、`purpose`、`sourceType`、`providerId`、`modelId`、`participantId`、`usage`、`status`） | `src/shared/contracts.ts` |
| 轮次流 | `round.started` / `round.delta` / `round.answer` / `round.peer` | 同上 |
| 参与与贡献 | `model.participation.selected`、`model.decision.snapshot`；DMOCA 的 `ParticipationDecision` / `ModelRunView` / `ContributionArtifactView` / `ContributionSnapshotView` / `DecisionSnapshotView` | `src/shared/dmoca.ts` |

已经有一个共同参与者接口 `SubAgent`（`src/main/agents/types.ts:156`），三个来源家族都挂在它下面：网页是 `ProviderSubAgent`，本地 / 云端是 `ProviderBackedSubAgent`，CLI 是 `CliAnswerAgent`。缺口不在「没有共同接口」，而在它仍然很薄：`SubAgentAnswer` 继承网页层的 `AdapterAnswer`，`PlanningAdapter` 定义在 `adapters/browser/page-driver.ts` 里，能力、失败与贡献语义散在各自实现和事件里。

这些事实各自都是正确的，但缺一份**跨来源的统一契约**，于是：

1. **能力声明分散。** 同一件事至少有五套说法：`ProviderCapabilities`（streaming / cancellation / toolCalling）、`AgentCapabilities` + `CapabilityId`（reasoning / knowledge / code-read…）、`CliCapabilityName` / `CliNativeCapabilityName`（native-execution / events / cancel / session-resume / isolation）、DMOCA 的 `ModelCapabilityView.capabilities`、网页站点的 `ProviderProfile` 选择器能力。编排层要判断「这个源能不能做这件事」时，只能分别问；`ProviderToolCapabilities` 甚至只有声明、没有引用。
2. **同一个回答被多次表达。** 一次成员回答同时出现在 `round.delta`（流式）、`round.peer`（生命周期与全文）、`task.model.call.finished`（用量与状态）、DMOCA 投影（贡献版本）里。字段没有统一的关联骨架，靠 `roundId` / `memberId` / `callId` 各自约定。
3. **失败语义不统一。** 网页是 `give-up`（不等了，但页面还在生成），Provider 可能是 `abort` 或超时，CLI 是进程退出。三者都进同一个界面，却没有人用同一套词说清楚「这是失败、这是部分、这是未知」。
4. **外部协议没有内部对应物。** [Runtime/MCP 规划](V4-RUNTIME-MCP-ROADMAP.md)已经决定对外用 MCP、未来接 A2A，但内部模型交互没有一份协议可以和它们逐字段对照；接入时容易把外部协议的状态机直接带进核心。

本文要解决的是第 1–4 条，不是再加一套运行时。

## 2. 约束

来自 `AGENTS.md` 与已接受的 ADR，任何设计都不得越过：

- 用户问题原样发送，不拼角色、阶段、格式话术（§6.1）。
- 参与者数量由任务决定，不得静默减员；少问必须可见并给理由（§2、ADR 0008）。
- 本地只调本地、远端只调远端，混合才可同时；网页是独立渠道，不因混合自动加入。
- 只用用户勾选的源；挑不出主导就点名报错，不换源「先跑通」（§9.1）。
- 一个源一个适配器，请求状态不跨源共享（ADR 0015）。
- 模型不承担应用控制协议：不写任务身份、授权、完成状态、验证结论（§6.3、强制标准）。
- 网页只收问题与数据；知识 / 通用可单条追问；工程只能回答；不接收 `ContractInput`（ADR 0009）。
- 复用现有 Orchestrator、Collaboration Engine、Journal、Evidence、权限、Verifier；不建第二套（§7、DMOCA 禁止项）。
- 可观测性第一：每个进度必须有真实事件与可展开详情（§8）。

## 3. 分层

```
Interop         互操作边界   A2A · MCP · OpenAI-compatible · Ollama · CLI 原生事件
                             ↑ 只做映射；外部状态机不进入核心
Collaboration   协作层       RoundRecord · Dispute · DecisionSnapshot · StopRule
Contribution    贡献层       ContributionArtifact（不可变、带版本） · EvidenceRef
Invoke          调用层       ModelRequest · ModelResponse · StreamChunk · Usage · Failure
Access          接入层       SourceDescriptor（身份、类别、能力、角色、健康）
```

**不使用 `L0–L4` 编号。** 仓库里 `V3-GOAL-CONTRACT-EVIDENCE-CYCLE.md` 已经用 L0 Goal Contract → L3 Collaboration，`CollaborationRiskLevel` 又是 L0–L3 风险等级；再加一套同名的协议层，读者无法区分「L3 高风险」与「L3 协作层」。下面一律用功能名。

三条口径先写死：

1. **应用拥有协议。** 模型的输出只是内容；`correlation`、状态、授权、验收都由应用填写和判定。模型即使回了这些字段，也一律忽略并保留原文（强制标准 §2–§4）。
2. **Access/Invoke 是传输事实，Contribution/Collaboration 是决策事实。** 流式增量不是正式贡献；失败不等于一致；部分完成不等于完成。
3. **外部协议只在 Interop。** A2A / MCP 的术语可以映射，但不作为内部状态机。

**序列化边界：** 本文定义的是进程内 TypeScript 契约。持久化继续使用现有 JSON 事件字段，不新增 wire format、不引入 JSON-RPC；Interop 的外部传输各自遵守自己的协议。

## 4. 协议对象

以下为**目标契约**（TypeScript 形状）。字段名尽量复用现有类型，避免同一概念换名。

### 4.1 Access：`SourceDescriptor`

```ts
type SourceKind = 'web' | 'local' | 'cloud' | 'cli';

interface SourceDescriptor {
  /** 稳定 id，沿用现有约定：web:kimi / provider:model / cli:qoder。 */
  sourceId: string;
  kind: SourceKind;
  label: string;
  providerId?: string;
  modelId?: string;
  /** 静态能力；动态可用性在 health，两者不混。 */
  capabilities: SourceCapabilities;
  /** 按空间声明可承担的角色；网页在工程只能 answerer（ADR 0009）。 */
  roles: Record<'general' | 'knowledge' | 'engineering', SourceRole[]>;
  health: { available: boolean; detail?: string; checkedAt: number };
  /** CLI 二进制 / 模型快照等可核对身份；不知道就是不填。 */
  version?: string;
  descriptorVersion: 1;
}

type SourceRole =
  | 'answerer'
  | 'questioner'
  | 'planner'
  | 'challenger'
  | 'reviewer'
  | 'verifier'
  | 'synthesizer';

interface SourceCapabilities {
  answer: boolean;
  question: boolean;
  /** 能接收 ContractInput 生成执行计划。 */
  plan: boolean;
  nativeTools: boolean;
  nativeSession: boolean;
  streaming: 'none' | 'text' | 'structured' | 'snapshot';
  /** 沿用 Provider 的三态：abort / give-up / none。 */
  cancellation: 'abort' | 'give-up' | 'none';
  /** system 段的实际送达方式：结构化消息 / 拼进提示词 / 不支持。 */
  systemChannel: 'structured' | 'inline' | 'none';
  reasoning: boolean;
  /** 能返回真实用量；false 时 usage 一律 null。 */
  usage: boolean;
  cost: boolean;
  maxConcurrency: number;
  /** null = 不知道，不写 8192 之类猜测值。 */
  contextTokens: number | null;
}
```

规则：

- 能力是静态的，可用性是动态的（沿用 `ModelProvider.capabilities()` 与 `health()` 的既有拆分）。
- **未知能力按不支持处理**，不按「大概率可以」派发。
- 声明了某项能力就必须通过一致性测试（§4.9）；声明 true 却不能用，是适配器缺陷，不是「本来就不支持」。
- `roles` 是 ADR 0009 的机器可读版本，不是提示词。

**两套角色词表的关系。** `SourceRole` 是「这个来源能做什么」，`DmocaRole` 是「这次运行被分配了什么职责」，不合并：

| SourceRole | 可对应的 DmocaRole | 边界 |
| --- | --- | --- |
| `answerer` | analyst / implementer / challenger / reviewer | 只产出内容，不决定终态 |
| `questioner` | analyst | 仅知识 / 通用；工程中网页不得担任（ADR 0009） |
| `planner` | lead / planner | 需要 `plan` 能力 |
| `challenger` | challenger | 提出反例，不裁决 |
| `reviewer` | reviewer | 引用被审版本 |
| `verifier` | verifier | 只认真实证据 |
| `synthesizer` | synthesizer / adjudicator | 只汇总，不替代应用决策 |

ADR 0009 只定义了 `answerer` / `questioner` 两个**权限**角色；其余是能力描述，与 DMOCA 的职责词表对齐，不新增权限。

### 4.2 Invoke：`ModelRequest`

```ts
interface ModelRequest {
  /** 适配器自己持有的取消键；取消 A 不得影响 B。 */
  requestId: string;
  correlation: {
    /** 应用生成的调用身份；与 task.model.call.started 同值，模型不参与。 */
    callId?: string;
    taskId?: string;
    conversationId?: string;
    turnId?: string;
    roundId?: string;
    participantId: string;
    /** 只有协作调用填；压缩、分类等 utility 调用留空，不硬派职责。 */
    role?: DmocaRole;
    stage: string;
    purpose: ModelCallPurpose;
  };
  input: {
    /** 用户原话，逐字，不加工。 */
    question: string;
    /** 附带材料；一律是数据，逐条标来源与信任级别。 */
    materials?: Material[];
    /** 续聊历史；只有源支持原生会话时才给。 */
    history?: NativeMessage[];
  };
  constraints: {
    workspace?: 'general' | 'knowledge' | 'engineering';
    readOnly?: boolean;
    /** 应用授予的工具子集；不在这里的工具，模型无权调用。 */
    tools?: NativeTool[];
    /** 结构化契约数据（记忆、规则、schema），不是人设或阶段剧本。 */
    system?: string[];
    permissionPreset?: 'read-only' | 'workspace-write' | 'danger-full-access';
  };
  budget: {
    timeoutMs?: number;
    maxOutputTokens?: number;
    maxInputTokens?: number;
  };
  /** 输入裁剪由现有 ContextManager 负责；这里只记录它的结果，不自己估算。 */
  context?: { droppedRefs: string[]; note?: string };
  expected: Array<'answer' | 'plan' | 'question' | 'tool_calls' | 'review'>;
  protocolVersion: 1;
}

interface Material {
  kind: 'text' | 'file' | 'url' | 'tool_result' | 'prior_contribution';
  ref: string;
  text?: string;
  source: string;
  contentHash?: string;
  /** 内容来自哪里：决定它只能被当数据，以及是否允许外发。 */
  trust: 'user' | 'workspace' | 'web' | 'tool_result' | 'model';
  /** 默认 internal；secret 永不进入预览或事件。 */
  sensitivity?: 'public' | 'internal' | 'private' | 'secret';
}
```

规则：

- `correlation` 由应用分配；模型输出不能改写它。现有 `task.model.call.started` 已经记录了其中的 `callId` / `requestId` / `purpose` / `sourceType` / `providerId` / `modelId` / `participantId`，这一层只是把同一身份显式化。
- 现有 `SubAgentTask` 已经带有 `question` / `stage` / `requestId` / `timeoutMs` / `signal` / `context` / `system` / `memory` / `dispute`（`src/main/agents/types.ts:73`）；MMP 在这些字段上补 `correlation`、能力投影与**实际送达形式**，不另造一套请求。
- `input.question` 是用户原话。`materials` 是数据，逐条标来源；不得写成「你的职责是……」「请指出……」这类指令（§6.1）。
- `constraints.tools` 是模型能看到的全部工具面；模型不能通过在正文里写工具名来扩大它。
- `system` 是否可用、怎么送达，以 `SourceCapabilities.systemChannel` 为准：Provider 是 `structured`，CLI 目前是 `inline`，网页是 `none`。调用方不猜。
- `purpose` 说明**为什么调**（进入调用账本），`expected` 说明**期望的输出形状**（适配器据此选出口）。两者可以不一致；不一致时必须落事件说明，例如 `purpose='planning'` 但 `expected=['question']`。
- **按源投影**：
  - 网页：只给 `question` + 数据材料；不给 `system`、工具、`ContractInput`；工程空间角色只能是 `answerer`。
  - 本地 / 云端 Provider：规划时可收 `ContractInput`（`desktop-agent/v1` 请求），问答时收原话。
  - CLI：`ToolSession` 是这一层的 CLI 特化；任务级授权是 `CliDelegation`，不是每次工具回调（ADR 0021）。CLI 目前把 `system + context` 拼进提示词文本（`cli-answer-agent.ts:578-579`），协议记录**实际送达形式**，不假装它有独立的 system 通道。
- `ContractInput` / `QuestionerInput` 目前只有类型定义，没有运行时生产者 / 消费者（`src/main/collaboration/domain/types.ts:263-283`）。MMP 把它们当**目标契约**，不声称已经接线。
- **共享层不得依赖主进程。** 本协议的类型放在 `src/shared` 时不能 import `src/main`。`ModelUsage`、`ProviderErrorCode` 目前在 `main/providers/types.ts`，而 `shared/tool-session.ts` 已经反向 import 了它（既有问题，不复制）。P1 之前必须把共享视图下沉到 shared，或在 shared 定义镜像类型并由适配器显式映射。

### 4.3 Invoke：`ModelResponse`

```ts
type ModelResponseStatus =
  | 'completed'
  | 'partial'
  | 'refused'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'unavailable'
  /** 副作用可能已经发生但没有确认；与普通 failed 不同，禁止自动重放。 */
  | 'outcome_unknown';

interface ModelResponse {
  requestId: string;
  /** 与请求同值；应用生成，用于 join 调用账本。 */
  callId?: string;
  participantId: string;
  status: ModelResponseStatus;
  content: ContentBlock[];
  /** null = 不知道；绝不写 0。 */
  usage?: ModelUsage | null;
  failure?: { code: string; detail: string; retryable?: boolean };
  startedAt: number;
  finishedAt: number;
  source: { kind: SourceKind; providerId?: string; modelId?: string };
  evidence?: {
    systemHash?: string;
    finishReason?: string;
    truncated?: boolean;
    citations?: PageCitation[];
    threadUrl?: string;
  };
}

type ContentBlock =
  | { type: 'text'; text: string }
  /** 只供展示；不进入正式贡献。 */
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: unknown; argumentError?: string }
  /** 只是请求或引用，不是授权。 */
  | { type: 'plan'; planId: string; version: number; ref: string };
```

规则：

- 状态是**单次调用**的终态；`partial` 永不升级为 `completed`。
- 现有 `SubAgentAnswer` 已经携带 `usage` / `providerId` / `modelId` / `finishReason` / `truncated` / `reasoning` / `sessionId` / `systemHash`（`src/main/agents/types.ts:120`）；MMP 的目标是把它从网页层 `AdapterAnswer` 解耦，并补齐 `status` / `failure` / `callId` 的终态语义。
- 没有 reasoning 就是没有，界面写「未提供」，不生成假推理。
- `usage` 未知记 `null`，费用未知不显示 0。
- 响应是不可信数据：`tool_call` 必须先对照已授予工具校验；`plan` 块只是文本，必须走既有计划解析、审批与 `TaskGrant`。
- **引用只有一个权威位置：`evidence.citations`。** `content` 只放模型产出的内容；来源链接、页面地址属于来源元数据，不进正文块，避免两处各存一份。

**来源事实 → 状态映射：**

| 来源事实 | `status` | 备注 |
| --- | --- | --- |
| 正常返回完整正文 | `completed` | |
| 有正文但被截断 / 流中断 | `partial` | `evidence.truncated` / `finishReason` 如实记录 |
| 模型明确拒答 | `refused` | 保留原文 |
| Provider 超时 | `timed_out` | `failure.code='timeout'` |
| 用户取消（`abort`） | `cancelled` | |
| 网页放弃等待（`give-up`） | `cancelled` | 写明「页面仍在生成」 |
| 页面 / 源不可用 | `unavailable` | 不换源 |
| CLI 进程非 0 退出 | `failed` | 带退出码与 stderr 摘要 |
| 进程正常退出但无正文 | `failed` | 不编造 |
| 预算闸门 | `failed` | `failure.code='budget-exceeded'`；可否恢复由任务预算决定 |
| 副作用可能已发生但无法确认 | `outcome_unknown` | 先核对，不自动重放 |

失败分类沿用 `ProviderErrorCode`（`unavailable` / `busy` / `timeout` / `cancelled` / `auth` / `bad-request` / `model-not-found` / `budget-exceeded` / `unknown`），网页与 CLI 增加自己的码（`page_unavailable`、`process_exit` 等），但都归入同一 `failure.code` 字段。

### 4.4 Contribution：`ContributionArtifact`

沿用 `src/shared/dmoca.ts` 的既有类型，新增字段只能可选：

```ts
// 已有：ContributionArtifactView
interface ContributionArtifactView {
  artifactId: string;
  runId: string;
  participantId: string;
  kind: 'stream_snapshot' | 'phase_output' | 'complete_response' | 'revision';
  version: number;
  status: 'partial' | 'final' | 'superseded';
  contentPreview: string;
  at: number;
  supersedesArtifactId?: string;
}

// MMP 增量（全部可选，不改变既有读取方）
interface ContributionArtifactExt {
  /** 完整正文的存储引用；预览不是稿件。 */
  contentRef?: string;
  /** requestId / callId / eventId，用于回到原始调用。 */
  sourceRefs?: string[];
  evidenceRefs?: string[];
}
```

规则：

- **不可变。** 修订产生新版本，旧版本标 `superseded`，永不原地覆盖。
- 时间字段沿用 `at`，不另造 `createdAt`。
- `stream_snapshot` 永远是 `partial`，不得进入决策。
- 决策只钉 `final`；`assertDecisionSnapshotIntegrity` 已实现这条核对（存在性、归属、版本一致、非 superseded、非 partial），继续复用；生产接线以 STATUS 为准。
- `contentRef` 指向完整正文；界面上的 400 字预览不冒充稿件。

### 4.5 Collaboration：`RoundRecord` 与 `Dispute`

```ts
type StopReason =
  | 'converged' | 'no_new_evidence' | 'max_rounds' | 'budget'
  | 'success_met' | 'user_cancelled' | 'blocked' | 'error';

interface RoundRecord {
  roundId: string;
  /** 工程任务或普通会话；workId 在两种情况下分别是 taskId / conversationId。 */
  ownerKind: 'task' | 'conversation';
  workId: string;
  workTaskId?: string;
  cycleId?: string;
  stage: string;
  participationDecisionId: string;
  participants: Array<{
    participantId: string;
    roles: DmocaRole[];
    status:
      | 'answered' | 'partial' | 'failed' | 'timed_out'
      | 'cancelled' | 'outcome_unknown' | 'excluded';
    artifactIds: string[];
  }>;
  alignmentStatus: AlignmentStatus;   // waiting/partial/ready/degraded/blocked/finalized
  disputes: Dispute[];
  stop?: { reason: StopReason; detail?: string; at: number };
  createdAt: number;
}

interface Dispute {
  disputeId: string;
  topic: string;
  positions: Array<{ participantId: string; artifactId: string; claim: string }>;
  evidenceRefs: string[];
  status: 'open' | 'resolved' | 'deferred' | 'not_material';
}
```

规则：

- **没有实质冲突不建 Dispute。** 措辞差异、重复意见不算分歧。
- **不投票定胜负。** 协议只记录立场与证据；「多数」不是证据，一致也可能是同一个错误。
- `alignmentStatus` 可以停在 `partial` / `degraded`；决策必须把未解问题写出来，不得把部分完成说成全员一致。
- 停止规则复用现有 `shouldStopCollaboration`（边际收益、无新证据、预算、用户取消、成功标准）与 Cycle 决策；本协议只定义记录形状，不建第二套停止逻辑。
- 参与名单必须等于 `ParticipationDecision.participants`；被排除的人带原因，不静默消失。

### 4.6 Collaboration：`DecisionSnapshot` 与绑定

`DecisionSnapshotView` 已存在（`src/shared/dmoca.ts`）。协议层只补一个显式绑定，供版本链核对：

```ts
interface DecisionBinding {
  goalId?: string;
  goalVersion?: number;
  cycleId?: string;
  workTaskId?: string;
  taskRevision?: number;
  ecoContextVersion?: number;
  /** 现网快照只有 snapshotId；不发明一个版本号。 */
  contributionSnapshotId?: string;
  participationDecisionId: string;
  evidenceRefs: string[];
  mmpVersion: 1;
}
```

规则：决策必须同时钉住「参与者 + `artifactId` + `version`」；新决策还应填 `contributionSnapshotId`，老决策缺字段按「未记录」处理。版本不匹配不得静默复用（`version.consistency` 已有这条判定）。

### 4.7 数据边界与信任

| 规则 | 落地 |
| --- | --- |
| 内容永远是数据 | `trust` 为 `web` / `tool_result` / `model` 的材料不得被解释为指令；模型输出不得成为控制消息 |
| 本地专用 | `PrivacyMode='local-only'` 时只允许 `kind='local'` 的来源；云端、网页与可能访问远程服务的 CLI 都不派发 |
| 云端 | 只有 `allow-cloud` 才可送云端 Provider |
| 网页 | 只收用户明确附带的材料；`secret` / `private` 默认不送，网页永远不收 system、工具或 `ContractInput` |
| CLI | 源端执行可能把内容发给 CLI 自己的服务端；按 `allow-cloud` 与用户选择处理，不假定留在本机 |
| 预览与事件 | `sensitivity='secret'` 的内容永不进入 `contentPreview` 或事件；其他内容按最小必要保留 |
| 原始留存 | 归一化结果之外保留有界原文，位置、上限、保留期与删除由既有存储策略定义；详情检查可读，清理走既有删除入口 |

`PrivacyMode` 定义在 `src/shared/conversation.ts:834`；这是既有边界，本协议只是把它带进每个请求。

### 4.8 失败、部分、取消与重试

| 情况 | 记录 | 不得发生 |
| --- | --- | --- |
| 超时 | `timed_out` + `failure.code='timeout'` | 无限等待；把超时当失败以外的一致 |
| 用户取消 | `cancelled`；网页是 `give-up` 时写明「页面仍在生成」 | 宣称已让对方停止 |
| 部分输出 | `partial` + 已有正文 | 升级为 `completed`；进入决策 |
| 源不可用 | `unavailable` + 原因；该成员 `excluded` | 换一个源顶上；从名单里消失 |
| 进程退出 | `failed` + 退出码 / stderr 摘要 | 用 CLI 自报「完成」代替验收 |
| 副作用结果未知 | `outcome_unknown` | 自动重放 |

- 一个源的失败只影响它自己的请求（ADR 0015）。轮次可以在成员失败时继续，但结论必须带未解问题。
- `requestId` 是取消键，**不是幂等键**；每次尝试有自己的 `attemptId`（事件基类已有 `attemptId`）。
- 只有无副作用且 `retryable=true` 的调用允许自动重试；有副作用的调用在 `outcome_unknown` 之后必须先核对真实结果。
- 重试不得换源、换类或扩大权限。

### 4.9 版本与一致性

- `protocolVersion` / `descriptorVersion` 为整数大版本；同一大版本内只做增量字段。能力协商靠 `SourceCapabilities`，不靠猜版本。
- 未知字段只在原始记录边界原样保留，不因为不认识而丢弃；归一化视图可以只暴露已知字段。
- 每个适配器必须通过**共享一致性套件**（同一组夹具，不按模型名特判）：
  1. 关联：响应里的 `requestId` / `callId` / `participantId` 与请求一致；
  2. 取消隔离：取消 A 不影响 B；
  3. 超时：按时返回 `timed_out`，不挂死；
  4. 部分：只标 `partial`，不升级；
  5. 未知用量：`null`，不是 `0`；
  6. 空输出：记 `failed` / `partial`，不编造正文；
  7. 不带控制字段：响应不能改变任务状态、授权或验收；
  8. 网页输入投影：只有问题与数据，没有 system / 工具 / `ContractInput`；
  9. 不跨源兜底：源不可用时报错，不换类；
  10. 原始输出可回看：有界、脱敏、可删除，详情检查能回到原文；
  11. 数据边界：`local-only` 不外发；网页只收允许的材料；
  12. 预览与事件不含 `secret` 内容。
- 断言只验证通用协议与配置，不写模型名特判（AGENTS §9.2）。

## 5. 与现有事件、存储的映射

**不新建 Journal。** 协议视图是现有事件的投影。一个 MMP 对象可能对应多条事件，必须标明哪条是权威：

| MMP 对象 | 权威事件 | 辅助事件 | 合并规则 |
| --- | --- | --- | --- |
| `SourceDescriptor` | `getExecutionOptions()` 成员清单、`cliAgentSnapshot()`、Provider 注册表、`ChannelStatus` | — | 只读快照；能力为准，可用性实时探活 |
| `ModelRequest.correlation` | `task.model.call.started`（`callId`、`requestId`、`purpose`、`sourceType`、`providerId`、`modelId`、`participantId`、`inputChars`、`inputHash`） | `round.started` | 以 `callId` 为主键 |
| `ModelResponse.status` / `usage` / `failure` | `task.model.call.finished`（`status`、`usage`、`finishReason`、`truncated`、`outputChars`、`reasoningChars`、`error`） | — | 终态只认这条 |
| `ModelResponse.content` | `round.answer`（主导）、`round.peer`（成员：`memberId`、`status`、`text`、`reasoning`、`usage`、`purpose`） | `round.delta`（`streamId`、`modelCallId`、`mode`） | 正文只认 final 事件；delta 只进流式视图 |
| `ContributionArtifact` | DMOCA 投影、`model.decision.snapshot` 的 `artifacts` | — | 由贡献出口生成，UI 不自己拼 |
| 参与决策 | 工程侧 `model.participation.selected`（契约已存在，当前无生产发出点）；会话侧 `model.participation.observed`（已由 `conversation-runner` 发出） | — | 两侧投影成同一 `ParticipationDecision` 视图 |
| 决策 | `model.decision.snapshot`（`DecisionSnapshotView`） | `version.consistency` | 决策钉版本，快照不被覆盖 |
| 轮次 | `round.started`（`roundId`、`roundNumber`、`inputType`） | — | 轮次身份只来自这条 |

规则：

- 只做**增量扩展**；已有字段语义不改，老事件继续可读。
- 每条事件都保留 `taskId` / `roundId` / `callId` / `participantId` / `sequence` 的关联，详情检查器能回到原文。
- **同一事实只有一个权威事件**；其他是辅助视图。冲突时以权威事件为准，不各写一份。
- UI、摘要、模型自述都不是事实来源；投影重算必须得到相同结果。

## 6. 外部协议映射（Interop）

下表是**示意映射，不是规范**：它说明未来可以怎么对照，不承诺逐字段无损。

| 外部协议 | 在 ThinkFusion 的角色 | 可映射 | 不可映射 / 不引入 |
| --- | --- | --- | --- |
| OpenAI-compatible Chat Completions / Responses | 云端与部分本地模型的传输 | messages → `input`；`tool_calls` → `tool_call` 块；`usage` / `finish_reason` → `usage` / `evidence` | 提示词习惯、角色模板 |
| Ollama API | 本地模型传输与发现 | 同上；`/api/tags` → 模型清单 | 把「装了什么模型」当成「模型可用」 |
| MCP（modelcontextprotocol/modelcontextprotocol） | 工具与上下文接入 | `NativeTool` ↔ MCP tool；资源 → `Material`；调用 → 既有工具网关 | 把 MCP prompt 当控制指令；把 MCP server 当模型 |
| A2A（a2aproject/A2A，v1.0） | **未来**外部 Agent 互操作 | Agent Card ↔ 外部来源的 `SourceDescriptor`；Message / Part ↔ `ModelRequest` / `ContentBlock` 的内容部分；Artifact ↔ `ContributionArtifact` | Task 状态机、opaque execution、push notifications、extensions、multi-tenancy；A2A 的 Task 不等于我们的 Task 或 Round |
| CLI 原生事件（如 `stream-json`） | CLI 软件源 | 原生工具事件 → `tool_call` / 证据；session id → `nativeSession` | 把 CLI 自报完成当终态 |
| `desktop-agent/v1` | 工程计划执行 | 规划请求 / 计划文本 → 解析 → 审批 → Runtime | 模型书写的控制协议（既有边界不变） |

研究结论只作参考（2026-12-16 查阅）：A2A 已是 Linux Foundation 下的开放协议并发布了 1.0；ACP 已并入 A2A，不再单独实现（[ACP 状态](https://zuplo.com/blog/agent-protocol-stack-mcp-a2a-acp-2026)）。MCP 负责模型与工具 / 数据的连接，A2A 负责 Agent 与 Agent 之间的通信，两者不互相替代（[A2A 与 MCP](https://a2a-protocol.org/latest/topics/what-is-a2a/)）。

## 7. 参考的开源工程与协议

版本以 2026-12-16 查阅到的上游为准；实施时重新核对。

| 参考 | 借鉴 | 不照搬 |
| --- | --- | --- |
| [MCP](https://github.com/modelcontextprotocol/modelcontextprotocol)（当前规范 2026-07-28） | 能力协商、JSON-RPC 传输、工具 / 资源分离、无状态核心 | 作为内部协作协议；把 prompt 当控制 |
| [A2A](https://github.com/a2aproject/A2A)（v1.0） | Agent Card、Task、Message/Part、Artifact、SSE / 异步、不透明执行 | 内部全员改用 HTTP + JSON-RPC；外部状态机进入核心 |
| [llm-council](https://github.com/karpathy/llm-council) | 独立作答 → 匿名互评 → 主席综合；匿名评审减少从众 | 每个任务固定三段式；把互评名次当结论 |
| [llm-committee](https://github.com/chenmoneygithub/llm-committee) | 可度量的分歧、完整轨迹 | 用票数决定事实 |
| Multi-Agent Debate 研究（如 [MAD 综述](https://arxiv.org/abs/2607.26212)） | 提案 → 批评 → 修订；无新证据收敛；保留少数意见 | 为了辩论而辩论；固定轮数 |
| AutoGen / AG2 GroupChat、LangGraph supervisor | 消息信封、轮次调度、参与者选择 | 引入它们的 Agent Runtime 或状态机 |
| OpenAI-compatible API、Ollama API | 事实上的模型传输层 | 把传输格式当内部语义 |

## 8. 候选方案与取舍

### 方案 A：维持现状（最小改动）

- 结构：各源保留自己的接口；协作层继续从 `round.*` / DMOCA 事件拼装。
- 优点：零迁移；现有测试全部有效。
- 缺点：能力声明、失败语义、贡献身份继续分散；每接一个新源都要在多处重复；外部协议没有对应物。
- 适用：只做单源任务、不再扩来源。

### 方案 B：分层内部协议 + 边界适配（推荐）

- 结构：`src/shared/mmp.ts` 定义 §4 的对象；现有 Provider / 页面 / CLI 适配器各自实现，产出同一 `ModelResponse`；协作层只消费 MMP 视图；A2A / MCP / OpenAI-compatible 在边界映射。
- 数据流：源 → 适配器归一化 → Invoke 响应 → Contribution → Collaboration → 现有 Journal 事件 → 投影 / UI。
- 失败：源失败只影响自己；轮次降级但可继续；决策写未解问题。
- 迁移：先做只读投影（不改行为），再逐个源接入；投影层可开关。
- 优点：统一语义、可测试、可扩展；不绑死外部协议；符合「不建第二套」。
- 缺点：多一层归一化；要维护一致性套件；必须防止抽象变成最小公倍数。

### 方案 C：全面采用 A2A

- 结构：所有来源（含本地模型、网页页面）都包成 A2A Agent，通过 HTTP/JSON-RPC 通信。
- 优点：与外部生态天然互通；Agent Card / Task / Artifact 现成。
- 缺点：本地模型和网页页面不是独立 HTTP Agent，需要额外服务器包装；引入网络、认证、进程生命周期；A2A 的任务状态与现有 Journal / Cycle 状态重复；规范仍在演进，锁定风险高。
- 适用：将来外部 Agent 成为一等公民，且需要跨进程 / 跨组织互操作时，作为**边界**方案，而不是内部协议。

### 方案 D：模型间结构化对话协议（模型自己写 JSON 消息）

- 结构：模型之间交换 `{proposal, critique, vote, confidence}` 之类的 JSON，由模型自己推进。
- 优点：实现看起来简单；可以复刻论文里的辩论流程。
- 缺点：直接违反 AGENTS §6.3 与强制标准 §2：模型不得生成、修补或解释控制协议，不得决定任务终态；解析失败就要「再写一次」，正是被禁止的修复链；投票产生不了证据；不可信 JSON 不能驱动状态机。
- 结论：不采用。

### 取舍表

| 维度 | A 维持现状 | B 分层内部协议 | C 全面 A2A | D 模型自述协议 |
| --- | --- | --- | --- | --- |
| 复杂度 | 低（但分散） | 中 | 高 | 低（表面） |
| 开发成本 | 0 | 中 | 高 | 低 |
| 运维成本 | 低 | 低（纯进程内） | 高（服务、端口、认证） | 低 |
| 可测试性 | 中（靠各源测试） | 高（共享一致性套件） | 中（跨进程） | 低（不可信输出） |
| 迁移风险 | 无 | 低（只读投影起步、可开关） | 高 | 高（控制面被模型污染） |
| 扩展空间 | 低 | 高 | 高（外部生态） | 低 |
| 锁定风险 | 低 | 低 | 高（A2A 演进） | 高（模型行为） |
| 与既有约束一致 | 是 | 是 | 部分（状态机重复） | 否（§6.3） |

**推荐 B。** 它在「来源异构、进程内协作、不建第二套运行时」这些约束下成立。
**失效条件：** 如果将来所有参与者都真的是跨进程 / 跨组织的独立 Agent，且需要标准发现与认证，那么 C 作为边界层会比自建更划算；届时 MMP 的 Interop 层应直接换成 A2A，而不是重写 Access–Collaboration。
**前提假设（待确认）：** 短期不需要让外部 Agent 直接驱动 ThinkFusion 的任务状态；如果这个假设不成立，需要先启动 Runtime API / MCP 的既有规划，而不是在协作协议里提前实现。

## 9. 分阶段落地与回退

| 阶段 | 内容 | 验收 | 回退 |
| --- | --- | --- | --- |
| P0 | 冻结现状：字段映射表、§4.9 夹具、原文留存范围 | 文档与映射逐条有代码出处；不改行为 | 无（纯文档） |
| P1 | `shared/mmp.ts` 类型 + 只读投影：现有事件 → MMP 视图；共享类型下沉，不 import main | `test:mmp-projection`；同一任务投影两次结果相同；每个字段能回到事件；老事件缺字段如实标未记录；`contracts.ts` / `schemas.ts` 同步（若进持久化） | 删除投影，行为不变 |
| P2 | Invoke 统一：网页 / Provider / CLI 适配器产出 `ModelResponse` | `test:mmp-conformance` 对三类源全绿；状态映射、取消隔离、超时、部分、未知用量、数据边界；既有 `test:cli-answer` / `test:single-model` 不回归 | 只保留读时投影开关；**不保留第二套执行路径**，旧出口仅用于对比测试（ADR 0019） |
| P3 | Contribution/Collaboration 统一：贡献、轮次、决策走同一出口 | `test:dmoca` + `test:version-consistency`；决策钉版本；分歧保留；单模型不伪称交叉验证 | 决策快照新增字段可选，旧读取路径继续 |
| P4 | Interop：MCP Client，之后按需 A2A 桥 | 独立任务书验收；外部 Agent 自报不算验收 | 不接入即无影响 |

不做数据迁移：旧事件按读时投影解释，缺字段就是「没记录过」，不补一个看起来合理的值。

## 10. 验证计划

**最大风险：异构来源被压成最小公倍数，或者反向泄漏内部状态。**
最小原型：用一个假装轮次同时包住「网页页面 + 本地模型 + CLI」，断言
（a）网页只收到问题与数据；（b）CLI 保留自己的原生会话与权限档；
（c）本地模型规划时仍能收到工程计划上下文（目标态；当前 `ContractInput` 只有类型）；
（d）三者产出同一 `ModelResponse` 形状且不互相携带私有字段。

**第二风险：同一事实在多条事件里重复后漂移。**
原型：取 10 个真实已存任务，投影成 MMP，再逐字段反查事件；对不上就记「未记录」，不补造。

**测试入口：** 新增 `test:mmp-projection` 与 `test:mmp-conformance`；回归继续跑
`test:dmoca`、`test:cli-answer`、`test:single-model`、`test:planning-source-gate`、
`test:task-members`、`test:debate-*`，以及来源与账本相关的 `test:providers`、`test:adapter`、
`test:model-call-accounting`、`test:task-stream`、`test:observability`、
`test:collaboration-participants`、`test:lead-assignment`、`test:model-route`。

**真机验收（按 AGENTS §10）：** 默认数据目录，一次通用多源提问 + 一次工程任务；核对事件流与界面显示的参与者、贡献版本、失败成员和决策引用一致；网页没有被塞入 system / 工具；没有跨源兜底。本设计本身不改运行行为，真机验收属于后续实现阶段，不能拿本文当已验证。

## 11. 不变量

1. 应用拥有协议；模型只填内容，不填控制。
2. 一个源一个适配器，请求状态不跨源共享。
3. 流式不是贡献，失败不是一致，部分不是完成，未知不是失败以外的成功。
4. 未知就是未知：用量、上下文、费用不补 0。
5. 网页只收问题与数据；工程空间只能回答。
6. 不跨类兜底；换源只能由用户显式发起。
7. 贡献不可变、版本不回退；决策必须钉版本。
8. 决策不靠投票；分歧保留原文。
9. 外部协议只在边界映射，不改变内部语义。
10. 事件是唯一事实来源；摘要、自述、UI 状态都不冒充执行。
11. 材料带信任来源；外发受隐私档限制；secret 不进预览与事件。
12. 共享层不依赖主进程。

## 12. 非目标

- 不新建 Runtime、Journal、EvidenceStore、权限或 Verifier。
- 不要求所有任务都使用多模型，也不固定三模型 / 固定角色。
- 不把 A2A / MCP 引入为核心协议。
- 不让模型生成或修复控制协议。
- 不做跨来源的会话上下文迁移（换源先清空原生会话，见 `TASK-SOURCE-SWITCH-DESIGN.md`）。
- 不在本文内实施 Runtime Host、MCP Server 或 UI。

## 13. 未决问题

1. `SourceRole` 与 `DmocaRole` 长期是否合并，还是保持「能力 / 职责」两套。
2. `ModelUsage` 与错误码下沉到 shared 的最终位置；是否直接搬移现有定义。
3. 上下文裁剪的证据粒度：只记 `droppedRefs`，还是记录每段的估算 token。
4. 原始输出留存的上限与保留期，由哪份存储策略定义。
5. 重试的 `attemptId` 语义与可重试错误白名单。
6. A2A 桥的启动条件：等 Runtime API 落地后再接，还是另开独立任务书。
7. 是否引入 JSON Schema 作为持久化事件的校验格式，还是继续只用 Zod。
