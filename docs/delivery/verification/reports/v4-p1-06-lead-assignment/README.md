# P1-06 自主选规划主导

状态：`IMPLEMENTED / TESTED / VERIFIED（短时真机）`。真机 8/8，见 [live.json](../../evidence/v4-p1-06-lead-assignment/live.json)。

## 实现边界

- 决策：[ADR 0013](../../../../adr/0013-autonomous-planning-lead-assignment.md)。
- 纯函数：`desktop-agent-macos/src/main/engineering/lead-assignment.ts`；调用点 `pickPlanningAdapter`。
- 四层顺序：用户点名 → 执行档/勾选名单/探活合法池 → 能力/任务信号排序 → 记录理由。
- 能力只按来源类别声明（local = privacy/offline/reasoning，cloud = general/reasoning，cli = tools/code，web = page-context）；不按模型名猜能力。
- 任务信号：写权限或实施动词 → `code`；分析/设计 → `reasoning`；隐私/本地 → `privacy`。信号只用于排序。
- 排序只在合法池内改变先后：不新增来源、不跨类兜底；用户点名不被覆盖；无信号时保持执行档顺序。
- 两条提交入口（新建任务与会话转交）共用 `planningLeadPicker`，并把 `selectionReason` 以 `log` 事件落盘。

## 自动化证据

`npm run test:lead-assignment` 9/9：
来源能力映射、实施信号在池内优先 CLI、分析信号优先云/本地、写权限压过分析词、隐私信号优先本地、无信号保持顺序、空池不回退、点名优先、显式能力覆盖来源推导、两条入口共用与理由落盘守卫。

全量 `npm run verify` 结果见合并记录。

## 真机证据（默认数据目录，`npm run dev:local` + CDP 9333）

`node scripts/verify-p1-06-lead-live.mjs` 8/8：

1. 实施任务在 CLI 合法池内选中 `cli:qoder`，理由写明命中 `code` 与匹配 `code/tools`，并点名“其余无（合法池仅 1 个候选）”。
2. 用户点名 `cli:qoder` 时理由为「用户点名……不参与排序」，不被任务信号改写（这条同时修掉了旧逻辑只在模型池里找点名、CLI 点名被忽略的缺口）。
3. 云端档勾选不存在的模型时明确 `Planner 不可用`，不跨类跳到 CLI 或网页。
4. 探针取消了自建任务、删除任务、恢复原执行档设置并删除临时工作区。

`test:lead-assignment` 10/10，全量 `verify` 991/991。两条提交入口共用同一选人函数由源码守卫断言；会话转交入口本轮未单独真机采样，不据共享函数推断其已真机通过。
