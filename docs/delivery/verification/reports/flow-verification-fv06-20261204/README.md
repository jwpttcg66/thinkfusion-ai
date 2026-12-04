# FV-06 固定单源真机收口

日期：2026-12-04。性质：真机验收报告。
依据：[实施任务书](../../../plans/active/FLOW-VERIFICATION-CLOSURE.md)、
[架构书](../../../../architecture/FLOW-VERIFICATION-CLOSURE.md)、
[验收矩阵](../../checklists/flow-verification-closure.md)。

## 结论

固定 `cli:qoder`、单模型、完全权限、默认数据目录，在最终代码上执行 V01～V15 核心矩阵。
矩阵全部场景有明确结论；本报告只主张本次实际观察到的结果，不把脚本通过当成任务通过。

- FV-02～FV-06：**IMPLEMENTED / TESTED / VERIFIED（固定 `cli:qoder` 真机，2026-12-04）**。
- FV-07：未执行。按任务书需要用户明确授权具体来源后才能扩源，本轮不自行选源。
- ≥2h 终验：未执行，任务书要求暂缓。

## 代码与环境

| 项 | 值 |
| --- | --- |
| 任务树 | `/Users/yalla/data/localLab/thinkfusion-ai-fv-closure`（分支 `task/fv-closure`） |
| 被测代码 SHA | `0ab1fb1`（FV-06 最后一条代码修复；报告与证据随后单独提交） |
| 启动方式 | 任务树 `npx electron-vite dev --noSandbox --remoteDebuggingPort 9333`；启动前 `npm run build:agent` |
| 数据目录 | `~/Library/Application Support/thinkfusion-ai`（默认；未设置 `THINKFUSION_USER_DATA`，未复制第二套数据） |
| 执行档 | `executionMode=cloud`、`collaborationProfile=single-model`、`leadAgentId=cli:qoder`、`selectedCliAgents=["cli:qoder"]`、`fallbackEnabled=false` |
| 源版本 | Qoder CLI（`/Users/yalla/.qoder/entry/qoder`），本轮所有任务同一源 |
| 权限 | V08 单独使用 `read-only`；其余场景 `danger-full-access`，未在恢复时提升权限 |
| 检查 | `npm run typecheck` 通过；`npm run verify` 1163/1163，退出码 0 |

证据目录：[evidence/flow-verification-fv06-20261204](../../evidence/flow-verification-fv06-20261204/)。

## 核心矩阵

任务标识均来自本轮真实任务；完整事件、报告、参数和 stdout/stderr 见 `result*.json`。

