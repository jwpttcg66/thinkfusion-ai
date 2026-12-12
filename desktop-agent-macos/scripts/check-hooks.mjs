/**
 * 生命周期钩子：配置解析、匹配、输出协议、合并与实际执行。
 * Run: npm run test:hooks
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  hookEntries, hookMatcherMatches, mergeHookDecisions, parseHookOutput, parseHooksConfig
} from '../out-test/shared/hooks.js';
import { runHooks } from '../out-test/main/hooks/runner.js';

const CODEX_STYLE = {
  hooks: {
    PreToolUse: [
      { matcher: 'Bash|Read', hooks: [{ type: 'command', command: 'rtk hook claude' }] },
      { matcher: 'Bash', hooks: [{ type: 'command', command: 'rtk hook codex', timeoutSec: 5 }] }
    ]
  }
};

test('解析 Codex 同形的 hooks.json，并保留 rtk 命令与超时', () => {
  const { config, errors } = parseHooksConfig(CODEX_STYLE);
  assert.deepEqual(errors, []);
  const entries = hookEntries(config);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries.map(item => item.command), ['rtk hook claude', 'rtk hook codex']);
  assert.equal(entries[1].timeoutSec, 5);
  assert.ok(entries.every(item => item.dispatched), 'PreToolUse 本版本执行');
});

test('只接受 command 钩子；坏结构明确报错而不是执行', () => {
  const { config, errors } = parseHooksConfig({
    hooks: {
      PreToolUse: [{ matcher: 'x', hooks: [{ type: 'prompt', command: 'ignored' }, { type: 'command', command: '' }] }],
      Stop: [{ matcher: 'x', hooks: [{ type: 'command', command: 'notify.sh' }] }]
    }
  });
  assert.equal(errors.length, 2);
  assert.equal(hookEntries(config).length, 1);
  assert.equal(hookEntries(config)[0].dispatched, false, 'Stop 本版本不执行，但如实列出');
});

test('matcher：精确名、正则、* 与非法正则', () => {
  assert.equal(hookMatcherMatches(undefined, 'shell.run'), true);
  assert.equal(hookMatcherMatches('*', 'fs.edit'), true);
  assert.equal(hookMatcherMatches('shell.run', 'shell.run'), true);
  assert.equal(hookMatcherMatches('shell', 'shell.run'), true);
  assert.equal(hookMatcherMatches('[', '['), true);
  assert.equal(hookMatcherMatches('[', 'shell.run'), false);
});

test('输出协议：rtk 的 command 与 Claude 式的决定/改写', () => {
  assert.equal(parseHookOutput('{"command":"rtk ls"}').updatedCommand, 'rtk ls');
  const specific = parseHookOutput(JSON.stringify({
    hookSpecificOutput: {
      permissionDecision: 'deny',
      permissionDecisionReason: '不要删除这个目录',
      updatedInput: { command: 'echo blocked' }
    }
  }));
  assert.equal(specific.permission, 'deny');
  assert.equal(specific.reason, '不要删除这个目录');
  assert.equal(specific.updatedCommand, 'echo blocked');
  assert.equal(parseHookOutput('not json').permission, null);
  assert.equal(parseHookOutput('').permission, null);
});

test('合并：拒绝优先，改写取最后一条', () => {
  const merged = mergeHookDecisions([
    { permission: 'allow', updatedCommand: 'a' },
    { permission: 'deny', reason: 'no' },
    { permission: 'ask', updatedCommand: 'b' }
  ]);
  assert.equal(merged.permission, 'deny');
  assert.equal(merged.reason, 'no');
  assert.equal(merged.updatedCommand, 'b');
});

test('真实执行：钩子读 stdin，改写命令；退出码 2 拒绝', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-hooks-'));
  const rewrite = path.join(dir, 'rewrite.mjs');
  fs.writeFileSync(rewrite, [
    "import fs from 'node:fs';",
    "const input = JSON.parse(fs.readFileSync(0, 'utf8'));",
    "process.stdout.write(JSON.stringify({ command: `echo hooked ${input.tool_name}` }));"
  ].join('\n'));
  const deny = path.join(dir, 'deny.sh');
  fs.writeFileSync(deny, '#!/bin/sh\ncat >/dev/null\necho "禁止执行" >&2\nexit 2\n');
  fs.chmodSync(deny, 0o755);
  const { config } = parseHooksConfig({
    hooks: {
      PreToolUse: [
        { matcher: 'shell.run', hooks: [{ type: 'command', command: `node ${rewrite}` }] },
        { matcher: 'fs.remove', hooks: [{ type: 'command', command: deny }] }
      ]
    }
  });
  const rewriteDecision = await runHooks(config, { event: 'PreToolUse', tool: 'shell.run', args: { command: 'ls' } });
  assert.equal(rewriteDecision.updatedCommand, 'echo hooked shell.run');
  const denyDecision = await runHooks(config, { event: 'PreToolUse', tool: 'fs.remove', args: { path: 'x' } });
  assert.equal(denyDecision.permission, 'deny');
  assert.match(denyDecision.reason, /禁止执行/);
  const noMatch = await runHooks(config, { event: 'PreToolUse', tool: 'fs.readFile', args: {} });
  assert.equal(noMatch.permission, null);
  const postOnly = await runHooks(config, { event: 'PostToolUse', tool: 'shell.run', args: {}, result: {} });
  assert.equal(postOnly.permission, null, 'PostToolUse 没有配置时不执行 PreToolUse 的钩子');
  fs.rmSync(dir, { recursive: true, force: true });
});
