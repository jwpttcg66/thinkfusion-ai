import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runNativeTask } from '../out-test/main/execution/native-task-runner.js';

const hash = value => createHash('sha256').update(value).digest('hex');

function planner(run) {
  return {
    siteLabel: 'fake-cloud',
    concurrent: true,
    sourceType: 'cloud',
    contextMeta: { providerId: 'fake', modelId: 'fake-1' },
    runToolSession: run
  };
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tf-native-runner-'));
  const grant = {
    taskId: 't1',
    permissionPreset: 'workspace-write',
    approvalPolicy: 'ask',
    rootDir: root,
    allowedTools: ['fs.readFile', 'fs.writeFile'],
    expiresAt: Date.now() + 60_000,
    maxSteps: 30,
    grantVersion: 1,
    stepApproval: 'off'
  };
  const calls = [];
  const runTool = async input => {
    calls.push(input);
    const file = path.join(root, String(input.args.path ?? ''));
    if (input.tool === 'fs.readFile') {
      const content = await fs.readFile(file, 'utf8');
      return { ok: true, status: 'completed', result: { path: input.args.path, content, sha256: hash(content) }, verified: true, durationMs: 1 };
    }
    if (input.tool === 'fs.writeFile') {
      if (input.args.expectedHash !== undefined) {
        const current = hash(await fs.readFile(file, 'utf8'));
        if (current !== input.args.expectedHash) throw new Error('版本冲突');
      }
      const content = String(input.args.content ?? '');
      await fs.writeFile(file, content);
      return { ok: true, status: 'completed', result: { path: input.args.path, sha256: hash(content) }, verified: true, durationMs: 1 };
    }
    return { ok: false, status: 'failed', error: 'unsupported', errorCode: 'TOOL_ERROR', verified: false, durationMs: 1 };
  };
  return { root, grant, calls, runTool };
}

test('原生循环：读→写→结果回模型，事件与真实结果分开', async () => {
  const { root, grant, calls, runTool } = await fixture();
  await fs.writeFile(path.join(root, 'a.txt'), 'before');
  const events = [];
  const result = await runNativeTask({
    taskId: 't1',
    runId: 'run1',
    roundId: 'round1',
    question: '把 a.txt 改成 after',
    rootDir: root,
    grant,
    planner: planner(async session => {
      session.modelStarted('m1', 'fake-1');
      assert.deepEqual(session.tools.map(tool => tool.name), ['fs_readFile', 'fs_writeFile']);
      const read = await session.execute('fs_readFile', { path: 'a.txt' }, 'src-1');
      assert.equal(read.content, 'before');
      const wrote = await session.execute('fs_writeFile', { path: 'a.txt', content: 'after', overwrite: true }, 'src-2');
      assert.equal(wrote.sha256, hash('after'));
      session.modelFinished('m1', null);
      return '已改为 after';
    }),
    dbPath: path.join(root, 'journal.json'),
    emit: event => events.push(event),
    signal: new AbortController().signal,
    runTool
  });
  assert.equal(result.text, '已改为 after');
  assert.equal(result.results.length, 2);
  assert.equal(result.usedCliBridge, false);
  assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), 'after');
  assert.equal(calls[1].args.expectedHash, hash('before'));
  assert.ok(events.some(event => event.type === 'task.model.call.started' && event.purpose === 'tool_loop'));
  assert.ok(events.some(event => event.type === 'task.model.call.finished' && event.status === 'completed'));
  assert.ok(events.some(event => event.type === 'round.answer' && event.text === '已改为 after'));
});

test('网关拒绝后模型收到真实错误，工具没有执行', async () => {
  const { root, grant, calls, runTool } = await fixture();
  await fs.writeFile(path.join(root, 'a.txt'), 'before');
  let observed;
  const result = await runNativeTask({
    taskId: 't1',
    runId: 'run1',
    roundId: 'round1',
    question: '覆盖 a.txt',
    rootDir: root,
    grant,
    planner: planner(async session => {
      observed = await session.execute('fs_writeFile', { path: 'a.txt', content: 'after', overwrite: true }, 'src-1');
      return '没有写入';
    }),
    dbPath: path.join(root, 'journal.json'),
    emit: () => {},
    signal: new AbortController().signal,
    runTool
  });
  assert.equal(result.text, '没有写入');
  assert.equal(result.results[0].status, 'rejected');
  assert.equal(observed.errorCode, 'OBSERVATION_REQUIRED');
  assert.equal(calls.length, 0);
  assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), 'before');
});

test('没有原生工具接口的源明确失败，不解析正文协议', async () => {
  const { root, grant, runTool } = await fixture();
  await assert.rejects(
    runNativeTask({
      taskId: 't1',
      runId: 'run1',
      roundId: 'round1',
      question: '写文件',
      rootDir: root,
      grant,
      planner: { siteLabel: 'web', concurrent: false, sourceType: 'web', runToolSession: undefined },
      dbPath: path.join(root, 'journal.json'),
      emit: () => {},
      signal: new AbortController().signal,
      runTool
    }),
    /不支持原生工具调用/
  );
});
