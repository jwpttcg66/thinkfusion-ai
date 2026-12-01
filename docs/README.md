# ThinkFusion 文档入口

文档按**读者要回答的问题**分组，不把愿景、架构、契约、实施状态和验收证据混在一起。

## 我要知道什么，去哪找

| 问题 | 权威位置 |
| --- | --- |
| 产品要做什么、为什么、优先级 | [product/](product/README.md) |
| 系统怎么设计、当前代码架构 | [architecture/](architecture/README.md) |
| 接口与行为的硬性契约 | [spec/](spec/README.md) |
| 某个技术决定为什么这么做 | [adr/](adr/README.md) |
| **现在做到哪、还缺什么** | [delivery/STATUS.md](delivery/STATUS.md)（唯一状态来源） |
| 接下来做什么 | [delivery/plans/](delivery/plans/README.md) |
| 某个场景真机验过没有、证据在哪 | [delivery/verification/](delivery/verification/README.md) |
| 怎么发布、怎么运维 | [operations/](operations/README.md) |
| 怎么改代码、怎么提交、怎么测 | [contributing/](contributing/README.md) |
| 已经结束的历史材料 | [archive/](archive/README.md) |

**实现状态只以 `delivery/STATUS.md` 为准。** 架构与规格描述目标和不变量，不代表能力已上线；
验收报告只证明报告里写明的场景。

## 目录

```text
docs/
├── README.md                 入口（本文件）
├── product/                  产品：目标、优先级、总体基准
├── architecture/             架构：当前代码架构 + 领域设计
├── spec/                     契约：行为、接口、协议规范
├── adr/                      决策记录（ADR）
├── delivery/                 交付：状态、计划、能力说明、审计、验收
│   ├── STATUS.md             唯一实现状态
│   ├── plans/                实施计划与任务书（active/ 为未闭合项）
│   ├── features/             已落地能力边界
│   ├── audits/               代码范围审计
│   └── verification/
│       ├── reports/          人写的验收报告
│       └── evidence/         机器产出的原始证据
├── operations/               发布、部署、兼容、支持
├── contributing/             协作规范：Git 工作流、测试策略
└── archive/                  明确标记为历史的材料（按原层级镜像）
```

应用内部的 IPC、协议、CLI Agent 与测试手册在
[desktop-agent-macos/docs/README.md](../desktop-agent-macos/docs/README.md)。

## 分不清时怎么判断

| 情况 | 归属 |
| --- | --- |
| 描述「应该怎样」，且会被代码或测试引用 | `spec/` |
| 描述「打算怎么做」，做完了就过期 | `delivery/plans/` |
| 描述「现在是什么样」 | `delivery/STATUS.md` |
| 描述「为什么这样选」，之后不再改 | `adr/` |
| 一次验收跑出来的结论 | `delivery/verification/reports/` |
| 验收跑出来的 JSON / 截图 / 日志 | `delivery/verification/evidence/` |
| 已经不再有效、但需要追溯 | `archive/`（保持原层级镜像） |

## 维护规则

1. 一个主题只保留一个规范性来源；其他页面只链接，不复制整段契约、状态表或类型定义。
2. 代码/测试事实变化时更新 `delivery/STATUS.md`；不在产品介绍、架构说明、验收报告里复制同一张状态表。
3. 计划不能冒充运行时事实；完成的任务书移入 `archive/`，并保留其历史时点的状态标记。
4. 真机报告必须写清任务、运行配置和可核对证据；未执行的场景不写成通过。
5. 新增文档先说明它约束的代码、行为或运维流程；说不出就不建，并入已有文档。
