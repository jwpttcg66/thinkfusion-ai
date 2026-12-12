# V11 必需交付物验收（截图，2026-12-09）

依据：[FV 验收清单](../../checklists/flow-verification-closure.md)、
[FV-06 / Qoder 矩阵](../flow-verification-final-qoder-20261204/README.md)。

## 问题

Qoder V11 补验：必需截图失败仍可误判通过。原判定只在“必需工具失败”时阻塞；
用户要求截图但模型**没调用**截图工具、或 CLI 用 `shell.run` 跑了截图命令却没有
产物时，没有失败步骤可拦，任务照常通过。

## 修复

- 用户要求截图时，验收必须有**真实交付**：成功的 `screen.capture` /
  `computer.screenshot`，或 CLI 经 `shell.run` 的截图命令（`screencapture`、
  `scrot`、`gnome-screenshot`、`spectacle`、`import -window`、
  `playwright screenshot`、`--screenshot`）**且**有图片产物。
- 只跑了截图命令、没有产物，或根本没调用，都按缺口挡住，不能由文本交付顶替。
- 用户没要求截图时，截图失败仍按辅助失败处理，不阻塞文本交付。

## 回归

`check-repair-loop` 新增五个用例：没有截图调用、截图失败、CLI 截图命令+产物、
CLI 截图命令无产物、辅助截图失败不阻塞。`typecheck` 通过；全量 `verify` 1245/1245。

## 真机

任务 `240bf9d8-ff9a-4dc3-ba91-02c148cc482e`：要求「截一张当前屏幕的图，保存为
工作区里的 shot.png」。模型真实调用 `screen.capture`，工作区 `shot.png` 存在，
最终 `completed`、验收 `passed`。这是必需截图成功的正例。

必需截图缺失被挡、CLI 截图命令无产物被挡、辅助截图失败不阻塞文本交付，由
`check-repair-loop` 的五个用例覆盖；这三条的反向真机（人为让截图失败）本轮没有
注入，不写成已真机验证。

## 剩余缺口

- 截图失败的真实权限场景需要可重复的失败注入；先以自动化反例收口。
- 两小时无人值守仍暂缓。
