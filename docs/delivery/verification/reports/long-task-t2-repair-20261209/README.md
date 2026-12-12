# 长任务 T2 第四批真机：同一任务失败→修复→复验通过

日期：2026-12-09。性质：真机验收报告（骨架，结果随后补入）。
依据：[长任务恢复计划书](../../../plans/active/LONG-TASK-COLLABORATION-RECOVERY.md)、
[滚动进度](../long-task-recovery-20261208/README.md)。

## 目的

补阶段一缺失的关键正例：**同一任务里，检查失败 → 定向修复 → 同条件复验通过 → 最终交付**，
同时核对第一轮写的文件仍在最终目标物中（§8.2）。

采用真实工作流：第一轮只报告失败（关掉无人值守续轮，停在下轮开始前）；用户在同一任务上
给出「修正并复验」的指令继续，不用新任务、不换源、不提升权限。

## 任务与验收点

初始工作区 `/tmp/long-task-t2d`：`src/calc.js`（`multiply` 实现错误）、
`test/calc.test.js`（要求 `multiply(2,3)===6`）。

| 项 | 通过条件 |
| --- | --- |
| 第一轮失败 | `report_pending`、验收 `failed`、`check:tests=failed`；写出 `README.md` |
| 定向修复 | 同一 taskId 用「修正并复验」指令继续；没有新建任务、权限不变 |
| 复验通过 | 最终 `completed`、验收 `passed`、`tests=passed` 且退出码 0 |
| 跨轮交付 | 最终目标物并集包含第一轮的 `README.md` 与第二轮的 `src/calc.js` |
| 磁盘一致 | 应用外复跑 `npm test` 通过；`test/calc.test.js` 未被修改 |

## 真机暴露并修复的缺陷

第一版真机暴露：用户明确要求「修正 multiply 并复验」，模型却重复上一轮的总结，
**一次工具都没调用**。原因不在模型：`runNativeProviderSession` 在 `history` 非空时
只把 `history` 交给模型，把这一轮的 `question` 整个丢掉。于是修复轮的失败依据、
`continueWithUserInstruction` / `resumeWithInstruction` 的指令都没有送到模型。

修复（`80b0b22`）：`history` 非空时把本轮问题作为新的 user 消息追加；只有 history
末尾已经是同一条用户消息时才跳过，避免恢复时重复提问。回归 `check-native-execution`
新增两个用例；全量 `verify` 1231/1231。

第二个真机缺陷：修复轮里模型先提交了一次畸形 `fs.applyPatch`（没有写盘），随后用
`fs.edit` 改对同一文件、测试也真实通过，但 `verifyExecution` 因为「1 个写操作失败」
把整轮判成未验证，任务停在待确认。失败补丁本身没有副作用，同路径后续成功写入已覆盖，
不能因此判未验证。修复：失败写入后只要同一路径有更晚的成功写入，就按“已覆盖”处理；
失败步骤仍保留在 `results` 和理由里可见。回归 `check-verify` 新增两个用例（同路径覆盖、
不同路径仍算未验证）；全量 `verify` 1233/1233。

## 结果

真机任务：`f752f566-40a0-4dd0-adf4-a03ede70a6f6`（2 轮）。

| 轮次 | 报告状态 | 测试 | 改动 |
| --- | --- | --- | --- |
| 第 1 轮 | `partial` | `failed`、退出码 1 | `README.md` |
| 第 2 轮 | `completed` | `passed`、退出码 0 | `README.md`、`src/calc.js` |

| 项 | 结论 | 实际观察 |
| --- | --- | --- |
| 第一轮失败 | PASS | 停在 `awaiting_next_round`；`tests=failed`、退出码 1；`README.md` 已写 |
| 定向修复 | PASS | 同一 taskId 用「修正并复验」指令继续；权限仍是 `danger-full-access`；没有新建任务 |
| 复验通过 | PASS | 2 份报告；最终 `completed`、验收 `passed`、`tests=passed`、退出码 0 |
| 跨轮交付 | PASS | 目标物并集 `README.md`、`src/calc.js`，第一轮写的 README 没有丢 |
| 磁盘一致 | PASS | 应用外复跑 `npm test` 2/2 通过；`test/calc.test.js` 未被修改 |

证据：[result.json](../../evidence/long-task-t2-repair-20261209/result.json)（14 项检查全部通过）。

两次失败尝试保留在 `result-attempt1-auto-repair.json`：未关无人值守时自动修复轮无法
越过用户原话「不要改源码」，以及脚本缺少应用存活性检查导致空等；均不属于产品通过。

## 剩余缺口

- 目标修订重绑定仍待合适场景。
- 两小时无人值守终验继续暂缓。
