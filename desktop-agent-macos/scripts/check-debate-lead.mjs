/**
 * 归属规则下的辩论主导方式：本地 / 云端 / 混合（旧 web 值归入混合）。
 *
 * 2026-11-06 用户裁决（见 docs/implementation/DEBATE_LEAD_MODES.md）：
 * 一种方式只用一类成员；只有一个成员也照常开；混合先综合决定采用哪一种。
 * 2026-12-14 起网页主导退役：网页只能作为来源，不进辩手 / 主导名单。
 *
 * 最该钉住的四件事：
 *
 * 1. 可用性来自 health()，不是「注册表里有这个名字」。没配 Key 的云端模型
 *    过去被算成可用成员，界面能发起、每轮都失败，双边辩论静默变单边。
 * 2. 归属方式只用同一类成员：本地主导不碰云端，云端主导不碰本地，
 *    混合先择一再严格只用那一类。
 * 3. 主导者、选人理由、被排除的成员都落盘，历史里查得到「这一场谁主导、
 *    怎么选的」，不是靠数组下标心算。
 * 4. 单成员自辩如实写进 warnings，不再拿「不足两位」跳过整场。
 *
 * Run with: npm run test:debate-lead
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DebateStore } from '../out-test/main/debate/store.js';
import { DebateOrchestrator } from '../out-test/main/debate/orchestrator.js';
import { LEGACY_LEAD } from '../out-test/main/debate/types.js';
import {
  kindFor,
  normalizeLeadMode,
  planLead,
  roleFor
} from '../out-test/main/debate/lead.js';

const QUESTION = '17 乘 3 应该等于 51 吗？';

/** 本机真实形态：3 个网页可用、1 个本地可用、云端没 Key。 */
const CANDIDATES = [
  { id: 'chatgpt', label: 'ChatGPT', type: 'web', available: true },
  { id: 'kimi', label: 'Kimi', type: 'web', available: true },
  { id: 'gemini', label: 'Gemini', type: 'web', available: true },
  { id: 'ollama:local-test:7b', label: 'Ollama · local-test:7b', type: 'local', available: true },
  { id: 'openai:gpt-4o-mini', label: 'OpenAI · gpt-4o-mini', type: 'cloud', available: false, detail: '还没有配置 API Key' }
];

/** 配好 Key 的形态，用来验证云端主导与混合择一。 */
const WITH_CLOUD = [
  ...CANDIDATES,
  { id: 'deepseek:chat', label: 'DeepSeek', type: 'cloud', available: true }
];

const plan = (mode, overrides = {}) => planLead({
  mode, strategy: 'standard', candidates: CANDIDATES, ...overrides
});

// ---------------------------------------------------------------------------
// planLead：归属方式决定用哪一类成员
// ---------------------------------------------------------------------------

test('模式收敛：web 归入 hybrid，非法值退回 hybrid，其余原样保留', () => {
  assert.equal(normalizeLeadMode('local'), 'local');
  assert.equal(normalizeLeadMode('cloud'), 'cloud');
  assert.equal(normalizeLeadMode('hybrid'), 'hybrid');
  // 网页主导已退役：网页只能是来源，旧值由混合（模型）接任。
  assert.equal(normalizeLeadMode('web'), 'hybrid');
  assert.equal(normalizeLeadMode('nope'), 'hybrid');
  assert.equal(normalizeLeadMode(undefined), 'hybrid');
});

test('协作计划：人数、并行/递进、交叉质疑与独立裁判要求都落盘', () => {
  const single = plan('local', { candidates: WITH_CLOUD });
  assert.equal(single.collaboration.shape, 'single_model');
  assert.equal(single.collaboration.participantCount, 1);
  assert.equal(single.collaboration.crossReview, false);
  assert.equal(single.collaboration.judge.required, true);
  assert.match(single.collaboration.summary, /单模型自辩/);

  const hybrid = plan('hybrid');
  assert.equal(hybrid.collaboration.shape, 'single_model');
  assert.equal(hybrid.collaboration.participantCount, 1);
  assert.equal(hybrid.collaboration.crossReview, false);
  assert.equal(hybrid.collaboration.judge.required, true);
  assert.match(hybrid.collaboration.summary, /单模型自辩/);

  const twoCloud = [
    { id: 'cloud-a', label: 'Cloud A', type: 'cloud', available: true },
    { id: 'cloud-b', label: 'Cloud B', type: 'cloud', available: true }
  ];
  const pair = planLead({ mode: 'cloud', strategy: 'truth', candidates: twoCloud });
  assert.equal(pair.collaboration.shape, 'pair_debate');
  assert.equal(pair.collaboration.withinRound, 'parallel');
  assert.equal(pair.collaboration.acrossRounds, 'progressive');

  const expert = planLead({ mode: 'cloud', strategy: 'expert', candidates: twoCloud });
  assert.equal(expert.collaboration.shape, 'expert_panel');
});

