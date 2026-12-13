/**
 * 本地 harness 能力的回归：shell / 截图 / 找文件 / 打开应用。
 *
 * 这份测试盯的不是「函数存在」，而是四件真事：
 * 1. 计划能表达这四类动作（schema 真的收得下）。
 * 2. 权限真的分层（只读一律拒绝，workspace-write 只放白名单命令）。
 * 3. 危险命令真的被拦（不是靠模型自觉）。
 * 4. 命令真的执行了（退出码、stdout、超时都是从子进程读回来的）。
 *
 * 截图与打开应用要动到真实屏幕和进程，只在真机场景里验证；这里验证
 * 参数校验与权限边界，避免 pytest 式的「测试通过但能力没到用户手上」。
 *
 * Run with: npm run test:local-tools
 */
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import zlib from 'node:zlib';

import { PlanSchema, READ_ONLY_TOOLS } from '../out/shared/contracts.js';
import { allowedToolsForPreset } from '../out/shared/protocol.js';
import { assertGrant } from '../out/agent/policy.js';
import { checkShellCommand, runShell } from '../out/agent/tools/shell.js';
import { captureScreen } from '../out/agent/tools/screen.js';
import { openApp } from '../out/agent/tools/app-open.js';
import { projectReadTools, globToRegExp } from '../out/agent/tools/project-read.js';

const base = mkdtempSync(join(tmpdir(), 'tf-local-tools-'));
const root = join(base, 'project');
mkdirSync(join(root, 'src', 'deep'), { recursive: true });
mkdirSync(join(root, 'docs'), { recursive: true });
writeFileSync(join(root, 'README.md'), '# demo\n');
writeFileSync(join(root, 'src', 'index.ts'), 'export const ok = true;\n');
writeFileSync(join(root, 'src', 'deep', 'nested.ts'), 'export const nested = 1;\n');
writeFileSync(join(root, 'docs', 'guide.md'), '指南\n');
after(() => rmSync(base, { recursive: true, force: true }));

function grant(preset, tools, overrides = {}) {
  return {
    taskId: 'task-local-tools',
    permissionPreset: preset,
    approvalPolicy: 'ask',
    rootDir: root,
    allowedTools: tools,
    expiresAt: Date.now() + 60_000,
    maxSteps: 10,
    grantVersion: 1,
    ...overrides
  };
}

function planWith(step) {
  return {
    protocol: 'desktop-agent/v1',
    type: 'plan',
    taskId: 'task-local-tools',
    roundId: 'round-1',
    title: '本地能力',
    description: '',
    steps: [step],
    completion: { condition: '命令真的执行过' }
  };
}

async function cleanupJobs(g) {
  const jobs = await listJobs(g).catch(() => []);
  for (const job of jobs) {
    if (job.status === 'running' || job.status === 'starting') {
      await killJob(g, { id: job.id, signal: 'KILL' }).catch(() => undefined);
    }
  }
  await new Promise(resolve => setTimeout(resolve, 100));
  rmSync(jobsDirForTask(g.taskId), { recursive: true, force: true });
}

async function waitForText(file, pattern, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(file) && pattern.test(readFileSync(file, 'utf8'))) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`等待文件内容超时：${file} / ${pattern}`);
}

function startJobInFreshRuntime(g, command) {
  const shellModuleUrl = new URL('../out/agent/tools/shell.js', import.meta.url).href;
  const worker = spawnSync(process.execPath, [
    '--input-type=module',
    '--eval',
    [
      'const spec = JSON.parse(process.argv[1]);',
      'const { runShell } = await import(spec.shellModuleUrl);',
      'const result = await runShell(spec.grant, { command: spec.command, cwd: spec.cwd, background: true });',
      'process.stdout.write(JSON.stringify(result));'
    ].join('\n'),
    JSON.stringify({ grant: g, command, cwd: root, shellModuleUrl })
  ], {
    cwd: root,
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 1024 * 1024
  });
  if (worker.error) throw worker.error;
  if (worker.status !== 0) {
    throw new Error(`独立 Runtime 启动后台作业失败（${worker.status}）：${worker.stderr || worker.stdout}`);
  }
  const result = JSON.parse(worker.stdout);
  if (!result.job?.id) throw new Error(`独立 Runtime 没有返回作业 id：${worker.stdout}`);
  return result.job;
}

// ---------------------------------------------------------------------------
// 1. 计划能表达这四类动作
// ---------------------------------------------------------------------------

test('计划可以要求执行 shell 命令、截屏、打开应用', () => {
  const parsed = PlanSchema.parse(planWith({
    id: 'step-1',
    tool: 'shell.run',
    args: { command: 'ls -la', cwd: 'src', timeoutMs: 30_000 }
  }));
  assert.equal(parsed.steps[0].tool, 'shell.run');
  assert.equal(parsed.steps[0].args.command, 'ls -la');

  const capture = PlanSchema.parse(planWith({
    id: 'step-1',
    tool: 'screen.capture',
    args: { target: 'region', region: { x: 0, y: 0, width: 800, height: 600 } }
  }));
  assert.equal(capture.steps[0].tool, 'screen.capture');

  const open = PlanSchema.parse(planWith({
    id: 'step-1',
    tool: 'app.open',
    args: { app: 'TextEdit' }
  }));
  assert.equal(open.steps[0].tool, 'app.open');
});

test('计划可以按文件名找文件', () => {
  const parsed = PlanSchema.parse(planWith({
    id: 'step-1', tool: 'fs.find', args: { pattern: '*.md' }
  }));
  assert.equal(parsed.steps[0].tool, 'fs.find');
});

test('app.open 同时给 app 和 path 会被 schema 拒绝', () => {
  assert.throws(
    () => PlanSchema.parse(planWith({ id: 'step-1', tool: 'app.open', args: { app: 'TextEdit', path: 'a.txt' } })),
    /只给一个|只能给/
  );
});

test('截图声明 region 却没给参数会被 schema 拒绝', () => {
  assert.throws(
    () => PlanSchema.parse(planWith({ id: 'step-1', tool: 'screen.capture', args: { target: 'region' } })),
    /region/
  );
});

test('shell 命令不允许为空', () => {
  assert.throws(
    () => PlanSchema.parse(planWith({ id: 'step-1', tool: 'shell.run', args: { command: '' } })),
    /at least 1|too small/
  );
});

// ---------------------------------------------------------------------------
// 2. 权限分层
// ---------------------------------------------------------------------------

