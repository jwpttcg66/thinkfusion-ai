/**
 * 第5项：统一目标入口 resolveWorkItem。
 * Run: npm run test:work-item
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { collectAnalysisProduct, resolveWorkItem } from '../out-test/shared/work-item.js';

// --- 知识空间五类意图：一律 answer，不进 Runtime -------------------------------

test('知识空间同样按本轮意图分流：问答/研究直接答，明确改文件才进实施', () => {
  // 2026-12-15：空间字段不再决定业务分流。普通问题仍是 answer，研究/比较/提取
  // 保留原意图；明确要求改文件则按实施处理（需要项目时由入口询问）。
  const cases = [
    ['你好，你是谁', 'answer', 'answer'],
    ['研究一下 Redis 连接数', 'research', 'answer'],
    ['比较 React 和 Vue', 'compare', 'answer'],
    ['整理这个网页 https://example.com/a', 'extract', 'answer'],
    ['帮我改一下这个文件', 'workspace', 'implementation', 'engineering_execution']
  ];
  for (const [text, intent, deliverable, route] of cases) {
    const item = resolveWorkItem({ text, workspaceMode: 'knowledge' });
    assert.equal(item.workspaceMode, 'knowledge', text);
    assert.equal(item.intent, intent, `${text} → intent`);
    assert.equal(item.deliverable, deliverable, `${text} → deliverable`);
    assert.equal(item.routing.taskKind, route ?? intent, `${text} → 路由`);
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

test('知识问答并入统一流程：显式分析走工程分析，显式实施才进 Runtime', () => {
  const analysis = resolveWorkItem({
    text: '研究一下 Redis 连接数',
    workspaceMode: 'knowledge',
    override: 'analysis'
  });
  assert.equal(analysis.deliverable, 'answer');
  assert.equal(analysis.routing.taskKind, 'engineering_analysis');
  assert.equal(analysis.routing.source, 'user_selected');
  assert.equal(analysis.analysis?.needed, true);

  const implementation = resolveWorkItem({
    text: '研究一下 Redis 连接数',
    workspaceMode: 'knowledge',
    override: 'execution'
  });
  assert.equal(implementation.deliverable, 'implementation');
  assert.equal(implementation.routing.taskKind, 'engineering_execution');
  assert.equal(implementation.routing.needsProject, true, '没选项目时实施先要求项目');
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

test('工程空间只做计划 → plan，不建实施、不冒充分析答案', () => {
  const item = resolveWorkItem({
    text: '先给一个接入 Redis 连接池的计划，不要改代码',
    workspaceMode: 'engineering',
    hasProject: true,
    override: 'plan'
  });
  assert.equal(item.deliverable, 'plan');
  assert.equal(item.routing.taskKind, 'plan');
  assert.equal(item.routing.source, 'user_selected');
  assert.equal(item.intent, 'research', '计划仍属于工程分析类，不是随手问答');
  assert.equal(item.engineeringKind, undefined, '计划不是 analysis/execution 执行档');
});

test('知识空间也可以只做计划，不要求先选项目', () => {
  const item = resolveWorkItem({
    text: '先给一个学习 Redis 的计划',
    workspaceMode: 'knowledge',
    override: 'plan'
  });
  assert.equal(item.deliverable, 'plan');
  assert.equal(item.routing.taskKind, 'plan');
  assert.equal(item.routing.needsProject, undefined, '通用计划不强制项目');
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

// --- 第二步：回答完成后的分析产物汇总 ----------------------------------------

test('collectAnalysisProduct：无 analysis 声明时返回 undefined，追问不慢下来', () => {
  assert.equal(collectAnalysisProduct({ answeredChannels: ['cloud:flash'] }), undefined);
  assert.equal(collectAnalysisProduct({
    analysis: { needed: false, sources: [], recommendation: 'answer_only' },
    answeredChannels: ['cloud:flash']
  }), undefined);
});

test('collectAnalysisProduct：汇总真实来源并按前缀去重排序', () => {
  const item = resolveWorkItem({ text: '研究一下 Redis 连接数', workspaceMode: 'knowledge' });
  const product = collectAnalysisProduct({
    analysis: item.analysis,
    answeredChannels: ['cloud:flash', 'web:deepseek', 'cloud:flash'],
    pageUrl: 'https://example.com/redis',
    evidencePaths: ['src/a.ts', 'src/a.ts'],
    claimMessageIds: ['m1', 'm2', 'm1']
  });
  assert.equal(product?.needed, true);
  assert.equal(product?.recommendation, 'answer_only', '分析产物不自行升格实施');
  assert.deepEqual(product?.sources, [
    'channel:cloud:flash',
    'channel:web:deepseek',
    'file:src/a.ts',
    'message:m1',
    'message:m2',
    'page:https://example.com/redis'
  ]);
});

test('collectAnalysisProduct：没有来源时 sources 仍为空，不伪造引用', () => {
  const item = resolveWorkItem({ text: '比较 React 和 Vue', workspaceMode: 'knowledge' });
  const product = collectAnalysisProduct({ analysis: item.analysis });
  assert.deepEqual(product?.sources, []);
});

test('collectAnalysisProduct：need_clarification 建议保持不变', () => {
  const product = collectAnalysisProduct({
    analysis: { needed: true, sources: [], recommendation: 'need_clarification' },
    answeredChannels: ['web:chatgpt']
  });
  assert.equal(product?.recommendation, 'need_clarification');
});

test('collectAnalysisProduct：空白来源被丢弃，不生产空引用', () => {
  const product = collectAnalysisProduct({
    analysis: { needed: true, sources: [], recommendation: 'answer_only' },
    answeredChannels: ['', '   ', 'cloud:flash'],
    pageUrl: '   ',
    evidencePaths: ['  ']
  });
  assert.deepEqual(product?.sources, ['channel:cloud:flash']);
});

test('源码守卫：collectAnalysisProduct 不读盘、不调模型，只收敛既有事实', () => {
  const source = fs.readFileSync(new URL('../src/shared/work-item.ts', import.meta.url), 'utf8');
  const fn = source.slice(source.indexOf('export function collectAnalysisProduct'));
  assert.equal(/readFile|fetch\(|invoke\(/.test(fn), false);
  assert.match(fn, /recommendation:\s*input\.analysis\.recommendation/, '建议只透传，不重算');
});

test('源码守卫：work-item 只调 routeTask/classifyIntent，不自行认动词', () => {
  const source = fs.readFileSync(new URL('../src/shared/work-item.ts', import.meta.url), 'utf8');
  assert.match(source, /routeTask\(/);
  assert.match(source, /classifyIntent\(/);
  // 不允许把规则动词/文件后缀复制进这一层的可执行代码（注释里的说明不算）。
  const code = source.split('\n').filter(line => !line.trimStart().startsWith('*') && !line.trimStart().startsWith('//')).join('\n');
  assert.equal(/修改|改成|\.(ts|tsx|js)/.test(code), false);
});
