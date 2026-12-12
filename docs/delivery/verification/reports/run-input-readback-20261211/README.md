# 运行中插入指令 + 原生写文件的回读验证（2026-12-11）

## 问题

1. **任务运行中无法继续输入。** 界面在 `planning / executing / verifying` 直接禁用输入框
   （`disabled={submitting || busy || ...}`），共享路由对运行中状态一律返回 `busy`，
   主进程也没有接收入口。用户想在长任务中途补一句「顺便把 X 也做了」只能等，
   感觉就是「经常无法继续输入和中间插入」。
2. **核查经常不对。** 模型只做一次 `fs.writeFile`（纯 Markdown / 数据交付）时，
   应用没有自己回读文件；shell / CLI 有 `changedSha256`，原生写没有。于是验证判
   「改了文件，但没有任何成功的构建 / 运行 / 测试 / 诊断」，规则审核据此要求修复，
   白开一轮让模型写脚本自证。真机任务 `e1cb8849-…`（「画一个网吧部署电脑图，用md画」）
   第 1 轮写完 `网吧部署图.md` 就被判需修复，第 2 轮重做并写检查脚本才通过。

## 实现

### 运行中排队指令

- 共享路由新增 `queue-instruction`：`created / planning / executing / verifying` 都接受输入，
  提示「本轮结束后执行」；只有暂停 / 取消中的任务仍锁输入框。
- `AgentTask.pendingInstruction` 持久化一条排队指令，同一任务后写的替换先写的。
- 主进程 `orchestrator.queueInstruction` 只接受运行中的任务；落
  `task.instruction.queued` 事件与日志，界面据此显示「已排队 / 已替换」。
- 本轮收口后、自动收尾 / 停在待确认之前消费：用排队指令开新一轮（`user_continue`），
  问题以用户这句开头，上一轮缺口作为数据附后；消费时发
  `task.instruction.consumed` 并清空字段。取消任务时清掉排队指令。

### 原生写文件的回读验证

- `verifyExecution` 新增 `appReads` 选项：应用在本轮全部步骤结束后读改动文件、记真实 sha256，
  按「整轮之后」参与回读判定。
- 编排器 `collectAppReadback` 只读本轮 `WORKSPACE_WRITE_TOOLS` 落盘的目标；
  读不到、不是普通文件、超过 16 MB 的跳过，不补造指纹。
- 代码改动仍要求编译 / 测试：回读只对非代码交付算验证（原有判据不变）。

## 验证

- `check-task-continue`：运行中四种状态走 `queue-instruction`，不再返回 `busy`；
  非运行状态不允许排队。（26/26）
- `check-native-task-production`：运行中排队 → 第一轮照常完成 → 第二轮以排队指令开头
  （不重发原任务）→ 排队的文件真实落盘 → `pendingInstruction` 清空；
  停在 `report_pending` 时排队被明确拒绝。（7/7）
- `check-verify`：原生 `fs.writeFile` + 应用回读算已验证；源码回读仍不算验证。（新增 2 条）
- `check-repair-loop`：修复轮仍不重发原任务。（45/45）
- 全量 `npm run verify` 629/629；`typecheck` 通过。

真机（默认数据目录；`electron-vite dev` 带 CDP 启动；`opencode-go:deepseek-v4.1-flash`）：

- 非代码交付任务 `322a6338-56a2-43f7-b5bf-ac329cd89260`：只写 `wangba.md`，
  **1 轮** completed，`verified / fullyVerified = true`，理由写明
  「非代码交付：应用已在执行结束后回读 1 个文件（内容与写入一致）」，没有再开修复轮。
  证据：[readback.json](../../evidence/run-input-readback-20261211/readback.json)。
- 运行中排队任务 `67371ca7-4e6a-4153-add8-0738efd687e7`：第一轮执行时排队
  「再写 queued.txt，内容是 round2，并回读确认。」，**2 轮** completed；
  `first.txt = round1`、`queued.txt = round2`；第二轮 `requestText` 就是排队指令，
  没有重发原任务；`task.instruction.queued / consumed` 事件齐全，任务上的
  `pendingInstruction` 已清空。证据：[queue.json](../../evidence/run-input-readback-20261211/queue.json)。

## 边界

- 同一任务只保留一条排队指令；中途再写会替换尚未执行的那一条，并在回执里说明。
- 排队指令在本轮收口后执行，不打断当前步骤，也不改变当前步骤的授权。
- 回读只证明「盘上内容与写入一致」，不证明文档内容符合用户意图；代码仍必须编译 / 测试。
