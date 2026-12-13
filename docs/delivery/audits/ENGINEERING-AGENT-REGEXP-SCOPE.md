# A 工作包 · 正则台账扫描范围与首批替换清单

生成器：`desktop-agent-macos/scripts/audit-regexp-inventory.mjs`
守卫：`desktop-agent-macos/scripts/check-regexp-ledger.mjs`（`npm run test:regexp-ledger`）
台账：`ENGINEERING-AGENT-REGEXP-INVENTORY.tsv`（3897 项）

## 扫描范围

- git 跟踪的 `.ts/.tsx/.mjs/.cjs/.js`：TypeScript AST，覆盖正则字面量与
  `new RegExp(...)`（字面量与动态构造都登记）。
- `.sh/.py`：逐行扫描 `grep/sed` 与 `re.compile/match/search`。
- 消费者：按 import/require 图向上 4 层，列出前 5 个引用方。
- 影响决策：自身或消费者命中 `verification-evidence.ts`、`verification.ts`、
  `goal-contract-runtime.ts`、`review.ts`、`repair-loop.ts`、`cycle-decision.ts`、
  `completion-decision.ts`、`check-failures.ts`、`explicit-commands.ts`、
  `acceptance.ts`、`orchestrator.ts`。

## 分布

| 范围 | 项数 |
|---|---|
| desktop-src | 1228 |
| scripts | 2634 |
| other | 35 |

| 影响决策 | 项数 |
|---|---|
| yes | 682 |
| maybe | 554 |
| no | 2661 |

| 处置 | 项数 |
|---|---|
| keep | 2840 |
| keep-review | 1001 |
| replace | 56 |

## 处置规则

- `replace`：决策关键路径中从命令/日志/模型文字推断执行、退出码、通过/失败、
  目标满足或进展的表达式。目标：改消费执行事实与模型验收结果。
- `keep`：路径/安全/输入校验、固定格式解析器、测试与工具脚本。
- `keep-review`：未归类，逐条确认消费者后更新状态。

## 首批替换清单（56 项，按文件）

- `main/engineering/goal-contract-runtime.ts`：85、488、598、635
- `main/engineering/review.ts`：74、88-92、120、123、138、279-280、478-480、994-1000
- `main/memory/extract.ts`：60（项目约定抽取，阶段 D 复核）
- `shared/cli-errors.ts`：74-75、90（错误分类，保留前确认）
- `shared/completion-decision.ts`：236
- `shared/cycle-decision.ts`：1176、1252-1258、1266、1328
- `shared/explicit-commands.ts`：67、306
- `shared/read-only-tool.ts`：10（工具名安全判断）
- `shared/staged-verification.ts`：30、52-54
- `shared/task-fault.ts`：52
- `shared/text.ts`：38、75
- `shared/verification-evidence.ts`：80、263-266、276
- `shared/workspace.ts`：348、356、365、616

`workspace.ts`、`cli-errors.ts`、`read-only-tool.ts` 的条目属于任务分类与安全判断，
迁移时按各自能证明的范围记录，不强行改成模型判断。

## 防回归

`check-regexp-ledger.mjs` 先比对台账与源码扫描是否一致，再检查 `replace`
计数不超过 `ENGINEERING-AGENT-REGEXP-BASELINE.json`。新增决策启发式必须先更新
台账、写明归属，再显式更新基线。
