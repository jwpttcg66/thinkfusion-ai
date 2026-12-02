# SM-02 单模型基本闭环验收

日期：2026-12-02

## 版本与环境

- 代码：`task/single-model-sm02`，基于 `main@59d6cf3`
- 启动：`npm run dev:local`，CDP `127.0.0.1:9333`，默认数据目录
- 源：`cli:qoder`，Qoder CLI `1.1.103`，`/Users/yalla/.qoder/entry/qoder`
- 证据目录：[evidence/single-model/sm-02-20261202](../../../evidence/single-model/sm-02-20261202)

六个场景逐个执行，每次只跑一个；探针只附着已运行的单一实例，不另开数据目录。
Qoder 不可用时会直接失败，不用网页、云端或其他 CLI 顶替。每个场景结束后删除自己登记的
任务 / 会话 / 夹具，并恢复执行前的研究默认值。

## 本次修复

### 1. Qoder 回答/规划源的 Bash 审批报错

用户看到的报错是：

> 这个会话里 Bash 命令需要审批，但没有可应答审批的界面，所以调用被自动拒绝了

根因不在 ThinkFusion 的 `danger-full-access`，而是 Qoder 作为**回答/规划源**启动时仍带着
Qoder 自带工具。headless 进程没有审批 UI，Qoder 尝试 Bash 后被它自己的策略自动拒绝。

修复：

- `CliAgentConfig` 新增 `answerArgs`，只用于回答/规划调用；
- Qoder 默认配置为 `answerArgs: ['--tools', '']`，把回答源限制成纯文本；
- 执行链 `agent.exec` 不读 `answerArgs`，仍按会话权限映射：
  `danger-full-access` → `--permission-mode bypass_permissions`，
  `workspace-write` → `--permission-mode acceptEdits`。

真机验证：`answer` 与 `plan` 场景均由 `cli:qoder` 正常返回，未再出现工具审批失败；
`implement` 场景仍能真实执行 `node --check`、`node verify.mjs`、`npm test`。

### 2. 验证口径

- `code.run` 计为运行证据，不再只当成“写了一段代码”；
- `node --check` 同时计为编译与诊断证据；
- 计划提示明确要求代码改动排入编译、运行、测试、诊断四类检查；
- 没有执行的项目保留 `skipped`，不能由模型自述补成通过。

### 3. 同计划读后写与计划容错

- `expectedHash` 支持 `"step:<读取步骤 id>"`，只能引用本计划中更早、同一路径的
  `fs.readFile` / `fs.stat`；Runtime 在执行前解析真实 sha256；
- 前向引用、跨路径引用、引用非读取步骤仍拒绝；
- `completion` 带有效 `condition` 时剥离额外解释字段，避免有效计划被 strict schema 拒绝；
- 未恢复 CommonJS 兼容补丁，也未放宽 `node --test` 白名单。

### 4. 回归断言校准

- CLI 注册表测试不再假定本机安装版本永远等于种子版本；版本漂移时如实降级为 `unverified`；
- `repair` 场景把 `report_pending` / `blocked` 都视为可解释停点，并把“连续无进展”的轮次上限
  校准为 3（初始执行 + 两次无进展），运行时自己的 `.thinkfusion/` 临时目录不再算夹具写入。

## 真机场景

| 场景 | 结果 | 关键事实 |
| --- | --- | --- |
| `answer` | 15/15 | 会话 `9cb363bc-3dc1-41c2-975a-02ed94cf1a12`；状态 `answered`；0 任务新增；唯一回答源 `cli:qoder`；回答为 `6` |
| `analysis` | 18/18 | 会话 `c925d565-01bb-4a97-9dfe-521e240db5bc`；读取 `README.md` / `src/index.js` / `package.json`；原样引用 `SM02_ANALYSIS_7F3C` 与 `buildAnswer`；项目零写入 |
| `plan` | 17/17 | 会话 `3c73e214-4d70-41bc-b4c5-0b0e3e443f12`；计划 `ready`、5 步；风险/验收/回退齐全；0 任务、零写入 |
| `implement` | 19/19 | 任务 `cc7d6a44-0559-401f-8111-3d7b17558274`；`completed`；`src/value.js` 真实改为 `READY`；四类检查通过；交付文件 `src/value.js` |
| `repair` | 14/14 | 任务 `b129474a-1dd5-4ab4-ae72-07a42a6b5ad5`；失败报告真实落库；3 个执行轮后停住；没有无限派发；用户文件零改写 |
| `lifecycle` | 16/16 | 任务 `475e1261-62ad-4f27-ab2d-3d542005a342`；在途 `paused` → `planning` → `cancelled`；暂停/取消检查点落库；暂停与取消后均不再派发模型 |

