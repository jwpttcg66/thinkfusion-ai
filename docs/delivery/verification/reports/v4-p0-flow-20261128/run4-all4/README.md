# run4：四场全开的一批（1 场跑完、2 场中断、1 场零档案）——它证明的恰恰是四个缺陷

- 被测构建：App 在 `0acd761` 之后重启（含 55d3c97 别名改名与 0acd761 首批回声键/报错文案两项整改；
  本次 run5 要修的四个缺陷都还在）。探针 02:03:44 启动，先于 `e6b28c4`（02:20:43，只改探针脚本）——
  所以 run4 各场 JSON 里**没有** `plan.invalid` / `writeStepRounds` 两个字段，相关读数按 EVIDENCE §7
  的事件复算补齐；复算口径与逐条指认见 EVIDENCE §7.1。
- App 起法：`npm run dev:local`（CDP 9333，**默认数据目录**，AGENTS.md §10.2）。
- 采集命令：
  `P0_COMPARE_DIR=../docs/delivery/verification/evidence/v4-p0-flow-20261128/run4-all4 node scripts/p0-path-compare-live.mjs simple normal complex risky`
- 批次状态：**不完整，且探针在第四场炸掉**。`compare.json`（exit 钩子写的）只含三场。

| 场 | taskId | 停在哪 | 墙钟 | 事件 | 计划接受轮 | plan.invalid / 写盘轮（复算） |
| --- | --- | --- | --- | --- | --- | --- |
| simple | e1c4ded9 | stalled（`report_pending`，GDC WAIT_USER） | 23 min | 275 | 4 | 2 / 0 |
| normal | 834ad756 | `task.failed error="terminated"`（模型通道故障） | 4 min | 70 | 1 | 0 / 0 |
| complex | 3da14eae | 探针 48.6 min 停表（超 E2E 上限判 timeout） | 49 min | 155 | 2 | 1 / 0 |
| risky | —（无档案） | submitConversation 三次 90 s 超时，没拿到 taskId，探针 assert 炸掉 | — | — | — | — |

## 这一批最大的产出：三个缺陷的现场证据（它们直接催生了 0060e55 的四项修复）

1. **写盘轮为什么绝迹（缺陷 #58）**：两份被拒草稿里模型**都写了**写盘步骤——simple 第 `ad7ca600`
   轮 9 步含 `fs.writeFile` ×2（但另有别名表接不住的 `exec.run` ×3、`diagnostics.run`，那次拒绝本身
   是正当的，代价是整份作废重出）；complex 的草稿更干净，`fs.writeFile` ×2 + `proc.exec` ×4，
   别名本可全接住，整份计划死在步骤上的 `title` / `expected` 两个协议外键（complex 的 log 原文：
   「步骤里多出的字段（title、expected）不在计划协议里…」）。0acd761 那批只删了
   purpose/reason/writes/notes/expectation 五个键，这一批量出了漏网的七个。
2. **报错误指方向（缺陷 #57）**：simple 第 604e0f8e 轮 10 步坏名全在别名表里，机械修正明明能改，
   模型收到的却是修正前的报错（只列允许的工具名清单）——根因是 zod 判别器短路，`first.error`
   永远看不到真正的拦点（未知键 checkType）。
3. **只读长计划被步数单独抬进评审（缺陷 #56）**：四场全部 `debatesSkipped` 且理由都是
   「auto：L0（只读/观察类计划）」——纯只读场景读数正常；但 out-test 直调量出：9 步只读计划按
   旧长度条款判 L2 进评审+辩论，理由文案自己写着「写入 0 / 共 9 步」，与任务书 §3.2 相悖。
   （既有测试夹具只有 8 步，恰好在阈值之下，所以这一直没被测出。）
4. **探针自己的通道故障处理缺口**：risky 场 submitConversation 三连超时直接 assert 掉整批——
   run3a 整改接住了 `getTask` 读侧，没接住提交侧。0060e55 一并补上（记 channel-fault 续跑）。

逐场细节与事件指认见 EVIDENCE §4（链 6–9）。

## 这一批不能证明什么

- **L1 / L2 / L3 的真机样本仍是零**：四场 `writeStepRounds` 复算全 0，`complex` 也没跑进带写入的
  轮次。P0-A04（真实分歧触发辩论）、P0-A07（高风险独立审核）继续没有真机证据——这正是 run5
  （0060e55 之后跑 normal/complex/risky）要回答的问题。
- `normal` 的 `terminated` 是模型通道故障，不是 App 或探针死亡（当时 App 进程活着，ThinkFusion
  二进制在跑）；不能把它当成整改后路径的失败读数。
- `complex` 的 timeout 是探针 48.6 min 停表，任务本身还在推进（事件流到 155 条），不是 App 卡死。
