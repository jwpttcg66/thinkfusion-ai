# P0-04 定向验收（2026-11-30）

状态：**部分完成，不宣称通过**。原始结果见 [live.json](live.json)。

## 已通过（默认数据目录，`npm run dev:local` + CDP 9333）

| 项目 | 检查 | 证据 |
| --- | --- | --- |
| 路由五场景（写诗 / 分析项目 / 写脚本 / 改文件 / 写文章） | 27/27 | `../v4-p0-routing-20261130/live.json` |
| 普通问答结果投影（`3+3`） | 9/9 | `../v4-simple-answer-fix-20261130/live.json` |
| 追问回链与只读权限继承（F1/F2 同场） | 10/10 | `../v4-p0-main-chain-20261130/live.json` |

## 未完成

工程任务矩阵 `p0-path-compare-live.mjs simple normal complex risky` 在 simple 场景卡住：

1. 只读权限下 Qoder CLI 仍多次产出含写入的计划，`task.approve` 正确拒绝；
2. `plan.invalid` 后反复 `work.breakdown.replanned`，没有收敛；
3. 约 15 分钟后渲染进程对 `Runtime.evaluate` 超时，连 `1+1` 都无法求值，探针被 SIGTERM 终止。

这是探针与运行时卡死的证据，**不是产品通过证据**。Fast/Standard/Deep、真实辩论、高风险审核、写成功交付、修复轮、暂停/取消/恢复均未完成，待稳定 CDP 会话重跑。