test('只读权限的可用工具里没有任何系统动作', () => {
  const tools = allowedToolsForPreset('read-only');
  assert.ok(tools.includes('fs.find'), '只读必须能按文件名找文件');
  for (const tool of ['shell.run', 'screen.capture', 'app.open', 'test.run', 'fs.writeFile']) {
    assert.ok(!tools.includes(tool), `只读不该包含 ${tool}`);
  }
  assert.deepEqual([...tools].sort(), [...READ_ONLY_TOOLS].sort());
});

test('只读授权下 shell.run 直接被拒', () => {
  const g = grant('read-only', ['shell.run']);
  assert.throws(() => assertGrant(g, 'shell.run', 1), /仅可查看/);
});

test('只读授权下截屏与打开应用都被拒', async () => {
  const g = grant('read-only', ['screen.capture', 'app.open']);
  await assert.rejects(() => captureScreen(g, {}), /仅可查看/);
  await assert.rejects(() => openApp(g, { app: 'TextEdit' }), /仅可查看/);
});

// ---------------------------------------------------------------------------
// 3. 命令策略
// ---------------------------------------------------------------------------

test('只读权限不允许任何 shell 命令', () => {
  assert.throws(() => checkShellCommand('ls', 'read-only'), /仅可查看/);
});

test('workspace-write 允许只读与构建类命令', () => {
  assert.equal(checkShellCommand('ls -la', 'workspace-write'), 'allowlist');
  assert.equal(checkShellCommand('git status --short', 'workspace-write'), 'allowlist');
  assert.equal(checkShellCommand('npm run test', 'workspace-write'), 'allowlist');
  assert.equal(checkShellCommand('grep -r "ok" src', 'workspace-write'), 'allowlist');
});

test('workspace-write 拒绝写与网络类命令', () => {
  assert.throws(() => checkShellCommand('rm -rf src', 'workspace-write'), /白名单/);
  assert.throws(() => checkShellCommand('curl https://example.com', 'workspace-write'), /白名单/);
  assert.throws(() => checkShellCommand('npx cowsay hi', 'workspace-write'), /白名单/);
});

test('workspace-write 拒绝用组合符绕过白名单', () => {
  assert.throws(() => checkShellCommand('ls; rm -rf src', 'workspace-write'), /组合符/);
  assert.throws(() => checkShellCommand('ls $(rm -rf src)', 'workspace-write'), /组合符/);
  assert.throws(() => checkShellCommand('ls > out.txt', 'workspace-write'), /组合符/);
  assert.throws(() => checkShellCommand('ls && pwd', 'workspace-write'), /组合符/);
});

test('find -exec / xargs 在 workspace-write 下也不给走', () => {
  assert.throws(() => checkShellCommand('find . -name x -exec rm {} \\;', 'workspace-write'), /组合符|写法/);
  assert.throws(() => checkShellCommand('find . -name x -delete', 'workspace-write'), /写法/);
});

test('完全权限允许普通命令', () => {
  assert.equal(checkShellCommand('echo hi', 'danger-full-access'), 'full');
  assert.equal(checkShellCommand('rm -rf build', 'danger-full-access'), 'full');
});

test('任何权限下都拦不可回收的操作', () => {
  for (const command of [
    'sudo ls',
    'mkfs.ext4 /dev/disk2',
    'dd if=/dev/zero of=/dev/disk2',
    'rm -rf /',
    'rm -rf ~',
    ':(){ :|:& };:',
    'shutdown -h now',
    'chmod -R 777 /'
  ]) {
    assert.throws(
      () => checkShellCommand(command, 'danger-full-access'),
      /拒绝|不允许/,
      `应当拦截：${command}`
    );
  }
});

// ---------------------------------------------------------------------------
// 4. 命令真的执行
// ---------------------------------------------------------------------------

test('shell 真的执行并回传 stdout 与退出码', async () => {
  const g = grant('workspace-write', ['shell.run']);
  const result = await runShell(g, { command: 'echo thinkfusion-ok' });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /thinkfusion-ok/);
  // macOS 的 /var 是 /private/var 的软链，运行时拿到的是 realpath。
  assert.equal(result.cwd, realpathSync(root));
  assert.ok(result.durationMs >= 0);
});

test('非零退出码原样返回，不伪装成成功', async () => {
  const g = grant('workspace-write', ['shell.run']);
  const result = await runShell(g, { command: 'cat no-such-file-here' });
  assert.notEqual(result.exitCode, 0);
  assert.ok(result.stderr.length > 0);
});

test('超长输出截断后仍保留尾部测试摘要', async () => {
  const g = grant('danger-full-access', ['shell.run']);
  const result = await runShell(g, {
    command: `python3 -c 'import sys; sys.stdout.write("x" * 70000 + "\\nℹ tests 320\\nℹ pass 310\\nℹ fail 10\\n")'`
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.truncated, true);
  assert.match(result.stdout, /…\[truncated \d+ bytes\]…/);
  assert.match(result.stdout, /ℹ fail 10\s*$/);
});

test('超时会杀掉整个进程组', async () => {
  const g = grant('danger-full-access', ['shell.run']);
  const result = await runShell(g, { command: 'sleep 5', timeoutMs: 1000 });
  assert.equal(result.timedOut, true);
  assert.notEqual(result.exitCode, 0);
});

test('workspace-write 下不能靠 cwd 逃出工作区', async () => {
  const g = grant('workspace-write', ['shell.run']);
  await assert.rejects(() => runShell(g, { command: 'ls', cwd: '..' }), /越过|非法|必须在工作区内/);
});

test('Go 命令在沙箱内用可写缓存：go run 退出 0', async t => {
  const probe = spawnSync('go', ['version'], { encoding: 'utf8' });
  if (probe.status !== 0) {
    t.skip('本机没有 Go，跳过');
    return;
  }
  mkdirSync(join(root, 'go-hello'), { recursive: true });
  writeFileSync(
    join(root, 'go-hello', 'main.go'),
    'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println("go-sandbox-ok")\n}\n'
  );
  // 完全权限 + 沙箱：默认 GOCACHE 在 ~/Library/Caches，沙箱不让写，go run
  // 会在输出正确后仍以 1 退出。这里断言的最是真机上的那个失败。
  const g = grant('danger-full-access', ['shell.run']);
  const result = await runShell(g, { command: 'go run main.go', cwd: 'go-hello', timeoutMs: 60_000 });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /go-sandbox-ok/);
});

