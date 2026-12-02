# 计划模式真机验收（2026-12-02）

- 入口：`npm run dev:local`，默认数据目录 `~/Library/Application Support/thinkfusion-ai`，CDP `9333`。
- 回答源：本地 Ollama `deepseek-r1:14b`；云端候选因余额/月限额不可用，未用于结论。
- 场景：在临时示例项目里提交「只给计划，不要改代码」，再重出一版。
- 结果：`27 passed, 0 failed`。

核对点：

- 输入框四档为「自动 / 只分析 / 计划 / 实施」；
- 计划卡显示步骤、风险、验收与「计划已完成，尚未实施」；
- 计划不建任务、不写项目，任务列表零新增；
- 重出计划 `version + 1`，旧版标 `superseded`；
- 原始 JSON 不落成聊天气泡。

文件：

- `live.json`：逐项断言与探针清理记录；
- `ui.json`：四档按钮、计划卡 v1/v2 与任务数；
- `plan-card.png`：计划卡截图。

复跑：

```bash
cd desktop-agent-macos
node scripts/verify-conversation-plan-live.mjs
```
