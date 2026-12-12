# 长任务 T2 第二批真机：多步 CLI + 暂停/重启恢复 + 有界停止

日期：2026-12-09。性质：真机验收报告（骨架，结果随最终真机提交补入）。
依据：[长任务恢复计划书](../../../plans/active/LONG-TASK-COLLABORATION-RECOVERY.md)、
[滚动进度](../long-task-recovery-20261208/README.md)。

## 目的

阶段一 T2 已由 `11084099` 覆盖「暂停→重启→恢复→交付」。本轮用另一件真实任务补覆盖：

1. 多步依赖任务（模块 → CLI → 测试 → README）的真实交付。
2. 执行中暂停一次、完全重启、恢复同一任务继续完成。
3. 前轮交付、后轮只验证时，最终目标物仍来自全部轮次并与磁盘一致。
4. 确定失败样本的有界停止，不把失败写成完成。

## 代码与环境

| 项 | 值 |
| --- | --- |
| 任务树 | `/Users/yalla/data/localLab/thinkfusion-ai-long-task-t2`（分支 `task/long-task-t2`） |
| 被测代码 | 本报告同次提交（`main@4e591c3` 之后无代码改动） |
| 启动方式 | 任务树内 `npx electron-vite dev --noSandbox --remoteDebuggingPort 9445`；启动前 `npm run build:agent` |
| 数据目录 | `~/Library/Application Support/thinkfusion-ai`（默认；未设置 `THINKFUSION_USER_DATA`） |
| 执行档 | `executionMode=cloud`、`single-model`、`leadAgentId=opencode-go:deepseek-v4.1-flash`、`fallbackEnabled=false` |
| 权限 | `danger-full-access` |
| 工作区 | `/tmp/long-task-t2b`（可丢弃样本） |

证据目录：[evidence/long-task-t2-20261209](../../evidence/long-task-t2-20261209/)。

## 任务与验收点

任务：在工作区实现一个 Node CLI 字数统计工具。

- `src/wordcount.js` 提供 `countWords(text)`：按空白分词，返回 `{ words, lines }`；
- `src/cli.js` 读取文件参数并打印 JSON；
- 补 `test/wordcount.test.js` 覆盖空文本与两行文本（初始样本已给出，不得修改）；
- 写 `README.md` 说明用法；
- 最后运行 `npm test` 确认通过。

验收点：

| 项 | 通过条件 |
| --- | --- |
| 暂停 | 第一个工具调用后暂停，任务落 `paused` 且有检查点 |
| 重启 | 完全重启后同一 taskId 仍可见；暂停期间没有新工具调用 |
| 恢复 | 恢复后继续同一任务并收口，权限未变 |
| 交付 | `src/wordcount.js` 改动、`src/cli.js` 与 `README.md` 新增；目标物并集包含三者 |
| 测试 | `tests=passed`、真实退出码 0；应用外复跑 `npm test` 仍为 0 |
| 有界停止 | 失败样本停在 `report_pending`/`blocked`/`failed`，`check:tests=failed`，不写成完成 |

## 结果

真机任务：`e8faabf1-f573-42a4-8263-640a49ef1d7d`（1 轮，`COMPLETE/finish_completed`）。

| 项 | 结论 | 实际观察 |
| --- | --- | --- |
| 暂停 | PASS | 第一个工具调用后调用暂停，任务落 `paused`，有 `context.checkpoint.paused`；暂停时已有 2 个工具调用 |
| 重启 | PASS | 完全重启后同一 taskId 仍可见（`paused`）；重启前后 `step.started` 都是 2，暂停期间没有新工具调用 |
| 恢复 | PASS | 恢复后继续同一任务并 `completed`，验收 `passed`；没有新建任务、没有提升权限 |
| 交付 | PASS | 目标物并集 `README.md`、`src/cli.js`、`src/wordcount.js`；磁盘上三者都存在 |
| 测试 | PASS | 报告 `tests=passed`、退出码 0；应用外复跑 `npm test` 2/2 通过；`test/wordcount.test.js` 未被修改 |
| CLI | PASS | `node src/cli.js sample.txt` 输出 `{"words":3,"lines":2}`，与 README 承诺一致 |
| 有界停止 | PASS | 失败样本停在 `report_pending`，验收 `failed`，`check:tests=failed`。最后一轮只做说明、`tests=skipped`，跨轮合并仍保留真实失败，没有写成完成 |

证据：[result.json](../../evidence/long-task-t2-20261209/result.json)（25 项检查全部通过）。

失败样本任务：`64d40eb3-88d1-4d4a-b471-0090b938894a`。

## 执行过程

- 首次尝试在暂停后重启时，另一个会话在同一默认数据目录上启动了 `main` 工作区的实例并抢到
  `SingletonLock`，本轮 app 刚起来就退出，脚本等不到渲染进程。停掉外部实例后重跑。
- 脚本随后加了「端口占用者必须属于本任务树」的校验，避免连到别人的窗口还继续断言；
  这类环境问题不计入产品通过。
- 本轮任务是单轮完成（暂停/恢复发生在同一轮），所以没有构造出「前轮交付、后轮只验证」
  的真实样本；该点仍按 FV-15 的历史证据看待，不在本报告宣称覆盖。

## 剩余缺口

- 两小时无人值守终验仍暂缓。
- 本报告只覆盖当前 DeepSeek 源与一个 CLI 形态交付。
