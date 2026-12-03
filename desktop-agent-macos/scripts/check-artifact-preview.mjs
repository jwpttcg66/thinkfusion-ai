/**
 * 目标物预览：路径即目标物，真实内容从磁盘来，越界/不存在如实报错。
 *
 * Run with: npm run test:artifact-preview
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';

import { artifactDisplayPath, sameArtifactPath } from '../out-test/shared/artifact-preview.js';
import { previewArtifact, resolveArtifactPath } from '../out-test/main/artifact-preview.js';

test('工作区内显示相对路径，工作区外保留完整路径', () => {
  assert.equal(artifactDisplayPath('/tmp/proj/src/cart.js', '/tmp/proj'), 'src/cart.js');
  assert.equal(artifactDisplayPath('src/cart.js', '/tmp/proj'), 'src/cart.js');
  assert.equal(artifactDisplayPath('/tmp/other/x.txt', '/tmp/proj'), '/tmp/other/x.txt');
  assert.equal(artifactDisplayPath('C:\\proj\\src\\a.ts', 'C:\\proj'), 'src/a.ts');
});

test('同一目标物的绝对路径与相对路径能互相对上', () => {
  assert.equal(sameArtifactPath('/tmp/proj/src/cart.js', 'src/cart.js'), true);
  assert.equal(sameArtifactPath('src/cart.js', '/other/src/cart.js'), true);
  assert.equal(sameArtifactPath('a.txt', 'b.txt'), false);
});

test('相对路径只在允许的根目录内解析，绝对路径越界拒绝', () => {
  const roots = ['/tmp/proj'];
  assert.equal(resolveArtifactPath('src/a.ts', roots), '/tmp/proj/src/a.ts');
  assert.equal(resolveArtifactPath('/tmp/other/secret.txt', roots), null);
  assert.equal(resolveArtifactPath('../../etc/passwd', roots), null);
});

test('文本目标物预览读到真实内容，并带上同路径的真实改动', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-artifact-'));
  try {
    await mkdir(path.join(dir, 'src'), { recursive: true });
    const file = path.join(dir, 'src', 'cart.js');
    await writeFile(file, 'export const total = 1;\n', 'utf8');
    const view = await previewArtifact(
      { path: 'src/cart.js', taskId: 't1', workspaceRoot: dir },
      {
        roots: [dir],
        changes: [{ path: file, before: 'const total = 0;', after: 'export const total = 1;' }]
      }
    );
    assert.equal(view.path, file);
    assert.equal(view.displayPath, 'src/cart.js');
    assert.equal(view.kind, 'text');
    assert.match(view.content ?? '', /export const total = 1/);
    assert.equal(view.diff?.before, 'const total = 0;');
    assert.equal(view.diff?.after, 'export const total = 1;');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('目录列出真实条目；不存在的文件不伪造内容', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-artifact-'));
  try {
    await writeFile(path.join(dir, 'hello.txt'), 'hello', 'utf8');
    const listed = await previewArtifact({ path: '.', workspaceRoot: dir }, { roots: [dir] });
    assert.equal(listed.kind, 'directory');
    assert.ok(listed.entries?.includes('hello.txt'));
    const missing = await previewArtifact({ path: 'nope.txt', workspaceRoot: dir }, { roots: [dir] });
    assert.match(missing.reason ?? '', /不存在|读不到/);
    assert.equal(missing.content, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('三个目标物出口都接了可点击链接，预览窗口接通 preload', () => {
  const ui = readFileSync(new URL('../src/renderer/src/App.tsx', import.meta.url), 'utf8');
  const conversation = readFileSync(
    new URL('../src/renderer/src/components/engineering/TaskConversation.tsx', import.meta.url), 'utf8');
  const result = readFileSync(
    new URL('../src/renderer/src/components/CollaborationResultPanel.tsx', import.meta.url), 'utf8');
  const preload = readFileSync(new URL('../src/preload/index.ts', import.meta.url), 'utf8');
  assert.match(ui, /<ArtifactLink[\s\S]*?onPreview=/);
  assert.match(ui, /<ArtifactPreview/);
  assert.match(conversation, /<ArtifactLink/);
  assert.match(result, /<ArtifactLink/);
  assert.match(preload, /previewArtifact: input => ipcRenderer\.invoke\('artifact:preview', input\)/);
  assert.match(preload, /setArtifactPane/);
  const preview = readFileSync(
    new URL('../src/renderer/src/components/ArtifactPreview.tsx', import.meta.url), 'utf8');
  assert.match(preview, /<aside className="artifact-preview-pane"/, '预览必须是右侧面板不是弹窗');
  assert.match(preview, /MarkdownBody/, 'Markdown 目标物要富文本渲染');
  assert.equal(preview.includes('artifact-preview-artifacts'), false, '用户明确不要预览面板左侧清单');
  assert.equal(preview.includes('artifact-preview-tree'), false, '用户明确不要工程目录树');
  const outputRegion = ui.slice(ui.indexOf('>目标物（'), ui.indexOf('>涉及目录（'));
  assert.match(outputRegion, /<ArtifactLink/, '输出页最终交付的目标物必须是可点链接');
  assert.match(conversation, /function DeliverableCards\(/);
});
