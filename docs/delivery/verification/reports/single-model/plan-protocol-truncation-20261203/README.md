# 计划协议块截断误判修复

日期：2026-12-03

**结论：`IMPLEMENTED / TESTED / VERIFIED（2026-12-03 真机）`。**

## 问题

用户看到：

> 计划被拒绝：回答中没有找到 desktop-agent/v1 协议块

但同一张卡里明明已经显示 `"protocol": "desktop-agent/v1"`。截图对应任务
`3b1dfed2-0de9-4202-88f5-587c81de5453`（“写一个test.txt里面写出 java程序hello world”）。

## 根因

不是解析器没看见协议名，而是这份输出根本没有写完：

- Qoder CLI 自己的会话日志
  `~/.qoder/projects/-private-var-folders-.../2fdcc968-1c46-4090-b0d2-36a03c6ed805.jsonl`
  中，thinking 已经完整写出计划思路；
- 最终 assistant `text` 只有 **369 字符**，停在一句描述中间；
- 同一份结果的 `stop_reason` 仍是 **`end_turn`**，`subtype` 是 `success`。

旧解析器只接受闭合的 JSON 对象。半截 JSON 没有闭合花括号，`extractJsonBlocks()` 拿不到块，
于是返回 `none`，编排器报成“没有找到协议块”。这个诊断把“输出被截断”说成了“模型没写协议”，
用户自然会觉得屏幕上明明有 `"desktop-agent/v1"`。

同一份 22,957 字符的规划 prompt 重新直跑 4 次，3 次完整、1 次历史真机只剩 369 字符；
说明这是 Qoder 的间歇性输出截断，不是稳定的 prompt 错误。

## 修复

### 1. 协议层识别“已经写了但没闭合”

`parseAnswer()` 新增 `kind: 'truncated'`。当回答里出现 `"protocol": "desktop-agent/v1"`，
它所在的 JSON 对象却从未闭合时，返回：

> 计划输出被截断：desktop-agent/v1 计划块只写到 N 字符就结束，JSON 没有闭合。

只提到协议名、没有 JSON 对象的普通文字仍然是 `none`；完整计划仍按原逻辑解析。

### 2. 事件与界面不再说“计划被拒绝”

`plan.invalid` 事件新增可选 `cause`：

- `truncated`：时间线显示“计划输出不完整：…”，配色为提醒而不是错误；
- `protocol_missing` / `invalid` / `conflict`：保持原来的计划拒收口径。

任务进度卡的“最近活动”在截断时显示“计划输出不完整，准备重出”。

### 3. 继续自动修正，但原因要交给模型

截断仍走 `repairPlan()`，不会把半截计划拿去执行；修正提示里的失败原因现在是
“计划输出被截断…”，不是“没有找到协议块”。修正次数上限不变，不会无限重试。

### 4. CLI 停止原因进入事件

`runCliAnswer()` 从结构化结果的 `stop_reason` / `stopReason` 读取真实停止原因，
`CliAnswerAgent` 回填到 `SubAgentAnswer.finishReason`，`task.model.call.finished`
因此能核对 Qoder 这次确实回报了 `end_turn`，不需要用退出码猜。

## 回归

- `node scripts/check-protocol.mjs`：89/89，其中用真机 369 字符原文断言 `truncated`；
- 定向 `check-execution-timeline` / `check-single-model` / `check-cli-answer-source`：61/61；
- `npm run typecheck`：通过；
- `npm run verify`：1097/1097。

单模型编排回归会喂入真机残答，断言：

- 事件 `cause=truncated`，错误文案包含“计划输出被截断”；
- 不再出现“回答中没有找到 desktop-agent/v1 协议块”；
- 自动进入修正轮并最终拿到 `plan.ready`；
- 时间线不显示“计划被拒绝”。

## 真机

环境：`npm run dev:local`，CDP `9333`，默认数据目录
`~/Library/Application Support/thinkfusion-ai`；执行档单模型，固定 `cli:qoder` 1.1.104；
未设置 `THINKFUSION_USER_DATA`，未开第二套数据，未换源。

### 复现样本

任务 `b5ed50a8-d5fb-4c13-9b37-18aca7f62eff`，输入与失败现场相同：

`写一个test.txt里面写出 java程序hello world`

- 第一次规划输出在 **4,267 字符**处被截断，事件为
  `cause=truncated`，错误写“计划输出被截断…JSON 没有闭合”；
- 第 2 轮修正计划因“覆盖已有文件的步骤必须带 expectedHash”被正常拒收；
- 第 3 轮修正拿到完整计划，任务 `completed`；
- `test.txt` 真实落盘，内容为 `public class HelloWorld` 与 `System.out.println("Hello, World!");`；
- 4 次模型调用全部是 `cli:qoder`，规划调用 `finishReason=end_turn`、`outputChars=4279`。

证据：[live-truncated-repro.json](../../../evidence/single-model/plan-protocol-truncation-20261203/live-truncated-repro.json)。
该文件保留了一条验收脚本的失败断言：脚本最初要求“所有 plan.invalid 都必须是 truncated”，
但第 2 轮是真实的 schema 拒收，不是旧误判；因此这条失败是验收口径过严，不是产品回归。

### 干净样本

任务 `6a50e41d-ecd7-4e37-8aa5-905e0a3765eb`：一次规划即得到完整计划，
`plan.invalid=0`，任务 `completed`，`test.txt` 内容正确；
15/15 检查通过。证据：
[live.json](../../../evidence/single-model/plan-protocol-truncation-20261203/live.json)。

## 边界

- 本修复不阻止 Qoder 继续偶发截断；它阻止的是把截断误报成“没有协议块”，并保留自动修正。
- 半截计划仍然不会被执行；修正轮失败到上限时，任务会带着“计划输出被截断”的真实原因停住。
- 没有换源、没有放宽计划 schema、没有把未闭合 JSON 修补成可执行计划。
