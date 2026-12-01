# V4 P1 模型调用与 Token 记账验收流程

- 日期：2026-11-30
- 基线：`main@227e30b`，任务分支 `v4/p1-output-governance`
- 数据目录：默认 `~/Library/Application Support/thinkfusion-ai`
- 长跑：按用户指示不运行 ≥2 小时无人值守任务

## 新测试流程

1. **确定性回归优先**
   - 纯归并、TaskManager、规划/评审/辩论、Provider、UI、事件投影全部使用假通道与临时目录。
   - 覆盖失败/超时/取消、排队超时、忽略取消、迟到回调、老任务、未知 Token、重启重放。
   - 入口：`npm run test:model-call-accounting`、`test:task-budget-ui`、`test:peer-settle`、`test:exec-review`、`test:debate` 等，最终统一跑 `npm run verify`。

2. **短时真机只做临时探针**
   - 启动 `npm run dev:local`（CDP 9333），使用默认数据目录。
   - Qoder 探针验证 planning → 五段/辩论 → execution review 的逻辑调用配对与未知 Token。
   - 云端探针验证 planning 的真实 input/output Token 汇总。
   - 脚本：`desktop-agent-macos/scripts/verify-v4-p1-model-accounting-cdp.mjs`。

3. **样本不落盘**
   - 不保存原始事件 JSON、截图、任务正文或会话正文。
   - 只保存 `../../evidence/v4-p1-model-accounting-20261130/qoder/summary.json` 与 `../../evidence/v4-p1-model-accounting-20261130/cloud/summary.json` 的判定汇总。
   - 每个探针结束后自动删除任务、会话和临时工作区；验收前也清理本任务遗留探针。

## 结果

| 探针 | 任务 | 调用 | Token | 统计页 | 结论 |
| --- | --- | --- | --- | --- | --- |
| Qoder CLI | `5ece2ad5-12b4-41c9-b2f9-e7a3a8878d5d` | 7 对 started/finished，无未结算 | `null`（CLI 未知） | `模型调用 7` / `Token 未记账` | 通过 |
| 云端 GLM | `fc27c595-bc5b-46f7-98ec-0ee89e37e19a` | 1 对 started/finished | `11380`（8512 + 2868） | `模型调用 1` / `Token 11380` | 通过 |

Qoder 覆盖 `planning`、`plan_review_lead`、`debate_analysis`、`debate_challenge`、`debate_response`、`execution_review`。
两个探针的任务与会话均已自动删除，只保留判定汇总：

- `../../evidence/v4-p1-model-accounting-20261130/qoder/summary.json`
- `../../evidence/v4-p1-model-accounting-20261130/cloud/summary.json`
