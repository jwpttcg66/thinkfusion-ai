/**
 * Behaviour tests for the conversation runner.
 *
 * The live check (`check-conversation.mjs`) needs a logged-in page, which means
 * it cannot run in CI and cannot run on a machine where both AIs happen to be
 * logged out. Everything the runner decides — which channels to ask, what
 * happens when one fails, when a synthesis appears — is independent of the
 * page, so it is tested here against scripted channels.
 *
 * The cases that matter are the failure ones: one channel dying must not take
 * the conversation with it, and "no channel answered" must be a visible error
 * rather than an empty pane.
 *
 * Run with: npm run test:runner
 */
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConversationRunner } from '../out-test/main/conversation-runner.js';
import { ExecutionPool } from '../out-test/main/execution/execution-pool.js';
import { selectParticipants } from '../out-test/main/execution/policy.js';
import { PageBusyError } from '../out-test/main/adapters/browser/types.js';
import { buildLeadSummaryQuestion, hasDebateTopicsSection, inlineLeadInstructions, parseDoubts, parseTopics, rewriteSourceRefs, sourceTags } from '../out-test/main/synthesis/lead-stage.js';
import { projectIdFor } from '../out-test/shared/project-id.js';
import { executionModeForSelection, normalizeExecutionConfig } from '../out-test/shared/conversation.js';

const RUNNER_SRC = join(dirname(fileURLToPath(import.meta.url)), '../src/main/conversation-runner.ts');

test('勾选来源只给建议，不得改写用户选定的执行档', () => {
  // 建议函数保留：界面问「要调用它最低得切到哪档」时用，不参与保存与读取。
  assert.equal(executionModeForSelection('local', { selectedCliAgents: ['cli:qoder'] }), 'cloud');
  assert.equal(executionModeForSelection('local', { selectedCloudModels: ['user:model'] }), 'cloud');
  assert.equal(executionModeForSelection('web', { selectedCloudModels: ['user:model'] }), 'hybrid');
  assert.equal(executionModeForSelection('web', { selectedCliAgents: ['cli:qoder'] }), 'web');
  assert.equal(executionModeForSelection('hybrid', { selectedCliAgents: ['cli:qoder'] }), 'hybrid');
  assert.equal(executionModeForSelection('local', { selectedCliAgents: [], selectedCloudModels: [] }), 'local');

  // 归一化只认档位本身：勾了 CLI / 云端模型也不能把 local 改走，
  // 否则用户点「本地主导」会被静默改回「云端主导」，看起来切不动。
  assert.equal(
    normalizeExecutionConfig({ executionMode: 'local', selectedCliAgents: ['cli:qoder'] }).executionMode,
    'local'
  );
  assert.equal(
    normalizeExecutionConfig({ executionMode: 'local', selectedCloudModels: ['user:model'] }).executionMode,
    'local'
  );
  // 不再凭空把唯一勾选的 CLI 钉成主导人：档位没变，它也不会被调用。
  assert.equal(
    normalizeExecutionConfig({ executionMode: 'local', selectedCliAgents: ['cli:qoder'] }).leadAgentId,
    undefined
  );
  // 用户自己点名的主导人照旧保留。
  assert.equal(
    normalizeExecutionConfig({ executionMode: 'local', leadAgentId: 'cli:qoder' }).leadAgentId,
    'cli:qoder'
  );
  assert.equal(
    normalizeExecutionConfig({ executionMode: 'local', selectedCloudModels: [], selectedCliAgents: [] }).executionMode,
    'local'
  );
});

test('执行档读回：web 已退役归入 cloud，其余原样切回', () => {
  const picks = [
    {},
    { selectedCliAgents: ['cli:qoder'] },
    { selectedCloudModels: ['openai:gpt-x'] },
    { selectedCliAgents: ['cli:qoder'], selectedCloudModels: ['openai:gpt-x'] },
    { selectedCliAgents: [], selectedCloudModels: [] }
  ];
  // 网页主导已退役：旧 web 一律读成 cloud（网页仍可作为来源单独勾选）。
  assert.equal(normalizeExecutionConfig({ executionMode: 'web' }).executionMode, 'cloud');
  for (const mode of ['local', 'cloud', 'hybrid']) {
    for (const pick of picks) {
      assert.equal(
        normalizeExecutionConfig({ executionMode: mode, ...pick }).executionMode,
        mode,
        `${mode} + ${JSON.stringify(pick)} 不能被改成别的档`
      );
    }
  }
});

function fakeStore() {
  const conversations = new Map();
  const messages = [];
  const tasks = new Map();

  return {
    listConversations: () => [...conversations.values()].sort((a, b) => b.updatedAt - a.updatedAt),
    getConversation: id => conversations.get(id) ?? null,
    listMessages: id => messages.filter(message => message.conversationId === id),
    upsertConversation: conversation => conversations.set(conversation.conversationId, conversation),
    appendMessage: message => messages.push(message),
    deleteConversation: id => {
      conversations.delete(id);
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i].conversationId === id) messages.splice(i, 1);
      }
    },
    getTask: id => tasks.get(id) ?? null,
    tasks
  };
}

function fakeChannel(id, behaviour) {
  return {
    id,
    label: id,
    identity: { id, label: id, kind: 'provider', role: `代表 ${id}` },
    async health() {
      return { id, label: id, available: true, loggedIn: true, pageReady: true, generating: false };
    },
    async ask(input) {
      // The real subagent stamps the answer with its own id and the stage it was
      // asked at; the fake does the same, otherwise a test could pass while the
      // app files every answer under `undefined`.
      const result = await behaviour(input, id);
      return { agentId: id, stage: input.stage, ...result };
    },
    cancel() {}
  };
}

/**
 * The registry the runner talks to. `newConversation` is part of the real
 * interface, so the fake has to have it too — otherwise a test could pass while
 * the app throws "not a function" on the first turn.
 */
function fakeRegistry(channels, options = {}) {
  const resets = [];
  const deletes = [];
  const order = [];
  return {
    resets,
    deletes,
    order,
    // `all()` is the roster; `available()` is who can be asked. They differ in
    // exactly one situation — a site is configured but its page is not usable —
    // and that is the situation the failure message has to get right.
    // `list()` 是同步的底层名册，生产 Registry 有；假对象缺了它，普通问答
    // 走到「一个网页源都没开」的分支就会抛 not a function。
    list: () => channels,
    all: async () => channels,
    // `unusable` 模拟「开关开着但此刻不可用」：在 all() 里、不在 available() 里。
    available: async () =>
      options.noneUsable ? [] : channels.filter(channel => !options.unusable?.includes(channel.id)),
    // `get` is how a channel's display name is found when a turn is abandoned
    // without an answer to take it from.
    get: id => channels.find(channel => channel.id === id),
    ask: async (id, input) => {
      order.push(`${id}:ask`);
      const channel = channels.find(item => item.id === id);
      if (!channel) throw new PageBusyError(id);
      return channel.ask(input);
    },
    newConversation: async id => {
      order.push(`${id}:reset`);
      resets.push(id);
      if (options.resetFails?.includes(id)) return { ok: false, detail: '页面没有清空，仍在原会话里' };
      return { ok: true };
    },
    deleteConversation: async (id, threadUrl) => {
      order.push(`${id}:delete`);
      deletes.push({ id, threadUrl });
      if (options.deleteFails?.includes(id)) return { ok: false, detail: '页面里没找到这条会话' };
      return { ok: true };
    },
    cancel() {},
    cancelAll() {}
  };
}

function makeRunner(channels, options = {}) {
  const store = fakeStore();
  const events = [];
  const registry = fakeRegistry(channels, options);
  const runner = new ConversationRunner({
    store,
    registry,
    emit: event => events.push(event),
    budgetMs: options.budgetMs,
    // 测试默认的分流与成员：单测关心的是「拿到判定之后怎么走」，不是每次
    // 重新证明分流本身。需要判失败 / 特定判定的用例仍通过 options.deps 覆盖。
    routeWithModel: async () => ({
      kind: 'analysis',
      reason: '测试默认：只读问答',
      readsProject: false,
      planIntent: null,
      planVersion: null
    }),
    modelMembers: async () =>
      channels.map(channel => ({ agentId: channel.id, label: channel.label, kind: 'cloud', available: true })),
    submitWorkspace: options.submitWorkspace ?? (async () => {
      throw new Error('unexpected workspace hand-off');
    }),
    ...options.deps
  });
  return { runner, store, events, registry };
}

