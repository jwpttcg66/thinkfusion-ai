import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AgentStore } from '../out-test/main/store.js';
import {
  contextComponentMarker,
  isContextComponentEvent
} from '../out-test/shared/context-component-events.js';
import { pluginForMcpConnection } from '../out-test/shared/plugins.js';
import { mergeConversationTimeline } from '../out-test/shared/conversation-timeline.js';
import { buildTaskConversation } from '../out-test/shared/task-conversation.js';
import { conversationEventToTaskEvent } from '../out-test/shared/task-events.js';

const skillLoaded = {
  type: 'context.skill.loaded',
  contextEventId: 'ctx-skill-1',
  at: 110,
  conversationId: 'c1',
  taskId: 't1',
  runId: 'r1',
  roundId: 'round-1',
  status: 'loaded',
  skill: {
    id: 'engineering-design',
    name: '工程方案设计',
    version: '1.2.0',
    source: '内置技能',
    sourceKind: 'builtin',
    trigger: '问题涉及架构与接口设计'
  },
  detail: '已拼入本轮 system'
};

const pluginUsed = {
  type: 'context.plugin.used',
  contextEventId: 'ctx-plugin-1',
  at: 130,
  conversationId: 'c1',
  taskId: 't1',
  runId: 'r1',
  roundId: 'round-1',
  stepId: 'step-1',
  callId: 'call-1',
  status: 'used',
  plugin: {
    id: 'idea-tools',
    name: 'IDEA 工具',
    version: '0.4.0',
    connectionId: 'jetbrains',
    tool: 'search_symbol'
  },
  detail: '已发起 MCP 工具调用：jetbrains / search_symbol'
};

test('技能与插件事件在对话投影里按发生时间插入，并保留详情关联', () => {
  const entries = buildTaskConversation([
    { type: 'round.started', at: 100, taskId: 't1', roundId: 'round-1', roundNumber: 1, inputType: 'user_prompt' },
    skillLoaded,
    pluginUsed,
    { type: 'round.peer', at: 140, taskId: 't1', roundId: 'round-1', memberId: 'lead', label: '主导', status: 'started' }
  ], { prompt: '分析 Java 调用链' });

  const skillIndex = entries.findIndex(entry => entry.kind === 'note' && entry.subtype === 'skill');
  const pluginIndex = entries.findIndex(entry => entry.kind === 'note' && entry.subtype === 'plugin');
  const memberIndex = entries.findIndex(entry => entry.kind === 'member');
  assert.ok(skillIndex >= 0 && pluginIndex >= 0 && memberIndex >= 0);
  assert.ok(skillIndex < pluginIndex && pluginIndex < memberIndex);

  const skill = entries[skillIndex];
  assert.equal(skill.kind, 'note');
  assert.match(skill.text, /技能「工程方案设计」已加载到本轮上下文/);
  assert.match(skill.detail, /触发：问题涉及架构与接口设计/);
  assert.match(skill.detail, /事件：ctx-skill-1/);

  const plugin = entries[pluginIndex];
  assert.equal(plugin.kind, 'note');
  assert.match(plugin.text, /插件「IDEA 工具」参与/);
  assert.match(plugin.detail, /工具：search_symbol/);
  assert.match(plugin.detail, /调用：call-1/);
});

test('插件技能在标题里显示插件名，失败状态不伪装成已加载', () => {
  const marker = contextComponentMarker({
    ...skillLoaded,
    status: 'loaded',
    skill: {
      ...skillLoaded.skill,
      id: 'review-java',
      name: 'Java 审核',
      pluginId: 'idea-tools',
      pluginName: 'IDEA 工具',
      pluginVersion: '0.4.0'
    }
  });
  assert.equal(marker.component, 'skill');
  assert.match(marker.title, /插件「IDEA 工具」的技能「Java 审核」已加载到本轮上下文/);

  const failed = contextComponentMarker({
    ...skillLoaded,
    contextEventId: 'ctx-skill-failed',
    status: 'failed',
    detail: '技能副本缺失'
  });
  assert.equal(failed.tone, 'error');
  assert.match(failed.title, /未加载/);
  assert.match(failed.detail, /加载失败，本轮没有注入/);
});

