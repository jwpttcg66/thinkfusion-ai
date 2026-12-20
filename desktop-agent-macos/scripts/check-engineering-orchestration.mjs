/**
 * 工程空间「多 agent 编排」的行为测试（2026-11-08 用户裁决）。
 *
 * 原话：「工程默认改成多agent编排，优先本地和远程模型，除非采用混合模式，
 * 才可以进行网页编排。」
 *
 * 这条覆盖了同一天更早的两条裁决——「只问一个模型的第一意见」、以及
 * 「决策类问题追加一个网页第二意见、两份并列不汇总」。要钉住的是：
 *
 * 1. 选人——按执行模式归属：local 只用本地、cloud 只用云端；web / hybrid
 *    才是本地 + 云端一起读证据（网页读不到本机文件）；
 * 2. 网页——非混合档一个都不问（连探活都不做），只有 hybrid 才把**所有已开启
 *    且可用**的网页通道作为并列成员编进来，网页永不主导、也不进交锋名单；
 * 3. 执行——恢复「汇总 → 辩题 → 交锋 → 最终意见」，哪怕只有一个模型也照常开；
 *    名单直接来自编排计划；
 * 4. 边界——用户原话原样、知识空间默认仍问网页、网页挂了如实记失败。
 *
 * Run with: npm run test:engineering-orchestration
 */
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConversationRunner } from '../out-test/main/conversation-runner.js';
import {
  buildWebOrchestrationQuestion,
  planEngineeringOrchestration
} from '../out-test/main/research/engineering-orchestration.js';
import { SECOND_OPINION_MATERIAL_LIMIT } from '../out-test/main/research/second-opinion.js';

const FACT = '读取工程里的 log.txt 告诉我总共有多少条记录';
const DECISION = '这个工程要不要把 session 存到 SQLite';

const local = (id = 'ollama:qwen', label = 'Ollama Qwen', available = true) => ({
  agentId: id, label, kind: 'local', available
});
const cloud = (id = 'openai:gpt', label = 'GPT', available = true) => ({
  agentId: id, label, kind: 'cloud', available
});
const web = (id, label = id.toUpperCase(), available = true) => ({ agentId: id, label, available });

function plan(overrides = {}) {
  return planEngineeringOrchestration({
    // 默认用网页主导：工程空间仍由本地 + 云端读文件，方便测「两类同场」。
    mode: 'web',
    question: FACT,
    models: [local(), cloud()],
    webChannels: [web('chatgpt'), web('gemini')],
    ...overrides
  });
}

// ---------------------------------------------------------------------------
// 纯函数：这一轮谁进场、谁来汇总、谁去交锋
// ---------------------------------------------------------------------------

test('默认非混合档：本地 + 云端模型全部进场，本地在前，网页一个都不问', () => {
  const p = plan();
  assert.deepEqual(p.members.map(item => item.agentId), ['ollama:qwen', 'openai:gpt']);
  assert.deepEqual(p.debaters, ['ollama:qwen', 'openai:gpt']);
  assert.equal(p.webIncluded, false);
  assert.equal(p.fallback, false);
  assert.equal(p.lead.agentId, 'ollama:qwen');
  assert.match(p.reason, /工程空间多 agent 编排/);
  assert.match(p.reason, /第一轮/);
  assert.match(p.reason, /网页编排只在混合模式开放/);
  // 开场只说谁进第一轮；「由谁汇总」等到执行阶段再宣布，避免还在提问中就像总结。
  assert.doesNotMatch(p.reason, /由 .+ 汇总/);
});

test('本地 / 云端主导按归属收敛；网页主导仍用全部模型读文件', () => {
  const localOnly = plan({ mode: 'local' });
  assert.deepEqual(localOnly.members.map(item => item.agentId), ['ollama:qwen']);
  assert.equal(localOnly.webIncluded, false);
  assert.match(localOnly.reason, /本地主导.*不用云端/);

  const cloudOnly = plan({ mode: 'cloud' });
  assert.deepEqual(cloudOnly.members.map(item => item.agentId), ['openai:gpt']);
  assert.equal(cloudOnly.webIncluded, false);
  assert.match(cloudOnly.reason, /云端主导.*不用本地/);

  const webMode = plan({ mode: 'web' });
  assert.deepEqual(webMode.members.map(item => item.agentId), ['ollama:qwen', 'openai:gpt']);
  assert.equal(webMode.webIncluded, false);
});

