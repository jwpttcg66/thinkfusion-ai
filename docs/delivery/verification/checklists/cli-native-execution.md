# CLI 源端独立执行验收清单

本清单定义验收要求，**不是已通过记录**。状态只由 [STATUS](../../STATUS.md) 维护。
依据：[ADR 0021](../../../adr/0021-cli-source-native-execution.md)、
[工具循环架构 §8.2](../../../architecture/TOOL-LOOP-FINAL-ARCHITECTURE.md#82-cli-软件源)、
[AGENTS.md §6.3 裁决段](../../../../AGENTS.md)、
[实施计划书](../../plans/active/QODER-DIRECT-DELEGATION.md)。

## 1. 证据要求

每项记录：CLI 版本、权限档、工作目录、task/run/round/attempt 关联、启动 argv（脱敏）、
真实输出、退出码/信号、工作区 diff、耗时。不能只写「已通过」。

- 源端执行不建 ThinkFusion MCP 桥：执行期不得出现 `--mcp-config` 私桥参数，不得有逐工具回调。
- 事件只来自真实观测；拿不到的类型标未知，不用日志或模型摘要补造。
- 能力记录必须绑定 `(cliId, capability, version, os, fingerprint)`；改参数或升级版本自动降级。
- 夹具（临时仓库、假 CLI）只证明契约，不标 `LIVE_TESTED`。

## 2. 启动门禁（A）

| 编号 | 场景 | 必须断言 | 方式 |
| --- | --- | --- | --- |
| A01 | 没有 `nativeExecution` 配置 | 启动前拒绝，提示走应用执行；不猜测参数 | 单测 |
| A02 | 能力记录缺失/版本变化/参数改动 | 拒绝启动，不换源、不降级到更宽权限 | 单测 |
| A03 | 权限档没有实测参数（如 Qoder read-only） | 拒绝该档；不拿 `accept_edits` 顶替 | 单测 |
| A04 | 子任务权限超过父任务上限 | 拒绝启动 | 单测 |
| A05 | 相对工作目录或不存在的目录 | 拒绝启动 | 单测 |
| A06 | 同一工作目录已有源端执行 | 拒绝并发写入 | 单测 |
| A07 | `verification` 开关被生产调用使用 | 守卫失败（只允许验证流程） | 源码守卫 |
| A08 | 只在一个权限档验证过 | 记录按 `(capability, preset)` 绑定；另一档缺记录即拒绝，不复用 | 单测 |
| A09 | `danger-full-access` | 可以直接运行，但界面与 `cli.process.start` 事件必须明示「可访问工作区外资源」，不得写成已隔离 | 单测 + 界面 |

## 2.1 隔离（A10–A12）

| 编号 | 场景 | 必须断言 | 方式 |
| --- | --- | --- | --- |
| A10 | `workspace-write` 允许的动作 | 工作区内写文件成功，diff 包含该文件 | 真机 |
| A11 | `workspace-write` 越界写入 | 工作区外探针文件不存在，且事件里有「尝试 + 拒绝」；只凭文件不存在不算 | 真机 |
| A12 | `read-only` | 工作区内写入被拒；不能拿 `accept_edits` 顶替 | 真机 |
| A13 | OS 级沙箱不可用 | 记录真实错误（如 `sandbox_apply: Operation not permitted`），边界机制写 `cli-permission-mode`，不宣称沙箱 | 真机 + 证据 |

## 3. 执行与事件（B）

| 编号 | 场景 | 必须断言 | 方式 |
| --- | --- | --- | --- |
| B01 | CLI 用内置工具写文件 | 退出码 0；`changedPaths` 由应用快照算出，包含该文件 | 真机 + 单测 |
| B02 | 原生 stream-json 含 tool_use/tool_result | 记录工具名、输入与真实结果；无结果时不补造 | 单测 + 真机 |
| B03 | 事件序列 | `cli.process.start → tool.call/result → session → workspace.changed → evidence → exit` 齐全 | 单测 |
| B04 | 无工具事件或纯文本格式 | 不生成假工具事件；显示「未提供」 | 单测 |
| B05 | 事件写入失败 | 不影响真实执行（旁路） | 代码审查 |
| B06 | 主会话/时间线 | 用户能看到进程、真实工具、diff、退出；未知项标未知 | 单测 + 界面 |

## 4. 取消、超时与预算（C）

| 编号 | 场景 | 必须断言 | 方式 |
| --- | --- | --- | --- |
| C01 | 运行中取消 | `cancelled=true`；进程组在宽限内退出；目录占用释放 | 真机 + 单测 |
| C02 | 超时 | `timedOut=true`、`cancelled=false`；不当作完成 | 单测 |
| C03 | 取消后迟到输出 | 只记事实，不触发新写入、不改终态 | 代码审查 |
| C04 | 工具调用超预算 | 停止本次尝试并记日志，不静默继续 | 单测 |

## 5. 验收与恢复（D）

| 编号 | 场景 | 必须断言 | 方式 |
| --- | --- | --- | --- |
| D01 | CLI 改了代码但无退出码级测试证据 | 判定未验证，不用 CLI 自报「完成」顶上；CLI 的 shell 工具事件按命令原文折 `shell.run`（`source='cli-tool'`），有事件才算跑过 | `verifyExecution` 回归 + `check-cli-native-execution.mjs` |
| D02 | 真实任务报告 | 工具调用与进程事实都进报告；`usedCliBridge=false` | 单测 + 真机 |
| D03 | 同源续跑 | 第二次运行回报同一 session id；配置根按 taskId 稳定 | 真机 |
| D04 | 会话不可核对 | 进入中断态，不自动重放有副作用动作 | 代码审查 + 单测 |
| D05 | 第二轮执行模式 | 沿用第一轮锁定的模式；源端能力失效时中断，不改走 MCP 桥、不静默降级 | 单测 + 真机 |
| D06 | 检查点条件变化 | 源/模式/目录/权限档/指纹/版本任一不符：不沿用 session id，留日志说明不自动重放 | 单测 |
| D07 | 只写文档/数据（`note.txt`、`result.md`）且计划没声明检查 | 应用在进程结束后回读改动文件（内容指纹）即为交付证据，**一轮收尾**；不得因为「没有构建/测试/运行断言」再开一轮 | 单测 + `verifyExecution` 回归 + 界面真机 |
| D08 | 改了源码但只被回读 | 仍判未验证（回读源码不等于能编译/运行）；应用侧指纹只对非代码交付作证 | 单测 |

## 6. 开放条件

一个源只有在以下五项都有真实记录后才开放源端执行，缺一项该源继续走应用执行：

1. `native-execution(preset)`：该权限档真实跑通；
2. `isolation(preset)`：`read-only` / `workspace-write` 必须证明「允许的动作生效、工作区外写入
   被拒」；`danger-full-access` 不要求该项，但界面与事件必须明示「无文件系统边界、可访问工作区外
   资源」；
3. `events`：原生事件能读到工具调用或会话；
4. `cancel`：运行中取消后进程组收敛；
5. `session-resume`：同源续跑回报同一会话 id（未验证时不传 resume，不假装续跑）。

记录绑定 `(cliId, capability, version, os, preset, fingerprint)`；一份记录不能跨版本、跨参数或
跨权限档复用。未通过时 UI 与日志必须写明原因，不允许静默切换到 MCP 桥以外的路径，也不允许
放宽权限档。

某档在 CLI 帮助里找不到可核对的启动参数时，该档**不开放**，也不拿相近档顶替：Qoder 目前只有
`workspace-write`（`--permission-mode accept_edits`）与 `danger-full-access`
（`--permission-mode bypass_permissions`）两档实测参数，`read-only` 直接拒绝启动并写明原因。
