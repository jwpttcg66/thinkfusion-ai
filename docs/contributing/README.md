# 协作规范

改代码、提提交、跑测试的约定。这里的规则约束的是**过程**，不是产品行为。

| 文档 | 作用 |
| --- | --- |
| [GIT-WORKFLOW.md](GIT-WORKFLOW.md) | 分支、提交、合并与首次克隆初始化 |
| [TEST_PLAN.md](TEST_PLAN.md) | 仓库层测试策略与覆盖边界 |
| [delivery/audits/SECURITY_REPORT.md](../delivery/audits/SECURITY_REPORT.md) | 安全/隐私审查快照（历史时点，需以代码与回归测试核对） |
| [desktop-agent-macos/docs/TEST_PLAN.md](../../desktop-agent-macos/docs/TEST_PLAN.md) | 应用层测试入口 |
| [desktop-agent-macos/SECURITY.md](../../desktop-agent-macos/SECURITY.md) | 应用安全模型（沙箱、审批、权限） |

## 三条硬约定

1. **只做本地 commit，不 push**——推送由仓库所有者决定。
2. **提交前跑 typecheck 与测试**；不为提交而跳过失败用例。
3. **提交信息说清「原来错在哪」**，不只写「改了什么」。

测试结果按具体基线和场景解释；不能把离线单测描述成真机验收。
真机报告与证据的写法见 [delivery/verification/](../delivery/verification/README.md)。