// ---------------------------------------------------------------------------
// 5. 找文件
// ---------------------------------------------------------------------------

test('通配符按预期匹配', () => {
  assert.ok(globToRegExp('*.md').test('README.md'));
  assert.ok(globToRegExp('*.md').test('docs/guide.md'));
  assert.ok(!globToRegExp('*.md').test('src/index.ts'));
  assert.ok(globToRegExp('src/*.ts').test('src/index.ts'));
  assert.ok(!globToRegExp('src/*.ts').test('src/deep/nested.ts'));
  assert.ok(globToRegExp('**/*.ts').test('src/deep/nested.ts'));
});

test('真的按文件名搜索工作区', async () => {
  const g = grant('read-only', ['fs.find']);
  const result = await projectReadTools.find(g, { pattern: '*.md' });
  const paths = result.matches.map(item => item.path).sort();
  assert.deepEqual(paths, ['README.md', 'docs/guide.md']);
});

test('找文件能限定目录', async () => {
  const g = grant('read-only', ['fs.find']);
  const result = await projectReadTools.find(g, { pattern: '*.ts', path: 'src' });
  const paths = result.matches.map(item => item.path).sort();
  assert.deepEqual(paths, ['deep/nested.ts', 'index.ts']);
});

// ---------------------------------------------------------------------------
// 6. 打开应用的权限边界（不真的启动进程）
// ---------------------------------------------------------------------------

test('workspace-write 只能打开常见图形应用', async () => {
  const g = grant('workspace-write', ['app.open']);
  await assert.rejects(() => openApp(g, { app: 'Terminal' }), /完全权限|只允许/);
});

test('打开工作区外的路径会被拒', async () => {
  const g = grant('workspace-write', ['app.open']);
  await assert.rejects(() => openApp(g, { path: '/etc/hosts' }), /相对路径|越过/);
});

// ---------------------------------------------------------------------------
// 7. 文件系统：元数据 / 字面量编辑 / 移动 / 复制 / 删除 / 读图
// ---------------------------------------------------------------------------

import { fsExtraTools } from '../out/agent/tools/fs-extra.js';
import { systemTools } from '../out/agent/tools/system.js';
import { webFetch, isFetchableUrl } from '../out/agent/tools/web-fetch.js';
import {
  cancelTaskJobs,
  jobOutput,
  jobsDirForTask,
  killJob,
  listJobs,
  pruneJobs,
  startJob
} from '../out/agent/tools/jobs.js';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

test('元数据带类型与指纹，不必先读一遍', async () => {
  const g = grant('read-only', ['fs.stat']);
  const result = await fsExtraTools.stat(g, { path: 'README.md' });
  assert.equal(result.type, 'file');
  assert.ok(result.bytes > 0);
  assert.match(result.sha256 ?? '', /^[a-f0-9]{64}$/);
});

test('字面量编辑只改目标，且拒绝含糊的多处命中', async () => {
  const g = grant('workspace-write', ['fs.edit']);
  writeFileSync(join(root, 'edit.txt'), 'alpha beta gamma\n');
  const ok = await fsExtraTools.edit(g, {
    path: 'edit.txt', oldString: 'beta', newString: 'BETA',
    expectedHash: createHash('sha256').update('alpha beta gamma\n').digest('hex')
  });
  assert.equal(ok.replaced, 1);
  assert.match(readFileSync(join(root, 'edit.txt'), 'utf8'), /alpha BETA gamma/);

  writeFileSync(join(root, 'dup.txt'), 'x x x\n');
  const dupHash = createHash('sha256').update('x x x\n').digest('hex');
  await assert.rejects(
    () => fsExtraTools.edit(g, { path: 'dup.txt', oldString: 'x', newString: 'y', expectedHash: dupHash }),
    /出现了 3 次/
  );
  const all = await fsExtraTools.edit(g, {
    path: 'dup.txt', oldString: 'x', newString: 'y', replaceAll: true, expectedHash: dupHash
  });
  assert.equal(all.replaced, 3);
});

test('没有先读就拿不到 expectedHash：编辑直接拒绝，不拿旧上下文猜', async () => {
  const g = grant('workspace-write', ['fs.edit']);
  writeFileSync(join(root, 'unobserved.txt'), 'hello\n');
  await assert.rejects(
    () => fsExtraTools.edit(g, { path: 'unobserved.txt', oldString: 'hello', newString: 'bye' }),
    /OBSERVATION_REQUIRED/
  );
  assert.equal(readFileSync(join(root, 'unobserved.txt'), 'utf8'), 'hello\n');
});

test('CRLF 文件按 LF 匹配，写回仍是 CRLF', async () => {
  const g = grant('workspace-write', ['fs.edit']);
  const before = 'alpha\r\nbeta\r\n';
  writeFileSync(join(root, 'crlf.txt'), before);
  const result = await fsExtraTools.edit(g, {
    path: 'crlf.txt',
    oldString: 'alpha\nbeta\n',
    newString: 'ALPHA\nBETA\n',
    expectedHash: createHash('sha256').update(before).digest('hex')
  });
  assert.equal(result.replaced, 1);
  assert.equal(readFileSync(join(root, 'crlf.txt'), 'utf8'), 'ALPHA\r\nBETA\r\n');
});

test('精确匹配失败时只对命中的一段做标点归一化，不改别处', async () => {
  const g = grant('workspace-write', ['fs.edit']);
  const before = '“hello”\nkeep “other”\n';
  writeFileSync(join(root, 'typography.txt'), before);
  await fsExtraTools.edit(g, {
    path: 'typography.txt',
    oldString: '"hello"',
    newString: '"bye"',
    expectedHash: createHash('sha256').update(before).digest('hex')
  });
  assert.equal(readFileSync(join(root, 'typography.txt'), 'utf8'), '"bye"\nkeep “other”\n');
});

test('编辑时 hash 不符就拒绝，不会盖掉别人刚改的内容', async () => {
  const g = grant('workspace-write', ['fs.edit']);
  writeFileSync(join(root, 'hash.txt'), 'one\n');
  await assert.rejects(
    () => fsExtraTools.edit(g, {
      path: 'hash.txt', oldString: 'one', newString: 'two',
      expectedHash: '0'.repeat(64)
    }),
    /已经变化/
  );
});

