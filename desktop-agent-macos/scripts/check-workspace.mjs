/**
 * V2.1 工作空间与工程任务路由。
 *
 * 这一组用例直接对应《Codex 实施任务书》第 6 节的 K/E 回归清单。
 * 全部是纯函数：不建会话、不碰网页、不写用户数据。
 *
 * Run with: npm run test:workspace
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WorkspaceListStore } from '../out-test/main/workspace-list-store.js';
import { WorkspaceFolderStore } from '../out-test/main/workspace-folder-store.js';
import {
  DEFAULT_WORKSPACE_STATE,
  classifyEngineeringIntent,
  groupByWorkspace,
  normalizeDebateMode,
  normalizeWorkspaceFolderState,
  normalizeWorkspaceEntries,
  normalizeWorkspaceMode,
  normalizeWorkspaceState,
  routeTask,
  routingLabel,
  workspaceNameFromRoot
} from '../out/shared/workspace.js';

test('坏的工作空间状态退回出厂值，不猜半个对象', () => {
  assert.deepEqual(normalizeWorkspaceState(null), DEFAULT_WORKSPACE_STATE);
  assert.deepEqual(normalizeWorkspaceState({ workspaceMode: 'nope', workspaceRoot: 42 }), DEFAULT_WORKSPACE_STATE);
  assert.equal(normalizeWorkspaceMode('engineering'), 'engineering');
  assert.equal(normalizeWorkspaceMode(undefined), 'knowledge');
  assert.equal(normalizeWorkspaceState({ workspaceRoot: '/tmp/project' }).workspaceRoot, '/tmp/project');
  assert.equal(normalizeWorkspaceState({ workspaceRoot: 'x'.repeat(5000) }).workspaceRoot.length, 2000);
  // 老文件没有 activeWorkspaceId：读回来的默认值必须是空，而不是 undefined。
  assert.equal(normalizeWorkspaceState({ workspaceRoot: '/tmp/project' }).activeWorkspaceId, '');
  assert.equal(normalizeWorkspaceState({ activeWorkspaceId: 'w'.repeat(100) }).activeWorkspaceId.length, 64);
});

test('工作区列表：坏条目跳过、同目录去重、名字取目录末段', () => {
  assert.deepEqual(normalizeWorkspaceEntries(null), []);
  assert.deepEqual(normalizeWorkspaceEntries({}), []);
  assert.equal(workspaceNameFromRoot('/Users/example/yalla-project/'), 'yalla-project');
  assert.equal(workspaceNameFromRoot('/'), '/');
  assert.equal(workspaceNameFromRoot(''), '');

  const list = normalizeWorkspaceEntries([
    { workspaceId: 'a', name: '', root: '/tmp/one/', createdAt: 1, updatedAt: 2 },
    { workspaceId: 'b', name: '重复目录', root: '/tmp/one', createdAt: 3, updatedAt: 3 },
    { workspaceId: 'c', root: '/tmp/two' },
    { workspaceId: '', root: '/tmp/three' },
    { workspaceId: 'd', root: '   ' },
    null,
    'nope'
  ]);
  assert.deepEqual(list.map(item => item.workspaceId), ['a', 'c']);
  assert.equal(list[0].name, 'one', '空名字用目录末段补，不空白');
  assert.equal(list[0].root, '/tmp/one', '末尾斜杠去掉，/tmp/one/ 与 /tmp/one 是同一个目录');
  assert.equal(list[1].name, 'two');
});

test('辩论开关三态：off 是用户明确关闭，非法值仍回 on', () => {
  assert.equal(normalizeDebateMode('off'), 'off');
  assert.equal(normalizeDebateMode('on'), 'on');
  assert.equal(normalizeDebateMode('auto'), 'auto');
  assert.equal(normalizeDebateMode(undefined), 'on');
  assert.equal(normalizeDebateMode('sometimes'), 'on');
});

test('工程识别：V2.1 的七条回归语句都判对', () => {
  const cases = [
    ['分析当前项目结构', 'analysis'],
    ['解释某个方法', 'analysis'],
    ['定位这个 Bug', 'analysis'],
    ['评审这套架构方案', 'analysis'],
    ['修改一个文件', 'execution'],
    ['实现一个功能', 'execution'],
    ['重构这个模块', 'execution'],
    ['编写 hello world', 'execution'],
    ['帮我写一个 Python 脚本', 'execution'],
    ['请写一个 Go 程序', 'execution'],
    ['开发一个网站', 'execution'],
    ['开发一个游戏', 'execution'],
    ['写一个爬虫', 'execution'],
    ['开发一个插件', 'execution'],
    ['写一个 Python 脚本输出唐诗', 'execution'],
    ['写一个爬虫读取小说', 'execution'],
    ['写一个 Python 脚本展示唐诗', 'execution'],
    ['写一个脚本记录唐诗', 'execution'],
    ['写一个爬虫收集小说', 'execution'],
    ['开发一个文章推荐插件', 'execution'],
    ['写一篇关于 Python 脚本的文章', 'analysis'],
    ['写一个介绍爬虫的故事', 'analysis'],
    ['写一个 Python 脚本入门教程', 'analysis'],
    ['写一个爬虫入门指南', 'analysis'],
    ['测试这个项目', 'execution'],
    ['请编写一首唐诗', 'analysis'],
    ['帮我写一首诗', 'analysis'],
    ['请编写一篇 Go 入门文章', 'analysis'],
    ['写一个关于 Python 的段子', 'analysis']
  ];
  for (const [text, expected] of cases) {
    const result = classifyEngineeringIntent(text);
    assert.equal(result.kind, expected, `${text} 应判成 ${expected}，实际 ${result.kind}（${result.reason}）`);
    assert.ok(result.reason.length > 0);
  }
});

test('先分析再修改：本轮只读分析，并记录两阶段', () => {
  const result = classifyEngineeringIntent('先分析再修改');
  assert.equal(result.kind, 'analysis');
  assert.deepEqual(result.stages, ['analysis', 'execution']);
  const routing = routeTask({ text: '先分析再修改', workspaceMode: 'engineering', hasProject: true });
  assert.equal(routing.taskKind, 'engineering_analysis');
  assert.deepEqual(routing.stages, ['analysis', 'execution']);
});

test('同时出现只读词与改动词：不确定就问，不擅自进高权限', () => {
  const result = classifyEngineeringIntent('分析一下怎么修改这个模块');
  assert.equal(result.kind, 'clarify');
  assert.match(result.reason, /明确/);
});

test('知识空间与工程空间用同一套分流规则', () => {
  assert.equal(routeTask({ text: '什么是连接池', workspaceMode: 'knowledge' }).taskKind, 'answer');
  assert.equal(routeTask({ text: '研究 Java 虚拟线程', workspaceMode: 'knowledge' }).taskKind, 'research');
  assert.equal(routeTask({ text: '对比 Envoy 和 Redis Proxy', workspaceMode: 'knowledge' }).taskKind, 'compare');
  assert.equal(routeTask({ text: '整理这个网页 https://example.com/a', workspaceMode: 'knowledge' }).taskKind, 'extract');
  // 2026-12-15：明确要求改文件就是实施，与从哪个空间进入无关；没有项目时先问项目。
  const change = routeTask({ text: '帮我修改 README.md 里的标题', workspaceMode: 'knowledge' });
  assert.equal(change.taskKind, 'engineering_execution');
  assert.equal(change.needsProject, true);
  // 同一句话在两个空间得到同一个结论。
  assert.equal(
    routeTask({ text: '帮我修改 README.md 里的标题', workspaceMode: 'engineering' }).taskKind,
    change.taskKind
  );
});

test('工程空间没有项目目录：clarify，而不是让模型猜', () => {
  const routing = routeTask({ text: '分析当前项目结构', workspaceMode: 'engineering', hasProject: false });
  assert.equal(routing.needsProject, true);
  assert.equal(routing.taskKind, 'engineering_analysis');
});

test('用户本轮明确指定优先于规则，并标记来源', () => {
  const byRule = routeTask({ text: '实现一个功能', workspaceMode: 'engineering', hasProject: true });
  assert.equal(byRule.source, 'rule');
  assert.equal(byRule.taskKind, 'engineering_execution');

  const byUser = routeTask({
    text: '实现一个功能', workspaceMode: 'engineering', hasProject: true, override: 'analysis'
  });
  assert.equal(byUser.source, 'user_selected');
  assert.equal(byUser.taskKind, 'engineering_analysis');
  assert.equal(byUser.reason, '用户本轮明确指定');
});

test('没有动词的普通问题自己驱动：只读问答，不再等确认', () => {
  // 2026-11-15 用户裁决：「应该跟云端模型一样，可以自己驱动的」。旧规则把
  // 「你是那个模型驱动的」这类话拦成待确认，用户在工程空间连问个问题都要
  // 先选「本次按分析」。没有改动词就不会写文件，按只读问答直接跑；
  // 「绝不默认执行」管的是实施，普通问答不属于实施。
  const routing = routeTask({ text: '你是那个模型驱动的', workspaceMode: 'engineering', hasProject: true });
  assert.equal(routing.taskKind, 'answer');
  assert.equal(routing.needsClarification, undefined);
  assert.match(routing.reason, /普通问答|只读问答/);
  // 真正拦的还是那条冲突线：只读词与改动词同时出现分不清主次，不擅自进高权限。
  const conflict = routeTask({ text: '分析一下怎么修改这个模块', workspaceMode: 'engineering', hasProject: true });
  assert.equal(conflict.taskKind, 'clarify');
  assert.equal(conflict.needsClarification, true);
  assert.equal(routingLabel(conflict), '待确认');
  assert.equal(routingLabel(routeTask({ text: '解释某个方法', workspaceMode: 'engineering', hasProject: true })), '日常问答');
  const poem = routeTask({ text: '帮我写一首唐诗', workspaceMode: 'engineering', hasProject: true });
  assert.equal(poem.taskKind, 'answer');
  assert.equal(routingLabel(poem), '日常问答');
  const compilePoem = routeTask({ text: '请编写一首唐诗', workspaceMode: 'engineering', hasProject: true });
  assert.equal(compilePoem.taskKind, 'answer', '普通写作不能因“编写”进入工程运行时');
  const script = routeTask({ text: '帮我写一个 Python 脚本', workspaceMode: 'engineering', hasProject: true });
  assert.equal(script.taskKind, 'engineering_execution', '明确写代码必须进入工程运行时');
  const noProject = routeTask({ text: '帮我写一首唐诗', workspaceMode: 'engineering', hasProject: false });
  assert.equal(noProject.taskKind, 'answer');
  assert.equal(noProject.needsProject, false, '普通问答不需要先选工程目录');
});

test('带了附件但没说做什么：按只读分析走，不再要求用户先确认', () => {
  // 真机反馈：上传一份 .md，正文只有「这个方案」，被判成待确认后原地不动。
  // 现在没有动词的正文本身就按只读问答跑，附件在不在都一样。
  const routing = routeTask({
    text: '这个方案', workspaceMode: 'engineering', hasProject: true, attachmentCount: 1
  });
  assert.equal(routing.taskKind, 'answer');
  assert.equal(routing.engineeringKind, 'analysis');
  assert.equal(routing.needsClarification, undefined);
  assert.match(routing.reason, /普通问答|只读问答/);
  // 附件分支只剩「正文空白但带了附件」这一种兜底，按普通问答处理。
  const blank = routeTask({ text: '  ', workspaceMode: 'engineering', hasProject: true, attachmentCount: 1 });
  assert.equal(blank.taskKind, 'answer');
  assert.match(blank.reason, /附了 1 个文件/);
  assert.equal(
    routeTask({ text: '按这个方案修改 README.md', workspaceMode: 'engineering', hasProject: true, attachmentCount: 1 }).taskKind,
    'engineering_execution'
  );
  // 同时命中只读与改动词时仍按「不确定就问」，附件不参与化解这条冲突。
  assert.equal(
    routeTask({ text: '分析一下怎么修改这个模块', workspaceMode: 'engineering', hasProject: true, attachmentCount: 2 }).taskKind,
    'clarify'
  );
});

test('系统动作类请求算工程实施（shell / 截屏 / 打开应用 / 找文件）', () => {
  const cases = [
    '执行命令 pwd 并告诉我输出',
    '帮我截屏，看看当前界面',
    '打开应用 TextEdit 写个便签',
    '搜索文件，找出所有 .ts'
  ];
  for (const text of cases) {
    const routing = routeTask({ text, workspaceMode: 'engineering', hasProject: true });
    assert.equal(routing.taskKind, 'engineering_execution', `应当判为实施：${text}`);
  }
});

test('shell 之外的系统动作也判为实施（抓取 / 通知 / 列进程）', () => {
  const cases = [
    '用 web.fetch 抓取 https://example.com 并告诉我状态码',
    '发一条系统通知，标题写完成',
    '列出命令名里含 sleep 的进程'
  ];
  for (const text of cases) {
    const routing = routeTask({ text, workspaceMode: 'engineering', hasProject: true });
    assert.equal(routing.taskKind, 'engineering_execution', `应当判为实施：${text}`);
  }
});

const WORKSPACES = [
  { workspaceId: 'w-one', name: 'alpha', root: '/tmp/alpha', createdAt: 1, updatedAt: 10 },
  { workspaceId: 'w-two', name: 'beta', root: '/tmp/beta', createdAt: 2, updatedAt: 20 }
];

test('侧栏分组：先按 id，老会话再按目录，最后才落「未分组」', () => {
  const groups = groupByWorkspace(
    [
      { title: '新会话', workspaceId: 'w-one', updatedAt: 100 },
      // 升级前的会话只有 workspaceRoot，也要回到同一个目录的组。
      { title: '老会话', workspaceRoot: '/tmp/beta/', updatedAt: 90 },
      { title: '没有归属', updatedAt: 80 }
    ],
    WORKSPACES
  );
  const byName = new Map(groups.map(group => [group.name, group]));
  assert.deepEqual(byName.get('alpha')?.items.map(item => item.title), ['新会话']);
  assert.deepEqual(byName.get('beta')?.items.map(item => item.title), ['老会话']);
  assert.deepEqual(byName.get('未分组')?.items.map(item => item.title), ['没有归属']);
  // 会话多的、最近的排前面；未分组固定末尾。
  assert.equal(groups[groups.length - 1].workspaceId, '');
  assert.equal(groups[0].workspaceId, 'w-one');
});

test('侧栏分组：空工作区也列出来，未分组只在有内容时出现', () => {
  const groups = groupByWorkspace([{ title: '一个会话', workspaceId: 'w-two', updatedAt: 1 }], WORKSPACES);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.map(group => group.items.length), [1, 0]);
  assert.ok(!groups.some(group => group.workspaceId === ''), '没有未归属内容时不凭空造一个「未分组」');
});

test('侧栏分组：工作区被移除后，会话落到未分组而不是消失', () => {
  const groups = groupByWorkspace(
    [{ title: '挂在已删除工作区上的会话', workspaceId: 'w-gone', updatedAt: 5 }],
    WORKSPACES
  );
  const loose = groups.find(group => group.workspaceId === '');
  assert.ok(loose, '找不到工作区时必须留下一个「未分组」');
  assert.deepEqual(loose.items.map(item => item.title), ['挂在已删除工作区上的会话']);
  // 空工作区仍然保留在列表里，用户可以继续往里面放东西。
  assert.equal(groups.filter(group => group.workspaceId).length, 2);
});

// --- 工作区清单的真实落盘 ---------------------------------------------------
//
// 上面的分组是纯函数；这一组碰磁盘，因为「加了一个目录、重启还在不在」只能
// 通过真的读写一个临时目录来回答。用 mkdtemp 而不是写死路径，测试之间不共享
// 状态，也不会碰到用户的 userData。

function tempStoreFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-workspace-'));
  return path.join(dir, 'workspaces.json');
}

test('工作区清单：加目录落盘、同目录去重、重启读回', () => {
  const file = tempStoreFile();
  const store = new WorkspaceListStore(file);

  const first = store.add({ root: '/tmp/alpha' });
  assert.equal(first.created, true);
  assert.equal(first.workspace.name, 'alpha', '名字默认取目录末段');
  assert.equal(store.all().length, 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).length, 1, '加完必须真的写进文件');

  // 末尾斜杠不是另一个目录：同一路径第二次添加只返回原条目。
  const again = store.add({ root: '/tmp/alpha/' });
  assert.equal(again.created, false);
  assert.equal(again.workspace.workspaceId, first.workspace.workspaceId);
  assert.equal(store.all().length, 1);

  assert.throws(() => store.add({ root: 'relative/dir' }), /绝对路径/);
  assert.throws(() => store.add({ root: '   ' }), /不能为空/);

  // 重启：新建 store 从同一个文件读回，id 与名字都不变。
  const reopened = new WorkspaceListStore(file);
  assert.deepEqual(
    reopened.all().map(item => [item.workspaceId, item.name, item.root]),
    [[first.workspace.workspaceId, 'alpha', '/tmp/alpha']]
  );
});

test('工作区清单：改名拒绝空名字，移除只删分组', () => {
  const file = tempStoreFile();
  const store = new WorkspaceListStore(file);
  const { workspace } = store.add({ root: '/tmp/beta', name: '  项目乙  ' });
  assert.equal(workspace.name, '项目乙', '加的时候也去掉首尾空白');

  assert.throws(() => store.rename(workspace.workspaceId, '   '), /不能是空的/);
  assert.equal(store.get(workspace.workspaceId)?.name, '项目乙', '失败的改名不能留下半个新名字');

  assert.throws(() => store.rename('not-there', '新名字'), /已经不在了/);

  const renamed = store.rename(workspace.workspaceId, '乙项目');
  assert.equal(renamed.name, '乙项目');
  assert.equal(new WorkspaceListStore(file).get(workspace.workspaceId)?.name, '乙项目');

  const removed = store.remove(workspace.workspaceId);
  assert.equal(removed.workspaceId, workspace.workspaceId);
  assert.equal(store.all().length, 0);
  assert.equal(new WorkspaceListStore(file).all().length, 0, '移除也要落盘');
  assert.throws(() => store.remove(workspace.workspaceId), /已经不在了/);
});

test('工作区清单：坏文件退回空列表', () => {
  const file = tempStoreFile();
  fs.writeFileSync(file, '{ 这不是 json');
  assert.deepEqual(new WorkspaceListStore(file).all(), []);
  assert.equal(fs.existsSync(file), true, '读坏了不主动删用户的文件');
});

// --- 工作区内的逻辑目录 -----------------------------------------------------
//
// 目录只是侧栏组织信息：它没有磁盘路径，不参与 workspaceRoot，也不授权任何
// 文件操作。下面既测归一化与落盘，也直接断言不会在临时目录里创建同名文件夹。

test('逻辑目录：坏条目跳过、重复定义去重、失效归属丢弃', () => {
  const state = normalizeWorkspaceFolderState({
    folders: [
      { folderId: 'f1', workspaceId: 'w1', name: '  目标A  ', createdAt: 1, updatedAt: 2 },
      { folderId: 'f1', workspaceId: 'w1', name: '重复 id', createdAt: 3, updatedAt: 4 },
      { folderId: 'f2', workspaceId: 'w1', name: '   ' },
      { folderId: '', workspaceId: 'w1', name: '坏 id' },
      { folderId: 'f3', workspaceId: '', name: '坏工作区' },
      null,
      'nope'
    ],
    assignments: [
      { kind: 'conversation', itemId: 'c1', folderId: 'f1' },
      { kind: 'conversation', itemId: 'c1', folderId: 'f2' },
      { kind: 'task', itemId: 't1', folderId: 'missing' },
      { kind: 'unknown', itemId: 'x', folderId: 'f1' },
      null
    ]
  });
  assert.deepEqual(state.folders.map(item => [item.folderId, item.name]), [['f1', '目标A']]);
  assert.deepEqual(state.assignments, [{ kind: 'conversation', itemId: 'c1', folderId: 'f1' }]);
  assert.deepEqual(normalizeWorkspaceFolderState(null), { folders: [], assignments: [] });
});

test('逻辑目录：建目录、重名拒绝、改名与重启读回', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-workspace-folders-'));
  const file = path.join(dir, 'workspace-folders.json');
  const alive = new Set(['w1', 'w2']);
  const store = new WorkspaceFolderStore(file, workspaceId => alive.has(workspaceId));

  const first = store.add('w1', '  目标A  ');
  assert.equal(first.name, '目标A');
  assert.equal(store.get().folders.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).folders.length, 1, '建目录必须落盘');

  assert.throws(() => store.add('w1', '目标A'), /同名目录/);
  assert.throws(() => store.add('w1', '   '), /不能是空的/);
  assert.throws(() => store.add('gone', '目标A'), /工作区已经不在了/);

  const renamed = store.rename(first.folderId, '目标B');
  assert.equal(renamed.name, '目标B');
  assert.throws(() => store.rename(first.folderId, '   '), /不能是空的/);

  const reopened = new WorkspaceFolderStore(file, workspaceId => alive.has(workspaceId));
  assert.deepEqual(
    reopened.get().folders.map(item => [item.folderId, item.workspaceId, item.name]),
    [[first.folderId, 'w1', '目标B']]
  );
  // 逻辑目录不是磁盘目录：建完以后临时目录里只有状态文件。
  assert.equal(fs.existsSync(path.join(dir, '目标A')), false);
  assert.equal(fs.existsSync(path.join(dir, '目标B')), false);
});

test('逻辑目录：归类落盘、删目录只解除归类、删工作区清目录', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-workspace-folders-'));
  const file = path.join(dir, 'workspace-folders.json');
  const alive = new Set(['w1', 'w2']);
  const store = new WorkspaceFolderStore(file, workspaceId => alive.has(workspaceId));
  const one = store.add('w1', '目标A');
  const two = store.add('w2', '目标B');

  store.assign('conversation', 'c1', one.folderId);
  store.assign('task', 't1', one.folderId);
  store.assign('conversation', 'c2', two.folderId);
  assert.equal(store.get().assignments.length, 3);
  assert.equal(new WorkspaceFolderStore(file, workspaceId => alive.has(workspaceId)).get().assignments.length, 3);

  const removed = store.remove(one.folderId);
  assert.equal(removed.cleared, 2, '删目录只清掉这个目录下的归属');
  assert.deepEqual(
    store.get().assignments.map(item => [item.kind, item.itemId, item.folderId]),
    [['conversation', 'c2', two.folderId]]
  );
  assert.equal(store.removeItem('conversation', 'c2'), true);
  assert.equal(store.removeItem('conversation', 'c2'), false);

  store.assign('task', 't2', two.folderId);
  assert.equal(store.removeByWorkspace('w2'), 1);
  assert.deepEqual(store.get(), { folders: [], assignments: [] });
});

test('逻辑目录实现不创建磁盘目录，也不改写 workspaceRoot', () => {
  const source = fs.readFileSync(
    new URL('../src/main/workspace-folder-store.ts', import.meta.url),
    'utf8'
  );
  assert.doesNotMatch(source, /fs\.(?:mkdir|mkdirSync)|mkdirSync\(/, '逻辑目录实现不得创建磁盘目录');
  assert.doesNotMatch(source, /workspaceRoot\s*[:=]/, '逻辑目录实现不得改写工程根目录');

  const sidebar = fs.readFileSync(
    new URL('../src/renderer/src/components/TaskSidebar.tsx', import.meta.url),
    'utf8'
  );
  assert.match(sidebar, /只改侧栏归类/);
  assert.match(sidebar, /不会在磁盘上创建同名文件夹/);
  assert.doesNotMatch(sidebar, /folder-all|>\s*全部\s*</, '侧栏不再渲染多余的「全部」目录行');
});
