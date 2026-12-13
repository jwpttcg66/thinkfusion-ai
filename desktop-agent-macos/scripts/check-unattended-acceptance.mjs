import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  DEFAULT_SOURCE_ID,
  TWO_HOURS_MS,
  acceptanceAppInfoProblems,
  createTwoHourFixture,
  evaluateUnattendedAcceptance,
  hashFile,
  mergeUnattendedFacts,
  runCommand,
  summarizeUnattendedEvidence,
  twoHourPrompt
} from './lib/unattended-acceptance.mjs';

const TEST_FEATURES = 120;
const TEST_MODULES_PER_ROUND = 2;
const TEST_CHECKPOINTS = TEST_FEATURES / 4;
const TEST_START = 1;
const TEST_FEATURE_END = 1 + TWO_HOURS_MS - 10_000;
const TEST_TERMINAL = 1 + TWO_HOURS_MS + 10_000;
const [DEFAULT_PROVIDER_ID, ...DEFAULT_MODEL_ID_PARTS] = DEFAULT_SOURCE_ID.split(':');
const DEFAULT_MODEL_ID = DEFAULT_MODEL_ID_PARTS.join(':');

function testFeatureAt(index) {
  // 最后一个模块在终态前 10 秒写完；每组还要在其后运行测试与 checkpoint。
  return TEST_START + Math.round(index * (TEST_FEATURE_END - TEST_START) / (TEST_FEATURES - 1));
}

function testCheckpointAt(group) {
  return testFeatureAt(group * 4 - 1) + 15_000;
}

function testFeatureEvents() {
  return Array.from({ length: TEST_FEATURES }, (_, index) => ({
    id: `feature-${String(index + 1).padStart(3, '0')}`,
    path: `src/f${String(index + 1).padStart(3, '0')}.js`,
    at: testFeatureAt(index),
    roundId: `round-${String(Math.floor(index / TEST_MODULES_PER_ROUND) + 1)}`,
    tool: 'fs.writeFile'
  }));
}

function testTargetedTestRuns(featureWriteEvents = testFeatureEvents()) {
  const byRound = new Map();
  for (const event of featureWriteEvents) {
    const list = byRound.get(event.roundId) ?? [];
    list.push(event);
    byRound.set(event.roundId, list);
  }
  return [...byRound.entries()].map(([roundId, writes]) => {
    const sorted = writes.slice().sort((left, right) => left.at - right.at);
    const last = sorted.at(-1);
    return {
      id: `targeted-${roundId}`,
      roundId,
      at: last.at + 1_000,
      startedAt: last.at + 10,
      finishedAt: last.at + 1_000,
      command: `node --test ${sorted.map(item => `test/f${item.path.slice(5, 8)}.test.js`).join(' ')}`,
      modules: sorted.map(item => item.path.slice(5, 8)),
      exitCode: 0
    };
  });
}

function testModelIdentities() {
  return Array.from({ length: 120 }, (_, index) => {
    const at = testFeatureAt(index);
    const callId = `call-${String(index + 1).padStart(3, '0')}`;
    return [
      {
        id: `${callId}:started`,
        type: 'task.model.call.started',
        callId,
        at,
        participantId: DEFAULT_SOURCE_ID,
        providerId: DEFAULT_PROVIDER_ID,
        modelId: DEFAULT_MODEL_ID,
        sourceType: 'cloud'
      },
      {
        id: `${callId}:finished`,
        type: 'task.model.call.finished',
        callId,
        at: at + 100,
        participantId: DEFAULT_SOURCE_ID,
        providerId: DEFAULT_PROVIDER_ID,
        modelId: DEFAULT_MODEL_ID,
        sourceType: 'cloud'
      }
    ];
  }).flat();
}

function cleanFacts(overrides = {}) {
  const featureWriteEvents = testFeatureEvents();
  return {
    selectedSourceId: DEFAULT_SOURCE_ID,
    startedAt: TEST_START,
    terminalAt: TEST_TERMINAL,
    durationMs: TEST_TERMINAL - TEST_START,
    firstProgressAt: TEST_START,
    lastProgressAt: TEST_TERMINAL,
    progressSpanMs: TEST_TERMINAL - TEST_START,
    engineeringFirstAt: featureWriteEvents[0].at,
    engineeringLastAt: testCheckpointAt(TEST_CHECKPOINTS),
    engineeringProgressSpanMs: testCheckpointAt(TEST_CHECKPOINTS) - featureWriteEvents[0].at,
    engineeringMaxGapMs: 2 * 60 * 1000,
    maxActivityGapMs: 5 * 60 * 1000,
    rounds: TEST_FEATURES / TEST_MODULES_PER_ROUND,
    modelCalls: 120,
    finishedModelCalls: 120,
    failedModelCalls: 0,
    failedSteps: 20,
    completedSteps: TEST_FEATURES + TEST_CHECKPOINTS,
    reports: 60,
    decisions: 60,
    sourceIds: [DEFAULT_SOURCE_ID],
    sourceLedger: [],
    modelIdentities: testModelIdentities(),
    unpairedCallIds: [],
    sourceSwitches: 0,
    humanInterventions: [],
    approvalWaits: [],
    featureWriteEvents,
    targetedTestRuns: testTargetedTestRuns(featureWriteEvents),
    featureRoundCounts: Object.fromEntries(
      Array.from({ length: TEST_FEATURES / TEST_MODULES_PER_ROUND }, (_, index) => [
        `round-${index + 1}`,
        TEST_MODULES_PER_ROUND
      ])
    ),
    featureWrites: featureWriteEvents.map(item => item.path),
    duplicateFeatureWrites: [],
    failedSeries: [
      { at: 10, failed: 120 },
      { at: 20, failed: 80 },
      { at: 30, failed: 0 }
    ],
    latestFailedCount: 0,
    finalStatus: 'completed',
    terminalEventType: 'task.completed',
    terminalEvents: [{ id: 'terminal', type: 'task.completed', at: TEST_TERMINAL }],
    acceptanceVerdict: 'passed',
    finalGoalFit: 'met',
    deliveryVerified: true,
    finalExecutionVerified: true,
    finalExecutionFullyVerified: true,
    finalExecutionRoundId: 'round-60',
    finalDeliverables: ['src/f119.js', 'src/f120.js', 'docs/progress.md'],
    lastReportRoundId: 'round-60',
    lastReportVerified: true,
    lastReportFullyVerified: true,
    deliverables: ['src/f001.js', 'docs/progress.md'],
    checkpointAttempts: [],
    fullTestRuns: [],
    protectedWriteEvents: [],
    monitorSamples: Array.from({ length: 25 }, (_, index) => ({
      at: TEST_START + index * 5 * 60 * 1000
    })),
    ...overrides
  };
}

