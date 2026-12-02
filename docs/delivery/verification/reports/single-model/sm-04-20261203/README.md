# SM-04 上下文与源适配验收

日期：2026-12-03

## 版本与环境

- 代码：`task/single-model-sm04`，基于 `main@06d4107`
- 启动：`npm run dev:local`，CDP `127.0.0.1:9333`，默认数据目录
- 源：`cli:qoder`，单模型，`permissionPreset=danger-full-access`
- 证据：[live.json](../../../evidence/single-model/sm-04-20261203/live.json)

真机期间临时打开 Context Manager（`triggerAfter=2`、`retainRecent=1`、
`maxToolResultChars=2000`），记录完即删除配置文件，恢复为原先“文件不存在”的默认关闭状态。
没有使用 `THINKFUSION_USER_DATA`、`--user-data-dir` 或第二套数据。

## 本次修复

### 1. 大输出裁剪真正进入工程上下文

原实现只裁独立的工具历史适配器，工程任务交给 Context Manager 的历史仍是完整参数和结果；
所谓“先裁剪再摘要”没有接到实际链路。现在 `DefaultContextManager.prepare()` 在估算和摘要前
统一调用 `pruneContextHistory()`：

- 只裁已配对且有结果的工具条目；
- 未配对工具调用、用户原话、system 保留；
- 只有已超容量的重试才额外裁已完成 assistant 文本；
- 裁剪文本保留 `sourceRef`，可回查原始步骤事件。

### 2. 摘要必须证明实际缩减才允许提交

原来摘要生成并校验通过就提交检查点，即使摘要比原历史更长，也会把“压缩”做成放大。
现在先用新摘要构建试算上下文并重新估算：

- 试算 token 不小于压缩前：拒绝提交，保留旧有效指针，事件记 `context.compaction.failed`；
- 摘要/提交失败且原输入未超容量：继续使用原输入；
- 已超容量：只做一次确定性裁剪重试，仍超容量则返回 `overflow` 并停止发送；
- 压缩失败不静默丢历史。

### 3. 工程历史保留目标、计划、权限与失败证据

每次准备工程上下文都保留稳定锚点：目标、权限、当前计划版本、未完成步骤、失败证据与
已改文件。工具历史改为带真实 args/result；只有 `completed` / `failed` 才写入 `toolCallId`，
运行中的调用不会被摘要误压掉。

### 4. CLI 规划上下文与原生 session

`SubAgentPlanningAdapter` 现在把上下文作为数据传给 CLI，不伪造 system turn，也不改用户原话。
Qoder CLI 1.1.104 实测支持 `--resume <sessionId>`，JSON 结果回传 `session_id`；任务保存
`cliSessions.qoder`，后续 `agent.exec` 授权携带同一 ID。没有 `resumeArgs` 的 CLI 明确拒绝
把重新发问冒充为恢复原会话。

## 真机结果

### 真实压缩后完成目标

任务：`fe52f2a3-3dfe-4af1-9e98-2b392fc66cf6`

| 项 | 结果 |
| --- | --- |
| 状态 | `completed` / `COMPLETED` |
| 目标 | `ACHIEVED` |
| 工作区 | `/Users/yalla/Downloads` |
| 最终报告 | `verified=true`、`fullyVerified=true` |
| 交付 | `sm04-live-5/README.md`、`add.mjs`、`add.test.mjs`、`package.json`、`run.sh` |
| 压缩 | `8089 → 7676` |
| 摘要源 | `cli:qoder` |
| 检查点 | `cp_f44cdedf-0fab-4b4c-86ec-30a1339f2463` |
| 上下文 | `ctx_731626c6c83d93ab71f5a2348541782b` |
| 事件 | `context.compaction.started → summary.ready → committed` |

压缩后的后续规划读到估算 `7676`，任务继续完成剩余步骤。交付目录重新执行 `npm test`，
退出码 0，stdout `PASS`；五个文件均记录 sha256，`run.sh` 权限为 `755`。

### 摘要放大被拒绝

任务：`8f0a0d9b-ce21-4966-928f-1188216f67c8`

- `10785 → 11918`，拒绝提交；
- `12016 → 12708`，再次拒绝提交。

两次都保留原有效上下文继续工作，证明失败摘要没有替换检查点指针。任务本身最终完成，
但这里只把两次拒绝作为压缩失败证据，不把摘要质量写成通过。

### CLI 原生会话续接

任务：`efac8779-296a-4e3d-b736-edd719e1b02e`

- 第一轮 `agent.exec` 返回 `sessionId=da90f7a9-9937-46c4-a00f-0f63c7103d12`；
- 后续三个 `agent.exec` 结果均为同一 sessionId；
- 任务记录保存 `cliSessions.qoder=da90f7a9-9937-46c4-a00f-0f63c7103d12`；
- 过程中真实执行 `node add.test.mjs` 输出 `PASS`，退出码 0。

该任务在测试通过后由用户取消，因此只证明“同一 session 被保存并续用”，
不宣称这个探针本身端到端完成。

## 自动化

- `npm run typecheck`：通过；
- 定向回归 59/59：`check-peer-settle`、`check-context-manager`、
  `check-context-compaction`、`check-context-pruner`、`check-cli-agent`；
- `npm run verify`：1083/1083 通过。

新增/更新回归覆盖：摘要放大拒绝、超容量一次裁剪、未配对工具保留、工程历史裁剪、
CLI `resume` 参数与无能力时拒绝、压缩配置正整数归一。

## 未完成/未验证

- Claude CLI 的 `resumeArgs` 形状已配置，但没有真机 probe，不标通过。
- API Provider 摘要沿用既有能力，本轮真机使用 Qoder CLI 摘要，未单独用真实 API 源复验。
- 网页通道仍按原话/数据输入契约执行，本轮没有网页真机样本，不标通过。
- 强制超容量的有界重试由自动化覆盖，本轮没有单独制造真机溢出。
- 探针目录 `sm04-live-1` 至 `sm04-live-5`、`sm04-cli-session` 保留；未删除用户其他文件。
- SM-05、SM-06 尚未开工；SM-07 按用户 2026-12-03 要求跳过。
