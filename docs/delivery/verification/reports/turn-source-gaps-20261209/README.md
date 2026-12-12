# 本轮来源对话：边界覆盖记录（2026-12-09）

补充覆盖首版验收中未逐项验证的场景。基础实现与四类来源验收见
[turn-source-chat-20261209](../turn-source-chat-20261209/README.md)。

## 环境

- 工作树：`/Users/yalla/data/localLab/thinkfusion-ai-turn-source-gaps`
- 启动：`npm run dev:local`（Electron + CDP 9333）
- 数据目录：默认 `~/Library/Application Support/thinkfusion-ai`
- 来源：Gemini 网页、Qoder CLI、云端 deepseek、本地 qwen3

## 一、网页登录失效

启用未登录的 ChatGPT 后提交本轮来源：

```text
turnSource: { kind: web, id: chatgpt, label: ChatGPT }
页面状态: available=false, loggedIn=false,
          detail="ChatGPT 未登录：在右侧这条通道的页面里登录一次"
```

提交被主进程拒绝，未创建对话：

```text
本轮来源「ChatGPT」当前不可用：ChatGPT 未登录：在右侧这条通道的页面里登录一次
```

修复前只校验「全局启用」，登录失效的网页仍会进入选人；现在 web 来源在提交前
调用 `registry.statuses()` 核对实际可用性。验证后已把 ChatGPT 恢复为停用。

## 二、CLI 续会失效与新开来源会话

把已有对话 `8142b9c8-…` 的 `sourceSessions["cli:qoder"]` 改成一个不存在的
session id，再追问：

```text
状态: failed
错误: 所有通道都没有给出回答。
      Qoder CLI：cli:qoder: UNKNOWN_ERROR（非零退出码 42，
      stderr 未给出可识别原因）
sourceSessions 仍保留旧 id
```

失败是真实来源失败，没有静默改开新会话。用户点击「新开来源会话」后：

```text
resetSourceSession → sourceSessions: {}
来源会话按钮 → 清除旧 id
```

再次追问成功：

```text
status: answered
answer: "10"
sourceSessions: { "cli:qoder": "5f1f32ef-fe12-4479-92b6-4a1cce7b543d" }
```

## 三、模型不可用与模型失败

- 不存在可调用成员的云端来源在提交前被拒绝：
  `本轮云端来源「OpenCode Go · no-such-model」当前没有可调用成员`。
- 自动回归补了一条「provider 抛 503」的用例：`ExecutionPool.ask` 把真实错误向上抛，
  不生成假回答；宿主据此把对话标记为失败。

## 四、切换会话后迟到回答归属

`check-runner` 新增用例：

- slow 来源延迟 120ms 回答，first 对话启动后立即启动 second（快来源）；
- 最终 first 只含 `slow 的迟到回答`，second 只含 `fast 的回答`；
- `message.added` 事件的 `conversationId` 指向 first，迟到结果没有写进当前对话。

## 五、工程分流与实施授权复验

本轮来源选择云端 `opencode-go:deepseek-v4.1-flash`，在临时工程
`/Users/yalla/data/localLab/turn-source-eng-test` 提交：

```text
prompt: 在工作区创建 hello.txt，内容写 OK，然后读回确认。
workspaceMode: engineering
taskKindOverride: execution
routing: engineering_execution / 用户本轮明确指定
```

生成任务 `06e8a619-eb34-415d-a139-0b13e457e7a3`：

```text
workspaceRoot: /Users/yalla/data/localLab/turn-source-eng-test
debateAgentIds: ["opencode-go:deepseek-v4.1-flash"]
permissionPreset: danger-full-access
status: completed
hello.txt: "OK"
```

本轮来源只决定选人；工作区、权限档、逐次执行与验收仍走原工程链路。

## 六、故障必须在对话正文里反馈

以前失败只写 `conversation.error` 和头部状态，长对话里头部会滚出视野，正文看起来像
「问了没反应」。现在所有失败都会在对话正文追加一条系统消息，写明原因和来源：

```text
状态: failed
正文: 本轮失败：所有通道都没有给出回答。
      Qoder CLI：cli:qoder: UNKNOWN_ERROR（非零退出码 42，
      stderr 未给出可识别原因）
      来源：Qoder CLI
```

应用重启时被中断的轮次同样会留下正文消息：

```text
正文: 本轮中断：上一轮在应用退出前没有结束，已标记为中断。重新发一次即可。
```

真机截图/DOM 核对：会话 `8142b9c8-…` 与 `336c3d83-…` 的 `.conv-system` 均出现上述
文本，不是只在头部状态里。同一错误重复出现时不会刷第二条相同消息。

## 七、自动回归

```text
npm run test:turn-source → 5/5
  四类来源裁剪、同源上下文、引用拼接、CLI 续会失败、模型失败上抛
npm run test:runner → 89 条，88 通过
  新增：来源失败在正文留下原因、重启中断在正文留下原因、迟到回答归属；
  唯一失败仍是 main 上同样存在的 /var projectId 断言
npm run test:streaming → 8/8
npm run typecheck / npm run build → 通过
```

## 仍未覆盖 / 明确不做

- 来源自动推荐：设计文档没有推荐契约，当前仍只做显式选择，避免无理由替用户
  换源；等有多个来源的真实推荐样本后再定义。
- 网页在生成过程中登录失效、CLI 生成中进程被杀等更细的故障注入未逐项构造。
