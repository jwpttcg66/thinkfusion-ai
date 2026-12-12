# P0-04 反复规划无法交付：根因定位（2026-12-01）

遵循系统化定位：先复现、再收集证据、逐条证伪，根因未确认不盲改。

## 症状
P0-04 工程矩阵里 `plan.invalid → work.breakdown.replanned` 反复出现，normal 场景跑到第 10 轮仍不收敛；simple 只读场景在旧矩阵里出现含写入的计划被「仅可查看」门禁拒绝。

## 证据
1. 调试探针 `verify-plan-invalid-debug.mjs` 附着单个 `dev:local` 实例，提交只读任务，抓完整事件对象与 `plan.*` 原文。结果（`../../evidence/v4-p0-04-20261130/plan-debug/live.json`）：计划 3 步全是只读工具（`fs.list` / `fs.find` / `fs.tree`），`plan.invalid` 0 条，任务停在 `awaiting_approval`。**当前代码的只读任务已能产出正确只读计划**，旧矩阵的写计划症状未在本轮复现。
2. 历史失败样本 `v4-p0-r-closure-20261129/run-f2d/f1f2-events.json` 的 `plan.invalid` 报文：`steps.3/4/7.args.content: Required`、`steps.9.args.path: Required`、步骤多写 `intent / successCriteria / contract / strategy`。这是**修复轮**（`plan_repair`）的产物。
3. 源码核对：`buildInitialPrompt`（`protocol.ts:1147-1148`）带 `PLAN_SHAPE`，`buildPlanRepairPrompt`（`protocol.ts:1282-1309`）只有 `TOOL_SPEC` 与失败原因，没有 JSON 结构模板、没有步骤上限/必填约束。修复轮模型看不到 `completion` / `step.args` 结构，于是重复产出缺字段、多写协议外字段的计划 → 再次 `plan.invalid`。
4. 规则冲突：首轮提示词规则 2（`protocol.ts:1107-1110`）要求「不要因为可能被拒绝就降级成让用户自己做」，与只读档的 `allowedTools` 提醒（`protocol.ts:1141-1142`）方向相反；只读档缺少一条更具体的硬约束。

## 根因与修复
| 症状 | 根因 | 修复 |
| --- | --- | --- |
| 修复轮反复 `plan.invalid` | 修复提示词缺 `PLAN_SHAPE` 与步骤约束（`protocol.ts:1282-1309`） | 修复轮补 `PLAN_SHAPE`、步骤上限 30、禁止自造协议外字段；新增回归（`check-protocol.mjs`） |
| 只读任务可能规划写入 | 规则 2 与只读档权限提醒冲突，缺只读硬约束（`protocol.ts:1104-1110`） | `permissionPreset === 'read-only'` 时注入只读硬约束（禁止写步骤，需写入则 `clarification_required`）；新增回归 |

## 未改的部分（证据不足，不冒进）
- **`repairPlan` 自纠上限「连续 2 次」**（`orchestrator.ts:3657-3665`）：口径是 M3-4d 刻意设计（「同一次生成重试两次」，换轮型即新一轮），不是任务级总量。注释明确，不动。
- **GDC 报告后自动开下一轮**（默认 `autoContinue=true`、`maxRounds=20`、`noProgress` streak≥2 停手）：属既定策略，P0-04 第 10 轮未到硬上限；本轮不重构。
- **长跑后 CDP `Runtime.evaluate` 超时**：store 已做 `round.delta` 合并与每任务 800 条裁剪（`store.ts:372-421`），本轮未稳定复现渲染主线程阻塞；harness 已有连接存活检查与有界超时兜底。不据单次环境现象改产品代码。

## 回归
- `npm run test:protocol`：75/75（新增 2 项：修复轮结构模板、只读硬约束）。
- 全量 `npm run verify`：见合并记录。
- 只读任务真机：`../../evidence/v4-p0-04-20261130/plan-debug/live.json`（纯读计划、0 次 invalid、停在审批门）。
