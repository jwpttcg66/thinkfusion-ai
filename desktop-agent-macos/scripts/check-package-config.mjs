/** P6-02：真实 package.json 的 dmg+zip 配置。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { checkMacConfig, readMacConfig } from '../out-test/main/release-ops/package-config.js';

test('package.json 的 mac target 含 dmg 与 zip', () => {
  const file = path.resolve(import.meta.dirname, '..', 'package.json');
  const config = readMacConfig(file);
  const result = checkMacConfig(config);
  assert.equal(result.ok, true, result.reasons.join('；'));
  assert.ok(result.targets.includes('dmg'));
  assert.ok(result.targets.includes('zip'));
});


test('开发启动自动确保 AX helper；打包配置带上 helper', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.dev, /ensure:ax:mac/, 'npm run dev 要先确保 AX helper');
  assert.match(pkg.scripts['dev:local'], /ensure:ax:mac/, 'dev:local 同样要确保');
  assert.ok(fs.existsSync(path.join(root, 'scripts/ensure-ax-bridge.sh')), '缺少 ensure 脚本');
  assert.ok((pkg.build.extraResources ?? []).some(item => item.from === 'resources/ax-bridge'), '打包必须带上 ax-bridge');
});
