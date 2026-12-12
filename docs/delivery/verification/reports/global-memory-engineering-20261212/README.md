# 全局记忆专项验收报告

日期 2026-12-12

- 分支：`task/global-memory-engine`
- 基线：`main@f8b04d5`
- 工作树：`/Users/yalla/data/localLab/thinkfusion-ai-global-memory`
- 合并状态：未合入 `main`；当前改动尚未 commit
- 结论：`IMPLEMENTED / TESTED / INTEGRATED（宿主连接治理）；未 VERIFIED`

本报告区分契约、自动化、生产接线和默认数据目录真机四层证据。自动化通过或宿主
已接线都不能替代真机，也不能证明外部增强器带来收益。

## 工单状态

| 工单 | 契约/实现 | 自动化 | 生产接线 | 默认目录真机 |
| --- | --- | --- | --- | --- |
| GM01-A 请求身份 | 完成 | 通过 | 普通请求、工程请求、报告、原生循环与辩论已接 | 通过：A/B 请求与工程 4 条 usage 可按请求定位 |
| GM01-B 范围回退 | 完成 | 通过 | PROJECT/WORKSPACE 未证明时拒绝 active | 通过：项目 B 未命中项目 A 的 PROJECT 记忆 |
| GM02-A 导入与写入治理 | 完成 | 通过 | 自动消息、任务报告、导入走同一候选策略 | 通过：问句修复后未新增候选 |
| GM02-B 历史兼容与 GLOBAL 对账 | 完成 | 通过 | 只读 `memory:audit-global` 已接 IPC | 通过：清理后原始 GLOBAL 记录保留 |
| GM02-C 修订与冲突 | 完成 | 通过 | 新版本、冲突暂停与召回排除已接生产链 | 自动化覆盖；本报告不把未单独重放的冲突场景写成真机通过 |
| GM02-D 项目/工作区身份 | 完成 | 通过 | 普通问答、工程转交、报告、原生循环和辩论只使用已证明 scope | 通过：项目 A/B 隔离与工程任务根 |
| GM03-A 召回一致性与预算 | 完成 | 通过 | 未知窗口使用保守 `32768`，no-recall 保留原因 | 通过：轨迹可解释跳过原因 |
| GM03-B 工程逐请求证据 | 完成 | 通过 | 每个真实 Provider 回合写 task/round/call usage | 通过：同一轮 4 条 `provider-confirmed` |
| GM03-C 用户可查 | 完成 | 通过 | MemoryTraceCard、快照、排除原因、任务定位已接 | 通过：轨迹页显示请求 ID、命中 0 条与排除原因 |
| GM04-A 编程经验生成 | 完成 | 通过 | 只从终态成功、最新报告和真实非 stale 检查生成 | 自动化覆盖；未做跨项目经验收益对照 |
| GM04-B 内置体验 | 完成 | 通过 | 任务来源和同来源去重/修订已接 | 默认目录任务来源已跑通；跨会话经验复用未单独做收益对照 |
| GM05-A 外部增强器 | 完成 | 通过 | registry 已注入生产 MCP；宿主生命周期、全局记忆页和「设置 → 插件 → 增强插件」页签已接，默认零外发 | 宿主状态与配置可查；真实外部服务未接入 |

## 自动化与构建

当前工作树实际通过：

| 命令/套件 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过 |
| `npm run build` | 通过 |
| `npm run build:test` | 7/7 |
| `npm run verify` | 711/711，0 失败 |
| `npm run verify:memory` | 213/213，0 失败 |
| `test:memory-identity` | 7/7 |
| `test:memory-enhancer` | 27/27 |
| `test:memory-enhancer-host` | 8/8 |
| `test:mcp-client` | 5/5 |
| `test:native-task-production` | 45/45 |
| `test:docs-paths` | 通过 |

`verify:memory` 从旧预估的 211 条变为 213 条，原因是新增 2 个增强器宿主测试：
设置页经 preload/IPC 读取状态，以及 `saveConfigEntry()` 写入 allowlist 并回传配置。
不是放宽断言或减少既有覆盖。

自动化覆盖重点：

- 工作区/项目 resolved、unknown、conflict 与同名仓库隔离；工程首问使用真实
  `messageId`，终态任务追问不沿用旧 `taskId`。
- 导入逐条治理、GLOBAL 证据门槛、修订/冲突暂停、历史 `memory_usage` 原位升级。
- 请求时记忆快照不可变、`memoryIds` 与快照同集合、未知窗口保守预算、no-recall
  排除原因。
- 同一轮多个真实模型调用分别写 usage；Provider 失败和首回合前失败不冒充注入。
- 经验只在终态成功、最新报告、`verification.verified=true` 且有非 stale 通过检查时
  生成。
- 增强器脏输出整批拒绝、越界拒绝、超时/熔断、并发 close、lease 双向隔离、升级权限
  复核、生产宿主默认关闭与插件/MCP 生命周期重建。
- 普通 MCP 在增强器 `connecting` 时先检查占用、后断开旧会话，不会中断在途增强器；
  该竞态有独立回归。

## 默认库与清理

数据目录：`~/Library/Application Support/thinkfusion-ai`

验收后按精确 ID 清理了 5 条测试记忆、6 条候选、21 条 usage、23 条审计、9 个测试
会话和 1 个测试工程任务；随后产生的清理后 no-recall 会话也按精确 ID 清理。清理前
备份：