test('只读权限下编辑、移动、复制、删除全部拒绝', async () => {
  const g = grant('read-only', [...READ_ONLY_TOOLS]);
  await assert.rejects(() => fsExtraTools.edit(g, { path: 'README.md', oldString: '#', newString: '#' }), /仅可查看/);
  await assert.rejects(() => fsExtraTools.move(g, { from: 'README.md', to: 'r.md' }), /仅可查看/);
  await assert.rejects(() => fsExtraTools.copy(g, { from: 'README.md', to: 'r.md' }), /仅可查看/);
  await assert.rejects(() => fsExtraTools.remove(g, { path: 'README.md' }), /仅可查看/);
});

test('移动与复制真的改了磁盘，目标已存在就拒绝', async () => {
  const g = grant('workspace-write', ['fs.move', 'fs.copy']);
  writeFileSync(join(root, 'a.txt'), 'A\n');
  const moved = await fsExtraTools.move(g, { from: 'a.txt', to: 'docs/a.txt' });
  assert.equal(moved.to, realpathSync(join(root, 'docs/a.txt')));
  assert.equal(readFileSync(join(root, 'docs/a.txt'), 'utf8'), 'A\n');

  writeFileSync(join(root, 'b.txt'), 'B\n');
  await fsExtraTools.copy(g, { from: 'b.txt', to: 'docs/b.txt' });
  assert.equal(readFileSync(join(root, 'docs/b.txt'), 'utf8'), 'B\n');
  await assert.rejects(() => fsExtraTools.copy(g, { from: 'b.txt', to: 'docs/b.txt' }), /目标已存在/);
});

test('删除默认进废纸篓，目录必须显式 recursive', async () => {
  const g = grant('workspace-write', ['fs.remove']);
  writeFileSync(join(root, 'trash-me.txt'), 'bye\n');
  mkdirSync(join(root, 'tree'), { recursive: true });
  writeFileSync(join(root, 'tree', 'x.txt'), 'x\n');

  await assert.rejects(() => fsExtraTools.remove(g, { path: 'tree' }), /recursive/);
  const result = await fsExtraTools.remove(g, { path: 'trash-me.txt' });
  assert.equal(result.trashed, true);
  assert.ok(result.trashPath && existsSync(result.trashPath));
  // 废纸篓里的文件不直接用 rmSync 删（会触发安全删除策略）；移回临时目录由 after() 收尾。
  spawnSync('/bin/mv', [result.trashPath, join(base, `restored-${Date.now()}.txt`)], { stdio: 'ignore' });
});

test('永久删除只在完全权限下允许', async () => {
  const limited = grant('workspace-write', ['fs.remove']);
  writeFileSync(join(root, 'perm.txt'), 'x\n');
  await assert.rejects(() => fsExtraTools.remove(limited, { path: 'perm.txt', permanent: true }), /完全权限/);
  const full = grant('danger-full-access', ['fs.remove']);
  const result = await fsExtraTools.remove(full, { path: 'perm.txt', permanent: true });
  assert.equal(result.deleted, true);
  assert.equal(existsSync(join(root, 'perm.txt')), false);
});

test('读图返回尺寸、指纹与 base64', async () => {
  writeFileSync(join(root, 'dot.png'), PNG_1X1);
  const g = grant('read-only', ['fs.readImage']);
  const image = await fsExtraTools.readImage(g, { path: 'dot.png' });
  assert.equal(image.mime, 'image/png');
  assert.equal(image.width, 1);
  assert.equal(image.height, 1);
  assert.match(image.sha256, /^[a-f0-9]{64}$/);
  assert.ok(image.base64.length > 20);
  await assert.rejects(() => fsExtraTools.readImage(g, { path: 'README.md' }), /不支持的图片格式/);
});

