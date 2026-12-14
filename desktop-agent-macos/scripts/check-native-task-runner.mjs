import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pruneNativeHistoryForSend, runNativeTask } from '../out-test/main/execution/native-task-runner.js';
import { cliBridgeTools } from '../out-test/main/execution/cli-tool-bridge.js';
import { DefaultContextManager } from '../out-test/main/context/manager.js';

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

function contextSummary() {
  return {
    goal: '完成长任务',
    constraints: ['保持同一来源'],
    assumptions: [],
    completed: [],
    decisions: [],
    evidence: [],
    openIssues: [],
    currentStep: null,
    nextActions: ['继续'],
    risks: [],
    stopConditions: []
  };
}

function compactingManager(events) {
  const commits = [];
  const manager = new DefaultContextManager({
    onEvent: input => events.push({
      type: 'context.event',
      at: Date.now(),
      event: input.type,
      taskId: input.owner.taskId,
      context: input.payload
    }),
    compaction: {
      triggerAfter: 20,
      retainRecent: 8,
      summarize: async () => ({
        summary: contextSummary(),
        summaryHash: 'sha256:test-summary',
        sourceEventIds: [],
        modelId: 'fake-1'
      }),
      commit: async input => {
        commits.push(input);
        return {
          checkpointId: `cp-${String(commits.length)}`,
          retainedEventIds: input.retainedEventIds,
          eventPersisted: false
        };
      }
    }
  });
  return { manager, commits };
}

