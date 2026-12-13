# 步骤 12 · 短程集成验收与收尾

分支 `task/engineering-agent-overall`，基线 `main@9b61397`。
最终 `npm run verify`：退出码 0；主批次与记忆专项 213/213 均 0 失败；
`typecheck`、`build:agent`、`build:test`、协议与安全基线、正则台账守卫全部通过。

## 每批变更、证据与回退点

| 批次 | 变更 | 证据 | 回退点 |
|---|---|---|---|
| 1 | 验收链基线与五个误判样本、可复跑探针 | `ENGINEERING-AGENT-STEP1-BASELINE.md`；探针输出 | 删除探针与记录 |
| 2 | 全库正则台账（3897 项，AST + Shell/Python）、消费者/决策影响/处置、防回归守卫 | `ENGINEERING-AGENT-REGEXP-SCOPE.md`；`test:regexp-ledger` | 恢复旧 TSV |
| 3 | `ExecutionFact v1` 契约、旧报告兼容、去重合并 | `test:execution-fact` 9 项 | 停止读取 `executionFacts` |
| 4 | `test.run` 真实事实（程序/参数/信号/范围/摘要/起止）并写入报告 | `test:test-run-facts` 4 项（真实 npm test） | 忽略新增字段 |
| 5 | 逐项验收引擎：稳定 ID、证据归属/版本校验、冲突拒绝、建议需确认 | `test:goal-acceptance` 9 项 | 不传 `modelAcceptance` |
| 6 | 统一问题身份与下一动作分流；审核返回结构化记录 | `test:task-projection` 12 项；审核/验收/轮次/修复回归 | 不读 `issueRecords` |
| 7 | 来源绑定守卫（计划身份、路由无效不换源、单轮来源不跨类） | `test:source-binding` 5 项 | 删除守卫 |
| 8 | 摘要解析字段白名单，控制状态不能搭车 | `test:context-summary` 13 项 | 恢复原样解析 |
| 9 | 进展按问题身份聚合、重试上限与预算 | `test:task-projection` 12 项 | 不接入调用方 |
| 10 | 迟到报告只结算一次回归 | `test:native-action-recovery` 6 项 | 删除用例 |
| 11 | 上下文恢复与证据漂移覆盖核对 | `test:context-recovery` 14 等 | 文档回退 |
| 12 | 最终验收记录与 `verify` 加入台账守卫 | 本页；完整 `verify` | 从 `verify` 移除守卫 |

## 已知边界（未验证，不宣称完成）

- **真机窗口**：本轮没有启动 Electron 窗口；审核卡、界面四种状态、
  重启加来源会话丢失的组合恢复都只有逻辑回归，没有真机证据。
- **模型验收接线**：验收引擎与统一投影已实现并测试，真实模型调用与
  orchestrator 的唯一决策切换尚未接线。
- **工具迁移**：`test.run` 已接通；构建、诊断、程序运行与显式命令按计划
  在最小闭环后逐批迁移，尚未完成。
- **动作级取消时间线**：取消请求/确认时间尚未作为独立字段持久化。
- **长任务阶段验收**：10m、30m、1h、2h 保持暂停，未执行。

## 结论

代码级交付为 IMPLEMENTED / TESTED（单元与短程真实命令），
不是 VERIFIED（真机）。计划中依赖真机或用户恢复的部分如实保留为未完成。
