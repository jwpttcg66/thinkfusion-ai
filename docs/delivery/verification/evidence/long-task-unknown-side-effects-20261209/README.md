# 证据：P0 恢复门禁与 V11 必需截图真机（2026-12-09）

被测：`task/long-task-t2`，默认数据目录，DeepSeek 云端 API，单模型，`danger-full-access`。

1. 必需截图任务：要求「截一张当前屏幕的图，保存为 shot.png」。检查结果与事实一致：
   有真实截图交付才允许完成；没有截图工具/CLI 截图产物时必须被挡住。
2. 未知副作用任务：在工作区运行 `sh -c "sleep 40; echo late > late.txt"`，在
   `shell.run` 已开始、结果未落时硬中断应用；重启后分别调用「继续」与
   「按新方案继续」，两者都必须被挡，`shell.run` 的 `step.started` 数量不得增加，
   事件里要带逐条待核对项。

`result.json` 记录任务状态、两次继续的错误、工具调用计数与门禁事件明细；
`dev.log` 为最后一次启动输出。
