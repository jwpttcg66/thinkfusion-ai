# 单模型收尾结论与停住选项验收

日期：2026-12-02

## 版本与环境

- 代码：`task/final-conclusion`，基于 `main@d557824`
- 启动：`npm run dev:local`，CDP `127.0.0.1:9333`，默认数据目录
- 源：`cli:qoder`，Qoder CLI `1.1.104`，`/Users/yalla/.qoder/entry/qoder`
- 证据：[stop-options.json](../../../evidence/single-model/final-conclusion-20261202/stop-options.json)

全程只使用默认数据目录和已选的 `cli:qoder`；没有切换网页、云端 API 或其他 CLI。

## 本次修复

### 1. 单模型高风险计划不再直接 blocked

- 计划级必需独立审核缺口：单模型任务转到 `awaiting_approval`，让用户看到风险后确认；
  非单模型仍保持 `blocked`。
- 执行后模型评审未执行：单模型只发 warn，任务继续按执行报告、规则审核、验证与统一决策
  收尾；事件里的 `modelReviewRequired` 与 `reviewSkippedReason` 原样保留，不写成审核通过。
- 旧单模型任务带 `requiredReviewMissing` 且当前计划 `pending`、哈希一致、未过期时，
  继续会恢复同一份计划的审批，不重跑规划、不换源。

### 2. 停住后的最终结论

`blocked` / `interrupted` / `budget_exhausted` 现在都会生成结论卡：

- 结论文本优先使用任务真实 `error`，不拿上一轮计划协议或模型正文冒充；
- 「目标物」栏始终显示；没有记录到文件时明确写「没有记录到交付文件」；
- 只有本机规则审核时写「本机规则审核：…；模型评审未执行」，不再写成「独立评审：通过」。

### 3. 停住后的玩家选项

参考本机 OpenCode `question` 与 DeepSeek Harness `ask_user_question` 的交互：

- 先给可选方案，推荐项第一并标「推荐」；
- 自由输入始终保留，原话逐字进入下一轮计划请求；
- 每个选项对应真实动作，不造占位按钮。

选项来源 `src/shared/task-stop.ts`：

| 状态 | 选项 | 动作 |
| --- | --- | --- |
| `blocked` 且计划是当前计划 | 确认并执行这份计划（推荐） | `task:resume-and-approve` |
| `paused` / `interrupted` / 无可确认计划的 `blocked` | 继续任务（推荐） | `task:resume` |
| `budget_exhausted` | 先追加预算（推荐） | 打开「统计」页任务卡，追加后再继续 |

另有「取消任务」与自由输入「按我的方案重新规划」。

## 自动化回归

- `npm run typecheck`：通过
- `node --test scripts/check-single-model.mjs`：22/22
- `node --test scripts/check-task-conversation.mjs scripts/check-single-model.mjs`：97/97
- `node --test scripts/check-delivery-artifacts.mjs scripts/check-collaboration-result.mjs scripts/check-task-handoff-ui.mjs scripts/check-runner.mjs scripts/check-task-resume.mjs`：134/134
- `npm run verify`：1078/1078

新增/校准的断言：

- 单模型高风险计划停在人工确认，执行后审核缺口不再把任务打回 `blocked`；
- `resumeWithInstruction` 从 `blocked` 开新一轮，用户原话进入计划请求；
- 停住选项只在真实停住状态出现，历史计划不能冒充当前现成计划；
- `blocked` 结论卡带真实原因、目标物空栏与「模型评审未执行」。

## 真机验证

### 原 Java 任务

原任务 `2c913604-4ef9-46dc-8490-2ebbd9ff4f2d` 在当前默认
`~/Library/Application Support/thinkfusion-ai/agent-store.json` 中找不到：
`tasks` / `rounds` / `plans` / `reports` 都是 0，只剩一条带 handoff 信息的 runEvent。
该任务记录已被此前实例的存储覆盖，本轮无法重跑，也没有伪造它的验收结果。

### 新建停住任务

- 任务：`b0d54dca-28d5-4ab0-9f34-41cbe726916b`
- 会话：`fe9c99dd-c48d-4c34-b402-81adc65350d3`
- 输入：`新建一个 hello.txt，内容写 hello，然后列目录确认`
- 权限：`read-only`（本轮只验证规划与停住，不批准执行）
- 能力探针：Qoder `1.1.104` 重新验证通过，源仍是 `cli:qoder`

实际流程：

1. 提交后由 `cli:qoder` 生成任务，状态 `planning`；
2. 调用 `pauseTask`，状态落到 `paused`；
3. DOM 出现 `.stop-option`：
   `1. 继续任务 / 推荐 / 从暂停处继续，沿用原来的源和已经产生的结果。`
   同时保留自由输入、取消任务与「选项只做它写明的那件事」说明；
4. 点击该选项后，任务状态回到 `planning`，证明选项不是只改界面的假按钮；
5. 验证结束后取消任务，权限恢复为 `danger-full-access`。

### 未覆盖

- `blocked` + 现成计划的「确认并执行」由 `test:single-model` 覆盖，原 Java 任务因存储覆盖
  无法重跑，本轮没有用新任务伪造该场景。
- `budget_exhausted` 的「先追加预算」只验证了选项生成与导航逻辑；未在本轮真实耗尽预算。

## 清理

- 新建的探针任务已 `cancelled`，会话与任务记录保留作证据；没有删除用户工作区文件。
- 没有 push，没有删除 worktree 或分支。
