# 真机取证 · 工具迁移（构建）

日期：2026-12-14。实例：`npm run dev:local`，CDP 9333，默认数据目录
`~/Library/Application Support/thinkfusion-ai`。当前选中的来源：
`opencode-go:deepseek-v4.1-flash`（用户设置，未换源）。

## 做了什么

在临时夹具工作区（`package.json` 的 `build` 脚本真实执行并写出 `dist/out.txt`）
提交一个真实任务，要求用 `test.run` 执行 `npm run build` 并报告真实退出码。

- 任务：`8e82f798-7f3e-4155-98be-0c09659414dd`，终态 `report_pending`。
- 验收结论：`failed`，唯一未满足项是目标标准 `GAP`；`check:compile` 为
  `passed`，`check:run` / `check:tests` / `check:diagnostics` 均为
  `not_applicable`（构建没有被算成测试或运行）。
- 三轮 `test.run` 都是 `argv=['npm','run','build']`、`evidenceKind=compile`、
  `exitCode=0`、没有 `checkScope`。
- 报告投影里的执行事实：`program=npm`、`argv=['npm','run','build']`、
  真实 cwd、起止时间、`exitOf={kind:'process',detail:'npm'}`、`exitCode=0`、
  `checkScope={kind:'unknown'}`、`evidenceKind=compile`。

原始数据：`live.json`（探针 9/9 通过）、`findings.json`（任务与事实快照）。
探针结束后任务与夹具均已删除并复查（`removed: true`）。

## 能证明什么

在真实窗口、真实选中来源、真实 npm 进程下，构建命令被登记为 `compile`
证据，带真实程序/参数/退出码/进程归属，且不冒充测试范围；报告投影保留同一
事实。验收链也把编译与测试、运行、诊断分开。

## 不能证明什么

- 只覆盖成功构建；失败构建的非零退出由自动夹具测试覆盖，没有真机样本。
- 任务停在 `report_pending` 且目标标准为 `GAP`，不代表完整任务交付通过。
- 没有覆盖审批弹窗、取消、超时与重启恢复的真机交互。
- 只验证了当前这一个来源；其他 Provider/CLI 未做真机。
- 早先两次探针的断言有匹配错误或超时，不作为证据，只保留本次 `live-evidence-3`。