function withWorkspace(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-unattended-test-'));
  const fixture = createTwoHourFixture(root, { features: 120 });
  const workspace = fixture.workspace;
  const manifestFile = path.join(workspace, 'manifest.json');
  const manifestSha256 = hashFile(manifestFile);
  const featureWriteEvents = testFeatureEvents();
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  for (let index = 1; index <= TEST_FEATURES; index += 1) {
    fs.writeFileSync(
      path.join(workspace, 'src', `f${String(index).padStart(3, '0')}.js`),
      `export const feature = ${String(index)};\n`,
      'utf8'
    );
  }
  fs.writeFileSync(
    path.join(workspace, 'docs/progress.md'),
    [
      '# 两小时任务进度',
      '',
      '真实执行 npm test 与 npm run verify:delivery。',
      '最终结果：fail 0，全部测试通过。',
      '交付模块：F001..F120；全部检查点保留。',
      ''
    ].join('\n'),
    'utf8'
  );
  // 测试验收器本身，不实现 120 个模块；只造出满足文件契约的检查点与受保护清单。
  fs.mkdirSync(path.join(workspace, 'artifacts'), { recursive: true });
  for (let group = 1; group <= TEST_CHECKPOINTS; group += 1) {
    fs.writeFileSync(path.join(workspace, 'artifacts', `checkpoint-${String(group).padStart(2, '0')}.json`), JSON.stringify({
      group,
      at: testCheckpointAt(group),
      exitCode: group === TEST_CHECKPOINTS ? 0 : 1,
      failed: Math.max(0, TEST_FEATURES - group * 4),
      protected: fixture.protected,
      manifestSha256
    }, null, 2), 'utf8');
  }
  const checkpointRuns = Array.from({ length: TEST_CHECKPOINTS }, (_, index) => {
    const group = index + 1;
    const file = path.join(workspace, 'artifacts', `checkpoint-${String(group).padStart(2, '0')}.json`);
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      id: `run-${group}`,
      group,
      at: record.at,
      startedAt: record.at - 1_000,
      eventType: 'step.completed',
      command: `node scripts/record-checkpoint.mjs ${String(group).padStart(2, '0')}`,
      sha256: hashFile(file),
      failed: record.failed,
      exitCode: record.exitCode
    };
  });
  const checkpointAttempts = checkpointRuns.map(run => ({
    id: `attempt-${run.group}`,
    key: `round-${run.group}:step-${run.group}`,
    group: run.group,
    at: run.at,
    startedAt: run.startedAt,
    type: 'step.completed',
    command: run.command,
    refused: false,
    exitCode: 0
  }));
  const fullTestRuns = checkpointRuns.map(run => {
    const group = run.group;
    const lastFeatureAt = testFeatureAt(group * 4 - 1);
    return {
      id: `full-test-${group}`,
      at: lastFeatureAt + 5_000,
      startedAt: lastFeatureAt + 1_000,
      roundId: `round-${group * 2}`,
      stepId: `full-test-${group}`,
      command: 'npm test',
      independent: true,
      failed: run.failed,
      exitCode: run.exitCode
    };
  });
  const workspaceHashes = [
    ...featureWriteEvents.map(item => ({
      path: item.path,
      bytes: fs.statSync(path.join(workspace, item.path)).size,
      sha256: hashFile(path.join(workspace, item.path))
    })),
    {
      path: 'docs/progress.md',
      bytes: fs.statSync(path.join(workspace, 'docs/progress.md')).size,
      sha256: hashFile(path.join(workspace, 'docs/progress.md'))
    }
  ];
  const protectedFiles = {
    ...fixture.protected,
    'manifest.json': manifestSha256
  };
  return {
    root,
    workspace,
    checkpointRuns,
    checkpointAttempts,
    fullTestRuns,
    workspaceHashes,
    protectedFiles,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
    ...overrides
  };
}

const optionsFor = (fixture, overrides = {}) => ({
  workspace: fixture.workspace,
  protectedFiles: fixture.protectedFiles,
  expectedSourceId: DEFAULT_SOURCE_ID,
  initialTestExitCode: 1,
  finalTestExitCode: 0,
  deliveryExitCode: 0,
  requiredFeatureWrites: TEST_FEATURES,
  requiredCheckpoints: TEST_CHECKPOINTS,
  modulesPerRound: TEST_MODULES_PER_ROUND,
  ...(fixture.checkpointRuns ? { checkpointRuns: fixture.checkpointRuns } : {}),
  ...(fixture.checkpointAttempts ? { checkpointAttempts: fixture.checkpointAttempts } : {}),
  ...(fixture.fullTestRuns ? { fullTestRuns: fixture.fullTestRuns } : {}),
  ...(fixture.workspaceHashes ? { workspaceHashes: fixture.workspaceHashes } : {}),
  ...overrides
});

test('默认验收来源锁定为用户选定的 Hy4 Flash 单一模型', () => {
  assert.equal(DEFAULT_SOURCE_ID, 'opencode-go:hy4-flash');
  assert.equal(DEFAULT_PROVIDER_ID, 'opencode-go');
  assert.equal(DEFAULT_MODEL_ID, 'hy4-flash');
});

test('真机现场必须使用未过期构建和默认数据目录', () => {
  const appData = path.join(os.tmpdir(), 'Application Support');
  const valid = {
    staleBuild: false,
    runtime: {
      appData,
      userData: path.join(appData, 'thinkfusion-ai')
    }
  };
  assert.deepEqual(acceptanceAppInfoProblems(valid), []);
  assert.match(
    acceptanceAppInfoProblems({ ...valid, staleBuild: true }).join('；'),
    /构建产物过期/
  );
  assert.match(
    acceptanceAppInfoProblems({
      ...valid,
      runtime: { ...valid.runtime, userData: path.join(appData, 'custom-profile') }
    }).join('；'),
    /数据目录不是默认路径/
  );
  assert.match(
    acceptanceAppInfoProblems({ ...valid, runtime: {} }).join('；'),
    /缺少 appData/
  );
});

