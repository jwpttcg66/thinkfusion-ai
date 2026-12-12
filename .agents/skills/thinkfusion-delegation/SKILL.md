---
name: thinkfusion-delegation
description: 将完整任务委派给 ThinkFusion 的外部 MCP Server，由 ThinkFusion 独立执行，Codex 只负责提交、长等待和终态验收。Use when the user asks to delegate a task to ThinkFusion, let ThinkFusion work independently, wait for ThinkFusion completion, or resume/report a ThinkFusion task.
---

# ThinkFusion 委派

Codex 是委派方和验收方；ThinkFusion 是执行方。不要在 Codex 里重复执行同一条任务，也不要在 ThinkFusion 运行期间并发修改同一工作区。

## 前置条件

- ThinkFusion 桌面正在运行，外部 MCP 入口已生成。
- 工具可能显示为 `thinkfusion_submit_task`，也可能带客户端前缀，例如 `mcp__thinkfusion__thinkfusion_submit_task`；使用当前实际暴露的名称。
- 工具不可用时，说明需要重启 Codex 或启动 ThinkFusion，不要用 shell 伪造 MCP 调用。

## 1. 定义任务

提交前明确：

- 目标、验收标准和禁止事项
- 工作区绝对路径 `workspaceRoot`
- 权限：默认 `read-only`；只有用户明确要求改动时才用 `workspace-write`
- 用户指定的已导入技能 `skillIds`
- 唯一幂等键 `idempotencyKey`，例如 `codex-<用途>-<时间戳>`

任务描述要让 ThinkFusion 能独立完成，不要要求它每个中间步骤都回来确认。用户的问题原样放入主体，不添加人设或流程话术。

## 2. 提交

调用 `thinkfusion_submit_task`，记录返回的 `task.taskId`。

- 同一任务超时或重试时继续使用同一个 `taskId`，不要重新提交。
- 如果 `idempotentReplay=true`，说明相同请求已存在，继续用返回的 `taskId` 等待。
- 不要申请 `danger-full-access`。

## 3. 等待

用 `thinkfusion_wait_task` 长等待：

- 第一次 `afterSequence` 传 `0`
- 之后传上次返回的 `nextCursor`
- `timeoutMs` 固定使用 `300000`
- 同一时间只保留一个等待调用
- 不用 `get_task` 做短间隔轮询，不反复调用 `list_events`

返回后按 `task.status` 判断：

- `completed` / `failed` / `cancelled`：终态，停止等待
- `timedOut=true`：正常超时，继续用同一 `taskId` 再等一轮
- 有新事件但不是终态：带上新游标继续等待

ThinkFusion 不会主动推送完成通知；这里的长等待就是“等待回调”的替代。不要在等待期间输出中间事件摘要。

## 4. 用户接管

如果用户说“先这样”“晚点再看”或发来新指令：

- 不要取消 ThinkFusion 任务，除非用户明确要求取消
- 记录 `taskId` 和最后 `nextCursor`
- 立即停止当前等待，不空转
- 下次用户要求继续时，用 `get_task` 读取状态；需要等待时再用 `wait_task`

Codex 结束会话不会停止 ThinkFusion 任务；只要桌面应用仍运行，任务会继续执行。

## 5. 验收

只在终态后读取：

- `thinkfusion_get_report`
- `thinkfusion_list_deliverables`

`completed` 不等于结果可信。检查实际文件、测试结果和证据是否满足验收标准。

失败或取消时如实报告，不自动重试，不把超时当成失败。

最终只汇报一次：

- `taskId`
- 最终状态
- 改动或交付文件
- 验证结果
- 未完成项或风险
