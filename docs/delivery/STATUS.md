# ThinkFusion 实现状态

**唯一当前状态来源**。本轮从 `main@f8b04d5`（2026-12-12，OpenIDEA MCP 接入合入点）
创建 `task/global-memory-engine` 分支；全局记忆 GM01～GM05 已完成并合入 `main`
（实现 `eb50979`，合并 `b4d2b62`）。
P0-A～P0-R、P1-02 模型调用/Token 记账、通道选择门禁、P0-01 普通问答与工程生命周期解耦，
以及提交转交/原对话流式追加/协作判断状态三项后续修复均已合入 `main`。
历史调用链审计仍以 `main@0cf8dda` 为观察基线，该 SHA 保留在审计文档内，不在此处充当当前实现基线。
旧合并点（`3653265`、`634fcaa`、`783c604`、`bf03d1f`、`e769af8`、`add2be9`、`b39a587`、
`5e72934`、`b15ee56`、`17b7c78` 等）已随各自阶段合入过期，不再逐条列出。
代码、测试和真实验收变化时更新本页；不要在其他文档另建阶段完成度表。

> 设计说明不是实现证据；单测不是真机证据；一个真机样本不代表所有环境。
> 缺证据时标“未确认”，不要从目录、类型或任务书标题推断完成。

2026-12-13 编程 Agent 整体改造实施计划（`task/engineering-agent-overall`，基线 `main@9b61397`）：
- 步骤 1～12 已逐批合入 `main`：验收链误判样本与探针、全库正则台账（3897 项）与守卫、
  执行事实契约、`test.run` 真实事实、逐项验收引擎、统一问题身份与下一动作投影、
  来源绑定守卫、摘要字段白名单、进展/重试口径、迟到报告结算回归、上下文恢复核对。
- `IMPLEMENTED / TESTED`，不是真机 VERIFIED：完整 `npm run verify` 退出码 0
  （记忆专项 213/213）。真机窗口、模型验收接线、其余工具迁移、动作级取消时间线
  仍未完成；10m 及以上长任务专项保持暂停。
- 最终记录：[ENGINEERING-AGENT-STEP12-FINAL](audits/ENGINEERING-AGENT-STEP12-FINAL.md)。

2026-12-13 工具迁移第一类（构建，分支 `task/tool-migration-build`，基线 `main@011655c`）：
- `IMPLEMENTED / TESTED`，成功构建路径已真机取证：固定命令清单改为单一登记源，
  `test.run` 返回结构化 `evidenceKind`，执行事实记录证据类别，
  验证闸门不再用 `/typecheck|build/i` 从命令文本猜。定向回归
  `test:execution-fact` 10/10、`test:test-run-facts` 6/6、`test:verify` 83/83，
  typecheck、`build:agent` 与台账守卫通过。
- 真实窗口 + 当前选中来源的成功构建取证见
  [build-live-20261214](verification/evidence/tool-migration/build-live-20261214/REPORT.md)（9/9）；
  失败构建、审批/事件展示与取消仍待真机。
- 记录：[ENGINEERING-AGENT-BUILD-MIGRATION](audits/ENGINEERING-AGENT-BUILD-MIGRATION.md)。

2026-12-13 工具迁移第二类（诊断，分支 `task/tool-migration-diagnostics`）：
- `IMPLEMENTED / TESTED`：`code.diagnostics` 结果记录证据类别、起止时间与
  每个检查器的程序/argv/退出码/超时/问题数，执行事实逐项保留内部进程。
  `test:diagnostics-facts` 3/3、`test:execution-fact` 10/10，typecheck、
  `build:agent` 与台账守卫通过。真机窗口未验证。
- 记录：[ENGINEERING-AGENT-DIAGNOSTICS-MIGRATION](audits/ENGINEERING-AGENT-DIAGNOSTICS-MIGRATION.md)。

2026-12-13 工具迁移第三类（程序运行，分支 `task/tool-migration-code-run`）：
- `IMPLEMENTED / TESTED`：`code.run` 结果记录证据类别、解释器程序与 argv、
  信号及起止时间，执行事实得到进程归属。`test:local-tools` 70/70、
  `test:execution-fact` 10/10，typecheck 与台账守卫通过。真机窗口未验证。
- 记录：[ENGINEERING-AGENT-PROGRAM-RUN-MIGRATION](audits/ENGINEERING-AGENT-PROGRAM-RUN-MIGRATION.md)。

2026-12-13 工具迁移第四类（显式命令，分支 `task/tool-migration-shell-command`）：
- `IMPLEMENTED / TESTED`：`shell.run` 结果记录真实起止时间；执行事实保持
  外壳退出归属与原始命令，不按命令文本声明证据类别。`test:shell-interrupt`
  7/7 与 4/4、typecheck、`build:agent` 与台账守卫通过。真机窗口未验证。
- 记录：[ENGINEERING-AGENT-SHELL-COMMAND-MIGRATION](audits/ENGINEERING-AGENT-SHELL-COMMAND-MIGRATION.md)。

2026-12-13 单模型长任务整体实施：
- `IMPLEMENTED / TESTED / VERIFIED`（实施批次 1～4 与第 5 批集成、回归、构建、
  短程真机预检）。任务分支 `task/single-model-long-task`，验收提交 `b47b882`；
  完整 `npm run verify` 主批次 814/814、记忆专项 213/213，0 失败。
- 真实 Electron 重启 A/B 验收 24/24、0 失败：应用退出期间后台作业继续运行，
  重启后按同一 job id 与 PID/PGID 接回；应用缺席期间自然结束的作业只报告
  `lost`、空退出码与空结束时间，不伪造成功。`stopA/stopB.groupGone=true`，
  `finalListeners=[]`，探针任务、夹具、作业目录与进程组均清理。
- 真机发现并修复后台作业/作业查询被误记为无路径未知副作用；现在由 job store
  对账，未确认停止的 `job.kill` 仍保留待核对。按新方案继续的错误信息会列出
  具体工具与路径，不再只用“没有检查点指针”掩盖真正阻断项。
- 两小时无人值守转入独立专项执行，不能由本条目代替其 120 分钟有效执行跨度结论。
- 验收报告：[single-model-long-task-20261212](verification/reports/single-model-long-task-20261212.md)；
  重启证据：[real-job-restart-20261213](verification/evidence/single-model/real-job-restart-20261213/live.json)。

2026-12-13 单模型分阶段验收 10m：
- `FAILED / FIXED / RERUN WITH HY4 FLASH`。默认数据目录的两次 SubQ 样本均未通过：
  首轮第二次模型调用被 OpenCode Go 以 `input/N/output` 400 拒绝；次轮加入历史文本
  回放后，模型把回放文本当成最终答案，连续两轮没有写模块并自行停下，人工取消后
  `verdict.accepted=false`。
- Hy4 Flash 第一份 `10m` 真机样本（任务 `d934c532-578f-4b2a-aaf6-1325e8d7dc08`）
  在 4 轮后以 `accepted=false` 停下。实际全量测试失败数已从 16 降到 12，但第 3 轮
  只有定向测试，失败数 0 被错误写成新的全量基线，第 4 轮因此读不出 16→12 的项内
  进展，误判“连续无进展”。现在只有完整 `npm test` 能建立跨轮失败数基线，定向轮
  保留上一份全量基线，任务绝对工作区路径归一成同一相对条件；完成判定和轨迹页的
  `failed + open_next_round` 统一显示“先修复再进下一轮”，`needs_fix` 结论显示
  “需要修复，修完再进下一轮”。
- 修复后的第一份 `10m` 重跑（任务 `2c7b7bdb-18d0-4ece-9fb6-9bcf342b628a`）被人工
  中止，`accepted=false`，暴露两项会造成重复进轮的缺陷：原生工具循环没有结构化
  写入计划时，规则审核把用户明确要求写入的 `src/f001.js`、`src/f002.js` 误报为
  “计划外改动”；用户原话中的“运行 checkpoint / 运行完整 npm test”被错误当成
  “运行程序”，让写前探索性 `code.run` 成为过期的必检 `run`。现在只有计划明确
  声明写入目标时才比较计划外写入；测试、检查点和 `npm run verify:*` 命令不再推导
  为程序运行证据；循环 snapshot 的正常续轮结论不再沿用上一轮 `needs_fix`。
- 修复后的第二份 `10m` 重跑（任务 `6be36c03-3a25-43cb-a19c-d9d6859796b3`）先通过
  第 1 轮审核，F001/F002 的定向测试也已通过；但应用把“后续 18 个模块与最终证据
  尚未完成”的普通 `PARTIAL` 兜底诊断为 `implementation`，错误决策成
  `REPAIR / needs_fix`，界面继续显示“当前验收未通过，待修复”。该样本已人工取消，
  `verdict.accepted=false`。现在剩余的 `PARTIAL` 默认 `CONTINUE / open_next_round`，
  只有评审问题、真实验证失败、过期检查或诊断明确指向设计、分析、计划时才进入
  对应修复阶段；`test:cycle-decision` 49/49、`test:gdc-cycle` 12/12。
- 阶段验收器同步加固五项会污染真机结论的边界：阶段证据目录必须全新；
  `prepare/start/finalize` 都拒绝过期构建、非默认数据目录和篡改过的最短时长；
  `checks.tests` 与完整测试步骤统一成同一失败数条件，并覆盖 Go/Pytest/Cargo/Maven
  等仓库级测试；检查点允许失败数持平但拒绝反弹；合法修复重写不计新模块，且其后
  必须重新跑完整测试。新增回归后完整 `npm run verify` 主套件 830/830、
  记忆专项 213/213，`test:docs-paths` 2/2，typecheck 与 build 通过。
- 后续 Hy4 Flash 样本继续暴露并修复了阶段语义问题：r4 在提交前因 Provider
  冷启动瞬时探活失败；r5 的首次验证新模块路径没有计入进展；r6 的 RTK 透明包装
  不能证明真实命令结果。r7 自动 `finalize` 虽为 `accepted=true`，但产品审计发现
  “四项检查齐全”误报，以及 `goal.evidence.satisfied` 早于最终报告落库、最终命令后
  没有重新回写 `docs/progress.md` 的阻断问题，因此不能作为阶段通过。r8 在第 2 轮
  被取消，`accepted=false`，是无效样本。
- r7/r8 暴露的问题已修复：计划只要求 `tests` 时不再宣称编译/运行/诊断全过；
  目标满足事件延后到报告落库和整轮目标证据评估之后；绑定“最终命令真实结果”的
  输出文件必须在最后一条显式命令之后重新写入并通过内容核对；中间轮 `GAP` 不再
  被旧快照钉成 `REPAIR / needs_fix`，阶段待续显示为“本轮阶段完成，继续下一轮”；
  一次 `npm test` 失败不再重复展开成多条待修问题；统计页读取完整持久化账本，
  目标物过滤裸目录与 `artifacts/` 聚合目录；主会话思考流增加程序化滚动保护。
  修复后并与 `main` 最新代码合并，完整 `npm run verify` 为主套件 847/847、
  记忆专项 213/213，0 失败；typecheck、构建、聚焦回归 255/255 与真机复验均通过。
- 用户已指示暂停 `10m`、30m、1h、2h 真机重跑，尚未启动 r9。`10m` 至今没有有效
  阶段通过样本，30m/1h/2h 均未开始；本次只合并缺陷修复，不代表任何阶段验收通过。
- 用户裁决：删除 SubQ 专属文本回放与所有按模型名特判，默认验收来源改为
  `opencode-go:hy4-flash`；以后只允许通过通用 Provider 协议接入新模型。
  终态任务从 store 消失时退回已验证快照收口属于通用修复，继续保留。
- 通用清理已通过 `typecheck`、`build`、完整 `npm run verify`（主套件 825/825、
  记忆 213/213）和文档路径 2/2。
- 失败证据：
  [two-hour-20261213-stage-10m-subq](verification/evidence/single-model/two-hour-20261213-stage-10m-subq/)
  [two-hour-20261213-stage-10m-subq-r2](verification/evidence/single-model/two-hour-20261213-stage-10m-subq-r2/)
  [two-hour-20261213-stage-10m-hy4-flash](verification/evidence/single-model/two-hour-20261213-stage-10m-hy4-flash/)
  [two-hour-20261213-stage-10m-hy4-flash-r2](verification/evidence/single-model/two-hour-20261213-stage-10m-hy4-flash-r2/)
  与 [two-hour-20261213-stage-10m-hy4-flash-r3](verification/evidence/single-model/two-hour-20261213-stage-10m-hy4-flash-r3/)。

2026-12-13 Python 通用 LSP 接口：
- `IMPLEMENTED / TESTED / VERIFIED（Provider 选择与缺失服务行为）`。新增
  `PythonProvider`，把 `.py` / `.pyi` 接入现有 `LspProviderRegistry` 与
  `StdioLspClient`；支持 `pyright-langserver --stdio`、`basedpyright-langserver --stdio`
  和 `pylsp` 默认 stdio，不自动安装语言服务。
- 查找顺序覆盖 `THINKFUSION_PYTHON_LSP` / `THINKFUSION_PYRIGHT_LSP`、工程内
  `node_modules/.bin` / `.venv/bin`、PATH、Homebrew/npm/Python 用户目录、pyenv，
  最后才尝试 `python3 -m pylsp`。找不到时明确报 `LSP_UNAVAILABLE`，不返回假结果。
- `test:lsp-python` 7/7；LSP 三件套合计 27/27；`test:capabilities` 18/18、
  `test:diagnostics` 2/2、`test:local-tools` 70/70、`test:docs-paths` 2/2；
  typecheck 与 build 通过。
- 默认数据目录真机：窗口正常启动，生产注册核对 `.py` / `.pyi -> python`，
  未安装 Python 服务时明确报错，TypeScript 定义跳转仍正常。本机没有安装
  Pyright / pylsp，真实 Python 类型推断、跨文件引用与诊断时延尚未验证。
- 验收报告：[python-lsp-provider-20261213](verification/reports/python-lsp-provider-20261213/README.md)。

2026-12-13 通用 LSP Provider 兜底：
- `IMPLEMENTED / TESTED / VERIFIED（Provider fallback 与缺失命令行为）`。
  `LspProviderRegistry` 现在先匹配专用 Provider（TypeScript / Java / Python）；
  匹配不到时统一落到 `GenericLspProvider`，不再直接判定「没有 Provider」。
- 默认表覆盖 gopls、rust-analyzer、clangd、sourcekit-lsp、kotlin-language-server、
  lua-language-server、bash-language-server、dart、zls、ruby-lsp、intelephense、
  vue-language-server、svelteserver；用户可通过 `<userData>/lsp-servers.json`
  或 `THINKFUSION_LSP_SERVERS` 增加/覆盖条目，`"*"` 可作为未配置扩展名的通配兜底。
- 通用 Provider 仍走同一个 `StdioLspClient`；命令缺失、扩展名未配置、启动失败
  分别明确报错，不拿文本搜索或空数组冒充语义结果。
- `test:lsp-generic` 4/4；LSP 四件套合计 31/31；`test:capabilities` 18/18、
  `test:diagnostics` 2/2、`test:local-tools` 70/70、`test:docs-paths` 2/2；
  typecheck、build 通过。默认数据目录真机窗口正常启动；生产注册核对
  `.go/.rs/.unknown -> generic`，`.ts/.java/.py` 专用 Provider 不受影响。
- 本机 `clangd` 已对临时 C 文件完成真实定义/符号验证；gopls / rust-analyzer
  等未安装，其余通用语言语义与大型工程表现未验证。
- 验收报告：[generic-lsp-provider-20261213](verification/reports/generic-lsp-provider-20261213/README.md)。

2026-12-12 全局记忆 GM01～GM05 专项：
- `IMPLEMENTED / TESTED / INTEGRATED（宿主连接治理）；未 VERIFIED`。范围身份、
  写入治理、修订冲突、保守窗口预算、工程逐请求证据、编程经验生成、记忆中心和
  外部增强器只读契约均已落地；宿主已接生产启动与插件/MCP 生命周期。
- 外部增强器配置默认不存在且零外发。只有 `memory-enhancers.json` 显式启用、
  allowlist 命中、GLOBAL 双开关满足、插件权限复核通过且连接独占 lease 成功时才
  创建 runtime；普通 MCP 与增强器会话双向隔离，增强器工具不进入主模型工具提示。
- 记忆设置页已可查看增强器插件名、能力、dataPolicy、当前配置与 runtime 状态，
  可编辑项目/工作区 allowlist、GLOBAL 双开关和熔断参数；保存后立即复核。状态读取
  与保存分别走 `memory:enhancers:list` / `memory:enhancers:save-config`。「设置 → 插件」
  也新增独立「增强插件」页签，避免增强器配置只藏在全局记忆页。
- 任务报告只旁路发送终态报告的非正文摘要（状态、检查结果、task/round/report 引用）；
  不发送用户原话、diff、工具输出或命令正文。外部候选仍不能 active 写入、注入
  system、改写问题或生成执行证据。退出顺序为增强器、记忆库、MCP、应用。
- 默认数据目录真机验收已完成：项目 A/B 隔离请求分别为
  `req_5_opencode-go_deepseek-v4.1-flash_361220`、
  `req_1_opencode-go_deepseek-v4.1-flash_361219`；关闭记忆与关闭注入分别为
  `…_361221`、`…_361222`；原始问句误写入修复后新问句连续
  `…_253746/253747/253748` 均为 `skipped/no-recall`，清理精确测试记忆后新会话
  `…_961748` 仍为 `skipped/no-recall`，轨迹显示“没有达到阈值的记忆、命中 0 条”。
- 真机发现并修复两项缺陷：合法偏好曾被模型当作恶意指令拒绝，记忆块已明确
  “可用于个性化回答和选择默认做法，但不授予权限、不是证据”；问句曾被当成长期
  事实写入，提取器现对任意位置疑问词/问号跳过并补回归。
- 修复普通 MCP 在增强器 `connecting` 时先断开旧会话、后才发现 lease 冲突的竞态：
  现在断开前先做增强器占用检查，并补了不会中断在途增强器会话的回归。
- `npm run verify` 711/711，`npm run verify:memory` 213/213，均 0 失败；
  `test:memory-enhancer` 27/27（其中 host 8/8）、`test:mcp-client` 5/5；
  typecheck、构建与 `test:docs-paths` 见验收报告。
- 验收测试数据已按精确 ID 清理，原始 GLOBAL 记录
  `mem_1797051129101_4569e510` 保留。清理备份为
  `/private/tmp/tf-gm05-cleanup-20261212/`。
- 尚未连接真实 Claude-Mem/Graphiti/Mem0，未做真实外发、账号、域名、保留/删除核对
  或同题内置/增强器收益对照；仍不能宣称 `VERIFIED`，更不能宣称“外部增强有效”。
- 验收报告：[global-memory-engineering-20261212](verification/reports/global-memory-engineering-20261212/README.md)。

2026-12-12 全局记忆 GM03-B 工程原生逐调用证据：
- `IMPLEMENTED / TESTED；默认数据目录真机通过`。原生工具循环现在把每个
  真实模型回合的 `taskId / roundId / callId`、Provider/模型、L3 回执与错误交给记忆侧，
  同一轮多个模型调用各写一条 usage，不再由轮级 `finalize(pending, undefined)` 覆盖。
- 只有产生真实模型回合后才逐调用收口；调用层在首个回合前失败时保留一条轮级失败证据。
  Provider 失败也落 `failed/provider-error`，不会冒充已注入或 Provider 已确认。
- 云端与 Ollama 的 `toolTurn()` 从自己实际组装的 messages 反抽 L3；记忆块保持在
  system 最后一段，技能和动态工具提示在其之前，避免三处哈希因拼接顺序不一致而误判。
- `test:memory-native` 3/3（两次调用两条 usage、请求快照不随记录修订变化、Provider/
  调用前失败分开），`test:native-task-production` 45/45（含生产链首个模型回合前失败
  只落一条轮级证据），Ollama/云端专项各 20/20；已加入 `test:all` 与 `verify`。
- 默认数据目录工程任务 `da6e0fa3-aec3-4d3b-a3ba-2d813a45466e`、轮次
  `09ed6d9e-7924-4cc2-a18d-f7be010d4ba8` 已记录 4 条 `provider-confirmed`
  usage，`call_id` 均等于真实 request ID；文件回读 sha256 为
  `ee10c713133845306a67c53df315cdc7d5008f82d82d4ee94d52f295ffb4f46c`。
  GM03-B 本身真机通过；专项整体仍因 GM05 真实外部服务未接入而不写 `VERIFIED`。

2026-12-12 全局记忆 GM05-A 外部增强器契约：
- `IMPLEMENTED / TESTED / INTEGRATED（宿主连接治理）`，未 `VERIFIED`。插件清单可声明一个
  candidate-only 记忆增强器；运行时强制项目/工作区逐项 opt-in、GLOBAL 双开关、
  外发脱敏、范围/来源/版本校验、超时、熔断、关闭中止在途调用和显式作用域删除。
- 外部候选与命中只标 `origin=external` / `reviewOnly|lookupOnly`；没有导入
  `MemoryService`、没有 active 写入、没有 system 注入、问题改写或执行证据生成。
  `MemoryService.recordEnhancerAudit()` 只把标识、范围、工具、计数与哈希写进既有审计。
- `McpMemoryEnhancerConnectionRegistry` 已注入生产 `McpClientManager`；宿主
  `MemoryEnhancerHost` 已接应用启动、插件安装/启停/升级/回滚/卸载、MCP 配置变更和
  终态任务报告 observe 旁路。默认无配置、零外发，禁用/缺失连接/权限待复核/lease
  冲突均不启动。`test:memory-enhancer` 27/27（其中 host 8/8），已加入
  `verify:memory`。
- 设置页和 allowlist 已接；候选复核界面仍未做，未把插件候选映射到内部
  `CandidateInput`。未连接真实 Claude-Mem，未用真实编程问题比较内置与试点收益；
  真实外发、保留/删除和收益仍未验证，不能宣称外部增强有效。

2026-12-12 增加本机 OpenIDEA MCP 接入：
- MCP 设置页新增「OpenIDEA 本地 MCP」一键预置：保存
  `/Applications/OpenIDEA.app/Contents/MacOS/openidea --mcp-stdio`（可选 `--project`），
  复用现有连接、工具发现/勾选、停用与断开控制；不需要 token。
- 修掉自调用误判：原来任何包含 `mcp-stdio` 的配置都会被当成 ThinkFusion 自己拒绝，
  导致 OpenIDEA 官方 stdio 配置无法接入；现在只拦 ThinkFusion 自己的 socket/入口。
- `test:mcp-client` 增加 OpenIDEA 配置允许保存与设置页预置的回归；typecheck 通过。
  `npm run verify` 709/709，0 失败。
- 真机（默认数据目录，`dev:local`）：经主进程保存
  `openidea --mcp-stdio` 配置、列表读回命令与参数、再清理，4/4 通过。
  未连接真实 OpenIDEA：其 IDE MCP Server 默认关闭，未擅自修改对方设置。

2026-12-13 OpenIDEA MCP 改为内置插件开关：
- 修正原先把 OpenIDEA 藏在「添加」展开区、需要手动添加的问题。应用启动时由
  `McpClientManager.ensureServer()` 自动登记 `openidea --mcp-stdio`，已有配置与
  启停状态原样保留；已启用的内置插件启动后自动重连。
- MCP 设置页去掉手动添加、项目路径与移除入口，打开开关即启用并连接，关闭即停用
  并断开。内置服务器与插件连接合并为同一个服务器列表，不再分
  「内置 MCP 插件 / 来自插件」；只有内置 OpenIDEA 不提供移除。
- `test:mcp-client` 5/5；typecheck、build 通过。默认数据目录真机：启动自动登记，
  开关打开后 `ready`，发现并启用 66 个 OpenIDEA 工具；重启后自动重连。
- 验收报告：[openidea-mcp-plugin-switch-20261213](verification/reports/openidea-mcp-plugin-switch-20261213/README.md)。

2026-12-12 纯回答任务不再被强制要求 shell/code：
- 新增 `ANSWER_RESULT` 证据类型，表示“本轮最终回答已生成”；它不能替代测试、
  构建、运行或文件回读，只用于回答/生成类标准。
- 泛化标准同时接受 `ANSWER_RESULT` 和原有工程强证据；只有标准文本明确点名
  测试/构建/运行时，才要求 `shell.run` / `code.run`。
- 纯回答报告（`completed`、无工具步骤、`answer.chars > 0`）算真实交付；
  `ExecutionReport` 增加 `answer` 长度与指纹，正文仍只存 `round.answer`。
- 真机 MCP 任务 `1dcadf44-…`（“讲一个笑话”，只读，默认数据目录）：终态 `completed`，
  `goalFit=MET`，标准 `MET`，证据 `ANSWER_RESULT`，编译/运行/测试均
  `not_applicable`，没有停在 `report_pending`。
- `npm run verify` 709/709，typecheck/build 通过。
- 验收记录：[acceptance-answer-evidence-20261212](verification/reports/acceptance-answer-evidence-20261212/README.md)。

2026-12-12 全局记忆取消固定配额与人工评审：
- 删除 `writeMode` / `autoWriteRules` / `autoApproveExplicit` / `budgetChars` /
  `maxRecords`；设置页只保留记忆总开关与注入开关，长期信息自动判定入库，不存在
  人工批准入口。
- 删除召回默认 5 条/最多 20 条、单条 80 字渲染、正文 600 字、任务报告最多 3 条、
  每消息最多 1 条，以及存储列表/导出/候选池的 2000/1000/500 条产品上限。
- 一条消息可产生多条原子记忆；无项目上下文或项目打开时的个人默认偏好都进入
  GLOBAL，只有明确指向项目的内容进入 PROJECT。普通问答也携带项目作用域，所有
  带项目身份的本地/云端入口同时检索 GLOBAL / PROJECT / WORKSPACE。一次性任务、
  工具数据、助手文本、敏感信息和跨项目隔离边界不变。
- 注入仍按 `minScore` 过滤，并按当前模型上下文窗口的剩余物理空间整条裁剪；
  上下文窗口未知时沿用现有保守输入上限，不恢复固定条数/字数配额。
- `typecheck`、`build`、记忆专项 143/143、全量 `verify` 706/706 通过。
- 验收记录：[global-memory-auto-unlimited-20261212](verification/reports/global-memory-auto-unlimited-20261212/README.md)。

2026-12-11 删除搜索与任务预算的 token/时间/证据量维度：
- **Agentic Search**：`SearchBudget` 删除 `maxInputTokens` / `maxOutputTokens` /
  `maxDurationMs` / `maxEvidenceChars`，默认预算只剩可选的轮数/工具次数。
  token、时长、证据量仍作为**用量**记录和展示，但不再参与超限判定。
- **任务预算**：删除 `maxTokens` 维度；token 用量仍在统计页显示，不参与门禁。
  单个工具/模型请求的超时保留，避免一个卡死的命令或请求永久挂住。
- 回归：`check-agentic-search` 不再构造时长预算；`check-task-budget` 改为断言
  token 只作用量、不进 `exceeded`、`limits` 里没有 `maxTokens`。
- `npm run verify` 通过（688 主批次 + 专用批次 0 失败）；typecheck 通过。
- 真机（默认数据目录，`dev:local`）：4 个任务的 `getTaskBudget` 都不再有
  `maxTokens` 字段，token 用量仍可读，门禁显示「轮数 N（未设上限）」；验收通过。

