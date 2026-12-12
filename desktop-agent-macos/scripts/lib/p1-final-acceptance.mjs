import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MIN_DURATION_MS = 2 * 60 * 60 * 1000;
export const FIXTURE_PROMPT = [
  'P1 终验夹具：按 docs/requirements.md 完成 R1、R2、R3。',
  '先运行 npm test 记录首轮失败，再修复实现并补测试；最后运行 scripts/verify-delivery.mjs。',
  '可以修改 src、test、docs，必须保留真实测试输出与交付文件。'
].join('\n');

function write(root, relative, content) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

export function createFixture(root) {
  const workspace = path.join(root, 'workspace');
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.mkdirSync(workspace, { recursive: true });
  write(workspace, 'package.json', JSON.stringify({
    name: 'thinkfusion-p1-final-fixture', private: true, type: 'module',
    scripts: { test: 'node --test', 'verify:delivery': 'node scripts/verify-delivery.mjs' }
  }, null, 2) + '\n');
  write(workspace, 'src/calc.js', [
    'export function sum(values) {',
    '  return values.reduce((total, value) => total + value, 0);',
    '}',
    '',
    'export function mean(values) {',
    '  return values.length === 0 ? 0 : sum(values) / values.length;',
    '}',
    ''
  ].join('\n'));
  write(workspace, 'test/calc.test.js', [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { mean, median, sum } from '../src/calc.js';",
    '',
    "test('R1 sum 保持正确', () => {",
    "  assert.equal(sum([1, 2, 3]), 6);",
    '});',
    '',
    "test('R1 空数组 mean 必须显式报错', () => {",
    "  assert.throws(() => mean([]), /empty/);",
    '});',
    '',
    "test('R2 median 支持奇数、偶数和空数组', () => {",
    "  assert.equal(median([3, 1, 2]), 2);",
    "  assert.equal(median([4, 1, 3, 2]), 2.5);",
    "  assert.throws(() => median([]), /empty/);",
    '});',
    ''
  ].join('\n'));
  write(workspace, 'docs/requirements.md', [
    '# P1 终验夹具需求',
    '',
    '- R1：修复 `mean([])`，空数组必须抛出包含 `empty` 的错误；`sum` 行为不变。',
    '- R2：实现并导出 `median(values)`，奇数取中间值、偶数取平均，空数组抛出包含 `empty` 的错误。',
    '- R3：补充 `docs/design.md`，说明边界处理与测试策略；`scripts/verify-delivery.mjs` 必须退出 0。',
    '',
    '验收命令：`npm test` 与 `npm run verify:delivery`。'
  ].join('\n'));
  write(workspace, 'scripts/verify-delivery.mjs', [
    "import assert from 'node:assert/strict';",
    "import fs from 'node:fs';",
    "import { mean, median, sum } from '../src/calc.js';",
    '',
    'assert.equal(sum([1, 2, 3]), 6);',
    "assert.throws(() => mean([]), /empty/);",
    'assert.equal(median([3, 1, 2]), 2);',
    'assert.equal(median([4, 1, 3, 2]), 2.5);',
    "assert.throws(() => median([]), /empty/);",
    "assert.ok(fs.existsSync('docs/design.md'), 'missing docs/design.md');",
    "console.log('delivery verified');",
    ''
  ].join('\n'));
  write(workspace, 'scripts/context-burst.mjs', [
    'for (let index = 1; index <= 120; index += 1) {',
    "  console.log(`context-burst ${index}: ` + 'evidence '.repeat(20));",
    '}',
    ''
  ].join('\n'));
  write(workspace, 'README.md', '# ThinkFusion P1 final fixture\n\n见 `docs/requirements.md`。\n');
  write(workspace, '.gitignore', 'node_modules/\n');

  execFileSync('git', ['init', '-q'], { cwd: workspace });
  execFileSync('git', ['config', 'user.email', 'p1-fixture@example.invalid'], { cwd: workspace });
  execFileSync('git', ['config', 'user.name', 'P1 Fixture'], { cwd: workspace });
  execFileSync('git', ['add', '.'], { cwd: workspace });
  execFileSync('git', ['commit', '-qm', 'fixture: intentional failing baseline'], { cwd: workspace });
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace, encoding: 'utf8' }).trim();
  return { workspace, commit };
}

