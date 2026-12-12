# 本轮来源对话真机验收（2026-12-09）

## 环境

- 工作树：`/Users/yalla/data/localLab/thinkfusion-ai-turn-source-chat`
- 分支：`task/turn-source-chat`
- 启动：`npm run dev:local`（Electron + CDP 9333）
- 数据目录：默认 `~/Library/Application Support/thinkfusion-ai`
- 可用来源：Gemini（网页）、Qoder CLI、OpenCode Go 云端、Ollama 本地
- 模型：云端 `opencode-go:deepseek-v4.1-flash`，本地 `qwen3:0.6b`

## 一、输入框与四类来源

输入框新增「本轮来源」胶囊与 @ 选择。候选只来自全局已启用/可用的来源，
类型标签区分网页 / CLI / 云端 / 本地，选中后显示：

```text
仅本轮 · 网页 · Gemini
仅本轮 · CLI · Qoder CLI
仅本轮 · 云端 · OpenCode Go · deepseek-v4.1-flash
仅本轮 · 本地 · qwen3:0.6b
```

截图：`turn-source-picker.png`

@ 测试：在输入框输入 `@gem` 自动打开筛选，Enter 选中 Gemini，正文里的
`@gem` 被移除，胶囊显示「仅本轮 · 网页 · Gemini」。

## 二、四类来源真实收发

每条用户消息都持久化 `turnSource`；回答落 `channelId`，仍回到同一对话。

### 网页 Gemini

对话 `e403aad6-1804-4f4c-bb2d-255951f423e9`：

```text
用户：1+1 等于几？只回答数字。
turnSource：{ kind: "web", id: "gemini", label: "Gemini" }
回答：gemini → "2"
```

### 云端

对话 `c0d6dd11-8e2b-43c6-ac79-a904fe0f32e2`：

```text
用户：3+3 等于几？只回答数字。
turnSource：cloud / opencode-go:deepseek-v4.1-flash
回答：opencode-go:deepseek-v4.1-flash → "6"
```

### 本地

对话 `65b209c3-852c-40e1-9840-4f29879c00e0`：

```text
用户：7+7 等于几？只回答数字。
turnSource：local / ollama:qwen3:0.6b
回答：ollama:qwen3:0.6b → "14"
```

### CLI Qoder

对话 `8142b9c8-756d-4be9-b94a-3a8ae560a768`：

```text
用户：5+5 等于几？只回答数字。
turnSource：cli / cli:qoder
回答：cli:qoder → "10"
sourceSessions：{ "cli:qoder": "638155ab-4cfc-4641-a56a-1780583d97ba" }
```

同源追问「我刚才问你什么？」仍走 Qoder 的同一原生会话，回答：
「你刚才问我『5+5 等于几，只回答数字』。」

## 三、同一会话 A → B → A

对话 `c0d6dd11…`：

1. 云端回答 `3+3` → `6`；
2. 网页 Gemini 回答 `1+1` → `2`；
3. 云端再次回答「我最喜欢的数字是多少？」→ `41`。

云端在中间插入网页回答后仍拿到自己上一轮的事实（用户在云端说过 41），
没有把 Gemini 的回答混进云端上下文；CLI 则由 `sourceSessions` 续原会话。
`sender` 记录与 `turnSource` 一致，选择只影响当轮。

## 四、跨来源引用

在 Gemini 的回答卡点「引用到输入框」，引用条显示「Gemini · 1 字」。
随后选择云端发送：

```text
用户文本：请根据本轮引用材料回答：材料里的数字是多少？只回答数字。
references：{ sourceLabel: "Gemini", text: "2", sourceMessageId: "…" }
回答：opencode-go:… → "2"
```

发送后的用户消息同时保存 `turnSource` 与 `references`；回答回到同一对话。

## 五、边界

- 全局停用的 DeepSeek 被点名时，主进程拒绝：
  `本轮来源「DeepSeek」已全局停用，不能点名`，没有创建对话。
- 发送成功后输入框胶囊清空，下一轮继续使用会话原执行配置；会话
  `executionConfig` 没有被单轮来源改写（自动回归覆盖）。
- 选择后被停用/不可用时，提交前校验会抛出来源名称与原因，草稿和已选材料保留
  （UI 未清空，错误显示在输入框上方）。

## 六、自动回归

```text
npm run test:turn-source → 3/3
  四类来源裁剪到唯一回答者、同源上下文、引用材料拼接
npm run test:runner → 85/86
  唯一失败仍是 main 上同样存在的 /var 与 /private/var projectId 断言
npm run test:streaming → 8/8
npm run test:prompt-policy → 4/4
npm run typecheck / npm run build → 通过
```

## 未覆盖

- 网页登录失效、CLI 续会失效、模型失败后的来源状态展示未逐项真机。
- 切换会话后迟到回答的归属未单独构造故障样本。
- 工程任务分流与实施授权复验未在本次真机逐条重跑。
- 来源自动推荐未实现；本轮只做显式选择。
