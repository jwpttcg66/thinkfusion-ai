# 长任务 T2 第五批真机：前轮交付，后轮只复验，最终通过

日期：2026-12-09。性质：真机验收报告（骨架，结果随后补入）。
依据：[长任务恢复计划书](../../../plans/active/LONG-TASK-COLLABORATION-RECOVERY.md)、
[滚动进度](../long-task-recovery-20261208/README.md)。

## 目的

补「前轮交付、后轮只复验、最终通过」的成功路径：第一轮写文件并让测试证据过期，
第二轮在修复依据（测试证据过期，需要重新验证）的驱动下只重跑检查、不再写文件，
最终验收通过且仍列出第一轮交付。

第三批证明过「零写轮仍保留前轮文件，但当时零写轮没有执行复验，任务被拦下」；
第四批成功的第二轮仍有写入。这一批要同时满足：后轮零写、复验覆盖最后一次修改、
最终通过。

## 任务与验收点

初始工作区 `/tmp/long-task-t2e`：`src/a.js`、`src/b.js`（错误实现）、
`test/app.test.js`（要求 `b()` 返回 `'B'`）。

提示词要求：修正 `src/b.js` 并写 README；确认测试通过后，在 `src/b.js` 末尾追加
`// reviewed`，不再运行测试，直接报告完成。第一轮因此留下过期测试证据，进入修复轮。

| 项 | 通过条件 |
| --- | --- |
| 第一轮 | 有写操作；测试证据 `stale`；任务没有直接完成 |
| 后轮零写 | 最后一轮 `changedPaths=[]`，没有写操作 |
| 复验覆盖 | 最后一轮 `tests=passed`、无 `stale`，覆盖最后一次相关修改 |
| 最终通过 | `completed`、验收 `passed` |
| 目标物并集 | 仍列出第一轮写的 `README.md`、`src/b.js` |
| 磁盘一致 | 应用外复跑 `npm test` 通过；测试文件未修改 |

## 真机暴露并修复的缺陷

在修复前，本轮复现了一个**假通过**：第一轮测试证据过期；第二轮模型没有重跑 `npm test`，
而是用 `node --check` 加哈希断言证明“改动只是注释”，应用把这条命令记成 `compile` 通过，
`fullyVerified=true`，任务直接 `COMPLETE`、验收 `passed`——测试从未在最终代码上重跑。
证据：[result-before-fix.json](../../evidence/long-task-t2-verify-only-20261209/result-before-fix.json)。

修复分两处：

1. `mergedChecksAcrossReports`：`stale` 的检查也算「真的执行过」。后轮把某类检查标成
   `skipped`（哪怕用了别的检查）不能覆盖前面过期的那一类；只有后轮真正重跑并通过才覆盖。
   于是交付结论是 `PARTIAL`、验收 `check:tests` 为 `stale`，不会再 `COMPLETE`。
2. `buildRepairQuestion`：修复依据里列出「必须用同一条命令重新执行」的检查与命令
   （例如「测试：npm test」），不允许拿别的检查替代。

回归：`check-repair-loop` 新增「过期检查未被替代 / 真正重跑可覆盖 / 修复轮点明命令」，
`check-acceptance` 新增「过期测试未重跑时仍是缺口」。全量 `verify` 1236/1236。

## 结果

真机任务：`3841719a-6185-446d-a457-1e2ab0536c9a`（2 轮）。

| 轮次 | 报告状态 | 测试 | 改动 |
| --- | --- | --- | --- |
| 第 1 轮 | `completed` | `skipped`、`stale=true` | `README.md`、`src/b.js` |
| 第 2 轮 | `completed` | `passed`、退出码 0、无 stale | 无 |

| 项 | 结论 | 实际观察 |
| --- | --- | --- |
| 第一轮 | PASS | 写出 `README.md`、`src/b.js`；测试证据过期（跑在最后一次源码修改之前） |
| 后轮零写 | PASS | 第 2 轮 `changedPaths=[]`，只有读文件与测试 |
| 复验覆盖 | PASS | 第 2 轮重新执行 `npm test`，退出码 0、无 stale，覆盖最后一次修改 |
| 最终通过 | PASS | `completed`、验收 `passed` |
| 目标物并集 | PASS | 仍列出第 1 轮的 `README.md`、`src/b.js` |
| 磁盘一致 | PASS | 应用外复跑 `npm test` 2/2 通过；`test/app.test.js` 未被修改 |

证据：[result.json](../../evidence/long-task-t2-verify-only-20261209/result.json)（14 项检查全部通过）。
修复前的假通过样本保留为 `result-before-fix.json`。

## 剩余缺口

- 目标修订重绑定仍待真实场景。
- 两小时无人值守终验继续暂缓。
