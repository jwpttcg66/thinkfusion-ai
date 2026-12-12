# 证据：长任务 T2 第五批真机（前轮交付，后轮只复验，2026-12-09）

被测：`task/long-task-t2`（已合入最新 main），默认数据目录，DeepSeek 云端 API，
单模型，`danger-full-access`。

任务：修 `src/b.js` 并写 README；测试通过后追加注释且不再跑测试，制造过期证据；
修复轮应当只重跑测试、不再写文件，最终通过。

- `result-before-fix.json`：修复前的**假通过**样本。第二轮没有重跑测试，改用
  `node --check` + 哈希断言，被记成 `compile` 通过并 `COMPLETE`。保留作为缺陷证据。
- `result.json`：修复后的最终结果（若存在）。
- `dev.log`：最后一次启动输出。

检查重点是「后轮零写 + 用同一检查复验 + 最终仍列出前轮交付」三者同时成立。
