# 终态任务里的输入不再被拒绝（2026-12-15）

## 问题

在一条已结束（完成 / 失败 / 已取消）的任务页面里直接输入，会得到：

> 这个任务已经结束（完成 / 失败 / 已取消）。本次输入没有提交，也没有新建任务；要继续同一件事请点「新对话」重新授权。

之前只修过「有来源会话」的终态追问；直接打开任务页（没有活动会话）时，`linkedTask` 为空，输入仍被塞回旧任务，于是被状态机拒绝。

## 修改

- 终态判断改用任务本身（`currentTask` + `routeTaskComposer`），不再依赖是否找到来源会话；
- 有来源会话：照旧在会话里追问；
- 没有来源会话：在同一工作区开始新一轮（新会话），继承原任务的 `workspaceRoot` 与空间类型，旧任务记录保留可查；
- 非终态任务行为不变（运行中/等待中的输入仍走原来的排队、等待确认或继续入口）。

## 验证

- `check-task-continue` 新增源码级回归（27/27）：不得再出现 `if (currentTaskId && !terminalFollowup)`，必须按 `terminalTask` 判断，并继承工作区。
- 全量 `npm run verify` 通过；`typecheck` 通过。

## 真机

默认数据目录，真实窗口：

- 打开一条已完成任务（`40ffbaac-…`，工作区 `/Users/yalla/Downloads`）；
- 输入「1 加 1 等于几？只回答一个数字。」并回车；
- 会话数从 4 变成 5，新建会话 `15d592b9-…` 标题就是输入内容，`workspaceRoot` 仍是
  `/Users/yalla/Downloads`，状态 `answered`，分流 `answer`；
- **没有出现**「这个任务已经结束」的拒绝提示。

证据：[result.json](../../evidence/terminal-followup-20261215/result.json)。
