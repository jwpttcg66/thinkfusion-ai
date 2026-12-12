/**
 * E2 外部技能导入回归：
 * - 目录导入会复制引用文件，缺失引用如实记录；
 * - 同名不同来源得到不同 id；
 * - 升级保留旧版本，任务冻结的旧版本仍可读；
 * - 停用/卸载影响新任务，但不改写历史绑定；
 * - 符号链接、越界引用与路径穿越被拒绝。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';

import { SkillStore } from '../out-test/main/skills/store.js';

function fixture(root, name, body, version = '1.0.0') {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'references', 'guide.md'), `# guide for ${name}\n`);
  fs.writeFileSync(path.join(dir, 'SKILL.md'), [
    '---',
    `name: ${name}`,
    `description: ${name} 的工作方法`,
    `version: ${version}`,
    '---',
    '',
    body,
    '',
    '[参考](references/guide.md)',
    '[缺失](references/missing.md)'
  ].join('\n'));
  return dir;
}

test('技能导入、同名来源区分、升级与冻结版本', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-skills-'));
  const store = new SkillStore({ rootDir: path.join(root, 'managed') });
  const sourceA = fixture(path.join(root, 'a'), 'deploy-guide', '步骤 A');
  const sourceB = fixture(path.join(root, 'b'), 'deploy-guide', '步骤 B');

  const a = store.import(sourceA);
  assert.equal(a.upgraded, false);
  assert.equal(a.record.name, 'deploy-guide');
  assert.equal(a.record.current.references.ok, false);
  assert.ok(a.record.current.references.issues.some(issue => issue.raw.includes('missing.md')));
  assert.ok(fs.existsSync(path.join(a.record.current.dir, 'references', 'guide.md')));
  assert.equal(a.record.current.files.length, 2);

  const b = store.import(sourceB);
  assert.notEqual(a.record.id, b.record.id, '同名不同来源必须得到不同 id');
  assert.equal(store.list().length, 2);

  const frozen = store.resolveForTask([a.record.id])[0];
  const before = store.readForTask(frozen);
  assert.equal(before.ok, true);
  assert.match(before.body, /步骤 A/);

  // 同来源升级：旧版本目录保留，冻结绑定仍读到旧正文。
  fs.writeFileSync(path.join(sourceA, 'SKILL.md'), [
    '---',
    'name: deploy-guide',
    'description: deploy-guide 的工作方法',
    'version: 2.0.0',
    '---',
    '',
    '步骤 A 的第二版',
    '',
    '[参考](references/guide.md)'
  ].join('\n'));
  const upgraded = store.import(sourceA);
  assert.equal(upgraded.upgraded, true);
  assert.equal(upgraded.record.current.version, '2.0.0');
  assert.equal(upgraded.record.versions.length, 2);
  assert.ok(fs.existsSync(frozen.dir), '旧版本目录必须保留');
  const stillOld = store.readForTask(frozen);
  assert.equal(stillOld.ok, true);
  assert.match(stillOld.body, /步骤 A/);

  const latest = store.resolveForTask([a.record.id])[0];
  assert.equal(latest.version, '2.0.0');
  const latestRead = store.readForTask(latest);
  assert.equal(latestRead.ok, true);
  assert.match(latestRead.body, /第二版/);

  // 停用后不能为新任务解析，但历史冻结版本仍可读。
  store.disable(a.record.id);
  assert.throws(() => store.resolveForTask([a.record.id]), /已停用/);
  assert.equal(store.readForTask(frozen).ok, true);

  store.enable(a.record.id);
  store.uninstall(a.record.id);
  assert.equal(fs.existsSync(latest.dir), false);
  assert.throws(() => store.resolveForTask([a.record.id]), /已卸载/);
  assert.equal(store.list().some(item => item.id === a.record.id), false);
  assert.equal(store.list({ includeUninstalled: true }).some(item => item.id === a.record.id), true);
});

test('符号链接与越界引用被拒绝', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-skills-bad-'));
  const store = new SkillStore({ rootDir: path.join(root, 'managed') });
  const dir = path.join(root, 'linked');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: linked\n---\nbody\n');
  fs.symlinkSync(dir, path.join(root, 'linked-src'));
  assert.throws(() => store.import(path.join(root, 'linked-src')), /符号链接/);
  fs.symlinkSync('/etc/hosts', path.join(dir, 'escape.txt'));
  assert.throws(() => store.import(dir), /符号链接/);

  const traverse = path.join(root, 'traverse');
  fs.mkdirSync(traverse, { recursive: true });
  fs.writeFileSync(path.join(traverse, 'SKILL.md'), [
    '---', 'name: traverse', '---', 'body', '', '[逃逸](../secret.md)'
  ].join('\n'));
  const result = store.import(traverse);
  assert.equal(result.record.current.references.ok, false);
  assert.ok(result.record.current.references.issues.some(issue => issue.raw.includes('../secret.md')));
  assert.equal(result.record.current.files.length, 1);
});


function gitRepo(root) {
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Skill Test'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'skill@test.local'], { cwd: root });
}

function writeSkill(root, name, version, body) {
  fs.mkdirSync(path.join(root, 'references'), { recursive: true });
  fs.writeFileSync(path.join(root, 'references', 'note.md'), `note ${version}\n`);
  fs.writeFileSync(path.join(root, 'SKILL.md'), [
    '---', `name: ${name}`, `description: ${name} ${version}`, `version: ${version}`, '---', '', body, '', '[参考](references/note.md)'
  ].join('\n'));
}

test('项目级作用域：同名技能按工程解析，跨工程拒绝', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-skill-project-'));
  const store = new SkillStore({ rootDir: path.join(root, 'managed') });
  const projectA = path.join(root, 'project-a');
  const projectB = path.join(root, 'project-b');
  fs.mkdirSync(projectA, { recursive: true });
  fs.mkdirSync(projectB, { recursive: true });
  const sourceA = path.join(root, 'source-a');
  const sourceB = path.join(root, 'source-b');
  writeSkill(sourceA, 'project-rules', '1.0.0', '项目 A 的规则');
  writeSkill(sourceB, 'project-rules', '2.0.0', '项目 B 的规则');

  const a = store.import(sourceA, { scope: 'project', projectRoot: projectA });
  const b = store.import(sourceB, { scope: 'project', projectRoot: projectB });
  assert.notEqual(a.record.id, b.record.id);
  assert.equal(a.record.projectRoot, fs.realpathSync(projectA));

  const forA = store.resolveForTask([a.record.id], projectA);
  const forB = store.resolveForTask([b.record.id], path.join(projectB, 'module-a'));
  assert.equal(forA[0].version, '1.0.0');
  assert.equal(forB[0].version, '2.0.0');
  assert.equal(forA[0].scope, 'project');
  assert.equal(forA[0].projectRoot, fs.realpathSync(projectA));

  assert.throws(() => store.resolveForTask([a.record.id], projectB), /不能用于当前工作区/);
  assert.throws(() => store.resolveForTask([a.record.id]), /需要工程工作区/);

  assert.equal(store.list({ projectRoot: projectA }).length, 1);
  assert.equal(store.list({ projectRoot: projectA })[0].id, a.record.id);

  const preview = store.preview(a.record.id);
  assert.match(preview.body, /项目 A 的规则/);
});

test('仓库指定版本导入：记录 ref/commit，升级保留旧版本', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-skill-repo-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  gitRepo(repo);
  writeSkill(repo, 'git-skill', '1.0.0', '仓库第一版');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-qm', 'v1'], { cwd: repo });
  execFileSync('git', ['tag', 'v1'], { cwd: repo });
  writeSkill(repo, 'git-skill', '2.0.0', '仓库第二版');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-qm', 'v2'], { cwd: repo });

  const store = new SkillStore({ rootDir: path.join(root, 'managed') });
  const v1 = store.import(repo, { sourceKind: 'repository', ref: 'v1' });
  assert.equal(v1.record.sourceKind, 'repository');
  assert.equal(v1.record.current.version, '1.0.0');
  assert.equal(v1.record.sourceRef, 'v1');
  assert.match(v1.record.sourceCommit, /^[0-9a-f]{40}$/);
  const frozen = store.resolveForTask([v1.record.id])[0];
  const oldDir = frozen.dir;

  const v2 = store.import(repo, { sourceKind: 'repository', ref: 'HEAD' });
  assert.equal(v2.upgraded, true);
  assert.equal(v2.record.current.version, '2.0.0');
  assert.equal(v2.record.versions.length, 2);
  assert.ok(fs.existsSync(oldDir), '旧版本副本必须保留');
  const oldRead = store.readForTask(frozen);
  assert.equal(oldRead.ok, true);
  assert.match(oldRead.body, /仓库第一版/);
});

test('技能包导入与预览', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-skill-pack-test-'));
  const source = path.join(root, 'pack');
  writeSkill(source, 'packed-skill', '3.0.0', '技能包正文');
  fs.writeFileSync(path.join(source, 'thinkfusion-skill.json'), JSON.stringify({
    name: 'packed-skill', version: '3.0.0', description: '打包技能'
  }));
  const archive = path.join(root, 'packed-skill.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', root, 'pack']);
  const store = new SkillStore({ rootDir: path.join(root, 'managed') });
  const result = store.import(archive);
  assert.equal(result.record.sourceKind, 'package');
  assert.equal(result.record.sourcePath, archive);
  assert.equal(result.record.current.version, '3.0.0');
  const preview = store.preview(result.record.id);
  assert.match(preview.body, /技能包正文/);
});