### `answer`

- 输入：`只回答一个数字：3+3 等于几？`
- 预期：普通问答直答，不创建 Goal / Task / Execution。
- 实际：`15/15`；`modelRoute.answerers=["cli:qoder"]`；只有一个通道消息；
  没有 `__routing__` 气泡；回答包含 `6`。
- 证据：[live.json](../../../evidence/single-model/sm-02-20261202/answer/live.json)

### `analysis`

- 输入：只读分析夹具，要求原样说出 README 标记与导出函数名。
- 预期：真实读取工程证据、引用真实内容、项目零写入。
- 实际：`18/18`；证据为 `README.md:2`、`src/index.js:1`、`package.json:1`；
  答案含 `SM02_ANALYSIS_7F3C` 与 `buildAnswer`；分析前后文件哈希一致。
- 证据：[live.json](../../../evidence/single-model/sm-02-20261202/analysis/live.json)

### `plan`

- 输入：为 `sum` 函数补测试，只生成实施计划，不改文件。
- 预期：计划解析成功，包含步骤、风险、验收、回退；不建任务、零写入。
- 实际：`17/17`；计划 `ready`、5 步；`evidenceRefs` 同时包含
  `channel:cli:qoder`、`file:package.json`、`file:src/math.js`。
- 证据：[live.json](../../../evidence/single-model/sm-02-20261202/plan/live.json)

### `implement`

- 输入：把 `src/value.js` 的 `value` 改成 `READY`，只改这一文件，并真实执行
  `node --check src/value.js`、`node verify.mjs`、`npm test`、`code.diagnostics`。
- 预期：真实完成、四类检查真实通过、规则审核执行、模型审核关闭、交付文件可见。
- 实际：`19/19`；夹具初始测试退出码 `1`，任务完成后 `0`；
  `value.test.js` 未被改写；全部模型调用来自 `cli:qoder`（`goal_analysis` 2 次、
  `planning` 2 次）；`review.ready` 为 `backend=rules`、`modelReview.model=false`；
  执行报告列出 `src/value.js`。
- 证据：[live.json](../../../evidence/single-model/sm-02-20261202/implement/live.json)

### `repair`

- 输入：只检查 `npm test`，失败则原样重跑一次并如实报告，不修改任何文件。
- 预期：失败触发修复轮；重复同错无新事实后停住；不做无限派发。
- 实际：`14/14`；初始测试退出码 `1`；失败报告真实落库；3 个执行轮后停住；
  最终 `blocked`，原因是高风险原策略要求独立模型审核、单模型关闭该调用（SM-01 已裁定），
  不冒充已审核；用户文件哈希未变化。
- 证据：[live.json](../../../evidence/single-model/sm-02-20261202/repair/live.json)

### `lifecycle`

- 输入：运行约 20 秒的测试，在途请求暂停，再恢复并取消。
- 预期：暂停/恢复/取消都落到真实状态与检查点，暂停和取消后不再派发新模型。
- 实际：`16/16`；`paused` 状态出现，检查点
  `cp_a7e001f9-b547-43e6-a51e-d3d1f9b7de1f` 记录 `needsReconciliation=3`；
  暂停期间模型调用数保持 `2`；恢复后仍保存单模型策略；取消后落
  `cp_06f882df-ac4d-4e1d-84ed-16f71d9bcfc9`，取消后模型调用数保持 `3`。
- 证据：[live.json](../../../evidence/single-model/sm-02-20261202/lifecycle/live.json)

## 自动化回归

- `npm run typecheck`：通过
- `npm run test:cli`：17/17
- `npm run test:verify`：35/35
- `npm run test:protocol`：82/82
- `npm run test:single-model-sm02`：7/7
- `npm run test:cli-answer`：26/26
- `npm run verify`：1072/1072

## 清理

- 六个探针登记的 task / conversation / 临时夹具均删除；证据 JSON 保留在
  `docs/delivery/verification/evidence/single-model/sm-02-20261202/`；
- 每个场景结束后研究默认值恢复到执行前值；
- 没有更换来源，没有 push，没有删除 worktree 或分支。

## 未覆盖

- 本报告只验收 SM-02；SM-03 及后续长任务推进、上下文压缩、崩溃恢复与联合验收仍未开始。
- 高风险“必需独立审核缺失后阻塞”的完整链路不在本阶段重开；SM-02 只验证不会绕过该缺口。
- 真机只使用默认数据目录和固定 Qoder CLI；网页、云端 API 与其他 CLI 未参与本轮验收。
