# V4 P0-R 源归属与规划可靠性收尾

- 日期：2026-11-29
- 分支：`v4/p0-r-closure`
- 代码提交：`98482b9`、`c999164`、`4d39366`、`2ac5e82`、`7914a19`、`ebf2ac9`、`22f99f5`、`085ae27`、`06d5440`、`0dabc14`
- 代码基线：`main@3653265`
- 环境：默认 `~/Library/Application Support/thinkfusion-ai`，`npm run dev:local`，CDP 9333
- 结论：P0-A04（真实分歧触发辩论）与 P0-A07（高风险独立模型审核）真机正向链通过。
- 任务书：[V4-P0-FLOW-SIMPLIFY-TASK-BOOK.md 第 13 章](../../../archive/implementation/plans/V4-P0-FLOW-SIMPLIFY-TASK-BOOK.md#第-13-章-p0-r源归属与规划可靠性收尾2026-11-29)

## 验收项

1. 云端/本地会话提交不探网页，分流不补未勾选模型。
2. 空候选保持为空；CLI 可兼任 reviewer/辩手；重建失败不退回网页。
3. 无审核调用口不谎称模型已调用。
4. Provider 规划有总上限、快照节流；网页 onPartial 正确接入看门狗。
5. CLI 规划运行与取消共用 requestId。
6. F2 真机：`review.ready backend=model` → `review.disposition` → `cycle.decision.created`。

## 自动化

- `npm run typecheck`：通过。
- P0 相关专项测试：通过。
- `npm run verify`：最终树通过（`tf-p0-r-verify-final5.log`，exit 0）。

## 独立复审修复

最终独立复审结论：无剩余阻断。

- Provider 规划把外层 `requestId` 传给真实调用，流式/非流式取消都落到同一请求。
- 必要评审没有可用成员时失败关闭，点名不可用源与原因，不再把未经评审的计划送进审批。
- CLI 审核/辩论按非流式固定时限运行，不套流式静默看门狗；审核进程接 `AbortSignal` 与稳定 `requestId`。
- 网页主导任务保留 web 规划源用于重启恢复，显式勾选的 CLI/模型仍可作为审核候选。
- 恢复 `check-peer-settle` 的临时目录清理 hook。
- Provider 非流式超时、CLI 辩论超时、用户取消审核都通过 `requestId`/`AbortSignal` 停止真实进程；审核取消后任务不再回到 `verifying`。
- DMOCA 与评审派发过滤 `web:` 规划 id，实际模型/CLI 参与者与事件记录一致。
- 审核流收到已取消信号时受控停止，不再因 `stopNote` 初始化顺序抛 `ReferenceError`。

## 真机

- `run-f2/`：首次采集（task `62a9614b-dff5-40cb-a3f2-51de4b761558`）在 120 秒总上限处停下（已输出 21986 字符推理、尚无计划正文），任务落 `interrupted`。据此把默认总上限调到 600 秒；输出长度治理仍归 P1-02。样本任务已从任务列表删除，事件历史保留用于追溯，临时工作区已清理。
- `run-f2b/`：第二次采集因独立复审发现必要评审/取消链缺陷而主动中止，未形成结论；修复提交 `2ac5e82`、`7914a19`、`ebf2ac9` 后继续。
- `run-f2c/`：默认 GLM 在 600 秒内输出 83523 字符推理但未产出计划，任务 `interrupted`，F1/F2 均未通过。这证实输出长度问题真实存在，归 P1-02；P0 验收改用显式选择的 Qoder CLI。
- `run-f2d/`：Qoder CLI 正向链已成立——设计计划、L3 单源兼任、辩论 completed、`review.ready backend=model`、`review.disposition`、`cycle.decision.created(REPAIR)` 均采到，P0-A04/A07 通过。后续修复轮被外层 120 秒看门狗误停，已修 `06d5440`；修到完成归 A08/P1。
