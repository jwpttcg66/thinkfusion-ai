/**
 * 工程文件预览：本地 Markdown 链接解析 + 主进程路径归属/有界读取。
 *
 * 用一个临时工程验证：
 * 1. 相对/绝对路径、空格/中文/括号、单行与行范围；
 * 2. 任务工作树优先、同名文件、越界与符号链接逃逸、目录与二进制；
 * 3. 小文件、大文件窗口、真实行号、行号超出与指纹变化；
 * 4. 渲染层自填 workspaceRoot 不能扩权；跨工程必须选择已知工作区后重试。
 *
 * Run with: npm run test:file-preview
 */
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

import {
  defaultFilePreviewMode,
  parseLocalFileReference,
  splitMarkdownLinks
} from '../out-test/shared/file-preview.js';
import { readFilePreview } from '../out-test/main/file-preview.js';

const base = mkdtempSync(join(tmpdir(), 'tf-file-preview-'));
after(() => rmSync(base, { recursive: true, force: true }));

const wsA = join(base, 'workspace-a');
const wsB = join(base, 'workspace-b');
const worktree = join(base, 'worktree-a');
for (const dir of [wsA, wsB, worktree]) mkdirSync(join(dir, 'src'), { recursive: true });

writeFileSync(join(wsA, 'src', 'same.ts'), 'export const from = "workspace-a";\n');
writeFileSync(join(worktree, 'src', 'same.ts'), 'export const from = "worktree";\n');
writeFileSync(join(wsB, 'src', 'same.ts'), 'export const from = "workspace-b";\n');
writeFileSync(join(wsB, 'src', 'other.ts'), 'export const other = true;\n');
writeFileSync(join(wsA, 'small.ts'), Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n'));
writeFileSync(
  join(wsA, 'large.ts'),
  Array.from({ length: 3000 }, (_, i) => `export const v${i + 1} = ${i + 1};`).join('\n')
);
writeFileSync(join(wsA, 'bin.dat'), Buffer.from([0, 1, 2, 3, 4, 5]));
// 1x1 PNG：图片预览必须走图片分支，不能被当成二进制拒绝。
writeFileSync(
  join(wsA, 'shot.png'),
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
);
writeFileSync(join(wsA, 'notes.unknown'), '普通文本内容\n');
writeFileSync(join(base, 'outside.txt'), 'outside secret\n');
symlinkSync(join(base, 'outside.txt'), join(wsA, 'src', 'escape.ts'));

const tasks = {
  'task-a': { taskId: 'task-a', workspaceRoot: wsA, conversationId: 'conv-a' },
  'task-missing-worktree': {
    taskId: 'task-missing-worktree',
    workspaceRoot: wsA,
    conversationId: 'conv-a'
  }
};
const conversations = {
  'conv-a': { conversationId: 'conv-a', workspaceRoot: wsA }
};
const workspaces = [
  { workspaceId: 'w-a', name: '工程 A', root: wsA },
  { workspaceId: 'w-b', name: '工程 B', root: wsB }
];
const worktrees = {
  'task-a': { dir: worktree, exists: true },
  'task-missing-worktree': { dir: join(base, 'gone-worktree'), exists: false }
};

function deps() {
  return {
    getTask: taskId => tasks[taskId] ?? null,
    listTasks: () => Object.values(tasks),
    getConversation: conversationId => conversations[conversationId] ?? null,
    listWorkspaces: () => workspaces,
    getWorktree: async taskId => worktrees[taskId] ?? null
  };
}

test('Markdown 本地链接：相对/绝对、单行/范围、空格中文括号，HTTP 不碰', () => {
  assert.deepEqual(parseLocalFileReference('src/a.ts:12'), { path: 'src/a.ts', line: 12 });
  assert.deepEqual(parseLocalFileReference('src/a.ts:12-20'), {
    path: 'src/a.ts', line: 12, endLine: 20
  });
  assert.deepEqual(parseLocalFileReference('src/a.ts#L7'), { path: 'src/a.ts', line: 7 });
  assert.deepEqual(parseLocalFileReference('src/a.ts#L7-L9'), {
    path: 'src/a.ts', line: 7, endLine: 9
  });
  assert.deepEqual(parseLocalFileReference('src/a.ts#L7C3'), { path: 'src/a.ts', line: 7 });
  assert.deepEqual(parseLocalFileReference('docs/中文 空格/a_(b).ts:3'), {
    path: 'docs/中文 空格/a_(b).ts', line: 3
  });
  assert.deepEqual(parseLocalFileReference('file:///tmp/a.ts#L4'), { path: '/tmp/a.ts', line: 4 });
  assert.equal(parseLocalFileReference('https://example.com/a.ts'), null);
  assert.equal(parseLocalFileReference('mailto:a@example.com'), null);
  assert.equal(parseLocalFileReference('#L12'), null);

  const parts = splitMarkdownLinks(
    '看 [src/a.ts:12](src/a.ts:12) 和 [网页](https://example.com)，[括号](docs/a_(b).ts#L3) 保留。'
  );
  assert.deepEqual(parts.map(part => part.kind), ['text', 'local', 'text', 'external', 'text', 'local', 'text']);
  assert.deepEqual(parts[1].reference, { path: 'src/a.ts', line: 12 });
  assert.deepEqual(parts[5].reference, { path: 'docs/a_(b).ts', line: 3 });
});

test('Markdown 默认渲染，源码是显式切换项', () => {
  assert.equal(defaultFilePreviewMode('markdown'), 'rendered');
  assert.equal(defaultFilePreviewMode('source'), 'source');
  assert.equal(defaultFilePreviewMode('text'), 'source');
  assert.equal(defaultFilePreviewMode(undefined), 'source');
  const preview = readFileSync(
    new URL('../src/renderer/src/components/FilePreview.tsx', import.meta.url),
    'utf8'
  );
  assert.match(preview, /defaultFilePreviewMode/);
  assert.match(preview, /<MarkdownBody text=/);
  assert.match(preview, /file-preview-mode/);
  assert.match(preview, /渲染/);
  assert.match(preview, /源码/);
});

test('工作树优先：同一相对路径在任务工作树和主工作区都存在时读工作树', async () => {
  const view = await readFilePreview({ path: 'src/same.ts', taskId: 'task-a' }, deps());
  assert.equal(view.ok, true, view.error?.message);
  assert.equal(view.workspaceName, '任务工作树');
  assert.equal(view.resolvedPath, realpathSync(join(worktree, 'src', 'same.ts')));
  assert.equal(view.displayPath, 'src/same.ts');
  assert.match(view.lines?.[0]?.text ?? '', /worktree/);
  assert.equal(view.kind, 'source');
});

test('本地小文件：行号目标是 1-based，范围保留真实行号', async () => {
  const view = await readFilePreview(
    { path: 'small.ts', taskId: 'task-a', line: 3, endLine: 4 },
    deps()
  );
  assert.equal(view.ok, true, view.error?.message);
  assert.equal(view.totalLines, 10);
  assert.equal(view.startLine, 1);
  assert.equal(view.endLine, 10);
  assert.equal(view.targetLine, 3);
  assert.equal(view.targetEndLine, 4);
  assert.equal(view.lines?.[2]?.number, 3);
  assert.equal(view.lines?.[2]?.text, 'line 3');
  assert.equal(view.truncated, undefined);
});

test('大文件：只返回目标附近窗口，行号仍是真实行号并标截断', async () => {
  const view = await readFilePreview(
    { path: 'large.ts', taskId: 'task-a', line: 2500, endLine: 2502 },
    deps()
  );
  assert.equal(view.ok, true, view.error?.message);
  assert.equal(view.totalLines, 3000);
  assert.equal(view.truncated, true);
  assert.ok((view.startLine ?? 0) <= 2500);
  assert.ok((view.endLine ?? 0) >= 2502);
  assert.ok((view.lines?.length ?? 0) <= 400);
  assert.ok(view.lines?.some(line => line.number === 2500 && line.text.includes('v2500')));
});

test('行号超出范围：仍可看文件，但明确标无法定位', async () => {
  const view = await readFilePreview(
    { path: 'large.ts', taskId: 'task-a', line: 9999 },
    deps()
  );
  assert.equal(view.ok, true, view.error?.message);
  assert.equal(view.lineOutOfRange, true);
  assert.ok((view.lines?.length ?? 0) > 0);
  assert.equal(view.targetLine, undefined);
});

test('指纹变化：旧证据 sha256 对不上时提示原行号可能偏移', async () => {
  const content = readFileSync(join(wsA, 'small.ts'));
  const sha = createHash('sha256').update(content).digest('hex');
  const same = await readFilePreview(
    { path: 'small.ts', taskId: 'task-a', expectedSha256: sha },
    deps()
  );
  assert.equal(same.history?.stale, false);
  const stale = await readFilePreview(
    { path: 'small.ts', taskId: 'task-a', expectedSha256: '0'.repeat(64) },
    deps()
  );
  assert.equal(stale.history?.stale, true);
  assert.match(stale.history?.message ?? '', /偏移/);
});

test('越界和不支持的文件返回错误，目录只列工作区内直接子项', async () => {
  const escape = await readFilePreview(
    { path: 'src/escape.ts', taskId: 'task-a' },
    deps()
  );
  assert.equal(escape.ok, false);
  assert.equal(escape.error?.code, 'OUTSIDE_ROOT');
  assert.equal(escape.lines, undefined);

  const traversal = await readFilePreview(
    { path: '../../../outside.txt', taskId: 'task-a' },
    deps()
  );
  assert.equal(traversal.ok, false);
  assert.equal(traversal.error?.code, 'OUTSIDE_ROOT');
  assert.equal(traversal.lines, undefined);

  const directory = await readFilePreview({ path: wsA, taskId: 'task-a' }, deps());
  assert.equal(directory.ok, true, directory.error?.message);
  assert.equal(directory.kind, 'directory');
  const src = directory.directory.entries.find(item => item.name === 'src');
  assert.equal(src?.kind, 'directory');
  const nested = await readFilePreview({ path: src.path, taskId: 'task-a' }, deps());
  assert.equal(nested.directory.entries.find(item => item.name === 'escape.ts')?.kind, 'symlink');
  assert.ok(nested.directory.entries.some(item => item.kind === 'file'));

  const binary = await readFilePreview({ path: 'bin.dat', taskId: 'task-a' }, deps());
  assert.equal(binary.ok, false);
  assert.equal(binary.error?.code, 'UNSUPPORTED');

  // 图片预览：返回 mime + base64，不经过文本行。
  const image = await readFilePreview({ path: 'shot.png', taskId: 'task-a' }, deps());
  assert.equal(image.ok, true, image.error?.message);
  assert.equal(image.kind, 'image');
  assert.equal(image.image?.mimeType, 'image/png');
  assert.ok((image.image?.base64.length ?? 0) > 0);
  assert.equal(image.lines, undefined);
  assert.match(image.sha256 ?? '', /^[a-f0-9]{64}$/);
  assert.equal(
    defaultFilePreviewMode('image'),
    'source',
    '图片没有 Markdown 渲染模式'
  );

  const text = await readFilePreview({ path: 'notes.unknown', taskId: 'task-a' }, deps());
  assert.equal(text.ok, true, text.error?.message);
  assert.equal(text.kind, 'text');
  assert.match(text.lines?.[0]?.text ?? '', /普通文本/);
});

test('跨工程：默认不读另一个工程，选择已知工作区后重试原路径', async () => {
  const denied = await readFilePreview(
    { path: join(wsB, 'src', 'other.ts'), taskId: 'task-a' },
    deps()
  );
  assert.equal(denied.ok, false);
  assert.equal(denied.error?.code, 'UNAUTHORIZED');
  assert.ok(denied.error?.candidates?.some(item => item.root === wsB));
  assert.equal(denied.lines, undefined);

  const allowed = await readFilePreview(
    {
      path: join(wsB, 'src', 'other.ts'),
      taskId: 'task-a',
      workspaceRoot: wsB
    },
    deps()
  );
  assert.equal(allowed.ok, true, allowed.error?.message);
  assert.equal(allowed.resolvedPath, realpathSync(join(wsB, 'src', 'other.ts')));
});

test('渲染层自填未授权根不能扩权；工作树失效保留原路径和原因', async () => {
  const denied = await readFilePreview(
    { path: join(base, 'outside.txt'), taskId: 'task-a', workspaceRoot: base },
    deps()
  );
  assert.equal(denied.ok, false);
  assert.equal(denied.error?.code, 'UNAUTHORIZED');
  assert.equal(denied.lines, undefined);

  const missing = await readFilePreview(
    { path: 'src/same.ts', taskId: 'task-missing-worktree' },
    deps()
  );
  assert.equal(missing.ok, false);
  assert.equal(missing.error?.code, 'WORKTREE_UNAVAILABLE');
  assert.match(missing.error?.message ?? '', /src\/same\.ts/);
});

test('没有任务/会话归属时要求选择工程，不猜一个根', async () => {
  const view = await readFilePreview({ path: 'src/same.ts' }, deps());
  assert.equal(view.ok, false);
  assert.equal(view.error?.code, 'AMBIGUOUS_WORKSPACE');
  assert.ok((view.error?.candidates?.length ?? 0) >= 2);
  assert.equal(view.lines, undefined);
});

test('预览接线：正文链接、证据卡、交付物、侧栏与 preload 都走统一入口', () => {
  const read = file => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
  const app = read('renderer/src/App.tsx');
  const markdown = read('renderer/src/components/MarkdownBody.tsx');
  const preview = read('renderer/src/components/FilePreview.tsx');
  const conversation = read('renderer/src/components/ConversationView.tsx');
  const task = read('renderer/src/components/engineering/TaskConversation.tsx');
  const result = read('renderer/src/components/CollaborationResultPanel.tsx');
  const preload = read('preload/index.ts');
  const contracts = read('shared/contracts.ts');

  assert.match(app, /<FilePreviewProvider>/);
  assert.match(app, /<FilePreviewScope/);
  assert.match(markdown, /splitMarkdownLinks/);
  assert.match(markdown, /md-local-file-link/);
  assert.match(preview, /<aside className="file-preview-pane"/);
  assert.match(preview, /file-preview-line/);
  assert.match(preview, /is-target/);
  assert.match(conversation, /evidence-path-link/);
  assert.match(conversation, /expectedSha256/);
  assert.match(task, /taskId=\{props\.taskId\}/);
  assert.match(task, /source="deliverable"/);
  assert.match(result, /source="collaboration"/);
  assert.match(preload, /readFilePreview: input => ipcRenderer\.invoke\('file-preview:read', input\)/);
  assert.match(preload, /setFilePreviewPane/);
  assert.match(contracts, /readFilePreview\(input: FilePreviewInput\)/);
});
