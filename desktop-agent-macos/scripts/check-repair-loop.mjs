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
import { buildRepairQuestion, commandOutcomes, deliveryFromReport, evidenceFacts, mergedChecksAcrossReports, repeatedCommands, reportGaps, shouldOpenRepairRound } from '../out-test/shared/repair-loop.js';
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

test('非代码文件写入后用 fs.stat 拿到 sha256：算回读验证，不再反复开修复轮', () => {
  // 真机 2026-12-03：模型写了 genius.html，随后用 fs.stat 拿到 sha256 与行数，
  // 但验证只认 fs.readFile，于是同一项「没有任何成功验证」连开三轮。
  const results = [
    execStep('fs.writeFile', 'completed', { path: 'genius.html', content: '<h1>天才</h1>' }, {
      result: { path: 'genius.html', bytes: 16 }
    }),
    execStep('fs.stat', 'completed', { path: 'genius.html' }, {
      result: { path: 'genius.html', bytes: 16, sha256: 'a'.repeat(64), lines: 1 }
    })
  ];
  const verification = verifyExecution(results);
  assert.equal(verification.verified, true);
  assert.equal(verification.reasons.some(reason => /不能算已验证/.test(reason)), false);
  const completion = assessExecutionCompletion(results, verification);
  assert.equal(completion.status, 'completed');
  assert.equal(completion.blockingFailures.length, 0);
});

test('大文件 fs.stat 没有 sha256：不能冒充回读验证', () => {
  const results = [
    execStep('fs.writeFile', 'completed', { path: 'big.bin', content: 'x' }, {
      result: { path: 'big.bin', bytes: 999_999_999 }
    }),
    execStep('fs.stat', 'completed', { path: 'big.bin' }, {
      result: { path: 'big.bin', bytes: 999_999_999 }
    })
  ];
  assert.equal(verifyExecution(results).verified, false);
});

test('写完静态网页再用 open 打开本轮文件：算运行验证，不能反复开修复轮', () => {
  // 真机 2026-12-03：第 1 轮已经写出 genius.html、open 打开并在浏览器里截图，
  // 但 open 不在运行证据里，于是被判未验证、又开了一轮。
  const results = [
    execStep('fs.writeFile', 'completed', { path: '/tmp/genius.html', content: '<h1>天才</h1>' }, {
      result: { path: '/tmp/genius.html', bytes: 16 }
    }),
    execStep('shell.run', 'completed', { command: 'open /tmp/genius.html' }, {
      result: { command: 'open /tmp/genius.html', exitCode: 0, stdout: '', stderr: '' }
    })
  ];
  const verification = verifyExecution(results);
  assert.equal(verification.checks.run.status, 'passed');
  assert.equal(verification.verified, true);
});

test('open 一个无关文件或网址：不能冒充本轮运行验证', () => {
  const unrelated = [
    execStep('fs.writeFile', 'completed', { path: '/tmp/genius.html', content: '<h1>x</h1>' }, {
      result: { path: '/tmp/genius.html' }
    }),
    execStep('shell.run', 'completed', { command: 'open /tmp/other.html' }, {
      result: { command: 'open /tmp/other.html', exitCode: 0, stdout: '', stderr: '' }
    })
  ];
  assert.equal(verifyExecution(unrelated).verified, false);

  const url = [
    execStep('fs.writeFile', 'completed', { path: '/tmp/genius.html', content: '<h1>x</h1>' }, {
      result: { path: '/tmp/genius.html' }
    }),
    execStep('shell.run', 'completed', { command: 'open https://example.com' }, {
      result: { command: 'open https://example.com', exitCode: 0, stdout: '', stderr: '' }
    })
  ];
  assert.equal(verifyExecution(url).verified, false);
});

test('写完文件后用 app.open 打开本轮交付物：同样算运行验证', () => {
  // 真机 2026-12-03 第二次：模型没有走 shell 的 open，而是用 app.open 打开
  // genius.html（exitCode=0、opened=true），仍被判未验证并进入第 2 轮。
  const results = [
    execStep('fs.writeFile', 'completed', { path: '/tmp/genius.html', content: '<h1>天才</h1>' }, {
      result: { path: '/tmp/genius.html', bytes: 16 }
    }),
    execStep('app.open', 'completed', { path: '/tmp/genius.html' }, {
      result: { opened: true, target: 'path', path: '/tmp/genius.html', exitCode: 0 }
    })
  ];
  const verification = verifyExecution(results);
  assert.equal(verification.checks.run.status, 'passed');
  assert.equal(verification.verified, true);
});

