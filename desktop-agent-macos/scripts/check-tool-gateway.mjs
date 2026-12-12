import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ToolGateway } from '../out-test/main/execution/tool-gateway.js';

const hash = value => createHash('sha256').update(value).digest('hex');

async function fixture(options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tf-tool-gateway-'));
  const { allowedTools, permissionPreset = 'workspace-write', ...gatewayOptions } = options;
  const grant = {
    taskId: 't1',
    permissionPreset,
    approvalPolicy: 'ask',
    rootDir: root,
    allowedTools: allowedTools ?? ['fs.readFile', 'fs.writeFile', 'fs.edit', 'fs.list'],
    expiresAt: Date.now() + 60_000,
    maxSteps: 30,
    grantVersion: 1,
    stepApproval: 'off'
  };
  const calls = [];
  const gateway = new ToolGateway(
    grant,
    { taskId: 't1', runId: 'r1', roundId: 'round1', sourceType: 'cloud', sourceId: 'p1' },
    async input => {
      calls.push(input);
      const file = path.join(root, String(input.args.path ?? ''));
      if (input.tool === 'fs.readFile') {
        const content = await fs.readFile(file, 'utf8');
        return { ok: true, status: 'completed', result: { path: input.args.path, content, sha256: hash(content) }, verified: true };
      }
      if (input.tool === 'fs.writeFile') {
        const expected = input.args.expectedHash;
        if (expected !== undefined) {
          const current = hash(await fs.readFile(file, 'utf8'));
          if (current !== expected) throw new Error('版本冲突');
        }
        const content = String(input.args.content ?? '');
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, content);
        return { ok: true, status: 'completed', result: { path: input.args.path, sha256: hash(content) }, verified: true };
      }
      if (input.tool === 'fs.edit') {
        const before = await fs.readFile(file, 'utf8');
        if (input.args.expectedHash !== hash(before)) throw new Error('版本冲突');
        const after = before.replace(String(input.args.oldString), String(input.args.newString));
        await fs.writeFile(file, after);
        return { ok: true, status: 'completed', result: { path: input.args.path, sha256: hash(after) }, verified: true };
      }
      return { ok: true, status: 'completed', result: {}, verified: true };
    },
    gatewayOptions
  );
  return { root, gateway, calls };
}

test('新文件写入不要求模型猜 hash，也不接受模型提供的控制字段', async () => {
  const { gateway, calls } = await fixture();
  const ok = await gateway.call({ nativeName: 'fs_writeFile', args: { path: 'a.txt', content: 'hello' } });
  assert.equal(ok.status, 'completed');
  assert.deepEqual(calls[0].args, { path: 'a.txt', content: 'hello' });

  const bad = await gateway.call({
    nativeName: 'fs_writeFile',
    args: { path: 'b.txt', content: 'x', taskId: 'forged', verified: true }
  });
  assert.equal(bad.status, 'rejected');
  assert.equal(bad.errorCode, 'TOOL_ARGS_INVALID');
  assert.equal(calls.length, 1);
  assert.deepEqual(gateway.getResults().map(item => item.status), ['completed', 'rejected']);
});

test('覆盖已有文件必须先读，expectedHash 由应用绑定', async () => {
  const { root, gateway, calls } = await fixture();
  await fs.writeFile(path.join(root, 'a.txt'), 'before');

  const beforeRead = await gateway.call({
    nativeName: 'fs_writeFile',
    args: { path: 'a.txt', content: 'after', overwrite: true }
  });
  assert.equal(beforeRead.status, 'rejected');
  assert.equal(beforeRead.errorCode, 'OBSERVATION_REQUIRED');
  assert.equal(calls.length, 0);

  const read = await gateway.call({ nativeName: 'fs_readFile', args: { path: 'a.txt' } });
  assert.equal(read.status, 'completed');
  assert.equal(calls.at(-1).tool, 'fs.readFile');

  const edited = await gateway.call({
    nativeName: 'fs_edit',
    args: { path: 'a.txt', oldString: 'before', newString: 'after' }
  });
  assert.equal(edited.status, 'completed');
  assert.equal(calls.at(-1).args.expectedHash, hash('before'));

  assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), 'after');
});

test('读取后文件再变化，旧版本不能继续覆盖', async () => {
  const { root, gateway, calls } = await fixture();
  await fs.writeFile(path.join(root, 'a.txt'), 'before');
  await gateway.call({ nativeName: 'fs_readFile', args: { path: 'a.txt' } });
  await fs.writeFile(path.join(root, 'a.txt'), 'changed-by-user');
  const before = calls.length;
  const write = await gateway.call({
    nativeName: 'fs_writeFile',
    args: { path: 'a.txt', content: 'after', overwrite: true }
  });
  assert.equal(write.status, 'rejected');
  assert.equal(write.errorCode, 'OBSERVATION_REQUIRED');
  assert.equal(calls.length, before);
});

