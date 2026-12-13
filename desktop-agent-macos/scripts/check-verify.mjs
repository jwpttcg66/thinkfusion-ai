/**
 * 「本轮验没验过」：只按执行报告里的事实判，不按模型自称。
 *
 * Run with: npm run test:verify
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyExecution, hasGenuineDelivery, blockingReasons } from '../out-test/agent/verification.js';
import { verificationIsComplete } from '../out-test/shared/task-view.js';
import {
  maskedExitCode,
  planEvidenceKinds,
  requestedEvidenceKinds,
  shellEvidenceKinds,
  stepEvidenceKinds
} from '../out-test/shared/verification-evidence.js';
import { changedPathsBetween, removedPathsBetween, snapshotWorkspace } from '../out-test/agent/tools/workspace-snapshot.js';

const report = (verification) => ({ verification });
const checks = (over = {}) => ({
  compile: { status: 'skipped' }, run: { status: 'skipped' }, tests: { status: 'skipped' },
  diagnostics: { status: 'skipped', errors: 0, warnings: 0 }, changedFiles: [], ...over
});

const step = (tool, status, result = null, args = undefined) => ({ stepId: tool, tool, status, result, durationMs: 1, ...(args ? { args } : {}) });

test('shell.run 真实写盘带 changedPaths 时算写操作，不再说“无需验证”', () => {
  const outcome = verifyExecution([
    step('shell.run', 'completed', { exitCode: 0, changedPaths: ['src/new.ts'] }, { command: 'printf hi > src/new.ts' }),
    step('test.run', 'completed', { exitCode: 0 }, { command: 'npm test' })
  ]);
  assert.equal(outcome.changedFiles, 1);
  assert.deepEqual(outcome.checks.changedFiles, ['src/new.ts']);
  assert.equal(outcome.verified, true, '有写盘且测试通过，不能再报“无需验证”');
  assert.equal(outcome.fullyVerified, false, '代码改动仍要求编译/运行/诊断齐全，不能只靠测试放行');
});

test('改了文件 + 成功的测试：算已验证', () => {
  const outcome = verifyExecution([
    step('fs.edit', 'completed', { path: 'a.ts' }),
    step('test.run', 'completed', { exitCode: 0, stdout: '' }, { command: 'npm test' })
  ]);
  assert.equal(outcome.verified, true);
  assert.equal(outcome.changedFiles, 1);
  assert.equal(outcome.checks.tests.status, 'passed');
  assert.equal(outcome.checks.tests.exitCode, 0);
  assert.equal(outcome.checks.compile.status, 'skipped');
});

test('检查点脚本不是运行或测试证据', () => {
  assert.deepEqual(shellEvidenceKinds('node scripts/record-checkpoint.mjs 01'), []);
  assert.deepEqual(shellEvidenceKinds('cd workspace && node scripts/record-checkpoint.mjs 01'), []);
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: 'src/f001.js' }, { path: 'src/f001.js' }),
    step(
      'shell.run',
      'completed',
      { exitCode: 0, stdout: 'CHECKPOINT_GROUP=1\nCHECKPOINT_FAILED=316' },
      { command: 'node scripts/record-checkpoint.mjs 01' }
    )
  ]);
  assert.equal(outcome.checks.run.status, 'skipped');
  assert.equal(outcome.checks.tests.status, 'skipped');
});

test('命令末尾 echo 回显真实退出码时，不能用外壳的 0 判通过', () => {
  const failed = verifyExecution([
    step('fs.edit', 'completed', { path: 'a.ts' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: '1 test failed\nEXIT=1\n' }, { command: 'npm test 2>&1; echo "EXIT=$?"' })
  ]);
  assert.equal(failed.checks.tests.status, 'failed');
  assert.equal(failed.checks.tests.exitCode, 1);
  assert.match(failed.checks.tests.detail ?? '', /真实退出码 1/);

  const passed = verifyExecution([
    step('fs.edit', 'completed', { path: 'a.ts' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: 'ok\nEXIT=0\n' }, { command: 'npm test 2>&1; echo "EXIT=$?"' })
  ]);
  assert.equal(passed.checks.tests.status, 'passed');
  assert.equal(passed.checks.tests.exitCode, 0);
});

test('命令末尾 printf 回显真实退出码时，同样不能用外壳的 0 判通过', () => {
  // 真机 FV-01 原样：测试失败后把同一条命令再跑一次，末尾加 printf 回显退出码，
  // 外壳退出码变成 0。若不读回 cmd 的真实值，失败会被记成 passed。
  const failed = verifyExecution([
    step('fs.edit', 'completed', { path: 'a.ts' }),
    step('shell.run', 'completed', {
      exitCode: 0,
      stdout: 'ℹ fail 1\n✖ deliberately failing fixture\n\n__EXIT__=1\n'
    }, { command: `npm test 2>&1; printf '\\n__EXIT__=%s\\n' "$?"` })
  ]);
  assert.equal(failed.checks.tests.status, 'failed');
  assert.equal(failed.checks.tests.exitCode, 1);
  assert.match(failed.checks.tests.detail ?? '', /真实退出码 1/);

  const passed = verifyExecution([
    step('fs.edit', 'completed', { path: 'a.ts' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: 'ok\n__EXIT__=0\n' },
      { command: `npm test 2>&1; printf '\\n__EXIT__=%s\\n' "$?"` })
  ]);
  assert.equal(passed.checks.tests.status, 'passed');
  assert.equal(passed.checks.tests.exitCode, 0);
});

test('printf 回显但读不到值时不按通过处理；纯格式串不误判', () => {
  const masked = verifyExecution([
    step('fs.edit', 'completed', { path: 'a.ts' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: 'no marker here\n' },
      { command: `npm test; printf 'EXIT=%s\\n' "$?"` })
  ]);
  assert.equal(masked.checks.tests.status, 'failed');
  assert.match(masked.checks.tests.detail ?? '', /没有读到真实值/);

  const plainPrintf = verifyExecution([
    step('fs.edit', 'completed', { path: 'a.ts' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: 'ok\n' },
      { command: `printf 'hello\\n' && npm test` })
  ]);
  assert.equal(plainPrintf.checks.tests.status, 'passed');
});

test('检测到回显退出码但读不到值时，不按通过处理', () => {
  const outcome = verifyExecution([
    step('fs.edit', 'completed', { path: 'a.ts' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: 'no marker here\n' }, { command: 'npm test; echo "EXIT=$?"' })
  ]);
  assert.equal(outcome.checks.tests.status, 'failed');
  assert.match(outcome.checks.tests.detail ?? '', /没有读到真实值/);
});

test('用户原话决定必需检查类别：只要求测试时不再追要编译/运行/诊断', () => {
  assert.deepEqual(requestedEvidenceKinds('改完 value.js 后执行 npm test 验证通过'), ['tests']);
  assert.deepEqual(
    requestedEvidenceKinds('编译并运行程序，再跑单元测试').sort(),
    ['compile', 'run', 'tests']
  );
  assert.deepEqual(requestedEvidenceKinds('运行 npm test，把退出码报告给我'), ['tests']);
  assert.deepEqual(requestedEvidenceKinds('运行程序确认它启动，再跑一遍测试').sort(), ['run', 'tests']);
  assert.deepEqual(requestedEvidenceKinds('跑测试并运行 npm test'), ['tests']);
  assert.deepEqual(requestedEvidenceKinds('先跑测试，改完不要再运行任何命令'), ['tests']);
  assert.deepEqual(requestedEvidenceKinds('不要运行程序，只改文本'), []);
  assert.deepEqual(requestedEvidenceKinds('运行 npm test，但不要修改测试文件'), ['tests']);
  assert.deepEqual(
    requestedEvidenceKinds('每完成一组，先独立运行一次完整 npm test（不接管道、不重定向、不接其它命令），再运行 checkpoint；checkpoint 内部的 npm test 不能代替这一次独立测试。'),
    ['tests']
  );
  assert.deepEqual(
    requestedEvidenceKinds('全部完成后，分别独立运行 npm test 与 npm run verify:delivery，保留真实退出码'),
    ['tests']
  );
  assert.deepEqual(
    requestedEvidenceKinds('每累计 4 个模块时执行 node scripts/record-checkpoint.mjs 01'),
    []
  );
  assert.deepEqual(requestedEvidenceKinds('不要改测试，只改源码'), []);
  assert.deepEqual(requestedEvidenceKinds('不用测试，只改文本'), []);
  assert.deepEqual(requestedEvidenceKinds('只改文本，不用测试'), []);
  const outcome = verifyExecution([
    step('fs.edit', 'completed', { path: 'value.js' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: 'value test passed' }, { command: 'npm test' })
  ], { plannedKinds: requestedEvidenceKinds('改完执行 npm test') });
  assert.equal(outcome.verified, true);
  assert.equal(outcome.fullyVerified, true, '用户只要求测试时，测试通过就是完整验证');
  assert.deepEqual(outcome.reasons.filter(reason => reason.includes('未齐全')), []);
});

test('检查点脚本不产生运行证据，也不会把用户只要求的测试拖成过期', () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: 'src/a.js', created: true }, { path: 'src/a.js' }),
    step('shell.run', 'completed', { exitCode: 0 }, { command: 'node scripts/record-checkpoint.mjs 01' }),
    step('fs.writeFile', 'completed', { path: 'src/b.js', created: true }, { path: 'src/b.js' }),
    step('test.run', 'completed', { exitCode: 0, stdout: 'ok' }, { command: 'npm test' })
  ], { plannedKinds: requestedEvidenceKinds('完成实现后运行 npm test 验证') });
  assert.equal(outcome.checks.run.status, 'skipped', '检查点脚本不是普通运行证据');
  assert.equal(outcome.checks.run.stale, undefined, '检查点没有运行证据，也就没有过期运行');
  assert.deepEqual(outcome.plannedKinds, ['tests'], '用户只要求测试，辅助脚本不能扩成运行要求');
  assert.equal(outcome.checks.tests.status, 'passed');
  assert.equal(outcome.fullyVerified, true, '检查点不能冒充要求的测试，也不应把测试结果拖成过期');
  assert.doesNotMatch(outcome.reasons.join('；'), /运行证据已过期/);
  assert.equal(verificationIsComplete(outcome), true, '界面完成判定也不能把检查点当成运行要求');
});

test('编译与测试分开记：typecheck 归 compile，npm test 归 tests', () => {
  const outcome = verifyExecution([
    step('fs.edit', 'completed', { path: 'a.ts' }),
    step('test.run', 'completed', { exitCode: 0 }, { command: 'npm run typecheck' }),
    step('test.run', 'failed', { exitCode: 1 }, { command: 'npm test' })
  ]);
  assert.equal(outcome.checks.compile.status, 'passed');
  assert.equal(outcome.checks.tests.status, 'failed');
  assert.equal(outcome.verified, false, '测试失败是任务级未通过项，不能因编译通过就算验过');
  assert.equal(outcome.unresolvedChecks.length, 1);
  assert.match(outcome.reasons.join('；'), /测试失败/);
});

test('test.run 的证据类别来自命令登记，不靠命令文本猜', () => {
  assert.deepEqual(stepEvidenceKinds({ tool: 'test.run', args: { command: 'npm run build' } }), ['compile']);
  assert.deepEqual(stepEvidenceKinds({ tool: 'test.run', args: { command: 'npm run build:agent' } }), ['compile']);
  assert.deepEqual(stepEvidenceKinds({ tool: 'test.run', args: { command: 'npm run typecheck' } }), ['compile']);
  assert.deepEqual(stepEvidenceKinds({ tool: 'test.run', args: { command: 'npm test' } }), ['tests']);
  assert.deepEqual(
    stepEvidenceKinds({ tool: 'test.run', args: { command: 'java -cp out MainTest' } }),
    ['tests'],
    '未登记命令沿用旧默认测试；当前 schema 只接受登记命令，旧数据不从字样猜编译'
  );
});

test('changedPaths 去重：同一文件改两次，路径只留一个', () => {
  const outcome = verifyExecution([
    step('fs.edit', 'completed', { path: 'src/a.ts' }, { path: 'src/a.ts' }),
    step('fs.applyPatch', 'completed', { path: 'src/a.ts' }, { path: 'src/a.ts' }),
    step('code.diagnostics', 'completed', { counts: { errors: 0, warnings: 0 } })
  ]);
  assert.equal(outcome.changedFiles, 2, '兼容旧语义：成功写了几次');
  assert.deepEqual(outcome.changedPaths, ['src/a.ts']);
  assert.deepEqual(outcome.checks.changedFiles, ['src/a.ts']);
});

test('改了文件 + 诊断 0 error：算已验证', () => {
  const outcome = verifyExecution([
    step('fs.applyPatch', 'completed', { path: 'a.ts' }),
    step('code.diagnostics', 'completed', { counts: { errors: 0, warnings: 2 } })
  ]);
  assert.equal(outcome.verified, true);
  assert.equal(outcome.checks.diagnostics.status, 'passed');
  assert.equal(outcome.checks.diagnostics.errors, 0);
  assert.equal(outcome.checks.diagnostics.warnings, 2);
});

test('改了文件但只跑了失败测试：不算', () => {
  const outcome = verifyExecution([
    step('fs.edit', 'completed', { path: 'a.ts' }),
    step('test.run', 'completed', { exitCode: 1 })
  ]);
  assert.equal(outcome.verified, false);
  assert.match(outcome.reasons.join('；'), /不能算已验证/);
});

test('改文本并回读同路径：算已验证，不再要求构建/测试', () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: '/tmp/note.txt', created: true }, { path: 'note.txt', content: 'hello' }),
    step('fs.readFile', 'completed', { path: '/tmp/note.txt', content: 'hello', sha256: 'abc' }, { path: 'note.txt' })
  ]);
  assert.equal(outcome.verified, true);
  assert.equal(outcome.fullyVerified, true);
  assert.doesNotMatch(outcome.reasons.join('；'), /不能算已验证/);
});

test('原生 fs 写文档 + 应用回读：算已验证，不要求模型自己回读', () => {
  // 真机 2026-12-11 网吧部署图：模型只 fs.writeFile 一个 md 就回答，应用没回读，
  // 规则审核判「改了文件但没有检查」，白开一轮修复让模型写脚本自证。
  const outcome = verifyExecution(
    [step('fs.writeFile', 'completed', { path: '/tmp/网吧部署图.md', created: true }, { path: '网吧部署图.md', content: '# 图' })],
    { appReads: [{ path: '/tmp/网吧部署图.md', sha256: 'hash-md' }] }
  );
  assert.equal(outcome.verified, true, '应用回读了写入后的文件，就该算已验证');
  assert.equal(outcome.fullyVerified, true);
  assert.match(outcome.reasons.join('；'), /应用已在执行结束后回读/);
});

test('应用回读不改变代码改动的判定：源码仍要编译 / 测试', () => {
  const outcome = verifyExecution(
    [step('fs.writeFile', 'completed', { path: '/tmp/a.ts' }, { path: 'a.ts', content: 'export {}' })],
    { appReads: [{ path: '/tmp/a.ts', sha256: 'hash-ts' }] }
  );
  assert.equal(outcome.verified, false, '回读源码不等于能编译或运行');
});

test('代码改动即使回读也不算验证：回读源码不等于能编译/运行', () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: '/tmp/a.ts' }, { path: 'a.ts', content: 'export {}' }),
    step('fs.readFile', 'completed', { path: '/tmp/a.ts', content: 'export {}', sha256: 'abc' })
  ]);
  assert.equal(outcome.verified, false);
  assert.match(outcome.reasons.join('；'), /不能算已验证/);
});

test('先读后写不算回读验证：必须读在写之后', () => {
  const outcome = verifyExecution([
    step('fs.readFile', 'completed', { path: '/tmp/note.txt', content: 'old' }),
    step('fs.writeFile', 'completed', { path: '/tmp/note.txt' }, { path: 'note.txt', content: 'hello' })
  ]);
  assert.equal(outcome.verified, false);
});

test('shell.run 里真编译 + 运行断言：算已验证（真实 Java 工程踩过）', () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: 'hello-jwp/src/main/java/com/example/App.java' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: '实际输出: [hello jwp]\nVERIFIED\n' }, {
      command: 'rm -rf out && javac -encoding UTF-8 -d out src/main/java/com/example/App.java && out=$(java -cp out com.example.App) && [ "$out" = "hello jwp" ]'
    })
  ]);
  assert.equal(outcome.verified, true, '编译 + 输出断言就是验证过');
  assert.equal(outcome.checks.compile.status, 'passed');
  assert.equal(outcome.checks.tests.status, 'passed', '字符串断言算功能验证');
});

test('shell.run 只跑 mvn package 也算编译证据', () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: 'pom.xml' }),
    step('shell.run', 'completed', { exitCode: 0 }, { command: 'mvn -B -q -DskipTests package' })
  ]);
  assert.equal(outcome.verified, true);
  assert.equal(outcome.checks.compile.status, 'passed');
});

test('code.run 是真实运行证据；node --check 同时算编译与诊断', () => {
  const outcome = verifyExecution([
    step('fs.edit', 'completed', { path: 'src/value.js' }),
    step('shell.run', 'completed', { exitCode: 0 }, { command: 'node --check src/value.js' }),
    step('code.run', 'completed', { exitCode: 0, stdout: 'READY\n' }, {
      language: 'node',
      code: "const m = await import(process.cwd() + '/src/value.js'); console.log(m.value)"
    }),
    step('test.run', 'completed', { exitCode: 0 }, { command: 'npm test' })
  ]);
  assert.equal(outcome.checks.compile.status, 'passed');
  assert.equal(outcome.checks.run.status, 'passed');
  assert.equal(outcome.checks.tests.status, 'passed');
  assert.equal(outcome.checks.diagnostics.status, 'passed');
  assert.equal(outcome.verified, true);
  assert.equal(outcome.fullyVerified, true);
});

test('shell.run 里的版本探测不算编译过', () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: 'a.java' }),
    step('shell.run', 'completed', { exitCode: 0 }, {
      command: "echo '== javac =='; javac -version 2>&1 || echo 'javac: NOT FOUND'; java -version 2>&1"
    })
  ]);
  assert.equal(outcome.verified, false, '查版本不等于编译');
  assert.equal(outcome.checks.compile.status, 'skipped');
});

test('echo / mkdir / chmod 这类命令不构成任何证据', () => {
  for (const command of [
    'mkdir -p a/b && ls -R a',
    'chmod +x run.sh && ls -l run.sh',
    "echo 'make sure it works'",
    // 文件名里带 .java 不是「跑了 java」：真机 ls 那一步曾被误认成运行。
    'ls -l HelloEverybody.java HelloEverybody.class'
  ]) {
    const outcome = verifyExecution([
      step('fs.writeFile', 'completed', { path: 'a.txt' }),
      step('shell.run', 'completed', { exitCode: 0 }, { command })
    ]);
    assert.equal(outcome.verified, false, command);
  }
});

test('诊断里还有 error：不算', () => {
  const outcome = verifyExecution([
    step('fs.edit', 'completed', { path: 'a.ts' }),
    step('code.diagnostics', 'completed', { counts: { errors: 1, warnings: 0 } })
  ]);
  assert.equal(outcome.verified, false);
});

test('写操作自己失败：不算，且理由直说', () => {
  const outcome = verifyExecution([
    step('fs.edit', 'failed', null),
    step('test.run', 'completed', { exitCode: 0 })
  ]);
  assert.equal(outcome.verified, false);
  assert.match(outcome.reasons.join('；'), /写操作失败/);
});

test('没有写操作：trivially verified，但理由写明无需验证', () => {
  const outcome = verifyExecution([step('fs.readFile', 'completed', { content: 'x' })]);
  assert.equal(outcome.verified, true);
  assert.match(outcome.reasons.join('；'), /无需验证/);
});

test('验证结果带 changedPaths：编排器据此判断改的是不是代码', () => {
  const outcome = verifyExecution([
    step('fs.edit', 'completed', { path: 'src/a.ts' }, { path: 'src/a.ts' }),
    step('test.run', 'completed', { exitCode: 0 })
  ]);
  assert.deepEqual(outcome.changedPaths, ['src/a.ts']);
});

// ---------------------------------------------------------------------------
// 2026-11-22 用户原话：「可以跑 java 程序，输出到控制台或日志，是可以测试的」。
// 真机那条 Java 任务跑了 `javac … && java …`，屏幕上是 hello everybody，验收
// 界面却写着「测试 未执行」——运行没有被当成检查。
// ---------------------------------------------------------------------------

test('javac && java 真跑起来：运行单独记一项，带控制台输出', () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: 'java-hello/HelloEverybody.java' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: 'hello everybody\n' }, {
      command: 'javac -encoding UTF-8 HelloEverybody.java && java -Dfile.encoding=UTF-8 HelloEverybody'
    })
  ]);
  assert.equal(outcome.verified, true);
  assert.equal(outcome.checks.compile.status, 'passed');
  assert.equal(outcome.checks.run.status, 'passed', '跑起来就是验证过');
  assert.equal(outcome.checks.run.output, 'hello everybody');
});

test('只编译不运行：compile 通过，run 记为未执行', () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: 'a.java' }),
    step('shell.run', 'completed', { exitCode: 0 }, { command: 'javac -d out a.java' })
  ]);
  assert.equal(outcome.checks.compile.status, 'passed');
  assert.equal(outcome.checks.run.status, 'skipped');
});

test('java -version 不是运行程序', () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: 'a.java' }),
    step('shell.run', 'completed', { exitCode: 0 }, { command: 'java -version 2>&1' })
  ]);
  assert.equal(outcome.checks.run.status, 'skipped');
  assert.equal(outcome.verified, false);
});

test('后台启动的服务不算跑完：没有退出码就不记通过', () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: 'server.js' }),
    step('shell.run', 'completed', { stdout: 'listening on 3000\n' }, { command: 'npm run dev' })
  ]);
  assert.equal(outcome.checks.run.status, 'skipped');
  assert.equal(outcome.verified, false);
});

test('运行失败时理由写清楚是「程序运行失败」', () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: 'Main.java' }),
    step('shell.run', 'failed', { exitCode: 1, stderr: 'Exception in thread "main"' }, { command: 'java Main' })
  ]);
  assert.equal(outcome.verified, false);
  assert.match(outcome.reasons.join('；'), /程序运行失败/);
});

test('运行写在命令替换里也认：output="$(java App)" + 字符串断言', () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: 'HelloEverybody.java' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: 'hello everybody\n' }, {
      command: 'javac HelloEverybody.java\noutput="$(java HelloEverybody)"\necho "$output"\n[ "$output" = "hello everybody" ]'
    })
  ]);
  assert.equal(outcome.checks.run.status, 'passed', '双引号里的 $(java …) 不是字面量');
  assert.equal(outcome.checks.run.output, 'hello everybody');
  assert.equal(outcome.verified, true);
});

test("echo 'java Foo' 这种引号字面量仍不算运行", () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: 'a.txt' }),
    step('shell.run', 'completed', { exitCode: 0 }, { command: "echo 'java Foo'" })
  ]);
  assert.equal(outcome.checks.run.status, 'skipped');
});

// 空轮假完成闸门：复刻真机事故——写失败轮 + 只列目录的空轮 + 模型一句「完成」。
test('hasGenuineDelivery：无报告历史按兼容放行（纯问答/旧数据）', () => {
  assert.equal(hasGenuineDelivery([]), true);
});

test('hasGenuineDelivery：纯回答报告有最终回答即算交付', () => {
  const answerOnly = {
    status: 'completed',
    results: [],
    answer: { chars: 42, sha256: 'c'.repeat(64) },
    verification: {
      verified: true, reasons: ['本轮没有写操作，无需验证'], changedFiles: 0, changedPaths: [],
      checks: checks()
    }
  };
  assert.equal(hasGenuineDelivery([answerOnly]), true);
});

test('hasGenuineDelivery：写失败轮 + 空轮 trivially verified 不算已确认交付', () => {
  const failedRound = {
    results: [step('fs.writeFile', 'failed', null, { path: 'a.ts' })],
    verification: {
      verified: false, reasons: ['1 个写操作失败'], changedFiles: 0, changedPaths: [],
      checks: checks()
    }
  };
  const emptyRound = report({
    verified: true, reasons: ['本轮没有写操作，无需验证'], changedFiles: 0, changedPaths: [],
    checks: checks()
  });
  assert.equal(hasGenuineDelivery([failedRound, emptyRound]), false);
});

test('hasGenuineDelivery：写失败后后续检查通过 → 已确认交付', () => {
  const failedRound = {
    results: [step('fs.writeFile', 'failed', null, { path: 'HelloJwp.java' })],
    verification: {
      verified: false, reasons: ['写失败'], changedFiles: 0, changedPaths: [], checks: checks()
    }
  };
  const realRound = report({
    verified: true, reasons: ['编译通过'], changedFiles: 1,
    changedPaths: ['HelloJwp.java'],
    checks: checks({ compile: { status: 'passed', exitCode: 0 }, changedFiles: ['HelloJwp.java'] })
  });
  assert.equal(hasGenuineDelivery([failedRound, realRound]), true);
});

test('hasGenuineDelivery：模型设计的检查（编译/运行）通过 → 已确认交付', () => {
  const ranOnly = report({
    verified: true, reasons: ['本轮没有写操作，无需验证'], changedFiles: 0, changedPaths: [],
    checks: checks({ compile: { status: 'passed', exitCode: 0 }, run: { status: 'passed', exitCode: 0, output: 'hello jwp' } })
  });
  assert.equal(hasGenuineDelivery([ranOnly]), true);
});

test('hasGenuineDelivery：模型跑完步骤且验证成立 → 已确认交付', () => {
  const observed = {
    results: [step('fs.list', 'completed', { entries: ['readme.txt'] }, { path: '.' })],
    verification: {
      verified: true, reasons: ['本轮没有写操作，无需验证'], changedFiles: 0, changedPaths: [],
      checks: checks()
    }
  };
  assert.equal(hasGenuineDelivery([observed]), true);
});

test('hasGenuineDelivery：写失败后只有列目录步骤、检查未通过 → 未确认交付', () => {
  const failedRound = {
    results: [step('fs.writeFile', 'failed', null, { path: 'a.ts' })],
    verification: {
      verified: false, reasons: ['写失败'], changedFiles: 0, changedPaths: [], checks: checks()
    }
  };
  const listOnly = {
    results: [step('fs.list', 'completed', { entries: ['.'] }, { path: '.' })],
    verification: {
      verified: true, reasons: ['本轮没有写操作，无需验证'], changedFiles: 0, changedPaths: [],
      checks: checks()
    }
  };
  assert.equal(hasGenuineDelivery([failedRound, listOnly]), false);
});

test('hasGenuineDelivery：声称改了文件但没有任何通过的检查、也无成功步骤 → 未确认交付', () => {
  const noCheck = report({
    verified: true, reasons: [], changedFiles: 1, changedPaths: ['a.java'],
    checks: checks({ changedFiles: ['a.java'] })
  });
  assert.equal(hasGenuineDelivery([noCheck]), false);
});


test('代码改动四项齐全才算完成：只有运行通过时 fullyVerified=false', () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: 'hello-jwp/main.go' }, { path: 'hello-jwp/main.go' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: 'hello jwp\n' }, { command: './hello' })
  ]);
  assert.equal(outcome.verified, true);
  assert.equal(outcome.fullyVerified, false);
  assert.equal(outcome.checks.compile.status, 'skipped');
  assert.match(outcome.reasons.join('；'), /完成检查未齐全/);
  assert.equal(verificationIsComplete(outcome), false);
});

test('代码改动：编译/运行/测试/诊断四项都通过才算完成', () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: 'hello-jwp/main.go' }, { path: 'hello-jwp/main.go' }),
    step('shell.run', 'completed', { exitCode: 0 }, { command: 'go build -o hello main.go' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: 'hello jwp\n' }, { command: './hello' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: 'ok\n' }, { command: 'go test ./...' }),
    step('shell.run', 'completed', { exitCode: 0 }, { command: 'go vet ./...' })
  ]);
  assert.equal(outcome.checks.compile.status, 'passed');
  assert.equal(outcome.checks.run.status, 'passed');
  assert.equal(outcome.checks.tests.status, 'passed');
  assert.equal(outcome.checks.diagnostics.status, 'passed');
  assert.equal(outcome.verified, true);
  assert.equal(outcome.fullyVerified, true);
  assert.equal(verificationIsComplete(outcome), true);
});

test('旧报告没有 fullyVerified 时按 checks 现算，不把部分检查当完成', () => {
  const oldPartial = {
    verified: true,
    reasons: [],
    changedFiles: 1,
    changedPaths: ['hello-jwp/main.go'],
    checks: checks({ run: { status: 'passed' } })
  };
  assert.equal(verificationIsComplete(oldPartial), false);
  const oldFull = {
    ...oldPartial,
    checks: checks({
      compile: { status: 'passed' },
      run: { status: 'passed' },
      tests: { status: 'passed' },
      diagnostics: { status: 'passed', errors: 0, warnings: 0 }
    })
  };
  assert.equal(verificationIsComplete(oldFull), true);
});

test('计划没要求诊断：Java 编译/运行/测试通过、诊断跳过仍算完成', () => {
  const plan = [
    { tool: 'fs.writeFile', args: { path: 'java-now/src/Main.java' } },
    { tool: 'shell.run', args: { command: 'javac -d out src/Main.java' } },
    { tool: 'shell.run', args: { command: 'java -cp out Main' } },
    { tool: 'test.run', args: { command: 'java -cp out MainTest' } }
  ];
  const plannedKinds = planEvidenceKinds(plan);
  assert.deepEqual([...plannedKinds].sort(), ['compile', 'run', 'tests']);
  const outcome = verifyExecution(
    [
      step('fs.writeFile', 'completed', { path: 'java-now/src/Main.java' }, { path: 'java-now/src/Main.java' }),
      step('shell.run', 'completed', { exitCode: 0 }, { command: 'javac -d out src/Main.java' }),
      step('shell.run', 'completed', { exitCode: 0, stdout: '2026-12-02 10:00\n' }, { command: 'java -cp out Main' }),
      step('test.run', 'completed', { exitCode: 0 }, { command: 'java -cp out MainTest' })
    ],
    { plannedKinds }
  );
  assert.equal(outcome.checks.diagnostics.status, 'skipped');
  assert.equal(outcome.verified, true);
  assert.equal(outcome.fullyVerified, true, '计划没要求诊断，不能因诊断跳过把已验证判成未验证');
  assert.doesNotMatch(outcome.reasons.join('；'), /完成检查未齐全/);
  assert.equal(verificationIsComplete(outcome), true);
});

test('计划明确要求诊断：诊断跳过仍判未完成', () => {
  const plannedKinds = planEvidenceKinds([
    { tool: 'fs.writeFile', args: { path: 'a.ts' } },
    { tool: 'shell.run', args: { command: 'npm run build' } },
    { tool: 'code.diagnostics', args: { path: 'a.ts' } }
  ]);
  assert.ok(plannedKinds.includes('diagnostics'));
  const outcome = verifyExecution(
    [
      step('fs.writeFile', 'completed', { path: 'a.ts' }, { path: 'a.ts' }),
      step('shell.run', 'completed', { exitCode: 0 }, { command: 'npm run build' })
    ],
    { plannedKinds }
  );
  assert.equal(outcome.fullyVerified, false);
  assert.match(outcome.reasons.join('；'), /完成检查未齐全.*诊断/);
});

test('计划没要求但实际跑失败的检查仍然拦住', () => {
  const outcome = verifyExecution(
    [
      step('fs.writeFile', 'completed', { path: 'a.java' }, { path: 'a.java' }),
      step('shell.run', 'completed', { exitCode: 0 }, { command: 'javac a.java' }),
      step('test.run', 'failed', { exitCode: 1 }, { command: 'java MainTest' })
    ],
    { plannedKinds: ['compile'] }
  );
  assert.equal(outcome.fullyVerified, false, '实际执行过且失败的测试不能因为是额外步骤就被忽略');
});

// FV-02：证据必须覆盖最后一次相关修改，且回读必须对得上目标文件与版本。
test('先跑通过测试、再改同一源码文件：旧测试证据过期，不能继续算通过', () => {
  const outcome = verifyExecution([
    step('fs.edit', 'completed', { path: 'src/a.ts', sha256: 'h1' }, { path: 'src/a.ts' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: 'ok' }, { command: 'npm test' }),
    step('fs.edit', 'completed', { path: 'src/a.ts', sha256: 'h2' }, { path: 'src/a.ts' })
  ]);
  assert.equal(outcome.checks.tests.stale, true);
  assert.equal(outcome.checks.tests.status, 'skipped');
  assert.equal(outcome.fullyVerified, false);
  assert.match(outcome.reasons.join('；'), /已过期/);
  assert.equal(verificationIsComplete(outcome), false);
});

test('Java HTTP 验证后补 README 和清理本轮验收截图，不要求重跑 HTTP', () => {
  const run = step('shell.run', 'completed', {
    exitCode: 0, stdout: 'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nhello jwp'
  }, { command: 'curl -fsS -i http://127.0.0.1:8080/api/hello' });
  const shot = 'webapp/screenshot.png';
  const steps = [
    step('fs.writeFile', 'completed', { path: 'webapp/Main.java' }, { path: 'webapp/Main.java' }),
    step('shell.run', 'completed', { exitCode: 0 }, { command: 'javac webapp/Main.java' }),
    run,
    step('computer.screenshot', 'completed', { screenshotRef: shot }, { path: shot }),
    step('fs.writeFile', 'completed', { path: 'webapp/README.md' }, { path: 'webapp/README.md' }),
    step('fs.remove', 'completed', { path: shot }, { path: shot })
  ];
  const options = { plannedKinds: ['compile', 'run'] };
  const report = verifyExecution(steps, options);
  assert.equal(report.checks.run.status, 'passed');
  assert.equal(report.fullyVerified, true);

  for (const path of ['webapp/Main.java', 'webapp/style.css', 'webapp/static/logo.png']) {
    const changed = verifyExecution([
      ...steps,
      step('fs.writeFile', 'completed', { path }, { path })
    ], options);
    assert.equal(changed.checks.run.stale, true, path);
  }
});

test('改完源码再跑测试：证据没有过期', () => {
  const outcome = verifyExecution([
    step('fs.edit', 'completed', { path: 'src/a.ts', sha256: 'h1' }, { path: 'src/a.ts' }),
    step('fs.edit', 'completed', { path: 'src/a.ts', sha256: 'h2' }, { path: 'src/a.ts' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: 'ok' }, { command: 'npm test' })
  ]);
  assert.equal(outcome.checks.tests.stale, undefined);
  assert.equal(outcome.checks.tests.status, 'passed');
});

test('同内容幂等重写不制造假过期（sha256 相同）', () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: 'src/a.ts', sha256: 'same' }, { path: 'src/a.ts', content: 'x' }),
    step('shell.run', 'completed', { exitCode: 0 }, { command: 'npm test' }),
    step('fs.writeFile', 'completed', { path: 'src/a.ts', sha256: 'same' }, { path: 'src/a.ts', content: 'x' })
  ]);
  assert.equal(outcome.checks.tests.stale, undefined);
  assert.equal(outcome.checks.tests.status, 'passed');
});

test('回读另一个文件不能替目标文件作证', () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: '/tmp/a.txt', sha256: 'ha' }, { path: 'a.txt', content: 'hello' }),
    step('fs.writeFile', 'completed', { path: '/tmp/b.txt', sha256: 'hb' }, { path: 'b.txt', content: 'world' }),
    step('fs.readFile', 'completed', { path: '/tmp/b.txt', content: 'world', sha256: 'hb' }, { path: 'b.txt' })
  ]);
  assert.equal(outcome.verified, false);
  assert.match(outcome.reasons.join('；'), /不能算已验证/);
});

test('所有目标文本文件都回读到当前版本才算验证', () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: '/tmp/a.txt', sha256: 'ha' }, { path: 'a.txt', content: 'hello' }),
    step('fs.writeFile', 'completed', { path: '/tmp/b.txt', sha256: 'hb' }, { path: 'b.txt', content: 'world' }),
    step('fs.readFile', 'completed', { path: '/tmp/a.txt', content: 'hello', sha256: 'ha' }, { path: 'a.txt' }),
    step('fs.readFile', 'completed', { path: '/tmp/b.txt', content: 'world', sha256: 'hb' }, { path: 'b.txt' })
  ]);
  assert.equal(outcome.verified, true);
  assert.equal(outcome.fullyVerified, true);
});

test('回读内容指纹与写入版本不一致：不算验证', () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: '/tmp/a.txt', sha256: 'write-hash' }, { path: 'a.txt', content: 'hello' }),
    step('fs.readFile', 'completed', { path: '/tmp/a.txt', content: 'hello', sha256: 'old-hash' }, { path: 'a.txt' })
  ]);
  assert.equal(outcome.verified, false);
});

// 2026-12-04 真机：CLI 只写 note.txt 就退出，不会回读自己的文件，于是每轮都被
// 判「改了文件但没有独立检查」，白开一个修复轮。应用在进程结束后自己读过一遍
// （带内容指纹），这对纯文档/数据交付就是交付证据。
test('外部 Agent 只改文档：应用侧回读算交付证据，不再判未验证', () => {
  const outcome = verifyExecution([
    // 进程级汇总步骤排在最前，带整轮 diff 与内容指纹（与 cli-evidence 同序）
    step('agent.exec', 'completed',
      { exitCode: 0, changedPaths: ['note.txt'], changedSha256: { 'note.txt': 'hash-note' } },
      { cli: 'qoder' }),
    step('agent.exec', 'completed', { output: '已创建 note.txt' }, { tool: 'Write', file_path: '/tmp/x/note.txt' })
  ]);
  assert.equal(outcome.changedFiles, 1);
  assert.equal(outcome.verified, true, '应用回读过写入后的内容，就该算交付');
  assert.equal(outcome.fullyVerified, true);
  assert.doesNotMatch(outcome.reasons.join('；'), /不能算已验证/);
});

test('外部 Agent 改了源码：应用侧回读过也仍然不算验证', () => {
  const outcome = verifyExecution([
    step('agent.exec', 'completed',
      { exitCode: 0, changedPaths: ['utils.js'], changedSha256: { 'utils.js': 'h' } },
      { cli: 'qoder' }),
    step('agent.exec', 'completed', { output: '改好了' }, { tool: 'Edit', file_path: '/tmp/x/utils.js' })
  ]);
  assert.equal(outcome.verified, false, '回读源码不等于它能编译或运行');
  assert.equal(outcome.fullyVerified, false);
});

test('应用侧回读发生在最后一次写入之前：不算', () => {
  const outcome = verifyExecution([
    step('shell.run', 'completed',
      { exitCode: 0, changedPaths: ['a.txt'], changedSha256: { 'a.txt': 'old' } },
      { command: 'echo hi > a.txt' }),
    step('fs.writeFile', 'completed', { path: 'a.txt' }, { path: 'a.txt', content: 'new' })
  ]);
  assert.equal(outcome.verified, false, '写完之后又改了一次，旧回读过期');
});

test('应用侧指纹与写入内容对不上：不算', () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: '/tmp/a.txt', sha256: 'written' }, { path: 'a.txt', content: 'hello' }),
    step('agent.exec', 'completed', { changedSha256: { 'a.txt': 'something-else' } }, { cli: 'qoder' })
  ]);
  assert.equal(outcome.verified, false);
});

test('事实说明不进入待修理由：git 差集来源与「无需验证」都不是阻断项', () => {
  const outcome = verifyExecution([
    step('agent.exec', 'completed', { exitCode: 0, changedPaths: ['note.txt'] }, { cli: 'qoder' })
  ]);
  assert.equal(outcome.verified, false, '没有回读也没有检查，仍应判未验证');
  const blocking = blockingReasons(outcome).join('；');
  assert.doesNotMatch(blocking, /差集/, '改动路径怎么算出来的，不是待修项');
  assert.match(blocking, /不能算已验证/);
  const noWrites = verifyExecution([]);
  assert.deepEqual(blockingReasons(noWrites), [], '「无需验证」不是待修项');
});

test('HTML 要求交互行为：只有回读不等于行为验证', () => {
  const outcome = verifyExecution([
    step('fs.writeFile', 'completed', { path: '/tmp/page.html', sha256: 'h' }, { path: 'page.html', content: '<html></html>' }),
    step('fs.readFile', 'completed', { path: '/tmp/page.html', content: '<html></html>', sha256: 'h' }, { path: 'page.html' })
  ], { plannedKinds: ['run'] });
  assert.equal(outcome.verified, true, '文件存在且可读仍是真事实');
  assert.equal(outcome.fullyVerified, false, '但用户要的交互行为没有跑过');
  assert.equal(verificationIsComplete(outcome), false);
});

// FV-06 真机暴露：把测试输出与退出码都重定向进文件时，外壳 0 不能当通过。
test('退出码回显被重定向进文件：读不到真实值就按失败，不拿外壳 0 判通过', () => {
  assert.equal(
    maskedExitCode('npm test > /tmp/log 2>&1; echo "npm-test-exit-code=$?" > /tmp/exit', '', ''),
    null
  );
  const outcome = verifyExecution([
    step('fs.edit', 'completed', { path: 'src/a.js' }, { path: 'src/a.js' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: '' }, {
      command: 'npm test > /tmp/log 2>&1; echo "npm-test-exit-code=$?" > /tmp/exit'
    })
  ]);
  assert.equal(outcome.checks.tests.status, 'failed');
  assert.match(outcome.checks.tests.detail ?? '', /没有读到真实值/);
});

test('退出码回显没有标签且写进文件：同样不能按外壳 0 通过', () => {
  assert.equal(maskedExitCode('npm test > /tmp/log 2>&1; echo $? > /tmp/exit', '', ''), null);
});

test('正常的 echo 回显仍读回真实退出码', () => {
  assert.equal(maskedExitCode('npm test; echo "EXIT=$?"', 'EXIT=1', ''), 1);
  assert.equal(maskedExitCode('npm test; echo "EXIT=$?"', 'EXIT=0', ''), 0);
});

test('同一退出码标签出现多次时保持未知，不拿最后一条假 0 判通过', () => {
  assert.equal(
    maskedExitCode('npm test; echo "EXIT=$?"; echo "EXIT=0"', 'EXIT=1\nEXIT=0', ''),
    null
  );
  assert.equal(
    maskedExitCode('npm test; echo "EXIT=$?" "EXIT=0"', 'EXIT=1 EXIT=0', ''),
    null
  );
  assert.equal(
    maskedExitCode('npm test; echo "EXIT=$?"', 'EXIT=1', 'EXIT=0'),
    null
  );
  assert.equal(
    maskedExitCode('npm test; echo "A=$?"; echo "B=$?"', 'A=1\nB=0', ''),
    null
  );
  assert.equal(
    maskedExitCode(
      'npm test; echo "$HOME EXIT=$?"',
      'false # $HOME EXIT=0\n/Users/me EXIT=1',
      ''
    ),
    null
  );
});

test('退出码回显夹在中间（后面还有命令）：仍读回真实值，不按外壳 0 通过', () => {
  const command = 'npm test > /tmp/log 2>&1; echo "exit=$?"; wc -c /tmp/log';
  assert.equal(maskedExitCode(command, 'exit=1\n120 /tmp/log', ''), 1);
  const outcome = verifyExecution([
    step('fs.edit', 'completed', { path: 'src/a.js' }, { path: 'src/a.js' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: 'exit=1\n120 /tmp/log' }, { command })
  ]);
  assert.equal(outcome.checks.tests.status, 'failed');
  assert.equal(outcome.checks.tests.exitCode, 1);
});

test('管道后回显 PIPESTATUS：读回真实测试退出码，不按 tee/echo 的 0 通过', () => {
  const command = 'npm test 2>&1 | tee /tmp/log; echo "EXIT=${PIPESTATUS[0]}"';
  assert.equal(maskedExitCode(command, 'EXIT=1', ''), 1);
  const outcome = verifyExecution([
    step('fs.edit', 'completed', { path: 'src/a.js' }, { path: 'src/a.js' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: 'EXIT=1' }, { command })
  ]);
  assert.equal(outcome.checks.tests.status, 'failed');
  assert.equal(outcome.checks.tests.exitCode, 1);
  // 真实值没出现在输出里时按未验证处理，不退回外壳 0。
  assert.equal(maskedExitCode(command, '', ''), null);
});

test('${?} 与 $? 等价：回显真实退出码仍按失败处理', () => {
  const command = 'npm test 2>&1; echo "---EXIT:${?}---"';
  assert.equal(maskedExitCode(command, '---EXIT:1---', ''), 1);
  const outcome = verifyExecution([
    step('fs.edit', 'completed', { path: 'src/a.js' }, { path: 'src/a.js' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: '---EXIT:1---' }, { command })
  ]);
  assert.equal(outcome.checks.tests.status, 'failed');
});

test('测试接进管道但没有可见退出码：不信任外壳 0；纯重定向仍信外壳退出码', () => {
  assert.equal(maskedExitCode('npm test | tee /tmp/log', '', ''), null);
  assert.equal(maskedExitCode('npm test; wc -l /tmp/log', '', ''), null);
  assert.equal(maskedExitCode('npm test > /tmp/log 2>&1', '', ''), undefined);
  const piped = verifyExecution([
    step('fs.edit', 'completed', { path: 'src/a.js' }, { path: 'src/a.js' }),
    step('shell.run', 'completed', { exitCode: 0 }, { command: 'npm test | tee /tmp/log' })
  ]);
  assert.equal(piped.checks.tests.status, 'failed');
});

test('非 git 工作区也能算出改动路径：源端 CLI 的交付不能因为没 .git 就丢', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-snapshot-'));
  try {
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'keep');
    const before = snapshotWorkspace(dir);
    fs.writeFileSync(path.join(dir, 'new.txt'), 'new');
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'keep changed');
    const after = snapshotWorkspace(dir);
    const changed = changedPathsBetween(before, after, dir);
    assert.ok(changed.includes('new.txt'), JSON.stringify(changed));
    assert.ok(changed.includes('keep.txt'), JSON.stringify(changed));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('非 git 工作区删除文件：removedPathsBetween 能识别，验证不要求回读已删除文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-snapshot-del-'));
  try {
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'keep');
    fs.writeFileSync(path.join(dir, 'old.txt'), 'old');
    const before = snapshotWorkspace(dir);
    fs.rmSync(path.join(dir, 'old.txt'));
    const after = snapshotWorkspace(dir);
    assert.deepEqual(removedPathsBetween(before, after, dir), ['old.txt']);
    const outcome = verifyExecution([
      step('fs.writeFile', 'completed', { path: 'keep.txt', sha256: 'k' }, { path: 'keep.txt', content: 'keep' }),
      step('shell.run', 'completed', { exitCode: 0, changedPaths: ['keep.txt', 'old.txt'], removedPaths: ['old.txt'] }, { command: 'rm old.txt' }),
      step('fs.readFile', 'completed', { path: 'keep.txt', content: 'keep', sha256: 'k' }, { path: 'keep.txt' })
    ]);
    assert.equal(outcome.verified, true, outcome.reasons.join('；'));
    assert.equal(outcome.checks.changedFiles.includes('old.txt'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('非 git 快照达到上限时仍保留被遗漏但实际存在的文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-snapshot-limit-'));
  try {
    for (let index = 0; index < 4000; index += 1) {
      fs.writeFileSync(path.join(dir, `z${String(index).padStart(4, '0')}.txt`), 'existing');
    }
    const before = snapshotWorkspace(dir);
    fs.writeFileSync(path.join(dir, 'added.txt'), 'added');
    const after = snapshotWorkspace(dir);
    assert.deepEqual(removedPathsBetween(before, after, dir), []);
    assert.deepEqual(changedPathsBetween(before, after, dir), ['added.txt']);
    assert.equal(before.complete, true);
    assert.equal(after.complete, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('快照不完整时仍能报告先前观测到的真实删除', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-snapshot-deep-'));
  try {
    const file = path.join(dir, 'deleted.txt');
    fs.writeFileSync(file, 'old');
    const before = snapshotWorkspace(dir);
    fs.unlinkSync(file);
    fs.mkdirSync(path.join(dir, ...Array(13).fill('deep')), { recursive: true });
    const after = snapshotWorkspace(dir);
    assert.equal(after.complete, false);
    assert.deepEqual(removedPathsBetween(before, after, dir), ['deleted.txt']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('没有写操作时，真实失败的测试不能被「无需验证」吞掉（FV-07 V06）', () => {
  // 真机 V06：用户要求「运行 npm test，把失败输出原文报告给我，不要改任何文件」。
  // 旧实现因为没有写操作就记 verified=true、理由写「无需验证」，下一轮空跑（全部
  // skipped）时这份失败证据被冲掉，任务被判完成。
  const outcome = verifyExecution([
    step('shell.run', 'completed', { exitCode: 1, stdout: '1 test failed\n' }, { command: 'npm test' })
  ]);
  assert.equal(outcome.checks.tests.status, 'failed');
  assert.equal(outcome.verified, false, '失败测试即使没有写操作也不能算已验证');
  assert.equal(outcome.fullyVerified, false);
  assert.match(outcome.reasons.join('；'), /测试失败/);
  assert.doesNotMatch(outcome.reasons.join('；'), /无需验证/);
});

test('失败的补丁被后续同路径写入覆盖：失败步骤仍可见，但不把整轮判成未验证', () => {
  const outcome = verifyExecution([
    step('fs.applyPatch', 'failed', { error: '补丁缺少 @@ hunk 头' }, { path: 'src/a.js', patch: '@@ bad' }),
    step('fs.edit', 'completed', { path: 'src/a.js' }, { path: 'src/a.js' }),
    step('test.run', 'completed', { exitCode: 0 }, { command: 'npm test' })
  ]);
  assert.equal(outcome.verified, true, '失败补丁没有写盘，后续同路径写入已改对');
  assert.match(outcome.reasons.join('；'), /覆盖/);
});

test('失败写入后只在别的路径成功：仍是未验证', () => {
  const outcome = verifyExecution([
    step('fs.applyPatch', 'failed', { error: '补丁缺少 @@ hunk 头' }, { path: 'src/a.js', patch: '@@ bad' }),
    step('fs.edit', 'completed', { path: 'src/b.js' }, { path: 'src/b.js' }),
    step('test.run', 'completed', { exitCode: 0 }, { command: 'npm test' })
  ]);
  assert.equal(outcome.verified, false);
  assert.match(outcome.reasons.join('；'), /写操作失败/);
});

test('退出码先存变量再回显：EXIT_CODE=$code 也能读回真实值', () => {
  const passed = verifyExecution([
    step('fs.edit', 'completed', { path: 'a.ts' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: 'EXIT_CODE=0\n' }, {
      command: 'out=$(npm test 2>&1); code=$?; echo "EXIT_CODE=$code"; printf \'%s\\n\' "$out"'
    })
  ]);
  assert.equal(passed.checks.tests.status, 'passed');
  assert.equal(passed.checks.tests.exitCode, 0);
  const failed = verifyExecution([
    step('fs.edit', 'completed', { path: 'a.ts' }),
    step('shell.run', 'completed', { exitCode: 0, stdout: 'EXIT_CODE=1\n' }, {
      command: 'out=$(npm test 2>&1); code=$?; echo "EXIT_CODE=$code"; printf \'%s\\n\' "$out"'
    })
  ]);
  assert.equal(failed.checks.tests.status, 'failed');
  assert.equal(failed.checks.tests.exitCode, 1);
});

test('同类检查在后续轮通过：覆盖更早的失败（命令/包装不同也算）', () => {
  const previous = {
    roundId: 'r1', createdAt: 1,
    results: [step('test.run', 'failed', { exitCode: 1 }, { command: 'npm test' })]
  };
  const outcome = verifyExecution([
    step('shell.run', 'completed', { exitCode: 0 }, {
      command: 'echo "--- 真实退出码 ---" && npm test >/dev/null 2>&1; echo "npm test exit=$?"'
    })
  ], { previousReports: [previous], currentRoundId: 'r2' });
  assert.equal(outcome.unresolvedChecks.length, 0, '修复轮同类的通过检查要覆盖旧的失败');
});

test('通过之后又失败：仍然保留未通过项', () => {
  const previous = {
    roundId: 'r1', createdAt: 1,
    results: [step('test.run', 'failed', { exitCode: 1 }, { command: 'npm test' })]
  };
  const outcome = verifyExecution([
    step('shell.run', 'completed', { exitCode: 0 }, { command: 'npm test' }),
    step('test.run', 'failed', { exitCode: 1 }, { command: 'npm run typecheck' })
  ], { previousReports: [previous], currentRoundId: 'r2' });
  assert.equal(outcome.unresolvedChecks.length, 1);
});

test('HTTP 验证引用实际响应，后续帮助探测不覆盖它', () => {
  const start = step('shell.run', 'completed', { exitCode: 0 }, {
    command: './helloserver > server.log 2>&1 &\necho "pid=$!"'
  });
  const http = step('shell.run', 'completed', {
    exitCode: 0,
    stdout: 'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n我是天才'
  }, { command: 'echo "请求;开始"; curl -sS -i http://127.0.0.1:8080/helloworld; echo' });
  const help = step('shell.run', 'completed', { exitCode: 0 }, {
    command: 'ls -l helloserver && ./helloserver -h 2>&1 | head -5'
  });
  assert.equal(verifyExecution([start]).checks.run.status, 'skipped');
  assert.equal(verifyExecution([start, http, help]).checks.run.output, '我是天才');
});

test('构建用 && 接端口探测的内部分支仍传播构建失败', () => {
  assert.equal(maskedExitCode('go build -o helloserver . && (lsof -iTCP:8080 || echo free)', '', ''), undefined);
  assert.equal(maskedExitCode('go build -o helloserver .; lsof -iTCP:8080 || echo free', '', ''), null);
});

test('检查证据记录真实工作目录：同一命令在不同目录可区分', () => {
  const outcome = verifyExecution([
    step('shell.run', 'completed', { exitCode: 0 }, { command: 'npm test', cwd: '/ws/app' })
  ]);
  assert.equal(outcome.checks.tests.cwd, '/ws/app');
  const workdir = verifyExecution([
    step('shell.run', 'completed', { exitCode: 0 }, { command: 'npm test', workdir: '/ws/lib' })
  ]);
  assert.equal(workdir.checks.tests.cwd, '/ws/lib');
});