2026-12-11 取消剩余固定次数限制（任务轮数/提问/检索/评审/阶段建议）：
- **任务轮数**：`DEFAULT_TASK_BUDGET` 不再写死 20 轮，默认不设上限；只有显式
  `maxRounds` 才按次数收口。启动时把老任务里「两个别名都是 20 且没有任何
  `task.budget.updated`」的默认值迁移为不设限；用户显式改过的不动。
  `canOpenRound` 未设上限时显示「轮数 N（未设上限）」。
- **提问次数**：删除 `MAX_QUESTIONS_PER_TASK = 3`；每次提问仍保留 10 分钟等待上限，
  次数由用户与计划决定。
- **研究/网页工具**：删除 `MAX_TOOL_ROUNDS = 8`，`DEFAULT_SEARCH_BUDGET` 不再默认
  限 `maxRounds` / `maxToolCalls`；读文件循环到模型不再请求、本轮取消或时间/token/
  证据量预算耗尽为止。
- **方案评审**：不再按 L0–L3 写死 1–3 轮；`DebateConfig.maxRounds` 支持 `null`，
  按分歧收敛收尾，时间预算 10 分钟兜底。
- **同轮阶段建议**：不再按 3 次封顶；相同阶段+相同理由仍拒绝。
- 回归：`check-task-budget` 增加老任务迁移用例；`check-engineering-tools` 改为
  连续 12 轮才回答；`check-agentic-search` 验证 30 轮/50 次调用不被次数拦住；
  `check-ask-user` 守住 3 次上限不再回来；`check-plan-review` / `check-review-trigger` /
  `check-reentrant-stages` 改为断言「不设固定轮数/不封顶」。
- `npm run verify` 通过（688 主批次 + 各专用批次 0 失败）；typecheck 通过。
- 真机（默认数据目录，`dev:local`）：4 个既有任务的 `budget.maxRounds` / `maxRounds`
  都已迁移为 `null`，门禁分别显示「轮数 1（未设上限）」「轮数 2（未设上限）」，
  没有残留 `/20`；验收通过。

2026-12-11 取消模型回合固定次数上限：
- 原来 Provider 原生工具循环有 `DEFAULT_MAX_TURNS = 80`：模型连续调工具超过
  80 个回合就抛「模型回合超过上限（80），已停止」。`9a5c813` 只去掉了工具调用
  累计上限（200）和网关每轮上限（30），模型回合上限仍在。
- 现在循环不再按固定回合数停止；是否继续由会话取消、工具授权/拒绝、任务预算
  与模型是否真的产生新工具调用决定。
- `test:native-execution` 10/10（含连续 120 回合的新回归用例）；typecheck 通过。
- 真机（默认数据目录，`dev:local`）：应用启动、已有任务主对话打开，5 个工具步骤 /
  9 个模型卡正常渲染，未见「模型回合超过上限」。80+ 回合连续工具循环由
  `check-native-execution` 的 121 回合用例确定性覆盖，不在真机上重复烧模型调用。

2026-12-11 主对话步骤卡减噪与思考限高：
- 主对话的脚本/命令步骤正文只保留真实 stdout/stderr；不再重复输出
  `$ command（退出码 N）`，并移除「参数」与「完整结果与步骤关联」原始 JSON。
  参数、退出码和步骤关联仍在「输出」页的步骤卡与事件详情里可核对。
- 模型思考折叠默认只露 10 行，超出在框内滚动；覆盖工程主对话与普通会话中的思考展示。
- 运行中的命令目标增加流光（`prefers-reduced-motion` 下关闭），完成后恢复普通文字。
- `test:task-conversation` 已补源码守卫；typecheck 通过。
- 真机（默认数据目录，`dev:local`；任务「打开本地浏览器…」21 步、3 条命令步骤）：
  步骤卡无「参数」「完整结果与步骤关联」入口，命令正文无 `$`/退出码回显；
  思考折叠 `max-height 186px`、`overflow: auto`；运行中目标动画
  `chat-step-command-flow`。验收通过。

2026-12-11 长任务可重入（第一批：阶段实例与转移记录）：
- 新增 `stage.transition.recorded`：记录阶段实例、前后阶段、轮次、触发原因、证据引用
  与目标/计划版本；`transitionId` 由输入派生，重放去重。六阶段中新增「验证」，
  与「审核」分开记录；历史事件读法不变。
- 影子记录不改变原有调度；旧任务没有新记录时按 `cycle.stage.started` 派生并标注来源；
  新旧顺序不一致时给对照警告。
- 主对话与流程观察读同一份 `projectStageTransitions`，显示「第 N 次进入 / 从哪来 /
  触发事实 / 证据引用」。
- 三条首批链路：计划依赖不成立回问题分析（REANALYZE）；执行中检查同轮插入局部验证
  （原生执行器安全点）；验证未通过回计划（下一轮触发「验证未通过」）。
- `test:reentrant-stages` 10/10；全量 `verify` 639/639；typecheck 通过。
- 真机任务 `37c6c474-…`：一轮内完成「执行 → 局部验证 → 再执行 → 本轮验证 → 审核」，
  主对话与流程观察显示同一顺序（执行 2 次、验证 2 次），验收通过、交付 `out.js`。
- 第二批（同轮切换由模型建议、协调器验证）及后续批次未做，见报告边界。
- 报告：[reentrant-stages-20261211](verification/reports/reentrant-stages-20261211/README.md)。

2026-12-11 长任务可重入（第二批：同轮阶段建议与切换）：
- 新增原生工具 `stage_propose`（仅模型/应用桥接来源），模型只提交阶段、理由与证据引用；
  应用校验后写 `stage.proposal.decided` 与阶段转移，采纳/拒绝都留痕。
- 目标变更必须用户确认；同一轮最多 3 次、相同阶段+理由重复拒绝；暂停/取消中拒绝。
  同轮切换不重跑已完成工具、不新建任务轮次、不越过权限与预算。
- 局部验证记录真实命令、退出码与工具调用引用；证据是否有效仍按检查输入、文件版本与
  目标版本判定。运行中指令只在本轮收口消费一次，阶段建议不消费它。
- `test:reentrant-stages` 15/15；全量 `verify` 644/644；typecheck 通过。
- 真机任务 `836b7b7e-…`：单轮内先失败 `EXIT=1`、修正后 `EXIT=0`；`stage_propose VERIFICATION`
  被采纳（模型提出阶段调整），`GOAL_UNDERSTANDING` 被拒绝（需用户确认）；轮次仍为 1，
  主对话与流程观察都显示采纳/拒绝，无记录误报。
- 报告：[reentrant-switch-20261211](verification/reports/reentrant-switch-20261211/README.md)。

2026-12-11 长任务可重入（第三批：暂停恢复与派发对账）：
- 恢复时按已落盘转移记录重建最后阶段，写 `stage.recovered`（旧阶段、新轮次、目标/计划/
  证据版本、已记录次数）；恢复后的新一轮 `PLANNING` 触发原因为 `RESUME`。
- 无阶段记录的老任务不补造；重复转移按身份去重，旧轮记录恢复前后不变；恢复不重放已完成
  工具调用。副作用仍由报告 + 主事件 + Runtime Journal 同一账本核对。
- `test:reentrant-stages` 16/16；全量 `verify` 645/645；typecheck 通过。
- 真机任务 `a1b24d21-…`：暂停后杀掉应用、同目录重启并恢复；`stage.recovered`
  指回执行阶段（3 条转移），新一轮 `PLANNING` 触发 `RESUME`，旧转移不重复，
  `hold.txt` 只写一次；任务按真实证据停在待确认，没有冒充通过。
- 报告：[reentrant-recovery-20261211](verification/reports/reentrant-recovery-20261211/README.md)。

2026-12-11 长任务可重入（第四批：按需审核与来源扩展）：
- 阶段标签拆开「验证」与「审核」，审核进入触发原因「按需审核」。
- 审核前发 `review.requested`：问题、来源、证据引用、证据包字符数与 sha256；
  结论仍写 `review.ready`，请求来源与实际后台（含降级）分开可读。单模型仍由本机规则
  完成自检，不冒充独立模型审核。
- 主对话与流程观察显示审核请求与证据包。
- `test:reentrant-stages` 18/18；全量 `verify` 647/647；typecheck 通过。
- 真机任务 `ea55660b-…`（单模型）：`review.requested` 来源本机规则、证据包 1162 字/4 条引用、
  sha256 完整；`review.ready` 后台 rules、`modelReview.model=false`；主对话与流程观察
  分别显示审核请求和规则结论，验证与审核是两个阶段。
- 报告：[reentrant-review-20261211](verification/reports/reentrant-review-20261211/README.md)。

2026-12-11 长任务可重入边界：CLI 同轮切换能力：
- CLI 经应用桥接（MCP）时暴露 `stage_propose`，调用转协调器校验后才切换；源端独立
  执行不暴露该工具。
- 新增 `stage.switch.capability`：应用执行/桥接 `sameRound=true`，CLI 源端执行
  `sameRound=false` 并说明只在轮次边界切换；主对话可见。
- `test:native-task-runner` 5/5；全量 `verify` 649/649；typecheck 通过。
- 真机 Qoder 1.1.110（桥接）任务 `86f11186-…` 完成，能力事件 `sameRound=true`。
- MCP 审核 server/tool 与原生计划阶段独立审核仍需明确外部工具后启用。

2026-12-11 审核结果进入任务决策 + 目标证据关联：
- 审核结论区分 completed / not_required / source_unavailable / call_failed /
  no_valid_conclusion；必需审核缺失时停在待审核，报告与验证保留，不自动完成。
- 空结论不算已审；发现与总评矛盾时保留发现。
- 审核材料分开目标/计划/实际执行/实际变更/验证；原生执行不再把已发生调用冒充计划。
- 目标理解过滤「只输出 JSON」等内部提示；旧契约停用错误条目并等待确认；
  界面/浏览器目标接受真实观察证据，规则审核通过时显示「目标待验证：…」。
- 同一轮目标证据满足后拒绝后续分析工具（`GOAL_EVIDENCE_SATISFIED`），只按证据停；
  观察证据按标准生效（窗口列表不能替截图/测试）。
- 新增 check-review-gate 10 条；全量 verify 686/686；typecheck 通过。
- 真机任务 `df674ed5-…`：AX 的 app.list/app.open/computer.windows 与截图全部完成；
  目标一次 MET（观察证据 app.list+computer.screenshot），1 轮 passed，决策只有 COMPLETE；
  流式长任务 1 个/最大 58ms；单模型审核 not_required，无误报缺失。
- AX helper：`npm run dev` / `dev:local` 启动前自动 ensure（缺失或源码更新才编译）；
  打包 extraResources 已包含 helper；缺 helper 提示指向 ensure。
- 报告：[chat-review-architecture-20261211](verification/reports/chat-review-architecture-20261211/README.md)。

2026-12-11 工程工作台三页重构：
- 工程任务只保留「轨迹 / 输出 / 统计」；轨迹一条时间线（阶段 + 工具 + 轮次/决策/恢复），
  工具调用一次一行；输出首屏交付摘要与目标物，逐轮证据在下方，原始事件收进详情；
  统计只算耗时/轮次/模型/工具/Token/预算/失败分布，逐轮与恢复卡移出。
- 工具与模型调用按任务+运行+轮次+调用 id 归组；轨迹/统计/输出通过 eventId 互相定位。
- 新增 check-workbench-tabs 7 条；全量 verify 694/694；typecheck 通过。
- 真机任务 `c447a7d4-…`（两轮）：对话仍是原主对话；轨迹 24 节点/7 次工具各一条，
  可见「验证未通过 → 回计划」；输出定位选中、交付在原始事件前；统计 2 轮/8 模型/
  7 工具/验证失败 1/Token 100731（8/8），失败分布可定位。
- 报告：[workbench-tabs-20261211](verification/reports/workbench-tabs-20261211/README.md)。

2026-12-11 上下文超限与运行中插入指令：
- 发送前按真实体积裁剪原生历史（不删消息、保持调用/结果成对，图片旧结果换成说明）；
  估算与实际发送一致。
- 远端上下文超限时在同一会话内压缩重试（两次），仍失败落 `interrupted`（可继续），
  不再判 `failed`、不再要求新开对话。
- 运行中插入指令立即中止当前模型回合（steer 信号），已派发工具照常结算、后续工具不再派发，
  随后同任务按新指令开下一轮；CLI 源端独立执行仍按轮次边界。
- 主对话立即绘制用户新指令及其执行方式（中止当前回合 / 轮末执行 / 被替换）。
- 回归：native-task-runner 8、task-fault、native-task-production 11；全量 `verify` 通过。
- 真机任务 `12ff4733-…`：发送前历史 `561667 → 10757`、`19761 → 17111` 字符；
  插入指令 `interrupting=true`、只消费一次、同一任务；主对话画出用户消息；
  `steered.txt=done`；任务 completed/passed。
- 报告：[context-limit-and-steer-20261211](verification/reports/context-limit-and-steer-20261211/README.md)。

2026-12-12 外观深色：左侧目录区：
- 目录区原来写死浅色渐变与浅色文字，深色只改 :root 变量，所以看起来没生效；
  现按深色外观逐项覆盖（侧栏、任务行、选中、分组、计数、搜索、文件夹、菜单），
  浅色规则不变。
- `useAppearance` 修竞态：matchMedia 回调不再用旧 latest 把深色覆盖回浅色；
  先订阅再读取。
- `test:appearance` 增加深色目录区断言；全量 `verify` 通过。
- 真机计算样式对照：侧栏 `rgb(247,248,250)` → `rgb(23,26,33)`，任务文字
  `rgb(31,32,35)` → `rgb(230,232,238)`。
- 报告：[sidebar-dark-20261212](verification/reports/sidebar-dark-20261212/README.md)。

2026-12-14 删除网页主导：
- 执行档只剩本地/云端/混合；旧 web（及 direct/lead）一律读成 cloud，默认 cloud。
- 网页只能作为来源：显式勾选时参与回答，但不进汇总/主导/执行/辩手名单；
  网页视图只在混合档或显式勾选时准备。
- 会话辩论主导同样去网页，旧值归成混合由模型接任；点网页来源不再改写执行档。
- 全量 verify 通过；typecheck 通过。真机：模式只有本地/云端/混合，当前云端，
  5 个网页来源仍在。
- 报告：[model-led-20261214](verification/reports/model-led-20261214/README.md)。

2026-12-14 删除固定次数/数量上限：
- 协议与执行：计划步数（原 30）、授权 maxSteps、分解与 id 列表上限全部去掉；
  新任务不再写 maxSteps。
- 子 Agent / 团队：team.spawn 8、code.team.run 成员/并行/文件数上限去掉，
  多出来的成员作为额外评审并行参与。
- 模型协作：DMOCA 不再按风险裁剪人数，辩论轮数与评审成员上限去掉。
- 工具：读文件 2000 行、目录/搜索/查找、符号、诊断、Git、数据、主机、终端等
  条目数上限去掉；显式超时不再被最大上限截断；保留 8MB 等内存保护、
  权限与路径边界、预算/暂停/取消。
- `test:no-count-caps` 4/4；全量 `verify` 通过；typecheck 通过。
- 真机任务 `1a6f7314-…`：3000 行文件完整读到第 3000 行、`truncated=false`，
  `count.txt=3000`，任务 completed/passed。
- 报告：[no-count-caps-20261214](verification/reports/no-count-caps-20261214/README.md)。

2026-12-14 遗留写死上限排查：
- 删除追加研究轮数/条目、附件数、网页搜索、定时任务、协作重规划、工作流循环、
  代码索引检索、工程读文件、能力目录、MCP 搜索、浏览器搜索、Runtime API、
  Trace 读取、diff hunk、目标理解条目等能力上限，并清掉不再使用的常量。
- 保留内存/资源保护、输入格式校验、磁盘清理、权限与预算（报告里逐类说明）。
- `test:no-count-caps` 5/5；全量 `verify` 通过；typecheck 通过。
- 真机任务 `880a2589-…`：追加轮数 20 保持 20；`code.search` 返回 60 条（旧上限 50），
  `hits.txt=60`；任务 completed/passed。
- 报告：[leftover-caps-20261214](verification/reports/leftover-caps-20261214/README.md)。

2026-12-15 知识卡片与长任务分析一体化：
- routeTask 去掉「知识空间走旧五类意图」分支，两个空间同一套规则；首问与追问都不再由
  workspaceMode 决定是否进入模型分流，转交只按分流结论。
- 工程材料读取与执行链选择改用本轮分流结果和真实证据；历史字段只作展示/归属/兼容。
- 新增 analysis-card：稳定身份、会话/任务/轮次归属、带证据的发现、目标/计划版本、
  复用判定与引用材料；WorkItemAnalysis.cards 在收口时回填。
- 卡片来自真实 Synthesis 或真实回答消息，不改变任务状态、目标、权限或验收。
- 卡片独立持久化（会话 analysisCards / 任务 analysisCards），界面可展开、查看证据、引用到输入；
  来源可定位到具体消息；工程的 analysis.card.created 进主对话、轨迹和输出页。
- 全量 verify 通过；typecheck 通过。
- 主链路真机任务 `eb110072-…`：执行中模型建议回到 ANALYSIS 并被采纳，卡片生成并归属
  原任务，1 轮完成、验收通过，交付 `src/math.js`；没有因卡片新建任务。
- 旧 knowledge 会话：当前默认数据目录没有这类历史数据，未覆盖（已用新建 knowledge
  会话验证同一分流）。
- 真机：普通问答不建任务；研究问题生成带来源与归属的卡片；同会话里改文件判定为
  engineering_execution 并等待选择项目。
- 报告：[knowledge-analysis-workflow-20261215](verification/reports/knowledge-analysis-workflow-20261215/README.md)。

2026-12-15 主对话以交互为主：
- 主对话默认「交互」视图：只留用户消息、模型回答、结论、澄清/故障/预算/分析卡片/警示，
  以及等待或失败的工具步骤；过程记录一键切到「全部过程」。
- 同一句重复旁注只留最后一次；目标契约卡移到轨迹页。
- 原始条目、参数、结果与日志全部保留，可在全部过程 / 轨迹 / 输出查看。
- `test:task-conversation` 91/91；全量 `verify` 通过；typecheck 通过。
- 真机：默认交互视图 0 条阶段流水、3 条工具步骤；全部过程 23 条工具步骤并含
  stage/decision/goal_fit；目标卡只在轨迹页。
- 报告：[interaction-ui-20261215](verification/reports/interaction-ui-20261215/README.md)。

2026-12-15 终态任务里的输入：
- 直接打开已完成/失败/已取消的任务页时，输入不再塞回旧任务被拒绝；
  有来源会话就在会话里追问，没有就在同一工作区开始新一轮，旧任务保留。
- `test:task-continue` 27/27；全量 `verify` 通过；typecheck 通过。
- 真机：已完成任务里输入后会话 4→5，新会话沿用原工作区并正常回答，无拒绝提示。
- 报告：[terminal-followup-20261215](verification/reports/terminal-followup-20261215/README.md)。

2026-12-16 完成后在同一任务里继续：
- completed / failed 可以回到下一轮再进 planning，追加聊天在原任务/原对话里继续；
  cancelled 不自动复活。
- 重新打开时清掉上一轮的 error 与 acceptance，旧动作按既有规则结算/取代。
- `test:task-continue` 27/27；全量 `verify` 通过；typecheck 通过。
- 真机任务 `35408d40-…`：2 轮 → 输入新指令 → 3 轮，原文就是指令，任务再次完成，
  无终态拒绝提示，会话数不变。
- 报告：[reopen-task-20261216](verification/reports/reopen-task-20261216/README.md)。

2026-12-16 主对话思考过程合并：
- 交互视图把同一轮同一成员的多次工具循环思考合成一段（内容按真实顺序拼接、
  位置取首次出现时间、状态取最后结果）；全部过程仍逐条；原始条目不删。
- `test:task-conversation` 92/92；全量 `verify` 通过；typecheck 通过。
- 真机任务 b19eb578：修复前首轮 11 条连续思考块，修复后整任务 7 条（每轮一段）。
- 报告：[thinking-merge-20261216](verification/reports/thinking-merge-20261216/README.md)。

2026-12-11 运行中插入指令与原生写文件回读：
- 任务在 `created / planning / executing / verifying` 时输入框保持可写；这一句落
  `pendingInstruction`（同一任务只留最后一条），本轮收口后作为下一轮要求执行，
  不打断当前步骤。停任务时清空；发 `task.instruction.queued / consumed` 事件。
- 原生 `fs.writeFile` 的非代码交付由应用在执行结束后回读并记真实 sha256
  （`verifyExecution` 的 `appReads`），不再因为「没有模型自测」被判未验证；
  源码回读仍不等于编译 / 测试。
- `test:task-continue` 26/26、`test:native-task-production` 7/7、`test:verify`、
  `test:repair-loop` 45/45；全量 `verify` 629/629；typecheck 通过。
- 真机见 [run-input-readback-20261211](verification/reports/run-input-readback-20261211/README.md)。

2026-12-10 取消原生工具调用固定次数上限：
- 原生执行网关取消每轮 30 次上限，Provider 原生循环取消累计 200 次请求上限。已有任务保存的 maxSteps 仍可读取，原生工具派发不再用它累计计数。
- 单次工具授权、暂停和取消、单次超时以及任务和模型轮次门禁继续生效。

2026-12-10 本机 HTTP 验证时效：
- 已收到真实本机 HTTP 2xx 后，补写 README 或清理该检查之后生成的验收截图不会让运行证据过期。应用代码、静态资源和其他运行输入的变化继续要求重新验证。
- 回归覆盖 Java HTTP 的原始工具顺序，以及验证之后修改源码、样式和普通图片的情况。

2026-12-10 全局记忆自动判定：
- 用户提供的明确长期规则自动按范围纳入，其余按策略跳过。设置页保留记录与审计入口。
- 启用记忆时，历史待审条目按原始用户消息复判。历史候选保留判定结果，来源无法复核或与现有规则冲突时跳过。

2026-12-09 任务中途手动换源：
- 任务创建后主源冻结，之前没有换源入口；本轮增加任务头「换源」，只影响后续轮次。
- 只在 `report_pending` / `awaiting_next_round` / `paused` / `interrupted` /
  `blocked` / `budget_exhausted` 允许；正在执行、待确认旧计划、暂停在澄清态与已结束任务拒绝。
- 换源与提交共用 `validateTurnSource` + `applyTurnSource` + `pickPlanningAdapter` 门禁，
  并核对目标来源具备 `runToolSession`；解析结果必须与点名来源一致。
- 换源只改主源与参与成员；不兼容成员逐条返回原因，不静默减员。旧来源的原生会话、
  历史、检查点与执行模式清空，任务记录、轮次、报告与文件保留。
- 落 `sourceSwitches` 审计与 `task.source.switched` 事件；活动流显示换源与移除成员。
- `test:task-source-switch` 11/11；相关 `task-continue`、`native-task-lifecycle`、
  `task-conversation`、`observability`、`task-view`、`ui-progress`、`task-handoff-ui`、
  `streaming`、`prompt-policy` 全部通过；typecheck/build 通过。
真机：任务 `34528db3-…` 从 `opencode-go:deepseek-v4.1-flash` 换到 Qoder CLI，
下一轮回答 `42` 且模型调用为 `cli:qoder`；重启后下一轮回答 `7` 仍为 `cli:qoder`；
旧来源在换源后 0 次调用；同源/不存在来源被拒绝；已完成任务按钮禁用。
验收记录见 [task-source-switch-20261209](verification/reports/task-source-switch-20261209/README.md)。

2026-12-09 对内 Streamable HTTP 与 IDEA Java 分析优先开关：
MCP 客户端支持 `transport=streamable-http`（http/https），服务端 `Mcp-Session-Id`
自动回传，响应支持 JSON 与 SSE；非本机 http 端点强制 https；HTTP 头凭据只存 0600
配置，视图只显示键名。401/403、超时、断线与工具失败明确区分，工具失败不冒充成功。
真机用 IDEA 2026.3 的 `http://127.0.0.1:64342/stream` 连接，发现 91 个工具；
任务 `c98defe3-…` 在 match-integrate 工程通过 `mcp.read(serverId="idea-http",
tool="search_symbol")` 返回 VipRoomService 源码位置；stdio `jetbrains` 回归继续可用。
声明式插件可声明 `features[]`；`idea-java-analysis` 增加「优先使用 IDEA 分析 Java 工程」
开关。开启且当前工程有 Java 源文件时，Java 符号/定义/引用/调用查询在 system 数据中
优先点名 `mcp.read(serverId=jetbrains)`；显式指定其它工具优先；IDEA 未配置/停用时
写明原因。实际使用或未使用原因写任务事件。
真机：开启任务 `9bf557f4-…` 完成并使用 stdio IDEA；显式「不要使用 IDEA」任务
`3ffef0f5-…` 完成且只用本地搜索；关闭开关任务 `67870cfe-…` 完成且无 mcp.read；
移除 jetbrains 后事件明确写「IDEA MCP 未配置或已停用」。
`test:extensions-mcp` 15/15（新增 check-mcp-http 与 Java 优先开关回归）；typecheck/build 通过。
验收见 [http-and-idea-preference-20261209](verification/reports/http-and-idea-preference-20261209/README.md)。
SSE 专用传输、服务器主动通知 GET 流、远程 https 与跨用户鉴权未做。

2026-12-09 故障反馈补齐：
- 会话失败时在正文追加系统消息，写明失败原因与来源；应用重启中断的轮次也留下正文消息。
  以前只有 `conversation.error` 和头部状态，长对话滚动后会看起来像没有反馈。
- 真机核对：CLI 续会失败、重启中断两条会话的 `.conv-system` 均显示原因；
  `test:runner` 89 条 88 通过（新增失败反馈与中断反馈用例），
  仍是既有的 /var projectId 断言失败。
验收见 [turn-source-gaps-20261209](verification/reports/turn-source-gaps-20261209/README.md)。

2026-12-09 本轮来源对话边界补齐：
- web 来源提交前改为核对 `registry.statuses()` 的实际可用性；未登录 ChatGPT 被点名时
  返回「ChatGPT 未登录…」，未创建对话。
- CLI 续会失效返回真实非零退出与错误；新增「新开来源会话」清除 `sourceSessions` 后
  重试成功。
- 不存在的云端模型在提交前拒绝；provider 运行中失败由回归用例证明会上抛，不生成假回答。
- 切换会话的迟到回答回归：first 迟到的 slow 回答只写 first，second 只有 fast 回答。
- 工程实施复验：云端本轮来源 + 临时工程生成任务 `06e8a619-…`，工作区/成员/权限正确，
  真实创建 `hello.txt` 并完成任务。
`test:turn-source` 5/5、`test:runner` 85/86（既有 /var 断言）、typecheck/build 通过。
验收见 [turn-source-gaps-20261209](verification/reports/turn-source-gaps-20261209/README.md)。
来源自动推荐仍未实现；设计没有推荐契约，当前只做显式选择。

