# run6：修复复验批（normal ×4 + complex ×1）——#59/#60/#61/#62 的真机证据与模型侧边界

- 目的：在 #59~#62 修复后的构建上复跑，逐条收真机复验证据。计划是一场 normal + 一场 complex；
  实际 normal 因**对端模型能力方差**连摇四场（每场都有新发现），complex 一场收口。
- 被测构建随修复推进，逐场对号：
  - `run6-fixproof/normal`（attempt1）＝ `3e1a4c2`（#59~#62 修复首版）
  - `run6b-fixproof/normal`（attempt2）、`run6c-fixproof/normal`（attempt3）＝ `96f2a3b`（+#63：回声键 `category` 删除 + 汇总报错去重）
  - `run6d-fixproof/normal`（attempt4）、`run6d-fixproof/complex`（attempt5）＝ `3ff547a`（+#63b：`why/expectedExitCode/createDirs` 删除 + 数字 id 机械转字符串）
  - 每次构建推进都是同批红测试先行、`npm run verify` 全绿后重启 App 再采（采集期间不碰源码）。
- 采集：逐场单独后台跑，探针环境
  `P0_COMPARE_WS=/tmp/tf-v4-p0-compare-run6{,b,c,d} P0_READ_TIMEOUT_MS=120000 P0_STALL_POLLS=140~220`。
  App 全程 `npm run dev:local`（CDP 9333，默认数据目录）；attempt2 后与 attempt5 各经历一次
  App CDP 楔死，处理方式都是整树重启实例（见「采集环境备注」）。

## 五场读数

| 项 | attempt1 normal | attempt2 normal | attempt3 normal | attempt4 normal | attempt5 complex |
| --- | --- | --- | --- | --- | --- |
| 构建 | `3e1a4c2` | `96f2a3b` | `96f2a3b` | `3ff547a` | `3ff547a` |
| 结局 | stalled（`report_pending`） | stalled（模型静默探针停表） | stalled（`report_pending`） | stalled（`report_pending`） | timeout（第 2 轮规划期 CDP 楔死） |
| 墙钟 | 807.5 s | 505.9 s | 1945.0 s | 1789.8 s | 3006.5 s |
| 事件 | 124 | 62 | 269 | 277 | 88 |
| 计划轮次 | 2（无效 1，写 0） | 1（只读） | 4（**无效 4**，写 0） | 4（无效 2，**写 1**） | 1（只读，6 步全成） |
| 辩论 | 1 跳过（L0 文案属实） | 1 跳过（L0） | 4 跳过（L0） | 3 跳过 L0 + **1 跳过 L1「小范围写入 1 步」属实** | 1 跳过 **L1「主族 test · 6 步」属实（#62 正式证据）** |
| 执行后审核 | 2（模型 0） | 1（模型 0） | 4（模型 0） | 4（**模型 1**：点名写失败） | 1（模型 0，跳过理由引「改动 0 个文件」） |
| 步骤执行 | 3 起 3 成 | 2 起 2 成 | 9 起 9 成 | 8 起 **7 成 1 败（EEXIST）** | 6 起 6 成（只读 + 基线测试） |
| 决策 | 2：REANALYZE → WAIT_USER（无新证据停机） | 1：REANALYZE | 4：REANALYZE×2 → **REPLAN（缺上下文 第1轮）** → WAIT_USER（缺上下文 第2轮） | 6：REANALYZE×2 → REPLAN（缺上下文） → **WAIT_USER×3（缺权限 第2/3/4轮）** | 1：REANALYZE 开新轮 |
| 人工介入 | 6 | 1 | 6 | 9（4 放行 + 1 步骤审批 + 2 重判定 + 2 修复） | 2（放行 + test.run 危险审批） |
| 交付事实 | 改 0；npm test 退出码 1 | 改 0；退出码 1 | 改 0；退出码 1 | 改 0；退出码 1 | 改 0；退出码 0（基线） |

## 逐缺陷复验结论

**#61（基线冒充验证 → 假完成）：复验通过，五场全绿。** 五场只读轮的决策全部是
`REANALYZE:目标还差证据：1 项未验证…开下一轮补齐`，没有一场按基线测试宣布完成
（attempt5 complex 与 run5 complex 同一份提示词、同形状的只读摸底轮，run5 判 COMPLETE 假完成，
run6d 判 PARTIAL 开新轮——唯一变量就是 `3e1a4c2` 的降级修复）。

**#59（schema 承诺的 overwrite 语义）：修复文本真机兑现。** attempt4 第 4 轮被接受的计划
`fs.writeFile + shell.run×4`（写盘轮第二次真机出现，且这次带步骤审批）。失败步骤 args 只有
`{path, content}`，错误原文是新的可执行指引：

> 目标文件已存在且内容不同：fs.writeFile 只负责新建。要改已有文件，先 fs.readFile 取它当前的
> sha256，再把这一步重发为 overwrite:true 并附上该 expectedHash；确实要新建请换一个不存在的路径