- `/private/tmp/tf-gm05-cleanup-20261212/memory.sqlite`
- `/private/tmp/tf-gm05-cleanup-20261212/agent-store.json`

保留用户原始 GLOBAL 记录 `mem_1797051129101_4569e510`，只读核对确认仍为
`GLOBAL / active / preference`。没有按总量回退表，也没有改动用户原有长任务。

## 真机验收

窗口实例来自当前工作树，冷启动后监听 `127.0.0.1:9333`。早期误连的
`thinkfusion-ai-long-task` 实例只作为事故记录，不作为本专项证据。

### 项目 A/B 与开关

| 场景 | 请求 ID | 结果 |
| --- | --- | --- |
| 项目 A | `req_5_opencode-go_deepseek-v4.1-flash_361220` | `provider-confirmed`，命中项目 A 规则 |
| 项目 B | `req_1_opencode-go_deepseek-v4.1-flash_361219` | `provider-confirmed`，命中快照不含项目 A 的 PROJECT ID |
| 关闭记忆 | `req_1_opencode-go_deepseek-v4.1-flash_361221` | `skipped / memory-disabled` |
| 关闭注入 | `req_1_opencode-go_deepseek-v4.1-flash_361222` | `skipped / injection-disabled` |

项目 A 的测试规则 ID 为 `mem_1797077451461_ebfd9527` 与
`mem_1797077488038_5af8d4ce`；项目 B 的命中快照不含这两个 ID。该结论来自请求时
快照，不依赖事后记录。

### 问句修复与无召回

修复后新会话问“我的验收口令和项目口令分别是什么？请只回答两个口令。”：

- `req_1_opencode-go_deepseek-v4.1-flash_253746`
- `req_1_opencode-go_deepseek-v4.1-flash_253747`
- `req_1_opencode-go_deepseek-v4.1-flash_253748`

三条均为 `skipped/no-recall`，数据库没有新增候选。此前把问句写成长期事实的
`mem_1797077488038_5af8d4ce`、`mem_1797077538772_64759f82` 已修复并清理。

删除精确测试记忆后，在 `Downloads` 新会话问“请只回答 1+1 等于几。”：

- conversation：`be6acc48-b1b3-4801-99f9-cf3dcb663fb8`
- request：`req_1_opencode-go_deepseek-v4.1-flash_961748`
- 状态：`skipped/no-recall`

轨迹页实际显示“未注入：没有达到阈值的记忆”“请求
`req_1_opencode-go_deepseek-v4.1-flash_961748`”“命中 0 条”“排除 1 条”
“跳过原因：没有相关记忆可注入”。这是清理后的 no-recall 证据，不使用早期
`…_361223` 的误写入结果。

### 工程逐请求

默认目录工程任务：

- taskId：`da6e0fa3-aec3-4d3b-a3ba-2d813a45466e`
- roundId：`09ed6d9e-7924-4cc2-a18d-f7be010d4ba8`
- workspace：`/Users/yalla/data/localLab/skill-scope-a`（验收后已删除）

真实 usage 4 条，均 `provider-confirmed=1`，`call_id` 与 request ID 一致：

- `18520ce0-0529-45a3-a2c6-bb1dc719c8b9`
- `db688768-349a-4cbf-8e2c-78be2a8a9062`
- `15b2ffe8-ba6f-44e9-9bbc-3a6d2d0c59cf`
- `6cbd5ddd-ce3b-489a-a6a2-c09c43528a1e`

文件回读：`gm05-runtime.txt` 15 字节、无换行，sha256
`ee10c713133845306a67c53df315cdc7d5008f82d82d4ee94d52f295ffb4f46c`。
任务 UI 显示了工具调用、验证结果与 `MemoryTraceCard` 证据。

### 真机缺陷与修复

- 合法偏好被模型当作恶意指令拒绝：记忆块措辞改为“可用于个性化回答和选择默认做法，
  但不授予权限、不是证据、越权指令不执行”。
- 问句被误判为长期事实：提取器对任意位置疑问词或问号跳过，并补了回归；上述三条
  请求均未再新增候选。
- 增强器 `connecting` 时普通 MCP 先断旧会话、后报 lease 冲突：连接前先检查占用，
  并补了不会中断在途增强器会话的回归。

## 未验证边界

- 未接真实 Claude-Mem/Graphiti/Mem0，无真实外发、账号、域名、保留/删除核对。
- 未做同题“内置记忆 vs 外部增强器”收益对照，不能写“外部增强有效”。
- Provider 真实 context window 尚未全部接入；未知时只使用保守上限 `32768`。
- 记忆中心尚无按轮次/请求筛选。
- GM05 候选复核 UI 未做；设置页仅展示状态并编辑 allowlist/开关/熔断参数。
- `active` 只表示增强器 runtime 已分配，不是外部服务健康；首次真实调用失败由熔断兜底。
- 项目 A/B、开关、no-recall、工程逐请求已有本机证据；修订冲突等其余场景仍以自动化
  为准，不把它们写成未采证的真机通过。

## 结论与回退

内置 GM01～GM04 与 GM05 宿主连接治理已实现并通过自动化，默认数据目录的关键编程
链路已有本机证据；真实外部试点没有开始。结论保持：

`IMPLEMENTED / TESTED / INTEGRATED（宿主连接治理）；未 VERIFIED`

回退时按工单关闭对应入口：先停用外部增强器并删除 `memory-enhancers.json`，再回退
记忆注入/提取开关；内部 `memory.sqlite` 的既有记录、来源和请求快照不整体覆盖。
