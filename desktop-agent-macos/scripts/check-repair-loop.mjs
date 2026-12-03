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
import test from 'node:test';
import { commandOutcomes, evidenceFacts, repeatedCommands, shouldOpenRepairRound } from '../out-test/shared/repair-loop.js';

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
