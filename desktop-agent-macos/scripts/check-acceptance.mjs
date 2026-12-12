/**
 * FV-01：执行结束、验收通过、接受风险三件事必须分开。
 *
 * 反例不是「字符串里有没有 acceptance」，而是真的走判定：
 * - 完全权限/任务 completed 不能自动等于验收通过；
 * - 失败的测试即使执行报告写 completed，仍然是 failed；
 * - 风险接受只在同一版证据、覆盖全部缺口时有效；
 * - 老任务没有验收数据时是 unknown，不反推通过。
 * Run: npm run test:acceptance
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  acceptanceEvidenceVersion,
  acceptanceSentence,
  evaluateAcceptance,
  isRiskAcceptanceCurrent
} from '../out-test/shared/acceptance.js';
import { AgentStore } from '../out-test/main/store.js';
import { buildConclusion } from '../out-test/shared/task-conversation.js';

function report(overrides = {}) {
  return {
    protocol: 'desktop-agent/v1',
    type: 'execution_report',
    taskId: 't1',
    roundId: 'r1',
    planId: 'p1',
    status: 'completed',
    results: [
      { stepId: 's1', tool: 'fs.writeFile', status: 'completed', verified: true, durationMs: 1, args: { path: 'a.ts' } }
    ],
    errors: [],
    nextAction: 'complete',
    createdAt: 1000,
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['a.ts'],
      checks: {
        compile: { status: 'passed' },
        run: { status: 'passed' },
        tests: { status: 'passed' },
        diagnostics: { status: 'passed', errors: 0, warnings: 0 },
        changedFiles: ['a.ts']
      }
    },
    ...overrides
  };
}

const CLEAN_REVIEW = { needsFix: false, blockingIssues: 0, unresolved: 0 };

test('必要条件都有当前证据：验收通过', () => {
  const out = evaluateAcceptance({
    status: 'completed',
    reports: [report()],
    goalFit: 'MET',
    review: CLEAN_REVIEW,
    now: 2000
  });
  assert.equal(out.verdict, 'passed');
  assert.equal(out.unmet.length, 0);
  assert.equal(out.source, 'current');
  assert.equal(acceptanceSentence(out), '验收通过');
});

test('报告写 completed 但测试失败：仍是验收未通过', () => {
  const broken = report();
  broken.verification.verified = false;
  broken.verification.fullyVerified = false;
  broken.verification.reasons = ['测试退出码 1'];
  broken.verification.checks.tests = { status: 'failed', exitCode: 1 };
  const out = evaluateAcceptance({
    status: 'completed',
    reports: [broken],
    goalFit: 'MET',
    review: CLEAN_REVIEW
  });
  assert.equal(out.verdict, 'failed');
  assert.ok(out.unmet.some(item => item.id === 'check:tests' && item.status === 'failed'));
  assert.ok(out.unmet.some(item => item.id === 'verification'));
});

test('还有未验证项且用户没接受：待补证，不是通过', () => {
  const partial = report();
  partial.verification.verified = false;
  partial.verification.fullyVerified = false;
  partial.verification.reasons = ['没有跑测试'];
  partial.verification.checks.tests = { status: 'skipped' };
  const out = evaluateAcceptance({
    status: 'completed',
    reports: [partial],
    goalFit: 'MET',
    review: CLEAN_REVIEW
  });
  assert.equal(out.verdict, 'needs_evidence');
  assert.ok(out.unmet.some(item => item.id === 'verification'));
  // 没执行的单项不算「已通过」；缺口由本轮完成口径统一表达，不虚构失败。
  const tests = out.conditions.find(item => item.id === 'check:tests');
  assert.equal(tests?.status, 'not_applicable');
});

test('用户接受当前缺口：risk_accepted，但失败/未验证条件原样保留', () => {
  const partial = report();
  partial.verification.verified = false;
  partial.verification.fullyVerified = false;
  partial.verification.checks.tests = { status: 'skipped' };
  const version = acceptanceEvidenceVersion(partial);
  const base = evaluateAcceptance({ status: 'completed', reports: [partial], goalFit: 'MET', review: CLEAN_REVIEW });
  const record = {
    acceptedAt: 3000,
    acceptedBy: 'user',
    conditionIds: base.unmet.map(item => item.id),
    evidenceVersion: version,
    note: '用户确认接受'
  };
  const out = evaluateAcceptance({
    status: 'completed',
    reports: [partial],
    goalFit: 'MET',
    review: CLEAN_REVIEW,
    riskAcceptance: record
  });
  assert.equal(out.verdict, 'risk_accepted');
  assert.deepEqual(out.unmet, base.unmet);
  assert.equal(out.riskAcceptance?.acceptedBy, 'user');
});

test('旧风险接受遇到新证据版本或新缺口：失效', () => {
  const partial = report();
  partial.verification.verified = false;
  partial.verification.fullyVerified = false;
  partial.verification.checks.tests = { status: 'skipped' };
  const version = acceptanceEvidenceVersion(partial);
  const base = evaluateAcceptance({ status: 'completed', reports: [partial], goalFit: 'MET', review: CLEAN_REVIEW });
  const record = {
    acceptedAt: 3000,
    acceptedBy: 'user',
    conditionIds: base.unmet.map(item => item.id),
    evidenceVersion: version
  };

  const nextRound = { ...partial, roundId: 'r2', createdAt: 2000 };
  const changed = evaluateAcceptance({
    status: 'completed',
    reports: [nextRound],
    goalFit: 'MET',
    review: CLEAN_REVIEW,
    riskAcceptance: record
  });
  assert.notEqual(changed.verdict, 'risk_accepted');
  assert.equal(changed.verdict, 'needs_evidence');

  assert.equal(isRiskAcceptanceCurrent(record, version, base.unmet), true);
  assert.equal(isRiskAcceptanceCurrent(record, version, [...base.unmet, { id: 'goal', label: '目标标准', status: 'unverified' }]), false);
});

test('老任务没有验收数据：completed 也只是未知', () => {
  const out = evaluateAcceptance({ status: 'completed', reports: [] });
  assert.equal(out.verdict, 'unknown');
  assert.equal(out.source, 'legacy');
  assert.match(acceptanceSentence(out), /历史任务，验收状态未知/);
});

test('取消优先：即使有失败检查也记取消', () => {
  const broken = report();
  broken.status = 'cancelled';
  broken.verification.checks.tests = { status: 'failed' };
  const out = evaluateAcceptance({ status: 'cancelled', reports: [broken] });
  assert.equal(out.verdict, 'cancelled');
});

test('没有模型评审是「未发生」，不算通过也不算缺口', () => {
  const out = evaluateAcceptance({
    status: 'completed',
    reports: [report()],
    goalFit: 'MET',
    review: null
  });
  const review = out.conditions.find(item => item.id === 'review');
  assert.equal(review?.status, 'not_applicable');
  assert.equal(out.verdict, 'passed');
});

test('没有执行报告本身就是一个缺口，不能被当成通过', () => {
  const out = evaluateAcceptance({ status: 'report_pending', reports: [] });
  assert.equal(out.verdict, 'needs_evidence');
  assert.deepEqual(out.unmet.map(item => item.id), ['report']);
});

test('没有任何证据也可以被用户明确接受，结论写明保留缺口', () => {
  const record = {
    acceptedAt: 1,
    acceptedBy: 'user',
    conditionIds: ['report'],
    evidenceVersion: 'none'
  };
  const out = evaluateAcceptance({
    status: 'completed',
    reports: [],
    riskAcceptance: record
  });
  assert.equal(out.verdict, 'risk_accepted');
  assert.match(acceptanceSentence(out), /保留缺口：执行报告/);
});

test('验收结论能落盘再读回；老记录缺字段按未知展示，不批量回填', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fv01-acceptance-'));
  const file = path.join(dir, 'agent-store.json');
  try {
    const baseTask = {
      taskId: 't-old',
      title: '旧任务',
      userPrompt: '旧任务',
      status: 'completed',
      permissionPreset: 'read-only',
      createdAt: 1,
      updatedAt: 2,
      maxRounds: 1,
      maxSteps: 1,
      timeoutMs: 1000
    };
    // 1) 老数据：没有 acceptance / riskAcceptance 字段。
    writeFileSync(file, JSON.stringify({ version: 1, tasks: [baseTask] }));
    const oldStore = new AgentStore(file);
    const oldTask = oldStore.getTask('t-old');
    assert.equal(oldTask.acceptance, undefined);
    assert.equal(oldTask.riskAcceptance, undefined);

    // 2) 新结论与风险接受写入后能原样读回。
    const acceptance = evaluateAcceptance({
      status: 'completed',
      reports: [report()],
      goalFit: 'MET',
      review: CLEAN_REVIEW,
      now: 5000
    });
    oldStore.upsertTask({
      ...oldTask,
      acceptance,
      riskAcceptance: {
        acceptedAt: 5000,
        acceptedBy: 'user',
        conditionIds: ['check:tests'],
        evidenceVersion: acceptanceEvidenceVersion(report())
      }
    });
    const reopened = new AgentStore(file);
    const saved = reopened.getTask('t-old');
    assert.equal(saved.acceptance.verdict, 'passed');
    assert.equal(saved.acceptance.conditions.length, acceptance.conditions.length);
    assert.equal(saved.riskAcceptance.acceptedBy, 'user');
    assert.equal(saved.riskAcceptance.evidenceVersion, acceptanceEvidenceVersion(report()));

    // 3) 投影：老任务只有 completed、没有结论字段时显示未知。
    const conclusion = buildConclusion(
      [{ type: 'task.updated', at: 2, task: baseTask }],
      { status: 'completed' }
    );
    assert.equal(conclusion.acceptance, null);
    assert.equal(conclusion.acceptanceText, '历史任务，验收状态未知');
    assert.equal(conclusion.tone, 'muted');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('计划只要求运行：测试/诊断跳过仍算验收通过，不虚构缺口', () => {
  const runOnly = report();
  runOnly.results = [
    { stepId: 's1', tool: 'fs.writeFile', status: 'completed', verified: true, durationMs: 1, args: { path: 'hello.js' } },
    { stepId: 's2', tool: 'shell.run', status: 'completed', verified: true, durationMs: 1, args: { command: 'node hello.js' } }
  ];
  runOnly.verification = {
    verified: true,
    fullyVerified: true,
    reasons: [],
    changedFiles: 1,
    changedPaths: ['hello.js'],
    checks: {
      compile: { status: 'skipped' },
      run: { status: 'passed', exitCode: 0 },
      tests: { status: 'skipped' },
      diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
      changedFiles: ['hello.js']
    }
  };
  const out = evaluateAcceptance({
    status: 'completed',
    reports: [runOnly],
    goalFit: 'MET',
    review: CLEAN_REVIEW
  });
  assert.equal(out.verdict, 'passed');
  assert.equal(out.unmet.length, 0);
});

test('源码守卫：风险接受来自用户记录，不是完全权限自动推导', () => {
  const orchestrator = readFileSync(new URL('../src/main/orchestrator.ts', import.meta.url), 'utf8');
  assert.match(orchestrator, /risksAccepted:\s*riskAccepted/);
  assert.doesNotMatch(orchestrator, /risksAccepted:\s*autoApprove/);
  assert.match(orchestrator, /acceptance,\s*\n\s*riskAcceptance:\s*record/s);
  assert.match(orchestrator, /task\.completed',[\s\S]{0,120}acceptance/);

  const manager = readFileSync(new URL('../src/main/task-manager.ts', import.meta.url), 'utf8');
  assert.match(manager, /acceptance:\s*undefined/);
  assert.match(manager, /riskAcceptance:\s*undefined/);

  const conversation = readFileSync(new URL('../src/shared/task-conversation.ts', import.meta.url), 'utf8');
  // 老任务没有结论字段时用统一的「未知」文案，不从 completed 推「验收通过」。
  assert.match(conversation, /ACCEPTANCE_VERDICT_TEXT\.unknown/);
  assert.match(conversation, /acceptance\s*\?[\s\S]{0,80}acceptanceSentence/);
});

test('检查证据过期：验收是待补证，条件里如实标 stale', () => {
  const out = evaluateAcceptance({
    status: 'completed',
    reports: [report({
      verification: {
        verified: true,
        fullyVerified: false,
        reasons: ['测试证据发生在最后一次相关修改之前，已过期：需要重新验证'],
        changedFiles: 1,
        changedPaths: ['a.ts'],
        checks: {
          compile: { status: 'passed' },
          run: { status: 'passed' },
          tests: { status: 'skipped', stale: true, detail: '证据已过期：测试命令跑在最后一次源码修改之前' },
          diagnostics: { status: 'passed', errors: 0, warnings: 0 },
          changedFiles: ['a.ts']
        }
      }
    })],
    review: CLEAN_REVIEW
  });
  assert.equal(out.verdict, 'needs_evidence');
  const tests = out.conditions.find(item => item.id === 'check:tests');
  assert.equal(tests?.status, 'stale');
  assert.ok(out.unmet.some(item => item.id === 'check:tests'));
  assert.ok(out.unmet.some(item => item.id === 'verification'));
});

test('跨轮合并：最后一轮 skipped 不能冲掉上一轮真实失败的测试（FV-07 V06）', () => {
  const first = report({ roundId: 'r1' });
  first.verification.verified = false;
  first.verification.fullyVerified = false;
  first.verification.reasons = ['测试失败（npm test，退出码 1）'];
  first.verification.checks.tests = { status: 'failed', exitCode: 1, command: 'npm test' };
  const second = report({ roundId: 'r2', results: [] });
  second.verification = {
    verified: true,
    fullyVerified: true,
    reasons: ['本轮没有写操作，无需验证'],
    changedFiles: 0,
    changedPaths: [],
    checks: {
      compile: { status: 'skipped' },
      run: { status: 'skipped' },
      tests: { status: 'skipped' },
      diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
      changedFiles: []
    }
  };
  const out = evaluateAcceptance({
    status: 'report_pending',
    reports: [first, second],
    goalFit: 'MET',
    review: CLEAN_REVIEW,
    now: 2000
  });
  assert.notEqual(out.verdict, 'passed', '前面执行过的失败检查不能被最后一轮的 skipped 冲掉');
  assert.equal(out.conditions.find(item => item.id === 'check:tests')?.status, 'failed');
  assert.equal(out.conditions.find(item => item.id === 'verification')?.status, 'unverified');
});

test('过期测试没有被后轮重跑：验收仍是缺口，不因为别的检查通过就放行', () => {
  const first = report({ roundId: 'r1' });
  first.verification.verified = false;
  first.verification.fullyVerified = false;
  first.verification.reasons = ['测试证据已过期，需要重新验证'];
  first.verification.changedPaths = ['src/b.js'];
  first.verification.checks.tests = { status: 'skipped', stale: true, command: 'npm test' };
  const second = report({ roundId: 'r2', results: [] });
  second.verification = {
    verified: true,
    fullyVerified: true,
    reasons: [],
    changedFiles: 1,
    changedPaths: ['src/b.js'],
    checks: {
      compile: { status: 'passed', exitCode: 0 },
      run: { status: 'skipped' },
      tests: { status: 'skipped' },
      diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
      changedFiles: ['src/b.js']
    }
  };
  const out = evaluateAcceptance({
    status: 'report_pending',
    reports: [first, second],
    goalFit: 'MET',
    review: CLEAN_REVIEW,
    now: 2000
  });
  assert.notEqual(out.verdict, 'passed');
  assert.equal(out.conditions.find(item => item.id === 'check:tests')?.status, 'stale');
  assert.equal(out.conditions.find(item => item.id === 'verification')?.status, 'unverified');
});

test('未计划的辅助 run 过期不阻断最终测试收口', () => {
  const first = report({ roundId: 'r1' });
  first.verification = {
    verified: true,
    fullyVerified: true,
    plannedKinds: ['tests'],
    reasons: [],
    changedFiles: 1,
    changedPaths: ['src/b.js'],
    checks: {
      compile: { status: 'skipped' },
      run: {
        status: 'skipped',
        stale: true,
        exitCode: 0,
        command: 'node scripts/record-checkpoint.mjs 02'
      },
      tests: { status: 'passed', exitCode: 0, command: 'npm test' },
      diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
      changedFiles: ['src/b.js']
    }
  };
  const second = report({ roundId: 'r2', results: [] });
  second.verification = {
    verified: true,
    fullyVerified: true,
    plannedKinds: ['tests'],
    reasons: ['本轮没有写操作，无需验证'],
    changedFiles: 0,
    changedPaths: [],
    checks: {
      compile: { status: 'skipped' },
      run: { status: 'skipped' },
      tests: { status: 'passed', exitCode: 0, command: 'npm test' },
      diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
      changedFiles: []
    }
  };
  const out = evaluateAcceptance({
    status: 'report_pending',
    reports: [first, second],
    goalFit: 'MET',
    review: CLEAN_REVIEW,
    now: 2000
  });
  assert.equal(out.verdict, 'passed', JSON.stringify(out.conditions));
  assert.equal(out.conditions.find(item => item.id === 'check:run')?.status, 'not_applicable');
  assert.equal(out.unmet.length, 0);
});

test('最后一轮自身带未计划辅助 run 过期，验收仍通过', () => {
  const first = report({ roundId: 'r1' });
  first.verification = {
    verified: true,
    fullyVerified: true,
    plannedKinds: ['tests'],
    reasons: [],
    changedFiles: 1,
    changedPaths: ['src/b.js'],
    checks: {
      compile: { status: 'skipped' },
      run: { status: 'skipped' },
      tests: { status: 'passed', exitCode: 0, command: 'npm test' },
      diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
      changedFiles: ['src/b.js']
    }
  };
  const last = report({ roundId: 'r2', results: [] });
  last.verification = {
    verified: true,
    fullyVerified: true,
    plannedKinds: ['tests'],
    reasons: [],
    changedFiles: 1,
    changedPaths: ['src/b.js'],
    checks: {
      compile: { status: 'skipped' },
      run: {
        status: 'skipped',
        stale: true,
        exitCode: 0,
        command: 'node scripts/record-checkpoint.mjs 02'
      },
      tests: { status: 'passed', exitCode: 0, command: 'npm test' },
      diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
      changedFiles: ['src/b.js']
    }
  };
  const out = evaluateAcceptance({
    status: 'report_pending',
    reports: [first, last],
    goalFit: 'MET',
    review: CLEAN_REVIEW,
    now: 3000
  });
  assert.equal(out.verdict, 'passed', JSON.stringify(out.conditions));
  assert.equal(out.conditions.find(item => item.id === 'check:run')?.status, 'not_applicable');
  assert.equal(out.unmet.length, 0);
});

test('目标物只列真正写过的内容：列目录输出里的既有文件不算交付', () => {
  const conclusion = buildConclusion(
    [
      { type: 'round.started', at: 1000, taskId: 't-targets', roundId: 'r1', roundNumber: 1, inputType: 'user_prompt' },
      {
        type: 'report.ready', at: 2000, taskId: 't-targets', roundId: 'r1',
        report: {
          status: 'completed',
          results: [
            {
              stepId: 's1', tool: 'fs.writeFile', status: 'completed', verified: true, durationMs: 1,
              args: { path: 'go-local-time/main.go' }, result: { path: 'go-local-time/main.go', bytes: 10 }
            },
            {
              stepId: 's2', tool: 'shell.run', status: 'completed', verified: true, durationMs: 1,
              args: { command: 'ls -la' },
              result: {
                command: 'ls -la', exitCode: 0, cwd: '/ws',
                stdout: 'app-deviceId.a\nfat_V1.5.0.0_x.a\nsublime_text_build_4200_mac.zip\nText.a\n'
              }
            }
          ],
          verification: {
            verified: true, reasons: [], changedFiles: 1, changedPaths: ['go-local-time/main.go'],
            checks: { compile: { status: 'skipped' }, tests: { status: 'skipped' }, diagnostics: { status: 'skipped', errors: 0, warnings: 0 } }
          }
        }
      },
      { type: 'task.completed', at: 3000, taskId: 't-targets', summary: '完成' }
    ],
    { status: 'completed' }
  );
  assert.ok(conclusion.deliverables.includes('go-local-time/main.go'));
  for (const listed of ['app-deviceId.a', 'fat_V1.5.0.0_x.a', 'sublime_text_build_4200_mac.zip', 'Text.a']) {
    assert.ok(!conclusion.deliverables.some(item => item.endsWith(listed)), `列出来的既有文件不能算目标物：${listed}`);
  }
});

test('目标物保留真正生成的编译产物（在改动路径里）', () => {
  const conclusion = buildConclusion(
    [
      { type: 'round.started', at: 1000, taskId: 't-artifact', roundId: 'r1', roundNumber: 1, inputType: 'user_prompt' },
      {
        type: 'report.ready', at: 2000, taskId: 't-artifact', roundId: 'r1',
        report: {
          status: 'completed',
          results: [{
            stepId: 's1', tool: 'shell.run', status: 'completed', verified: true, durationMs: 1,
            args: { command: 'javac App.java' },
            result: { command: 'javac App.java', exitCode: 0, cwd: '/ws', stdout: 'App.class\n' }
          }],
          verification: {
            verified: true, reasons: [], changedFiles: 1, changedPaths: ['App.class'],
            checks: { compile: { status: 'passed' }, tests: { status: 'skipped' }, diagnostics: { status: 'skipped', errors: 0, warnings: 0 } }
          }
        }
      },
      { type: 'task.completed', at: 3000, taskId: 't-artifact', summary: '完成' }
    ],
    { status: 'completed' }
  );
  assert.ok(conclusion.deliverables.includes('App.class'), JSON.stringify(conclusion.deliverables));
});
