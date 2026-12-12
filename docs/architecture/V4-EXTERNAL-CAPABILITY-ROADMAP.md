# ThinkFusion V4.0.0 外部能力插件与后续扩展路线图

- 状态：规划中（纳入总体架构，暂不全部实施）
- 日期：2026-11-28
- 文档性质：产品架构配套规划
- 适用版本：ThinkFusion V4.0.0 及后续版本
- 规划原则：Native-First、External-Enhanced、按需接入、渐进演进
- 基线：`main@783c604`
- 相关：[V4.0.0 产品架构基准](../product/PRODUCT_ARCHITECTURE_BASELINE_V4.md)
  · [架构决议 0012：流程触发治理](../adr/0012-flow-trigger-governance.md)
  · [V4 P0 流程简化任务书](../archive/delivery/plans/V4-P0-FLOW-SIMPLIFY-TASK-BOOK.md)
  · [V3 目标契约驱动的证据闭环](./V3-GOAL-CONTRACT-EVIDENCE-CYCLE.md)
  · [架构索引](./README.md)

**总原则：未来规划要提前纳入总体架构，但不能因此增加当前 P0/P1 的开发负担。**
插件是增强能力，不是 ThinkFusion 自身基础能力的替代品；动态模型与 Agent 分配属于 V4 核心架构，不应错误地设计成插件。

---

## 一、规划目的

ThinkFusion 的最终目标是**帮助用户开发出自己想要制造的系统**。为此必须先建立自己的软件工程基础能力，同时允许未来接入更专业的外部工具、Agent、模型和知识系统。

本规划解决三个问题：

1. ThinkFusion 自身需要具备哪些不可缺失的基础能力？
2. 哪些专业能力适合通过外部插件或适配器增强？
3. 哪些未来能力应该提前纳入架构，但暂时不进入当前开发主线？

本规划不要求一次性实现所有扩展能力，也不要求 ThinkFusion 依赖任何单一外部产品。

### 1.1 总体原则

**原则一：自身基础能力必须完整。** 即使没有安装任何外部插件，也必须能独立完成项目读取与结构理解、文件搜索与代码定位、需求分析、任务分解、工程计划制定、代码修改、命令执行、测试与构建、Git 操作、执行记录与结果验证。不能把 OpenCode、Qoder、IDEA 或其他外部产品当作必要运行依赖。

**原则二：外部能力用于增强，不用于替代。** IDEA 提供更深的 Java 语义分析，OpenCode 提供成熟的外部 Coding Agent 执行，OpenViking 提供上下文组织，Cognee 提供知识图谱与关系检索——但外部系统不能接管 ThinkFusion 的核心业务状态。

**原则三：统一工程体系。** 无论使用 Native 还是 External 能力，都必须进入统一工程体系，统一管理 Goal、Project、Requirement、Task、Execution、Evidence、Decision、Event、Checkpoint。外部工具可以执行工作，但不能各自建立一套独立的 Goal、Task、Execution 和进度体系（与 ADR 0011 第 7 条同源）。

**原则四：按实际价值接入。** 插件不因技术上可行就直接加入。每个插件需要证明：解决什么具体问题；Native 能力目前有哪些不足；接入后能否产生可验证的提升；是否增加维护成本与系统复杂度；能否独立关闭、替换和降级。

---

## 二、能力体系划分

### 2.1 第一类：核心原生能力（必须）

| 能力 | 归属 | 现有落点 |
| --- | --- | --- |
| 用户目标管理 | Goal Controller | `src/shared/goal-contract.ts`、`src/main/engineering/goal-contract-runtime.ts` |
| 需求管理 | Requirement Management | 同上（Criterion 层级，`src/shared/goal-evidence.ts`） |
| 任务分解与 DAG | Task Scheduler | `src/shared/task-decomposition.ts`、`src/shared/subtask-cycle.ts` |
| Execution 生命周期 | Execution Supervisor | `src/agent/`（Runtime：`index.ts`/`policy.ts`/`verification.ts`）、`src/main/execution/` |
| 持续任务循环 | Cycle Engine | `src/shared/cycle-decision.ts`、`Orchestrator.decideAndEmit()` |
| 动态模型分配 | Dynamic Model Allocation | `src/shared/model-route.ts`、`src/main/providers/` |
| 动态 Agent 分配 | Dynamic Agent Allocation | `src/main/index.ts:6134` `pickPlanningAdapter`（经 `planningLeadPicker` 共用）、`src/shared/dmoca.ts` |
| 上下文管理 | Context Manager | `src/main/context/`、`src/shared/context-state.ts` |
| 工程文件读取与搜索 | Native Engineering Tools | `src/shared/capabilities.ts` 工具清单、`src/main/research/project-tools.ts` |
| 基础代码理解 | Native Code Intelligence | `src/shared/code-intelligence.ts`、`src/main/lsp/` |
| 文件修改和命令执行 | Native Execution | Runtime 工具表（`fs.*`、`shell.run`、`git.*`） |
| 测试、构建和验证 | Verification Controller | `src/main/engineering/review.ts`、`test.run` |
| Evidence 与 Checkpoint | Engineering Runtime | `src/main/engineering/`（journal/evidence/checkpoint） |
| 运行轨迹和恢复 | Runtime Infrastructure | `src/shared/trace.ts`、重启续跑链路 |

