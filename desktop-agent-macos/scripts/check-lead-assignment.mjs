/**
 * 规划主导自主分配回归（P1-06 / ADR 0013）。
 *
 * 重点不是“挑得聪明”，而是四条边界：不扩池、不跨类、不覆盖点名、理由可核对。
 * Run with: npm run test:lead-assignment
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  assignPlanningLead,
  capabilitiesForSource,
  detectTaskSignal
} from '../out-test/main/engineering/lead-assignment.js';

const read = relative => readFileSync(new URL(relative, import.meta.url), 'utf8');
const mainIndex = read('../src/main/index.ts');

const pool = [
  { id: 'cloud:a', sourceType: 'cloud' },
  { id: 'local:b', sourceType: 'local' },
  { id: 'cli:qoder', sourceType: 'cli' },
  { id: 'web:chatgpt', sourceType: 'web' }
];

test('来源能力只按类别声明，不猜具体模型', () => {
  assert.deepEqual(capabilitiesForSource('local'), ['privacy', 'offline', 'reasoning']);
  assert.deepEqual(capabilitiesForSource('cli'), ['tools', 'code']);
  assert.deepEqual(capabilitiesForSource('cloud'), ['general', 'reasoning']);
  assert.deepEqual(capabilitiesForSource('web'), ['page-context']);
});

test('实施信号在合法池内优先选 CLI，不把网页拉进来', () => {
  const result = assignPlanningLead(pool, { prompt: '帮我改一下 src/main.ts' });
  assert.equal(result.selectedId, 'cli:qoder');
  assert.match(result.reason, /code/);
  assert.match(result.reason, /web:chatgpt/);
  assert.ok(result.ranked.every(item => pool.some(candidate => candidate.id === item.id)));
});

test('分析信号优先云/本地，写权限信号压过分析词', () => {
  const analysis = assignPlanningLead(pool, { prompt: '分析一下这个架构怎么设计' });
  assert.equal(analysis.selectedId, 'cloud:a');
  const withWrite = assignPlanningLead(pool, {
    prompt: '分析一下这个架构怎么设计', permissionPreset: 'workspace-write'
  });
  assert.equal(withWrite.selectedId, 'cli:qoder');
});

test('隐私信号优先本地，且不改用户原话', () => {
  const prompt = '请在本地分析这份隐私数据，不要上传';
  const result = assignPlanningLead(pool, { prompt });
  assert.equal(result.selectedId, 'local:b');
  assert.match(result.reason, /privacy/);
  assert.equal(detectTaskSignal({ prompt }).primary, 'privacy');
});

test('没有信号时保持输入顺序，理由写清楚为什么', () => {
  const result = assignPlanningLead(pool, { prompt: '3+3 等于几' });
  assert.equal(result.selectedId, 'cloud:a');
  assert.match(result.reason, /按执行档顺序/);
  assert.equal(result.ranked.every(item => item.score === 0), true);
});

test('池为空返回 null，不回退到池外来源', () => {
  const result = assignPlanningLead([], { prompt: '写一个脚本' });
  assert.equal(result.selectedId, null);
  assert.match(result.reason, /合法池为空/);
});

test('用户点名优先于排序', () => {
  const region = mainIndex.slice(
    mainIndex.indexOf('async function pickPlanningAdapter('),
    mainIndex.indexOf('async function pickCliLead(')
  );
  const pinAt = region.indexOf('if (lead) return asMember(lead,');
  const branchRankAt = region.indexOf('const chosen = rank(cloud)');
  assert.ok(pinAt >= 0 && branchRankAt > pinAt, '点名命中必须排在各分支排序之前');
});

test('点名 CLI 也走点名分支，不被池排序改写', () => {
  const region = mainIndex.slice(
    mainIndex.indexOf('async function pickPlanningAdapter('),
    mainIndex.indexOf('async function pickCliLead(')
  );
  assert.match(region, /pinnedCli/, 'CLI 点名必须先于模型池与排序');
  assert.match(region, /selectionReason: `用户点名/, '点名理由落盘');
});

test('两条提交入口共用同一选人函数，并落选择理由', () => {
  assert.match(mainIndex, /planningLeadPicker = pickPlanningAdapter;/, '不能两套选人规则');
  const emits = mainIndex.match(/selectionReason/g) ?? [];
  assert.ok(emits.length >= 3, '返回、落事件两处都要带理由');
});

test('显式能力声明覆盖来源推导', () => {
  const result = assignPlanningLead(
    [{ id: 'cloud:spec', sourceType: 'cloud', capabilities: ['code', 'tools'] }],
    { prompt: '写一个脚本' }
  );
  assert.equal(result.selectedId, 'cloud:spec');
  assert.match(result.reason, /code\/tools/);
});
