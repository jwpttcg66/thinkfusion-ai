# 审核结果进入任务决策 + 目标证据关联（2026-12-11）

## 复现的问题

1. 策略要求独立审核，但没有可用来源或模型调用报错时，系统回退规则审核，却没有标记
   「必需审核缺失」，协调器因此可能放行。
2. 模型返回空内容，被当成「已审核、无待修项」。
3. 模型列出「缺少必需的边界验证」、末尾又写「通过」，解析器以末尾结论为准，丢掉发现。
4. 原生执行后的审核把前 30 条已发生调用拼成「计划步骤」；目标、计划、实际变更、
   验证证据没有分开。
5. 目标理解把「不调用任何工具 / 只输出 JSON / 用中文短句」写进验收标准；
   桌面/浏览器目标又只接受 `RUNTIME_RESULT`，真实的截图、窗口、页面观察不成为证据，
   任务反复 REANALYZE 直到失败。

## 修改

### 审核结果与门禁

- `ReviewVerdict` 新增 `reviewStatus`（completed / not_required / source_unavailable /
  call_failed / no_valid_conclusion）、`reviewRequired`、`requiredMissing`、`contradiction`。
- 没有来源、调用失败、空内容、结论不可执行：不再算「已审核」；必需审核缺失时
  `requiredMissing=true`。协调器据此停在 `blocked`，报告、验证和规则审核原样保留，
  不自动完成。
- 用户明确选择单模型、关闭模型审核是策略决定，不伪装成「来源缺失」；仍如实写
  `reviewSkippedReason`，不把跳过写成审核通过。
- 发现与总评矛盾时保留发现并按需修复；不再让末尾「通过」吞掉前面的问题。

### 审核输入

- 审核材料分成【当前目标】【已确认计划】【真实执行结果】【实际变更】【验证判定】；
  原生工具循环没有独立计划时明确写「本轮没有独立计划」，已发生的调用不再冒充计划。
- 发现逐条保存 `targetStage`（验证 / 分析 / 计划 / 执行）与 `reverify`（复验方式）；
  规则审核通过但目标缺证据时，下一轮只补缺项，不重发原任务。

### 目标契约与证据关联

- `parseGoalUnderstanding` 过滤「只输出 JSON」这类内部提示；验收被滤空时用目标兜底。
- 建契约时再次过滤：内部提示只有在原始请求里找得到依据才保留。
- 旧任务已存错的契约：停用内部提示条目，状态转 `CHANGE_PROPOSED`，停在待确认，
  不再围着错误标准补证。
- 界面/桌面/浏览器目标接受 `TOOL_RESULT / RUNTIME_RESULT / INTEGRATION_RESULT /
  FILE_READBACK`；完成的 `screen.capture`、`window.list`、`app.list`、`fs.readImage`
  转成 `TOOL_RESULT PASSED`；同一轮 FAILED 仍优先。
- 规则审核通过、目标仍有未验证项时，主对话显示「规则审核通过 · 目标待验证：…」，
  下一轮只补具体缺项。

### AX helper（桌面窗口/控件）

- 原来只有 `package:mac` 和测试脚本编译 AX helper，`npm run dev` 不生成，开发窗口里
  窗口/控件操作直接报缺 helper。
- 新增 `scripts/ensure-ax-bridge.sh`：缺失或源码更新时编译，已最新则跳过；非 macOS 跳过，
  没有 swiftc 时明确提示但不阻断截图/普通问答。
- `npm run dev` / `dev:local` 启动前自动执行 `ensure:ax:mac`；打包配置原本已把
  `resources/ax-bridge` 放进 extraResources，保持不变。
- 缺 helper 的提示改为指向 `ensure:ax:mac`，不再只让人手动跑一次。

### 同一轮证据满足即收尾

- 原生工具循环每个结果后按当前目标契约评估一次：目标标准 MET 后，后续工具调用
  返回 `GOAL_EVIDENCE_SATISFIED`，要求模型基于现有证据收尾。
- 不按固定次数或时间停；只按真实证据是否已满足目标。
- 观察证据按标准生效：窗口/应用列表不能替截图或测试作证；截图类只认截图/读图，
  窗口类只认窗口/应用/截图，页面类认窗口/截图/读图。

### 主对话流式

- 同一 stream 的 `round.delta` 只留最新快照；顺序事件直接追加，乱序才排序；
  delta 最多约 80ms 批量应用一次，非流式事件立即应用并先冲刷缓冲。

## 验证

- 新增 `check-review-gate`（10 条）：必需审核缺失、调用失败、空内容、矛盾发现、
  单模型策略、材料分区、发现阶段/复验、只补缺项、协调器停在 blocked。
- `check-goal-runtime` 21 条：内部提示过滤、观察证据、同轮失败优先。
- `check-task-events` 5 条：delta 合并与顺序。
- `check-package-config` 增加开发启动/打包 helper 断言。
- `check-native-task-runner` 6 条：目标满足后后续工具不再执行。
- 全量 `npm run verify` 686/686；`typecheck` 通过。

## 真机

默认数据目录；`opencode-go:deepseek-v4.1-flash` 单模型；任务
`df674ed5-42dd-4406-99d6-b4b65186b3ef`（打开百度并截图确认）：

- `app.list`、`app.open`、`computer.windows`、`computer.screenshot` 全部真实完成——
  AX helper 由开发启动自动构建，窗口/控件操作可用。
- 目标一次判 `MET`，证据引用为 `observation:app.list+computer.screenshot`；
  验收 `passed`，**1 轮**完成，决策只有 `COMPLETE`，没有再次 REANALYZE。
- 目标理解验收只有「浏览器已打开 www.baidu.com / 截图清晰显示百度首页」，
  没有「只输出 JSON / 不调用工具」等内部提示。
- 审核为本机规则、`reviewStatus=not_required`、`requiredMissing=false`；
  单模型策略没有被误报成必需审核缺失。
- 流式期间长任务 1 个、最大 58ms，没有超过 200ms 的卡顿。
- 同轮证据满足后 `code.run` 继续分析被拒绝，模型直接收尾（任务用时明显缩短）。
  证据：[result.json](../../evidence/chat-review-architecture-20261211/result.json)。
