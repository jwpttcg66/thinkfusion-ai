# CLI 软件源独立执行与任务委派实施计划书

日期：2026-12-04。状态：**CLI-00～CLI-02 / CLI-05 已实现，CLI-04 已补齐产品入口，CLI-06 完成
CLI 层与应用内真机（含多步任务）；CLI-03 Claude 仍未开放**。本书记录选定方向、生产启用门禁、
工作包和验收办法；逐项状态只写 [STATUS](../../STATUS.md)。

设计依据：[工具循环架构 §8.2](../../../architecture/TOOL-LOOP-FINAL-ARCHITECTURE.md#82-cli-软件源)、
[ADR 0021](../../../adr/0021-cli-source-native-execution.md)、
[ADR 0007](../../../adr/0007-config-driven-cli-adapter.md)、
[模型与工具交互强制标准](../../../spec/MODEL-TOOL-INTERACTION-STANDARD.md)、
[AGENTS.md §6.3](../../../../AGENTS.md)。

## 0. 文档地位与执行顺序

本计划是「CLI 源端独立执行」的唯一实施依据，替代本书 2026-12-04 之前的草稿口径。

顺序是硬约束：

1. **CLI-00 文档与授权裁决（文档部分已完成）**：本计划、ADR 0021、索引、STATUS、§6.3、
   强制标准 §4、架构书 §8.2 全部对齐，授权边界按方案 A 生效；
2. **CLI-01 契约与守卫先行（已完成）**：能力记录、事件语义、静态守卫与失败用例先写；
3. **CLI-02～CLI-04 代码实现（CLI-02 已完成；CLI-03 未开放；CLI-04 执行器侧完成）**：
   共用执行器、主链接线、第二源、子任务；
4. **CLI-05 文档收口（已完成）**：验收清单、能力说明、STATUS 更新；
5. **CLI-06 真机与切换（已完成 CLI 层与应用内）**：只有以上全部完成、类型检查与纯回归通过后，
   才允许真机验证。应用内多步任务暴露过「9 轮空转」，已按 §5 的修复条目处理。

**在 CLI-00～CLI-05 全部完成前，不启动本计划的真机验证，也不把任何原型结果标为 `VERIFIED`。**
这不是「先跑起来再说」的计划；提前真机只会把未定契约固化成偶然实现。

## 1. 目标、非目标与交付边界

### 1.1 目标

- CLI 软件源具备**源端独立执行**能力：CLI 自己运行工具循环、维护原生会话，执行期间不回调
  ThinkFusion 的 MCP 或 HTTP 服务。
- ThinkFusion 负责选源、授权、进程管理、事件采集、变更收集、证据与验收。
- 工程任务、会话转交、恢复、子 Agent 委派共用**同一个执行入口**。
- Qoder 先验证完整链路；Claude CLI 验证同一契约的通用性；未来 OpenCLI 按同一契约接入。
- 现有应用执行（私有 MCP 桥）保留为已实现能力，不作为源端执行的隐藏 fallback。

### 1.2 非目标

- 不恢复模型编写的执行协议、整份 `AgentPlan` 或应用编译计划（ADR 0019 已删除）。
- 不建立 CLI 回调 ThinkFusion 的第二条工具通道。
- 不跨源切换、不因失败补源、不把网页源提升为执行者。
- 不建设独立调度服务、第二套 Cycle Engine 或 Intent Router。
- 不启动 ≥2 小时无人值守终验；长任务只验证多次工具反馈、暂停/恢复与中断核对。

## 2. 生产启用门禁：授权边界（CLI-00，已裁决）

### 2.1 裁决结论（2026-12-04，方案 A）

`AGENTS.md` §6.3 与强制标准 §4 原按单次工具授权表述，与「CLI 执行期间不回调」冲突。用户裁决：

| 路径 | 授权粒度 | 必须可验证 |
| --- | --- | --- |
| **应用执行**（本地模型、云端 API、网页源、子代理、CLI 经 MCP 桥） | 逐次校验与授权，不变 | 每次调用的 TaskGrant、参数、工作区、权限版本 |
| **CLI 源端执行**（本计划新增） | 任务级：执行前一次性批准范围、权限档、工作树、期限、预算 | 宿主隔离真实生效、进程组取消收敛、真实证据回收 |

两条规则并行，不能互相顶替：源端执行的任务级授权**不会**放宽应用执行；越出已批准范围、
权限档或工作树仍须停下询问。已同步到 §6.3 裁决段、强制标准 §4、架构书 §8.2、ADR 0021。

### 2.2 生产启用的实测条件

授权已裁决，剩下的是证据条件，任一项不通过则该源不开放源端执行：

- **宿主隔离**：进程及子进程不能越出工作树与授权目录，且这一约束由真实进程环境强制，
  不是应用侧事后比对或 CLI 自述。
- **取消**：杀进程组并等待真实收敛；无法确认收敛时显示未知，不宣告已停止。
- **证据回收**：退出码、stdout/stderr、原生事件、工作区 diff、测试与交付路径可归集，
  交给 `verifyExecution` / `assessExecutionCompletion`；缺失事件记未知，不补造。

不满足时只能走已声明的应用执行（MCP 桥），不得静默降级、换源或改用更宽权限模式。

### 2.3 CLI-00 出口

- ADR 0021、本计划、架构书 §8.2、ADR 0007 后续演进、§6.3、强制标准 §4 表述一致；
- §6.3 与强制标准 §4 已按方案 A 改完，不再保留「待裁决」字样；
- 计划索引、ADR 索引、STATUS 更新为 `DESIGN / PLANNED`；
- 文档链接检查通过。

## 3. 共用边界与对象

### 3.1 职责表

| 层 | 持有 | 不持有 |
| --- | --- | --- |
| 工程入口 / 会话协调 | 用户原话、选源、模式、任务身份、轮次 | 不解析 CLI 正文为工具指令 |
| **共用执行器（新增）** | `taskId`/`runId`/`attempt`、进程组、超时、取消、环境、配置根、事件归一化、变更收集、检查点 | 不实现工具、不替代验收 |
| 源配置（0007 配置驱动） | 可执行文件、版本探测、启动/续跑参数、隔离配置、权限参数、事件映射 | 不持有任务状态、不写证据 |
| 验收 / 决策 | `verifyExecution`、`assessExecutionCompletion`、交付并集、未解决风险 | 不采信 CLI 自报完成 |
| Journal / Checkpoint | 真实事件、调用与结果关联、恢复引用 | 不保存第二份可执行计划 |

### 3.2 对象

| 对象 | 含义 | 边界 |
| --- | --- | --- |
| `CliDelegation` | 一次任务级委派：任务、源、模式、权限档、工作树、期限、预算 | 应用生成；用户批准 |
| `CliAttempt` | 一次进程尝试：`attemptId`、源版本、argv 摘要、开始/结束 | 重跑另记，不覆盖旧尝试 |
| `CliProcess` | 真实进程组：pid、pgid、超时、取消、退出码/信号 | 取消杀整组并等待收敛 |
| `CliEvent` | 归一化后的原生事件：会话、工具调用/结果、正文、stderr、退出 | 缺字段标未知，不补造 |
| `WorkspaceChange` | 运行前后工作区 diff、新增/修改/删除路径 | 由应用快照计算，不抄 CLI 自报 |
| `CliEvidence` | 退出码、stdout/stderr、测试/诊断、交付路径 | 进入既有证据与报告 |
| `CliCheckpoint` | 源 ID、模式、session ID、工作目录、配置根、已完成/待处理 | 恢复只认可核对连续性的会话 |

## 4. 契约

### 4.1 能力注册

CLI 源的能力不再只有一个 `headless` 布尔。每个能力绑定
`(cliId, capability, version, os, fingerprint)`，记录实测结果：

- `text-answer`：纯文本回答（现有 `answerArgs` 路径）；
- `native-execution`：源端工具循环（新增）；
- `session-resume`：原生会话续跑（`resumeArgs` / `newSessionArgs`）；
- `cancel`：进程组取消并收敛（新增验证项）；
- `events`：可观测的原生事件格式（`stream-json` 等），缺失即未知。

能力未验证的组合在启动前拒绝；升级版本或改参数自动降级，沿用
[`cli-capabilities.ts`](../../../../desktop-agent-macos/src/main/cli-capabilities.ts) 的指纹机制，
不新增「永远 verified」的常量。

### 4.2 执行器接口

共用执行器是唯一入口，工程任务与子任务都调用它：

```ts
interface CliExecutionRequest {
  taskId: string;
  runId: string;
  attemptId: string;
  cliId: string;
  mode: 'implementation' | 'analysis' | 'plan';
  question: string;              // 用户原话或父任务委派说明，不套角色话术
  rootDir: string;               // 已授权工作树/目录
  permissionPreset: PermissionPreset;
  timeoutMs: number;
  budget: { maxModelCalls?: number; maxToolCalls?: number; wallClockMs: number };
  resumeSessionId?: string;      // 仅在连续性可核对时传入
  parentTaskId?: string;         // 子任务
}

interface CliExecutionResult {
  attemptId: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
  text: string;                  // 最终正文（脱敏）
  sessionId?: string;            // 原生会话 id
  events: CliEvent[];            // 归一化事件；缺失类型不补
  changedPaths: string[];
  stdoutTail: string;
  stderrTail: string;
  usage: { modelCalls: number | null; toolCalls: number | null; tokens: number | null };
  errorClassification: CliErrorClassification | null;
}
```

执行器内部步骤固定为：

1. 校验能力记录、权限档、工作目录、预算与期限；
2. 绑定身份，准备任务级配置根与环境白名单；
3. `spawn` 独立进程组；不建 MCP 桥、不注入工具控制协议；
4. 持续采集 stdout/stderr 与原生事件，按行归一化，落 Journal；
5. 超时/取消先停派发，再杀进程组，等待真实退出；
6. 进程退出后计算工作区 diff、收集测试/诊断与交付路径；
7. 交验收逻辑；进程退出不等于任务完成。

### 4.3 事件语义

至少归一化以下事件，字段缺失时保留 `unknown`：

- `cli.process.start`：attempt、源、版本、argv 摘要（脱敏）；
- `cli.stdout` / `cli.stderr`：增量与累计尾部；
- `cli.tool.call` / `cli.tool.result`：仅当源的原生事件能提供工具名与结果时；
  内部模型调用与逐 token 流无法获得时，不生成假事件；
- `cli.session`：会话 id 的首次出现与恢复绑定；
- `cli.process.exit`：退出码/信号、超时、取消、耗时；
- `cli.workspace.changed`：diff 路径与来源（快照，不是 CLI 自报）；
- `cli.evidence`：测试、诊断、交付路径。

事件保留 `taskId`/`runId`/`attemptId`/`sequence`/来源关联，投影到主会话与流程观察；
不能用模型摘要替代原始事件。

### 4.4 权限、隔离与网络

- 每个任务独立 worktree 或授权目录；工作树承担变更隔离，不把「隔离」说成沙箱。
- 任务级配置根：只复制认证与必要设置，不加载用户级 plugins/hooks/mcpServers
  （沿用 `cli-session-isolation.ts`）。
- 环境变量白名单沿用 `CliAgentConfig.envAllowlist`，不注入无关凭据。
- 权限档映射必须逐源实测：`read-only` 不追加写权限参数；`workspace-write` 用已验证参数；
  `danger-full-access` 仅在用户明确选择时使用，且仍以工作树与进程边界为准。
- 网络访问属于实际进程环境；若无法约束，在能力记录中写明，不宣称已隔离。
- 符号链接、Git 元数据、任务目录外读写、子进程逃逸必须逐项验证（CLI-01）。

### 4.5 预算、超时与取消

- 进程超时与任务预算分开：进程超时只结束当前尝试，任务预算由应用累计。
- CLI 无法回报的用量记 `null`（未知），不当作 0；无法强制执行的预算组合在启动前拒绝。
- 相同任务不允许并发两个 CLI 进程写同一工作目录；重复启动直接拒绝。
- 取消：先停止新派发，再 `SIGTERM` 进程组，宽限后 `SIGKILL`，等待真实退出；
  UI 不能先显示「已取消」。
- 取消后迟到的输出只存事实，不触发新写入或把终态拖回执行。

### 4.6 恢复与中断

恢复必须同时核对：源 ID、执行模式、原生 session ID、工作目录、配置根、权限版本、
已完成/待处理调用与文件版本。任一项不符即进入 `interrupted`，由用户选择新尝试；
不自动重放，不凭一个 sessionId 声称可安全续跑。旧 MCP 会话固定原模式，不跨模式续跑。

### 4.7 子 Agent 委派

父任务通过同一执行器提交单项委派：任务说明、允许范围、期限、预算、权限上限。
子任务绑定独立会话与工作目录；权限上限继承父任务且只能收窄；父任务取消传播到子进程；
子任务结果回到父任务，由父任务按真实证据验收，不能由子任务自报完成。

## 5. 工作包

### 实施状态（截至 2026-12-04）

| 工作包 | 状态 | 依据 |
| --- | --- | --- |
| CLI-00 | `DONE` | 文档与授权规则一致，链接检查通过 |
| CLI-01 | `IMPLEMENTED / TESTED` | 能力记录多维化；`check-cli-native-execution.mjs` 21 项进 `verify` |
| CLI-02 | `IMPLEMENTED / TESTED / LIVE_TESTED` | `cli-native-executor.ts` + `native-task-runner` 分流；真实 Qoder 1.1.105 写文件与 diff 通过；应用内真实任务也走源端（argv 无 `--mcp-config`） |
| CLI-03 | `NOT OPENED` | 参数已按 `claude --help` 核对；无真机记录，启动前拒绝 |
| CLI-04 | `IMPLEMENTED / TESTED` | 执行器支持父任务权限上限与取消传播；产品侧有「派 CLI 子任务」入口（`task:delegate-cli`），结果回父任务并按真实证据验收 |
| CLI-05 | `IMPLEMENTED / TESTED / LIVE_TESTED` | `cli.*` 事件进时间线与对话页；设置页「验证源端执行」；清单已建 |
| CLI-06 | `LIVE_TESTED` | [能力证据](../../verification/evidence/cli-native-execution-20261204/qoder-SUMMARY.md)：四项能力真实通过；[界面证据](../../verification/evidence/cli-native-execution-20261204/ui-SUMMARY.md)：真实应用内任务跑通（含 `--resume` 续跑与界面可见性）；[多步任务](../../verification/evidence/cli-native-execution-20261204/real-task/ui-SUMMARY.md)：修复 9 轮空转后 **1 轮**、`completed` |

**合并 main 后的复验（2026-12-04）**：合并 FV-01～FV-06 后同一任务从 1 轮涨回 3 轮。
FV-02 的「检查证据必须晚于最后一次相关修改」把整轮 diff（跑完才算出来）当成了一次
新的写入，同轮运行证据一律判过期；加上跑完之后写 `result.md` 也会让运行作废。
修复后整轮汇总排最前、只有源码写入否定同轮运行，复验 **1 轮**、`needsFix=false`。

**已修复的缺陷（2026-12-04，真机暴露）**：CLI 的 shell 调用被折成 `agent.exec`，
证据口径读不出 `run`，`node hello.js` 不算验证过；同时每个工具步骤都在账本里留
一条没有退出码的假命令。评审因此每轮都判「外部 Agent 改了文件但没有运行断言 /
命令没有退出码」，`needsFix=true` 继续开轮，同一任务跑了 9 轮、最后停在
`report_pending`。改为按命令原文折 `shell.run`（带退出码与 `source='cli-tool'`）、
工具调用型 `agent.exec` 不再产生命令证据，同一任务降到 1 轮。详见
[STATUS](../../STATUS.md) 的「本次顺带修正的三个缺陷」。

### 复核缺口补齐（2026-12-04 下午）

复核指出三点，均已落地并有守卫或真机记录：

1. **隔离按权限档验证。** 能力记录增加 `preset` 维度，指纹把它折进去；探针逐档验证
   「允许的动作生效 + 工作区外写入被拒」，且只有「有指向该路径的工具调用 + 拒绝结果 +
   探针文件不存在」才写 `isolation`。本机 macOS 26 的 `sandbox-exec` 被系统拒绝
   （`sandbox_apply: Operation not permitted`），边界机制记 `cli-permission-mode`，不宣称沙箱。
   真机：`workspace-write` 区内写入 allowed、区外 refused；`danger-full-access` 按用户裁决
   可直接运行，界面与事件明示「无文件系统边界、可访问工作区外资源」。证据见
   [qoder-SUMMARY](../../verification/evidence/cli-native-execution-20261204/qoder-SUMMARY.md)
   的「逐权限档隔离结论」。
2. **执行模式随会话锁定。** `AgentTask.nativeExecutionMode` 第一轮确定后沿用；源端能力失效时抛
   `ExecutionModeLockedError` 进 `interrupted`，不改走 MCP 桥。检查点增加
   `cliId / mode / cwd / permissionPreset / version / fingerprint`，恢复前逐项核对，
   不符就不沿用原 session，并留日志说明不自动重放。
3. **子任务委派产品闭环。** 任务头「派 CLI 子任务」→ `task:delegate-cli` → 共用执行器
   （独立 taskId/会话、权限上限、父取消传播）→ 结果回父任务，由 `verifyExecution` 给结论；
   子任务自报「完成」不改变验收。真机样本：既有 Node 小仓库里修 `add` 的 bug、运行既有
   `node test.js`、写 `result.md`，父任务验收通过。证据见 `qoder-delegation-SUMMARY.md`。

**真机结论（2026-12-04 下午）**：同一子任务在 `workspace-write` 下改完代码后 `node test.js`
被拒绝（`accept_edits` 只批文件编辑，Bash 无审批面即自动拒绝），验收因此不通过；改用
`danger-full-access` 后测试真实跑通、验收通过。两者都不是模型自报，而是工具事件与退出码。

### 多轮验证排查（2026-12-04 晚）

用户指出同一任务跑了 2 轮，逐事件核对如下：

- 第 1 轮：CLI `Write` 写 `note.txt` → `cli.workspace.changed`（git 差集）→
  `verification.verified=false`，理由「外部 Agent 改了 1 个文件，但没有独立的构建 / 测试 /
  运行断言或诊断」→ `review.ready needsFix=true` → `REPAIR`；
- 第 2 轮：CLI 只 `Read` 了一遍 `note.txt`，本轮无写操作 → 验证按「无需验证」通过 →
  `COMPLETE`。

根因：非代码交付的验收证据只认「模型自己回读」，而 CLI 源端写完即退出、不会回读自己的文件；
应用侧虽然有 `git status` 差集与内容指纹，却没把它当证据交给 `verifyExecution`。于是纯文档
交付永远凑不出「独立检查」，每轮都被判未验证。

修复：`cli-native-executor` 在进程结束后对改动路径算内容指纹（`changedSha256`），随
`cli.evidence`/报告进验证层；`verifyExecution` 把它当作**应用侧回读**，只对非代码交付作证
（源码回读仍不算验证）。另外把「改动路径来自 git 差集」「本轮无写操作」「回读通过」这类
事实说明从待修理由里摘出来（`blockingReasons`），不再拿它开修复轮。

真机复验：同一提示词 **1 轮**、`needsFix=false`、`COMPLETE`，报告里写明「应用已在执行结束后
回读 1 个文件（内容与写入一致）」。证据见 [界面证据](../../verification/evidence/cli-native-execution-20261204/ui-SUMMARY.md)
的 `single-round-doc-delivery`。遗留：如果某轮改动确实无法被验证（如只删文件），修复轮若没有
产生新证据，收尾仍会按「无写操作、无需验证」通过——这一步的处置（停住问用户还是标记未验证
交付）需要产品裁决，本轮不动。

### CLI-00 文档、索引与授权裁决

**改动**

- 新增 ADR 0021，更新 ADR 0007「后续架构演进」指向本计划与 ADR 0021；
- 本计划重写为当前版本；架构书 §8.2 已由 main@858db6d 提供，不再改语义；
- 更新 `docs/adr/README.md`、`docs/delivery/plans/README.md`、`docs/delivery/STATUS.md`；
- 按用户裁决（方案 A）修改 `AGENTS.md` §6.3、强制标准 §4、架构书 §8.2 的授权口径。

**验收**

- 六处对「谁执行、授权粒度、证据来源、旧链删除」的表述一致；
- 所有相对链接有效；STATUS 标 `DESIGN / PLANNED`，不写实现或验证完成；
- §6.3 / 强制标准 §4 已生效，没有「待确认」残留；未完成前不进入 CLI-02 的生产接线。

### CLI-01 契约、能力记录与守卫

**改动**

- `src/shared/cli-agents.ts`：增加 `nativeExecution` 配置（启动/续跑参数、事件格式、
  权限参数集、配置根、网络说明）；不把 Qoder/Claude 品牌分支写进执行器。
- `src/main/cli-capabilities.ts`：能力维度从单一 `headless` 扩展为
  `text-answer` / `native-execution` / `session-resume` / `cancel` / `events`，指纹覆盖新参数。
- 新增 `src/shared/cli-events.ts`：归一化事件类型与字段（应用内部类型，不是模型输出协议）。
- 新增 `scripts/check-cli-native-execution.mjs`：负向用例——未验证能力拒绝启动、
  无 worktree 拒绝写模式、预算不可强制拒绝、非授权路径拒绝、事件缺字段标未知。
- 守卫进入 `verify`；先写失败用例，再实现。

**验收**

- 能力记录随版本/参数变化自动失效；
- 事件类型不泄漏系统身份给模型；CLI 正文不能被解析成工具指令；
- 旧 MCP 桥路径不受影响。

### CLI-02 Qoder 源端执行与主链接线

**改动**

- `src/main/execution/` 新增共用执行器（建议 `cli-native-executor.ts`）：
  进程组、超时、取消、事件归一化、工作区快照、检查点、结果。
- `src/main/execution/native-task-runner.ts`：`sourceType === 'cli'` 时不再
  `startCliToolBridge`，改调执行器；`usedCliBridge` 语义改为「是否走应用桥」，
  CLI 源端执行为 `false`。
- `src/main/execution/cli-answer-agent.ts`：保留 `runCliToolSession`（MCP 桥）作为已实现
  路径；新增源端执行方法，按能力选择，不静默回退。
- `src/main/index.ts`：接线执行器、取消、会话恢复与配置根。
- `src/main/orchestrator.ts`：`runNativeRound` 接受 CLI 执行结果（无 ToolGateway results），
  把真实事件、diff、退出码交 `finishNativeExecution` 与验收；不把 CLI 正文当工具结果。
- `src/main/cli-agents.ts`：Qoder 的 `nativeExecution` 参数只填实测值（headless、
  stream-json、权限模式、config-dir、session-id/resume）；未实测项留空并拒绝启动。

**测试**

- 纯回归：启动/退出/超时/取消/重复启动、事件归一化、diff 收集、预算拒绝、恢复绑定；
- 负向：无 worktree、越界路径、未验证能力、CLI 自报完成不改任务状态；
- 不依赖真实 CLI 的传输夹具覆盖解析与错误分类。

**停线**

- Qoder 无法在不回调的前提下提供可核对的工具事件或权限约束：停在原型，不开放生产；
- 进程组取消失败或留下子进程：先修生命周期，不进入验收。

### CLI-03 Claude CLI 兼容

**改动**

- `src/main/cli-agents.ts` 补 Claude 的 `nativeExecution` 配置：headless 参数、事件格式、
  权限模式、会话 id/恢复参数（以真实 `claude --help` 与实测为准，不凭品牌猜）。
- 事件映射所需的差异只留在源配置或最小的源解析适配，不按源名改共用执行器。
- 能力记录分别绑定 Qoder 与 Claude 的版本/参数。

**验收**

- 同一执行入口、同一权限语义、同一证据口径；argv、配置隔离和事件映射可不同；
- Claude 缺少某能力时点名拒绝，不回退 MCP 桥、不换源。

### CLI-04 子 Agent 委派

**改动**

- 父任务委派入口复用执行器；子任务独立 `taskId`/会话/工作目录；
- 权限上限继承并收窄；父取消传播；子任务结果由父任务验收。
- 首期只接单个 Qoder 子任务；禁止两个进程同时写同一工作目录。

**验收**

- 父任务中途取消、子任务部分失败、父子会话隔离、父任务可查看子任务真实证据；
- 子任务不能扩大父任务权限，不能绕过父任务验收。

### CLI-05 观测、UI 与证据收口

**改动**

- 主会话与流程观察消费 `cli.*` 事件：进程、真实工具事件（可得时）、diff、测试、交付；
- 缺失事件显示「未提供/未知」，不生成假调用或假流；
- 新增验收清单 `docs/delivery/verification/checklists/cli-native-execution.md`；
- 更新 STATUS 与能力说明。

**验收**

- 用户能看到 CLI 进程的真实输出、变更与验收结论；
- CLI 内部不可观测的模型调用/usage 明确标未知；
- 旧任务历史只读仍可查看，不因新事件语义丢数据。

### CLI-06 真机、对比与逐源开放

**前置**：CLI-00～CLI-05 全部完成；typecheck、纯回归、静态守卫通过；文档链接通过。
**在此之前不跑本计划真机。**

- 默认数据目录、当前选源、独立 worktree；Qoder 先跑：真实读→写→测→交付、
  同任务续跑、取消无残留、失败可查看部分产物。
- 对照现有 MCP 桥同任务：启动到首输出、首个工具结果、完成、验收耗时；记录中位数与范围；
  样本不足写限制。延迟收益不作承诺，以实测为准。
- 逐项核对：未创建 ThinkFusion MCP 桥、无逐工具回调、CLI 内置工具真实可用。
- Claude 跑同一套用例；OpenCLI 按同一契约测试，未通过不开放。
- 通过后逐源开放新任务；旧任务保留原模式；不做新旧混跑的长期开关。

**实测（2026-12-04，Qoder 1.1.105）**

已跑：

- 执行器层四项能力：写文件 + 应用快照 diff、`stream-json` 工具事件、运行中取消后进程组收敛、
  同 session 续跑；证据见 [qoder-SUMMARY](../../verification/evidence/cli-native-execution-20261204/qoder-SUMMARY.md)。
- 应用内端到端：真实应用、真实任务、单模型 `cli:qoder` 主导；argv 无 `--mcp-config`，
  出现 `Write` 工具调用与结果、`cli.workspace.changed`、`exit=0`；第二轮以 `--resume`
  续同一 session；对话页可见进程、工具、diff、退出与结论，页头工具计数与步骤一致。
  验收跑在**配置副本**上（`THINKFUSION_USER_DATA` 指向临时目录），核对了进程命令行
  指向副本、真身里没有本任务的 taskId 与探针目录。证据见
  [ui-SUMMARY](../../verification/evidence/cli-native-execution-20261204/ui-SUMMARY.md)。
- 应用内多步任务（2026-12-04 补）：同一模型跑「写 `hello.js` → 用 `node` 跑 → 写
  `result.md`」。**修复前 9 轮**、停在 `report_pending`，评审每轮都写「外部 Agent
  改了文件但没有运行断言 / 命令没有退出码」；修复（见 [STATUS](../../STATUS.md)）后 **1 轮**、5 次工具调用、
  `completed`，规则评审 `needsFix=false`，决策 `COMPLETE`。证据见
  [real-task](../../verification/evidence/cli-native-execution-20261204/real-task/ui-SUMMARY.md)。

未做，不写成已完成：

- 「改既有工程代码 → 跑测试 → 交付」样本：现有两个任务都是临时仓库里从零写文件，
  **没有**覆盖改一个已有代码库再跑它的测试；要补就补这种样本。
- 与 MCP 桥的耗时对照：没有采集，不给延迟结论。
- Claude 同一套用例：`NOT OPENED`。

## 6. 验收矩阵

| 维度 | 用例 | 证据 |
| --- | --- | --- |
| 启动 | 能力已验证/未验证、无 worktree、预算不可强制 | 事件、拒绝原因 |
| 执行 | 真实读写、测试、诊断、多轮工具反馈 | stdout/stderr、diff、退出码、测试输出 |
| 权限 | read-only / workspace-write / full、越界路径、子进程 | 权限参数、拒绝记录、工作区核对 |
| 取消 | 运行中取消、超时、重复启动 | 进程组回收、退出码/信号、收敛时间 |
| 恢复 | 同源续跑、会话缺失、目录/版本变化 | 绑定字段、连续性核对、`interrupted` |
| 委派 | 子任务成功/失败/父取消 | 父子关联、权限上限、父验收 |
| 观测 | 可得事件/不可得事件 | Journal、UI 显示「未知」 |
| 对照 | MCP 桥 vs 源端执行 | 时序、工具次数、交付质量 |

## 7. 文档修改清单

| 文档 | 修改 |
| --- | --- |
| `docs/adr/0021-cli-source-native-execution.md` | 新增决策记录 |
| `docs/adr/0007-config-driven-cli-adapter.md` | 后续演进指向 0021 与本计划 |
| `docs/adr/README.md` | 新增 0021 行 |
| `docs/delivery/plans/README.md` | 新增本计划条目 |
| `docs/delivery/plans/active/QODER-DIRECT-DELEGATION.md` | 本文件重写 |
| `docs/delivery/plans/active/TOOL-LOOP-HARD-REPLACEMENT.md` | TL-05 标注应用执行为已实现路径，源端执行由本计划接续 |
| `docs/delivery/STATUS.md` | 增加 `DESIGN / PLANNED` 段，不写实现 |
| `docs/delivery/verification/checklists/cli-native-execution.md` | CLI-05 新增 |
| `AGENTS.md` §6.3 | 已按方案 A 写入裁决段：应用执行逐次授权，CLI 源端执行按任务授权 |
| `docs/spec/MODEL-TOOL-INTERACTION-STANDARD.md` §1/§4/§6 | 已改授权口径，加「隔离/取消/证据回收」条件 |
| `docs/architecture/TOOL-LOOP-FINAL-ARCHITECTURE.md` §4/§8.2 | 已把「待裁决」改为两条并行规则，生产启用改等实测证据 |

## 8. 风险与停线条件

- **授权边界已裁决**：应用执行继续逐次授权，CLI 源端执行按任务授权；不得反过来用源端执行
  的粒度放宽其他路径，也不得「先放宽再补隔离验证」。
- **CLI 无法约束权限或子进程**：该权限档保持不可用，不用 `accept_edits` 或全权限静默替代。
- **事件不可观测**：如实标未知，不用日志猜测工具调用；不能因为「看起来完成了」就验收。
- **恢复连续性无法核对**：进入中断态，不自动重放有副作用的动作。
- **原型被当成生产**：STATUS 只标 `DESIGN / PLANNED`；真机前不写 `VERIFIED`。
- **旧链复活**：任何「CLI 回调 MCP」的新增通道、模型协议、整份计划编译都不得合入。

## 附录 A：授权边界的生效文本（2026-12-04 已裁决）

方案 A 已由用户确认，以下内容已写入规则文件，不再是草案；此处只保留摘要便于对照。

### A.1 `AGENTS.md` §6.3 裁决段

> **裁决：应用执行逐次授权，CLI 源端执行按任务授权（2026-12-04 用户裁决，方案 A）。**
> 经应用执行的工具调用继续逐次校验与授权；唯一例外是 ADR 0021 定义的 CLI 源端独立执行。
> 开放该能力必须具备：执行前一次性授权（范围、权限档、工作树、期限、预算）、可验证的宿主隔离、
> 可验证的取消、可验证的证据回收、可核对的恢复。任一条不满足，该源不得开放源端执行；
> 任务级授权不等于无限授权，越出已批准范围仍须停下询问。

### A.2 强制标准 §4 增补

> 应用执行逐次授权不变；CLI 源端执行按任务授权（`CliDelegation`），执行期间不回调。
> 开放前必须验证宿主隔离真实生效、进程组取消能收敛、结束后能回收真实证据并交既有验收。
> 任一项无法验证，该组合不得进入生产；不得静默降级、换源或改用更宽权限模式。

### A.3 架构书 §8.2 生产启用条件

> 授权边界为两条并行规则：应用执行逐次授权；CLI 源端执行按任务授权，但必须具备可验证的
> 宿主隔离、取消与证据回收。每个源分别通过隔离、事件、取消、恢复和真实交付验证后才开放。

三处文字与 ADR 0021「授权裁决」段一致；本计划第 2 章据此把门禁从「等裁决」改为「等实测证据」。

## 附录 B：现状与目标差异（代码级）

| 现状（main@858db6d） | 目标 |
| --- | --- |
| `native-task-runner.ts` 对 `sourceType === 'cli'` 建 `startCliToolBridge`，走 `ToolGateway` | CLI 源端执行不建桥，交共用执行器 |
| `cli-answer-agent.ts:runCliToolSession` 强制 `--mcp-config`，CLI 内置工具被关闭 | 源端执行使用 CLI 内置工具，应用只观测 |
| `cli-capabilities.ts` 只有 `headless` 一个能力维度 | 增加 `native-execution` / `session-resume` / `cancel` / `events` |
| `cli-agents.ts` 中 Claude 无 `toolSessionArgs` | 按实测补源端执行配置，未测不启用 |
| 子 Agent 走 `ExecutionPool.ask` / `SubAgent`，与工程任务入口不同 | 两者共用同一执行器 |
| 验收依赖 ToolGateway 的 `results` | 验收依赖真实进程事件、diff、测试与交付并集 |
