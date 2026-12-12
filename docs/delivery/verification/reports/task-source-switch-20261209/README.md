# 任务中途手动换源验收（2026-12-09）

状态：VERIFIED（真机已完成）。

## 环境

- 工作树：`/Users/yalla/data/localLab/thinkfusion-ai-task-source-switch`
- 分支：`task/task-source-switch`
- 启动：`npm run dev:local`（Electron + CDP 9333）
- 数据目录：默认 `~/Library/Application Support/thinkfusion-ai`
- 来源：现有任务原主源 `opencode-go:deepseek-v4.1-flash`；换到 `Qoder CLI`

## 一、界面换源

打开任务 `34528db3-4314-47ae-8ce7-b66dd8d5f690`
（标题「运行 npm test，把失败原文报告给我；不要修改任何文件」，状态「待确认」），
任务头显示：

```text
主源 OpenCode Go · deepseek-v4.1-flash
换源
```

点「换源」后列表只列可执行工程工具的模型/CLI；当前主源禁用，网页来源不出现，
底部写明「网页来源只提供回答，不能执行工程工具，因此不在换源列表里」。

选择 `Qoder CLI` 后：

```text
任务头：主源 Qoder CLI
提示：已把任务主源从 OpenCode Go · deepseek-v4.1-flash 换到 Qoder CLI；
      后续轮次使用新来源。旧来源的原生会话与历史已重置，新来源从新会话开始。
活动流：任务主源已换：OpenCode Go · deepseek-v4.1-flash → Qoder CLI
```

任务记录：

```json
{
  "status": "report_pending",
  "executionPolicy": {
    "version": 1,
    "profile": "single-model",
    "selectedSourceId": "cli:qoder",
    "origin": "submission"
  },
  "debateAgentIds": ["cli:qoder"],
  "sourceSwitches": [{
    "from": "opencode-go:deepseek-v4.1-flash",
    "to": "cli:qoder",
    "fromLabel": "OpenCode Go · deepseek-v4.1-flash",
    "toLabel": "Qoder CLI",
    "sessionReset": true
  }]
}
```

`nativeSessionId`、`nativeHistory`、`nativeCheckpoint`、`nativeExecutionMode` 均未保留。
`task.source.switched` 事件已落库（eventId `1caf1f8b-28dd-43d3-a19b-0204e0b02fd2`）。

## 二、下一轮真的使用新来源

换源后继续一轮：

```text
指令：只回答数字 42，不要修改任何文件。
round 10 / user_continue
round.answer: "42"
model.call.started: participantId "cli:qoder", sourceType "cli"
```

换源时间点之后共有 7 次模型调用，全部是 `cli:qoder`，旧来源
`opencode-go:deepseek-v4.1-flash` 0 次。自动续轮随后因“连续无进展”停在
`report_pending`，这是任务自己的真实判定，不是换源失败。

## 三、应用重启后仍按新来源

重启应用（仍用默认数据目录）后任务记录仍为 `cli:qoder`、`sourceSwitches` 1 条。
关闭自动续轮后再开一轮：

```text
指令：只回答数字 7，不要修改任何文件。
round 17
round.answer: "7"
model.call.started: participantId "cli:qoder", sourceType "cli"
最终状态：awaiting_next_round
```

说明进程重启后 `adapterFor(taskId)` 按 `executionPolicy.selectedSourceId` 重建了
Qoder 适配器，没有退回网页或旧来源。

## 四、拒绝路径

- 同一来源再换：

```text
Error: 这已经是任务当前主源，没有换源。
```

- 不存在的云端来源：

```text
Error: 本轮云端来源「OpenCode Go · no-such-model」当前没有可调用成员
```

两次拒绝后任务主源仍为 `cli:qoder`，`sourceSwitches` 仍只有 1 条。

- 已完成任务 `76c900aa-…`：任务头「换源」按钮禁用，title 为
  「任务已经结束，没有可继续的轮次；要继续同一件事请新建任务重新授权。」
- 单测覆盖：正在执行、待确认旧计划、暂停在澄清态、旧执行引擎任务均拒绝。

## 五、自动回归

```text
npm run test:task-source-switch → 11/11
npm run test:task-continue、native-task-lifecycle、task-conversation、observability、
task-view、ui-progress、task-handoff-ui、streaming、prompt-policy → 157/157
npm run typecheck / npm run build → 通过
```

## 仍未做

- 自动推荐换源：仍然只做用户显式选择。
- 换源后自动重跑上一轮：明确不做。
- 多成员任务的真机换源：单测覆盖了成员保留/跨类移除；真机样本是单模型任务。
