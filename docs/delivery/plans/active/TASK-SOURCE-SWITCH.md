# 任务中途手动换源任务书

设计见 [任务中途手动换源设计](../../../architecture/TASK-SOURCE-SWITCH-DESIGN.md)。

## 目标

已创建任务可以由用户明确更换后续轮次的主源，同时保留工作区、权限档、预算、
轮次、报告与交付文件；不自动换源、不静默减员、不把旧来源的原生会话交给新来源。

## 范围

- 任务头：显示当前主源，提供「换源」入口；不满足状态时禁用并说明原因。
- 主进程：解析来源、核对原生工具能力、落库、清空旧原生会话、写审计记录与事件。
- 活动流：显示换源旁注与移除成员原因。
- 测试：允许落点、成员处置、会话清理、拒绝路径、IPC/界面接线。

不做：自动推荐、换源后自动重跑、修改工作区/权限/预算/目标。

## 实施步骤

1. [纯规则与契约] → 验收：`test:task-source-switch` 覆盖允许状态、成员处置、schema。
2. [编排器] → 验收：换源更新 `executionPolicy` / `debateAgentIds`，清空原生字段，
   追加 `sourceSwitches`，发 `task.source.switched` 与 `task.updated`。
3. [主进程 IPC] → 验收：`validateTurnSource` + `applyTurnSource` +
   `pickPlanningAdapter` + `runToolSession` 核对；失败不写任务。
4. [界面] → 验收：任务头显示主源与换源；任务内不再显示无效的「本轮来源」胶囊。
5. [可观测性] → 验收：活动流旁注、observability 描述、事件详情可核对。
6. [真机] → 验收：在一个可继续的任务上从 A 换到 B，下一轮真的由 B 回答/执行；
   换源事件与当前主源可在界面核对；旧原生会话未续用。

## 验收标准

- 正在执行、待确认计划、旧执行引擎任务都拒绝换源并给出原因。
- 换源后 `executionPolicy.selectedSourceId` 与 `debateAgentIds[0]` 一致；
- 单模型任务只剩新主源；多成员任务不静默删除同类成员，跨类移除逐条显示。
- 换源清空 `nativeHistory` / `nativeSessionId` / `nativeCheckpoint` / `nativeExecutionMode`。
- 换源不改变工作区、权限档、预算、目标、已落盘轮次与报告。
- 活动流出现“任务主源已换：A → B”，事件含原/新来源与移除成员。
- 下一个继续动作实际调用新来源，旧来源不再被调用。

## 验证命令

```text
npm run test:task-source-switch
npm run test:task-continue
npm run test:native-task-lifecycle
npm run test:task-conversation
npm run test:observability
npm run typecheck
npm run build
```

## 状态

IMPLEMENTED / TESTED / VERIFIED：代码、自动回归与真机验收均完成。
真机证据见 [task-source-switch-20261209](../../verification/reports/task-source-switch-20261209/README.md)。
