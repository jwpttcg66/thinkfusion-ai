# V4 通道选择门禁任务书

> **HISTORICAL**：本任务书已完成并归档，文中状态/基线只代表其记录时点。
> 当前实现状态一律以 [STATUS.md](../../../implementation/STATUS.md) 为准。


- 状态：IMPLEMENTED / AUTOMATED_TESTED / VERIFIED（短时真机）
- 日期：2026-11-30
- 基线：`main@60e04a5`
- 工作树：`/Users/yalla/.local/share/opencode/worktree/7a89f3/v4-channel-selection-gate`
- 分支：`v4/channel-selection-gate`
- 依据：AGENTS.md §9.1；V4 P1 M3-4 遗留「指定关闭通道的真实落点」

## 1. 目标

工程新建任务与会话转交工程，在提交前严格按本轮执行配置选择规划源；用户点名关闭或不可用的源时，明确阻止并点名该源，不误查默认源、不静默换源。

## 2. 边界

- 只改规划源选择与提交前门禁，不改用户问题、规划提示词、审批、执行、评审或预算。
- 网页源只在 `web / hybrid` 档使用；云端/本地档仍不探网页。
- 无显式网页选择时保留既有「规划源优先、不可用时在已启用可用源中回退」行为。
- 有显式网页选择时不回退到另一条源；关闭、未登录、页面不可用或正在生成都给出对应原因。
- 两条入口继续共用 `pickPlanningAdapter` / `planningLeadPicker`，不新建第二套选人逻辑。

## 3. 实施与验收

1. **纯选择函数**
   - 新增 `selectWebPlanningSource()`，输入 sources、通道状态、本轮勾选名单与点名主导。
   - 验收：显式关闭/不可用/空名单/未知源；无显式选择时保持原回退；可用源正确命中。

2. **生产接线**
   - `pickPlanningAdapter` 在网页档返回选中的 `web:<id>` 规划成员；混合档无模型/CLI 时才按同一规则选网页。
   - `task:submit` 与 `submitWorkspace` 都传 `selectedWebChannels`，挑不出主导直接报错，不再退回默认网页 adapter。
   - 验收：`test:planning-source-gate` 与 `test:cli-answer` 源码守卫。

3. **回归与真机**
   - typecheck、专项回归、`npm run verify` 全绿。
   - 默认数据目录 CDP 探针分别走新建任务与会话转交：勾选已关闭源时，错误必须点名该源且不创建任务；默认执行配置与探针会话自动恢复/删除，只保存判定汇总。

## 4. 完成条件

- 显式关闭源不再误报另一条默认源未登录；
- 任何入口都不会在选中源不可用时静默换源；
- 无显式选择的原网页规划行为不回归；
- 自动化与真机验收通过；
- 中文提交、合入 `main`、不推送、不自动清理工作树。

## 5. 实际完成状态（2026-11-30）

- `IMPLEMENTED`：新增纯网页规划源选择器，接入 `pickPlanningAdapter`；两条入口都传本轮 `selectedWebChannels`，不再默认 adapter 兜底。
- `AUTOMATED_TESTED`：`test:planning-source-gate` 11 项、`test:cli-answer` 26 项、最终 `npm run verify` 全绿。
- `VERIFIED（短时真机）`：默认数据目录 5 项判定全部通过；关闭源在两条入口均被点名拒绝，空名单被拒绝，无任务创建，默认值与源开关恢复，探针会话删除。见[验收汇总](../../../implementation/acceptance/v4-channel-selection-gate-20261130/README.md)。
