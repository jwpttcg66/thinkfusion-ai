/**
 * SM-02：单模型基本闭环的契约回归。
 *
 * 真机暴露的问题不是界面少一个状态，而是模型在同一份计划里读到了文件却无法写：
 * 旧提示要求“这轮只读、下轮再写”，导致连续只读轮。这里锁住同计划读后写的
 * 计划契约、Runtime 解析和单源选择，防止改回旧行为。
 *
 * Run with: npm run test:single-model-sm02
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAnswer, buildInitialPrompt } from '../out-test/shared/protocol.js';
import { resolveExpectedHashReference } from '../out-test/agent/tools/expected-hash.js';
import { selectParticipants } from '../out-test/main/execution/policy.js';

const TASK = 'task-sm02';
const ROUND = 'round-sm02';
const HASH = 'a'.repeat(64);

function plan(steps) {
  return {
    protocol: 'desktop-agent/v1',
    type: 'plan',
    taskId: TASK,
    roundId: ROUND,
    title: 'SM-02 读后写',
    description: '先读取同一路径，再写回',
    kind: 'implementation',
    steps,
    completion: { condition: '测试通过' }
  };
}

function fenced(value) {
  return '```json\n' + JSON.stringify(value, null, 2) + '\n```';
}

test('同一计划允许先读同一路径，再用 expectedHash: step:<id> 写入', () => {
  const result = parseAnswer(fenced(plan([
    { id: 'read-1', tool: 'fs.readFile', args: { path: 'src/value.js' } },
    {
      id: 'write-1',
      tool: 'fs.edit',
      args: {
        path: './src/value.js',
        oldString: 'OLD',
        newString: 'READY',
        expectedHash: 'step:read-1'
      }
    }
  ])), { taskId: TASK, roundId: ROUND });

  assert.equal(result.kind, 'plan');
  assert.equal(result.plan.steps[1].args.expectedHash, 'step:read-1');
});

test('前向引用、跨路径引用和非读取步骤引用都拒绝', () => {
  const cases = [
    plan([
      {
        id: 'write-1',
        tool: 'fs.edit',
        args: { path: 'src/a.js', oldString: 'a', newString: 'b', expectedHash: 'step:read-1' }
      },
      { id: 'read-1', tool: 'fs.readFile', args: { path: 'src/a.js' } }
    ]),
    plan([
      { id: 'read-1', tool: 'fs.readFile', args: { path: 'src/a.js' } },
      {
        id: 'write-1',
        tool: 'fs.edit',
        args: { path: 'src/b.js', oldString: 'a', newString: 'b', expectedHash: 'step:read-1' }
      }
    ]),
    plan([
      { id: 'list-1', tool: 'fs.list', args: { path: '.' } },
      {
        id: 'write-1',
        tool: 'fs.edit',
        args: { path: '.', oldString: 'a', newString: 'b', expectedHash: 'step:list-1' }
      }
    ])
  ];

  for (const candidate of cases) {
    const result = parseAnswer(fenced(candidate), { taskId: TASK, roundId: ROUND });
    assert.equal(result.kind, 'invalid');
    assert.match(result.error, /同一路径|之前/);
  }
});

test('占位 expectedHash 的报错给出真实哈希或步骤引用', () => {
  const result = parseAnswer(fenced(plan([
    {
      id: 'write-1',
      tool: 'fs.edit',
      args: { path: 'src/a.js', oldString: 'a', newString: 'b', expectedHash: '读取后回填' }
    }
  ])), { taskId: TASK, roundId: ROUND });
  assert.equal(result.kind, 'invalid');
  assert.match(result.error, /64 位十六进制/);
  assert.match(result.error, /step:<读取步骤 id>/);
  assert.doesNotMatch(result.error, /invalid_string/);
});

test('completion 里的解释性字段不会顶掉有效计划', () => {
  const candidate = plan([
    {
      id: 'write-1',
      tool: 'fs.writeFile',
      args: {
        path: 'src/value.js',
        content: 'export const value = "READY";\n',
        overwrite: true,
        expectedHash: HASH
      }
    },
    {
      id: 'test-1',
      tool: 'test.run',
      args: { command: 'npm test' }
    }
  ]);
  candidate.completion = {
    condition: 'npm test 退出码为 0',
    verification: ['src/value.js 内容为 READY', 'npm test 真实运行']
  };
  const parsed = parseAnswer(fenced(candidate), { taskId: TASK, roundId: ROUND });
  assert.equal(parsed.kind, 'plan');
  assert.deepEqual(parsed.plan.completion, { condition: 'npm test 退出码为 0' });
});

test('Runtime 只解析前序成功读取返回的真实 sha256', () => {
  const args = { path: 'src/a.js', oldString: 'a', newString: 'b', expectedHash: 'step:read-1' };
  assert.deepEqual(
    resolveExpectedHashReference(args, [{
      stepId: 'read-1',
      status: 'completed',
      result: { sha256: HASH }
    }]),
    { ...args, expectedHash: HASH }
  );

  assert.throws(
    () => resolveExpectedHashReference(args, [{
      stepId: 'read-1',
      status: 'failed',
      result: { sha256: HASH }
    }]),
    /前序步骤必须已完成并返回 sha256/
  );
  assert.throws(
    () => resolveExpectedHashReference(args, [{
      stepId: 'read-1',
      status: 'completed',
      result: { content: '没有哈希' }
    }]),
    /前序步骤必须已完成并返回 sha256/
  );
  assert.throws(
    () => resolveExpectedHashReference(args, []),
    /前序步骤必须已完成并返回 sha256/
  );

  const direct = { path: 'src/a.js', oldString: 'a', newString: 'b', expectedHash: HASH };
  assert.equal(resolveExpectedHashReference(direct, []), direct);
});

test('计划提示与工具契约都指向同计划读后写', () => {
  const prompt = buildInitialPrompt({
    prompt: '修复 src/value.js 并运行 npm test',
    taskId: TASK,
    roundId: ROUND,
    permissionPreset: 'danger-full-access',
    workspaceRoot: '/tmp/ws',
    allowedTools: ['fs.readFile', 'fs.edit', 'test.run'],
    maxSteps: 30
  });
  assert.match(prompt, /同一份计划里先安排同一路径的 fs\.readFile/);
  assert.match(prompt, /"step:<读取步骤 id>"/);
  assert.doesNotMatch(prompt, /这一轮\*\*只规划 fs\.readFile\*\*/);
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