test('云端主导但只有本地模型可用时退回 fallback，不偷偷拉本地', () => {
  const p = plan({ mode: 'cloud', models: [local()] });
  assert.equal(p.fallback, true);
  assert.deepEqual(p.members, []);
  assert.match(p.reason, /没有可用的云端模型/);
});

test('CLI 属云端一类：云端档进工程编排，排在 API 模型后面；本地档不进', () => {
  // 真机 2026-11-15：这台机器上云端 API Key 全被区域限制（403），工程空间
  // 的普通问答因为没有「可用的云端模型」直接失败；CLI 来源开着可用却不在
  // 编排名单里。裁决是「CLI 可以主导、可以回答、可以辩论」，云端档要带上它。
  const cli = { agentId: 'cli:qoder', label: 'Qoder CLI', kind: 'cloud', cli: true, available: true };

  const cloudMode = plan({ mode: 'cloud', models: [cloud(), cli] });
  assert.equal(cloudMode.fallback, false);
  assert.deepEqual(cloudMode.members.map(item => item.agentId), ['openai:gpt', 'cli:qoder']);
  assert.equal(cloudMode.members[1].cli, true);
  assert.equal(cloudMode.lead.agentId, 'openai:gpt', 'API 模型在前，主导优先给它');
  assert.deepEqual(cloudMode.debaters, ['openai:gpt', 'cli:qoder']);
  assert.match(cloudMode.reason, /1 位云端模型 \+ 1 位 CLI 来源/);

  // API 模型一个都用不了、只剩 CLI：照样跑，CLI 自己主导。
  const cliOnly = plan({ mode: 'cloud', models: [cloud('openai:x', 'X', false), cli] });
  assert.equal(cliOnly.fallback, false);
  assert.deepEqual(cliOnly.members.map(item => item.agentId), ['cli:qoder']);
  assert.equal(cliOnly.lead.agentId, 'cli:qoder');
  assert.deepEqual(cliOnly.debaters, ['cli:qoder']);

  // 本地主导只用本地：CLI 算云端一类，不进名单。
  const localMode = plan({ mode: 'local', models: [local(), cli] });
  assert.deepEqual(localMode.members.map(item => item.agentId), ['ollama:qwen']);
});

test('主导人本地优先；点名云端模型就用它', () => {
  assert.equal(plan().lead.agentId, 'ollama:qwen');
  const p = plan({ leadAgentId: 'openai:gpt' });
  assert.equal(p.lead.agentId, 'openai:gpt');
  assert.deepEqual(p.debaters, ['ollama:qwen', 'openai:gpt'], '点名主导不改变交锋名单');
});

test('点名网页通道不能主导：它读不到本机文件，执行阶段也找不到它', () => {
  const p = plan({ mode: 'hybrid', question: DECISION, leadAgentId: 'chatgpt' });
  assert.equal(p.lead.kind, 'local');
  assert.equal(p.lead.agentId, 'ollama:qwen');
  assert.match(p.reason, /点名的网页通道不能主导工程汇总/);
});

test('只有一个可用模型也照常编排，交锋名单不为空（允许自辩）', () => {
  const p = plan({ models: [local()] });
  assert.equal(p.members.length, 1);
  assert.deepEqual(p.debaters, ['ollama:qwen']);
  assert.equal(p.fallback, false);
  assert.equal(p.lead.agentId, 'ollama:qwen');
});

test('一个可用模型都没有才退回，原因写清楚', () => {
  const p = plan({
    models: [local('ollama:a', 'A', false), cloud('openai:b', 'B', false)]
  });
  assert.equal(p.fallback, true);
  assert.deepEqual(p.members, []);
  assert.deepEqual(p.debaters, []);
  assert.equal(p.webIncluded, false);
  assert.match(p.reason, /没有可用的本地\/云端模型/);
});

test('hybrid + auto + 决策问题：所有已开启网页通道并列进场，且不进交锋名单', () => {
  const p = plan({ mode: 'hybrid', question: DECISION });
  assert.deepEqual(p.members.map(item => item.agentId), [
    'ollama:qwen', 'openai:gpt', 'chatgpt', 'gemini'
  ]);
  assert.equal(p.webIncluded, true);
  assert.deepEqual(p.debaters, ['ollama:qwen', 'openai:gpt']);
  assert.equal(p.lead.agentId, 'ollama:qwen', '网页成员永不主导');
  assert.match(p.reason, /2 个网页通道作为编排成员一起进场/);
});

