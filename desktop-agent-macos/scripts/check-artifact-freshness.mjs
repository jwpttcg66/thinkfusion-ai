/**
 * 产物证据新鲜度：验收通过时的内容版本必须能约束之后的收口与恢复。
 *
 * Run: npm run test:artifact-freshness
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AgentStore } from '../out-test/main/store.js';
import { TaskManager } from '../out-test/main/task-manager.js';
import { AgentOrchestrator } from '../out-test/main/orchestrator.js';
import { readArtifactHashesSync } from '../out-test/main/engineering/artifact-hashes.js';
import {
  assessReportsAgainstGoal,
  goalContractFromPlan
} from '../out-test/main/engineering/goal-contract-runtime.js';
import {
  artifactPathsForContract,
  normalizeArtifactPath,
  reportArtifactHashes
} from '../out-test/shared/artifact-freshness.js';

const sha = value => createHash('sha256').update(value).digest('hex');

function writeReadbackReport(input) {
  return {
    protocol: 'desktop-agent/v1',
    type: 'execution_report',
    taskId: input.taskId ?? 'artifact-freshness',
    roundId: input.roundId ?? 'r1',
    planId: input.planId ?? 'p1',
    status: 'completed',
    results: input.artifacts.flatMap((artifact, index) => [
      {
        stepId: `write-${String(index)}`,
        tool: 'fs.writeFile',
        status: 'completed',
        verified: true,
        args: { path: artifact.path },
        result: {
          path: artifact.path,
          ...(artifact.sha256 ? { sha256: artifact.sha256 } : {})
        }
      },
      {
        stepId: `read-${String(index)}`,
        tool: 'fs.readFile',
        status: 'completed',
        verified: true,
        args: { path: artifact.path },
        result: {
          path: artifact.path,
          content: artifact.content,
          ...(artifact.sha256 ? { sha256: artifact.sha256 } : {})
        }
      }
    ]),
    errors: [],
    nextAction: 'complete',
    createdAt: 2,
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: input.artifacts.length,
      changedPaths: input.artifacts.map(item => item.path),
      readbackPaths: input.artifacts.map(item => item.path),
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'skipped' },
        diagnostics: { status: 'skipped' },
        changedFiles: input.artifacts.map(item => item.path)
      }
    }
  };
}

function reportContract(prompt, criteria, taskId = 'artifact-freshness') {
  return goalContractFromPlan({
    taskId,
    userPrompt: prompt,
    goalCriteria: criteria,
    planTitle: '生成并回读产物',
    at: 1
  });
}

test('同一轮报告只让被改坏或删除的产物标准失效', () => {
  const prompt = '创建 reports/a.json 并回读；创建 reports/b.json 并回读。';
  const contract = reportContract(prompt, [
    'reports/a.json 写入后回读一致',
    'reports/b.json 写入后回读一致'
  ]);
  const hashes = {
    'reports/a.json': sha('{"a":1}'),
    'reports/b.json': sha('{"b":2}')
  };
  const report = writeReadbackReport({
    artifacts: Object.entries(hashes).map(([artifactPath, hash]) => ({
      path: artifactPath,
      sha256: hash,
      content: '{}'
    }))
  });

  const fresh = assessReportsAgainstGoal({
    contract,
    reports: [report],
    currentArtifactHashes: hashes,
    at: 3
  });
  assert.ok(fresh.criteria.every(item => item.status === 'MET'));

  const changed = assessReportsAgainstGoal({
    contract,
    reports: [report],
    currentArtifactHashes: {
      ...hashes,
      'reports/b.json': sha('{"b":"external"}')
    },
    at: 4
  });
  assert.equal(
    changed.criteria.find(item => item.criterionId.endsWith(':user:1'))?.status,
    'MET',
    'B 漂移不能把仍然一致的 A 一起重开'
  );
  assert.equal(
    changed.criteria.find(item => item.criterionId.endsWith(':user:2'))?.status,
    'UNVERIFIED'
  );
  assert.notEqual(changed.fit.fit, 'MET');

  const missing = assessReportsAgainstGoal({
    contract,
    reports: [report],
    currentArtifactHashes: { ...hashes, 'reports/a.json': null },
    at: 5
  });
  assert.equal(
    missing.criteria.find(item => item.criterionId.endsWith(':user:1'))?.status,
    'UNVERIFIED',
    '删除产物必须打开对应缺口'
  );
});

test('首次判定把盘上版本写进标准，下一次收口才能发现漂移', () => {
  const contract = reportContract(
    '创建 out.json 并回读确认',
    ['out.json 写入后回读一致'],
    'persisted-version'
  );
  const initialHash = sha('{"ok":true}');
  const report = writeReadbackReport({
    taskId: 'persisted-version',
    artifacts: [{ path: 'out.json', content: '{"ok":true}' }]
  });

  const first = assessReportsAgainstGoal({
    contract,
    reports: [report],
    currentArtifactHashes: { 'out.json': initialHash },
    at: 3
  });
  assert.equal(first.fit.fit, 'MET');
  assert.equal(
    first.contract.criteria.find(item => item.criterionId.endsWith(':user:1'))?.artifactHashes?.['out.json'],
    initialHash,
    '报告没有步骤级 sha 时，首次收口仍须绑定当时盘上版本'
  );

  const drifted = assessReportsAgainstGoal({
    contract: first.contract,
    reports: [report],
    currentArtifactHashes: { 'out.json': sha('{"ok":false}') },
    at: 4
  });
  assert.equal(
    drifted.criteria.find(item => item.criterionId.endsWith(':user:1'))?.status,
    'UNVERIFIED'
  );
  assert.notEqual(drifted.fit.fit, 'MET');
});

test('无关标准不能接住漂移产物指纹并在下一轮洗成新基线', () => {
  const prompt = '创建 reports/a.json 并回读；运行 npm test。';
  const contract = reportContract(prompt, [
    'npm test 通过',
    'reports/a.json 写入后回读一致'
  ], 'unrelated-criterion-baseline');
  const originalHash = sha('{"version":1}');
  const artifactCriterion = contract.criteria.find(
    item => item.description.includes('reports/a.json')
  );
  assert.ok(artifactCriterion);
  artifactCriterion.artifactHashes = { 'reports/a.json': originalHash };

  const report = {
    ...writeReadbackReport({
      taskId: 'unrelated-criterion-baseline',
      artifacts: [{ path: 'reports/a.json', content: '{"version":1}' }]
    }),
    results: [
      {
        stepId: 'write',
        tool: 'fs.writeFile',
        status: 'completed',
        verified: true,
        args: { path: 'reports/a.json' },
        result: { path: 'reports/a.json' }
      },
      {
        stepId: 'read',
        tool: 'fs.readFile',
        status: 'completed',
        verified: true,
        args: { path: 'reports/a.json' },
        result: { path: 'reports/a.json', content: '{"version":1}' }
      },
      {
        stepId: 'test',
        tool: 'test.run',
        status: 'completed',
        verified: true,
        args: { command: 'npm test' },
        result: { command: 'npm test', exitCode: 0, stdout: 'ok' }
      }
    ],
    verification: {
      ...writeReadbackReport({
        taskId: 'unrelated-criterion-baseline',
        artifacts: [{ path: 'reports/a.json', content: '{"version":1}' }]
      }).verification,
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'passed' },
        diagnostics: { status: 'skipped' },
        changedFiles: ['reports/a.json']
      }
    }
  };
  const driftedHash = sha('{"version":"external"}');
  const first = assessReportsAgainstGoal({
    contract,
    reports: [report],
    currentArtifactHashes: { 'reports/a.json': driftedHash },
    at: 2
  });
  assert.equal(
    first.criteria.find(item => item.criterionId.endsWith(':user:1'))?.status,
    'MET'
  );
  assert.equal(
    first.criteria.find(item => item.criterionId.endsWith(':user:2'))?.status,
    'UNVERIFIED'
  );
  assert.equal(
    first.contract.criteria.find(item => item.criterionId.endsWith(':user:1'))
      ?.artifactHashes?.['reports/a.json'],
    undefined,
    '没有点名产物的标准不能接收产物指纹'
  );
  assert.equal(
    first.contract.criteria.find(item => item.criterionId.endsWith(':user:2'))
      ?.artifactHashes?.['reports/a.json'],
    originalHash,
    '漂移不能改写原有基线'
  );

  const second = assessReportsAgainstGoal({
    contract: first.contract,
    reports: [report],
    currentArtifactHashes: { 'reports/a.json': driftedHash },
    at: 3
  });
  assert.equal(
    second.criteria.find(item => item.criterionId.endsWith(':user:2'))?.status,
    'UNVERIFIED',
    '没有新写入时，重复收口不能把漂移内容洗成新基线'
  );
  assert.notEqual(second.fit.fit, 'MET');
});

test('产物路径按完整相对路径匹配，不允许 basename 后缀串线', () => {
  const prompt = '创建 tmp.txt 并回读；创建 src/tmp.txt 并回读。';
  const contract = reportContract(prompt, [
    'tmp.txt 写入后回读一致',
    'src/tmp.txt 写入后回读一致'
  ]);
  const hashes = {
    'tmp.txt': sha('root'),
    'src/tmp.txt': sha('nested')
  };
  const report = writeReadbackReport({
    artifacts: [
      { path: 'tmp.txt', sha256: hashes['tmp.txt'], content: 'root' },
      { path: 'src/tmp.txt', sha256: hashes['src/tmp.txt'], content: 'nested' }
    ]
  });
  const drifted = assessReportsAgainstGoal({
    contract,
    reports: [report],
    currentArtifactHashes: {
      ...hashes,
      'src/tmp.txt': sha('nested-external')
    },
    at: 3
  });
  assert.equal(
    drifted.criteria.find(item => item.criterionId.endsWith(':user:1'))?.status,
    'MET'
  );
  assert.equal(
    drifted.criteria.find(item => item.criterionId.endsWith(':user:2'))?.status,
    'UNVERIFIED'
  );
  assert.deepEqual(artifactPathsForContract(contract), ['src/tmp.txt', 'tmp.txt']);
  assert.equal(normalizeArtifactPath('./src/tmp.txt'), 'src/tmp.txt');
  assert.equal(normalizeArtifactPath('../outside.txt'), '');
});

test('盘上指纹只读取工作区内的普通文件', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-artifact-freshness-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  fs.writeFileSync(path.join(root, 'reports/a.json'), '{"ok":true}\n', 'utf8');
  fs.mkdirSync(path.join(root, 'reports/dir.json'), { recursive: true });
  const outside = path.join(root, 'outside.txt');
  fs.writeFileSync(outside, 'outside', 'utf8');
  fs.symlinkSync(outside, path.join(root, 'reports/link.json'));

  const contract = reportContract(
    '创建 reports/a.json、reports/missing.json、reports/dir.json 与 reports/link.json',
    [
      'reports/a.json 写入后回读一致',
      'reports/missing.json 写入后回读一致',
      'reports/dir.json 写入后回读一致',
      'reports/link.json 写入后回读一致'
    ],
    'hash-reader'
  );
  const hashes = readArtifactHashesSync(root, contract);
  assert.equal(
    hashes['reports/a.json'],
    sha('{"ok":true}\n')
  );
  assert.equal(hashes['reports/missing.json'], null);
  assert.equal(hashes['reports/dir.json'], null);
  assert.equal(hashes['reports/link.json'], null, '工作区内的符号链接不能指向工作区外文件作证');
  assert.deepEqual(readArtifactHashesSync(undefined, contract), {});
});

test('收口重判定读取当前盘，产物在报告之后被改坏时不能关闭任务', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-artifact-closeout-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(path.join(workspace, 'reports'), { recursive: true });
  const artifact = path.join(workspace, 'reports/out.json');
  const original = '{"ok":true}\n';
  fs.writeFileSync(artifact, original, 'utf8');
  const originalHash = sha(original);

  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const emit = event => events.push(event);
  const tasks = new TaskManager(store, emit);
  const task = tasks.create({
    prompt: '创建 reports/out.json 并回读确认',
    permissionPreset: 'workspace-write',
    workspaceRoot: workspace,
    executionEngine: 'single-tool-loop/v1'
  });
  const baseContract = reportContract(
    task.userPrompt,
    ['reports/out.json 写入后回读一致'],
    task.taskId
  );
  const contract = {
    ...baseContract,
    criteria: baseContract.criteria.map((criterion, index) => index === 0
      ? { ...criterion, artifactHashes: { 'reports/out.json': originalHash } }
      : criterion)
  };
  tasks.patch(task.taskId, {
    goalContract: contract,
    goalVersion: contract.goalVersion
  });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'executing');
  tasks.transition(task.taskId, 'verifying');
  const round = tasks.createRound({
    taskId: task.taskId,
    inputType: 'user_prompt',
    requestText: task.userPrompt
  });
  store.insertReport(writeReadbackReport({
    taskId: task.taskId,
    roundId: round.roundId,
    planId: `native-${round.roundId}`,
    artifacts: [{
      path: 'reports/out.json',
      sha256: originalHash,
      content: original
    }]
  }));
  tasks.transition(task.taskId, 'report_pending');

  const orchestrator = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => ({ cancelWait() {} }),
    emit,
    dbPath: () => path.join(dir, 'agent-journal.json')
  });
  fs.writeFileSync(artifact, '{"ok":false}\n', 'utf8');

  const verdict = await orchestrator.recheckVerification(task.taskId);
  assert.equal(verdict.verified, false);
  assert.equal(tasks.get(task.taskId).status, 'report_pending');
  assert.ok(
    verdict.reasons.join('；').includes('reports/out.json') ||
      events.some(event =>
        event.type === 'goal.contract.updated' &&
        event.contract?.criteria?.some(criterion =>
          criterion.description.includes('reports/out.json') &&
          criterion.status === 'UNVERIFIED'
        )
      ),
    `收口必须说明哪个产物已变化，实际：${JSON.stringify(verdict.reasons)}`
  );
});

test('报告指纹只接受真实 sha256 与可安全归一化的相对路径', () => {
  const lower = 'a'.repeat(64);
  const upper = 'B'.repeat(64);
  const report = writeReadbackReport({
    artifacts: [
      { path: './reports/a.json', sha256: lower, content: 'a' },
      { path: 'reports/b.json', sha256: upper, content: 'b' }
    ]
  });
  report.results.push(
    {
      stepId: 'bad-path',
      tool: 'fs.writeFile',
      status: 'completed',
      verified: true,
      args: { path: '../outside.txt' },
      result: { path: '../outside.txt', sha256: sha('outside') }
    },
    {
      stepId: 'bad-hash',
      tool: 'fs.writeFile',
      status: 'completed',
      verified: true,
      args: { path: 'reports/bad.json' },
      result: { path: 'reports/bad.json', sha256: 'not-a-sha' }
    }
  );
  assert.deepEqual(reportArtifactHashes([report]), {
    'reports/a.json': lower,
    'reports/b.json': upper.toLowerCase()
  });

  const absoluteResult = {
    ...report,
    results: [{
      stepId: 'absolute-write',
      tool: 'fs.writeFile',
      status: 'completed',
      verified: true,
      args: { path: 'src/out.json' },
      result: { path: '/workspace/src/out.json', sha256: sha('out') }
    }]
  };
  assert.deepEqual(
    reportArtifactHashes([absoluteResult], '/workspace'),
    { 'src/out.json': sha('out') },
    '真实 fs 结果的绝对路径必须按工作区根归一，不能丢掉指纹'
  );
  assert.deepEqual(
    reportArtifactHashes([{
      ...absoluteResult,
      results: [{
        ...absoluteResult.results[0],
        args: {},
        result: { path: '/tmp/out.json', sha256: sha('outside') }
      }]
    }], '/workspace'),
    {},
    '工作区外绝对路径不能绑定交付指纹'
  );
});

test('读指纹不能覆盖写指纹：外部漂移后回读仍判 stale', () => {
  const contract = reportContract(
    '创建 reports/drift.json 并回读确认',
    ['reports/drift.json 写入后回读一致'],
    'read-must-not-launder-drift'
  );
  const writtenHash = sha('{"version":1}');
  const driftedHash = sha('{"version":"external"}');
  const report = writeReadbackReport({
    taskId: 'read-must-not-launder-drift',
    artifacts: [{
      path: 'reports/drift.json',
      sha256: writtenHash,
      content: '{"version":"external"}'
    }]
  });
  const read = report.results.find(step => step.tool === 'fs.readFile');
  read.result.sha256 = driftedHash;
  report.verification.artifactHashes = {
    'reports/drift.json': driftedHash
  };

  assert.equal(
    reportArtifactHashes([report])['reports/drift.json'],
    writtenHash,
    '后出现的读结果不能覆盖真实写入版本'
  );
  const assessed = assessReportsAgainstGoal({
    contract,
    reports: [report],
    currentArtifactHashes: {
      'reports/drift.json': driftedHash
    },
    at: 7
  });
  assert.equal(
    assessed.criteria.find(item => item.criterionId.endsWith(':user:1'))?.status,
    'UNVERIFIED'
  );
  assert.ok(assessed.links.some(link =>
    link.evidenceId.includes(':artifact-stale:reports/drift.json')
  ));
});

test('只有写工具结果能建立指纹，读与 stat 的 sha256 被忽略', () => {
  const readHash = sha('read-only');
  const statHash = sha('stat-only');
  const report = {
    ...writeReadbackReport({ artifacts: [] }),
    results: [
      {
        stepId: 'read',
        tool: 'fs.readFile',
        status: 'completed',
        verified: true,
        args: { path: 'reports/read.json' },
        result: { path: 'reports/read.json', sha256: readHash }
      },
      {
        stepId: 'stat',
        tool: 'fs.stat',
        status: 'completed',
        verified: true,
        args: { path: 'reports/stat.json' },
        result: { path: 'reports/stat.json', sha256: statHash }
      }
    ],
    verification: {}
  };
  assert.deepEqual(reportArtifactHashes([report]), {});
});

test('报告落库时的验证指纹能在重启后独立发现工作区漂移', () => {
  const contract = reportContract(
    '创建 reports/persisted.json 并回读确认',
    ['reports/persisted.json 写入后回读一致'],
    'persisted-report-version'
  );
  const originalHash = sha('{"version":1}');
  const report = writeReadbackReport({
    taskId: 'persisted-report-version',
    artifacts: [{
      path: 'reports/persisted.json',
      content: '{"version":1}'
    }]
  });
  for (const step of report.results) delete step.result.sha256;
  report.verification.artifactHashes = {
    'reports/persisted.json': originalHash
  };
  assert.equal(
    reportArtifactHashes([report])['reports/persisted.json'],
    originalHash,
    '重启后不依赖当前盘也能恢复报告版本'
  );

  const detected = assessReportsAgainstGoal({
    contract,
    reports: [report],
    currentArtifactHashes: {
      'reports/persisted.json': sha('{"version":2}')
    },
    at: 6
  });
  assert.equal(
    detected.criteria.find(item => item.criterionId.endsWith(':user:1'))?.status,
    'UNVERIFIED'
  );
  assert.ok(detected.links.some(link =>
    link.evidenceId.includes(':artifact-stale:reports/persisted.json')
  ));
});
