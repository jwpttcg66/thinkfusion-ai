/**
 * 修复轮闸门：没有新证据不得再开一轮。
 *
 * 真机 2026-11-26：一个 134 秒该结束的任务跑了 421 秒，多出来的两轮里
 * 同一个命令、同一份输出、同一组评审问题被原样重复。这里把「什么算新证据」
 * 钉成可核对的事实，不让模型自述或规则猜测定这件事。
 *
 * Run with: npm run test:repair-loop
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { commandOutcomes, evidenceFacts, repeatedCommands, shouldOpenRepairRound } from '../out-test/shared/repair-loop.js';
import {
  assessExecutionCompletion,
  recoveredFailureSteps,
  verifyExecution
} from '../out-test/agent/verification.js';

function report(overrides = {}) {
  return {
    protocol: 'desktop-agent/v1',
    type: 'execution_report',
    taskId: 'task-1',
    roundId: 'round-1',
    planId: 'plan-1',
    status: 'completed',
    createdAt: 1,
    nextAction: 'continue',
    errors: [],
    results: [
      {
        stepId: 'step-1',
        tool: 'shell.run',
        status: 'completed',
        args: { command: 'npm test' },
        result: { command: 'npm test', exitCode: 1, stdout: '1 test failed\n', stderr: '' }
      }
    ],
    evidence: {
      refs: [{ kind: 'command', command: 'npm test', exitCode: 1, at: 1 }]
    },
    verification: {
      verified: false,
      reasons: ['测试未通过'],
      changedFiles: 0,
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'failed', exitCode: 1, command: 'npm test', output: '1 test failed' },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: []
      }
    },
    ...overrides
  };
}

const ISSUES = ['测试未覆盖校验失败分支'];

let nextStepId = 0;
function execStep(tool, status, args = {}, extra = {}) {
  nextStepId += 1;
  return {
    stepId: `step-${String(nextStepId)}`,
    tool,
    status,
    verified: status === 'completed',
    durationMs: 1,
    args,
    ...extra
  };
}

test('事实指纹只收副作用、真实命令结果与验证结论', () => {
  const facts = evidenceFacts(report());
  assert.deepEqual(facts, ['check:tests:failed']);
  assert.equal(facts.some(fact => fact.startsWith('step:')), false);
  assert.equal(facts.some(fact => fact.startsWith('args:')), false);
  assert.equal(facts.some(fact => fact.startsWith('out:')), false);
  assert.equal(facts.some(fact => fact.includes('reason:')), false);
});

test('第一次修复没有上一轮可比较，照常开', () => {
  const gate = shouldOpenRepairRound({
    previous: null,
    current: { facts: evidenceFacts(report()), issues: ISSUES }
  });
  assert.equal(gate.open, true);
});

test('同一份报告 + 同一组评审问题：不再开一轮', () => {
  const first = report();
  const second = report({ roundId: 'round-2' });
  const gate = shouldOpenRepairRound({
    previous: { facts: evidenceFacts(first), issues: ISSUES },
    current: { facts: evidenceFacts(second), issues: [...ISSUES] }
  });
  assert.equal(gate.open, false);
  assert.equal(gate.newFacts, 0);
  assert.deepEqual(gate.newIssues, []);
  assert.match(gate.reason, /没有任何新证据/);
});

// ---------------------------------------------------------------------------
// 报告完成度：失败步骤仍然保留，但只有「没恢复 / 没交付」的失败才阻塞收尾。
//
// 2026-12-03 两个真机任务：
// - 写入 test.txt 成功、回读成功，但多读了一次别的任务路径失败，报告被判 partial；
// - hello.html 已生成并验证，截图权限/app.open 一次失败后重试成功，报告仍被判 partial。
// 两者都被继续开修复轮。这里把判定钉在「未恢复的写失败 + 无交付证据的失败」上。
// ---------------------------------------------------------------------------

function completionOf(results) {
  return assessExecutionCompletion(results, verifyExecution(results));
}

test('失败读取 + 成功写入与回读：辅助失败不阻塞收尾', () => {
  const results = [
    execStep('fs.writeFile', 'completed', { path: 'test.txt', content: 'hello' }, {
      result: { path: 'test.txt' }
    }),
    execStep('fs.readFile', 'completed', { path: 'test.txt' }, {
      result: { path: 'test.txt', content: 'hello' }
    }),
    execStep('fs.readFile', 'failed', { path: '/app/project/README.md' }, { error: 'ENOENT' })
  ];
  const verification = verifyExecution(results);
  assert.equal(verification.verified, true);
  const completion = assessExecutionCompletion(results, verification);
  assert.equal(completion.status, 'completed');
  assert.equal(completion.nextAction, 'complete');
  assert.equal(completion.blockingFailures.length, 0);
  assert.equal(completion.auxiliaryFailures.length, 1);
});

test('截图/app.open 等辅助失败 + 已验证交付：不阻塞收尾', () => {
  const results = [
    execStep('fs.writeFile', 'completed', { path: 'hello.html', content: '<h1>hello</h1>' }, {
      result: { path: 'hello.html' }
    }),
    execStep('fs.readFile', 'completed', { path: 'hello.html' }, {
      result: { path: 'hello.html', content: '<h1>hello</h1>' }
    }),
    execStep('computer.screenshot', 'failed', { target: 'screen' }, { error: '没有屏幕录制权限' }),
    execStep('app.open', 'failed', { path: 'hello.html' }, { error: '应用未响应' })
  ];
  const completion = completionOf(results);
  assert.equal(completion.status, 'completed');
  assert.equal(completion.auxiliaryFailures.length, 2);
  assert.equal(completion.blockingFailures.length, 0);
});

test('失败写入没有后续成功：仍然阻塞，不能假装修复完成', () => {
  const results = [
    execStep('fs.writeFile', 'failed', { path: 'test.txt', content: 'hello' }, { error: 'EACCES' })
  ];
  const completion = completionOf(results);
  assert.equal(completion.status, 'partial');
  assert.equal(completion.nextAction, 'retry');
  assert.equal(completion.blockingFailures.length, 1);
});

test('只读任务失败读取且没有交付证据：仍然阻塞，交回用户', () => {
  const results = [
    execStep('fs.readFile', 'completed', { path: 'a.txt' }, { result: { path: 'a.txt', content: 'a' } }),
    execStep('fs.readFile', 'failed', { path: 'missing.txt' }, { error: 'ENOENT' })
  ];
  const completion = completionOf(results);
  assert.equal(completion.status, 'partial');
  assert.equal(completion.blockingFailures.length, 1);
});

test('失败的 app.open 后同一调用成功：算已恢复，不阻塞', () => {
  const results = [
    execStep('app.open', 'failed', { path: 'hello.html' }, { error: '应用未响应' }),
    execStep('app.open', 'completed', { path: 'hello.html' }, { result: { opened: true } })
  ];
  assert.equal(recoveredFailureSteps(results).size, 1);
  const completion = completionOf(results);
  assert.equal(completion.status, 'completed');
  assert.equal(completion.recoveredFailures.length, 1);
});

test('失败写入后同一工具同一参数成功：验证与完成度都按已恢复处理', () => {
  const results = [
    execStep('fs.writeFile', 'failed', { path: 'test.txt', content: 'hello' }, { error: 'EACCES' }),
    execStep('fs.writeFile', 'completed', { path: 'test.txt', content: 'hello' }, {
      result: { path: 'test.txt' }
    }),
    execStep('fs.readFile', 'completed', { path: 'test.txt' }, {
      result: { path: 'test.txt', content: 'hello' }
    })
  ];
  const verification = verifyExecution(results);
  assert.equal(verification.verified, true);
  assert.ok(verification.reasons.some(reason => /已由相同调用成功重试/.test(reason)));
  const completion = assessExecutionCompletion(results, verification);
  assert.equal(completion.status, 'completed');
  assert.equal(completion.recoveredFailures.length, 1);
});

test('报告状态由同一套完成度判定生成，不再用「任意失败步骤」直接判 partial', () => {
  const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const source = fs.readFileSync(path.join(repoRoot, 'src/main/orchestrator.ts'), 'utf8');
  assert.match(source, /assessExecutionCompletion\(/, '编排器必须复用同一套完成度判定');
  assert.doesNotMatch(
    source,
    /status: stepResults\.some\(item => item\.status === 'failed'\) \? 'partial' : 'completed'/,
    '任意失败步骤直接判 partial 的旧口径会把已恢复/辅助失败拖成无限修复轮'
  );
});

test('同一命令失败但 stepId/roundId 每轮都新生成：不算新证据，不再开一轮', () => {
  const first = report();
  const second = report({
    roundId: 'round-2',
    results: [
      {
        stepId: 'step-2',
        tool: 'shell.run',
        status: 'completed',
        args: { command: 'npm test' },
        result: { command: 'npm test', exitCode: 1, stdout: '1 test failed\n', stderr: '' }
      }
    ]
  });
  assert.deepEqual(evidenceFacts(first), evidenceFacts(report({ roundId: 'round-2' })));
  assert.deepEqual(evidenceFacts(second), evidenceFacts(report({ roundId: 'round-3', results: second.results })));
  const gate = shouldOpenRepairRound({
    previous: { facts: evidenceFacts(first), issues: ISSUES },
    current: { facts: evidenceFacts(second), issues: ISSUES }
  });
  assert.equal(gate.open, false);
  assert.equal(gate.newFacts, 0);
});

test('只读观察（列目录/读文件）换路径不算修复进展', () => {
  const first = report({
    results: [
      { stepId: 's1', tool: 'fs.list', status: 'completed', args: { path: '.' }, result: {} },
      { stepId: 's2', tool: 'fs.readFile', status: 'completed', args: { path: 'package.json' }, result: { content: '{}' } }
    ]
  });
  const second = report({
    roundId: 'round-2',
    results: [
      { stepId: 's9', tool: 'fs.list', status: 'completed', args: { path: '/tmp/project' }, result: {} },
      { stepId: 's10', tool: 'fs.readFile', status: 'completed', args: { path: '/tmp/project/package.json' }, result: { content: '{}' } },
      { stepId: 's11', tool: 'shell.run', status: 'completed', args: { command: 'ls -la' }, result: { exitCode: 0, stdout: 'a\n' } }
    ]
  });
  const gate = shouldOpenRepairRound({
    previous: { facts: evidenceFacts(first), issues: ISSUES },
    current: { facts: evidenceFacts(second), issues: ISSUES }
  });
  assert.equal(gate.open, false);
  assert.equal(gate.newFacts, 0);
});

test('同一条失败命令换壳（2>&1 / 末尾 echo 退出码）不算新证据', () => {
  const base = report({
    results: [
      { stepId: 's1', tool: 'shell.run', status: 'completed', args: { command: 'npm test' }, result: { exitCode: 1, stdout: '> test', stderr: '' } }
    ],
    verification: undefined
  });
  const wrappers = report({
    roundId: 'round-2',
    results: [
      { stepId: 's2', tool: 'shell.run', status: 'completed', args: { command: 'npm test 2>&1; echo "EXIT=$?"' }, result: { exitCode: 1, stdout: '> test\nEXIT=1', stderr: '' } }
    ],
    verification: undefined
  });
  assert.deepEqual(evidenceFacts(wrappers), evidenceFacts(base));
  const gate = shouldOpenRepairRound({
    previous: { facts: evidenceFacts(base), issues: ISSUES },
    current: { facts: evidenceFacts(wrappers), issues: ISSUES }
  });
  assert.equal(gate.open, false);
});

test('只是失败输出变了、结论没变，不算修复有进展', () => {
  const next = report({
    roundId: 'round-2',
    results: [
      {
        stepId: 'step-1',
        tool: 'shell.run',
        status: 'completed',
        args: { command: 'npm test' },
        result: { command: 'npm test', exitCode: 1, stdout: '2 tests failed\n', stderr: '' }
      }
    ]
  });
  const gate = shouldOpenRepairRound({
    previous: { facts: evidenceFacts(report()), issues: ISSUES },
    current: { facts: evidenceFacts(next), issues: ISSUES }
  });
  assert.equal(gate.open, false);
  assert.equal(gate.newFacts, 0);
});

test('测试从失败变通过算新证据', () => {
  const next = report({
    roundId: 'round-2',
    results: [
      {
        stepId: 'step-1',
        tool: 'shell.run',
        status: 'completed',
        args: { command: 'npm test' },
        result: { command: 'npm test', exitCode: 0, stdout: 'ok\n', stderr: '' }
      }
    ],
    verification: {
      verified: true,
      reasons: [],
      changedFiles: 0,
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'passed', exitCode: 0, command: 'npm test', output: 'ok' },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: []
      }
    }
  });
  const gate = shouldOpenRepairRound({
    previous: { facts: evidenceFacts(report()), issues: ISSUES },
    current: { facts: evidenceFacts(next), issues: ISSUES }
  });
  assert.equal(gate.open, true);
});

test('同一条命令但参数改了也算新证据（改了文件内容）', () => {
  const next = report({
    roundId: 'round-2',
    results: [
      {
        stepId: 'step-1',
        tool: 'fs.writeFile',
        status: 'completed',
        args: { path: 'a.ts', content: '新的内容' },
        result: { created: true, path: 'a.ts' }
      }
    ]
  });
  const gate = shouldOpenRepairRound({
    previous: { facts: evidenceFacts(report()), issues: ISSUES },
    current: { facts: evidenceFacts(next), issues: ISSUES }
  });
  assert.equal(gate.open, true);
});

test('评审提出上一轮没有的问题：即使证据没变也开一轮', () => {
  const gate = shouldOpenRepairRound({
    previous: { facts: evidenceFacts(report()), issues: ISSUES },
    current: { facts: evidenceFacts(report()), issues: ['测试未覆盖校验失败分支', '新增的边界条件没有断言'] }
  });
  assert.equal(gate.open, true);
  assert.deepEqual(gate.newIssues, ['新增的边界条件没有断言']);
});

test('问题只是空白不同，不算新问题', () => {
  const gate = shouldOpenRepairRound({
    previous: { facts: evidenceFacts(report()), issues: ISSUES },
    current: { facts: evidenceFacts(report()), issues: ['  测试未覆盖  校验失败分支  '] }
  });
  assert.equal(gate.open, false);
});

// --- M3-2：空转分类要能点名「哪几条命令被重复交了」 ----------------------------------

test('命令清单取自执行记录与证据引用，同一轮重复只算一条', () => {
  const outcomes = commandOutcomes(report({
    results: [
      ...report().results,
      {
        stepId: 'step-2',
        tool: 'shell.run',
        status: 'completed',
        args: { command: 'npm test' },
        result: { command: 'npm test', exitCode: 1, stdout: '1 test failed\n', stderr: '' }
      }
    ]
  }));
  assert.deepEqual(outcomes, ['npm test#1']);
});

test('没有退出码概念的动作（写文件）不进命令清单', () => {
  const outcomes = commandOutcomes(report({
    results: [
      { stepId: 'step-9', tool: 'fs.write', status: 'completed', args: { path: 'a.ts' }, result: { bytes: 12 } }
    ],
    evidence: { refs: [] }
  }));
  assert.deepEqual(outcomes, []);
});

test('重复命令：同命令同退出码才算，改了参数或结果都不算', () => {
  const first = report();
  assert.deepEqual(repeatedCommands(null, first), [], '第一轮没有可比对象');
  assert.deepEqual(repeatedCommands(first, report({ roundId: 'round-2' })), ['npm test#1']);
  // 同一条命令但这次跑过了（退出码 1 → 0）：做法没换，结果换了，不该点名让人别跑。
  const fixed = report({
    roundId: 'round-3',
    results: [
      { stepId: 'step-1', tool: 'shell.run', status: 'completed', args: { command: 'npm test' },
        result: { command: 'npm test', exitCode: 0, stdout: 'ok\n', stderr: '' } }
    ],
    evidence: { refs: [{ kind: 'command', command: 'npm test', exitCode: 0, at: 1 }] }
  });
  assert.deepEqual(repeatedCommands(first, fixed), []);
});
