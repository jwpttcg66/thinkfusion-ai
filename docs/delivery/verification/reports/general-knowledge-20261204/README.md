# General / Knowledge 真机验收

日期：2026-12-04。性质：第二阶段真机报告。
依据：[实施计划书](../../../plans/active/PLAN-HANDOFF.md)、
[STATUS](../../../STATUS.md)。

## 环境

| 项 | 值 |
| --- | --- |
| 任务树 | `/Users/yalla/data/localLab/thinkfusion-ai-general-knowledge` |
| 数据目录 | `~/Library/Application Support/thinkfusion-ai`（默认） |
| 实际源 | `opencode-go:deepseek-v4.1-flash`（用户本轮更换后的 ThinkFusion 源） |
| 执行档 | `cloud / single-model` |
| 检查 | `typecheck` 通过；`verify` 1219/1219 后新增用例通过 |

> 用户明确更换了源；本报告使用更换后的实际源，没有回退到 Qoder 或其他来源。

## General：问答 + 改变意图的追问

证据：[result-general.json](../../evidence/general-knowledge-20261204/result-general.json)

- 首问「用一句话解释什么是二分查找」，追问「换个问题：给我一个 Python 的二分查找函数示例，只要代码」。
- 当轮结论只取**最后一轮用户提问之后**的回答：结论文本是 Python 代码，不再把上一轮解释拼进结论。
- 结论事实为「回答者 1 位」，来源只有一条，`participantId = opencode-go:deepseek-v4.1-flash`，与实际回答源一致。
- 没有创建工程任务。
- 主会话显示旧问题与新问题的完整对话；结果卡显示本轮结论与来源，符合「历史可读、结论取当轮」。

## Knowledge：本地网页材料分析 + 独立计划

证据：[result-knowledge-local.json](../../evidence/general-knowledge-20261204/result-knowledge-local.json)

材料是本地 HTML `/tmp/knowledge-local-page.html`，内容为蓝鳍项目（超时 42 秒、负责人林舟、
协议 Bluefin-7、部署区域 ap-east-1）。由于原生文件对话框无法由 CDP 自动选择，测试用
「已授权附件」夹具把该本地文件记到会话上；正文读取、模型回答、计划生成与引用都是真实执行。

- 分析回答逐条引用原文：42 秒、林舟、Bluefin-7、ap-east-1。
- 计划 `planId=ca62433c-…`、`version=1`、`status=ready`；`evidenceRefs` 包含
  `file:/tmp/knowledge-local-page.html` 和实际回答源。
- 计划步骤逐项核对材料事实，未进入实施。
- 刷新后计划仍可查看。
- 全程 `conversation.taskId` 为空，任务数前后一致，没有创建工程任务。

## 代码修正

真机暴露并修复了三个问题：

1. **追问改变意图后，结论混入上一轮回答**
   `projectConversationCollaborationResult` 的 fallback 取全部 channel 回答；现在按最后一条
   用户消息的时间过滤，只保留本轮回答；来源也只列本轮。
2. **知识空间网页正文只进汇总，不进第一手**
   云端/CLI 的第一手回答看不到页面，用户收到「我没有网页工具」。现在 `firstHandQuestion`
   带 `【网页正文】` 材料，第一手和汇总都能引用。
3. **知识计划丢掉页面/附件材料**
   `answerPlan` 现在带页面正文和已记录附件正文；`planEvidenceRefs` 增加附件 `file:`；
   「只做计划」追问不再把 extract 意图改成 research，页面正文不会在计划轮丢失。

## 自动化

- `check-collaboration-result` 新增「追问改变意图：结论只取最后一轮」。
- `check-runner` 新增「知识空间网页提取第一手带正文」「知识独立计划带页面材料与 file/page 来源」。
- `check-runner` / `check-collaboration-result` 全通过；全量 `verify` 见执行记录。

## 边界

- 本地网页通过已授权附件夹具进入会话；原生文件选择器没有自动化，这不是产品能力缺口。
- 本轮只验证 General/Knowledge；工程场景仍按既有验收。
- FV-07 第二来源未做；两小时终验暂缓。
