# 外部记忆增强器只读契约

日期 2026-12-12
实现状态以 [`../delivery/STATUS.md`](../delivery/STATUS.md) 为准。

## 目标

为 GM05 定义一条可审计、candidate-only 的外部增强链路。Claude-Mem 等外部服务
可以观察宿主主动发送的已脱敏事件，或返回带来源的补充命中；内部
`memory.sqlite` 仍是唯一长期事实源。

本阶段没有 active 写入、system 注入、问题改写或执行证据生成能力。插件输出不会
自动成为 Memory 候选，更不会自动进入 active。首轮仅用于人工查看是否找到可追溯
的新线索；收益验证通过后才另立工单决定是否接 candidate。

## 边界

- 外部增强器通过插件清单引用一个已声明、必需的 MCP 连接。
- 该 MCP 连接必须只服务这个增强器；清单的 `dedicatedConnection: true` 只是声明，
  不能证明连接真的独占。宿主连接登记必须发放不可伪造的 lease：第二个增强器或普通
  MCP 复用同一 serverId 时明确失败；超时/关闭只释放自己的 lease 并断开自己持有的
  连接，不能断开其他调用方的共享连接。
- 观察与检索工具必须来自清单声明，并使用保守只读前缀：
  `search_` / `read_` / `get_` / `list_` / `observe_` / `health_`。
- 删除工具必须使用 `delete_` 前缀，只能由宿主显式 `forget(scope)` 触发。
- 项目和工作区必须逐项 opt-in；空 allowlist 不允许任何外发。
- WORKSPACE 的身份由 `workspaceId + projectId` 共同组成；关联项目也必须 opt-in，
  候选/命中不能仅凭相同 workspaceId 切换项目。
- GLOBAL 必须同时满足插件 `allowsGlobal` 与宿主 `globalOptIn`。
- 外发正文先过统一 `redactSecrets`；审计只记标识、范围、工具、计数、哈希和结果，
  不复制事件正文或插件输出。
- 候选不能携带 `status`、`memoryId`、`evidenceRefs`、`verified`、`system`、
  `question` 等宿主状态或执行证据字段。
- 候选的 `scopeHint`、命中的 `scope` 必须与本次事件/查询范围一致；任一条越界或
  携带宿主状态字段时整批按 `invalid-output` 拒绝，并计入熔断。
- 返回条数超过 `maxResults` 也整批拒绝，不能静默截断后接受前几条。
- 超时不自动重试；连续失败达到阈值后熔断，冷却期只允许一个半开探测。
- `close()` 先停止后续外发，再等待在途调用收敛并关闭传输；并发 `close()` 复用同一
  Promise。关闭后的 observe/search/health/forget 均返回 `closed`，不会重开连接，
  忽略 abort 的迟到结果也不会被接收。
- `deleteOnDisable: true` 时，`close()` 会在断开连接前清理本运行实例实际外发过的
  范围；没有外发过的范围不会删除。`externalDeletion: manual` 时仍须由宿主在外部服务
  手动清理。清理失败会让 close 审计为 `failed`，但连接仍保持关闭。
- 显式 `forget(scope)` 可在增强器停用、从 allowlist 移除或熔断时执行；它用于手动
  清理及关闭后的补充治理，不能重开已关闭连接，也不会重置数据面的熔断状态。
- 插件升级新增 `memoryEnhancer`，或扩大 GLOBAL、capabilities、工具、连接、超时、
  返回数、外发长度、保留期与删除策略时，必须重新做权限复核；缩小或移除不误报。

## 清单示例

```json
{
  "memoryEnhancer": {
    "schemaVersion": 1,
    "id": "claude-mem-observer",
    "name": "Claude-Mem Observer",
    "version": "1.0.0",
    "connectionId": "claude-mem",
    "capabilities": ["observe", "search"],
    "tools": {
      "health": "health_check",
      "observe": "observe_event",
      "search": "search_memory",
      "delete": "delete_scope"
    },
    "allowsGlobal": false,
    "dedicatedConnection": true,
    "timeoutMs": 3000,
    "maxResults": 10,
    "maxEventChars": 4000,
    "dataPolicy": {
      "retention": 30,
      "deleteOnDisable": true,
      "externalDeletion": "tool"
    }
  },
  "connections": [
    { "id": "claude-mem", "name": "Claude-Mem", "required": true }
  ],
  "permissions": {
    "mcpTools": ["health_check", "observe_event", "search_memory", "delete_scope"],
    "filesystem": "read-only"
  }
}
```

## 输出类型

- `observe` 返回 `MemoryEnhancerCandidate[]`，每项带 `sourceEventId`、
  `sourceRefs`、`scopeHint`、`reason`、`confidence`、`observedAt`；宿主补
  `origin: "external"` 与 `reviewOnly: true`。