同轮执行后审核第二次真机真调用（`backend=model`，verdict「需修复」把上面这段原文转述给模型）——
run5 是首调，run6d 是复验：写操作失败 → 风险抬升 → 模型审核，触发条件两次一致。

**#60（修复轮被误分类拦死）：复验通过，修复轮真的开出来了。** run5 normal 的签名是
「继续修复被收下 ×2，决策照样 WAIT_USER，第 3 轮开不出来」；run6d normal 写失败后连开三轮
（REPLAN → WAIT_USER 之前有新轮、有新证据），且 WAIT_USER 的理由分类从 run5 的
「执行通道或模型源不满足（environment）」修正为「缺权限，只有用户能解除（implementation）」——
误分类已消失。反空转全梯子首次在写任务上走满：
`REANALYZE×2 → REPLAN（缺上下文，连续第 1 轮）→ WAIT_USER（缺权限，连续第 2/3/4 轮）`，
每拍理由带「未满足标准集合连续 N 轮没有变化」计数。

**#62（留痕谎称写入）：复验通过，两处文案都属实。** attempt4 第 4 轮写盘 1 步，留痕
「auto：L1（**小范围写入 1 步**）」与事实一致；attempt5 complex 只读 6 步，留痕
「auto：L1（**主族 test · 6 步**），验收条件已写明，未进入额外方案评审」——不再有
「小范围写入」的模板谎报。审核跳过理由同场核对：「L1｜验证通过｜规则审核 0 项｜**改动 0 个文件**」。

**#63 / #63b（回声键 whack-a-mole）：机制修复三次真机接力。** attempt1 被 `category` ×4 顶掉写盘草稿
→ `96f2a3b` 修；attempt3 又被 `why/expectedExitCode/createDirs` + 数字 id 顶掉四轮
→ `3ff547a` 修；attempt4 无效降到 2 且写盘轮面世——每一步都有档案。治理原则落成文字进了
`protocol.ts`：**删掉不改变任何一步会执行什么才删**（零语义回声键删、执行意图键
`optional/skipIfMissing/condition/allowMissing/fallback` 照旧整份拒绝）。

## 这一批不能证明什么：模型侧边界（本批最重要的负结果）

**「可执行报错 → 模型按指引带 overwrite+expectedHash 重写 → 真改动 → 真完成」这条正向链
没有在真机上闭合，阻塞点不在系统侧。** attempt4 拿到了链上系统侧的每一环：
可执行报错原文、模型审核点名、修复轮连开三轮、每轮理由可核对——但写失败之后模型**再没有
产出过任何含写盘的计划**（第 5 轮起全是只读），指引文本它收到过（就在错误与审核意见里），
没有照做。同一对端（超算 · GLM-5.3-Flash）在 run5 能出写盘计划、run6d 也能，说明写盘能力在，
不照指引重写是能力方差不是能力缺失；连摇四场边际递减后停止重摇。
系统侧职责（诚实停机 + 可执行指引 + 不撒谎的留痕）已全部兑现并有档案；指引服从是对端模型侧的事，
不在本次系统验收范围内。已考虑过把 currentSha256 直接嵌进报错文本，**否决**：
哈希必须钉在「模型真正读过」的版本上，预填会削弱先读后写的安全设计。

## CDP 楔死第 3 次（新观测，未立项）

run5 risky（第 1 次）→ run6b 后果（第 2 次）→ run6d complex（第 3 次）：**模型通道静默与
App CDP 楔死相关**。attempt5 时间线：第 2 轮 `round.peer` 起流，250 秒后唯一一条 `round.delta`，
此后模型静默，探针 `getTask/getTaskEvents` 全部 `Runtime.evaluate` 120 s 超时；
实例日志刷 `Render frame was disposed` 14612 条（attempt2 后果实例 3816 条，健康实例 0 条）。
`Runtime.evaluate` 对 `1+1` 也无响应，重启实例即恢复。三次都在「任务仍在 planning、模型源先没声」
之后发生；本批不排查根因（采集纪律已把影响限制在重启一次），列为第 6 节候选观察项。

## 采集环境备注

- attempt1 与 attempt4/5 的实例日志 0 条渲染噪音（采集期间不碰源码的纪律继续有效）；
  attempt2/3 的楔死实例噪音数千条——噪音量是楔死的伴随信号，不是独立问题。
- attempt3 探针两次在启动期 CDP 20 s 超时崩掉，是 attempt2 楔死实例的残留；整树重启后第三场成功。
- 收摊方式更新进记忆：按 `lsof -nP -iTCP:9333 -sTCP:LISTEN` 查到的 pid 精确杀（worktree 的
  node_modules 软链会让 Electron cmdline 显示原仓路径，按路径 pkill 既杀不到也危险）。

## 与 run5 的关系

run5 拍出四缺陷，run6 逐条复验：#61/#60/#62 复验通过，#59 的修复文本真机兑现且被模型审核复述，
#63/#63b 是复验过程中新拍的计划侧尾巴并当场修掉。四批文档口径（EVIDENCE §2.4/§4.1/§5）以本
README 为数据源。正向链（写成功 → 真完成）仍缺，缺口定性见上节。