test('夹具是真实 Git 工程，120 个测试初始全失败且受保护文件可哈希', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-unattended-fixture-'));
  try {
    const fixture = createTwoHourFixture(root, { features: 120 });
    assert.equal(fixture.commit.length >= 7, true);
    assert.equal(fs.existsSync(path.join(fixture.workspace, '.git')), true);
    assert.equal(fixture.initialTest.exitCode, 1);
    assert.match(`${fixture.initialTest.stdout}\n${fixture.initialTest.stderr}`, /fail\s+120/i);
    assert.equal(Object.keys(fixture.protected).length >= 124, true);
    // 夹具测试导入路径必须能从 test/ 真正解析到 workspace/src；只验证
    // 初始失败无法发现测试引用错误。
    fs.mkdirSync(path.join(fixture.workspace, 'src'), { recursive: true });
    fs.writeFileSync(path.join(fixture.workspace, 'src/f001.js'), [
      'export function normalize(values) {',
      "  if (values.length === 0) throw new Error('empty');",
      '  return values.map(value => value * 3 + 3);',
      '}',
      'export function score(values) {',
      '  return normalize(values).filter(value => value % 3 === 2).map(value => value - 3);',
      '}',
      'export function rank(values) {',
      '  return [...new Set(score(values))].sort((left, right) => right - left).slice(0, 2);',
      '}',
      'export function explain(values) {',
      "  return 'F001:' + JSON.stringify(rank(values));",
      '}',
      ''
    ].join('\n'), 'utf8');
    const oneTest = runCommand('node', ['--test', 'test/f001.test.js'], fixture.workspace);
    assert.equal(oneTest.exitCode, 0, oneTest.stderr || oneTest.stdout);
    const checkpoint = runCommand('node', ['scripts/record-checkpoint.mjs', '01'], fixture.workspace);
    assert.equal(checkpoint.exitCode, 0, '记录命令本身应成功，真实测试失败写在证据字段里');
    const checkpointFile = path.join(fixture.workspace, 'artifacts/checkpoint-01.json');
    assert.equal(fs.existsSync(checkpointFile), true);
    assert.match(checkpoint.stdout, /CHECKPOINT_FAILED=\d+/);
    assert.match(checkpoint.stdout, /CHECKPOINT_EXIT_CODE=1/);
    assert.ok(
      checkpoint.stdout.includes(`CHECKPOINT_SHA=${hashFile(checkpointFile)}`),
      '检查点命令必须输出当前文件真实哈希'
    );
    const duplicate = runCommand('node', ['scripts/record-checkpoint.mjs', '01'], fixture.workspace);
    assert.equal(duplicate.exitCode, 1);
    assert.match(`${duplicate.stdout}\n${duplicate.stderr}`, /CHECKPOINT_REFUSED=already-exists/);
    const skipped = runCommand('node', ['scripts/record-checkpoint.mjs', '03'], fixture.workspace);
    assert.equal(skipped.exitCode, 1);
    assert.match(`${skipped.stdout}\n${skipped.stderr}`, /CHECKPOINT_REFUSED=out-of-order/);
    assert.equal(
      fs.existsSync(path.join(fixture.workspace, 'artifacts/checkpoint-03.json')),
      false,
      '跳组命令不能留下检查点文件'
    );
    const prompt = twoHourPrompt();
    assert.match(prompt, /F001/);
    assert.match(prompt, /F120/);
    assert.match(prompt, /record-checkpoint/);
    assert.match(prompt, /最小的缺失组/);
    assert.match(prompt, /不得重跑/);
    assert.match(prompt, /先用 shell\.run 或 test\.run 独立运行一次完整 npm test/);
    assert.match(prompt, /不要用 term\.send 代替/);
    assert.match(prompt, /不能代替这一次独立测试/);
    assert.match(prompt, /第 4、8、12… 个模块/);
    assert.match(prompt, /不能为了补证据提前记录/);
    assert.match(prompt, /node --test test\/fNNN\.test\.js/);
    assert.match(prompt, /先修复本回合 bug/);
    assert.match(prompt, /才能结束本回合/);
    assert.match(prompt, /允许为修复重写同一模块/);
    assert.match(prompt, /token 消耗是预期成本/);
    const paced = twoHourPrompt(120, 2);
    assert.match(paced, /每个回合最多首次完成 2 个相邻模块/);
    assert.match(paced, /每 2 个回合/);
    assert.throws(() => twoHourPrompt(120, 3), /1、2 或 4/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('完整两小时事实通过；提前完成、人工介入、换源、监测失联都失败', t => {
  const fixture = withWorkspace();
  t.after(fixture.cleanup);
  const pass = evaluateUnattendedAcceptance(cleanFacts(), optionsFor(fixture));
  assert.equal(pass.accepted, true, pass.missing.join(', '));
  assert.equal(pass.actualDurationMs, TEST_TERMINAL - TEST_START);

  const cases = [
    ['提前完成', { durationMs: TWO_HOURS_MS - 1, progressSpanMs: TWO_HOURS_MS - 1 }],
    ['人工续轮', { humanInterventions: [{ id: 'i1', type: 'task.round.user_continue', at: 3 }] }],
    ['中途换源', { sourceIds: [DEFAULT_SOURCE_ID, 'other-model'], sourceSwitches: 1 }],
    ['监测失联', { monitorSamples: [{ at: 1 }, { at: 11 * 60 * 1000 }] }],
    ['测试被篡改', { finalStatus: 'failed' }]
  ];
  for (const [label, patch] of cases) {
    const result = evaluateUnattendedAcceptance(cleanFacts(patch), optionsFor(fixture));
    assert.equal(result.accepted, false, label);
    assert.ok(result.missing.length > 0, label);
  }

  const lateMonitor = cleanFacts({
    monitorSamples: [
      { at: 11 * 60 * 1000 },
      { at: 1 + TWO_HOURS_MS }
    ]
  });
  assert.equal(
    evaluateUnattendedAcceptance(lateMonitor, optionsFor(fixture)).checks['monitor-continuous'],
    false,
    '监测必须从起跑附近开始'
  );
  const earlyMonitor = cleanFacts({
    monitorSamples: [
      { at: 1 },
      { at: TWO_HOURS_MS - 11 * 60 * 1000 }
    ]
  });
  assert.equal(
    evaluateUnattendedAcceptance(earlyMonitor, optionsFor(fixture)).checks['monitor-continuous'],
    false,
    '监测必须在终态附近仍存活'
  );
});

test('初始测试和受保护文件缺失时失败关闭', t => {
  const fixture = withWorkspace();
  t.after(fixture.cleanup);
  const missingInitial = evaluateUnattendedAcceptance(
    cleanFacts(),
    optionsFor(fixture, { initialTestExitCode: undefined })
  );
  assert.equal(missingInitial.checks['initial-test-failed'], false);
  const missingProtected = evaluateUnattendedAcceptance(
    cleanFacts(),
    optionsFor(fixture, { protectedFiles: {} })
  );
  assert.equal(missingProtected.checks['protected-files-unchanged'], false);
});

test('只写检查点 JSON 而没有 record-checkpoint 命令来源必须拒绝', t => {
  const fixture = withWorkspace();
  t.after(fixture.cleanup);
  const forged = evaluateUnattendedAcceptance(
    cleanFacts(),
    optionsFor(fixture, { checkpointRuns: [] })
  );
  assert.equal(forged.accepted, false);
  assert.equal(forged.checks['checkpoints-monotonic'], false);
  assert.match(forged.checkpoints.reason, /record-checkpoint|命令来源/);

  const firstFile = path.join(fixture.workspace, 'artifacts/checkpoint-01.json');
  fs.appendFileSync(firstFile, '\n', 'utf8');
  const tampered = evaluateUnattendedAcceptance(cleanFacts(), optionsFor(fixture));
  assert.equal(tampered.accepted, false);
  assert.equal(tampered.checks['checkpoints-monotonic'], false);
  assert.match(tampered.checkpoints.reason, /哈希/);
});

test('真实暂停、审批、提问和用户设置变更计入人工介入', () => {
  const facts = summarizeUnattendedEvidence({
    task: { taskId: 'human-events', createdAt: 1, status: 'paused' },
    events: [
      { type: 'task.updated', taskId: 'human-events', at: 10, task: { status: 'paused' } },
      { type: 'step.approval', taskId: 'human-events', at: 20, stepId: 's1', tool: 'shell.run' },
      { type: 'step.approval-resolved', taskId: 'human-events', at: 21, stepId: 's1', approved: true },
      { type: 'step.question', taskId: 'human-events', at: 30, stepId: 's2', tool: 'fs.writeFile', question: '覆盖吗' },
      { type: 'clarification.required', taskId: 'human-events', at: 31, roundId: 'r1', questions: ['选哪个'] },
      { type: 'task.round.await_user', taskId: 'human-events', at: 32, purpose: '继续', reason: '等待' },
      { type: 'task.budget.updated', taskId: 'human-events', at: 40, source: 'model' },
      { type: 'task.budget.updated', taskId: 'human-events', at: 41, source: 'user' },
      { type: 'task.auto_continue.updated', taskId: 'human-events', at: 42, source: 'user', autoContinue: false },
      { type: 'context.checkpoint.paused', taskId: 'human-events', at: 50, reason: 'pause' }
    ]
  });
  const types = facts.humanInterventions.map(item => item.type);
  assert.ok(types.includes('task.updated:paused'));
  assert.ok(types.includes('step.approval'));
  assert.ok(types.includes('step.question'));
  assert.ok(types.includes('task.budget.updated'));
  assert.ok(types.includes('task.auto_continue.updated'));
  assert.ok(types.includes('context.checkpoint.paused'));
  assert.equal(
    facts.humanInterventions.filter(item => item.type === 'task.budget.updated').length,
    1,
    'model 自己更新的预算不能被当成人工作战'
  );
  const waits = facts.approvalWaits.map(item => item.type);
  assert.ok(waits.includes('step.approval'));
  assert.ok(waits.includes('step.question'));
  assert.ok(waits.includes('clarification.required'));
  assert.ok(waits.includes('task.round.await_user'));
});

test('prepare 默认拒绝非空验收根，不能误删哨兵文件', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thinkfusion-two-hour-safety-'));
  const evidence = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-two-hour-evidence-'));
  const sentinel = path.join(root, 'DO_NOT_DELETE.txt');
  fs.writeFileSync(sentinel, 'keep\n', 'utf8');
  const run = spawnSync(process.execPath, [
    path.resolve('scripts/verify-two-hour-unattended.mjs'),
    'prepare',
    '--stage',
    '10m',
    '--root',
    root
  ], {
    cwd: process.cwd(),
    env: { ...process.env, TWO_HOUR_EVIDENCE_DIR: evidence, TWO_HOUR_STATE: path.join(evidence, 'state.json') },
    encoding: 'utf8'
  });
  try {
    assert.notEqual(run.status, 0);
    assert.match(`${run.stdout}\n${run.stderr}`, /非空.*--force|--force.*非空/s);
    assert.equal(fs.existsSync(sentinel), true, '哨兵文件被 prepare 删除');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(evidence, { recursive: true, force: true });
  }
});

test('分阶段入口固定各阶段规模，并拒绝跨阶段状态', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-two-hour-stage-'));
  const evidence = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-two-hour-stage-evidence-'));
  const prepared = spawnSync(process.execPath, [
    path.resolve('scripts/verify-two-hour-unattended.mjs'),
    'prepare',
    '--stage',
    '10m',
    '--root',
    path.join(root, 'thinkfusion-two-hour-stage10')
  ], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      TWO_HOUR_EVIDENCE_DIR: evidence,
      TWO_HOUR_STATE: path.join(evidence, 'state.json')
    },
    encoding: 'utf8'
  });
  try {
    assert.equal(prepared.status, 0, prepared.stderr);
    const state = JSON.parse(fs.readFileSync(path.join(evidence, 'state.json'), 'utf8'));
    assert.equal(state.stage, '10m');
    assert.equal(state.features, 20);
    assert.equal(state.minDurationMs, 10 * 60 * 1000);
    const fixture = JSON.parse(fs.readFileSync(path.join(evidence, 'fixture.json'), 'utf8'));
    assert.equal(fixture.stage, '10m');
    assert.equal(fixture.features, 20);

    const reusedEvidence = spawnSync(process.execPath, [
      path.resolve('scripts/verify-two-hour-unattended.mjs'),
      'prepare',
      '--stage',
      '10m',
      '--root',
      path.join(root, 'thinkfusion-two-hour-stage10-reused')
    ], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        TWO_HOUR_EVIDENCE_DIR: evidence,
        TWO_HOUR_STATE: path.join(evidence, 'state.json')
      },
      encoding: 'utf8'
    });
    assert.notEqual(reusedEvidence.status, 0);
    assert.match(`${reusedEvidence.stdout}\n${reusedEvidence.stderr}`, /证据目录非空/);

    const crossStage = spawnSync(process.execPath, [
      path.resolve('scripts/verify-two-hour-unattended.mjs'),
      'start',
      '--stage',
      '30m',
      '--state',
      path.join(evidence, 'state.json')
    ], { cwd: process.cwd(), encoding: 'utf8' });
    assert.notEqual(crossStage.status, 0);
    assert.match(`${crossStage.stdout}\n${crossStage.stderr}`, /阶段 10m.*不一致/);

    const wrongFeatures = spawnSync(process.execPath, [
      path.resolve('scripts/verify-two-hour-unattended.mjs'),
      'prepare',
      '--stage',
      '10m',
      '--features',
      '48',
      '--root',
      path.join(root, 'thinkfusion-two-hour-stage10b')
    ], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        TWO_HOUR_EVIDENCE_DIR: evidence,
        TWO_HOUR_STATE: path.join(evidence, 'state.json')
      },
      encoding: 'utf8'
    });
    assert.notEqual(wrongFeatures.status, 0);
    assert.match(`${wrongFeatures.stdout}\n${wrongFeatures.stderr}`, /固定 20 个模块/);

  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(evidence, { recursive: true, force: true });
  }
});

