# 主对话以交互为主（2026-12-15）

## 问题

真机反馈：「对话主 UI 全是流程」——阶段、循环决策、轮次、工具步骤、评审、验证和计划树都铺在主对话里，用户真正要读的问答、结论和需要处理的事被淹没。

## 改动

- 新增共享投影 `interactionEntries(entries)`（纯函数，只筛展示，不删不合并原始条目）：
  - 保留：用户消息、模型回答（`tool_loop` 或无用途）、结论；
  - 保留需要人处理的事：澄清、通道故障、预算、分析卡片、警示类里程碑与系统旁注；
  - 保留卡住的步骤：等待审批、执行失败；
  - 收起：阶段/决策/轮次/参与/上下文/计划/辩论/验证/评审/桥接/子 Agent/已完成的工具步骤。
  - 同一句话反复出现（例如每轮「压缩已跳过」）只留最后一次。
- `TaskConversation` 顶部新增「交互 / 全部过程」切换，**默认交互**；全部过程视图与原来完全一致。
- 把目标契约卡从主对话移到「轨迹」页；主对话只保留需要确认的目标修订。
- 原始事件、参数、结果、日志和证据仍可在「全部过程」「轨迹」「输出」查看，没有隐藏或删除。

## 验证

- `check-task-conversation` 新增 1 条：交互视图的条目序列、重复旁注去重、原始条目数量不变。
- 全量 `npm run verify` 通过；`typecheck` 通过。

## 真机

默认数据目录，真实窗口打开历史任务（证据脚本 `interaction-ui-real.mjs`）：

- 默认选中「交互」：阶段流水数为 0（没有 `stage` / `decision` 旁注），工具步骤 3 条（只有等待/失败类）；
- 切到「全部过程」：出现 `round / action / stage / goal_understanding / breakdown / decision / goal_fit` 等过程记录，工具步骤 23 条；
- 目标契约卡：主对话不存在，轨迹页存在。

证据：[result.json](../../evidence/interaction-ui-20261215/result.json)、
[interaction-view.png](../../evidence/interaction-ui-20261215/interaction-view.png)。
