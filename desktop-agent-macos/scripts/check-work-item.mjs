/**
 * 第5项：统一目标入口 resolveWorkItem。
 * Run: npm run test:work-item
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { resolveWorkItem } from '../out-test/shared/work-item.js';

// --- 知识空间五类意图：一律 answer，不进 Runtime -------------------------------

test('知识空间五类意图都直接交付答案，不建实施', () => {
  const cases = [
    ['你好，你是谁', 'answer'],
    ['研究一下 Redis 连接数', 'research'],
    ['比较 React 和 Vue', 'compare'],
    ['整理这个网页 https://example.com/a', 'extract'],
    ['帮我改一下这个文件', 'workspace']
  ];
  for (const [text, intent] of cases) {
    const item = resolveWorkItem({ text, workspaceMode: 'knowledge' });
    assert.equal(item.workspaceMode, 'knowledge', text);
    assert.equal(item.intent, intent, `${text} → intent`);
    assert.equal(item.deliverable, 'answer', `${text} → 不进实施`);
    assert.equal(item.routing.taskKind, intent, `${text} → 路由逐字透传`);
  }
});

test('知识空间研究/比较/提取带分析阶段，answer 不带', () => {
  for (const [text, intent] of [
    ['研究一下 Redis 连接数', 'research'],
    ['比较 React 和 Vue', 'compare'],
    ['整理这个网页 https://example.com/a', 'extract']
  ]) {
    const item = resolveWorkItem({ text, workspaceMode: 'knowledge' });
    assert.equal(item.intent, intent);
    assert.equal(item.analysis?.needed, true, `${intent} 需要分析`);
    assert.deepEqual(item.analysis?.sources, [], '本层只声明字段，不采集来源');
    assert.equal(item.analysis?.recommendation, 'answer_only');
  }
  const plain = resolveWorkItem({ text: '你好', workspaceMode: 'knowledge' });
  assert.equal(plain.analysis, undefined, '普通问答不挂分析，保持最快路径');
});

// --- 工程空间：分析 / 实施两档 -------------------------------------------------

test('工程空间明确执行 → implementation，不挂分析阶段', () => {
  const item = resolveWorkItem({
    text: '改一下这个文件',
    workspaceMode: 'engineering',
    hasProject: true,
    override: 'execution'
  });
  assert.equal(item.deliverable, 'implementation');
  assert.equal(item.engineeringKind, 'execution');
  assert.equal(item.routing.taskKind, 'engineering_execution');
  // 执行是实施阶段，不再挂「分析建议」——那是分析/研究/待澄清的产出。
  assert.equal(item.analysis, undefined);
});

test('工程空间只读分析 → answer，分析建议 answer_only', () => {
  const item = resolveWorkItem({
    text: '分析一下这个项目的结构',
    workspaceMode: 'engineering',
    hasProject: true,
    override: 'analysis'
  });
  assert.equal(item.deliverable, 'answer', '分析直接交付，不建实施');
  assert.equal(item.engineeringKind, 'analysis');
  assert.equal(item.analysis?.needed, true);
  assert.equal(item.analysis?.recommendation, 'answer_only');
});

test('工程空间无改动动词的普通问答 → answer，不误进实施', () => {
  const item = resolveWorkItem({
    text: '你是谁',
    workspaceMode: 'engineering',
    hasProject: true
  });
  assert.equal(item.deliverable, 'answer');
  // routeTask 在未命中改动词时 engineeringKind=analysis（只读分析），不外泄 clarify。
  assert.notEqual(item.engineeringKind, 'clarify');
});

test('先分析再实施的两阶段请求 → implementation（分析是阶段不是出口）', () => {
  // 规则能否产出 stages 由 routeTask 负责；这里只断言「一旦有 stages 含 execution，
  // 出口就是 implementation」，不让分析阶段单独变成一个 deliverable。
  const item = resolveWorkItem({
    text: '先分析再修改这个文件',
    workspaceMode: 'engineering',
    hasProject: true
  });
  if (item.routing.stages?.includes('execution')) {
    assert.equal(item.deliverable, 'implementation');
  } else {
    // 若规则把这句话判成单档，出口仍须与 engineeringKind 一致。
    assert.equal(item.deliverable, item.engineeringKind === 'execution' ? 'implementation' : 'answer');
  }
});

// --- 待澄清与安全边界 ----------------------------------------------------------

test('待澄清不进实施：先问清楚再决定', () => {
  const item = resolveWorkItem({
    text: '改一下这个文件并分析一下',
    workspaceMode: 'engineering',
    hasProject: true
  });
  if (item.routing.taskKind === 'clarify') {
    assert.equal(item.deliverable, 'answer');
    assert.equal(item.analysis?.recommendation, 'need_clarification');
  } else {
    assert.equal(item.deliverable, item.engineeringKind === 'execution' ? 'implementation' : 'answer');
  }
});

test('工程空间带附件但无动词 → answer（附件按只读分析，不偷开写）', () => {
  const item = resolveWorkItem({
    text: '这个方案',
    workspaceMode: 'engineering',
    hasProject: true,
    attachmentCount: 2
  });
  assert.equal(item.deliverable, 'answer', '带附件默认只读分析');
});

test('空间值只认 engineering，其余归一到 knowledge（既有归一化，不新增枚举）', () => {
  assert.equal(resolveWorkItem({ text: '你好', workspaceMode: 'engineering' }).workspaceMode, 'engineering');
  // normalizeWorkspaceMode 既有语义：只有精确匹配 'engineering' 才算工程空间。
  assert.equal(resolveWorkItem({ text: '你好', workspaceMode: ' ENGINEERING ' }).workspaceMode, 'knowledge');
  assert.equal(resolveWorkItem({ text: '你好', workspaceMode: 'bogus' }).workspaceMode, 'knowledge');
});

// --- 源码守卫：不复制分类规则、不建第二套空间 ---------------------------------

test('源码守卫：work-item 只调 routeTask/classifyIntent，不自行认动词', () => {
  const source = fs.readFileSync(new URL('../src/shared/work-item.ts', import.meta.url), 'utf8');
  assert.match(source, /routeTask\(/);
  assert.match(source, /classifyIntent\(/);
  // 不允许把规则动词/文件后缀复制进这一层的可执行代码（注释里的说明不算）。
  const code = source.split('\n').filter(line => !line.trimStart().startsWith('*') && !line.trimStart().startsWith('//')).join('\n');
  assert.equal(/修改|改成|\.(ts|tsx|js)/.test(code), false);
});
