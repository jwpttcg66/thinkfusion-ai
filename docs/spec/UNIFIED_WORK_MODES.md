# 统一工作模式与计划产物契约

状态：`DESIGN`。本文件定义目标契约，不声明实现完成；实现状态见
[STATUS](../delivery/STATUS.md)，任务拆分见
[统一工作入口任务书](../delivery/plans/active/V4-UNIFIED-WORK-ENTRY-TASK-BOOK.md)。

> **2026-12-02 实现注记：** `plan` 档第一版已接线，但走的是旧字段
> `taskKindOverride: 'plan'` 的兼容映射；`requestMode` 与 `WorkTurnDecision`
> 仍未实现。计划产物、事件、版本与停止点已按本契约落地，计划转实施尚未实现。

## 1. 范围

本契约约束一条用户请求从提交到收口的四件事：

1. 本轮偏好 `requestMode` 如何覆盖既有分流；
2. 最终决定如何记录、如何与旧字段兼容；
3. `answer / plan / implementation` 三种交付目标各自的停止条件；
4. 会话计划产物的身份、版本、事件与实施移交边界。

不覆盖 Runtime API、独立 Host、MCP Server 或知识索引内部实现。

## 2. 术语

| 术语 | 含义 |
| --- | --- |
| `workspaceMode` | 旧的空间归属：`knowledge` / `engineering`。保留兼容，不再单独决定新请求走哪条链。 |
| `requestMode` | 用户本轮偏好：`auto` / `analysis` / `plan` / `implementation`。 |
| `deliverable` | 本轮承诺交付：`answer` / `plan` / `implementation`。 |
| `effectiveMode` | 实际执行阶段：`answer` / `analysis` / `plan` / `implementation`。 |
| `authorization` | 当前权限预设与会话/任务授权引用；不是模型输出。 |
| `planArtifact` | 会话级计划产物，不是可执行任务计划。 |
| 最终决定 | 路由完成后、真正执行前落盘的唯一决定；预览与执行必须同源。 |

## 3. 输入与优先级

提交与追问都接受可选 `requestMode`：

```ts
type RequestMode = 'auto' | 'analysis' | 'plan' | 'implementation';
```

当前实现先额外接受 `taskKindOverride: 'plan'`；目标 `requestMode` 接线后，
两者按下面的优先级收敛，不得长期并存两套判定。

优先级从高到低：

1. 本轮显式 `requestMode`；
2. 旧字段 `taskKindOverride` 的兼容映射；
3. 现有规则 `routeTask()`；
4. 现有云端/本地工程路由模型（仅 `auto` 且规则未确定时）。

兼容映射：

| 旧输入 | 新语义 |
| --- | --- |
| `taskKindOverride: 'analysis'` | `requestMode: 'analysis'` |
| `taskKindOverride: 'execution'` | `requestMode: 'implementation'` |
| 两者都未给 | `requestMode: 'auto'` |

同一请求同时携带 `requestMode` 与 `taskKindOverride` 时，以 `requestMode`
为准，并在决定理由里记录「忽略旧覆盖字段」。不得把两个输入合并成一个模糊档。

## 4. 最终决定

每个用户轮次最多产生一个最终决定。目标结构：

```ts
interface WorkTurnDecision {
  turnId: string;
  messageId?: string;
  requestMode: RequestMode;
  effectiveMode: 'answer' | 'analysis' | 'plan' | 'implementation';
  deliverable: 'answer' | 'plan' | 'implementation';
  source: 'user_selected' | 'rule' | 'model';
  reason: string;
  readOnly: boolean;
  routing: TaskRouting;
  analysis?: WorkItemAnalysis;
  plan?: {
    planId: string;
    version: number;
    status: 'draft' | 'ready' | 'superseded' | 'failed' | 'cancelled';
  };
  authorization?: {
    preset?: string;
    source: 'conversation' | 'task' | 'user_turn';
  };
  decidedAt: number;
}
```

约束：

- `source = user_selected` 时，模型不得改写 `effectiveMode` 或 `deliverable`；
- `auto` 下规则已确认普通问答时，不得再调路由模型；
- 模型超时、报错或返回非法值，退回规则决定，不把失败当实施；
- 最终决定必须在调用 `submitWorkspace()` 之前落盘；预览、活动流与恢复读同一份；
- 旧会话没有 `turns` 时按 `intent + workspaceMode + routing` 现算，不做一次性迁移。

## 5. 三种交付目标

### 5.1 `answer`

- 普通问答直接回答，不读项目、不建 Goal/Task/Execution；
- 分析类可读已授权资料并给出来源，但仍不写项目；
- 收口即结束，不自动追加实施轮。

### 5.2 `plan`

- 必要时复用现有只读分析、来源回填与证据能力；
- 产出 `ConversationPlanArtifact`，完成后停止；
- 不创建任务、不进入审批、不执行工具步骤；
- 用户之后明确要求实施时，以计划版本引用进入既有 Runtime。

