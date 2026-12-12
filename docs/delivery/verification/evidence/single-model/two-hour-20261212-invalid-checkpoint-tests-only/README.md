# 两小时无人值守运行作废记录（只有 checkpoint 内测试）

该目录保留的是 2026-12-13 启动的两小时尝试，**不作为验收通过证据**。

- 任务：`0456bf11-b43d-4466-aff3-22bab6c81b27`
- 来源：`opencode-go:deepseek-v4.1-flash`
- 实际观测：4 轮、20 次模型调用、34 个完成步骤、8 个模块、2 个检查点

模型每轮只运行 `node --test test/fxxx.test.js` 做定向测试，然后执行
`record-checkpoint.mjs`。检查点文件确实记录了完整测试失败数
`320 → 316 → 312`，但产品轮次判定看到的独立全量测试失败序列为空，存在再次
把真实进展误判成无进展的风险。

任务通过产品 `cancelTask` 进入 `cancelled`；没有人工续轮、审批或 finalize，
也没有生成 `verdict.json`。正式 prompt 现要求每组先独立运行完整 `npm test`，
再运行 checkpoint，并明确 checkpoint 内部测试不能替代这一步；修复后必须从零
重跑完整两小时。
