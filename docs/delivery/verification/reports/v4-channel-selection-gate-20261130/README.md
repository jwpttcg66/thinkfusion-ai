# V4 通道选择门禁真机验收

- 日期：2026-11-30
- 分支：`v4/channel-selection-gate`
- 启动配置：本任务树 `desktop-agent-macos` 下 `npm run dev:local`（CDP 9333）
- 数据目录：默认 `~/Library/Application Support/thinkfusion-ai`
- 探针：`desktop-agent-macos/scripts/verify-v4-channel-selection-gate-cdp.mjs`
- 汇总：[summary.json](../../evidence/v4-channel-selection-gate-20261130/summary.json)

## 判定

- 会话转交工程：显式勾选已关闭的 DeepSeek，提交前返回「DeepSeek 还没启用，先在设置里打开」；没有误报默认启用源，也没有创建任务。
- 空网页勾选名单：返回「没有勾选网页通道」，没有解释成全部源。
- 工程新建任务：同一关闭源通过 `task:submit` 入口同样被点名拒绝。
- 全程没有向模型发送问题；任务历史没有新增探针任务。
- 收尾恢复原执行默认值，保持活动源与全部源开关不变，只删除带探针标记的会话/可能误建任务；基线、在途调用与清理判定全部通过。

## 边界

- 本探针只验证提交前门禁与清理，不覆盖网页登录后的正向规划、混合档多成员或云端/本地 Provider 选择；这些由既有回归与上一轮真机覆盖。
- 目录只保留判定汇总，没有保存原始事件、截图或用户配置副本。