test('hybrid + auto + 事实问题：网页不加入编排，理由写明不是决策类', () => {
  const p = plan({ mode: 'hybrid', question: FACT });
  assert.equal(p.webIncluded, false);
  assert.deepEqual(p.members.map(item => item.agentId), ['ollama:qwen', 'openai:gpt']);
  assert.match(p.reason, /不是决策类问题/);
});

test('hybrid + always：事实问题也编排网页，理由写明是设置要求的', () => {
  const p = plan({ mode: 'hybrid', question: FACT, webSecondOpinion: 'always' });
  assert.equal(p.webIncluded, true);
  assert.match(p.reason, /设置要求每个工程问题都编排网页/);
});

test('hybrid + off：决策问题也不编排网页', () => {
  const p = plan({ mode: 'hybrid', question: DECISION, webSecondOpinion: 'off' });
  assert.equal(p.webIncluded, false);
  assert.match(p.reason, /设置里关掉了网页编排/);
});

test('非混合档即使 always 也不问网页：只有混合模式才开放网页编排', () => {
  for (const mode of ['web', 'local', 'cloud']) {
    const p = plan({ mode, question: DECISION, webSecondOpinion: 'always' });
    assert.equal(p.webIncluded, false, mode);
    assert.equal(p.members.some(item => item.kind === 'web'), false, mode);
    assert.match(p.reason, /网页编排只在混合模式开放/, mode);
  }
});

test('混合档但没有可用网页通道：如实跳过，不假装编排了', () => {
  const p = plan({
    mode: 'hybrid',
    question: DECISION,
    webChannels: [web('chatgpt', 'CHATGPT', false), web('gemini', 'GEMINI', false)]
  });
  assert.equal(p.webIncluded, false);
  assert.match(p.reason, /没有可用的网页通道/);
});

test('混合档勾选了网页通道就只编那几个', () => {
  const p = plan({ mode: 'hybrid', question: DECISION, selectedWebChannels: ['gemini'] });
  assert.deepEqual(p.members.map(item => item.agentId), [
    'ollama:qwen', 'openai:gpt', 'gemini'
  ]);
  assert.equal(p.webIncluded, true);
});

// ---------------------------------------------------------------------------
// 纯函数：网页编排成员拿到的那条消息
// ---------------------------------------------------------------------------

test('网页成员的问题：用户原话在前 + 工程证据，没有角色行、也没有「第二意见」话术', () => {
  const question = buildWebOrchestrationQuestion(DECISION, '【工程证据】\n[证据1] log.txt:1');
  assert.ok(question.startsWith(`【用户的问题】\n${DECISION}`), '用户原话必须在最前面');
  assert.ok(question.includes('【工程证据】'));
  assert.ok(!question.includes('你是一位'), '不写角色行');
  assert.ok(!question.includes('研究伙伴'));
  assert.ok(!question.includes('第一意见'), '网页是并列成员，不是事后复核');
  assert.ok(!question.includes('第二意见'));
  assert.ok(!question.includes('请给第二意见'));
});

test('证据太长只发前 6000 字，并标明是摘录', () => {
  const material = '证'.repeat(SECOND_OPINION_MATERIAL_LIMIT + 500);
  const question = buildWebOrchestrationQuestion(FACT, material);
  assert.ok(question.length < material.length);
  assert.match(question, /以上是摘录/);
  assert.ok(question.startsWith(`【用户的问题】\n${FACT}`));
});

// ---------------------------------------------------------------------------
// 链路
// ---------------------------------------------------------------------------

const root = mkdtempSync(join(tmpdir(), 'tf-eng-orch-'));
after(() => rmSync(root, { recursive: true, force: true }));
writeFileSync(join(root, 'log.txt'), 'record-1\nrecord-2\nrecord-3\n');

function fakeStore() {
  const conversations = new Map();
  const messages = [];
  return {
    listConversations: () => [...conversations.values()],
    getConversation: id => conversations.get(id) ?? null,
    listMessages: id => messages.filter(message => message.conversationId === id),
    upsertConversation: conversation => conversations.set(conversation.conversationId, conversation),
    appendMessage: message => messages.push(message),
    deleteConversation: () => {}
  };
}

function fakeWebChannel(id, log, options = {}) {
  return {
    id,
    label: id,
    identity: { id, label: id, kind: 'provider', role: id },
    async health() {
      return { id, label: id, available: options.available ?? true, loggedIn: true, pageReady: true, generating: false };
    },
    async ask(input) {
      log.web.push({ id, question: input.question, stage: input.stage, system: input.system });
      if (options.fail) throw new Error(options.fail);
      return {
        agentId: id, channelId: id, stage: input.stage,
        text: `${id}：从摘录看，先别急着加 SQLite，要考虑迁移成本。`,
        receivedAt: Date.now()
      };
    },
    cancel() {}
  };
}