test('普通会话事件映射后可持久化并回放技能/插件参与', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-context-events-'));
  const file = path.join(dir, 'agent-store.json');
  const store = new AgentStore(file);
  for (const event of [skillLoaded, pluginUsed]) {
    const mapped = conversationEventToTaskEvent(event, {
      eventId: event.contextEventId,
      sequence: store.nextRunSequence(event.conversationId)
    });
    assert.ok(mapped);
    assert.equal(mapped.taskId, event.conversationId);
    assert.equal(mapped.phase, 'understanding');
    assert.equal(mapped.payload.contextEventId, event.contextEventId);
    assert.equal(isContextComponentEvent(mapped.payload), true);
    store.appendRunEvent(mapped);
  }
  const reloaded = new AgentStore(file).listRunEvents('c1');
  assert.deepEqual(reloaded.map(event => event.type), ['context.skill.loaded', 'context.plugin.used']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('普通对话按时间把技能/插件记录插在提问和回答之间', () => {
  const messages = [
    { messageId: 'u1', conversationId: 'c1', role: 'user', text: '分析工程', at: 100 },
    { messageId: 'a1', conversationId: 'c1', role: 'channel', channelId: 'cloud:lead', text: '回答', at: 200 }
  ];
  const markers = [
    contextComponentMarker({ ...skillLoaded, at: 100, conversationId: 'c1' }),
    contextComponentMarker({ ...pluginUsed, at: 150, conversationId: 'c1' })
  ];
  const timeline = mergeConversationTimeline(messages, markers);
  assert.deepEqual(timeline.map(item => item.kind === 'message' ? item.message.messageId : item.marker.dedupeKey), [
    'u1',
    'ctx-skill-1',
    'ctx-plugin-1',
    'a1'
  ]);
});

test('MCP 调用只归属到启用且声明了该连接的插件', () => {
  const plugin = (overrides = {}) => ({
    id: 'idea-tools',
    name: 'IDEA 工具',
    description: '',
    enabled: true,
    sourceKind: 'directory',
    sourcePath: '/tmp/idea-tools',
    installedAt: 1,
    updatedAt: 1,
    current: {
      version: '0.4.0',
      dir: '/tmp/idea-tools/0.4.0',
      fingerprint: 'fp',
      installedAt: 1,
      manifest: {
        schemaVersion: 1,
        id: 'idea-tools',
        name: 'IDEA 工具',
        version: '0.4.0',
        skills: [],
        connections: [{ id: 'jetbrains', name: 'IDEA MCP', required: true }],
        permissions: { mcpTools: ['search_symbol'], filesystem: 'read-only' }
      },
      skillIds: [],
      skillVersions: {},
      compatibilityOk: true
    },
    versions: [],
    ...overrides
  });

  assert.equal(pluginForMcpConnection([plugin()], 'jetbrains', 'search_symbol')?.id, 'idea-tools');
  assert.equal(pluginForMcpConnection([plugin()], 'jetbrains', 'write_file'), null);
  assert.equal(pluginForMcpConnection([plugin({ enabled: false })], 'jetbrains', 'search_symbol'), null);
  assert.equal(pluginForMcpConnection([plugin({ uninstalled: true })], 'jetbrains', 'search_symbol'), null);
  assert.equal(pluginForMcpConnection([plugin()], 'other-server', 'search_symbol'), null);
  assert.equal(pluginForMcpConnection([plugin(), plugin({ id: 'other-plugin' })], 'jetbrains', 'search_symbol'), null);
});

test('两条主对话渲染都消费技能/插件事件，而不是只写进日志', () => {
  const read = file => fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
  const conversation = read('renderer/src/components/ConversationView.tsx');
  assert.match(conversation, /mergeConversationTimeline/);
  assert.match(conversation, /<ContextActivity/);
  assert.match(conversation, /onConversationEvent/);

  const task = read('renderer/src/components/engineering/TaskConversation.tsx');
  assert.match(task, /data-note-subtype/);

  const projection = read('shared/task-conversation.ts');
  assert.match(projection, /context\.skill\.loaded/);
  assert.match(projection, /context\.plugin\.used/);
});
