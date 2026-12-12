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
  createProbe,
  endpointFromEnv,
  findAppTarget,
  isStaleBuild
} from './lib/live-harness.mjs';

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
