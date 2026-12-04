# 统一工作入口、分析与计划交付任务书

**状态：** T0 文档已完成；T2 计划档第一版已实现并在真机验证；T1、T3–T7 未开工。本文件只定义任务口径，当前实现状态以
[STATUS](../../STATUS.md) 为准。
**2026-12-02 进度：** 已先落统一入口的第一刀——侧栏合并为一个会话列表，输入框
统一「自动 / 分析 / 计划 / 实施」，知识问答按工程只读分析回答且不再强制选项目。
T2 的会话计划第一版已按用户明确要求提前落地（旧字段 `taskKindOverride: 'plan'`），
但 T1 的 `requestMode`/逐轮最终决定、T3 的计划转实施仍未实施。
**设计来源：** [ADR 0014](../../../adr/0014-unified-work-entry-and-plan-deliverable.md)、
[统一工作模式契约](../../../spec/UNIFIED_WORK_MODES.md)。
**基线：** `main@7cb4538`（2026-12-02）。
**上游方向：** 本任务书只做统一入口、分析与计划产物；Runtime API、独立 Host、
双向 MCP 仍按 [长期架构](../../../architecture/V4-RUNTIME-MCP-ROADMAP.md) 单独立项。

## 通用规则

- 每个任务从届时最新 `main` 建独立 worktree/分支；一个任务一个 worktree。
- 先写针对边界的失败测试，再实现；新增计划测试纳入 `verify`。
- 每个任务完成必须做与任务相关的真机验证，不能只交单测绿灯。
- 改动事件、恢复、权限、可观测性时，必须同时补持久化、历史归约与详情检查。
- 中文小步提交，不推送；合并只走任务分支，保留 worktree。
- 未验证场景标“未验”，不能用夹具或文档代替真机证据。

## 任务依赖

```
T0 契约与任务书（完成）
 └─ T1 本轮最终决定统一
     └─ T2 只做计划的闭环
         └─ T3 计划到实施移交
             └─ T4 四模式与统一侧栏
                 └─ T5 产物与调用生命周期收口
                     └─ T6 四模式联合真机验收
T7 知识跨会话复用（T6 后独立交付，不阻塞 T1–T6）
```

---

## T0 契约与验收任务书

**状态：** `IMPLEMENTED`（只文档；生产行为零变化）

**交付：**

- 新增 [ADR 0014](../../../adr/0014-unified-work-entry-and-plan-deliverable.md)；
- 新增 [统一工作模式契约](../../../spec/UNIFIED_WORK_MODES.md)；
- 新增本任务书；
- 更新 ADR 索引、计划索引、产品路线方向与 STATUS 的 `PLANNED` 登记。

**约束：**

- 不新增类型、不接线、不改生产路径；
- 不在本任务里改 `AGENTS.md` §9；
- 不宣称分析、计划、知识能力已经实现。

---

## T1 本轮最终决定统一

**业务目标：** 每一轮请求只有一个可核对的最终决定；预览、落库与真正执行同源。

**当前代码事实（2026-12-02 计划档落地后）：**

- `shared/work-item.ts:71` 的 `resolveWorkItem()` 只产出
  `answer | implementation`，`deliverable` 类型在 `:26`。
- `conversation.ts:200` 的 `Conversation.deliverable` 是单值；`routing` 在
  `:277`，追问时会被覆盖。没有逐轮决定。
- `conversation-runner.ts:730` 在提交时先用规则算一次 `workItem`；模型路由在
  `:822` 返回后只更新 `conversation.routing`，没有按最终结论重算
  `deliverable/analysis`。
- 追问在 `conversation-runner.ts:1634` 重新路由，`:1645` 只覆盖
  `conversation.routing`；`:1671` 的 `wantsExecution` 只看旧覆盖字段和
  `routing.taskKind`。
