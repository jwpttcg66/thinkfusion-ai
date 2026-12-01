# 真机验收公共入口（2026-12-01）

## 目标（V4 后续第 1 项）

减少验收对开发的干扰：复用同一个 `dev:local` 实例，不另起 Electron、不切数据目录；
统一版本检查、CDP 附着、超时与探针清理；业务断言只读事件与文件，视觉问题才截图。

## 实现

- `desktop-agent-macos/scripts/lib/live-harness.mjs`
  - `openApp()`：附着已运行的 ThinkFusion（兼容 `file:` 与 dev 的 `localhost:5173`），
    用 `1+1` 做无副作用连通性检查；`checkSourceVersion()` 比对 git HEAD 提交时间与
    `out/main/index.js` 构建时间，产物早于提交就拒绝验收（除非显式设 `PROBE_ALLOW_STALE_BUILD=1`）。
  - `call()`：统一 `window.agentAPI` 调用与有界 `evaluate` 超时，避免一次调用挂死整批证据。
  - `createProbe()`：登记本探针创建的 task / conversation / 夹具，`finalize()` 逐一
    `cancelTask`+`deleteTask` / `deleteConversation` / 删目录，并复查是否真的清掉；清理失败写进证据不吞错。
  - `captureScreenshot()`：只在需要视觉判断时截图，写入证据目录。
- `desktop-agent-macos/scripts/check-live-harness.mjs`：5 项纯函数与清理回归。
- 首个实操探针 `verify-conversation-result-live.mjs`：补做会话末尾「结果」展示的真机验证。

## 首个探针真机结果（9/9）

`verify-conversation-result-live.mjs` 附着单个 `dev:local` 实例：版本检查通过、Qoder CLI 可用、
会话收口、侧栏点开后 DOM 上有「结果」卡且含真实回答原文（`6`），目标物写「没有记录到交付文件」。
证据见 `conversation-result-display-20261201/live.json`。
探针最初失败是因为 CDP 直接调 API 绕过了 UI 提交处理、界面没切到新会话；补上「按 title 点开侧栏会话」后通过——
这是探针接线缺口，不是产品缺口，已如实记录。

真机同时暴露一处语义残留：标题已是「结果」，但 chip/完成状态仍写「已通过 · 已形成会话结论」。
按用户裁决「是结果展示，不是结论」，会话场景不应套工程 cycle 的结论语义，另立任务修正，不混在本项。

## 约定

- 入口：按用户最新指示，OpenIDEA 真机验证暂缓；当前用等价的 `npm run dev:local`
  （`.openidea/run.toml` 也已改为同一命令）；CDP 9333，默认数据目录。
- 探针只附着，不启动应用；版本不一致时先重启实例再验收。
- 每个探针的所有产物都登记到 harness，收尾统一清理；证据 `live.json` 保存版本、
  断言、DOM/事件读数、截图路径与清理结果。
- 不把截图/单测当成业务证据；业务结论来自事件与文件读数。
