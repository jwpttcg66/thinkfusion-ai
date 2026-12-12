# 纯回答任务的验收证据修复 · 验收记录

- 日期：2026-12-12
- 分支：`task/acceptance-answer-evidence`
- 基线：`main@bf6e69d`
- 运行方式：默认数据目录 `~/Library/Application Support/thinkfusion-ai`，
  生产构建 + 真实应用窗口，模型 `opencode-go:deepseek-v4.1-flash`

## 问题

纯回答任务（例如“讲一个笑话”）已经生成了回答，却停在 `report_pending`：

> 目标证据缺少可观测工具：「最终输出包含一个完整笑话；内容简短且不冒犯」
> 需要 shell.run 或 code.run

根因是三处把“可接受证据集合”误当成了“必须执行的工程检查”：

1. 泛化标准的 `acceptedEvidenceTypes` 只有工程强证据，没有“最终回答”这一类型。
2. `evidenceNeedForCriterion` 只要看到 `TEST_RESULT` / `BUILD_RESULT` /
   `RUNTIME_RESULT`，就要求 `shell.run` 或 `code.run`，不看标准文本是否真的点名了
   测试、构建或运行。
3. `hasGenuineDelivery` 把“无工具步骤 + 空验证”一律当成没有交付，纯回答被拦住。

## 修改

1. 新增 `ANSWER_RESULT` 证据类型：只表示“本轮最终回答已生成”，不能替代测试、
   构建、运行或文件回读。
2. `ExecutionReport` 增加 `answer: { chars, sha256 }` 元数据；正文仍只存在
   `round.answer` 事件中，报告不重复存正文。
3. 泛化标准同时接受 `ANSWER_RESULT` 和原有工程强证据；工程标准仍优先用真实观测。
4. 只有标准文本明确点名测试/构建/运行时，才要求 `shell.run` / `code.run`。
5. 纯回答报告（`completed`、无工具步骤、`answer.chars > 0`）算真实交付。
6. `orchestrator` 把 `outcome.text` 写入报告的回答元数据。

## 自动化验证

- `npm run typecheck`：通过
- `npm run build`：通过
- `npm run test:goal-evidence`：10/10
- `npm run test:goal-runtime`：31/31
- `npm run test:verify`：79/79
- `npm run verify`：709/709

新增守门点：

- 纯回答标准不再要求 `shell.run` / `code.run`。
- `ANSWER_RESULT` 不能冒充测试、构建或运行证据。
- 纯回答报告（无工具步骤、回答非空）算已确认交付。

## 真机验证

状态：通过（2026-12-12 14:17，Asia/Shanghai）。

- MCP 任务：`1dcadf44-121e-4068-b8ea-38188a609c93`
- 输入：`讲一个笑话`
- 权限：`read-only`
- 工作区：`/Users/yalla/data/localLab/thinkfusion-ai`
- 终态：`completed`，`terminal=true`，任务无 `error`
- 报告：`status=completed`、`results=0`、`errors=[]`
- 回答：96 字，SHA-256
  `8d687c08df17e02e5670a968dfffdb2c0f6d1db4da8f36d694c15b50ae06fe5d`
- 验证：`verified=true`、`fullyVerified=true`，原因为“本轮没有写操作，无需验证”
- 目标：`status=ACHIEVED`，标准“笑话为中文；内容简短易懂”为 `MET`
- 证据：`ANSWER_RESULT`，引用
  `...:criterion:1dcadf44-121e-4068-b8ea-38188a609c93:plan:answer`
- 完成判定：`goalFit=MET`、`met=1`、`unmet=0`、
  `evidenceCompleteness=1`、`missingEvidence=[]`
- 检查项：编译/运行/测试/诊断均为 `not_applicable`，没有被强制要求执行
- 交付物：`list_deliverables` 返回 `[]`，纯回答没有伪造文件交付

关键证据见 [evidence.json](evidence.json)。真机运行没有再次出现
“需要 shell.run 或 code.run”，也没有停在 `report_pending`。

## 边界

- 这是纯回答链路的验收；工程任务仍按原有强证据规则判定，`ANSWER_RESULT` 不会让
  点名测试/构建/运行的标准提前通过。
- 修复只对新产生的报告生效。旧任务没有 `answer` 元数据，不会自动回溯改判。
