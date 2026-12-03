# ADR-0019：单次工具循环硬替换模型执行协议

日期：2026-12-03。状态：设计决定已采纳；实现未完成。
用户先确认本轮硬替换，随后明确要求先完成架构书和实施计划；设计文档先独立交付；用户随后要求合入未接主入口的源码草稿，供新分支接续。
草稿不代表新执行链已 IMPLEMENTED/VERIFIED，详见 [接续说明](../architecture/TOOL-LOOP-DRAFT-HANDOFF.md)。

## 背景

当前工程主链要求模型输出整份 desktop-agent/v1，遇到格式错误再修协议，Runtime 再串行执行计划。
已观察到非法字段、命令混入说明、测试证据不足引发多轮修复，模型负担与系统权威混在一起。
流程观察能暴露这些问题，但不能替代执行控制面的修复。

## 决定

采用应用持有的原生单次工具循环，复用既有 Tool Runtime、TaskGrant、Journal、ContextManager、
Evidence 与 Checkpoint。模型只出业务参数或人话；应用生成身份、授权、版本绑定和终态。
人审计划不再是机器执行契约。旧生成、解析、修复和批量执行链必须删除，无生产回退。
历史数据只读可查，不能通过旧计划恢复执行；缺能力来源明确拒绝而不换源。

## 替代方案

维持模板/自动修复成本低，但不能消除协议负担，否决。
应用编译整份 AgentPlan 可降低格式负担，但保留批量控制面，不作为终态或 fallback。
纯工具调用但删除授权/原始事件/恢复，会损失现有保障，否决。

## 后果

需要迁移源适配、Runtime IPC、协调、计划、证据与恢复入口，并替换旧行为测试。
某些来源在能力接线前只能分析，不能通过协议输出伪装可执行。
CLI 原生代理必须验证权限与工具收口；不能把“支持 MCP 参数”当作完成接入。
模型回合结束不直接完成任务，实际验收依据与交付并集保留。

## 实施与失效条件

详见 [架构书](../architecture/TOOL-LOOP-FINAL-ARCHITECTURE.md)、
[强制标准](../spec/MODEL-TOOL-INTERACTION-STANDARD.md)、
[任务书](../delivery/plans/active/TOOL-LOOP-HARD-REPLACEMENT.md) 与
[验收清单](../delivery/verification/checklists/tool-loop-hard-replacement.md)。

若某源无法提供安全工具接口，不能放宽本决定，应明确能力限制或另行验证新的适配方式。
若需要公开 MCPServer 或跨任务调度，单独设计适配层，不能重建执行权威或恢复旧协议。