### 2.2 第二类：外部增强能力（适配器/插件接入）

| 扩展能力 | 候选系统 | 主要作用 | 规划状态 |
| --- | --- | --- | --- |
| 专业 Java 代码理解 | IntelliJ IDEA | PSI、类型、调用关系、重构 | 后续增强 |
| 外部 Agent 执行 | OpenCode | 增强编码与工程执行 | 可选保留（部分已有） |
| 外部上下文管理 | OpenViking | 上下文检索与组织 | 后续增强 |
| 知识图谱增强 | Cognee | 实体、关系和知识检索 | PoC 先行 |
| 外部模型网关 | Magpie | 模型接入与路由增强 | 暂缓 |
| 多 Agent 控制台 | T3 Code | 外部 Agent 管理与交互参考 | 只作参考 |

### 2.3 第三类：未来探索能力（不进入当前主线）

| 能力 | 方向 | 规划状态 |
| --- | --- | --- |
| 第二大脑 | 快速决断和经验反射 | 后续规划 |
| Fast Decision Brain | Fast Path / Deep Path 决策 | 后续规划 |
| 经验学习 | 从已验证结果中提取经验 | 后续规划 |
| 自动能力发现 | 发现可用外部工具和服务 | 远期探索 |
| 插件市场 | 插件发现、安装和管理 | 远期探索 |

---

## 三、外部增强插件规划

### 3.1 IntelliJ IDEA Java Enhancement Plugin

**定位：Java 专业工程理解增强。**

当前问题：Native Java 工程理解需要持续建设。文本级索引与正则难以可靠处理 Java 类型关系、方法调用关系、重载解析、继承与接口实现、泛型、注解、跨模块引用、精确重构。

插件职责：Java PSI/AST 解析、符号定位、类型解析、方法调用关系、类继承与接口实现关系、引用查找、诊断信息、重构能力、Java 项目结构与模块分析。

架构边界：**Native Java Provider 必须存在**，IDEA 只是专业增强而非 Java 支持的唯一来源。ThinkFusion 统一定义代码理解接口（`CodeStructureProvider`、`SymbolProvider`、`TypeResolutionProvider`、`CallGraphProvider`、`RefactoringProvider`、`DiagnosticProvider`），IDEA 通过适配器实现这些接口。

接入要求：IDEA 不管理 Goal 和 Task；不决定工程任务是否完成；返回的分析结果必须能关联项目、文件、符号和 Evidence；IDEA 不可用时 Native Java Provider 仍可工作；不应因接入 IDEA 提前引入复杂的 IDE 进程管理系统。

**规划状态：后续增强（阶段 P4），Native Java 能力优先建设（阶段 P2）。**

### 3.2 OpenCode External Agent Adapter

**定位：外部 Coding Agent 执行增强。**

接入目的：ThinkFusion 自己建立统一工程管理和执行控制体系，同时允许调用更成熟的外部 Coding Agent；OpenCode 是可选执行引擎。

职责划分——ThinkFusion 负责 Goal 管理、Requirement 管理、Task 分解、Execution 生命周期、Agent 选择、权限与授权、Checkpoint、Evidence、最终验收；OpenCode 负责接收执行任务、调用其内部 Agent 与工具、返回执行结果、提供可获取的执行状态与变更信息。

接入方式：优先评估独立进程和 Server API；后续按稳定性与协议成熟度评估 ACP、更深层 SDK 集成与其他标准 Agent 协议。MCP 可用于工具能力接入，但不应作为外部 Coding Agent 执行集成的唯一方案。