- `TaskInput.tsx` 已有「自动 / 分析 / 计划 / 实施」四档；IPC 在
  `index.ts:4248` 与 `:4288` 额外接受 `plan`，但仍是旧字段
  `taskKindOverride` 的兼容接线，不是目标契约里的 `requestMode`。

**目标：**

1. 新增 `RequestMode`、`WorkTurnDecision` 类型（建议放 `shared/work-item.ts`）。
2. `SubmitConversationInput` / `FollowupConversationInput` 接受可选
   `requestMode`；旧 `taskKindOverride` 保留并映射。
3. `resolveWorkItem()` 支持显式模式，输出最终 `effectiveMode`、
   `deliverable`、`readOnly` 与理由。
4. 首问与追问在路由完成后各追加一条决定记录；`Conversation.deliverable`
   保留为最近一轮兼容字段。
5. 显式 `analysis` / `implementation` 不再调路由模型；`auto` 保持现有
   `routeTask()` + 工程路由模型。
6. IPC 校验非法模式并拒绝；未知值不得静默当成 `auto`。

**文件范围：**

- `src/shared/work-item.ts`
- `src/shared/conversation.ts`
- `src/shared/workspace.ts`（仅当需要路由来源/决定类型）
- `src/main/conversation-runner.ts`
- `src/main/index.ts`（两个 IPC 入参校验）
- `src/preload/index.ts`（类型透传）
- `src/renderer/src/components/TaskInput.tsx`（四档已接；`requestMode` 仍待接）
- `src/renderer/src/App.tsx`（提交与预览）
- `scripts/check-work-item.mjs`、`scripts/check-runner.mjs`、
  `scripts/check-routing-model.mjs`

**测试：**

- 四模式输入、旧字段缺省、两字段冲突时 `requestMode` 优先；
- 非法值拒绝；云端、本地与混合档的选定模型超时、不可用或输出无效时，本轮中断；
- 云端、本地与混合档的自动分流先经选定模型判定；判定为普通问答时直接回答，不建工程任务；
- `analysis` 即使有完全写权限也保持只读；
- 模型档自动分流在提交后展示模型决定，纯网页档和用户显式选择可在发送前预览；
- 追问逐轮记录，旧会话无 `turns` 时按旧字段现算。

**真机验收：**

- 默认数据目录，新会话分别提交普通问答、分析、明确实施；
- 核对模型档的分类来源、最终决定和失败状态，以及纯网页档和显式选择的预览与最终决定；
- 确认普通问答与分析零任务、零项目写入；
- 截图或 CDP 报告存 `docs/delivery/verification/evidence/unified-work-entry/`。

**回退：** 新字段纯可选；隐藏模式入口并让 IPC 忽略 `requestMode` 即回旧行为。

**开工前确认：** `AGENTS.md` §9 增加 `plan` 类别的修订需用户明确同意。

---

## T2 只做计划的闭环

**状态：** `PARTIAL / IMPLEMENTED / TESTED / VERIFIED（计划档真机）`

**业务目标：** 用户要求「只给计划、不要改代码」时，系统产出可核对计划并停止。

**当前代码事实：**

- `AgentPlan` / `PlanSchema`（`shared/contracts.ts:1257` 起）强制
  `protocol/type/taskId/roundId/steps/completion`，不能表示无任务计划。
- 计划落库在 `orchestrator.ts:3024` 的 `StoredPlan`，随后进入
  `plan.ready`、方案评审、审批与执行门禁；这条链默认属于任务。
- `Orchestrator.submit()`（`orchestrator.ts:476`）先创建 Task、Goal 绑定与
  轮次；计划模式不能复用这条入口而不建任务。
- 规划提示与解析由 `shared/protocol.ts` 的 `buildInitialPrompt()` /
  `parseAnswer()` 提供，可在不改协议语义的前提下复用。

**目标：**

1. 新增 `ConversationPlanArtifact` 与 `ConversationPlanStep` 类型；不复用
   `AgentPlan`，不伪造 `taskId/roundId`。
