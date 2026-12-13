/**
 * ADR 0012 / 任务书 §6：执行后审核的触发、降级与意见身份。
 *
 * 三条底线要能被断言：
 * 1. **值不值得花这次调用由系统判，审核结论由模型判。** 低风险 + 验证通过 + 规则
 *    没有事实问题才允许跳过；跳过要留下能回查的依据，不能被读成「模型确认过没问题」。
 * 2. **规则层只能加强不能削弱。** 计划与执行的一致性、权限与安全约束、变更幅度
 *    是这次补上的三项；但「计划里本来就写了的危险动作」不得算成执行偏差，
 *    否则每轮凭空多一条待修项，修复轮永远关不掉。
 * 3. **意见身份必须跨轮稳定。** `issueId` 一旦带上时间戳，用户点过的「拒绝/暂缓」
 *    就追不到下一轮，这正是真机无限修复循环的根因（任务书 A05）。
 *
 * Run with: npm run test:exec-review
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  applyReviewDispositions,
  collectExecutionFacts,
  collectReviewStream,
  reviewDecisionInput,
  reviewExecution,
  ruleReview,
  shouldModelReviewExecution,
  structureReviewIssues
} from '../out-test/main/engineering/review.js';
import { stagedVerificationOf } from '../out-test/shared/staged-verification.js';

function plan(steps, extra = {}) {
  return {
    id: 'p1',
    title: '修一个解析 bug',
    description: '改 parse.ts 并跑测试',
    steps,
    completion: { condition: 'npm test 通过' },
    ...extra
  };
}

function report(results, extra = {}) {
  return {
    status: 'completed',
    results,
    errors: [],
    nextAction: 'complete',
    ...extra
  };
}

function step(tool, args = {}, over = {}) {
  return {
    stepId: over.stepId ?? `${tool}-${String(Math.random())}`,
    tool,
    status: 'completed',
    verified: true,
    durationMs: 12,
    args,
    ...over
  };
}

const passedChecks = {
  verified: true,
  reasons: [],
  changedFiles: 0,
  checks: {
    compile: { status: 'passed' },
    run: { status: 'skipped' },
    tests: { status: 'passed' },
    diagnostics: { status: 'passed', errors: 0, warnings: 0 },
    changedFiles: []
  }
};

// ---------------------------------------------------------------------------
// §6.4 触发判据
// ---------------------------------------------------------------------------

test('低风险且验证通过：规则审核即可，不调用模型（P0-A06）', async () => {
  const p = plan([{ id: '1', tool: 'fs.readFile', args: { path: 'src/a.ts' } }]);
  const r = report([step('fs.readFile', { path: 'src/a.ts' })], { verification: passedChecks });
  const gate = shouldModelReviewExecution(r, p, []);
  assert.equal(gate.model, false, gate.reason);
  assert.match(gate.skippedReason ?? '', /执行结果验证照常执行/);

  let asked = 0;
  const verdict = await reviewExecution(r, p, {
    ask: async () => {
      asked += 1;
      return '【结论】通过';
    }
  });
  assert.equal(asked, 0, '跳过了就不该碰模型');
  assert.equal(verdict.backend, 'rules');
  assert.equal(verdict.needsFix, false);
  assert.equal(verdict.modelReview?.model, false);
  assert.match(verdict.verdict, /未调用模型/);
});

test('L3 要求模型审核但没有可用调用口时，不能谎称模型已调用', async () => {
  const p = plan([{ id: '1', tool: 'fs.readFile', args: { path: 'src/a.ts' } }], { kind: 'design' });
  const r = report([step('fs.readFile', { path: 'src/a.ts' })], { verification: passedChecks });
  const verdict = await reviewExecution(r, p, {});
  assert.equal(verdict.backend, 'rules');
  assert.equal(verdict.modelReview?.model, false);
  assert.match(verdict.reviewSkippedReason ?? '', /没有可用模型|未调用|不可用/);
});

test('跳过模型审核的依据要能逐条回查，不是一句「不需要」', () => {
  const p = plan([{ id: '1', tool: 'fs.readFile', args: { path: 'src/a.ts' } }]);
  const r = report([step('fs.readFile', { path: 'src/a.ts' })], { verification: passedChecks });
  const gate = shouldModelReviewExecution(r, p, []);
  for (const key of ['risk=', 'policy.modelReview=', 'verification=', 'ruleIssues=', 'changedFiles=', 'gate.missing=']) {
    assert.ok(gate.factors.some(factor => factor.startsWith(key)), `依据缺 ${key}：${gate.factors.join(' | ')}`);
  }
});

test('规则层发现事实问题时升级审核：规则结论必须参与判断（A02 的反面）', () => {
  const p = plan([
    { id: '1', tool: 'fs.writeFile', args: { path: 'src/a.ts' } },
    { id: '2', tool: 'test.run', args: { command: 'npm test' } }
  ]);
  const r = report(
    [
      step('fs.writeFile', { path: 'src/a.ts' }),
      step('test.run', { command: 'npm test' }, { status: 'failed', error: '2 个用例失败' })
    ],
    { verification: { ...passedChecks, verified: false, reasons: ['测试未通过'] } }
  );
  const base = ruleReview(r, p);
  assert.ok(base.issues.some(issue => /测试未通过/.test(issue)), base.issues.join(' | '));
  const gate = shouldModelReviewExecution(r, p, base.issues, base.facts);
  assert.equal(gate.model, true);
  assert.match(gate.reason, /规则审核发现/);
});

test('已恢复/辅助调用失败不再作为待修问题，避免完成的任务反复开修复轮', () => {
  const p = plan([{ id: '1', tool: 'fs.writeFile', args: { path: 'hello.html' } }]);
  const r = report(
    [
      step('fs.writeFile', { path: 'hello.html' }, { result: { path: 'hello.html' } }),
      step('fs.readFile', { path: 'hello.html' }, { result: { path: 'hello.html', content: '<h1>hello</h1>' } }),
      step('computer.screenshot', { target: 'screen' }, { status: 'failed', error: '没有屏幕录制权限' }),
      step('app.open', { path: 'hello.html' }, { status: 'failed', error: '应用未响应' })
    ],
    {
      verification: {
        verified: true,
        fullyVerified: true,
        reasons: [],
        changedFiles: 1,
        changedPaths: ['hello.html'],
        checks: {
          compile: { status: 'skipped' },
          run: { status: 'skipped' },
          tests: { status: 'skipped' },
          diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
          changedFiles: ['hello.html']
        }
      }
    }
  );
  const base = ruleReview(r, p);
  assert.deepEqual(base.issues, [], base.issues.join(' | '));
  assert.match(base.summary, /2 条为辅助失败/);
});

test('阶段待续：定向测试通过、全量测试暂时失败时不再重复生成待修问题', () => {
  const p = plan([
    { id: '1', tool: 'fs.writeFile', args: { path: 'src/f003.js' } },
    { id: '2', tool: 'test.run', args: { command: 'node --test test/f003.test.js' } },
    { id: '3', tool: 'test.run', args: { command: 'npm test' } }
  ]);
  const r = report(
    [
      step('fs.writeFile', { path: 'src/f003.js' }, { result: { path: 'src/f003.js' } }),
      step('test.run', { command: 'node --test test/f003.test.js' }, {
        result: { exitCode: 0, stdout: 'pass 4' }
      }),
      step('test.run', { command: 'npm test' }, {
        status: 'failed',
        result: { exitCode: 1, stdout: 'failing 16' },
        error: '命令退出码 1'
      })
    ],
    {
      status: 'partial',
      verification: {
        verified: false,
        fullyVerified: false,
        reasons: [
          '测试失败（npm test，退出码 1）',
          '仍未通过：测试失败（npm test，退出码 1）'
        ],
        changedFiles: 1,
        changedPaths: ['src/f003.js'],
        checks: {
          compile: { status: 'skipped' },
          run: { status: 'skipped' },
          tests: { status: 'failed', command: 'npm test', exitCode: 1 },
          diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
          changedFiles: ['src/f003.js']
        }
      }
    }
  );
  const staged = stagedVerificationOf(
    r,
    '全量测试失败数必须逐步下降，并在最后一组降到 0；每回合先跑本回合定向测试直到退出 0。'
  );
  assert.ok(staged);
  const base = ruleReview(r, p, { stagedVerification: staged });
  assert.deepEqual(base.issues, [], base.issues.join(' | '));
  assert.match(base.summary, /阶段待续/);
});

test('高风险但验证通过：仍可触发独立模型审核（P0-A07）', async () => {
  const p = plan([{ id: '1', tool: 'fs.remove', args: { path: 'src/legacy.ts' } }]);
  const r = report([step('fs.remove', { path: 'src/legacy.ts' })], { verification: passedChecks });
  const gate = shouldModelReviewExecution(r, p, []);
  assert.equal(gate.model, true, 'L3 是一定审，不是按需审');
  assert.match(gate.reason, /L3/);

  let asked = 0;
  const verdict = await reviewExecution(r, p, {
    ask: async () => {
      asked += 1;
      return '缺少删除前的备份说明，回滚不了\n【结论】需修复';
    }
  });
  assert.equal(asked, 1);
  assert.equal(verdict.backend, 'model');
  assert.equal(verdict.needsFix, true);
  // 审核发现的问题要能形成可执行修复：每条都得有身份、有描述（P0-A08）。
  const [detail] = verdict.issueDetails ?? [];
  assert.ok(detail?.issueId, '问题必须带身份才能被处置');
  assert.match(detail.description, /缺少删除前的备份说明/);
});

test('变更范围大：即使验证通过也升级审核（§6.2 不能只看验证）', () => {
  const writes = Array.from({ length: 8 }, (_, i) => ({ id: `w${String(i)}`, tool: 'fs.writeFile', args: { path: `src/m${String(i)}.ts` } }));
  const p = plan([...writes, { id: 't', tool: 'test.run', args: { command: 'npm test' } }]);
  const r = report(
    [
      ...writes.map(w => step('fs.writeFile', { path: w.args.path })),
      step('test.run', { command: 'npm test' })
    ],
    {
      verification: {
        ...passedChecks,
        changedFiles: 8,
        changedPaths: writes.map(w => w.args.path),
        insertions: 1200,
        deletions: 300,
        diffAvailable: true,
        checks: { ...passedChecks.checks, changedFiles: writes.map(w => w.args.path) }
      }
    }
  );
  const gate = shouldModelReviewExecution(r, p, []);
  assert.equal(gate.model, true);
  assert.match(gate.reason, /变更范围大/);
});

test('有新的重要风险证据（写在工作区外）：允许升级审核', () => {
  const p = plan([{ id: '1', tool: 'fs.writeFile', args: { path: 'src/a.ts' } }]);
  const r = report([step('fs.writeFile', { path: '/Users/me/.ssh/config' })], {
    verification: {
      ...passedChecks,
      changedFiles: 1,
      changedPaths: ['/Users/me/.ssh/config'],
      checks: { ...passedChecks.checks, changedFiles: ['/Users/me/.ssh/config'] }
    }
  });
  const base = ruleReview(r, p, { workspaceRoot: '/tmp/ws' });
  assert.ok(base.issues.some(issue => /计划里没有的文件/.test(issue)), base.issues.join(' | '));
  const gate = shouldModelReviewExecution(r, p, base.issues, base.facts);
  assert.equal(gate.model, true);
  assert.match(gate.reason, /写到工作区外/);
});

test('拿不到 diff 统计时不算通过：变更范围未知要交给模型', () => {
  const p = plan([{ id: '1', tool: 'fs.writeFile', args: { path: 'src/a.ts' } }]);
  const r = report([step('fs.writeFile', { path: 'src/a.ts' })], {
    verification: {
      ...passedChecks,
      changedFiles: 1,
      changedPaths: ['src/a.ts'],
      diffAvailable: false,
      checks: { ...passedChecks.checks, changedFiles: ['src/a.ts'] }
    }
  });
  const gate = shouldModelReviewExecution(r, p, []);
  assert.equal(gate.model, true);
  assert.match(gate.reason, /改动量取不到/);
});

// ---------------------------------------------------------------------------
// §6.1 规则层新增三项（只能加强）
// ---------------------------------------------------------------------------

test('计划要求写文件却一个都没落盘：规则层报交付为空', () => {
  const p = plan([{ id: '1', tool: 'fs.writeFile', args: { path: 'src/a.ts' } }]);
  const r = report([step('fs.readFile', { path: 'src/a.ts' })]);
  const base = ruleReview(r, p);
  assert.ok(base.issues.some(issue => /交付为空/.test(issue)), base.issues.join(' | '));
});

test('原生工具循环没有结构化写入计划时，不把用户要求写入的文件误报为计划外', () => {
  const p = plan([]);
  const r = report([
    step('fs.writeFile', { path: 'src/f001.js' }),
    step('fs.writeFile', { path: 'src/f002.js' }),
    step('shell.run', { command: 'node --test test/f001.test.js test/f002.test.js' })
  ], {
    verification: {
      ...passedChecks,
      changedFiles: 2,
      changedPaths: ['src/f001.js', 'src/f002.js'],
      checks: { ...passedChecks.checks, changedFiles: ['src/f001.js', 'src/f002.js'] }
    }
  });
  const base = ruleReview(r, p, { workspaceRoot: '/tmp/ws' });
  assert.equal(base.issues.filter(issue => /计划里没有的文件/.test(issue)).length, 0, base.issues.join(' | '));
});

test('计划里写了的不可逆命令不算执行偏差，只作为升级审核的证据', () => {
  const command = 'rm -rf dist';
  const p = plan([{ id: '1', tool: 'shell.run', args: { command } }]);
  const r = report([step('shell.run', { command })]);
  const facts = collectExecutionFacts(r, p, { workspaceRoot: '/tmp/ws' });
  assert.deepEqual(facts.unplannedIrreversible, []);
  assert.equal(facts.plannedIrreversible.length, 1);
  const base = ruleReview(r, p, { workspaceRoot: '/tmp/ws' });
  assert.equal(base.issues.length, 0, `计划内动作不该凭空造待修项：${base.issues.join(' | ')}`);
  assert.equal(shouldModelReviewExecution(r, p, base.issues, base.facts).model, true);
});

test('计划外的不可逆命令是执行偏差：进待修列表并升级审核', () => {
  const p = plan([{ id: '1', tool: 'shell.run', args: { command: 'git status' } }]);
  const r = report([
    step('shell.run', { command: 'git status' }),
    step('shell.run', { command: 'git reset --hard HEAD~1' })
  ]);
  const base = ruleReview(r, p);
  assert.ok(base.issues.some(issue => /计划外的不可逆命令/.test(issue)), base.issues.join(' | '));
});

test('外部 CLI 改的文件不能被当成「计划外的写入」误报', () => {
  const p = plan([{ id: '1', tool: 'agent.exec', args: { prompt: '补测试' } }]);
  const r = report(
    [step('agent.exec', { prompt: '补测试' }, { result: { changedPaths: ['src/a.ts', 'src/b.ts'] } })],
    {
      verification: {
        ...passedChecks,
        changedFiles: 2,
        changedPaths: ['src/a.ts', 'src/b.ts'],
        checks: { ...passedChecks.checks, changedFiles: ['src/a.ts', 'src/b.ts'] }
      }
    }
  );
  const base = ruleReview(r, p, { workspaceRoot: '/tmp/ws' });
  assert.equal(base.issues.filter(issue => /计划里没有的文件/.test(issue)).length, 0, base.issues.join(' | '));
});

test('变更幅度写进规则结论，而不是留给界面猜', () => {
  const p = plan([{ id: '1', tool: 'fs.writeFile', args: { path: 'src/a.ts' } }]);
  const r = report([step('fs.writeFile', { path: 'src/a.ts' })], {
    verification: {
      ...passedChecks,
      changedFiles: 1,
      changedPaths: ['src/a.ts'],
      insertions: 42,
      deletions: 7,
      diffAvailable: true,
      checks: { ...passedChecks.checks, changedFiles: ['src/a.ts'] }
    }
  });
  assert.match(ruleReview(r, p).summary, /改动 1 个文件 \+42\/-7/);
  const old = { ...r, verification: { ...passedChecks, changedFiles: 1, changedPaths: ['src/a.ts'] } };
  assert.match(ruleReview(old, p).summary, /行数未记录/, '老报告不能画成 +0/-0');
});

test('生产执行审核接入任务调用账本，不把审核降级当成没调用', () => {
  const index = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');
  const review = index.slice(index.indexOf('review: async (report, plan, task, taskSignal)'), index.indexOf('debatePlan: async'));
  assert.match(review, /recordModelCall\(/);
  assert.match(review, /Promise\.race\(/);
  assert.match(review, /purpose: 'execution_review'/);
  assert.match(review, /describe:[\s\S]*usage:/);
});

// ---------------------------------------------------------------------------
// A10：超时与降级路径
// ---------------------------------------------------------------------------

test('模型审核超时：按规则结果降级并明写审核未完成', async () => {
  const p = plan([{ id: '1', tool: 'fs.remove', args: { path: 'src/legacy.ts' } }]);
  const r = report([step('fs.remove', { path: 'src/legacy.ts' }, { result: { removed: true } })]);
  const verdict = await reviewExecution(r, p, {
    timeoutMs: 20,
    ask: () => new Promise(resolve => {
      setTimeout(() => resolve('【结论】通过'), 5_000);
    })
  });
  assert.equal(verdict.backend, 'rules');
  assert.match(verdict.verdict, /独立评审没有完成（评审超时）/);
  assert.equal(verdict.modelReview?.model, false);
  assert.match(verdict.reviewSkippedReason ?? '', /模型审核未完成/);
});

// A10b：评审等待语义（2026-11-29 真机：90 秒总墙钟把活跃评审掐死，A07 采不到正向样本）

test('审核流收到已 abort 的信号时受控取消，不抛初始化顺序错误', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => collectReviewStream({ run: async () => ({ text: '不该执行' }), signal: controller.signal }),
    /取消|暂停/
  );
});
test('评审流一直有输出时不被静默看门狗掐断（总上限仍兜底）', async () => {
  const started = Date.now();
  const text = await collectReviewStream({
    idleMs: 60,
    maxMs: 2_000,
    run: emit => new Promise(resolve => {
      let ticks = 0;
      const timer = setInterval(() => {
        ticks += 1;
        emit({ text: '段' });
        if (ticks === 12) {
          clearInterval(timer);
          resolve({ text: '【结论】通过' });
        }
      }, 20);
    })
  });
  assert.equal(text, '【结论】通过');
  assert.ok(Date.now() - started > 60, '用例本身要跑过 idleMs，否则没测到看门狗');
});

test('评审流因静默中止时，底层 abort 错误不能盖掉真实超时原因', async () => {
  await assert.rejects(
    () => collectReviewStream({
      idleMs: 20,
      maxMs: 2000,
      run: (_emit, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
      })
    }),
    /秒没有输出/
  );
});

test('评审流静默到点：按原因抛出，半份文本不冒充完整结论', async () => {
  await assert.rejects(
    () => collectReviewStream({
      idleMs: 40,
      maxMs: 2_000,
      run: emit => new Promise(resolve => {
        emit({ text: '【结论】这条评审还没写完' });
        setTimeout(() => resolve({ text: '【结论】这条评审还没写完' }), 400);
      })
    }),
    /秒没有输出/
  );
});

test('评审总上限到点仍然停表：静默看门狗不会把等待变成无限', async () => {
  await assert.rejects(
    () => collectReviewStream({
      idleMs: 5_000,
      maxMs: 80,
      run: emit => new Promise(resolve => {
        const timer = setInterval(() => emit({ text: '段' }), 20);
        setTimeout(() => { clearInterval(timer); resolve({ text: '没到终点' }); }, 1_000);
      })
    }),
    /总时长超出/
  );
});

test('审核流总上限即使底层忽略 abort 也有界结算', { timeout: 1000 }, async () => {
  const started = Date.now();
  await assert.rejects(
    () => collectReviewStream({
      idleMs: 5000,
      maxMs: 30,
      run: () => new Promise(() => {})
    }),
    /总时长超出/
  );
  assert.ok(Date.now() - started < 500, '不能等底层永不 settle 的 Promise');
});

test('审核超时后的迟到 chunk 不再改文本、重置计时或发活动事件', async () => {
  let emitLate;
  const seen = [];
  await assert.rejects(
    () => collectReviewStream({
      maxMs: 20,
      onActivity: text => seen.push(text),
      run: emit => {
        emitLate = emit;
        return new Promise(() => {});
      }
    }),
    /总时长超出/
  );
  emitLate?.({ text: 'late' });
  assert.deepEqual(seen, []);
});

test('模型审核抛错：退回规则结论，规则发现的问题仍然保留', async () => {
  const p = plan([
    { id: '1', tool: 'fs.writeFile', args: { path: 'src/a.ts' } },
    { id: '2', tool: 'test.run', args: { command: 'npm test' } }
  ]);
  const r = report(
    [
      step('fs.writeFile', { path: 'src/a.ts' }),
      step('test.run', { command: 'npm test' }, { status: 'failed', error: '退出码 1' })
    ],
    { verification: { ...passedChecks, verified: false, reasons: ['测试未通过'] } }
  );
  const verdict = await reviewExecution(r, p, {
    ask: async () => {
      throw new Error('通道不可达');
    }
  });
  assert.equal(verdict.backend, 'rules');
  assert.match(verdict.verdict, /通道不可达/);
  assert.ok(verdict.issues.some(issue => /测试未通过/.test(issue)), verdict.issues.join(' | '));
});

test('模型审核返回空内容：按「没有指出问题」处理，不阻塞交付', async () => {
  // 用 L1 的大范围变更触发可选模型审核（on_demand），而不是 L3 的必需审核：
  // 可选审核返回空内容可以按“没有指出问题”处理；必需审核没有有效结论时
  // 仍必须挡住交付，下面的用例单独覆盖。
  const paths = Array.from({ length: 6 }, (_, index) => `src/a${String(index)}.ts`);
  const p = plan([{ id: '1', tool: 'fs.writeFile', args: { path: paths[0] } }]);
  const r = report([step('fs.writeFile', { path: paths[0] })], {
    verification: {
      ...passedChecks,
      changedFiles: paths.length,
      changedPaths: paths,
      checks: {
        ...passedChecks.checks,
        changedFiles: paths
      }
    }
  });
  const verdict = await reviewExecution(r, p, { ask: async () => '   ' });
  assert.equal(verdict.backend, 'model');
  assert.deepEqual(verdict.issues, []);
  assert.equal(verdict.needsFix, false);
});

test('必需模型审核返回空内容：没有有效结论，不得放行', async () => {
  const p = plan([{ id: '1', tool: 'fs.remove', args: { path: 'src/legacy.ts' } }]);
  const r = report([step('fs.remove', { path: 'src/legacy.ts' })], { verification: passedChecks });
  const verdict = await reviewExecution(r, p, { ask: async () => '   ' });
  assert.equal(verdict.backend, 'model');
  assert.equal(verdict.reviewRequired, true);
  assert.equal(verdict.requiredMissing, true);
  assert.equal(verdict.needsFix, true);
});

test('模型提出的无依据建议不得自动成为阻塞问题（§6.4）', async () => {
  const p = plan([{ id: '1', tool: 'fs.remove', args: { path: 'src/legacy.ts' } }]);
  const r = report([step('fs.remove', { path: 'src/legacy.ts' })], { verification: passedChecks });
  const verdict = await reviewExecution(r, p, {
    ask: async () => [
      '整体看代码风格还可以。',
      '缺少日志（个人观感，不影响结论）。',
      '【结论】通过'
    ].join('\n')
  });
  // 结论写「通过」时解释性句子不算待修项：这是 reviewConclusion 的既有口径。
  assert.deepEqual(verdict.issues, []);
  assert.equal(verdict.needsFix, false);
});

// ---------------------------------------------------------------------------
// A05：意见身份跨轮稳定 + 处置回流
// ---------------------------------------------------------------------------

test('issueId 不随审核后端变化：用户处置跨 rules/model 仍命中', () => {
  const issue = '缺少备份证据';
  const rules = structureReviewIssues([issue], 'rules')[0];
  const model = structureReviewIssues([issue], 'model')[0];
  const fallback = structureReviewIssues([issue], 'rules-fallback')[0];
  assert.equal(rules.issueId, model.issueId);
  assert.equal(rules.issueId, fallback.issueId);
  assert.equal(rules.source, 'rules');
  assert.equal(model.source, 'model');
});

test('issueId 不带时间戳：同一条问题跨轮同一身份', () => {
  const issues = ['缺少回归测试：parse 边界未覆盖'];
  const first = structureReviewIssues(issues, 'rules');
  const second = structureReviewIssues(issues, 'rules');
  assert.equal(first[0].issueId, second[0].issueId);
  assert.doesNotMatch(first[0].issueId, /\d{10}/, '身份里不得出现时间戳');
  // 序号会随本轮问题数量漂移，同样不能进身份。
  const reordered = structureReviewIssues([...issues, '另一条问题'], 'rules');
  assert.equal(reordered[0].issueId, first[0].issueId);
  assert.notEqual(reordered[0].issueId, reordered[1].issueId);
});

test('审核结论里的身份不随后端漂移，来源另记在 issue.source', async () => {
  const p = plan([{ id: '1', tool: 'fs.remove', args: { path: 'src/legacy.ts' } }]);
  const r = report([step('fs.remove', { path: 'src/legacy.ts' })], {
    verification: { ...passedChecks, verified: false, reasons: ['缺少可观察的检查'] }
  });
  const first = await reviewExecution(r, p, { ask: async () => '缺少备份说明\n【结论】需修复' });
  const second = await reviewExecution(r, p, { ask: async () => '缺少备份说明\n【结论】需修复' });
  const idOf = list => list.issueDetails.find(item => /缺少备份/.test(item.description))?.issueId;
  assert.ok(idOf(first), '模型问题应带身份');
  assert.equal(idOf(first), idOf(second));
  assert.equal(idOf(first), 'issue:缺少备份说明', 'issueId 不再带后端前缀，用户处置跨轮/跨后端都命中');
});

test('用户点过的拒绝/暂缓要能叠回本轮问题列表（A05 根因）', () => {
  const issues = structureReviewIssues(['建议改用并行下载'], 'model');
  const events = [
    { type: 'review.disposition', at: 1, issueId: 'other', disposition: 'rejected', reason: '不相关' },
    { type: 'review.disposition', at: 2, issueId: issues[0].issueId, disposition: 'rejected', reason: '本任务不需要' },
    { type: 'review.disposition', at: 3, issueId: issues[0].issueId, disposition: 'deferred', reason: '下个迭代再说' }
  ];
  const hydrated = applyReviewDispositions(issues, events);
  assert.equal(hydrated[0].disposition, 'deferred', '同一 issueId 后写覆盖先写');
  assert.equal(hydrated[0].dispositionReason, '下个迭代再说');
  assert.equal(hydrated[0].description, '建议改用并行下载', '只改处置状态，不改原文');
  // 没有处置事件时必须原样返回，不能凭空把 pending 改成别的状态。
  assert.equal(applyReviewDispositions(issues, [])?.[0].disposition, 'pending');
});

test('pending 之外的处置不再是 pending：统一决策据此停止重开修复轮', () => {
  const issues = structureReviewIssues(['缺少回归测试：parse 边界未覆盖'], 'rules');
  const hydrated = applyReviewDispositions(issues, [
    { type: 'review.disposition', at: 1, issueId: issues[0].issueId, disposition: 'rejected', reason: '与目标无关' }
  ]);
  // 口径必须来自决策真正调用的那个函数，不能在用例里另抄一份 filter。
  assert.deepEqual(reviewDecisionInput(hydrated, true), {
    needsFix: false, blockingIssues: 0, unresolved: 0, riskOpen: false
  }, '被拒绝的问题不得再算未解决项');
  assert.equal(reviewDecisionInput(issues, true).needsFix, true, '没处置过的问题照旧阻塞：闸门不能被这次改动关掉');
});

test('源码结构锁：处置回流必须在喂给统一决策之前发生', async () => {
  const fs = await import('node:fs');
  const source = fs.readFileSync(new URL('../src/main/orchestrator.ts', import.meta.url), 'utf8');
  const hydrate = source.indexOf('applyReviewDispositions(');
  const emit = source.indexOf("type: 'review.ready'");
  const decision = source.indexOf('await this.continueAfterReport(taskId, report, review)', emit);
  assert.ok(hydrate > 0 && emit > hydrate, '评审事件必须带回流后的 issueDetails');
  assert.ok(decision > emit, '统一决策必须在评审事件与处置回流之后发生');
});