重要限制：**不能声称 ThinkFusion 可以自动控制外部 Agent 的所有内部操作。** `TaskGrant` 只表达 ThinkFusion 授予的任务级授权；外部 Agent 内部工具调用若无法拦截，必须通过其权限 API、隔离环境或受控工具包装补齐安全边界。

订阅与成本治理：尊重用户已授权的 Provider；不得自动切换到额外付费模型；必须区分订阅额度、免费额度与按量付费额度；额度不足时支持暂停、等待或切换到用户已授权的其他执行能力；不得假设外部订阅额度无限。

> 与现状的关系：AGENTS.md §10.3 里 `opencode acp` 已经承担**开发侧 OpenIDEA agent**，那是本机研发工具的接线，不等于本节的产品执行适配器；两者不要混为一谈，也不要以它宣称执行适配器已落地。

**规划状态：作为可选执行增强持续保留，不作为核心运行依赖。**

### 3.3 OpenViking Adapter

**定位：Agent 上下文管理增强。**

主要用途：项目上下文检索、文件和文档上下文组织、长期上下文管理、上下文压缩与召回、相关知识检索、上下文分层组织。

架构边界：OpenViking 不接管 Goal、Requirement、Task、Execution、Checkpoint、Evidence、Decision——这些仍属 ThinkFusion 的正式工程状态。它提供的是上下文增强，不是第二套工程状态管理系统。

接入原则：统一 Context Provider 接口；Native Context Manager 始终可用；外部上下文必须能追溯来源；召回结果需经相关性判断；不允许外部记忆直接覆盖正式工程事实；支持关闭和替换。

**规划状态：后续上下文增强（阶段 P5）。**

### 3.4 Cognee Adapter

**定位：知识图谱与关系检索增强。**

主要用途：把工程知识从普通文本检索扩展为结构化关系检索——实体提取、实体关系、知识图谱构建、关系查询、跨文档知识关联、工程知识探索。

架构边界：**Cognee 不能成为 ThinkFusion 的正式工程事实数据库。** 任务是否完成由 Task 和 Verification 决定；某个修改是否通过测试由 Evidence 决定；用户是否改变目标由 Goal 和 Decision 决定；某个知识关系是否可信需要来源和验证。

接入原则：先做 PoC，评估数据规模、索引耗时、查询延迟、内存占用、关系准确性、增量更新能力、删除与修正能力。只有证明相对 Native 检索有明确收益，才进入正式接入。

**规划状态：后续知识增强，暂不作为正式存储基础。**

### 3.5 Magpie Adapter

**定位：外部模型网关增强。**

可能承担：多模型 Provider 接入、模型能力信息、模型路由、Provider 统一调用、可用性与延迟信息、费用与额度信息。

架构边界：**Magpie 不能替代 ThinkFusion 自己的 Dynamic Model Allocation Engine。** 模型选择的最终决策仍由 ThinkFusion 完成；Magpie 可以提供接入与网关能力，但不能自行决定工程任务的执行策略。

**规划状态：暂缓。先完善 Native Provider 和动态模型分配。**

### 3.6 T3 Code 参考与可选集成

**定位：多 Agent 控制台和外部 Harness 管理参考。**

价值在于多 Agent 管理、ACP 集成、Agent Thread、Worktree、Agent 接力、Git 状态管理、Checkpoint、持久化运行状态。

采用策略：学习其 Agent 管理、工作区隔离和执行状态管理方式，**但不把 T3 Code 作为 ThinkFusion 的分配大脑**。ThinkFusion 自己必须具备 Dynamic Model Allocation、Dynamic Agent Allocation、Task Scheduler、Execution Supervisor、Collaboration Runtime。

**规划状态：持续参考，是否集成取决于实际价值。**

---

## 四、第二大脑：Fast Decision Brain

### 4.1 定位

第二大脑是后续智能增强系统。目标不是再增加一个复杂 Agent，而是让 ThinkFusion 在有足够经验和可靠规则时快速做出低成本决断：对熟悉问题快速判断、对明确规则直接执行、避免每件小事都多模型分析、把简单决策从 Deep Path 转移到 Fast Path。

核心思想：**能可靠快速决断的问题，不必每次都重新进行复杂推理**——但快速决断不能以牺牲正确性为代价。

### 4.2 双路径架构

**Fast Path** 适合已有明确规则、重复出现的低风险任务、经过验证的常规操作、具有稳定判断条件的问题。处理过程：识别问题类型 → 检索已有经验和规则 → 检查规则适用条件 → 判断置信度与风险 → 满足条件则快速决断 → 记录决策依据和结果。

