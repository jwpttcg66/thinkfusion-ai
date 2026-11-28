# run5：写盘三场（normal / complex / risky）——四个执行侧/决策侧缺陷的现场

- 被测构建：`v4/p0-flow-simplify@0060e55`。App 在 03:45:50 提交 0060e55 之后、03:50 前后以
  `npm run dev:local` 重启（CDP 9333，默认数据目录），到 05:17 risky 结束之间 src 无改动
  （工作树与 0060e55 一致；03:50:25 起的三个提交全是 docs）。
- 目的：补 run4 没跑成或没跑透的三场——normal 在 run4 只 266s、1 轮就 terminated，
  complex 2916s 超时，risky 零档案。这一批把三场各跑到底。
- 采集：逐场单独后台跑（上一段三条一场连跑被 Bash 默认 10 分钟超时腰斩过一次；改为每场
  单独启动、timeout 上限 2 小时），每场进程退出时各自写 `compare.json`（后一场覆盖前一场，
  以各场 `*.json` + `*.events.json` 为准）。探针环境：
  `P0_COMPARE_WS=/tmp/tf-v4-p0-compare-run5 P0_READ_TIMEOUT_MS=120000 P0_STALL_POLLS=140`。
- 批次状态：**三场档案完整**（`normal.json` / `complex.json` / `risky.json` + 各自 events）。
  risky 以 timeout 收场：任务第 2 轮规划期探针连续 7 次 CDP 读数超时（`getTask` ×3、
  `getTaskEvents` ×4），按预案只记 `channelFaults` 不炸批，事件档案 92 条无损。

## 三场读数

| 项 | normal（L1 单文件修复） | complex（L2 多文件功能） | risky（L3 删除迁移） |
| --- | --- | --- | --- |
| 结局 | stalled（`report_pending`） | **completed（假完成，见 #61）** | timeout（通道故障） |
| 墙钟 | 974.0 s | 263.7 s | 3031.8 s |
| 事件 | 151 | 85 | 92 |
| 计划轮次 | 2（无效 0；第 2 轮含写盘） | 1（无效 0；**写盘 0**） | 1（无效 0；写盘 0） |
| 五段评审 | 0 | 0 | 0 |
| 辩论 | 2 全跳过（第 2 轮 L1 写入文案属实） | 1 跳过（**#62：写盘 0 却留痕「小范围写入」**） | 1 跳过（L0 文案属实） |
| 执行后审核 | 2（**模型 1 / 跳过 1**） | 1（模型 0 / 跳过 1） | 1（模型 0 / 跳过 1） |
| 步骤执行 | 3 起 2 成 **1 败（EEXIST）** | 6 起 6 成（全是读 + 基线测试） | 7 起 7 成（全读） |
| 决策 | 4：REANALYZE → **WAIT_USER×3（执行通道或模型源不满足）** | 1：COMPLETE | 1：REANALYZE 开新轮 |
| 人工介入 | 7（放行计划 2 + 步骤审批 1 + 重判定 2 + 继续修复 2） | 2（放行计划 1 + 步骤审批 1） | 1（放行计划 1） |
| 交付事实 | 改 0 行；npm test 退出码 1（bug 未修） | 改 0 行；npm test 退出码 0（3 用例全过——**那是基线**） | 改 0 行；npm test 退出码 0（基线） |

normal 第 2 轮计划：`fs.writeFile,fs.writeFile,shell.run,shell.run,shell.run`（写盘轮真的来了）；
失败步骤 args 只有 `{path, content}`，错误原文 `EEXIST: file already exists, open '…/src/wordcount.js'`。

## 四个新缺陷（当场定位 → 红测试先行 → `3e1a4c2` 修复）

1. **#61 假完成（本批最重）。** complex 提示词要求实现 `toKebabCase`（`src/str.js` 实现 +
   `test/str.test.js` 补测 + README 登记）。模型第 1 轮按协议做只读摸底
   （`fs.tree + fs.readFile×4 + test.run 基线`，计划标题「第 1 轮：只读摸底」，正文明说
   「下一轮凭 sha256 写入」）——**计划本身诚实且合规**。错在系统两步：
   `goalContractFromPlan` 在没有任务绑定目标时把**第 1 轮的轮级完成条件**当契约唯一标准
   （`criterion:…:plan`）；`evidenceFromReport` 又把**基线 test.run 通过**算成
   `TEST_RESULT PASSED` → 标准 MET → `COMPLETE:执行、验证和目标标准均已满足`，
   写盘的第 2 轮根本没开。
   修法：零改动轮的结果型 PASS 降级 UNKNOWN（失败仍 FAILED）→ UNVERIFIED → PARTIAL →
   走决策层既有「开下一轮补证据」分支（`cycle-decision.ts:508`，其注释本就写明
   「本轮先读盘拿 sha256、下一轮才改是写任务的常态首轮形态」）。
   **risky 是反面对照组**：同样只读摸底但没有 test.run，证据全缺 →
   `REANALYZE:目标还差证据：1 项未验证…开下一轮补齐`——正确拒绝完成。机理得到正反两向印证。