- `search` 返回 `MemoryEnhancerHit[]`，每项带 `sourceMemoryId`、`sourceRef`、
  `provenance`、`sourceVersion`、`confidence`、`observedAt` 或 `validAt`；宿主补
  `origin: "external"` 与 `lookupOnly: true`。
- `health` 返回 `ok / degraded / unavailable` 与检查时间。
- `forget` 返回外部删除数量；若数据策略是 `manual`，宿主明确返回
  `unsupported`，不会伪造删除成功。

## 实现位置

- `src/shared/memory-enhancer.ts`：类型、清单收紧、范围规范化。
- `src/main/memory/enhancer.ts`：运行时、脱敏、输出校验、超时/熔断、MCP transport。
- `src/main/memory/enhancer.ts` 的 `McpMemoryEnhancerConnectionRegistry`：宿主级连接
  lease / 普通 MCP 占用登记。
- `src/main/memory/enhancer-host.ts`：生产宿主、配置文件解析、插件/连接复核、
  runtime 重建、终态报告 observe 旁路与关闭。
- `src/main/memory/service.ts`：`recordEnhancerAudit()` 写入既有 `memory_audit`。
- `src/shared/plugins.ts` 与 `src/main/plugins/store.ts`：可选
  `memoryEnhancer` 清单声明、安装校验与升级权限复核。
- `src/main/index.ts`：生产实例化与生命周期接线。

## 生产宿主接线（GM05）

- `MemoryEnhancerHost` 由主进程持有，配置文件为
  `app.getPath('userData')/memory-enhancers.json`。文件默认不存在，状态为
  `not-configured`，不连接外部服务、不读取记忆正文、零外发。
- 宿主启动、插件安装/启用/停用/升级/回滚/卸载以及 MCP 配置变化后执行同一轮复核；
  插件版本或配置签名变化先关闭旧 runtime 再重建。禁用插件、停用或缺失连接、
  权限待复核、allowlist 未命中、GLOBAL 未双开和 lease 冲突都只记录宿主状态，不启动。
- `McpMemoryEnhancerConnectionRegistry` 已作为同一个实例注入生产
  `McpClientManager`。普通 MCP 会话先登记 server 占用；增强器必须取得独占 lease；
  任一方向冲突都拒绝。普通 disconnect/配置修改不能终止增强器独占会话，增强器释放
  也只能断开自己持有的 lease。普通 `connect()` 在断开旧会话前先检查增强器占用，
  因此增强器处于 `connecting` 时也不会被普通连接抢先中断。增强器工具不进入普通
  MCP 的工具提示或主模型调用面。
- 任务报告 observe 只发生在终态报告落盘后，发送事件/任务/轮次/报告标识、作用域、
  状态、检查通过情况和变更文件数等非正文摘要；不发送用户原话、diff、工具输出或
  命令正文。没有配置、连接或服务时是纯旁路，内置召回与任务收口不受影响。
- 退出时先 `close()` 增强器宿主（停止新外发、收敛在途调用、按策略删除/释放 lease），
  再关闭记忆服务与 MCP，最后退出应用。关闭失败只记录审计，不阻止内置记忆和任务
  正常收口。
- 全局记忆页和「设置 → 插件 → 增强插件」页签都已接 `memory:enhancers:list` 与
  `memory:enhancers:save-config`：可查看插件名、能力、dataPolicy、当前配置和 runtime
  状态，编辑项目/工作区 allowlist、GLOBAL 双开关与熔断参数；保存后立即执行同一轮
  `reconcile()`。配置已启用但 runtime 未建立时显示 `error`，不再误报 `disabled`；
  `active` 只表示 runtime 已分配，不是外部健康。
- 候选复核界面和工程轨迹直达入口仍未做；未把插件候选映射到内部
  `CandidateInput`。当前阶段明确禁止自动映射。
- 没有连接真实 Claude-Mem，也没有部署、账号、外发域名、真实数据流、保留/删除核对
  或同题收益对照。宿主接线和自动化通过不等于外部增强有效。

## 验证

```bash
npm run test:memory-enhancer
```

该套件覆盖清单收紧、脱敏、项目/工作区/GLOBAL 隔离、脏输出拒绝、超时、熔断、
关闭、并发 close、连接 lease 冲突/释放、升级权限复核、治理删除、MCP read/write
适配、生产宿主配置/权限/连接复核、插件/连接生命周期重建、报告旁路字段和关闭，
以及“审计不新增 Memory 记录/候选”、设置页状态读取/allowlist 保存和普通 MCP
连接竞态。当前 enhancer 19/19、host 8/8，合计 27/27。

进入真实试点前还必须补齐：真实 Claude-Mem 连接、外部保留与删除核对、失败降级
真机记录、候选复核 UI，以及同题内置/试点对照结果。
