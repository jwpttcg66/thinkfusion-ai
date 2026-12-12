/**
 * 原生工具循环的逐模型调用记忆证据。
 *
 * 守门点：
 * - 同轮两个模型回合各写一条 usage，不能互相覆盖；
 * - callId/roundId/taskId 来自真实回合，不使用随机轮级序号替代；
 * - Provider 回执哈希才能判 provider-confirmed；
 * - 失败在模型调用层收口，不冒充已注入；
 * - attach 后的记录改写不改变旧请求快照。
 *
 * Run with: npm run test:memory-native
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runNativeTask } from '../out-test/main/execution/native-task-runner.js';
import { MemoryService } from '../out-test/main/memory/service.js';
import {
  finalizeNativeMemoryCall,
  finalizeNativeMemoryFallback
} from '../out-test/main/memory/native-evidence.js';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-native-memory-'));
  const service = new MemoryService({ file: path.join(root, 'memory.sqlite') });
  const record = service.remember({
    kind: 'constraint',
    scope: 'PROJECT',
    scopeId: 'p-native',
    title: '原生记忆证据验证',
    content: '原生记忆证据验证必须逐模型调用记录',
    status: 'active'
  });
  assert.ok(record);
  const attached = service.attach({
    question: '原生记忆证据验证需要怎么记录',
    stage: 'initial',
    memory: {
      conversationId: 'c-native',
      projectId: 'p-native',
      taskId: 'task-native',
      roundId: 'round-native',
      turn: 1,
      sourceType: 'cloud',
      injectionPoint: 'native-tool-loop'
    }
  }, {
    sourceType: 'cloud',
    agentId: 'fake-cloud'
  });
  assert.equal(attached.pending.status, 'injected');
  return { root, service, record, attached };
}

function grant(root) {
  return {
    taskId: 'task-native',
    permissionPreset: 'workspace-write',
    approvalPolicy: 'ask',
    rootDir: root,
    allowedTools: [],
    expiresAt: Date.now() + 60_000,
    maxSteps: 10,
    grantVersion: 1,
    stepApproval: 'off'
  };
}

test('两个原生模型回合各写一条 usage，身份与 Provider 确认可核对', async () => {
  const { root, service, attached } = fixture();
  try {
    const seen = [];
    await runNativeTask({
      taskId: 'task-native',
      runId: 'run-native',
      roundId: 'round-native',
      question: attached.task.question,
      system: attached.task.system,
      rootDir: root,
      grant: grant(root),
      planner: {
        siteLabel: 'fake-cloud',
        concurrent: true,
        sourceType: 'cloud',
        contextMeta: { providerId: 'fake', modelId: 'fake-1' },
        async runToolSession(session) {
          for (const callId of ['call-a', 'call-b']) {
            session.modelStarted(callId, 'fake-1');
            session.modelFinished(callId, { inputTokens: 2, outputTokens: 1 }, undefined, {
              providerId: 'fake',
              modelId: 'fake-1',
              systemHash: attached.pending.contextHash,
              supportsSystemHash: true
            });
          }
          return '完成';
        }
      },
      dbPath: path.join(root, 'journal.json'),
      emit: () => {},
      signal: new AbortController().signal,
      onModelCallFinished: call => {
        seen.push(call);
        finalizeNativeMemoryCall(service, attached.pending, call);
      }
    });

    assert.deepEqual(seen.map(call => call.callId), ['call-a', 'call-b']);
    const rows = service.rawStore().listUsage({ taskId: 'task-native' });
    assert.equal(rows.length, 2, '同一轮的两个模型调用不能覆盖成一条');
    assert.deepEqual(rows.map(row => row.requestId).sort(), ['call-a', 'call-b']);
    for (const callId of ['call-a', 'call-b']) {
      const event = service.getUsage(callId);
      assert.equal(event.requestId, callId);
      assert.equal(event.callId, callId);
      assert.equal(event.roundId, 'round-native');
      assert.equal(event.taskId, 'task-native');
      assert.equal(event.status, 'provider-confirmed');
      assert.equal(event.providerConfirmed, true);
      assert.equal(event.providerId, 'fake');
      assert.equal(event.modelId, 'fake-1');
      assert.ok(event.memoryIds.includes(attached.pending.memoryIds[0]));
      assert.equal(event.memorySnapshot[0].title, '原生记忆证据验证');
    }
  } finally {
    service.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('请求快照不随记录后续修订变化', () => {
  const { root, service, record, attached } = fixture();
  try {
    service.patchRecord(record.memoryId, {
      title: '修订后的标题',
      content: '修订后的正文'
    });
    const event = finalizeNativeMemoryCall(service, attached.pending, {
      roundId: 'round-native',
      callId: 'call-snapshot',
      systemHash: attached.pending.contextHash,
      supportsSystemHash: true
    });
    assert.equal(event.memorySnapshot[0].title, '原生记忆证据验证');
    assert.equal(service.getRecord(record.memoryId).title, '修订后的标题');
  } finally {
    service.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Provider 失败与调用前失败分开记录，不冒充已注入', () => {
  const { root, service, attached } = fixture();
  try {
    const failed = finalizeNativeMemoryCall(service, attached.pending, {
      roundId: 'round-native',
      callId: 'call-failed',
      error: 'provider offline'
    });
    assert.equal(failed.status, 'failed/provider-error');
    assert.equal(failed.providerConfirmed, false);
    assert.equal(service.getUsage('call-failed').status, 'failed/provider-error');

    const fallback = finalizeNativeMemoryFallback(
      service,
      attached.pending,
      'tool session unavailable before model call'
    );
    assert.equal(fallback.status, 'failed/provider-error');
    assert.equal(fallback.requestId, attached.pending.requestId);
    assert.equal(service.getUsage(attached.pending.requestId).status, 'failed/provider-error');
  } finally {
    service.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