test('本地主导：只用本地模型，网页和云端一个都不进', () => {
  const p = plan('local', { candidates: WITH_CLOUD });
  assert.equal(p.lead.agentId, 'ollama:local-test:7b');
  assert.equal(p.lead.drivenBy, 'orchestrator');
  assert.deepEqual(p.participants, ['ollama:local-test:7b']);
  assert.deepEqual(p.debaters, ['ollama:local-test:7b']);
  assert.deepEqual(p.webOnly, []);
  assert.match(p.reason, /只用本地模型/);
  assert.ok(p.excluded.some(item => item.id === 'chatgpt' && /只使用本地模型成员/.test(item.reason)));
  assert.ok(p.excluded.some(item => item.id === 'deepseek:chat' && /只使用本地模型成员/.test(item.reason)));
  assert.ok(p.warnings.some(line => /只有一个可用成员/.test(line)));
});

test('旧网页主导请求归入混合：网页只能是来源，最终由本地模型接任', () => {
  const p = plan('web');
  assert.equal(p.lead.mode, 'hybrid', '请求值如实记下，但已收敛到混合');
  assert.equal(p.lead.agentId, 'ollama:local-test:7b');
  assert.deepEqual(p.participants, ['ollama:local-test:7b']);
  assert.deepEqual(p.debaters, ['ollama:local-test:7b']);
  assert.match(p.reason, /混合先综合决定采用本地主导/);
  assert.ok(!p.participants.some(id => ['chatgpt', 'kimi', 'gemini'].includes(id)), '网页不能当辩手');
});

test('云端主导：只用远程 API；没有可用云端时明确报错', () => {
  const p = planLead({ mode: 'cloud', strategy: 'standard', candidates: WITH_CLOUD });
  assert.equal(p.lead.agentId, 'deepseek:chat');
  assert.deepEqual(p.participants, ['deepseek:chat']);
  assert.deepEqual(p.debaters, ['deepseek:chat']);
  assert.deepEqual(p.webOnly, []);
  assert.ok(!p.participants.includes('ollama:local-test:7b'), '云端主导不得掺本地模型');
  assert.throws(() => plan('cloud'), /云端主导需要至少一个可用的远程 API 模型成员/);
});

test('混合：先综合决定采用一种方式，再严格只用那一类', () => {
  const p = plan('hybrid');
  assert.equal(p.lead.mode, 'hybrid');
  assert.ok(p.lead.agentId, '混合也要有一位主导');
  assert.match(p.reason, /混合先综合决定采用/);
  // 本机形态：云端没 Key，选本地，绝不把网页混进来。
  assert.match(p.reason, /本地主导/);
  assert.deepEqual(p.participants, ['ollama:local-test:7b']);
  assert.ok(p.warnings.some(line => /混合综合决定/.test(line)));
  // 有可用云端时优先云端，仍然只用那一类。
  const cloud = planLead({ mode: 'hybrid', strategy: 'standard', candidates: WITH_CLOUD });
  assert.match(cloud.reason, /云端主导/);
  assert.deepEqual(cloud.participants, ['deepseek:chat']);
});

test('关键回归：没有 Key 的云端模型不能被算作可用成员', () => {
  for (const mode of ['local', 'web', 'hybrid']) {
    const p = plan(mode);
    assert.ok(!p.participants.includes('openai:gpt-4o-mini'), `${mode} 把没 Key 的云端算进来了`);
    assert.ok(p.excluded.some(item => item.id === 'openai:gpt-4o-mini' && /API Key/.test(item.reason)));
    assert.ok(p.warnings.some(line => /当前不可用/.test(line)));
  }
  assert.throws(() => plan('cloud'), /云端主导/);
});

test('主辩可以由用户指定，理由随之改变；指定了非法 id 时按默认规则挑', () => {
  const p = plan('local', { leadAgentId: 'ollama:local-test:7b' });
  assert.equal(p.lead.agentId, 'ollama:local-test:7b');
  assert.match(p.lead.reason, /由你指定/);
  const fallback = plan('local', { leadAgentId: 'deepseek:chat' });
  assert.equal(fallback.lead.agentId, 'ollama:local-test:7b');
  assert.match(fallback.lead.reason, /第一个可用的本地模型/);
});

