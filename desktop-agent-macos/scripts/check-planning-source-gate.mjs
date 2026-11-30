import assert from 'node:assert/strict';
import test from 'node:test';
import { selectWebPlanningSource } from '../out-test/main/execution/planning-source-gate.js';

const source = (id, label, planning = false, enabled = true) => ({
  id, label, planning, enabled, glyph: id.slice(0, 1), url: `https://${id}.example`, hosts: [`${id}.example`]
});
const status = (id, label, overrides = {}) => ({
  id, label, sourceType: 'web', available: true, loggedIn: true, pageReady: true, generating: false,
  ...overrides
});
const deepseek = source('deepseek', 'DeepSeek', true);
const chatgpt = source('chatgpt', 'ChatGPT');
const kimi = source('kimi', 'Kimi');

test('显式勾选的关闭源必须点名阻止，不能误查默认源', () => {
  const result = selectWebPlanningSource({
    sources: [deepseek, chatgpt, { ...kimi, enabled: false }],
    statuses: [status('deepseek', 'DeepSeek'), status('chatgpt', 'ChatGPT')],
    selectedWebChannels: ['kimi']
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /Kimi/);
  assert.match(result.error, /还没启用/);
  assert.doesNotMatch(result.error, /ChatGPT|DeepSeek/);
});

test('显式勾选的可用源优先于默认规划源', () => {
  const result = selectWebPlanningSource({
    sources: [deepseek, chatgpt],
    statuses: [status('deepseek', 'DeepSeek'), status('chatgpt', 'ChatGPT')],
    selectedWebChannels: ['chatgpt']
  });
  assert.equal(result.ok, true);
  assert.equal(result.source.id, 'chatgpt');
});

test('显式勾选但未登录的源给出自己的登录原因', () => {
  const result = selectWebPlanningSource({
    sources: [deepseek, chatgpt],
    statuses: [status('deepseek', 'DeepSeek'), status('chatgpt', 'ChatGPT', { loggedIn: false, detail: '请登录 ChatGPT' })],
    selectedWebChannels: ['chatgpt']
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /ChatGPT 未登录/);
  assert.match(result.error, /请登录 ChatGPT/);
  assert.doesNotMatch(result.error, /DeepSeek/);
});

test('空勾选名单不解释成全部网页源', () => {
  const result = selectWebPlanningSource({
    sources: [deepseek, chatgpt],
    statuses: [status('deepseek', 'DeepSeek'), status('chatgpt', 'ChatGPT')],
    selectedWebChannels: []
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /没有勾选网页通道/);
});

test('未知或已删除的勾选源要点名，不回退默认源', () => {
  const result = selectWebPlanningSource({
    sources: [deepseek, chatgpt],
    statuses: [status('deepseek', 'DeepSeek'), status('chatgpt', 'ChatGPT')],
    selectedWebChannels: ['gone']
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /gone/);
  assert.match(result.error, /未知|不存在|已删除/);
});

test('无显式勾选时保留规划源优先与可用源回退', () => {
  const preferred = selectWebPlanningSource({
    sources: [deepseek, chatgpt],
    statuses: [status('deepseek', 'DeepSeek'), status('chatgpt', 'ChatGPT')]
  });
  assert.equal(preferred.ok, true);
  assert.equal(preferred.source.id, 'deepseek');

  const fallback = selectWebPlanningSource({
    sources: [deepseek, chatgpt],
    statuses: [status('deepseek', 'DeepSeek', { loggedIn: false }), status('chatgpt', 'ChatGPT')]
  });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.source.id, 'chatgpt');
});

test('点名的网页主导在勾选名单内时优先', () => {
  const result = selectWebPlanningSource({
    sources: [deepseek, chatgpt, kimi],
    statuses: [status('deepseek', 'DeepSeek'), status('chatgpt', 'ChatGPT'), status('kimi', 'Kimi')],
    selectedWebChannels: ['chatgpt', 'kimi'],
    leadAgentId: 'web:kimi'
  });
  assert.equal(result.ok, true);
  assert.equal(result.source.id, 'kimi');
});

test('界面保存的普通网页 id 也能点名主导，不能 silently 改选另一条', () => {
  const result = selectWebPlanningSource({
    sources: [deepseek, chatgpt, kimi],
    statuses: [status('deepseek', 'DeepSeek'), status('chatgpt', 'ChatGPT'), status('kimi', 'Kimi')],
    selectedWebChannels: ['chatgpt', 'kimi'],
    leadAgentId: 'kimi'
  });
  assert.equal(result.ok, true);
  assert.equal(result.source.id, 'kimi');
});

test('没有勾选名单时，普通或 web: 点名的网页主导仍优先', () => {
  for (const leadAgentId of ['kimi', 'web:kimi']) {
    const result = selectWebPlanningSource({
      sources: [deepseek, chatgpt, kimi],
      statuses: [status('deepseek', 'DeepSeek'), status('chatgpt', 'ChatGPT'), status('kimi', 'Kimi')],
      leadAgentId
    });
    assert.equal(result.ok, true);
    assert.equal(result.source.id, 'kimi');
  }
});

test('未知 web: 点名必须报错，不能静默换成默认规划源', () => {
  const result = selectWebPlanningSource({
    sources: [deepseek, chatgpt],
    statuses: [status('deepseek', 'DeepSeek'), status('chatgpt', 'ChatGPT')],
    leadAgentId: 'web:gone'
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /gone/);
  assert.match(result.error, /不存在|已删除/);
});

test('正在生成的显式源不换源，明确让用户等待', () => {
  const result = selectWebPlanningSource({
    sources: [deepseek, chatgpt],
    statuses: [status('deepseek', 'DeepSeek'), status('chatgpt', 'ChatGPT', { generating: true })],
    selectedWebChannels: ['chatgpt']
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /ChatGPT 正在生成/);
  assert.doesNotMatch(result.error, /DeepSeek/);
});