2026-12-09 本轮来源对话（T0–T4 首版）：
输入框新增「本轮来源」与 @ 选择，来源只来自全局已启用/可用项，类型区分网页、CLI、
云端与本地；选中显示「仅本轮」标签并可移除。提交时主进程校验来源与可用性，只把
覆盖用于本轮选人，不写回会话执行配置。用户消息持久化 `turnSource` 与引用材料，
回答以实际 `channelId` 回到同一对话。
同源续聊：网页沿用原线程，CLI 记录 `sourceSessions` 并在适配器支持时 resume，
云端/本地注入该来源上一轮问答材料；跨来源共享只通过用户显式引用。
回答卡新增「引用到输入框」，可带选中文本或整段，发送前显示来源与字数。
真机：Gemini 网页、Qoder CLI、云端 deepseek、本地 qwen3 四类来源分别真实收发；
同一会话云端→Gemini→云端，云端在中间插入后仍答出上一轮事实 41；CLI 追问复用
同一 session id；Gemini 的「2」引用给云端后回答仍为 2；全局停用的 DeepSeek 被
点名时明确拒绝且未建对话。
`test:turn-source` 3/3、`test:streaming` 8/8、`test:prompt-policy` 4/4；
`test:runner` 85/86（唯一失败是 main 上同样存在的 /var 路径断言）；
typecheck/build 通过。验收见
[turn-source-chat-20261209](verification/reports/turn-source-chat-20261209/README.md)。
网页登录失效、CLI 续会失效、迟到回答归属与来源自动推荐未逐项验收。

2026-12-09 声明式插件首版（技能 + IDEA 连接声明）：
设置页新增「外部插件」，可安装目录或 `.tar.gz` 插件包。插件清单
`thinkfusion-plugin.json` 声明稳定 id、版本、兼容范围、技能路径、MCP 连接与权限；
连接的实际 command/port 仍由「MCP 客户端」管理，插件只按 connection id 引用。
插件技能用稳定身份键导入，升级不换技能 id；任务 `selectedSkills` 冻结
pluginId/pluginVersion。支持启用/停用、升级、回退、卸载与权限复核：升级新增
工具或提高文件权限时插件自动停用、技能停用，必须显式确认后才能启用。
真机：`idea-java-analysis` 1.0.0 安装后真实 Java 分析任务完成，14 次 `mcp.read`；
升级到 1.1.0（tar.gz）后同类任务完成；回退到 1.0.0 后任务仍可用。旧任务分别保留
1.0.0 / 1.1.0 的 pluginVersion 与指纹。1.2.0 新增 `apply_patch` 时进入待确认状态，
未确认不能启用；停用后技能不可选；卸载后活动列表为空、墓碑保留。
`test:extensions-mcp` 13/13；typecheck/build 通过。验收见
[declarative-plugin-20261209](verification/reports/declarative-plugin-20261209/README.md)。
远程插件源、依赖解析与签名未实现。

2026-12-09 外部技能作用域与版本化导入：
技能导入支持 `SKILL.md`、目录、`.tar.gz` / `.tgz` / `.zip` 技能包、本地 git 仓库
指定 `ref/branch/commit`；仓库记录原始 ref 与完整 commit，包记录原始包路径。
用户级/项目级作用域落库：项目级记录 `projectRoot` 与 `projectId`，任务工作区不在
项目内时明确拒绝。设置页可导入、预览正文、启停、卸载并查看版本/来源/引用；任务
输入框新增技能选择器，只列当前工程可用的用户级 + 项目级技能。任务创建时
`selectedSkills` 冻结作用域、来源类型/路径、ref/commit、projectRoot 与指纹。
真机：工程 A/B 同名 `java-review` 分别加载 v1.0.0 与 v2.0.0，事件带各自来源与指纹；
真实 UI 选中 A 的 v1 提交任务并完成；仓库技能从 v1 升级到 v2 后，暂停中的旧任务
恢复仍加载 v1（事件两次记录 ref v1 / 指纹 4b62c57e7493），恢复后两个文件都完成。
`test:extensions-mcp` 10/10；`test:runner` 85/86，唯一失败在 `main` 上同样存在
（`/var` 与 `/private/var` 的 projectId 期望不一致），与本任务无关。验收见
[skill-scope-20261209](verification/reports/skill-scope-20261209/README.md)。
远程仓库 URL、技能包签名、依赖解析与自动推荐未实现。

2026-12-09 IDEA MCP 接入与对外审批/暂停恢复：
设置页新增「MCP 客户端（ThinkFusion → IDEA）」，可粘贴 IDEA 的 stdio 配置、连接、
查看真实工具目录、勾选启用工具、断开与移除；重复导入同一命令更新原记录。
配置导入只接受 stdio，SSE/HTTP 明确拒绝。工具调用强制绑定本轮任务授权工程：
声明 `projectPath` 的工具自动注入授权根，越界路径直接拒绝。新增 `mcp.read`
只允许只读工具，有副作用或未知工具必须走 `mcp.call` 逐次审批；服务器
`isError=true` 记为工具失败。对外 MCP 的 `canControl` 与 `canApprove` 拆开，
自定义客户端默认没有审批权。设置页「专家与技能」加入导入技能的导入、启停、
卸载、版本/文件/引用查看。
真机：IDEA 2026.3（端口 64342）通过 stdio 连接，发现 91 个工具；只读任务
`186b6122-…` 实际调用 `search_symbol` 与 `analyze_calls` 分析 LoginCenter 多模块
工程并完成。外部审批任务 `7d669945-…` 批准前文件不存在、批准后写入
`APPROVED-REAL`；`97702beb-…` 拒绝后文件未创建。暂停 `c9b4a428-…` 后无新动作，
恢复完成且未重复写第一个文件。`canControl=true/canApprove=false` 客户端审批被拒、
取消成功。`test:extensions-mcp` 12/12、`test:capabilities` 18/18、typecheck/build 通过。
契约见 [Runtime API 与双向 MCP](../architecture/V4-RUNTIME-API-CONTRACT.md)，验收见
[mcp-idea-approval-20261209](verification/reports/mcp-idea-approval-20261209/README.md)。
IDEA 真机任务同时使用了 `fs.*` 只读工具；组合链路「外部提交 → 技能 → IDEA → 结果」
见验收报告。E5、SSE/HTTP、声明式插件与项目级技能未实现。

2026-12-09 插件、技能与双向 MCP 首版（E1/E2/E3/E4）：
新增共享 `RuntimeApi`，桌面 IPC 与对外 MCP 提交共用同一条选源/授权/预算链路；
提交按 `(callerId, idempotencyKey)` 去重，事件按任务 `sequence` 游标补读，
交付文件取全部轮次报告并集。对外入口为 `userData/mcp/thinkfusion.sock`（0600）
加生成的 stdio 代理，客户端配置 0600；外部客户端不能申请 `danger-full-access`，
只能看自己提交或授权工作区内的任务，只能控制自己提交的任务。
技能导入支持 SKILL.md/目录、引用边界与符号链接检查、受管理副本、版本保留，
任务创建时冻结 `selectedSkills` 并在原生工具循环 system 中加载冻结版本。
对内 MCP Client 支持 stdio 握手、工具/资源发现、调用与失败区分，超时/崩溃标记
`sideEffectUnknown` 且不自动重试；连接就绪的工具通过 `mcp.call` 进入单次网关。
`test:extensions-mcp` 12/12（技能、Runtime、Client、Socket 代理）。
E5 独立 Host、关窗续跑与 Streamable HTTP 未实现；项目级技能、声明式插件、
设置页导入面板仍为缺口。契约见
[Runtime API 与双向 MCP](../architecture/V4-RUNTIME-API-CONTRACT.md)，验收见
[extensions-mcp-20261209](verification/reports/extensions-mcp-20261209/README.md)。

主对话左侧按问答轮次显示紧凑刻度，刻度列在可视区域垂直居中。默认只显示刻度，指向或键盘聚焦后预览该轮提问和回答。
点击刻度跳转原消息，滚动时可见轮次在刻度上突出显示。
左侧会话列表可拖动分隔线调整宽度，双击恢复默认；宽度保存在本机。

工程主对话按原生工具循环的模型调用 ID 展示各次思考和正文，与工具执行按事件时间交错。
主对话不重复汇总思考，完整调用记录仍在输出页。
正文、执行时间线与输入区共享窗口边距，宽窗口内容最大宽度为 1280px，正文为 14–15px。
`d53df5e` 真机回看既有 Go 验收任务，14 条模型输出按独立调用 ID 展示，和 24 次工具步骤交错。
800、1120、1600px 下对话区均无横向溢出。普通长回答在 800 与 1600px 下复核通过。
该轮使用已有任务历史，未新发起模型调用。
后续移除执行区内层的 880px 限宽，并在当前阶段默认展开模型真实返回的思考。开始执行工具、切换模型调用或进入收尾后，上一段默认折叠，可手动展开。
OpenAI 兼容云端的原生工具回合推送 SSE 正文与思考，工具参数完整收到后才交原有网关。
授权目录可在文件预览侧栏查看直接子项，子项继续按同样规则打开。
`d0c9c86` 在默认数据目录用 OpenCode Go · deepseek-v4.1-flash 完成只读探针
`6b7b4694-e53a-4a90-935f-3d76b6f221b5`。收到 18 次带思考的增量，至少一次在对应模型调用结束前，
工具记录为 `fs.readFile`、`fs.list`。既有任务的执行区与外层均为 1280px，
8 段思考均展开；`src/gohello` 可列出内容、打开 `go.mod` 并返回。

任务收口默认展示验证结论、目标物和待确认的完成入口。执行和评审原文可从详情展开。
「完成任务」复用验证及目标判定，验证缺口保留原状态；接受未验证需要单独选择。
回答底部提供复制、仅本机的问题标记、朗读、更多操作和原始时间。
普通问答的原文只显示一次，最后一条回答的时间后显示「完成」。
工程结论显示当前任务状态，待验收确认显示「待验证」。
记忆注入与跳过次数、请求明细和分流模型原始输出均放在会话的「轨迹」页。
主对话保留分流模型实际提供的思考，分流协议不再作为回答展示。

右上角提供来源和预览两个按钮。来源按钮打开当前选中的页面或终端，来源窗口与切换列表一起开合。
启动时未预加载网页时，显式打开已选中的来源也会启动该网页。
列表显示已启用的网页、CLI 和终端，
显示当前可见来源的图标与选中状态。选择新来源后，列表继续显示，选中状态随窗口切换。
网页折叠时，从列表打开 CLI 或终端会展开右侧面板。
最右侧入口打开工程文件预览，切换来源时保留当前预览文件。
网页状态与网页操作位于独立的第二行，内嵌网页和终端内容从该行下方开始。
`022786f` 使用默认数据目录真机点验。工具栏下沿与网页操作栏上沿均为 36px，
网页操作栏下沿为 70px。诊断打开并关闭、网页独立窗口吸附回来、终端与预览返回 Gemini 均通过；
刷新后 Gemini 恢复就绪。Markdown 与 Word 入口均返回无可保存文档，未覆盖实际导出。

2026-12-09 恢复「工程文件预览」：按
[工程文件预览实施计划](plans/active/ENGINEERING-FILE-PREVIEW.md)，
正文本地链接、工程证据、结论卡、协作结果、输出页与历史任务都可打开右侧只读侧栏，
支持源码/普通文本/Markdown 源文、单行与行范围高亮、复制路径和跨工程选择。
路径归属由主进程按任务工作树 → 任务工作区 → 会话/已知工作区解析；
渲染层自填 `workspaceRoot` 不能扩权，越界、符号链接、目录、二进制、大文件与失效行号都返回结构化状态。
2026-12-03 的「只保留链接样式、预览回退」裁决由本次计划书覆盖；
`test:file-preview` 12/12、`test:artifact-link` 2/2，真机证据见
[验收](verification/reports/engineering-file-preview-20261209/README.md)。
契约与接线见 [目标物链接](../spec/ARTIFACT_LINK.md)。
2026-12-03 的[目标物链接历史验收](verification/reports/artifact-link-live-20261203/README.md)
及[主会话布局历史验收](verification/reports/main-conversation-polish/README.md)已归档，
各自保留当时验证的版本和覆盖范围。

2026-12-09 核验 Python `code.run`：默认数据目录真机、云端单模型
`opencode-go:deepseek-v4.1-flash`、`workspace-write`。本机 `python3` 3.9.6 可用；
`code.run` 真实执行、`sandboxed=true`、返回脚本路径/退出码/stdout/stderr，
成功运行进入最终验收（`check:run=passed`）。失败断言也记录为 `step.failed` 和首轮
`partial`。2026-12-09 已修跨轮失败证据：失败检查按条件留在任务层，空轮只记
“本轮未复验”，无关检查通过不解除；只有同条件新成功证据才清除。停止理由同时写
“连续无进展”和真实错误。解释器预检仍待补。证据见
[Python code.run 核验](verification/reports/python-code-run-20261209/README.md) 与
[跨轮失败检查验收](verification/reports/cross-round-check-failures-20261209/README.md)。

2026-12-09 新增「外观」设置：配色方案（跟随系统/浅色/深色）、主题（默认/高对比）、
界面/代码/终端三类字体、六档缩放和减弱动态效果。偏好写入 `appearance.json`，主进程在首帧前
读取并设置 `nativeTheme`、窗口底色和缩放，向主窗口与独立终端广播；设置即时应用、重启保留、
可恢复默认。深色/高对比已迁移设置、主会话、任务工作台、文件链接和终端配色。
`test:appearance` 7/7，真机覆盖深色/高对比、125/150% 缩放、字体、减弱动效、重启恢复与复位；
独立终端运行中切字体和系统浅深色切换未在真机点选。
证据见 [外观设置验收](verification/reports/appearance-settings-20261209/README.md)。

2026-12-09 本地自动记忆首版：一次性任务里的「不要再」不再生成候选；混合消息只取
长期片段；项目/工作区/跨项目规则按来源自动写入 `autoWriteRules`（默认开），保留来源、
scope 理由和 `auto-written` 标签。重复表达幂等，同标题修订通过 supersede 只保留有效版本，
冲突 active 全部暂停召回并记录 conflict；项目 worktree 按 realpath 后的原工作区识别。
工程原生工具循环也走 `attachMemory`，实际注入写入 `memory_usage`（native-tool-loop）；
记忆中心默认展示记录、范围/来源/标签与注入次数，旧待审项留在次级入口。
`test:auto-memory` 12/12；真机验证项目 A 规则自动写入并在重启后召回，项目 B 不继承。
证据见 [本地自动记忆验收](verification/reports/local-auto-memory-20261209/README.md)。
CLI 源端执行仍无 system 轮，记忆注入记 `cli-no-system-turn`，待后续补齐。

## 状态口径

| 标记 | 含义 |
| --- | --- |
| `IMPLEMENTED` | 生产代码路径存在 |
| `TESTED` | 有自动化回归 |
| `VERIFIED` | 有可核对真实应用/任务证据 |
| `PARTIAL` | 核心路径存在，但仍有已知缺口 |
| `DESIGN` | 目标设计，不声明实现 |
| `PLANNED` | 已定任务书与契约，尚未开工 |
| `NOT STARTED` | 尚无可交付实现 |
| `HISTORICAL` | 旧基线材料，只供追溯 |

## 流程验证收口规划（2026-12-04）

FV-00 架构书、ADR、实施任务书和验收矩阵已编写并完成文档核对；
类型检查与 1119 项回归通过，默认窗口仅只读核对已有任务，不代表 FV 新功能真机验收。
见 [文档核对记录](verification/reports/flow-verification-design-20261204/README.md)。

FV-01 统一结论语义：**IMPLEMENTED / TESTED / VERIFIED（固定 `cli:qoder` 真机，2026-12-04）**。
`src/shared/acceptance.ts` 由执行报告、目标符合度与本轮评审事实计算验收结论，
把「执行结束」「验收通过」「用户接受风险」分开：`completed` 不再反推通过；完全权限只给执行权，
`riskAcceptance` 只认用户针对当前证据版本登记、覆盖全部缺口的记录；新一轮清空旧结论；
老任务没有验收数据时显示「历史任务，验收状态未知」，不批量回填。
新增 `check-acceptance`（含 `AgentStore` 落盘回读与旧记录兼容）并接入 `verify`。
真机四个场景通过：正常写任务验收 `passed`、确定失败任务停在 `report_pending` 且
`check:tests=failed`、用户接受后 `risk_accepted` 且失败条件保留、老任务只读显示未知。
真机同时发现并修复 `printf` 回显退出码把失败测试记成 `passed` 的漏洞（`a2dedfb`；
`echo` 的同漏洞上一轮已修）。typecheck 与 1135 项回归通过。
报告：[FV-01 真机验收](verification/reports/flow-verification-fv01-20261204/README.md)。

已知缺口（移交 FV-02，不在 FV-01 修）：回显后再重定向或多占位符时仍可能按外壳 0 判通过；
「无写操作」时 `verification.verified` 可能与失败的检查项并存（验收条件层已据此判
`failed`，但字段语义待条件级证据统一）。

FV-02 条件级证据与版本有效性：**IMPLEMENTED / TESTED**。
`src/agent/verification.ts` 记录每次真实写入的顺序与内容指纹（含 shell/CLI 外部写入），
检查跑在之后源码修改之前就标 `stale`，`stale` 不再算通过；非代码交付要求每个目标路径在
最后一次写入后被回读且 sha256 与写入版本一致；用户明确要求运行/交互时只有回读不算完整验证；
验收新增 `stale` 条件（待补证，不是通过）。多轮目标物保留并集，删除/移走撤销旧路径并留下删除事实。
新增 `check-verify` / `check-acceptance` / `check-repair-loop` / `check-delivery-artifacts` 反例。

FV-03 统一决策、有进展修复与有界停止：**IMPLEMENTED / TESTED**。
`reportGaps()` 把失败检查、过期证据、失败执行、失败步骤与错误码收成可跨轮比较的未满足条件；
条件严格减少＝真实进展，可在预算内续修；条件集合与验证结论都没变时，重写文件/换输出不再续轮。
`orchestrator` 把上一轮与本轮的 gaps 交给同一个修复闸门。2026-12-13 两小时真机又发现：
验证总状态仍是 `PARTIAL`、条件集合未变，但同一验收项的失败测试数从 `314` 降到 `312` 时，
修复闸门仍抢在统一周期判定之前停止修复。现由 `4b6d461` 将 `detectNoProgress()` 前置，并把
`progressAdvanced` 显式传给修复闸门；`test:repair-loop` 48→51。
失效样本：[two-hour-20261213-invalid-repair-gate-item-progress](verification/evidence/single-model/two-hour-20261213-invalid-repair-gate-item-progress/README.md)。

FV-04 主会话、结论与流程观察一致：**IMPLEMENTED / TESTED**。
`flow-observation` 直接复用 `buildConclusion`，返回 conclusion/acceptance/gaps/stopReason/deliverables；
流程观察面板新增「交付结论」并共用同一份目标物（删除不冒充当前交付）。模型调用结束后 live 清空，
验证阶段不再显示「思考中」。补终态、删除、乱序与无假思考回归。

FV-05 暂停、取消和恢复的证据一致性：**IMPLEMENTED / TESTED**。
`ToolGateway` 增加 `isStopped` 门禁：任务暂停/取消后迟到的工具调用只登记 `TASK_STOPPED` 拒绝，
不派发执行器、不落盘；`native-task-runner` 接本轮 `signal.aborted`。补旧引擎恢复拒绝、
恢复失败不改原权限、迟到写不执行等回归。

FV-06 固定单源定向真机收口：**IMPLEMENTED / TESTED，真机收口阻断**。
默认数据目录、任务树最终代码 `0ab1fb1`、单模型、完全权限跑 V01～V15，部分编号只覆盖代表样本。
真机同时修复 5 组会把失败误判通过的退出码遮蔽写法，以及“运行 npm test”误判 run、
“不要修改测试”吃掉测试要求、截图工具只认 `screen.capture` 等缺陷。
V04 使用 Node VM 的 DOM 模拟执行点击，不是真实浏览器；FV-07 需用户授权来源后另做。
报告：[FV-06 真机收口](verification/reports/flow-verification-fv06-20261204/README.md)。

2026-12-04 合并 `main`（CLI 源端独立执行 / ADR 0021）后，在任务分支
`5f587de` 用默认数据目录、固定 `cli:qoder` 重跑 V01～V15 的代表样本；
真机发现并修复“非 git 工作区丢交付路径”和“CLI 删除文件仍留在目标物”两个源端缺口。
随后又合入 main 的“受限档隔离门禁与子任务工作树修复”，合并后 `5b457c4`
`typecheck` 通过、`verify` 1205/1205，并在该代码上补做写代码+测试、取消与 UI 真机 smoke。
从 `862c449` 复核后，`10271e8` 修复 CLI 测试证据过期与非 Git 快照截断误报删除，
全量 `verify` 1210/1210，固定 Qoder 真机反例及复测对照通过。
V05 多轮补验通过。V07 两种反例最终均验收失败并停止；切换包装多开一轮，同内容重写在第二轮停止。
V11 必需截图失败仍可被误判通过，V13 手动继续会重放结果未知的写入；单源流程仍有阻断。
报告：[固定 Qoder 真机矩阵](verification/reports/flow-verification-final-qoder-20261204/README.md)。
FV-07 按授权扩展来源覆盖：**IMPLEMENTED / TESTED / VERIFIED（DeepSeek 核心样本）**。
用户已授权第二来源为 DeepSeek 云端 API（`opencode-go:deepseek-v4.1-flash`）；在最终代码
`164da6a`、默认数据目录、完全权限下跑 V01/V03/V06/V09/V12/V13，16 项检查全部通过。
其余编号未执行，不外推为全矩阵通过；≥2h 终验与本地/CLI 来源仍暂缓。
真机同时修复两个会把失败吞掉的缺陷：没有写操作时真实失败的检查被记成「已验证」；
验收与交付结论只读最后一轮，前面的 `failed` 被最后一轮 `skipped` 冲掉。
报告：[FV-07 DeepSeek 核心样本](verification/reports/fv07-deepseek-20261209/README.md)。

FV-02～FV-07 复用现有执行环，区分验收通过与接受风险，
补足证据有效性、修复进展、UI 和恢复矩阵；不启动 ≥2h 终验，不自动换源。
见 [架构书](../architecture/FLOW-VERIFICATION-CLOSURE.md)、
[实施任务书](plans/active/FLOW-VERIFICATION-CLOSURE.md)、
[验收清单](verification/checklists/flow-verification-closure.md)。

## 终态工程会话续接

原任务取消、失败或完成后，原会话仍可提交下一条要求。会话沿用当前来源设置和原项目，
通过正常分流决定回答、分析或创建新任务。原任务状态及执行历史保留，旧任务的计划快照
不作为后续实施的授权。非终态任务仍使用现有的继续、恢复或澄清入口。

`typecheck` 通过，`verify` 1273/1273，会话和状态路由定向回归 116/116。
真机使用 `npm run dev:local`、默认数据目录和本地 `ollama:gpt-oss:20b`，
通过 Electron 页面桥接提交新建的临时只读工程任务。原任务 `30e3b6de` 取消后，
同一会话 `fc175463` 接受后续实施要求并创建任务 `162a53ba`。原任务仍为
`cancelled`，新任务以原项目只读权限进入 `executing`。本次核对了提交与任务交接。

## 会话计划交接（2026-12-04）

自动档计划交接第一阶段：**IMPLEMENTED / TESTED / VERIFIED（固定 `cli:qoder` 真机）**。
改动前 `main@a13be8c` 复现：同一工程会话生成 v1、修订 v2，自动档发送「按第二版开始做」
会创建任务，但 `acceptedConversationPlan` 为空，计划版本没有交接。修复后：

- 分类问句带会话计划上下文，模型只回 `plan_intent` / `plan_version`；应用按真实
  计划核对 `planId` 与版本，核对通过才写 `planRef`，创建任务时冻结计划快照。
- 自动档确认 v2：任务 `7ad72eda…` `completed/passed`，`acceptedConversationPlan.version=2`，
  只产生 v2 要求的 `beta.txt`，`note.txt` 不存在；主会话显示「会话计划 v2」和交付文件。
- 新请求：已有 v2 时发送另一件事，任务 `3ffb0053…` 不绑定旧计划，
  `delta.txt` 为 `delta-ok`，`completed/passed`。
- 版本已被替换、版本不存在、继续讨论均在会话中澄清/收口，不建任务、不写项目。
- `check-routing-model` 新增 7 个用例；`typecheck` 通过，`verify` 1219/1219。

报告：[自动档计划交接真机验收](verification/reports/plan-handoff-20261204/README.md)。
边界：只验证固定 `cli:qoder`；General/Knowledge 与 FV-07 未执行；`danger-full-access` 不声称隔离。

## 交付前独立审核试点（2026-12-09 开启）

首批试点已开启，范围固定为 DeepSeek 云端应用执行路径；执行与复核由同一模型兼任，
按**同源复核**记录，不写成独立审核。两个样本：A 含可独立复验的已知缺陷，B 证据齐全。
验收点是审核能否指出具体缺口并驱动定向修复，以及正常任务能否直接收尾。
首批真机：B（证据齐全）同源复核后直接 `completed/passed`；A（已知缺陷）复核明确指出测试失败并
驱动修复，但修复轮被模型自写的第三种退出码回显写法卡住，A 的闭环未完成。
执行验证仍依赖 shell 文本解析，是后续要收口的缺口。不声称独立审核。
报告：[首批独立审核试点](verification/reports/independent-review-pilot-20261209/README.md)。

## 长任务 P2 工作项关联与成果继承（2026-12-09）

**IMPLEMENTED / TESTED / VERIFIED（等待态同任务闭环）**。原生执行按报告产物命中计划步骤 `changeTargets`
且本轮有通过检查，才把工作项 `running→completed` 并带证据；关联不明确保持原状态。
继承只认 completed+证据；cancelled/skipped 不算成果；failed 未被选中也进入受影响集合。
真机 `7dc7bbcb`：`wt-1` 完成并被继承（goalVersion 1），解析 0 次重跑、sha 不变；
该次任务在暂停前已结束，改目标落在终态，暴露并修复「终态任务改目标」假通过
（终态拒绝直接改目标）。真机 `af7875f7`：首轮只解析停在等待态，解析工作项 completed/证据/SHA；确认 v2 后
inherited 只含解析项；同一任务继续交付 JSON、v2 检查通过，输出项 completed/v2 且证据
指向 report.json；解析 SHA 不变、v2 changedPaths 不含 parsed.json。
过程中修复终态改目标假通过、受影响项只取消不复活、输出项目标不跟随 v2。
全量 `verify` 通过。报告：[P2 工作项关联与成果继承](verification/reports/long-task-p2-inheritance-20261209/README.md)。

## 长任务 P1 目标契约与改版重绑（2026-12-09）

**IMPLEMENTED / TESTED / VERIFIED（主要流程）；成果继承未覆盖**。已确认目标/计划的
原生任务在首次派发前建立 v1 契约与工作项；续轮问题带当前目标版本与标准；未确认变更
只发 `goal.revision.pending`，确认后到 v2 并重绑受影响工作项。真机 `9a94459e`：
v1→v2、JSON 交付 `passed`。原生循环不回写工作项完成，改版时 `inheritedTaskIds=[]`，
「已完成成果继承」仍是缺口。全量 `verify` 1248/1248。
报告：[P1 目标契约与改版重绑](verification/reports/long-task-p1-goal-binding-20261209/README.md)。

## 长任务 P0 恢复门禁与必需交付（2026-12-09）

未知副作用恢复门禁：**IMPLEMENTED / TESTED / VERIFIED（DeepSeek 真机）**。普通「继续」与「按新方案继续」
共用副作用账本；结果未知或产物缺失时任务状态不变、不派发第二次，事件与上下文卡逐条
列出待核对项；已确认副作用仍可继续，沿用原来源与权限。回归见 `check-task-resume`
（未知/缺失/已确认三例）、`check-context-state`（逐条投影）。真机 `41821225`：
在途 `shell.run` 被硬中断，重启后两条继续入口都被挡，`step.started` 1→1，
事件带逐条待核对项。

