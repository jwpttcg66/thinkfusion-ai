# F1/F2 同场真机探针（2026-11-30，未完成）

- 脚本：`scripts/verify-main-chain-live.mjs`
- 目标：同一场景复验 F1 只读权限继承、F2 前序事实与会话回链
- 结果：**本轮未完成**。Electron 日志出现 `DevTools listening on ws://127.0.0.1:9333/...`，
  但实际 `lsof` 看不到 9333 监听，`curl http://127.0.0.1:9333/json/version` 为 `ECONNREFUSED`；
  重试三次仍无法连接。按规则不把脚本失败记成产品通过，也不记成产品失败。

## 已具备的证据

- `npm run verify`：971/971 通过。
- 专项：`check-runner.mjs` + `check-task-fault.mjs` 104/104 通过，含只读权限继承、前序事实、
  会话回链与唯一 Cycle Decision 的断言。
- 旧真机样本（本任务之前）：Qoder/本地模型的写诗→追问、项目分析等已在
  `v4-p0-routing-20261130/live.json` 中通过；本探针是新增的同场组合验证，不能替代。

## 待补

窗口/端口稳定后重跑：

```bash
npm run dev:local
node scripts/verify-main-chain-live.mjs
```

判定：`read-only` 继承、`conversationId` 回链、`sourceFacts` 含前序回答与 `src/index.ts`。
補齐后再把 F1/F2 从“真机待复验”升级。