function fakeModel(id, label, kind, options = {}) {
  return {
    id, label, kind,
    available: options.available ?? true,
    asks: [],
    challengeCount: 0,
    identity: { id, label, kind: 'provider', role: label },
    async health() {
      return { id, label, available: options.available ?? true };
    },
    async ask(input) {
      this.asks.push(input);
      // 真机回归用：本地模型共用单名额推理闸门，两个同时进来就是 bug。
      if (options.concurrency && input.stage === 'initial') {
        options.concurrency.active += 1;
        options.concurrency.max = Math.max(options.concurrency.max, options.concurrency.active);
        try {
          await new Promise(resolve => setTimeout(resolve, options.delayMs ?? 30));
        } finally {
          options.concurrency.active -= 1;
        }
      }
      if (input.stage === 'challenge') {
        this.challengeCount += 1;
        const text = options.challengeReply
          ? options.challengeReply(this.challengeCount, input)
          : '【结论】依据 log.txt:1，全文共 3 行\n【一致】没有\n【分歧】没有\n【存疑】没有\n【辩题】无';
        return { agentId: id, channelId: id, stage: input.stage, text, receivedAt: Date.now() };
      }
      if (options.failInitial) throw new Error(options.failInitial);
      return {
        agentId: id, channelId: id, stage: input.stage,
        text: `${label}：依据 log.txt:1，全文共 3 行，因此 3 条记录。`,
        receivedAt: Date.now()
      };
    },
    cancel() {}
  };
}

function fakeRegistry(channels) {
  const state = { availableCalls: 0 };
  return {
    state,
    registry: {
      // 真实注册表有同步的 list()：错误文案要靠它判断「一个网页源都没开」。
      list: () => channels,
      all: async () => channels,
      available: async () => {
        state.availableCalls += 1;
        return channels;
      },
      get: id => channels.find(item => item.id === id),
      ask: async (id, input) => {
        const channel = channels.find(item => item.id === id);
        if (!channel) throw new Error(`no channel ${id}`);
        return channel.ask(input);
      },
      newConversation: async () => ({ ok: true }),
      deleteConversation: async () => ({ ok: true }),
      cancel() {},
      cancelAll() {}
    }
  };
}

function makeRunner({ web: webChannels = [], models = [], hooks = {} } = {}) {
  const store = fakeStore();
  const log = { web: [] };
  const channels = webChannels.map(item =>
    typeof item === 'string' ? fakeWebChannel(item, log) : fakeWebChannel(item.id, log, item.options)
  );
  const { registry, state } = fakeRegistry(channels);
  const runner = new ConversationRunner({
    store,
    registry,
    emit: () => {},
    // 自动分流在模型档必须由模型判定；这些用例验的是判定之后的行为。
    routeWithModel: async () => ({
      kind: 'analysis',
      reason: '测试默认：只读问答',
      readsProject: false,
      planIntent: null,
      planVersion: null
    }),
    submitWorkspace: async () => {
      throw new Error('unexpected workspace hand-off');
    },
    poolFor: (_config, pool) => ({
      all: () => pool.all(),
      available: () => pool.available(),
      get: id => pool.get(id) ?? models.find(model => model.id === id),
      ask: (id, input) => {
        const model = models.find(item => item.id === id);
        return model ? model.ask(input) : pool.ask(id, input);
      },
      newConversation: async () => ({ ok: true }),
      deleteConversation: async () => ({ ok: true }),
      cancel() {},
      cancelAll() {}
    }),
    executorIdsFor: () => new Set(models.map(model => model.id)),
    modelMembers: async () =>
      models.map(model => ({
        agentId: model.id, label: model.label, kind: model.kind, available: model.available
      })),
    agentSource: id => models.find(model => model.id === id)?.kind,
    fusionEnabled: hooks.fusionEnabled ?? false,
    runDebate: hooks.runDebate,
    budgetMs: 8000
  });
  return { runner, log, state };
}

