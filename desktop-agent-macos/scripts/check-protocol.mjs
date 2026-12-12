/**
 * 通用文本/JSON 工具与工具白名单回归。
 *
 * 旧版本这里测的是「模型正文里的 desktop-agent/v1 计划怎么解析」。那条执行链
 * 已经退役：执行只认 Provider 返回的原生工具调用，正文里的 JSON 不再能触发
 * 任何工具。保留本文件是为了继续覆盖仍在用的纯函数（页面回显剥离、通用 JSON
 * 提取、权限预设到工具名单的映射），不是给旧协议留念。
 *
 * Run with: npm run test:protocol
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  allowedToolsForPreset,
  containsEcho,
  extractJsonBlocks,
  repairJson,
  stripEcho
} from '../out/shared/protocol.js';
import { READ_ONLY_TOOLS, TOOL_NAMES } from '../out/shared/contracts.js';

test('repairJson：修掉字符串里的裸换行、回车、制表符与尾逗号', () => {
  const raw = '{"reason":"line1\nline2\tend","list":[1,2,],}';
  assert.deepEqual(JSON.parse(repairJson(raw)), {
    reason: 'line1\nline2\tend',
    list: [1, 2]
  });
});

test('repairJson：合法 JSON 逐字不变', () => {
  const raw = '{"a":1,"b":["x",{"c":true}]}';
  assert.equal(repairJson(raw), raw);
  assert.doesNotThrow(() => JSON.parse(repairJson(raw)));
});

test('extractJsonBlocks：围栏与裸对象都提取，重复项只留一次', () => {
  const text = [
    '先说结论。',
    '```json',
    '{"a":1}',
    '```',
    '再给一个裸对象：',
    '{"b":"带 } 的字符串"}',
    '{"a":1}'
  ].join('\n');
  assert.deepEqual(extractJsonBlocks(text), ['{"a":1}', '{"b":"带 } 的字符串"}']);
});

test('extractJsonBlocks：未闭合对象不吐半截', () => {
  assert.deepEqual(extractJsonBlocks('{"a":{"b":'), []);
});

test('stripEcho：把整段回显切掉，保留与回显共用短行的答案', () => {
  const prompt = [
    '请按下面的格式回答，这段前缀足够长以便被识别为回显：',
    '"protocol": "desktop-agent/v1"',
    '"type": "plan"'
  ].join('\n');
  const answer = '{\n  "protocol": "desktop-agent/v1",\n  "type": "plan",\n  "steps": []\n}';
  assert.equal(stripEcho(`${prompt}\n${answer}`, prompt).trim(), answer);
  assert.equal(stripEcho(answer, prompt), answer);
});

test('containsEcho：只认足够长的回显前缀，短句不误判', () => {
  const echo = '这是一段足够长的用户原话，页面把它原样回显了出来，用于检测回答里是否混入了提问内容。';
  assert.equal(containsEcho(`开头\n${echo}\n后面`, echo), true);
  assert.equal(containsEcho('完全无关的回答', echo), false);
  assert.equal(containsEcho('短', '短'), false);
});

test('allowedToolsForPreset：只读档只给只读工具', () => {
  assert.deepEqual([...allowedToolsForPreset('read-only')], [...READ_ONLY_TOOLS]);
  for (const tool of allowedToolsForPreset('read-only')) {
    assert.equal(READ_ONLY_TOOLS.includes(tool), true, `${tool} 不是只读工具`);
  }
});

test('allowedToolsForPreset：workspace-write 不夹带 agent.exec', () => {
  const tools = allowedToolsForPreset('workspace-write');
  assert.equal(tools.includes('agent.exec'), false);
  assert.equal(tools.length, TOOL_NAMES.length - 1);
});

test('allowedToolsForPreset：完全权限才给全部工具', () => {
  assert.deepEqual([...allowedToolsForPreset('danger-full-access')], [...TOOL_NAMES]);
});

test('旧执行协议模板与解析器不再从 protocol 模块导出', async () => {
  const protocol = await import('../out/shared/protocol.js');
  for (const name of [
    'buildInitialPrompt',
    'buildReportPrompt',
    'buildPlanRepairPrompt',
    'buildClarificationAnswerPrompt',
    'parseAnswer',
    'describePlanIssues'
  ]) {
    assert.equal(name in protocol, false, `${name} 仍在导出：正文协议执行入口没有删干净`);
  }
});