test('用户只勾选部分成员时，其余的不参与，且不会被记成「不可用」', () => {
  const p = plan('hybrid', { selected: ['chatgpt', 'kimi', 'ollama:local-test:7b'] });
  assert.deepEqual(p.openingSpeakers, ['ollama:local-test:7b']);
  assert.ok(!p.participants.includes('chatgpt'), '网页不能进辩手名单');
  assert.ok(p.excluded.some(item => item.id === 'chatgpt'), '被归属规则排除的要写明原因');
  assert.ok(!p.excluded.some(item => item.id === 'gemini'), '没勾选的成员不算被排除');
});

test('归属规则：只有一个可用成员也照常开，如实写明自辩', () => {
  const onlyWeb = [{ id: 'chatgpt', label: 'ChatGPT', type: 'web', available: true }];
  // 网页只能作为来源：没有任何本地/云端成员时如实报错，不拿网页凑一场辩论。
  assert.throws(() => planLead({ mode: 'web', strategy: 'standard', candidates: onlyWeb }), /云端主导/);
  assert.throws(() => planLead({ mode: 'hybrid', strategy: 'standard', candidates: onlyWeb }), /云端主导/);

  const oneLocal = [{ id: 'ollama:local-test:7b', label: 'Ollama', type: 'local', available: true }];
  const local = planLead({ mode: 'local', strategy: 'standard', candidates: oneLocal });
  assert.deepEqual(local.participants, ['ollama:local-test:7b']);
  assert.ok(local.warnings.some(line => /只有一个可用成员/.test(line)));

  assert.throws(() => planLead({ mode: 'cloud', strategy: 'standard', candidates: onlyWeb }), /云端主导/);
  assert.throws(() => planLead({ mode: 'local', strategy: 'standard', candidates: onlyWeb }), /本地主导/);
});

test('轮次与角色：第一轮建立观点、第二轮质疑、之后修正；只有对抗策略分正反', () => {
  assert.equal(kindFor(0), 'position');
  assert.equal(kindFor(1), 'question');
  assert.equal(kindFor(2), 'revision');
  const twoCloud = [
    { id: 'cloud-a', label: 'Cloud A', type: 'cloud', available: true },
    { id: 'cloud-b', label: 'Cloud B', type: 'cloud', available: true }
  ];
  const p = planLead({ mode: 'cloud', strategy: 'truth', candidates: twoCloud });
  assert.equal(roleFor(p, 'cloud-a', 0, 'truth'), 'proposer');
  assert.equal(roleFor(p, 'cloud-b', 0, 'truth'), 'peer');
  const adversarial = planLead({ mode: 'cloud', strategy: 'adversarial', candidates: twoCloud });
  assert.equal(roleFor(adversarial, 'cloud-a', 1, 'adversarial'), 'proposer');
  assert.equal(roleFor(adversarial, 'cloud-b', 1, 'adversarial'), 'critic');
});

// ---------------------------------------------------------------------------
// orchestrator：按计划跑，网页只收用户消息（第一轮是原话）
// ---------------------------------------------------------------------------

