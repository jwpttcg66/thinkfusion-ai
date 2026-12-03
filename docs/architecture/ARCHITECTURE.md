# ThinkFusion 代码架构（As-built）

本文描述当前仓库中实际存在的主要边界与请求链路，不把目标设计当成实现。
产品定位见 [PRODUCT.md](../product/PRODUCT.md)，当前能力/缺口见
[STATUS.md](../delivery/STATUS.md)，领域设计入口见
[README.md](README.md)。

## 1. 分层与边界

```text
React Renderer
  └─ task / conversation projections ← persisted events
      │ typed AgentApi (no Node access)
Preload / IPC
      │ validated arguments, trusted sender checks
Main Process
  ├─ ConversationRunner: route workspace + request lifecycle
  ├─ Collaboration: planner / participants / runner / replanning
  ├─ Engineering: plan → approval → Runtime → report → verify/review
  ├─ Debate / DMOCA / TDL / ECO: reusable collaboration policies and projections
  ├─ Providers / Web adapters / CLI agents
  └─ AgentStore, KnowledgeStore, MemoryStore, EvidencePackStore, feature stores
      │ task.run / step events / report
UtilityProcess Runtime
  └─ plan/grant validation → capability registry → local tools
```

| Layer | Code location | Responsibility |
| --- | --- | --- |
| Renderer | `desktop-agent-macos/src/renderer/` | Input, workspace views, live event and result projections |
| Shared contracts | `desktop-agent-macos/src/shared/` | IPC/event schemas, task/conversation types, pure projections and policies |
| Preload | `desktop-agent-macos/src/preload/` | Narrow typed API; renderer does not receive direct Node access |
| Main composition | `desktop-agent-macos/src/main/index.ts` | Instantiate stores/adapters/orchestrators and register IPC |
| Request routing | `desktop-agent-macos/src/main/conversation-runner.ts` | Workspace intent/routing and General/Knowledge/Engineering dispatch |
| Collaboration | `desktop-agent-macos/src/main/collaboration/` | Task planning, participants, scheduling, execution, result delivery |
| Engineering orchestration | `desktop-agent-macos/src/main/orchestrator.ts` | Plan lifecycle, approval, execution handoff, reports, review and resume |
| Provider boundary | `desktop-agent-macos/src/main/providers/`, `adapters/`, `execution/` | Cloud/local API, browser-backed pages, CLI planning/answer adapters |
| Local Runtime | `desktop-agent-macos/src/agent/` | Separate UtilityProcess; validates plan/grant and dispatches registered tools |

The concrete directory tree is the implementation map; this document intentionally does not copy full
file inventories or contracts.

### 1.1 每个源一个适配器，互不干扰

来源只有三类：**网页页面 / 模型（本地或云端 API）/ CLI 软件源**。每一个被选中的
具体来源都拥有自己的适配器实例；适配器代表一个源，不共享另一个源的请求状态。
「一个源一个适配器」指实例边界，不要求每家 CLI 各写一个子类（见 ADR 0007）。

| 源类别 | 适配器（实例粒度） | 归它自己管的易变状态 |
| --- | --- | --- |
| 网页 | `adapters/browser/page-adapter.ts`、`page-driver.ts`（每个 channel id 一个） | 页面、站点会话、发送/等待/取消、页面探测结果 |
| 本地 / 云端模型 | `providers/ollama.ts`、`providers/openai-compatible.ts`，由 `execution/provider-sub-agent.ts`、`provider-planning-adapter.ts` 包装（每个 provider / model 一个） | HTTP 请求、超时、`cancel(requestId)`、usage / reasoning 能力 |
| CLI | `execution/cli-answer-agent.ts` 的 `CliAnswerAgent` + `execution/subagent-planning-adapter.ts`（每个 `cli:<id>` 一个） | 子进程组、requestId、超时、取消、stdout/stderr 清洗、任务级配置根、原生 session id |

硬边界：

- 一个源的超时、限流、取消、登录失效、进程退出，只作用于它自己的请求；不得取消、
  覆盖或复用另一个源的请求，也不得把另一个源的输出当成它的回答。
- 请求状态以 `requestId` 为键，由适配器自己持有；不在源之间共享可变页面、进程、
  会话、取消表或输出缓冲。