test('open 后接 sleep/echo 的复合命令：主动作仍是打开交付物，算运行验证', () => {
  // 真机 2026-12-03 第二次修复轮：`open "genius.html" && sleep 3 && echo opened`
  // 被旧口径当成「不是 open」而漏判。
  const results = [
    execStep('fs.writeFile', 'completed', { path: '/tmp/genius.html', content: '<h1>天才</h1>' }, {
      result: { path: '/tmp/genius.html', bytes: 16 }
    }),
    execStep('shell.run', 'completed', {
      command: 'open "/tmp/genius.html" && sleep 3 && echo opened'
    }, {
      result: { command: 'open "/tmp/genius.html" && sleep 3 && echo opened', exitCode: 0, stdout: 'opened\n', stderr: '' }
    })
  ];
  assert.equal(verifyExecution(results).verified, true);
});

test('open 出现在复合命令末尾（ls && wc && open）：仍算打开交付物', () => {
  // 真机 2026-12-03 第三次：`ls -l genius.html && wc -c genius.html && open genius.html`。
  const results = [
    execStep('fs.writeFile', 'completed', { path: '/tmp/genius.html', content: '<h1>天才</h1>' }, {
      result: { path: '/tmp/genius.html', bytes: 16 }
    }),
    execStep('shell.run', 'completed', {
      command: 'ls -l /tmp/genius.html && wc -c /tmp/genius.html && open /tmp/genius.html'
    }, {
      result: {
        command: 'ls -l /tmp/genius.html && wc -c /tmp/genius.html && open /tmp/genius.html',
        exitCode: 0,
        stdout: '16 /tmp/genius.html\n',
        stderr: ''
      }
    })
  ];
  assert.equal(verifyExecution(results).verified, true);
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

test('printf 回显退出码的包装同样不算换了做法', () => {
  const base = report({
    results: [
      { stepId: 's1', tool: 'shell.run', status: 'completed', args: { command: 'npm test' }, result: { exitCode: 1, stdout: '> test', stderr: '' } }
    ],
    verification: undefined
  });
  const wrapped = report({
    roundId: 'round-2',
    results: [
      {
        stepId: 's2',
        tool: 'shell.run',
        status: 'completed',
        args: { command: `npm test 2>&1; printf '\\n__EXIT__=%s\\n' "$?"` },
        result: { exitCode: 0, stdout: '> test\n__EXIT__=1\n', stderr: '' }
      }
    ],
    verification: undefined
  });
  assert.deepEqual(evidenceFacts(wrapped), evidenceFacts(base));
  assert.deepEqual(commandOutcomes(wrapped), ['npm test#1']);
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

test('同一验证缺口重复：评审无新问题、验证结论不变，重写文件也不再开轮', () => {
  // 真机 2026-12-03：每轮重写同一个 HTML，内容哈希不同 → 事实指纹变了 →
  // 闸门误判为「有进展」；但评审问题与验证结论一字未变，于是第 4 轮又开了。
  const gap = '改了文件，但没有任何成功的构建 / 运行 / 测试 / 诊断：本轮不能算已验证';
  const gate = shouldOpenRepairRound({
    previous: {
      facts: ['write:fs.writeFile:completed:aaaa', 'changed:/tmp/genius.html'],
      issues: ['app.open 执行失败：app 与 path 必须给出且只给出一个', gap],
      verification: 'PARTIAL'
    },
    current: {
      facts: ['write:fs.writeFile:completed:bbbb', 'changed:/tmp/genius.html'],
      issues: [gap],
      verification: 'PARTIAL'
    }
  });
  assert.equal(gate.open, false);
  assert.equal(gate.newFacts, 1, '重写确实产生了新哈希，但新哈希不等于修复进展');
  assert.match(gate.reason, /验证结论仍与上一轮相同/);
  assert.match(gate.reason, /自动修复到此为止/);
});

test('同一验证缺口但项内失败数下降：允许继续修复', () => {
  const gap = '改了文件，但没有任何成功的构建 / 运行 / 测试 / 诊断：本轮不能算已验证';
  const gate = shouldOpenRepairRound({
    previous: {
      facts: ['check:tests:failed', 'write:fs.writeFile:completed:aaaa'],
      issues: [gap],
      verification: 'PARTIAL',
      gaps: ['criterion-1', 'criterion-2']
    },
    current: {
      facts: ['check:tests:failed', 'write:fs.writeFile:completed:bbbb'],
      issues: [gap],
      verification: 'PARTIAL',
      gaps: ['criterion-1', 'criterion-2'],
      progressAdvanced: true
    }
  });
  assert.equal(gate.open, true);
  assert.match(gate.reason, /项内检查出现可核验进展/);
});

test('项内进展未成立时，同一验证缺口仍然停下', () => {
  const gap = '改了文件，但没有任何成功的构建 / 运行 / 测试 / 诊断：本轮不能算已验证';
  const gate = shouldOpenRepairRound({
    previous: {
      facts: ['check:tests:failed', 'write:fs.writeFile:completed:aaaa'],
      issues: [gap],
      verification: 'PARTIAL',
      gaps: ['criterion-1', 'criterion-2']
    },
    current: {
      facts: ['check:tests:failed', 'write:fs.writeFile:completed:bbbb'],
      issues: [gap],
      verification: 'PARTIAL',
      gaps: ['criterion-1', 'criterion-2'],
      progressAdvanced: false
    }
  });
  assert.equal(gate.open, false);
  assert.match(gate.reason, /验证结论仍与上一轮相同/);
});

test('未传 progressAdvanced 的旧调用方保持原有闸门行为', () => {
  const gap = '改了文件，但没有任何成功的构建 / 运行 / 测试 / 诊断：本轮不能算已验证';
  const gate = shouldOpenRepairRound({
    previous: {
      facts: ['check:tests:failed', 'write:fs.writeFile:completed:aaaa'],
      issues: [gap],
      verification: 'PARTIAL',
      gaps: ['criterion-1', 'criterion-2']
    },
    current: {
      facts: ['check:tests:failed', 'write:fs.writeFile:completed:bbbb'],
      issues: [gap],
      verification: 'PARTIAL',
      gaps: ['criterion-1', 'criterion-2']
    }
  });
  assert.equal(gate.open, false);
  assert.match(gate.reason, /验证结论仍与上一轮相同/);
});

test('验证结论真的变了：即使没有新评审问题也放行（验证从部分到通过）', () => {
  const issue = '执行改了计划里没有的文件：/tmp/extra.html';
  const gate = shouldOpenRepairRound({
    previous: {
      facts: ['write:fs.writeFile:completed:aaaa'],
      issues: [issue],
      verification: 'PARTIAL'
    },
    current: {
      facts: ['write:fs.writeFile:completed:bbbb', 'check:run:passed'],
      issues: [issue],
      verification: 'PASSED'
    }
  });
  assert.equal(gate.open, true);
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

test('用户明确要求截图时，截图失败是交付缺口，不能按辅助失败忽略', () => {
  const results = [
    execStep('fs.writeFile', 'completed', { path: 'page.html', content: '<h1>x</h1>' }, {
      result: { path: 'page.html', sha256: 'h' }
    }),
    execStep('shell.run', 'completed', { command: 'npm test' }, { result: { exitCode: 0 } }),
    execStep('screen.capture', 'failed', {}, { error: '没有屏幕录制权限' })
  ];
  const verification = verifyExecution(results);
  assert.equal(verification.verified, true);
  const auxiliary = assessExecutionCompletion(results, verification);
  assert.equal(auxiliary.status, 'completed', '没要求截图时，辅助失败不该阻塞');
  const required = assessExecutionCompletion(results, verification, {
    requiredTools: new Set(['screen.capture'])
  });
  assert.equal(required.status, 'partial');
  assert.equal(required.blockingFailures.length, 1);
});

// FV-03：三个失败减少到一个是真实进展；同一缺口换壳/重写不是。
test('未满足条件从 3 个减少到 1 个：总状态仍失败也允许在预算内继续修复', () => {
  const previous = report({
    roundId: 'round-1',
    status: 'partial',
    results: [
      { stepId: 's1', tool: 'shell.run', status: 'failed', args: { command: 'npm test' }, result: { exitCode: 1 } },
      { stepId: 's2', tool: 'shell.run', status: 'failed', args: { command: 'npm run build' }, result: { exitCode: 1 } },
      { stepId: 's3', tool: 'shell.run', status: 'failed', args: { command: 'npm run lint' }, result: { exitCode: 1 } }
    ],
    verification: {
      verified: false, reasons: [], changedFiles: 0,
      checks: {
        compile: { status: 'failed' }, run: { status: 'skipped' },
        tests: { status: 'failed' }, diagnostics: { status: 'failed', errors: 1, warnings: 0 },
        changedFiles: []
      }
    }
  });
  const current = report({
    roundId: 'round-2',
    status: 'partial',
    results: [
      { stepId: 's4', tool: 'shell.run', status: 'failed', args: { command: 'npm test' }, result: { exitCode: 1 } }
    ],
    verification: {
      verified: false, reasons: [], changedFiles: 0,
      checks: {
        compile: { status: 'passed' }, run: { status: 'skipped' },
        tests: { status: 'failed' }, diagnostics: { status: 'passed', errors: 0, warnings: 0 },
        changedFiles: []
      }
    }
  });
  assert.ok(reportGaps(previous).length > reportGaps(current).length);
  const gate = shouldOpenRepairRound({
    previous: { facts: evidenceFacts(previous), issues: ['测试失败'], verification: 'FAILED', gaps: reportGaps(previous) },
    current: { facts: evidenceFacts(current), issues: ['测试失败'], verification: 'FAILED', gaps: reportGaps(current) }
  });
  assert.equal(gate.open, true);
  assert.match(gate.reason, /从 3 项减少到 1 项|条件从 \d+ 项减少到 \d+ 项/);
});

test('未满足条件一模一样：即使又写了文件，也不继续开修复轮', () => {
  const gapReport = (roundId, hash) => report({
    roundId,
    status: 'partial',
    results: [
      { stepId: 's1', tool: 'fs.writeFile', status: 'completed', args: { path: 'a.ts', content: hash }, result: { path: 'a.ts', sha256: hash } },
      { stepId: 's2', tool: 'shell.run', status: 'completed', args: { command: 'npm test' }, result: { exitCode: 1 } }
    ],
    verification: {
      verified: false, reasons: [], changedFiles: 1, changedPaths: ['a.ts'],
      checks: {
        compile: { status: 'passed' }, run: { status: 'skipped' },
        tests: { status: 'failed' }, diagnostics: { status: 'passed', errors: 0, warnings: 0 },
        changedFiles: ['a.ts']
      }
    }
  });
  const previous = gapReport('round-1', 'aaaa');
  const current = gapReport('round-2', 'bbbb');
  assert.deepEqual(reportGaps(previous), reportGaps(current));
  const gate = shouldOpenRepairRound({
    previous: { facts: evidenceFacts(previous), issues: [], verification: 'FAILED', gaps: reportGaps(previous) },
    current: { facts: evidenceFacts(current), issues: [], verification: 'FAILED', gaps: reportGaps(current) }
  });
  assert.equal(gate.open, false, '重写同一个文件不是进展');
  assert.equal(gate.newFacts, 1, '内容哈希确实变了，但不足以续轮');
});

test('修复轮带上失败依据：未满足条件与验证理由可见，用户原话保留', () => {
  const failed = report({
    roundId: 'round-1',
    status: 'partial',
    results: [
      { stepId: 's1', tool: 'fs.writeFile', status: 'completed', args: { path: 'src/a.js' }, result: { path: 'src/a.js', sha256: 'h' } }
    ],
    verification: {
      verified: false,
      reasons: ['测试证据发生在最后一次相关修改之前，已过期：需要重新验证', '测试失败（npm test，退出码 1）'],
      changedFiles: 1,
      changedPaths: ['src/a.js'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'skipped', stale: true },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/a.js']
      }
    }
  });
  const question = buildRepairQuestion('把测试修好', failed);
  assert.match(question, /^继续当前任务/, '修复轮不再重发原任务，避免从头重做');
  assert.doesNotMatch(question, /^把测试修好/, '原任务已在历史里，不重复');
  assert.match(question, /测试证据已过期/);
  assert.match(question, /测试失败（npm test，退出码 1）/);
  assert.doesNotMatch(question, /你是|研究伙伴|请以/);
});

test('修复轮没有可定位缺口时也不假装有：如实写交付未确认', () => {
  const clean = report({
    roundId: 'round-2',
    status: 'completed',
    results: [],
    evidence: { refs: [] },
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 0,
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'skipped' },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: []
      }
    }
  });
  assert.deepEqual(reportGaps(clean), []);
  const question = buildRepairQuestion('继续', clean);
  assert.match(question, /没有可定位的未满足条件/);
  assert.match(question, /交付仍未确认/);
});

test('跨轮合并：最后一轮全部 skipped 时，交付结论仍是 FAILED（FV-07 V06）', () => {
  const first = report();
  const second = report({
    roundId: 'round-2',
    results: [],
    evidence: { refs: [] },
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: ['本轮没有写操作，无需验证'],
      changedFiles: 0,
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'skipped' },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: []
      }
    }
  });
  const merged = mergedChecksAcrossReports([first, second]);
  assert.equal(merged.tests.status, 'failed');
  assert.equal(deliveryFromReport(second, 'UNKNOWN', [first, second]).verification, 'FAILED');
  // 只给最后一轮（修复闸门比较「这一轮」有没有新证据）时仍按本轮事实算。
  assert.equal(deliveryFromReport(second, 'UNKNOWN').verification, 'PASSED');
});

