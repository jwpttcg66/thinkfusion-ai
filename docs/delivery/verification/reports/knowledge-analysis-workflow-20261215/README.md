# 知识卡片与长任务分析一体化（2026-12-15）

计划书：[KNOWLEDGE-ANALYSIS-WORKFLOW.md](../../../plans/active/KNOWLEDGE-ANALYSIS-WORKFLOW.md)

## 已实施

### 1. 统一意图分流（不再由 workspaceMode 决定业务分流）

- `routeTask` 删除了「知识空间直接走旧五类意图」的分支；两个空间用同一套规则：
  明确的分析/研究/比较/提取保留原意图，明确改文件按实施处理（需要项目时先询问），
  普通问题按只读问答。
- 首问不再用 `workspaceMode === 'engineering'` 决定是否进入模型分流；
  只要用户没有显式选择，就由本轮模型判定。
- 追问与首问同一套分流：旧知识会话追问也会经过模型判定，终态任务的追问按新的一轮处理。
- 转交只按分流结论，不再因为「来自知识空间」提前转交。
- 需要读工程但会话未绑定项目时，先请用户选择项目，不去扫一个不存在的目录。

### 2. 空间字段退出业务判断

- `isEngineeringTurn` 按分流结果与真实工程证据判断，供执行链选择与影子计划使用；
- 工程材料读取不再要求历史 `workspaceMode`，有真实证据就可以用；
- 历史字段仍用于旧会话展示、数据归属和兼容读取。

### 3. 知识卡片

新增 `src/shared/analysis-card.ts`：

- **稳定身份**：`cardId` 由「会话 + 问题 + 来源集合」派生，重放不多卡；
- **归属**：来源会话，工程任务时加 `taskId/runId/roundId/阶段实例/项目作用域`；
- **内容与来源**：问题、带证据引用的发现、结论、未确认事项、来源；
- **适用条件**：保留目标/计划版本；`cardReuseDecision` 在版本变化或来源失效时拒绝复用，
  并指出受影响的发现条数；
- **引用**：`cardReferenceMaterial` 只生成材料文本，不写命令。

`WorkItemAnalysis` 增加只读的 `cards`；`collectAnalysisProduct` 在收口时带上卡片。
卡片由 `finalizeAnalysis` 从真实 Synthesis（一致/独有观点→发现，分歧/缺口→未确认）
和真实来源生成，不修改任务状态、目标、权限或验收。

### 4. 卡片的持久化、界面与来源定位

- 会话新增独立的 `analysisCards`：`analysis` 仍是本轮声明，后续分流改写它时
  不会抹掉历史卡片。
- 界面新增 `AnalysisCards`：结论、带证据的发现、未确认项、来源；
  「展开」看完整证据，「引用到输入」只把材料填进输入框，提交仍走正常入口。
- 来源引用可定位：点击发现下的 `message:…` 会滚到对应消息并高亮 1.6 秒；
  消息不在当前视图时如实提示，不假装跳转。
- 工程任务：报告落库后生成卡片并写 `analysis.card.created`，持久化到任务的
  `analysisCards`；主对话旁注、轨迹标记与输出页卡片读同一张。

### 5. 工程任务内的卡片事件

- `analysis.card.created` 进入事件契约；
- 主对话显示「分析卡片 · 结论」并附发现/未确认/来源；
- 轨迹把它作为时间线标记（带未确认数和来源）；
- 输出页列出全部卡片，可引用到输入。

## 主链路真机（计划书第 7 节）

默认数据目录；任务 `eb110072-84d8-4763-a85d-58d9ecf3cb92`（工作区
`/tmp/knowledge-main-chain-ws`）原话要求：先写一个错误的 `add` 并跑失败测试，
**必须先调用 `stage_propose` 回到 ANALYSIS**，再按分析改对并跑通测试。

- 阶段真实顺序：目标理解 → 计划 → 执行 → **问题分析（触发：模型提出阶段调整）**
  → 验证 → 执行（第 2 次）→ 验证 → 审核；
- `stage.proposal.decided`：ANALYSIS 被采纳；
- `analysis.card.created` 1 张，持久化到任务 1 张，归属
  `taskId=eb110072-…`、`roundId=99a75b8b-…`、`projectId=/private/tmp/knowledge-main-chain-ws`；
- 同一任务内完成（**1 轮、1 份报告**），没有因卡片新建任务；
- 任务 `completed / passed`，`src/math.js` 最终为 `return a + b;`。

证据：[result.json](../../evidence/knowledge-analysis-workflow-main-20261215/result.json)。

## 未完成 / 后续

- **旧 knowledge 会话**：默认数据目录当前没有 `workspaceMode=knowledge` 的历史会话，
  这一项未覆盖。同一分流已用新建 knowledge 会话验证（普通问答不建任务；研究问题
  生成卡片；同一会话里明确改文件判定 `engineering_execution` 并等待选择项目）。
- 旧会话的批量卡片迁移不做：旧卡片按原样读取。
- 计划书第 7 节的「安全与生命周期」「来源覆盖」两项沿用既有回归与更早的
  阶段切换真机证据，本轮没有重复跑。

## 验证

- `check-work-item`、`check-workspace` 更新为新分流规则（同一句话在两个空间同一结论）；
- 新增 `check-analysis-card`（6 条）：身份稳定、复用/取代、归属、复用条件、引用材料、
  分析产物回填；
- 全量 `npm run verify` 通过；`typecheck` 通过。

## 真机

默认数据目录，真实窗口（`knowledge-workflow-real.mjs`）：

1. **普通问答**「你好，你是谁？」：`answered`，`routing=answer`，**没有建工程任务**
   （`taskId` 为空）。
2. **研究问题**「研究一下 Redis 连接池耗尽常见原因，并给出排查要点。」：
   模型判定为通用技术问答、无需读工程（`readsProject=false`），回答完成；
   生成知识卡片 `card:6b273d05`：
   - 归属 `conversationId=b6e74748-…`；
   - 2 条发现（引用真实回答消息）、结论就是本轮回答的结论；
   - 来源 `channel:opencode-go:deepseek-v4.1-flash`。
3. **同一会话里明确要求改文件**「帮我修改 README.md 里的标题」：
   模型判定 `engineering_execution`（`needsProject=true`），会话停在
   `awaiting_user` 等选择项目，**没有悄悄执行**，也没有新建任务。
4. **卡片界面**：打开该会话后卡片出现，按钮为「展开 / 引用到输入」；
   展开后能看到「发现 ·」「来源 ·」；点「引用到输入」后输入框内容以
   「【引用分析卡片 card:261d5e5d】」开头。
5. **来源定位**：点发现下的 `message:4783d490-…`，对应消息节点被滚到并加上
   `is-located` 高亮，没有出现「不在当前视图」的提示。

证据：[result.json](../../evidence/knowledge-analysis-workflow-20261215/result.json)。
