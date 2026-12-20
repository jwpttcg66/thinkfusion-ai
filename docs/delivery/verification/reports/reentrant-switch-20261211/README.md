# 长任务可重入 · 第二批：同轮阶段建议与切换（2026-12-11）

计划书：[REENTRANT-LONG-TASK.md](../../../plans/active/REENTRANT-LONG-TASK.md)

## 做了什么

### 1. 模型只能提交建议，应用决定是否切换

- 新增原生工具 `stage_propose`（规范名 `stage.propose`），参数只有
  `stage / reason / evidenceRefs`；不接收 taskId、轮次、终态、verified 等应用身份。
- 工具只在模型 / 应用桥接来源暴露；独立 CLI 源端执行不暴露（没有可靠的同轮交接点），
  仍按轮次边界处理，并保留已记录证据。
- 应用校验后写 `stage.proposal.decided`：采纳与拒绝都留痕。拒绝原因分
  `TASK_STOPPING / NO_ROUND / INVALID_STAGE / EMPTY_REASON /
  GOAL_NEEDS_CONFIRMATION / LIMIT / REPEATED`。

### 2. 切换规则

- 目标理解阶段视为目标/范围变更，必须走现有用户确认入口；同轮不自动切换，模型收到
  「先完成当前范围或把变更留给用户」。
- 同一轮最多采纳 3 次阶段调整；同一阶段 + 同一理由重复提出直接拒绝，避免反复切换。
- 到达安全点（工具派发前 / 结果落库后）才处理建议；任务暂停/取消中一律拒绝。
- 采纳后只写阶段事件与转移记录：不重跑已完成的工具、不新建任务轮次、不越过权限与预算。

### 3. 局部验证的证据

- 执行中检查的转移记录带真实 `tool:<调用 id>` 与 `cmd:<命令>#<退出码>` 引用，
  理由写清命令与退出码；适用范围仍由报告里的检查输入、文件 sha256 与轮次决定。
- 验证证据是否还有效继续由 `verifyExecution` 的过期判定与目标版本过滤负责；
  阶段切换不把旧证据重新标成通过。

### 4. 进展与停止

- 相同阶段/相同理由反复出现时拒绝，并提示先完成当前工作；轮级空转仍由
  `detectNoProgress` 与修复闸门停在可解释的等待态。固定工具调用次数不是停止条件，
  现有预算、暂停、取消不变。

### 5. 用户指令只消费一次

- 阶段建议不读取、不消费 `pendingInstruction`；运行中指令仍只在本轮收口时消费一次，
  由下一轮执行。两者交错时不会重复执行指令。

## 验证

- `check-reentrant-stages` 新增 5 条（共 15 条）：
  - 建议校验：目标变更需确认、空理由、停止中、重复、次数上限；
  - CLI 源端不暴露 `stage_propose`，模型/应用桥接才暴露；
  - 受控任务：模型提出回到分析，应用采纳、记录 `MODEL_PROPOSAL`，不增加轮次；
  - 受控任务：目标变更建议被拒绝，目标理解只保留首次进入；
  - 运行中指令与阶段切换交错：指令只消费一次，切换不越过轮次边界。
- `check-native-task-runner` 更新工具清单断言（新增 `stage_propose`）。
- 全量 `npm run verify` 644/644；`typecheck` 通过。

真机（默认数据目录；`electron-vite dev` 带 CDP；`opencode-go:deepseek-v4.1-flash`；
任务 `836b7b7e-8442-4950-b274-475a80b2597e`，`completed / passed`，**1 轮**）：

- 模型先运行 `node check.js`（`EXIT=1`），看到失败后把 `check.js` 改成 `process.exit(0)`
  再运行（`EXIT=0`）；失败那一次原样留在事件里，没有被最终通过覆盖，最终验证通过。
- `stage_propose VERIFICATION` 被采纳：转移记录为「从执行 · 第 3 次进入 · 触发：模型提出阶段调整」。
- `stage_propose GOAL_UNDERSTANDING` 被拒绝：`GOAL_NEEDS_CONFIRMATION`，主对话只出现一次
  「阶段建议未采纳」，不重复；目标理解仍只有首次进入。
- 整个改正在同一轮内完成，任务轮次仍为 1；交付 `out.js` / `check.js`。
- 主对话与流程观察都显示采纳与拒绝；流程观察新增「阶段建议」区，且没有「记录待核对」误报。
  证据：[result.json](../../evidence/reentrant-switch-20261211/result.json)。

## 边界（本批未做）

- CLI 经应用桥接（MCP）已支持同轮阶段建议；CLI 源端独立执行不暴露该工具，但写
  `stage.switch.capability`（sameRound=false）并在主对话说明「只在轮次边界切换」。
- 目标变更不会因为模型建议自动生效；用户确认入口与第一次落地一致。
- 暂停/重启后的阶段重建与派发对账仍在第三批；按需独立审核与来源扩展在第四批。
