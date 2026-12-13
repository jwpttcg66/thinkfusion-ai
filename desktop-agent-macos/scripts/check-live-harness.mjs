/**
 * 真机验收公共入口的纯函数回归。
 *
 * Run with: npm run test:live-harness
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  compactTaskEvents,
  compactTaskForProbe,
  createProbe,
  endpointFromEnv,
  findAppTarget,
  isStaleBuild
} from './lib/live-harness.mjs';

test('任务探针去掉完整原生历史与动作，只保留状态和条数', () => {
  const compacted = compactTaskForProbe({
    taskId: 'task-long',
    status: 'executing',
    goalVersion: 2,
    executionPolicy: { selectedSourceId: 'opencode-go:deepseek-v4.1-flash' },
    acceptance: { verdict: 'failed', unmet: [{ id: 'goal' }] },
    nativeHistory: [{ content: 'x'.repeat(100_000) }],
    nativeActions: [{ output: 'x'.repeat(100_000) }],
    cliDelegations: [{ id: 'delegation' }],
    selectedSkills: [{ id: 'skill' }],
    sourceFacts: ['fact'],
    pendingInstruction: { text: 'x'.repeat(10_000), at: 1 }
  });
  assert.equal(compacted.taskId, 'task-long');
  assert.equal(compacted.goalVersion, 2);
  assert.equal(compacted.nativeHistoryCount, 1);
  assert.equal(compacted.nativeActionsCount, 1);
  assert.equal(compacted.cliDelegationsCount, 1);
  assert.equal(compacted.selectedSkillsCount, 1);
  assert.equal(compacted.sourceFactsCount, 1);
  assert.equal('nativeHistory' in compacted, false);
  assert.equal('nativeActions' in compacted, false);
  assert.ok(JSON.stringify(compacted).length < 5_000);
});

test('findAppTarget 兼容打包 file: 与 dev:local 的 localhost:5173', () => {
  const packed = [{ type: 'page', url: 'file:///Applications/ThinkFusion/index.html' }];
  const dev = [
    { type: 'page', url: 'http://127.0.0.1:9222/json' },
    { type: 'page', url: 'http://localhost:5173/', title: 'ThinkFusion' }
  ];
  assert.equal(findAppTarget(packed), packed[0]);
  assert.equal(findAppTarget(dev), dev[1]);
  assert.equal(findAppTarget([]), null);
});

test('构建产物早于提交即视为过期，缺字段不冒充通过', () => {
  assert.equal(isStaleBuild({ commitTimeMs: 200, builtMtimeMs: 100 }), true);
  assert.equal(isStaleBuild({ commitTimeMs: 100, builtMtimeMs: 200 }), false);
  assert.equal(isStaleBuild({ commitTimeMs: Number.NaN, builtMtimeMs: 100 }), true);
  assert.equal(isStaleBuild({ commitTimeMs: 100, builtMtimeMs: Number.NaN }), true);
});

test('endpoint 默认 9333，可被 CDP_ENDPOINT 覆盖', () => {
  const original = process.env.CDP_ENDPOINT;
  try {
    delete process.env.CDP_ENDPOINT;
    assert.match(endpointFromEnv(), /9333/);
    process.env.CDP_ENDPOINT = 'http://127.0.0.1:9444/json';
    assert.equal(endpointFromEnv(), 'http://127.0.0.1:9444/json');
  } finally {
    if (original === undefined) delete process.env.CDP_ENDPOINT;
    else process.env.CDP_ENDPOINT = original;
  }
});

test('事件探针去掉任务全文与流式增量，但保留验收事实', () => {
  const longText = 'x'.repeat(10_000);
  const compacted = compactTaskEvents([
    {
      type: 'task.updated',
      at: 1,
      task: {
        taskId: 'task-1',
        status: 'paused',
        currentRoundId: 'round-1',
        nativeHistory: [{ content: longText }],
        goalContract: { status: 'ACHIEVED', version: 3 },
        acceptance: { verdict: 'passed', unmet: [] }
      }
    },
    { type: 'round.delta', roundId: 'round-1', text: longText, reasoning: longText },
    {
      type: 'step.completed',
      tool: 'shell.run',
      args: { command: 'node scripts/record-checkpoint.mjs 02' },
      result: {
        exitCode: 0,
        stdout: `${longText}\nCHECKPOINT_GROUP=2\nCHECKPOINT_FAILED=0\nCHECKPOINT_EXIT_CODE=0`
      }
    },
    {
      type: 'report.ready',
      report: {
        reportId: 'report-1',
        roundId: 'round-1',
        status: 'completed',
        results: [{ result: { stdout: longText } }],
        verification: {
          verified: true,
          fullyVerified: true,
          reasons: [],
          checks: { tests: { status: 'passed', command: 'npm test', output: longText } }
        }
      }
    }
  ]);
  const serialized = JSON.stringify(compacted);
  assert.ok(serialized.length < 12_000, `compacted size ${String(serialized.length)}`);
  assert.equal(compacted[0].task.status, 'paused');
  assert.equal(compacted[0].task.acceptance.verdict, 'passed');
  assert.equal(compacted[0].task.goalContract.status, 'ACHIEVED');
  assert.equal('nativeHistory' in compacted[0].task, false);
  assert.equal('text' in compacted[1], false);
  assert.match(compacted[2].args.command, /record-checkpoint/);
  assert.match(compacted[2].result.stdout, /CHECKPOINT_GROUP=2/);
  assert.equal(compacted[3].report.verification.fullyVerified, true);
  assert.equal('results' in compacted[3].report, false);
});

test('大输出截断时保留中间的结构化测试汇总行', () => {
  const output = [
    'x'.repeat(20_000),
    'ℹ tests 320',
    'ℹ suites 0',
    'ℹ pass 4',
    'ℹ fail 316',
    'ℹ duration_ms 1234',
    'y'.repeat(20_000)
  ].join('\n');
  const [compacted] = compactTaskEvents([{
    type: 'step.failed',
    at: 1,
    tool: 'test.run',
    args: { command: 'npm test' },
    result: { exitCode: 1, stdout: output }
  }]);
  assert.match(compacted.result.stdout, /\[structured summary\]/);
  assert.match(compacted.result.stdout, /ℹ fail 316/);
  assert.match(compacted.result.stdout, /ℹ tests 320/);
  assert.ok(compacted.result.stdout.length < 5_000);
});

test('探针登记的任务/会话/夹具在 finalize 时逐一清理并复查', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-harness-'));
  const fixture = path.join(root, 'fixture');
  fs.mkdirSync(fixture, { recursive: true });
  fs.writeFileSync(path.join(fixture, 'a.txt'), 'x', 'utf8');
  const deleted = [];
  const calls = [];
  const call = async (method, arg) => {
    calls.push([method, arg]);
    if (method === 'getTask' || method === 'getConversation') return null;
    if (method === 'deleteTask') deleted.push(['task', arg]);
    if (method === 'deleteConversation') deleted.push(['conversation', arg]);
    return null;
  };
  const probe = createProbe({ name: 'unit', outDir: root, meta: { mode: 'unit' } });
  probe.check('真检查', true, 'ok');
  probe.trackTask('t-1');
  probe.trackConversation('c-1');
  probe.trackFixture(fixture);
  const evidence = await probe.finalize({ call, setExitCode: false });
  assert.equal(evidence.summary.ok, 1);
  assert.equal(evidence.summary.fail, 0);
  assert.equal(fs.existsSync(fixture), false);
  assert.deepEqual(deleted, [['task', 't-1'], ['conversation', 'c-1']]);
  assert.equal(calls.some(([method]) => method === 'cancelTask'), true);
  assert.equal(evidence.cleanup.length, 3);
  assert.equal(evidence.cleanup.every(item => item.removed), true);
  assert.equal(fs.existsSync(path.join(root, 'live.json')), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('清理失败也要写证据，不能吞掉错误', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-harness-fail-'));
  const probe = createProbe({ name: 'unit-fail', outDir: root });
  probe.check('失败检查', false, 'reason');
  probe.trackTask('t-bad');
  const call = async (method) => {
    if (method === 'getTask') return { taskId: 't-bad' };
    throw new Error('delete failed');
  };
  const evidence = await probe.finalize({ call, setExitCode: false });
  assert.equal(evidence.summary.fail, 1);
  assert.equal(evidence.cleanup[0].removed, false);
  assert.match(evidence.cleanup[0].error, /delete failed/);
  fs.rmSync(root, { recursive: true, force: true });
});