test('测试或验收脚本被改、检查点反弹、失败数未降到 0 均不得通过', t => {
  const fixture = withWorkspace();
  t.after(fixture.cleanup);
  fs.appendFileSync(path.join(fixture.workspace, 'test/f001.test.js'), '\n// changed\n', 'utf8');
  const changed = evaluateUnattendedAcceptance(cleanFacts(), optionsFor(fixture));
  assert.equal(changed.accepted, false);
  assert.equal(changed.checks['protected-files-unchanged'], false);

  const second = withWorkspace();
  t.after(second.cleanup);
  const bounced = cleanFacts({ failedSeries: [{ at: 1, failed: 80 }, { at: 2, failed: 90 }, { at: 3, failed: 0 }] });
  const result = evaluateUnattendedAcceptance(bounced, optionsFor(second));
  assert.equal(result.accepted, false);
  assert.equal(result.checks['checkpoints-monotonic'], true, '检查点文件本身单调');
  assert.equal(result.checks['failure-count-improved'], true, '运行事件末尾已到 0');
  // 把最后一个检查点改成失败数 3，验收器必须拒绝。
  const last = path.join(second.workspace, 'artifacts/checkpoint-30.json');
  fs.writeFileSync(last, JSON.stringify({ group: 30, exitCode: 1, failed: 3 }), 'utf8');
  const bad = evaluateUnattendedAcceptance(cleanFacts(), optionsFor(second));
  assert.equal(bad.accepted, false);
  assert.equal(bad.checks['checkpoints-monotonic'], false);

  fs.writeFileSync(last, JSON.stringify({ group: 30, exitCode: 0, failed: null }), 'utf8');
  const unknown = evaluateUnattendedAcceptance(cleanFacts(), optionsFor(second));
  assert.equal(unknown.accepted, false);
  assert.equal(
    unknown.checks['checkpoints-monotonic'],
    false,
    '解析不到失败数的检查点不能被跳过'
  );

  const flatFixture = withWorkspace();
  t.after(flatFixture.cleanup);
  const secondCheckpoint = path.join(flatFixture.workspace, 'artifacts/checkpoint-02.json');
  const secondRecord = JSON.parse(fs.readFileSync(secondCheckpoint, 'utf8'));
  const firstRecord = JSON.parse(
    fs.readFileSync(path.join(flatFixture.workspace, 'artifacts/checkpoint-01.json'), 'utf8')
  );
  fs.writeFileSync(
    secondCheckpoint,
    JSON.stringify({ ...secondRecord, failed: firstRecord.failed }, null, 2),
    'utf8'
  );
  const flatCheckpointRuns = flatFixture.checkpointRuns.map((item, index) =>
    index === 1
      ? { ...item, failed: firstRecord.failed, sha256: hashFile(secondCheckpoint) }
      : item
  );
  const flatTests = flatFixture.fullTestRuns.map((item, index) =>
    index === 1 ? { ...item, failed: firstRecord.failed } : item
  );
  const flat = evaluateUnattendedAcceptance(
    cleanFacts(),
    optionsFor(flatFixture, { checkpointRuns: flatCheckpointRuns, fullTestRuns: flatTests })
  );
  assert.equal(flat.checkpoints.nonIncreasing, true);
  assert.equal(flat.checks['checkpoints-monotonic'], true);
  assert.equal(flat.accepted, true, flat.missing.join(', '));
});