/** 生成一张随机噪点 PNG：噪点几乎不可压缩，尺寸足够超过 1.5MB 上限。 */
function noisePng(width, height) {
  const rowBytes = width * 4 + 1;
  const raw = Buffer.alloc(rowBytes * height);
  const noise = randomBytes(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    raw[y * rowBytes] = 0;
    noise.copy(raw, y * rowBytes + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([length, body, crc]);
  };
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

test('超大图片自动生成缩放预览，不再因 1572864 bytes 上限失败', async () => {
  const file = join(root, 'wallpaper.png');
  writeFileSync(file, noisePng(1024, 1024));
  const g = grant('read-only', ['fs.readImage']);
  const image = await fsExtraTools.readImage(g, { path: 'wallpaper.png' });
  assert.equal(image.resized, true);
  assert.equal(image.mime, 'image/jpeg');
  assert.ok(image.bytes > 1_572_864, '原图确实超过旧上限');
  assert.ok(image.base64Bytes <= 1_572_864, '返回的预览图必须在上限以内');
  assert.match(image.sha256, /^[a-f0-9]{64}$/);
  assert.ok(image.width <= 1600 && image.height <= 1600, '预览按长边等比缩放');
  assert.match(image.note, /原图未改动/);
});

// ---------------------------------------------------------------------------
// 8. 系统：剪贴板 / 系统信息 / 进程
// ---------------------------------------------------------------------------

test('剪贴板能写能读，且只读权限拒绝写入', async () => {
  const reader = grant('read-only', ['clipboard.read']);
  const writer = grant('workspace-write', ['clipboard.write']);
  const before = await systemTools.clipboardRead(reader);

  await systemTools.clipboardWrite(writer, { text: 'thinkfusion-clipboard-check' });
  const after = await systemTools.clipboardRead(reader);
  assert.equal(after.text, 'thinkfusion-clipboard-check');

  await assert.rejects(
    () => systemTools.clipboardWrite(grant('read-only', ['clipboard.write']), { text: 'x' }),
    /仅可查看/
  );
  // 还原用户原来的剪贴板。
  await systemTools.clipboardWrite(writer, { text: before.text });
});

test('系统信息给的是本机真实指标', async () => {
  const g = grant('read-only', ['system.info']);
  const info = await systemTools.info(g, { scope: 'all' });
  assert.ok(typeof info.os === 'object' && info.os !== null);
  assert.ok(info.cpu.cores > 0);
  assert.ok(info.memory.totalGb > 0);
  assert.ok(Array.isArray(info.disk));
});

test('进程列表能列出并过滤（被宿主环境挡住时如实拒绝）', async () => {
  const g = grant('read-only', ['process.list']);
  try {
    const all = await systemTools.processList(g, { limit: 10 });
    assert.ok(all.total > 0);
    assert.ok(all.processes.length > 0);
    const filtered = await systemTools.processList(g, { filter: 'definitely-not-a-process-name' });
    assert.equal(filtered.matched, 0);
  } catch (error) {
    // 某些受管环境会拦住 ps/pgrep 的 spawn；这时工具必须明说"读不到"，
    // 而不是返回空列表让模型以为机器上没有进程。真实枚举在真机场景验证。
    assert.match(error.message, /无法读取进程列表/);
  }
});

test('结束任意进程需要完全权限', async () => {
  await assert.rejects(
    () => systemTools.processKill(grant('workspace-write', ['process.kill']), { pid: process.pid }),
    /完全权限/
  );
});

// ---------------------------------------------------------------------------
// 9. 网络抓取
// ---------------------------------------------------------------------------

test('抓取前先拒本机、私网与非 http 协议', async () => {
  assert.equal(isFetchableUrl('http://127.0.0.1:9222/json').ok, false);
  assert.equal(isFetchableUrl('http://192.168.1.1/').ok, false);
  assert.equal(isFetchableUrl('http://169.254.169.254/latest/meta-data').ok, false);
  assert.equal(isFetchableUrl('file:///etc/passwd').ok, false);
  assert.equal(isFetchableUrl('https://example.com').ok, true);
  await assert.rejects(() => webFetch({ url: 'http://127.0.0.1:9222/json' }), /拒绝抓取/);
});

// ---------------------------------------------------------------------------
// 10. 后台作业
// ---------------------------------------------------------------------------

test('后台作业：启动、读输出、列出来、结束后拒绝 kill', async () => {
  const g = grant('workspace-write', ['shell.run'], {
    taskId: `task-job-basic-${randomBytes(4).toString('hex')}`
  });
  try {
    const job = await startJob(g, { command: 'echo job-hello; sleep 0.2', cwd: root });
    assert.match(job.id, /^job-/);
    assert.ok(job.pid && job.pid > 0);
    assert.equal(job.taskId, g.taskId);
    assert.equal(job.rootDir, root);

    await new Promise(resolve => setTimeout(resolve, 600));
    const output = await jobOutput(g, { id: job.id });
    assert.match(output.output, /job-hello/);
    assert.equal(output.running, false);
    assert.equal(output.exitCode, 0);
    assert.ok(output.finishedAt > 0);
    assert.equal(output.cwd, realpathSync(root));
    assert.equal(typeof output.sandbox, 'boolean');

    const jobs = await listJobs(g);
    assert.ok(jobs.some(item => item.id === job.id));
    await assert.rejects(() => killJob(g, { id: job.id }), /已经退出/);
    const afterKillAttempt = await jobOutput(g, { id: job.id });
    assert.equal(
      afterKillAttempt.status,
      'exited',
      '自然退出不能因为有过 kill 意图就改记成 killed'
    );
  } finally {
    await cleanupJobs(g);
  }
});

test('后台作业的 id 不能被用来读别的文件', async () => {
  const g = grant('workspace-write', ['shell.run'], {
    taskId: `task-job-id-${randomBytes(4).toString('hex')}`
  });
  await assert.rejects(() => jobOutput(g, { id: '../../etc/passwd' }), /格式不正确/);
  await assert.rejects(() => killJob(g, { id: 'job-../x' }), /格式不正确/);
  await cleanupJobs(g);
});

test('后台作业按任务隔离：别的任务不能读、列或杀', async () => {
  const a = grant('workspace-write', ['shell.run'], {
    taskId: `task-job-owner-${randomBytes(4).toString('hex')}`
  });
  const b = grant('workspace-write', ['shell.run'], {
    taskId: `task-job-other-${randomBytes(4).toString('hex')}`
  });
  try {
    const job = await startJob(a, { command: 'sleep 2', cwd: root });
    assert.equal((await listJobs(a)).some(item => item.id === job.id), true);
    assert.equal((await listJobs(b)).some(item => item.id === job.id), false);
    await assert.rejects(() => jobOutput(b, { id: job.id }), /不存在或不属于当前任务/);
    await assert.rejects(() => killJob(b, { id: job.id }), /不存在或不属于当前任务/);
    const stopped = await killJob(a, { id: job.id, signal: 'KILL' });
    assert.equal(stopped.confirmedStopped, true);
  } finally {
    await cleanupJobs(a);
    await cleanupJobs(b);
  }
});

test('任务取消会收掉该任务所有运行中的后台作业，不碰别的任务', async () => {
  const a = grant('workspace-write', ['shell.run'], {
    taskId: `task-job-cancel-owner-${randomBytes(4).toString('hex')}`
  });
  const b = grant('workspace-write', ['shell.run'], {
    taskId: `task-job-cancel-other-${randomBytes(4).toString('hex')}`
  });
  try {
    const first = await startJob(a, { command: 'sleep 30', cwd: root });
    const second = await startJob(a, {
      command: `trap '' TERM; while :; do sleep 0.2; done`,
      cwd: root
    });
    const other = await startJob(b, { command: 'sleep 30', cwd: root });

    const stopped = await cancelTaskJobs(a.taskId, 'TERM');
    assert.ok(stopped.cancelled >= 2, JSON.stringify(stopped));
    assert.deepEqual(stopped.failed, []);
    const jobs = await listJobs(a);
    assert.equal(jobs.find(job => job.id === first.id)?.status, 'killed');
    assert.equal(jobs.find(job => job.id === second.id)?.status, 'killed');
    const untouched = await jobOutput(b, { id: other.id });
    assert.equal(untouched.running, true, '取消 A 不能误杀 B 的作业');
  } finally {
    await cleanupJobs(a);
    await cleanupJobs(b);
  }
});

test('leader 退出但后代还在同一进程组：作业仍显示 running，kill 能收净', async () => {
  const g = grant('workspace-write', ['shell.run'], {
    taskId: `task-job-descendant-${randomBytes(4).toString('hex')}`
  });
  try {
    const job = await startJob(g, {
      command: '(sleep 3) & echo child-started',
      cwd: root
    });
    await new Promise(resolve => setTimeout(resolve, 300));
    const running = await jobOutput(g, { id: job.id });
    assert.match(running.output, /child-started/);
    assert.equal(running.running, true, 'leader 已退出，但后代还在；不能报告作业已结束');
    assert.equal(running.finishedAt, null);
    const stopped = await killJob(g, { id: job.id, signal: 'KILL' });
    assert.equal(stopped.stillRunning, false);
    assert.equal(stopped.confirmedStopped, true);
  } finally {
    await cleanupJobs(g);
  }
});

test('抗 TERM 的作业升级到 KILL，只有进程组收净才算停止', async () => {
  const g = grant('danger-full-access', ['shell.run'], {
    taskId: `task-job-term-${randomBytes(4).toString('hex')}`
  });
  try {
    const job = await startJob(g, {
      command: `trap '' TERM; while :; do sleep 0.2; done`,
      cwd: root
    });
    await new Promise(resolve => setTimeout(resolve, 200));
    const stopped = await killJob(g, { id: job.id, signal: 'TERM' });
    assert.equal(stopped.signal, 'TERM');
    assert.equal(stopped.finalSignal, 'KILL');
    assert.equal(stopped.confirmedStopped, true);
    assert.equal(stopped.status, 'killed');
  } finally {
    await cleanupJobs(g);
  }
});

test('退出码并发对账不丢失：多次输出与列表都读到同一个结果', async () => {
  const g = grant('workspace-write', ['shell.run'], {
    taskId: `task-job-race-${randomBytes(4).toString('hex')}`
  });
  try {
    const job = await startJob(g, { command: 'printf done; exit 7', cwd: root });
    const deadline = Date.now() + 5000;
    let output;
    while (Date.now() < deadline) {
      output = await jobOutput(g, { id: job.id });
      if (!output.running) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(output.running, false);
    assert.equal(output.exitCode, 7);
    assert.match(output.output, /done/);
    const reads = await Promise.all(Array.from({ length: 20 }, (_, index) =>
      index % 2 === 0 ? jobOutput(g, { id: job.id }) : listJobs(g)
    ));
    for (const item of reads) {
      const row = Array.isArray(item) ? item.find(entry => entry.id === job.id) : item;
      assert.equal(row.exitCode, 7);
      assert.ok(row.finishedAt > 0);
    }
  } finally {
    await cleanupJobs(g);
  }
});

test('多轮快速自然退出：不会因身份探测竞态误记 lost 或丢失退出码', async () => {
  const g = grant('workspace-write', ['shell.run'], {
    taskId: `task-job-fast-${randomBytes(4).toString('hex')}`
  });
  try {
    for (let index = 0; index < 24; index += 1) {
      const job = await startJob(g, { command: 'true', cwd: root });
      const deadline = Date.now() + 3000;
      let output = await jobOutput(g, { id: job.id });
      while (output.running && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
        output = await jobOutput(g, { id: job.id });
      }
      assert.equal(output.running, false, `第 ${index + 1} 个快速作业仍在运行`);
      assert.equal(output.status, 'exited', `第 ${index + 1} 个快速作业被误记为 ${output.status}`);
      assert.equal(output.exitCode, 0, `第 ${index + 1} 个快速作业缺少退出码`);
      assert.ok(output.finishedAt > 0, `第 ${index + 1} 个快速作业缺少结束时间`);
    }
  } finally {
    await cleanupJobs(g);
  }
});

test('Runtime 死亡后的无退出码记录：恢复为 lost，不假装 running 或成功', async () => {
  const g = grant('workspace-write', ['shell.run'], {
    taskId: `task-job-lost-${randomBytes(4).toString('hex')}`
  });
  try {
    const job = await startJob(g, { command: 'sleep 0.1', cwd: root });
    await new Promise(resolve => setTimeout(resolve, 300));
    const file = join(jobsDirForTask(g.taskId), `${job.id}.json`);
    const meta = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({
      ...meta,
      pid: 999_999_999,
      pgid: 999_999_999,
      processIdentity: null,
      status: 'running',
      exitCode: null,
      exitSignal: null,
      finishedAt: null
    }));
    const output = await jobOutput(g, { id: job.id });
    assert.equal(output.running, false);
    assert.equal(output.status, 'lost');
    assert.equal(output.exitCode, null);
    assert.equal(output.finishedAt, null);
  } finally {
    await cleanupJobs(g);
  }
});

test('真实 Runtime 退出后，后台作业仍可被新 Runtime 查询与取消', async () => {
  const g = grant('danger-full-access', ['shell.run'], {
    taskId: `task-job-real-restart-${randomBytes(4).toString('hex')}`
  });
  const marker = join(root, `restart-running-${randomBytes(4).toString('hex')}.log`);
  try {
    const job = startJobInFreshRuntime(
      g,
      `printf 'started\\n' >> ${JSON.stringify(marker)}; sleep 0.4; printf 'continued\\n' >> ${JSON.stringify(marker)}; sleep 30; printf 'finished\\n' >> ${JSON.stringify(marker)}`
    );
    await waitForText(marker, /continued/);

    const listed = await listJobs(g);
    assert.equal(listed.find(item => item.id === job.id)?.status, 'running', '重启后应找回原作业');
    const output = await jobOutput(g, { id: job.id });
    assert.equal(output.running, true);
    assert.equal(output.status, 'running');
    assert.equal(output.pid, job.pid);
    assert.equal(output.pgid, job.pgid);

    const stopped = await killJob(g, { id: job.id, signal: 'KILL' });
    assert.equal(stopped.confirmedStopped, true);
    assert.equal(stopped.status, 'killed');
    await new Promise(resolve => setTimeout(resolve, 300));
    const text = readFileSync(marker, 'utf8');
    assert.match(text, /started/);
    assert.match(text, /continued/, '原 Runtime 退出后作业应继续真实执行');
    assert.doesNotMatch(text, /finished/, '新 Runtime 取消后原作业不能继续写盘');
  } finally {
    await cleanupJobs(g);
    rmSync(marker, { force: true });
  }
});

test('真实 Runtime 缺席时作业自然结束：新 Runtime 只报 lost，不伪造退出码', async () => {
  const g = grant('danger-full-access', ['shell.run'], {
    taskId: `task-job-real-lost-${randomBytes(4).toString('hex')}`
  });
  const marker = join(root, `restart-finished-${randomBytes(4).toString('hex')}.log`);
  try {
    const job = startJobInFreshRuntime(
      g,
      `sleep 0.3; printf 'finished\\n' > ${JSON.stringify(marker)}; printf 'finished\\n'`
    );
    await waitForText(marker, /finished/);
    await new Promise(resolve => setTimeout(resolve, 300));

    const output = await jobOutput(g, { id: job.id });
    assert.equal(output.running, false);
    assert.equal(output.status, 'lost');
    assert.equal(output.exitCode, null);
    assert.equal(output.exitSignal, null);
    assert.equal(output.finishedAt, null);
    assert.match(output.output, /finished/);
  } finally {
    await cleanupJobs(g);
    rmSync(marker, { force: true });
  }
});

test('元数据里的 logPath 不可信：输出只从本任务派生路径读取', async () => {
  const g = grant('workspace-write', ['shell.run'], {
    taskId: `task-job-logpath-${randomBytes(4).toString('hex')}`
  });
  try {
    const job = await startJob(g, { command: 'echo trusted-log', cwd: root });
    await new Promise(resolve => setTimeout(resolve, 250));
    const file = join(jobsDirForTask(g.taskId), `${job.id}.json`);
    const meta = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...meta, logPath: '/etc/hosts' }));
    const output = await jobOutput(g, { id: job.id });
    assert.match(output.output, /trusted-log/);
    assert.doesNotMatch(output.output, /localhost/);
  } finally {
    await cleanupJobs(g);
  }
});