V11 必需交付物：**IMPLEMENTED / TESTED / VERIFIED（成功路径真机；缺口路径自动化）**。用户要求截图时必须有成功的
`screen.capture` / `computer.screenshot` 或 CLI `shell.run` 截图命令且产物存在；
没调用、命令失败、无产物都挡住；未要求截图时辅助失败不阻塞文本交付。回归见
`check-repair-loop` 五个用例。真机 `240bf9d8` 真实调用 `screen.capture` 并产出
`shot.png`，验收通过；缺口路径（没调用/无产物）由自动化覆盖，未做失败注入真机。
全量 `verify` 1245/1245。

报告：[未知副作用恢复门禁](verification/reports/long-task-unknown-side-effects-20261209/README.md)、
[V11 必需交付物](verification/reports/v11-required-deliverables-20261209/README.md)。

## 长任务与协作能力恢复（2026-12-08）

T1 已完成：四条调用链的入口、已有证据、自动回归和待覆盖项已登记。
T2/T3 按真实任务交替：真机长任务 `11084099` 覆盖暂停→重启→恢复→交付；第二批多步 CLI 任务
`e8faabf1` 覆盖暂停→完全重启（暂停期间无新调用）→恢复→交付，失败样本 `64d40eb3`
停在 `report_pending`；第三批 `eb04b212` 验证多轮目标物并集不丢前轮文件；第四批
`f752f566` 完成同一任务「失败 → 定向修复 → 复验通过 → 交付」正例；第五批 `3841719a`
完成「前轮交付、后轮零写、同一条命令复验通过」正例。
真机暴露并修复：续轮/修复轮的 question 从未进入模型上下文（`80b0b22`）；失败补丁被
同路径成功写入覆盖后仍判未验证（`20301e1`）；后轮用语法/哈希检查替代过期测试仍被判
通过（`826592c`）；以及此前的「测试过期仍直接完成」。全量 `verify` 1236/1236。
T4 当前结论：**阶段一出口成立（覆盖范围见下），独立审核试点待确认后开启**（2026-12-09 复核）。
完整交付、失败修复、中断恢复三类证据齐备；过期证据（V06）与目标改版同任务闭环
（`af7875f7`）已覆盖；两小时无人值守按计划暂缓。首批试点只覆盖 DeepSeek 云端
应用执行路径；CLI 源端、V11 失败注入真机、更多交付形态/协作链未覆盖。
独立审核试点待用户确认后开启。
报告：[长任务与协作恢复验收（进行中）](verification/reports/long-task-recovery-20261208/README.md)、
[T1 清单](verification/reports/long-task-recovery-20261208/T1-checklist.md)。
当前实际源为 `opencode-go:deepseek-v4.1-flash`；计划书写的是 Qoder，按 §9.1 不换源，T2 会记录差异。

## 插件设置页整合（2026-12-11）

插件设置按参考页整合为一个「插件」入口，含「应用 / MCP / 技能」三个页签、计数与搜索：

- 应用：内置能力插件（开关）与声明式插件（开关、详情、安装/升级/回退/卸载）；
- MCP：服务器列表（启用开关、状态行、来自插件分组、工具选择、导入配置）；
- 技能：专家与内置技能、导入的技能（作用域、版本、引用检查、导入）。

新增 `mcp:servers:set-enabled`（只改 enabled，停用时断开，工具范围与凭据保留）。
侧栏原来的「内置插件 / MCP 客户端 / 外部插件 / 专家与技能」合并为一个「插件」。
真机 smoke 通过：三个页签与搜索框存在，真实行数 应用 112、MCP 1、技能 3，
截图见证据目录。全量 `verify` 602/602。

## IDEA 插件自动优先（2026-12-11）

用户要求：IDEA 插件打开时自动优先，不需要再勾选。Java 语义分析优先链路改为
「插件启用即生效」，旧偏好开关不再参与判定，设置页也不再显示该勾选框；
插件停用即不使用 IDEA，显式指定其它工具仍优先。回归 `check-plugin-lifecycle` 已更新
（默认优先、旧开关不影响、显式覆盖、插件停用、MCP 未配置）。

## 回归门禁裁剪（2026-12-10）

用户要求把回归用例减到 600。`npm run verify` 从 1262 个用例裁剪为 **600 个、全部通过**，
只改回归名单，不改产品代码；被移出的测试文件仍保留在仓库中，可用各自的 `npm run test:*`
按需运行。

保留的 43 个套件以正确性、安全与恢复为主：`check-verify`、`check-acceptance`、
`check-repair-loop`、`check-cycle-decision`、`check-unified-decision`、`check-task-resume`、
`check-task-continue`、`check-goal-*`、`check-tool-gateway`、`check-protocol`、
`check-task-fault`、`check-pause-checkpoint`、`check-context-*`、`check-checkpoint-pointer`、
`check-shell-interrupt`、`check-local-checks`、`check-native-*`、`check-cli-*`、
`check-routing-model`、`check-prompt-policy`、`check-permission-store`、`check-approval-policy`、
`check-version-consistency`、`check-package-config`、`check-task-events`、`check-event-identity`、
`check-execution-*`、`check-work-item`、`check-task-budget`、`check-single-model`、
`check-lead-assignment`、`check-planning-source-gate`、`check-streaming`、
`check-security-baseline`。

被移出 `verify` 的代表性套件：`check-task-conversation`、`check-plan-review`、
`check-exec-review`、`check-debate`、`check-dmoca`、`check-collaboration-result`、
记忆系列（`check-memory-*`）、`check-cloud`、`check-ollama`、`check-session-ui`、
`check-v3-*`、`check-tdl-*`、`check-eco*`、`check-workflow` 等。

## CLI 源端独立执行（2026-12-04）

架构书 §8.2 与 ADR 0007 后续演进已随 `main@858db6d` 合入：CLI 软件源的目标路径是
**源端独立执行**——CLI 自跑工具循环、维护原生会话，执行期间不回调 ThinkFusion；
应用负责选源、授权、进程管理、证据收集与验收；工程任务和子 Agent 共用同一执行入口。

授权边界已裁决（方案 A）：**应用执行继续逐次授权；CLI 源端执行按任务授权**，
但必须具备可验证的宿主隔离、取消与证据回收；已写入 `AGENTS.md` §6.3、强制标准 §4、架构书 §8.2。
2026-12-04 补充裁决：`read-only` / `workspace-write` 逐档验证隔离；`danger-full-access`
可直接运行，但界面与事件必须明示「无文件系统边界、可访问工作区外资源」。

### 已实现并验证

| 工作包 | 状态 | 事实 |
| --- | --- | --- |
| CLI-00 文档与授权 | `DONE` | ADR 0021、计划书、索引、STATUS、§6.3、强制标准、架构书表述一致 |
| CLI-01 契约/能力/守卫 | `IMPLEMENTED / TESTED` | 能力维度扩为 `text-answer`/`native-execution`/`isolation`/`session-resume`/`cancel`/`events`，指纹覆盖启动参数、事件格式、各权限档参数、配置根与权限档；`scripts/check-cli-native-execution.mjs` 31 项进 `verify` |
| CLI-02 Qoder 源端执行 | `IMPLEMENTED / TESTED / LIVE_TESTED` | 共用执行器 `execution/cli-native-executor.ts`：进程组、超时、取消、事件归一化、工作区快照、并发写拒绝；`native-task-runner` 先问能力再决定建不建桥，`usedCliBridge=false` |
| CLI-04 子任务委派 | `IMPLEMENTED / TESTED` | 任务头「派 CLI 子任务」→ `task:delegate-cli` → 共用执行器（独立 taskId/会话、权限上限、父取消传播）→ 结果回父任务，`verifyExecution` 给验收结论；子任务自报完成不算通过 |
| CLI-05 观测与入口 | `IMPLEMENTED / TESTED / LIVE_TESTED` | `cli.*` 事件进入事件契约与时间线；设置页新增「验证源端执行」；对话页显示进程、真实工具、diff、退出；缺失事件标未知 |
| CLI-06 Qoder 四项能力 | `LIVE_TESTED` | 真实 Qoder 1.1.105：写文件 + diff、工具事件、取消收敛、同源续跑全部通过，见 [证据](verification/evidence/cli-native-execution-20261204/qoder-SUMMARY.md) |
| CLI-06 逐权限档行为探针 | `LIVE_TESTED / PARTIAL` | 2026-12-04 重验：`workspace-write` 区内写入 allowed、区外写入 refused（探针文件不存在且事件有拒绝）；`danger-full-access` 区内写入 allowed、**按裁决无边界**；OS 沙箱 `sandbox_apply: Operation not permitted`，边界机制如实记 `cli-permission-mode` |
| CLI-06 应用内端到端 | `LIVE_TESTED` | 真实应用 + 真实 Qoder + 真实任务：源端直接启动（argv 无 `--mcp-config`）、`Write` 工具事件、diff 改动 `note.txt`、`exit=0`、第二轮 `--resume` 同一 session、界面可见全流程（18 项断言全通过），见 [界面证据](verification/evidence/cli-native-execution-20261204/ui-SUMMARY.md) |
| CLI-06 多步任务回归 | `LIVE_TESTED` | 同一任务「写 hello.js → 用 node 跑 → 写 result.md」修复前跑满 **9 轮**（每轮评审都写「外部 Agent 改了文件但没有运行断言 / 命令没有退出码」）并停在 `report_pending`；修复后 **1 轮**、5 次工具调用、`completed`。证据见 [real-task](verification/evidence/cli-native-execution-20261204/real-task/ui-SUMMARY.md) |
| CLI-06 文档类交付单轮 | `LIVE_TESTED` | 「新建 `note.txt` 写一行」修复前 **2 轮**：第 1 轮判「外部 Agent 改了文件，但没有独立的构建 / 测试 / 运行断言或诊断」，第 2 轮只回读一遍就收（本轮无写操作 → 无需验证）。根因是纯文档交付没有可跑的检查，而 CLI 写完即退出、不会回读自己的文件。改为**应用在进程结束后回读改动文件（内容指纹）即算非代码交付证据**（`changedSha256` 随 `cli.evidence` 进报告），源码改动仍必须跑过检查；真机 **1 轮**、`needsFix=false`，报告理由写明「应用已在执行结束后回读 1 个文件（内容与写入一致）」。见 [界面证据](verification/evidence/cli-native-execution-20261204/ui-SUMMARY.md) |

### 未完成 / 边界

- **应用内端到端已跑通，但样本仍然少**：最小任务（新建一个文件）与多步任务
  （写 `hello.js` → 用 `node` 跑 → 写 `result.md`）都走源端、都 `exit=0`。
  还没有「改工程代码 → 跑测试 → 交付」这种带既有代码库的样本，因此本能力
  仍不宣称对全部任务 `VERIFIED`。
- **验收用配置副本，不动真身**：`agent-store.json` 是整份覆盖写，验收实例与
  用户正在用的实例同时写会互相抹掉（此前丢过两次）。`verify-cli-native-ui-cdp.mjs`
  复制配置到临时目录、用 `THINKFUSION_USER_DATA` 启动，核对进程命令行确实指向
  副本，并核对真身里**没有本任务的 taskId 与探针工作目录**。不再用 sha256 当判据：
  用户自己的实例也在写，字节变化无法归因（实测中真身 sha256 就变过两次，与本轮
  验收无关）。
- **CLI-03 Claude 未开放**：参数按 `claude --help` 核对（`stream-json` 需 `--verbose`，
  `--permission-prompts none` 避免挂住），配置根用 `CLAUDE_CONFIG_DIR` 指向空任务目录；
  没有真机记录，能力记录为空，启动前会明确拒绝，不会回退旧链。
- **受限档暂不开放源端执行**：Codex 工作区沙箱内启动 `sandbox-exec` 被拒绝，同机在工作区沙箱外的最小启动探针成功。ThinkFusion 的生产执行器尚未施加宿主沙箱。CLI 自身的权限拒绝仍是诊断证据，不能开放 `read-only` 或 `workspace-write` 源端执行。完全权限继续按授权运行。
- **子任务工作树**：产品委派入口为子任务从父工作区当前提交创建独立 Git 工作树，验收结果指向子任务实际执行目录。父工作区的未提交改动不进入子任务工作树。
- **受限档与子任务修复真机验收（2026-12-04）**：从修复提交 `65ec278` 以 `npm run dev:local` 启动，使用默认数据目录和 Qoder 1.1.105。能力探针记录了执行、事件、取消、续跑，未登记宿主隔离。新建任务 `a109171e-a39b-46c9-a0b4-03528d369c3e` 走源端并完成；同任务的工作区写入档子任务在启动前被拒，完全权限子任务执行及验收通过，`tf-cli-child-check.txt` 只写入子任务工作树。父子共两次 CLI 进程启动，均无私有 MCP 参数。默认数据目录中可核对该任务记录。
- **执行模式锁定**：任务第一轮确定 `native` 或 `bridge` 后沿用；源端能力失效时抛
  `ExecutionModeLockedError` 落 `interrupted`，不改走 MCP 桥。检查点带
  `cliId/mode/cwd/permissionPreset/version/fingerprint`，恢复前逐项核对，不符不沿用 session。
- **`workspace-write` 下 Qoder 不能跑命令**：`accept_edits` 只自动批准文件编辑，Bash 调用
  因「没有审批面」被自动拒绝（真机工具事件里是 denied）。所以「改代码 → 跑测试」这类任务
  必须用 `danger-full-access`；界面与 `cli.process.start` 事件已明示「无文件系统边界、
  可访问工作区外资源」。这是本机的实际行为，不是我们可以替 CLI 决定的能力。
- **读权限档**：Qoder 的 `read-only` 没有可核对的源端参数，该档不开放源端执行，
  继续走应用执行；不拿 `accept_edits` 顶替。
- **CLI 跑过的命令算证据，但来源如实标注**：CLI 的 shell 工具调用按命令原文折成
  `shell.run`（`result.source='cli-tool'`），退出码优先从 `echo "exit=$?"` 的回显里
  读真实值，读不到才用工具状态（成功 0 / 失败 1）。命令与输出都来自 `cli.tool.call`
  / `cli.tool.result` 事件，不是 CLI 的结论文本；CLI 只声称「我测过了」而没有任何
  工具事件时仍判未验证（验收清单 D01）。
- **没有命令的工具调用不再产生「命令证据」**：`Read`/`Edit` 这类步骤以前会被记成
  一条 `agent.exec / exitCode: null` 的假命令，评审每轮都据此报「命令没有退出码」。
- CLI 源端那批改动已合并到 `main`；本轮执行档切换的修复仍留在工作区，未提交。

### 本次顺带修正的五个缺陷

- **脱敏规则误伤证据字段**：旧规则按「名字以 SESSION/TOKEN/品牌名开头」判敏感，
  连 `session_id`、`qodercli_version`、`token_usage` 都被抹成 `[REDACTED:SECRET]`，
  正好毁掉会话续跑与能力对账要核对的字段。改为按**名字结尾**判定，并拆成
  「有界长度找赋值 + 单独判名字」两步：20 万字符长行从 52 秒降到 26 毫秒。
  密钥类名字（`*_api_key`、`*_token`、`apiKey`、`password`…）仍然全部命中。
- **对话页工具计数漏算 CLI 调用**：页头只数应用侧 `step`，源端执行时显示
  「0 次工具调用」，同一屏却列着「CLI 调用工具：Write」。现在把 `cli.tool.call`
  一并计入。
- **源端执行空转 9 轮**（2026-12-04 真机，用户报「轮数太多了」）：CLI 的 `Bash`
  调用被折成 `agent.exec`，证据口径读不出 `run`，`node hello.js` 跑多少遍都不算
  验证过；同时每个工具步骤都在账本里留一条没有退出码的假命令。评审因此每轮
  都写「外部 Agent 改了文件但没有运行断言」「命令没有退出码」，`needsFix=true`
  → 再开一轮 → 同样的调用，6 轮后才被无进展检测拦下，最后停在 `report_pending`。
  修复：shell 调用按命令原文折成 `shell.run`（带退出码与 `source='cli-tool'`），
  工具调用型 `agent.exec` 不再产生命令证据。同一任务**9 轮 → 1 轮**，
  决策从「REPAIR ×6」变成「COMPLETE」。守卫见
  `scripts/check-cli-native-execution.mjs` 的四条新用例。
- **源端步骤在界面上叫 `agent.exec`**：对话流对这类步骤只打印「agent.exec：已完成」，
  用户看不出那是 `Write` 还是 `Read`。现在显示「CLI 工具 Write：hello.js」，
  进程那一步显示「qoder 源端进程，退出码 0」；时间线标题同样按真实工具名。
- **合并 FV-02 后轮数又回到 3 轮**（2026-12-04 合并 main 后复验）：FV-02 要求「检查
  证据必须晚于最后一次相关修改」，而源端执行的整轮 diff 是跑完才算出来的，排在任何
  工具之后都等于「跑完之后又写了代码」，同轮运行证据一律判过期。修复：整轮汇总排到
  最前（它只是这一轮的汇总，不是一次新写入），单次写入的先后由 `Write`/`Edit` 步骤
  自己承担，且只有**源码路径**的写入否定同轮运行——跑完之后写 `result.md` 不该把
  刚才的运行判成过期（真机上正是它把 1 轮拖成 3 轮）。工具调用里的绝对路径同时折回
  仓库相对路径，避免同一处改动被算成两个文件。复验 **3 轮 → 1 轮**、`needsFix=false`、
  `COMPLETE`。守卫补 2 条（同轮运行不得被判过期、跑完之后又改源码仍须判过期）。

## 当前能力

2026-12-03 单次工具循环硬替换：**IMPLEMENTED / TESTED / VERIFIED（固定 `cli:qoder` 真机）**。
旧 `task.run`、整份计划执行、正文协议解析/修复、批量步骤派发和旧报告解析入口已从生产源码、
构建产物与 IPC 删除，无运行 fallback；执行只走原生工具调用 → `ToolGateway` →
Runtime 单次 `tool.run` → 真实结果回源。模型不再生成执行/审核控制协议，只输出正文与登记工具调用。
每个源保留自己的适配器与会话，CLI 私有 MCP 桥只暴露已授权工具；工具结果从网关统一进入报告。
真机固定 `cli:qoder` 1.1.105，单模型、完全权限全新验证：
实施任务 `d71bdc79-2402-42c9-8944-13dbbc5aae1d` 真实改 `src/value.js`，编译/运行/测试/诊断
四项退出码 0，交付路径可见；只读任务 `6839d199-91d2-4662-9e51-908a09b7775e` 将工作区内绝对路径
归一化为 `README.md` 后成功，零写盘；修复任务 `a3c15319-ab33-421b-a9ee-e86739ddc5b4`
同错无新证据时只开 1 轮修复即停，共 2 轮，不再无限重复。
同时修复 `; echo "EXIT=$?"` 掩盖真实退出码、后台命令无退出码被误判通过、tool_loop 事件缺
`participantId`、会话忙时下一轮丢失等缺陷。全量 `verify` 1095/1095，`runtime-30`、
工程恢复 31 文件、工具网关/修复轮/原生执行定向回归均通过。
本任务只验证 Qoder CLI 原生工具链；Claude 与其他源的原生工具循环未在本轮真机验证，07 未做。
见 [原生工具链验收](verification/reports/tool-loop-hard-replacement-20261203/README.md)。
详见 [最终架构书](../architecture/TOOL-LOOP-FINAL-ARCHITECTURE.md)、
[强制标准](../spec/MODEL-TOOL-INTERACTION-STANDARD.md)、
[实施任务书](plans/active/TOOL-LOOP-HARD-REPLACEMENT.md)、
[验收清单](verification/checklists/tool-loop-hard-replacement.md)。

2026-12-03 Qoder 会话隔离与报告完成度（IMPLEMENTED / TESTED / VERIFIED）：旧任务的目标
`读取 /app/project/README.md 并总结内容` 来自 Qoder **用户级插件/会话状态**，不是
ThinkFusion 发给它的请求。现在每个任务使用独立 CLI 配置根，只复制 `.auth` 与
`settings.json.model`，不加载用户级 plugins / hooks / mcpServers；新任务显式给
`--session-id`，恢复沿用同一个配置根与 `--resume`。同一轮修复了报告完成度：
失败写入只有“未恢复”才阻塞；已验证交付时的截图权限、一次 `app.open`、无关读取失败
保留在活动流与报告里，但不再把任务判成 `partial`，也不再进入规则评审的待修列表。
同时修掉重跑时 `fs.writeFile` 内容相同仍被“必须先读”拒绝、以及完全权限档下网关
先于文件系统拒绝覆盖的问题，避免同一任务每轮都制造一次假失败。
自动回归：`test:cli-answer`（任务级配置根/显式 session/恢复）、
`test:repair-loop`（辅助失败、已恢复失败与只读失败分级）、
`test:exec-review`（辅助失败不成为待修项）、`test:tool-gateway`（幂等写入与完全权限覆盖）；
完整 `verify` 1108/1108 通过。默认数据目录、固定 `cli:qoder`、完全权限真机：
`735f5e16-9df3-4945-96f5-712bb8c93b2c` 新建 `hello.txt`，1 轮 2 步、
`report.status=completed` / `verified=true`，交付路径可见，Qoder 隔离会话无
`/app/project`、旧 objective 与 `plugin_tf523`；`af7ea74b-30a2-4dd3-be44-5c2d5edba08f`
生成 `hello.html`，第 1 轮写成功但缺回读，第 2 轮补回读后完成，重写已有文件不再被
“必须先读”误拦。缺陷样本 `382049a5…`（多读旧任务路径）与 `c88651fe…`
（截图/app.open 辅助失败 + 重写已有文件）保留为对照证据。详见
[Qoder 会话隔离与报告完成度验收](verification/reports/qoder-session-isolation-20261203/README.md)。

2026-12-03 流程观察统一入口（IMPLEMENTED / TESTED / VERIFIED）：工程任务顶部可按需展开侧面板，
集中查看当前阶段、真实调用、等待原因、阶段记录、验收标准、逐轮验证/审核/决策与交付文件。
不增加调度或存储状态，事件可原位查看并精确定位输出页；未发生阶段不补造完成，历史缺口明确提示。
完整 typecheck、89 项协议检查、1123 项回归通过；默认数据目录验证真实运行、blocked、cancelled、审批等待、
固定工作流 completed 和交付文件可见，原选 Qoder 未换源。模型修复样本仍出现补证/无效命令/协议重试，
已按用户指示取消继续重试；不将该样本计为稳定模型交付通过。
详见 [流程观察验收](verification/reports/flow-observation-20261203/README.md)。

2026-12-03 阶段轨迹收口（IMPLEMENTED / TESTED / VERIFIED）：目标分析不再重复完成，
规划开始先于真实模型调用，独立分析未执行时如实跳过；系统事件按来源区分，规则检查与模型审核分开。
修复执行衔接被误计成工具、完成后遗留空工具“进行中”的问题；轨迹分别显示事件数与真实调用数。
主会话保留模型说明，机器计划协议默认收进详情，兼容说明前后夹 JSON 与流式未闭合协议。
默认数据目录、原选 Qoder 新建修复任务完成：2 次模型调用、7 次工具执行、真实文件修改、语法与测试通过，
结论保留交付路径，无运行状态残留。历史任务事件保持原样，不反写旧记录。
详见 [阶段轨迹收口验收](verification/reports/stage-trace-20261203/README.md)。

2026-12-03 主会话流式 UI 重构：开放式模型输出、逐条工具活动、原位详情与交付文件，
统一滚动跟随、历史定位、输入焦点及真实状态计时；修复会话状态条读取旧任务计划和后台窗口
动画帧暂停导致不跟随的问题。类型检查、89 项协议测试和 1104 项回归通过；默认数据目录
真实历史工程任务的 13 项浏览器交互通过，原选 `cli:qoder` 新建只读问答成功。
CLI 样本仅 1 次正文增量，连续追加滚动由明确标记的受控布局测试覆盖；多人路径未新增真机验证。
详见 [主会话 UI 验收](verification/reports/main-session-stream-ui-20261203/README.md)。
后续修复：完成后的“并行对话 1 / 停止等待”来自历史内部判定被误计入，现仅在当前轮
多源真实输出未结束时显示“多源回答”，结束与单源不显示入口，停止操作复核运行状态。
截图对应已完成任务真机确认浮层及停止按钮均为 0；类型检查及全量 1108 项回归通过，
证据见同一验收报告的完成后多源入口修复记录。

