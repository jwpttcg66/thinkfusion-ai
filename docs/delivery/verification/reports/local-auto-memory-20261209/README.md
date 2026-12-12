# 本地自动记忆验收（2026-12-09）

## 结论

已完成首版本地自动记忆：

- 一次性任务里的「不要再」不再生成候选或记录；
- 有明确长期依据的项目/跨项目规则自动写入本地，无需逐条确认；
- 混合消息只提取长期片段；
- 项目记忆按项目隔离，跨项目规则进入 GLOBAL；
- 工程原生工具循环也能召回并记录实际注入；
- 重启后同项目可继续召回；
- 重复表达幂等，同标题修订替代旧版本，冲突 active 全部暂停召回；
- 记忆中心默认展示正式记录，并显示范围、来源、标签与注入次数。

## 真机环境

- 代码：任务分支基于 `main@0b012e5`
- 启动：默认数据目录、worktree `desktop-agent-macos`、CDP 9333
- 执行来源：`opencode-go:deepseek-v4.1-flash`（云端、单模型）
- 项目 A：`/tmp/tf-auto-memory-a`（realpath `/private/tmp/tf-auto-memory-a`）
- 项目 B：`/tmp/tf-auto-memory-b`

## 真机结果

### 1. 一次性任务不写入

项目 A 提交：

> 这个项目的集成测试统一用 ./gradlew integrationTest。这次改完 src/b.js 后不要再跑测试。

- 只生成 1 条 PROJECT 记录：
  `这个项目的集成测试统一用 ./gradlew integrationTest`；
- `scopeId = p_9ac53cffddc155aa99fcece9`（realpath 后的项目标识）；
- `status = active`，`tags = [stable-preference, auto-written]`；
- `sourceRefs` 含 `conversation:task:<taskId>`、`message:task:<taskId>`、
  `scope:project-context`；
- 「这次改完 src/b.js 后不要再跑测试」没有进入记录。
- 普通提问「这个项目集成测试用什么命令？」也不会再被当成长期规则（已补回归）。

### 2. 跨项目规则进入 GLOBAL

项目 B 提交：

> 以后所有项目的代码评审先列会阻止合入的问题。

- 自动生成 GLOBAL active 记录：
  `以后所有项目的代码评审先列会阻止合入的问题`；
- `scope = GLOBAL`、`scopeId = ''`，来源同样保留到 task/message。

### 3. 工程任务召回与隔离

同一项目 A 的新任务提问「本地记忆验收用什么命令？」：

```json
{
  "memoryIds": ["mem_1796793016458_92a63c6f"],
  "status": "injected",
  "injectionPoint": "native-tool-loop",
  "charCount": 160
}
```

项目 B 的任务提问「代码评审先列什么？」：

```json
{
  "memoryIds": ["mem_1796793053811_a200ef74"],
  "status": "injected",
  "injectionPoint": "native-tool-loop",
  "charCount": 132
}
```

- 项目 B 只召回 GLOBAL 记录，没有召回项目 A 的 `verifyAutoMemory`；
- 项目 A 的记录只在 A 的项目作用域被召回；
- 工程任务的原生工具循环也走同一个 `attachMemory` 注入点；Service 记录
  `native-tool-loop`，不是只显示「已保存」。

### 4. 重启后仍可召回

关闭应用并重新打开后：

- 两条记录仍在（GLOBAL + PROJECT）；
- 在项目 A 新建任务提问「本地记忆验收用什么命令？」仍返回：

```json
{
  "memoryIds": ["mem_1796793016458_92a63c6f"],
  "status": "injected",
  "injectionPoint": "native-tool-loop",
  "charCount": 160
}
```

### 5. 记忆中心

设置 → 全局记忆：

- 默认打开「记录」页；
- 可见「自动写入明确的长期规则（默认开；关闭后只生成待审候选）」开关；
- 记录项显示范围、kind、status、risk、`stable-preference / auto-written` 标签、
  来源 `conversation:task:… / message:task:… / scope:…`；
- 「已注入 N 次」来自 `memory_usage`，与当前轮实际注入记录同源；
- 旧待审候选仍在「待审候选」次级页，不因打开自动记忆而转正。

## 自动化

```bash
npm run typecheck
npm run build
npm run test:auto-memory          # 12/12
npm run test:memory-extract       # 17/17
npm run test:memory-store
npm run test:memory-recall
npm run test:memory-inject
npm run test:memory-usage
npm run test:memory-governance
npm run test:memory-e2e
npm run test:memory-codeindex
npm run test:memory-debate
```

`test:auto-memory` 覆盖计划里的三条路径：一次性不写入、长期规则自动写入、
混合消息只取长期片段；另外覆盖项目隔离+重启、重复幂等、同标题修订替代、
冲突暂停召回、关闭自动写入转待审。

## 未覆盖

- CLI 原生源端执行仍没有 system 轮（`attachMemory` 记 `cli-no-system-turn`）；
  本次真机是云端 Provider。CLI 任务的记忆召回要等 CLI 原生会话支持结构化
  system 后再补，不能把记忆塞进用户问题。
- 旧待审候选不自动转正；本次没有逐条清理历史 26 条候选。
- 真机没有做「同一消息重复发送 → 记录数不变」的窗口级重复提交（自动化覆盖幂等）。
