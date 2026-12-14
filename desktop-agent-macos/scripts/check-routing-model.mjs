/**
 * 工程空间路由交给模型判定：判据、解析、兜底。
 *
 * 两组用例：
 *
 * 1. 纯函数——问句长什么样（用户原话必须原样在里）、模型回的那一行怎么解析、
 *    模型结论怎么套回 `TaskRouting`。这几条决定「模型说错时会不会出事」。
 * 2. 会话链路——本地 / 云端 / 混合必须先问模型分流；网页主导只用规则；
 *    显式「按分析」不问模型；模型失败中断。
 *
 * Run with: npm run test:routing-model
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ConversationRunner } from '../out-test/main/conversation-runner.js';
import {
  applyRoutingVerdict,
  buildRoutingQuestion,
  parseRoutingVerdict,
  ROUTING_SYSTEM
} from '../out-test/main/research/routing-classifier.js';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { needsProjectEvidence, routeTask } from '../out-test/shared/workspace.js';
import { DEFAULT_EXECUTION_CONFIG, normalizeExecutionConfig } from '../out-test/shared/conversation.js';
import { routeModels } from '../out-test/shared/model-route.js';

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------

test('问句里用户原话逐字在，附件只报名字不塞正文', () => {
  const question = buildRoutingQuestion({
    text: '这个方案怎么样',
    attachmentNames: ['方案.md'],
    hasProject: true
  });
  assert.ok(question.includes('这个方案怎么样'));
  assert.ok(question.includes('方案.md'));
  assert.ok(!/研究伙伴|你是|请以/.test(question), '分类调用不套角色话术');
  // 没有附件时不出现「附了」这一行
  assert.ok(!buildRoutingQuestion({ text: 'x', hasProject: false }).includes('附了'));
});

test('判定时能看到附件开头，但只带一小段', () => {
  // 只报文件名时，「把这个 run.sh 跑一遍」和「这个方案」在模型眼里一样，
  // 判定只能靠句子里的词猜——等于又回到补动词表那条路。
  const long = 'x'.repeat(5000);
  const question = buildRoutingQuestion({
    text: '按这个文件执行',
    attachmentNames: ['deploy.md'],
    attachmentExcerpts: [
      { name: 'deploy.md', text: '# 部署步骤\n1. npm run build\n2. pm2 restart app' },
      { name: 'huge.log', text: long }
    ],
    hasProject: true
  });
  assert.ok(question.includes('pm2 restart app'), '附件开头要进判定问句');
  assert.ok(question.includes('deploy.md'));
  assert.ok(question.length < 3000, `判定问句不能被附件撑爆，实际 ${String(question.length)} 字`);
  assert.ok(!/研究伙伴|你是|请以/.test(question), '分类调用不套角色话术');
});

test('分类器的 system 只讲三类与输出格式，不含例子堆砌', () => {
  assert.match(ROUTING_SYSTEM, /analysis/);
  assert.match(ROUTING_SYSTEM, /execution/);
  assert.match(ROUTING_SYSTEM, /clarify/);
  assert.match(ROUTING_SYSTEM, /JSON/);
  assert.ok(ROUTING_SYSTEM.length < 900, 'system 太长会拖慢每次判定；新增计划字段后仍控制在 900 内');
});

test('解析：裸 JSON、代码块、中文 kind、大小写都能认', () => {
  assert.deepEqual(parseRoutingVerdict('{"kind":"analysis","reason":"只是看看"}'), {
    kind: 'analysis', reason: '只是看看', readsProject: null, planIntent: null, planVersion: null
  });
  assert.equal(parseRoutingVerdict('```json\n{"kind":"execution","reason":"要改文件"}\n```').kind, 'execution');
  assert.equal(parseRoutingVerdict('{"kind":"分析","reason":"只读"}').kind, 'analysis');
  assert.equal(parseRoutingVerdict('{"kind":"EXECUTION","reason":"改"}').kind, 'execution');
  assert.equal(parseRoutingVerdict('好的：{"kind":"clarify","reason":"看不出"} 完毕').kind, 'clarify');
});

test('read_project：认 true/false 与中英文变体，没写就是 null（不默认成 false）', () => {
  // 用户 2026-11-09：「为什么要读取工程目录内容，只有需要的时候才需要读啊。」
  // 这一项决定要不要翻工程目录。解析时必须区分「模型说不用读」和「模型没说」，
  // 后者要走规则兜底——默认成 false 会把工程证据整段丢掉。
  assert.equal(parseRoutingVerdict('{"kind":"analysis","read_project":false,"reason":"只看文件"}').readsProject, false);
  assert.equal(parseRoutingVerdict('{"kind":"analysis","read_project":true,"reason":"看工程"}').readsProject, true);
  assert.equal(parseRoutingVerdict('{"kind":"analysis","read_project":"false","reason":"x"}').readsProject, false);
  assert.equal(parseRoutingVerdict('{"kind":"analysis","read_project":"不需要","reason":"x"}').readsProject, false);
  assert.equal(parseRoutingVerdict('{"kind":"analysis","reason":"没答这一项"}').readsProject, null);
  assert.equal(parseRoutingVerdict('{"kind":"analysis","read_project":"maybe","reason":"x"}').readsProject, null);
  assert.match(ROUTING_SYSTEM, /read_project/, 'system 里必须说明这一项，否则模型不会答');
});

test('解析失败一律 null，绝不把「认不出」当成「分析」', () => {
  for (const raw of ['', 'analysis', '{}', '{"kind":"nonsense"}', '{"reason":"没 kind"}', '{"kind":123}', null, undefined]) {
    assert.equal(parseRoutingVerdict(raw), null, `不应解析出结论：${String(raw)}`);
  }
});

test('模型结论套回去：只改判定与理由，规则算出的 needsProject 保留', () => {
  const rule = routeTask({ text: '分析这个项目', workspaceMode: 'engineering', hasProject: false });
  const analysis = applyRoutingVerdict(rule, { kind: 'analysis', reason: '只读评审' });
  assert.equal(analysis.taskKind, 'engineering_analysis');
  assert.equal(analysis.source, 'model');
  assert.match(analysis.reason, /模型判定：只读评审/);
  assert.equal(analysis.needsProject, true, '项目还没选这件事不该被模型覆盖');

  const execution = applyRoutingVerdict(rule, { kind: 'execution', reason: '要落地' });
  assert.equal(execution.taskKind, 'engineering_execution');
  assert.equal(execution.engineeringKind, 'execution');

  const clarify = applyRoutingVerdict(
    routeTask({ text: '改这个', workspaceMode: 'engineering', hasProject: true }),
    { kind: 'clarify', reason: '看不出要改哪里' }
  );
  assert.equal(clarify.taskKind, 'clarify');
  assert.equal(clarify.needsClarification, true);
  assert.deepEqual(clarify.signals, []);
});

test('模型说不用读工程才不读；没说（null）绝不写成 false', () => {
  const rule = routeTask({ text: '这个文件有多少行', workspaceMode: 'engineering', hasProject: true });
  assert.equal(
    applyRoutingVerdict(rule, { kind: 'analysis', reason: '只看文件', readsProject: false }).readsProject,
    false
  );
  assert.equal(
    applyRoutingVerdict(rule, { kind: 'analysis', reason: '没说', readsProject: null }).readsProject,
    undefined,
    '没答这一项时要留空，交给规则兜底'
  );
});

test('要不要读工程目录：模型优先；没给时只有话里点到工程才读', () => {
  // 真机原话：「为什么要读取工程目录内容，只有需要的时候才需要读啊。」
  // 2026-11-10：选「本次按分析」跳过模型后，旧默认仍扫 Downloads，常识题去 fs.search。
  assert.deepEqual(
    needsProjectEvidence({ text: '这个文件有多少行', attachmentCount: 1, modelReadsProject: false }).read,
    false
  );
  assert.deepEqual(
    needsProjectEvidence({ text: '这个模块怎么实现的', attachmentCount: 1, modelReadsProject: true }).read,
    true
  );
  // 模型没给：附了文件、没提工程 → 不读；提到工程 → 读
  assert.equal(needsProjectEvidence({ text: '这个文件有多少行', attachmentCount: 1 }).read, false);
  assert.equal(needsProjectEvidence({ text: '这份日志和当前工程的实现一致吗', attachmentCount: 1 }).read, true);
  // 没提工程：默认不读（含无附件的常识/选型题）
  assert.equal(needsProjectEvidence({ text: '这个文件有多少行', attachmentCount: 0 }).read, false);
  assert.equal(
    needsProjectEvidence({ text: 'java和go谁更适合做游戏服务器', attachmentCount: 0 }).read,
    false
  );
  // 真机原话：云端主导下仍然扫了 8 个文件。通用选型题不能因为「没附文件」就默认读。
  assert.equal(
    needsProjectEvidence({ text: 'go做聊天工具适合吗', attachmentCount: 0 }).read,
    false
  );
  assert.equal(
    needsProjectEvidence({ text: '分析一下当前工程的目录结构', attachmentCount: 0 }).read,
    true
  );
});

test('read_project 的提示词默认 false，不把「没附文件」当成要读', () => {
  assert.match(ROUTING_SYSTEM, /默认 false/);
  assert.match(ROUTING_SYSTEM, /技术选型/);
  assert.doesNotMatch(ROUTING_SYSTEM, /或没附文件\s*→\s*true/);
  assert.match(
    buildRoutingQuestion({ text: 'go做聊天工具适合吗', hasProject: true }),
    /只有这句话指向它时才需要读/
  );
});

// ---------------------------------------------------------------------------
// 会话链路
// ---------------------------------------------------------------------------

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

function fakeRegistry() {
  return {
    all: async () => [],
    available: async () => [],
    list: () => [],
    get: () => undefined,
    ask: async () => { throw new Error('这一组用例不该真的发问'); },
    newConversation: async () => ({ ok: true }),
    deleteConversation: async () => ({ ok: true }),
    cancel() {},
    cancelAll() {}
  };
}

function makeRunner(deps = {}) {
  return new ConversationRunner({
    store: fakeStore(),
    registry: fakeRegistry(),
    emit: () => {},
    submitWorkspace: async () => { throw new Error('这一组用例不该进入执行'); },
    ...deps
  });
}

function makePlannerRunner(deps = {}) {
  const submitted = [];
  const runner = new ConversationRunner({
    store: fakeStore(),
    registry: fakeRegistry(),
    emit: () => {},
    submitWorkspace: async input => {
      submitted.push(input);
      return { taskId: `task-${String(submitted.length)}` };
    },
    ...deps
  });
  return { runner, submitted };
}

test('模型主导（本地/云端/混合）时真的去问模型分流，并用它的结论', async () => {
  for (const executionMode of ['local', 'cloud', 'hybrid']) {
    const calls = [];
    const { runner, submitted } = makePlannerRunner({
      routeWithModel: async input => {
        calls.push(input);
        return { kind: 'execution', reason: '用户要改文件' };
      }
    });
    const conversation = await runner.start({
      text: '编写一个html, 输出 first one, 浏览器可以打开',
      workspaceMode: 'engineering',
      workspaceRoot: '/tmp/project',
      executionConfig: { executionMode }
    });
    assert.equal(calls.length, 1, `${executionMode} 档应该分流一次`);
    assert.equal(calls[0].text, '编写一个html, 输出 first one, 浏览器可以打开', '送给模型的是用户原话');
    assert.equal(calls[0].executionMode, executionMode);
    assert.equal(conversation.routing.taskKind, 'engineering_execution');
    assert.equal(conversation.routing.source, 'model');
    assert.equal(submitted.length, 1, '模型判实施后才交 Planner');
  }
});

test('云端主导会把主导人与参与模型交给分流判定', async () => {
  const calls = [];
  const { runner, submitted } = makePlannerRunner({
    routeWithModel: async input => {
      calls.push(input);
      return { kind: 'analysis', reason: '项目架构分析', readsProject: true };
    }
  });
  const conversation = await runner.start({
    text: '分析这个项目的架构',
    workspaceMode: 'engineering',
    workspaceRoot: '/tmp/project',
    executionConfig: {
      executionMode: 'cloud',
      leadAgentId: 'opencode-go:deepseek-v4.1-flash',
      selectedCloudModels: ['opencode-go:deepseek-v4.1-flash', 'opencode-go:kimi-k3']
    }
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].executionMode, 'cloud');
  assert.equal(calls[0].leadAgentId, 'opencode-go:deepseek-v4.1-flash');
  assert.deepEqual(calls[0].selectedCloudModels, [
    'opencode-go:deepseek-v4.1-flash', 'opencode-go:kimi-k3'
  ]);
  assert.equal(conversation.routing.taskKind, 'engineering_analysis');
  assert.equal(conversation.routing.source, 'model');
  assert.equal(submitted.length, 0, '分析分流不交 Planner');
});

test('云端分流只试用户点名或勾选的模型，不遍历全部 Provider 兜底', () => {
  const source = fs.readFileSync(fileURLToPath(new URL('../src/main/index.ts', import.meta.url)), 'utf8');
  assert.doesNotMatch(source, /for \(const provider of cloudProviders\)/, '选中源失败后不能补用未勾选模型');
  assert.match(source, /当前执行档没有选定判定模型/);
});
test('旧网页主导不再绕过模型判定：网页只是来源', async () => {
  let called = 0;
  const runner = makeRunner({
    routeWithModel: async () => { called += 1; return { kind: 'execution', reason: 'x' }; }
  });
  const conversation = await runner.start({
    text: '这个方案',
    workspaceMode: 'engineering',
    workspaceRoot: '/tmp/project',
    executionConfig: { executionMode: 'web' }
  });
  // 2026-12-14：网页不能主导一轮，旧 web 档按模型主导读取，仍先由模型判定。
  assert.ok(called > 0, '必须先由模型判定');
  // 桩返回 execution，就按判定结果进实施；重点是「网页没有绕过模型判定」。
  assert.equal(conversation.routing.taskKind, 'engineering_execution');
});

test('模型判不了（null / 抛错）就中断任务', async () => {
  for (const routeWithModel of [async () => null, async () => { throw new Error('ollama 没起'); }]) {
    const runner = makeRunner({ routeWithModel });
    const conversation = await runner.start({
      text: '分析一下连接池',
      workspaceMode: 'engineering',
      workspaceRoot: '/tmp/project',
      executionConfig: { executionMode: 'local' }
    });
    assert.equal(conversation.status, 'failed');
    assert.match(conversation.error, /工程判定/);
    assert.equal(conversation.taskId, undefined);
  }
});

test('模型追问分流不可用时中断且不交 Planner', async () => {
  const { runner, submitted } = makePlannerRunner({ routeWithModel: async () => null });
  const initial = await runner.start({
    text: '待定',
    workspaceMode: 'engineering',
    workspaceRoot: '/tmp/project',
    executionConfig: { executionMode: 'web' }
  });
  // 首问只建立会话，云端追问走真正的自动分流入口。
  await new Promise(resolve => setImmediate(resolve));
  const result = await runner.followup(initial.conversationId, '新建一个 HTML 文件', {
    executionMode: 'cloud',
    selectedCliAgents: ['cli:qoder']
  });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /工程判定/);
  assert.equal(submitted.length, 0);
});

test('用户在输入框明确选了「本次按分析」就不问模型', async () => {
  let called = 0;
  const runner = makeRunner({
    routeWithModel: async () => { called += 1; return { kind: 'execution', reason: 'x' }; }
  });
  const conversation = await runner.start({
    text: '实现一个功能',
    workspaceMode: 'engineering',
    workspaceRoot: '/tmp/project',
    taskKindOverride: 'analysis',
    executionConfig: { executionMode: 'local' }
  });
  assert.equal(called, 0);
  assert.equal(conversation.routing.taskKind, 'engineering_analysis');
  assert.equal(conversation.routing.source, 'user_selected');
});

test('网页主导：只问了附件时不去翻工程目录——真机那次扫了整个 Downloads', async () => {
  // 用户原话：「为什么要读取工程目录内容，只有需要的时候才需要读啊。」
  // 用一个不存在的工程目录当判据：真去扫就会报「没能读取工程目录」，
  // 反过来证明它确实没扫。网页兜底路径仍走模型/规则分析。
  const attachment = {
    id: 'a1',
    name: '制定辩论主题方案.md',
    path: '/tmp/制定辩论主题方案.md',
    bytes: 120,
    addedAt: 0,
    chars: 40,
    totalChars: 40,
    truncated: false,
    text: '本文件是唯一权威事实来源。\n总行数：414068'
  };
  const runner = makeRunner({
    routeWithModel: async () => ({ kind: 'analysis', reason: '只看文件', readsProject: false }),
    readAttachments: async () => [attachment]
  });
  const started = await runner.start({
    text: '这个文件有多少行',
    workspaceMode: 'engineering',
    workspaceRoot: '/tmp/definitely-not-a-project-dir',
    attachments: ['/tmp/制定辩论主题方案.md'],
    taskKindOverride: 'analysis',
    executionConfig: { executionMode: 'web' }
  });
  const texts = runner.messages(started.conversationId).map(message => message.text).join('\n');
  assert.doesNotMatch(texts, /已读取工程目录/, '不该去扫工程目录');
  assert.doesNotMatch(texts, /没能读取工程目录/, '根本没扫，就不该有「读失败」');
  assert.doesNotMatch(texts, /没有读取工程目录/, '决定进轨迹，不再每轮贴系统消息');
});

test('网页主导：问题指向工程时照旧真读，不拿旧证据糊弄', async () => {
  // 云端/本地已直达 Planner；读工程目录的会话侧路径只剩网页兜底。
  const runner = makeRunner({});
  const started = await runner.start({
    text: '这个模块怎么实现的',
    workspaceMode: 'engineering',
    workspaceRoot: '/tmp/definitely-not-a-project-dir',
    taskKindOverride: 'analysis',
    executionConfig: { executionMode: 'web' }
  });
  const texts = runner.messages(started.conversationId).map(message => message.text).join('\n');
  assert.match(texts, /没能读取工程目录/, '要看工程就必须真读，读不到就如实说读不到');
});

test('云端工程未选目录：先由模型判断是否需要工程', async () => {
  let called = 0;
  let submitted = 0;
  const runner = makeRunner({
    routeWithModel: async () => { called += 1; return { kind: 'analysis', reason: 'x', readsProject: true }; },
    submitWorkspace: async () => { submitted += 1; return { taskId: 'x' }; }
  });
  const conversation = await runner.start({
    text: '看看这个项目',
    workspaceMode: 'engineering',
    executionConfig: { executionMode: 'cloud' }
  });
  assert.equal(called, 1, '未选目录仍须由模型判定');
  assert.equal(submitted, 0, '未选目录不得交 Planner');
  assert.match(
    runner.messages(conversation.conversationId).map(m => m.text).join('\n'),
    /选择项目/
  );
});

test('明确实施追问把当前会话计划版本交给工程任务', async () => {
  const store = fakeStore();
  const { runner, submitted } = makePlannerRunner({ store });
  const conversationId = 'conversation-plan-handoff';
  const plan = {
    planId: 'plan-v2',
    version: 2,
    conversationId,
    turnId: 'plan-turn',
    status: 'ready',
    goal: '写入 beta.txt',
    scope: '项目目录',
    steps: [{ id: 'write', title: '写入 beta.txt', changeTargets: ['beta.txt'], verification: [] }],
    risks: [], acceptance: ['内容为 beta'], rollback: [], evidenceRefs: [],
    createdAt: 1
  };
  store.upsertConversation({
    conversationId, title: '修订计划', status: 'answered', intent: 'engineering',
    workspaceMode: 'engineering', workspaceRoot: '/tmp/project', permissionPreset: 'read-only',
    executionConfig: { executionMode: 'cloud' },
    channels: [], threads: {}, plan
  });
  const result = await runner.followup(conversationId, '按刚确认的计划开始实施', undefined, 'execution');
  assert.equal(result.taskId, 'task-1');
  assert.deepEqual(submitted[0].acceptedConversationPlan, plan);
  assert.equal(submitted[0].prompt, '按刚确认的计划开始实施');
});

// ---------------------------------------------------------------------------
// 会话计划交接：自动档必须由模型判定「确认哪一版」或「新请求」
// ---------------------------------------------------------------------------

function planArtifact(version, status, goal = `计划 v${version}`) {
  return {
    planId: `plan-v${version}`,
    version,
    conversationId: 'conversation-plan-handoff',
    turnId: `turn-${version}`,
    status,
    goal,
    scope: '项目目录',
    steps: [{ id: 'write', title: '写入文件', changeTargets: ['note.txt'], verification: [] }],
    risks: [], acceptance: [], rollback: [], evidenceRefs: [],
    createdAt: version
  };
}

function conversationWithPlans(store, { current, history = [] }) {
  const conversation = {
    conversationId: 'conversation-plan-handoff',
    title: '计划交接',
    status: 'answered',
    intent: 'engineering',
    workspaceMode: 'engineering',
    workspaceRoot: '/tmp/project',
    permissionPreset: 'read-only',
    executionConfig: { executionMode: 'cloud' },
    channels: [], threads: {},
    ...(current ? { plan: current } : {}),
    ...(history.length > 0 ? { planHistory: history } : {})
  };
  store.upsertConversation(conversation);
  return conversation;
}

test('分类结果能解析 plan_intent / plan_version，认不出时留 null', () => {
  const verdict = parseRoutingVerdict('{"kind":"execution","read_project":true,"plan_intent":"confirm","plan_version":"2","reason":"按第二版实施"}');
  assert.equal(verdict.planIntent, 'confirm');
  assert.equal(verdict.planVersion, 2);
  assert.equal(parseRoutingVerdict('{"kind":"execution","reason":"新请求"}').planIntent, null);
  assert.equal(parseRoutingVerdict('{"kind":"execution","plan_intent":"乱写","plan_version":-1,"reason":"x"}').planIntent, null);
  assert.equal(parseRoutingVerdict('{"kind":"execution","plan_intent":"乱写","plan_version":-1,"reason":"x"}').planVersion, null);
});

test('分类问句带出当前/历史计划版本，但不夹带整份步骤', () => {
  const question = buildRoutingQuestion({
    text: '按第二版开始做',
    hasProject: true,
    plans: {
      current: { planId: 'plan-v2', version: 2, status: 'ready', goal: '写入 beta.txt' },
      history: [{ version: 1, status: 'superseded', goal: '写入 alpha.txt' }]
    }
  });
  assert.match(question, /用户的这句话：按第二版开始做/);
  assert.match(question, /当前 v2（ready）：写入 beta\.txt/);
  assert.match(question, /历史 v1（superseded）/);
  assert.doesNotMatch(question, /changeTargets|verification/);
});

test('自动档确认 v2：模型判定 confirm，应用核对后把 v2 快照交给任务', async () => {
  const store = fakeStore();
  const v2 = planArtifact(2, 'ready', '写入 beta.txt');
  const v1 = planArtifact(1, 'superseded', '写入 alpha.txt');
  conversationWithPlans(store, { current: v2, history: [v1] });
  let sawPlans = null;
  const { runner, submitted } = makePlannerRunner({
    store,
    routeWithModel: async input => {
      sawPlans = input.plans;
      return { kind: 'execution', reason: '按第二版实施', readsProject: true, planIntent: 'confirm', planVersion: 2 };
    }
  });
  const result = await runner.followup('conversation-plan-handoff', '按第二版开始做');
  assert.equal(sawPlans?.current?.version, 2);
  assert.equal(sawPlans?.history?.[0]?.version, 1);
  assert.equal(result.taskId, 'task-1');
  assert.deepEqual(submitted[0].acceptedConversationPlan, v2);
  const stored = store.getConversation('conversation-plan-handoff');
  const lastDecision = stored.turnDecisions?.at(-1);
  assert.equal(lastDecision?.taskKind, 'engineering_execution');
  assert.equal(lastDecision?.source, 'model');
  assert.equal(lastDecision?.planId, v2.planId);
  assert.equal(lastDecision?.planVersion, 2);
  assert.equal(lastDecision?.taskId, 'task-1');
  const texts = runner.messages('conversation-plan-handoff').map(message => message.text).join('\n');
  assert.match(texts, /模型判定.*确认会话计划 v2/);
  assert.match(texts, /会话计划 v2 已转交工程任务/);
});

test('自动档新实施请求：模型判 new，不继承旧计划', async () => {
  const store = fakeStore();
  const v2 = planArtifact(2, 'ready', '写入 beta.txt');
  conversationWithPlans(store, { current: v2, history: [planArtifact(1, 'superseded')] });
  const { runner, submitted } = makePlannerRunner({
    store,
    routeWithModel: async () => ({ kind: 'execution', reason: '另一件实施', readsProject: true, planIntent: 'new', planVersion: null })
  });
  const result = await runner.followup('conversation-plan-handoff', '再做另一件事：写 gamma.txt');
  assert.equal(result.taskId, 'task-1');
  assert.equal(submitted[0].acceptedConversationPlan, undefined);
});

test('引用已被替换的 v1：不建任务，明确要求确认当前版本', async () => {
  const store = fakeStore();
  const v2 = planArtifact(2, 'ready');
  conversationWithPlans(store, { current: v2, history: [planArtifact(1, 'superseded')] });
  const { runner, submitted } = makePlannerRunner({
    store,
    routeWithModel: async () => ({ kind: 'execution', reason: '按第一版实施', readsProject: true, planIntent: 'confirm', planVersion: 1 })
  });
  const result = await runner.followup('conversation-plan-handoff', '按第一版开始做');
  assert.equal(result.taskId, undefined);
  assert.equal(submitted.length, 0);
  const texts = runner.messages('conversation-plan-handoff').map(message => message.text).join('\n');
  assert.match(texts, /已被 v2 替换/);
});

test('引用不存在的版本：不建任务，指出当前可执行版本', async () => {
  const store = fakeStore();
  const v2 = planArtifact(2, 'ready');
  conversationWithPlans(store, { current: v2, history: [planArtifact(1, 'superseded')] });
  const { runner, submitted } = makePlannerRunner({
    store,
    routeWithModel: async () => ({ kind: 'execution', reason: '按第三版实施', readsProject: true, planIntent: 'confirm', planVersion: 3 })
  });
  const result = await runner.followup('conversation-plan-handoff', '按第三版开始做');
  assert.equal(result.taskId, undefined);
  assert.equal(submitted.length, 0);
  assert.match(runner.messages('conversation-plan-handoff').map(m => m.text).join('\n'), /没有找到计划 v3/);
});

test('继续讨论计划：模型判 discuss，收口为分析，不建任务', async () => {
  const store = fakeStore();
  conversationWithPlans(store, { current: planArtifact(2, 'ready') });
  const { runner, submitted } = makePlannerRunner({
    store,
    routeWithModel: async () => ({ kind: 'analysis', reason: '讨论第二版风险', readsProject: false, planIntent: 'discuss', planVersion: null })
  });
  const result = await runner.followup('conversation-plan-handoff', '第二版还有什么风险');
  assert.equal(result.taskId, undefined);
  assert.equal(submitted.length, 0);
});

test('追问带上同一会话的前文：指代能读懂，但仍按这句话判断是否读工程', () => {
  const question = buildRoutingQuestion({
    text: '+4',
    hasProject: true,
    conversationContext: ['user: 2+3 等于几', 'synthesis: 5']
  });
  assert.match(question, /同一会话的前文/);
  assert.match(question, /2\+3 等于几/);
  assert.match(question, /synthesis: 5/);
  assert.match(question, /是否需要读工程仍按这句话判断/);
  const plain = buildRoutingQuestion({ text: '+4', hasProject: true });
  assert.ok(!plain.includes('同一会话的前文'), '没有前文时不加空段落');
});


test('网页不再是执行档：默认模型主导，旧 web 归成 cloud，网页只回答不汇总', () => {
  assert.equal(DEFAULT_EXECUTION_CONFIG.executionMode, 'cloud');
  assert.equal(normalizeExecutionConfig({ executionMode: 'web' }).executionMode, 'cloud');
  assert.equal(normalizeExecutionConfig({ executionMode: 'local' }).executionMode, 'local');
  assert.equal(normalizeExecutionConfig({ executionMode: 'hybrid' }).executionMode, 'hybrid');

  const route = routeModels({
    executionMode: 'web',
    taskKind: 'answer',
    available: { web: ['w1'], local: ['l1'], cloud: ['c1'], cli: ['cli:q'] },
    selectedWebChannels: ['w1'],
    selectedCloudModels: [],
    selectedCliAgents: ['cli:q']
  });
  assert.equal(route.mode, 'cloud', '旧 web 档按云端主导读取');
  assert.ok(route.answerers.includes('w1'), '显式选中的网页来源仍参与回答');
  assert.ok(route.answerers.includes('cli:q'));
  assert.ok(!route.synthesizers.includes('w1'), '网页不能担任汇总/主导');
  assert.ok(route.synthesizers.every(id => !id.startsWith('w')), JSON.stringify(route.synthesizers));

  // 没有显式勾选时，网页源不自动加入。
  const notSelected = routeModels({
    executionMode: 'cloud',
    taskKind: 'answer',
    available: { web: ['w1'], local: [], cloud: ['c1'], cli: [] },
    selectedCloudModels: ['c1']
  });
  assert.ok(!notSelected.answerers.includes('w1'));
});
