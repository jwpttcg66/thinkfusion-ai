/**
 * 真机：带既有代码库的 CLI 子任务（CLI-04 + CLI-06）。
 *
 * 与最小任务不同，这里的小仓库**已经有代码和测试**：让 Qoder 修一个真实的 bug、
 * 运行既有测试、写交付说明。父任务按真实证据验收（改了什么、跑没跑测试、退出码）。
 *
 * 用法：
 *   node scripts/verify-cli-delegation-live.mjs [--cli qoder] [--user-data <dir>]
 *
 * `--user-data` 必须包含该 CLI 的源端能力记录（可先用 verify-cli-native-live.mjs
 * 生成）；默认读 `TF_NATIVE_USERDATA`，没有就用临时目录（会因缺记录而拒绝，属预期）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(repoRoot, '..', 'docs', 'delivery', 'verification', 'evidence', 'cli-native-execution-20261204');

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

const cliId = arg('--cli', 'qoder');
const userData = path.resolve(
  arg('--user-data', process.env.TF_NATIVE_USERDATA ?? fs.mkdtempSync(path.join(os.tmpdir(), 'tf-delegation-userdata-')))
);

const { configureCliAgents, cliAnswerConfig, cliNativeReady } = await import('../out-test/main/cli-agents.js');
const { runCliDelegation } = await import('../out-test/main/execution/cli-delegation.js');
const { runCliNative } = await import('../out-test/main/execution/cli-native-executor.js');

configureCliAgents({ userDataDir: userData });
const config = cliAnswerConfig(cliId);
if (!config) {
  console.error(`[live] 没有这个 CLI：${cliId}`);
  process.exit(2);
}
const ready = cliNativeReady({ id: cliId, preset: 'danger-full-access' });
console.log(`[live] ${cliId} ${config.version ?? '未知'}；源端 danger-full-access：${ready.ok ? '就绪' : `未就绪（${ready.reason}）`}`);
if (!ready.ok) process.exit(2);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-existing-repo-'));
execFileSync('git', ['init', '-q'], { cwd: root });
execFileSync('git', ['config', 'user.email', 'live@thinkfusion.local'], { cwd: root });
execFileSync('git', ['config', 'user.name', 'ThinkFusion Live'], { cwd: root });
fs.writeFileSync(
  path.join(root, 'utils.js'),
  [
    'function add(a, b) {',
    '  return a - b;',
    '}',
    '',
    'module.exports = { add };',
    ''
  ].join('\n'),
  'utf8'
);
fs.writeFileSync(
  path.join(root, 'test.js'),
  [
    "const assert = require('node:assert');",
    "const { add } = require('./utils.js');",
    '',
    'assert.equal(add(2, 3), 5);',
    'assert.equal(add(-1, 1), 0);',
    "console.log('all tests passed');",
    ''
  ].join('\n'),
  'utf8'
);
fs.writeFileSync(path.join(root, 'README.md'), '# 既有小项目\n\nutils.js 的 add 有 bug。\n', 'utf8');
execFileSync('git', ['add', '.'], { cwd: root });
execFileSync('git', ['commit', '-qm', 'base: add is broken'], { cwd: root });

const events = [];
let lastEvidence = null;
const startedAt = new Date().toISOString();
const view = await runCliDelegation({
  parentTaskId: 'parent-live-existing-repo',
  instruction:
    '当前目录是一个已有 Node 小项目，utils.js 的 add 实现有 bug。' +
    '请先修改 utils.js，让 add(2,3) 返回 5、add(-1,1) 返回 0；' +
    '改完再运行 node test.js，如果输出不是 all tests passed 就继续修并重跑，直到通过；' +
    '最后把这次改动写进 result.md。只改必要的代码。',
  cliId,
  permissionPreset: 'danger-full-access',
  permissionCeiling: 'danger-full-access',
  rootDir: root,
  timeoutMs: 300_000,
  emit: event => events.push(event),
  run: args => {
    return runCliNative({
      config: cliAnswerConfig(cliId),
      taskId: args.taskId,
      attemptId: args.attemptId,
      runId: args.taskId,
      question: args.question,
      rootDir: args.rootDir,
      permissionPreset: args.permissionPreset,
      parentTaskId: args.parentTaskId,
      permissionCeiling: args.permissionCeiling,
      ...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}),
      isolationRoot: path.join(os.tmpdir(), 'thinkfusion-cli-isolation'),
      emit: args.emit
    }).then(evidence => {
      lastEvidence = evidence;
      return evidence;
    });
  }
});
const finishedAt = new Date().toISOString();

const testOutput = execFileSync('node', ['test.js'], { cwd: root, encoding: 'utf8' });
const utilsAfter = fs.readFileSync(path.join(root, 'utils.js'), 'utf8');

const payload = {
  cliId,
  startedAt,
  finishedAt,
  userData,
  root,
  view,
  events: events.map(event => ({ type: event.type, at: event.at, text: event.text, message: event.message })),
  toolCalls: (lastEvidence?.toolCalls ?? []).map(call => ({
    name: call.name,
    input: call.input,
    output: call.output,
    isError: call.isError,
    startedAt: call.startedAt,
    endedAt: call.endedAt
  })),
  testOutput: testOutput.trim(),
  utilsAfter,
  statuses: [...new Set(events.map(event => event.type))]
};
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, `${cliId}-delegation-evidence.json`), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');

const lines = [
  `# CLI 子任务真机证据：${cliId}（既有代码库）`,
  '',
  `- 时间：${startedAt} → ${finishedAt}`,
  `- 版本：${config.version ?? '未知'}`,
  `- 权限档：danger-full-access（无文件系统边界；界面与事件已明示）`,
  `- 仓库：${root}（基线里 add 实现是错的）`,
  `- 子任务：${view.delegationId}`,
  `- 结论：${view.status}；父任务验收${view.verified ? '通过' : '未通过'}`,
  `- 摘要：${view.summary}`,
  `- 工具调用：${view.toolCalls} 次；改动 ${view.changedPaths.length} 个文件`,
  '',
  '## 改动路径（应用快照）',
  '',
  ...view.changedPaths.map(item => `- ${item}`),
  '',
  '## 既有测试的真实输出',
  '',
  '```',
  testOutput.trim(),
  '```',
  '',
  '## 修改后的 utils.js',
  '',
  '```js',
  utilsAfter.trim(),
  '```',
  '',
  '## 事件类型',
  '',
  `- ${payload.statuses.join('、')}`,
  '',
  '## 说明',
  '',
  '- 这是「改既有工程代码 → 跑既有测试 → 交付」的样本，不是从零建文件；',
  '- 验收由父任务调用 `verifyExecution` 判定，子任务自报完成不改变结论；',
  '- 事件挂在父任务上，主会话能看到子任务的工具调用与退出。',
  ''
];
fs.writeFileSync(path.join(outDir, `${cliId}-delegation-SUMMARY.md`), `${lines.join('\n')}\n`, 'utf8');

console.log(`[live] ${view.status}；验收${view.verified ? '通过' : '未通过'}：${view.summary}`);
console.log(`[live] 改动：${view.changedPaths.join('、') || '无'}`);
console.log(`[live] 证据：${path.join(outDir, `${cliId}-delegation-SUMMARY.md`)}`);
process.exit(view.status === 'completed' ? 0 : 1);
