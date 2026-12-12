# 简单问答结果投影修复真机验收（2026-11-30）

- 结果：9 项判定，9 通过，0 失败
- 原始数据：[live.json](../../evidence/v4-simple-answer-fix-20261130/live.json)
- 运行方式：`npm run dev:local`，默认数据目录，CDP 9333
- 回答源：Ollama 本地模型 `deepseek-r1:14b`（Qoder CLI 当前未验证非交互能力，按规则不借用）

## 症状

模型回答正确（`3 + 3 = 6`），但 UI 把它投影成“协作过程 / 核心结论 已通过 · 已形成会话结论”，
同时结论文本为空、目标物为空。根因是 `projectConversationCollaborationResult()` 在没有综合文本时仍返回非空结果，
`projectConversationGoalWorkbench()` 只按 `status === 'answered'` 就标记 `accepted`。

## 修复

- 新增 `isConversationResultDisplayable()`：只有真实综合结论文本存在时才显示结果卡。
- `App.tsx` 用它过滤 `conversationResult`；普通问答的答案仍留在对话气泡里。
- `projectConversationGoalWorkbench()` 增加 `hasConclusion`：没有结论文本时不标记 `accepted`，不写“已形成会话结论”。

## 已验证

- 会话状态 `answered`，路由 `answer`，`taskId` 为空。
- 只选一个回答源，`estimatedCalls=1`，没有综合消息。
- 回答真实落库且包含 `6`。
- 结果投影不可展示：`conclusion=null / keyOpinions=0 / disputes=0`。

## 全量回归

`npm run verify` 970/970 通过；专项 `check-collaboration-result` + `check-gdc-cycle` 20/20 通过。