test('过期检查没有被后轮替代：跨轮合并保留 stale，交付结论不是 PASSED', () => {
  const first = report();
  first.verification = {
    verified: false,
    fullyVerified: false,
    reasons: ['测试证据已过期，需要重新验证'],
    changedFiles: 2,
    changedPaths: ['README.md', 'src/b.js'],
    checks: {
      compile: { status: 'skipped' },
      run: { status: 'skipped' },
      tests: { status: 'skipped', stale: true, exitCode: 0, command: 'npm test' },
      diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
      changedFiles: ['README.md', 'src/b.js']
    }
  };
  const second = report({
    roundId: 'round-2',
    results: [],
    evidence: { refs: [] },
    verification: {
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
    }
  });
  const merged = mergedChecksAcrossReports([first, second]);
  assert.equal(merged.tests.stale, true, '后轮用别的检查替代，不能冲掉过期测试');
  assert.equal(deliveryFromReport(second, 'UNKNOWN', [first, second]).verification, 'PARTIAL', '不能判 PASSED');

  // 后轮真的重跑测试并通过时，可以覆盖过期的旧证据。
  const third = report({
    roundId: 'round-3',
    results: [],
    evidence: { refs: [] },
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 0,
      changedPaths: [],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'passed', exitCode: 0, command: 'npm test' },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: []
      }
    }
  });
  assert.equal(mergedChecksAcrossReports([first, second, third]).tests.stale, undefined);
  assert.equal(deliveryFromReport(third, 'UNKNOWN', [first, second, third]).verification, 'PASSED');
});