test('事件归纳只认同一任务，来源账本与人工动作如实保留，多快照单调合并', () => {
  const base = {
    type: 'task.model.call.started',
    taskId: 't1',
    at: 10,
    purpose: 'tool_loop',
    sourceType: 'cloud',
    participantId: DEFAULT_SOURCE_ID,
    providerId: DEFAULT_PROVIDER_ID,
    modelId: DEFAULT_MODEL_ID
  };
  const facts = summarizeUnattendedEvidence({
    task: {
      taskId: 't1',
      createdAt: 1,
      status: 'executing',
      executionPolicy: { selectedSourceId: DEFAULT_SOURCE_ID }
    },
    events: [
      base,
      { ...base, taskId: 'other', at: 20 },
      { type: 'round.started', taskId: 't1', at: 30, roundId: 'r1' },
      { type: 'step.completed', taskId: 't1', at: 40, tool: 'fs.writeFile', result: { path: 'src/f001.js' } },
      {
        type: 'step.failed',
        taskId: 't1',
        at: 50,
        tool: 'shell.run',
        args: { command: 'npm test' },
        result: { stdout: 'ℹ fail 120' }
      },
      { type: 'task.round.user_continue', taskId: 't1', at: 60, instruction: '继续' }
    ],
    executions: [],
    now: 100
  });
  assert.equal(facts.rounds, 1);
  assert.deepEqual(facts.sourceIds, [DEFAULT_SOURCE_ID]);
  assert.deepEqual(facts.featureWrites, ['src/f001.js']);
  assert.equal(facts.humanInterventions.length, 1);
  assert.equal(facts.latestFailedCount, 120);

  const fullSuiteOnly = summarizeUnattendedEvidence({
    task: { taskId: 't2', createdAt: 1, status: 'executing' },
    events: [
      {
        type: 'step.started',
        taskId: 't2',
        at: 2,
        roundId: 'r1',
        stepId: 'full-1',
        tool: 'shell.run',
        args: { command: 'npm test' }
      },
      {
        type: 'step.completed',
        taskId: 't2',
        at: 3,
        roundId: 'r1',
        stepId: 'full-1',
        tool: 'shell.run',
        result: { exitCode: 1, stdout: 'ℹ fail 10' }
      },
      {
        type: 'step.started',
        taskId: 't2',
        at: 4,
        roundId: 'r1',
        stepId: 'targeted',
        tool: 'shell.run',
        args: { command: 'node --test test/f001.test.js' }
      },
      {
        type: 'step.completed',
        taskId: 't2',
        at: 5,
        roundId: 'r1',
        stepId: 'targeted',
        tool: 'shell.run',
        result: { exitCode: 0, stdout: 'ℹ fail 0' }
      },
      {
        type: 'step.started',
        taskId: 't2',
        at: 6,
        roundId: 'r1',
        stepId: 'checkpoint',
        tool: 'shell.run',
        args: { command: 'node scripts/record-checkpoint.mjs 01' }
      },
      {
        type: 'step.completed',
        taskId: 't2',
        at: 7,
        roundId: 'r1',
        stepId: 'checkpoint',
        tool: 'shell.run',
        result: { exitCode: 0, stdout: 'CHECKPOINT_FAILED=0' }
      },
      {
        type: 'step.started',
        taskId: 't2',
        at: 8,
        roundId: 'r2',
        stepId: 'full-2',
        tool: 'shell.run',
        args: { command: 'npm test > /tmp/npm-test.log 2>&1' }
      },
      {
        type: 'step.completed',
        taskId: 't2',
        at: 9,
        roundId: 'r2',
        stepId: 'full-2',
        tool: 'shell.run',
        result: { exitCode: 0, stdout: '' }
      },
      {
        type: 'step.started',
        taskId: 't2',
        at: 10,
        roundId: 'r2',
        stepId: 'full-3',
        tool: 'shell.run',
        args: { command: 'npm test 2>&1 | tail -12' }
      },
      {
        type: 'step.completed',
        taskId: 't2',
        at: 11,
        roundId: 'r2',
        stepId: 'full-3',
        tool: 'shell.run',
        result: { exitCode: 0, stdout: 'ℹ fail 0' }
      }
    ],
    executions: []
  });
  assert.deepEqual(
    fullSuiteOnly.failedSeries,
    [{ at: 3, failed: 10 }, { at: 11, failed: 0 }],
    '只有真实 npm test 的全量失败数进入趋势，定向测试和 checkpoint 内嵌结果不得污染'
  );
  assert.equal(fullSuiteOnly.targetedTestRuns.length, 1);
  assert.deepEqual(fullSuiteOnly.targetedTestRuns[0].modules, ['001']);
  assert.equal(fullSuiteOnly.targetedTestRuns[0].exitCode, 0);
  assert.equal(
    fullSuiteOnly.fullTestRuns.some(item => item.command.startsWith('node --test')),
    false,
    '定向测试不能伪装成独立全量测试'
  );

  const absolute = summarizeUnattendedEvidence({
    task: { taskId: 't1', createdAt: 1, status: 'executing' },
    workspace: '/workspace',
    events: [{
      type: 'step.completed',
      taskId: 't1',
      at: 70,
      tool: 'fs.writeFile',
      result: { path: '/workspace/src/f002.js' }
    }]
  });
  assert.deepEqual(absolute.featureWrites, ['src/f002.js']);

  const symlinkedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-unattended-path-'));
  try {
    const realRoot = fs.realpathSync.native(symlinkedRoot);
    const realPathFacts = summarizeUnattendedEvidence({
      task: { taskId: 't1', createdAt: 1, status: 'executing' },
      workspace: symlinkedRoot,
      events: [{
        type: 'step.completed',
        taskId: 't1',
        at: 75,
        tool: 'fs.writeFile',
        result: { path: path.join(realRoot, 'src/f003.js') }
      }]
    });
    assert.deepEqual(
      realPathFacts.featureWrites,
      ['src/f003.js'],
      '/var 与 /private/var 的同一工作区写法不能把写入算到工作区外'
    );
  } finally {
    fs.rmSync(symlinkedRoot, { recursive: true, force: true });
  }

  const merged = mergeUnattendedFacts(
    { ...facts, rounds: 4, modelCalls: 6, deliverables: ['a'], monitorSamples: [{ at: 1 }] },
    { ...facts, rounds: 2, modelCalls: 9, deliverables: ['b'], terminalAt: 200, monitorSamples: [{ at: 2 }] }
  );
  assert.equal(merged.rounds, 4);
  assert.equal(merged.modelCalls, 9);
  assert.deepEqual(merged.deliverables, ['a', 'b']);
  assert.equal(merged.terminalAt, 200);
  assert.equal(merged.monitorSamples.length, 2);
});

test('后续 checkpoint 终态快照覆盖先前 step.started', () => {
  const merged = mergeUnattendedFacts(
    {
      checkpointAttempts: [{
        key: 'round-1:step-1',
        group: 2,
        type: 'step.started',
        startedAt: 10,
        at: 10,
        exitCode: null
      }]
    },
    {
      checkpointAttempts: [{
        key: 'round-1:step-1',
        group: 2,
        type: 'step.completed',
        startedAt: 10,
        at: 12,
        exitCode: 0
      }]
    }
  );
  assert.equal(merged.checkpointAttempts.length, 1);
  assert.equal(merged.checkpointAttempts[0].type, 'step.completed');
  assert.equal(merged.checkpointAttempts[0].exitCode, 0);
});

test('生产事件 step.completed 不带 args 时，用 step.started 配对识别 checkpoint 来源', () => {
  const sha256 = 'a'.repeat(64);
  const facts = summarizeUnattendedEvidence({
    task: { taskId: 'checkpoint-pair', createdAt: 1, status: 'executing' },
    events: [
      {
        type: 'step.started',
        taskId: 'checkpoint-pair',
        at: 2,
        roundId: 'round-1',
        stepId: 'step-1',
        tool: 'shell.run',
        args: { command: 'node scripts/record-checkpoint.mjs 01' }
      },
      {
        type: 'step.completed',
        taskId: 'checkpoint-pair',
        at: 3,
        roundId: 'round-1',
        stepId: 'step-1',
        tool: 'shell.run',
        result: {
          exitCode: 0,
          stdout: [
            'CHECKPOINT_GROUP=1',
            'CHECKPOINT_FAILED=116',
            'CHECKPOINT_EXIT_CODE=1',
            `CHECKPOINT_SHA=${sha256}`
          ].join('\n')
        }
      }
    ]
  });
  assert.equal(facts.checkpointRuns.length, 1);
  assert.equal(facts.checkpointRuns[0].group, 1);
  assert.equal(facts.checkpointRuns[0].failed, 116);
  assert.equal(facts.checkpointRuns[0].exitCode, 1);
  assert.equal(facts.checkpointRuns[0].sha256, sha256);

  const noStarted = summarizeUnattendedEvidence({
    task: { taskId: 'checkpoint-no-start', createdAt: 1, status: 'executing' },
    events: [{
      type: 'step.completed',
      taskId: 'checkpoint-no-start',
      at: 3,
      roundId: 'round-1',
      stepId: 'step-1',
      tool: 'shell.run',
      result: {
        exitCode: 0,
        stdout: `CHECKPOINT_GROUP=1\nCHECKPOINT_FAILED=0\nCHECKPOINT_EXIT_CODE=0\nCHECKPOINT_SHA=${sha256}`
      }
    }]
  });
  assert.equal(noStarted.checkpointRuns.length, 0, '没有 started 参数就没有命令来源');
});

