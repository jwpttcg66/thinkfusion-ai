# 主对话卡顿与审核误判（2026-12-11）

## 问题一：主对话刚开始流式输出就卡

### 原因

1. `mergeTaskEvent` 每收到一个事件都复制整份事件数组并全量排序；一个回答几百个
   `round.delta`，事件越多越慢。
2. 渲染层每个 delta 都触发 `setEvents` + `setDerived`，`buildTaskConversation`、
   活动流投影、轨迹面板随每个 token 重算。
3. 任务打开时把 `getTaskEvents` 与打开期间收到的 delta 逐条合并，同样全量排序。

### 修复

- `mergeTaskEvent`：同一 stream 的 `round.delta` 只留最新快照（与主进程存储同口径）；
  顺序正确的事件直接追加，只有真正乱序才排序；重复 `eventId` 仍不追加。
- 渲染层：delta 先进缓冲，同一 stream 覆盖，最多约 80ms 应用一次；步骤、审批、
  终态等非流式事件立即应用，并先冲刷缓冲以保持顺序。
- 事件数组不再随 token 数增长，整份对话与活动流的重算频率从「每个 token」降到
  约 12 次/秒。

## 问题二：审核/目标判定老说「还差证据」

### 原因

真机任务 `004e6ee7-…`（打开百度）执行报告 `verified/fullyVerified=true`、规则审核
`needsFix=false`，但目标标准仍判 `UNVERIFIED`，决策 REANALYZE，反复开后失败。

- 目标标准「浏览器成功启动；访问地址为 www.baidu.com；页面显示百度首页」被
  `acceptedTypesFor` 按「启动」收窄成只接受 `RUNTIME_RESULT`；
- 报告里没有 run 检查，只有真实 `screen.capture` / `window.list` / `app.list` 与
  `fs.readImage`，这些没有转成 `TOOL_RESULT` 证据；
- 结果：做了真实观察也永远满足不了标准。

### 修复

- 界面/桌面/浏览器类标准（截图、屏幕、页面、浏览器、窗口、打开、访问、显示等）
  接受 `TOOL_RESULT / RUNTIME_RESULT / INTEGRATION_RESULT / FILE_READBACK`，不再只收
  `RUNTIME_RESULT`。
- 报告里完成的观察类工具（`screen.capture`、`computer.screenshot`、`window.list`、
  `app.list`、`fs.readImage`）转成 `TOOL_RESULT PASSED`。
- 同一轮已有 FAILED 检查时，FAILED 仍然优先（不会被观察证据盖成通过）。

## 验证

- `check-task-events`：500 个同 stream delta 只留 1 条；不同 stream 各自保留；
  顺序追加与乱序排序；重复 eventId 不重复。
- `check-goal-runtime` 新增 2 条（共 19 条）：桌面/浏览器标准接受观察证据并判 MET；
  同一轮失败检查仍判 UNMET。并把 `check-goal-runtime` 纳入 `npm run verify`。
- 全量 `npm run verify` 670/670；`typecheck` 通过。

## 边界

- 流式文本仍是约 80ms 刷新一次，不是逐字；这是为了不让每个 token 重算整页。
- 观察证据只证明「工具真实看到了什么」，不证明用户主观满意；验收仍按目标版本与
  证据类型判定。