function pairedHistory(rounds, prefix = 'h') {
  const history = [{ role: 'user', content: '开始长任务' }];
  for (let index = 0; index < rounds; index += 1) {
    const callId = `${prefix}-${String(index)}`;
    history.push({
      role: 'assistant',
      content: `第 ${String(index)} 回合`,
      tool_calls: [{
        id: callId,
        type: 'function',
        function: { name: 'fs_readFile', arguments: JSON.stringify({ path: `f${String(index)}.txt` }) }
      }]
    });
    history.push({
      role: 'tool',
      tool_call_id: callId,
      name: 'fs_readFile',
      content: JSON.stringify({ content: `结果 ${String(index)}`, sha256: 'x' })
    });
  }
  return history;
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
    goalVersion: 7,
    question: '把 a.txt 改成 after',
    rootDir: root,
    grant,
    planner: planner(async session => {
      session.modelStarted('m1', 'fake-1');
      assert.deepEqual(session.tools.map(tool => tool.name), ['fs_readFile', 'fs_writeFile', 'stage_propose']);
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
  assert.ok(events.some(event =>
    event.type === 'round.answer'
    && event.text === '已改为 after'
    && event.goalVersion === 7
  ));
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


test('阶段切换能力写进事件：Provider 可同轮；CLI 源端只在轮次边界', async () => {
  const { root, grant, runTool } = await fixture();
  const providerEvents = [];
  await runNativeTask({
    taskId: 'cap-provider',
    runId: 'run-cap-provider',
    roundId: 'round-1',
    question: '只回答',
    rootDir: root,
    grant,
    planner: planner(async session => {
      session.saveHistory([
        { role: 'user', content: session.question },
        { role: 'assistant', content: '完成' }
      ]);
      return '完成';
    }),
    dbPath: path.join(root, 'journal.json'),
    emit: event => providerEvents.push(event),
    signal: new AbortController().signal,
    runTool
  });
  const providerCapability = providerEvents.find(event => event.type === 'stage.switch.capability');
  assert.equal(providerCapability?.sameRound, true);
  assert.equal(providerCapability?.executionPath, 'provider');

  const cliEvents = [];
  await runNativeTask({
    taskId: 'cap-cli',
    runId: 'run-cap-cli',
    roundId: 'round-1',
    question: '只回答',
    rootDir: root,
    grant,
    planner: {
      siteLabel: 'fake-cli',
      concurrent: true,
      sourceType: 'cli',
      nativeExecutionReady: () => ({ ok: true, reason: '' }),
      runToolSession: async session => {
        session.saveHistory([
          { role: 'user', content: session.question },
          { role: 'assistant', content: '完成' }
        ]);
        return '完成';
      },
      cancelWait() {}
    },
    dbPath: path.join(root, 'journal.json'),
    emit: event => cliEvents.push(event),
    signal: new AbortController().signal,
    runTool
  });
  const cliCapability = cliEvents.find(event => event.type === 'stage.switch.capability');
  assert.equal(cliCapability?.sameRound, false);
  assert.equal(cliCapability?.executionPath, 'native');
  assert.match(cliCapability?.reason ?? '', /轮次边界/);
});

test('CLI 应用桥接的工具清单：只有有协调器时才暴露阶段建议', () => {
  const allowed = ['fs.readFile', 'fs.writeFile'];
  assert.ok(!cliBridgeTools(allowed, false).some(tool => tool.name === 'stage_propose'));
  assert.ok(cliBridgeTools(allowed, true).some(tool => tool.name === 'stage_propose'));
});

test('目标证据已满足：后续分析工具不再执行，模型收到明确收尾提示', async () => {
  const { root, grant, calls, runTool } = await fixture();
  await fs.writeFile(path.join(root, 'a.txt'), 'before');
  let progressCalls = 0;
  let secondResult = null;
  await runNativeTask({
    taskId: 'goal-done',
    runId: 'run-goal-done',
    roundId: 'round-1',
    question: '写 a.txt 并回读',
    rootDir: root,
    grant,
    planner: planner(async session => {
      session.modelStarted('m1', 'fake-1');
      await session.execute('fs_writeFile', { path: 'c.txt', content: 'after' }, 'w1');
      await session.execute('fs_readFile', { path: 'c.txt' }, 'r1');
      secondResult = await session.execute('fs_writeFile', { path: 'b.txt', content: 'again' }, 'w2');
      session.modelFinished('m1', null);
      return '完成';
    }),
    dbPath: path.join(root, 'journal.json'),
    emit: () => {},
    signal: new AbortController().signal,
    runTool,
    onProgress: () => {
      progressCalls += 1;
      return progressCalls >= 2 ? { satisfied: true, reason: 'c.txt 已写入并回读一致' } : null;
    }
  });
  assert.equal(secondResult?.errorCode, 'GOAL_EVIDENCE_SATISFIED', JSON.stringify(secondResult));
  assert.match(secondResult?.error ?? '', /目标证据已满足/);
  assert.ok(!calls.some(call => call.args?.path === 'b.txt'), '满足目标后不能再执行写文件');
});

test('原生循环轮边界压缩：摘要注入、工具调用成对、检查点先落盘', async () => {
  const { root, grant, runTool } = await fixture();
  const events = [];
  const { manager, commits } = compactingManager(events);
  const checkpoints = [];
  let seenHistory = null;
  let seenSystem = null;
  await runNativeTask({
    taskId: 'ctx-native',
    runId: 'run-ctx-native',
    roundId: 'round-1',
    question: '继续长任务',
    system: ['系统规则'],
    rootDir: root,
    grant,
    contextManager: manager,
    planner: planner(async session => {
      seenHistory = structuredClone(session.history);
      seenSystem = [...(session.system ?? [])];
      return '已继续';
    }),
    history: pairedHistory(26),
    dbPath: path.join(root, 'journal.json'),
    emit: event => events.push(event),
    signal: new AbortController().signal,
    runTool,
    onCheckpoint: checkpoint => checkpoints.push(checkpoint)
  });

  assert.equal(commits.length, 1);
  assert.ok(checkpoints.length >= 1, '压缩后的历史必须先落任务检查点');
  assert.ok(checkpoints[0].history.length < 54, JSON.stringify(checkpoints[0].history.length));
  assert.ok(seenHistory.length < 54, `模型仍收到完整历史：${String(seenHistory.length)}`);
  assert.match(seenSystem.join('\n'), /上下文压缩摘要/);
  assert.match(seenSystem.join('\n'), /完成长任务/);
  for (let index = 0; index < seenHistory.length; index += 1) {
    const message = seenHistory[index];
    if (message.role === 'tool') {
      assert.equal(seenHistory[index - 1]?.role, 'assistant', `工具结果前缺少调用：${String(index)}`);
      assert.ok(
        seenHistory[index - 1].tool_calls?.some(call => call.id === message.tool_call_id),
        `工具结果与调用 id 不成对：${String(index)}`
      );
    }
  }
  assert.ok(events.some(event =>
    event.type === 'context.event' && event.event === 'context.compaction.committed'
  ));
});

test('原生循环连续压缩：第二轮增长后还能再次提交，摘要持续保留', async () => {
  const { root, grant, runTool } = await fixture();
  const events = [];
  const { manager, commits } = compactingManager(events);
  const systems = [];
  const histories = [];
  const run = async history => {
    await runNativeTask({
      taskId: 'ctx-native-repeat',
      runId: 'run-ctx-native-repeat',
      roundId: `round-${String(commits.length + 1)}`,
      question: '继续',
      system: ['系统规则'],
      rootDir: root,
      grant,
      contextManager: manager,
      planner: planner(async session => {
        systems.push([...(session.system ?? [])]);
        histories.push(structuredClone(session.history));
        return '已继续';
      }),
      history,
      dbPath: path.join(root, 'journal.json'),
      emit: event => events.push(event),
      signal: new AbortController().signal,
      runTool
    });
  };
  await run(pairedHistory(26, 'first'));
  const firstCompacted = histories[0];
  const secondInput = [
    // 第二轮必须比第一次压缩时的输入更长，才代表“增长后再次压缩”。
    // 12 对调用折成组后仍低于 triggerAfter，会让用例验证不到生产分支。
    ...pairedHistory(30, 'second'),
    ...firstCompacted.filter(message => message.role !== 'user')
  ];
  await run(secondInput);
  assert.equal(commits.length, 2, '第二轮历史增长后必须再次压缩');
  assert.match(systems[1].join('\n'), /上下文压缩摘要/);
});

test('原生循环历史未成对：拒绝压缩并保留原历史，不发送残缺工具调用', async () => {
  const { root, grant, runTool } = await fixture();
  const events = [];
  const { manager, commits } = compactingManager(events);
  let seenHistory = null;
  const malformed = pairedHistory(26, 'bad');
  malformed.splice(1, 1);
  await runNativeTask({
    taskId: 'ctx-native-bad',
    runId: 'run-ctx-native-bad',
    roundId: 'round-1',
    question: '继续',
    rootDir: root,
    grant,
    contextManager: manager,
    planner: planner(async session => {
      seenHistory = structuredClone(session.history);
      return '保留原历史';
    }),
    history: malformed,
    dbPath: path.join(root, 'journal.json'),
    emit: event => events.push(event),
    signal: new AbortController().signal,
    runTool
  });
  assert.equal(commits.length, 0);
  assert.equal(seenHistory.length, malformed.length);
  assert.ok(events.some(event =>
    event.type === 'log' && /不压缩/.test(event.message ?? '')
  ));
});


test('发送前裁剪：只压文本不删消息，调用/结果仍成对，最近的工具结果保留更多', () => {
  const history = [
    { role: 'user', content: '开始' },
    { role: 'assistant', content: '调用写文件', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'fs_writeFile', arguments: JSON.stringify({ path: 'a.txt', content: 'x'.repeat(500) }) } }] },
    { role: 'tool', tool_call_id: 'c1', name: 'fs_writeFile', content: 'first-result-' + 'a'.repeat(20_000) },
    { role: 'assistant', content: '调用读文件', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'fs_readImage', arguments: '{"path":"shot.png"}' } }] },
    { role: 'tool', tool_call_id: 'c2', name: 'fs_readImage', content: 'data:image/png;base64,' + 'B'.repeat(50_000) },
    { role: 'assistant', content: 'x'.repeat(20_000) },
    { role: 'user', content: '继续' }
  ];
  const pruned = pruneNativeHistoryForSend(history, { maxToolChars: 4_000, maxAssistantChars: 4_000, maxTotalChars: 12_000 });
  assert.equal(pruned.history.length, history.length, '消息数不能变，调用/结果仍成对');
  assert.deepEqual(pruned.history.map(m => m.role), history.map(m => m.role));
  assert.ok(pruned.afterChars < pruned.beforeChars);
  const first = pruned.history[2].content;
  const last = pruned.history[4].content;
  assert.ok(first.length < 20_000, '较早的工具结果被压缩');
  assert.match(first, /完整内容在任务调用记录里/);
  assert.match(last, /图片\/二进制工具结果已省略/, '图片类结果换成说明');
  assert.equal(pruned.history[0].content, '开始', '用户消息原样保留');
  assert.equal(pruned.history[6].content, '继续');
  assert.equal(pruned.history[1].tool_calls[0].id, 'c1', '调用 id 不丢');
});

test('发送前裁剪：总量上限从最早的工具体继续压，但仍保留每一条', () => {
  const tools = Array.from({ length: 6 }, (_, index) => ({
    role: 'tool', tool_call_id: `c${String(index)}`, name: 'shell_run', content: 'r'.repeat(10_000) + String(index)
  }));
  const history = [{ role: 'user', content: '开始' }, ...tools, { role: 'user', content: '结束' }];
  const pruned = pruneNativeHistoryForSend(history, { maxToolChars: 6_000, maxTotalChars: 8_000 });
  assert.equal(pruned.history.length, history.length);
  assert.ok(pruned.afterChars <= 8_000 + 1, `实际 ${String(pruned.afterChars)}`);
  assert.ok(pruned.history.slice(1, -1).every(message => message.content.length > 0));
});
