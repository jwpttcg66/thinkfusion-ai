/**
 * Phase G：多轮辩论。
 *
 * 最该钉住的三件事：问题文本永远是原话（指令只走 system）、少数派不被吞、
 * 中止后能从盘上恢复且不重跑已完成轮次。
 *
 * Run with: npm run test:debate
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DebateStore } from '../out-test/main/debate/store.js';
import { DebateOrchestrator, seedContextText } from '../out-test/main/debate/orchestrator.js';
import { normalizeDebateConfig, DEFAULT_ROUNDS } from '../out-test/main/debate/types.js';

const QUESTION = '17 乘 3 应该等于 51 吗？';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function harness(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-debate-'));
  const store = new DebateStore(dir);
  const seen = [];
  const responder = options.responder ?? ((agentId, task, call) => `${agentId} 第 ${call} 次的观点：因为条件不同，结论也不同。`);
  const ask = async (agentId, task) => {
    seen.push({ agentId, question: task.question, context: task.context ?? [], system: task.system ?? [], stage: task.stage });
    if (options.delayMs) await sleep(options.delayMs);
    if (options.failAgent === agentId) throw new Error('这个模型挂了');
    const text = responder(agentId, task, seen.length);
    return { agentId, text, receivedAt: Date.now(), attribution: { requestId: 'r', note: 'test' }, stage: task.stage };
  };
  const orchestrator = new DebateOrchestrator(store, {
    ask,
    eligible: options.eligible
  });
  return {
    dir, store, seen, orchestrator,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

const config = (overrides = {}) => ({
  strategy: 'standard',
  participants: ['a', 'b'],
  ...overrides
});

function modelCallHarness(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-debate-accounting-'));
  const store = new DebateStore(dir);
  const modelCalls = [];
  const tasks = [];
  const ask = async (agentId, task) => {
    tasks.push(task);
    if (options.ask) return options.ask(agentId, task);
    return {
      agentId,
      text: `${agentId} 的观点`,
      requestId: task.requestId,
      receivedAt: Date.now(),
      attribution: { requestId: task.requestId ?? 'r', note: 'test' },
      stage: task.stage
    };
  };
  const orchestrator = new DebateOrchestrator(store, {
    ask,
    ...(options.now ? { now: options.now } : {}),
    ...(options.askStream ? { askStream: options.askStream } : {}),
    ...(options.canStream ? { canStream: options.canStream } : {}),
    ...(options.onStream ? { onStream: options.onStream } : {}),
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    onModelCallStarted: call => {
      modelCalls.push({ type: 'started', ...call });
      options.onModelCallStarted?.(call);
    },
    onModelCallFinished: call => {
      modelCalls.push({ type: 'finished', ...call });
      options.onModelCallFinished?.(call);
    }
  });
  return {
    dir, store, tasks, modelCalls, orchestrator,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

// ---------------------------------------------------------------------------

test('配置收敛：非法策略/轮数退回默认，参与成员过滤非字符串', () => {
  assert.deepEqual(normalizeDebateConfig({}), {
    strategy: 'truth', maxRounds: DEFAULT_ROUNDS.truth, participants: [], convergenceStop: true,
    leadMode: 'hybrid', leadAgentId: undefined
  });
  assert.equal(normalizeDebateConfig({ strategy: 'nope' }).strategy, 'truth');
  assert.equal(normalizeDebateConfig({ strategy: 'deep', maxRounds: 99 }).maxRounds, 99, '轮数不设固定上限');
  assert.deepEqual(normalizeDebateConfig({ participants: ['a', 3, null, 'b'] }).participants, ['a', 'b']);
});

test('预算覆盖能一路传进来并落盘：非法值丢掉，不传就没有这个字段', () => {
  const withBudget = normalizeDebateConfig({
    budget: { stageTimeoutMs: 12_345, totalMs: 90_000, maxConcurrency: 2 }
  });
  assert.deepEqual(withBudget.budget, {
    stageTimeoutMs: 12_345, totalMs: 90_000, maxConcurrency: 2
  });
  // 契约里是可选字段；默认值在 budgetOf 兜，不写进配置对象里冒充「用户设过」。
  assert.equal(normalizeDebateConfig({}).budget, undefined);
  assert.deepEqual(
    normalizeDebateConfig({ budget: { stageTimeoutMs: -1, totalMs: 0, maxConcurrency: 0 } }).budget,
    undefined,
    '全是非法的预算值不该留下一个空对象'
  );
  assert.deepEqual(
    normalizeDebateConfig({ budget: { maxConcurrency: 2.7 } }).budget,
    { maxConcurrency: 2 }
  );

  const h = harness();
  try {
    const started = h.orchestrator.start(QUESTION, config({
      maxRounds: 1, convergenceStop: false,
      budget: { stageTimeoutMs: 12_345, maxConcurrency: 2 }
    }));
    assert.deepEqual(started.config.budget, { stageTimeoutMs: 12_345, maxConcurrency: 2 });
    assert.deepEqual(h.store.get(started.debateId).config.budget, started.config.budget);
  } finally {
    h.cleanup();
  }
});

test('归属规则：只有一个成员也照常开（自辩），一个都没有才拒绝', async () => {
  const h = harness();
  try {
    const started = h.orchestrator.start(QUESTION, config({
      participants: ['a'], maxRounds: 2, convergenceStop: false
    }));
    assert.deepEqual(started.plan.participants, ['a']);
    assert.deepEqual(started.plan.debaters, ['a'], '后续轮次仍是同一成员自辩');
    assert.ok(started.plan.warnings.some(line => /只有一个可用成员/.test(line)));
    const done = await h.orchestrator.waitFor(started.debateId, 8000);
    assert.equal(done.status, 'completed');
    assert.equal(done.rounds.length, 2);
    assert.throws(
      () => h.orchestrator.start(QUESTION, config({ participants: [] })),
      /需要至少一个可用/
    );
  } finally {
    h.cleanup();
  }
});

test('eligible 过滤后只剩一个成员，按归属规则照常自辩', async () => {
  const h = harness({ eligible: ids => ids.filter(id => id !== 'web') });
  try {
    const started = h.orchestrator.start(QUESTION, config({
      participants: ['web', 'a'], maxRounds: 2, convergenceStop: false
    }));
    assert.deepEqual(started.plan.participants, ['a']);
    const done = await h.orchestrator.waitFor(started.debateId, 8000);
    assert.equal(done.status, 'completed');
    assert.equal(done.rounds.length, 2);
  } finally {
    h.cleanup();
  }
});

test('standard/deep/adversarial 的轮数，第一轮独立、后续轮带前序发言', async () => {
  for (const [strategy, rounds] of [['standard', 2], ['deep', 3], ['adversarial', 3]]) {
    const h = harness({ responder: (id, _task, call) => `${id} 在第 ${call} 次提出了一个与其他人不同的看法。` });
    const started = h.orchestrator.start(QUESTION, config({ strategy, convergenceStop: false }));
    const state = await h.orchestrator.waitFor(started.debateId);
    assert.equal(state.status, 'completed', strategy);
    assert.equal(state.rounds.length, rounds, strategy);
    assert.match(state.stopReason, /轮上限/);

    const first = h.seen.filter(item => item.stage === 'initial');
    assert.equal(first.length, 2);
    assert.ok(first.every(item => item.context.length === 0), '第一轮必须独立');
    const later = h.seen.filter(item => item.stage === 'followup');
    assert.ok(later.length > 0);
    assert.ok(later.every(item => item.context.length === 2), '后续轮要看到上一轮两个人的发言');
    h.cleanup();
  }
});

test('问题文本永远原样；不发送任何任务提示词', async () => {
  const h = harness();
  const started = h.orchestrator.start(QUESTION, config({ convergenceStop: false }));
  await h.orchestrator.waitFor(started.debateId);
  assert.ok(h.seen.length > 0);
  for (const item of h.seen) {
    assert.equal(item.question, QUESTION);
    assert.equal(item.system.length, 0, '不再发送任务提示词');
    assert.ok(!item.question.includes('质疑'), '问题里不能出现挑战话术');
  }
  h.cleanup();
});

test('adversarial 给 proposer / critic 不同职责', async () => {
  const h = harness({ convergenceStop: false });
  const started = h.orchestrator.start(QUESTION, config({ strategy: 'adversarial', convergenceStop: false }));
  const state = await h.orchestrator.waitFor(started.debateId);
  assert.deepEqual(state.rounds[0].messages.map(m => m.role), ['proposer', 'critic']);
  h.cleanup();
});

test('观点不再变化时提前停止，理由写清是收敛不是打满轮数', async () => {
  const h = harness({ responder: () => '结论不变：51。' });
  const started = h.orchestrator.start(QUESTION, config({ strategy: 'deep' }));
  const state = await h.orchestrator.waitFor(started.debateId);
  assert.equal(state.status, 'completed');
  assert.equal(state.rounds.length, 2, '第二轮发现收敛就停');
  assert.match(state.stopReason, /收敛/);
  h.cleanup();
});

test('少数派观点完整保留，不因为与其他人不同就被合并掉', async () => {
  const h = harness({
    responder: (id) => id === 'a'
      ? '甲方案依赖持久连接，必须保留长链接和心跳机制。'
      : '乙方案采用无状态短连接，通过重试保证可靠性。'
  });
  const started = h.orchestrator.start(QUESTION, config({ convergenceStop: false }));
  const state = await h.orchestrator.waitFor(started.debateId);
  assert.ok(state.minorities.length > 0, '两种立场差别很大，至少要留下少数派');
  assert.ok(state.minorities.every(m => typeof m.text === 'string' && m.text.length > 0));
  h.cleanup();
});

test('一个成员挂了不拖垮整轮，失败原因单独记下', async () => {
  const h = harness({ failAgent: 'b' });
  const started = h.orchestrator.start(QUESTION, config({ convergenceStop: false }));
  const state = await h.orchestrator.waitFor(started.debateId);
  assert.equal(state.status, 'completed');
  assert.ok(state.rounds.every(round => round.messages.length === 1));
  assert.equal(state.rounds[0].failures.length, 1, '第一轮记录失败');
  assert.ok(state.rounds.slice(1).every(round => round.failures.length === 0), '失败成员后续不再被重复呼叫');
  assert.match(state.rounds[0].failures[0].detail, /挂了/);
  assert.ok(state.degradation, '失败后应记录 degradation');
  assert.deepEqual(state.degradation.failedAgents, ['b']);
  assert.deepEqual(state.degradation.actualParticipants, ['a']);
  h.cleanup();
});

test('用户中止保留已完成轮次，恢复后不重跑', async () => {
  const h = harness({ delayMs: 30 });
  const started = h.orchestrator.start(QUESTION, config({ strategy: 'deep', convergenceStop: false }));
  await sleep(90);
  const stopped = h.orchestrator.stop(started.debateId);
  assert.equal(stopped.status, 'stopped');
  const roundsAtStop = stopped.rounds.length;
  const idsAtStop = stopped.rounds.flatMap(r => r.messages.map(m => m.messageId));
  assert.ok(roundsAtStop >= 1, '至少完成了一轮');

  const resumed = h.orchestrator.resume(started.debateId);
  assert.equal(resumed.status, 'running');
  assert.equal(resumed.rounds.length, roundsAtStop, '恢复不重跑已完成的轮次');
  const final = await h.orchestrator.waitFor(started.debateId, 5000);
  assert.equal(final.status, 'completed');
  const idsAfter = final.rounds.flatMap(r => r.messages.map(m => m.messageId));
  assert.deepEqual(idsAfter.slice(0, idsAtStop.length), idsAtStop, '原始发言一条没变');
  h.cleanup();
});

test('每场辩论独立文件，重新打开存储能读到完整历史', async () => {
  const h = harness({ convergenceStop: false });
  const started = h.orchestrator.start(QUESTION, config());
  await h.orchestrator.waitFor(started.debateId);
  const files = fs.readdirSync(h.dir).filter(name => name.endsWith('.json'));
  assert.equal(files.length, 1);
  assert.equal(files[0], `${started.debateId}.json`);

  const reopened = new DebateStore(h.dir);
  const state = reopened.get(started.debateId);
  assert.equal(state.rounds.length, 2);
  assert.equal(state.question, QUESTION);
  assert.equal(reopened.list().length, 1);
  reopened.remove(started.debateId);
  assert.equal(reopened.get(started.debateId), null);
  h.cleanup();
});

test('修正另存一条、带 targetMessageId，原发言不被覆盖', async () => {
  const h = harness({ strategy: 'deep', convergenceStop: false });
  const started = h.orchestrator.start(QUESTION, config({ strategy: 'deep', convergenceStop: false }));
  const state = await h.orchestrator.waitFor(started.debateId);
  assert.equal(state.rounds.length, 3);
  assert.equal(state.rounds[0].messages[0].kind, 'position');
  assert.equal(state.rounds[2].messages[0].kind, 'revision');
  assert.ok(state.rounds[2].messages[0].targetMessageId, '修正要指向被质疑的那条');
  assert.equal(state.rounds[0].messages[0].text.length > 0, true);
  assert.ok(
    state.rounds[0].messages[0].startedAt <= state.rounds[0].messages[0].endedAt,
    '逐条发言要有起止时间，轨迹才能显示谁在哪一轮慢'
  );
  h.cleanup();
});

test('辩论记录不进主 journal 目录', async () => {
  const h = harness({ convergenceStop: false });
  const started = h.orchestrator.start(QUESTION, config());
  await h.orchestrator.waitFor(started.debateId);
  const content = fs.readFileSync(path.join(h.dir, `${started.debateId}.json`), 'utf8');
  assert.ok(content.includes('minorities'));
  assert.ok(content.includes(QUESTION));
  h.cleanup();
});

test('会话内辩论：第一轮读到网页回答与主导人指定的辩题', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-debate-'));
  const firstTask = [];
  const orchestrator = new DebateOrchestrator(new DebateStore(dir), {
    ask: async (agentId, task) => {
      if (task.stage === 'initial' && firstTask.length < 2) firstTask.push({ agentId, task });
      return { agentId, text: `${agentId} 的观点`, receivedAt: 1, attribution: { requestId: 'r', note: 'n' }, stage: task.stage };
    }
  });
  const started = orchestrator.start(
    '价格会涨还是会跌',
    {
      strategy: 'standard',
      maxRounds: 1,
      participants: ['a', 'b'],
      convergenceStop: false,
      seed: {
        positions: ['【ChatGPT】\n会涨', '【Kimi】\n会跌'],
        topics: ['哪一方的证据更硬？']
      }
    }
  );
  await orchestrator.waitFor(started.debateId);
  assert.equal(firstTask.length, 2, '两位辩手都跑第一轮');
  for (const { task } of firstTask) {
    const context = (task.context ?? []).join('\n');
    assert.match(context, /会涨/, '第一轮读到网页已经给出的回答');
    assert.match(context, /哪一方的证据更硬/, '第一轮读到主导人指定的辩题');
    assert.equal((task.system ?? []).length, 0, '不发送任务提示词');
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('流式输出持续时按「无输出」计时，不被总时长截断', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-debate-idle-'));
  const store = new DebateStore(dir);
  const orchestrator = new DebateOrchestrator(store, {
    ask: async () => {
      throw new Error('这条用例必须走流式通道');
    },
    askStream: async (agentId, task, onDelta) => {
      // 总 200ms，每 25ms 一块；单次静默阈值 60ms。旧实现会在 60ms
      // 整段超时，新实现只要还在输出就继续等。
      for (let index = 0; index < 8; index += 1) {
        onDelta({ reasoning: `推理 ${String(index)}` });
        await sleep(25);
      }
      return {
        agentId,
        text: `${agentId} 的最终观点`,
        receivedAt: Date.now(),
        attribution: { requestId: 'r', note: 'test' },
        stage: task.stage
      };
    },
    onStream: () => {}
  });
  try {
    const started = orchestrator.start(QUESTION, config({
      maxRounds: 1,
      convergenceStop: false,
      budget: { stageTimeoutMs: 60, maxConcurrency: 2 }
    }));
    const done = await orchestrator.waitFor(started.debateId, 4000);
    assert.equal(done.status, 'completed');
    assert.equal(done.rounds[0].failures.length, 0);
    assert.equal(done.rounds[0].messages.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('声明非流式的成员走固定时限，不套用流式静默看门狗', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-debate-nonstream-'));
  const store = new DebateStore(dir);
  let streamCalls = 0;
  const orchestrator = new DebateOrchestrator(store, {
    ask: async (agentId, task) => {
      await sleep(100);
      return {
        agentId, text: `${agentId} 的非流式观点`, receivedAt: Date.now(),
        attribution: { requestId: 'r', note: 'test' }, stage: task.stage
      };
    },
    askStream: async () => {
      streamCalls += 1;
      throw new Error('非流式成员不该走 askStream');
    },
    canStream: () => false,
    onStream: () => {}
  });
  try {
    const started = orchestrator.start(QUESTION, config({
      maxRounds: 1,
      convergenceStop: false,
      budget: { stageTimeoutMs: 200, maxConcurrency: 2 }
    }));
    const done = await orchestrator.waitFor(started.debateId, 4000);
    assert.equal(streamCalls, 0);
    assert.equal(done.status, 'completed');
    assert.equal(done.rounds[0].failures.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('非流式辩论超时会 abort 调用，不能只记失败不停进程', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-debate-nonstream-timeout-'));
  const store = new DebateStore(dir);
  let signalAborted = false;
  const modelCalls = [];
  const orchestrator = new DebateOrchestrator(store, {
    ask: async (_agentId, task) => new Promise((_resolve, reject) => {
      task.signal?.addEventListener('abort', () => {
        signalAborted = true;
        reject(new Error('已取消'));
      }, { once: true });
    }),
    canStream: () => false,
    onStream: () => {},
    onModelCallStarted: call => modelCalls.push({ type: 'started', ...call }),
    onModelCallFinished: call => modelCalls.push({ type: 'finished', ...call })
  });
  try {
    const started = orchestrator.start(QUESTION, config({
      maxRounds: 1,
      convergenceStop: false,
      budget: { stageTimeoutMs: 60, maxConcurrency: 2 }
    }));
    const done = await orchestrator.waitFor(started.debateId, 4000);
    assert.equal(signalAborted, true);
    assert.ok(done.rounds[0].failures.length > 0);
    const startedCalls = modelCalls.filter(call => call.type === 'started');
    const finished = modelCalls.filter(call => call.type === 'finished');
    assert.equal(startedCalls.length, 2, '两位实际发问者各记一次 started');
    assert.equal(finished.length, 2, '两位实际发问者各记一次 finished');
    assert.deepEqual(new Set(finished.map(call => call.callId)), new Set(startedCalls.map(call => call.callId)));
    assert.ok(finished.every(call => call.status === 'timeout'), '先标记 timeout，abort 引发的取消错误不能改写分类');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI 自带 typed timeout 时，辩论账本也记 timeout 而不是普通失败', async () => {
  const h = modelCallHarness({
    ask: async () => {
      throw Object.assign(new Error('超过 240 秒没有答完，已终止'), { code: 'timeout' });
    }
  });
  try {
    const started = h.orchestrator.start(QUESTION, config({ participants: ['a'], maxRounds: 1, convergenceStop: false }));
    await h.orchestrator.waitFor(started.debateId, 4000);
    const finished = h.modelCalls.filter(call => call.type === 'finished');
    assert.equal(finished.length, 1);
    assert.equal(finished[0].status, 'timeout');
  } finally {
    h.cleanup();
  }
});

test('成功发言只记一对调用，并保留 SubAgentAnswer 的完整元数据', async () => {
  let returnedAnswer;
  const h = modelCallHarness({
    ask: async (agentId, task) => {
      returnedAnswer = {
        agentId,
        text: '模型回答',
        reasoning: '推理过程',
        requestId: task.requestId,
        receivedAt: Date.now(),
        attribution: { requestId: task.requestId ?? 'r', note: 'test' },
        stage: task.stage,
        usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18, cacheReadTokens: 3, cacheWriteTokens: 2 },
        providerId: 'provider-x',
        modelId: 'model-x',
        finishReason: 'stop',
        truncated: false
      };
      return returnedAnswer;
    }
  });
  try {
    const started = h.orchestrator.start(QUESTION, config({ participants: ['a'], maxRounds: 1, convergenceStop: false }));
    const done = await h.orchestrator.waitFor(started.debateId, 4000);
    assert.equal(done.status, 'completed');
    assert.equal(h.modelCalls.length, 2);
    const [start, finish] = h.modelCalls;
    assert.equal(start.type, 'started');
    assert.equal(finish.type, 'finished');
    assert.equal(finish.callId, start.callId);
    assert.equal(finish.requestId, start.requestId);
    assert.equal(finish.purpose, 'debate_analysis');
    assert.equal(finish.status, 'completed');
    assert.equal(finish.answer, returnedAnswer, '完成事件必须携带原始回答，不能从 DebateMessage 反推');
    assert.equal(h.tasks[0].requestId, start.callId, '实际 SubAgentTask 复用同一个 requestId');
    assert.deepEqual(finish.answer.usage, {
      inputTokens: 11, outputTokens: 7, totalTokens: 18, cacheReadTokens: 3, cacheWriteTokens: 2
    });
    assert.equal(finish.answer.providerId, 'provider-x');
    assert.equal(finish.answer.modelId, 'model-x');
    assert.equal(finish.answer.finishReason, 'stop');
    assert.equal(finish.answer.truncated, false);
    assert.equal(finish.answer.text.length, 4);
    assert.equal(finish.answer.reasoning.length, 4);
  } finally {
    h.cleanup();
  }
});

test('失败发言也恰好记一对，状态为 failed 并保留错误', async () => {
  const h = modelCallHarness({ ask: async () => { throw new Error('provider failed'); } });
  try {
    const started = h.orchestrator.start(QUESTION, config({ participants: ['a'], maxRounds: 1, convergenceStop: false }));
    await h.orchestrator.waitFor(started.debateId, 4000);
    assert.equal(h.modelCalls.length, 2);
    const [start, finish] = h.modelCalls;
    assert.equal(start.type, 'started');
    assert.equal(finish.type, 'finished');
    assert.equal(finish.callId, start.callId);
    assert.equal(finish.requestId, start.requestId);
    assert.equal(finish.status, 'failed');
    assert.equal(finish.error, 'provider failed');
    assert.equal(finish.answer, undefined);
  } finally {
    h.cleanup();
  }
});

test('Provider 自身中止也收口为一对 cancelled 调用', async () => {
  const h = modelCallHarness({
    ask: async () => {
      const error = new Error('request aborted');
      error.name = 'AbortError';
      throw error;
    }
  });
  try {
    const started = h.orchestrator.start(QUESTION, config({ participants: ['a'], maxRounds: 1, convergenceStop: false }));
    await h.orchestrator.waitFor(started.debateId, 4000);
    assert.equal(h.modelCalls.length, 2);
    assert.equal(h.modelCalls[1].status, 'cancelled');
    assert.equal(h.modelCalls[1].error, 'request aborted');
  } finally {
    h.cleanup();
  }
});

test('记账观察者抛异常不能打断实际辩论', async () => {
  const h = modelCallHarness({
    onModelCallStarted: () => { throw new Error('started observer failed'); },
    onModelCallFinished: () => { throw new Error('finished observer failed'); }
  });
  try {
    const started = h.orchestrator.start(QUESTION, config({ participants: ['a'], maxRounds: 1, convergenceStop: false }));
    const done = await h.orchestrator.waitFor(started.debateId, 4000);
    assert.equal(done.status, 'completed');
    assert.equal(done.rounds[0].messages.length, 1);
    assert.equal(h.modelCalls.length, 2);
  } finally {
    h.cleanup();
  }
});

test('声明非流式、回退到 ask 时只记一对，不把未发生的 askStream 算进去', async () => {
  let streamCalls = 0;
  const h = modelCallHarness({
    askStream: async () => {
      streamCalls += 1;
      throw new Error('非流式成员不该走 askStream');
    },
    canStream: () => false,
    onStream: () => {}
  });
  try {
    const started = h.orchestrator.start(QUESTION, config({ participants: ['a'], maxRounds: 1, convergenceStop: false }));
    const done = await h.orchestrator.waitFor(started.debateId, 4000);
    assert.equal(done.status, 'completed');
    assert.equal(streamCalls, 0);
    assert.equal(h.tasks.length, 1);
    assert.equal(h.modelCalls.length, 2);
    assert.deepEqual(h.modelCalls.map(call => call.type), ['started', 'finished']);
    assert.equal(h.modelCalls[1].status, 'completed');
  } finally {
    h.cleanup();
  }
});

test('seed 基准材料用中性标题，来源由每段的【…】标签给出', () => {
  const context = seedContextText({
    positions: ['【Kimi】来自网页的回答', '【本地模型】来自模型的回答', '【CLI】来自命令行的回答'],
    topics: ['结论是否一致']
  });
  assert.equal(context.length, 2);
  assert.match(context[0], /^【已有回答】/);
  assert.doesNotMatch(context[0], /网页通道已经给出的回答/);
  assert.match(context[0], /【Kimi】来自网页的回答/);
  assert.match(context[0], /【本地模型】来自模型的回答/);
  assert.match(context[0], /【CLI】来自命令行的回答/);
  assert.match(context[1], /【要辩清楚的议题】\n- 结论是否一致/);
});

test('seed 没有辩题时不产出空段', () => {
  assert.equal(seedContextText({ positions: ['【本地模型】回答'], topics: [] }).length, 1);
});
