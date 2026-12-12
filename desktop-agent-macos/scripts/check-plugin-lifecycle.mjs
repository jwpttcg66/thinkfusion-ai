/**
 * 声明式插件生命周期：安装、启停、升级、回退、权限复核、连接缺失与卸载。
 * 插件只声明技能与连接，不携带凭据；连接由外部 MCP 配置检查。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { SkillStore } from '../out-test/main/skills/store.js';
import { PluginStore } from '../out-test/main/plugins/store.js';
import { buildIdeaAnalysisHint } from '../out-test/main/plugins/idea-preference.js';

function writeSkill(root, name, version, body) {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'SKILL.md'), [
    '---', `name: ${name}`, `description: ${name} ${version}`, `version: ${version}`, '---', '', body
  ].join('\n'));
}

function writePlugin(root, input) {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  writeSkill(path.join(root, 'skills', 'java'), 'plugin-java', input.version, input.body);
  const memoryTools = input.memoryEnhancer
    ? [...new Set(Object.values(input.memoryEnhancer.tools ?? {}).filter(Boolean))]
    : undefined;
  fs.writeFileSync(path.join(root, 'thinkfusion-plugin.json'), JSON.stringify({
    schemaVersion: 1,
    id: 'idea-java-analysis',
    name: 'IDEA Java 分析',
    version: input.version,
    description: 'Java 技能 + IDEA 连接声明',
    ...(input.compatibility ? { compatibility: { thinkfusion: input.compatibility } } : {}),
    skills: [{ path: 'skills/java' }],
    features: [{ id: 'java-semantic-analysis', label: '优先使用 IDEA 分析 Java 工程' }],
    connections: input.connections ?? [{ id: 'jetbrains', name: 'IntelliJ IDEA MCP', required: true }],
    ...(input.memoryEnhancer ? { memoryEnhancer: input.memoryEnhancer } : {}),
    permissions: {
      mcpTools: input.mcpTools ?? memoryTools ?? ['search_symbol', 'analyze_calls'],
      filesystem: input.filesystem ?? 'read-only'
    }
  }, null, 2));
}

function memoryEnhancerDeclaration(overrides = {}) {
  const base = {
    schemaVersion: 1,
    id: 'idea-memory-observer',
    name: 'IDEA Memory Observer',
    version: '1.0.0',
    connectionId: 'jetbrains',
    capabilities: ['observe', 'search'],
    tools: {
      health: 'health_check',
      observe: 'observe_event',
      search: 'search_memory',
      delete: 'delete_scope'
    },
    allowsGlobal: false,
    dedicatedConnection: true,
    timeoutMs: 3_000,
    maxResults: 5,
    maxEventChars: 1_000,
    dataPolicy: {
      retention: 30,
      deleteOnDisable: true,
      externalDeletion: 'tool'
    }
  };
  return {
    ...base,
    ...overrides,
    tools: { ...base.tools, ...(overrides.tools ?? {}) },
    dataPolicy: { ...base.dataPolicy, ...(overrides.dataPolicy ?? {}) }
  };
}

function harness(root) {
  const skills = new SkillStore({ rootDir: path.join(root, 'skills-store') });
  const plugins = new PluginStore({
    rootDir: path.join(root, 'plugins-store'),
    appVersion: '0.3.0',
    skills,
    connectionExists: id => id === 'jetbrains'
  });
  return { skills, plugins };
}

test('插件安装、启停、升级、回退与旧任务版本冻结', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-plugin-'));
  const { skills, plugins } = harness(root);
  const v1Dir = path.join(root, 'plugin-v1');
  writePlugin(v1Dir, { version: '1.0.0', body: '插件技能第一版' });

  const installed = plugins.install(v1Dir);
  assert.equal(installed.record.id, 'idea-java-analysis');
  assert.equal(installed.record.enabled, true);
  assert.equal(installed.needsPermissionReview, false);
  const view = plugins.view(installed.record);
  assert.equal(view.connections[0].configured, true);
  assert.deepEqual(view.missingConnections, []);
  assert.equal(view.skills.length, 1);
  const skillId = view.skills[0].id;
  const frozen = skills.resolveForTask([skillId])[0];
  assert.equal(frozen.pluginId, 'idea-java-analysis');
  assert.equal(frozen.pluginVersion, '1.0.0');

  plugins.setEnabled('idea-java-analysis', false);
  assert.equal(skills.get(skillId).enabled, false);
  assert.equal(skills.list({ enabledOnly: true }).some(item => item.id === skillId), false);
  plugins.setEnabled('idea-java-analysis', true);
  assert.equal(skills.get(skillId).enabled, true);

  const v2Dir = path.join(root, 'plugin-v2');
  writePlugin(v2Dir, { version: '1.1.0', body: '插件技能第二版' });
  const upgraded = plugins.upgrade('idea-java-analysis', v2Dir);
  assert.equal(upgraded.upgraded, true);
  assert.equal(upgraded.record.current.version, '1.1.0');
  assert.equal(upgraded.record.current.skillIds[0], skillId, '插件升级必须保持技能稳定 id');
  assert.equal(skills.get(skillId).current.version, '1.1.0');
  const oldRead = skills.readForTask(frozen);
  assert.equal(oldRead.ok, true);
  assert.match(oldRead.body, /第一版/);
  const v2Frozen = skills.resolveForTask([skillId])[0];
  assert.equal(v2Frozen.version, '1.1.0');
  const v2Read = skills.readForTask(v2Frozen);
  assert.equal(v2Read.ok, true);
  assert.match(v2Read.body, /第二版/);

  const rolled = plugins.view(plugins.rollback('idea-java-analysis'));
  assert.equal(rolled.current.version, '1.0.0');
  assert.equal(skills.get(skillId).current.version, '1.0.0');
  assert.match(skills.readForTask(skills.resolveForTask([skillId])[0]).body, /第一版/);
  const rolledRead = skills.readForTask(v2Frozen);
  assert.equal(rolledRead.ok, true, '回退后旧任务冻结的 1.1 副本仍可读');
  assert.match(rolledRead.body, /第二版/);
});

test('升级新增权限必须重新确认，连接缺失可见', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-plugin-perm-'));
  const { plugins } = harness(root);
  const v1 = path.join(root, 'v1');
  writePlugin(v1, { version: '1.0.0', body: 'v1', mcpTools: ['search_symbol'] });
  plugins.install(v1);

  const v2 = path.join(root, 'v2');
  writePlugin(v2, { version: '2.0.0', body: 'v2', mcpTools: ['search_symbol', 'apply_patch'] });
  const upgraded = plugins.upgrade('idea-java-analysis', v2);
  assert.equal(upgraded.needsPermissionReview, true);
  assert.deepEqual(upgraded.permissionDelta.addedTools, ['apply_patch']);
  assert.equal(upgraded.record.enabled, false);
  const skillId = upgraded.record.current.skillIds[0];
  assert.equal(plugins.view(upgraded.record).skills[0].enabled, false, '待权限确认时技能不能被选中');
  assert.equal(plugins.view(upgraded.record).skills[0].version, '2.0.0');
  assert.throws(() => plugins.setEnabled('idea-java-analysis', true), /新增权限/);
  const accepted = plugins.setEnabled('idea-java-analysis', true, { acceptPermissions: true });
  assert.equal(accepted.enabled, true);
  assert.equal(accepted.needsPermissionReview, undefined);

  const v3 = path.join(root, 'v3');
  writePlugin(v3, {
    version: '3.0.0', body: 'v3', mcpTools: ['search_symbol'],
    connections: [{ id: 'missing-idea', name: 'Missing IDEA', required: true }]
  });
  const missing = plugins.view(plugins.upgrade('idea-java-analysis', v3).record);
  assert.deepEqual(missing.missingConnections, ['missing-idea']);
  assert.equal(missing.connections[0].configured, false);
});

test('升级新增或扩大记忆增强器权限必须复核，缩小或不变不误报', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-plugin-memory-perm-'));
  const { plugins } = harness(root);
  const pluginId = 'idea-java-analysis';
  const baseConnections = [{ id: 'jetbrains', name: 'IntelliJ IDEA MCP', required: true }];

  writePlugin(path.join(root, 'v1'), {
    version: '1.0.0',
    body: 'v1',
    mcpTools: ['search_symbol']
  });
  plugins.install(path.join(root, 'v1'));

  writePlugin(path.join(root, 'v2'), {
    version: '2.0.0',
    body: 'v2',
    connections: baseConnections,
    memoryEnhancer: memoryEnhancerDeclaration({ allowsGlobal: true })
  });
  const added = plugins.upgrade(pluginId, path.join(root, 'v2'));
  assert.equal(added.needsPermissionReview, true);
  assert.equal(added.record.enabled, false);
  assert.ok(added.permissionDelta.memoryEnhancerExpansion.includes('新增外部记忆增强器'));
  assert.ok(added.permissionDelta.memoryEnhancerExpansion.includes('允许 GLOBAL 外发'));
  plugins.setEnabled(pluginId, true, { acceptPermissions: true });

  writePlugin(path.join(root, 'v3'), {
    version: '2.0.1',
    body: 'v3',
    connections: baseConnections,
    memoryEnhancer: memoryEnhancerDeclaration({ allowsGlobal: true })
  });
  const unchanged = plugins.upgrade(pluginId, path.join(root, 'v3'));
  assert.equal(unchanged.needsPermissionReview, false);
  assert.equal(unchanged.permissionDelta.memoryEnhancerExpansion, undefined);
  assert.equal(unchanged.record.enabled, true);

  writePlugin(path.join(root, 'v4'), {
    version: '2.1.0',
    body: 'v4',
    connections: baseConnections,
    memoryEnhancer: memoryEnhancerDeclaration({
      allowsGlobal: true,
      capabilities: ['search'],
      tools: { observe: undefined },
      maxResults: 3,
      maxEventChars: 500,
      dataPolicy: { retention: 'session' }
    })
  });
  const reduced = plugins.upgrade(pluginId, path.join(root, 'v4'));
  assert.equal(reduced.needsPermissionReview, false);
  assert.equal(reduced.permissionDelta.memoryEnhancerExpansion, undefined);
  assert.equal(reduced.record.enabled, true);

  writePlugin(path.join(root, 'v5'), {
    version: '2.2.0',
    body: 'v5',
    connections: baseConnections,
    memoryEnhancer: memoryEnhancerDeclaration({
      allowsGlobal: true,
      capabilities: ['observe', 'search']
    })
  });
  const expanded = plugins.upgrade(pluginId, path.join(root, 'v5'));
  assert.equal(expanded.needsPermissionReview, true);
  assert.match(expanded.record.reviewReason, /增强器能力 observe/);
  assert.match(expanded.record.reviewReason, /增强器工具 observe/);
  plugins.setEnabled(pluginId, true, { acceptPermissions: true });

  writePlugin(path.join(root, 'v6'), {
    version: '2.3.0',
    body: 'v6',
    connections: baseConnections,
    memoryEnhancer: memoryEnhancerDeclaration({
      allowsGlobal: true,
      maxResults: 10,
      maxEventChars: 4_000,
      dataPolicy: {
        retention: 90,
        deleteOnDisable: false,
        externalDeletion: 'manual'
      }
    })
  });
  const policy = plugins.upgrade(pluginId, path.join(root, 'v6'));
  assert.equal(policy.needsPermissionReview, true);
  assert.match(policy.record.reviewReason, /最大返回数 5 → 10/);
  assert.match(policy.record.reviewReason, /外部保留 30 天 → 90 天/);
  assert.match(policy.record.reviewReason, /关闭时不再自动删除外部副本/);
  assert.match(policy.record.reviewReason, /外部删除从工具改为人工/);
  plugins.setEnabled(pluginId, true, { acceptPermissions: true });

  writePlugin(path.join(root, 'v7'), {
    version: '2.4.0',
    body: 'v7',
    connections: [
      ...baseConnections,
      { id: 'claude-mem', name: 'Claude-Mem', required: true }
    ],
    memoryEnhancer: memoryEnhancerDeclaration({
      allowsGlobal: true,
      connectionId: 'claude-mem',
      maxResults: 10,
      maxEventChars: 4_000,
      dataPolicy: { retention: 90 }
    })
  });
  const connection = plugins.upgrade(pluginId, path.join(root, 'v7'));
  assert.equal(connection.needsPermissionReview, true);
  assert.match(connection.record.reviewReason, /MCP 连接 jetbrains → claude-mem/);
});

test('兼容范围不满足时拒绝安装，卸载后保留墓碑', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-plugin-bad-'));
  const { plugins } = harness(root);
  const bad = path.join(root, 'bad');
  writePlugin(bad, { version: '1.0.0', body: 'bad', compatibility: '>=9.0.0' });
  assert.throws(() => plugins.install(bad), /要求 ThinkFusion/);

  const good = path.join(root, 'good');
  writePlugin(good, { version: '1.0.0', body: 'good' });
  plugins.install(good);
  const removed = plugins.uninstall('idea-java-analysis');
  assert.equal(removed.uninstalled, true);
  assert.equal(plugins.list().some(item => item.id === 'idea-java-analysis'), false);
  assert.equal(plugins.list(true).some(item => item.id === 'idea-java-analysis'), true);
  const reinstalled = plugins.install(good);
  assert.equal(reinstalled.record.enabled, true, '重新安装应恢复启用并清除卸载墓碑');
  assert.equal(reinstalled.record.uninstalled, undefined);
  assert.equal(plugins.list().some(item => item.id === 'idea-java-analysis'), true);
});


test('Java 分析优先：插件启用即自动优先，显式覆盖与缺失原因', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-plugin-pref-'));
  const { plugins } = harness(root);
  const pluginDir = path.join(root, 'plugin');
  writePlugin(pluginDir, { version: '1.0.0', body: 'pref' });
  plugins.install(pluginDir);
  const workspace = path.join(root, 'java-project');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'Demo.java'), 'class Demo {}\n');
  const server = { id: 'jetbrains', name: 'IDEA', transport: 'stdio', command: 'idea', args: [], enabled: true, createdAt: 1, updatedAt: 1 };

  const task = { taskId: 't1', userPrompt: '分析 Java 类的调用关系', workspaceRoot: workspace, selectedSkills: [] };
  // 插件启用即自动优先，不需要再勾选偏好开关（2026-12-11 用户要求）。
  let hint = buildIdeaAnalysisHint({ task, plugins, getServer: id => id === 'jetbrains' ? server : null });
  assert.equal(hint.detected, true);
  assert.equal(hint.applied, true, '插件启用就应自动优先');
  assert.ok(hint.system.some(line => line.includes('mcp.read') && line.includes('search_symbol')));

  // 偏好开关即使在存储里是关闭，也不再影响判定。
  plugins.setPreference('idea-java-analysis', 'java-semantic-analysis', false);
  hint = buildIdeaAnalysisHint({ task, plugins, getServer: id => id === 'jetbrains' ? server : null });
  assert.equal(hint.applied, true, '旧偏好开关不参与判定');

  hint = buildIdeaAnalysisHint({
    task: { ...task, userPrompt: '不要使用 IDEA，使用 JDT LS 分析调用关系' },
    plugins,
    getServer: id => id === 'jetbrains' ? server : null
  });
  assert.equal(hint.applied, false);
  assert.match(hint.reason, /显式指定了其它分析工具/);

  hint = buildIdeaAnalysisHint({
    task: { ...task, userPrompt: '使用 IDEA 分析 Java 调用关系' },
    plugins,
    getServer: id => id === 'jetbrains' ? server : null
  });
  assert.equal(hint.applied, true, '显式指定 IDEA 时同样优先');

  hint = buildIdeaAnalysisHint({ task, plugins, getServer: () => null });
  assert.equal(hint.detected, true);
  assert.equal(hint.applied, false);
  assert.ok(hint.system.some(line => line.includes('尚未在「MCP 客户端」配置')));

  // 停用插件后不再优先；停用即不使用，而不是回退到某个隐式开关。
  plugins.setEnabled('idea-java-analysis', false);
  hint = buildIdeaAnalysisHint({ task, plugins, getServer: id => id === 'jetbrains' ? server : null });
  assert.equal(hint.applied, false, '插件停用后不使用 IDEA 优先链路');

  const emptyWorkspace = path.join(root, 'empty-workspace');
  fs.mkdirSync(emptyWorkspace, { recursive: true });
  hint = buildIdeaAnalysisHint({
    task: { ...task, userPrompt: '分析 Java 调用关系', workspaceRoot: emptyWorkspace },
    plugins,
    getServer: id => id === 'jetbrains' ? server : null
  });
  assert.equal(hint.detected, false, '没有 Java 源文件时不应触发');
});
