# 步骤 4 · 接通 test.run 并逐类迁移工具

## 已实现

- `desktop-agent-macos/src/agent/tools/test-run.ts`：`TestRunResult` 现在带
  `program`、`argv`、`signal`、`checkScope`、`summary`、`startedAt`、`endedAt`。
  - 命令仍是固定白名单、无 shell、授权目录内执行；权限与取消路径未改。
  - `npm test` 记 `checkScope=full`；`npm run test:*` 记 `targeted`；
    编译类命令不给测试范围。
  - 汇总行（`ℹ tests/pass/fail` 等）独立保存，输出截断只影响正文。
- `src/main/orchestrator.ts`：执行报告写入 `executionFacts`（步骤 3 的契约），
  每条事实带 `taskId/roundId/workspaceVersion`（提交 + 脏改动指纹）。

## 回归

`npm run test:test-run-facts`（4 项，真实执行临时夹具的 npm test）：

| 用例 | 结果 |
|---|---|
| 通过：退出 0、`npm`/`['npm','test']`、全量范围、进程归属 | 通过 |
| 失败：退出 3 如实返回 | 通过 |
| 大输出截断：stdout 有界，`ℹ fail 2` 汇总仍保留 | 通过 |
| 定向脚本：`checkScope=targeted` | 通过 |

另有 `npm run test:execution-fact`（9 项）与 `npm run test:verify`。

## 仍未覆盖（不伪造）

- 信号终止、取消、超时、权限拒绝：test.run 当前没有可注入的取消/超时参数，
  这些状态由 Runtime / 网关层产生；步骤 4 的后续批次在迁移 shell.run 与
  显式命令时补契约测试。
- 各测试框架的机器报告（JUnit/JSON）：目前只保留汇总行；按框架解析真实用例
  标识与失败详情属于后续批次。
- 构建、诊断、程序运行与用户显式命令的迁移：按计划在步骤 5、6 最小闭环通过后
  逐批进行。
- 真机窗口验收：未启动。

## 回退

报告不读 `executionFacts` 即回到旧路径；`TestRunResult` 新增字段都是附加字段，
旧消费者忽略它们。原始 stdout/stderr 与报告不被改写。