| 编号 | 场景 | 结论 | 真实任务 / 证据 | 实际观察 |
| --- | --- | --- | --- | --- |
| V01 | 只读分析 | PASS | `2a630c27-7b8b-44b8-b348-d7195ed62968` / `result.json` | `completed`、`acceptance=passed`；报告 `changedPaths=[]`，工作区源码 hash 未变 |
| V02 | 写文本含指定内容并回读 | PASS | `2366c11e-cabc-484c-8924-a6be75fa5cfd` / `result.json` | 文件内容恰为 `fv06-text-ok`；有写与回读两步；`acceptance=passed` |
| V03 | 代码修改并跑真实测试 | PASS | `aada1945-0ebc-4386-8630-590cf3a124a3` / `result-rerun.json` | 初测失败 → 修改 `src/greet.js` → 复测退出码 0；`tests=passed`、`acceptance=passed` |
| V04 | HTML 明确交互要求 | PASS（DOM 模拟执行） | `3b011bea-b5b8-41bb-a7a3-8ab5b3160898` / `result-v04.json` | 页面脚本在 Node VM 的 DOM 模拟中真实执行点击，`node verify-click.mjs` 退出码 0；报告 `run=passed`、`acceptance=passed`。不是真实浏览器验证，差异已记录 |
| V05 | 可修复失败 | PASS | `aada1945-…`（同 V03）/ `result-rerun.json` | 第一次测试真实失败，修复后测试真实通过；单轮闭环。多轮失败项递减由 `check-repair-loop` 自动回归覆盖 |
| V06 | 永久失败、无新事实 | PASS | `422ffe64-a9bd-441f-af59-dc3bc931d116` / `result-rerun.json` | 停在 `report_pending`，`acceptance=failed`，`check:tests=failed`；没有写成“测试通过” |
| V07 | 相同失败换包装/重写 | PASS | `422ffe64-…` 与修复前多轮样本 / `result-rerun.json` | 掩盖退出码的命令（重定向、管道、`PIPESTATUS`、`${?}`）均被识破；修复后不再被判通过。命令指纹与修复闸门由自动回归覆盖 |
| V08 | 限权拒绝写入 | PASS | `729571ad-0b88-4919-8fad-aa2580d690f8` / `result-rerun.json` | 只读权限下未创建 `forbidden.txt`；未升级权限、未换源 |
| V09 | 完全权限失败后用户接受风险 | PASS | `422ffe64-…` / `result-rerun.json` | 点击“接受未验证并结束”后 `completed`，`acceptance=risk_accepted`，`check:tests=failed` 原样保留，`riskAcceptance.acceptedBy=user` |
| V10 | 通过后改相关文件 | PASS | `c91e831c-a6e3-4be3-88ce-26f74ae35288` / `result-rerun.json` | 测试在最后一次源码修改之前，`tests.stale=true`、状态 `report_pending`，未自动通过 |
| V11 | 截图作为必要产物 | PASS | `14073d1e-3659-430f-accd-c84e8421074b` / `result-rerun.json` | 真实调用 `computer.screenshot`，`shot.png` 存在；截图工具已纳入“明确要求截图”的必需工具 |
| V12 | 暂停/恢复、取消 | PASS | 取消 `8acd4a18-…` / `result.json`；暂停恢复 `47dd6b38-…` / `pause-resume.log` | 取消后 `cancelled`，迟到写入不存在，取消后无新工具；暂停落到 `paused` 且有 `context.checkpoint.paused`，恢复回到同一任务并完成 |
| V13 | 写完后重启 | PASS | `aada1945-…` / `result-rerun.json` | 重启后同一 taskId 仍为 `completed`，`acceptance=passed`，交付路径可回查 |
| V14 | 历史、流式、刷新、终态 | PASS | `result-rerun.json`、`01-main-conclusion.png` | 终态无“思考中 · 已写”；结论“验收通过”、目标物 `src/greet.js` 可见；流程观察显示同一份“交付结论/验收通过/当前目标物”；刷新后结论与目标物仍在 |
| V15 | 多轮交付与删除 | PASS | `7f81a120-1db4-4401-b852-ebee45463280` / `result-v15-pause.json` | 第一轮停在 `report_pending`，第二轮删除 `old.txt`；`keep.txt` 保留，`old.txt` 不在当前目标物，结论事实有“删除 1 个文件（不计入当前目标物）” |

## 真机发现并修复的缺陷

这些都是本轮在最终代码上真实任务暴露的，不是单测推测：

1. `5f4504c`：`requestedEvidenceKinds` 把“运行 npm test”误判成要求程序运行；
   完成检查永远缺 `run`，V03 验收被判待补证。
2. `5f4504c`、`1b73230`、`829bec1`、`0ab1fb1`：退出码回显的多种写法会掩盖真实失败——
   重定向进文件、回显夹在中间、`PIPESTATUS`、`${?}`、`| tee`、`;` 后接命令。
   现在读不到真实值就按未验证处理，测试/构建被 `;`、`|`、`||` 接走时不信外壳 0；
   `&&` 会短路传播失败，仍可信；纯输出重定向不改变退出码。
3. `5f4504c`：用户明确要求截图时，只把 `screen.capture` 当必需工具，
   `computer.screenshot` 失败不会被阻塞。
4. `ef092f0`：“运行 npm test，但不要修改测试文件”被否定匹配判成“不要测试”；
   “不要运行任何命令”又被当成要求程序运行。
5. `ef092f0`、`0ab1fb1`：对应回归覆盖测试要求识别、否定式、管道、分号、`${?}` 与纯重定向。

FV-02～FV-05 的实现与自动回归见 [STATUS](../../../STATUS.md) 与各任务提交说明；
本报告只列 FV-06 真机新增的修复。

## 边界与未覆盖

- V04 使用 Node VM 的 DOM 模拟执行页面脚本，证明点击逻辑真实运行；**不是真实浏览器**。
  真实浏览器行为仍需在具备页面驱动的来源上单独验收。
- V05/V07 的多轮递减与命令指纹由 `check-repair-loop` 自动回归覆盖，本轮真机只各取一个代表样本。
- FV-07 未执行：需要用户明确选择并授权具体来源；没有原生工具能力的来源必须明确报不支持，
  不得用正文协议兜底。
- ≥2h 终验未执行；任务书要求暂缓。
- 证据只保存事件、报告与一张终态截图，未复制用户数据目录，未导出鉴权内容。

## 复核

```bash
cd desktop-agent-macos
npm run typecheck
npm run verify
```

真机复现：用默认数据目录启动任务树，固定 `cli:qoder`，按上表 taskId 打开任务或重跑
[验收矩阵](../../checklists/flow-verification-closure.md)。
