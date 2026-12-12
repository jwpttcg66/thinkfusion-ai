# 目标物只包含真正修改过的内容（2026-12-11）

## 问题

真机结论里的「目标物」混进了工作区里既有的 `.a` / `.zip` 文件
（如 `app-deviceId.a`、`fat_V1.5.0.0_…a`、`sublime_text_build_4200_mac.zip`），
这些文件并没有被任务修改过。

## 原因

`deliverablesOfReport` 会把工具 stdout/stderr 与检查输出里形似产物的路径
（`.a`、`.zip`、`.class` 等）直接当成交付。`ls -la` 之类的列目录输出因此把
既有文件全列进了目标物。

## 修复

从输出里识别的产物只有在**本轮真的写过/改过**（出现在 `changedPaths`、
写工具的结果路径或参数路径里）时才计入目标物；只是被列出来的文件不算。
真正生成的编译产物（例如 `javac` 输出的 `App.class` 且在工作区 diff 里）仍然保留。

## 验证

- 回归 `check-acceptance` 新增两例：列目录输出中的既有 `.a/.zip` 不进入目标物；
  在改动路径里的编译产物保留。
- 全量 `verify` 614/614。
- 真机（默认数据目录、DeepSeek 云端单模型）：工作区预置四个 `.a/.zip` 文件，
  任务「创建 hello.txt 并运行 ls -la」：
  - 目标物只有 `/private/tmp/deliverables-ws/hello.txt`，四个既有文件都没有出现；
  - `ls -la` 确实执行过（`listingRan=true`）；
  - 该任务最终停在 `report_pending / needs_evidence`（只做了写入和诊断，没有测试/运行证据），
    这是验收缺口，与本修复无关，也没有被写成完成。
  证据：[result.json](../../evidence/deliverables-20261211/result.json)。

## 边界

- 产物是否属于本轮，取决于报告里有没有写路径；快照不完整的非 git 工作区仍可能漏记真实产物，
  这时宁可少列，也不把没改过的文件算成交付。