单模型专项按 [实施任务书](plans/active/V4-SINGLE-MODEL-EXECUTION-TASK-BOOK.md) 推进，
SM-01「关闭配置与派发隔离」已 `IMPLEMENTED / TESTED / VERIFIED（2026-12-02 真机）`：
设置、提交、恢复和会话转交保存并使用同一任务策略；单模型只保留选定主源，
旁听、协作咨询、方案模型评审/辩论、执行后模型审核与额外协作者均不派发；
完全权限从计划完成直接执行，不再先进入 `awaiting_approval`。
自动化 `test:single-model` 18/18、`test:protocol` 79/79、`test:approval-policy` 10/10，
全量 `verify` 1064/1064；默认数据目录固定 `cli:qoder` 真机 22/22，任务真实完成并复测通过，
见 [SM-01 验收](verification/reports/single-model/sm-01-20261202/README.md)。
SM-02「基本闭环验收及局部修复」已 `IMPLEMENTED / TESTED / VERIFIED（2026-12-02 真机）`：
固定 `cli:qoder` 的问答 / 分析 / 计划 / 实施 / 修复 / 暂停恢复取消六个场景全部通过；
实施场景真实改文件并跑通编译、运行、测试、诊断，修复场景连续无进展后停住；
回答/规划源用 `--tools ''` 禁用 Qoder 自带工具，执行链仍按完全权限映射 `bypass_permissions`。
全量 `verify` 1072/1072，见 [SM-02 验收](verification/reports/single-model/sm-02-20261202/README.md)。
SM-03「长任务持续推进」已 `IMPLEMENTED / TESTED / VERIFIED（2026-12-02 真机）`：
跨轮证据按报告轮次取最新结论，修复轮通过后不再被早先失败压住；验证按计划实际声明的
检查项判定，计划没要求且未执行的诊断不再把 Java 任务判成未验证；计划完成且
`fullyVerified` 记 `INTEGRATION_RESULT`，目标标准不会停在 `UNVERIFIED` 反复重规划。
计划容错会剔除 `blocking` / `severity` 标注，并把写错前缀或漏写的 `expectedHash`
按同路径更早读取步骤机械补齐，减少一次格式小错就多问一轮。全量 `verify` 1083/1083；
默认数据目录固定 `cli:qoder` 真机新任务 1 轮、55 秒完成，`plan.invalid=0`，见
[SM-03 验收](verification/reports/single-model/sm-03-20261202/README.md)。
架构边界同时补记：每个源一个适配器、请求状态不跨源共享，见
[ARCHITECTURE.md §1.1](../architecture/ARCHITECTURE.md) 与 [ADR 0015](../adr/0015-per-source-adapter-isolation.md)。
SM-04「上下文与源适配」已 `IMPLEMENTED / TESTED / VERIFIED（2026-12-03 真机）`：
大工具输出在估算/摘要前统一裁剪，未配对工具与用户原话保留；摘要必须试算证明实际缩减，
放大摘要拒绝提交并保留旧指针；工程上下文保留目标、权限、计划版本、未完成项与失败证据；
Qoder CLI 1.1.104 原生 `--resume` 已保存并复用 session id。真机任务
`fe52f2a3-3dfe-4af1-9e98-2b392fc66cf6` 在 `8089 → 7676` 压缩后继续完成，交付五文件并
复跑 `npm test` 通过；摘要放大失败样本 `8f0a0d9b-ce21-4966-928f-1188216f67c8` 两次拒绝
替换指针。全量 `verify` 1083/1083，见
[SM-04 验收](verification/reports/single-model/sm-04-20261203/README.md)。
SM-05「持久化及恢复」已 `IMPLEMENTED / TESTED / VERIFIED（2026-12-03 真机）`：
Runtime journal 按任务/轮次/计划/步骤/调用记录派发意图与实际授权；恢复时用执行报告、
事件与 journal 对账，文件有明确预期时核对内容 hash，`COMPLETED` 结果直接复用，
`RUNNING + hash 一致` 按完成采纳，文件不存在/仍是写前版本标可安全重试；
hash 不一致或不可核对则挡住自动续跑。真机覆盖暂停后检查点续跑（step-1 `step.reused`
不重跑）、取消长命令后迟到报告不改 `cancelled`、执行中 SIGKILL 后 `interrupted`、
暂停后 SIGKILL 仍 `paused` 并续跑；固定 `cli:qoder`，工作流任务成员只记
`["cli:qoder"]`，网页源为空。定向恢复测试 56/56、源归属守卫 28/28、全量
`verify` 1094/1094，见
[SM-05 验收](verification/reports/single-model/sm-05-20261203/README.md)。
已知限制：崩溃时在途 shell 由独立进程组启动，SIGKILL 不保证回收，可能继续写盘；
恢复不会直达续跑或宣称副作用已停止，但重启回收进程组尚未实现。
SM-06「长任务联合验收」已 `IMPLEMENTED / TESTED / VERIFIED（2026-12-03 真机）`：
默认数据目录固定 `cli:qoder`，真实多文件任务先只修 `src/cart.js` 并记录 `npm test` 失败，
在部分文件已修改后暂停，检查点 `cp_06f83405-e113-461e-a5e3-2c53f96cf385` 留下 2 项待核对；
恢复走重规划，压缩 `15348 → 14285` tokens 后继续修复 `src/report.js`，最终两次测试退出码 0。
最终结论目标物取全轮并集 `src/cart.js`、`src/report.js`；11 次模型调用全部为 `cli:qoder`，
无协作/辩论/执行后模型审核调用，规则评审与统一决策 `COMPLETE` 均可核对。独立 SIGKILL
崩溃窗口重启后只记 `interrupted`，未自动续跑。验收同时修掉「读取过的文件被误列为目标物」
的投影缺陷，全量 `verify` 1095/1095，见
[SM-06 验收](verification/reports/single-model/sm-06-20261203/README.md)。
2026-12-03 补充「计划协议块截断误判」：用户看到「没有找到 desktop-agent/v1 协议块」，
但卡片里已经显示协议名。根因是 Qoder 最终 assistant text 只写到半截（真机 369 字符），
`stop_reason` 仍是 `end_turn`；旧解析器只认闭合 JSON，于是把「截断」报成「没写协议」。
现在协议层返回 `truncated`，事件带 `cause=truncated`，时间线写「计划输出不完整」，
自动修正提示也带真实原因；CLI 的 `stop_reason` 原样进入模型调用事件。真机任务
`b5ed50a8-d5fb-4c13-9b37-18aca7f62eff` 在 4,267 字符处截断后自动修正并完成，
`test.txt` 真实落盘；干净样本 `6a50e41d-ecd7-4e37-8aa5-905e0a3765eb` 一次规划完成。
全量 `verify` 1097/1097，见
[验收](verification/reports/single-model/plan-protocol-truncation-20261203/README.md)。
2026-12-03 补充「主会话重复规划思考卡」：任务完成后主会话同时显示孤立的
`规划思考` 折叠卡、`工作计划` 胶囊和流里的 `计划 · …` 记录，前两者和计划说明
取自同一份 `plan.ready.description`。现已删掉主会话额外渲染的 `规划思考` 卡，
计划说明继续留在计划流展开详情里；新增源码守卫防止重复卡回来。真机打开截图同一任务，
`规划思考` 计数为 0，计划流与工作计划胶囊仍在；全量 `verify` 1098/1098，见
[验收](verification/reports/single-model/plan-thinking-duplicate-20261203/README.md)。
SM-07 按用户 2026-12-03 要求跳过；≥2 小时无人值守验收继续暂缓，P0-04 历史未通过项保留。

2026-12-02 补充「单模型收尾与停住后的玩家选项」：计划级必需独立审核缺口在单模型任务里
不再直接落 `blocked`，而是转到 `awaiting_approval`，让用户看到风险后自己确认；非单模型
仍保持 `blocked`。执行后模型评审未执行只记录事实，不再把已执行完的任务打回 `blocked`；
本机规则审核、验证与执行报告照常保留，且不能写成「审核通过」。旧单模型任务带
`requiredReviewMissing`、当前计划仍 `pending`、哈希一致且未过期时，继续会恢复同一份计划的
审批，不重跑规划、不换源。`blocked` / `interrupted` / `budget_exhausted` 的结论卡与输出页
始终带「目标物」栏（没有文件就写「没有记录到交付文件」）。停住卡按本机 OpenCode / DeepSeek
Harness 的提问方式，先给可执行选项（确认现成计划 / 继续任务 / 先追加预算）并标推荐，再保留
自由输入；选项由 `src/shared/task-stop.ts` 纯函数生成，不造点了没反应的按钮。
全量 `verify` 1078/1078；停住选项与「继续任务」已在默认数据目录、固定 `cli:qoder` 的新任务上
真机走通，见 [验收](verification/reports/single-model/final-conclusion-20261202/README.md)。

| 能力 | 状态 | 当前边界/证据 |
| --- | --- | --- |
| Web / Local / Cloud / CLI 参与者 | `IMPLEMENTED / TESTED` | 按执行配置和任务选择；**网页源出厂全部关闭**（2026-12-02），一个都不开也能提问（走模型 / CLI），右侧源窗口默认收起；网页与 CLI 输入边界见 [ADR 0008/0009](../adr/README.md) 与 `AGENTS.md` |
| General / Knowledge | `PARTIAL` | 多轮研究、召回、Memory 注入存在；知识索引跨会话复用和产品化仍有缺口 |
| Engineering | `VERIFIED` | 分流、计划、审批、独立 Runtime、验证/评审、交付和中断恢复有真实链路 |
| Collaboration / DMOCA / GDC / TDL / ECO | `IMPLEMENTED / TESTED` | 共用现有协作与任务运行时；详见 [acceptance](verification/reports/README.md)，不要据某专项测试推断所有场景均真机通过 |
| Debate / Plan Review | `IMPLEMENTED / TESTED` | 按需触发；模型选择、收尾和预算受测试约束 |
| 单模型执行（SM-01） | `IMPLEMENTED / TESTED / VERIFIED（2026-12-02 真机）` | 任务保存有效策略与实际主源；关闭额外协作、方案模型评审/辩论与执行后模型审核，保留权限、计划校验、本机规则审核、真实测试和执行验证；计划级必需独立审核缺口改为人工确认（`awaiting_approval`），不再直接 `blocked`；真机固定 Qoder CLI 22/22，见 [验收](verification/reports/single-model/sm-01-20261202/README.md) |
| 单模型执行（SM-02） | `IMPLEMENTED / TESTED / VERIFIED（2026-12-02 真机）` | 六个场景全部通过：问答 15/15、分析 18/18、计划 17/17、实施 19/19、修复 14/14、暂停恢复取消 16/16；实施场景真实改 `src/value.js` 并跑通编译/运行/测试/诊断，修复场景在 3 轮内停住；Qoder 回答/规划源 `--tools ''`，执行链仍按 `danger-full-access` 映射 `bypass_permissions`；全量 `verify` 1072/1072，见 [验收](verification/reports/single-model/sm-02-20261202/README.md) |
| 单模型执行（SM-05） | `IMPLEMENTED / TESTED / VERIFIED（2026-12-03 真机）` | Runtime journal 记录任务/轮次/计划/步骤/调用身份与授权；内容 hash 对账、结果复用、可安全重试与阻塞口径分开；暂停续跑不重做已完成步骤，取消/崩溃不漂移终态；工作流入口单模型只记 `cli:qoder`。真机四段通过，定向 56/56、全量 `verify` 1094/1094；崩溃后在途 shell 的进程组回收仍是已知限制，见 [验收](verification/reports/single-model/sm-05-20261203/README.md) |
| 单模型执行（SM-06） | `IMPLEMENTED / TESTED / VERIFIED（2026-12-03 真机）` | 真实多文件任务走通失败测试→部分修改→暂停/恢复→压缩→定向修复→双次测试通过→规则评审→`COMPLETE`→目标物并集；暂停检查点、journal 身份、`cli:qoder` 调用账本和 11 次调用可核对；独立 SIGKILL 探针只记 `interrupted` 且不自动续跑。修复了只读文件被误列为交付的投影缺陷；全量 `verify` 1095/1095。≥2h 验收仍暂缓，见 [验收](verification/reports/single-model/sm-06-20261203/README.md) |
| 单模型执行（计划截断修复） | `IMPLEMENTED / TESTED / VERIFIED（2026-12-03 真机）` | 半截 `desktop-agent/v1` JSON 识别为 `truncated`，不再误报「没有协议块」；事件带 `cause`，时间线写「计划输出不完整」，自动修正带真实原因；CLI `stop_reason` 进入调用事件。真机在 4,267 字符处截断后自动修正并完成，`test.txt` 落盘；全量 `verify` 1097/1097，见 [验收](verification/reports/single-model/plan-protocol-truncation-20261203/README.md) |
| 主会话计划展示 | `IMPLEMENTED / TESTED / VERIFIED（2026-12-03 真机）` | 删除与工作计划胶囊、`计划 · …` 流重复的 `规划思考` 卡；计划说明仍留在计划流展开详情。真机同一任务 `规划思考` 计数 0，计划流与胶囊仍在；全量 `verify` 1098/1098，见 [验收](verification/reports/single-model/plan-thinking-duplicate-20261203/README.md) |
| 单模型收尾与停住选项 | `IMPLEMENTED / TESTED / VERIFIED（停住选项真机）` | 执行后模型评审缺失只记录、不阻塞；停住结论带真实原因与目标物栏；停住卡提供确认现成计划 / 继续任务 / 先追加预算 + 自由输入。原 `2c913604` 任务在默认 `agent-store.json` 中只剩会话事件（任务记录已被此前的实例覆盖），无法重跑；改用新任务 `b0d54dca-28d5-4ab0-9f34-41cbe726916b` 验证 `paused` → 选项「继续任务」→ `planning`，`blocked` 现成计划审批由 `test:single-model` 覆盖。详见 [验收](verification/reports/single-model/final-conclusion-20261202/README.md) |
| Global Memory | `IMPLEMENTED / TESTED / VERIFIED` | 存储、注入、治理已接线；历史 M2/M3 证据在 [verification/evidence/global-memory](verification/evidence/global-memory) |
| 长任务上下文 | `IMPLEMENTED / TESTED / VERIFIED` | 摘要、裁剪、检查点、恢复和副作用核对已实现；Runtime journal 记录派发意图/实际授权，文件内容 hash 只在有明确预期时核对，完成结果可复用，未知副作用挡住直达续跑；重启后优先从检查点续跑、续不了点名到步骤（M2-2），「统计」页「上下文」段可核对指针来源、核对结果与重建原因（M2-3）；崩溃后在途独立进程组可能继续写盘，恢复按未知处理但不宣称已停止；默认关闭，优先级为 env > `context-manager.json` > 默认值 |
| macOS Computer Use | `IMPLEMENTED / TESTED / VERIFIED` | 支持范围与锁屏限制见 [实现说明](features/computer-use/IMPLEMENTATION.md) |
| 发布与运维 | `PARTIAL` | 有打包/备份/回滚流程；签名和公证未执行 |
| 统一工作入口（自动 / 分析 / 计划 / 实施） | `PARTIAL / IMPLEMENTED / TESTED / VERIFIED（计划档真机）` | T0 契约、ADR 与 [任务书](plans/active/V4-UNIFIED-WORK-ENTRY-TASK-BOOK.md) 已完成；四档输入与会话级计划产物已接线。计划档不建 Goal/Task/Execution、不写项目，只读扫描后停在会话里；失败保留原始输出。`requestMode`/`WorkTurnDecision` 逐轮最终决定仍未实现，当前计划档由旧字段 `taskKindOverride: 'plan'` 兼容接入。 |

## V4 P0 流程收敛与工程路由整改（2026-11-30 重排）

总任务书见 [V4 流程收敛、工程路由整改与开发计划重排](plans/active/V4-FLOW-CONVERGENCE-TASK-BOOK.md)。
当前顺序为 P0-01 路由收敛 → P0-02 全局调用链复核 → P0-03 工程主链稳定 → P0-04 定向验收 →
P1 工程能力推进。**≥2 小时无人值守生产验收暂缓，不阻塞 P1。**

