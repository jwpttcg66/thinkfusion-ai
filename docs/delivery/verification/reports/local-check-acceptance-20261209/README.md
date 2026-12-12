# 本地执行验收链路（2026-12-09）

## 实现

- 应用从模型命令里认出 `npm/yarn/pnpm test`、`node --test`、`pytest`、`go/cargo/mvn test`，
  在当前工作区由本地运行时**直接执行一次**，记录退出码、信号、超时、cwd、轮次；
  `read-only` 不执行；取消/超时记失败，不冒充通过。组合 shell 遮蔽退出码时以本地结果为准。
- 复验关联：同类检查在更晚一轮通过会覆盖更早失败；通过后再次失败仍保留。
- V07：同一失败 + 同一评审问题 + 换 `| cat` 包装不再开轮（`check-repair-loop`）；
  本地失败结果覆盖外壳 0（`check-local-checks`）。

## 真机对照

### A：失败 → 修复 → 本地复跑通过（通过）

任务 `76c900aa-d4a2-4caf-b443-038053913e3a`，DeepSeek 云端单模型、`danger-full-access`：

- 首轮真实 `test.run npm test` 退出码 1；模型修正 `src/math.js`；
- 最终 `test.run npm test` 退出码 0，任务 `completed`、验收 `passed`；
- 工作区测试真实通过（不是外壳回显）。

### B：失败保留、有界停止（本轮未成立）

同一失败样本的“只报告、不修改”任务在提交后被另一个 worktree 的 **Qoder CLI 实例**接管
（进程里是同一句提示词，但源端是 `qodercli` / 另一个 App），因此本轮的 B 证据被外部实例
污染，不能算本地对照。失败保留/有界停止仍由 `check-local-checks`、`check-repair-loop`
与 V06 历史证据覆盖；B 的干净真机样本待补。

## 边界

- 真机只覆盖 DeepSeek 云端应用执行路径；CLI 源端未在此链路下验证。
- 本地检查超时 5 分钟；取消会终止进程组，超时/信号都记为失败。
