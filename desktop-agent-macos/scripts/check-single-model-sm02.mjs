/**
 * SM-02：单模型任务的原生工具契约回归。
 *
 * 旧版本锁的是「同一份计划里先读后写」和 expectedHash: "step:<id>"。整份计划
 * 执行已经退役，模型现在只发单次原生工具调用；读后写由 ToolGateway 绑定应用
 * 侧记录的 expectedHash，不再靠模型引用前序步骤。这里保留两条仍然成立的事实：
 * 1. 模型只看到被授权的工具，且看不到任务身份/校验哈希等控制字段；
 * 2. 单模型云端档只保留用户点名的 Qoder CLI，不偷偷加回网页或其他 CLI。
 *
 * Run with: npm run test:single-model-sm02
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { nativeTools } from '../out-test/shared/native-tools.js';
import { selectParticipants } from '../out-test/main/execution/policy.js';

test('原生工具清单只包含被授权的工具', () => {
  const tools = nativeTools(['fs.readFile', 'fs.edit', 'test.run']);
  assert.deepEqual(tools.map(tool => tool.tool).sort(), ['fs.edit', 'fs.readFile', 'test.run']);
  for (const tool of tools) {
    assert.ok(tool.name, `${tool.tool} 缺少模型可见的工具名`);
    assert.equal(tool.inputSchema.type, 'object');
  }
});

test('模型 schema 不暴露 expectedHash、taskId、verified 等控制字段', () => {
  const tools = nativeTools(['fs.readFile', 'fs.edit', 'fs.writeFile', 'fs.applyPatch', 'test.run']);
  for (const tool of tools) {
    const properties = tool.inputSchema.properties ?? {};
    for (const forbidden of ['expectedHash', 'taskId', 'runId', 'roundId', 'verified', 'grant']) {
      assert.equal(forbidden in properties, false, `${tool.tool} 的 schema 泄漏了 ${forbidden}`);
    }
  }
});

test('未授权的工具不会出现在模型工具清单里', () => {
  const tools = nativeTools(['fs.readFile']);
  assert.deepEqual(tools.map(tool => tool.tool), ['fs.readFile']);
  assert.equal(tools.some(tool => tool.tool === 'shell.run'), false);
});

test('单模型云端档只保留点名的 Qoder CLI，不把网页或其他 CLI 加回来', () => {
  const web = [{ id: 'deepseek' }, { id: 'chatgpt' }];
  const cloud = [];
  const cli = [{ id: 'cli:qoder' }, { id: 'cli:other' }];
  const selection = selectParticipants({
    executionMode: 'cloud',
    selectedCloudModels: [],
    selectedWebChannels: [],
    selectedCliAgents: ['cli:qoder']
  }, web, cloud, cli);

  assert.deepEqual([...selection.answerIds], ['cli:qoder']);
  assert.deepEqual([...selection.executorIds], ['cli:qoder']);
  assert.ok(selection.blocked.some(item => item.id === 'deepseek' && /不问网页/.test(item.why)));
  assert.ok(selection.blocked.some(item => item.id === 'cli:other' && /没有在这一轮被选中/.test(item.why)));
});
