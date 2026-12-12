# SM-03 长任务持续推进验收

日期：2026-12-02

## 版本与环境

- 代码：`task/single-model-sm03`，基于 `main@697fd2a`
- 启动：`npm run dev:local`，CDP `127.0.0.1:9333`，默认数据目录
- 源：`cli:qoder`，执行档 `cloud` + 单模型，`leadAgentId=cli:qoder`
- 工作区：`/Users/yalla/Downloads`
- 证据：[live.json](../../../evidence/single-model/sm-03-20261202/live.json)

本次没有换源、没有另开数据目录、没有用网页或其它模型顶替。Qoder 不可用或超时时
保留失败证据，不用别的源「先跑通」。

## 本次修复

### 1. 跨轮证据不再被早先失败永久压住

原来同一目标标准下只要历史轮次出现过 `FAILED`，后续修复轮通过也一直是 `UNMET`。
现在证据按执行报告轮次分批：同一轮内 `FAILED` 优先；跨轮取最新一批有结论的证据，
后来的 `PASSED` 可以修复早先的 `FAILED`，后来的 `FAILED` 也会推翻早先的 `PASSED`；
最新轮只有 `UNKNOWN/PENDING` 时继续回看更早的结论。

### 2. 验证按计划声明的检查项判定

原来代码改动被硬编码成「编译/运行/测试/诊断」四项全过才算完成。计划 completion
只要求 `javac` / `java` 退出码和输出对拍、没有要求 `code.diagnostics` 时，Java
任务会因为诊断 `skipped` 被反复打进修复轮。现在：

- 计划要求了哪类检查，就必须看到哪类通过；
- 计划没要求、实际也没执行的类别不参与判定；
- 实际执行过且失败的检查始终参与；
- 计划明确要求诊断却跳过，仍然拦住。

### 3. 验证完成后不再反复重规划

目标标准原来只认 `TEST_RESULT`。一份「编译 + 运行 + 对拍」的计划即使报告已经
`fullyVerified=true`，只要没有单独的 `test.run`，Criterion 就一直是 `UNVERIFIED`，
Cycle Decision 连续判无进展并重新规划。现在「计划完成且计划内检查全部通过」会记成
`INTEGRATION_RESULT`；失败/部分完成记 `FAILED`；零改动基线轮仍降级为 `UNKNOWN`，
不拿基线冒充完成。

### 4. 确定性计划修正，减少重复问模型

真机 5 轮样本里只有 2 次真正执行，其余是计划格式小错后再次询问模型。现在：

- 修复计划里的 `blocking` / `severity` 只是标注，并入 `note` 后继续解析；
- `expectedHash` 把 `step-2` 写成 `step:2`、或同路径已有读取却漏写时，按同路径
  更早的 `fs.readFile` / `fs.stat` 机械补齐；
- 找不到同路径读取、前向引用、候选不唯一时仍整份拒绝，不猜哈希、不绕过读取。

### 5. 每个源一个适配器，互不干扰

架构文档新增 [§1.1](../../../../../architecture/ARCHITECTURE.md) 与
[ADR 0015](../../../../../adr/0015-per-source-adapter-isolation.md)：网页、本地/云端模型、
CLI 各按 `requestId` 持有自己的页面/HTTP 请求/子进程/取消表/输出缓冲；一个源的
超时、限流、取消、登录失效只作用于自己；失败不跨类兜底，重启按成员 id 重建同一个源。

## 真机结果

### 最终任务：`b81673bd-110a-43e5-9010-5c4b7e29a34e`

输入：`在 sm03-live3 文件夹里写 Main.java 打印本机时间，写 build.sh 和 run.sh，用 javac 和 java 实际编译运行。不要跑诊断工具。`

| 项 | 结果 |
| --- | --- |
| 状态 | `completed` / `COMPLETED` |
| 轮次 | 1 轮（`user_prompt`） |
| 计划作废 | 0 次 |
| 计划 | 1 份，已批准 |
| 报告 | `completed`，`verified=true`，`fullyVerified=true`，`reasons=[]` |
| 检查 | 编译 `passed`、运行 `passed`、测试 `skipped`、诊断 `skipped` |
| 目标 | `ACHIEVED`，结论「执行完成，验证通过，目标标准已满足」 |
| 交付 | `sm03-live3/Main.java`、`sm03-live3/build.sh`、`sm03-live3/run.sh`、`sm03-live3/out/Main.class` |
| 总耗时 | 55.4 秒 |

计划没有要求诊断，诊断 `skipped` 没有再把任务判成未验证；报告 `fullyVerified` 后
直接进入 `COMPLETE`，没有新的规划轮。

### 修复前对照：`97e80497-0692-45f5-abc1-0f0674c5da32`

同一类 Java 任务在修复前跑了 5 轮、937 秒：第 1 轮真实运行失败，第 2 轮修复计划
因 `blocking` / `severity` 被判非法，第 3 轮 Qoder 600 秒无响应，重启恢复后第 4 轮
又因 `expectedHash: step:2` 指向 `step-2` 被判非法，第 5 轮才执行完成。

这条样本用于量化重复来源，不作为本次修复后的通过证据。修复后的最终任务已把
同类计划错误就地修正，轮次降到 1。

## 自动化

- `npm run typecheck`：通过；
- `npm run verify`：1083/1083 通过；
- 新增/更新回归：跨轮证据、计划内/外诊断、fullyVerified 正反例、零改动基线、
  `blocking` / `severity` 标注、`expectedHash` 前缀修正与漏写自动引用、
  取消一个 CLI 适配器不影响另一个。

## 未完成/未验证

- SM-04 上下文与源适配、SM-05 持久化恢复、SM-06 长任务联合验收、SM-07 逐项恢复协作尚未开工。
- 本次真机观察到一次 Qoder 规划调用 600 秒无响应；已按「不换源」保留超时证据并中断，
  未把这次调用标成通过。超时上限与源侧卡顿原因未在本次修改。
- 没有执行两小时终验，不宣称所有 P0 场景都通过。
