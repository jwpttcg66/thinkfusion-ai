/**
 * CLI 源端独立执行的契约与守卫（CLI-01/CLI-02）。
 *
 * 钉住的是「能不能启动」和「事实从哪来」，不依赖真实 CLI：
 *
 * - 未验证能力、缺权限档参数、相对工作目录、子任务越权 → 启动前拒绝；
 * - 未建 MCP 桥、不要求 mcpConfig，源端结果里 `usedCliBridge === false`；
 * - 事件只来自真实观测：没有回报 tool_result 就不伪造结果；
 * - 取消杀进程组并等真实退出；同一目录不允许并发写；
 * - `verification` 门槛只允许验证流程使用，生产调用不得带。
 *
 * Run with: npm run test:cli-native
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  cancelCliNative,
  cliNativeBusyAt,
  prepareCliNativeArgs,
  runCliNative
} from '../out-test/main/execution/cli-native-executor.js';
import {
  configureCliCapabilities,
  nativeCapabilityFingerprint,
  recordCapability,
  recordNativeCapability
} from '../out-test/main/cli-capabilities.js';
import { runNativeTask } from '../out-test/main/execution/native-task-runner.js';
import { cliEvidenceSteps } from '../out-test/main/execution/cli-evidence.js';
import { configureTaskWorktrees, ensureTaskWorktree } from '../out-test/main/task-worktree.js';
import { deniedFor } from '../out-test/main/cli-agents.js';
import { cancelCliDelegations, runCliDelegation } from '../out-test/main/execution/cli-delegation.js';
import { compareNativeCheckpoint } from '../out-test/shared/cli-checkpoint.js';
import { verifyExecution } from '../out-test/agent/verification.js';
import { evaluateAcceptance } from '../out-test/shared/acceptance.js';
import { buildEvidenceLedger } from '../out-test/shared/engineering-evidence.js';
import { target, toolLabel } from '../out-test/shared/execution-timeline.js';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function readSource(relative) {
  return fs.readFileSync(path.join(repoRoot, relative), 'utf8');
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 假 CLI：按问题里的关键字决定行为，输出真实形状的 stream-json。 */
const FAKE_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const question = args.join(' ');
const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');
if (question.includes('sleep')) {
  setTimeout(() => { emit({ type: 'result', result: 'slept' }); }, 60000);
} else if (question.includes('parallel-complete')) {
  emit({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'test', name: 'Bash', input: { command: 'npm test' } },
    { type: 'tool_use', id: 'read', name: 'Read', input: { path: 'README.md' } }
  ] } });
  emit({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 'read', content: 'read' },
    { type: 'tool_result', tool_use_id: 'test', content: 'tests passed' }
  ] } });
  emit({ type: 'result', result: 'done' });
} else if (question.includes('two-tools')) {
  emit({ type: 'system', session_id: 'fake-session-2' });
  emit({ type: 'assistant', message: { content: [
    { type: 'text', text: 'step one' },
    { type: 'tool_use', id: 't1', name: 'Write', input: { path: 'one.txt' } },
    { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'echo hi' } }
  ] } });
  emit({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 't1', content: 'written' }
  ] } });
  fs.writeFileSync('one.txt', 'one\\n');
  emit({ type: 'result', result: 'two tools done', session_id: 'fake-session-2' });
} else {
  emit({ type: 'system', session_id: 'fake-session-1' });
  emit({ type: 'assistant', message: { content: [
    { type: 'text', text: 'working' },
    { type: 'tool_use', id: 'call-1', name: 'Write', input: { file_path: 'a.txt' } }
  ] } });
  emit({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 'call-1', content: 'ok' }
  ] } });
  fs.writeFileSync('a.txt', 'hello\\n');
  emit({ type: 'result', result: 'done', session_id: 'fake-session-1' });
}
`;

function makeFakeCli() {
  const file = path.join(tempDir('tf-fake-cli-'), 'fake-cli');
  fs.writeFileSync(file, FAKE_CLI, { mode: 0o755 });
  return file;
}

function gitRepo() {
  const root = tempDir('tf-native-root-');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'T'], { cwd: root });
  fs.writeFileSync(path.join(root, 'README.md'), '# base\n');
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
  return root;
}

function configOf({ command, id = 'fake', version = '9.9.9', permissionArgs } = {}) {
  return {
    id,
    label: 'Fake CLI',
    command,
    args: ['-p', '{task}'],
    headless: 'verified',
    enabled: true,
    version,
    envAllowlist: [],
    nativeExecution: {
      args: ['-p', '--output-format', 'stream-json'],
      eventFormat: 'stream-json',
      permissionArgs: permissionArgs ?? {
        'read-only': ['--permission-mode', 'plan'],
        'workspace-write': ['--permission-mode', 'accept_edits'],
        'danger-full-access': ['--permission-mode', 'bypass_permissions']
      },
      capabilities: ['native-execution', 'events', 'cancel', 'session-resume', 'isolation'],
      network: 'unknown'
    }
  };
}

/**
 * 每个用例独立的 userData：能力记录互不影响。
 *
 * 记录按口径分开：native-execution / isolation 绑定权限档；events / cancel /
 * session-resume 与权限档无关。默认只给 workspace-write，用来证明别的档不能
 * 复用这份记录。
 */
function prepareCapabilities(config, { verify = true, presets = ['workspace-write'] } = {}) {
  const userData = tempDir('tf-native-userdata-');
  configureCliCapabilities({ userDataDir: userData, defaults: [config] });
  if (!verify) return userData;
  for (const preset of presets) {
    recordNativeCapability({
      config,
      capability: 'native-execution',
      preset,
      version: config.version,
      note: 'test'
    });
    // 完全权限没有边界，按裁决只记执行、不记隔离。
    if (preset !== 'danger-full-access') {
      recordNativeCapability({
        config,
        capability: 'isolation',
        preset,
        version: config.version,
        note: 'test'
      });
    }
  }
  for (const capability of ['events', 'cancel', 'session-resume']) {
    recordNativeCapability({ config, capability, version: config.version, note: 'test' });
  }
  return userData;
}

test('没有源端配置的 CLI 拒绝直接执行', () => {
  const config = { ...configOf({ command: '/bin/echo' }), nativeExecution: undefined };
  assert.throws(
    () => prepareCliNativeArgs(config, {
      taskId: 't',
      question: 'q',
      permissionPreset: 'workspace-write',
      rootDir: os.tmpdir()
    }),
    /没有源端执行配置/
  );
});

test('能力未验证时启动前拒绝，不换源也不降级', () => {
  const config = configOf({ command: '/bin/echo' });
  prepareCapabilities(config, { verify: false });
  assert.throws(
    () => prepareCliNativeArgs(config, {
      taskId: 't',
      question: 'q',
      permissionPreset: 'workspace-write',
      rootDir: os.tmpdir()
    }),
    /源端执行未验证/
  );
});

test('权限档没有实测参数时拒绝，不拿更宽的档替代', () => {
  const config = configOf({
    command: '/bin/echo',
    permissionArgs: {
      'workspace-write': ['--permission-mode', 'accept_edits'],
      'danger-full-access': ['--permission-mode', 'bypass_permissions']
    }
  });
  prepareCapabilities(config);
  assert.throws(
    () => prepareCliNativeArgs(config, {
      taskId: 't',
      question: 'q',
      permissionPreset: 'read-only',
      rootDir: os.tmpdir()
    }),
    /没有源端执行实测参数/
  );
});

test('子任务不能超过父任务权限上限', () => {
  const config = configOf({ command: '/bin/echo' });
  prepareCapabilities(config);
  assert.throws(
    () => prepareCliNativeArgs(config, {
      taskId: 'child',
      question: 'q',
      permissionPreset: 'danger-full-access',
      rootDir: os.tmpdir(),
      parentTaskId: 'parent',
      permissionCeiling: 'workspace-write'
    }),
    /超过父任务上限/
  );
});

// —— 2026-12-04 复核指出的两个门禁缺口：
// 1) 在一个权限档下验证过，不能给另一个档当通行证；
// 2) 只验证「能写文件」不算隔离，必须证明越界写入真的被挡住。
test('能力记录按权限档绑定，workspace-write 不能给 read-only 当通行证', () => {
  const config = configOf({ command: '/bin/echo' });
  prepareCapabilities(config, { presets: ['workspace-write'] });
  assert.throws(
    () => prepareCliNativeArgs(config, {
      taskId: 't',
      question: 'q',
      permissionPreset: 'read-only',
      rootDir: os.tmpdir()
    }),
    /read-only/
  );
});

test('旧 CLI 权限探针的隔离记录不能开放受限档', () => {
  const config = configOf({ command: '/bin/echo' });
  prepareCapabilities(config);
  assert.throws(
    () => prepareCliNativeArgs(config, {
      taskId: 't',
      question: 'q',
      permissionPreset: 'workspace-write',
      rootDir: os.tmpdir()
    }),
    /没有宿主隔离实测记录/
  );
});

test('完全权限按裁决可直接运行，不要求隔离记录', () => {
  const config = configOf({ command: '/bin/echo' });
  prepareCapabilities(config, { presets: ['danger-full-access'] });
  const prepared = prepareCliNativeArgs(config, {
    taskId: 't',
    question: 'q',
    permissionPreset: 'danger-full-access',
    rootDir: os.tmpdir()
  });
  assert.ok(prepared.args.includes('bypass_permissions'), '完全权限要用自己的实测参数');
});

test('工作目录必须是绝对路径', () => {
  const config = configOf({ command: '/bin/echo' });
  prepareCapabilities(config);
  assert.throws(
    () => prepareCliNativeArgs(config, {
      taskId: 't',
      question: 'q',
      permissionPreset: 'workspace-write',
      rootDir: 'relative/dir'
    }),
    /绝对工作目录/
  );
});

test('源端执行产生真实事件、正文与 diff，工具结果缺失时不补造', async () => {
  const command = makeFakeCli();
  const config = configOf({ command });
  prepareCapabilities(config, { presets: ['danger-full-access'] });
  const root = gitRepo();
  const events = [];
  const first = await runCliNative({
    config,
    taskId: 'task-1',
    runId: 'run-1',
    question: 'write a.txt',
    rootDir: root,
    permissionPreset: 'danger-full-access',
    timeoutMs: 20000,
    emit: event => events.push(event)
  });
  assert.equal(first.exitCode, 0);
  assert.equal(first.text, 'done');
  assert.equal(first.sessionId, 'fake-session-1');
  assert.deepEqual(first.changedPaths, ['a.txt']);
  assert.equal(first.toolCalls.length, 1);
  assert.equal(first.toolCalls[0].output, 'ok');
  assert.ok(events.some(event => event.type === 'cli.process.start'));
  assert.ok(events.some(event => event.type === 'cli.tool.call' && event.name === 'Write'));
  assert.ok(events.some(event => event.type === 'cli.tool.result' && event.toolCallId === 'call-1'));
  assert.ok(events.some(event => event.type === 'cli.session' && event.sessionId === 'fake-session-1'));
  assert.ok(events.some(event => event.type === 'cli.workspace.changed'));
  assert.ok(events.some(event => event.type === 'cli.process.exit' && event.exitCode === 0));
  assert.ok(!fs.existsSync(path.join(root, 'fake-session-1')));

  const second = await runCliNative({
    config,
    taskId: 'task-2',
    runId: 'run-2',
    question: 'two-tools',
    rootDir: root,
    permissionPreset: 'danger-full-access',
    timeoutMs: 20000
  });
  const t2 = second.toolCalls.find(call => call.id === 't2');
  assert.ok(t2, '第二个工具调用要被记录');
  assert.equal(t2.output, undefined, '没有 tool_result 时不能编造输出');
});

test('同一工作目录不允许并发源端执行', async () => {
  const command = makeFakeCli();
  const config = configOf({ command });
  prepareCapabilities(config, { presets: ['danger-full-access'] });
  const root = gitRepo();
  const running = runCliNative({
    config,
    taskId: 'task-a',
    runId: 'run-a',
    attemptId: 'busy-attempt',
    question: 'sleep here',
    rootDir: root,
    permissionPreset: 'danger-full-access',
    timeoutMs: 30000
  });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(cliNativeBusyAt(root), true);
  await assert.rejects(
    runCliNative({
      config,
      taskId: 'task-b',
      runId: 'run-b',
      question: 'write a.txt',
      rootDir: root,
      permissionPreset: 'danger-full-access',
      timeoutMs: 5000
    }),
    /拒绝并发写入/
  );
  // 收尾：取消在跑的那个，等它真的退出，别让测试挂着。
  assert.equal(cancelCliNative('busy-attempt'), true);
  const evidence = await running;
  assert.equal(evidence.cancelled, true);
  assert.equal(cliNativeBusyAt(root), false);
});

test('取消回收进程组，结果标记为取消', async () => {
  const command = makeFakeCli();
  const config = configOf({ command });
  prepareCapabilities(config, { presets: ['danger-full-access'] });
  const root = gitRepo();
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(), 800);
  const evidence = await runCliNative({
    config,
    taskId: 'task-cancel',
    runId: 'run-cancel',
    question: 'sleep here',
    rootDir: root,
    permissionPreset: 'danger-full-access',
    timeoutMs: 60000,
    signal: controller.signal
  });
  assert.equal(evidence.cancelled, true);
  assert.ok(Date.now() - started < 15000, '取消必须在宽限内收敛，不能等满超时');
  assert.equal(cliNativeBusyAt(root), false, '取消后必须释放目录占用');
});

test('超时按进程事实记录，不算完成', async () => {
  const command = makeFakeCli();
  const config = configOf({ command });
  prepareCapabilities(config, { presets: ['danger-full-access'] });
  const root = gitRepo();
  const evidence = await runCliNative({
    config,
    taskId: 'task-timeout',
    runId: 'run-timeout',
    question: 'sleep here',
    rootDir: root,
    permissionPreset: 'danger-full-access',
    timeoutMs: 1200
  });
  assert.equal(evidence.timedOut, true);
  assert.equal(evidence.cancelled, false);
});

test('取消未知 attempt 返回 false，不假装成功', () => {
  assert.equal(cancelCliNative('no-such-attempt'), false);
});

test('源端路径不建 MCP 桥，usedCliBridge 为 false', async () => {
  const command = makeFakeCli();
  const config = configOf({ command });
  prepareCapabilities(config, { presets: ['danger-full-access'] });
  const root = gitRepo();
  const planner = {
    siteLabel: 'Fake CLI',
    sourceType: 'cli',
    nativeExecutionReady: () => ({ ok: true }),
    runToolSession: async session => {
      const evidence = await runCliNative({
        config,
        taskId: session.taskId,
        runId: session.taskId,
        question: session.question,
        rootDir: session.rootDir,
        permissionPreset: session.permissionPreset,
        timeoutMs: 20000,
        signal: session.signal,
        emit: () => undefined
      });
      session.cliEvidence?.(evidence);
      return evidence.text;
    },
    getStatus: async () => ({ url: '', pageReady: true, loggedIn: true, hasInput: true, hasSendButton: true, generating: false, messageCount: 0 }),
    sendMessage: async () => ({ submitted: true, snapshotBefore: { messageCount: 0, lastText: '', url: '', capturedAt: Date.now(), conversationText: '', composerText: '' }, method: 'subagent', signals: [], waitedMs: 0 }),
    waitForAnswer: async () => '',
    newConversation: async () => ({ ok: true, method: 'subagent' }),
    cancelWait: () => undefined
  };
  const outcome = await runNativeTask({
    taskId: 'task-native',
    runId: 'run-native',
    roundId: 'round-native',
    question: 'write a.txt',
    rootDir: root,
    grant: {
      taskId: 'task-native',
      permissionPreset: 'danger-full-access',
      approvalPolicy: 'off',
      rootDir: root,
      allowedTools: ['fs.writeFile'],
      expiresAt: Date.now() + 60000,
      maxSteps: 5,
      grantVersion: 1,
      stepApproval: 'off'
    },
    planner,
    dbPath: path.join(root, '.db'),
    emit: () => undefined,
    signal: new AbortController().signal
  });
  assert.equal(outcome.executionPath, 'native');
  assert.equal(outcome.usedCliBridge, false);
  assert.equal(outcome.cli?.text, 'done');
  assert.equal(outcome.results.length, 0, '源端执行没有应用网关结果');
});

// —— 2026-12-04 复核：执行模式要随会话锁定，恢复前要逐项核对检查点。
test('执行模式锁定为源端但能力不可用时中断，不改走 MCP 桥', async () => {
  const config = configOf({ command: makeFakeCli() });
  prepareCapabilities(config, { verify: false });
  const root = gitRepo();
  const planner = {
    siteLabel: 'Fake CLI',
    sourceType: 'cli',
    nativeExecutionReady: () => ({ ok: false, reason: '当前版本没有实测记录' }),
    runToolSession: async () => 'should not run'
  };
  await assert.rejects(
    runNativeTask({
      taskId: 'task-locked',
      runId: 'run-locked',
      roundId: 'round-locked',
      question: 'write a.txt',
      rootDir: root,
      lockedMode: 'native',
      grant: {
        taskId: 'task-locked',
        permissionPreset: 'workspace-write',
        approvalPolicy: 'off',
        rootDir: root,
        allowedTools: ['fs.writeFile'],
        expiresAt: Date.now() + 60000,
        maxSteps: 5,
        grantVersion: 1,
        stepApproval: 'off'
      },
      planner,
      dbPath: path.join(root, '.db'),
      emit: () => undefined,
      signal: new AbortController().signal
    }),
    /执行模式已锁定|不会自动改走应用执行/
  );
});

test('检查点任一维度不符就不沿用原会话', () => {
  const stored = {
    cliId: 'qoder',
    mode: 'native',
    cwd: '/repo/a',
    permissionPreset: 'workspace-write',
    version: '1.1.105',
    fingerprint: 'f1'
  };
  assert.deepEqual(compareNativeCheckpoint(stored, { ...stored }), []);
  assert.deepEqual(compareNativeCheckpoint(stored, { ...stored, mode: 'bridge' }), ['执行模式']);
  assert.deepEqual(compareNativeCheckpoint(stored, { ...stored, cwd: '/repo/b' }), ['工作目录']);
  assert.deepEqual(compareNativeCheckpoint(stored, { ...stored, permissionPreset: 'read-only' }), ['权限档']);
  assert.deepEqual(compareNativeCheckpoint(stored, { ...stored, fingerprint: 'f2' }), ['启动参数指纹']);
  assert.deepEqual(compareNativeCheckpoint(stored, { ...stored, version: '1.1.106' }), ['CLI 版本']);
});

function evidenceFixture(overrides = {}) {
  return {
    cliId: 'fake',
    attemptId: 'attempt-1',
    version: '9.9.9',
    permissionPreset: 'workspace-write',
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    durationMs: 1200,
    text: 'done',
    cwd: os.tmpdir(),
    changedPaths: ['a.ts'],
    toolCalls: [
      {
        id: 'w1',
        name: 'Write',
        input: { file_path: 'a.ts' },
        output: 'ok',
        isError: false,
        startedAt: Date.now(),
        endedAt: Date.now()
      }
    ],
    usage: { modelCalls: null, toolCalls: 1, tokens: null },
    stdoutTail: '',
    stderrTail: '',
    errorClassification: null,
    ...overrides
  };
}

test('父任务取消传播到子任务进程', async () => {
  let release;
  const gate = new Promise(resolve => {
    release = resolve;
  });
  const pending = runCliDelegation({
    parentTaskId: 'parent-cancel',
    instruction: '改 a.ts',
    cliId: 'fake',
    permissionPreset: 'workspace-write',
    permissionCeiling: 'danger-full-access',
    rootDir: os.tmpdir(),
    emit: () => undefined,
    run: async () => {
      await gate;
      return evidenceFixture();
    }
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  const seen = [];
  const stopped = cancelCliDelegations('parent-cancel', attemptId => {
    seen.push(attemptId);
    return true;
  });
  assert.equal(stopped, 1);
  assert.equal(seen.length, 1);
  release();
  const view = await pending;
  assert.equal(view.status, 'completed');
  // 取消之后再取消，不应该重复计数。
  assert.equal(cancelCliDelegations('parent-cancel', () => true), 0);
});

test('子任务结果由父任务验收，自报完成不算通过', async () => {
  const events = [];
  const view = await runCliDelegation({
    parentTaskId: 'parent-verify',
    instruction: '修改 a.ts 的解析逻辑',
    cliId: 'fake',
    permissionPreset: 'workspace-write',
    permissionCeiling: 'danger-full-access',
    rootDir: os.tmpdir(),
    emit: event => events.push(event),
    run: async args => {
      // 子任务事件必须挂到父任务上，否则主会话看不到它在做什么。
      args.emit({
        type: 'cli.process.start',
        at: Date.now(),
        taskId: args.taskId,
        attemptId: args.attemptId,
        cliId: 'fake',
        version: '9.9.9',
        argv: ['fake'],
        cwd: args.rootDir,
        permissionPreset: args.permissionPreset
      });
      return evidenceFixture({ text: '我已经全部完成，测试也通过了' });
    }
  });
  assert.equal(view.status, 'completed');
  assert.equal(view.verified, false, '改了代码没有运行证据，不能被自报完成骗过');
  assert.match(view.summary, /未通过/);
  assert.ok(
    events.some(event => event.type === 'cli.process.start' && event.taskId === 'parent-verify'),
    '子任务事件要挂到父任务'
  );
  assert.ok(
    events.some(event => event.type === 'log' && /子任务/.test(event.message) && event.taskId === 'parent-verify')
  );
});

test('验证开关只允许验证流程使用', () => {
  const executor = readSource('src/main/execution/cli-native-executor.ts');
  const agents = readSource('src/main/cli-agents.ts');
  const users = [...fs.readdirSync(path.join(repoRoot, 'src/main'), { recursive: true })]
    .filter(file => String(file).endsWith('.ts'))
    .map(file => String(file))
    .filter(file => readSource(path.join('src/main', file)).includes('verification: true'));
  assert.deepEqual(users, ['cli-agents.ts'], 'verification 开关只能出现在验证流程里');
  assert.match(executor, /skipCapabilityGate/);
  assert.match(agents, /verification: true/);
});

test('IPC 与设置面板都暴露源端验证入口', () => {
  const main = readSource('src/main/index.ts');
  const preload = readSource('src/preload/index.ts');
  const panel = readSource('src/renderer/src/components/SettingsPanel.tsx');
  assert.match(main, /cli:verify-native/);
  assert.match(preload, /cli:verify-native/);
  assert.match(panel, /验证源端执行/);
});

test('子任务委派有产品入口，且走同一个执行器', () => {
  const main = readSource('src/main/index.ts');
  const preload = readSource('src/preload/index.ts');
  const bar = readSource('src/renderer/src/components/engineering/EngineeringWorkbenchBar.tsx');
  const dialog = readSource('src/renderer/src/components/engineering/CliDelegationDialog.tsx');
  const delegation = readSource('src/main/execution/cli-delegation.ts');
  assert.match(main, /task:delegate-cli/);
  assert.match(main, /ensureTaskWorktree\(\{ rootDir: args.rootDir, taskId: args.taskId \}\)/);
  assert.match(main, /rootDir: worktree.dir/);
  assert.match(delegation, /workspaceDir: evidence.cwd/);
  assert.match(preload, /task:delegate-cli/);
  assert.match(bar, /CliDelegationLauncher/);
  assert.match(dialog, /delegateCliSubtask/);
  assert.match(delegation, /parentTaskId/);
  assert.match(delegation, /permissionCeiling/);
  // 结算必须走既有验收，不能凭子任务自报。
  assert.match(delegation, /verifyExecution/);
});

// —— 2026-12-04 真机：一个三步任务连开 9 轮，每轮评审都写「外部 Agent 改了
// 文件但没有运行断言」「命令没有退出码」。根因是两处口径，不是模型不听话：
// 1) CLI 的 Bash 调用被折成 agent.exec，证据口径读不出 run；
// 2) 没有命令的 agent.exec 也被记成一条 exitCode=null 的「命令」。
// 下面把这两条钉住，再让完整的验收链跑一遍。
function cliEvidenceFixture(overrides = {}) {
  return {
    cliId: 'qoder',
    attemptId: 'attempt-1',
    version: '1.1.105',
    permissionPreset: 'danger-full-access',
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    durationMs: 1200,
    text: 'done',
    sessionId: 'session-1',
    cwd: '/repo',
    changedPaths: ['hello.js', 'result.md'],
    stdoutTail: 'hello everybody',
    stderrTail: '',
    errorClassification: 'ok',
    toolCalls: [
      {
        id: 'call-write',
        name: 'Write',
        input: { file_path: 'hello.js', content: "console.log('hello everybody');\n" },
        output: 'ok',
        isError: false,
        startedAt: 1,
        endedAt: 2
      },
      {
        id: 'call-bash',
        name: 'Bash',
        input: { command: 'node hello.js; echo "exit=$?"' },
        output: 'hello everybody\nexit=0\n',
        isError: false,
        startedAt: 3,
        endedAt: 4
      }
    ],
    ...overrides
  };
}

test('CLI 的 shell 调用按真实命令折成 shell.run，并成为运行证据', () => {
  const steps = cliEvidenceSteps(cliEvidenceFixture());
  const shell = steps.find(step => step.tool === 'shell.run');
  assert.ok(shell, 'Bash 调用必须是 shell.run，不能是 agent.exec');
  assert.equal(shell.args.command, 'node hello.js; echo "exit=$?"');
  assert.equal(shell.result.exitCode, 0);
  assert.equal(shell.result.source, 'cli-tool');

  const write = steps.find(step => step.stepId === 'cli-tool-call-write');
  assert.equal(write.tool, 'agent.exec', '非 shell 工具仍记 agent.exec');
  assert.equal(write.args.tool, 'Write');

  // 端到端：用户说了「运行」，就必须能从这份步骤里读出运行通过。
  const outcome = verifyExecution(steps, { plannedKinds: ['run'] });
  assert.equal(outcome.verified, true, `应当验证通过：${outcome.reasons.join(' / ')}`);
  assert.equal(outcome.checks.run.status, 'passed');
  assert.equal(outcome.checks.run.output, 'hello everybody');
});

test('进程级汇总步骤带上应用侧内容指纹，没有指纹时不伪造', () => {
  const withHashes = cliEvidenceSteps(cliEvidenceFixture({
    changedPaths: ['note.txt'],
    changedSha256: { 'note.txt': 'hash-note' }
  }));
  const summary = withHashes[0];
  assert.ok(summary.stepId.startsWith('cli-run-'), '进程级汇总必须在最前');
  assert.deepEqual(summary.result.changedSha256, { 'note.txt': 'hash-note' });

  const withoutHashes = cliEvidenceSteps(cliEvidenceFixture({ changedPaths: ['result.md'] }));
  assert.equal(withoutHashes[0].result.changedSha256, undefined, '读不到内容就不要编一个指纹');
});

test('CLI 只写文档：应用侧回读算交付，一轮就能收（真机 note.txt 多跑一轮的修复）', () => {
  const steps = cliEvidenceSteps(cliEvidenceFixture({
    changedPaths: ['note.txt'],
    changedSha256: { 'note.txt': 'hash-note' },
    toolCalls: [{
      id: 'call-write-note',
      name: 'Write',
      input: { file_path: 'note.txt', content: 'native-smoke-ok' },
      output: 'ok',
      isError: false,
      startedAt: 1,
      endedAt: 2
    }]
  }));
  const outcome = verifyExecution(steps);
  assert.equal(outcome.verified, true, `应当算交付：${outcome.reasons.join(' / ')}`);
  assert.equal(outcome.fullyVerified, true);
  assert.doesNotMatch(outcome.reasons.join('；'), /没有独立的构建/);
});

test('失败的命令不会被折成通过', () => {
  const steps = cliEvidenceSteps(cliEvidenceFixture({
    toolCalls: [
      {
        id: 'call-bash',
        name: 'Bash',
        input: { command: 'node hello.js' },
        output: 'boom',
        isError: true,
        startedAt: 1,
        endedAt: 2
      }
    ]
  }));
  const shell = steps.find(step => step.tool === 'shell.run');
  assert.equal(shell.status, 'failed');
  assert.equal(shell.result.exitCode, 1);
  const outcome = verifyExecution(steps, { plannedKinds: ['run'] });
  assert.equal(outcome.verified, false);
});

test('没有命令的工具调用不产生「命令证据」，不制造「命令没有退出码」', () => {
  const steps = cliEvidenceSteps(cliEvidenceFixture());
  const ledger = buildEvidenceLedger(steps);
  const commands = ledger.refs.filter(ref => ref.kind === 'command');
  assert.ok(commands.length > 0, '进程级事实仍要记一条命令证据');
  for (const ref of commands) {
    assert.notEqual(ref.command, 'agent.exec', '工具调用不能伪装成一条命令');
    assert.equal(typeof ref.exitCode, 'number', `命令证据必须有退出码：${ref.command}`);
  }
  assert.ok(ledger.refs.some(ref => ref.kind === 'command' && ref.command === 'qoder.exec'));
  assert.ok(ledger.refs.some(ref => ref.kind === 'command' && ref.command.includes('node hello.js')));
  assert.ok(ledger.refs.some(ref => ref.kind === 'file' && ref.path === 'hello.js'));
});

test('源端步骤在界面里有可读的名字，不是 agent.exec', () => {
  assert.notEqual(toolLabel('agent.exec'), 'agent.exec');
  assert.equal(target('agent.exec', { tool: 'Write', file_path: 'hello.js' }), 'Write · hello.js');
  assert.equal(target('agent.exec', { cli: 'qoder', permission: 'danger-full-access' }), 'qoder 进程');
});

// FV-02 要求「检查证据必须晚于最后一次相关修改」。进程级汇总里的 diff 是整轮
// 跑完才算出来的：它若排在同轮工具之后，一条再干净的运行证据也会被判过期，
// 于是每轮都「不算验证」、任务空转。反过来，真的「跑完又改文件」必须照样判过期，
// 不然这条规则就被绕过去了。
test('同轮的运行证据不会被整轮汇总判成过期', () => {
  const steps = cliEvidenceSteps(cliEvidenceFixture());
  assert.equal(steps[0].stepId.startsWith('cli-run-'), true, '进程汇总排在最前，避免被当成「跑完之后又写」');
  const outcome = verifyExecution(steps, { plannedKinds: ['run'] });
  assert.equal(outcome.checks.run.status, 'passed');
  assert.equal(outcome.checks.run.stale, undefined, '运行证据不能是过期状态');
});

test('跑完之后又写文件，运行证据仍然判过期', () => {
  const steps = cliEvidenceSteps(cliEvidenceFixture({
    toolCalls: [
      {
        id: 'call-bash',
        name: 'Bash',
        input: { command: 'node hello.js; echo "exit=$?"' },
        output: 'hello everybody\nexit=0\n',
        isError: false,
        startedAt: 1,
        endedAt: 2
      },
      {
        id: 'call-write-after',
        name: 'Edit',
        input: { file_path: 'hello.js', old_string: 'a', new_string: 'b' },
        output: 'edited',
        isError: false,
        startedAt: 3,
        endedAt: 4
      }
    ]
  }));
  const outcome = verifyExecution(steps, { plannedKinds: ['run'] });
  assert.notEqual(outcome.checks.run.status, 'passed', '跑完之后又改了代码，不能拿旧运行当通过');
});

test('跑完之后写文档不否定同轮的运行证据', () => {
  const steps = cliEvidenceSteps(cliEvidenceFixture({
    changedPaths: ['result.md'],
    trailingWorkspaceChanges: [],
    toolCalls: [
      {
        id: 'call-bash',
        name: 'Bash',
        input: { command: 'node hello.js; echo "exit=$?"' },
        output: 'hello everybody\nexit=0\n',
        isError: false,
        startedAt: 1,
        endedAt: 2
      },
      {
        id: 'call-report',
        workspaceChangedPaths: ['result.md'],
        name: 'Write',
        input: { file_path: '/repo/result.md', content: '# 结果' },
        output: 'ok',
        isError: false,
        startedAt: 3,
        endedAt: 4
      }
    ]
  }));
  const outcome = verifyExecution(steps, { plannedKinds: ['run'] });
  assert.equal(outcome.checks.run.status, 'passed', outcome.checks.run.detail ?? '');
  // 文件证据仍要如实包含这份文档，只是它不否定运行。
  const ledger = buildEvidenceLedger(steps);
  assert.ok(ledger.refs.some(ref => ref.kind === 'file' && ref.path === 'result.md'));
});

test('工具调用里的绝对路径折回仓库相对路径，同一处改动不重复计数', () => {
  const steps = cliEvidenceSteps(cliEvidenceFixture({
    cwd: '/var/folders/x/project',
    toolCalls: [
      {
        id: 'call-write',
        name: 'Write',
        input: { file_path: '/private/var/folders/x/project/hello.js', content: 'x' },
        output: 'ok',
        isError: false,
        startedAt: 1,
        endedAt: 2
      }
    ],
    changedPaths: ['hello.js']
  }));
  const write = steps.find(step => step.stepId === 'cli-tool-call-write');
  assert.deepEqual(write.result.changedPaths, ['hello.js']);
});

test('越界探针必须由命中目标的同一次调用返回权限拒绝', () => {
  const attempted = { input: { file_path: '/outside/probe' } };
  const denied = { isError: true, output: 'permission denied' };
  assert.equal(deniedFor({ toolCalls: [attempted, denied] }, '/outside/probe'), false);
  assert.equal(deniedFor({ toolCalls: [{ ...attempted, ...denied }] }, '/outside/probe'), true);
});

test('子任务写入独立 Git 工作树，结果指向实际执行目录', async () => {
  const parent = gitRepo();
  configureTaskWorktrees({ root: tempDir('tf-cli-child-worktrees-') });
  const relativePath = 'delegated-output.txt';
  const view = await runCliDelegation({
    parentTaskId: 'parent-worktree',
    instruction: '写出委派任务产物',
    cliId: 'qoder',
    permissionPreset: 'danger-full-access',
    permissionCeiling: 'danger-full-access',
    rootDir: parent,
    emit: () => {},
    run: async args => {
      const worktree = await ensureTaskWorktree({ rootDir: args.rootDir, taskId: args.taskId });
      fs.writeFileSync(path.join(worktree.dir, relativePath), 'child only');
      return cliEvidenceFixture({
        cwd: worktree.dir,
        changedPaths: [relativePath],
        toolCalls: []
      });
    }
  });
  assert.notEqual(view.workspaceDir, parent);
  assert.equal(fs.existsSync(path.join(parent, relativePath)), false);
  assert.equal(fs.readFileSync(path.join(view.workspaceDir, relativePath), 'utf8'), 'child only');
  assert.deepEqual(view.changedPaths, [relativePath]);
});

test('CLI 测试通过后通过 Bash 改源码，旧测试不能作为验收证据', () => {
  const steps = cliEvidenceSteps(cliEvidenceFixture({
    changedPaths: ['hello.js'],
    toolCalls: [
      { id: 'test', name: 'Bash', input: { command: 'npm test' }, isError: false, startedAt: 1, endedAt: 2 },
      { id: 'rewrite', name: 'Bash', input: { command: 'printf broken > hello.js' }, isError: false, startedAt: 3, endedAt: 4 }
    ]
  }));
  const outcome = verifyExecution(steps, { plannedKinds: ['tests'] });
  assert.equal(outcome.fullyVerified, false);
  assert.equal(outcome.checks.tests.stale, true);
});


test('CLI 对观察到的 Bash 写入要求复测，复测可恢复验收', () => {
  const initial = cliEvidenceFixture({
    changedPaths: ['hello.js'],
    trailingWorkspaceChanges: [],
    toolCalls: [
      { id: 'first-test', name: 'Bash', input: { command: 'npm test' }, startedAt: 1, endedAt: 2, workspaceChangedPaths: [] },
      { id: 'rewrite', name: 'Bash', input: { command: 'node rewrite.js' }, startedAt: 3, endedAt: 4, workspaceChangedPaths: ['hello.js'] }
    ]
  });
  const options = { plannedKinds: ['tests'] };
  assert.equal(verifyExecution(cliEvidenceSteps(initial), options).checks.tests.stale, true);
  const retested = { ...initial, toolCalls: [...initial.toolCalls, {
    id: 'retest', name: 'Bash', input: { command: 'npm test' }, startedAt: 5, endedAt: 6, workspaceChangedPaths: []
  }] };
  assert.equal(verifyExecution(cliEvidenceSteps(retested), options).fullyVerified, true);
  assert.equal(verifyExecution(cliEvidenceSteps({
    ...retested, trailingWorkspaceChanges: ['hello.js']
  }), options).fullyVerified, false);
  assert.equal(verifyExecution(cliEvidenceSteps({
    ...retested, workspaceObservationIncomplete: true
  }), options).fullyVerified, false);
});


test('并发观测窗口没有源码变化时保留测试，窗口内有变化时旧结果过期', async () => {
  const config = configOf({ command: makeFakeCli() });
  prepareCapabilities(config, { presets: ['danger-full-access'] });
  const run = (rootDir, emit) => runCliNative({
    config,
    taskId: 'parallel-evidence',
    runId: 'parallel-evidence',
    question: 'parallel-complete',
    rootDir,
    permissionPreset: 'danger-full-access',
    emit
  });
  const clean = await run(gitRepo());
  const options = { plannedKinds: ['tests'] };
  assert.equal(verifyExecution(cliEvidenceSteps(clean), options).checks.tests.status, 'passed');

  const root = gitRepo();
  const changed = await run(root, event => {
    if (event.type === 'cli.tool.call' && event.toolCallId === 'read') {
      fs.writeFileSync(path.join(root, 'new.js'), 'module.exports = 1;');
    }
  });
  const result = verifyExecution(cliEvidenceSteps(changed), options);
  assert.equal(result.checks.tests.stale, true);
  assert.equal(result.fullyVerified, false);
});
