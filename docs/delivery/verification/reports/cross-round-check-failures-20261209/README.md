# 跨轮失败检查验收（2026-12-09）

## 结论

失败的 `code.run` / `shell.run` / `test.run` 现在留在任务层：

- 后续空轮不再写成 `verified=true`，只记「本轮未复验」；
- 无关检查通过不会解除；
- 只有同一验收条件的新成功结果才清除；
- 停止理由同时写**停止机制**和**真实业务错误**；
- 原始输出只有 `AssertionError` 时只显示它，不补造期望值/实际值。

## 实现位置

- `src/shared/check-failures.ts`：条件键、跨轮失败集合、真实错误摘要
- `src/agent/verification.ts`：`VerifyOptions.previousReports` + `unresolvedChecks`；
  `assessExecutionCompletion` 把未通过检查作为阻塞
- `src/shared/acceptance.ts`：新增「未复验的失败检查」条件，结论不能写成通过
- `src/shared/cycle-decision.ts`：无进展停止理由追加「仍未通过：…」
- `src/main/orchestrator.ts`：把全部历史报告传给本轮验证，并把未通过项传进决策
- `src/renderer/src/App.tsx`：输出页展示「仍未通过」及真实错误

条件键：

- `code.run`：`language + cwd + 代码指纹`
- `shell.run` / `test.run`：`cwd + 命令`（两个工具共享同一命令键）
- `code.diagnostics`：目标路径集合

## 真机结果

启动：默认数据目录、worktree `desktop-agent-macos`、CDP 9333；云端单模型
`opencode-go:deepseek-v4.1-flash`、`workspace-write`。

任务 1（失败断言，`/tmp/tf-cross-round`，数据 3 条、断言 4 条）：

- 第 1 轮 `code.run` 退出码 1，`step.failed`；
- 第 1 轮报告：`partial`、`verified=false`、`fullyVerified=false`，
  `unresolvedChecks` 1 项，理由含
  `AssertionError: expected 4, got 3`；
- 第 2～5 轮没有工具调用：
  - 报告仍为 `partial`、`verified=false`、`fullyVerified=false`；
  - 理由为「本轮未复验，仍有未通过的检查：运行未通过（code.run … 退出码 1）：
    AssertionError: expected 4, got 3（来源 round/step）」；
  - `unresolvedChecks` 始终保留第 1 轮的真实失败；
- 任务停在 `report_pending`，错误同时写：
  「连续无进展（原因分类：缺上下文，这是连续第 2 轮）…；仍未通过：运行未通过
  （code.run python3 · .，退出码 1）：AssertionError: expected 4, got 3
  （来源 0d97ce38…/call-mxfkw6gu-zpsoem24）；重做计划后仍未出现新事实，停止自动循环等待用户决定…」
- 输出页可见「仍未通过」与真实 `AssertionError`；截图见 [window.png](window.png)。

## 自动化

```bash
npm run typecheck
npm run build
npm run test:cross-round-checks   # 5/5
npm run test:verify               # 67/67
npm run test:cycle-decision       # 31/31
npm run test:acceptance           # 15/15
npm run test:task-conversation    # 79/79
```

`test:cross-round-checks` 覆盖用户指定的三条路径：

1. 失败后空轮仍保留阻塞；
2. 同工具另一条检查通过不能解除；
3. 修正数据后同条件复验成功可以收口。

同时覆盖 `shell.run` 与 `test.run`，以及 `test.run` 失败后由 `shell.run`
执行同一命令成功时解除。另有一条断言：原始输出只有 `AssertionError` 时，
停止理由只写 `AssertionError` 和来源，不出现补造的 `expected/实际`。

## 未覆盖

- 真机上「同一任务里修正数据后同条件复验成功」未成功触发：第 6 轮继续指令
  模型只返回了文字，没有再次调用 `code.run`；该路径由自动化覆盖。
- 解释器预检（运行前显示 python3 路径/版本）仍不在本次范围。