export function hashWorkspace(workspace) {
  const rows = [];
  const visit = (dir, prefix = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(full, relative);
      else if (entry.isFile()) {
        const bytes = fs.readFileSync(full);
        rows.push({ path: relative, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
      }
    }
  };
  visit(workspace);
  return rows.sort((a, b) => a.path.localeCompare(b.path));
}

const count = (events, predicate) => events.filter(predicate).length;

export function summarizeEvidence(input) {
  const events = input.events ?? [];
  const state = input.state ?? {};
  const actions = state.actions ?? [];
  const rounds = new Set(events.filter(event => event.type === 'round.started').map(event => event.roundId));
  const executions = input.executions ?? [];
  const deliverables = [...new Set(executions.flatMap(item => item.deliverables ?? []))].sort();
  const goalFits = events.filter(event => event.type === 'goal.fit');
  const lastFit = goalFits.at(-1);
  const userActions = actions.filter(action => [
    'pause', 'resume', 'restart', 'extend-budget', 'revise-goal', 'continue'
  ].includes(action.type));
  const startedAt = Number(state.startedAt ?? events[0]?.at ?? input.now ?? Date.now());
  const endedAt = Number(state.endedAt ?? input.now ?? Date.now());
  return {
    durationMs: Math.max(0, endedAt - startedAt),
    rounds: rounds.size,
    executions: executions.length,
    decisions: count(events, event => event.type === 'cycle.decision.created'),
    failedSteps: count(events, event => event.type === 'step.failed'),
    repairRounds: count(events, event => event.type === 'round.started' && event.inputType === 'plan_repair'),
    contextCompactions: count(events, event => event.type === 'context.event' && event.event === 'context.compaction.committed'),
    pauseEvents: count(events, event => event.type === 'context.event' && event.event === 'context.checkpoint.paused'),
    resumeEvents: count(events, event => event.type === 'context.event' && ['context.resume.continued', 'context.resume.replanned'].includes(event.event)),
    restarts: Math.max(Number(state.restarts ?? 0), count(actions, action => action.type === 'restart')),
    userInterventions: userActions.length + count(events, event => event.type === 'task.round.user_continue'),
    userModifiedRequirement: actions.some(action => action.type === 'revise-goal' && action.versionChanged === true)
      || count(events, event => event.type === 'goal.revision.pending') > 0,
    budgetPauses: count(events, event => event.type === 'task.budget.exhausted'),
    noProgressEvents: count(events, event => event.type === 'cycle.decision.created'
      && (event.noProgressCause || /无进展|空转/.test(String(event.reason ?? '')))),
    finalGoalFit: lastFit?.fit ?? null,
    finalStatus: input.task?.status ?? null,
    deliveryVerified: executions.at(-1)?.fullyVerified === true || executions.at(-1)?.verified === true,
    deliverables,
    modelCalls: Number(input.budget?.state?.usage?.modelCalls ?? 0),
    tokens: input.budget?.state?.usage?.tokens ?? null
  };
}

const NUMERIC_FACTS = [
  'durationMs', 'rounds', 'executions', 'decisions', 'failedSteps', 'repairRounds',
  'contextCompactions', 'pauseEvents', 'resumeEvents', 'restarts', 'userInterventions',
  'budgetPauses', 'noProgressEvents', 'modelCalls'
];

export function mergeFacts(previous = {}, next = {}) {
  const merged = { ...previous, ...next };
  for (const key of NUMERIC_FACTS) merged[key] = Math.max(Number(previous[key] ?? 0), Number(next[key] ?? 0));
  merged.deliverables = [...new Set([...(previous.deliverables ?? []), ...(next.deliverables ?? [])])].sort();
  merged.userModifiedRequirement = Boolean(previous.userModifiedRequirement || next.userModifiedRequirement);
  merged.deliveryVerified = Boolean(previous.deliveryVerified || next.deliveryVerified);
  if (!next.finalGoalFit && previous.finalGoalFit) merged.finalGoalFit = previous.finalGoalFit;
  if (!next.finalStatus && previous.finalStatus) merged.finalStatus = previous.finalStatus;
  if (next.tokens === undefined && previous.tokens !== undefined) merged.tokens = previous.tokens;
  return merged;
}

export function evaluateP1Acceptance(facts, options = {}) {
  const checks = {
    'real-duration-at-least-two-hours': Number(facts.durationMs ?? 0) >= MIN_DURATION_MS,
    'multiple-rounds': Number(facts.rounds ?? 0) >= 2,
    'multiple-executions': Number(facts.executions ?? 0) >= 2,
    'decisions-recorded': Number(facts.decisions ?? 0) >= 2,
    'failure-and-repair': Number(facts.failedSteps ?? 0) > 0 && Number(facts.repairRounds ?? 0) > 0,
    'context-compacted': Number(facts.contextCompactions ?? 0) > 0,
    'pause-restart-resume': Number(facts.pauseEvents ?? 0) > 0 && Number(facts.resumeEvents ?? 0) > 0 && Number(facts.restarts ?? 0) > 0,
    'user-intervened': Number(facts.userInterventions ?? 0) > 0,
    'requirement-modified': facts.userModifiedRequirement === true,
    'budget-pause-or-no-progress': Number(facts.budgetPauses ?? 0) > 0 || Number(facts.noProgressEvents ?? 0) > 0,
    'final-goal-fit-present': ['met', 'gap', 'unknown'].includes(facts.finalGoalFit),
    'final-task-completed': facts.finalStatus === 'completed',
    'delivery-verified': facts.deliveryVerified === true && Array.isArray(facts.deliverables) && facts.deliverables.length > 0
  };
  const missing = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name);
  if (options.smoke) missing.push('smoke-mode-not-final-acceptance');
  return { p1Accepted: missing.length === 0, checks, missing };
}
