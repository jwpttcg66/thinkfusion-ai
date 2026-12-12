/**
 * 目标物链接：路径是主体，点击进入主进程解析的只读预览。
 *
 * Run with: npm run test:artifact-link
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import { artifactDisplayPath } from '../out-test/shared/artifact-path.js';

test('工作区内显示相对路径，工作区外保留完整路径', () => {
  assert.equal(artifactDisplayPath('/tmp/proj/src/cart.js', '/tmp/proj'), 'src/cart.js');
  assert.equal(artifactDisplayPath('src/cart.js', '/tmp/proj'), 'src/cart.js');
  assert.equal(artifactDisplayPath('/tmp/other/x.txt', '/tmp/proj'), '/tmp/other/x.txt');
  assert.equal(artifactDisplayPath('C:\\proj\\src\\a.ts', 'C:\\proj'), 'src/a.ts');
});

test('目标物出口渲染可点击链接，预览只走统一主进程 IPC', () => {
  const ui = readFileSync(new URL('../src/renderer/src/App.tsx', import.meta.url), 'utf8');
  const conversation = readFileSync(
    new URL('../src/renderer/src/components/engineering/TaskConversation.tsx', import.meta.url), 'utf8');
  const result = readFileSync(
    new URL('../src/renderer/src/components/CollaborationResultPanel.tsx', import.meta.url), 'utf8');
  const link = readFileSync(
    new URL('../src/renderer/src/components/ArtifactLink.tsx', import.meta.url), 'utf8');
  const preload = readFileSync(new URL('../src/preload/index.ts', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');
  const outputRegion = ui.slice(ui.indexOf('>目标物（'), ui.indexOf('>涉及目录（'));

  assert.match(outputRegion, /<ArtifactLink/, '输出页最终交付的目标物必须是链接');
  assert.match(conversation, /<ArtifactLink/, '结论卡目标物必须是链接');
  assert.match(result, /<ArtifactLink/, '结果面板目标物必须是链接');
  assert.match(link, /useFilePreview/, '链接必须接统一预览入口');
  assert.match(link, /onClick/, '链接必须可点击');
  assert.match(preload, /readFilePreview: input => ipcRenderer\.invoke\('file-preview:read', input\)/);
  assert.match(preload, /setFilePreviewPane/);
  assert.match(main, /'file-preview:read'/);
  assert.match(main, /'file-preview:set-pane'/);
  assert.equal(preload.includes('previewArtifact'), false, '旧目标物预览 IPC 不得回潮');
  assert.equal(main.includes("'artifact:preview'"), false, '旧目标物预览 IPC 不得回潮');
});
