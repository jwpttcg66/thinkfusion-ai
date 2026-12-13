/**
 * 步骤 4：test.run 的真实执行事实（程序、参数、退出码、范围、摘要、截断）。
 *
 * 这里用临时夹具真实执行 npm test：通过 / 失败 / 大输出截断 / 汇总行保留。
 * 超时（120s 上限）、信号取消与权限拒绝属于 Runtime / 网关层，另行记录，
 * 不在本脚本里伪造。
 *
 * Run with: npm run test:test-run-facts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runTest } from '../out-test/agent/tools/test-run.js';
import { factFromStep } from '../out-test/shared/execution-fact.js';

function fixture(script, scripts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-test-run-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'fixture', version: '1.0.0', scripts: { test: 'node test.mjs', ...scripts }
  }));
  fs.writeFileSync(path.join(dir, 'test.mjs'), script);
  return dir;
}

const asStep = (run) => ({
  stepId: 'step-1', tool: 'test.run', status: run.exitCode === 0 ? 'completed' : 'failed',
  verified: run.exitCode === 0, durationMs: run.durationMs, args: { command: run.command }, result: run
});

test('通过：退出 0、程序与参数、全量范围、进程归属', async () => {
  const dir = fixture('process.exit(0);\n');
  const run = await runTest({ rootDir: dir }, { command: 'npm test' });
  assert.equal(run.exitCode, 0);
  assert.equal(run.program, 'npm');
  assert.deepEqual(run.argv, ['npm', 'test']);
  assert.deepEqual(run.checkScope, { kind: 'full', suite: 'npm test' });
  assert.equal(run.signal, null);
  assert.ok(run.endedAt >= run.startedAt);
  const fact = factFromStep(asStep(run));
  assert.equal(fact.outcome, 'executed');
  assert.equal(fact.exitCode, 0);
  assert.equal(fact.exitOf.kind, 'process');
  assert.equal(fact.program, 'npm');
  assert.deepEqual(fact.checkScope, { kind: 'full', suite: 'npm test' });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('失败：非零退出码如实返回，不被吞掉', async () => {
  const dir = fixture('process.exit(3);\n');
  const run = await runTest({ rootDir: dir }, { command: 'npm test' });
  assert.equal(run.exitCode, 3);
  const fact = factFromStep(asStep(run));
  assert.equal(fact.outcome, 'executed');
  assert.equal(fact.exitCode, 3);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('大输出截断只影响可读细节，汇总行单独保留', async () => {
  const dir = fixture(
    "console.log('ℹ fail 2');\nconsole.log('x'.repeat(200000));\nprocess.exit(1);\n"
  );
  const run = await runTest({ rootDir: dir }, { command: 'npm test' });
  assert.equal(run.exitCode, 1);
  assert.equal(run.truncated, true);
  assert.ok(run.stdout.length < 140000, '输出必须被截断');
  assert.ok(run.summary.some(line => line.includes('fail 2')), '汇总行必须独立保留');
  const fact = factFromStep(asStep(run));
  assert.equal(fact.stdout.truncated, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('定向脚本的覆盖范围是 targeted，不是全量', async () => {
  const dir = fixture('process.exit(0);\n');
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  pkg.scripts['test:protocol'] = 'node test.mjs';
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
  const run = await runTest({ rootDir: dir }, { command: 'npm run test:protocol' });
  assert.deepEqual(run.checkScope, { kind: 'targeted', suite: 'npm run test:protocol' });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('构建：登记为编译证据，不冒充测试范围', async () => {
  const dir = fixture('process.exit(0);\n', { build: 'node test.mjs' });
  const run = await runTest({ rootDir: dir }, { command: 'npm run build' });
  assert.equal(run.exitCode, 0);
  assert.equal(run.evidenceKind, 'compile');
  assert.equal(run.program, 'npm');
  assert.deepEqual(run.argv, ['npm', 'run', 'build']);
  assert.equal(run.checkScope, undefined, '构建不是测试套件，没有全量/定向范围');
  const fact = factFromStep(asStep(run));
  assert.equal(fact.outcome, 'executed');
  assert.equal(fact.exitCode, 0);
  assert.equal(fact.evidenceKind, 'compile');
  assert.equal(fact.checkScope.kind, 'unknown');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('构建失败：非零退出码如实返回，仍记编译证据', async () => {
  const dir = fixture('process.exit(2);\n', { build: 'node test.mjs' });
  const run = await runTest({ rootDir: dir }, { command: 'npm run build' });
  assert.equal(run.exitCode, 2);
  assert.equal(run.evidenceKind, 'compile');
  const fact = factFromStep(asStep(run));
  assert.equal(fact.exitCode, 2);
  assert.equal(fact.evidenceKind, 'compile');
  fs.rmSync(dir, { recursive: true, force: true });
});
