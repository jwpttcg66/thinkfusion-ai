# P0-04 定向验收（2026-11-30）

状态：**部分完成，不宣称通过**。原始结果与三次尝试见 [live.json](../../evidence/v4-p0-04-20261130/live.json)。

## 已通过（默认数据目录，`npm run dev:local` + CDP 9333）

| 项目 | 检查 | 证据 |
| --- | --- | --- |
| 路由五场景（写诗 / 分析项目 / 写脚本 / 改文件 / 写文章） | 27/27 | `../../evidence/v4-p0-routing-20261130/live.json` |
| 普通问答结果投影（`3+3`） | 9/9 | `../../evidence/v4-simple-answer-fix-20261130/live.json` |
| 追问回链与只读权限继承（F1/F2 同场） | 10/10 | `../../evidence/v4-p0-main-chain-20261130/live.json` |

## 未完成

工程任务矩阵 `p0-path-compare-live.mjs` 三次尝试均未收敛：

1. **simple（只读）**：Qoder CLI 多次产出含写入的计划，`task.approve` 正确拒绝；`plan.invalid` 后反复重规划，渲染进程最终对 CDP `Runtime.evaluate` 超时。
2. **normal，run2**：跑到第 10 轮仍 `plan.invalid`×5、`重判定 verified=false`；探针只调用 `resumeRepair`，被产品以「这一轮已经完成全部检查，不需要继续修复」正确拒绝后原地循环。
3. **normal，run3**：探针已修正为在该错误分支回落 `continueWithUserInstruction`，真开出第 8/10 轮且 `gate=true`；但模型仍未交付可验证结果，dev 会话 900 秒超时终止。这是**模型样本不收敛**，不是「验证已通过」的证据。

Fast/Standard/Deep、真实辩论收敛、高风险审核、写成功交付、暂停/取消/恢复均未覆盖。探针遗留的 3 个任务已取消并删除（复验 `getTaskHistory` 为 0）。
