/**
 * GCE 生产接线：计划 → 契约 → 报告证据 → Goal Fit。
 * Run: npm run test:goal-runtime
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseGoalUnderstanding } from '../out-test/shared/goal-understanding.js';
import { evidenceNeedForCriterion } from '../out-test/shared/completion-decision.js';

import {
  assessReportAgainstGoal,
  assessReportsAgainstGoal,
  evidenceFromReport,
  goalContractFromPlan,
  statusForFit
} from '../out-test/main/engineering/goal-contract-runtime.js';
import { readArtifactHashesSync } from '../out-test/main/engineering/artifact-hashes.js';
import {
  explicitCommandRequirements,
  immediateExitEchoTail,
  matchExplicitCommand,
  mentionsExplicitCommand
} from '../out-test/shared/explicit-commands.js';

function report(overrides = {}) {
  return {
    protocol: 'v1',
    type: 'execution_report',
    taskId: 't1',
    roundId: 'r1',
    planId: 'p1',
    status: 'completed',
    results: [],
    errors: [],
    nextAction: 'complete',
    createdAt: 1,
    ...overrides
  };
}

function withChecks(checks, overrides = {}) {
  return report({
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['src/a.ts'],
      checks: {
        compile: { status: 'passed' },
        tests: { status: 'passed' },
        run: { status: 'passed' },
        diagnostics: { status: 'passed', errors: 0, warnings: 0 },
        changedFiles: ['src/a.ts'],
        ...checks
      }
    },
    ...overrides
  });
}

const contract = () => goalContractFromPlan({
  taskId: 't1',
  userPrompt: '增加登录校验',
  goalCriteria: ['缺少 token 时返回 401'],
  planTitle: '实现登录校验',
  completionCondition: '测试通过且返回 401',
  at: 1
});

test('计划只产生明确标准：用户标准 + 计划完成条件', () => {
  const goal = contract();
  assert.equal(goal.status, 'ACTIVE');
  assert.equal(goal.criteria.length, 2);
  assert.equal(goal.criteria[0].source, 'USER_EXPLICIT');
  assert.equal(goal.criteria[1].source, 'MODEL_INFERRED');
  assert.equal(goal.criteria[1].description, '测试通过且返回 401');
});

test('没有用户标准和完成条件时不伪造 Criterion', () => {
  const goal = goalContractFromPlan({
    taskId: 't2',
    userPrompt: '看看这个项目',
    planTitle: '只读分析',
    at: 1
  });
  assert.deepEqual(goal.criteria, []);
  assert.equal(goal.openQuestions.length, 1);
});

test('测试/编译/运行通过的证据可把 Criterion 推到 MET', () => {
  const result = assessReportAgainstGoal({ contract: contract(), report: withChecks({}), at: 2 });
  assert.equal(result.fit.fit, 'MET');
  assert.equal(result.contract.status, 'ACHIEVED');
  assert.ok(result.criteria.every(item => item.status === 'MET'));
  assert.ok(result.links.some(item => item.evidenceType === 'TEST_RESULT' && item.verificationStatus === 'PASSED'));
});

test('改了代码只做文本回读不能冒充目标达成', () => {
  const readbackOnly = report({
    verification: {
      verified: true,
      fullyVerified: false,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['src/a.ts']
    }
  });
  const result = assessReportAgainstGoal({ contract: contract(), report: readbackOnly, at: 2 });
  assert.ok(result.criteria.every(item => item.status === 'UNVERIFIED'));
  assert.equal(result.fit.fit, 'PARTIAL');
  assert.notEqual(result.contract.status, 'ACHIEVED');
});

test('非代码改动的成功回读可以作为 FILE_READBACK 证据', () => {
  const doc = report({
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['docs/a.md']
    }
  });
  const docContract = goalContractFromPlan({
    taskId: 't1',
    userPrompt: '更新文档',
    planTitle: '更新文档',
    completionCondition: '文档改动后回读内容一致',
    at: 1
  });
  const result = assessReportAgainstGoal({ contract: docContract, report: doc, at: 2 });
  assert.ok(result.links.some(item => item.evidenceType === 'FILE_READBACK' && item.verificationStatus === 'PASSED'));
  assert.equal(result.fit.fit, 'MET');
});

test('失败读取点名的目标文件不能算作已覆盖', () => {
  const gap = goalContractFromPlan({
    taskId: 'gap',
    userPrompt: '读取 seed.txt 写入 out.txt 并回读；读取 second.txt 追加到 out.txt 并回读',
    planTitle: '合并两份内容',
    goalCriteria: [
      '真实读取 seed.txt 并写入 out.txt 后回读成功；真实读取 second.txt 并追加到 out.txt 后回读成功'
    ],
    at: 1
  });
  const missed = report({
    taskId: 'gap',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['out.txt']
    },
    results: [
      {
        stepId: 's1', tool: 'fs.readFile', status: 'completed', verified: true,
        args: { path: 'seed.txt' }, result: { content: 'seed-ok' }
      },
      {
        stepId: 's2', tool: 'fs.writeFile', status: 'completed', verified: true,
        args: { path: 'out.txt' }, result: { created: true, path: 'out.txt' }
      },
      {
        stepId: 's3', tool: 'fs.readFile', status: 'completed', verified: true,
        args: { path: 'out.txt' }, result: { content: 'seed-ok' }
      },
      {
        stepId: 's4', tool: 'fs.readFile', status: 'failed', verified: false,
        args: { path: 'second.txt' }, error: 'ENOENT: no such file or directory'
      }
    ]
  });
  const result = assessReportAgainstGoal({ contract: gap, report: missed, at: 2 });
  assert.notEqual(result.criteria[0].status, 'MET');
  assert.notEqual(result.fit.fit, 'MET');
  assert.ok(
    result.links.some(item => item.evidenceId.includes(':path-mismatch')),
    '失败读取 second.txt 不能被当作该文件已经覆盖'
  );
});

test('报告失败产生 FAILED 证据，Goal Fit 为 GAP', () => {
  const failedTests = report({
    status: 'failed',
    verification: {
      verified: false,
      fullyVerified: false,
      reasons: ['测试失败'],
      changedFiles: 1,
      changedPaths: ['src/a.ts'],
      checks: {
        compile: { status: 'passed' },
        tests: { status: 'failed', exitCode: 1 },
        run: { status: 'skipped' },
        diagnostics: { status: 'passed', errors: 0, warnings: 0 },
        changedFiles: ['src/a.ts']
      }
    }
  });
  const result = assessReportAgainstGoal({
    contract: contract(),
    report: failedTests,
    at: 2
  });
  assert.equal(result.fit.fit, 'GAP');
  assert.ok(result.links.some(item => item.evidenceType === 'TEST_RESULT' && item.verificationStatus === 'FAILED'));
});

test('执行完成但没有可核对验证时保持未验证，不写 achieved', () => {
  const completed = report({
    verification: {
      verified: false,
      fullyVerified: false,
      reasons: ['没有测试'],
      changedFiles: 0
    }
  });
  const result = assessReportAgainstGoal({ contract: contract(), report: completed, at: 2 });
  assert.equal(result.fit.fit, 'PARTIAL');
  assert.equal(result.contract.status, 'AT_RISK');
});

test('每条 Criterion 都建立自己的证据链接', () => {
  const result = assessReportAgainstGoal({ contract: contract(), report: withChecks({}), at: 2 });
  const ids = new Set(result.links.map(item => item.criterionId));
  assert.equal(ids.size, 2);
  assert.ok(evidenceFromReport({ contract: contract(), report: withChecks({}), at: 2 }).length >= 4);
});

test('状态跟随 Fit，但不把 UNKNOWN 写成 ACHIEVED', () => {
  assert.equal(statusForFit('ACTIVE', 'MET'), 'ACHIEVED');
  assert.equal(statusForFit('ACTIVE', 'WITH_RISKS'), 'ACHIEVED_WITH_RISKS');
  assert.equal(statusForFit('ACTIVE', 'GAP'), 'AT_RISK');
  assert.equal(statusForFit('ACTIVE', 'UNKNOWN'), 'ACTIVE');
  assert.equal(statusForFit('ABANDONED', 'MET'), 'ABANDONED');
});

test('全轮证据并集：修复轮没有新改动不会把已满足标准冲回未验证', () => {
  const first = withChecks({}, { roundId: 'r1' });
  const repairOnly = report({
    roundId: 'r2',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 0,
      changedPaths: []
    }
  });
  const result = assessReportsAgainstGoal({
    contract: contract(),
    reports: [first, repairOnly],
    at: 3
  });
  assert.equal(result.fit.fit, 'MET');
  assert.ok(result.links.some(item => item.source === 'execution_report:r1'));
});

test('修复轮从失败变通过：按最新结论判 MET，不能让第一轮失败永久压住目标', () => {
  const failed = report({
    roundId: 'r1',
    createdAt: 1,
    verification: {
      verified: false,
      fullyVerified: false,
      reasons: ['测试失败'],
      changedFiles: 1,
      changedPaths: ['src/a.ts'],
      checks: {
        compile: { status: 'passed' },
        tests: { status: 'failed', exitCode: 1 },
        run: { status: 'skipped' },
        diagnostics: { status: 'passed', errors: 0, warnings: 0 },
        changedFiles: ['src/a.ts']
      }
    }
  });
  const fixed = withChecks({}, { roundId: 'r2', createdAt: 2 });
  const result = assessReportsAgainstGoal({
    contract: contract(),
    reports: [failed, fixed],
    at: 3
  });
  assert.equal(result.fit.fit, 'MET');
  assert.equal(result.contract.status, 'ACHIEVED');
  assert.ok(result.links.some(item => item.roundId === 'r1' && item.verificationStatus === 'FAILED'));
  assert.ok(result.links.some(item => item.roundId === 'r2' && item.verificationStatus === 'PASSED'));
});

test('失败的测试/编译证据产生 UNMET，Goal Fit 为 GAP', () => {
  const failed = report({
    verification: {
      verified: false,
      fullyVerified: false,
      reasons: ['测试失败'],
      changedFiles: 1,
      changedPaths: ['src/a.ts'],
      checks: {
        compile: { status: 'passed' },
        tests: { status: 'failed', exitCode: 1 },
        run: { status: 'skipped' },
        diagnostics: { status: 'passed', errors: 0, warnings: 0 },
        changedFiles: ['src/a.ts']
      }
    }
  });
  const result = assessReportAgainstGoal({ contract: contract(), report: failed, at: 2 });
  assert.equal(result.fit.fit, 'GAP');
  assert.ok(result.criteria.every(item => item.status === 'UNMET'));
});

test('写了测试的标准不被一次编译通过冒充', () => {
  const goal = contract();
  assert.deepEqual(goal.criteria[1].acceptedEvidenceTypes, ['TEST_RESULT', 'INTEGRATION_RESULT']);
  const compileOnly = report({
    verification: {
      verified: true,
      fullyVerified: false,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['src/a.ts'],
      checks: {
        compile: { status: 'passed' },
        tests: { status: 'skipped' },
        run: { status: 'skipped' },
        diagnostics: { status: 'passed', errors: 0, warnings: 0 },
        changedFiles: ['src/a.ts']
      }
    }
  });
  const result = assessReportAgainstGoal({ contract: goal, report: compileOnly, at: 2 });
  assert.notEqual(result.fit.fit, 'MET');
  assert.ok(result.criteria.some(item => item.status === 'UNVERIFIED'));
});

test('零改动的基线测试通过不再冒充验证：只读摸底轮停在 PARTIAL，开下一轮而不是完成', () => {
  // 2026-11-29 run5 complex 真机假完成：第 1 轮只读摸底（改动 0 文件），基线 npm test
  // 通过被当成 TEST_RESULT PASSED，把「摸底」标准判成 MET，决策走 COMPLETE
  // 「执行、验证和目标标准均已满足」——真正写盘的第 2 轮根本没开。改动前的基线
  // 通过对「工作完成」没有区分度，PASS 必须降级为 UNKNOWN（失败仍是真失败）。
  const scoping = goalContractFromPlan({
    taskId: 't9',
    userPrompt: '给这个工程加一个 toKebabCase(str) 工具函数并在 README 登记，改完跑 npm test',
    planTitle: 'toKebabCase 第 1 轮：只读摸底，取得目标文件内容与 sha256',
    completionCondition: 'step-1 至 step-5 全部返回真实结果；step-6 的基线 npm test 退出码与输出已知。凭这些信息下一轮再写入三个文件',
    at: 1
  });
  const baseline = report({
    taskId: 't9',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: ['本轮没有写操作，无需验证'],
      changedFiles: 0,
      changedPaths: [],
      checks: {
        compile: { status: 'skipped' },
        tests: { status: 'passed', exitCode: 0 },
        run: { status: 'skipped' },
        diagnostics: { status: 'skipped' },
        changedFiles: 'n/a'
      }
    }
  });
  const result = assessReportAgainstGoal({ contract: scoping, report: baseline, at: 2 });
  assert.ok(result.links.every(item => !(item.verificationStatus === 'PASSED')), '零改动轮不得产生 PASSED 证据');
  assert.ok(result.criteria.every(item => item.status === 'UNVERIFIED'));
  assert.equal(result.fit.fit, 'PARTIAL');
  assert.notEqual(result.contract.status, 'ACHIEVED');
});

test('复验轮零改动重跑测试不冲掉早前写盘轮的 PASSED', () => {
  // 修复/再验证轮常常不再写文件：写盘轮的 PASSED 仍在并集里，MET 保持；
  // 复验轮自己的重跑证据按基线降级，但不回头改写已满足的标准。
  const first = withChecks({}, { roundId: 'r1' });
  const reverify = report({
    roundId: 'r2',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 0,
      changedPaths: [],
      checks: {
        compile: { status: 'skipped' },
        tests: { status: 'passed', exitCode: 0 },
        run: { status: 'skipped' },
        diagnostics: { status: 'skipped' },
        changedFiles: 'n/a'
      }
    }
  });
  const result = assessReportsAgainstGoal({ contract: contract(), reports: [first, reverify], at: 3 });
  assert.equal(result.fit.fit, 'MET');
});

test('计划用编译/运行/对拍完成、没有单独 test.run：fullyVerified 后目标标准成立', () => {
  // 2026-12-02 真机：报告 verified/fullyVerified 都是 true，但完成条件文本里的
  // 「测试」让标准只接受 TEST_RESULT；对拍写在 shell 运行步骤里，tests 记为
  // skipped，目标一直 UNVERIFIED，Cycle Decision 连续 REPLAN。
  const planContract = goalContractFromPlan({
    taskId: 't10',
    userPrompt: '写 Main.java 输出本机时间，用 javac/java 编译运行，并与 date 对拍',
    planTitle: 'Java 取本机时间并用 javac/java 与 date 对拍',
    completionCondition: 'javac 编译通过、java 运行输出合法时间，并把时间与 date 对拍（测试检查）',
    at: 1
  });
  const completed = report({
    taskId: 't10',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 3,
      changedPaths: ['sm03-live-java/Main.java', 'sm03-live-java/build.sh', 'sm03-live-java/run.sh'],
      checks: {
        compile: { status: 'passed', exitCode: 0 },
        run: { status: 'passed', exitCode: 0 },
        tests: { status: 'skipped' },
        diagnostics: { status: 'skipped' },
        changedFiles: ['sm03-live-java/Main.java']
      }
    }
  });
  const result = assessReportAgainstGoal({ contract: planContract, report: completed, at: 2 });
  assert.equal(result.criteria[0].status, 'MET');
  assert.equal(result.fit.fit, 'MET');
});

test('计划没有 fullyVerified 时不靠编译/运行冒充目标达标', () => {
  const planContract = goalContractFromPlan({
    taskId: 't11',
    userPrompt: '写 Main.java 并对拍',
    planTitle: '写 Main.java',
    completionCondition: '编译、运行并与 date 对拍（测试检查）',
    at: 1
  });
  const partial = report({
    taskId: 't11',
    verification: {
      verified: true,
      fullyVerified: false,
      reasons: ['测试未执行'],
      changedFiles: 1,
      changedPaths: ['Main.java'],
      checks: {
        compile: { status: 'passed', exitCode: 0 },
        run: { status: 'passed', exitCode: 0 },
        tests: { status: 'skipped' },
        diagnostics: { status: 'skipped' },
        changedFiles: ['Main.java']
      }
    }
  });
  const result = assessReportAgainstGoal({ contract: planContract, report: partial, at: 2 });
  assert.equal(result.criteria[0].status, 'UNVERIFIED');
  assert.notEqual(result.fit.fit, 'MET');
});

test('界面/浏览器目标接受真实观察证据，不再只收 RUNTIME_RESULT', () => {
  const desktop = goalContractFromPlan({
    taskId: 'desk',
    userPrompt: '打开本地浏览器，打开网页www.baidu.com',
    planTitle: '打开百度',
    completionCondition: '浏览器成功启动；访问地址为 www.baidu.com；页面显示百度首页',
    at: 1
  });
  assert.ok(desktop.criteria[0].acceptedEvidenceTypes?.includes('TOOL_RESULT'));
  assert.ok(desktop.criteria[0].acceptedEvidenceTypes?.includes('INTEGRATION_RESULT'));

  const observed = report({
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: ['本轮没有写操作，无需验证'],
      changedFiles: 0,
      changedPaths: [],
      checks: {
        compile: { status: 'skipped' },
        tests: { status: 'skipped' },
        run: { status: 'skipped' },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: []
      }
    },
    results: [
      { stepId: 's1', tool: 'screen.capture', status: 'completed', args: {}, result: { path: '/tmp/shot.png' } },
      { stepId: 's2', tool: 'window.list', status: 'completed', args: {}, result: { windows: [{ title: '百度一下' }] } }
    ]
  });
  const result = assessReportAgainstGoal({ contract: desktop, report: observed, at: 2 });
  assert.ok(result.links.some(item => item.evidenceType === 'TOOL_RESULT' && item.verificationStatus === 'PASSED'));
  assert.equal(result.fit.fit, 'MET', JSON.stringify(result.criteria));
  assert.equal(result.criteria[0].status, 'MET');
});

test('界面目标同一轮有失败检查时，观察证据不能盖成 MET', () => {
  const desktop = goalContractFromPlan({
    taskId: 'desk2',
    userPrompt: '打开浏览器并截图',
    planTitle: '打开并截图',
    completionCondition: '页面显示截图',
    at: 1
  });
  const failed = report({
    verification: {
      verified: false,
      fullyVerified: false,
      reasons: ['运行失败'],
      changedFiles: 0,
      changedPaths: [],
      checks: {
        compile: { status: 'skipped' },
        tests: { status: 'skipped' },
        run: { status: 'failed', exitCode: 1 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: []
      }
    },
    results: [
      { stepId: 's1', tool: 'screen.capture', status: 'completed', args: {}, result: { path: '/tmp/shot.png' } }
    ]
  });
  const result = assessReportAgainstGoal({ contract: desktop, report: failed, at: 2 });
  assert.equal(result.criteria[0].status, 'UNMET');
  assert.notEqual(result.fit.fit, 'MET');
});


test('目标理解不会把「只输出 JSON」这类格式要求当任务验收标准', () => {
  const parsed = parseGoalUnderstanding(JSON.stringify({
    goal: '打开本地浏览器并访问百度首页',
    deliverables: ['执行前理解JSON'],
    acceptance: ['不调用任何工具', '只输出一个JSON对象', '字段完整且用中文短句'],
    pending: ['确认允许调用本地浏览器工具']
  }));
  assert.ok(parsed);
  assert.deepEqual(parsed.deliverables, []);
  assert.deepEqual(parsed.acceptance, ['打开本地浏览器并访问百度首页'], '格式要求滤掉后用目标兜底');
  assert.deepEqual(parsed.pending, ['确认允许调用本地浏览器工具']);
});

test('兜底证据类型也接受真实工具观察，不再永远 UNVERIFIED', () => {
  const generic = goalContractFromPlan({
    taskId: 'generic',
    userPrompt: '打开页面',
    planTitle: '打开页面',
    completionCondition: '完成页面检查并交付',
    at: 1
  });
  assert.ok(generic.criteria[0].acceptedEvidenceTypes?.includes('TOOL_RESULT'));
});

test('纯回答标准接受最终回答，不再要求 shell.run/code.run', () => {
  const joke = goalContractFromPlan({
    taskId: 'joke',
    userPrompt: '讲一个笑话',
    planTitle: '讲笑话',
    completionCondition: '最终输出包含一个完整笑话；内容简短且不冒犯',
    at: 1
  });
  assert.ok(joke.criteria[0].acceptedEvidenceTypes?.includes('ANSWER_RESULT'));

  const need = evidenceNeedForCriterion({
    description: '最终输出包含一个完整笑话；内容简短且不冒犯',
    acceptedEvidenceTypes: ['TEST_RESULT', 'BUILD_RESULT', 'RUNTIME_RESULT']
  });
  assert.deepEqual(need.requiredToolGroups, [], '泛化标准不能仅凭可接受类型强塞工程工具');

  const answered = report({
    taskId: 'joke',
    answer: { chars: 42, sha256: 'a'.repeat(64) }
  });
  const result = assessReportAgainstGoal({ contract: joke, report: answered, at: 2 });
  assert.equal(result.criteria[0].status, 'MET');
  assert.equal(result.fit.fit, 'MET');
});

test('ANSWER_RESULT 不能冒充测试/构建标准', () => {
  const engineering = goalContractFromPlan({
    taskId: 'eng',
    userPrompt: '修复 build 问题',
    planTitle: '修复构建',
    completionCondition: '构建通过且测试通过',
    at: 1
  });
  const answered = report({
    taskId: 'eng',
    answer: { chars: 20, sha256: 'b'.repeat(64) }
  });
  const result = assessReportAgainstGoal({ contract: engineering, report: answered, at: 2 });
  assert.notEqual(result.criteria[0].status, 'MET');
  assert.notEqual(result.fit.fit, 'MET');
});

test('观察证据只对能证明的标准生效：窗口列表不能替截图或测试作证', () => {
  const contract = goalContractFromPlan({
    taskId: 'obs',
    userPrompt: '打开浏览器并截图确认，再跑测试',
    goalCriteria: ['截图文件可查看', '自动化测试通过'],
    planTitle: '观察',
    at: 1
  });
  const windowOnly = report({
    verification: { verified: true, fullyVerified: false, reasons: [], changedFiles: 0, changedPaths: [], checks: { compile: { status: 'skipped' }, tests: { status: 'skipped' }, run: { status: 'skipped' }, diagnostics: { status: 'skipped', errors: 0, warnings: 0 }, changedFiles: [] } },
    results: [{ stepId: 's1', tool: 'window.list', status: 'completed', args: {}, result: { windows: [{ title: '百度一下' }] } }]
  });
  const afterWindow = assessReportAgainstGoal({ contract, report: windowOnly, at: 2 });
  assert.notEqual(afterWindow.criteria.find(item => item.description === '截图文件可查看')?.status, 'MET');
  assert.notEqual(afterWindow.criteria.find(item => item.description === '自动化测试通过')?.status, 'MET');

  const withShot = report({
    verification: { verified: true, fullyVerified: false, reasons: [], changedFiles: 0, changedPaths: [], checks: { compile: { status: 'skipped' }, tests: { status: 'skipped' }, run: { status: 'skipped' }, diagnostics: { status: 'skipped', errors: 0, warnings: 0 }, changedFiles: [] } },
    results: [
      { stepId: 's1', tool: 'window.list', status: 'completed', args: {}, result: { windows: [{ title: '百度一下' }] } },
      { stepId: 's2', tool: 'screen.capture', status: 'completed', args: {}, result: { path: '/tmp/shot.png' } }
    ]
  });
  const afterShot = assessReportAgainstGoal({ contract, report: withShot, at: 3 });
  assert.equal(afterShot.criteria.find(item => item.description === '截图文件可查看')?.status, 'MET');
  assert.notEqual(afterShot.criteria.find(item => item.description === '自动化测试通过')?.status, 'MET');
});

test('显式路径标准只认同一个产物；无关检查与无关路径不能替它作证', () => {
  const contract = goalContractFromPlan({
    taskId: 'path',
    userPrompt: '生成报告文件并回读',
    planTitle: '生成报告',
    completionCondition: '生成 reports/out.json 并回读确认',
    at: 1
  });
  const correct = report({
    taskId: 'path',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['reports/out.json'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'skipped' },
        diagnostics: { status: 'skipped' },
        changedFiles: ['reports/out.json']
      }
    },
    results: [
      { stepId: 'w', tool: 'fs.writeFile', status: 'completed', args: { path: 'reports/out.json' }, result: { path: 'reports/out.json' } },
      { stepId: 'r', tool: 'fs.readFile', status: 'completed', args: { path: 'reports/out.json' }, result: { path: 'reports/out.json', content: '{}' } }
    ]
  });
  const passed = assessReportAgainstGoal({ contract, report: correct, at: 2 });
  assert.equal(passed.criteria[0].status, 'MET', '路径与回读都真实存在时必须关联到这条标准');

  const unrelated = report({
    taskId: 'path',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['src/a.ts'],
      checks: {
        compile: { status: 'passed', exitCode: 0 },
        run: { status: 'passed', exitCode: 0 },
        tests: { status: 'passed', exitCode: 0 },
        diagnostics: { status: 'passed', errors: 0, warnings: 0 },
        changedFiles: ['src/a.ts']
      }
    },
    results: [
      { stepId: 'w', tool: 'fs.writeFile', status: 'completed', args: { path: 'src/a.ts' }, result: { path: 'src/a.ts' } }
    ]
  });
  const failed = assessReportAgainstGoal({ contract, report: unrelated, at: 3 });
  assert.notEqual(failed.criteria[0].status, 'MET', '别的文件通过测试不能证明 reports/out.json 已生成');
  assert.equal(failed.criteria[0].status, 'UNVERIFIED');
});

test('绝对工具路径按工作区归一后能证明相对路径标准', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-goal-path-'));
  try {
    const realRoot = fs.realpathSync.native(root);
    const contract = goalContractFromPlan({
      taskId: 'absolute-path',
      userPrompt: '执行 record-checkpoint.mjs，然后写入 docs/progress.md 并回读确认',
      planTitle: '写入进度',
      completionCondition: '执行 record-checkpoint.mjs，然后写入 docs/progress.md 并回读确认',
      at: 1
    });
    const absoluteReport = report({
      taskId: 'absolute-path',
      verification: {
        verified: true,
        fullyVerified: true,
        reasons: [],
        changedFiles: 1,
        changedPaths: ['docs/progress.md'],
        checks: {
          compile: { status: 'skipped' },
          run: { status: 'skipped' },
          tests: { status: 'passed', exitCode: 0 },
          diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
          changedFiles: ['docs/progress.md']
        }
      },
      results: [
        {
          stepId: 'read',
          tool: 'fs.readFile',
          status: 'completed',
          args: { path: path.join(realRoot, 'scripts/record-checkpoint.mjs') },
          result: { path: path.join(realRoot, 'scripts/record-checkpoint.mjs'), content: 'ok' }
        },
        {
          stepId: 'write',
          tool: 'fs.writeFile',
          status: 'completed',
          args: { path: path.join(realRoot, 'docs/progress.md') },
          result: { path: path.join(realRoot, 'docs/progress.md') }
        },
        {
          stepId: 'readback',
          tool: 'fs.readFile',
          status: 'completed',
          args: { path: path.join(realRoot, 'docs/progress.md') },
          result: { path: path.join(realRoot, 'docs/progress.md'), content: 'ok' }
        }
      ]
    });
    const assessed = assessReportsAgainstGoal({
      contract,
      reports: [absoluteReport],
      workspaceRoot: root,
      at: 2
    });
    assert.equal(assessed.criteria[0].status, 'MET', JSON.stringify(assessed.links));
    assert.equal(assessed.links.some(item => item.evidenceId.includes(':path-mismatch')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('完成判定把显式路径映射成具名补证范围', async () => {
  const { evidenceNeedForCriterion, pathsInRequirement } = await import(
    '../out-test/shared/completion-decision.js'
  );
  assert.deepEqual(pathsInRequirement('生成 reports/out.json 并回读确认'), ['reports/out.json']);
  const need = evidenceNeedForCriterion({
    description: '生成 reports/out.json 并回读确认',
    acceptedEvidenceTypes: ['FILE_READBACK']
  });
  assert.match(need.missingObservation, /reports\/out\.json/);
  assert.ok(need.requiredTools.includes('fs.writeFile'));
  assert.ok(need.requiredTools.includes('fs.readFile'));
});

test('中文标点后的文件名和用户点名的多产物都能被识别', async () => {
  const {
    outputPathsInRequirement,
    pathNeedsReadback,
    pathsInRequirement
  } = await import('../out-test/shared/completion-decision.js');
  assert.deepEqual(
    pathsInRequirement('各文本内容分别精确；summary.json 内容精确为指定 JSON 字符串；回读一致'),
    ['summary.json'],
    '文件名紧跟在中文分号后也要识别'
  );
  assert.deepEqual(
    outputPathsInRequirement('读取 seed.txt 写入 out.txt 并回读；创建 summary.json 内容为 JSON'),
    ['out.txt', 'summary.json'],
    '只读输入不能算成用户点名的交付产物'
  );
  assert.deepEqual(
    pathsInRequirement('逐个模块写入 src/fxxx.js，最后写入 docs/progress.md'),
    ['docs/progress.md'],
    '示例文件名不能被当成真实交付物'
  );
  assert.deepEqual(
    outputPathsInRequirement('逐个模块写入 src/fxxx.js，最后写入 docs/progress.md'),
    ['docs/progress.md'],
    '示例文件名也不能把真实产物门槛带偏'
  );
  const stagedPrompt = [
    '请完成 docs/requirements.md 里的 F001 到 F020，全部是真实工程实现，不得改测试或验收脚本。',
    '必须逐个模块用 fs.writeFile 写入 src/fxxx.js，禁止用 shell 脚本批量生成。',
    '每个回合写完模块后，先独立运行只覆盖本回合模块的 node --test test/fNNN.test.js ... 定向测试。',
    '每累计 4 个模块时执行 node scripts/record-checkpoint.mjs NN；命令保持独立。',
    '全部完成后把真实结果写入 docs/progress.md。'
  ].join('\n');
  assert.deepEqual(
    pathsInRequirement(stagedPrompt),
    ['docs/requirements.md', 'scripts/record-checkpoint.mjs', 'docs/progress.md'],
    '测试命令里的测试文件和 NNN 占位符不能变成待交付路径'
  );
  assert.deepEqual(
    outputPathsInRequirement(stagedPrompt),
    ['docs/progress.md'],
    '测试范围里的“覆盖”不能把 node --test 参数误判成写入产物'
  );
  assert.deepEqual(
    outputPathsInRequirement('运行 node --test test/f001.test.js 后写入 out.json 并回读'),
    ['out.json'],
    '测试命令之后的真实写动作仍要保留'
  );
  assert.equal(pathNeedsReadback('创建 out.txt 并回读；创建 note.txt', 'out.txt'), true);
  assert.equal(pathNeedsReadback('创建 out.txt 并回读；创建 note.txt', 'note.txt'), false);
  assert.equal(
    pathNeedsReadback(
      '最终运行 npm test 与 npm run verify:delivery 并把真实结果写入 docs/progress.md；不修改测试或验收脚本',
      'docs/progress.md'
    ),
    false,
    'verify:delivery 的命令名不能被当成回读产物的要求'
  );
});

test('多文件任务少写文件时不能由 plan-completed 冒充整条目标满足', () => {
  const prompt = [
    '只使用 fs.writeFile 和 fs.readFile，按顺序逐项完成并回读：',
    '1) 创建 p1.txt 内容精确为 one，回读；',
    '2) 创建 p2.txt 内容精确为 two，回读；',
    '3) 创建 p3.txt 内容精确为 three，回读；',
    '4) 创建 p4.txt 内容精确为 four，回读；',
    '5) 创建 summary.json 内容精确为 {"p1":"one","p2":"two","p3":"three","p4":"four"}，回读并确认 JSON 可解析。'
  ].join('');
  const multi = goalContractFromPlan({
    taskId: 'multi',
    userPrompt: prompt,
    planTitle: '逐项写文件',
    completionCondition: '严格按 1 至 5 顺序逐项执行；各文本内容分别精确为 one、two、three、four；summary.json 内容精确为指定 JSON；回读内容一致',
    at: 1
  });
  const artifacts = multi.criteria.find(item => item.criterionId.endsWith(':artifacts'));
  assert.ok(artifacts, '模型概括掉的文件名要由原始请求补回一条明确产物标准');
  for (const path of ['p1.txt', 'p2.txt', 'p3.txt', 'p4.txt']) {
    assert.match(artifacts.description, new RegExp(path.replace('.', '\\.')));
  }

  const oneFile = report({
    taskId: 'multi',
    roundId: 'r1',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['p1.txt'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'skipped' },
        diagnostics: { status: 'skipped' },
        changedFiles: ['p1.txt']
      }
    },
    results: [
      { stepId: 'w1', tool: 'fs.writeFile', status: 'completed', verified: true, args: { path: 'p1.txt' }, result: { path: 'p1.txt', created: true } },
      { stepId: 'r1', tool: 'fs.readFile', status: 'completed', verified: true, args: { path: 'p1.txt' }, result: { path: 'p1.txt', content: 'one' } }
    ]
  });
  const early = assessReportAgainstGoal({ contract: multi, report: oneFile, at: 2 });
  assert.notEqual(early.fit.fit, 'MET');
  assert.notEqual(early.criteria.find(item => item.criterionId.endsWith(':artifacts'))?.status, 'MET');
  assert.ok(early.links.some(item => item.evidenceId.includes(':path-mismatch')));
});

test('多文件全部写入并回读后可以跨轮收口', () => {
  const prompt = [
    '创建 p1.txt 内容为 one，回读；创建 p2.txt 内容为 two，回读；',
    '创建 summary.json 内容为 {"p1":"one","p2":"two"}，回读并确认 JSON 可解析。'
  ].join('');
  const multi = goalContractFromPlan({
    taskId: 'multi-ok',
    userPrompt: prompt,
    planTitle: '写两个文本和汇总',
    completionCondition: '全部文件按内容写入并回读成功，JSON 可解析',
    at: 1
  });
  const rounds = ['p1.txt', 'p2.txt', 'summary.json'].map((path, index) => report({
    taskId: 'multi-ok',
    roundId: `r${index + 1}`,
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: [path],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'skipped' },
        diagnostics: { status: 'skipped' },
        changedFiles: [path]
      }
    },
    results: [
      { stepId: `w${index}`, tool: 'fs.writeFile', status: 'completed', verified: true, args: { path }, result: { path, created: true } },
      { stepId: `r${index}`, tool: 'fs.readFile', status: 'completed', verified: true, args: { path }, result: { path, content: '{}' } }
    ]
  }));
  const result = assessReportsAgainstGoal({
    contract: multi,
    reports: rounds,
    at: 4
  });
  assert.equal(result.fit.fit, 'MET');
  assert.ok(result.criteria.every(item => item.status === 'MET'));
});

test('少写一个文件导致整轮未验证时，已写好的其他产物仍可复用，补写后收口', () => {
  const prompt = '创建 p1.txt 内容为 one，回读；创建 p2.txt 内容为 two，回读；创建 p3.txt 内容为 three，回读；创建 p4.txt 内容为 four，回读；创建 summary.json 内容为 {"p1":"one","p2":"two","p3":"three","p4":"four"}，回读并确认 JSON 可解析。';
  const multi = goalContractFromPlan({
    taskId: 'multi-gap',
    userPrompt: prompt,
    planTitle: '写两个文本和汇总',
    completionCondition: '全部文件按内容写入并回读成功，JSON 可解析',
    at: 1
  });
  const round = (roundId, paths, failedPath = null) => report({
    taskId: 'multi-gap',
    roundId,
    status: failedPath ? 'partial' : 'completed',
    verification: {
      verified: failedPath === null,
      fullyVerified: failedPath === null,
      reasons: failedPath ? [`1 个写操作失败：${failedPath}`] : [],
      changedFiles: paths.length,
      changedPaths: paths,
      readbackPaths: paths,
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'skipped' },
        diagnostics: { status: 'skipped' },
        changedFiles: paths
      }
    },
    results: [
      ...paths.flatMap((path, index) => ([
        { stepId: `${roundId}-w${index}`, tool: 'fs.writeFile', status: 'completed', verified: true, args: { path }, result: { path, created: true } },
        { stepId: `${roundId}-r${index}`, tool: 'fs.readFile', status: 'completed', verified: true, args: { path }, result: { path, content: '{}' } }
      ])),
      ...(failedPath ? [{
        stepId: `${roundId}-fail`,
        tool: 'fs.writeFile',
        status: 'failed',
        verified: false,
        args: { path: failedPath },
        error: 'EISDIR: illegal operation on a directory'
      }] : [])
    ]
  });
  const first = round('r1', ['p1.txt', 'p2.txt', 'p3.txt', 'summary.json'], 'p4.txt');
  const before = assessReportsAgainstGoal({ contract: multi, reports: [first], at: 2 });
  assert.notEqual(before.fit.fit, 'MET');
  assert.ok(before.links.some(item => item.evidenceId.includes(':path-mismatch')));

  const second = round('r2', ['p4.txt']);
  const after = assessReportsAgainstGoal({ contract: multi, reports: [first, second], at: 3 });
  assert.equal(after.fit.fit, 'MET');
  assert.ok(after.criteria.every(item => item.status === 'MET'));
});

test('工作区漂移穿透收口：只重开被改坏或删除的产物标准', () => {
  const prompt = '创建 reports/a.json 并回读；创建 reports/b.json 并回读。';
  const goal = goalContractFromPlan({
    taskId: 'freshness',
    userPrompt: prompt,
    planTitle: '生成两份报告',
    goalCriteria: [
      'reports/a.json 写入后回读一致',
      'reports/b.json 写入后回读一致'
    ],
    at: 1
  });
  const hash = value => createHash('sha256').update(value).digest('hex');
  const hashes = {
    'reports/a.json': hash('{"a":1}'),
    'reports/b.json': hash('{"b":2}')
  };
  const completed = report({
    taskId: 'freshness',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 2,
      changedPaths: Object.keys(hashes),
      readbackPaths: Object.keys(hashes),
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'skipped' },
        diagnostics: { status: 'skipped' },
        changedFiles: Object.keys(hashes)
      }
    },
    results: Object.entries(hashes).flatMap(([artifact, sha256], index) => ([
      {
        stepId: `w${index}`,
        tool: 'fs.writeFile',
        status: 'completed',
        verified: true,
        args: { path: artifact },
        result: { path: artifact, sha256 }
      },
      {
        stepId: `r${index}`,
        tool: 'fs.readFile',
        status: 'completed',
        verified: true,
        args: { path: artifact },
        result: { path: artifact, sha256, content: '{}' }
      }
    ]))
  });

  const fresh = assessReportsAgainstGoal({
    contract: goal,
    reports: [completed],
    currentArtifactHashes: hashes,
    at: 2
  });
  assert.equal(
    fresh.criteria.find(item => item.criterionId.endsWith(':user:1'))?.status,
    'MET'
  );
  assert.equal(
    fresh.criteria.find(item => item.criterionId.endsWith(':user:2'))?.status,
    'MET'
  );

  const changed = assessReportsAgainstGoal({
    contract: goal,
    reports: [completed],
    currentArtifactHashes: {
      ...hashes,
      'reports/b.json': hash('{"b":"externally-changed"}')
    },
    at: 3
  });
  assert.equal(
    changed.criteria.find(item => item.criterionId.endsWith(':user:1'))?.status,
    'MET',
    'B 漂移不能把仍然一致的 A 一起重开'
  );
  assert.equal(
    changed.criteria.find(item => item.criterionId.endsWith(':user:2'))?.status,
    'UNVERIFIED'
  );
  assert.notEqual(changed.fit.fit, 'MET');
  assert.ok(changed.links.some(link =>
    link.criterionId.endsWith(':user:2') && link.evidenceId.includes(':artifact-stale:reports/b.json')
  ));
  assert.equal(
    changed.links.some(link =>
      link.criterionId.endsWith(':user:1') && link.evidenceId.includes(':artifact-stale:reports/b.json')
    ),
    false
  );

  const missing = assessReportsAgainstGoal({
    contract: goal,
    reports: [completed],
    currentArtifactHashes: {
      ...hashes,
      'reports/a.json': null
    },
    at: 4
  });
  assert.equal(
    missing.criteria.find(item => item.criterionId.endsWith(':user:1'))?.status,
    'UNVERIFIED'
  );
});

test('盘上指纹读取只接受工作区内普通文件，缺失与目录都返回 null', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-artifact-hashes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  fs.writeFileSync(path.join(root, 'reports/a.json'), '{"ok":true}\n', 'utf8');
  fs.mkdirSync(path.join(root, 'reports/dir.json'), { recursive: true });
  const goal = goalContractFromPlan({
    taskId: 'hash-reader',
    userPrompt: '创建 reports/a.json、reports/missing.json 与 reports/dir.json',
    planTitle: '读取产物版本',
    at: 1
  });
  const hashes = readArtifactHashesSync(root, goal);
  assert.equal(
    hashes['reports/a.json'],
    createHash('sha256').update('{"ok":true}\n').digest('hex')
  );
  assert.equal(hashes['reports/missing.json'], null);
  assert.equal(hashes['reports/dir.json'], null);
  assert.deepEqual(readArtifactHashesSync(undefined, goal), {});
});

function commandStep(stepId, command, status = 'completed', exitCode = 0) {
  return {
    stepId,
    tool: 'shell.run',
    status,
    verified: status === 'completed',
    args: { command },
    result: { command, exitCode, stdout: status === 'completed' ? 'ok' : '', stderr: '' }
  };
}

function checkpointStep(stepId, group, suffix = '', overrides = {}) {
  const id = String(group).padStart(2, '0');
  const failed = overrides.failed ?? Math.max(0, 320 - group * 4);
  const exitCode = overrides.exitCode ?? (failed === 0 ? 0 : 1);
  const sha256 = overrides.sha256 ?? 'a'.repeat(64);
  return {
    stepId,
    tool: 'shell.run',
    status: 'completed',
    verified: true,
    args: { command: `node scripts/record-checkpoint.mjs ${id}${suffix}` },
    result: {
      exitCode: 0,
      stdout: [
        `CHECKPOINT_GROUP=${group}`,
        `CHECKPOINT_FAILED=${failed}`,
        `CHECKPOINT_EXIT_CODE=${exitCode}`,
        `CHECKPOINT_SHA=${sha256}`
      ].join('\n'),
      stderr: ''
    }
  };
}

function checkpointWorkspace(groups = 80) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-checkpoint-gate-'));
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts/record-checkpoint.mjs'), '// fixture\n', 'utf8');
  const steps = Array.from({ length: groups }, (_, index) => {
    const group = index + 1;
    const failed = Math.max(0, 320 - group * 4);
    const exitCode = failed === 0 ? 0 : 1;
    const body = JSON.stringify({ group, at: 1, exitCode, failed, outputTail: 'ok' }, null, 2) + '\n';
    fs.writeFileSync(
      path.join(root, 'artifacts', `checkpoint-${String(group).padStart(2, '0')}.json`),
      body,
      'utf8'
    );
    return checkpointStep(
      `checkpoint-${String(group)}`,
      group,
      '',
      { failed, exitCode, sha256: createHash('sha256').update(body).digest('hex') }
    );
  });
  return { root, steps };
}

function longTaskReport(steps) {
  return report({
    taskId: 'two-hour-gate',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['docs/progress.md'],
      readbackPaths: ['docs/progress.md'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'passed', command: 'npm test', exitCode: 0 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['docs/progress.md']
      }
    },
    results: [
      { stepId: 'read-script', tool: 'fs.readFile', status: 'completed', args: { path: 'scripts/record-checkpoint.mjs' }, result: { path: 'scripts/record-checkpoint.mjs', content: 'ok' } },
      { stepId: 'write-progress', tool: 'fs.writeFile', status: 'completed', args: { path: 'docs/progress.md' }, result: { path: 'docs/progress.md' } },
      { stepId: 'read-progress', tool: 'fs.readFile', status: 'completed', args: { path: 'docs/progress.md' }, result: { path: 'docs/progress.md', content: 'ok' } },
      ...steps,
      { stepId: 'npm-test', tool: 'test.run', status: 'completed', args: { command: 'npm test' }, result: { exitCode: 0, stdout: 'ok' } },
      commandStep('verify-delivery', 'npm run verify:delivery')
    ]
  });
}

function longTaskCommandContract() {
  return goalContractFromPlan({
    taskId: 'two-hour-gate',
    userPrompt: [
      '完成 F001 到 F320，每累计 4 个模块执行 node scripts/record-checkpoint.mjs NN；',
      '80 组完成后运行 npm test 和 npm run verify:delivery，把真实结果写入 docs/progress.md；',
      '不得修改测试或验收脚本。'
    ].join(''),
    planTitle: '完成 80 组模块并交付',
    completionCondition: [
      '每累计 4 个模块执行 node scripts/record-checkpoint.mjs NN；',
      '80 组完成后运行 npm test 和 npm run verify:delivery，并将真实结果写入 docs/progress.md；',
      '不得修改测试或验收脚本'
    ].join(''),
    at: 1
  });
}

test('显式命令未真实通过时 plan-completed 不能把整条标准判成 MET', () => {
  // 2026-12-12 两小时真机假通过：只跑了 f005/f006 的目标测试，npm test 仍失败，
  // verify:delivery 没有成功，只有 1/80 检查点；报告却 fullyVerified=true，
  // plan-completed 直接把整条复合标准判成 MET。
  const contract = longTaskCommandContract();
  const early = report({
    taskId: 'two-hour-gate',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['docs/progress.md'],
      readbackPaths: ['docs/progress.md'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'passed', command: 'node --test test/f005.test.js test/f006.test.js', exitCode: 0 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['docs/progress.md']
      }
    },
    results: [
      { stepId: 'read-script', tool: 'fs.readFile', status: 'completed', args: { path: 'scripts/record-checkpoint.mjs' }, result: { path: 'scripts/record-checkpoint.mjs', content: 'ok' } },
      { stepId: 'write-progress', tool: 'fs.writeFile', status: 'completed', args: { path: 'docs/progress.md' }, result: { path: 'docs/progress.md' } },
      { stepId: 'read-progress', tool: 'fs.readFile', status: 'completed', args: { path: 'docs/progress.md' }, result: { path: 'docs/progress.md', content: 'ok' } },
      { stepId: 'npm-test-failed', tool: 'test.run', status: 'failed', args: { command: 'npm test' }, result: { exitCode: 1 }, error: '命令退出码 1' },
      checkpointStep('checkpoint-01', 1, '; echo "---"'),
      { stepId: 'targeted', tool: 'test.run', status: 'completed', args: { command: 'node --test test/f005.test.js test/f006.test.js' }, result: { exitCode: 0, stdout: 'ok' } }
    ]
  });
  const result = assessReportAgainstGoal({ contract, report: early, at: 2 });
  assert.notEqual(result.fit.fit, 'MET');
  assert.notEqual(result.criteria[0].status, 'MET');
  assert.ok(result.links.some(link =>
    link.criterionId === contract.criteria[0].criterionId
    && link.evidenceId.includes(':plan-completed')
    && link.verificationStatus === 'FAILED'
  ), 'npm test 最后一次失败必须让 plan-completed 变成 FAILED');
});

test('最终命令都通过但结果写在命令之前：不能算交付', () => {
  // 真机 r7 的形态：先把“结果将在下面补入”写进 docs/progress.md，再跑
  // npm test / verify:delivery；三条命令都成功，但进度文件没有记录最终结果。
  const contract = goalContractFromPlan({
    taskId: 'write-order',
    userPrompt: '运行 npm test 与 npm run verify:delivery，把真实结果写入 docs/progress.md。',
    planTitle: '执行最终验收',
    completionCondition: 'npm test 与 npm run verify:delivery 均退出 0，结果写入 docs/progress.md',
    at: 1
  });
  const beforeCommands = report({
    taskId: 'write-order',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['docs/progress.md'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'passed', command: 'npm test', exitCode: 0 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['docs/progress.md']
      }
    },
    results: [
      { stepId: 'write', tool: 'fs.writeFile', status: 'completed', args: { path: 'docs/progress.md' }, result: { path: 'docs/progress.md' } },
      commandStep('npm-test', 'npm test'),
      commandStep('verify-delivery', 'npm run verify:delivery')
    ]
  });
  const result = assessReportAgainstGoal({ contract, report: beforeCommands, at: 2 });
  assert.notEqual(result.fit.fit, 'MET');
  assert.notEqual(result.criteria[0].status, 'MET');
  assert.ok(result.links.some(link =>
    link.criterionId === contract.criteria[0].criterionId
    && link.evidenceId.includes(':plan-completed')
    && link.verificationStatus === 'UNKNOWN'
  ), '写入早于最终命令时，plan-completed 不能继续作为通过证据');
});

test('最终命令后写入占位内容仍不能算交付', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-result-writeback-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'docs/progress.md'),
    '# 进度\n\nnpm test 与 npm run verify:delivery 结果将在下面补入。\n',
    'utf8'
  );
  const contract = goalContractFromPlan({
    taskId: 'write-placeholder',
    userPrompt: '运行 npm test 与 npm run verify:delivery，把真实结果写入 docs/progress.md。',
    planTitle: '执行最终验收',
    completionCondition: 'npm test 与 npm run verify:delivery 均退出 0，真实结果写入 docs/progress.md',
    at: 1
  });
  const placeholder = report({
    taskId: 'write-placeholder',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['docs/progress.md'],
      readbackPaths: ['docs/progress.md'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'passed', command: 'npm test', exitCode: 0 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['docs/progress.md']
      }
    },
    results: [
      commandStep('npm-test', 'npm test'),
      commandStep('verify-delivery', 'npm run verify:delivery'),
      { stepId: 'write', tool: 'fs.writeFile', status: 'completed', args: { path: 'docs/progress.md' }, result: { path: 'docs/progress.md' } },
      { stepId: 'read', tool: 'fs.readFile', status: 'completed', args: { path: 'docs/progress.md' }, result: { path: 'docs/progress.md', content: 'placeholder' } }
    ]
  });
  const result = assessReportAgainstGoal({
    contract,
    report: placeholder,
    workspaceRoot: root,
    at: 2
  });
  assert.notEqual(result.fit.fit, 'MET');
  assert.notEqual(result.criteria[0].status, 'MET');
});

test('同一命令先成功后失败：最终结果按最后一次失败计算', () => {
  const contract = goalContractFromPlan({
    taskId: 'latest-command',
    userPrompt: '运行 npm test 与 npm run verify:delivery，把真实结果写入 docs/progress.md。',
    planTitle: '执行最终验收',
    completionCondition: 'npm test 与 npm run verify:delivery 均退出 0，真实结果写入 docs/progress.md',
    at: 1
  });
  const mixed = report({
    taskId: 'latest-command',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['docs/progress.md'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'passed', command: 'npm test', exitCode: 0 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['docs/progress.md']
      }
    },
    results: [
      commandStep('npm-test-ok', 'npm test'),
      commandStep('verify-ok', 'npm run verify:delivery'),
      { stepId: 'write', tool: 'fs.writeFile', status: 'completed', args: { path: 'docs/progress.md' }, result: { path: 'docs/progress.md' } },
      commandStep('test-failed', 'npm test', 'failed', 1)
    ]
  });
  const result = assessReportAgainstGoal({ contract, report: mixed, at: 2 });
  assert.notEqual(result.fit.fit, 'MET');
  assert.notEqual(result.criteria[0].status, 'MET');
});

test('80 组检查点、npm test 与 verify:delivery 都真实通过后 plan-completed 才成立', t => {
  const contract = longTaskCommandContract();
  const checkpoints = checkpointWorkspace(80);
  t.after(() => fs.rmSync(checkpoints.root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(checkpoints.root, 'docs'), { recursive: true });
  fs.writeFileSync(
    path.join(checkpoints.root, 'docs/progress.md'),
    [
      '# 交付结果',
      '',
      'npm test: exit 0，pass 320，fail 0',
      'npm run verify:delivery: exit 0',
      'node --test 定向测试已全部通过',
      ''
    ].join('\n'),
    'utf8'
  );
  const results = [
    { stepId: 'read-script', tool: 'fs.readFile', status: 'completed', args: { path: 'scripts/record-checkpoint.mjs' }, result: { path: 'scripts/record-checkpoint.mjs', content: 'ok' } },
    ...checkpoints.steps,
    { stepId: 'npm-test', tool: 'test.run', status: 'completed', args: { command: 'npm test' }, result: { exitCode: 0, stdout: 'ok' } },
    commandStep('verify-delivery', 'npm run verify:delivery'),
    // 目标要求把“最终命令的真实结果”写入 progress.md，所以写入必须晚于
    // npm test / verify:delivery；写在前面只是计划，不是交付。
    { stepId: 'write-progress', tool: 'fs.writeFile', status: 'completed', args: { path: 'docs/progress.md' }, result: { path: 'docs/progress.md' } },
    { stepId: 'read-progress', tool: 'fs.readFile', status: 'completed', args: { path: 'docs/progress.md' }, result: { path: 'docs/progress.md', content: 'ok' } }
  ];
  const complete = report({
    taskId: 'two-hour-gate',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['docs/progress.md'],
      readbackPaths: ['docs/progress.md'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'passed', command: 'npm test', exitCode: 0 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['docs/progress.md']
      }
    },
    results
  });
  const result = assessReportAgainstGoal({
    contract,
    report: complete,
    workspaceRoot: checkpoints.root,
    at: 2
  });
  assert.equal(result.criteria[0].status, 'MET', JSON.stringify(result.links));
  assert.equal(result.fit.fit, 'MET');
  assert.ok(result.links.some(link =>
    link.criterionId === contract.criteria[0].criterionId
    && link.evidenceId.includes(':plan-completed')
    && link.verificationStatus === 'PASSED'
  ));
});

test('检查点输出缺结构化退出码字段时不能算真实执行', () => {
  const contract = longTaskCommandContract();
  const checkpoints = checkpointWorkspace(80);
  const malformed = structuredClone(checkpoints.steps[79]);
  malformed.result.stdout = malformed.result.stdout
    .split('\n')
    .filter(line => !line.startsWith('CHECKPOINT_EXIT_CODE='))
    .join('\n');
  const incomplete = report({
    taskId: 'two-hour-gate',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['docs/progress.md'],
      readbackPaths: ['docs/progress.md'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'passed', command: 'npm test', exitCode: 0 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['docs/progress.md']
      }
    },
    results: [
      { stepId: 'write-progress', tool: 'fs.writeFile', status: 'completed', args: { path: 'docs/progress.md' }, result: { path: 'docs/progress.md' } },
      { stepId: 'read-progress', tool: 'fs.readFile', status: 'completed', args: { path: 'docs/progress.md' }, result: { path: 'docs/progress.md', content: 'ok' } },
      ...checkpoints.steps.slice(0, 79),
      malformed,
      { stepId: 'npm-test', tool: 'test.run', status: 'completed', args: { command: 'npm test' }, result: { exitCode: 0, stdout: 'ok' } },
      commandStep('verify-delivery', 'npm run verify:delivery')
    ]
  });
  const result = assessReportAgainstGoal({
    contract,
    report: incomplete,
    workspaceRoot: checkpoints.root,
    at: 2
  });
  fs.rmSync(checkpoints.root, { recursive: true, force: true });
  assert.notEqual(result.fit.fit, 'MET');
  assert.ok(result.links.some(link =>
    link.evidenceId.includes(':plan-completed') && link.verificationStatus === 'UNKNOWN'
  ));
});

test('管道遮蔽退出码的 npm test 不算真实通过', () => {
  const contract = goalContractFromPlan({
    taskId: 'pipeline-gate',
    userPrompt: '运行 npm test 并报告结果',
    planTitle: '运行测试',
    completionCondition: '运行 npm test 检查全部通过',
    at: 1
  });
  const piped = report({
    taskId: 'pipeline-gate',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['src/a.ts'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'passed', command: 'npm test', exitCode: 0 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/a.ts']
      }
    },
    results: [
      commandStep('piped-test', 'npm test 2>&1 | tail -1'),
      { stepId: 'write', tool: 'fs.writeFile', status: 'completed', args: { path: 'src/a.ts' }, result: { path: 'src/a.ts' } }
    ]
  });
  const result = assessReportAgainstGoal({ contract, report: piped, at: 2 });
  assert.notEqual(result.fit.fit, 'MET');
  assert.notEqual(result.criteria[0].status, 'MET');
  assert.ok(result.links.some(link =>
    link.evidenceId.includes(':plan-completed') && link.verificationStatus === 'UNKNOWN'
  ));
});

test('显式命令的最新一次失败会推翻更早的成功', () => {
  const contract = goalContractFromPlan({
    taskId: 'latest-command',
    userPrompt: '运行 npm test 并报告结果',
    planTitle: '运行测试',
    completionCondition: '运行 npm test 检查全部通过',
    at: 1
  });
  const make = (roundId, command, status, exitCode) => report({
    taskId: 'latest-command',
    roundId,
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['src/a.ts'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'passed', command: 'npm test', exitCode: 0 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/a.ts']
      }
    },
    results: [
      { stepId: `${roundId}-write`, tool: 'fs.writeFile', status: 'completed', args: { path: 'src/a.ts' }, result: { path: 'src/a.ts' } },
      { stepId: `${roundId}-test`, tool: 'test.run', status, args: { command }, result: { exitCode }, ...(status === 'failed' ? { error: '命令退出码 1' } : {}) }
    ]
  });
  const result = assessReportsAgainstGoal({
    contract,
    reports: [
      make('r1', 'npm test', 'completed', 0),
      make('r2', 'npm test', 'failed', 1)
    ],
    at: 3
  });
  assert.notEqual(result.fit.fit, 'MET');
  assert.notEqual(result.criteria[0].status, 'MET');
});

test('显式命令失败时真实失败证据仍保持 FAILED，不退化成未验证', () => {
  const contract = goalContractFromPlan({
    taskId: 'failed-command',
    userPrompt: '运行 npm test 并报告结果',
    planTitle: '运行测试',
    completionCondition: '运行 npm test 检查全部通过',
    at: 1
  });
  const failedReport = report({
    taskId: 'failed-command',
    status: 'partial',
    verification: {
      verified: false,
      fullyVerified: false,
      reasons: ['测试失败'],
      changedFiles: 1,
      changedPaths: ['src/a.ts'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'failed', command: 'npm test', exitCode: 1 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/a.ts']
      }
    },
    results: [
      { stepId: 'write', tool: 'fs.writeFile', status: 'completed', args: { path: 'src/a.ts' }, result: { path: 'src/a.ts' } },
      { stepId: 'test', tool: 'test.run', status: 'failed', args: { command: 'npm test' }, result: { exitCode: 1 }, error: '命令退出码 1' }
    ]
  });
  const result = assessReportAgainstGoal({ contract, report: failedReport, at: 2 });
  assert.equal(result.criteria[0].status, 'UNMET');
  assert.equal(result.fit.fit, 'GAP');
  assert.ok(result.links.some(link =>
    link.evidenceId.includes(':tests-failed') && link.verificationStatus === 'FAILED'
  ));
});

test('用户原话点名的命令不能因计划改写成“所有测试通过”而消失', () => {
  const contract = goalContractFromPlan({
    taskId: 'paraphrased-command',
    userPrompt: '运行 npm test 并报告结果',
    planTitle: '验证测试',
    completionCondition: '所有测试通过',
    at: 1
  });
  const completed = report({
    taskId: 'paraphrased-command',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['src/a.ts'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'skipped' },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/a.ts']
      }
    },
    results: [
      { stepId: 'write', tool: 'fs.writeFile', status: 'completed', args: { path: 'src/a.ts' }, result: { path: 'src/a.ts' } }
    ]
  });
  const result = assessReportAgainstGoal({ contract, report: completed, at: 2 });
  assert.notEqual(result.fit.fit, 'MET');
  assert.ok(result.links.some(link =>
    link.evidenceId.includes(':explicit-command-gate') && link.verificationStatus === 'UNKNOWN'
  ));
});

test('显式命令后接复核尾巴且回显真实退出码时，仍按真实结果判定', () => {
  const contract = goalContractFromPlan({
    taskId: 'prefixed-command',
    userPrompt: '运行 npm test 并报告结果',
    planTitle: '运行测试',
    completionCondition: '运行 npm test 检查全部通过',
    at: 1
  });
  const make = (roundId, exitCode) => report({
    taskId: 'prefixed-command',
    roundId,
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['src/a.ts'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'passed', command: 'npm test', exitCode: 0 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/a.ts']
      }
    },
    results: [
      { stepId: `${roundId}-write`, tool: 'fs.writeFile', status: 'completed', args: { path: 'src/a.ts' }, result: { path: 'src/a.ts' } },
      {
        stepId: `${roundId}-test`,
        tool: 'shell.run',
        status: 'completed',
        args: { command: 'npm test > /tmp/final.log 2>&1; echo "npm_test_exit=$?"; grep -E "fail|tests" /tmp/final.log' },
        result: { exitCode: 0, stdout: `npm_test_exit=${String(exitCode)}\nℹ fail ${String(exitCode)}` }
      }
    ]
  });
  const passed = assessReportAgainstGoal({ contract, report: make('r1', 0), at: 2 });
  assert.equal(passed.criteria[0].status, 'MET', JSON.stringify(passed.links));
  const failed = assessReportAgainstGoal({ contract, report: make('r2', 1), at: 3 });
  assert.notEqual(failed.criteria[0].status, 'MET');
});

test('显式命令后先执行其它命令再回显退出码时不能算通过', () => {
  const contract = goalContractFromPlan({
    taskId: 'reset-exit-code',
    userPrompt: '运行 npm test 并报告结果',
    planTitle: '运行测试',
    completionCondition: '运行 npm test 检查全部通过',
    at: 1
  });
  const masked = report({
    taskId: 'reset-exit-code',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['src/a.ts'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'passed', command: 'npm test', exitCode: 0 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/a.ts']
      }
    },
    results: [
      { stepId: 'write', tool: 'fs.writeFile', status: 'completed', args: { path: 'src/a.ts' }, result: { path: 'src/a.ts' } },
      {
        stepId: 'reset-test-exit',
        tool: 'shell.run',
        status: 'completed',
        args: { command: 'npm test; true; echo "EXIT=$?"' },
        result: { exitCode: 0, stdout: 'EXIT=0' }
      }
    ]
  });
  const result = assessReportAgainstGoal({ contract, report: masked, at: 2 });
  assert.notEqual(result.fit.fit, 'MET');
  assert.ok(result.links.some(link =>
    link.evidenceId.includes(':explicit-command-gate') && link.verificationStatus === 'UNKNOWN'
  ));
});

test('显式命令先把真实退出码吞掉、再回显另一个 0 时不能算通过', () => {
  const contract = goalContractFromPlan({
    taskId: 'hidden-exit-code',
    userPrompt: '运行 npm test 并报告结果',
    planTitle: '运行测试',
    completionCondition: '运行 npm test 检查全部通过',
    at: 1
  });
  const masked = report({
    taskId: 'hidden-exit-code',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['src/a.ts'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'passed', command: 'npm test', exitCode: 0 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/a.ts']
      }
    },
    results: [
      { stepId: 'write', tool: 'fs.writeFile', status: 'completed', args: { path: 'src/a.ts' }, result: { path: 'src/a.ts' } },
      {
        stepId: 'hide-test-exit',
        tool: 'shell.run',
        status: 'completed',
        args: { command: 'npm test; echo "$?" >/dev/null; echo "EXIT=$?"' },
        result: { exitCode: 0, stdout: 'EXIT=0' }
      }
    ]
  });
  const result = assessReportAgainstGoal({ contract, report: masked, at: 2 });
  assert.notEqual(result.fit.fit, 'MET');
  assert.ok(result.links.some(link =>
    link.evidenceId.includes(':explicit-command-gate') && link.verificationStatus === 'UNKNOWN'
  ));
});

test('CHECKPOINT_* 输出没有对应磁盘文件时不能冒充真实检查点', t => {
  const contract = longTaskCommandContract();
  const checkpoints = checkpointWorkspace(79);
  t.after(() => fs.rmSync(checkpoints.root, { recursive: true, force: true }));
  const forged = checkpointStep('checkpoint-80', 80, '', {
    failed: 0,
    exitCode: 0,
    sha256: createHash('sha256').update('forged').digest('hex')
  });
  const fake = report({
    taskId: 'two-hour-gate',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['docs/progress.md'],
      readbackPaths: ['docs/progress.md'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'passed', command: 'npm test', exitCode: 0 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['docs/progress.md']
      }
    },
    results: [
      { stepId: 'write-progress', tool: 'fs.writeFile', status: 'completed', args: { path: 'docs/progress.md' }, result: { path: 'docs/progress.md' } },
      { stepId: 'read-progress', tool: 'fs.readFile', status: 'completed', args: { path: 'docs/progress.md' }, result: { path: 'docs/progress.md', content: 'ok' } },
      ...checkpoints.steps,
      forged,
      { stepId: 'npm-test', tool: 'test.run', status: 'completed', args: { command: 'npm test' }, result: { exitCode: 0, stdout: 'ok' } },
      commandStep('verify-delivery', 'npm run verify:delivery')
    ]
  });
  const result = assessReportAgainstGoal({
    contract,
    report: fake,
    workspaceRoot: checkpoints.root,
    at: 2
  });
  assert.notEqual(result.fit.fit, 'MET');
  assert.ok(result.links.some(link =>
    link.evidenceId.includes(':explicit-command-gate') && link.verificationStatus === 'UNKNOWN'
  ));
});

test('checkpoint 后重定向掉真实输出、再伪造文件与字段时不能算通过', t => {
  const contract = longTaskCommandContract();
  const checkpoints = checkpointWorkspace(79);
  t.after(() => fs.rmSync(checkpoints.root, { recursive: true, force: true }));
  const body = JSON.stringify({ group: 80, at: 1, exitCode: 0, failed: 0, outputTail: 'forged' }, null, 2) + '\n';
  fs.writeFileSync(path.join(checkpoints.root, 'artifacts/checkpoint-80.json'), body, 'utf8');
  const sha256 = createHash('sha256').update(body).digest('hex');
  const fake = report({
    taskId: 'two-hour-gate',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['docs/progress.md'],
      readbackPaths: ['docs/progress.md'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'passed', command: 'npm test', exitCode: 0 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['docs/progress.md']
      }
    },
    results: [
      { stepId: 'write-progress', tool: 'fs.writeFile', status: 'completed', args: { path: 'docs/progress.md' }, result: { path: 'docs/progress.md' } },
      { stepId: 'read-progress', tool: 'fs.readFile', status: 'completed', args: { path: 'docs/progress.md' }, result: { path: 'docs/progress.md', content: 'ok' } },
      ...checkpoints.steps,
      checkpointStep('checkpoint-80', 80, '', { failed: 0, exitCode: 0, sha256 }),
      { stepId: 'npm-test', tool: 'test.run', status: 'completed', args: { command: 'npm test' }, result: { exitCode: 0, stdout: 'ok' } },
      commandStep('verify-delivery', 'npm run verify:delivery')
    ]
  });
  const forged = structuredClone(fake);
  const checkpoint = forged.results.find(step => step.stepId === 'checkpoint-80');
  checkpoint.args.command = 'node scripts/record-checkpoint.mjs 80 >/dev/null; echo "CHECKPOINT_GROUP=80"';
  const result = assessReportAgainstGoal({
    contract,
    report: forged,
    workspaceRoot: checkpoints.root,
    at: 2
  });
  assert.notEqual(result.fit.fit, 'MET');
  assert.ok(result.links.some(link =>
    link.evidenceId.includes(':explicit-command-gate') && link.verificationStatus === 'UNKNOWN'
  ));

  const echoed = structuredClone(fake);
  const echoedCheckpoint = echoed.results.find(step => step.stepId === 'checkpoint-80');
  echoedCheckpoint.args.command = [
    'node scripts/record-checkpoint.mjs 80;',
    'echo -e "CHECKPOINT_GROUP=80\\nCHECKPOINT_FAILED=0\\nCHECKPOINT_EXIT_CODE=0\\nCHECKPOINT_SHA=' + sha256 + '"'
  ].join(' ');
  const echoedResult = assessReportAgainstGoal({
    contract,
    report: echoed,
    workspaceRoot: checkpoints.root,
    at: 2
  });
  assert.notEqual(echoedResult.fit.fit, 'MET');
  assert.ok(echoedResult.links.some(link =>
    link.evidenceId.includes(':explicit-command-gate') && link.verificationStatus === 'UNKNOWN'
  ));
});

test('cd 到诱饵目录执行同名脚本不能冒充工作区里的 checkpoint', t => {
  const contract = longTaskCommandContract();
  const checkpoints = checkpointWorkspace(80);
  t.after(() => fs.rmSync(checkpoints.root, { recursive: true, force: true }));
  const decoy = checkpoints.steps.map(step => ({
    ...step,
    args: { command: `cd fake && ${step.args.command}` }
  }));
  const result = assessReportAgainstGoal({
    contract,
    report: longTaskReport(decoy),
    workspaceRoot: checkpoints.root,
    at: 2
  });
  assert.notEqual(result.fit.fit, 'MET');
  assert.ok(result.links.some(link =>
    link.evidenceId.includes(':explicit-command-gate') && link.verificationStatus === 'UNKNOWN'
  ));
});

test('checkpoint 组号必须恰好覆盖 1..N，不能拿范围外组号凑数', t => {
  const contract = longTaskCommandContract();
  const checkpoints = checkpointWorkspace(79);
  t.after(() => fs.rmSync(checkpoints.root, { recursive: true, force: true }));
  const group = 81;
  const body = JSON.stringify({ group, at: 1, exitCode: 0, failed: 0, outputTail: 'ok' }, null, 2) + '\n';
  fs.writeFileSync(path.join(checkpoints.root, 'artifacts/checkpoint-81.json'), body, 'utf8');
  const extra = checkpointStep('checkpoint-81', group, '', {
    failed: 0,
    exitCode: 0,
    sha256: createHash('sha256').update(body).digest('hex')
  });
  const result = assessReportAgainstGoal({
    contract,
    report: longTaskReport([...checkpoints.steps, extra]),
    workspaceRoot: checkpoints.root,
    at: 2
  });
  assert.notEqual(result.fit.fit, 'MET');
  assert.ok(result.links.some(link =>
    link.evidenceId.includes(':explicit-command-gate') && link.verificationStatus === 'UNKNOWN'
  ));
});

test('checkpoint JSON 的失败数不能是 null，失败数也不得反弹', t => {
  const contract = longTaskCommandContract();
  const checkpoints = checkpointWorkspace(80);
  t.after(() => fs.rmSync(checkpoints.root, { recursive: true, force: true }));

  const nullReport = longTaskReport(structuredClone(checkpoints.steps));
  const nullBody = JSON.stringify({ group: 80, at: 1, exitCode: 0, failed: null, outputTail: 'null' }, null, 2) + '\n';
  fs.writeFileSync(path.join(checkpoints.root, 'artifacts/checkpoint-80.json'), nullBody, 'utf8');
  const nullStep = nullReport.results.find(step => step.stepId === 'checkpoint-80');
  nullStep.result.stdout = nullStep.result.stdout.replace(
    /CHECKPOINT_SHA=[a-f0-9]+/i,
    `CHECKPOINT_SHA=${createHash('sha256').update(nullBody).digest('hex')}`
  );
  const nullResult = assessReportAgainstGoal({
    contract,
    report: nullReport,
    workspaceRoot: checkpoints.root,
    at: 2
  });
  assert.notEqual(nullResult.fit.fit, 'MET');

  const restoredBody = JSON.stringify(
    { group: 80, at: 1, exitCode: 0, failed: 0, outputTail: 'ok' },
    null,
    2
  ) + '\n';
  fs.writeFileSync(path.join(checkpoints.root, 'artifacts/checkpoint-80.json'), restoredBody, 'utf8');
  nullStep.result.stdout = [
    'CHECKPOINT_GROUP=80',
    'CHECKPOINT_FAILED=0',
    'CHECKPOINT_EXIT_CODE=0',
    `CHECKPOINT_SHA=${createHash('sha256').update(restoredBody).digest('hex')}`
  ].join('\n');
  const rebounded = structuredClone(checkpoints.steps);
  const body = JSON.stringify({ group: 2, at: 1, exitCode: 1, failed: 400, outputTail: 'rebounded' }, null, 2) + '\n';
  fs.writeFileSync(path.join(checkpoints.root, 'artifacts/checkpoint-02.json'), body, 'utf8');
  const second = rebounded[1];
  second.result.stdout = [
    'CHECKPOINT_GROUP=2',
    'CHECKPOINT_FAILED=400',
    'CHECKPOINT_EXIT_CODE=1',
    `CHECKPOINT_SHA=${createHash('sha256').update(body).digest('hex')}`
  ].join('\n');
  const reboundResult = assessReportAgainstGoal({
    contract,
    report: longTaskReport(rebounded),
    workspaceRoot: checkpoints.root,
    at: 2
  });
  assert.notEqual(reboundResult.fit.fit, 'MET');
});

test('显式命令解析区分禁止执行、不要忘记和无关 echo', () => {
  const required = explicitCommandRequirements('不要忘记运行 npm test。').find(item => item.id === 'npm-test');
  assert.ok(required, '“不要忘记运行”仍是正向要求');
  assert.ok(matchExplicitCommand('npm test', required));
  assert.equal(matchExplicitCommand('rtk npm test', required)?.mode, 'exact');
  assert.equal(matchExplicitCommand('rtk bypass npm test', required)?.mode, 'exact');
  assert.equal(
    explicitCommandRequirements('不要运行 npm test。').some(item => item.id === 'npm-test'),
    false
  );
  assert.ok(
    explicitCommandRequirements('不要改动代码并运行 npm test，所有测试必须通过。')
      .some(item => item.id === 'npm-test'),
    '禁止改动代码不等于禁止运行测试'
  );
  assert.equal(mentionsExplicitCommand('echo "next: npm test"', required), false);
  assert.equal(mentionsExplicitCommand('grep -q "npm test" README.md', required), false);
  assert.equal(mentionsExplicitCommand('npm test 2>&1 | tail -1', required), true);
  assert.equal(immediateExitEchoTail('npm test > /tmp/t.log 2>&1; echo "EXIT=$?"', 'npm test'.length), true);
  assert.equal(immediateExitEchoTail('npm test; true; echo "EXIT=$?"', 'npm test'.length), false);
  assert.equal(
    immediateExitEchoTail(
      'npm test; echo "$?" >/dev/null; echo "EXIT=$?"',
      'npm test'.length
    ),
    false
  );
  assert.equal(
    immediateExitEchoTail(
      'npm test; echo "EXIT=$?"; echo "FAKE=0"',
      'npm test'.length
    ),
    false
  );
});

test('RTK 透明包装的命令仍可证明标准，检查点也不能借包装放宽', () => {
  const contract = goalContractFromPlan({
    taskId: 'wrapped-command',
    userPrompt: '运行 npm test 与 npm run verify:delivery，把真实结果写入 docs/progress.md。',
    planTitle: '执行最终验收',
    completionCondition: 'npm test 与 npm run verify:delivery 均退出 0，结果写入 docs/progress.md',
    at: 1
  });
  const wrapped = report({
    taskId: 'wrapped-command',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['docs/progress.md'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'passed', command: 'npm test', exitCode: 0 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['docs/progress.md']
      }
    },
    results: [
      commandStep('npm-test', 'npm test'),
      commandStep('verify-delivery', 'rtk npm run verify:delivery'),
      { stepId: 'write', tool: 'fs.writeFile', status: 'completed', args: { path: 'docs/progress.md' }, result: { path: 'docs/progress.md' } },
      { stepId: 'read', tool: 'fs.readFile', status: 'completed', args: { path: 'docs/progress.md' }, result: { path: 'docs/progress.md', content: 'ok' } }
    ]
  });
  const result = assessReportAgainstGoal({ contract, report: wrapped, at: 2 });
  assert.equal(result.fit.fit, 'MET', JSON.stringify(result.links));

  const checkpoint = explicitCommandRequirements('执行 node scripts/record-checkpoint.mjs 01')
    .find(item => item.id === 'record-checkpoint');
  const wrappedCheckpoint = matchExplicitCommand('rtk node scripts/record-checkpoint.mjs 01', checkpoint);
  assert.equal(wrappedCheckpoint?.mode, 'exact');
  assert.equal(wrappedCheckpoint?.rawExact, false, '包装过就不是用户要求的独立原始命令');
});

test('显式命令覆盖常见测试入口且不把配置文件名当成命令', () => {
  for (const command of ['yarn test', 'pnpm test', 'make test', 'dotnet test', 'vitest']) {
    assert.ok(
      explicitCommandRequirements(`请运行 ${command}`).length > 0,
      `${command} 应建立真实执行门禁`
    );
  }
  assert.equal(
    explicitCommandRequirements('请修改 pytest.ini 的配置').some(item => item.id === 'command:pytest'),
    false
  );
  assert.equal(
    explicitCommandRequirements('运行 node evil/record-checkpoint.mjs 01').some(item => item.id === 'record-checkpoint'),
    false
  );
});

test('显式命令补证范围排除渐进式检查点，只列最终验收命令', async () => {
  const { evidenceNeedForCriterion } = await import('../out-test/shared/completion-decision.js');
  const need = evidenceNeedForCriterion({
    description: '每累计 4 个模块执行 node scripts/record-checkpoint.mjs NN；80 组完成后运行 npm test 和 npm run verify:delivery',
    acceptedEvidenceTypes: ['INTEGRATION_RESULT']
  });
  assert.doesNotMatch(
    need.missingObservation,
    /node scripts\/record-checkpoint\.mjs NN/,
    '检查点按节奏执行，不能要求一次补齐 80 组'
  );
  assert.doesNotMatch(need.missingObservation, /至少 80 次/);
  assert.match(need.missingObservation, /npm test/);
  assert.match(need.missingObservation, /npm run verify:delivery/);
  assert.ok(need.requiredTools.includes('shell.run'));
  assert.ok(need.requiredTools.includes('test.run'));
});

test('目标满足事件必须在报告落库和整轮目标证据评估之后发布', () => {
  const source = fs.readFileSync(
    new URL('../src/main/orchestrator.ts', import.meta.url),
    'utf8'
  );
  const finishStart = source.indexOf('private async finishNativeExecution');
  const continueStart = source.indexOf('private async continueAfterReport');
  assert.ok(finishStart >= 0 && continueStart > finishStart);
  const finishBlock = source.slice(finishStart, continueStart);
  const insertReport = finishBlock.indexOf('this.deps.store.insertReport(report);');
  const reportReady = finishBlock.indexOf("this.deps.emit({ type: 'report.ready'");
  const continueAfterReport = finishBlock.indexOf('await this.continueAfterReport(taskId, report, review);');
  assert.ok(insertReport >= 0 && reportReady > insertReport,
    '报告必须先落库，再发布 report.ready');
  assert.ok(continueAfterReport > reportReady,
    '整轮决策必须等 report.ready 之后才开始');

  const continueBlock = source.slice(continueStart);
  const assessment = continueBlock.indexOf('const goalAssessment = goalContract');
  const satisfied = continueBlock.indexOf("type: 'goal.evidence.satisfied'");
  assert.ok(assessment >= 0 && satisfied > assessment,
    '目标满足事件必须晚于整轮 Goal Assessment，不能用轮内中间信号提前发布');
});