test('重发同一份内容不需要先读：幂等写不制造假失败', async () => {
  const { root, gateway, calls } = await fixture();
  await fs.writeFile(path.join(root, 'hello.html'), '<h1>hello</h1>');
  const again = await gateway.call({
    nativeName: 'fs_writeFile',
    args: { path: 'hello.html', content: '<h1>hello</h1>' }
  });
  assert.equal(again.status, 'completed');
  assert.equal(calls.length, 1, '内容相同应直接放行给文件系统做幂等处理');
  assert.equal(await fs.readFile(path.join(root, 'hello.html'), 'utf8'), '<h1>hello</h1>');
});

test('完全权限档覆盖已有文件不要求先读，expectedHash 由应用绑定', async () => {
  const { root, gateway, calls } = await fixture({ permissionPreset: 'danger-full-access' });
  await fs.writeFile(path.join(root, 'hello.html'), 'before');
  const written = await gateway.call({
    nativeName: 'fs_writeFile',
    args: { path: 'hello.html', content: 'after' }
  });
  assert.equal(written.status, 'completed');
  assert.equal(calls.at(-1).args.expectedHash, hash('before'));
  assert.equal(await fs.readFile(path.join(root, 'hello.html'), 'utf8'), 'after');
});

test('未知工具和非法参数明确拒绝，不派发执行', async () => {
  const { gateway, calls } = await fixture();
  const unknown = await gateway.call({ nativeName: 'bogus_tool', args: { command: 'echo hi' } });
  assert.equal(unknown.status, 'rejected');
  assert.equal(unknown.errorCode, 'TOOL_NOT_REGISTERED');
  const denied = await gateway.call({ nativeName: 'shell_run', args: { command: 'echo hi' } });
  assert.equal(denied.status, 'rejected');
  assert.equal(denied.errorCode, 'TOOL_NOT_ALLOWED');
  const bad = await gateway.call({ nativeName: 'fs_writeFile', args: { path: 'a.txt' } });
  assert.equal(bad.status, 'rejected');
  assert.equal(bad.errorCode, 'TOOL_ARGS_INVALID');
  assert.equal(calls.length, 0);
});

test('旧授权记录的 maxSteps 不限制连续原生调用，暂停仍拒绝派发并记录事件', async () => {
  const events = [];
  let stopped = false;
  const { gateway, calls } = await fixture({
    isStopped: () => stopped,
    emit: event => events.push(event)
  });
  for (let index = 0; index < 31; index++) {
    const result = await gateway.call({ nativeName: 'fs_list', args: { path: '.' } });
    assert.equal(result.status, 'completed', `工具调用 ${index + 1}`);
  }
  assert.equal(calls.length, 31);
  stopped = true;
  const afterStop = await gateway.call({ nativeName: 'fs_list', args: { path: '.' } });
  assert.equal(afterStop.status, 'rejected');
  assert.equal(afterStop.errorCode, 'TASK_STOPPED');
  assert.equal(calls.length, 31);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'step.failed');
  assert.equal(events[0].callId, afterStop.call.callId);
  assert.equal(gateway.getResults().at(-1).status, 'rejected');
});

test('路径越界和非法 JSON 参数在网关就被拒绝', async () => {
  const events = [];
  const { gateway, calls } = await fixture({ emit: event => events.push(event) });
  const escaped = await gateway.call({ nativeName: 'fs_readFile', args: { path: '../outside.txt' } });
  assert.equal(escaped.status, 'rejected');
  assert.equal(escaped.errorCode, 'PATH_DENIED');
  const malformed = await gateway.call({
    nativeName: 'fs_writeFile',
    args: {},
    argumentError: 'Unexpected token'
  });
  assert.equal(malformed.status, 'rejected');
  assert.equal(malformed.errorCode, 'TOOL_ARGS_INVALID');
  assert.match(malformed.error, /不是合法 JSON/);
  assert.equal(calls.length, 0);
  assert.deepEqual(events.map(event => event.callId), [escaped.call.callId, malformed.call.callId]);
  assert.deepEqual(gateway.getResults().map(item => item.status), ['rejected', 'rejected']);
});