async function settle(runner, conversationId, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const conversation = runner.get(conversationId);
    if (conversation && ['answered', 'failed', 'cancelled'].includes(conversation.status)) return conversation;
    if (Date.now() > deadline) throw new Error(`conversation did not settle: ${conversation?.status}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

function engineeringInput(text, executionConfig = {}) {
  return {
    text,
    workspaceMode: 'engineering',
    workspaceRoot: root,
    taskKindOverride: 'analysis',
    // 默认混合档：有模型时单源直答，没有模型时才按勾选退回网页。
    executionConfig: { executionMode: 'hybrid', ...executionConfig }
  };
}

test('工程分析按需读证据，只选一个模型且不探网页', async () => {
  const local = fakeModel('ollama:a', 'A', 'local');
  const cloud = fakeModel('openai:c', 'C', 'cloud');
  const { runner, log, state } = makeRunner({ web: ['chatgpt', 'gemini'], models: [local, cloud] });

  const started = await runner.start(engineeringInput(FACT));
  const done = await settle(runner, started.conversationId);

  assert.equal(done.status, 'answered');
  assert.equal(log.web.length, 0, '工程分析默认不问网页');
  assert.equal(state.availableCalls, 0, '非混合档连网页探活都不做');
  const asks = [...local.asks, ...cloud.asks].filter(item => item.stage === 'initial');
  assert.equal(asks.length, 1, '项目分析只选一个回答源，不进多模型编排');
  assert.ok(asks[0].question.includes(FACT));
  assert.ok(asks[0].question.includes('【工程证据'));
  assert.ok(asks[0].question.includes('log.txt'));
  assert.ok(asks[0].system?.join('\n').includes('路径:行号'));
  assert.ok(!asks[0].question.includes('你是一位'));
});

test('本地与云端工程分析按归属选源，不并行拉多个模型', async () => {
  for (const mode of ['local', 'cloud']) {
    const local = fakeModel('ollama:a', 'A', 'local');
    const cloud = fakeModel('openai:c', 'C', 'cloud');
    const { runner } = makeRunner({ models: [local, cloud] });
    const started = await runner.start(engineeringInput(FACT, { executionMode: mode }));
    await settle(runner, started.conversationId);
    const localAsked = local.asks.filter(item => item.stage === 'initial').length;
    const cloudAsked = cloud.asks.filter(item => item.stage === 'initial').length;
    assert.deepEqual(
      mode === 'local' ? [localAsked, cloudAsked] : [cloudAsked, localAsked],
      [1, 0],
      `${mode} 档只允许本归属的回答源`
    );
  }
});

test('工程分析进度只进轨迹，不再贴编排或汇总系统消息', async () => {
  const model = fakeModel('openai:c', 'C', 'cloud');
  const { runner } = makeRunner({ models: [model] });
  const started = await runner.start(engineeringInput(FACT, { executionMode: 'cloud' }));
  await settle(runner, started.conversationId);
  const systems = runner.messages(started.conversationId)
    .filter(message => message.role === 'system')
    .map(message => message.text ?? '');
  assert.ok(!systems.some(text => /工程空间多 agent 编排|第一轮回答已齐|由 .+ 汇总/.test(text)));
});

test('工程分析通道条只显示真实选中的回答源', async () => {
  const cloud = fakeModel('openai:c', 'C', 'cloud');
  const local = fakeModel('ollama:hy4', 'hy4', 'local');
  const seen = [];
  let runner;
  let conversationId = '';
  const originalAsk = local.ask.bind(local);
  local.ask = async input => {
    if (input.stage === 'initial') seen.push([...runner.get(conversationId).channels]);
    return originalAsk(input);
  };
  runner = makeRunner({ models: [local, cloud] }).runner;
  const started = await runner.start(engineeringInput(FACT));
  conversationId = started.conversationId;
  await settle(runner, conversationId);
  assert.deepEqual(seen, [['ollama:hy4']], '本地优先时通道条只出现本地回答源');
});

test('知识空间零改动：仍然问所有网页通道，模型不参与第一手回答', async () => {
  const a = fakeModel('ollama:a', 'A', 'local');
  const { runner, log } = makeRunner({ web: ['chatgpt', 'gemini'], models: [a] });

  const started = await runner.start({ text: '帮我看看 Redis 连接数过高的原因' });
  await settle(runner, started.conversationId);

  assert.ok(log.web.length >= 2, '知识空间照旧问所有已开启网页通道');
  assert.equal(
    a.asks.filter(item => item.stage === 'initial').length,
    0,
    '知识空间的第一手回答不交给本地模型'
  );
});

test('只有一个可用模型时工程分析直接回答，不再额外汇总或辩论', async () => {
  const model = fakeModel('ollama:qwen', 'Qwen', 'local', {
    challengeReply: () => '【结论】不应调用汇总\n【辩题】无'
  });
  const debateInputs = [];
  const { runner } = makeRunner({
    models: [model],
    hooks: { runDebate: async input => { debateInputs.push(input); return { debateId: 'd', status: 'completed', rounds: [] }; } }
  });
  const started = await runner.start(engineeringInput(FACT));
  const done = await settle(runner, started.conversationId);
  assert.equal(done.status, 'answered');
  assert.equal(model.challengeCount, 0);
  assert.equal(debateInputs.length, 0);
  assert.equal(runner.messages(started.conversationId)
    .filter(message => message.role === 'channel' && message.channelId !== '__routing__').length, 1);
});

test('云端工程分析只让云端模型回答，不自动辩论', async () => {
  const local = fakeModel('ollama:a', 'A', 'local');
  const cloud = fakeModel('openai:c', 'C', 'cloud');
  const debateInputs = [];
  const { runner, log } = makeRunner({
    models: [local, cloud],
    hooks: { runDebate: async input => { debateInputs.push(input); return { debateId: 'd', status: 'completed', rounds: [] }; } }
  });
  const started = await runner.start(engineeringInput(DECISION, { executionMode: 'cloud' }));
  await settle(runner, started.conversationId);
  assert.equal(local.asks.length, 0);
  assert.equal(cloud.asks.filter(item => item.stage === 'initial').length, 1);
  assert.equal(cloud.challengeCount, 0);
  assert.equal(debateInputs.length, 0);
  assert.equal(log.web.length, 0);
});

test('混合档工程分析优先模型单源直答，不自动编排网页', async () => {
  const model = fakeModel('ollama:a', 'A', 'local');
  const { runner, log, state } = makeRunner({ web: ['chatgpt', 'gemini'], models: [model] });
  const started = await runner.start(engineeringInput(DECISION, { executionMode: 'hybrid' }));
  await settle(runner, started.conversationId);
  assert.equal(model.asks.filter(item => item.stage === 'initial').length, 1);
  assert.equal(log.web.length, 0);
  assert.equal(state.availableCalls, 0, '有模型直答时不为普通工程分析探网页');
});

test('混合档没有模型时如实失败，不把网页升成主导', async () => {
  const { runner, log } = makeRunner({ web: ['chatgpt', 'gemini'], models: [] });
  const started = await runner.start(engineeringInput(FACT, {
    executionMode: 'hybrid', selectedWebChannels: ['gemini']
  }));
  const done = await settle(runner, started.conversationId);
  assert.deepEqual(log.web.map(item => item.id), [], '没有模型时不把网页升成主导');
  assert.equal(done.status, 'failed');
  assert.match(done.error ?? '', /没有可用的回答源/);
});

test('工程分析选中源失败不静默换源，云端失败也不退回网页', async () => {
  const cloud = fakeModel('openai:c', 'C', 'cloud', { failInitial: 'API Key 无效' });
  const backup = fakeModel('openai:b', 'B', 'cloud');
  const { runner, log, state } = makeRunner({ web: ['chatgpt', 'gemini'], models: [cloud, backup] });
  const started = await runner.start(engineeringInput(FACT, {
    executionMode: 'cloud', leadAgentId: 'openai:c'
  }));
  const done = await settle(runner, started.conversationId);
  assert.equal(backup.asks.length, 0, '点名源失败不能静默换另一个模型');
  assert.equal(log.web.length, 0);
  assert.equal(state.availableCalls, 0);
  assert.ok(['answered', 'failed'].includes(done.status));
});

test('云端主导：模型全失败也不退回网页', async () => {
  const c = fakeModel('openai:c', 'C', 'cloud', { failInitial: 'API Key 无效' });
  const { runner, log, state } = makeRunner({ web: ['chatgpt', 'gemini'], models: [c] });

  const started = await runner.start(engineeringInput(FACT, { executionMode: 'cloud' }));
  const done = await settle(runner, started.conversationId);

  assert.equal(log.web.length, 0, '云端主导失败也不能改问网页');
  assert.equal(state.availableCalls, 0, '连探活都不该做');
  assert.match(done.error ?? '', /API Key 无效/, '失败原因要如实落到会话状态');
  const messages = runner.messages(started.conversationId);
  assert.ok(
    !messages.some(message => message.role === 'channel' && message.channelId === 'chatgpt'),
    '网页通道不能冒充回答'
  );
  assert.equal(done.status, 'failed', '选中模型失败时应失败，不能静默换源');
});
