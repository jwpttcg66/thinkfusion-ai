# 证据：长任务 T2 第二批真机（2026-12-09）

被测：`task/long-task-t2`，默认数据目录，DeepSeek 云端 API，单模型，`danger-full-access`。
启动命令见报告；原始 CDP 检查结果在 `result.json`，dev 进程输出在 `dev.log`。

- `result.json`：脚本逐项检查（暂停、检查点、重启可见性、暂停期间无新调用、恢复、交付、
  目标物并集、外部复跑测试、CLI 输出、失败样本有界停止）。
- `dev.log`：最后一次启动的 electron-vite 输出；多次启动会覆盖，重启前的输出以
  `result.json` 里记录的事件为准。

证据只记录本轮实际发生的事；脚本/环境问题不写成产品通过。