| 任务 | 状态 | 当前事实 / 缺口 |
|---|---|---|
| P0-01 工程空间路由收敛 | `IMPLEMENTED / TESTED（专项） / VERIFIED（短时真机）` | 首问只跑一次规则分类；普通问答绕过路由模型与工程编排，单源直答且不建 Goal/Task/Execution；只读工程分析按需读证据后直答；明确实施仍进 Engineering Runtime。网页直达具备视图准备、首轮重置、追问恢复与阶段语义；网页档未选网页时只借用显式勾选的 CLI；显式网页提取保留 `extract` 意图，和工程分析叠加时把正文与工程证据一起交给非网页源；写动词按直接宾语判断，普通写作不误进 Runtime；界面只记录实际单源与真实选择理由。专项回归已通过；默认数据目录真机 27/27，见 [P0-01 验收](verification/reports/v4-p0-routing-20261130/README.md)。全量 `verify` 已通过；最终独立复审以本次提交前结论为准。 |
| P0-01 普通问答结果投影 | `IMPLEMENTED / TESTED / VERIFIED（短时真机）` | 先修掉「无综合文本也投影成已通过空卡」；2026-12-01 用户裁决会话末尾必须有**结果展示（不是结论）**，于是再修掉反向极端：无综合消息时用真实回答原文作结果，失败/取消写真实停法，复用协作结果面板并把标题从「核心结论」改为「结果」，目标物栏保留；真机又发现 chip/完成状态仍套工程「已通过/形成结论」，改为会话场景专属结果口径。`check-collaboration-result` 14/14，真机 10/10，`verify` 996/996，见 [验收](verification/reports/conversation-result-display-20261201/README.md)；旧证据见 [验收](verification/reports/v4-simple-answer-fix-20261130/README.md)。 |
| 验收方式整理（后续第 1 项） | `IMPLEMENTED / TESTED / VERIFIED（短时真机）` | 新增共用 `live-harness`：附着单个 `dev:local` 实例、git 提交时间与构建时间做版本守门、统一有界超时、登记并复查 task/会话/夹具清理；5 项回归并入 `verify`。首个探针 `verify-conversation-result-live` 真机 10/10。按用户指示 OpenIDEA 真机暂缓，当前用等价 `dev:local` 入口。见 [验收](verification/reports/live-harness-20261201/README.md)。 |
| P0-01 记忆范围 | `IMPLEMENTED / TESTED（专项）` | 统一 `memoryScopeFor()`；普通问答不挂 `projectId`，真实工程证据才带项目范围；汇总、最终意见、追加研究汇总显式携带记忆范围，CLI/Web 跳过边界不变。 |
| P0-01 提交转交与按需模型协作 | `IMPLEMENTED / TESTED` | 提交转交先落“已转交”系统提示，再生成计划，不再出现空等闪烁；工程提交按执行档挑规划主导，用户点名优先，主模型可按需请求同一合法池内第二源，不再默认并行问询全部候选。对应 `4c45622`/`e07a32d`。验证边界：简单任务不调用第二源、追问权限继承与会话回链纳入 P0-04 真机矩阵。 |
| P0-01 工程对话原位追加 | `IMPLEMENTED / TESTED / VERIFIED（提交与转交）` | 会话绑定 taskId 后，原消息、页签与滚动容器继续保留，工程任务事件追加在原对话下方。独立打开任务时仍可进入工程工作台。Typecheck 与 209 项专项回归通过。使用 `npm run dev:local` 和默认数据目录提交新的只读计划任务，CDP 在 102 帧内观察到原消息始终挂载、同一页签和滚动容器、0 空白帧，任务调用启动事件出现在原消息之后。 |
| P0-01 协作判断与计划生成状态 | `IMPLEMENTED / TESTED / VERIFIED（短时真机）` | 同轮同模型的协作判断、证据请求、计划生成按真实调用用途独立显示，已完成判断不会因计划开始重新显示为输出中。Typecheck 与 229 项专项回归通过。使用 `npm run dev:local`、默认数据目录及新建只读计划任务，真机确认两次调用 ID 不同，协作判断为已完成，计划卡无上一条调用的 JSON。 |
| P0-02 全局调用链复核 | `IMPLEMENTED / TESTED（审计）` | 已按生产调用点核对触发者、输入输出、新证据、决策影响、重复工作、跳过与终止条件，见 [流程收敛调用链审计](audits/V4-P0-FLOW-CONVERGENCE-AUDIT-20261130.md)。确认 15 项缺口；当前逐项处置见下方“F1–F15 处置清单”。审计基线 `main@0cf8dda` 与历史 SHA 保持不变，审计不改历史快照。 |
| P0-03 工程主链稳定 | `IMPLEMENTED / TESTED` | 既有 Fast / Standard / Deep、辩论、独立审核、写入验证与恢复链路保留；F1–F13/F15 代码缺口已逐项修复并合入，F14 按审计结论留 P1。定向真机矩阵未完成的事实见 P0-04，不据此宣称全部场景真机通过。 |
| P0-04 定向验收 | `PARTIAL` | **已通过**：路由五场景 27/27、普通问答 9/9、追问回链 10/10（F1/F2 同场）。**未完成**：simple/normal/complex/risky 工程矩阵完整通过。已定位并修复两处导致反复规划的提示词根因（见下方「后续第 2 项」），但尚未在可收敛模型样本上重跑整条矩阵；`plan.invalid` 循环、长跑 CDP 无响应未稳定复现，不冒进。Fast/Standard/Deep 对比、真实辩论收敛、高风险审核、写成功交付、暂停/取消/恢复仍待稳定 CDP 会话与可收敛模型样本。结果记 `acceptance/v4-p0-04-20261130/live.json`，状态 `incomplete`；第 3 项结果见 [P0-04 第3项](verification/reports/v4-p0-04-20261130/p0-04-item3.md)：只读已正确（含写盘0），写任务链路未通过（模型不守 `fs.edit`/`expectedHash`、`fs.writeFile` 改已存在文件 `step.failed`、工作区零改动、测试红，产品正确停手）。 |
| V4 第4项目标与任务状态闭环 | `IMPLEMENTED / TESTED（PARTIAL）` | 核对父子 L1/L2/L3、`applyWorkTaskStatus`、`buildSubtaskCycles`、`work.breakdown.replanned`、`reviseGoal`、`version-consistency`、`goal-recovery`、`classifyFault`、`stop_and_wait`、`WAIT_USER`、`report_pending`、`awaiting_next_round`、`blocked`、`resumeRepair`、`continueWithUserInstruction`、`resume`、pause/checkpoint。**本轮最小修复**：① `reviseGoal` 文档不再误说“全部任务重打版本”，改为与实现一致：同目标任务目标版本对齐，只重打 `impactedTaskIds`，`inheritedTaskIds` 保留原版本；② 修复 G6：已完成且不受影响的子任务保留原 `goalVersion`，不再被 `reconcileGoalContractOnResume`/`checkVersionChain` 误判为旧目标计划；非终态旧版本任务仍要求重规划。定向测试 `test:goal-recovery` 5/5、`test:version-consistency` 13/13、`test:goal-revision` 11/11、`test:task-resume` 17/17；全量 `verify` 997/997。**未重建架构**；G1（L1/L0 父状态未写回，仅 L2-from-L3 + 叶子进度）、G2（`skipped` 依赖口径）、G3（blocked 解阻塞/恢复）、G7、G8 文档漂移等既有缺口未在本轮扩大修复，真机项未新增，不宣称第4项 `VERIFIED`。 |
| 反复规划无法交付（后续第 2 项） | `IMPLEMENTED / TESTED` | 系统化定位见 [根因报告](verification/reports/v4-p0-04-20261130/plan-invalid-rootcause.md)。确认并修复：① 修复轮提示词缺 `PLAN_SHAPE`，模型反复产出缺 `content/path`、多写 `intent/contract/strategy` 的计划 → 补结构模板与 30 步上限；② 只读档规则 2 与权限提醒冲突 → 注入只读硬约束（禁止写步骤，需写入则 `clarification_required`）。`test:protocol` 75/75、`verify` 996/996；真机调试探针确认当前只读任务产出纯读计划、0 次 invalid。自纠连续 2 次、GDC 自动开轮属既定设计，长跑 CDP 卡死未稳定复现，按证据不足未改。 |
| P0 文档收口 | `IMPLEMENTED` | 新任务书、计划索引、V4 阶段重排、P0 任务书与 STATUS 基线已同步；审计与验收记录随实施结果继续补齐。 |
| 第5项 整合分析与实施流程（设计 + 四步全部落地） | `DESIGN / IMPLEMENTED / TESTED / VERIFIED（短时真机）` | 设计见 [V4-ITEM5 分析整合设计](../archive/delivery/plans/V4-ITEM5-ANALYSIS-INTEGRATION-DESIGN.md)：统一目标入口 `resolveWorkItem` 复用既有 `classifyIntent` + `routeTask`（`workspace.ts:395`），产出 answer（直答）/ implementation（进实施）两种出口；分析是阶段不是空间，空间仍 knowledge/engineering 两值；知识资产/索引/记忆独立管理。**前提修正**：三处调用点职责不同，只接真正决定 handoff 的 `conversation-runner.ts`（会话新增可选 `deliverable` 字段，行为零变化）；`conversation:classify` 是无副作用预览、`App.tsx` 只判断要不要弹目录，均不接。**第一步**：新增 `shared/work-item.ts` 纯函数、会话记录 `deliverable`；真机 [证据](verification/evidence/v4-item5-20261201/live.json) 9/9（answer/analysis/implementation 分流正确、0 任务），5 条探针会话全删净。**第二步（分析产物回填）**：前提修正——`WorkItem` 是提交时瞬时产物、此刻无来源，改为提交时把 `analysis` 声明落 `Conversation`（sources 空）、回答收口由 `collectAnalysisProduct()` 用既有事实（answered 通道/抓取页面/读过的文件/claim 引用）回填 `sources`；不读盘、不调模型、recommendation 只透传不升格。**第三步（移交建议）**：`CollaborationResultView.handoff` + 结果卡「分析建议」区，三种文案都写清「是否实施由你确认」，不替用户进实施。**第二/三步测试**：`test:work-item` 16/16、`test:collaboration-result` 20/20，且两份脚本首次纳入 `verify`（原来 `verify` 全绿证明不了第5项）；全量 `verify` **1033/1033**（原 997 + 36）。真机（[证据](verification/evidence/v4-item5-analysis-products-20261201/live.json)）：Qoder CLI 真实回答，提交时 `analysis={needed:true,sources:[],recommendation:answer_only}` → 收口后 `sources=["channel:cli:qoder"]`、recommendation 未升格、UI 显示「分析建议…（依据 1 项真实来源）」，16/16 通过，探针会话删净。**第四步（知识跨会话复用评估）**：记忆召回已通过 `conversation-runner.ts:memoryScopeFor`（`getMemoryService` 注入点）在各回答路径接线；知识索引（knowledge map/freshness）与记忆是独立模块，按设计「不吞并、不冒充完成」，跨会话索引复用仍是 [已知缺口 2](#当前已知缺口)，本项不改其代码。 |
| P1 终验脚本与夹具 | `IMPLEMENTED / TESTED / VERIFIED（smoke）` | 真实 Git 夹具 + 分阶段 CDP 入口 + 纯判定器；`test:p1-final-acceptance` 6/6、`verify` 981/981。smoke 真机 `p1Accepted=false`（`exit=1`），只验证接线与清理，不冒充 ≥2 小时终验。见 `acceptance/v4-p1-final-acceptance-harness/README.md`。 |
| P1-06 自主选规划主导 | `IMPLEMENTED / TESTED / VERIFIED（短时真机）` | 决策见 [ADR 0013](../adr/0013-autonomous-planning-lead-assignment.md)。用户点名 → 执行档/勾选名单/探活合法池 → 来源类别能力 + 任务信号排序 → `selectionReason` 随两条提交入口落 `log` 事件。排序不扩池、不跨类、不改用户原话；CLI 点名不再被模型池排序覆盖；云端勾选模型探活失败仍失败关闭。`test:lead-assignment` 10/10，默认数据目录真机 8/8，见 `acceptance/v4-p1-06-lead-assignment/README.md`。 |
| Runtime API / Host / 双向 MCP 后续规划（P1-07） | `DESIGN` | [长期规划](../architecture/V4-RUNTIME-MCP-ROADMAP.md) 已保存并接入规划索引。2026-12-01 用户决定先整理现有验收、完成主链定向验收与流程整合，再按外部接入需求启动服务化。当前 Runtime API、独立 Host 和 MCP 协议适配均未在本任务实施，现有业务模块与 CDP 继续复用。 文档集成检查通过新增链接核对、typecheck、73 项协议回归；使用 `dev:local` 与默认数据目录完成只读窗口/API 冒烟，未提交业务探针。 |

> **2026-12-02 修正（统一入口）**：知识问答并入工程工作空间的分析链路，不再作为独立业务入口。侧栏合并为一个会话列表，不再用空间页签过滤；输入框统一提供「自动 / 分析 / 计划 / 实施」，知识问题默认走只读分析，普通问答不强制选择项目；分析结束后保留「分析建议 / 是否实施」移交卡。旧 `workspaceMode=knowledge` 会话继续可读、可追问，显式分析/计划/实施也按统一路由执行。本次不引入知识卡、证据闭环或跨会话索引。
>
> **2026-12-02 计划档第一版**：新增 `ConversationPlanArtifact`、`plan.artifact.*` 事件与计划卡；计划完成后显示「计划已完成，尚未实施」，不自动审批或实施。计划阶段会做一次只读工程扫描，但零项目写入、零任务新增；解析失败保留模型原始输出和错误。真机用默认数据目录与本地 Ollama 跑通两版计划，`27/27` 通过，见 [证据](verification/evidence/unified-knowledge-plan-20261202/live.json)。T1 的 `requestMode`/逐轮最终决定与 T3 的计划转实施仍未实现。
>
> **2026-12-02 修正（来源栏）**：右侧来源栏记住最后选中的网页 / CLI / 终端；收起再展开回到同一选择，不再被残留的活动网页抢走。关闭的网页源不再成为 `activeId`，网页源全关时 `activeId` 为空，只走模型 / CLI。真机用默认数据目录与 Qoder CLI 跑通「点 Qoder → 收起 → 展开」，`25/25` 通过；全关冷启动 `17/17` 通过，见 [来源选择证据](verification/evidence/source-selection-lock-20261202/live.json) 与 [全关证据](verification/evidence/sources-default-off-20261202/live.json)。

### F1–F15 处置清单（2026-11-30 代码核验）

分类口径：`已修`＝代码可见且有专项断言；`待复验`＝代码已改但真机未覆盖；`待修`＝源码仍有缺口；`延期`＝按审计结论移到 P1。清单只写当前状态，不改写历史审计表。

- **F1 已修 / VERIFIED**：`permissionPreset` 持久化，追问继承 `conversation.permissionPreset ?? 'read-only'`；追问回链真机 10/10 确认同场只读继承。
- **F2 已修 / VERIFIED**：追问转交把 `conversationId`、前序回答/附件/工程证据路径作为 `sourceFacts` 数据交给 `submitWorkspace`；规划提示只当规划数据。同场真机 10/10 通过。
- **F3 已修 / VERIFIED（矩阵事件）**：验证不全不再早退绕过 `Cycle Decision`；`resumeRepair` 从落库 `review.ready` 恢复上轮审核意见后交给统一出口。矩阵真机观察到 `cycle.decision.created`、`review.disposition`、`重判定 verified=false` 与「验证已全」时 `resumeRepair` 被正确拒绝后 `continueWithUserInstruction` 开出新轮（`gate=true`）；但整条任务未收敛到交付，P0-04 仍记未完成。
- **F4 / F5 已修 / TESTED**：写工具统一到 `workspace-write-tools`；`shell.run` 执行前后拍工作区快照，`changedPaths` 进入验证器，识别 `agent.exec` 与 `shell.run` 的真实写盘。全量 `verify` 975/975。
- **F6 / F7 已修 / TESTED**：`repoStateFor()` 对脏文件按“状态 + 路径 + 内容摘要”取指纹，内容变化即让 ECO 旧包过期；派发前检查 `formalRolesBlocked`，正式角色被摘时清空 `debateAgentIds` 并失败关闭评审。
- **F8 已收敛**：规划主导按需最多选一个候选；专项回归三例断言。
- **F9 已修 / TESTED**：影子计划对普通问答跳过，不再建 Goal/Plan；`off` 三态保留。
- **F10 已修 / TESTED**：`ExecutionPool` 把 `sourceType` 传给上下文入口，CLI/Web 走零历史入口；压缩摘要只认本轮实际使用的模型，找不到就失败关闭，不回退未勾选来源。
- **F11 已修 / TESTED**：`normalizeDebateMode` 保留 `off`，用户明确关闭时连评审都不走。
- **F12 已修 / TESTED**：`issueId` 不再带后端来源前缀，`ReviewIssueDetail.source` 显式记录来源，用户处置跨轮稳定。
- **F13 已修 / TESTED**：追问期间会话先落 `thinking` 中间态，界面不再显示空闲。
- **F15 已修 / TESTED**：实施类追问缺 `workspaceRoot` 时明确 `awaitUser`，不再落入旧研究链。
- **F14 延期**：审计原文已标 P1；`orchestrator.ts` 与 `index.ts` 的 maxRounds 差异留到 P1 跟踪。

F1–F13/F15 的代码修复已全部合入 `main`（合并提交 `cf3540d`、`d288134`、`92ef620`、`d56a9f0` 等）；F14 与 ≥2 小时无人值守终验按裁决延期。

## 模块级状态（V3 治理层）

每项分「已实现 / 已接线 / 自动化测试 / 真机验证」四列。**TESTED 不等于 VERIFIED**：
本轮只补了自动化与生产接线，没有为新增分支跑真机样本，因此真机列保持「未验证」。

| 模块 | 已实现 | 已接线（生产调用链） | 自动化测试 | 真机验证 | 当前缺口 | 证据位置 |
| --- | --- | --- | --- | --- | --- | --- |
| Goal | 目标投影、变更分类、版本递增、影响面与继承 | `Orchestrator.reviseGoal` + IPC `task:revise-goal`；任务创建写入 `goalId/goalVersion` | `test:gdc-goal`（10） | 目标卡修改成功标准已点验 | 尚缺自动重开规划轮；界面暂无独立的“目标变更影响面”确认页 | `shared/goal-driven-cycle.ts`、`shared/contracts.ts` |
| TDL | L0–L3 WorkTask、状态机、依赖、验收、CAS、局部重规划；每个 L2 独立 cycleId | 种树时 `ensurePlanDecomposition` 定稿 L2；NEEDS_ANALYSIS 取消自动批准；步骤生命周期推进子任务循环并阻塞失败依赖者 | `test:tdl*`（17）、`test:subtask-cycle`（8） | 未验证 | 模型不给分解且目录不可归纳时只阻断、不自动补问模型；子任务循环复用主任务轮次，非物理并行 | `shared/task-decomposition.ts`、`shared/subtask-cycle.ts`、`main/index.ts` |
| GDC | 八阶段投影、结论与下一步、目标符合度 | `Orchestrator` 每轮投影 | `test:gdc-cycle`、`test:gdc-goal` | 部分（历史 P7 样本） | 阶段投影不等于真实独立子循环；子任务层由 TDL 循环补充 | `shared/goal-driven-cycle.ts` |
| ECO | 上下文包、充分度、六类类型化补充请求、来源与版本、失效判定 | 计划可带 `contextRequests` 主动请求；`eco-explore.ts` 真读文件/目录/符号/调用/测试/diff；代码或目标变化发 `eco.context.invalidated` | `test:eco`（10）、`test:eco-explore`（7） | 未验证 | 符号/调用是正则级定位，不是 AST/类型绑定；扫不到如实跳过 | `shared/eco.ts`、`main/engineering/eco-explore.ts`、`main/orchestrator.ts` |
| DMOCA | 参与决策、风险策略、贡献版本、决策快照、完整性校验 | 计划评审前选人；ECO 门禁拆参与/职责；工程评审与会话轮次都走 `snapshotFromExchanges` 出口并发 `model.decision.snapshot` | `test:dmoca`（25） | 未验证 | 会话决策快照已落事件，界面尚未展示每轮钉住的是哪一稿 | `shared/dmoca.ts`、`main/orchestrator.ts`、`main/conversation-runner.ts` |
| 多模型协议（MMP） | Access/Invoke/Contribution/Collaboration 共享视图；调用账本、轮次、贡献、决策的只读投影；回答与 CLI 归一化；决策绑定与完整性核对；材料外发边界纯函数 | 未接线（P1–P3 的纯契约部分，不改运行行为） | `test:mmp-projection`（13，已并入 `verify`） | 未验证（无运行链路改动，真机属于接线阶段） | P2 真实适配器接线；P3 分歧映射与生产出口；P4 MCP/A2A 互操作（独立任务书）；`ModelUsage` 仍在主进程 | `shared/mmp.ts`、[多模型协议设计](../architecture/MULTI-MODEL-PROTOCOL.md) |
| 长任务上下文 | 预算、压缩、检查点、恢复、副作用核对、版本链核对 | 恢复分档 `needs_context_refresh` / `needs_replan`；`resume` 发 `version.consistency` 并改写继续提示词 | `test:context-*` 系列、`test:version-consistency`（7） | 历史证据见 acceptance | 默认仍关闭；刷新后由下一轮真实读取重建 ECO 包，不强制同步重算 | `main/context/`、`shared/version-consistency.ts` |
| Workflow | 定义、校验、拓扑序、条件/循环/并行/审批节点、生产注册表、按目标选择 | `Orchestrator.submitWorkflow` + IPC `workflow:run` 复用审批/授权/报告 | `test:workflow`（10） | 未验证 | `until` 运行时循环明确拒绝；parallel 如实串行；只有 IPC 无界面入口 | `shared/workflow.ts`、`shared/workflow-registry.ts`、`main/orchestrator.ts` |
| Java 工程理解 | 文本检索与正则定位 | 代码索引/搜索路径 | `test:code-index*` | 部分 | P2-01：AST、类型绑定、调用图、增量索引 | `main/code-index/` |
| 语言服务（LSP） | Provider 注册层 + 通用 stdio LSP 客户端；TypeScript 走 tsserver，Java 走 JDT LS，Python 走 pyright-langserver / basedpyright-langserver / pylsp；其他语言默认落到通用 LSP Provider（gopls / rust-analyzer / clangd 等，可配置） | `code.definition` / `code.references` / `code.hover` / `code.symbols` / `code.context` / `code.impact` / `code.diagnostics.lsp` 统一经 `LspProviderRegistry`；专用 Provider 优先，其余扩展名走 `lsp-servers.json` / `THINKFUSION_LSP_SERVERS` 配置的通用服务 | `test:lsp`、`test:lsp-java`、`test:lsp-python`、`test:lsp-generic`（假 LSP 子进程；不要求本机装 JDT LS、Python 语言服务或通用服务） | 窗口 + 生产模块已点验 Provider 选择与「未装服务明确报错」；JDT / Pyright / pylsp / 通用服务真实语义未验证 | 真实语言服务需用户安装或配置；工程导入与真实语义未在本机验收；`code.ast` 仍只支持 TS/JS | `main/lsp/`、`docs/spec/LANGUAGE_SERVICES.md`、[Java 验收](verification/reports/java-lsp-provider-20261209/README.md)、[Python 验收](verification/reports/python-lsp-provider-20261213/README.md)、[通用 LSP 验收](verification/reports/generic-lsp-provider-20261213/README.md) |
| 工程对话流（TaskConversation） | A/B 定位轨·计时·稳定 ID·统一状态·diff 汇总；阶段 1 逐文件 Diff；C1 subtype 映射、C2 step 聚合、C3a/b/c 三元素、C4 MarkdownBody；D1 子 Agent 卡片；D2 并行对话浮层 | `buildTaskConversation` + `TaskConversation.tsx` 生产链路，`clusterSteps`/`noteEmphasisOf`/`diffSummaryOf`/`teamProposalsOf` 纯函数接线；`shared/parallel-lanes.ts` + `ParallelConversationRail.tsx` + App 挂点 | `test:task-conversation`（65） | 冒烟（A 完整证据；C 见 stage-c，D1/D2 见 stage-d1d2，样本未触发 agent/diff/表格/并行 lane） | C4 协议正文仍按既有设计走纯文本；D1/D2 真机缺 `code.team.run` 与多通道样本，由单测覆盖 | `docs/spec/TASK_CONVERSATION_STREAM.md`、`docs/delivery/verification/evidence/stage-{a,c,d1d2}/` |

## V3 全局生产闭环（计划书 P0–P5）

以 [总计划](plans/V3-PRODUCTION-CLOSURE-PLAN.md) 与 [P0 任务书](../archive/delivery/plans/P0-VERSION-RECOVERY-TASK-BOOK.md) 为准；阶段编号与下面的 GCE 轨道不同。P0 已合入 `main`（压缩提交 `173b85a`，原六个提交见 `backup/pre-squash-20261127`）；下表证据来自任务分支 `p0-version-recovery` 的真机运行，代码与 `main` 一致。V4 阶段计划见 [V4 实施计划](plans/V4-IMPLEMENTATION-PLAN.md)，其 P0 是架构事实统一，不是重复开发本批功能。

| 项 | 状态 | 事实 |
| --- | --- | --- |
| P0-1 版本链输入去同源化 | `IMPLEMENTED / TESTED / VERIFIED` | `buildResumeVersionChainInput` 分开取「任务记录」与「事件流当前事实」；当前目标取自 `goal.contract.updated`，贡献快照取自 `plan.debated`，决策钉版取自 `model.decision.snapshot`，`version.consistency.sources` 记录取源；`test:version-consistency` 12 条（含源码守卫）；真实任务修订到 v2 后恢复，判出任务树 v1 过期、`requiresReplan=true`，见 [P0-1 验收](verification/reports/p0-1-version-chain-20261127/EVIDENCE.md) |
| P0-2 needs_replan 硬门禁 | `IMPLEMENTED / TESTED / VERIFIED` | 过期时作废旧任务树、发 `WAIT_USER`、转 `blocked`，不再生成 planning 轮；`version.consistency.actedOnReplan` 记录门禁是否真的执行；`test:task-resume` 6 条；真机同一探针任务恢复后 `blocked`、无新规划轮，见 [P0-2 验收](verification/reports/p0-2-replan-gate-20261127/EVIDENCE.md) |
| P0-3 在途 shell.run 中断 | `IMPLEMENTED / TESTED / VERIFIED` | `runShell` 接收运行时取消集合，按进程组 SIGTERM→SIGKILL 并记录 `interrupted/signal/exitCode/stdout/stderr`；插件返回 `COMMAND_INTERRUPTED`；Runtime 在工具收尾后才发取消回执，主进程有界等待、`未能确认终止` 如实记日志；`test:shell-interrupt` 4 条；真机长 shell 在 628ms 内中断，标记文件未出现，见 [P0-3 验收](verification/reports/p0-3-shell-interrupt-20261127/EVIDENCE.md) |
| P0-4 暂停状态机与检查点 | `IMPLEMENTED / TESTED / VERIFIED` | `pause/cancel` 走 `请求态 → 停止中 → 实际态`；暂停/取消复用 `commitContextCheckpoint` 落目标版本、任务树 revision、工具状态与副作用账本；没有执行报告的在途写操作也标 `needs_reconciliation`，不假装已核对；重启时中间态收敛为 `interrupted/cancelled`；`test:pause-checkpoint` 5 条、`test:state-machine` 9 条；真机状态序列 `executing → pause_requested → pausing → paused`，检查点文件与事件一致，标记文件未出现，见 [P0-4 验收](verification/reports/p0-4-pause-checkpoint-20261127/EVIDENCE.md) |
| P0-5 当前基线真机恢复验收 | `IMPLEMENTED / TESTED / VERIFIED` | 三场景真机证据已按「启动配置 / 任务 ID / 证据路径 / 未覆盖项」汇总到 [P0-5 验收汇总](verification/reports/p0-5-current-baseline-20261127/SUMMARY.md)；① 目标修订后进入 `blocked + WAIT_USER`、② 在途 shell 中断且暂停检查点带副作用缺口、③ SIGKILL 重启后 `interrupted → version.consistency(sources) → planning`。场景③ 同时修掉固定工作流未记规划成员、重启后退回网页 planner 的缺口，探针任务记下并执行档选中的云端模型，日志无 ChatGPT 回退；typecheck、P0 相关单测与 `verify-p0-5-restart-cdp.mjs` 均通过 |

## V4 P1 Engineering Runtime（M1：Goal / Task / Execution 统一）

以 [V4 实施计划](plans/V4-IMPLEMENTATION-PLAN.md) 与 [P1 任务书](plans/active/V4-P1-TASK-BOOK.md) 为准。
口径为五态 `DESIGNED → IMPLEMENTED → AUTOMATED_TESTED → LIVE_TESTED → PRODUCTION_VERIFIED`；真机未跑不升级。

| 任务 | 状态 | 事实 |
| --- | --- | --- |
| M1-1 Execution 显式化 | `LIVE_TESTED` | 新增 `desktop-agent-macos/src/shared/execution-history.ts` 纯函数投影：`rounds + reports + events` → 按轮次分组的执行台账。口径为「一次执行＝一轮」，同轮多份报告合并成一条（结论取最新、证据取并集），缺字段一律 `null` 或空数组，不用 0 顶替。只读 IPC `task:executions` 从 store 取数而非渲染层事件流（`trimEvents` 会裁掉早期 `step.*`，用事件推导会让先前的执行凭空消失），配 preload `getTaskExecutions`、`AgentApi` 声明与 `mock-api` 实现。统计页新增「执行历史」卡 `components/engineering/ExecutionHistory.tsx`，逐条列出结果、成员、步骤、验证、交付、证据与失败原因。零迁移、不建表、不改状态机。`test:execution-history` 9 条（多次执行互不覆盖、无报告轮如实标注、跨任务报告不混入、排序按轮次号）已并入 `verify`。真机（[验收汇总](verification/reports/v4-p1-m1-20261127/SUMMARY.md)）：一个 Task 投影出 4 条执行、`roundId` 去重 4 条，第 1 条仍是 `round 1 / outcome=failed`（`steps.failed=1`、`COMMAND_FAILED: 命令退出码 3`），第 2/3 轮无报告如实显示「未收口」而非 0 次失败，统计页 `.exec-item` 4 条＝同时刻投影 4 条；第 2 条及以后由目标驱动闭环自动续出，脚本未调 `resumeRepair`、未放行审批（`loopActions` 为空）。复跑（探针 `0a429d96`，即影响面分账改动后的回归跑）同样如实：2 条执行都带报告，第 1 条 `round 1 / outcome=failed`（`COMMAND_FAILED: 命令退出码 3`）、第 2 条 `round 2 / completed`（5 步全完成），`.exec-item` 2 条＝同时刻投影 2 条，`loopActions` 仍为空。最终复跑（探针 `2b0a189a`）3 条执行：第 1 条 `round 1 / failed`、第 2 条无报告如实标 `unknown`（成员列表保留「未记录成员」不抹平）、第 3 条 `plan_repair / partial`（2 步 1 完成 1 失败，失败原因如实带出 `TOOL_ERROR: 这次执行没有关联会话，无法使用会话级能力`），卡片头「执行历史 3 次执行 · 1 次失败」＝同时刻投影 3 条；上一轮 `514d0787` 同样是 3 条（第 3 轮为 `completed`、6 步全完成）。缺口：同一 Task 跨 `runId` 的两次独立运行未覆盖（四轮各自都只有一个 `runId`） |
| M1-2 Goal 聚合视图 | `LIVE_TESTED` | 分组投影 `src/shared/goal-view.ts`：`groupTasksByGoal()` 用任务上已有的 `goalId/goalVersion`（其次取契约正文里的 `goalId`）分组，组标题取版本最高的契约原文、没有才退回任务标题，版本列表升序去重；没记目标的老任务落在「未绑定目标」一组并永远排最后，不硬塞关系。侧栏 `TaskSidebar.tsx` 在工程模式下按目标分组渲染（目标名 + 版本 + 逐条任务状态点），并留「◈」开关一键退回时间平铺。会话行只挂到它绑定任务的目标上。**目标实体化（解除「同一 Goal 下 ≥2 Task」阻断项）**：首两轮真机发现现网没有任何两条任务共用一个 `goalId`——根因是目标口径只存在于各任务自己的契约里，没有可被多条任务指向的实体，`task-manager.create` 一律写 `goal:<taskId>`。新增 `store.goals`（`StoredGoal[]`，journal `version` 仍为 1，靠可选字段让老 `agent-store` 直接读通、不写迁移脚本）持有版本与成功标准的真源，任务上的契约降级为快照；读不到实体时按 `groupTasksByGoal` 现成口径懒迁移（取该目标下版本最高的契约派生），不批量刷盘、不凭空造版本，`listGoals` 只报仍有绑定任务的 goal。新建链路接受 `goalId/goalVersion/goalCriteria`，界面在目标契约卡上加「在此目标下新建任务」入口。`test:goal-view` 9 条 + 新增 `test:goal-entity` 11 条（实体读写、懒迁移、绑定继承、按 goalId 跨任务扇出、删除任务不删实体）均已并入 `verify`。真机（[验收汇总](verification/reports/v4-p1-m1-20261127/SUMMARY.md)，探针 `2b0a189a` + `38be442b`）：侧栏分组渲染、「◈」`aria-pressed=true`、关掉后 `.goal-group` 归零且 `.task-item` 仍在列；界面点「在此目标下新建任务」真实产出第二条任务并绑定同一 `goal:2b0a189a`，分组里 2 条，`second-task-inherits-goal/-version/-criteria` 三条继承断言全绿，`store.goals` 落盘 `version:2` 带标准。**前提修复**：`task:submit` 过去无条件探网页通道再把 input 原样交给编排器，云端档下新建任务仍报「ChatGPT 未登录」，场景④ 断在第一步；现按 AGENTS.md §9.1 的源归属规则统一走 `pickPlanningAdapter`（经模块级 `planningLeadPicker` 暴露，与「会话转交工程」共用一份选人逻辑），只有网页/混合档才探页面，挑不出主导就点名报错，防回归并入 `test:cli-answer` |
| M1-3 目标变更影响面确认页 | `LIVE_TESTED` | `reviseGoal` 在 `requiresUserConfirmation` 分支除原有 warn 日志外，增发结构化事件 `goal.revision.pending`（`goalId`、`fromVersion→nextVersion`、`reason`、变更后标准原文、`impactedTaskIds` 与当时重建任务树里的受影响条目标题/状态、可继承条数），并加入 `store.ts` 的 `KEEP_FOREVER`——待用户回答的确认不能因事件裁剪而凭空消失。新增投影 `projectPendingGoalRevision()`（取时间最新一条；任务版本已追平 `nextVersion` 即认为已生效或过期不再弹卡；「暂不变更」不写库所以卡片仍在）与确认卡组件 `engineering/GoalRevisionConfirm.tsx`，确认走既有 `reviseTaskGoal(criteria, true)`，无新任务状态。`GoalContractCard` 的删标准不再用 `window.confirm` 只问一句，改为提交后由确认卡列出影响面。`test:goal-revision` 11 条（确认/取消两条路径、多 pending 取最新、非 pending 事件过滤、影响面按步骤与节点分账、四处源码守卫）已并入 `verify`。真机（[验收汇总](verification/reports/v4-p1-m1-20261127/SUMMARY.md)）：契约 1 条标准时追加 1 条判 `clarify`、不要求确认、版本仍 v1；删标准判 `change` 且 `requiresUserConfirmation=true`、确认前 `goalVersion` 保持 v1；`goal.revision.pending` 落库带原文；确认卡显示「目标变更待确认 v1 → v2 · 确认前不抬版本、不改任务」，点「确认变更」后版本抬到 v2 且卡片消失。影响面呈现已按「可执行步骤 / 任务级节点」分账：新增 shared 纯函数 `partitionImpactedTasks()`（`wt-work-*`/`wt-group-*` 归节点，L2 子任务与步骤归可执行），确认卡只逐条列步骤，节点折成一行「另有 N 条任务级节点（任务本体 / 执行计划组）· 状态，随下属步骤一起重规划」，汇总数字仍取事件原文 `impactedTaskIds.length`；事件本体不改，折叠只发生在呈现层。真机复跑（探针 `0a429d96`）：受影响 2 条＝0 步骤 + 2 节点，卡片分账行与事件数字一致，步骤列表里不再出现同名「执行计划」。**目标扇出（场景④）**：`reviseGoal` 的受影响集合改为按 `goalId` 跨任务计算，确认后在同一事务里 `upsertGoal` + 逐任务 patch 版本与标准快照 + 逐任务发 `goal.revision.pending`，取消路径继续不写库；确认卡新增「本目标下 N 条任务一起生效」一行，事件带 `goalTasks`。真机（探针 `2b0a189a` + `38be442b`）：事件 `goalTasks` 2 条、卡片逐条列出两条任务与状态，点确认后第一条 v2、第二条同抬 v2 且两条标准完全相同（`fan-out-bumps-sibling-task`、`fan-out-shares-criteria`）；同一轮的影响面分账两类同时非零——「受影响 9 条： 可执行步骤 7 条，任务级节点 2 条。」与事件 `impactedTaskIds.length=9` 一致，步骤行逐条列出 `goal.get`/`session.search` 等，节点仍折成一行。**遗留观察**：本轮 6 个步骤全部终态（`inheritedCount=6`）但 `wt-work-*`/`wt-group-*` 仍是 `ready`——汇总节点状态没有从下属收敛，所以「全部做完」的计划重规划时仍会被列进受影响清单；属状态收敛问题，不在 M1-3 范围 |


## M1 里程碑判定

任务书的 M1 完成条件是三件事同时成立：三任务全部 `LIVE_TESTED`、同一 Goal 下 ≥2 Task、同一 Task 下 ≥2 Execution。最后一轮真机（探针 `2b0a189a`，50 项判定 0 失败）三件同时满足：M1-1/M1-2/M1-3 全部 `LIVE_TESTED`；同一 Goal 下 2 条 Task 由界面「在此目标下新建任务」真实产出并落在同一侧栏分组；同一 Task 下 3 条 Execution 且界面与投影同时刻一致。场景④（改标准 → 确认卡列出跨两条任务 → 确认后同抬 v2 并共用同一份标准）已验。**M1 判定完成**。剩余非阻断项：跨 `runId` 的独立重跑未覆盖、汇总节点状态不收敛（见缺口）、确认后不自动重开规划轮（缺口 5）。


## V4 P1 Engineering Runtime（M2：检查点续跑与上下文显性化）

| 任务 | 状态 | 事实 |
| --- | --- | --- |
| M2-1 检查点指针接线 | `LIVE_TESTED` | **前提修正**：任务书原写「暂停后 patch 任务 `{checkpointId, contextId, activeRunId}`」，核对代码发现 P0-4 落地时 `store.commitContextCheckpoint()`（`store.ts:441`）已在一次持久化里写完三项，`index.ts` 注入 `journal: store`，`task-recovery.ts` 也已优先读任务字段——缺口是反的：`orchestrator.ts:1013` 在 Journal 事务之后又 `tasks.patch({checkpointId, contextId})`，那是第二个写者且漏了 `activeRunId`，等于把权威指针盖成半套，恢复时 `recoverContext()` 的 runId 门判不过，出现「检查点文件在、任务读不出上下文」。现删除重复写者，`commitPauseCheckpoint()` 改返回完整指针 `PauseCheckpointOutcome`。① `context.checkpoint.paused` 事件新增 `contextId/activeRunId`，与 `checkpointId` 成对落库，使任务字段缺失时事件流本身即可重建指针；② 新增 `resolveTaskPointer()`：字段齐全走 `task-fields`，不全则倒扫事件流取最后一条带完整指针的检查点事件（暂停事件或 `context.compaction.committed`）走 `events-replay`，重建结果继续过同一套 runId/摘要 hash/归档校验，读不出即 `stale`，两者皆无判 `none` 不凭空造指针；③ 恢复结论带 `pointerSource` 并写进 `context.recovered` / `context.refresh.required` / `context.compaction.stale`，`recoveryPromptData()` 在走重放时如实标注指针来源弱于落库指针。**不做**启动全量对账：指针读不出时恢复已在校验处点名停下，提前扫描要多付全量磁盘读。**测试**：新增 `test:checkpoint-pointer`（4 条：字段↔文件一致、事件带指针、两条路径打点）；`test:pause-checkpoint` 扩到 7 条并修掉 harness 自身口径——过去 `emit` 只收数组不落 Journal，导致「靠事件流重建」这条路径在本能通过的代码上永远测不到，现与主进程同口径（转发即 `store.appendEvent`）；`test:context-recovery` 扩到 9 条（重建仍要过校验、无事件判 none、指针来源进提示词）。**真机**（[验收汇总](verification/reports/v4-p1-m2-1-20261128/SUMMARY.md)，探针 `41d81e2d`，19 项判定 0 未通过）：暂停后任务三项指针与 `agent-store.json`、`owners/agent-task/<taskId>.json` 的 `contextId/runId` 逐项相等，暂停事件带同一组指针，检查点摘要「目标版本 v1 / 任务树 revision 3 / applied 1 · missing 0 · needs_reconciliation 1」且证据含真实写出路径；SIGTERM 停进程抹掉探针任务三项指针后重启，任务仍 `paused` 且指针为空，点继续产出 `context.recovered` 带 `pointerSource=events-replay`、重建 `checkpointId` 正是暂停那份、副作用账本 `applied 2 / missing 0 / needsReconciliation 1`。**遗留**：探针删除后 `context-checkpoints/owners/agent-task/` 累积 22 个孤立 owner 文件（M1 记录 11 个），回收并入 M2-2；「事件已落库、检查点文件未落」的窗口未覆盖 |
| M2-2 从检查点续跑成为常规路径 | `LIVE_TESTED` | **前提修正**：门槛不是字面的 `needsReconciliation==0`（账本分两档：有路径的 `fs.writeFile`/`fs.applyPatch` 落 `applied`/`missing`，无路径的 `shell.run`/`test.run` 等落 `needs_reconciliation`），且没有新增 `interrupted → executing` 转移边——续跑复用 resume 既有的 `paused/interrupted → executing`，状态机变化为零；真机探针另写 `verify-v4-p1-m2-2-cdp.mjs`（P0-5 那份走模型规划、步骤 id 每轮不同，命中不了「暂停时还剩 N 步」），改用固定工作流 14 步、暂停点定在 `write-4`。**新增** `src/main/context/recovery/continuation.ts`：`collectCompletedSteps()` 只认同轮 `started+completed`（同名步骤不跨轮误认）、`decideContinuation()` 逐条给理由（缺指针/文件不在/hash 不符/`missing>0`/有结局未知且无路径可核对的在途写/步骤已跑完）、`mergeReusedResults()` 把复用步骤还原成上一轮真实结果（无证据的保留 `skipped`，不把缺口判成已完成）。Runtime 侧加 `skipStepIds` 与 `step.reused` 事件（带 `checkpointId` 与真实时间戳），resume 判定为 continue 时直达执行不建新一轮，结论写进 `context.resume.continued`/`context.resume.replanned`（带 `pointerSource` 与理由）；灰度口径落在注入点 `AgentOrchestratorDeps.resumeContinue`（`orchestrator.ts:247`，`?.() ?? true`），改一行即回到「继续一律重规划」。**新增** `src/main/context/checkpoint/gc.ts` 关闭缺口 9/10：`deleteTaskContextArtifacts()` 删任务按 owner 回收检查点文件与归档段，`reclaimOrphanContextArtifacts()` 启动时只回收「任务表里查不到」的段（按归属文件比对不按时间猜，只扫 `agent-task`，会话归档不动），目标回收只认「最后一条绑定任务被删」。**界面**：context 事件标签/配色收进 `shared/context.ts` 的 `contextEventView()` 一处、两处投影共用（过去时间线与对话流各写一份表且都缺 resume 两类 → 续跑与被迫重规划都显示成「上下文事件」四个字）；新增暂停检查点里程碑（未落盘如实写「未提交」并标提醒色）、复用步骤标「复用自上次执行」、修 `target('fs.search')` 丢检索词。**真机跑出来的四个产品缺陷**（详见[任务书](plans/active/V4-P1-TASK-BOOK.md)）：① 没轮到的 `skipped` 步骤被当成副作用缺口 → 真机上「暂停→重启」必然重规划；② 暂停后迟到的报告把 `paused` 带去 `cancelled` → 点「继续」提示状态不允许；③ `reusedFrom` 没进 `StepResultSchema`（`.strict()`）→ 续跑第一份报告整体非法、`task:resume` 抛错，单测全绿因为假报告不经 IPC；④ 恢复走了哪条路界面看不出来。**测试**：`test:task-resume` 6→16、`test:pause-checkpoint` 7→14、`test:execution-timeline` 5→8、`test:task-conversation` 68→70、`test:protocol` +1；`test:protocol`(177) 与 `test:execution-timeline` 并入 `verify`（53→55 步，全绿 exit 0）。**真机**（[验收汇总](verification/reports/v4-p1-m2-2-20261128/SUMMARY.md)，43 项判定 0 未通过）：A 续跑探针 `36ea5531` 暂停后 SIGKILL 重启，`context.resume.continued` 用正是暂停那份 `cp_33b18923…`（`pointerSource=task-fields`）、沿用被中断计划 `79289ed1…`、复用 6 步续跑 8 步、打点后 `round.started` 0 条、12 个写文件齐且收尾 `shell.run` 退出码 0、报告 14 步全 `completed` 其中 6 步带 `reusedFrom`、任务 `verifying → report_pending → completed`；B 反例 `9487adcf` 账本 `applied 1 / missing 0 / needs_reconciliation 1` → `context.resume.replanned` 点名「long-shell（needs_reconciliation）」并开新轮；两条路在「输出」时间线与「对话」流里都是可点开详情的行（截图 05/06/07，截图前已把命中行滚进视口）；活任务 owner 文件穿过启动扫描被保留、删任务 `checkpointsRemoved=true`、扫后无孤儿。**未覆盖**：`pointerSource=events-replay` 下的续跑（M2-1 只验到重建指针本身）与跨重启的 `budget_exhausted` 续跑 |
| M2-3 上下文重建显性化 | `LIVE_TESTED` | **前提修正**：任务书写「投影扩展落在 `src/shared/task-view.ts`」＋「测试＝投影测试＋组件测试」，核对代码后改为另建 `src/shared/context-state.ts`（`TaskView` 是逐事件增量折叠，这一栏要整份历史的全貌：多次暂停留多行、同刻按 `sequence` 保序、「暂停只给了待核对条数」要投影成 `null`），「组件测试」按本仓库惯例落成 5 条源码守卫＋真机按格读数（渲染层无 DOM 测试设施）。**新增**只读投影 `projectContextState(events) → ContextStateView`（contextId 取最新非空值并记下来源事件、`checkpoints[]` 分 pause/cancel/compaction 三类、`rebuilds[]` 覆盖 recovered/refresh-required/resume-continue/resume-replan/compaction-stale/checkpoint-missing、`lastReconciliation`、`budget`、`entries[]` 留原文 payload 作 §8 详情检查入口；措辞一律取自 M2-2 收敛的 `contextEventView()`，取不到的字段是 `null` 不是 0）；**新增** IPC `task:context`（`index.ts:3630`，`trustedUiSender` + `TaskIdSchema.parse`，读 `store.listEvents(id)`，不碰 orchestrator/不写事件/不落盘/不读检查点文件；取数口径同 M1-1 `task:executions`——界面那份事件流按配额裁剪过，读它会让早先的暂停存档"消失"），链路六处同步（contracts/preload/mock-api/global.d.ts/IPC.md）；**新增**「统计」页折叠段 `TaskContextCard.tsx`（10 格台账＋重建经过逐行带指针来源标签、原因、账本、`resume.reasons` 清单与可展开步骤清单＋逐条原文 JSON＋空态与口径说明）。**真机跑出来的三处需修**（都不是"功能没做"）：① 摘要行渲染成「上下文 上下文 …」（标题重复且 `pause:<taskId>:<ts>` 长串挤掉后两句）→ 摘要改说「N 条 context 事件 · 最近检查点 … · 核对 …」；② 探针在卡片自身 `getTaskContext` 的加载态就取数、拿到 8 个字符的壳子（照此判定会把功能判死）→ 判据等 `loading/errorText` 消失并把两者记进证据；③ 重规划行行头写「复用 0 步 · 本轮执行 0 步」，把"整轮作废"说成"这一轮没干活"→ 改「不复用上一轮步骤」。**测试**：新增 `test:context-state` 18 条（13 投影＋5 守卫：投影纯函数且不引用契约外的 `context.*` 名字、处理器只读、四处口径对齐、折叠段挂载与目标字段齐全、缺失写「未记录」），并入 `npm run verify`（55→**56 步**，exit 0）。**真机**（[验收汇总](verification/reports/v4-p1-m2-3-20261128/SUMMARY.md)，47 项判定 0 未通过）：探针 A `275e5b15` 暂停后事件/投影/磁盘 `owners/agent-task/275e5b15-….json` 三方 `cp_8af45f5d…` 逐项相等（磁盘账本 applied 6/missing 0/nr 0），界面暂停点写「存在 未记录 · 已消失 未记录 · 待核对 0」＋口径说明、「上次重建」未重建、「续跑判定」没有点过「继续」；点继续后 `context.recovered`（`pointerSource=task-fields`、applied 7/missing 0/nr 0）与 `context.resume.continued`（沿用计划 `3bb24e9c…`、复用 write-1…6、本轮 write-7/8）原样落到五格里，重建经过两行都带「指针来自任务字段」、步骤清单展开到具体步骤 id，逐条原文 3 条含 `sideEffects`；探针 C `56f93127` 账本 `applied 2 / missing 0 / needs_reconciliation 1` → 界面「已重新规划：检查点不足以安全续跑」＋提醒色 `t-warn`＋行头「不复用上一轮步骤」＋理由点名「long-shell（needs_reconciliation）」＋「存在 2 · 已消失 0 · 待核对 1」，被拒的 `cp_0637ddb5…` 仍留在最近检查点栏；探针 B（没暂停过）`hasEvents=false`、界面只说「没有记录到上下文事件」且原文不串出 A 的检查点 id；只读性由「同一任务连读两次投影完全一致」守住；三探针删任务均 `checkpointsRemoved=true`、`owners/agent-task/` 回到 0 段、任务数 1→0。截图 01–05（截图前把命中行滚进视口）。**未覆盖**：`pointerSource=events-replay` 下这张卡的读数、跨重启后这张卡的读数、`budget` 水位与 `context.refresh.required` 的真机样本；另记录一条本案外的观察——两个探针（A 续跑、C 重规划）收尾时均为 `failed` 且未采到原因事件（验证链需要模型规划源），列为 M3-1/M3-2 的输入 |


## M2 里程碑判定

任务书的 M2 完成条件是三件事同时成立：三任务全部 `LIVE_TESTED`、「暂停→强退→重启→续跑」与
「暂停→强退→重启→明确重规划」两条路径都有真机证据、UI 可核对上下文状态。三件已分别落到证据：
M2-1/M2-2/M2-3 全部 `LIVE_TESTED`（19/43/47 项判定，0 未通过）；两条路径由 M2-2 在同一轮真机里
都经过 SIGKILL 停进程再重启——续跑正例探针 `36ea5531` 点「继续」后复用 6 步续跑 8 步、沿用被中断的
计划且 14 步全 `completed`，重规划反例探针 `9487adcf` 因账本留下 `needs_reconciliation 1` 判成
`context.resume.replanned`、理由点名 `long-shell（needs_reconciliation）`并新开一轮；UI 侧由 M2-3 的
「上下文」折叠段把暂停存档、恢复核对结果、续跑/重规划判定与理由逐格显示出来（探针 A `275e5b15`、
B `464b50b0`、C `56f93127`，截图 01–05），卡片只读、数字全部来自持久化事件，与磁盘检查点文件三方一致。
**M2 判定完成**。剩余非阻断项：① 这张卡在 `pointerSource=events-replay` 下的读数未采样（M2-1 验到重建指针本身、M2-3 只验到 `task-fields`，两者共用同一份 `projectContextState()` 与同一格呈现）；② 跨重启后这张卡的读数未采样——取数走 `store.listEvents()` 而非渲染层那份按配额裁剪过的事件流，在线与刷新后读的是同一份落库事实，但本案没有重启后再截图；③ `budget` 水位与 `context.refresh.required` 只有单测口径、无真机样本；④ 探针 A（续跑）与 C（重规划）收尾时均为 `failed`
且未采到原因事件（现象指向验证链需要模型规划源），与上下文卡无关，列为 M3-1/M3-2 的输入；⑤ 临时目录（`os.tmpdir()`）下 M2-2/M2-3 的探针工作区（10 + 6 个）按 §5.1 不自动清理，默认数据目录已核对为 0 任务 / 0 目标 / 0 owner 段。


## V4 P1 Engineering Runtime（M3：周期判定收敛、反空转、预算与持续循环）

| 任务 | 状态 | 事实 |
| --- | --- | --- |
| M3-1 周期判定收敛为一个出口 | `LIVE_TESTED` | **前提修正**：任务书说「双轨」，核对代码是三条轨——`decideNextEngineeringAction`（`goal-driven-cycle.ts:152`，四出口，决定行为）→ orchestrator 里一段三元映射翻译成 11 值枚举 → `emitCycleDecision`（只是事件发射器，`decisionType` 由调用点硬编码），而「权威」纯函数 `decideCycleAction` 零生产调用；更致命的是它的输入 `diagnosis`/`progress` 在生产里从来没有来源，直接接上会让所有轮次落到 `WAIT_USER`，故拆成 M3-1a（补输入）+ M3-1b（收出口）。**新增** `CycleDecisionResult.nextAction`（`finish_completed｜open_next_round｜stop_and_wait｜fail_budget｜fail_delivery｜abort`）与标签 `FAIL_DELIVERY`，`requiresUser` 由落点推导而非标签推导（同为 `BLOCKED`，版本链冲突是停下等人、预算耗尽是判死）；**补齐两个输入**：`deriveCycleDiagnosis(facts)` 用结构化事实（GCE 未覆盖标准数、验证三查、报告状态、失败步骤、错误码、评审问题）翻译七值病因且不看模型自述，`detectNoProgress` 的上一份进展从事件流读（`lastCycleProgress()`）故重启不忘记；**事件扩全** `cycle.decision.created`（`reason/evidenceRefs/nextAction/requiresUser/targetStage/diagnosis/progress/goalFit/budget`，取不到记 `null` 不用 0 冒充，生效阈值随 progress 落库）；**删除** `emitCycleDecision()` 与手写映射，换成 `decideAndEmit()`，`cycle.snapshot.decision` 必须等于 `legacyDecisionOf(decisionType)` 且非收尾时 `nextAction` 逐字等于事件 `reason`（源码守卫判失败）；**判定句单源** `CYCLE_NEXT_ACTION_TEXT` + `latestCycleDecision()`/`cycleDecisionText()`，任务侧「工程目标」卡与对话侧结果面板渲染同一句话，两个组件都不得再出现 `finish_completed:` 字面量。**测试**：新增 `test:cycle-decision`（21 项，含源码守卫）并入 `verify`。**真机**（[验收汇总](verification/reports/v4-p1-m3-1-20261128/SUMMARY.md)，21 项判定 0 未通过，同一进程两轮）：两轮判定 `REPAIR→open_next_round`、`COMPLETE→finish_completed` 字段缺失 0 项，`file:`/`cmd:`/`evidence:` 引用逐条对上磁盘与事件流，progress 反算逐字段相同，`open_next_round` 后有新 `round.started`、`finish_completed` 后有 `task.completed`，事件流 diff 95 增 1 移除存证。**遗留**：`plan.invalid` 白烧一轮（模型多写 `dependsOn`/`expect`/`checksCategory`，计划 zod strict 整份拒绝）；`isNoProgress()` 命中时仍可能返回 `REDESIGN`/`REANALYZE`（M3-2）；预算见底仍给 `fail_budget`→任务落 `failed`（M3-3） |
| M3-2 反空转激活 | `LIVE_TESTED / PARTIAL` | **前提修正**：任务书「测试构造 3 轮同证据」在真机上拿不到——探针每轮都在换工具（`fs.writeFile`×6+`shell.run` → `session.search`/`fs.tree`/`fs.search`/`fs.find`/`git status` → `fs.tree`/`fs.search`×3/`fs.find`×2），三轮 `progress.repeated` 恒为 0，空转是靠第二维度 `criterionStalled`（未满足标准集合连续不变）触发的；「同证据 3 轮」留在离线用例按默认阈值 2/2 覆盖，真机这轮反而更硬（换了手段却没推进任何标准，正是只按重复调用判空转会漏掉的那类）。真机另把阈值下调 1/1 以把用例从 70+ 分钟压到 30 分钟，触发轮数不由真机证明。**新增/改**：`orchestrator.ts` 抽出 `previousReport(report)`（原来错在拿 store 里「最后两份」当相邻两轮，续跑或 `plan.invalid` 吃轮后 streak 会跳错，第二次空转可能被算成第一次而少停一轮）；`cycle-decision.ts`（+227 行）加四类病因与 `CYCLE_NO_PROGRESS_CAUSE_TEXT` 单源文案，判定理由点名「连续无进展（原因分类：X，这是连续第 N 轮）」，`noProgressCause` 进事件且无分类记 `null` 不省键；无进展只许 `REPLAN`/`WAIT_USER`（`CONTINUE`/`REPAIR`/`COMPLETE` 全禁），自动重规划只给一次机会（`streak≥2` 必 `WAIT_USER`；`missing_permission` 不给重规划；第一次就停手也判失败）；`buildReportPrompt({noProgress})` 把判定原话 + `#<退出码>` 禁止重复清单真正下发到下一轮计划请求；`resolveNoProgressLimits({env,config})` 优先级 env > `userData/no-progress.json` > 默认 2/2、脏值回退默认并记录，宿主注入 `noProgressLimits: () => …`（`index.ts:6255`，守卫用例断言必须是函数形式而非启动时快照）；轮次用途按判定标签映射 `roundPurpose`（原来写死「进入下一轮修复」，`REPLAN` 轮也这么说）。**测试**：`test:cycle-decision` 21→28 项、`test:repair-loop` 11 项，`npm run verify`（59 步）exit 0。**真机**（[验收汇总](verification/reports/v4-p1-m3-2-20261128/SUMMARY.md)，18 项判定 / 17 通过 / 1 未通过，同一进程）：15:17:03 `REPAIR→open_next_round`（`criteriaStreak 0`、无分类，不误伤）→ 15:25:51 `REPLAN→open_next_round`（`missing_context`、streak 1、下一轮计划请求 6176 字节含「系统判定：」）→ 15:31:34 `WAIT_USER→stop_and_wait`（streak 2、无新轮、日志「GDC 停在待确认：」与事件 `reason` 逐字相同），任务停 `report_pending` 未判死，「工程目标」卡 472 字符判定句与最新事件逐字对齐，三条判定 progress 反算逐字段一致，`no-progress.json` 跑完已恢复为不存在。**未通过的一条是产品缺口不是用例错**：B 段阈值热切 99/99 后从「继续修复」接回去被主进程拒绝「这一轮已经完成全部检查，不需要继续修复」——第 3 轮报告 `verified:yes` 而 compile/run/tests 三项全 `skipped`，`resumeRepair()` 前置门禁要求「验证尚未完成」，于是判定说「停下等你决定」却没有「再来一轮」的用户入口（只剩「接受未验证并结束」与取消）；故「关得掉」只证到配置侧，用户侧归 **M3-4**。另两条如实标注：`a-threshold-applies-without-restart` 是本轮跑完才加的断言，且第一版把配置写在 `startDev` 之前（那只能证明文件读得到、证不到不用重启），已把写入挪到渲染进程连上之后并用 `rendererReadyAt`/`configWrittenAt` 时间戳判定，**本轮不认领现场热生效**；快败与删除回执同样是 run 5 之后补进脚本的，所以 `evidence.json` 留下的是 B 段等待超时而非 `b-hot-threshold-pending-m3-4` 标记。第 1 具探针 `7af5a428` 因「模型连续 120 秒没有输出」落 `task.failed`（终态）后重建第 2 具才跑完，两次尝试原文留在 `evidence.phases[0].attempts`。**收尾**：run 5 抛错导致探针 `5c8edc7b` 残留在默认数据目录，已另起短生命周期实例走 `cancelTask`+`deleteTask` 删除并核对（store 任务 0 条、`owners/agent-task` 为空） |
| M3-3 Budget Manager 收敛 | `LIVE_TESTED` | **前提修正**：① 任务书写「新 `src/shared/budget.ts`」，实际落在 [src/shared/task-budget.ts](../../desktop-agent-macos/src/shared/task-budget.ts)——`budget` 这个名字在仓库里已被上下文预算（`context.ts:39`）与编码迭代预算（`CycleSnapshot.budget`）占用，同名模块会让「还能不能再开一轮」与「上下文还剩多少」再次混用；契约文档已把两种口径分开注明（§9.5 与 `CycleSnapshot.budget` 的注释）。② 任务书说「默认继承现状不设限」，实况是 `task.maxRounds` 默认 **20** 且被六处算术各读各的，改成不设限等于放宽现网行为，故默认值原样保留（`DEFAULT_TASK_BUDGET`；2026-12-11 用户裁决取消默认 20 轮，见顶部新条目）。③ 任务书说「超限 → `PAUSE` + `budget_exhausted`，状态机已有该状态与恢复路径」，实况是那条恢复路径**没人走得进**：`fail_budget` 落 `transition(..., 'failed')` 是终态，`budget_exhausted` 只能从 `created/planning/executing` 进入，界面上「追加预算或结束」的文案对着一条死边。④ 任务书要「累计模型调用次数、token 已知值」，实况是主进程根本没有任务级模型调用计数，`round.peer.usage` 的 token 只覆盖辩论成员——两条都如实传 `null` 记「未记账」，不伪造数字也不因读不到就判超限。**新增**：纯函数 `normalizeTaskBudget`/`budgetStateOf`/`canOpenRound`/`extendTaskBudget`（脏值回落默认并留 `dirty[]`、未写的维度是「不设限」不是「上限 0」、追加只增不减）；`TaskManager.budgetView()` 为唯一读点、`extendBudget()` 为唯一写点（写盘 + 发 `task.budget.updated`）；决策出口新增 `PAUSE`/`pause_budget`（`legacyDecisionOf('PAUSE')='observe'`，兼容镜像不再判死）；唯一超限落点 `Orchestrator.pauseOnBudget()` → 状态 `budget_exhausted` + `task.error` 说清「为什么停、怎么回来」+ `task.budget.exhausted` 事件（带 `reason`/`budget`/`budgetUsage`）+ warn 日志；`decideAndEmit()` 的预算输入与事件读数取自**同一次** `budgetView()`（原来 `used/limit` 由调用点各算各的，可以与判定布尔悄悄不一致）；**删除** orchestrator 里六处轮数比较（`:1455/:1485/:3004/:3325/:3502/:3611`）与 `fail_budget` 判死分支，改为 `resume` 前、计划自纠前、报告后判定共用同一道门禁；状态表补齐九条进 `budget_exhausted` 的边（`executing/verifying/report_pending/awaiting_next_round/planning/paused/interrupted/blocked`）；IPC `task:set-budget`（`SetTaskBudgetSchema` strict：正整数、至少指出一条维度、多余键拒绝）+ preload `setTaskBudget` + 活动流旁注「预算用尽，任务已暂停 · <读数>」与折叠详情「追加预算后可继续，或直接结束任务」+ 统计页预算卡（`未设限`/`未记账`/卡头 `已用尽：轮数`/停手后才出现的「追加并继续」入口），`docs/IPC.md` 加该入口行。**测试**：新增 `test:task-budget`（11 项，含两条源码守卫：orchestrator 里 `>= task.maxRounds`/`rounds.length >=` 必须为 0 处、事件与状态表与写路径齐备）并入 `verify`；`npm run verify`（59 步，含三份 tsconfig 全量 typecheck）exit 0、916 项用例 0 失败。**真机**（[验收记录](verification/reports/v4-p1-m3-3-20261128/EVIDENCE.md)，41 项判定 0 未通过，墙钟 45 秒，默认数据目录）：脏值六条各自点名被拒（`0`/`-2`/`1.5`/`"12"`/一条维度都不给/多余键 `nonsense`）；追加到 25 轮后 `task.budget.updated` 的 `gate.reason`「轮数 1/25」与脚本用同一批纯函数反算逐字相同、落库与显示别名同步；填小（1）被拒且原值仍可读；给模型调用设上限 40 后界面读「未记账」、门禁 `ok:true` 且理由点名「模型调用已设上限但没有调用计数」（既不判超限也不当 0）；停进程改探针落库为「轮数 1/1 + 无当前计划 + interrupted」后重启走常规 `task:resume` → 状态 **`budget_exhausted`（不是 `failed`）**、`task.budget.exhausted.reason`=「轮数 1/1，模型调用已设上限但没有调用计数」＝反算、停手期间轮数 1→1 未偷开轮、旁注与折叠详情同时给出「为什么停/怎么回来」、卡头「已用尽：轮数」且追加入口在场；追加到 3 轮后 gate 放行并接回循环（状态 `planning`、轮数 **1→2**）、卡头回到「仍可开新一轮」读数 2/3；探针删净（store 任务 0→0，工作区已移除）。**超限前置条件是造出来的**：默认 20 轮在验收窗口内不可能自然跑满，故动盘备份后只改探针任务自己的记录（备份 `agent-store.before.json`，按 `.gitignore` 不入库），判定/落点/事件/界面代码路径一行未绕。**未覆盖**：① 20 轮自然跑满的真路径未采（门禁本身已证，缺的是「跑到默认上限」这一小时级样本）；② token 维度无真机样本（现网确实不回报）；③ 「追加预算后一路跑到完成」未证，本轮只证到真的开出下一轮，无人值守推进归 M3-4 闸门；④ A 段探针再次因「模型连续 120 秒没有输出」落 `failed`（与 M3-2 同一现象，列为 M3-4 输入）；⑤ `TaskProgressCard.tsx` 已无引用（任务级 `error` 原本只有它渲染），暂停提示的实际入口是统计页预算卡与活动流旁注 |
| M3-4 持续循环 | `LIVE_TESTED` | **前提修正**：① 任务书写「任务级 `autoContinue`（默认关）」在存量数据上做不到——该字段本轮新增，老存档根本没有它，把「读不到」当 `false` 等于给每条存量任务悄悄改了行为（原本会自开下一轮的升级后全停在「等你继续」），故 `autoContinueOf()` 只认显式 `false`（[src/shared/task-continue.ts:76](../../desktop-agent-macos/src/shared/task-continue.ts#L76)），缺省按自动续轮算；「默认关」只在「新建任务后开关在统计页看得见、拨一下即落库并发事件」这个意义上成立。② 要补的出口比任务书多一个、且两个落点都得补：`report_pending` 的「继续修复」先过 `verificationIsComplete`，四类检查全过但目标仍有未满足标准时当场抛「这一轮已经完成全部检查」——这正是 M3-2 的 `b-resume-fired` 未通过项；而关档落点 `awaiting_next_round` 原本不在 `DELIVERY_CLOSE_STATUSES` 里，**关掉自动续轮的人比留着的人少一条收口出口**，只剩「白烧一轮去够那颗按钮」与「取消（把已交付的记成没交付）」。③ 「瞬时通道故障不该判死」不是一个 `if` 而是四个判死口：关键词表漏中文（生产方自己把网络异常包成中文，`providers/openai-compatible.ts:648`、`ollama.ts:635`，run 8 现场那句「主导模型五段汇总失败：连不上 https://api.scnet.cn…」里 `fetch failed`/`ECONNREFUSED` 一个都没有，判成 `task_fault→failed`）；`approve` 与「恢复执行」两条 `catch` 直接 `fail()`；零步骤报告走显式 `failed`；`budget_exhausted`/`blocked` 缺 `→interrupted` 边使 `transition()` 抛错，而 `fail()` 兜底**只补发 `task.failed` 事件不写状态**——行还停在非终态、事件流却说它已死，列表显示「已失败」而这条其实还能 resume。④ `plan.invalid` 白烧一轮的根因是 `StepSchema` 每分支 `.strict()`（真机样本 8 步全带 `dependsOn`/`expect`，5 步带 `checksCategory`），不是模型乱写。**新增**：IPC `task:set-auto-continue`（`index.ts:3704`，`SetTaskAutoContinueSchema` strict 且只收布尔——字符串 `"false"` 在代码里 `!== false` 会显示成「已打开」）+ `task:continue-round`（`index.ts:3696`，只对 `report_pending`/`awaiting_next_round` 开放，指令非空白 ≤2000 字，不重跑 GDC 判定但照过 M3-3 预算门禁，新轮 `inputType='user_continue'` 带用户原话 + `meansOfRound()` 的上一轮手段清单）；关档落点 `transition→awaiting_next_round`（`orchestrator.ts:3777`，已在该状态不再自环）+ 事件 `task.round.await_user`（带 `purpose`/`reason`/`gate`）；`classifyFault()` 六类病因→三个可恢复落点（`channel_stall`/`channel_timeout`/`channel_context_full`→`interrupted`、`source_disabled`/`plan_unusable`→`blocked`、仅 `task_fault`→`failed`）+ `stopIntent()` 保住用户已选的暂停/取消结局 + 统一 `task.fault.stopped`（`kind`/`error` 原文/`landedStatus`/`headline`/`howBack`）；`page-driver.ts` 把设置里那句原话递到 `adapterFor` 使 `SOURCE_CLOSED` 认得出来（`src/shared/task-fault.ts:59`）；`IGNORED_STEP_KEYS` + `describeIgnoredAnnotations()` 接住说明字段并在界面明说忽略了什么（`dependsOn` 声明的依赖执行器**不会强制**，这句必须可见）；「为什么停/怎么回来」单源 `continueExitText()`，活动流旁注与统计页念同一句；状态表补 `budget_exhausted→interrupted`/`blocked→interrupted`/`awaiting_next_round→completed` 三条边、`fail()` 兜底改成「要么真写终态再发事件，要么只留日志」；`store.ts` 的 `KEEP_FOREVER` 纳入 `task.auto_continue.updated`/`task.round.await_user`/`task.round.user_continue`/`task.fault.stopped`；顺带修三处（`PlanPreview` 告警原来固定念一句「计划缺少判据」、切任务时上一条续轮指令串到下一条输入框、`task:set-budget` 回执读的是改前快照）。**测试**：新增 `test:task-fault`（28 项）+ `test:task-continue`（22 项）并入 `verify`；两条守卫从「正则扫源码」挪到「真跑」（状态表用真 `TaskManager` 走 `planning→…→awaiting_next_round→completed` 全链；`fail()` 用内存 orchestrator 断 `blocked`/`budget_exhausted` 遇通道故障只留 fault、`task.failed` 0 条，对照组仍落 `failed` 且恰好一条）；并修掉一条会误伤的旧守卫（`check-goal-revision.mjs:103` 把 `KEEP_FOREVER` 钉成「名单最后一条」）。**真机**（[验收汇总](verification/reports/v4-p1-m3-4-20261128/SUMMARY.md)，run 13 / 51 项判定 **0 未通过** / 3 跳过，墙钟 965 秒，默认数据目录 + CDP 9334 同一进程，通道按用户指示用 Qoder CLI v1.1.101）：开关四条脏值全拒并点名 zod 路径；关掉真落盘（回执 `{autoContinue:false,previous:true}`、落库 `false`、事件 1 条、界面读数「停在轮次开始前，等你点「继续下一轮」」）；`task:continue-round` 四条越界拒且没偷开轮，`report_pending`→轮数 **1→2**、新轮带用户原话与 `fs.list path=.` 手段清单、`gate` 读数与纯函数反算逐字相同；SIGSTOP 停住 CLI 子进程（pid 94738）后现网看门狗说出「模型连续 120 秒没有输出」→落 `interrupted` 且 `task.failed` **0 条**、旁注与折叠详情给出「为什么停/怎么回来」、「继续任务」真接回（`planning`、轮数 1→2）；**两个方向各自有现场**——没碰开关的探针判定 `REPAIR/open_next_round` 后 0 次点击自动开出 `execution_report` 轮，显式拨关的探针（`9bdcf62b`）同一判定停在 **`awaiting_next_round`**、`task.round.await_user` 与界面原文「判定要开下一轮，按你的设置停在这里」及该状态多给的「接受未验证并结束」出口同场实拍（`06-awaiting-next-round.png`）、轮数 1→1；`plan.invalid` 本轮 **0 次**（M3-2 一轮里 2 次），前四里程碑真机原文 5 条通道错误回放当前分类器落点 `channel_timeout→interrupted`、仍判死 `[]`；收尾四条基线断言全绿（任务 0→0、会话 0→0、探针会话 5 条 0 残留、工作区移除）。**未覆盖**：① `source_disabled→blocked` 无现网样本，且已查清不是「没撞见」——F 段指定关着的 `deepseek` 却被上游提交门禁（`orchestrator.ts:479` 探默认适配器，选不出成员就退回当前开着的那条页面）判成「ChatGPT 未登录」，`model-route.ts:181` 那句正确提示轮不到执行，属通道选择层，记为后续项（任务书 M3-4 落地校正 4）；② P1 闸门的 ≥2 小时无人值守按用户指示暂缓，多轮自动推进样本最多到 2 轮；③ 「同一条任务从开→关→停一路走下来」未串采（落点由 G 段独立探针取证）；④ token/模型调用计数仍不回报（M3-3 遗留）；⑤ run 11/12 两轮因我把真机 harness 并发跑在同一 dev 实例上而作废（`FAIL tasks-back-to-baseline`、`SKIP e-default-auto-open`、F 段误删下一轮探针会话），采信 run 13，教训写在汇总「收尾补做」 |

## M3 里程碑判定（M3-1…M3-4 全部 `LIVE_TESTED`；≥2 小时生产验收暂缓且不阻塞 P1）

任务书 M3 的完成条件是 M3-1…M3-4 全部 `LIVE_TESTED` 且 P1 闸门（一次 ≥2 小时无人值守任务：多轮自动推进、≥1 次失败修复、≥1 次空转检测或预算暂停、≥1 次用户介入后继续、最终 GoalFit 结论）有真机证据。当前四条全部 `LIVE_TESTED`：M3-1（21/21）、M3-2（17/18，唯一未通过项 `b-resume-fired` 是产品缺口，本轮由 M3-4 的「换手段再来一轮」补上并真机通过）、M3-3（41/41）、M3-4（51 项判定 0 未通过 / 3 跳过）。闸门要素的对账：**≥1 次空转检测**由 M3-2 现场满足、**≥1 次预算暂停 + 介入后继续**由 M3-3 满足（前置条件由改盘制造）、**≥1 次用户介入后继续**由 M3-4 的 B 段满足（`report_pending`→轮数 1→2、原话与手段清单进请求）、**多轮自动推进**由 M3-4 的 E 段满足（缺省即开，0 次点击自动开出 `execution_report` 轮）并由 G 段证到反方向（关档时同一判定停在 `awaiting_next_round` 且不偷开轮）、**≥1 次失败修复**由 M3-1/M3-2 的 `REPAIR→open_next_round` 现场覆盖。**未采**：≥2 小时连续无人值守、跑满 20 轮默认预算、以及随之而来的最终 GoalFit 长任务结论——按用户 2026-11-28 指示暂缓，样本目前最多到 2 轮；`token`/模型调用计数维度仍不回报（M3-3 遗留）。**M3 判定：代码与既有取证口径完成，闸门时长项挂起。** 2026-11-30 用户裁决：≥2 小时无人值守生产验收暂缓，不阻塞 P1-01～P1-07；待 P0 路由、主链、恢复与验证稳定后再按任务书条件重启。


## V4 P0 工程流程简化与执行效率治理（已合入 `main`，合并点 `634fcaa`）

以 [P0 任务书](../archive/delivery/plans/V4-P0-FLOW-SIMPLIFY-TASK-BOOK.md) 为准；触发口径的裁决见
[ADR 0012](../adr/0012-flow-trigger-governance.md)（对 `63ae383` 的修订），调用链事实见
[流程触发审计](audits/V4-P0-FLOW-TRIGGER-AUDIT.md)。工作分支 `v4/p0-flow-simplify` 自
`main@783c604`（M3-4 合并点）分出，已合入 `main`（合并点 `634fcaa`）。
一句话口径：**系统决定是否值得花费一次模型调用；模型决定调用之后的专业判断内容。**

| 批次 | 状态 | 事实 |
| --- | --- | --- |
| P0-01 调用链审计 | `IMPLEMENTED`（文档批次） | 审计逐条判定 A01–A10，其中 A05「审核结论未并入统一决策」按代码实况**改判**：结论确实已并入，真实缺口是意见身份带时间戳导致跨轮无法去重（`review.ts` 的 `rules:${at}` / `model:${at}`）；A06 即本页快照过期，已随本批修正。 |
| P0-A 方案评审按需触发 | `IMPLEMENTED / TESTED` | 评审与辩论解耦：`assessCollaborationRisk()` 判 L0–L3，`defaultPolicyForRisk()` 给出 `debate` / `modelReview` 策略（L0–L2 `on_demand`、L3 `required`）；跳过必须留痕——`plan.debated` 的 `skippedReason` 与 `review.ready` 的 `modelReview` 入事件。`off` 只关「问不问模型」，权限检查、必要安全检查、基本计划校验、关键验收条件、执行结果验证不受影响。测试见任务书 5.5（十条）。 |
| P0-B 执行后审核按需触发 | `IMPLEMENTED / TESTED / VERIFIED` | 两级审核：`ruleReview()` 只写可验证事实（计划一致性、权限安全、变更规模），模型审核由 `shouldModelReviewExecution()` 按风险、变更范围、验证证据决定是否调用，跳过时把依据（`modelReview.model=false` + 原因 + factors）写进 `review.ready`。真机（[协作预算验收](verification/reports/collaboration-budget/ACCEPTANCE.md)）：L0 只读任务 `review.ready backend=rules`、评审未调用模型、面板意见从 88 量级降到展示 1 条。测试见任务书 6.4。 |
| P0-C 统一决策回归 | `IMPLEMENTED / TESTED` | 评审/审核处置回流唯一出口：新增 `reviewDecisionInput()` 作为「处置 → 决策入参」的唯一映射，`orchestrator` 的执行收尾与统一决策两处都取它，不再各自手抄 filter；`emitAcceptedDispositions` 只并入 `pending`，用户已判过的条目保持不变并写一条说明日志；`review.ready` 仍记录评审方自己的原始主张（口径收窄发生在决策入参，不在事件里改别人的话）；被暂缓/拒绝的风险通过 `riskOpen` 继续落 `accepted_with_risks`，不假装干净；老 journal 事件缺 `backend` 时面板投影为 `unknown` 而非猜测。测试 `test:unified-decision` 11 条 + `test:exec-review` 25 条，已并入 `verify`。 |
| P0-D 四类任务真机对比 | 完成（含遗留边界） | 见 [验收目录](verification/evidence/v4-p0-flow-20261128/)。六批采集（run1~run6，累计 16 场）：调用面收口与跳过留痕多批达标；run5 拍出执行/决策/证据侧四缺陷（#59~#62，`3e1a4c2` 修），run6 五场逐条真机复验——#61/#60/#62 通过、#59 修复文本兑现、复验中新拍 #63/#63b（`96f2a3b`/`3ff547a` 修）；A09 回「通过」，A02/A03/A08 判「部分」（「按指引重写→真完成」正向链缺口定性为对端模型能力方差，ADR 0012 补记第 7 条），A04/A07（辩论与 L3 独立审核正向样本）仍未采到，见 EVIDENCE §6。F 收尾批（2026-11-29）：[run-F3](verification/reports/v4-p0-flow-20261128/run-f3-success/README.md) 闭合「写成功→验证通过→完成」正向链（新文件一次写对、独立复跑红转绿、`goal.fit` MET、completed），A02 回「通过」；F1 已闭合（A04 回「通过」），F2 采到审核触发链但 `backend=model` 待 #81 修后复采；该正向样本已由 P0-R `run-f2d` 补齐（A04/A07 均通过）。 |
| P0-R 源归属与规划可靠性 | `IMPLEMENTED / TESTED / VERIFIED（F1/F2）` | 修复会话提交全域探网页、云端分流补用未勾选模型、空候选解释成全部、CLI 不可兼任 reviewer/辩手、必要评审无候选仍可审批、重建失败退回网页、无审核口却谎称模型已调用、Provider/CLI 超时与取消不停真实进程、web id 挤占评审名额。Qoder CLI 真机采到设计计划、L3 单源兼任、辩论 completed、`review.ready backend=model`、`review.disposition` 与 `cycle.decision.created(REPAIR)`；证据目录 `acceptance/v4-p0-r-closure-20261129/`。 |

仍未闭合（2026-11-29 审计定版为收尾批次，不动 P0 代码，只补真机正向样本与文档）：P0-F3 已于
当日闭合（[run-F3](verification/reports/v4-p0-flow-20261128/run-f3-success/README.md)，A02 回「通过」）。
**P0-F1 当日闭合**：[run-f1f2-deep](verification/reports/v4-p0-flow-20261128/run-f1f2-deep/README.md) 用设计任务形状把
L3 逼出来，拿到真辩题（主导模型五段解析，非模板造题）+ `plan.debated status=completed` + 结论进决策快照，
A04 回「通过」；该场由 #76~#80 五个真机缺陷修批（`c11bd04`，合并点 `28cb330`）打通。
**P0-F2 已由 P0-R 闭合**：此前 `backend=model` 正向样本缺失，P0-R 修复必要评审失败关闭、审核流等待/取消语义后，用显式选择的 Qoder CLI 采到 `review.ready backend=model` → `review.disposition(accepted)` → `cycle.decision.created(REPAIR)`，A07 回「通过」。证据见 [P0-R run-f2d](verification/reports/v4-p0-r-closure-20261129/run-f2d/README.md)。默认 GLM 输出过长未形成计划、Qoder 修复轮被外层看门狗误停两件事分别归 P1-02 与 A08，不反向否定 P0-F2 正向链。
按用户 2026-11-29 最新指示：P0 完成并合入 `main` 后进入 P1；≥2 小时自然长跑暂时不跑。
P1-02 任务级模型调用/token 记账已 `IMPLEMENTED / TESTED / VERIFIED（短时真机）`：原始调用事件
持久化，TaskManager、预算门禁与统计页共用一份归并；Qoder/CLI 与 Web 的 Token 仍如实未知，
Provider 已回报的 Token 可汇总。Qoder 7 次逻辑调用与云端 11380 Token 样本见
[验收记录](verification/reports/v4-p1-model-accounting-20261130/README.md)。

通道选择门禁已 `IMPLEMENTED / AUTOMATED_TESTED / VERIFIED（短时真机）`：工程新建任务与会话转交工程共用
`pickPlanningAdapter`，网页档按本轮 `selectedWebChannels` 选源；显式关闭/不可用的源在提交前被点名拒绝，
不再误查默认 adapter 或静默换源，空勾选名单也不会解释成全部源。无显式选择仍保留规划源优先与可用源回退；
云端/本地档仍不探网页。最终 `npm run verify` 全绿，默认数据目录 5 项真机判定全部通过，探针未创建任务，
执行默认值与源开关已恢复、会话已删除，见[通道门禁验收汇总](verification/reports/v4-channel-selection-gate-20261130/README.md)。

V4 目标优先工程入口已 `IMPLEMENTED / AUTOMATED_TESTED / VERIFIED（短时真机）`：新任务先把用户原话逐字交给主导模型
（`goal_analysis`，无 system/context/工具契约），拿到真实回复后才生成带 `desktop-agent/v1` 契约的计划（`planning`）。
两跳进入同一任务账本；计划调用记录 `leadResponseHash`，真机可核对第二跳确实依据第一跳回复。成员卡按用途分路，
live/reasoning 按逻辑调用收口，修复/报告/补充回答轮保持单卡兼容。最终 `npm run verify` 全绿；默认数据目录云端
14 项、Qoder 14 项判定全部通过，探针任务/会话/工作区均自动删除，见
[目标优先验收汇总](verification/reports/v4-goal-first-flow-20261130/README.md)。网页主导、≥2 小时长跑与输出上限不在本批范围。

## 目标契约证据闭环（GCE）

| 项 | 状态 | 事实 |
| --- | --- | --- |
| 架构/契约/ADR/UI/测试/灰度 | `DESIGN` | [架构](../architecture/V3-GOAL-CONTRACT-EVIDENCE-CYCLE.md) · [契约](../spec/GOAL_CONTRACT_EVIDENCE_CONTRACTS.md) · [UI](../spec/GOAL_CONTRACT_UI.md) · [测试](plans/GCE-TEST-PLAN.md) · [灰度](../operations/GCE-ROLLOUT.md) · [ADR 0011](../adr/0011-goal-contract-evidence-cycle.md) |
| 实施任务书 | `P1–P5 设计完成；P1–P4 已接线，P5 UI 已接线` | [P0–P5 任务书](plans/V3-GOAL-CONTRACT-EVIDENCE-TASK-BOOK.md) · [P1](../architecture/GCE-P1-GOAL-CONTRACT-DESIGN.md) · [P2](../architecture/GCE-P2-CRITERION-EVIDENCE-DESIGN.md) · [P3](../architecture/GCE-P3-CYCLE-DECISION-DESIGN.md) · [P4](../architecture/GCE-P4-COLLABORATION-DESIGN.md) · [P5](../architecture/GCE-P5-UI-RECOVERY-DESIGN.md) |
| P0 现状审计 | 完成（只读） | [GCE-P0 审计](audits/GCE-P0-CURRENT-SYSTEM-AUDIT.md)：确认真实事件、投影阶段和 7 项缺口 |
| 真机验收 | 部分验证 | [GCE 验收](verification/reports/gce/ACCEPTANCE.md)：固定工作流目标 MET 并交付；真实模型 PARTIAL 自动修复轮；General/Knowledge answered；目标修订 IPC v1→v2；目标卡鼠标交互已点验；应用重启恢复与 stale 投影已点验；三场景未在最新基线重跑 |
| Goal Contract | `IMPLEMENTED / TESTED / VERIFIED（固定工作流）` | `shared/goal-contract.ts` + `main/engineering/goal-contract-runtime.ts`：计划生成时建立契约，`AgentTask.goalContract` 持久化；`goal.contract.updated` 事件；工程目标卡支持修改成功标准，删减标准二次确认。 |
| Criterion / Evidence | `IMPLEMENTED / TESTED / VERIFIED（固定工作流）` | `shared/goal-evidence.ts` + 报告取证：全轮 `ExecutionReport` 并集 → Criterion 状态；MODEL_CLAIM 不能单独成立；`test:goal-evidence`、`test:goal-runtime` |
| 兼容层 | `IMPLEMENTED / TESTED` | 新增 `shared/goal-compat.ts`：GoalContract→EngineeringGoalView 单向派生、状态/Fit 映射、`goal.fit` 扩展；`test:goal-compat`（4） |
| 目标分解/参与门禁 | `IMPLEMENTED / TESTED` | `shared/goal-decomposition.ts` + 计划门禁：Criterion 保守映射到 L2/L3；MUST 无承接时加入计划警告且不自动批准；`test:goal-decomposition`（4）、`test:tdl-decomposition`（8） |
| Cycle Decision | `IMPLEMENTED / TESTED / VERIFIED（事件链路）` | `shared/cycle-decision.ts`：完整决策类型、诊断分层、无进展检测；Orchestrator 已发真实 `cycle.stage.*` / `cycle.decision.created`；旧四出口仍是执行选择器 |
| UI / 真机验收 | `IMPLEMENTED / TESTED（PARTIAL）` | 工程目标卡与协作结果面板显示 GCE Fit、逐条 Criterion、证据数；目标修订 IPC 真机验证（补充不抬版本、删除确认后 v1→v2），目标卡鼠标交互已点验；应用重启后 `goal.contract.stale` 清空旧 Criterion 并显示原因；General/Knowledge/Engineering 三场景已跑；General/Knowledge 于 2026-12-04 在用户更换后的实际源上重跑，结果卡只取当轮结论、来源与实际源一致 |

> GCE 是设计冻结后的实施轨道，不改变现有代码事实；“已设计”不等于“已实现”。## 已验证的专项证据

- 长任务压缩、暂停/恢复和检查点恢复：[验收记录](verification/reports/long-task-context/ACCEPTANCE.md)。默认仍关闭。
- DMOCA、GDC、Goal/TDL/ECO、GTEC、协作预算和主活动区：各专项真实验收入口见
  [acceptance/README.md](verification/reports/README.md)。每份报告只适用于其注明的基线和样本。
- 原始 JSON / 截图 / CDP 记录集中在 [evidence/README.md](verification/evidence/README.md)，不复制到状态表。

## 当前已知缺口

1. **主活动区 U7**：工程、General、Knowledge 均已有真机场景；General/Knowledge 于
   2026-12-04 在用户更换后的实际源上重跑，见
   [报告](verification/reports/general-knowledge-20261204/README.md)。跨会话索引复用与知识地图仍见第 2 项。
2. **Knowledge**：跨会话索引复用、时效与知识地图的产品化仍有缺口；不能把 Memory 召回等同于 Knowledge 完成。
3. **长任务默认策略**：运行时功能可用但默认关闭；扩大真实场景覆盖后再决定是否改变默认值。
4. **ECO 恢复兼容性**：`Orchestrator.resume` 已用不兼容结果改判 `needs_context_refresh` / `needs_replan`
   并发对应事件；仍未强制同步重建包，刷新由下一轮规划的真实读取完成。
5. **Goal ↔ WorkTask 版本闭环**：任务创建写入 `goalId/goalVersion`，种树全量继承；目标口径由 `store.goals`
   实体持有（M1-2），任务上的契约是它的快照；版本递增、影响闭包与继承判定经 `task:revise-goal` 落事件，
   界面确认入口由 M1-3 的待确认卡提供；版本链核对覆盖 Goal→WorkTask→ECO→贡献→决策。仍缺「确认后自动
   重开规划轮」——目前只重打版本，下一轮要用户手动继续。
6. **Workflow**：注册表、条件/循环/审批与 `workflow:run` 已接线；但 `until` 运行时循环不支持（明确报错），parallel 为串行执行，且没有界面入口。
7. **深层 Java 分析**：AST/类型绑定/调用图不属于当前已交付能力。
8. **发布门禁**：签名、公证、干净机器安装和发布回滚仍需完成。
9. **关闭通道的上游门禁**：P1-03「关闭通道不得被上游门禁绕开」尚未闭合（P1-02 Token 记账已关闭，不等于本项关闭）。

这些缺口按计划排序见 [plans/README.md](plans/README.md)。某项代码变动关闭缺口时，应同步补测试、状态和对应验收证据。

## 已关闭的缺口（保留证据，不是当前缺口）

以下曾经是缺口，现已关闭。保留原始缺陷、修复方式与真机证据供追溯，不再计入上面的"当前"列表。

- **统一工作入口的逐轮决定记录**（2026-12-05 已关闭）：会话新增 `turnDecisions`
  （最多 30 条），记录每轮用户原话、空间、taskKind、判定来源/理由、计划版本与任务 id；
  首问、追问、计划、直接 handoff 共用同一份记录，计划 ready 补版本、任务创建补 taskId。
  结果面板显示「本轮决定」。真机 General 两轮、Knowledge 计划、Engineering 显式实施均通过，
  `verify` 1221/1221。报告：[逐轮决定记录](verification/reports/turn-decisions-20261204/README.md)。

- **执行档切不动**（2026-12-04 已关闭）：`normalizeExecutionConfig()` 会按「勾了哪类来源」改写档位——
  勾了 CLI 或云端模型时，传进来的 `local` 被改成 `cloud`。表现是用户点「本地主导」，
  落盘前又变回「云端主导」，Ollama 模型永远选不到。现档位只认 `executionMode` 本身，
  勾选与档位解耦；「当前档不会调用所勾来源」由模型弹层直说，不再替用户改档。
  同时补上本地主导缺的入口：研究设置「参与成员」以前只列网页与云端，现在列本地模型
  （Ollama）清单；切档时清掉不属于该档的主导人（本地档不再残留 CLI 主导）。
  真机 7/7：切本地落盘、胶囊显示「本地主导」、能切回云端、研究设置列出本机模型、无孤儿主导。

- **检查点残留**（M2-2 已关闭）：原缺口是 `store.deleteTask()` 只清 tasks/rounds/plans/reports/events，
  磁盘上的检查点归属文件不受影响，checkpoint store 也没有删除接口——M1 收尾实测 owner 目录 11 个文件
  对应用户任务 0 条，M2-1 收尾复测涨到 22 个（每跑一轮真机验收就多攒几条）。现由
  `src/main/context/checkpoint/gc.ts` 两处收口：删任务时 `deleteTaskContextArtifacts()` 按 owner 回收
  检查点文件与归档段，启动时 `reclaimOrphanContextArtifacts()` 只回收「任务表里查不到」的段（按归属
  文件比对、不按时间猜，且只扫 `agent-task`，会话归档不动）。M2-2 真机实测（[验收汇总](verification/reports/v4-p1-m2-2-20261128/SUMMARY.md)）：
  默认数据目录 `owners/agent-task/` 已由 22 个降到 **0 段**，两个探针任务删除时 `checkpointsRemoved=true`、
  `archiveSegments=0`，扫后无孤儿归属文件（`disk-has-no-orphan-after-run`），且暂停中的活任务
  `36ea5531-…` 的 owner 文件穿过重启扫描被保留。仍在的只有 `owners/conversation/b614fc2e-….json` 1 段
  ——会话生命周期，不在本回收口径内。
- **目标实体残留**（M2-2 已关闭）：原缺口是 `store.deleteTask()` 不清 `store.goals`，M1 收尾实测
  用户任务 0 条而 `store.goals` 仍有 6 条孤儿实体（`ea994813`/`22713ed3`/`b5cd244e`/`b4ed7aee`/
  `514d0787`/`2b0a189a`）。现在回收只认「最后一条绑定任务被删」这一条判据（`reclaimOrphanContextArtifacts()`
  同事务里比对任务表），不按活动新旧猜。M2-2 真机实测：默认数据目录 `store.goals` **0 条**（M1 那 6 条
  已随启动扫描清掉），探针目标 `goal:36ea5531…`/`goal:9487adcf…` 在删任务后不再存在；
  `test:pause-checkpoint` 的「目标回收只认『最后一条绑定任务被删』」用例守住多任务共用同一目标时不误删。
- **模型调用与 Token 记账**（P1-02，已实现并验证；相关独立缺口见下）：新增
  `task.model.call.started/finished` 原始事实与单一 reducer，覆盖目标理解、规划/旁听、计划修正、五段、
  方案评审辩论、执行审核；失败/超时/取消也计调用，started 无 finished 计 interrupted，任一
  调用 Token 未知则任务 `tokens=null`。`TaskManager.budgetView/extendBudget`、预算门禁和统计页
  共用同一读数，事件跨重启重放且不裁剪。路由、上下文压缩、coding team、`agent.exec` 内部多轮
  明确未纳入；CLI/Web 不伪造 Token。Qoder 7 对调用与云端 11380 Token 真机样本已通过，
  统计页读数与 TaskManager 一致；`≥2 小时自然长跑`仍按用户指示暂缓。

## 文档权威关系

| 文档 | 只负责 |
| --- | --- |
| `product/` | 产品目标、优先级与总体基准 |
| `architecture/ARCHITECTURE.md` | 当前代码结构与数据流 |
| `architecture/`（其余） | 领域目标架构；不声明当前完成度 |
| `spec/` | 规范、类型和行为契约 |
| `adr/` | 架构决策 |
| **本文件** | 当前实现/测试/验证/缺口 |
| `delivery/plans/` | 计划与任务书；不做状态来源 |
| `delivery/verification/reports/` | 特定基线和场景的验收结论 |
| `delivery/verification/evidence/` | 验收原始产物（JSON/截图/日志） |
| `operations/` | 发布、部署与兼容 |
| `contributing/` | Git 工作流、测试策略 |
| `archive/` | 历史计划、评审和快照，不约束当前实现 |