test('保留策略只清理本任务已终态作业，unknown/running 保留', async () => {
  const g = grant('workspace-write', ['shell.run'], {
    taskId: `task-job-retention-${randomBytes(4).toString('hex')}`
  });
  const dir = jobsDirForTask(g.taskId);
  mkdirSync(dir, { recursive: true });
  const base = {
    taskId: g.taskId,
    rootDir: root,
    command: 'true',
    cwd: root,
    pid: null,
    pgid: null,
    processIdentity: null,
    logPath: '/tmp/untrusted.log',
    exitCode: 0,
    exitSignal: null,
    sandboxed: false
  };
  const files = [
    ['job-1700000000000-aaaaaaaa', { ...base, status: 'exited', startedAt: 1, finishedAt: 2 }],
    ['job-1700000000001-bbbbbbbb', { ...base, status: 'killed', startedAt: 2, finishedAt: 3 }],
    ['job-1700000000002-cccccccc', { ...base, status: 'running', startedAt: 3, finishedAt: null, exitCode: null }]
  ];
  try {
    for (const [id, meta] of files) {
      writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, ...meta }));
      writeFileSync(join(dir, `${id}.log`), 'x');
    }
    const removed = await pruneJobs(g, {
      now: Date.now() + 10_000,
      maxAgeMs: 1,
      maxEntries: 50
    });
    assert.equal(removed, 2);
    assert.equal(existsSync(join(dir, `${files[0][0]}.json`)), false);
    assert.equal(existsSync(join(dir, `${files[1][0]}.json`)), false);
    assert.equal(existsSync(join(dir, `${files[2][0]}.json`)), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 11. 联网搜索
// ---------------------------------------------------------------------------

import { webSearch, dedupe as dedupeHits } from '../out/agent/tools/web-search.js';
import { runCode } from '../out/agent/tools/code-run.js';
import { factFromStep } from '../out/shared/execution-fact.js';

function jsonResponse(body, status = 200) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

test('四个带凭据的提供方都能解析成同一形状的结果', async () => {
  const cases = [
    ['brave', { web: { results: [{ title: 'A', url: 'https://a.example/1', description: 'da' }] } }],
    ['tavily', { results: [{ title: 'A', url: 'https://a.example/1', content: 'da' }], answer: '结论' }],
    ['serper', { organic: [{ title: 'A', link: 'https://a.example/1', snippet: 'da' }] }],
    ['searxng', { results: [{ title: 'A', url: 'https://a.example/1', content: 'da' }] }]
  ];
  for (const [provider, body] of cases) {
    const result = await webSearch(
      { query: 'electron' },
      {
        settings: { provider, apiKey: 'k'.repeat(32), searxngUrl: 'https://searx.example.com' },
        fetchImpl: async () => jsonResponse(body)
      }
    );
    assert.equal(result.provider, provider, `${provider} 应当被认成出结果的提供方`);
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0].url, 'https://a.example/1');
    assert.equal(result.results[0].rank, 1);
  }
});