2. 从 `buildInitialPrompt()` / `parseAnswer()` 提取可复用的「生成 + 解析 +
   机械校验」能力；缺少任务身份时不生成 `plan.ready`，只生成会话计划事件。
3. 计划阶段只允许只读证据读取；禁止写工具、安装依赖和有副作用命令。
4. 计划完成后状态为 `ready`，界面显示「计划已完成，尚未实施」；不自动审批、
   不自动实施、不自动开下一轮。
5. 计划失败、取消、重出分别落真实事件；新版本使旧版本 `superseded`。

**第一版落地（2026-12-02）：**

- 新增 `shared/conversation-plan.ts`：`ConversationPlanArtifact` /
  `ConversationPlanStep`、JSON 解析、提示词与收口文本；不复用 `AgentPlan`，
  不伪造 `taskId/roundId`。
- `conversation-runner.ts` 新增计划分支：先只读扫描已绑定项目，再选一个真实
  回答源生成计划；不调用 `submitWorkspace()`，不建任务。
- 计划失败保留 `raw` 与 `error`；重出计划 `version + 1`，旧版进
  `planHistory` 并标 `superseded`。
- 新增 `ConversationPlanCard` 与四档输入；计划完成后显示「计划已完成，尚未实施」。
- 真机证据：[`live.json`](../../verification/evidence/unified-knowledge-plan-20261202/live.json)
  与 [`ui.json`](../../verification/evidence/unified-knowledge-plan-20261202/ui.json)，
  本地 Ollama 两版计划 `27/27` 通过，项目零写入、任务零新增。

**仍未完成：**

- T1 的 `requestMode` / `WorkTurnDecision` 尚未落地；当前以旧字段
  `taskKindOverride: 'plan'` 兼容。
- 计划事件已接入会话持久化与统一 TaskEvent，但契约中的 `callId` 与逐轮
  `sequence` 明细尚未全部补齐。
- 计划转实施（T3）尚未实现。

**文件范围：**

- `src/shared/conversation.ts`（计划产物类型、事件）
- `src/shared/protocol.ts`（提取可复用生成/解析接口，不改现有调用语义）
- `src/main/conversation-runner.ts`（计划分支）
- `src/main/orchestrator.ts`（仅抽取，不改任务规划行为）
- `src/renderer/src/components/ConversationView.tsx` 或新增计划卡组件
- `scripts/check-work-item.mjs`、`scripts/check-runner.mjs`、
  新增 `scripts/check-conversation-plan.mjs`

**测试：**

- 「完全写权限 + 计划模式」反向探针：零项目写入、零 Goal/Task/Execution；
- 计划解析成功/失败/取消/重出/重启恢复；
- 计划事件顺序、版本、`superseded` 与关联 ID；
- 原任务 Planner 的计划生成、校验、审批与执行回归全绿。

**真机验收：**

- 默认数据目录，明确「先给计划，不要改代码」；
- 核对项目目录零改动、任务列表零新增；
- 界面显示计划步骤、风险、验收、回退与「尚未实施」；
- 取消与重启恢复各做一次。

**回退：** 计划分支用开关隐藏；删除会话计划读写不影响旧任务计划。

---

## T3 计划到实施移交

**业务目标：** 用户明确「按这份计划实施」时，带着具体计划版本进入既有 Runtime，
不重复规划、不重复建任务。

**当前代码事实：**

- 会话实施入口是 `conversation-runner.ts:934` 与 `:1684` 的
  `submitWorkspace()`；`ConversationDeps.submitWorkspace` 在 `:169`。
- `submitWorkspace` 已支持 `conversationId`、`sourceFacts`、执行配置与规划主导，
  见 `index.ts:7406`。
- 任务创建、计划、审批与执行在 `orchestrator.submit()` 内完成；尚无计划引用入参。

**目标：**

1. 为 `submitWorkspace()` 增加可选 `handoff`：`planId/version/planText/
   evidenceRefs/attachmentRefs`，保持旧调用不变。
