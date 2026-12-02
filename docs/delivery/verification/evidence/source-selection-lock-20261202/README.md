# 来源选择锁定真机验收（2026-12-02）

- 现场：执行档为「本地主导」，用户勾选 Qoder CLI，结果回答源变成 Ollama。
- 期望：显式勾选的来源必须生效；本地档不能调用 CLI 时自动切到云端档，
  并把该 CLI 钉为主导；不允许换成本地模型或其他源。
- 入口：`npm run dev:local`，默认数据目录，CDP `9333`。
- 复跑：

```bash
cd desktop-agent-macos
node scripts/verify-source-selection-live.mjs
```