test('未计划的辅助 run 过期不阻断最终测试收口', () => {
  const first = report();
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
  const second = report({
    roundId: 'round-2',
    results: [],
    evidence: { refs: [] },
    verification: {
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
    }
  });
  const merged = mergedChecksAcrossReports([first, second], { requiredKinds: ['tests'] });
  assert.equal(merged.run.stale, undefined, '辅助 run 不在计划要求里，过期不能算未复验');
  assert.equal(deliveryFromReport(second, 'UNKNOWN', [first, second]).verification, 'PASSED');
});

test('最后一轮自身带未计划辅助 run 过期，仍按最终测试收口', () => {
  const first = report();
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
  const last = report({
    roundId: 'round-2',
    results: [],
    evidence: { refs: [] },
    verification: {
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
    }
  });
  const merged = mergedChecksAcrossReports([first, last], { requiredKinds: ['tests'] });
  assert.equal(merged.run.stale, undefined, '最后一轮的辅助 run 过期也不能变成未复验的运行要求');
  assert.equal(deliveryFromReport(last, 'UNKNOWN', [first, last]).verification, 'PASSED');
});

test('修复轮点明必须重跑的命令，不用别的检查替代', () => {
  const broken = report();
  broken.verification = {
    verified: false,
    fullyVerified: false,
    reasons: ['测试证据已过期，需要重新验证'],
    changedFiles: 1,
    changedPaths: ['src/b.js'],
    checks: {
      compile: { status: 'skipped' },
      run: { status: 'skipped' },
      tests: { status: 'skipped', stale: true, exitCode: 0, command: 'npm test' },
      diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
      changedFiles: ['src/b.js']
    }
  };
  const question = buildRepairQuestion('原话', broken);
  assert.match(question, /必须用同一条命令重新执行/);
  assert.match(question, /测试：npm test/);
});