2. 移交前核对计划状态与当前权限；不一致时停住并说明。
3. 幂等键 `conversationId + planId + version`：重复点击/重试返回同一任务。
4. 已移交计划不可被覆写；用户改计划必须生成新版本。
5. 实施轮仍走原 Planner、审批、TaskGrant、执行与验证；计划内容只作规划数据。

**文件范围：**

- `src/main/conversation-runner.ts`
- `src/main/index.ts`
- `src/main/orchestrator.ts`
- `src/shared/conversation.ts` / `src/shared/contracts.ts`
- `src/renderer/src/components/ConversationView.tsx`（实施按钮）
- `scripts/check-runner.mjs`、`scripts/check-task-handoff-ui.mjs`、
  新增 `scripts/check-plan-handoff.mjs`

**测试：**

- 同一版本两次点击只建一个任务；
- 旧版本移交被拒绝或明确提示；
- 权限不足停住，不自动升级；
- 失效事实局部重读，不强制全量重规划；
- 重启恢复不自动升级为实施。

**真机验收：**

- 计划完成后点「按这份计划实施」；
- 核对任务只有一条、会话回链存在、审批门打开、计划版本被引用；
- 交付最终展示真实文件、测试、评审与全轮次交付路径并集。

**回退：** 移交入口可隐藏；旧 `submitWorkspace` 调用不传 `handoff` 时行为不变。

---

## T4 四模式与统一侧栏

**业务目标：** 一个会话入口，四个本轮偏好；项目只是上下文，知识资产独立导航。

**当前代码事实：**

- 侧栏已合并为一个会话列表，不再用 `workspaceMode` 过滤；知识资产独立导航仍未做。
- `TaskInput.tsx` 已有四档按钮，但只在有路由预览时显示；知识资产入口仍未接。
- `App.tsx:684` 用 `routeTask()` 做预览；提交在 `:1429` / `:1516`。

**目标：**

1. 侧栏合并会话列表，项目作为上下文标签，不再用空间页签做业务分流。
2. 输入框提供自动 / 分析 / 计划 / 实施；只有后端能力可用时才显示对应入口。
3. 知识资产单独导航；旧 `workspaceMode` 数据继续读取。
4. 同一会话连续追加，不自动跳任务页、不重复气泡、不闪烁。
5. 每轮模式与决定可见，但旧会话模式不得扩大当前权限。

**文件范围：**

- `src/renderer/src/components/TaskSidebar.tsx`
- `src/renderer/src/components/TaskInput.tsx`
- `src/renderer/src/App.tsx`
- `src/renderer/src/style.css`
- `scripts/check-task-handoff-ui.mjs`、`scripts/check-app-layout.mjs`、
  `scripts/check-ui-progress.mjs`

**测试：**

- 旧会话/旧任务仍可见；
- 四模式按钮与禁用态；
- 提交后同会话追加、页签与滚动容器保持；
- 模式不跨会话污染；
- 知识资产入口独立且不冒充知识检索已完成。

**真机验收：**

- 同一会话连续走普通问答 → 分析 → 计划；
- 核对侧栏、页签、滚动位置、消息身份与真实事件一致；
- 旧会话恢复后仍可读、可删、可继续。

**回退：** 保留旧空间页签兼容展示；新入口出问题隐藏即可。

---

## T5 产物与调用生命周期收口

**业务目标：** 分析完成、计划完成待实施、实施交付三种收口互不混淆；在途调用
如实显示，取消有记录。

**当前代码事实：**

- 会话状态与消息在 `conversation.ts`；事件联合在 `:487` 起，目前没有计划产物事件。
- 工程任务事件、恢复与详情检查已存在；会话侧不能只靠 `conversation.updated` 表达
  计划完成。
- 取消与失败路径在 `conversation-runner.ts` 的 `run/fail/awaitUser`，需要核对
  在途模型调用是否都有结束事实。

