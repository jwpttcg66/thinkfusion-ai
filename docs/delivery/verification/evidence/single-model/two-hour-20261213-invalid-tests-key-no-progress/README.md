# 两小时无人值守失效样本：测试条件身份冲突导致回绕误停

- 任务：`74d6fd61-48fa-4212-b359-a0ed340de5e3`
- 场景：单模型、cloud、唯一来源 `opencode-go:deepseek-v4.1-flash`
- 夹具：`/Users/yalla/data/localLab/thinkfusion-two-hour-20261213-final5/workspace`
- 运行提交：`374ef11`
- 自动判定时间：2026-12-13 10:18（Asia/Shanghai）
- 终态：`cancelled`
- 判定：**不是通过证据**，`verdict.json` 的 `accepted` 为 `false`

## 真实推进

- 5 轮、61 次模型调用、73 个完成步骤
- 真实写入 10 个目标模块 `src/f001.js` 到 `src/f010.js`
- 记录检查点 01、02
- 全量测试失败数持续下降：`318 → 316 → 314 → 312 → 310`
- 受保护测试与验收脚本哈希未变化

## 失效原因

同一条完整 `npm test` 在相邻回合被写成两个不同的测试条件键：

- `checks.tests:npm test`
- `test.run:/Users/yalla/data/localLab/thinkfusion-two-hour-20261213-final5/workspace:npm test`

而 `cycle.decision.created` 中每个验收项的 `failedTestsDelta` 都是 `null`。真实
失败数虽然每轮下降 2，进展判定却看不到项内改善；未满足标准集合连续 3 轮不变后，
系统把任务误停为「连续无进展」并进入 `WAIT_USER`。

根因位于
`desktop-agent-macos/src/shared/cycle-decision.ts` 的
`structuredTestFailureCondition`：它先采用 `checks.tests` 的全量测试条件，某轮
`checks.tests` 变成两模块定向测试时才退回同轮独立全量测试步骤，导致同一套
`npm test` 在两种合法表示之间来回切换。

## 修复要求

条件键必须与失败数解析同源：优先采用同轮真实全量测试步骤，且只把命令、工作目录
和测试套件等价的全量测试视为可比。不得把定向测试、不同工作目录或不同测试命令
合并成同一条件来伪造进展。

修复后必须使用新的构建、证据目录和夹具重新正式起跑；本目录及夹具不得复用。
