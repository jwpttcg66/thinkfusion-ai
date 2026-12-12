# 主会话重复“规划思考”卡修复

日期：2026-12-03

**结论：`IMPLEMENTED / TESTED / VERIFIED（2026-12-03 真机）`。**

## 问题

任务完成后，主会话里同时出现：

- 一张孤立的 `规划思考` 折叠卡；
- 下方 `工作计划：…` 胶囊；
- 会话流里的 `计划 · …` 记录（展开后本来就带计划说明）。

`规划思考` 的内容取自 `plan.ready` 的 `description`，与计划流、工作计划胶囊重复，
看起来像多出来一条任务思考。截图对应任务“写一个test.txt里面写出 java程序hello world”。

## 修复

- 删除 `App.tsx` 主会话页额外渲染的 `规划思考` 折叠卡。
- 计划说明仍保留在 `TaskConversation` 的 `计划 · …` 展开详情里，没有隐藏模型输出。
- 新增源码守卫：主会话不得再出现 `规划思考`，同时断言计划流仍带
  `entry.description?.trim()`。

## 回归

- `npm run test:task-conversation`：77/77 通过；
- `npm run typecheck`：通过；
- `npm run verify`：1098/1098 通过。

## 真机

环境：`npm run dev:local`，CDP `9333`，默认数据目录，固定 `cli:qoder`。

打开截图里同一个任务后，CDP 读取 DOM：

- `summary` 里 `规划思考` 数量为 **0**；
- `展开计划步骤` 仍存在，计划流未丢；
- 工作计划胶囊仍显示“工作计划：在工作区创建 test.txt，写入 Java Hello World 程序”。

证据：`docs/delivery/verification/evidence/single-model/plan-thinking-duplicate-20261203/live.json`。