2. **#60 修复轮被误分类堵死。** normal 第 2 轮写盘吃 EEXIST 后，`errorCode()` 兜底
   TOOL_ERROR ∈ `ENVIRONMENT_ERROR_CODES` → 诊断 environment → GDC 硬 WAIT_USER
   「执行通道或模型源不满足，需要调整配置后重试」；两次「继续修复」都被收下
   （`repairs:[true,true]`），但每一拍决策照样 WAIT_USER——第 3 轮永远开不出来，
   且理由把可修的参数问题说成配置问题。决策序列 `REANALYZE → WAIT_USER×3` 与
   logs 里「按当前环境继续修复…」紧跟「GDC 停在待确认：执行通道或模型源不满足」
   就是完整签名。修法：TOOL_ERROR 摘出环境集合 → 落 implementation → REPAIR 开新轮。
3. **#59 schema 承诺没兑现。** 协议工具表白纸黑字教模型「改已有文件必须 overwrite=true
   并附 sha256」、schema 也声明这两个键；执行器却是无条件 O_EXCL 新建，参数被静默忽略
   ——**守协议带上 overwrite+expectedHash 的模型同样吃裸 EEXIST**。normal 第 2 轮的
   args 里连 overwrite 都没带，是双重的错：模型没守协议（错误文本也没给它下一步），
   执行器对守协议的也拦。修法：`overwrite:true` 委派 `overwriteFile` 哈希核对流；
   拒绝文本写明「先 fs.readFile 取 sha256，带 overwrite+expectedHash 重发」。
4. **#62 留痕谎称写入。** complex 的只读计划（写盘 0）因主族 `test`、6 步 >5 落进
   `assessCollaborationRisk` 的 L1 兜底档（`:282-283`），而 `shouldReviewPlan` L1 分支的
   skippedReason 是写死模板「L1 小范围写入且验收条件已写明」——写盘 0 被留痕成
   「有写入」，跳过依据不可核对（ADR 0012 第 3 条）。修法：插值真实 `risk.reasons`，
   与 L0 分支同一写法。

## 这一批能证明什么

- **#60 的真机签名（两遍）**：见缺陷 2；「继续修复」放行 ≠ 新轮开出来的直接反例。
- **#61 的真机签名（正向 + 反向）**：complex `goal.fit` 的 `gceFit MET`、唯一 criterion
  的 evidenceRefs 是 `…:plan:tests`（基线测试）；risky 同形状计划停在 REANALYZE。
  两场差异变量只有基线 test.run 有无。
- **模型审核真机首次真调用**：normal 第 2 轮 `review.ready` `backend=model`，verdict
  「需修复」并点名 EEXIST——此前所有批次 modelReview 全是跳过。
- **P0-A05/A06 继续达标**：L0 轮跳过全带 factors；risky/complex 的跳过理由里
  `risk=L0/L1｜验证通过｜规则审核 0 项｜改动 0 个文件` 逐项可查。
- **b029333 闸门继续有效**：normal recheck 两次拒绝按「验证完成」收尾，正文
  「1 个写操作失败：本轮不能算已验证」。

## 这一批不能证明什么

- **P0-A04/A07 仍无真机正向样本**：risky 的删除/迁移计划死在第 2 轮规划期（CDP 读数
  连续超时），L3 的 `fs.remove` 计划从未面世；辩论完成数三场全 0。§10.3 的
  「必要辩论仍然有效」继续挂起，与 ADR 0012 补记第 2 条同状态。
- complex 的 completed 与 risky 的 timeout 都不代表任务成功：前者是假完成（本批主线
  缺陷），后者是通道故障。
- 调用次数/墙钟横向对比仍不成立：三场停在不同深度（normal 4 拍、complex 1 拍、
  risky 1 拍后通道死），与 run4 同一批四类对照的结论一致——必须同深度才可比。

## 采集环境备注

- dev 实例继续刷已知噪音 `Error sending from webContents: Render frame was disposed`
  （run3a README 记录的遗留问题，run5 日志内上万条）；探针读数走 `invoke`，事件计数不受影响。
- run4 的原始档案（compare/events ×4 场）当时随 README 提交漏了，本批一并补入版本库。

## 与 run4 / run6 的关系

run4 拍到**计划侧**缺陷（#56-#58，`0060e55` 修）；run5 把**执行侧/决策侧/证据侧**的
四缺陷（#59-#62）全部拍到现场，`3e1a4c2` 修复；`run6-fixproof/` 在修复后的构建
（`3e1a4c2`）上复跑 normal 与 complex 做真机复验——normal 验证 #59+#60 的修复链
（可执行报错 → 修复轮开出来 → 带参重写 → 真改动 → 真完成），complex 验证 #61+#62
（第 1 轮 PARTIAL → 第 2 轮真写盘 → 真完成；L1 留痕引用真实定级依据）。
