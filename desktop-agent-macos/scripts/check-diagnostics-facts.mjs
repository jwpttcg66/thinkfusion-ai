/**
 * 工具迁移（诊断）：code.diagnostics 的真实执行事实。
 *
 * 用临时夹具里的假 tsc / eslint 二进制真实启动进程，核对每个检查器的
 * 程序、参数、退出码与问题数都进入结果和执行事实；没有检查器时如实为空。
 *
 * Run with: npm run test:diagnostics-facts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runDiagnostics } from '../out-test/agent/tools/diagnostics.js';
import { factFromStep } from '../out-test/shared/execution-fact.js';

function fixture(checkers = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-diagnostics-'));
  const bin = path.join(dir, 'node_modules', '.bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{}');
  for (const [name, script] of Object.entries(checkers)) {
    const file = path.join(bin, name);
    fs.writeFileSync(file, script);
    fs.chmodSync(file, 0o755);
  }
  return dir;
}

const asStep = (result) => ({
  stepId: 'step-diagnostics',
  tool: 'code.diagnostics',
  status: 'completed',
  verified: true,
  durationMs: result.endedAt - result.startedAt,
  args: {},
  result
});

test('诊断：每个检查器的程序、参数、退出码与问题数都进入事实', async () => {
  const dir = fixture({
    tsc: "#!/bin/sh\necho 'src/a.ts(1,2): error TS1000: boom'\nexit 1\n"
  });
  const result = await runDiagnostics(dir);
  assert.equal(result.evidenceKind, 'diagnostics');
  assert.deepEqual(result.tools, ['tsc']);
  assert.equal(result.runs.length, 1);
  assert.equal(result.runs[0].tool, 'tsc');
  assert.equal(result.runs[0].exitCode, 1);
  assert.equal(result.runs[0].issues, 1);
  assert.deepEqual(result.runs[0].argv, ['--noEmit', '--pretty', 'false']);
  assert.ok(result.endedAt >= result.startedAt);

  const fact = factFromStep(asStep(result));
  assert.equal(fact.evidenceKind, 'diagnostics');
  assert.equal(fact.runs.length, 1);
  assert.equal(fact.runs[0].program, result.runs[0].program);
  assert.equal(fact.runs[0].exitCode, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('诊断：没有可用检查器时不伪造运行记录', async () => {
  const dir = fixture();
  fs.rmSync(path.join(dir, 'tsconfig.json'));
  const result = await runDiagnostics(dir);
  assert.deepEqual(result.runs, []);
  assert.deepEqual(result.tools, []);
  assert.ok(result.skipped.some(item => item.tool === 'tsc'));
  const fact = factFromStep(asStep(result));
  assert.equal(fact.evidenceKind, 'diagnostics');
  assert.equal(fact.runs, undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('诊断：eslint 的 JSON 输出被解析并记为一次真实运行', async () => {
  const dir = fixture({
    eslint: "#!/bin/sh\nprintf '[{\"filePath\":\"a.ts\",\"messages\":[{\"line\":1,\"severity\":1,\"message\":\"warn\",\"ruleId\":\"x\"}]}]'\n"
  });
  fs.writeFileSync(path.join(dir, '.eslintrc.json'), '{}');
  const result = await runDiagnostics(dir);
  assert.deepEqual(result.tools, ['eslint']);
  assert.equal(result.runs[0].tool, 'eslint');
  assert.equal(result.runs[0].exitCode, 0);
  assert.equal(result.runs[0].issues, 1);
  assert.equal(result.counts.warnings, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});
