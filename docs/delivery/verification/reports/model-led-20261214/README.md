# 删除网页主导，默认模型主导（2026-12-14）

## 裁决

网页只能是众多来源中的一种，不能主导一轮。默认由本地或远程模型主导。

## 语义

- 执行档只剩 `local / cloud / hybrid`；`web` 保留在类型里只为读旧数据。
- `normalizeExecutionConfig` 把旧 `web`（以及更早的 `direct` / `lead`）一律读成
  `cloud`；默认执行档改为 `cloud`。
- 网页来源仍可通过 `selectedWebChannels` 显式勾选参与回答：
  - 云端/本地主导时只在显式勾选后加入回答名单；
  - 混合档同理；
  - 任何档位下网页都**不进**汇总人、主导人、执行/辩手名单。
- `prepare-web-views` 只在混合档、显式勾选网页来源或本轮点名网页来源时执行。
- 会话辩论的主导方式同样去掉 `web`：旧值读成 `hybrid`，由模型接任；没有模型时如实报错，
  不再由网页全程执行。
- 点选网页来源作为本轮来源时，只把它加进来源名单，不再改写执行档或夺走模型主导权。

## 修改点

- `shared/conversation.ts`：默认值、归一化、类型说明。
- `shared/model-route.ts`：网页只回答；汇总/主导只从模型与 CLI 选；无模型时明确说明，
  不再降级成网页主导。
- `main/execution/policy.ts`：三种档位的选人；网页只在显式勾选时参与；理由写「网页不主导」。
- `main/execution/turn-source.ts`：网页来源不再改写执行档。
- `main/conversation-runner.ts`：归属判定不再返回网页主导；辩论主辩只从模型池挑。
- `main/debate/lead.ts`、`types.ts`：辩论主导去网页，旧值归成混合。
- `main/index.ts`：网页视图准备条件、规划候选不再为网页档特判。
- 界面：`PlusMenu`、`ResearchPanel`、`TaskInput`、`ConversationView`、`App` 去掉网页主导选项与文案。

## 验证

- 新增/更新回归：旧 `web` 归一成 `cloud`；网页显式勾选时参与回答但不进汇总/执行；
  默认执行档是 `cloud`；旧网页档仍先由模型判定；辩论旧网页主导由模型接手。
- 全量 `npm run verify` 通过；`typecheck` 通过。

## 真机

默认数据目录，真实窗口（`model-led-real.mjs`）：

- 研究设置的模式按钮只有「本地主导 / 云端主导 / 混合主导」，没有「网页主导」；
  当前选中「云端主导」。
- 网页来源仍有 5 个（deepseek、chatgpt、kimi、gemini、workbuddy），只是不能再主导。
- 保存的执行默认值 `executionMode=cloud`。

证据：[result.json](../../evidence/model-led-20261214/result.json)、
[mode-panel.png](../../evidence/model-led-20261214/mode-panel.png)。

## 边界

- 旧会话数据里的 `web` 仍能读取（显示为「模型主导（旧网页档）」），不会丢历史。
- 网页在 `hybrid`/显式勾选时参与回答，但汇总、交锋、最终意见始终由模型完成；
  没有可用模型时如实失败，不退回网页。