**目标：**

1. 计划、分析、实施分别有明确收口文案与状态，不共用工程「已通过」口径。
2. 所有计划事件进入持久化、流式归约、历史恢复与详情检查。
3. 最终收口无悬挂调用；必要并发仍在进行时如实显示；无关调用取消有记录。
4. 交付路径按轮次并集保留，不用界面清标记掩盖在途执行。

**文件范围：**

- `src/shared/conversation.ts`
- `src/main/conversation-runner.ts`
- `src/renderer/src/App.tsx`
- `src/renderer/src/components/ConversationView.tsx`
- `src/renderer/src/components/CollaborationResultPanel.tsx`（若复用结果卡）
- `scripts/check-task-conversation.mjs`、`scripts/check-collaboration-result.mjs`、
  `scripts/check-message-dedupe.mjs`

**测试：**

- 事件重放与重启恢复；
- 计划完成/失败/取消/移交四种收口；
- 在途调用、取消记录、无悬挂标记；
- 交付路径全轮次并集。

**真机验收：**

- 计划完成不显示为实施完成；
- 分析完成不出现「已交付文件」假象；
- 取消后无转圈、刷新后状态一致。

**回退：** 新增事件可停用，旧 `conversation.updated` 仍可恢复基本状态。

---

## T6 四模式联合真机验收

**业务目标：** 用默认数据目录完整走通普通直答、知识分析、项目分析、计划、
计划转实施、取消恢复与历史兼容。

**场景矩阵：**

| 场景 | 预期 |
| --- | --- |
| 普通事实问答 | 直接回答，0 项目扫描、0 任务 |
| 比较两个方案 | 按需分析，只用本轮允许源，来源可查 |
| 读取项目并分析 | 只读，零项目写入 |
| 只制订修复计划 | 计划完成即停止，零任务、零写入 |
| 按计划实施 | 原 Runtime 交付，真实文件/测试/评审 |
| 分析后不实施 | 分析完成即收口，不自动建任务 |
| 云端档无网页源 | 不准备网页视图，不跨类兜底 |
| 取消与重启 | 无悬挂调用，计划/分析可恢复 |
| 旧会话恢复 | 可读、可继续，不要求迁移 |

**证据：**

- 每个场景记录 commit、数据目录、入口、运行 ID、事件游标、断言、未覆盖项；
- 真实文件变化、测试与评审必须有可核对产物；
- 未被覆盖的 P0 缺口如实保留，不借本任务标记为通过。

**完成条件：** T1–T5 分项均通过后才做联合验收；未通过项回原任务分支修复。

---

## T7 知识跨会话复用

**业务目标：** 新会话能引用真实知识卡及其证据，而不是把记忆召回当知识检索。

**当前事实：** `src/main/knowledge/` 已有卡片、知识地图与时效类型；STATUS 仍将
跨会话索引复用列为已知缺口。本任务不做入口阻塞。

**目标：**

1. 盘点卡片、地图、freshness 与实际存储；
2. 接通授权范围内的跨会话检索与引用；
3. 过时/推翻材料明确标识，无证据不宣称知识确认；
4. 检索可停用并说明未采用，不跨源补齐。

**测试与验收：** 新会话引用真实卡片及证据；失效材料标识准确；停用后明确未采用；
不能把模型输出自动写成已确认知识。

---

## 最大风险

1. **旧 Planner 隐含建任务/审批/执行**：T2 必须用「完全写权限 + 计划模式」
   做反向探针；任何写路径出现即阻断。
2. **旧会话被全局模式覆盖**：决定必须逐轮保存，不能只写会话单值。
3. **重复规划/重复移交**：计划版本与幂等关联必须先在 T3 落地。
4. **事件只做 UI 状态**：新增计划事件必须进入持久化、恢复与详情检查。
5. **规则冲突**：`AGENTS.md` §9 的分类清单需在 T1 前显式修订，不能边写代码边改口径。
