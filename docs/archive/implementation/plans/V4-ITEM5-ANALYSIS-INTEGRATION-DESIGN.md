# 第5项 整合分析与实施流程——具体设计

> **HISTORICAL**：本任务书已完成并归档，文中状态/基线只代表其记录时点。
> 当前实现状态一律以 [STATUS.md](../../../implementation/STATUS.md) 为准。


- 文档版本：V1.0（HISTORICAL；四步已全部实施落地，见 STATUS「第5项」行）
- 制定日期：2026-12-01
- 基线：`main@f4523a2`
- 上游：用户确认的七项清单第 5 项（[原文见 opencode 会话 `ses_de46ae981ffeDYCke0RRIYfjjw`](../../../implementation/STATUS.md)），
  其要求「实施前先形成具体设计（流程结构与空间命名）」。
- 状态口径：本文只定结构与职责，不含实现状态；实现/测试/真机只写 [`../../STATUS.md`](../../../implementation/STATUS.md)。
- 代码事实底稿：[`../../audits/V4-P0-CODE-FACT-AUDIT.md`](../../../implementation/audits/V4-P0-CODE-FACT-AUDIT.md)。

---

## 1. 要解决的问题（当前代码事实）

用户原话（清单第5项）：「先明确统一目标入口和分析阶段的职责，再逐步把知识问答、研究、比较和项目分析接入。分析可以直接交付答案，涉及实际操作时进入实施；知识资产、索引和记忆保留独立管理。」

现在四件事散在四处，没有一个统一入口把它们串起来：

| 能力 | 当前位置 | 当前职责 | 问题 |
|---|---|---|---|
| 意图分类 | `shared/intent.ts`：`IntentKind = answer/research/compare/extract/workspace` | 规则优先、可解释 | 只判「是什么」，不判「要不要进实施」 |
| 空间路由 | `shared/workspace.ts`：`WorkspaceMode = knowledge/engineering`、`EngineeringTaskKind = analysis/execution` | 工程空间内分分析/实施 | 只对工程空间生效；知识空间仍走五类旧意图 |
| 会话分流 | `main/conversation-runner.ts:713-750,969` | 按意图/空间选 runner；`workspace && knowledge` 有特殊处理 | 分析阶段没有独立身份，直接交付还是进实施没有统一出口 |
| 研究能力 | `main/research/`（agentic-search、follow-up、second-opinion、engineering-orchestration） | 真正做事的模块 | 入口散落，知识问答/比较/项目分析各走各的 |

结论：**系统已有五类意图、两档空间、两类工程任务的全部零件，缺的是「统一入口 + 分析阶段职责 + 交付/实施分流」这三件事的明确契约。** 不重建新空间、新意图体系。

## 2. 核心决议（先定结构，再动代码）

### 2.1 统一目标入口：一个入口，两种出口

用户一句话进来，永远先经过同一个入口 `resolveWorkItem(text, context)`（纯函数，落在 `shared/`，不调模型、不读盘）。它内部复用既有的 `classifyIntent()` 与 `routeTask()`（`shared/workspace.ts:395`，产出 `TaskRouting`），不重写规则：

```
用户原话
  → classifyIntent()              // 既有五类，逐字保留，规则优先
  → routeTask()                   // 既有：knowledge/engineering + analysis/execution（workspace.ts:395）
  → resolveWorkItem()             // 新增薄封装：产出统一 WorkItem
       ├─ deliverable: 'answer'   // 直接交付答案：不建 Goal/Task/Execution
       └─ deliverable: 'implementation' // 进入实施：才建 Goal/Task/Execution
```

**红线（与 P0-01 已合入的行为一致，不得推翻）**：`deliverable='answer'` 时与普通问答一样——不建 Goal、不建 Task、不跑 Engineering Runtime、不写工程计划。这一条已有真机 27/27 证据（`acceptance/v4-p0-routing-20261130/`），本项只统一入口，不放宽它。

### 2.2 分析阶段的职责（本次新增的明确定义）

分析是**一等阶段**，不是「实施的附带步骤」，也不是普通问答的别名：