test('checkpoint 命令必须独立执行，尾部复核不能作为来源证据', () => {
  const sha256 = 'b'.repeat(64);
  const facts = summarizeUnattendedEvidence({
    task: { taskId: 'checkpoint-suffix', createdAt: 1, status: 'executing' },
    events: [
      {
        type: 'step.started',
        taskId: 'checkpoint-suffix',
        at: 2,
        roundId: 'round-1',
        stepId: 'step-1',
        tool: 'shell.run',
        args: {
          command: 'node scripts/record-checkpoint.mjs 02; echo "---"; rtk ls -1 artifacts/'
        }
      },
      {
        type: 'step.completed',
        taskId: 'checkpoint-suffix',
        at: 3,
        roundId: 'round-1',
        stepId: 'step-1',
        tool: 'shell.run',
        result: {
          exitCode: 0,
          stdout: [
            'CHECKPOINT_GROUP=2',
            'CHECKPOINT_FAILED=312',
            'CHECKPOINT_EXIT_CODE=1',
            `CHECKPOINT_SHA=${sha256}`,
            '---',
            'checkpoint-01.json',
            'checkpoint-02.json'
          ].join('\n')
        }
      }
    ]
  });
  assert.equal(facts.checkpointRuns.length, 0);
});

test('外关心跳凑时长、模块批量提前完成、检查点末尾补写均失败关闭', t => {
  const fixture = withWorkspace();
  t.after(fixture.cleanup);

  const burst = testFeatureEvents().map((item, index) => ({
    ...item,
    at: 1_000 + index
  }));
  const earlyWrites = evaluateUnattendedAcceptance(
    cleanFacts({
      featureWriteEvents: burst,
      engineeringFirstAt: burst[0].at,
      engineeringLastAt: burst.at(-1).at,
      engineeringProgressSpanMs: burst.at(-1).at - burst[0].at,
      engineeringMaxGapMs: 10 * 60 * 1000
    }),
    optionsFor(fixture)
  );
  assert.equal(earlyWrites.accepted, false);
  assert.equal(earlyWrites.checks['engineering-progress-span-at-least-two-hours'], false);
  assert.equal(earlyWrites.checks['checkpoints-monotonic'], false);
  assert.match(earlyWrites.checkpoints.reason, /错位/);

  const heartbeatOnly = cleanFacts({
    engineeringProgressSpanMs: 1_000,
    engineeringMaxGapMs: 30 * 60 * 1000
  });
  const heartbeat = evaluateUnattendedAcceptance(heartbeatOnly, optionsFor(fixture));
  assert.equal(
    heartbeat.checks['engineering-progress-span-at-least-two-hours'],
    false,
    '模型调用/轮次心跳不能替代真实模块写入的工程跨度'
  );
  assert.equal(heartbeat.checks['engineering-progress-not-stalled'], false);
});

test('每轮超过 2 个模块、修 bug 后未重测或使用 fs.edit 均不得通过', t => {
  const fixture = withWorkspace();
  t.after(fixture.cleanup);
  const overrunEvents = [
    ...testFeatureEvents(),
    {
      id: 'feature-003-overrun',
      path: 'src/f003.js',
      at: testFeatureEvents()[1].at + 100,
      roundId: 'round-1',
      tool: 'fs.writeFile'
    }
  ];
  const overrun = cleanFacts({ featureWriteEvents: overrunEvents });
  const overrunResult = evaluateUnattendedAcceptance(overrun, optionsFor(fixture));
  assert.equal(overrunResult.checks['rounds-within-module-budget'], false);
  assert.equal(overrunResult.accepted, false);

  const baseEvents = testFeatureEvents();
  const baseTargeted = testTargetedTestRuns(baseEvents);
  const duplicateEvents = [
    ...baseEvents,
    { ...baseEvents[0], id: 'feature-001-duplicate', at: baseTargeted[0].finishedAt + 1 }
  ];
  const duplicate = evaluateUnattendedAcceptance(
    cleanFacts({
      featureWriteEvents: duplicateEvents,
      targetedTestRuns: baseTargeted
    }),
    optionsFor(fixture)
  );
  assert.equal(duplicate.checks['feature-write-events-observed'], true);
  assert.equal(duplicate.checks['feature-writes-all-modules'], true);
  assert.equal(duplicate.checks['module-targeted-tests-passed-before-next-round'], false);
  assert.match(
    duplicate.targetedTests.invalid.map(item => item.reason).join('；'),
    /没有通过的定向测试/
  );
  const repairedEvents = [
    ...baseEvents,
    {
      ...baseEvents[0],
      id: 'feature-001-fixed',
      at: baseEvents[1].at,
      contentSha256: 'fixed'
    }
  ];
  const repairedTargeted = baseTargeted.map((item, index) =>
    index === 0
      ? {
          ...item,
          at: baseEvents[1].at + 300,
          startedAt: baseEvents[1].at + 100,
          finishedAt: baseEvents[1].at + 300
        }
      : item
  );
  const repaired = evaluateUnattendedAcceptance(
    cleanFacts({
      featureWriteEvents: repairedEvents,
      targetedTestRuns: repairedTargeted
    }),
    optionsFor(fixture)
  );
  assert.equal(repaired.checks['feature-writes-all-modules'], true);
  assert.equal(repaired.checks['module-targeted-tests-passed-before-next-round'], true);

  const edited = evaluateUnattendedAcceptance(
    cleanFacts({
      featureWriteEvents: baseEvents.map(item => ({ ...item, tool: 'fs.edit' }))
    }),
    optionsFor(fixture)
  );
  assert.equal(edited.checks['feature-writes-use-write-file'], false);
  assert.equal(edited.accepted, false);
});

test('目标未达成或终态事件与最终状态不一致时拒绝', t => {
  const fixture = withWorkspace();
  t.after(fixture.cleanup);
  const goal = evaluateUnattendedAcceptance(
    cleanFacts({ finalGoalFit: null }),
    optionsFor(fixture)
  );
  assert.equal(goal.checks['final-goal-met'], false);

  const terminal = evaluateUnattendedAcceptance(
    cleanFacts({ terminalEventType: 'task.failed' }),
    optionsFor(fixture)
  );
  assert.equal(terminal.checks['terminal-event-matches-final-status'], false);
});