test('有浏览器可用时先用浏览器——受限网络里只有它还能拿到结果列表', async () => {
  let fetched = 0;
  const result = await webSearch(
    { query: 'Electron WebContentsView 用法', maxResults: 3 },
    {
      settings: {},
      // 关键：这条兜底在受限网络下是废的（Bing 无限重定向）。如果实现先打
      // HTTP，这里就会被调用，断言随之失败。
      fetchImpl: async () => {
        fetched += 1;
        return new Response('should not be called', { status: 500 });
      },
      browserSearch: async (query, limit) => {
        assert.equal(query, 'Electron WebContentsView 用法');
        assert.equal(limit, 3);
        return {
          results: [
            { title: 'WebContentsView | Electron', url: 'https://www.electronjs.org/docs/latest/api/web-contents-view', snippet: '文档', rank: 1 },
            { title: '菜鸟教程', url: 'https://www.runoob.com/electron/electron-intro.html', snippet: '简介', rank: 2 }
          ],
          finalUrl: 'https://cn.bing.com/search?q=…',
          pageTitle: 'Electron WebContentsView 用法 - 搜索'
        };
      }
    }
  );
  assert.equal(fetched, 0, '浏览器已经给出结果时不该再去打 HTTP 兜底');
  assert.equal(result.provider, 'browser');
  assert.equal(result.results.length, 2);
  assert.match(result.degraded ?? '', /应用内浏览器/);
  assert.equal(result.attempts.length, 0);
});

test('浏览器搜索失败时如实记下原因，并继续走后续兜底', async () => {
  const rss = `<rss><channel><item><title>RSS 兜底</title><link>https://r.example/</link><description>说明</description></item></channel></rss>`;
  const result = await webSearch(
    { query: 'electron' },
    {
      settings: {},
      fetchImpl: async () => new Response(rss, { status: 200, headers: { 'content-type': 'application/rss+xml' } }),
      browserSearch: async () => {
        throw new Error('搜索页面加载超时（25000ms）');
      }
    }
  );
  assert.equal(result.provider, 'bing');
  const browserAttempt = result.attempts.find(item => item.provider === 'browser');
  assert.ok(browserAttempt, '失败也要留下「试过浏览器」这条记录');
  assert.equal(browserAttempt.ok, false);
  assert.match(browserAttempt.note ?? '', /超时/);
});

