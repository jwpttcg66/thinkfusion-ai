/**
 * 目标物链接：路径是主体，只做链接样式；预览与打开动作已按用户要求回退。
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

test('三处目标物出口都渲染链接样式，且没有预览/打开 IPC', () => {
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
  assert.match(link, /<span/, '链接只做样式，不接点击行为');
  assert.equal(link.includes('onClick'), false, '用户明确不需要预览/打开动作');
  assert.equal(preload.includes('previewArtifact'), false);
  assert.equal(preload.includes('openArtifact'), false);
  assert.equal(main.includes("'artifact:preview'"), false);
  assert.equal(main.includes("'artifact:open'"), false);
});
