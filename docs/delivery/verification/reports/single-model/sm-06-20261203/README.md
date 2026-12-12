# SM-06 长任务联合验收

**结论：`IMPLEMENTED / TESTED / VERIFIED（2026-12-03 真机）`。**

- 启动方式：ThinkFusion Dev，默认数据目录，CDP `9333`。
- 数据目录：`~/Library/Application Support/thinkfusion-ai`，未使用第二套数据。
- 执行档：`single-model`，固定 `cli:qoder`；调试与验收全程未换源。
- 长任务：`f94811b8-6315-453e-af06-a221bd4efda5`，6 轮后 `completed`。
- 崩溃探针：`b151407f-0e4e-499a-8588-44a1edac8ce9`，强杀后 `interrupted`。
- 机器证据：[evidence.json](../../../evidence/single-model/sm-06-20261203/evidence.json)；暂停与完成截图同目录。

## 长任务链路

验收夹具是真实失败的 Node.js 多文件工程：`src/cart.js` 未应用折扣，`src/report.js` 多加了 1。
测试文件在执行前后 hash 不变。

1. 第一轮只修改 `src/cart.js`，保留 `src/report.js` 缺陷；随后 `npm test` 真实失败，事件为 `step.failed`，测试步骤 `step-7`。
2. 在后续验证步骤获批前暂停，已写入 `src/cart.js`；暂停检查点 `cp_06f83405-e113-461e-a5e3-2c53f96cf385`，`needsReconciliation=2`。
3. 继续后产生 `context.resume.replanned`，按未核对写操作重新规划，没有把在途步骤冒充完成。
4. 真实上下文压缩提交：`15348 → 14285` tokens，压缩后任务继续。
5. 修复 `src/report.js` 后连续两次 `npm test` 退出码均为 0：3 tests / 3 pass / 0 fail。
6. 最终报告 `fullyVerified=true`；最终结论卡目标物为 `src/cart.js`、`src/report.js`，来自全部轮次并集，不包含只读过的测试或 `package.json`。
7. 最终评审 `backend=rules`、`modelReview.model=false`；统一决策为 `COMPLETE` / `finish_completed`；预算 6/20 轮。

## 源与调用

- 11 次模型调用全部为 `cli:qoder`，没有协作、辩论或执行后模型审核调用。
- 上下文摘要调用进入 `task.model.call.started/finished` 账本，用途 `context_summary`。
- `dev.log` 未出现 ChatGPT 登录失败、网页视图准备或网页兜底。
- 结束后执行配置已恢复原值，临时上下文配置已恢复。

## 崩溃窗口

独立工作流启动一个数秒后写标记的 shell，在命令执行中 SIGKILL Runtime。重启后任务只变为
`interrupted`，未自动续跑；journal 保留 `long-shell` 的失败意图与授权身份。探针本次未观察到
迟到写入，但仍按“外部副作用未知”处理，不宣称已停止该进程。

## 本次产品修复

真机验收发现最终结论会从任意工具结果的 `path` 收集目标物，导致 `fs.readFile` / `fs.stat`
读过的测试和 `package.json` 被误列为交付文件。已把 `deliverablesOfReport` 收窄为只接收写工具
与截屏产物，并补回归断言“读取过的文件不得冒充目标物”。

## 验证

- `npm run typecheck`：通过。
- `node --test scripts/check-task-conversation.mjs`：76/76。
- `npm run verify`：1095/1095。
- 真机验收脚本：`desktop-agent-macos/scripts/verify-sm06-long-task-cdp.mjs`，全部检查通过。

## 边界

- 本次不宣称完成暂缓的 ≥2 小时无人值守验收。
- SM-07 按用户要求跳过，不恢复执行后模型审核、方案评审、辩论或额外协作者。
- P0-04 历史未通过项继续保留，不因关闭模型审核改写为通过。
- 崩溃时独立 shell 进程组仍可能继续写盘；恢复按未知副作用处理，不保证强杀即回收。
