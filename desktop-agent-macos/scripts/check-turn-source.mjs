/**
 * 本轮来源：单次覆盖、四类选人、同源上下文与引用材料。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { applyTurnSource } from '../out-test/main/execution/turn-source.js';
import { selectParticipants } from '../out-test/main/execution/policy.js';
import { composeQuestionWithReferences, sameSourceContext } from '../out-test/shared/conversation.js';
import { CliAnswerAgent } from '../out-test/main/execution/cli-answer-agent.js';
import { ExecutionPool } from '../out-test/main/execution/execution-pool.js';

const base = {
  executionMode: 'cloud',
  collaborationProfile: 'single-model',
  selectedCloudModels: ['base:model'],
  selectedCliAgents: [],
  selectedWebChannels: [],
  selectedLocalModels: [],
  leadAgentId: 'base:model'
};

const webAgents = [{ id: 'chatgpt', label: 'ChatGPT', sourceType: 'web' }];
const extraAgents = [
  { id: 'base:model', label: 'Base', sourceType: 'cloud' },
  { id: 'other:model', label: 'Other', sourceType: 'cloud' },
  { id: 'local-one', label: 'Local One', sourceType: 'local' },
  { id: 'local-two', label: 'Local Two', sourceType: 'local' }
];
const cliAgents = [{ id: 'cli:qoder', label: 'Qoder', sourceType: 'cli' }];

function selection(source) {
  return selectParticipants(applyTurnSource(base, source), webAgents, extraAgents, cliAgents);
}

test('本轮来源把回答者裁到唯一一个，四类来源都适用', () => {
  assert.deepEqual([...selection({ kind: 'web', id: 'chatgpt', label: 'ChatGPT' }).answerIds], ['chatgpt']);
  assert.deepEqual([...selection({ kind: 'cli', id: 'cli:qoder', label: 'Qoder' }).answerIds], ['cli:qoder']);
  assert.deepEqual([...selection({ kind: 'cloud', id: 'other:model', label: 'Other' }).answerIds], ['other:model']);
  assert.deepEqual([...selection({ kind: 'local', id: 'local-one', label: 'Local One' }).answerIds], ['local-one']);

  // 没有点名的下一轮仍用原配置：base 模型，未被临时覆盖污染。
  const normal = selectParticipants(base, webAgents, extraAgents, cliAgents);
  assert.deepEqual([...normal.answerIds], ['base:model']);
});

test('同源上下文只取该来源答过的轮次', () => {
  const messages = [
    { messageId: 'u1', conversationId: 'c', role: 'user', text: 'A 的问题', at: 1 },
    { messageId: 'a1', conversationId: 'c', role: 'channel', channelId: 'A', text: 'A 的回答', at: 2 },
    { messageId: 'u2', conversationId: 'c', role: 'user', text: 'B 的问题', at: 3 },
    { messageId: 'b1', conversationId: 'c', role: 'channel', channelId: 'B', text: 'B 的回答', at: 4 },
    { messageId: 'u3', conversationId: 'c', role: 'user', text: 'A 的追问', at: 5 },
    { messageId: 'a2', conversationId: 'c', role: 'channel', channelId: 'A', text: 'A 的第二个回答', at: 6 }
  ];
  const forA = sameSourceContext(messages, 'A');
  assert.equal(forA.length, 2);
  assert.match(forA[0], /A 的问题/);
  assert.match(forA[0], /A 的回答/);
  assert.doesNotMatch(forA.join('\n'), /B 的问题|B 的回答/);
  const forB = sameSourceContext(messages, 'B');
  assert.equal(forB.length, 1);
  assert.match(forB[0], /B 的回答/);
});

test('引用材料作为明确来源附在问题后，原问题保留', () => {
  const text = composeQuestionWithReferences('比较这两种说法', [
    { sourceLabel: '观点A', text: '第一种说法' },
    { sourceLabel: '观点B', text: '第二种说法' }
  ]);
  assert.match(text, /^比较这两种说法/);
  assert.match(text, /【引用材料 1】来源：观点A\n第一种说法/);
  assert.match(text, /【引用材料 2】来源：观点B\n第二种说法/);
  assert.equal(composeQuestionWithReferences('原样问题', []), '原样问题');
});


test('CLI 续会失效时返回失败，不静默改开新会话', async () => {
  const agent = new CliAnswerAgent('test-cli', {
    view: id => ({
      id, label: 'Test CLI', command: 'test', args: [], enabled: true,
      detected: true, headless: 'verified', available: true,
      version: '1.0.0', nativeExecutionStatus: 'unverified'
    }),
    run: async input => {
      if (input.resumeSessionId) throw new Error('No conversation found with session ID');
      return {
        text: 'new session', exitCode: 0, timedOut: false, cancelled: false,
        durationMs: 1, stderrTail: '', cliVersion: '1.0.0', errorClassification: null,
        sessionId: 'new-session'
      };
    },
    cancel: () => true
  });
  await assert.rejects(
    agent.ask({ question: '继续', stage: 'followup', resumeSessionId: 'stale-session' }),
    /No conversation found/
  );
});

test('模型失败时向上抛真实错误，不冒充回答', async () => {
  const failing = {
    id: 'cloud:bad', label: 'Bad', sourceType: 'cloud',
    async health() { return { id: 'cloud:bad', label: 'Bad', available: true, loggedIn: true, pageReady: true, generating: false }; },
    async ask() { throw new Error('provider 503'); },
    cancel() {}
  };
  const base = { all: async () => [], available: async () => [], ask: async () => { throw new Error('unused'); } };
  const pool = new ExecutionPool(base, [failing], new Set(['cloud:bad']), new Set());
  await assert.rejects(pool.ask('cloud:bad', { question: 'q', stage: 'initial' }), /provider 503/);
});
