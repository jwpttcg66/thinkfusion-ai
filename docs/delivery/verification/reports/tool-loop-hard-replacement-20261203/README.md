# 单次工具循环硬替换验收（2026-12-03）

工作树：`/Users/yalla/data/localLab/thinkfusion-ai-tool-loop`
分支：`task/tool-loop-hard-replacement`，基于 `main@643e487`
源：固定 `cli:qoder`（Qoder CLI 1.1.105），单模型，仅用默认数据目录，未换源。

## 范围

- 删除旧整份计划执行链：`task.run`、`runPlan`、`buildInitialPrompt`、`parseReportPrompt`、
  `parseAnswer`、`json_protocol` 及对应 IPC / 构建残留，无运行 fallback。
- 新主链：模型原生工具调用 → `ToolGateway` 校验/授权/版本绑定 → Runtime 单次 `tool.run`
  → 真实结果回源 → 报告与收尾。
- CLI 私有 MCP 桥只暴露授权工具；工具结果由网关 `getResults()` 统一进入报告。
- 修复轮只认真实进展：文件副作用、检查结论翻转、交付路径；只读观察、命令换壳和相同失败不再算新证据。
- 工具路径边界：工作区内绝对路径归一化为相对路径，根目录外拒绝；兼容 macOS `/var` → `/private/var`。
- 验证取真实退出码：`; echo "EXIT=$?"` 从输出读回真实值；后台命令没有退出码不再算通过。
- `tool_loop` 模型调用事件带上真实 `participantId`，可核对来源。

## 自动化结果

| 检查 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过 |
| `npm run build:test` | 7/7 |
| `npm run verify` | 1095/1095 |
| `npm run test:runtime-30` | 通过（失败/成功/恢复三组夹具） |
| `npm run test:engineering-recovery` | 通过；恢复后写入 marker，31 个文件 |
| 工具网关 / 修复轮 / 原生执行 / CLI 桥定向回归 | 24/24（网关）、15/15（修复轮）等 |

原始输出：`/tmp/verify6.log`、`/tmp/runtime30-6.log`、`/tmp/engrec-6.log`。

## 真机证据

环境：`npm run dev:local`，CDP 9333，默认数据目录
`~/Library/Application Support/thinkfusion-ai`，固定 `cli:qoder`。

### 1. 实施：真实改文件 + 四类检查

- 任务：`d71bdc79-2402-42c9-8944-13dbbc5aae1d`
- 结果：`completed`，摘要「执行完成，验证通过」
- 真实修改：`src/value.js`，前后 sha256
  `596551e6…e15bc6f` → `18d261d0…30ad83e`
- 检查：`compile`（`node --check`）、`run`（`node verify.mjs`，输出 `READY`）、
  `tests`（`npm test`）、`diagnostics` 全部退出码 0
- 交付：`src/value.js`
- 来源：唯一模型调用 `sourceType=cli`、`participantId=cli:qoder`
- 证据：[`implement-20261203/live.json`](../../evidence/tool-loop/implement-20261203/live.json)

### 2. 修复：同错无新证据后停住

- 任务：`a3c15319-ab33-421b-a9ee-e86739ddc5b4`
- 夹具测试故意永久失败，模型第一轮执行后开 1 轮修复；第二轮仍是同一条
  `npm test`、退出码 1、同一评审问题。
- 轮次：共 2 轮（初始 + 1 次修复），`repairRounds=1`
- 决策理由：「自动修复已停：这一轮没有任何新证据……评审也没有提出新问题」
- 任务状态：`completed`，摘要明确「存在未验证缺口；完全权限按风险接受，未再开修复轮」
- 夹具未被改写
- 证据：[`repair-20261203/live.json`](../../evidence/tool-loop/repair-20261203/live.json)

### 3. 只读：工作区内绝对路径

- 任务：`6839d199-91d2-4662-9e51-908a09b7775e`
- 提示明确要求把绝对路径作为 `path` 传入；网关归一化为 `README.md`
- 结果：`completed`，`fs.readFile` 成功，无 `PATH_DENIED`，无写盘，无修复轮
- 回答包含真实标记 `TOOL_LOOP_READONLY_9C41`
- 证据：[`readonly-20261203/live.json`](../../evidence/tool-loop/readonly-20261203/live.json)

## 本轮定位并修复的根因

1. **CLI 工具结果没进报告**：桥只回模型，网关未记录；改为网关统一记录并由任务取用。
2. **当前轮 busy 不释放**：下一轮被丢弃；改为排队并在 `finally` 后启动。
3. **绝对路径被误拒**：网关只认相对路径；改为根内绝对路径归一化，根外拒绝，
   同时按 realpath 处理 `/var` 与 `/private/var`。
4. **修复轮无限开**：`evidenceFacts` 把每轮新 `stepId`、列目录/读文件路径、命令换壳都算新事实；
   改为只收文件副作用、检查通过/失败翻转和交付路径。相同失败、只读观察、同命令换壳不再开轮。
5. **失败被外壳掩盖**：`npm test 2>&1; echo "EXIT=$?"` 外壳退出码 0 被当通过；
   改为从输出读回真实退出码，读不到则判失败。
6. **后台命令无退出码被当通过**：改为 `skipped`，不算检查通过。
7. **tool_loop 事件缺参与者**：补 `participantId`，来源可核对。

## 边界

- 本轮只真机验证 `cli:qoder` 原生工具链；Claude 未验证。
- 07 未做；网页 / 本地 / 云端 Provider 的原生工具循环未在本任务真机验证。
- 旧任务历史保留可读；不把旧计划续跑成新执行。