**Deep Path** 适合新问题、高风险问题、复杂架构决策、多种方案冲突、经验规则不适用、证据不足。处理过程：深入分析 → 获取必要上下文 → 比较候选方案 → 必要时多模型协作 → 形成 Decision → 通过实际结果验证。

> 与 ADR 0012 的分工：本文件讲的是**未来由经验驱动的快慢路径**；当前 P0 的 Fast/Standard/Deep 路径是**风险驱动的流程开销分级**，由规则先判、模型只在必要处补判断。两者不是同一套机制，P0 不得以第二大脑为名实施。

### 4.3 经验学习机制

第二大脑不能简单根据使用次数形成规则。一条经验必须具备：适用场景、前置条件、决策依据、预期结果、实际结果、失败案例、适用范围、置信度、最后验证时间。只有经过足够证据验证，才能从普通经验升级为可快速执行的规则。失败时必须允许降低置信度、撤销规则、限制适用范围、回退到 Deep Path。

### 4.4 与现有架构的关系

第二大脑不是新的 Goal Controller，也不是新的 Decision Controller，而是 Decision Controller 的辅助决策能力。最终决策仍进入统一的 Decision 和 Event 体系。

**规划状态：纳入未来路线图，当前不实施（阶段 P6）。**

---

## 五、动态模型与 Agent 分配：V4 核心能力

**动态模型分配和动态 Agent 分配不是外部插件，而是 ThinkFusion V4 的核心架构能力。**

### 5.1 Dynamic Model Allocation

根据任务需要动态选择模型，考虑因素：任务类型、所需能力、模型能力、上下文窗口、可靠性、延迟、可用性、用户授权、订阅额度、费用、历史执行效果。简单任务用一个合适模型即可，复杂任务才考虑多模型协作。

### 5.2 Dynamic Agent Allocation

根据任务性质选择执行主体，可选对象：ThinkFusion Native Agent、OpenCode、Qoder CLI、其他兼容的外部 Coding Agent、后续接入的专业 Agent。选择依据：工程能力、任务适配度、执行协议、工作区能力、权限边界、可恢复性、运行成本。

### 5.3 多模型和多 Agent 协作

支持单模型执行、多模型分工、多 Agent 并行、Agent 接力、执行失败后重新分配、根据任务变化动态调整。**不要求所有任务都使用多模型或多 Agent**（与 AGENTS.md §2「参与者数量由任务决定，但不得静默减员」同源：少用可以，必须可见并给出理由）。

### 5.4 统一执行

所有模型和 Agent 最终由统一 Execution Supervisor 管理，执行结果必须进入统一的 Execution、Event、Evidence、Checkpoint，不能让外部 Agent 形成独立的任务进度体系。

---

## 六、插件系统总体架构

未来插件系统采用统一 Provider/Adapter 模式。

### 6.1 逻辑架构

```
                    ThinkFusion
                         |
                Engineering Runtime
                         |
          +--------------+--------------+
          |              |              |
      Goal/Task       Decision       Execution
          |              |              |
          +--------------+--------------+
                         |
                 Capability Registry
                         |
                 Capability Resolver
                         |
          +--------------+--------------+
          |              |              |
      Native         External         Optional
     Providers       Adapters         Extensions
          |              |              |
      Code Tools       OpenCode        OpenViking
      Java Native      IDEA            Cognee
      Context          Magpie          Other Tools
      Model API        Qoder CLI
```

### 6.2 核心模块

- **Capability Registry**：登记系统可用能力，记录能力名称、类型、提供方、版本、支持范围、可用状态、权限要求、成本信息、健康状态。
- **Capability Resolver**：按任务需要选择可用能力。例如 Java 类型分析优先选择具备类型解析能力的 Provider；普通文件搜索用 Native 工具；复杂代码修改可选择合适的外部 Agent；上下文检索可选 Native 或外部 Context Provider。
- **Adapter Layer**：统一不同外部系统的协议和数据格式。
- **Capability Health Manager**：检测插件是否可用、Provider 是否失效、版本是否兼容、服务是否超时、是否需要降级。

### 6.3 命名冲突（必须先澄清，否则会出现两套注册表）