| 分析可以做 | 分析不可以做 |
|---|---|
| 读项目文件/目录、只读 shell（grep/status/log） | 写文件、跑会改盘的 shell、安装依赖 |
| 调模型研究、比较、事实提取、来源追踪 | 生成并执行写步骤的工程计划 |
| 直接交付结构化答案（含证据/来源） | 以「我先分析一下」为名偷偷进入实施 |
| 输出「可以实施 / 需要澄清」的移交建议 | 自行批准自己的写操作 |

分析阶段的产出是 `AnalysisResult`：`{ text, evidence[], sources[], recommendation: 'answer_only' | 'ready_to_implement' | 'need_clarification' }`。
`recommendation` 只是**建议**——真正是否进实施由用户确认或明确的实施动词决定，模型不能自行升格。

### 2.3 五类意图如何接入（逐步，不改旧行为）

| 意图 | 交付方式 | 是否进实施 | 分析阶段是否介入 |
|---|---|---|---|
| `answer` 知识问答 | 直接答案 | 否 | 否（保持最快路径） |
| `research` 研究/调研 | 结构化答案 + 来源 | 否（除非用户明确要落地） | 是 |
| `compare` 比较/选型 | 对比结论 | 否 | 是 |
| `extract` 网页/文档提取 | 提取结果 + 来源 | 否 | 是 |
| `workspace` 明确改东西 | 工程实施 | 是 | 可选：先分析再实施（`stages` 已支持） |

工程空间内已有的 `engineering_analysis` / `engineering_execution` 原样保留，与本表一一对应；**不新增第七种意图**。

### 2.4 空间命名（先定，避免实施期反复改名）

保持现有 `WorkspaceMode = 'knowledge' | 'engineering'` 两个值不变。理由：

- `knowledge` 是「直接交付答案」的空间（知识问答、研究、比较、提取）；
- `engineering` 是「可能进入实施」的空间（分析/实施两档）；
- 三者场景（General / Knowledge / Engineering，见 V4 计划 1.3）里的 General 不是第三个空间值，而是 knowledge 空间里 `answer` 意图的默认表现——这与现有 `App.tsx:573-575` 的投影一致，不改。

**不引入 `analysis` 作为第三个空间值**：分析是阶段（stage），不是容器（space）。把它做成空间会让现有 174 个 IPC 与全部会话存档的 `workspaceMode` 语义漂移。清单里「流程结构与空间命名」的具体决定就是这一条：**空间两值不动，分析是 engineering 空间内的阶段、knowledge 空间内的能力，不新增空间枚举**。

### 2.5 知识资产、索引、记忆独立管理

现有 `main/knowledge/`（freshness、map、page-extract、types）、`main/memory/`、`code-index/` 保持独立模块，不并入会话或实施链：

- 分析阶段可以**读取**三者作为证据来源；
- 分析阶段**不写** Knowledge 索引、不自动抽取记忆——写入必须走各模块自己的显式入口；
- 跨会话知识复用、时效、知识地图产品化仍是已知缺口（STATUS 已知缺口 2），本项不吞并、不冒充完成。

## 3. 数据契约（新增，最小）

```ts
// shared/work-item.ts（新，纯函数，零依赖）
type WorkItem = {
  intent: IntentKind;                 // 既有五类，逐字透传
  workspaceMode: WorkspaceMode;       // knowledge | engineering
  deliverable: 'answer' | 'implementation';
  analysis?: {
    needed: boolean;
    sources: string[];                // knowledge / memory / code-index / web 的引用
    recommendation: 'answer_only' | 'ready_to_implement' | 'need_clarification';
  };
  reason: string;                     // 为什么这样分流，UI 可解释
};

resolveWorkItem(text, ctx: { workspaceMode, taskKindOverride? }): WorkItem;
```

- `resolveWorkItem` 复用 `classifyIntent` + `routeTask`（`workspace.ts:395`），不复制规则；
- 老会话没有 `WorkItem`，读取方按 `intent + workspaceMode` 现算，不写迁移；
- 这是纯函数， trainees/单测可直接覆盖，不需要真机。

## 4. 调用链变化（实施时才改，先记录目标形态）

```
Renderer App.tsx:1445 classifyIntent ─┐
Main conversation-runner.ts:726       ─┼→ resolveWorkItem()（新增统一点）
Main index.ts:4263 conversation:classify ┘
  → deliverable='answer'
      → 现有 conversation-runner 直答链路（不动）
  → deliverable='implementation'
      → 现有 submitWorkspace → conversations.start → Engineering Runtime（不动）
```