async function settle(runner, conversationId, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const conversation = runner.get(conversationId);
    if (conversation && ['answered', 'failed', 'cancelled'].includes(conversation.status)) return conversation;
    if (Date.now() > deadline) throw new Error(`conversation did not settle: ${conversation?.status}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

/** For turns whose status was already terminal when they started. */
async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition never became true');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

const answer = text => ({ channelId: 'x', text, receivedAt: Date.now(), attribution: { requestId: 'r1', note: 'test' } });

test('a plain question picks one answer source', async () => {
  // P0-01（2026-11-30）：普通问答绕过工程编排，单源直答。多通道交叉验证
  // 归研究会话（见下一条），不是每个问题都默认开一场多方会审。
  const asked = [];
  const { runner } = makeRunner([
    fakeChannel('a', () => {
      asked.push('a');
      return answer('这是个直接回答，只讲一件事。');
    }),
    fakeChannel('b', () => {
      asked.push('b');
      return answer('另一个通道也回答了，讲的是别的事情。');
    })
  ]);

  const started = await runner.start({ text: '什么是连接池' });
  const done = await settle(runner, started.conversationId);

  assert.equal(done.intent, 'answer');
  assert.equal(done.status, 'answered');
  assert.equal(new Set(asked).size, 1, '普通问答只选一个回答源');
  assert.equal(done.channels.length, 1);
  const messages = runner.messages(started.conversationId);
  // 判定过程也是一条 channel 消息（channelId `__routing__`），它不是回答。
  assert.equal(
    messages.filter(message => message.role === 'channel' && message.channelId !== '__routing__').length,
    1
  );
});

test('the question goes out verbatim, with nothing prepended', async () => {
  // The wrapper that used to be sent ("你是我在 ThinkFusion 里的研究伙伴…") was a
  // fixed prompt the user never wrote. It also had to be stripped back out of
  // the page's echo before an answer could be trusted.
  const sent = [];
  const { runner } = makeRunner([
    fakeChannel('a', input => {
      sent.push(input.question);
      return answer('好的。');
    })
  ]);

  const started = await runner.start({ text: '3+5。结果是多少' });
  await settle(runner, started.conversationId);

  assert.deepEqual(sent, ['3+5。结果是多少']);
});

test('a follow-up is sent verbatim too', async () => {
  const sent = [];
  const { runner } = makeRunner([
    fakeChannel('a', input => {
      sent.push(input.question);
      return answer('第二个答案。');
    })
  ]);

  const started = await runner.start({ text: '第一问' });
  await settle(runner, started.conversationId);
  await runner.followup(started.conversationId, '第二问');
  // followup 立刻返回、run 异步开跑：上一轮已经是 answered，settle 会马上
  // 当成「结束了」——必须等第二问真的发出去。
  await waitFor(() => sent.length >= 2);
  await settle(runner, started.conversationId);

  assert.deepEqual(sent, ['第一问', '第二问']);
});

test('终态任务的普通追问不沿用旧 taskId/roundId，只按新会话轮次记录', async () => {
  const memories = [];
  const { runner, store } = makeRunner([
    fakeChannel('a', input => {
      memories.push(input.memory);
      return answer('这是普通追问的回答。');
    })
  ]);

  const started = await runner.start({ text: '第一问' });
  await settle(runner, started.conversationId);
  store.tasks.set('task-terminal', {
    taskId: 'task-terminal',
    status: 'completed',
    workspaceRoot: '/tmp/old-project',
    currentRoundId: 'old-round'
  });
  started.taskId = 'task-terminal';

  await runner.followup(started.conversationId, '再解释一下');
  await waitFor(() => memories.length >= 2);
  await settle(runner, started.conversationId);

  assert.equal(runner.get(started.conversationId).taskId, undefined, '普通追问要解除旧任务绑定');
  const followupMemory = memories.at(-1);
  assert.equal(followupMemory?.taskId, undefined);
  assert.equal(followupMemory?.roundId, undefined);
  assert.equal(followupMemory?.conversationId, started.conversationId);
});

test('追问换名单后，提问条只留这一轮成员', async () => {
  // 关掉的通道若还挂在 conversation.channels 上，界面会继续显示上一轮的
  // 「失败 / 已回答」——正是「模型保存后提问里还有」的根因之一。
  let allow = ['a', 'b'];
  const channels = [
    fakeChannel('a', () => answer('a 的回答')),
    fakeChannel('b', () => answer('b 的回答'))
  ];
  const { runner } = makeRunner(channels, {
    deps: {
      poolFor: (_config, registry) => ({
        all: async () => (await registry.all()).filter(item => allow.includes(item.id)),
        available: async () => (await registry.available()).filter(item => allow.includes(item.id)),
        ask: (id, task) => registry.ask(id, task),
        newConversation: id => registry.newConversation(id),
        deleteConversation: (id, threadUrl) => registry.deleteConversation(id, threadUrl),
        cancel: () => {},
        get: id => registry.get(id)
      })
    }
  });

  const started = await runner.start({ text: '帮我研究一下这个问题' });
  const first = await settle(runner, started.conversationId);
  assert.deepEqual([...first.channels].sort(), ['a', 'b']);

  allow = ['a'];
  const before = runner.messages(started.conversationId).filter(message => message.role === 'channel').length;
  await runner.followup(started.conversationId, '第二问');
  // followup 立刻返回、run 异步开跑：不能靠 status===answered 判断第二轮结束，
  // 那会在 channels 刚被清空、还没 join 时就读到空条。
  await waitFor(
    () => runner.messages(started.conversationId).filter(message => message.role === 'channel').length > before
  );
  const second = runner.get(started.conversationId);
  assert.deepEqual([...second.channels], ['a'], '关掉的 b 不能再出现在这一轮提问条上');
});

test('a research question asks every channel and produces a synthesis', async () => {
  const { runner } = makeRunner([
    fakeChannel('a', () => answer('生产环境必须开启连接池复用来降低连接数。')),
    fakeChannel('b', () => answer('生产环境不要开启连接池复用，否则连接数会更高。'))
  ]);

  const started = await runner.start({ text: '帮我分析 Redis 连接数过高的原因' });
  const done = await settle(runner, started.conversationId);

  assert.equal(done.intent, 'research');
  assert.equal(done.status, 'answered');
  assert.deepEqual([...done.channels].sort(), ['a', 'b']);

  const messages = runner.messages(started.conversationId);
  const synthesis = messages.find(message => message.role === 'synthesis');
  assert.ok(synthesis, 'expected a synthesis message');
  const card = synthesis.synthesis;
  assert.ok(Array.isArray(card.consensus));
  // 两条路：主导人读过全部回答、它的结论就是这张卡的全部内容；或者没有主导人，
  // 规则版必须自己说出分歧/缺口/降级。不能两条都不占——那才是「什么都没说」。
  assert.ok(
    card.leadSummary === true ||
      card.disputed.length > 0 ||
      card.gaps.length > 0 ||
      card.degraded === true,
    'a synthesis must either come from a lead or surface disagreement, a gap, or admit it degraded'
  );
  assert.ok(card.recommendation.length > 0, '写点东西，不能是一张空卡');
});

test('one channel failing does not lose the other answer', async () => {
  const { runner, events } = makeRunner([
    fakeChannel('a', () => answer('连接数过高的主要原因是客户端没有复用连接。')),
    fakeChannel('b', () => {
      throw new Error('页面崩了');
    })
  ]);

  const started = await runner.start({ text: '帮我分析 Redis 连接数过高的原因' });
  const done = await settle(runner, started.conversationId);

  assert.equal(done.status, 'answered', 'a partial answer is still an answer');
  const messages = runner.messages(started.conversationId);
  assert.equal(
    messages.filter(message => message.role === 'channel' && message.channelId !== '__routing__').length,
    1
  );
  assert.ok(
    events.some(event => event.type === 'channel.phase' && event.phase === 'failed'),
    'the failure has to be visible, not swallowed'
  );
});

test('a busy channel is reported as busy, not as a broken one', async () => {
  const { runner, events } = makeRunner([
    fakeChannel('a', () => answer('连接数过高的主要原因是客户端没有复用连接。')),
    fakeChannel('b', () => {
      throw new PageBusyError('b');
    })
  ]);

  const started = await runner.start({ text: '帮我分析 Redis 连接数过高的原因' });
  await settle(runner, started.conversationId);

  const busy = events.find(event => event.type === 'channel.phase' && event.phase === 'busy');
  assert.ok(busy, 'expected a busy phase');
  assert.match(busy.detail, /跳过/);
});

test('no channel at all is a visible failure, not an empty pane', async () => {
  const { runner } = makeRunner([]);
  const started = await runner.start({ text: '帮我分析 Redis 连接数过高的原因' });
  const done = await settle(runner, started.conversationId);

  assert.equal(done.status, 'failed');
  assert.match(done.error, /没有可用的通道/);
  // Nothing is configured, so there is no page to go and log into. Telling the
  // user to log in would be advice they cannot act on.
  assert.match(done.error, /去「设置 → 模型」打开/);
});

test('a configured site with an unusable page is named, not treated as absent', async () => {
  const { runner } = makeRunner(
    [fakeChannel('a', () => answer('不会被问到。')), fakeChannel('b', () => answer('不会被问到。'))],
    { noneUsable: true }
  );
  const started = await runner.start({ text: '帮我分析 Redis 连接数过高的原因' });
  const done = await settle(runner, started.conversationId);

  assert.equal(done.status, 'failed');
  // The roster comes from the pool, so adding a third site needs no edit to the
  // message. The old text listed two site names by hand and went stale.
  assert.match(done.error, /a 或 b/);
});

test('a workspace intent never touches a channel', async () => {
  let asked = 0;
  let handedOff = null;
  const { runner } = makeRunner(
    [
      fakeChannel('a', () => {
        asked += 1;
        return answer('不应该走到这里。');
      })
    ],
    {
      submitWorkspace: async input => {
        handedOff = input;
        return { taskId: 'task-1', title: 'x', userPrompt: input.prompt, status: 'planning' };
      },
      // 自动分流在模型档必须由模型判定；这条用例验的是判定为实施之后的行为。
      deps: {
        routeWithModel: async () => ({ kind: 'execution', reason: '要修改文件', readsProject: true, planIntent: null, planVersion: null })
      }
    }
  );

  const started = await runner.start({ text: '帮我修改 README.md 里的标题', workspaceRoot: '/tmp/work' });
  const done = await settle(runner, started.conversationId);

  assert.equal(asked, 0, 'a file change must not be sent to a chat channel');
  assert.equal(done.taskId, 'task-1');
  assert.equal(handedOff.prompt, '帮我修改 README.md 里的标题');
  assert.equal(handedOff.workspaceRoot, '/tmp/work');
});

test('the user message is recorded verbatim, before any channel is asked', async () => {
  const { runner } = makeRunner([fakeChannel('a', () => answer('好的。'))]);
  const text = '  帮我分析 Redis 连接数过高的原因  ';

  const started = await runner.start({ text });
  const messages = runner.messages(started.conversationId);

  assert.equal(messages[0].role, 'user');
  assert.equal(messages[0].text, text.trim(), 'the question is sent as written, only trimmed');
});

test('the first turn opens a new session on every channel it asks', async () => {
  const { runner, registry } = makeRunner([
    fakeChannel('a', () => answer('连接数过高的主要原因是客户端没有复用连接。')),
    fakeChannel('b', () => answer('连接数过高的主要原因是客户端没有复用连接，而是每次新建。'))
  ]);

  const started = await runner.start({ text: '帮我分析 Redis 连接数过高的原因' });
  await settle(runner, started.conversationId);

  assert.deepEqual([...registry.resets].sort(), ['a', 'b'], 'both channels must be reset');
  for (const id of ['a', 'b']) {
    assert.ok(
      registry.order.indexOf(`${id}:reset`) < registry.order.indexOf(`${id}:ask`),
      `${id} must be reset before it is asked, not after`
    );
  }
});

test('a follow-up stays in the page session it was asked in', async () => {
  const { runner, registry } = makeRunner([fakeChannel('a', () => answer('第一轮回答。'))]);

  const started = await runner.start({ text: '帮我分析 Redis 连接数过高的原因' });
  await settle(runner, started.conversationId);
  assert.equal(registry.resets.length, 1);

  const before = runner.messages(started.conversationId).filter(message => message.role === 'channel').length;
  await runner.followup(started.conversationId, '那具体怎么排查？');

  // The status is already 'answered' from the first turn, so waiting on it
  // would return immediately — the follow-up has to be waited for by content.
  await waitFor(
    () => runner.messages(started.conversationId).filter(message => message.role === 'channel').length > before,
    3000
  );

  assert.equal(registry.resets.length, 1, 'a follow-up must not clear the page it depends on');
});

test('追问前把网页视图带回上一轮记录的会话地址，恢复过的通道不再被重置', async () => {
  const calls = [];
  const { runner, registry, store } = makeRunner(
    [
      fakeChannel('a', () => answer('第一轮 a 的回答。')),
      fakeChannel('b', () => answer('第一轮 b 的回答。'))
    ],
    {
      deps: {
        restoreThreads: async threads => {
          calls.push(threads);
          return { restored: Object.keys(threads), failed: [] };
        }
      }
    }
  );
  const started = await runner.start({ text: '帮我研究一下这个问题' });
  await settle(runner, started.conversationId);
  const conversation = store.getConversation(started.conversationId);
  conversation.threads = {
    a: 'https://chatgpt.com/c/old-a',
    b: 'https://chatgpt.com/c/old-b'
  };
  const resetsBefore = registry.resets.length;
  const before = runner.messages(started.conversationId).filter(message => message.role === 'channel').length;

  await runner.followup(started.conversationId, '继续研究第二个问题');
  await waitFor(() => calls.length === 1, 3000);
  assert.deepEqual(calls[0], conversation.threads, '追问要拿到上一轮记下的网页地址');
  assert.equal(registry.resets.length, resetsBefore, '已经回到原会话的页面不能再被重置');
  await waitFor(
    () => runner.messages(started.conversationId).filter(message => message.role === 'channel').length > before,
    3000
  );
});

test('回到原网页会话失败时如实写进系统消息', async () => {
  const { runner, store } = makeRunner(
    [fakeChannel('a', () => answer('第一轮回答。'))],
    {
      deps: {
        restoreThreads: async () => ({
          restored: [],
          failed: [{ agentId: 'a', detail: '导航回原会话超时或失败' }]
        })
      }
    }
  );
  const started = await runner.start({ text: '帮我研究一下这个问题' });
  await settle(runner, started.conversationId);
  store.getConversation(started.conversationId).threads = { a: 'https://chatgpt.com/c/old-a' };

  await runner.followup(started.conversationId, '继续研究第二个问题');
  await waitFor(
    () => runner.messages(started.conversationId).some(
      message => message.role === 'system' && /没能回到 a 上一次的网页会话/.test(message.text)
    ),
    3000
  );
});

test('恢复后页面还没就绪就等它，而不是静默少问', async () => {
  // 2026-11-06 真机复现：追问恢复刚导航回原会话，就绪探测要几秒才通过；
  // 名单是一次性筛的，结果三家只问了一家，另外两家连失败记录都没有。
  let statusCalls = 0;
  const { runner, store } = makeRunner(
    [
      fakeChannel('a', () => answer('第二轮 a 的回答。')),
      fakeChannel('b', () => answer('第二轮 b 的回答。'))
    ],
    {
      deps: {
        restoreThreads: async threads => ({ restored: Object.keys(threads), failed: [] }),
        channelStatuses: async () => {
          statusCalls += 1;
          // 前两次 b 还没就绪（页面刚导航回来 / 上一轮 generating 未回落）。
          const bReady = statusCalls > 2;
          return [
            { id: 'a', available: true },
            { id: 'b', available: bReady, pageReady: bReady, generating: !bReady }
          ];
        }
      }
    }
  );
  const started = await runner.start({ text: '帮我研究一下这个问题' });
  await settle(runner, started.conversationId);
  store.getConversation(started.conversationId).threads = {
    a: 'https://chatgpt.com/c/old-a',
    b: 'https://chatgpt.com/c/old-b'
  };
  const before = runner.messages(started.conversationId).filter(message => message.role === 'channel').length;

  await runner.followup(started.conversationId, '继续研究第二个问题');
  await waitFor(
    () => runner.messages(started.conversationId).filter(message => message.role === 'channel').length > before + 1,
    5000
  );
  assert.ok(statusCalls > 2, 'runner 应该轮询健康状态等到 b 可用');
  const followup = runner.messages(started.conversationId).slice(-4);
  assert.ok(followup.some(m => m.role === 'channel' && m.channelId === 'b'), 'b 必须被问到，不能被静默排除');
});

test('开关开着但被排除的通道要写明原因，不能只显示待命', async () => {
  const { runner, events } = makeRunner(
    [
      fakeChannel('a', () => answer('a 的回答。')),
      fakeChannel('b', () => answer('b 不会被问到。'))
    ],
    { unusable: ['b'] }
  );
  const started = await runner.start({ text: '帮我分析 Redis 连接数过高的原因' });
  const done = await settle(runner, started.conversationId);

  assert.equal(done.status, 'answered', '一个通道不可用不该拖垮这一轮');
  const note = runner.messages(started.conversationId).find(
    message => message.role === 'system' && /没有给出回答/.test(message.text)
  );
  assert.ok(note, '排除原因要有系统消息');
  assert.match(note.text, /b：本轮未参与提问/);
  assert.ok(
    events.some(event => event.type === 'channel.phase' && event.channelId === 'b' && /本轮未参与提问/.test(event.detail ?? '')),
    '状态条要有 b 的失败相位，而不是停在待命'
  );
});

test('a channel that cannot open a new session is still asked, and the drift is recorded', async () => {
  const { runner, events } = makeRunner(
    [
      fakeChannel('a', () => answer('连接数过高的主要原因是客户端没有复用连接。')),
      fakeChannel('b', () => answer('连接数过高的主要原因是连接池配置过小。'))
    ],
    { resetFails: ['b'] }
  );

  const started = await runner.start({ text: '帮我分析 Redis 连接数过高的原因' });
  const done = await settle(runner, started.conversationId);

  assert.equal(done.status, 'answered', 'a failed reset must not cost the answer');
  const messages = runner.messages(started.conversationId);
  assert.equal(
    messages.filter(message => message.role === 'channel' && message.channelId !== '__routing__').length,
    2
  );

  const note = messages.find(message => message.role === 'system');
  assert.ok(note, 'expected a note about the channel that kept its old thread');
  assert.match(note.text, /旧上下文/);
  assert.match(note.text, /b/);
  assert.ok(
    events.some(event => event.type === 'channel.phase' && event.phase === 'resetting'),
    'the reset phase has to be observable'
  );
});

test('a second question is refused while the first one is still running', async () => {
  // A page that never answers: the state the pane was actually in when two
  // identical user bubbles appeared over one stuck channel.
  const { runner } = makeRunner(
    [fakeChannel('a', () => new Promise(() => {}))],
    { budgetMs: 60_000 }
  );

  const started = await runner.start({ text: '算一道题：2+3 等于多少' });
  await waitFor(() => runner.get(started.conversationId).channels.length === 1);

  await assert.rejects(
    () => runner.followup(started.conversationId, '算一道题：2+3 等于多少'),
    /还在等回答/
  );

  const asked = runner.messages(started.conversationId).filter(message => message.role === 'user');
  assert.equal(asked.length, 1, '被拒绝的追问不能留下第二条用户消息');

  // Releases the budget timer; without this the test process waits a minute.
  runner.cancel(started.conversationId);
});

test('a turn that never returns ends as a failure that names the channel', async () => {
  const { runner, events } = makeRunner(
    [fakeChannel('a', () => new Promise(() => {}))],
    { budgetMs: 120 }
  );

  const started = await runner.start({ text: '算一道题：2+3 等于多少' });
  const done = await settle(runner, started.conversationId);

  assert.equal(done.status, 'failed', '卡住的一轮必须结束，不能一直是思考中');
  assert.match(done.error, /没有任何进展|没有结果/);
  assert.match(done.error, /a/, '失败要说清楚在等谁');
  assert.ok(
    events.some(event => event.type === 'conversation.failed'),
    'renderer 要收到结束事件，否则界面还停在旧状态'
  );
});

test('a conversation stranded by the last process is marked interrupted', () => {
  const { runner, store } = makeRunner([fakeChannel('a', () => answer('x'))]);
  const stranded = {
    conversationId: 'c-stranded',
    title: '上一轮没跑完',
    intent: 'answer',
    intentReason: '默认按问答处理',
    status: 'thinking',
    channels: ['a'],
    createdAt: 1,
    updatedAt: 1
  };
  store.upsertConversation(stranded);
  store.upsertConversation({ ...stranded, conversationId: 'c-done', status: 'answered' });

  assert.equal(runner.reconcile(), 1, '只有中断的那条该被改');
  assert.equal(runner.get('c-stranded').status, 'failed');
  assert.match(runner.get('c-stranded').error, /没有结束/);
  assert.equal(runner.get('c-done').status, 'answered');
  assert.equal(runner.get('c-done').error, undefined);
  const system = store.listMessages('c-stranded').filter(message => message.role === 'system');
  assert.ok(
    system.some(message => message.text.includes('本轮中断') && message.text.includes('没有结束')),
    '应用重启后，中断原因也要留在对话正文，不能只在头部状态里'
  );
});

// ---------------------------------------------------------------------------
// Deleting: the local row and the copies on the sites
// ---------------------------------------------------------------------------

/** An answer that also recorded where the site kept it. */
const answerAt = (threadUrl, text = '这是一条回答。') => ({
  ...answer(text),
  threadUrl
});

test('deleting a conversation removes it from every site that answered', async () => {
  const { runner, registry } = makeRunner([
    fakeChannel('a', () => answerAt('https://a.example/chat/1')),
    fakeChannel('b', () => answerAt('https://b.example/chat/2'))
  ]);

  const started = await runner.start({ text: '帮我分析 Redis 连接数过高的原因' });
  await settle(runner, started.conversationId);

  const outcome = await runner.delete(started.conversationId);

  assert.equal(runner.get(started.conversationId), null, '本地记录必须删掉');
  assert.deepEqual([...outcome.cleaned].sort(), ['a', 'b']);
  assert.deepEqual(outcome.failed, []);
  assert.deepEqual(
    registry.deletes.map(item => item.threadUrl).sort(),
    ['https://a.example/chat/1', 'https://b.example/chat/2'],
    '每个有地址的通道都要按地址去删'
  );
  // The pages must not stay on a thread that no longer exists anywhere.
  assert.deepEqual([...outcome.reset].sort(), ['a', 'b']);
});

test('a channel that never answered is not reported as something to remove by hand', async () => {
  // The asked-but-silent channel used to be listed as 「网页里的那份请手动删除」,
  // which sent people looking for a sidebar row that was never created.
  const { runner } = makeRunner([
    fakeChannel('a', () => answer('回答了，但这个站点没留下地址。')),
    fakeChannel('b', () => {
      throw new Error('页面卡住了');
    })
  ]);

  const started = await runner.start({ text: '帮我分析 Redis 连接数过高的原因' });
  await settle(runner, started.conversationId);

  const outcome = await runner.delete(started.conversationId);

  assert.deepEqual(outcome.cleaned, []);
  assert.equal(outcome.failed.length, 1, '只有真的回答过、又没地址的通道需要提示');
  assert.equal(outcome.failed[0].channelId, 'a');
  assert.match(outcome.failed[0].detail, /手动删除/);
  assert.deepEqual([...outcome.reset].sort(), ['a', 'b'], '参与过的页面都要回到新对话');
});

test('a site that cannot delete its copy is reported, and its page still moves on', async () => {
  const { runner } = makeRunner(
    [
      fakeChannel('a', () => answerAt('https://a.example/chat/1')),
      fakeChannel('b', () => answerAt('https://b.example/chat/2'))
    ],
    { deleteFails: ['b'] }
  );

  const started = await runner.start({ text: '帮我分析 Redis 连接数过高的原因' });
  await settle(runner, started.conversationId);

  const outcome = await runner.delete(started.conversationId);

  assert.deepEqual(outcome.cleaned, ['a']);
  assert.equal(outcome.failed.length, 1);
  assert.equal(outcome.failed[0].channelId, 'b');
  assert.deepEqual([...outcome.reset].sort(), ['a', 'b']);
});

test('a follow-up resets only the channels that did not answer', async () => {
  let bFails = true;
  const { runner, registry } = makeRunner([
    fakeChannel('a', () => answerAt('https://a.example/chat/1', '第一轮回答。')),
    fakeChannel('b', () => {
      if (bFails) throw new Error('超时了');
      return answerAt('https://b.example/chat/2', '第二轮回答。');
    })
  ]);

  const started = await runner.start({ text: '帮我分析 Redis 连接数过高的原因' });
  await settle(runner, started.conversationId);
  assert.deepEqual([...registry.resets].sort(), ['a', 'b'], '第一轮每页都要开新会话');

  registry.resets.length = 0;
  bFails = false;
  await runner.followup(started.conversationId, '那具体怎么排查？');

  await waitFor(
    () => runner.messages(started.conversationId).filter(message => message.channelId === 'b').length > 0,
    3000
  );

  // `a` already holds this conversation on its page; `b` never did, so only `b`
  // has to start clean — otherwise the follow-up arrives over unrelated history.
  assert.deepEqual(registry.resets, ['b']);
});

/**
 * Every switched-on channel is asked at the same time.
 *
 * The registry used to cap the whole pool at three. With a fourth site switched
 * on, the fourth agent was handed the question and immediately refused with
 * PageBusyError — reported to the user as 「通道正在处理上一个问题，本次跳过」
 * while nothing at all was busy. Measured live: DeepSeek and ChatGPT answered,
 * Gemini was told it was busy, Kimi timed out, and the answers arrived one after
 * another because the cap doubled as a queue.
 *
 * The test holds all four asks open until the fourth has started, so a cap of
 * three fails it by deadlock-free assertion rather than by timing.
 */
test('four channels are asked at once, not three at a time', async () => {
  const { SubAgentRegistry } = await import('../out-test/main/agents/registry.js');
  const started = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });

  const agents = ['deepseek', 'chatgpt', 'kimi', 'gemini'].map(id => ({
    id,
    label: id,
    identity: { id, label: id, kind: 'provider', role: id },
    async health() {
      return { id, label: id, available: true, loggedIn: true, pageReady: true, generating: false };
    },
    async ask() {
      started.push(id);
      await gate;
      return { agentId: id, text: '4', receivedAt: Date.now(), attribution: { requestId: id, note: '' }, stage: 'initial' };
    }
  }));

  const registry = new SubAgentRegistry(agents);
  const round = Promise.all(agents.map(agent => registry.ask(agent.id, { question: '1+3', stage: 'initial' })));

  // Give the fourth ask a real chance to be refused.
  const deadline = Date.now() + 1000;
  while (started.length < 4 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));

  assert.deepEqual(started.sort(), ['chatgpt', 'deepseek', 'gemini', 'kimi'], '四个通道都应该已经被问上');
  release();
  const answers = await round;
  assert.equal(answers.length, 4);
});

test('one page still refuses a second question while it is answering', async () => {
  const { SubAgentRegistry } = await import('../out-test/main/agents/registry.js');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const agent = {
    id: 'a',
    label: 'a',
    identity: { id: 'a', label: 'a', kind: 'provider', role: 'a' },
    async health() {
      return { id: 'a', label: 'a', available: true, loggedIn: true, pageReady: true, generating: false };
    },
    async ask() {
      await gate;
      return { agentId: 'a', text: '4', receivedAt: Date.now(), attribution: { requestId: 'a', note: '' }, stage: 'initial' };
    }
  };

  const registry = new SubAgentRegistry([agent]);
  const first = registry.ask('a', { question: '1+3', stage: 'initial' });
  await assert.rejects(() => registry.ask('a', { question: '2+2', stage: 'initial' }), /正在处理|busy/i);
  release();
  await first;
});

// ---------------------------------------------------------------------------
// 执行模式（2026-11-05 重定义）：回答永远来自网页；模式只管回答之后的处理。
// ---------------------------------------------------------------------------

function execChannels() {
  return [
    fakeChannel('a', async () => answer('a 的回答')),
    fakeChannel('b', async () => answer('b 的回答'))
  ];
}

function execRunner(channels, extra) {
  const store = fakeStore();
  const events = [];
  const runner = new ConversationRunner({
    store,
    registry: fakeRegistry(channels),
    emit: event => events.push(event),
    budgetMs: 5000,
    // 自动分流在模型档必须由模型判定；这些用例验的是判定之后的行为，
    // 需要特定判定的用例用自己的 routeWithModel 覆盖。
    routeWithModel: async () => ({
      kind: 'analysis',
      reason: '测试默认：只读问答',
      readsProject: false,
      planIntent: null,
      planVersion: null
    }),
    // 生产环境里「此刻有哪些模型可用」由 Model Router 给出；假通道在测试里
    // 同时充当模型成员，需要区分的用例自己覆盖。
    modelMembers: async () =>
      channels.map(channel => ({ agentId: channel.id, label: channel.label, kind: 'cloud', available: true })),
    submitWorkspace: async () => { throw new Error('unexpected workspace hand-off'); },
    ...extra
  });
  return { runner, store, events };
}

/**
 * 执行阶段成员（本地/云端）的替身：它们不参与第一轮回答，只在主导/辩论时被问。
 * `replies` 是「收到什么就回什么」的函数，方便断言提示词确实带着各家回答。
 */
function execPool(channels, replies) {
  return {
    all: async () => channels,
    available: async () => channels,
    ask: async (id, task) => {
      const reply = replies[id];
      if (reply) {
        return {
          agentId: id,
          text: reply(task),
          receivedAt: 1,
          attribution: { requestId: 'r', note: 'n' },
          stage: task.stage
        };
      }
      const channel = channels.find(item => item.id === id);
      if (!channel) throw new Error(`没有 ${id}`);
      return channel.ask(task);
    },
    newConversation: async () => ({ ok: true }),
    deleteConversation: async () => ({ ok: true }),
    cancel: () => {}
  };
}

const SUMMARY_REPLY = '【结论】综合结论\n【一致】都说到的点\n【分歧】没有\n【存疑】没有\n【辩题】无';

test('云端主导：由模型当主导，它读全部回答写汇总', async () => {
  const webPrompts = [];
  const leadPrompts = [];
  const channels = [
    fakeChannel('a', async input => {
      webPrompts.push(input.question);
      return answer('a 的回答');
    }),
    fakeChannel('b', async () => answer('b 的回答'))
  ];
  const { runner, store, events } = execRunner(channels, {
    fusionEnabled: true,
    poolFor: () =>
      execPool(channels, {
        lead: task => {
          leadPrompts.push(task.question);
          return SUMMARY_REPLY;
        }
      }),
    executorIdsFor: () => new Set(['lead']),
    agentSource: id => (id === 'lead' ? 'cloud' : id === 'a' || id === 'b' ? 'web' : undefined)
  });
  const conversation = await runner.start({
    text: '帮我研究一下这个问题',
    executionConfig: { executionMode: 'cloud', leadAgentId: 'lead' }
  });
  await settle(runner, conversation.conversationId);

  // 网页第一轮只收用户原话；汇总由主导模型读完全部回答写。
  assert.deepEqual(webPrompts, ['帮我研究一下这个问题']);
  assert.ok(leadPrompts.some(text => text.includes('【各来源的回答】')), '主导模型应当收到全部回答');
  const synthesis = store.listMessages(conversation.conversationId).find(message => message.synthesis)?.synthesis;
  assert.equal(synthesis?.recommendation, SUMMARY_REPLY);
  assert.equal(synthesis?.fusion?.backend, 'remote');
  assert.equal(synthesis?.fusion?.leadAgentId, 'lead');
  // 第二轮汇总必须标 leading，不能再标 asking——否则通道条会把已回答的主导人
  // 显示成「提问中」，看起来像第一轮没答完。
  assert.ok(
    events.some(event =>
      event.type === 'channel.phase' &&
      event.channelId === 'lead' &&
      event.phase === 'leading'
    ),
    '主导人汇总应发出 leading 阶段，供第二轮进度卡使用'
  );
});

test('主导汇总不再在对话里贴进度公告', async () => {
  // 真机 2026-11-10：这些进度行每轮都出现，把对话变成了流水账。
  // 现在只进轨迹事件行；第二轮通道条和 leading 相位已经说明谁在汇总。
  const channels = [
    fakeChannel('a', async input =>
      answer(input.question.includes('【各来源的回答】') ? SUMMARY_REPLY : 'a 的回答')
    ),
    fakeChannel('b', async () => answer('b 的回答'))
  ];
  const { runner, store } = execRunner(channels, { fusionEnabled: true });
  const conversation = await runner.start({
    text: '一个问题',
    executionConfig: { executionMode: 'web', leadAgentId: 'a', debateMode: 'off' }
  });
  await settle(runner, conversation.conversationId);
  const systems = store
    .listMessages(conversation.conversationId)
    .filter(message => message.role === 'system')
    .map(message => message.text);
  assert.ok(
    !systems.some(text => /第一轮回答已齐|由 .+ 汇总/.test(text ?? '')),
    '进度公告进轨迹，不再出现在对话里'
  );
});

test('主导汇总保持 leading 直到执行阶段结束，第二轮通道条才不会中途空掉', async () => {
  // 真机 2026-11-10：汇总刚写完就把相位改成 answered，辩论还没开、
  // 最终意见还没写，第二轮通道条已经消失。
  const channels = [
    fakeChannel('a', async () => answer('a 的回答')),
    fakeChannel('b', async () => answer('b 的回答'))
  ];
  const { runner, events } = execRunner(channels, {
    fusionEnabled: true,
    poolFor: () => execPool(channels, { lead: () => SUMMARY_REPLY }),
    executorIdsFor: () => new Set(['lead']),
    agentSource: id => (id === 'lead' ? 'cloud' : id === 'a' || id === 'b' ? 'web' : undefined)
  });
  const conversation = await runner.start({
    text: '帮我研究一下这个问题',
    executionConfig: { executionMode: 'cloud', leadAgentId: 'lead', debateMode: 'off' }
  });
  await settle(runner, conversation.conversationId);

  const leadPhases = events
    .filter(event => event.type === 'channel.phase' && event.channelId === 'lead')
    .map(event => event.phase);
  const firstLeading = leadPhases.indexOf('leading');
  assert.ok(firstLeading >= 0, '应进入 leading');
  const after = leadPhases.slice(firstLeading);
  const answeredAt = after.indexOf('answered');
  assert.ok(answeredAt >= 0, '执行结束应落到 answered');
  assert.ok(
    after.slice(0, answeredAt).every(phase => phase === 'leading'),
    '汇总进行中应保持 leading，不能中途改成 answered'
  );
  // 主导只能是 lead：b 在执行阶段不应被标成 leading。
  assert.equal(
    events.filter(event =>
      event.type === 'channel.phase' && event.channelId === 'b' && event.phase === 'leading'
    ).length,
    0,
    '非主导人不能进 leading'
  );
});

test('提问开始时通道条就应包含全部成员，而不是等人家开始问才 join', async () => {
  // 本地模型逐个问：若等轮到第二个才 join，前一个在答时条上没有它。
  let resolveB;
  const gate = new Promise(resolve => {
    resolveB = resolve;
  });
  const seen = [];
  /** @type {{ get: (id: string) => { channels: string[] } }} */
  let runner;
  let conversationId = '';
  const members = [
    { agentId: 'a', label: 'A', kind: 'local', available: true },
    { agentId: 'b', label: 'B', kind: 'local', available: true }
  ];
  const pool = {
    all: async () => [],
    available: async () => [],
    ask: async id => {
      if (id === 'a') {
        seen.push([...runner.get(conversationId).channels].sort());
        resolveB();
        return answer('a 的回答');
      }
      await gate;
      return answer('b 的回答');
    },
    newConversation: async () => ({ ok: true }),
    deleteConversation: async () => ({ ok: true }),
    cancel: () => {}
  };
  runner = makeRunner([], {
    deps: {
      modelMembers: async () => members,
      poolFor: () => pool
    }
  }).runner;
  const started = await runner.start({
    text: '帮我研究一下这个问题',
    workspaceMode: 'engineering',
    workspaceRoot: '/tmp/work',
    executionConfig: { executionMode: 'local' }
  });
  conversationId = started.conversationId;
  await settle(runner, started.conversationId);
  assert.ok(seen.length >= 1, 'a 被问时应已记录通道条');
  assert.deepEqual(seen[0], ['a', 'b'], 'a 开始答时 b 就该已在通道条上');
});

test('本地主导：本地模型当主导，汇总与辩题都由它出', async () => {
  const channels = execChannels();
  const seen = [];
  const { runner, store } = execRunner(channels, {
    fusionEnabled: true,
    poolFor: () => execPool(channels, {
      local: task => {
        seen.push(task.question);
        return SUMMARY_REPLY;
      }
    }),
    executorIdsFor: () => new Set(['local']),
    agentSource: id => (id === 'local' ? 'local' : undefined)
  });
  const conversation = await runner.start({
    text: '帮我研究一下这个问题',
    executionConfig: { executionMode: 'local' }
  });
  await settle(runner, conversation.conversationId);

  assert.equal(seen.length, 1, '本地主导应当只做一次汇总（没有辩题就不辩）');
  assert.ok(seen[0].includes('【各来源的回答】'));
  const synthesis = store.listMessages(conversation.conversationId).find(message => message.synthesis)?.synthesis;
  assert.equal(synthesis?.recommendation, SUMMARY_REPLY);
  assert.equal(synthesis?.fusion?.backend, 'local-model');
  assert.equal(synthesis?.fusion?.leadAgentId, 'local');
});

test('追问按当前研究设置跑，而不是会话创建时存的那份', async () => {
  // 研究设置只在 start() 时写进会话的话，追问会一直沿用创建时那份。
  // 设置是给「下一条提问」用的，而那一条很可能就是追问。
  const channels = execChannels();
  const seen = [];
  const replies = {
    local: () => {
      seen.push('local');
      return SUMMARY_REPLY;
    },
    cloud: () => {
      seen.push('cloud');
      return SUMMARY_REPLY;
    }
  };
  const { runner, store } = execRunner(channels, {
    fusionEnabled: true,
    poolFor: () => execPool(channels, replies),
    executorIdsFor: () => new Set(['local', 'cloud']),
    agentSource: id => (id === 'local' ? 'local' : id === 'cloud' ? 'cloud' : undefined)
  });

  const started = await runner.start({
    text: '帮我研究一下这个问题',
    executionConfig: { executionMode: 'cloud', leadAgentId: 'cloud' }
  });
  await settle(runner, started.conversationId);
  const first = store.listMessages(started.conversationId).find(message => message.synthesis)?.synthesis;
  assert.equal(first?.fusion?.backend, 'remote', '第一轮是云端主导');

  await runner.followup(started.conversationId, '继续研究第二个问题', { executionMode: 'local' });
  await waitFor(
    () => store.listMessages(started.conversationId).filter(message => message.synthesis).length > 1,
    3000
  );

  const syntheses = store.listMessages(started.conversationId).filter(message => message.synthesis);
  assert.equal(syntheses[syntheses.length - 1].synthesis.fusion.backend, 'local-model', '这一条要按本地主导跑');
  assert.ok(seen.includes('local'), '本地模型要真的被问到');
  assert.equal(
    store.getConversation(started.conversationId).executionConfig.executionMode,
    'local',
    '设置要落到会话上，别只在这一个进程里生效'
  );
});

test('改研究设置当场存到会话上，下一句不带设置也按它跑', async () => {
  // 面板改了设置只活在那个进程里的话：换个会话再回来、或者重开应用，胶囊就退回
  // 默认值，下一条追问照着默认跑——用户看到的正是「设了没生效」。
  // 所以改动要当场落盘，追问不带设置也得读到它。
  const channels = execChannels();
  const seen = [];
  const replies = {
    local: () => {
      seen.push('local');
      return SUMMARY_REPLY;
    },
    cloud: () => {
      seen.push('cloud');
      return SUMMARY_REPLY;
    }
  };
  const { runner, store } = execRunner(channels, {
    fusionEnabled: true,
    poolFor: () => execPool(channels, replies),
    executorIdsFor: () => new Set(['local', 'cloud']),
    agentSource: id => (id === 'local' ? 'local' : id === 'cloud' ? 'cloud' : undefined)
  });

  const started = await runner.start({
    text: '帮我研究一下这个问题',
    executionConfig: { executionMode: 'cloud' }
  });
  await settle(runner, started.conversationId);

  const saved = runner.updateExecutionConfig(started.conversationId, { executionMode: 'local' });
  assert.equal(saved.executionConfig.executionMode, 'local', '返回值要是存进去的那一份');
  assert.equal(
    store.getConversation(started.conversationId).executionConfig.executionMode,
    'local',
    '不落盘的话，下次打开这个会话又变回默认档'
  );

  // 不带 executionConfig：模拟重开应用后渲染层手里只有默认值的那种追问。
  await runner.followup(started.conversationId, '继续研究第二个问题');
  await waitFor(
    () => store.listMessages(started.conversationId).filter(message => message.synthesis).length > 1,
    3000
  );

  const syntheses = store.listMessages(started.conversationId).filter(message => message.synthesis);
  assert.equal(
    syntheses[syntheses.length - 1].synthesis.fusion.backend,
    'local-model',
    '存下来的设置要真的生效'
  );
  assert.ok(seen.includes('local'), '本地模型要真的被问到');
});


test('云端主导：云端没参与回答，也能读全部回答当主导', async () => {
  const channels = execChannels();
  const { runner, store } = execRunner(channels, {
    fusionEnabled: true,
    poolFor: () => execPool(channels, { cloud: () => SUMMARY_REPLY }),
    executorIdsFor: () => new Set(['cloud']),
    agentSource: id => (id === 'cloud' ? 'cloud' : undefined)
  });
  const conversation = await runner.start({
    text: '帮我研究一下这个问题',
    executionConfig: { executionMode: 'cloud', leadAgentId: 'cloud' }
  });
  await settle(runner, conversation.conversationId);

  const synthesis = store.listMessages(conversation.conversationId).find(message => message.synthesis)?.synthesis;
  assert.equal(synthesis?.recommendation, SUMMARY_REPLY);
  assert.equal(synthesis?.fusion?.backend, 'remote');
  assert.equal(synthesis?.fusion?.leadAgentId, 'cloud');
  assert.equal(synthesis?.fusion?.leadAuto, false, '手动指定不算自动');
});

test('混合主导：先综合决定采用哪种方式，不借本地模型做判断', async () => {
  const channels = execChannels();
  const { runner, store } = execRunner(channels, {
    fusionEnabled: true,
    poolFor: () => execPool(channels, { local: () => SUMMARY_REPLY, cloud: () => SUMMARY_REPLY }),
    executorIdsFor: () => new Set(['local', 'cloud']),
    agentSource: id => (id === 'local' ? 'local' : id === 'cloud' ? 'cloud' : undefined)
  });
  const conversation = await runner.start({
    text: '帮我研究一下这个问题',
    executionConfig: { executionMode: 'hybrid' }
  });
  await settle(runner, conversation.conversationId);

  const synthesis = store.listMessages(conversation.conversationId).find(message => message.synthesis)?.synthesis;
  assert.equal(synthesis?.fusion?.leadAgentId, 'cloud', '有云端成员时混合择一采用云端，不占本机算力');
  assert.equal(synthesis?.fusion?.leadAuto, true);
  assert.match(synthesis?.fusion?.leadReason ?? '', /混合.*云端/);
});

test('主导人指定辩题：辩前汇总与辩后意见分开存，前者不被覆盖', async () => {
  const channels = execChannels();
  const debateInputs = [];
  const localTasks = [];
  const { runner, store } = execRunner(channels, {
    fusionEnabled: true,
    poolFor: () => execPool(channels, {
      local: task => {
        localTasks.push(task);
        // 第一次是汇总 + 定辩题，第二次是读辩论记录给最终意见。
        return localTasks.length === 1
          ? '【结论】两家结论不一致\n【分歧】a 说涨、b 说跌\n【辩题】价格到底会涨还是会跌？'
          : '【最终意见】按证据看，涨的概率更高。';
      }
    }),
    executorIdsFor: () => new Set(['local', 'cloud']),
    agentSource: id => (id === 'local' ? 'local' : id === 'cloud' ? 'cloud' : undefined),
    runDebate: async input => {
      debateInputs.push(input);
      return {
        debateId: 'debate-1',
        status: 'completed',
        rounds: [
          {
            index: 0,
            messages: [
              { author: '本地', kind: 'position', text: '会涨' },
              { author: '本地', kind: 'question', text: '会跌？' }
            ]
          }
        ]
      };
    }
  });
  const conversation = await runner.start({ text: '帮我研究一下价格会涨还是会跌', executionConfig: { executionMode: 'local' } });
  await settle(runner, conversation.conversationId);

  assert.equal(debateInputs.length, 1, '有辩题时应当发起辩论');
  assert.deepEqual(debateInputs[0].topics, ['价格到底会涨还是会跌？']);
  assert.deepEqual(debateInputs[0].debaters, ['local'], '本地主导只用本地模型，不掺云端');
  assert.equal(debateInputs[0].mode, 'local');
  assert.equal(debateInputs[0].effectiveMode, 'local');
  assert.equal(debateInputs[0].seeds.length, 2, '网页回答作为辩论的基准观点');
  assert.equal(localTasks.length, 2, '主导人先汇总、再读辩论记录');
  assert.ok(localTasks.every(task => task.memory?.conversationId === conversation.conversationId),
    '汇总与最终意见都必须带同一记忆范围');
  assert.ok(localTasks.every(task => task.memory?.injectionPoint === 'master-agent'));

  const synthesis = store.listMessages(conversation.conversationId).find(message => message.synthesis)?.synthesis;
  // 汇总里有【分歧】【辩题】，最终意见里有对质疑的裁定。以前用最终意见覆盖
  // 汇总，综合卡就只剩最后一段话——分歧和辩题在界面上都消失了。
  assert.equal(
    synthesis?.recommendation,
    '【结论】两家结论不一致\n【分歧】a 说涨、b 说跌\n【辩题】价格到底会涨还是会跌？'
  );
  assert.equal(synthesis?.finalOpinion, '【最终意见】按证据看，涨的概率更高。');
  assert.equal(synthesis?.leadSummary, true);
  assert.equal(synthesis?.fusion?.debateId, 'debate-1');
  assert.deepEqual(synthesis?.fusion?.debateTopics, ['价格到底会涨还是会跌？']);
  assert.match(synthesis?.fusion?.confidence?.why ?? '', /辩论跑了 1 轮/);
  assert.match(synthesis?.fusion?.confidence?.why ?? '', /最终意见/);
});

test('追加研究的问题与更新汇总继续携带同一记忆范围', async () => {
  const aTasks = [];
  const leadTasks = [];
  const channels = [
    fakeChannel('a', input => {
      aTasks.push(input);
      return answer(aTasks.length === 1 ? 'a 的第一手回答' : '版本号是 1.2.3');
    }),
    fakeChannel('b', () => answer('b 的回答'))
  ];
  const { runner } = execRunner(channels, {
    fusionEnabled: true,
    poolFor: () =>
      execPool(channels, {
        lead: task => {
          leadTasks.push(task);
          return leadTasks.length === 1
            ? '【结论】初版结论\n【待补】具体版本号是什么？\n【辩题】无'
            : '【结论】更新版结论：版本号 1.2.3\n【辩题】无';
        }
      }),
    executorIdsFor: () => new Set(['lead']),
    agentSource: id => (id === 'lead' ? 'cloud' : 'web')
  });
  const conversation = await runner.start({
    text: '帮我研究一下这个项目当前版本是什么',
    executionConfig: { executionMode: 'cloud', leadAgentId: 'lead', followUpRounds: 1 }
  });
  await settle(runner, conversation.conversationId);

  assert.equal(aTasks.length, 2, '首答与追加问题都要真实发生');
  assert.equal(leadTasks.length, 2, '汇总与更新汇总都要真实发生');
  assert.ok(
    [...aTasks, ...leadTasks].every(task => task.memory?.conversationId === conversation.conversationId),
    '追加研究链路每一步都带同一记忆范围'
  );
  assert.ok(leadTasks.every(task => task.memory?.injectionPoint === 'master-agent'));
});

test('辩题解析：一行里挤了多条编号辩题也能拆开，且不吞掉「8杯水」的数字', () => {
  const summary = '【结论】没有定论\n【辩题】1. 8杯水是否包括食物水分？2. 每天该喝多少水？';
  assert.deepEqual(parseTopics(summary), ['8杯水是否包括食物水分？', '每天该喝多少水？']);
  assert.deepEqual(parseTopics('【辩题】无'), [], '写「无」表示不辩');
  assert.deepEqual(parseTopics('【结论】没有分歧'), [], '没有这一节也表示不辩');
  // 页面把站点自己的追问粘在回答末尾，读回来成了「无你喜欢这种回复风格吗？」。
  // 这不是辩题；按行拆会当成一条，白跑一场辩论。
  assert.deepEqual(parseTopics('【辩题】无你喜欢这种回复风格吗？'), [], '「无」后面跟着站点追问也不辩');
  // 真正的「无X」构词不能一起误杀。
  assert.deepEqual(
    parseTopics('【辩题】无服务器架构是否比传统部署更适合小团队？'),
    ['无服务器架构是否比传统部署更适合小团队？']
  );
});

// ---------------------------------------------------------------------------
// 主导人写结论时用「观点A/B/C」，不写站点名字
// ---------------------------------------------------------------------------

test('提示词用观点A/B标来源，不写站点名字', () => {
  const answers = [
    { channelId: 'kimi', label: 'Kimi', text: '金鱼记忆只有七秒是谣言。' },
    { channelId: 'chatgpt', label: 'ChatGPT', text: '金鱼记忆远不止七秒。' }
  ];
  const prompt = buildLeadSummaryQuestion('金鱼记忆只有七秒吗？', answers);
  assert.ok(prompt.includes('观点A：'), '第一份叫观点A');
  assert.ok(prompt.includes('观点B：'), '第二份叫观点B');
  assert.ok(!prompt.includes('【来源1】'), '不再出现编号');
  assert.ok(!prompt.includes('【Kimi】'), '也不出现带括号的站点名');

  const inline = inlineLeadInstructions('q', answers);
  assert.ok(inline.includes('观点A：'));
  assert.ok(inline.includes('不要加括号'), '提示词要求结论里也不加括号');
  assert.deepEqual(sourceTags(answers), ['观点A', '观点B']);
});

test('结论里残留的编号、站点名换回观点标签', () => {
  const answers = [
    { channelId: 'kimi', label: 'Kimi', text: '' },
    { channelId: 'chatgpt', label: 'ChatGPT', text: '' }
  ];
  // 真机原文（网页主导写出来的）：编号和名字都写了。
  assert.equal(
    rewriteSourceRefs('【分歧】来源2介绍的是呼吸作用，不是光合作用。【存疑】【来源2】ChatGPT 显然答非所问。', answers),
    '【分歧】观点B介绍的是呼吸作用，不是光合作用。【存疑】观点B 显然答非所问。'
  );
  assert.equal(rewriteSourceRefs('来源1 说可以用。', answers), '观点A 说可以用。');
  // 站点名字套方括号的也收成标签，不留括号。
  assert.equal(rewriteSourceRefs('【Kimi】说金鱼记忆不止七秒。', answers), '观点A说金鱼记忆不止七秒。');
  assert.equal(rewriteSourceRefs('【观点A】说可以。', answers), '观点A说可以。');
  // 越界的编号没有对应的人，原样留着，不要换成空字符串。
  assert.equal(rewriteSourceRefs('来源9 说了什么？', answers), '来源9 说了什么？');
  // 真答案里本来就有「来源」两个字的不动。
  assert.equal(rewriteSourceRefs('数据来源：一份公开报告。', answers), '数据来源：一份公开报告。');
});

// ---------------------------------------------------------------------------
// 一轮只留一套结论：主导人写了汇总，规则版的「分歧/共识/覆盖缺口」不再并列
// ---------------------------------------------------------------------------

test('主导人给了汇总后，规则版的分歧/共识/缺口不再挂到同一张卡上', async () => {
  // 这两句在规则引擎里确实会被判成 contradicts（见 check-fusion），所以「清空」
  // 这件事是可验证的，不是因为本来就空。
  const channels = [
    fakeChannel('a', async () => answer('这个接口提供了多线程安全保证，可以放心并发调用。')),
    fakeChannel('b', async () => answer('这个接口没有提供多线程安全保证，不能并发调用。'))
  ];
  const { runner, store } = execRunner(channels, {
    fusionEnabled: true,
    poolFor: () => execPool(channels, { local: () => SUMMARY_REPLY }),
    executorIdsFor: () => new Set(['local']),
    agentSource: id => (id === 'local' ? 'local' : undefined)
  });
  const conversation = await runner.start({ text: '帮我研究一下这个接口能不能并发调用', executionConfig: { executionMode: 'local' } });
  await settle(runner, conversation.conversationId);

  const synthesis = store.listMessages(conversation.conversationId).find(message => message.synthesis)?.synthesis;
  assert.equal(synthesis?.recommendation, SUMMARY_REPLY);
  assert.equal(synthesis?.leadSummary, true, '这张卡的内容由主导人给');
  assert.equal(synthesis?.fusion?.leadAgentId, 'local');
  assert.deepEqual(synthesis?.disputed, [], '主导人说过【分歧】没有，就不该再列「分歧（n）」');
  assert.deepEqual(synthesis?.consensus, []);
  assert.deepEqual(synthesis?.gap ?? synthesis?.gaps, []);
  assert.deepEqual(synthesis?.overlap, []);
  assert.equal(synthesis?.degraded, false, '主导人给了结论，就不是「未形成共识」');
});

test('主导人没成时，规则版综合还在（兜底不能被一起清掉）', async () => {
  const channels = [
    fakeChannel('a', async () => answer('这个接口提供了多线程安全保证，可以放心并发调用。')),
    fakeChannel('b', async () => answer('这个接口没有提供多线程安全保证，不能并发调用。'))
  ];
  const { runner, store } = execRunner(channels, {
    fusionEnabled: true,
    poolFor: () => execPool(channels, { local: () => { throw new Error('模型没起来'); } }),
    executorIdsFor: () => new Set(['local']),
    agentSource: id => (id === 'local' ? 'local' : undefined)
  });
  const conversation = await runner.start({ text: '帮我研究一下这个接口能不能并发调用', executionConfig: { executionMode: 'local' } });
  await settle(runner, conversation.conversationId);

  const synthesis = store.listMessages(conversation.conversationId).find(message => message.synthesis)?.synthesis;
  assert.equal(synthesis?.leadSummary ?? false, false, '没成就不算主导人结论');
  assert.equal(synthesis?.fusion?.leadAgentId, undefined, '没成就不记主导人');
  assert.ok((synthesis?.disputed?.length ?? 0) > 0, '规则版分歧保留');
});

// ---------------------------------------------------------------------------
// V2.1：双工作空间接进会话链路。
//
// 老行为是底线：`start({text})` 不带 workspaceMode 时，一个字节都不能变。
// 新分支全部由显式 `workspaceMode: 'engineering'` 触发。
// ---------------------------------------------------------------------------

const v21Root = mkdtempSync(join(tmpdir(), 'tf-v21-runner-'));
mkdirSync(join(v21Root, 'src'), { recursive: true });
writeFileSync(join(v21Root, 'src', 'index.ts'), 'export const virtualThread = 1;\n');
after(() => rmSync(v21Root, { recursive: true, force: true }));

test('V2.1：不带 workspaceMode 的旧调用仍然是旧会话', async () => {
  const channels = execChannels();
  const { runner, store } = execRunner(channels);
  const conversation = await runner.start({ text: '什么是连接池' });
  assert.equal(conversation.workspaceMode, undefined);
  assert.equal(conversation.engineeringEvidence?.length ?? 0, 0, '旧调用不携带工程证据');
  assert.equal(conversation.intent, 'answer');
  await settle(runner, conversation.conversationId);
  assert.ok(store.listMessages(conversation.conversationId).some(message => message.role === 'channel'));
});

test('V2.1：工程空间没选项目，停下来问，不触发任何模型调用', async () => {
  const asked = [];
  const channels = execChannels().map(channel => ({
    ...channel,
    ask: async input => { asked.push(input.question); return channel.ask(input); }
  }));
  const { runner, store } = execRunner(channels, {
    routeWithModel: async () => ({ kind: 'analysis', reason: '要读工程', readsProject: true, planIntent: null, planVersion: null })
  });
  const conversation = await runner.start({
    text: '分析当前项目结构', workspaceMode: 'engineering'
  });
  assert.equal(conversation.status, 'awaiting_user');
  assert.equal(conversation.routing?.needsProject, true);
  assert.equal(asked.length, 0);
  assert.ok(store.listMessages(conversation.conversationId).some(
    message => message.role === 'system' && message.text.includes('选择项目')
  ));
});

test('V2.1：工程分析真的读文件，第一手网页提问仍是用户原话', async () => {
  const questions = [];
  const asked = [];
  const channels = [
    fakeChannel('a', async input => { asked.push(input); questions.push(input.question); return answer('a 的回答'); }),
    fakeChannel('b', async input => { asked.push(input); questions.push(input.question); return answer('b 的回答'); })
  ];
  const { runner, store } = execRunner(channels, {
    routeWithModel: async () => ({ kind: 'analysis', reason: '要读工程', readsProject: true, planIntent: null, planVersion: null })
  });
  const text = '分析当前项目结构里的 virtualThread';
  const conversation = await runner.start({
    text, workspaceMode: 'engineering', workspaceRoot: v21Root
  });
  await settle(runner, conversation.conversationId);

  assert.equal(conversation.routing?.taskKind, 'engineering_analysis');
  assert.ok((conversation.engineeringEvidence?.length ?? 0) > 0, '证据要落到会话上');
  assert.ok(conversation.engineeringEvidence?.some(item => item.path === 'src/index.ts'));
  assert.equal(questions.length, 1, '工程分析只选一个回答源，不进多模型编排');
  assert.ok(questions[0].includes(text), '分析问题保留用户原话');
  assert.ok(questions[0].includes('【工程证据'), '按需读取的工程证据直接进入分析问答');
  assert.equal(asked[0].memory?.projectId, projectIdFor(realpathSync(v21Root)),
    '真正读工程的分析才带项目记忆范围');
  const system = store.listMessages(conversation.conversationId)
    .filter(message => message.role === 'system').map(message => message.text).join('\n');
  assert.doesNotMatch(system, /已读取工程目录/, '证据由证据卡展示，不再每轮贴扫描摘要');
});

// 真机第一轮就踩到：结构分析在 scanProject 里算出来了，却只把 evidence 交给
// 汇总，analysis 直接丢掉——主导人看到的还是零散几行，符号索引和调用点白算。
test('V2.1：结构关系跟着证据一起进主导人材料，不是算完就丢', async () => {
  const questions = [];
  const channels = [
    fakeChannel('a', async input => { questions.push(input.question); return answer('a 的回答'); }),
    fakeChannel('b', async input => { questions.push(input.question); return answer('b 的回答'); })
  ];
  const { runner } = execRunner(channels, {
    routeWithModel: async () => ({ kind: 'analysis', reason: '要读工程', readsProject: true, planIntent: null, planVersion: null })
  });
  const conversation = await runner.start({
    text: '分析当前项目结构，并说明谁调用了 virtualThread',
    workspaceMode: 'engineering',
    workspaceRoot: v21Root
  });
  await settle(runner, conversation.conversationId);

  assert.ok(conversation.engineeringAnalysis, '结构分析要落到会话上，汇总才能引用');
  assert.match(conversation.engineeringAnalysis, /【结构概览】/);
  assert.equal(questions.length, 1, '工程分析直接回答，不再额外汇总');
  assert.ok(questions[0].includes('分析当前项目结构，并说明谁调用了 virtualThread'));
  assert.ok(questions[0].includes('【结构概览】'), '结构关系直接进入分析问答');
});

test('工程空间即使 collaborationMode=active 也不走另一条协作执行链', async () => {
  let active = 0;
  const { runner } = makeRunner([fakeChannel('a', () => answer('结构分析结果。'))], {
    deps: {
      collaborationMode: () => 'active',
      activeRunner: async () => {
        active += 1;
        return { content: '不该走到这里', answers: [] };
      }
    }
  });
  const started = await runner.start({
    text: '分析当前项目结构', workspaceMode: 'engineering', workspaceRoot: v21Root
  });
  await settle(runner, started.conversationId);
  assert.equal(active, 0, '工程任务必须留给 AgentOrchestrator，不能进 Collaboration 执行入口');
});

test('V2.1：工程实施交去出计划，识别结果和项目一起存下来', async () => {
  let handed = null;
  const { runner } = makeRunner(execChannels(), {
    submitWorkspace: async input => { handed = input; return { taskId: 'task-v21' }; },
    deps: {
      routeWithModel: async () => ({ kind: 'execution', reason: '要实现功能', readsProject: true, planIntent: null, planVersion: null })
    }
  });
  const conversation = await runner.start({
    text: '实现一个功能', workspaceMode: 'engineering', workspaceRoot: v21Root,
    skillIds: ['skill-test']
  });
  assert.equal(conversation.taskId, 'task-v21');
  assert.equal(conversation.routing?.taskKind, 'engineering_execution');
  assert.equal(conversation.workspaceRoot, v21Root);
  assert.equal(handed.workspaceRoot, v21Root);
  assert.deepEqual(handed.skillIds, ['skill-test'], '任务输入框选用的技能必须交给任务入口');
});

test('本轮来源只覆盖这一轮，不写回会话配置，用户消息保留来源与引用', async () => {
  let handed = null;
  const { runner, store } = makeRunner(execChannels(), {
    submitWorkspace: async input => { handed = input; return { taskId: 'task-turn-source' }; },
    deps: {
      // 校验器在真实主进程里查全局启用与可用性；这里只验证来源被原样采用。
      validateTurnSource: async source => source
    }
  });
  const baseConfig = {
    executionMode: 'cloud',
    selectedCloudModels: ['base:model'],
    selectedCliAgents: [],
    selectedWebChannels: []
  };
  const conversation = await runner.start({
    text: '实现一个功能',
    workspaceMode: 'engineering',
    workspaceRoot: v21Root,
    executionConfig: baseConfig,
    taskKindOverride: 'execution',
    turnSource: { kind: 'cloud', id: 'other:model', label: 'Other' },
    references: [{ sourceLabel: 'A', text: 'A 的上一段回答' }]
  });
  assert.equal(conversation.taskId, 'task-turn-source');
  assert.equal(handed.executionConfig.selectedCloudModels[0], 'other:model');
  assert.equal(handed.executionConfig.leadAgentId, 'other:model');
  assert.equal(conversation.executionConfig.selectedCloudModels[0], 'base:model',
    '本轮来源不能写回会话配置');
  const user = store.listMessages(conversation.conversationId).find(message => message.role === 'user');
  assert.deepEqual(user.turnSource, { kind: 'cloud', id: 'other:model', label: 'Other' });
  assert.equal(user.references[0].text, 'A 的上一段回答');
});

test('来源失败时在对话正文留下可读的失败原因', async () => {
  const { runner, store } = makeRunner([
    fakeChannel('bad', async () => { throw new Error('页面崩了：找不到回答区'); })
  ]);
  const conversation = await runner.start({ text: '这一问会失败', workspaceMode: 'knowledge' });
  await settle(runner, conversation.conversationId);
  const failed = store.listMessages(conversation.conversationId).filter(message => message.role === 'system');
  assert.ok(failed.some(message => /本轮失败：[\s\S]*页面崩了：找不到回答区/.test(message.text)));
  assert.ok(failed.some(message => message.text.includes('来源：bad')));
});

test('切换会话后迟到回答归原会话，不写进当前对话', async () => {
  const channels = [
    fakeChannel('slow', async () => {
      await new Promise(resolve => setTimeout(resolve, 120));
      return answer('slow 的迟到回答');
    }),
    fakeChannel('fast', async () => answer('fast 的回答'))
  ];
  const poolFor = (config, base) => {
    const selection = selectParticipants(config, channels, []);
    return new ExecutionPool(base, [], selection.answerIds, selection.executorIds);
  };
  const { runner, store, events } = makeRunner(channels, {
    deps: {
      poolFor,
      // 这一轮点名了哪个网页源，就把它当作可直答的成员；否则默认名单会先挑到
      // 另一个通道，再被执行池以「这一轮不选它」拒绝。
      modelMembers: async config => {
        const id = config.leadAgentId ?? config.selectedWebChannels?.[0] ?? 'slow';
        return [{ agentId: id, label: id, kind: 'cloud', available: true }];
      }
    }
  });
  const first = await runner.start({
    text: '第一问',
    workspaceMode: 'knowledge',
    turnSource: { kind: 'web', id: 'slow', label: 'Slow' }
  });
  const second = await runner.start({
    text: '第二问',
    workspaceMode: 'knowledge',
    turnSource: { kind: 'web', id: 'fast', label: 'Fast' }
  });
  await settle(runner, first.conversationId);
  await settle(runner, second.conversationId);
  const answersOf = id =>
    store.listMessages(id).filter(message => message.role === 'channel' && message.channelId !== '__routing__');
  const firstMessages = answersOf(first.conversationId);
  const secondMessages = answersOf(second.conversationId);
  assert.deepEqual(firstMessages.map(message => message.text), ['slow 的迟到回答']);
  assert.deepEqual(secondMessages.map(message => message.text), ['fast 的回答']);
  assert.ok(events.some(event => event.type === 'message.added'
    && event.message?.conversationId === first.conversationId
    && event.message?.text === 'slow 的迟到回答'));
});

test('工程追问转交保留本轮网页勾选，不能丢回默认规划源', async () => {
  let handed = null;
  const { runner } = makeRunner(execChannels(), {
    submitWorkspace: async input => { handed = input; return { taskId: 'task-followup-web' }; }
  });
  const started = await runner.start({
    text: '分析当前项目结构', workspaceMode: 'engineering', workspaceRoot: v21Root,
    taskKindOverride: 'analysis', permissionPreset: 'read-only',
    executionConfig: { executionMode: 'web', leadAgentId: 'a', selectedWebChannels: ['a'], selectedCloudModels: [], selectedCliAgents: [] }
  });
  await settle(runner, started.conversationId);
  await runner.followup(started.conversationId, '实现一个功能', {
    executionMode: 'web', leadAgentId: 'a', selectedWebChannels: ['a'], selectedCloudModels: [], selectedCliAgents: []
  }, 'execution');
  assert.ok(handed, '追问判实施后必须转交');
  assert.equal(handed.permissionPreset, 'read-only');
  assert.deepEqual(handed.executionConfig?.selectedWebChannels, ['a']);
  assert.deepEqual(handed.executionConfig?.selectedCliAgents, []);
});

test('V2.1：没有动词的普通问题自己驱动成只读问答，不默认进高权限执行', async () => {
  // 2026-11-15 用户裁决：「应该跟云端模型一样，可以自己驱动的」——
  // 没有改动词就不会写文件，普通问答按只读分析直接跑；真正要拦的是
  // 只读词与改动词同时出现的冲突线（见 check-workspace.mjs）。
  const { runner } = makeRunner(execChannels());
  const conversation = await runner.start({
    text: '嗯……这个怎么说', workspaceMode: 'engineering', workspaceRoot: v21Root
  });
  assert.equal(conversation.status, 'thinking');
  assert.equal(conversation.routing?.taskKind, 'answer');
  assert.notEqual(conversation.routing?.engineeringKind, 'execution');
});

test('工程普通问答按日常问答，首轮与追问都冻结项目记忆范围', async () => {
  const asked = [];
  let routed = 0;
  const channels = [
    fakeChannel('a', async input => { asked.push(input); return answer('a 的回答'); }),
    fakeChannel('b', async input => { asked.push(input); return answer('b 的回答'); })
  ];
  const { runner } = makeRunner(channels, {
    deps: {
      routeWithModel: async () => { routed += 1; return { kind: 'analysis', reason: '通用写作', readsProject: false }; },
      modelMembers: async () => [{ agentId: 'a', label: 'A', kind: 'cloud', available: true }]
    }
  });
  const started = await runner.start({
    text: '帮我写一首唐诗', workspaceMode: 'engineering', workspaceRoot: v21Root,
    executionConfig: { executionMode: 'cloud' }
  });
  await settle(runner, started.conversationId);
  assert.equal(started.routing?.taskKind, 'answer');
  assert.equal(started.taskId, undefined, '普通问答不创建工程任务');
  assert.equal(routed, 1, '首问先由模型判定');
  assert.equal(asked.length, 1, '普通问答只选一个回答源，不进多模型编排');
  assert.deepEqual(started.modelRoute?.answerers, ['a'], '界面只能记录实际选中的回答源');
  assert.equal(started.modelRoute?.estimatedCalls, 1);
  assert.match(started.modelRoute?.reason ?? '', /单源直答/);
  assert.doesNotMatch(started.modelRoute?.reason ?? '', /2 位|各自回答/);
  const projectId = projectIdFor(realpathSync(v21Root));
  assert.ok(asked.every(item => item.memory?.projectId === projectId),
    '普通问答仍携带冻结的项目记忆范围');

  asked.length = 0;
  await runner.followup(started.conversationId, '再写一首', { executionMode: 'cloud' });
  await waitFor(() => asked.length === 1);
  await settle(runner, started.conversationId);
  assert.equal(routed, 2, '追问也必须由模型判定');
  assert.equal(asked.length, 1, '追问仍只选一个回答源');
  assert.ok(asked.every(item => item.memory?.projectId === projectId),
    '追问普通问答沿用同一项目记忆范围');
  assert.ok(asked.some(item => item.memory?.injectionPoint === 'master-agent'), '追问回答也要带记忆范围');
});

test('工程空间无需目录的普通问答也展示模型判定', async () => {
  const asked = [];
  const { runner, store } = makeRunner([
    fakeChannel('a', async input => { asked.push(input); return answer('普通回答'); })
  ], {
    deps: {
      routeWithModel: async () => ({ kind: 'analysis', reason: '通用写作', readsProject: false }),
      modelMembers: async () => [{ agentId: 'a', label: 'A', kind: 'cloud', available: true }]
    }
  });
  const started = await runner.start({
    text: '帮我写一首唐诗', workspaceMode: 'engineering',
    executionConfig: { executionMode: 'cloud' }
  });
  await settle(runner, started.conversationId);
  assert.equal(started.routing?.taskKind, 'answer');
  assert.equal(started.routing?.needsProject, false);
  assert.equal(started.status, 'answered');
  assert.equal(asked.length, 1);
  assert.ok(store.listMessages(started.conversationId).some(message => message.channelId === '__routing__'),
    '普通问答应展示实际模型判定');
});

test('旧知识会话显式分析：无需项目，按工程只读分析回答', async () => {
  let submitted = 0;
  const asked = [];
  const { runner } = makeRunner([
    fakeChannel('a', async input => { asked.push(input); return answer('Redis 连接数按场景配置'); })
  ], {
    deps: {
      routeWithModel: async () => { throw new Error('显式模式不应调用路由模型'); },
      submitWorkspace: async () => { submitted += 1; throw new Error('分析不得交 Planner'); }
    }
  });
  const started = await runner.start({
    text: '研究一下 Redis 连接数',
    workspaceMode: 'knowledge',
    taskKindOverride: 'analysis'
  });
  const done = await settle(runner, started.conversationId);
  assert.equal(done.routing?.taskKind, 'engineering_analysis');
  assert.equal(done.routing?.source, 'user_selected');
  assert.equal(done.deliverable, 'answer');
  assert.equal(done.status, 'answered');
  assert.equal(submitted, 0, '显式分析不得建任务');
  assert.equal(asked.length >= 1, true, '仍要通过真实通道回答');
});

const CONVERSATION_PLAN = JSON.stringify({
  goal: '接入 Redis 连接池',
  scope: '只读分析配置与初始化代码，给出实施步骤，不改文件',
  steps: [
    {
      id: '1',
      title: '定位配置入口',
      dependsOn: [],
      changeTargets: [],
      verification: ['确认配置读取路径']
    },
    {
      id: '2',
      title: '设计连接池参数',
      dependsOn: ['1'],
      changeTargets: [],
      verification: ['参数与现有上限不冲突']
    }
  ],
  risks: ['连接数上限'],
  acceptance: ['计划可核对且未执行'],
  rollback: ['不改代码，无需回退']
});

test('计划模式：只生成会话计划，不建任务、不写项目、不把 JSON 流进聊天', async () => {
  let submitted = 0;
  const asked = [];
  const targetFile = join(v21Root, 'src', 'index.ts');
  const before = readFileSync(targetFile, 'utf8');
  const { runner, events, store } = makeRunner([
    fakeChannel('a', input => {
      asked.push(input.question);
      return answer(CONVERSATION_PLAN);
    })
  ], {
    deps: {
      modelMembers: async () => [{ agentId: 'a', label: 'A', kind: 'cloud', available: true }],
      submitWorkspace: async () => { submitted += 1; return { taskId: 'plan-must-not-create-task' }; }
    }
  });

  const started = await runner.start({
    text: '先给一个接入 Redis 连接池的计划，不要改代码',
    workspaceMode: 'engineering',
    workspaceRoot: v21Root,
    taskKindOverride: 'plan',
    executionConfig: { executionMode: 'cloud' }
  });
  const done = await settle(runner, started.conversationId);

  assert.equal(done.routing?.taskKind, 'plan');
  assert.equal(done.routing?.source, 'user_selected');
  assert.equal(done.deliverable, 'plan');
  assert.equal(done.taskId, undefined, '计划模式不得创建任务');
  assert.equal(submitted, 0, '计划模式不得调用 submitWorkspace');
  assert.equal(done.plan?.status, 'ready');
  assert.equal(done.plan?.version, 1);
  assert.equal(done.plan?.steps.length, 2);
  assert.equal(done.plan?.raw, undefined, '解析成功时不把原始 JSON 当计划正文');
  assert.equal(asked.length, 1);
  assert.match(asked[0], /只生成计划/);
  assert.match(asked[0], /接入 Redis 连接池/);
  assert.match(asked[0], /"steps"/);
  assert.ok((done.engineeringEvidence?.length ?? 0) > 0, '计划模式允许只读扫描工程');
  assert.equal(readFileSync(targetFile, 'utf8'), before, '计划模式零项目写入');
  assert.ok(events.some(event => event.type === 'plan.artifact.started'));
  assert.ok(events.some(event => event.type === 'plan.artifact.ready'));
  assert.ok(!events.some(event => event.type === 'answer.delta' && event.channelId === 'a'),
    '原始计划 JSON 不应按普通回答流式显示');
  const messages = store.listMessages(started.conversationId);
  assert.ok(!messages.some(message => message.role === 'channel' && message.text.includes('"steps"')),
    '原始计划 JSON 不应落成聊天消息');
  assert.ok(messages.some(message => message.role === 'system' && message.text.includes('计划 v1')));
  assert.ok(messages.some(message => message.role === 'system' && message.text.includes('尚未实施')));
});

test('旧知识会话追问也能显式只做计划', async () => {
  const asked = [];
  const { runner } = makeRunner([
    fakeChannel('a', input => {
      asked.push(input.question);
      return answer(asked.length === 1 ? '先直接回答上一问。' : CONVERSATION_PLAN);
    })
  ]);

  const started = await runner.start({ text: '你好' });
  await settle(runner, started.conversationId);
  await runner.followup(started.conversationId, '先给我一个接入 Redis 的计划', undefined, 'plan');
  await waitFor(() => asked.length >= 2);
  const done = await settle(runner, started.conversationId);

  assert.equal(done.routing?.taskKind, 'plan');
  assert.equal(done.deliverable, 'plan');
  assert.equal(done.plan?.status, 'ready');
  assert.equal(done.taskId, undefined);
});

test('计划解析失败保留原始输出和错误，不建任务、不自动改成实施', async () => {
  const raw = '先做这一步，再做那一步。';
  let submitted = 0;
  const { runner } = makeRunner([
    fakeChannel('a', () => answer(raw))
  ], {
    deps: {
      submitWorkspace: async () => { submitted += 1; return { taskId: 'must-not-exist' }; }
    }
  });

  const started = await runner.start({
    text: '先给一个接入 Redis 连接池的计划',
    workspaceMode: 'engineering',
    taskKindOverride: 'plan',
    executionConfig: { executionMode: 'web' }
  });
  const done = await settle(runner, started.conversationId);

  assert.equal(done.plan?.status, 'failed');
  assert.equal(done.plan?.raw, raw, '失败时保留模型原始输出');
  assert.match(done.plan?.error ?? '', /计划 JSON|没有可执行/);
  assert.equal(done.taskId, undefined);
  assert.equal(submitted, 0, '计划失败不能自动改成实施');
  assert.equal(done.status, 'answered', '失败也是这一轮的明确收口，不是挂起');
});

test('重出计划升版本，旧版进历史并标 superseded', async () => {
  const asked = [];
  const second = JSON.parse(CONVERSATION_PLAN);
  second.goal = '接入 Redis 连接池（第二版）';
  second.steps.push({
    id: '3',
    title: '补充回滚检查',
    dependsOn: ['2'],
    changeTargets: [],
    verification: ['回滚步骤可执行']
  });
  const { runner, events } = makeRunner([
    fakeChannel('a', input => {
      asked.push(input.question);
      return answer(asked.length === 1 ? CONVERSATION_PLAN : JSON.stringify(second));
    })
  ]);

  const started = await runner.start({
    text: '先给一个接入 Redis 连接池的计划',
    workspaceMode: 'engineering',
    taskKindOverride: 'plan',
    executionConfig: { executionMode: 'web' }
  });
  const first = await settle(runner, started.conversationId);
  const firstId = first.plan?.planId;

  await runner.followup(started.conversationId, '在这个计划上再补一版', undefined, 'plan');
  await waitFor(() => asked.length >= 2);
  const done = await settle(runner, started.conversationId);

  assert.equal(done.plan?.version, 2);
  assert.notEqual(done.plan?.planId, firstId);
  assert.equal(done.plan?.steps.length, 3);
  assert.equal(done.planHistory?.length, 1);
  assert.equal(done.planHistory?.[0]?.status, 'superseded');
  assert.equal(done.planHistory?.[0]?.supersededBy, done.plan?.planId);
  assert.ok(events.some(event =>
    event.type === 'plan.artifact.superseded' &&
    event.planId === firstId &&
    event.supersededBy === done.plan?.planId
  ));
});

test('统一入口：知识研究问题直接回答后也回填 analysis.sources', async () => {
  const { runner } = makeRunner([
    fakeChannel('a', async () => answer('Redis 连接数按场景配置'))
  ], {
    deps: {
      routeWithModel: async () => ({ kind: 'analysis', reason: '无需工程目录', readsProject: false }),
      modelMembers: async () => [{ agentId: 'a', label: 'A', kind: 'cloud', available: true }]
    }
  });
  const started = await runner.start({
    text: '研究一下 Redis 连接数的常见做法',
    workspaceMode: 'engineering',
    executionConfig: { executionMode: 'cloud' }
  });
  const done = await settle(runner, started.conversationId);
  assert.equal(done.intent, 'research');
  assert.equal(done.analysis?.needed, true);
  assert.deepEqual(done.analysis?.sources, ['channel:a'], '直答也要回填真实来源');
});

test('旧知识会话显式实施：没有项目先停下要目录，不静默进 Runtime', async () => {
  let submitted = 0;
  const { runner, store } = makeRunner([], {
    deps: {
      submitWorkspace: async () => { submitted += 1; return { taskId: 'x' }; }
    }
  });
  const started = await runner.start({
    text: '把这段配置改成连接池',
    workspaceMode: 'knowledge',
    taskKindOverride: 'execution'
  });
  assert.equal(started.status, 'awaiting_user');
  assert.equal(submitted, 0, '没选项目不得交 Planner');
  assert.ok(store.listMessages(started.conversationId).some(
    message => message.role === 'system' && message.text.includes('选择项目')
  ));
});

test('研究问答首轮开新会话，追问回原会话且不重置', async () => {
  const asked = [];
  const restored = [];
  let prepared = 0;
  const { runner, registry } = makeRunner([
    fakeChannel('a', input => {
      asked.push(input.stage);
      return { ...answer('网页回答'), threadUrl: 'https://chatgpt.com/c/research-thread' };
    })
  ], {
    deps: {
      prepareWebViews: async () => { prepared += 1; },
      restoreThreads: async threads => {
        restored.push(threads);
        return { restored: Object.keys(threads), failed: [] };
      }
    }
  });
  const started = await runner.start({
    text: '帮我研究一下这首诗的背景',
    executionConfig: { executionMode: 'hybrid', selectedWebChannels: ['a'] }
  });
  await settle(runner, started.conversationId);
  assert.equal(prepared, 1, '研究问答需要网页视图');
  assert.deepEqual(registry.resets, ['a'], '首轮不能把问题发进网页原有无关会话');
  assert.deepEqual(asked, ['initial']);

  await runner.followup(started.conversationId, '继续研究一下它的作者', {
    executionMode: 'hybrid', selectedWebChannels: ['a']
  });
  await waitFor(() => asked.length === 2);
  await settle(runner, started.conversationId);
  assert.equal(prepared, 2);
  assert.deepEqual(registry.resets, ['a'], '追问回到原会话后不能再次重置');
  assert.deepEqual(asked, ['initial', 'followup']);
  assert.deepEqual(restored, [{ a: 'https://chatgpt.com/c/research-thread' }]);
});

test('工程普通问答显式清空网页勾选时不得回退到全部网页', async () => {
  let prepared = 0;
  const asked = [];
  const { runner, registry } = makeRunner([
    fakeChannel('a', input => { asked.push(input); return answer('不应该被问'); })
  ], {
    deps: {
      prepareWebViews: async () => { prepared += 1; },
      modelMembers: async () => []
    }
  });
  const started = await runner.start({
    text: '帮我写一首唐诗', workspaceMode: 'engineering',
    executionConfig: { executionMode: 'web', selectedWebChannels: [] }
  });
  const done = await settle(runner, started.conversationId);
  assert.equal(done.status, 'failed');
  assert.match(done.error ?? '', /没有可用的回答源/);
  assert.equal(asked.length, 0);
  assert.equal(registry.resets.length, 0);
  assert.equal(prepared, 0, '明确一个网页都不选时不应准备视图');
});

test('工程分析后再追问普通问答会清空旧工程证据卡', async () => {
  const asked = [];
  const { runner } = makeRunner([
    fakeChannel('a', async input => { asked.push(input); return answer('分析回答'); })
  ], {
    deps: {
      routeWithModel: async () => ({ kind: 'analysis', reason: '无需工程目录', readsProject: false }),
      modelMembers: async () => [{ agentId: 'a', label: 'A', kind: 'cloud', available: true }]
    }
  });
  const started = await runner.start({
    text: '分析这个项目的架构', workspaceMode: 'engineering', workspaceRoot: v21Root,
    taskKindOverride: 'analysis', executionConfig: { executionMode: 'cloud' }
  });
  await settle(runner, started.conversationId);
  assert.ok((started.engineeringEvidence?.length ?? 0) > 0);

  asked.length = 0;
  await runner.followup(started.conversationId, '再写一首唐诗', { executionMode: 'cloud' });
  await waitFor(() => asked.length === 1);
  await settle(runner, started.conversationId);
  assert.equal(started.routing?.taskKind, 'answer');
  assert.equal(started.engineeringEvidence, undefined);
  assert.equal(started.engineeringAnalysis, undefined);
  assert.equal(started.engineeringFileStats, undefined);
});

test('追问转交把前序分析和会话 id 作为数据交给工程任务', async () => {
  let handed = null;
  const priorText = '前序结论：src/index.ts 缺少空值检查';
  const { runner } = makeRunner([
    fakeChannel('a', input => answer(input.question.includes('架构') ? priorText : '按前序分析修复'))
  ], {
    submitWorkspace: async input => { handed = input; return { taskId: 'task-prior-facts' }; }
  });
  const started = await runner.start({
    text: '分析这个项目的架构',
    workspaceMode: 'engineering', workspaceRoot: v21Root,
    taskKindOverride: 'analysis',
    executionConfig: { executionMode: 'web', selectedWebChannels: ['a'] }
  });
  await settle(runner, started.conversationId);
  assert.ok(runner.messages(started.conversationId).some(message => message.text?.includes(priorText)), '前序分析要真实存在');

  await runner.followup(started.conversationId, '按刚才的分析修复', {
    executionMode: 'web', selectedWebChannels: ['a']
  }, 'execution');
  assert.ok(handed, '追问判实施必须转交');
  assert.equal(handed.conversationId, started.conversationId, '任务要带回会话 id，trace/记忆桥接才找得到');
  assert.ok(handed.sourceFacts?.some(fact => fact.includes(priorText)), '前序分析要作为数据随转交，不是写进 role/话术');
  assert.ok(handed.sourceFacts?.some(fact => fact.includes('src/index.ts')), '工程证据路径要随转交');
});

test('追问期间会话先落中间态，不再显示空闲', async () => {
  const { runner } = makeRunner([fakeChannel('a', () => answer('回答'))]);
  const started = await runner.start({ text: '什么是连接池' });
  await settle(runner, started.conversationId);
  const pending = runner.followup(started.conversationId, '再问一句');
  const immediate = runner.get(started.conversationId);
  assert.equal(immediate.status, 'thinking', '追问已受理但回答未落库时必须是进行中');
  await pending;
  await settle(runner, started.conversationId);
});

test('遗留工程会话没有项目目录时，明确实施追问先要用户选项目', async () => {
  const { runner } = makeRunner([fakeChannel('a', () => answer('x'))], {
    deps: {
      routeWithModel: async () => ({ kind: 'analysis', reason: '要读工程', readsProject: true, planIntent: null, planVersion: null })
    }
  });
  const started = await runner.start({
    text: '分析这个项目的架构', workspaceMode: 'engineering'
  });
  assert.equal(started.status, 'awaiting_user', '没有项目目录时首问就该拦下');
  const followed = await runner.followup(started.conversationId, '按刚才的分析修复', {}, 'execution');
  assert.equal(followed.status, 'awaiting_user');
  assert.ok(!followed.taskId, '脏数据下不能把实施追问送进旧研究链');
});

test('V2.1：用户手动改判优先于规则', async () => {
  const { runner } = makeRunner(execChannels());
  const conversation = await runner.start({
    text: '实现一个功能', workspaceMode: 'engineering', workspaceRoot: v21Root,
    taskKindOverride: 'analysis'
  });
  assert.equal(conversation.routing?.taskKind, 'engineering_analysis');
  assert.equal(conversation.routing?.source, 'user_selected');
});

test('用户明确关闭辩论时不再发起交锋', async () => {
  const channels = execChannels();
  const seen = [];
  let debateCalls = 0;
  const { runner, store } = execRunner(channels, {
    fusionEnabled: true,
    poolFor: () => execPool(channels, {
      local: task => { seen.push(task.question); return '【结论】好\n【一致】有\n【分歧】两种做法冲突吗？\n【存疑】没有\n【辩题】哪种做法更好？'; }
    }),
    executorIdsFor: () => new Set(['local']),
    agentSource: id => (id === 'local' ? 'local' : undefined),
    runDebate: async () => { debateCalls += 1; return { debateId: 'd', rounds: [], status: 'stopped' }; }
  });
  const conversation = await runner.start({
    text: '帮我研究一下这个问题',
    executionConfig: { executionMode: 'local', debateMode: 'off' }
  });
  await settle(runner, conversation.conversationId);
  assert.equal(debateCalls, 0, 'off 是用户明确关闭，不能再替他发起辩论');
  assert.equal(seen.length, 1, '仍做一次汇总');
  const system = store.listMessages(conversation.conversationId)
    .filter(message => message.role === 'system').map(message => message.text).join('\n');
  assert.doesNotMatch(system, /关闭了辩论/);
});

test('工程普通问答网页档只借用显式勾选的 CLI，不碰未选网页', async () => {
  const asked = [];
  let prepared = 0;
  const { runner, registry } = makeRunner([
    fakeChannel('web', () => { throw new Error('未选中的网页不能被问'); }),
    fakeChannel('cli:qoder', input => {
      asked.push(input.stage);
      return answer('CLI 回答');
    })
  ], {
    deps: {
      modelMembers: async () => [
        { agentId: 'cli:qoder', label: 'Qoder', kind: 'cloud', available: true, cli: true }
      ],
      prepareWebViews: async () => { prepared += 1; }
    }
  });
  const started = await runner.start({
    text: '帮我写一首唐诗', workspaceMode: 'engineering',
    executionConfig: {
      executionMode: 'web', selectedWebChannels: [], selectedCliAgents: ['cli:qoder']
    }
  });
  await settle(runner, started.conversationId);
  assert.equal(started.status, 'answered');
  assert.deepEqual(asked, ['initial']);
  assert.equal(registry.resets.length, 0);
  assert.equal(prepared, 0, '网页没参与时不应准备视图');
  assert.deepEqual(started.modelRoute?.answerers, ['cli:qoder']);
  assert.match(started.modelRoute?.reason ?? '', /单源直答/);
});

test('工程空间显式网页提取在直达回答前抓正文，并把正文作为数据交给模型', async () => {
  const url = 'https://example.com/article';
  const asked = [];
  let fetched = 0;
  const { runner } = makeRunner([
    fakeChannel('a', input => { asked.push(input); return answer('提取回答'); })
  ], {
    deps: {
      routeWithModel: async () => ({ kind: 'analysis', reason: '无需工程目录', readsProject: false }),
      modelMembers: async () => [{ agentId: 'a', label: 'A', kind: 'cloud', available: true }],
      fetchPage: async target => {
        fetched += 1;
        assert.equal(target, url);
        return {
          url,
          title: '页面标题',
          text: '页面正文证据',
          chars: 6,
          sha256: 'abc123',
          fetchedAt: Date.now(),
          status: 200,
          notes: []
        };
      }
    }
  });
  const started = await runner.start({
    text: `总结这个网页 ${url}`, workspaceMode: 'engineering',
    executionConfig: { executionMode: 'cloud', selectedCloudModels: ['a'] }
  });
  const done = await settle(runner, started.conversationId);
  assert.equal(done.intent, 'extract');
  assert.equal(done.extractUrl, url);
  assert.equal(fetched, 1, '直达分支前必须真的抓取正文');
  assert.ok(done.pageEvidence, '正文必须真的抓到');
  assert.equal(asked.length, 1);
  assert.ok(asked[0].question.includes(`总结这个网页 ${url}`), '用户原话保留');
  assert.ok(asked[0].question.includes('【网页正文】页面标题'));
  assert.ok(asked[0].question.includes('页面正文证据'));
});

test('工程分析叠加网页提取时，工程证据与页面正文同时到达单源', async () => {
  const url = 'https://example.com/design';
  const asked = [];
  const { runner } = makeRunner([
    fakeChannel('a', input => { asked.push(input); return answer('合并分析回答'); })
  ], {
    deps: {
      modelMembers: async () => [{ agentId: 'a', label: 'A', kind: 'cloud', available: true }],
      fetchPage: async target => ({
        url: target,
        title: '设计说明',
        text: '页面正文里的设计约束',
        chars: 10,
        sha256: 'def456',
        fetchedAt: Date.now(),
        status: 200,
        notes: []
      })
    }
  });
  const started = await runner.start({
    text: `总结这个网页 ${url}，并分析当前项目的架构`,
    workspaceMode: 'engineering', workspaceRoot: v21Root,
    taskKindOverride: 'analysis',
    executionConfig: { executionMode: 'cloud' }
  });
  await settle(runner, started.conversationId);
  assert.equal(asked.length, 1);
  assert.ok(asked[0].question.includes(`总结这个网页 ${url}`));
  assert.ok(asked[0].question.includes('【网页正文】设计说明'));
  assert.ok(asked[0].question.includes('页面正文里的设计约束'));
  assert.ok(asked[0].question.includes('【工程证据'));
});

test('shadow 模式：普通问答不再误建影子计划', async () => {
  const plans = [];
  const { runner } = makeRunner(
    [
      fakeChannel('a', () => answer('这是回答 A。')),
      fakeChannel('b', () => answer('这是回答 B。'))
    ],
    {
      deps: {
        collaborationMode: () => 'shadow',
        onShadowPlan: input => plans.push(input)
      }
    }
  );
  const started = await runner.start({ text: '什么是连接池' });
  const done = await settle(runner, started.conversationId);
  assert.equal(done.status, 'answered');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(plans.length, 0, '普通问答只回答问题，不建影子 Goal/Plan');
});

test('active 模式：走注入的 activeRunner，落 channel + synthesis', async () => {
  let called = 0;
  const { runner } = makeRunner(
    [fakeChannel('a', () => answer('legacy')), fakeChannel('b', () => answer('legacy'))],
    {
      deps: {
        collaborationMode: () => 'active',
        activeRunner: async () => {
          called += 1;
          return {
            content: '协作引擎交付',
            stopReason: 'acceptance_satisfied',
            answers: [{ participantId: 'a', text: 'A 的观点' }]
          };
        }
      }
    }
  );
  const started = await runner.start({ text: '什么是连接池' });
  const done = await settle(runner, started.conversationId);
  assert.equal(called, 1);
  assert.equal(done.status, 'answered');
  const messages = runner.messages(started.conversationId);
  assert.ok(messages.some(m => m.role === 'channel' && m.text === 'A 的观点'));
  assert.ok(messages.some(m => m.role === 'synthesis' && m.text === '协作引擎交付'));
  assert.ok(messages.some(m => m.role === 'system' && m.text.includes('停止原因')));
});

test('云端问答：知识空间也不准备网页视图', async () => {
  // 真机：云端执行模式却跑 prepare-web-views，轨迹出现「网页视图」并卡住约 75s。
  let prepared = 0;
  const { runner } = makeRunner(
    [fakeChannel('cloud', () => answer('cloud-ok'))],
    {
      deps: {
        prepareWebViews: async () => {
          prepared += 1;
        }
      }
    }
  );
  const started = await runner.start({
    text: '编写一个go 的demo程序， 输出hello thinkfusion',
    executionConfig: { executionMode: 'cloud', selectedCloudModels: ['cloud'] }
  });
  await settle(runner, started.conversationId);
  assert.equal(prepared, 0, '云端主导不得 prepare-web-views');
  assert.equal(started.intent, 'answer');
});

test('混合档问答：才会准备网页视图', async () => {
  let prepared = 0;
  const { runner } = makeRunner(
    [fakeChannel('a', () => answer('web-ok'))],
    {
      deps: {
        prepareWebViews: async () => {
          prepared += 1;
        }
      }
    }
  );
  const started = await runner.start({
    text: '帮我研究一下这个问题',
    executionConfig: { executionMode: 'hybrid' }
  });
  await settle(runner, started.conversationId);
  assert.equal(prepared, 1, '只有网页主导 / 混合才应 prepare-web-views');
});

test('云端工程：必须先问模型分流，判实施才交 Planner', async () => {
  let submitted = null;
  let routed = 0;
  const { runner } = makeRunner(
    [fakeChannel('a', () => answer('不应该被问到'))],
    {
      deps: {
        expertiseFor: () => ({ system: ['技能A：先给最小可运行示例'], note: '' }),
        routeWithModel: async input => {
          routed += 1;
          assert.equal(input.executionMode, 'cloud');
          return { kind: 'execution', reason: '要落盘写文件' };
        },
        submitWorkspace: async input => {
          submitted = input;
          return { taskId: 'task-cloud' };
        }
      }
    }
  );
  const started = await runner.start({
    text: '分析这个仓库的目录结构并改 README',
    workspaceMode: 'engineering',
    workspaceRoot: '/tmp/project',
    executionConfig: { executionMode: 'cloud' }
  });
  const done = await settle(runner, started.conversationId);
  assert.equal(done.status, 'answered');
  assert.equal(routed, 1, '云端工程必须先跑模型分流');
  assert.equal(done.routing?.source, 'model');
  assert.equal(done.routing?.taskKind, 'engineering_execution');
  assert.ok(submitted, '模型判实施后才交 Planner');
  assert.deepEqual(submitted.expertise, ['技能A：先给最小可运行示例']);
});

test('云端工程：模型判分析则不交 Planner', async () => {
  let submitted = 0;
  let routed = 0;
  const { runner } = makeRunner(
    [fakeChannel('a', () => answer('只读说明'))],
    {
      deps: {
        routeWithModel: async () => {
          routed += 1;
          return { kind: 'analysis', reason: '项目架构分析', readsProject: true };
        },
        modelMembers: async () => [{ agentId: 'a', label: 'A', kind: 'cloud', available: true }],
        submitWorkspace: async () => {
          submitted += 1;
          return { taskId: 'nope' };
        }
      }
    }
  );
  const started = await runner.start({
    text: '分析这个项目的架构',
    workspaceMode: 'engineering',
    workspaceRoot: v21Root,
    executionConfig: { executionMode: 'cloud' }
  });
  await settle(runner, started.conversationId);
  assert.equal(routed, 1);
  assert.equal(submitted, 0, '分析分流不得交 Planner');
  assert.equal(started.routing?.taskKind, 'engineering_analysis');
  assert.equal(started.routing?.source, 'model');
});

test('云端工程：编写 hello world 由模型判实施后交 Planner', async () => {
  let submitted = null;
  let routed = 0;
  const { runner } = makeRunner(
    [fakeChannel('a', () => answer('不应该被问到'))],
    {
      deps: {
        routeWithModel: async () => {
          routed += 1;
          return { kind: 'execution', reason: '要新建 go 程序' };
        },
        submitWorkspace: async input => {
          submitted = input;
          return { taskId: 'task-hello' };
        }
      }
    }
  );
  const started = await runner.start({
    text: '编写一个hello world 的go 程序版本',
    workspaceMode: 'engineering',
    workspaceRoot: '/tmp/project',
    executionConfig: { executionMode: 'cloud' }
  });
  const done = await settle(runner, started.conversationId);
  assert.equal(done.status, 'answered');
  assert.equal(routed, 1);
  assert.ok(submitted, '写程序经模型分流后交 Planner');
  assert.match(submitted.prompt, /hello world/);
});

test('云端工程：显式「按分析」不问模型、不交 Planner', async () => {
  let submitted = 0;
  let routed = 0;
  const { runner } = makeRunner(
    [fakeChannel('a', () => answer('只读分析'))],
    {
      deps: {
        routeWithModel: async () => { routed += 1; return { kind: 'execution', reason: 'x' }; },
        submitWorkspace: async () => {
          submitted += 1;
          return { taskId: 'should-not' };
        }
      }
    }
  );
  const conversation = await runner.start({
    text: '实现一个功能',
    workspaceMode: 'engineering',
    workspaceRoot: '/tmp/project',
    taskKindOverride: 'analysis',
    executionConfig: { executionMode: 'cloud' }
  });
  assert.equal(routed, 0);
  assert.equal(submitted, 0);
  assert.equal(conversation.routing?.taskKind, 'engineering_analysis');
  assert.equal(conversation.routing?.source, 'user_selected');
});

test('源码守卫：禁止跳过云端分流直达 Planner', () => {
  const src = readFileSync(RUNNER_SRC, 'utf8');
  assert.doesNotMatch(src, /\bplannerFirst\b/, '不得再引入跳过分流的 plannerFirst');
  assert.match(src, /engineeringRouting/, '工程分流必须走 engineeringRouting');
  assert.match(src, /routeWithModel/, '云端/本地分流必须能问模型');
});


test('会话侧：辩题段写「无」时不得拿存疑凑辩题', () => {
  const src = readFileSync(RUNNER_SRC, 'utf8');
  assert.match(src, /hasDebateTopicsSection\(summaryText\)/, '写「无」必须以模型结论为准');
  const summary = '【结论】可以。\n【一致】没有。\n【分歧】没有。\n【存疑】缺少运行输出。\n【辩题】无。';
  assert.deepEqual(parseTopics(summary), []);
  assert.equal(hasDebateTopicsSection(summary), true);
});

test('存疑段可解析成下一步核查项', () => {
  const summary = '【结论】能给代码\n【一致】没有\n【分歧】没有\n【存疑】没有构建日志，无法证明能跑起来\n只有一份回答，无法交叉核对\n【辩题】无';
  const doubts = parseDoubts(summary);
  assert.equal(doubts.length, 2);
  assert.match(doubts[0], /构建日志/);
  assert.match(doubts[1], /交叉核对/);
  assert.deepEqual(parseTopics(summary), []);
});

test('知识空间网页提取：第一手问题也带页面正文，不能只说「我没有网页工具」', async () => {
  const url = 'https://example.com/knowledge';
  const asked = [];
  const { runner } = makeRunner([
    fakeChannel('a', input => { asked.push(input.question); return answer('基于页面正文的回答'); })
  ], {
    deps: {
      modelMembers: async () => [{ agentId: 'a', label: 'A', kind: 'cloud', available: true }],
      fetchPage: async target => ({
        url: target,
        title: '知识页面',
        text: '页面正文里的材料事实',
        chars: 10,
        sha256: 'pagehash',
        fetchedAt: Date.now(),
        status: 200,
        notes: []
      })
    }
  });
  const started = await runner.start({
    text: `总结这个网页 ${url} 的三个要点`,
    workspaceMode: 'knowledge',
    executionConfig: { executionMode: 'cloud', selectedCliAgents: ['a'] }
  });
  await settle(runner, started.conversationId);
  assert.equal(asked.length, 1);
  assert.ok(asked[0].includes(`总结这个网页 ${url}`), '用户原话保留');
  assert.ok(asked[0].includes('【网页正文】知识页面'), '第一手必须拿到页面正文');
  assert.ok(asked[0].includes('页面正文里的材料事实'));
});

test('知识空间独立计划：计划提示词带页面材料，evidenceRefs 能回到页面', async () => {
  const url = 'https://example.com/plan';
  const asked = [];
  const plan = {
    goal: '基于页面生成计划',
    scope: '只规划',
    steps: [{ id: '1', title: '核对页面材料', changeTargets: [], verification: ['对照页面原文'] }],
    risks: [], acceptance: [], rollback: []
  };
  const { runner } = makeRunner([
    fakeChannel('a', input => {
      asked.push(input.question);
      return answer(asked.length === 1 ? '页面分析回答' : JSON.stringify(plan));
    })
  ], {
    deps: {
      modelMembers: async () => [{ agentId: 'a', label: 'A', kind: 'cloud', available: true }],
      fetchPage: async target => ({
        url: target,
        title: '计划页面',
        text: '计划页面里的原文事实',
        chars: 10,
        sha256: 'planhash',
        fetchedAt: Date.now(),
        status: 200,
        notes: []
      })
    }
  });
  const started = await runner.start({
    text: `总结这个网页 ${url} 的要点`,
    workspaceMode: 'knowledge',
    executionConfig: { executionMode: 'cloud', selectedCliAgents: ['a'] }
  });
  await settle(runner, started.conversationId);
  const conversation = runner.get(started.conversationId);
  await runner.followup(started.conversationId, '基于这个页面制定独立计划，只规划', undefined, 'plan');
  await settle(runner, started.conversationId);
  assert.equal(asked.length, 2);
  assert.ok(asked[1].includes('【网页正文】计划页面'), '计划提示词必须带页面正文');
  assert.ok(asked[1].includes('计划页面里的原文事实'));
  const planned = runner.get(started.conversationId);
  assert.equal(planned.plan?.status, 'ready');
  assert.ok(planned.plan?.evidenceRefs.includes(`page:${url}`), '计划来源要能回到页面');
  assert.equal(planned.taskId, undefined, '知识计划不得创建工程任务');
  assert.equal(planned.turnDecisions?.length, 2, '首问与计划追问各一条决定');
  assert.equal(planned.turnDecisions?.[1]?.taskKind, 'plan');
  assert.equal(planned.turnDecisions?.[1]?.source, 'user_selected');
  assert.equal(planned.turnDecisions?.[1]?.planId, planned.plan?.planId);
  assert.equal(planned.turnDecisions?.[1]?.planVersion, planned.plan?.version);
});

test('已取消的工程任务可以在原会话提交新的实施要求', async () => {
  const previous = { taskId: 'cancelled-task', status: 'cancelled' };
  const calls = [];
  const { runner, store } = makeRunner([fakeChannel('a', () => answer('回答'))], {
    submitWorkspace: async input => {
      calls.push(input);
      return { taskId: calls.length === 1 ? previous.taskId : 'followup-task' };
    }
  });
  store.getTask = id => id === previous.taskId ? previous : null;
  const config = { executionMode: 'web', selectedWebChannels: ['a'] };
  const started = await runner.start({
    text: '创建初版', workspaceMode: 'engineering', workspaceRoot: v21Root,
    taskKindOverride: 'execution', executionConfig: config
  });
  assert.equal(started.taskId, previous.taskId);
  const updated = await runner.followup(started.conversationId, '继续完成交付', config, 'execution');
  assert.equal(updated.taskId, 'followup-task');
  assert.equal(calls[1].conversationId, started.conversationId);
  assert.equal(previous.status, 'cancelled');
});
