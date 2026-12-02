/**
 * GCE 生产接线：计划 → 契约 → 报告证据 → Goal Fit。
 * Run: npm run test:goal-runtime
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assessReportAgainstGoal,
  assessReportsAgainstGoal,
  evidenceFromReport,
  goalContractFromPlan,
  statusForFit
} from '../out-test/main/engineering/goal-contract-runtime.js';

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
