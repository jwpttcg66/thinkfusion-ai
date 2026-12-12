/**
 * 交付清单：写文件只回路径+字节、编译只打印产物名时，也必须列得出改动与产物。
 *
 * Run with: npm run test:delivery-artifacts
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { projectTaskView } from '../out-test/shared/task-view.js';
import { buildTaskConversation } from '../out-test/shared/task-conversation.js';

const events = [{
  type: 'report.ready', at: 1000, taskId: 't1', roundId: 'r1',
  report: {
    verification: {
      verified: true, reasons: [], changedFiles: 2,
      changedPaths: ['hello-jwp/README.md'],
      checks: { compile: { status: 'passed', output: 'target/hello-jwp.jar' }, run: { status: 'passed', output: 'hello jwp' } }
    },
    results: [
      { tool: 'fs.writeFile', result: { path: '/tmp/p/HelloJwp.java', created: false, replaced: true, bytes: 506 } },
      { tool: 'shell.run', result: { cwd: '/tmp/p', command: 'ls -l out/com/example', stdout: 'total 8\n-rw-r--r-- HelloJwp.class\n' } }
    ]
  }
}];

test('fs.writeFile 的路径与字节进改动清单，验证器 changedPaths 兜底补齐', () => {
  const view = projectTaskView(events);
  assert.equal(view.changes.length, 2);
  assert.deepEqual(view.changes[0], { path: '/tmp/p/HelloJwp.java', replaced: true, bytes: 506 });
  assert.deepEqual(view.changes[1], { path: 'hello-jwp/README.md' });
});

test('编译/运行命令打印的 class、jar 进工程产物清单', () => {
  const view = projectTaskView(events);
  assert.deepEqual(view.artifacts.map(item => item.path).sort(), [
    '/tmp/p/HelloJwp.class',
    'target/hello-jwp.jar'
  ]);
});

test('结论里写出真实产物数量，不把模型一句话当交付', () => {
  const entries = buildTaskConversation(events, {
    prompt: '写一个 java 工程', summary: '任务完成', status: 'completed'
  });
  const conclusion = entries.find(entry => entry.kind === 'conclusion');
  assert.ok(conclusion);
  assert.ok(conclusion.facts.includes('改动 2 个文件'));
  assert.ok(conclusion.facts.includes('目标物 4 个') || conclusion.facts.some(item => /目标物 \d+ 个/.test(item)));
  assert.ok(conclusion.deliverables?.some(path => /HelloJwp\.java/.test(path)));
  assert.ok(conclusion.deliverables?.some(path => /HelloJwp\.class/.test(path)));
});

test('多轮报告：最后一轮只有验证时，结论仍保留前轮写出的交付文件', () => {
  const multi = [
    {
      type: 'report.ready', at: 1000, taskId: 't1', roundId: 'r1',
      report: {
        status: 'completed',
        verification: {
          verified: false, reasons: ['诊断未跑'], changedFiles: 1,
          changedPaths: ['java-hello-demo/HelloWorld.java'],
          checks: { compile: { status: 'passed' }, tests: { status: 'skipped' }, diagnostics: { status: 'skipped' } }
        },
        results: [
          { tool: 'fs.mkdir', status: 'completed', result: { path: '/tmp/java-hello-demo', created: true } },
          { tool: 'fs.writeFile', status: 'completed', result: { path: '/tmp/java-hello-demo/HelloWorld.java', created: true, bytes: 120 } },
          { tool: 'shell.run', status: 'completed', result: { cwd: '/tmp/java-hello-demo', command: 'javac HelloWorld.java', stdout: '' } }
        ]
      }
    },
    {
      type: 'report.ready', at: 2000, taskId: 't1', roundId: 'r2',
      report: {
        status: 'completed',
        verification: {
          verified: true, reasons: [], changedFiles: 0, changedPaths: [],
          checks: { compile: { status: 'passed' }, run: { status: 'passed', output: 'Hello World' }, tests: { status: 'skipped' }, diagnostics: { status: 'skipped' } }
        },
        results: [
          { tool: 'shell.run', status: 'completed', result: { cwd: '/tmp/java-hello-demo', command: 'javac HelloWorld.java && java HelloWorld', stdout: 'Hello World\n' } }
        ]
      }
    },
    { type: 'task.completed', at: 2100, taskId: 't1', summary: '任务完成' }
  ];
  const entries = buildTaskConversation(multi, { prompt: '写 hello', status: 'completed' });
  const conclusion = entries.find(entry => entry.kind === 'conclusion');
  assert.ok(conclusion, '必须有结论卡');
  assert.ok(conclusion.deliverables?.some(path => /HelloWorld\.java/.test(path)),
    '前轮写出的源码不得被后轮空报告冲掉');
  assert.ok(conclusion.deliverables?.some(path => /java-hello-demo/.test(path)),
    '前轮创建的目录仍须在目标物里');
  assert.ok(conclusion.facts.some(item => /目标物 \d+ 个/.test(item)));
  assert.equal(conclusion.facts.includes('没有记录到交付文件'), false);
});

test('blocked 任务也必须给出最终结论与目标物栏，不能把规则审核写成通过', () => {
  const blocked = [
    {
      type: 'plan.ready', at: 1000, taskId: 't-blocked', roundId: 'r1',
      plan: {
        planId: 'p1', taskId: 't-blocked', roundId: 'r1',
        title: '删除编译产物', description: '清理构建产物', completion: '源文件仍在',
        steps: [{ id: 's1', tool: 'fs.remove', args: { path: 'LocalTimeDemo.class' } }],
        warnings: []
      }
    },
    {
      type: 'review.ready', at: 1100, taskId: 't-blocked', roundId: 'r1',
      reviewer: '本机规则', backend: 'rules',
      verdict: '规则审核通过，未调用模型', issues: [], needsFix: false,
      modelReview: { model: false, reason: '单模型关闭模型审核', factors: ['risk=L3'] },
      modelReviewRequired: true,
      reviewSkippedReason: '模型审核未执行：单模型关闭模型审核'
    },
    {
      type: 'task.updated', at: 1200,
      task: { taskId: 't-blocked', status: 'blocked', error: '高风险计划需要你确认后才执行' }
    }
  ];
  const entries = buildTaskConversation(blocked, {});
  const conclusion = entries.find(entry => entry.kind === 'conclusion');
  assert.ok(conclusion, 'blocked 任务必须有结论卡');
  assert.match(conclusion.text, /高风险计划需要你确认/);
  assert.deepEqual(conclusion.deliverables, []);
  assert.ok(conclusion.facts.includes('没有记录到交付文件'));
  assert.ok(conclusion.facts.some(item => /本机规则审核/.test(item)));
  assert.ok(conclusion.facts.some(item => /模型评审未执行/.test(item)));
  assert.equal(conclusion.facts.includes('独立评审：通过'), false);
  assert.equal(conclusion.tone, 'warn');
});

test('多轮里被删除的目标物：保留删除事实，不再算当前交付', () => {
  const multi = [
    {
      type: 'report.ready', at: 1000, taskId: 't-del', roundId: 'r1',
      report: {
        status: 'completed',
        verification: {
          verified: true, fullyVerified: true, reasons: [], changedFiles: 2,
          changedPaths: ['src/a.ts', 'tmp/old.log'],
          checks: {
            compile: { status: 'passed' }, run: { status: 'passed' },
            tests: { status: 'passed' }, diagnostics: { status: 'passed', errors: 0, warnings: 0 }
          }
        },
        results: [
          { tool: 'fs.writeFile', status: 'completed', args: { path: 'src/a.ts' }, result: { path: '/tmp/p/src/a.ts', sha256: 'h' } },
          { tool: 'fs.writeFile', status: 'completed', args: { path: 'tmp/old.log' }, result: { path: '/tmp/p/tmp/old.log', sha256: 'g' } }
        ]
      }
    },
    {
      type: 'report.ready', at: 2000, taskId: 't-del', roundId: 'r2',
      report: {
        status: 'completed',
        verification: { verified: true, fullyVerified: true, reasons: [], changedFiles: 1, changedPaths: ['tmp/old.log'] },
        results: [
          { tool: 'fs.remove', status: 'completed', args: { path: 'tmp/old.log' }, result: { path: '/tmp/p/tmp/old.log' } }
        ]
      }
    }
  ];
  const entries = buildTaskConversation(multi, { prompt: '清理旧日志', summary: '清理完成', status: 'completed' });
  const conclusion = entries.find(entry => entry.kind === 'conclusion');
  assert.ok(conclusion);
  assert.ok(conclusion.deliverables.some(path => /src\/a\.ts/.test(path)), '未被删除的交付必须保留');
  assert.equal(conclusion.deliverables.some(path => /old\.log/.test(path)), false, '删除的文件不能继续冒充当前交付');
  assert.ok(conclusion.facts.some(fact => /删除 1 个文件/.test(fact)));
});

// FV 最终矩阵：CLI 源端执行用 rm 删除旧文件，结论不能继续把它算当前交付。
test('CLI 进程级 removedPaths：旧文件移出目标物，删除事实进结论', () => {
  const events = [
    {
      type: 'report.ready', at: 1000, taskId: 't-cli-del', roundId: 'r1',
      report: {
        status: 'completed',
        verification: { verified: true, fullyVerified: true, reasons: [], changedFiles: 2, changedPaths: ['keep.txt', 'old.txt'] },
        results: [
          { tool: 'agent.exec', status: 'completed', args: { cli: 'qoder' }, result: { changedPaths: ['keep.txt', 'old.txt'] } }
        ]
      }
    },
    {
      type: 'report.ready', at: 2000, taskId: 't-cli-del', roundId: 'r2',
      report: {
        status: 'completed',
        verification: { verified: true, fullyVerified: true, reasons: [], changedFiles: 1, changedPaths: ['old.txt'] },
        results: [
          { tool: 'agent.exec', status: 'completed', args: { cli: 'qoder' }, result: { changedPaths: ['old.txt'], removedPaths: ['old.txt'] } }
        ]
      }
    }
  ];
  const entries = buildTaskConversation(events, { prompt: '删除 old.txt', summary: '删除完成', status: 'completed' });
  const conclusion = entries.find(entry => entry.kind === 'conclusion');
  assert.ok(conclusion);
  assert.ok(conclusion.deliverables.includes('keep.txt'), '未删除的文件必须保留');
  assert.equal(conclusion.deliverables.includes('old.txt'), false, 'CLI 删除的文件不能继续冒充当前交付');
  assert.ok(conclusion.facts.some(fact => /删除 1 个文件/.test(fact)));
});