- 失败后不跨类兜底：网页、模型、CLI 不互相顶替；这一轮用哪个源只由设置里的执行档
  和用户勾选决定。挑不出主导就明写「Planner 不可用」，不换源「先跑通」（AGENTS §9.1）。
- 跨源协作只发生在编排层（选人、辩论、汇总、评审），材料通过 `memberId` /
  `requestId` 显式传递；编排层不读适配器的内部状态，也不替适配器重试另一个源。
- 重启恢复按任务里记录的实际成员 id 重建同一个源的适配器；不得退回网页或默认源。
- CLI 原生工具会话的**用户级配置不跨任务共享**：每个 ThinkFusion 任务有独立配置根
  （`userData/cli-isolation/<cli>/<taskId>`），只复制登录认证与白名单里的最小设置；
  用户自己的 plugins / hooks / mcpServers / 历史会话不进入任务配置根。
  新任务显式给一个 session id，同一任务恢复必须继续用同一个配置根与 `--resume`。
  这条边界防止旧任务的插件提醒或 objective 串进新任务（2026-12-03 真机：
  Qoder 读到另一个任务的 `Remaining active task objective`）。
- 适配器差异优先用配置表达（ADR 0007）；只有配置表达不了的行为差异才新增专用实现，
  并先写 ADR 说明差异。

实现位置：`desktop-agent-macos/src/main/adapters/`、`providers/`、`execution/`。
防回归：`test:cli-answer`（取消一个 CLI 请求不影响另一个）、
`test:cli-answer`（Qoder 新任务使用任务级配置根与显式 session id、恢复沿用原会话）、
`test:cli-answer`（云端/本地挑不出主导时报错而不是回退网页）、
`test:planning-source-gate`（执行档只从勾选源里选）。

## 2. Request flows

### General / Knowledge

1. `ConversationRunner` receives the submitted conversation and applies intent/workspace routing.
2. The relevant runner selects eligible web, local, cloud or CLI participants under the user's execution configuration.
3. Adapters send requests; collaboration/synthesis consumes returned answers and evidence.
4. `AgentStore` persists conversation messages/events; renderer projections display the same source events.

### Engineering

1. `ConversationRunner` performs the Engineering pre-route. Local/cloud/mixed routes use the selected model;
   web-only uses the rule fallback so a classification request does not pollute a web conversation.
2. `AgentOrchestrator` sends a plan request, parses the `desktop-agent/v1` block and validates it against schemas/capabilities.
3. User approval produces a scoped `TaskGrant`; the main process sends the plan to `agent-manager.ts`.
4. The UtilityProcess revalidates plan and grant, runs each step through the capability registry, and emits start/result/failure events.
5. The structured report feeds verification, independent review, delivery projection and (when enabled) context recovery.

No model text is executable code. The Runtime receives validated, approved plan data and rechecks the grant per step.

## 3. State and storage ownership

| Data | Owner | Notes |
| --- | --- | --- |
| Conversation/task lifecycle and main journal events | `AgentStore` | Main app history and run events |
| Local tool execution journal | Runtime DB via `src/agent/db.ts` | Step/run records; not a second task orchestrator |
| Long-term memory | `MemoryStore` / `MemoryService` | Separate governed store; not current-turn evidence |
| Evidence packs | `EvidencePackStore` | Source/evidence references and integrity material |
| Debate state | Debate store/orchestrator | Isolated debate lifecycle; collaboration invokes it when needed |
| Context checkpoints | owner-scoped checkpoint files + Journal pointer | No new task manager or Runtime; off by default unless configuration/environment enables it |

A summary is not execution evidence. A status label is not a substitute for the event/report that supports it.

## 4. Contracts and design references

- IPC/event contracts: `desktop-agent-macos/src/shared/contracts.ts` and `src/shared/schemas.ts`.
- Execution protocol: [desktop-agent-macos/docs/PROTOCOL.md](../../desktop-agent-macos/docs/PROTOCOL.md).
- IPC boundary: [desktop-agent-macos/docs/IPC.md](../../desktop-agent-macos/docs/IPC.md).
- Domain contracts: [spec/README.md](../spec/README.md).
- Architecture target documents: [architecture/README.md](README.md).
- Architecture decisions: [adr/README.md](../adr/README.md).

When implementation and a design snapshot disagree, use the current code/tests and
[delivery/STATUS.md](../delivery/STATUS.md); update the design document only if its contract remains active.