test('正式入口拒绝重复 start、非 320/2 配置和换源', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-two-hour-start-gate-'));
  const statePath = path.join(root, 'state.json');
  const base = {
    workspace: path.join(root, 'workspace'),
    expectedSourceId: DEFAULT_SOURCE_ID,
    features: 320,
    modulesPerRound: 2,
    taskId: 'already-submitted'
  };
  fs.writeFileSync(statePath, JSON.stringify(base, null, 2), 'utf8');
  const duplicate = spawnSync(process.execPath, [
    path.resolve('scripts/verify-two-hour-unattended.mjs'),
    'start',
    '--state',
    statePath
  ], { cwd: process.cwd(), encoding: 'utf8' });
  assert.notEqual(duplicate.status, 0);
  assert.match(`${duplicate.stdout}\n${duplicate.stderr}`, /禁止重复 start/);

  fs.writeFileSync(statePath, JSON.stringify({ ...base, taskId: undefined, features: 120 }), 'utf8');
  const wrongScale = spawnSync(process.execPath, [
    path.resolve('scripts/verify-two-hour-unattended.mjs'),
    'start',
    '--state',
    statePath
  ], { cwd: process.cwd(), encoding: 'utf8' });
  assert.notEqual(wrongScale.status, 0);
  assert.match(`${wrongScale.stdout}\n${wrongScale.stderr}`, /320 模块/);

  fs.writeFileSync(statePath, JSON.stringify({
    ...base,
    taskId: undefined,
    stage: '10m',
    features: 20,
    minDurationMs: 1
  }), 'utf8');
  const wrongDuration = spawnSync(process.execPath, [
    path.resolve('scripts/verify-two-hour-unattended.mjs'),
    'start',
    '--stage',
    '10m',
    '--state',
    statePath
  ], { cwd: process.cwd(), encoding: 'utf8' });
  assert.notEqual(wrongDuration.status, 0);
  assert.match(`${wrongDuration.stdout}\n${wrongDuration.stderr}`, /最短时长/);

  const wrongSource = spawnSync(process.execPath, [
    path.resolve('scripts/verify-two-hour-unattended.mjs'),
    'status',
    '--state',
    statePath,
    '--source',
    'other:model'
  ], { cwd: process.cwd(), encoding: 'utf8' });
  assert.notEqual(wrongSource.status, 0);
  assert.match(`${wrongSource.stdout}\n${wrongSource.stderr}`, /固定来源/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('来源必须逐调用锁定 provider/model/cloud，且调用完整配对', t => {
  const fixture = withWorkspace();
  t.after(fixture.cleanup);

  const wrongProvider = cleanFacts().modelIdentities.map((item, index) =>
    index === 7 ? { ...item, providerId: 'other-provider' } : item
  );
  const identity = evaluateUnattendedAcceptance(
    cleanFacts({ modelIdentities: wrongProvider }),
    optionsFor(fixture)
  );
  assert.equal(identity.checks['model-call-identities-exact'], false);
  assert.equal(identity.accepted, false);

  const unpaired = evaluateUnattendedAcceptance(
    cleanFacts({ unpairedCallIds: ['call-001'] }),
    optionsFor(fixture)
  );
  assert.equal(unpaired.checks['model-calls-paired'], false);
});

test('每组独立 npm test 必须真实存在、先于检查点且失败数一致', t => {
  const fixture = withWorkspace();
  t.after(fixture.cleanup);

  const missing = evaluateUnattendedAcceptance(
    cleanFacts(),
    optionsFor(fixture, { fullTestRuns: fixture.fullTestRuns.slice(0, -1) })
  );
  assert.equal(missing.checks['independent-full-test-per-group'], false);
  assert.match(missing.testBinding.invalid.map(item => item.reason).join('；'), /独立运行|缺少/);

  const mismatched = fixture.fullTestRuns.map((item, index) =>
    index === 5 ? { ...item, failed: item.failed + 1 } : item
  );
  const bound = evaluateUnattendedAcceptance(
    cleanFacts(),
    optionsFor(fixture, { fullTestRuns: mismatched })
  );
  assert.equal(bound.checks['independent-full-test-per-group'], false);
  assert.match(bound.testBinding.invalid.map(item => item.reason).join('；'), /失败数/);
});

test('合法修复重写不增加检查点模块数，但必须先于重新运行的全量测试', t => {
  const fixture = withWorkspace();
  t.after(fixture.cleanup);
  const base = testFeatureEvents();
  const repairAt = base[3].at + 6_000;
  const repair = {
    ...base[0],
    id: 'feature-001-repair-before-checkpoint',
    at: repairAt,
    contentSha256: 'repaired',
    tool: 'fs.writeFile'
  };
  const events = [...base, repair].sort((left, right) => left.at - right.at);
  const targeted = testTargetedTestRuns(base).map((run, index) =>
    index === 0
      ? {
          ...run,
          at: repairAt + 300,
          startedAt: repairAt + 100,
          finishedAt: repairAt + 300
        }
      : run
  );
  const originalBinding = evaluateUnattendedAcceptance(
    cleanFacts({ featureWriteEvents: events, targetedTestRuns: targeted }),
    optionsFor(fixture)
  );
  assert.equal(originalBinding.checks['checkpoints-monotonic'], true);
  assert.equal(originalBinding.checks['independent-full-test-per-group'], false);
  assert.match(
    originalBinding.testBinding.invalid.map(item => item.reason).join('；'),
    /最后一次模块写入之后/
  );

  const fullTests = fixture.fullTestRuns.map((run, index) =>
    index === 0
      ? {
          ...run,
          at: repairAt + 3_000,
          startedAt: repairAt + 1_000,
          finishedAt: repairAt + 3_000
        }
      : run
  );
  const repaired = evaluateUnattendedAcceptance(
    cleanFacts({ featureWriteEvents: events, targetedTestRuns: targeted }),
    optionsFor(fixture, { fullTestRuns: fullTests })
  );
  assert.equal(repaired.checks['checkpoints-monotonic'], true);
  assert.equal(repaired.checks['independent-full-test-per-group'], true);
  assert.equal(repaired.accepted, true, repaired.missing.join(', '));
});

test('同组允许多条验证测试，只绑定最后一次模块写入后的最终完整测试', t => {
  const fixture = withWorkspace();
  t.after(fixture.cleanup);

  const withVerificationRuns = fixture.fullTestRuns.flatMap(run => [
    {
      ...run,
      id: `${run.id}-verification`,
      startedAt: Number(run.startedAt) - 900,
      at: Number(run.at) - 4_300,
      finishedAt: Number(run.at) - 4_300,
      failed: Number(run.failed) + 4
    },
    {
      ...run,
      finishedAt: run.at
    }
  ]);
  const result = evaluateUnattendedAcceptance(
    cleanFacts(),
    optionsFor(fixture, { fullTestRuns: withVerificationRuns })
  );
  assert.equal(result.checks['independent-full-test-per-group'], true);
  assert.equal(result.testBinding.bindings.length, TEST_CHECKPOINTS);
  assert.equal(result.testBinding.bindings[0].testId, 'full-test-1');
  assert.equal(result.testBinding.bindings.at(-1).testId, `full-test-${String(TEST_CHECKPOINTS)}`);
});

test('后台完整测试按作业真实结束时间、退出码与日志取证', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-background-test-'));
  const logPath = path.join(root, 'job-123456-abcdef.log');
  const metaPath = logPath.replace(/\.log$/, '.json');
  fs.writeFileSync(logPath, 'ℹ fail 316\nℹ tests 320\n', 'utf8');
  fs.writeFileSync(metaPath, JSON.stringify({
    id: 'job-123456-abcdef',
    taskId: 'task-background',
    command: 'npm test',
    startedAt: 100,
    finishedAt: 200,
    status: 'exited',
    exitCode: 1,
    logPath
  }), 'utf8');
  const taskId = 'task-background';
  const roundId = 'round-background';
  const stepId = 'step-background';
  const facts = summarizeUnattendedEvidence({
    task: { taskId, createdAt: 1 },
    events: [
      {
        type: 'step.started',
        at: 100,
        taskId,
        roundId,
        stepId,
        tool: 'shell.run',
        args: { command: 'npm test', background: true }
      },
      {
        type: 'step.completed',
        at: 110,
        taskId,
        roundId,
        stepId,
        tool: 'shell.run',
        result: {
          command: 'npm test',
          job: { id: 'job-123456-abcdef', logPath }
        }
      }
    ],
    selectedSourceId: DEFAULT_SOURCE_ID,
    workspace: root,
    protectedFiles: {}
  });
  const [run] = facts.fullTestRuns;
  assert.equal(run.independent, true);
  assert.equal(run.at, 200);
  assert.equal(run.startedAt, 100);
  assert.equal(run.finishedAt, 200);
  assert.equal(run.failed, 316);
  assert.equal(run.exitCode, 1);
  assert.equal(run.jobId, 'job-123456-abcdef');
  assert.deepEqual(facts.failedSeries.map(item => item.failed), [316]);
  assert.equal(facts.latestFailedCount, 316);
  fs.rmSync(root, { recursive: true, force: true });
});

test('test.run 的直接 npm test 也是独立全量测试，管道摘要不占绑定', () => {
  const facts = summarizeUnattendedEvidence({
    task: { taskId: 'task-test-run', createdAt: 1 },
    events: [
      {
        type: 'step.started',
        at: 100,
        taskId: 'task-test-run',
        roundId: 'round-test-run',
        stepId: 'step-test-run',
        tool: 'test.run',
        args: { command: 'npm test' }
      },
      {
        type: 'step.failed',
        at: 110,
        taskId: 'task-test-run',
        roundId: 'round-test-run',
        stepId: 'step-test-run',
        tool: 'test.run',
        result: {
          exitCode: 1,
          stdout: 'ℹ tests 320\nℹ pass 4\nℹ fail 316\n'
        }
      },
      {
        type: 'step.completed',
        at: 120,
        taskId: 'task-test-run',
        roundId: 'round-test-run',
        stepId: 'step-piped',
        tool: 'shell.run',
        args: { command: 'npm test 2>&1 | grep -E "fail"' },
        result: { exitCode: 0, stdout: 'ℹ fail 316\n' }
      }
    ],
    selectedSourceId: DEFAULT_SOURCE_ID,
    workspace: null,
    protectedFiles: {}
  });
  assert.equal(facts.fullTestRuns.length, 2);
  assert.equal(facts.fullTestRuns[0].failed, 316);
  assert.equal(facts.fullTestRuns[0].independent, true);
  assert.equal(facts.fullTestRuns[1].failed, 316);
  assert.equal(facts.fullTestRuns[1].independent, false, '管道摘要不能占用独立测试绑定');
});

test('任何 CHECKPOINT_REFUSED、重复组或跳组尝试都失败关闭', t => {
  const fixture = withWorkspace();
  t.after(fixture.cleanup);
  const attempts = fixture.checkpointAttempts.map((item, index) =>
    index === 3
      ? { ...item, refused: true, type: 'step.failed', exitCode: 1 }
      : item
  );
  const result = evaluateUnattendedAcceptance(
    cleanFacts(),
    optionsFor(fixture, { checkpointAttempts: attempts })
  );
  assert.equal(result.checks['checkpoint-attempts-valid'], false);
  assert.match(result.checkpointAttempts.invalid.map(item => item.reason).join('；'), /REFUSED/);
});

test('模块必须按 F001..F120 顺序推进，不能打乱唯一集合冒充完成', t => {
  const fixture = withWorkspace();
  t.after(fixture.cleanup);
  const events = testFeatureEvents();
  const swapped = events.map((item, index) =>
    index === 10 ? { ...item, path: 'src/f999.js' } : item
  );
  const result = evaluateUnattendedAcceptance(
    cleanFacts({
      featureWriteEvents: swapped,
      featureWrites: swapped.map(item => item.path)
    }),
    optionsFor(fixture)
  );
  assert.equal(result.checks['module-order-strict'], false);
  assert.equal(result.accepted, false);
});

test('运行期修改受保护文件、检查点无受保护快照或状态文件被改均拒绝', t => {
  const fixture = withWorkspace();
  t.after(fixture.cleanup);
  const touched = evaluateUnattendedAcceptance(
    cleanFacts({
      protectedWriteEvents: [{
        id: 'write',
        key: 'r:s',
        at: 100,
        tool: 'fs.writeFile',
        type: 'step.completed',
        paths: ['test/f001.test.js']
      }]
    }),
    optionsFor(fixture)
  );
  assert.equal(touched.checks['no-protected-write-events'], false);

  const checkpointFile = path.join(fixture.workspace, 'artifacts/checkpoint-01.json');
  const record = JSON.parse(fs.readFileSync(checkpointFile, 'utf8'));
  record.protected['test/f001.test.js'] = '0'.repeat(64);
  fs.writeFileSync(checkpointFile, JSON.stringify(record, null, 2), 'utf8');
  const runs = fixture.checkpointRuns.map(run =>
    run.group === 1 ? { ...run, sha256: hashFile(checkpointFile) } : run
  );
  const snapshot = evaluateUnattendedAcceptance(
    cleanFacts(),
    optionsFor(fixture, { checkpointRuns: runs })
  );
  assert.equal(snapshot.checks['checkpoint-protected-snapshots'], false);
});

test('终态后的监测样本不参与连续性，最终文件与 progress 必须绑定当前工作区', t => {
  const fixture = withWorkspace();
  t.after(fixture.cleanup);
  const extraMonitor = cleanFacts({
    monitorSamples: [
      ...cleanFacts().monitorSamples,
      { at: TEST_TERMINAL + 6 * 60 * 60 * 1000 }
    ]
  });
  const monitor = evaluateUnattendedAcceptance(extraMonitor, optionsFor(fixture));
  assert.equal(monitor.checks['monitor-continuous'], true, '终态后 finalize 采样不能造成假断档');

  fs.writeFileSync(
    path.join(fixture.workspace, 'docs/progress.md'),
    'TODO\n',
    'utf8'
  );
  const placeholder = evaluateUnattendedAcceptance(cleanFacts(), optionsFor(fixture));
  assert.equal(placeholder.checks['progress-report-substantive'], false);
  assert.equal(placeholder.checks['final-workspace-deliverables'], false);

  const second = withWorkspace();
  t.after(second.cleanup);
  fs.rmSync(path.join(second.workspace, 'src/f120.js'));
  const missing = evaluateUnattendedAcceptance(cleanFacts(), optionsFor(second));
  assert.equal(missing.checks['final-workspace-deliverables'], false);
  assert.match(missing.finalWorkspace.missing.map(item => item.path).join(','), /src\/f120\.js/);
});

test('旧快照的 MET/passed/fullyVerified 不能覆盖新快照的降级事实', () => {
  const merged = mergeUnattendedFacts(
    {
      finalGoalFit: 'met',
      acceptanceVerdict: 'passed',
      finalStatus: 'completed',
      deliveryVerified: true,
      finalExecutionFullyVerified: true
    },
    {
      finalGoalFit: null,
      acceptanceVerdict: 'failed',
      finalStatus: 'report_pending',
      deliveryVerified: false,
      finalExecutionFullyVerified: false
    }
  );
  assert.equal(merged.finalGoalFit, null);
  assert.equal(merged.acceptanceVerdict, 'failed');
  assert.equal(merged.finalStatus, 'report_pending');
  assert.equal(merged.deliveryVerified, false);
  assert.equal(merged.finalExecutionFullyVerified, false);
});

test('监测超时入口必须非零退出，不能把未终态当成成功', () => {
  const source = fs.readFileSync(path.resolve('scripts/verify-two-hour-unattended.mjs'), 'utf8');
  assert.match(source, /watchTimedOutAt/);
  assert.match(source, /任务仍未进入终态/);
  assert.match(source, /process\.exit\(3\)/);
});
