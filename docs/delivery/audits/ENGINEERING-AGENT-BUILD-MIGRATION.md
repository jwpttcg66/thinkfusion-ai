# 工具迁移第一类 · 构建

基线：`main@011655c`（2026-12-13）。分支：`task/tool-migration-build`。
依据：[整体实施计划](../plans/active/ENGINEERING-AGENT-OVERALL-IMPLEMENTATION.md) 步骤 4
与 [执行事实契约](ENGINEERING-AGENT-STEP3-FACTS.md)。

## 原来错在哪

`test.run` 的白名单里同时有测试与构建命令，但「这步证明的是测试还是编译」只由
`verification-evidence.ts` 里的 `/typecheck|build/i` 从命令文本猜。执行事实
（`ExecutionFact`）也只记录退出码与覆盖范围，不记录证据类别：构建成功的
事实和测试成功的事实在下游看起来一样，只能回头再读命令文本。

## 已实现

- `src/shared/test-commands.ts`：固定命令清单的唯一登记源。每条命令登记
  真实 argv、证据类别（`tests` / `compile`）与测试覆盖范围；`npm test` 是全量，
  `npm run test:protocol` 是定向，构建与类型检查不声明测试范围。
- `src/shared/contracts.ts`：`TEST_COMMANDS` / `TestCommand` 改为从登记源再导出，
  公开名字不变。
- `src/agent/tools/test-run.ts`：argv、范围与 `evidenceKind` 都来自登记，
  不再各自维护映射；`TestRunResult` 新增 `evidenceKind`。
- `src/shared/execution-fact.ts`：`ExecutionFact` 新增可选 `evidenceKind`
  （`compile` / `tests` / `run` / `diagnostics`），只接受结构化值，
  缺失或未知值保持缺失，不从命令文本补。
- `src/shared/verification-evidence.ts`：`test.run` 的证据类别读登记表；
  删除 `COMPILE_COMMAND` 文本正则。未登记命令（旧数据 / 测试夹具）沿用
  `test.run` 的旧默认「测试」，但不再看 build/typecheck 字样。

Runtime、`tool-gateway.ts` 与报告投影无需新增分支：网关原样保留工具结果，
`factFromStep` 在报告投影时读取新增字段，因此构建事实与测试事实走同一条
「Runtime → 网关 → 报告 → 执行事实」路径，没有第二套执行入口。

## 回归

| 入口 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过（三份 tsconfig） |
| `npm run build:agent` | 通过 |
| `npm run test:execution-fact` | 10/10，新增「证据类别只接受结构化值」 |
| `npm run test:test-run-facts` | 6/6，新增构建成功与构建失败两项（真实 npm 夹具） |
| `npm run test:verify` | 83/83，新增「test.run 证据类别来自命令登记」 |
| `npm run test:regexp-ledger` | 3918 项，待替换 56（基线 56），台账与源码一致 |

## 仍未覆盖（不伪造）

- 真机窗口：已在真实窗口、当前选中来源
  （`opencode-go:deepseek-v4.1-flash`）下跑通一次成功构建，证据见
  [build-live-20261214](../verification/evidence/tool-migration/build-live-20261214/REPORT.md)
  （9/9）。失败构建、审批、事件展示与取消仍只有逻辑/夹具回归。
- 诊断、程序运行与用户显式命令：仍按计划逐批迁移，本批未改动。
- `shell.run` 里的构建形态仍是文本判断（开放命令，无法建立闭集登记）；
  它保留在台账中，后续按「只认执行器实际观测到的命令」处理。
- 各语言构建器（Go / Rust / Java / Python）没有进入 `test.run` 白名单；
  需要时由用户显式命令或后续批次按实际能力扩展。

## 回退

`evidenceKind` 是可选字段，旧消费者忽略它；`stepEvidenceKinds` 的未登记命令
仍返回旧默认。回退本批只需撤销登记表引用并恢复 `COMPILE_COMMAND` 一处判断，
原始报告与台账历史不被改写。