实施顺序：先让三处调用点都调用 `resolveWorkItem`（行为等价、可回退），再逐步把 research/compare/extract 的分析产物接进 `WorkItem.analysis`，最后补移交建议的 UI。每小步独立测试 + 真机，合入 main 保留 worktree（用户清单约束）。

### 4.1 第一步的前提修正（实施时核对代码后确认）

三处调用点**职责不同，不都要接**：

- `conversation-runner.ts` 真正决定「直答还是 handoff 到实施」，是 `deliverable` 的唯一权威落点 → 已接。它原有 `engineeringRule = routeTask(...)` 与模型判定 `engineeringIntentFor` 保持不变，`resolveWorkItem` 只用来在会话上记一个 `deliverable` 字段，行为零变化。
- `index.ts:4263 conversation:classify` 是无副作用的预览（只回 intent/reason，没有 workspaceMode 上下文），不产出交付决定 → 不接。
- `App.tsx:1445 classifyIntent` 只用来判断「要不要弹目录选择框」，与交付出口无关 → 不接。

所以第一步不是「三处都接」，而是「接唯一决定交付的那一处」；这是核对代码后的前提修正，不是缩小范围。分析产物接进 `WorkItem.analysis` 与 UI 移交建议仍是后续步骤。

## 5. 测试与真机验收口径

- 单测 `test:work-item`：五类意图 × 两档空间 = 10 组分流；`answer` 不建 Goal/Task 的守卫；分析不建议自行升格实施的守卫。
- 源码守卫：三处入口都走 `resolveWorkItem`，不再各自 `classifyIntent` 后自行判断（避免新入口又变第四个入口）。
- 真机：五类意图各跑一条真实提问（默认数据目录 + CDP），断言 `deliverable` 与事件流一致——`answer` 类 0 条 `task.*` 事件、研究/比较/提取有来源、`workspace` 类才出现 Goal/Task。
- 不冒充：知识跨会话复用、Java AST、≥2 小时无人值守不在本项范围。

## 6. 回退与红线

- `resolveWorkItem` 是纯函数新增层，回退=删调用改回原三处 `classifyIntent`；
- 不新增空间枚举、不新增意图类型、不改 P0-01 已验证的直答行为；
- 不写 Knowledge 索引/记忆、不建第二套分析 Runtime；
- 未形成设计前不动生产代码——本文件就是那个前置设计。

## 7. 实施进度索引（状态只写 STATUS）

本文只定结构与职责，逐步落地的实现/测试/真机状态统一记在
[`../../STATUS.md`](../../../implementation/STATUS.md) 的「第5项」行，不在这里维护完成度表。分步对应：

| 步骤 | 落地内容 | 状态出处 |
|---|---|---|
| 第一步 | `resolveWorkItem` 纯函数 + 会话记录 `deliverable`，行为零变化 | STATUS「第5项」第一步证据 |
| 第二步 | `collectAnalysisProduct` 在回答收口时用真实来源回填 `analysis.sources` | STATUS「第5项」第二步证据 |
| 第三步 | `CollaborationResultView.handoff` + 结果卡移交建议（只陈述、不升格） | STATUS「第5项」第三步证据 |
| 第四步 | 知识跨会话复用评估：记忆召回已通过 `memoryScopeFor` 接线；知识索引独立管理，不在本项吞并 | STATUS「第5项」第四步评估 |

### 实施中对设计的两处前提修正

1. **第二步的落点不是"塞回 WorkItem"**：`WorkItem` 是会话**提交时**的瞬时纯函数产物，
   此刻回答还没产生，`sources` 必然为空（这正是 §3「本层只声明字段、不采集」的含义）。
   真实来源在回答收口时才存在，因此改为：提交时把 `analysis` 声明落到 `Conversation`，
   收口时用 `collectAnalysisProduct()` 从既有事实（answered 通道 / 页面 / 读过的文件 /
   claim 引用）回填 `sources`——不新采集、不读盘、不调模型。
2. **`ready_to_implement` 只是路由建议，分析产物不得自行升格**：三种移交建议文案都写清
   「是否实施由你确认」；分析阶段没有写权限，不批准自己的写操作。