仓库里已经有一个 `CapabilityRegistry`：[src/shared/capabilities.ts:304](../../desktop-agent-macos/src/shared/capabilities.ts#L304)，两个宿主各持一份实例（`localCapabilities`、`mainCapabilities`），登记 109 个内置能力插件，并显式约定「不加载第三方包、不支持运行时下载插件」（同文件 :18-19）。它是**内置工具/保存能力的登记表**，不是本节的**外部能力登记表**。

因此本节落在实施时有两条互斥路线，必须在开工前单独出 ADR 决断，不得默认扩表：

| 路线 | 做法 | 代价 |
| --- | --- | --- |
| A 复用现有注册表 | 把外部能力并入 `CAPABILITY_CATALOG`，复用 `register/execute/setDisabled` | 需要推翻「不加载第三方」的既定约束；内置清单与外部生命周期不同版本节奏 |
| B 新建 External Capability Registry（推荐） | 外部能力独立登记，复用 [src/shared/cli-agents.ts](../../desktop-agent-macos/src/shared/cli-agents.ts) 已有的形状：`id/label/command/enabled/version` + `available/reason` + `CliCapabilityRecordView{version,os,fingerprint,verifiedAt,result}` | 需要与工具注册表建立一层引用，而不是共享一张表 |

推荐 B 的理由：`cli-agents.ts` 已经把「能力结论必须实测、结论与版本绑定、升级后重验、默认 unverified 明确拒绝执行」这套 Registry + Health + 验证记录实现跑通了一遍（见 `headless: 'verified' | 'unverified' | 'unsupported'`）。外部插件的 Health Manager 应当沿用这个已验证的形状，而不是新写一套，也不该把外部插件塞进一个刻意封闭的内置清单里。

### 6.4 插件隔离原则

1. 可以单独启用和关闭；2. 可以单独升级；3. 可以被其他实现替换；4. 不直接修改核心业务状态；5. 不允许绕过统一授权体系（`TaskGrant` / `assertGrant`）；6. 外部数据必须标记来源（对齐 AGENTS.md §9.1「每一类源只做自己那一类的事」）；7. 插件失败不能导致核心任务状态损坏；8. 不可用时尽可能回退到 Native 能力——**但不得跨类别兜底**（不得用网页源顶替模型源，也不得用外部 Agent 静默顶替选中的源，只能点名报不可用）。

---

## 七、未来实施路线图

本路线图以当前 V4 的流程简化和基础工程能力建设为前提。

| 阶段 | 目标 | 边界 |
| --- | --- | --- |
| **P0 工程流程简化**（当前最高优先级） | 简化 Auto 路径；取消无意义的强制辩论；取消低风险任务的强制模型审核；保留必要的规则审核和安全控制；让流程复杂度与任务风险匹配 | **不实施任何未来插件，不引入第二大脑** |
| P1 核心工程基础能力闭合 | Goal-First 工程对象体系、Task DAG 与分层分解、Execution 独立生命周期、统一 Engineering Runtime、Cycle Engine、Evidence 与 Verification、长任务 Checkpoint 与恢复、基础 Native 工程执行能力 | 动态模型与 Agent 分配属核心能力，随统一 Runtime 建设，不依赖外部插件代替 |
| P2 Native 工程理解增强 | 文件与符号级理解、AST 与语义分析、Java 工程理解、调用关系、类型关系、跨文件跨模块分析、Native Provider 体系 | 重点是没有外部专业工具时仍能独立完成基础工程任务 |
| P3 外部执行能力增强 | OpenCode / Qoder CLI / 其他兼容 Coding Agent：统一启停、统一 Execution 生命周期、工作区隔离、状态同步、结果回传、变更与 Evidence 关联、权限与成本治理 | 不要求一次接入所有外部 Agent |
| P4 专业工程工具增强 | IDEA Java Enhancement Plugin、更专业的语言服务器与分析工具、专业诊断与重构 Provider | 在 Native 理解能力之上提升专业准确度与效率 |
| P5 上下文与知识增强 | OpenViking / Cognee：长期上下文增强、工程知识关系检索、跨项目知识关联、知识来源追踪、检索效果评估 | 不接管正式工程状态 |
| P6 第二大脑 | Fast Decision Brain、Fast/Deep Path、经验提取与验证、决策置信度、失败回退、可撤销的快速决策规则 | 必须在基础执行和验证体系稳定之后 |
| P7 模型网关和插件生态 | Magpie Adapter、插件发现与管理、能力注册与推荐、插件兼容性管理、第三方能力生态 | 远期扩展，不是当前 V4 核心闭合的前提 |

> Qoder CLI Adapter 在 P3 而非 P0：现有 CLI Agent 链路（配置、探活、`agent.exec`、终端接管）已可用，P3 要做的是把它接进统一的 Execution/Evidence 生命周期口径，不是重新做一个连接器。

---

外部技能导入、插件生命周期及双向 MCP 的统一安排见 [整体规划](V4-EXTENSIONS-AND-MCP-PLAN.md)及 [实施计划书](../delivery/plans/active/V4-EXTENSIONS-AND-MCP-TASK-BOOK.md)。

### Runtime API 与 MCP 的后续接入

[Runtime 与 MCP 长期规划](V4-RUNTIME-MCP-ROADMAP.md) 将对外 MCP Server 与对内 MCP Client 纳入流程收敛任务书的 P1-07。
先整理现有验收、完成工程主链定向验收与流程整合，再按明确的外部接入需求推进共享应用服务、Runtime API、独立 Host 和协议适配。
两条 MCP 链都复用现有权限、执行、事件和证据。Runtime 服务化提供核心能力的访问接口，MCP 承担协议适配。
本节引用流程收敛任务书的 P1-07 编号，沿用本路线图已有 P0–P7 的阶段定义。

---

## 八、插件接入验收标准

任何插件正式进入生产环境前必须满足：

| 验收项 | 要求 |
| --- | --- |
| 能力边界 | 明确解决的问题 |
| 接口规范 | 使用统一 Provider/Adapter 接口 |
| 状态隔离 | 不接管核心业务状态 |
| 权限治理 | 有明确授权边界 |
| 数据追溯 | 结果有来源和关联信息 |
| 故障处理 | 超时、失败和降级可控 |
| 可替换性 | 可以关闭或替换 |
| 性能收益 | 有可对比的实测结果 |
| 成本透明 | 能识别订阅、免费额度和付费成本 |
| 回归测试 | 不破坏 Native 基础能力 |

插件是否接入最终由实际工程价值决定，不以技术新颖程度决定。

---

## 九、当前明确不做的事项

为防止未来规划反过来拖累当前开发，明确边界：

1. 当前不同时接入所有外部插件。
2. 当前不建设复杂插件市场。
3. 当前不实施第二大脑。
4. 当前不把 OpenCode 作为 ThinkFusion 的唯一执行引擎。
5. 当前不把 IDEA 作为 Java 工程理解的唯一来源。
6. 当前不把 OpenViking 作为正式工程状态存储。
7. 当前不把 Cognee 作为正式工程事实数据库。
8. 当前不把 Magpie 作为动态模型分配的替代品。
9. 当前不把 T3 Code 作为 ThinkFusion 的核心控制系统。
10. 不因未来规划增加当前 P0/P1 的无关任务。
11. 不重复建设 Goal、Task、Execution、Evidence 和 Decision 系统。
12. 不为了插件扩展而提前将模块化单体拆成微服务。

---

## 十、最终架构决议

**第一，先建设自己的基础能力。** ThinkFusion 必须能独立理解工程、分解任务、执行修改、验证结果并持续推进用户目标。

**第二，动态模型和 Agent 分配属于核心能力。** 系统必须能按任务动态选择合适的模型和执行 Agent，而不是固定绑定某个外部工具。

**第三，外部插件用于专业增强。** IDEA、OpenCode、OpenViking、Cognee、Magpie 等都属于可选增强能力，不应成为核心运行依赖。

**第四，第二大脑属于后续智能增强。** 它负责把经过验证的经验转化为快速决策能力，但不能取代统一 Decision Controller。

**第五，所有扩展能力必须进入统一工程体系。** 无论任务由 Native 还是 External 执行，都必须接受统一的任务管理、执行管理、状态持久化、证据验证和目标完成判定。

**第六，当前优先解决流程复杂度和基础工程能力。** 不能为了未来扩展而继续增加当前流程负担。

> ThinkFusion 自己负责目标、思考、规划、组织、调度、状态、验证和持续推进；外部能力负责在特定专业领域提供更强的执行、理解、检索和模型能力。
>
> ThinkFusion 不依赖某个外部工具才能工作，但能够在需要时灵活调用最合适的外部能力。

---

## 附：与配套文档的关系

总体架构定义系统**必须是什么**，本路线图定义未来**可以增强什么、什么时候增强**。当前仍以 P0 流程简化（[任务书](../archive/delivery/plans/V4-P0-FLOW-SIMPLIFY-TASK-BOOK.md)、[裁决](../adr/0012-flow-trigger-governance.md)）和 P1 核心工程能力闭合为主，不把这些插件提前塞进当前实施任务。本文件不维护运行时状态，实际进度见 [STATUS.md](../delivery/STATUS.md)。