test('检查点命令不算运行证据，修复轮不能要求重跑已存在的组', () => {
  const broken = report();
  broken.verification = {
    verified: false,
    fullyVerified: false,
    plannedKinds: ['run', 'tests'],
    reasons: ['运行证据已过期，需要重新验证', '测试失败（npm test，退出码 1）'],
    changedFiles: 1,
    changedPaths: ['src/f005.js'],
    checks: {
      compile: { status: 'skipped' },
      run: {
        status: 'skipped',
        stale: true,
        exitCode: 0,
        command: 'node scripts/record-checkpoint.mjs 01'
      },
      tests: { status: 'failed', exitCode: 1, command: 'npm test' },
      diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
      changedFiles: ['src/f005.js']
    }
  };
  assert.deepEqual(reportGaps(broken), ['check:tests:failed'], '检查点不能变成运行缺口');
  const question = buildRepairQuestion('原话', broken);
  assert.match(question, /测试：npm test/);
  assert.doesNotMatch(question, /record-checkpoint/, '不能让模型重跑已存在的检查点');
  assert.doesNotMatch(question, /运行：/, '辅助检查点不能占运行重跑项');
});

test('必需截图：没有截图调用时挡住，文本交付不能顶替', () => {
  const results = [
    execStep('fs.writeFile', 'completed', { path: 'note.txt', content: 'hello' }, { result: { path: 'note.txt' } })
  ];
  const verification = verifyExecution(results);
  const completion = assessExecutionCompletion(results, verification, { requireScreenshot: true });
  assert.equal(completion.status, 'partial');
  assert.ok(completion.reasons.some(reason => /用户要求截图/.test(reason)));
});

