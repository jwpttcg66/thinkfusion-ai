/**
 * 步骤 3：执行事实契约与旧报告兼容。
 *
 * Run with: npm run test:execution-fact
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  EXECUTION_FACT_VERSION,
  dedupeFacts,
  factFromCall,
  factFromStep,
  factKey,
  factVerifiability,
  factsFromReport,
  mergeFacts
} from '../out-test/shared/execution-fact.js';

const step = (over = {}) => ({
  stepId: 'call-1',
  tool: 'test.run',
  status: 'completed',
  verified: true,
  durationMs: 120,
  args: { command: 'npm test' },
  result: { command: 'npm test', cwd: '/ws', exitCode: 0, stdout: 'ok', stderr: '' },
  ...over
});

test('执行成功：带程序、目录、退出码与进程归属', () => {
  const fact = factFromStep(step({ result: { command: 'npm test', cwd: '/ws', exitCode: 0, stdout: 'ok', argv: ['npm', 'test'], program: 'npm' } }), { taskId: 't1', roundId: 'r1' });
  assert.equal(fact.version, EXECUTION_FACT_VERSION);
  assert.equal(fact.outcome, 'executed');
  assert.equal(fact.exitCode, 0);
  assert.equal(fact.cwd, '/ws');
  assert.equal(fact.program, 'npm');
  assert.deepEqual(fact.argv, ['npm', 'test']);
  assert.equal(fact.exitOf.kind, 'process');
  assert.equal(fact.taskId, 't1');
  assert.equal(factVerifiability(fact), 'verifiable');
});

test('超时 / 取消 / 拒绝 / 未执行 / 未知 可以区分', () => {
  assert.equal(factFromStep(step({ result: { exitCode: null, timedOut: true } })).outcome, 'timed-out');
  assert.equal(factFromStep(step({ status: 'failed', result: { cancelled: true } })).outcome, 'cancelled');
  assert.equal(factFromStep(step({ status: 'failed', result: { rejected: true } })).outcome, 'rejected');
  assert.equal(factFromStep(step({ status: 'skipped', result: undefined })).outcome, 'not-executed');
  assert.equal(factFromStep(step({ status: 'failed', result: { error: 'boom' } })).outcome, 'unknown');
});

test('网关调用保留 rejected / cancelled 状态', () => {
  assert.equal(factFromCall({ callId: 'c1', tool: 'shell.run', status: 'rejected', error: 'denied' }).outcome, 'rejected');
  assert.equal(factFromCall({ callId: 'c2', tool: 'shell.run', status: 'cancelled' }).outcome, 'cancelled');
  assert.equal(factFromCall({ callId: 'c3', tool: 'test.run', status: 'completed', result: { exitCode: 0 } }).outcome, 'executed');
});

test('后台作业的退出码归属是 job，而不是外壳', () => {
  const fact = factFromStep(step({ tool: 'shell.run', result: { command: 'sleep 1', exitCode: null, background: true, jobId: 'job-9' } }));
  assert.equal(fact.exitOf.kind, 'job');
  assert.equal(fact.exitOf.id, 'job-9');
  assert.equal(fact.exitCode, null);
  assert.equal(factVerifiability(fact), 'pending');
});

test('旧报告：缺失字段保持缺失并标 legacy', () => {
  const report = {
    taskId: 't1',
    roundId: 'r1',
    results: [{ stepId: 's1', tool: 'shell.run', status: 'completed', verified: true, durationMs: 5 }]
  };
  const [fact] = factsFromReport(report);
  assert.equal(fact.legacy, true);
  assert.equal(fact.outcome, 'executed');
  assert.equal(fact.exitCode, undefined);
  assert.equal(fact.cwd, undefined);
  assert.equal(fact.argv, undefined);
  assert.equal(factVerifiability(fact), 'pending');
});

test('新报告直接读 executionFacts', () => {
  const fact = factFromStep(step());
  const report = { taskId: 't1', roundId: 'r1', results: [], executionFacts: [fact] };
  assert.deepEqual(factsFromReport(report).map(item => item.factId), [fact.factId]);
});

test('同一动作迟到结果：已知结果只结算一次，冲突被记录', () => {
  const first = factFromStep(step({ result: { exitCode: 1, command: 'npm test' } }));
  const lateUnknown = factFromStep(step({ status: 'failed', result: {} }));
  const merged = mergeFacts(first, lateUnknown);
  assert.equal(merged.outcome, 'executed');
  assert.equal(merged.exitCode, 1);

  const conflicting = factFromStep(step({ result: { exitCode: 0, command: 'npm test' } }));
  const mergedConflict = mergeFacts(first, conflicting);
  assert.equal(mergedConflict.exitCode, 1, '第一次结算不被改写');
  assert.deepEqual(mergedConflict.conflicts, ['exitCode:1!=0']);
});

test('去重按 callId ?? stepId 聚合', () => {
  const a = factFromStep(step({ stepId: 's1' }));
  const b = factFromStep(step({ stepId: 's2' }), { taskId: 't1' });
  const c = { ...factFromStep(step({ stepId: 's3' })), callId: 's1' };
  const deduped = dedupeFacts([a, b, c]);
  assert.equal(deduped.length, 2);
  assert.equal(factKey(a), 's1');
});

test('覆盖结论与退出事实分开写入；工具未声明范围时是 unknown', () => {
  const unknown = factFromStep(step());
  assert.deepEqual(unknown.checkScope, { kind: 'unknown' });
  const targeted = factFromStep(step({ result: { exitCode: 0, checkScope: { kind: 'targeted', suite: 'npm test -- f001' } } }));
  assert.equal(targeted.checkScope.kind, 'targeted');
  assert.equal(targeted.exitCode, 0);
});

test('证据类别：只接受登记过的结构化值，不从命令文本推断', () => {
  const build = factFromStep(step({ args: { command: 'npm run build' }, result: { exitCode: 0, evidenceKind: 'compile' } }));
  assert.equal(build.evidenceKind, 'compile');
  const testKind = factFromStep(step({ result: { exitCode: 0, evidenceKind: 'tests' } }));
  assert.equal(testKind.evidenceKind, 'tests');
  const unknown = factFromStep(step({ args: { command: 'npm run build' }, result: { exitCode: 0, evidenceKind: 'build' } }));
  assert.equal(unknown.evidenceKind, undefined, '未登记的值不能被当成证据类别');
});