test('没有凭据时退回 Bing RSS，并在结果里说明这是免凭据来源', async () => {
  const rss = `<?xml version="1.0"?><rss><channel>
    <item><title><![CDATA[Electron 文档]]></title><link>https://www.electronjs.org/</link>
      <description>&lt;b&gt;跨平台&lt;/b&gt; 桌面应用</description></item>
    <item><title>第二个</title><link>https://b.example/</link><description>说明</description></item>
  </channel></rss>`;
  const result = await webSearch(
    { query: 'electron', maxResults: 5 },
    {
      settings: {},
      fetchImpl: async url => {
        assert.match(String(url), /bing\.com\/search/);
        return new Response(rss, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
      }
    }
  );
  assert.equal(result.provider, 'bing');
  assert.equal(result.results.length, 2);
  assert.equal(result.results[0].title, 'Electron 文档');
  assert.equal(result.results[0].url, 'https://www.electronjs.org/');
  assert.match(result.results[0].snippet, /跨平台/);
  assert.match(result.degraded ?? '', /免凭据/);
});

test('所有来源都失败时给空结果和可执行的说明，不编造条目', async () => {
  const result = await webSearch(
    { query: '完全搜不到的东西' },
    { settings: {}, fetchImpl: async () => new Response('blocked', { status: 500 }) }
  );
  assert.equal(result.results.length, 0);
  assert.equal(result.provider, 'none');
  assert.match(result.degraded ?? '', /没有搜到/);
  assert.match(result.degraded ?? '', /设置 → 联网搜索/);
  assert.ok(result.attempts.length >= 1);
});

test('同一个地址只留最靠前的一条', () => {
  const hits = [
    { title: 'A', url: 'https://x.example/a/', snippet: '', rank: 1 },
    { title: 'A2', url: 'https://x.example/a#frag', snippet: '', rank: 2 },
    { title: 'B', url: 'https://x.example/b', snippet: '', rank: 3 }
  ];
  const out = dedupeHits(hits, 10);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map(h => h.title), ['A', 'B']);
  assert.deepEqual(out.map(h => h.rank), [1, 2]);
});

test('凭据不进结果与错误说明', async () => {
  const secret = `sk-${'a'.repeat(40)}`;
  const result = await webSearch(
    { query: 'electron' },
    {
      settings: { provider: 'brave', apiKey: secret },
      fetchImpl: async () => jsonResponse(`invalid token ${secret}`, 401)
    }
  );
  assert.ok(!JSON.stringify(result).includes(secret), '错误说明里不能出现完整 key');
  assert.match(JSON.stringify(result.attempts), /HTTP 401/);
});

test('SearXNG 指向本机时直接拒绝（不把内网当搜索服务）', async () => {
  const result = await webSearch(
    { query: 'electron' },
    {
      settings: { provider: 'searxng', searxngUrl: 'http://127.0.0.1:8080' },
      fetchImpl: async () => {
        throw new Error('不该真的发出请求');
      }
    }
  );
  assert.equal(result.provider, 'none');
  assert.match(JSON.stringify(result.attempts), /本机|私网/);
});

test('真实搜索：要么拿到带 url 的结果，要么如实说没查到', async () => {
  const result = await webSearch({ query: 'Electron WebContentsView', maxResults: 3 });
  if (result.results.length === 0) {
    assert.match(result.degraded ?? '', /没有搜到/);
    return;
  }
  for (const hit of result.results) {
    assert.match(hit.url, /^https?:\/\//, '每条结果都要有可点开的地址');
    assert.ok(hit.title.length > 0);
  }
});

// ---------------------------------------------------------------------------
// 12. 跑代码
// ---------------------------------------------------------------------------

test('code.run 真的跑 node / python3 / bash，退出码与输出都来自子进程', async () => {
  const g = grant('workspace-write', ['code.run']);

  const node = await runCode(g, { language: 'node', code: 'console.log(2 + 3)' });
  assert.equal(node.exitCode, 0);
  assert.equal(node.stdout.trim(), '5');
  assert.equal(node.evidenceKind, 'run');
  assert.equal(node.program, 'node');
  assert.equal(node.argv.length, 1);
  assert.ok(node.argv[0].endsWith('.mjs'));
  assert.equal(node.signal, null);
  assert.ok(node.endedAt >= node.startedAt);
  assert.ok(existsSync(join(root, node.scriptPath)), '脚本要真的落盘，报告里的路径得能打开');
  assert.ok(node.scriptPath.endsWith('.mjs'));
  const fact = factFromStep({
    stepId: 'run-1', tool: 'code.run', status: 'completed', verified: true,
    durationMs: node.durationMs, args: { language: 'node', code: 'console.log(2 + 3)' }, result: node
  });
  assert.equal(fact.evidenceKind, 'run');
  assert.equal(fact.program, 'node');
  assert.equal(fact.exitCode, 0);
  assert.equal(fact.exitOf.kind, 'process');

  const py = await runCode(g, { language: 'python3', code: 'print(6 * 7)' });
  assert.equal(py.exitCode, 0);
  assert.equal(py.stdout.trim(), '42');

  const sh = await runCode(g, { language: 'bash', code: 'echo from-bash' });
  assert.equal(sh.exitCode, 0);
  assert.equal(sh.stdout.trim(), 'from-bash');
});

test('代码报错是非零退出码，不是抛出异常', async () => {
  const g = grant('workspace-write', ['code.run']);
  const run = await runCode(g, { language: 'node', code: 'throw new Error("boom")' });
  assert.equal(run.exitCode, 1);
  assert.match(run.stderr, /boom/);
});

test('超时会把进程组杀掉，而不是一直等', async () => {
  const g = grant('workspace-write', ['code.run']);
  const started = Date.now();
  const run = await runCode(g, { language: 'bash', code: 'sleep 5', timeoutMs: 1000 });
  assert.equal(run.timedOut, true);
  assert.ok(Date.now() - started < 4000, '超时后要立刻返回');
});

test('只读权限下不能执行代码', async () => {
  const g = grant('read-only', [...READ_ONLY_TOOLS]);
  await assert.rejects(() => runCode(g, { language: 'node', code: 'console.log(1)' }), /仅可查看/);
});

test('脚本的 HOME 与临时目录指向运行目录，不写到用户家目录', async () => {
  const g = grant('workspace-write', ['code.run']);
  const run = await runCode(g, {
    language: 'node',
    code: 'console.log(process.env.HOME); console.log(process.env.TMPDIR)'
  });
  const [home, tmp] = run.stdout.trim().split('\n');
  assert.ok(home.includes('.thinkfusion'), `HOME 应当落在工作区里，实际 ${home}`);
  assert.ok(tmp.startsWith(home));
});