计划阶段允许：

- 应用内持久化计划、事件与来源引用；
- 读取已授权项目和已勾选资料；
- 运行无副作用的检查。

计划阶段禁止：

- 写项目文件、安装依赖、运行有副作用的命令；
- 以「计划需要验证」为理由先执行写步骤；
- 在已有完全写权限时自动越过计划停止点。

### 5.3 `implementation`

- 进入既有 `submitWorkspace()` / Runtime / 审批 / 执行 / 验证链；
- 权限只来自当前授权，不由 `requestMode` 或计划内容扩大；
- 实施轮重新核对关键事实；失效部分局部重读，不强制重走全部规划；
- 交付必须带真实文件、测试、评审和全轮次交付路径并集。

## 6. 计划产物

### 6.1 身份与版本

```ts
interface ConversationPlanArtifact {
  planId: string;
  version: number;
  conversationId: string;
  turnId: string;
  status: 'draft' | 'ready' | 'superseded' | 'failed' | 'cancelled';
  goal: string;
  scope: string;
  steps: Array<{
    id: string;
    title: string;
    dependsOn?: string[];
    changeTargets: string[];
    verification: string[];
  }>;
  risks: string[];
  acceptance: string[];
  rollback: string[];
  evidenceRefs: string[];
  createdAt: number;
  completedAt?: number;
  supersededBy?: string;
}
```

约束：

- `planId` 由主进程生成，不接受模型指定；
- 同一会话同一目标重出计划时 `version + 1`，旧版本标 `superseded`，不覆写历史；
- 计划正文与解析结果都保留；解析失败保留原始输出和错误；
- 计划产物不得写入 `StoredPlan`（任务计划表），也不得伪造 `taskId/roundId`。

### 6.2 事件

至少需要以下真实事件，并同时接入持久化、流式归约、历史恢复与详情检查：

| 事件 | 时机 |
| --- | --- |
| `plan.artifact.started` | 开始生成会话计划 |
| `plan.artifact.ready` | 计划产物解析并落盘完成 |
| `plan.artifact.failed` | 生成或解析失败 |
| `plan.artifact.cancelled` | 用户取消 |
| `plan.artifact.superseded` | 新版本替换旧版本 |
| `plan.handoff.created` | 计划转实施，带会话/计划/任务关联 |

事件必须带 `conversationId`、`turnId`、`planId`、`version`、`sequence` 与
原始模型调用 `callId`。没有真实调用时不得伪造 `callId`。

## 7. 实施移交

移交输入至少包含：

- `conversationId`；
- `planId + version`；
- 计划正文与结构化步骤；
- 分析引用、附件引用、来源配置；
- 当前权限预设；
- 幂等键：`conversationId + planId + version`。

约束：

- 同一计划版本重复点击只产生一次关联任务；重试返回同一任务；
- 已移交版本不被后续计划覆写；用户改计划产生新版本；
- 进入 Runtime 后仍走原 Planner、审批、TaskGrant、执行与验证门禁；
- 跨重启恢复不自动把 `plan` 升级为 `implementation`。

## 8. 权限与只读

- `analysis`、`plan`、普通 `answer` 的 `readOnly = true`；
- 只读禁止项目写入与有副作用的任意 shell；会话/事件持久化不算项目写；
- 需要写入时停在明确的待确认状态，并说明需要的权限；
- 不得默默换源、跨类兜底或把计划内容当授权；
- 检索失败只说明缺失，不降级为实施。

## 9. 失败、取消与恢复

- 计划生成失败：保留原始输出与错误，状态 `failed`，不自动重试成实施；
- 用户取消：状态 `cancelled`，在途模型/工具调用必须有真实取消记录；
- 应用重启：未完成计划标 `failed` 或按检查点恢复，不能显示为已完成；
- 恢复时必须核对计划版本与当前权限；权限不一致停住并说明；
- 旧会话、旧 `deliverable`、旧 `taskKindOverride` 均可读，不要求迁移。

## 10. 不变量

1. 一次用户轮次只有一个最终决定；
2. `deliverable = answer | plan` 时不创建 Goal/Task/Execution；
3. 计划不是授权，不是 TaskGrant，不携带执行许可；
4. 计划产物不伪造任务身份，不复用 `StoredPlan`；
5. 每次实施移交都绑定具体计划版本，幂等；
6. 所有新增事件进入持久化、恢复与详情检查，不只改界面；
7. 权限只由当前授权决定，模式、来源与计划都不能扩大权限。

## 11. 非目标

- 不新增 `workspaceMode` 枚举值；
- 不新增第二套分析/规划引擎；
- 不用全局模式覆盖旧会话；
- 不把知识召回等同于知识检索完成；
- 不在本契约内实施 Runtime Host 或 MCP。