function harness(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-debate-lead-'));
  const store = new DebateStore(dir);
  const seen = [];
  const ask = async (agentId, task) => {
    seen.push({
      agentId,
      question: task.question,
      context: task.context ?? [],
      system: task.system ?? [],
      stage: task.stage
    });
    return {
      agentId,
      text: `${agentId} 的观点：条件不同，结论也不同。`,
      receivedAt: Date.now(),
      attribution: { requestId: 'r', note: 'test' },
      stage: task.stage,
      threadUrl: options.threadUrls?.[agentId]
    };
  };
  const orchestrator = new DebateOrchestrator(store, { ask });
  return {
    dir, store, seen, orchestrator,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

async function finish(h, state) {
  const saved = await h.orchestrator.waitFor(state.debateId, 8000);
  assert.equal(saved?.status, 'completed', `辩论没有正常结束：${saved?.status} ${saved?.stopReason ?? ''}`);
  return saved;
}

test('本地主导真跑：不碰网页，同一模型分饰质疑与修正也保留全部发言', async () => {
  const h = harness();
  try {
    const p = plan('local');
    // 假回答每轮一样，收敛判据会提前停；这里要验的是三轮都跑完，所以关掉自动收敛。
    const state = h.orchestrator.start(QUESTION, { strategy: 'deep', maxRounds: 3, leadMode: 'local', convergenceStop: false }, undefined, p);
    const saved = await finish(h, state);
    assert.equal(saved.lead.agentId, 'ollama:local-test:7b');
    assert.ok(h.seen.every(call => call.agentId === 'ollama:local-test:7b'), '本地主导不应向网页发送内容');
    assert.equal(saved.rounds.length, 3);
    assert.equal(saved.rounds[2].messages[0].kind, 'revision');
    assert.ok(saved.rounds[2].messages[0].targetMessageId, '自辩也要有明确的质疑对象');
    assert.ok(saved.plan.warnings.some(line => /只有一个可用成员/.test(line)));
    assert.deepEqual(saved.plan.webOnly, []);
  } finally {
    h.cleanup();
  }
});

test('云端主导真跑：只用远程 API 成员', async () => {
  const p = planLead({ mode: 'cloud', strategy: 'standard', candidates: WITH_CLOUD });
  const h = harness();
  try {
    const state = h.orchestrator.start(QUESTION, { strategy: 'standard', maxRounds: 2, leadMode: 'cloud' }, undefined, p);
    const saved = await finish(h, state);
    assert.deepEqual(saved.plan.participants, ['deepseek:chat']);
    assert.ok(h.seen.every(call => call.agentId === 'deepseek:chat'), '云端主导不应掺本地模型或网页');
  } finally {
    h.cleanup();
  }
});

test('混合真跑：先择一方式，全程只用那一类', async () => {
  const h = harness();
  try {
    const p = plan('hybrid');
    const state = h.orchestrator.start(QUESTION, { strategy: 'standard', maxRounds: 2, leadMode: 'hybrid' }, undefined, p);
    const saved = await finish(h, state);
    assert.match(saved.plan.reason, /混合先综合决定/);
    assert.deepEqual(saved.plan.participants, ['ollama:local-test:7b']);
    assert.ok(h.seen.every(call => call.agentId === 'ollama:local-test:7b'), '混合择一后不得混用其他类型');
  } finally {
    h.cleanup();
  }
});

test('主导信息落盘后重启可读，老文件没有 lead 时如实补成「未记录」', () => {
  const h = harness();
  try {
    const p = plan('local');
    const state = h.orchestrator.start(QUESTION, { strategy: 'standard', maxRounds: 1, leadMode: 'local' }, undefined, p);
    const reread = h.store.get(state.debateId);
    assert.equal(reread.lead.agentId, 'ollama:local-test:7b');
    assert.equal(reread.plan.reason, p.reason);

    const legacyId = 'legacy-debate-1';
    fs.writeFileSync(path.join(h.dir, `${legacyId}.json`), JSON.stringify({
      debateId: legacyId, question: QUESTION,
      config: { strategy: 'standard', maxRounds: 2, participants: ['a', 'b'], convergenceStop: true },
      status: 'completed', rounds: [], minorities: [], createdAt: 1, updatedAt: 1
    }));
    const legacy = h.store.get(legacyId);
    assert.equal(legacy.lead.label, LEGACY_LEAD.label);
    assert.match(legacy.lead.reason, /上线之前/);
    assert.equal(legacy.config.leadMode, 'hybrid');
    assert.deepEqual(legacy.plan.participants, []);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 不依赖云端：各归属方式只用自己那一类
// ---------------------------------------------------------------------------

test('没有云端 API 时各方式的名单', () => {
  const noCloud = [
    { id: 'chatgpt', label: 'ChatGPT', type: 'web', available: true },
    { id: 'kimi', label: 'Kimi', type: 'web', available: true },
    { id: 'ollama:local-test:7b', label: 'Ollama', type: 'local', available: true }
  ];
  const local = planLead({ mode: 'local', strategy: 'standard', candidates: noCloud });
  assert.deepEqual(local.participants, ['ollama:local-test:7b']);
  // 旧 web 值归混合：网页不进名单，由本地模型接任。
  const web = planLead({ mode: 'web', strategy: 'standard', candidates: noCloud });
  assert.match(web.reason, /混合先综合决定采用本地主导/);
  assert.deepEqual(web.participants, ['ollama:local-test:7b']);
  const hybrid = planLead({ mode: 'hybrid', strategy: 'standard', candidates: noCloud });
  assert.match(hybrid.reason, /本地主导/);
  assert.deepEqual(hybrid.participants, ['ollama:local-test:7b']);
  assert.throws(() => planLead({ mode: 'cloud', strategy: 'standard', candidates: noCloud }), /云端主导/);
});

test('只有网页通道时明确报错：网页只能作为来源，不能当辩手', () => {
  const webOnly = [
    { id: 'chatgpt', label: 'ChatGPT', type: 'web', available: true },
    { id: 'kimi', label: 'Kimi', type: 'web', available: true }
  ];
  assert.throws(() => planLead({ mode: 'web', strategy: 'standard', candidates: webOnly }), /云端主导/);
  assert.throws(() => planLead({ mode: 'hybrid', strategy: 'standard', candidates: webOnly }), /云端主导/);
});