test('工作区内的绝对路径归一化成相对路径后执行', async () => {
  const { root, gateway, calls } = await fixture();
  const absolute = path.join(root, 'nested', 'a.txt');
  const written = await gateway.call({ nativeName: 'fs_writeFile', args: { path: absolute, content: 'hello' } });
  assert.equal(written.status, 'completed');
  assert.equal(calls.at(-1).args.path, 'nested/a.txt');

  const read = await gateway.call({ nativeName: 'fs_readFile', args: { path: absolute } });
  assert.equal(read.status, 'completed');
  assert.equal(calls.at(-1).args.path, 'nested/a.txt');
});

test('工作区外的绝对路径仍然拒绝', async () => {
  const { gateway, calls } = await fixture();
  const outside = await gateway.call({
    nativeName: 'fs_readFile',
    args: { path: path.join(os.tmpdir(), 'tf-tool-gateway-outside', 'a.txt') }
  });
  assert.equal(outside.status, 'rejected');
  assert.equal(outside.errorCode, 'PATH_DENIED');
  assert.match(outside.error, /越过授权根目录/);
  assert.equal(calls.length, 0);
});

test('根目录是 /var、模型给 /private/var 真实路径时也能归一化', async () => {
  const { root, gateway, calls } = await fixture();
  await gateway.call({ nativeName: 'fs_writeFile', args: { path: 'a.txt', content: 'hello' } });
  const realRoot = await fs.realpath(root);
  const read = await gateway.call({ nativeName: 'fs_readFile', args: { path: path.join(realRoot, 'a.txt') } });
  assert.equal(read.status, 'completed');
  assert.equal(calls.at(-1).args.path, 'a.txt');
});

test('shell.run 的工作区内绝对 cwd 归一化，根目录外拒绝', async () => {
  const { root, gateway, calls } = await fixture({ allowedTools: ['shell.run'] });
  const inside = await gateway.call({
    nativeName: 'shell_run',
    args: { command: 'pwd', cwd: path.join(root, 'sub') }
  });
  assert.equal(inside.status, 'completed');
  assert.equal(calls.at(-1).args.cwd, 'sub');

  const outside = await gateway.call({
    nativeName: 'shell_run',
    args: { command: 'pwd', cwd: path.join(os.tmpdir(), 'tf-tool-gateway-other') }
  });
  assert.equal(outside.status, 'rejected');
  assert.equal(outside.errorCode, 'PATH_DENIED');
  assert.equal(calls.length, 1);
});

// FV-05：暂停/取消后迟到的工具调用不能执行。
test('任务已暂停或取消：迟到工具调用只登记拒绝，执行器不被调用，也不落盘', async () => {
  const events = [];
  const { root, gateway, calls } = await fixture({
    isStopped: () => true,
    emit: event => events.push(event)
  });
  const result = await gateway.call({
    nativeName: 'fs.writeFile',
    args: { path: 'late.txt', content: '不该写进去' }
  });
  assert.equal(result.status, 'rejected');
  assert.equal(result.errorCode, 'TASK_STOPPED');
  assert.equal(calls.length, 0, '被叫停后不得再派发真实工具');
  await assert.rejects(() => fs.readFile(path.join(root, 'late.txt'), 'utf8'));
  assert.ok(events.some(event => event.type === 'step.failed' && /暂停或取消/.test(event.error)));
});

test('没有暂停/取消时同一个网关照常执行', async () => {
  const { gateway, calls } = await fixture({ isStopped: () => false });
  const result = await gateway.call({
    nativeName: 'fs.writeFile',
    args: { path: 'ok.txt', content: 'ok' }
  });
  assert.equal(result.status, 'completed');
  assert.equal(calls.length, 1);
});

test('钩子：拒绝时工具不执行；命令改写后仍走同一授权', async () => {
  const seen = [];
  const { gateway, calls } = await fixture({
    allowedTools: ['shell.run'],
    runHook: async input => {
      seen.push(input);
      if (input.event === 'PostToolUse') return { permission: null };
      if (input.args.command === 'blocked') return { permission: 'deny', reason: '钩子不允许' };
      return { permission: null, updatedCommand: 'echo rewritten' };
    }
  });
  const denied = await gateway.call({ nativeName: 'shell_run', args: { command: 'blocked' } });
  assert.equal(denied.status, 'rejected');
  assert.equal(denied.errorCode, 'HOOK_DENIED');
  assert.match(denied.error, /钩子不允许/);
  assert.equal(calls.length, 0, '被钩子拒绝的调用不能执行');

  const allowed = await gateway.call({ nativeName: 'shell_run', args: { command: 'ls' } });
  assert.equal(allowed.status, 'completed');
  assert.equal(calls.at(-1).args.command, 'echo rewritten', '改写只改命令文本');
  assert.ok(seen.some(item => item.event === 'PreToolUse' && item.tool === 'shell.run'));
});