test('必需截图：截图调用失败时挡住，即便文本已交付', () => {
  const results = [
    execStep('fs.writeFile', 'completed', { path: 'note.txt' }, { result: { path: 'note.txt' } }),
    execStep('screen.capture', 'failed', {}, { error: '权限被拒' })
  ];
  const verification = verifyExecution(results);
  const completion = assessExecutionCompletion(results, verification, {
    requireScreenshot: true,
    requiredTools: new Set(['screen.capture'])
  });
  assert.equal(completion.status, 'partial');
});

test('必需截图：CLI 经 shell.run 的 screencapture + 图片产物算交付', () => {
  const results = [
    execStep('shell.run', 'completed', { command: 'screencapture -x shot.png' }, {
      result: { exitCode: 0, changedPaths: ['shot.png'] }
    }),
    execStep('fs.writeFile', 'completed', { path: 'note.txt' }, { result: { path: 'note.txt' } })
  ];
  const verification = verifyExecution(results);
  const completion = assessExecutionCompletion(results, verification, { requireScreenshot: true });
  assert.equal(completion.status, 'completed');
});

test('必需截图：CLI 截图命令没有产物仍挡住', () => {
  const results = [
    execStep('shell.run', 'completed', { command: 'screencapture -x shot.png' }, { result: { exitCode: 0 } }),
    execStep('fs.writeFile', 'completed', { path: 'note.txt' }, { result: { path: 'note.txt' } })
  ];
  const verification = verifyExecution(results);
  const completion = assessExecutionCompletion(results, verification, { requireScreenshot: true });
  assert.equal(completion.status, 'partial');
});

test('辅助截图失败（用户没要求截图）不阻塞文本交付', () => {
  const results = [
    execStep('fs.writeFile', 'completed', { path: 'note.txt' }, { result: { path: 'note.txt' } }),
    execStep('fs.readFile', 'completed', { path: 'note.txt' }, { result: { path: 'note.txt', content: 'hello' } }),
    execStep('screen.capture', 'failed', {}, { error: '权限被拒' })
  ];
  const verification = verifyExecution(results);
  const completion = assessExecutionCompletion(results, verification, {});
  assert.equal(completion.status, 'completed');
});

test('V07 换 shell 包装：同一失败与同一评审问题不再多开一轮', () => {
  const first = report();
  const wrapped = report({
    roundId: 'round-wrapper',
    createdAt: 2,
    results: [{
      stepId: 'step-1', tool: 'shell.run', status: 'completed', verified: false, durationMs: 1,
      args: { command: 'npm test | cat' },
      result: { command: 'npm test | cat', exitCode: 0, stdout: '1 test failed\n', stderr: '' }
    }],
    evidence: { refs: [{ kind: 'command', command: 'npm test | cat', exitCode: 0, at: 2 }] }
  });
  const gate = shouldOpenRepairRound({
    previous: {
      facts: evidenceFacts(first), issues: ISSUES,
      verification: 'FAILED', gaps: reportGaps(first)
    },
    current: {
      facts: evidenceFacts(wrapped), issues: [...ISSUES],
      verification: 'FAILED', gaps: reportGaps(wrapped)
    }
  });
  assert.equal(gate.open, false, '换包装不是新证据，不得再开一轮');
  assert.equal(gate.newFacts, 0);
  assert.deepEqual(gate.newIssues, []);
});
