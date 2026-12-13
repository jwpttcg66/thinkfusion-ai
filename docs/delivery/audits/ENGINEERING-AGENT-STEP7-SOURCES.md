# 步骤 7 · 规划、源路由与模型交互

新增守卫：`npm run test:source-binding`（5 项）。既有回归：`test:routing-model`、
`test:conversation-plan`、`test:turn-source`、`test:engineering-orchestration`。

## 审计结论（源码可核对）

- **计划身份由应用生成。** `shared/conversation-plan.ts:parseConversationPlan()` 只读
  goal/scope/steps/risks/acceptance/rollback 等自然语言字段；模型给的
  `planId/version/status` 不进入结果。planId/version 在 `main/conversation-runner.ts`
  由主进程生成并持久化。守卫测试直接断言模型指定的身份被忽略。
- **人审计划不是执行表。** 计划只停在会话里；执行必须由用户确认，且
  `conversation-runner.ts:1373-1406` 对已替换的旧版本计划明确拒绝（「不能执行旧版本」），
  没有版本时要求确认版本。该分支目前是源码核对，未单独真机复验。
- **路由只改判定，不改事实。** `main/research/routing-classifier.ts:parseRoutingVerdict()`
  只接受规范化后的 kind；`read_project` 不认识就是 `null`，不默认 false；
  `applyRoutingVerdict()` 保留规则算出的 `needsProject/stages`，模型不能覆盖。
  无效输出返回 null，由调用方中断本轮，不换源、不用本机词表代判。
- **单轮来源不跨类。** `main/execution/turn-source.ts:applyTurnSource()` 对 web/cli/cloud/local
  只保留所选那一类，其余清空；守卫测试逐类断言。
- **正文 JSON 控制字段。** 在上述计划/路由模块中没有 `grant/taskId/roundId/verified/status`
  的正文解析；原生执行链已有「不解析正文协议」的守卫（`test:protocol`）。

## 未验证

- 真实窗口中的重启/继续来源绑定：本轮未启动真机；由 `test:turn-source`、
  `test:task-source-switch` 等既有回归覆盖逻辑，真机结论保持未确认。
- 历史有效目标与已确认计划的界面加载未在本轮截图核对。
