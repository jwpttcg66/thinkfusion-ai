/**
 * GCE-P3 + V4 P1 M3-1/M3-2：Cycle 决策纯函数是唯一判定出口，且空转真的会被拦下。
 *
 * 三组用例的分工：
 * - 「场景 → 决策」映射：把 orchestrator 现场会出现的组合（交付未确认、修复闸门已停、
 *   无契约、预算见底、连续无进展）逐个钉死在纯函数上，不再靠读代码确认它有没有被用；
 * - 反空转（M3-2）：三轮同证据必须在第三轮被拦下、带上原因分类、连续两次空转就停下等人，
 *   同时正常推进的任务不误伤，阈值调大等效关闭；
 * - 源码守卫：简化版四出口必须已删除，决策事件必须带全字段，空转判定必须真的接进执行层
 *   ——这三条只有源码能证明。
 * Run: npm run test:cycle-decision
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  cycleFingerprint,
  cycleNoProgressLimits,
  criterionProgressFromEvidence,
  decideCycleAction,
  deriveCycleDiagnosis,
  deriveNoProgressCause,
  detectNoProgress,
  isNoProgress,
  legacyDecisionOf,
  openCriteriaKey,
  resolveNoProgressLimits,
  structuredTestFailureCondition,
  structuredTestFailureCount
} from '../out-test/shared/cycle-decision.js';

const CLEAN_REVIEW = { needsFix: false, blockingIssues: 0, unresolved: 0 };
const DONE_DELIVERY = { execution: 'COMPLETED', verification: 'PASSED', goal: 'MET' };

function fit(fitValue, overrides = {}) {
  return {
    goalId: 'goal:w1',
    goalVersion: 1,
    fit: fitValue,
    met: 0, partial: 0, unmet: 0, unverified: 0, waived: 0,
    blockingRisks: [],
    evidenceCompleteness: 1,
    notes: [],
    ...overrides
  };
}

function input(overrides = {}) {
  return {
    goalStatus: 'ACTIVE',
    goalFit: fit('MET'),
    delivery: DONE_DELIVERY,
    review: CLEAN_REVIEW,
    budget: { atMaxRounds: false },
    task: {},
    progress: { fingerprint: 'f1', repeated: 0, criterionStalled: false },
    diagnosis: 'none',
    ...overrides
  };
}

test('取消/阻塞/目标未就绪优先于完成判断', () => {
  assert.equal(decideCycleAction(input({ task: { cancelled: true } })).decision, 'ABORT');
  assert.equal(decideCycleAction(input({ task: { cancelled: true } })).nextAction, 'abort');
  assert.equal(decideCycleAction(input({ task: { blockedReason: '网络不可用' } })).decision, 'BLOCKED');
  // 同样是 BLOCKED：外部阻塞要人处理，预算耗尽是把任务判死——requiresUser 跟落点走。
  assert.equal(decideCycleAction(input({ task: { blockedReason: '网络不可用' } })).requiresUser, true);
  assert.equal(decideCycleAction(input({ goalStatus: 'DRAFT' })).decision, 'CLARIFY_GOAL');
  assert.equal(
    decideCycleAction(input({ goalStatus: 'CHANGE_PROPOSED' })).decision,
    'CHANGE_PROPOSED'
  );
});

test('连续无进展只出重做计划或停下等人，不再按诊断继续执行', () => {
  // 原来这里按诊断出 REDESIGN / REANALYZE：两条都落 open_next_round，等于明知在空转
  // 还把同一批调用再交一遍。现在诊断只进理由文本，落点收窄到 REPLAN / WAIT_USER 两种。
  const progress = { fingerprint: 'f1', repeated: 2, criterionStalled: false, noProgressStreak: 1 };
  const partial = fit('PARTIAL', { unverified: 1 });
  for (const diagnosis of ['design', 'analysis', 'implementation', 'task_plan', 'goal', 'none']) {
    const out = decideCycleAction(input({ goalFit: partial, progress, diagnosis }));
    assert.ok(
      out.decision === 'REPLAN' || out.decision === 'WAIT_USER',
      `${diagnosis} 的空转轮落在了 ${out.decision}：既不是重做计划也不是停下等人`
    );
    assert.equal(out.noProgressCause, 'repeated_call', '不传分类时按最保守的「重复调用」');
    assert.match(out.reason, /连续无进展（原因分类：重复调用，这是连续第 1 轮）/);
  }
  // 不传分类时不能拿别的分类冒充；理由要点名轮数，否则界面只剩一句「等待用户」。
  assert.match(
    decideCycleAction(input({ goalFit: partial, progress })).reason,
    /同一批证据已连续 3 轮没有变化/
  );
});

test('目标已满足时完成优先于历史空转', () => {
  // 报告已落盘、目标已满足，但恢复时按历史进展重算会看到未满足集合连续不变。
  // 这时不能把已经做完的任务再开一轮或停在 stop_and_wait；完成条件优先。
  const stalled = {
    fingerprint: 'F', repeated: 2, criterionStalled: true,
    criteriaStreak: 2, noProgressStreak: 2
  };
  const done = decideCycleAction(input({ progress: stalled, noProgressCause: 'missing_context' }));
  assert.equal(done.decision, 'COMPLETE');
  assert.equal(done.nextAction, 'finish_completed');
  assert.equal(done.noProgressCause, null);

  // 完成优先不等于忽略失败：验证真失败时仍要进入修复。
  const failed = decideCycleAction(input({
    progress: stalled,
    delivery: { ...DONE_DELIVERY, verification: 'FAILED' }
  }));
  assert.notEqual(failed.decision, 'COMPLETE');
  assert.equal(failed.nextAction, 'stop_and_wait');
});

test('GAP 按诊断回到实现/设计/分析/规划/目标', () => {
  const gap = fit('GAP', { unmet: 1 });
  // 本轮执行完成、验证通过、评审无问题，只是目标还有后续工作：这是
  // CONTINUE，不是“实现存在明确缺陷”的修复轮。
  const cleanGap = decideCycleAction(input({ goalFit: gap, diagnosis: 'implementation' }));
  assert.equal(cleanGap.decision, 'CONTINUE');
  assert.equal(cleanGap.nextAction, 'open_next_round');
  assert.match(cleanGap.reason, /本轮已完成/);
  assert.equal(decideCycleAction(input({ goalFit: gap, diagnosis: 'design' })).decision, 'REDESIGN');
  assert.equal(decideCycleAction(input({ goalFit: gap, diagnosis: 'analysis' })).decision, 'REANALYZE');
  assert.equal(decideCycleAction(input({ goalFit: gap, diagnosis: 'task_plan' })).decision, 'REPLAN');
  assert.equal(decideCycleAction(input({ goalFit: gap, diagnosis: 'goal' })).decision, 'CLARIFY_GOAL');
});

test('阶段待续：partial 报告 + 全量测试按目标继续失败，不判修复轮', () => {
  const staged = decideCycleAction(input({
    goalFit: fit('GAP', { unmet: 2, unverified: 2 }),
    delivery: { execution: 'PENDING', verification: 'PARTIAL', goal: 'GAP' },
    diagnosis: 'implementation',
    gates: { stagedVerification: true }
  }));
  assert.equal(staged.decision, 'CONTINUE');
  assert.equal(staged.nextAction, 'open_next_round');
  assert.equal(staged.requiresUser, false);

  // 阶段待续只放过“目标允许的全量测试失败”；真正失败的定向测试仍然 REPAIR。
  const failed = decideCycleAction(input({
    goalFit: fit('GAP', { unmet: 2 }),
    delivery: { execution: 'PENDING', verification: 'FAILED', goal: 'GAP' },
    diagnosis: 'implementation'
  }));
  assert.equal(failed.decision, 'REPAIR');
});

test('评审问题与验证失败不能被 complete 覆盖', () => {
  assert.equal(
    decideCycleAction(input({ review: { needsFix: true, blockingIssues: 1, unresolved: 0 } })).decision,
    'REPAIR'
  );
  assert.equal(
    decideCycleAction(input({ delivery: { ...DONE_DELIVERY, verification: 'FAILED' } })).decision,
    'REPAIR'
  );
  assert.equal(
    decideCycleAction(input({
      delivery: { ...DONE_DELIVERY, verification: 'FAILED' },
      diagnosis: 'design'
    })).decision,
    'REDESIGN'
  );
});

test('MET 仍需验证通过；WITH_RISKS 需接受风险', () => {
  assert.equal(
    decideCycleAction(input({ delivery: { ...DONE_DELIVERY, verification: 'UNVERIFIED' } })).decision,
    'WAIT_USER'
  );
  const risks = fit('WITH_RISKS', { waived: 1 });
  assert.equal(decideCycleAction(input({ goalFit: risks })).decision, 'WAIT_USER');
  assert.equal(
    decideCycleAction(input({ goalFit: risks, gates: { risksAccepted: true } })).decision,
    'COMPLETE'
  );
});

test('交付证据不成立时不得按完成收尾（报告自述完成也不算）', () => {
  const unconfirmed = decideCycleAction(input({ gates: { deliveryUnconfirmed: true } }));
  assert.equal(unconfirmed.decision, 'FAIL_DELIVERY');
  assert.equal(unconfirmed.nextAction, 'fail_delivery');
  // 无契约任务同理：执行 completed 但没有可核对交付证据。
  const noContract = decideCycleAction(input({
    goalStatus: undefined,
    goalFit: null,
    delivery: { execution: 'COMPLETED', verification: 'PASSED', goal: 'UNKNOWN' },
    gates: { deliveryUnconfirmed: true }
  }));
  assert.equal(noContract.decision, 'FAIL_DELIVERY');
});

test('无目标契约：验证未通过时不能直接完成，等人确认', () => {
  for (const verification of ['PARTIAL', 'UNVERIFIED']) {
    const out = decideCycleAction(input({
      goalStatus: undefined,
      goalFit: null,
      delivery: { execution: 'COMPLETED', verification, goal: 'UNKNOWN' }
    }));
    assert.equal(out.decision, 'WAIT_USER', `${verification} 不能直接 complete`);
    assert.match(out.reason, /验证/);
  }
  const accepted = decideCycleAction(input({
    goalStatus: undefined,
    goalFit: null,
    delivery: { execution: 'COMPLETED', verification: 'PARTIAL', goal: 'UNKNOWN' },
    gates: { risksAccepted: true }
  }));
  assert.equal(accepted.decision, 'COMPLETE', '用户接受风险后可以如实收尾');
});

test('修复闸门已停：接受过风险就如实收尾，否则停下等人', () => {
  const stopped = decideCycleAction(input({
    goalFit: fit('PARTIAL', { partial: 1 }),
    gates: { repairBlocked: true, repairBlockedReason: '命令、输出、退出码与上一轮完全相同' }
  }));
  assert.equal(stopped.decision, 'WAIT_USER');
  assert.equal(stopped.nextAction, 'stop_and_wait');
  assert.match(stopped.reason, /命令、输出、退出码与上一轮完全相同/);

  const accepted = decideCycleAction(input({
    goalFit: fit('PARTIAL', { partial: 1 }),
    gates: { repairBlocked: true, repairBlockedReason: '两轮之间没有任何新事实', risksAccepted: true }
  }));
  assert.equal(accepted.decision, 'COMPLETE');
  assert.equal(accepted.nextAction, 'finish_completed');
});

test('PARTIAL 不是等人的理由：差的是下一轮的活，刹车交给空转与预算', () => {
  // 原来错在哪：PARTIAL 一律 WAIT_USER。真机 P0-D 四类任务全部一样——模型按协议
  // 「本轮先读盘拿 sha256、下一轮才改」，首轮收口时目标必然 PARTIAL，于是无人值守
  // 每个写任务都停在待确认，必须人点一次才进得了改动轮；而当时拦住空转的轮数预算
  // 与「未满足标准集合连续不变」判定本来就排在前面，从来没用上。
  const partial = fit('PARTIAL', { unverified: 1, notes: ['1 条强制标准尚未满足或未验证'] });
  const round2 = decideCycleAction(input({ goalFit: partial, diagnosis: 'analysis' }));
  assert.equal(round2.decision, 'REANALYZE');
  assert.equal(round2.nextAction, 'open_next_round');
  assert.match(round2.reason, /1 项未验证/);
  assert.equal(round2.requiresUser, false);

  const impl = decideCycleAction(input({ goalFit: fit('PARTIAL', { partial: 1 }), diagnosis: 'implementation' }));
  assert.equal(impl.decision, 'CONTINUE');
  assert.equal(impl.nextAction, 'open_next_round');

  // 真机 10m r3：只是后续模块和证据没完成，没有被评审或验证失败拦住时，
  // 不能因为诊断兜底成 implementation 就显示 REPAIR / needs_fix。
  const pendingModules = decideCycleAction(input({
    goalFit: fit('PARTIAL', { unverified: 2 }),
    diagnosis: 'implementation'
  }));
  assert.equal(pendingModules.decision, 'CONTINUE');
  assert.equal(pendingModules.nextAction, 'open_next_round');

  // 刹车一：轮数用到上限，同样的 PARTIAL 不再白开一轮，改落 pause_budget。
  const spent = decideCycleAction(input({ goalFit: partial, diagnosis: 'analysis', budget: { atMaxRounds: true } }));
  assert.equal(spent.decision, 'PAUSE');
  assert.equal(spent.nextAction, 'pause_budget');

  // 刹车二：未满足标准集合连续两轮没动、且重规划也没换来新事实 → 空转判定先拦，停下等人。
  const stalled = decideCycleAction(input({
    goalFit: partial,
    diagnosis: 'analysis',
    progress: { fingerprint: 'f2', repeated: 0, criterionStalled: true, criteriaStreak: 2, noProgressStreak: 2 }
  }));
  assert.equal(stalled.nextAction, 'stop_and_wait');

  // 判不出来（没有可核对的标准/证据）仍等人补目标，不自作主张开轮。
  const unknown = decideCycleAction(input({ goalFit: fit('UNKNOWN') }));
  assert.equal(unknown.decision, 'WAIT_USER');
  assert.equal(unknown.nextAction, 'stop_and_wait');
});

test('环境不满足停在人这里，不进修复轮', () => {
  const env = decideCycleAction(input({ diagnosis: 'environment', goalFit: fit('GAP', { unmet: 1 }) }));
  assert.equal(env.decision, 'WAIT_USER');
  assert.equal(env.nextAction, 'stop_and_wait');
  assert.match(env.reason, /模型源/);
});

test('没有契约时不伪造符合度，只按执行与验证判定', () => {
  const done = decideCycleAction(input({
    goalStatus: undefined,
    goalFit: null,
    delivery: { execution: 'COMPLETED', verification: 'PASSED', goal: 'UNKNOWN' }
  }));
  assert.equal(done.decision, 'COMPLETE');
  const failed = decideCycleAction(input({
    goalStatus: undefined,
    goalFit: null,
    delivery: { execution: 'FAILED', verification: 'UNVERIFIED', goal: 'UNKNOWN' }
  }));
  assert.equal(failed.decision, 'REPAIR');
  // 契约未建立又停在人这里：理由必须点名契约，不能只说「等待用户」。
  const waiting = decideCycleAction(input({
    goalStatus: undefined,
    goalFit: null,
    delivery: { execution: 'PENDING', verification: 'UNVERIFIED', goal: 'UNKNOWN' }
  }));
  assert.equal(waiting.decision, 'WAIT_USER');
  assert.match(waiting.reason, /目标契约还未确认/);
  // 开下一轮不是「停在人这里」：已经有任务文字时，不能一边继续修复一边说
  // 「目标契约还未确认」，否则用户会以为流程卡在目标确认上（2026-12-03 真机）。
  const repairing = decideCycleAction(input({
    goalStatus: undefined,
    goalFit: null,
    delivery: { execution: 'COMPLETED', verification: 'UNVERIFIED', goal: 'UNKNOWN' },
    review: { needsFix: true, blockingIssues: 0, unresolved: 1 }
  }));
  assert.equal(repairing.decision, 'REPAIR');
  assert.doesNotMatch(repairing.reason, /目标契约还未确认/);
});

test('预算：还能收尾就收尾，需要再开一轮才判耗尽', () => {
  // 正好用完最后一轮把目标做完——结论是完成，不是预算耗尽。
  const finished = decideCycleAction(input({ budget: { atMaxRounds: true } }));
  assert.equal(finished.decision, 'COMPLETE');
  assert.equal(finished.nextAction, 'finish_completed');
  // 还需要再修一轮时，预算见底必须停下并把原因说成预算，而不是悄悄多跑一轮。
  // M3-3 改了这里的落点：原来是 `BLOCKED` + `fail_budget` 且 requiresUser=false（等于判死），
  // 但 `failed` 没有回来的边，用户加完预算接不回去；现在出 `PAUSE` + `pause_budget` 并明确要人。
  const exhausted = decideCycleAction(input({
    budget: { atMaxRounds: true },
    review: { needsFix: true, blockingIssues: 1, unresolved: 0 }
  }));
  assert.equal(exhausted.decision, 'PAUSE');
  assert.equal(exhausted.nextAction, 'pause_budget');
  assert.equal(exhausted.requiresUser, true, '预算耗尽是暂停等人追加预算，不是把任务判死');
  assert.match(exhausted.reason, /预算已用尽/);
  assert.match(exhausted.reason, /追加预算/);
});

test('桌面动作链未收口时不得完成', () => {
  const open = decideCycleAction(input({ gates: { desktopOpen: true } }));
  assert.equal(open.decision, 'REPAIR');
  assert.equal(open.nextAction, 'open_next_round');
  assert.match(open.reason, /桌面动作链未收口/);
});

test('旧四出口兼容：新语义不被压成 complete', () => {
  assert.equal(legacyDecisionOf('COMPLETE'), 'complete');
  assert.equal(legacyDecisionOf('REPAIR'), 'repair');
  assert.equal(legacyDecisionOf('FAIL_DELIVERY'), 'fail_delivery');
  assert.equal(legacyDecisionOf('REDESIGN'), 'observe');
  assert.equal(legacyDecisionOf('WAIT_USER'), 'observe');
});

test('指纹与进展：同证据连续重复才算空转', () => {
  const a = cycleFingerprint({ b: 2, a: [1, 2] });
  const b = cycleFingerprint({ a: [1, 2], b: 2, c: 3 });
  assert.equal(cycleFingerprint({ b: 2, a: [1, 2] }), a, '键顺序不影响指纹');
  const first = detectNoProgress({ previous: null, fingerprint: a, criterionKey: 'c1' });
  assert.equal(first.repeated, 0);
  assert.equal(isNoProgress(first), false);
  const second = detectNoProgress({ previous: first, fingerprint: a, criterionKey: 'c1' });
  assert.equal(second.repeated, 1);
  assert.equal(isNoProgress(second), false, '重复一轮可能只是重试');
  const third = detectNoProgress({ previous: second, fingerprint: a, criterionKey: 'c1' });
  assert.equal(third.repeated, 2);
  assert.equal(isNoProgress(third), true);
  assert.equal(third.noProgressStreak, 1, '第一次判空转：还没有重规划过');
  // A→B→A 的来回摆：证据每轮都在变，但没满足的标准一条没少——仍算停滞。
  const swung = detectNoProgress({ previous: third, fingerprint: b, criterionKey: 'c1' });
  assert.equal(swung.repeated, 0);
  assert.equal(isNoProgress(swung), true);
  assert.equal(swung.noProgressStreak, 2, '重规划后仍空转要能数出来，否则每轮都只会重复给一次机会');
  // 阈值配置化：调大即等效关闭。
  assert.equal(isNoProgress({ ...third, repeatLimit: 9, criterionStalled: false }), false);
});

test('进展：首次交付且验证通过的新路径能抵住高层标准尚未完成', () => {
  const first = detectNoProgress({
    previous: null,
    fingerprint: 'round-1',
    criterionKey: 'same-open-criteria',
    goalVersion: 1,
    criteria: [criterionValue({ failedTests: 18, failedTestsKey: 'full-test:.:npm test' })],
    verifiedChangedPaths: ['src/f001.js', 'src/f002.js']
  });
  const second = detectNoProgress({
    previous: first,
    fingerprint: 'round-2',
    criterionKey: 'same-open-criteria',
    goalVersion: 1,
    criteria: [criterionValue({ failedTests: 18, failedTestsKey: 'full-test:.:npm test' })],
    verifiedChangedPaths: ['src/f003.js', 'src/f004.js']
  });
  assert.equal(second.progressAdvanced, true);
  assert.equal(second.criterionStalled, false);
  assert.equal(second.criteriaStreak, 0);
  assert.equal(isNoProgress(second), false);
  assert.deepEqual(second.novelVerifiedPaths, ['src/f003.js', 'src/f004.js']);
  assert.match(second.progressSummary, /新增已验证改动路径 2 个/);

  const repeated = detectNoProgress({
    previous: second,
    fingerprint: 'round-3',
    criterionKey: 'same-open-criteria',
    goalVersion: 1,
    criteria: [criterionValue({ failedTests: 18, failedTestsKey: 'full-test:.:npm test' })],
    verifiedChangedPaths: ['src/f003.js', 'docs/progress.md']
  });
  assert.equal(repeated.progressAdvanced, true, 'docs/progress.md 首次出现仍是可核对的新路径');
  assert.deepEqual(repeated.novelVerifiedPaths, ['docs/progress.md']);
  assert.deepEqual(
    repeated.verifiedChangedPaths,
    ['docs/progress.md', 'src/f001.js', 'src/f002.js', 'src/f003.js', 'src/f004.js']
  );
});

test('进展：重复改同一路径不算新进展，仍会累计空转', () => {
  let progress = null;
  for (let round = 0; round < 3; round += 1) {
    progress = detectNoProgress({
      previous: progress,
      fingerprint: `same-file-${String(round)}`,
      criterionKey: 'same-open-criteria',
      goalVersion: 1,
      criteria: [criterionValue({ failedTests: 18, failedTestsKey: 'full-test:.:npm test' })],
      verifiedChangedPaths: ['./src/f001.js']
    });
  }
  assert.equal(progress.progressAdvanced, false);
  assert.equal(progress.novelVerifiedPaths, undefined);
  assert.equal(isNoProgress(progress), true);
});

test('进展：标准集合变化后停滞计数归零', () => {
  const first = detectNoProgress({ previous: null, fingerprint: 'f1', criterionKey: 'open-a' });
  const second = detectNoProgress({ previous: first, fingerprint: 'f2', criterionKey: 'open-a' });
  assert.equal(second.criteriaStreak, 1);
  const third = detectNoProgress({ previous: second, fingerprint: 'f3', criterionKey: 'open-b' });
  assert.equal(third.criteriaStreak, 0);
  assert.equal(third.criterionStalled, false);
});

test('未满足标准集合：变了就不算停滞', () => {
  const contract = {
    goalVersion: 1,
    criteria: [
      { criterionId: 'c1', description: '编译通过', status: 'MET', goalVersion: 1 },
      { criterionId: 'c2', description: '测试全绿', status: 'UNMET', goalVersion: 1 }
    ]
  };
  const key = openCriteriaKey(contract);
  assert.ok(key);
  assert.notEqual(key, openCriteriaKey({
    ...contract,
    criteria: [...contract.criteria, { criterionId: 'c3', description: '文档更新', status: 'PARTIAL', goalVersion: 1 }]
  }));
  assert.equal(openCriteriaKey(null), '');
  assert.equal(
    openCriteriaKey({ ...contract, criteria: [...contract.criteria].reverse() }),
    key,
    '集合顺序无关'
  );
  assert.notEqual(
    openCriteriaKey({
      ...contract,
      criteria: [...contract.criteria, { criterionId: 'c3', description: '仍待补证', status: 'PENDING', goalVersion: 1 }]
    }),
    key,
    'PENDING 也属于未完成标准'
  );
  assert.equal(
    openCriteriaKey({
      ...contract,
      criteria: [contract.criteria[0], { ...contract.criteria[1], status: 'PARTIAL' }]
    }),
    key,
    '仅状态标签来回变化不能自己洗掉停滞计数，改善必须由可核验增量证明'
  );
  assert.notEqual(
    openCriteriaKey({
      ...contract,
      goalVersion: 2,
      criteria: contract.criteria.map(item => ({ ...item, goalVersion: 2 }))
    }),
    key,
    '目标版本必须进入签名'
  );
});

function criterionValue(overrides = {}) {
  return {
    criterionId: 'c1',
    goalVersion: 1,
    description: '测试全绿',
    artifactTotal: 0,
    verifiedArtifacts: 0,
    failedChecks: 1,
    failedTests: 8,
    failedTestsKey: 'checks.tests:npm test',
    ...overrides
  };
}

test('项内进展：同一验收项测试失败 8→3→1 不误判空转', () => {
  const key = openCriteriaKey({
    goalVersion: 1,
    criteria: [{ criterionId: 'c1', goalVersion: 1, description: '测试全绿', status: 'UNMET' }]
  });
  const first = detectNoProgress({
    previous: null,
    fingerprint: 'same-evidence',
    criterionKey: key,
    goalVersion: 1,
    criteria: [criterionValue()]
  });
  const second = detectNoProgress({
    previous: first,
    fingerprint: 'same-evidence',
    criterionKey: key,
    goalVersion: 1,
    criteria: [criterionValue({ failedTests: 3 })]
  });
  assert.equal(second.progressAdvanced, true);
  assert.equal(second.criterionStalled, false);
  assert.equal(second.improvedCriteria.includes('c1'), true);
  assert.match(second.progressSummary, /测试失败 8→3/);
  assert.equal(isNoProgress(second), false, '失败数在下降，不能因为证据指纹相同就停');

  const third = detectNoProgress({
    previous: second,
    fingerprint: 'same-evidence',
    criterionKey: key,
    goalVersion: 1,
    criteria: [criterionValue({ failedTests: 1 })]
  });
  assert.equal(third.progressAdvanced, true);
  assert.equal(isNoProgress(third), false);
  assert.equal(third.bestCriteria[0].failedTests, 1, '最佳值取历史最小失败数');
  assert.match(third.progressSummary, /测试失败 3→1/);
});

test('项内进展：持平或反弹仍然会停，不拿历史增量洗白本轮', () => {
  const first = detectNoProgress({
    previous: null,
    fingerprint: 'F',
    criterionKey: 'K',
    goalVersion: 1,
    criteria: [criterionValue({ failedTests: 3 })]
  });
  const same = detectNoProgress({
    previous: first,
    fingerprint: 'F',
    criterionKey: 'K',
    goalVersion: 1,
    criteria: [criterionValue({ failedTests: 3 })]
  });
  const held = detectNoProgress({
    previous: same,
    fingerprint: 'F',
    criterionKey: 'K',
    goalVersion: 1,
    criteria: [criterionValue({ failedTests: 3 })]
  });
  assert.equal(held.progressAdvanced, false);
  assert.equal(isNoProgress(held), true);

  const rebound = detectNoProgress({
    previous: first,
    fingerprint: 'F',
    criterionKey: 'K',
    goalVersion: 1,
    criteria: [criterionValue({ failedTests: 4 })]
  });
  assert.equal(rebound.progressAdvanced, false);
  assert.equal(rebound.bestCriteria[0].failedTests, 3);
});

test('项内进展：产物逐个核验可继续，失败检查数下降也算改善', () => {
  const first = detectNoProgress({
    previous: null,
    fingerprint: 'F',
    criterionKey: 'K',
    goalVersion: 1,
    criteria: [criterionValue({
      artifactTotal: 5,
      verifiedArtifacts: 1,
      failedChecks: 2,
      failedTests: null
    })]
  });
  const second = detectNoProgress({
    previous: first,
    fingerprint: 'F',
    criterionKey: 'K',
    goalVersion: 1,
    criteria: [criterionValue({
      artifactTotal: 5,
      verifiedArtifacts: 3,
      failedChecks: 1,
      failedTests: null
    })]
  });
  assert.equal(second.progressAdvanced, true);
  assert.equal(isNoProgress(second), false);
  assert.match(second.progressSummary, /新增核验产物 2 个/);
  assert.match(second.progressSummary, /失败检查 2→1/);
});

test('项内进展：目标升版显式重置，旧版最佳值不能进入新版本', () => {
  const v1 = detectNoProgress({
    previous: null,
    fingerprint: 'F',
    criterionKey: 'v1',
    goalVersion: 1,
    criteria: [criterionValue({ failedTests: 1 })]
  });
  const v2 = detectNoProgress({
    previous: v1,
    fingerprint: 'F',
    criterionKey: 'v2',
    goalVersion: 2,
    criteria: [criterionValue({ goalVersion: 2, failedTests: 8 })]
  });
  assert.equal(v2.goalVersion, 2);
  assert.equal(v2.progressAdvanced, false);
  assert.equal(v2.bestCriteria[0].failedTests, 8, '新版本的最高基线必须重新从 8 开始');
});

test('项内进展：旧 v1 事件可兼容读取，旧事件字段缺失不报错', () => {
  const legacy = {
    fingerprint: 'F',
    repeated: 0,
    criterionStalled: false,
    criteria: [criterionValue({ failedTests: 1 })]
    // 故意不写 goalVersion / bestCriteria / progressKey：模拟旧事件。
  };
  const v1 = detectNoProgress({
    previous: legacy,
    fingerprint: 'F',
    criterionKey: 'K',
    goalVersion: 1,
    criteria: [criterionValue({ failedTests: 3 })]
  });
  assert.equal(v1.progressAdvanced, false);
  assert.equal(v1.bestCriteria[0].failedTests, 1, 'v1 旧事件的最佳值仍可参与比较');

  const v2 = detectNoProgress({
    previous: legacy,
    fingerprint: 'F',
    criterionKey: 'K2',
    goalVersion: 2,
    criteria: [criterionValue({ goalVersion: 2, failedTests: 9 })]
  });
  assert.equal(v2.bestCriteria[0].failedTests, 9, 'v2 不能继承没有版本字段的旧进度');
});

test('项内进展：测试命令变了不比较失败数，避免换成小套件冒充改善', () => {
  const first = detectNoProgress({
    previous: null,
    fingerprint: 'F',
    criterionKey: 'K',
    goalVersion: 1,
    criteria: [criterionValue({ failedTests: 8, failedTestsKey: 'checks.tests:npm test -- a' })]
  });
  const changed = detectNoProgress({
    previous: first,
    fingerprint: 'F',
    criterionKey: 'K',
    goalVersion: 1,
    criteria: [criterionValue({ failedTests: 1, failedTestsKey: 'checks.tests:npm test -- b' })]
  });
  assert.equal(changed.progressAdvanced, false);
  assert.equal(changed.bestCriteria[0].failedTests, 1, '新条件从自己的 1 重新建立基线');
});

test('项内进展：同一条测试命令只换日志重定向，失败数下降仍算进展', () => {
  const firstReport = testReport({
    verification: {
      verified: false,
      fullyVerified: false,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['src/f001.js'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'failed', command: 'npm test > /tmp/g01.log', exitCode: 1 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/f001.js']
      }
    }
  });
  const secondReport = testReport({
    roundId: 'r2',
    verification: {
      verified: false,
      fullyVerified: false,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['src/f003.js'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'failed', command: 'npm test > /tmp/g02.log', exitCode: 1 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/f003.js']
      }
    }
  });
  assert.equal(
    structuredTestFailureCondition(firstReport),
    structuredTestFailureCondition(secondReport),
    '日志文件路径不能把同一条 npm test 变成另一种测试条件'
  );
  const pipedReport = testReport({
    roundId: 'r3',
    verification: {
      verified: false,
      fullyVerified: false,
      reasons: [],
      changedFiles: 0,
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: {
          status: 'failed',
          command: 'npm test 2>&1 | rtk grep -E "tests|pass|fail"',
          exitCode: 0
        },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: []
      }
    },
    results: [
      {
        stepId: 'piped-test',
        tool: 'shell.run',
        status: 'completed',
        args: { command: 'npm test 2>&1 | rtk grep -E "tests|pass|fail"' },
        result: { exitCode: 0, stdout: 'ℹ tests 344\nℹ pass 32\nℹ fail 316' }
      }
    ]
  });
  assert.equal(
    structuredTestFailureCondition(pipedReport),
    structuredTestFailureCondition(testReport({
      roundId: 'r3-plain',
      results: [{
        stepId: 'plain-test',
        tool: 'shell.run',
        status: 'completed',
        args: { command: 'npm test' },
        result: { exitCode: 0, stdout: 'ℹ tests 344\nℹ pass 32\nℹ fail 316' }
      }]
    })),
    '只读输出过滤管道不改变全量测试条件'
  );
  assert.equal(structuredTestFailureCount(pipedReport), 316);
  const firstProgress = detectNoProgress({
    previous: null,
    fingerprint: 'F',
    criterionKey: 'K',
    goalVersion: 1,
    criteria: [criterionValue({ failedTests: 318, failedTestsKey: structuredTestFailureCondition(firstReport) })]
  });
  const secondProgress = detectNoProgress({
    previous: firstProgress,
    fingerprint: 'F2',
    criterionKey: 'K',
    goalVersion: 1,
    criteria: [criterionValue({ failedTests: 316, failedTestsKey: structuredTestFailureCondition(secondReport) })]
  });
  assert.equal(secondProgress.progressAdvanced, true);
  assert.match(secondProgress.progressSummary, /测试失败 318→316/);
});

test('项内进展：真实退出码 echo 与只读日志摘要不改变全量测试条件', () => {
  const command = [
    'npm test >/tmp/npmtest-0506.log 2>&1',
    'echo "NPM_TEST_REAL_EXIT=$?"',
    "grep -E '^(ℹ|#) (tests|pass|fail|suites|duration_ms)' /tmp/npmtest-0506.log"
  ].join('; ');
  const report = testReport({
    verification: {
      verified: false,
      fullyVerified: false,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['src/f010.js'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'failed', command, exitCode: 1 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/f010.js']
      }
    },
    results: [{
      stepId: 'real-exit-tail',
      tool: 'shell.run',
      status: 'completed',
      args: { command },
      result: {
        exitCode: 0,
        stdout: 'NPM_TEST_REAL_EXIT=1\nℹ tests 1280\nℹ pass 974\nℹ fail 306'
      }
    }]
  });
  assert.equal(structuredTestFailureCondition(report), 'full-test:.:npm test');
  assert.equal(structuredTestFailureCount(report), 306);
});

function testReport(overrides = {}) {
  return {
    protocol: 'desktop-agent/v1',
    type: 'execution_report',
    taskId: 't',
    roundId: 'r',
    planId: 'p',
    status: 'completed',
    results: [],
    errors: [],
    nextAction: 'continue',
    createdAt: 1,
    ...overrides
  };
}

test('结构化测试失败数：只认明确数字，解析不到就是 null', () => {
  assert.equal(structuredTestFailureCount(testReport({
    verification: {
      verified: false,
      reasons: [],
      changedFiles: 0,
      checks: {
        compile: { status: 'skipped' },
        tests: { status: 'failed', output: 'ℹ fail 8\nℹ tests 12' },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: []
      }
    }
  })), 8);
  assert.equal(structuredTestFailureCount(testReport({
    verification: {
      verified: false,
      reasons: [],
      changedFiles: 0,
      checks: {
        compile: { status: 'skipped' },
        tests: { status: 'failed', output: 'Tests:       3 failed, 9 passed' },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: []
      }
    }
  })), 3);
  assert.equal(structuredTestFailureCount(testReport({
    verification: {
      verified: false,
      reasons: ['测试失败但没有结构化输出'],
      changedFiles: 0,
      checks: {
        compile: { status: 'skipped' },
        tests: { status: 'failed', output: 'AssertionError: expected true' },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: []
      }
    }
  })), null);
  assert.equal(structuredTestFailureCount(testReport({
    verification: {
      verified: false,
      reasons: [],
      changedFiles: 1,
      checks: {
        compile: { status: 'skipped' },
        tests: { status: 'failed', command: 'npm test > /tmp/t.txt', exitCode: 1 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/f001.js']
      }
    },
    results: [
      {
        stepId: 'full-test',
        tool: 'shell.run',
        status: 'completed',
        args: { command: 'npm test > /tmp/t.txt 2>&1' },
        result: { exitCode: 1, stdout: '' }
      },
      {
        stepId: 'read-log',
        tool: 'shell.run',
        status: 'completed',
        args: { command: 'rtk grep -E "tests|pass|fail" /tmp/t.txt' },
        result: { exitCode: 0, stdout: 'ℹ tests 344\nℹ pass 32\nℹ fail 312' }
      },
      {
        stepId: 'targeted-test',
        tool: 'shell.run',
        status: 'completed',
        args: { command: 'node --test test/f001.test.js' },
        result: { exitCode: 0, stdout: 'ℹ tests 4\nℹ pass 4\nℹ fail 0' }
      }
    ]
  })), 312, '全量测试重定向后由后续只读命令读取摘要，不能被定向测试的 fail 0 覆盖');
  assert.equal(structuredTestFailureCount(testReport({
    verification: {
      verified: false,
      reasons: [],
      changedFiles: 1,
      checks: {
        compile: { status: 'skipped' },
        tests: { status: 'failed', command: 'npm test', exitCode: 1 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/f007.js']
      }
    },
    results: [
      {
        stepId: 'background-test',
        tool: 'shell.run',
        status: 'completed',
        args: { command: 'npm test', background: true },
        result: {
          exitCode: null,
          stdout: '',
          job: { id: 'job-background', status: 'running' }
        }
      },
      {
        stepId: 'checkpoint',
        tool: 'shell.run',
        status: 'completed',
        args: { command: 'node scripts/record-checkpoint.mjs 02' },
        result: {
          exitCode: 0,
          stdout: 'CHECKPOINT_FAILED=312\nCHECKPOINT_EXIT_CODE=1\n'
        }
      }
    ]
  })), 312, '后台 npm test 只返回作业句柄时，用检查点记录的真实全量失败数计算项内进展');
  assert.equal(structuredTestFailureCondition(testReport({
    verification: {
      verified: false,
      reasons: [],
      changedFiles: 0,
      checks: {
        compile: { status: 'skipped' },
        tests: { status: 'failed', command: 'npm   test', output: 'ℹ fail 1' },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: []
      }
    }
  })), 'full-test:.:npm test');
});

test('项内进展：后台 npm test 从作业日志读取失败数，重复检查点失败不冲掉测试进展', () => {
  const backgroundReport = (roundId, failed) => testReport({
    roundId,
    verification: {
      verified: false,
      reasons: [],
      changedFiles: 2,
      changedPaths: ['src/f001.js', 'src/f002.js'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: {
          status: 'passed',
          exitCode: 0,
          command: 'node --test test/f001.test.js test/f002.test.js'
        },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/f001.js', 'src/f002.js']
      }
    },
    results: [
      {
        stepId: `full-${roundId}`,
        tool: 'shell.run',
        status: 'completed',
        args: { command: 'npm test', background: true },
        result: {
          exitCode: null,
          stdout: '',
          job: { id: `job-${roundId}`, status: 'running', logPath: `/tmp/job-${roundId}.log` }
        }
      },
      {
        stepId: `grep-${roundId}`,
        tool: 'shell.run',
        status: 'completed',
        args: {
          command: `rtk grep -E "^(ℹ|#) (tests|pass|fail)" "/tmp/job-${roundId}.log"`
        },
        result: {
          exitCode: 0,
          stdout: `ℹ tests 326\nℹ pass 8\nℹ fail ${String(failed)}\n`
        }
      },
      {
        stepId: `checkpoint-duplicate-${roundId}`,
        tool: 'shell.run',
        status: 'failed',
        args: { command: 'node scripts/record-checkpoint.mjs 01' },
        result: {
          exitCode: 1,
          stdout: 'CHECKPOINT_REFUSED=already-exists\nCHECKPOINT_GROUP=1\n'
        }
      }
    ]
  });

  assert.equal(
    structuredTestFailureCount(backgroundReport('r1', 318)),
    318,
    '后台测试本身没有 stdout，必须从同一作业的后续日志读取失败数'
  );
  assert.equal(
    structuredTestFailureCount(testReport({
      verification: {
        verified: false,
        reasons: [],
        changedFiles: 0,
        checks: {
          compile: { status: 'skipped' },
          run: { status: 'skipped' },
          tests: { status: 'failed', command: 'npm test', exitCode: 1 },
          diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
          changedFiles: []
        }
      },
      results: [
        {
          stepId: 'background-test',
          tool: 'shell.run',
          status: 'completed',
          args: { command: 'npm test', background: true },
          result: {
            exitCode: null,
            stdout: '',
            job: { id: 'job-background', status: 'running', logPath: '/tmp/job-background.log' }
          }
        },
        {
          stepId: 'job-output',
          tool: 'job.output',
          status: 'completed',
          args: { id: 'job-background' },
          result: {
            id: 'job-background',
            status: 'exited',
            exitCode: 1,
            output: 'ℹ tests 326\nℹ pass 8\nℹ fail 316\n'
          }
        }
      ]
    })),
    316,
    'job.output 读取到的完整日志同样必须被识别'
  );

  const contract = {
    goalId: 'g',
    workId: 't',
    originalRequest: '完成实现并让 npm test 全部通过',
    goalVersion: 1,
    status: 'ACTIVE',
    dimensions: [],
    assumptions: [],
    openQuestions: [],
    blockingRisks: [],
    createdAt: 1,
    updatedAt: 1,
    criteria: [{
      criterionId: 'c1',
      goalId: 'g',
      goalVersion: 1,
      description: 'npm test 全部通过',
      source: 'USER_EXPLICIT',
      priority: 'MUST',
      verificationMethod: '测试',
      acceptanceThreshold: '通过',
      status: 'UNMET',
      evidenceRefs: [],
      acceptedEvidenceTypes: ['TEST_RESULT'],
      updatedAt: 1
    }]
  };
  let progress = null;
  for (const [index, failed] of [318, 316, 314, 312, 310].entries()) {
    const report = backgroundReport(`series-${String(index)}`, failed);
    const criteria = criterionProgressFromEvidence({
      contract,
      links: [],
      reports: [report],
      currentReport: report
    });
    progress = detectNoProgress({
      previous: progress,
      fingerprint: `series-${String(index)}`,
      criterionKey: 'same-criteria',
      goalVersion: 1,
      criteria
    });
    if (index > 0) {
      assert.equal(progress.progressAdvanced, true, `第 ${String(index + 1)} 轮必须识别测试失败数下降`);
      assert.equal(progress.criterionDeltas[0].failedTestsDelta, -2);
    }
  }
  assert.equal(progress.bestCriteria[0].failedTests, 310);
  assert.equal(progress.improvedCriteria.includes('c1'), true);
});

test('项内进展：checks.tests 是定向测试时，仍优先采用同轮全量 npm test', () => {
  const report = testReport({
    roundId: 'mixed-tests',
    verification: {
      verified: true,
      fullyVerified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['src/f014.js'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: {
          status: 'passed',
          exitCode: 0,
          command: 'node --test test/f013.test.js test/f014.test.js'
        },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/f014.js']
      }
    },
    results: [
      {
        stepId: 'full-test',
        tool: 'shell.run',
        status: 'completed',
        args: { command: 'npm test 2>&1 | rtk grep -E "^(ℹ|#) ?(tests|pass|fail)"' },
        result: { exitCode: 0, stdout: 'ℹ tests 1280\nℹ pass 974\nℹ fail 306' }
      },
      {
        stepId: 'targeted-test',
        tool: 'shell.run',
        status: 'completed',
        args: { command: 'node --test test/f013.test.js test/f014.test.js' },
        result: { exitCode: 0, stdout: 'ℹ tests 8\nℹ pass 8\nℹ fail 0' }
      }
    ]
  });
  assert.equal(structuredTestFailureCount(report), 306);
  assert.match(
    structuredTestFailureCondition(report) ?? '',
    /npm test$/,
    '标准条件必须保持全量测试，不能切到定向小套件'
  );

  const unreadableFull = testReport({
    results: report.results.map(step => step.stepId === 'full-test'
      ? { ...step, result: { exitCode: 0, stdout: '' } }
      : step),
    verification: report.verification
  });
  assert.equal(
    structuredTestFailureCount(unreadableFull),
    null,
    '全量测试存在但读不到数字时，不能退回定向测试的 fail 0'
  );
});

test('项内进展：checks.tests 全量/定向交替时，同一条 npm test 的失败数仍连续可比', () => {
  const workspace = '/Users/yalla/data/localLab/thinkfusion-two-hour-regression/workspace';
  const reportFor = (roundId, failed, checksFull, cwd = workspace) => testReport({
    roundId,
    verification: {
      verified: false,
      fullyVerified: false,
      reasons: [],
      changedFiles: 2,
      changedPaths: ['src/f001.js', 'src/f002.js'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: checksFull
          ? { status: 'failed', command: 'npm test', exitCode: 1 }
          : {
              status: 'passed',
              command: 'node --test test/f001.test.js test/f002.test.js',
              exitCode: 0
            },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/f001.js', 'src/f002.js']
      }
    },
    results: [
      {
        stepId: `full-${roundId}`,
        tool: 'test.run',
        status: 'failed',
        args: { command: 'npm test', cwd },
        result: {
          exitCode: 1,
          stdout: `ℹ tests 1280\nℹ pass ${String(1280 - failed)}\nℹ fail ${String(failed)}`
        }
      },
      {
        stepId: `targeted-${roundId}`,
        tool: 'shell.run',
        status: 'completed',
        args: { command: 'node --test test/f001.test.js test/f002.test.js', cwd },
        result: { exitCode: 0, stdout: 'ℹ tests 8\nℹ pass 8\nℹ fail 0' }
      }
    ]
  });
  const contract = {
    goalId: 'g',
    workId: 't',
    originalRequest: '完成实现并让 npm test 全部通过',
    goalVersion: 1,
    status: 'ACTIVE',
    dimensions: [],
    assumptions: [],
    openQuestions: [],
    blockingRisks: [],
    createdAt: 1,
    updatedAt: 1,
    criteria: [{
      criterionId: 'c1',
      goalId: 'g',
      goalVersion: 1,
      description: '每轮先独立运行 npm test',
      source: 'USER_EXPLICIT',
      priority: 'MUST',
      verificationMethod: '真实测试证据',
      acceptanceThreshold: '全部通过',
      status: 'UNMET',
      evidenceRefs: [],
      acceptedEvidenceTypes: ['TEST_RESULT'],
      updatedAt: 1
    }]
  };
  let progress = null;
  for (const [index, failed] of [318, 316, 314, 312, 310].entries()) {
    const report = reportFor(`mixed-${String(index)}`, failed, index % 2 === 0);
    const criteria = criterionProgressFromEvidence({
      contract,
      links: [],
      reports: [report],
      currentReport: report
    });
    assert.equal(
      criteria[0].failedTestsKey,
      `full-test:${workspace}:npm test`,
      '全量测试步骤必须优先于忽明忽暗的 checks.tests 表示'
    );
    progress = detectNoProgress({
      previous: progress,
      fingerprint: `mixed-${String(index)}`,
      criterionKey: 'same-criteria',
      goalVersion: 1,
      criteria
    });
    if (index > 0) {
      assert.equal(progress.progressAdvanced, true, `第 ${String(index + 1)} 轮必须识别失败数下降`);
      assert.equal(progress.criterionDeltas[0].failedTestsDelta, -2);
      assert.equal(progress.criteriaStreak, 0);
    }
  }
  assert.equal(progress.bestCriteria[0].failedTests, 310);
  assert.equal(progress.criterionStalled, false);
  assert.notEqual(
    structuredTestFailureCondition(reportFor('other-workspace', 310, false, '/tmp/other-workspace')),
    structuredTestFailureCondition(reportFor('same-workspace', 310, false)),
    '不同工作目录的同名命令仍必须视为不同测试套件'
  );
});

test('项内进展：非 npm 仓库级测试也有稳定失败基线', () => {
  const contract = {
    goalId: 'g',
    workId: 't',
    originalRequest: '完成实现并让 go test ./... 全部通过',
    goalVersion: 1,
    status: 'ACTIVE',
    dimensions: [],
    assumptions: [],
    openQuestions: [],
    blockingRisks: [],
    createdAt: 1,
    updatedAt: 1,
    criteria: [{
      criterionId: 'c-go',
      goalId: 'g',
      goalVersion: 1,
      description: '每轮运行 go test ./... 并保持失败数下降',
      source: 'USER_EXPLICIT',
      priority: 'MUST',
      verificationMethod: '真实测试证据',
      acceptanceThreshold: '失败数逐步下降',
      status: 'UNMET',
      evidenceRefs: [],
      acceptedEvidenceTypes: ['TEST_RESULT'],
      updatedAt: 1
    }]
  };
  const reportFor = (roundId, failed) => testReport({
    roundId,
    verification: {
      verified: false,
      fullyVerified: false,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['src/main.go'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: { status: 'failed', command: 'go test ./...', exitCode: 1 },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/main.go']
      }
    },
    results: [{
      stepId: `go-test-${roundId}`,
      tool: 'shell.run',
      status: 'failed',
      args: { command: 'go test ./...' },
      result: {
        exitCode: 1,
        stdout: Array.from({ length: failed }, (_, index) => `--- FAIL: TestFeature${String(index)}`).join('\n')
      }
    }]
  });
  let progress = null;
  for (const [index, failed] of [3, 2, 1].entries()) {
    const report = reportFor(`go-${String(index)}`, failed);
    assert.equal(structuredTestFailureCondition(report), 'full-test:.:go test ./...');
    assert.equal(structuredTestFailureCount(report), failed);
    const criteria = criterionProgressFromEvidence({
      contract,
      links: [],
      reports: [report],
      currentReport: report
    });
    progress = detectNoProgress({
      previous: progress,
      fingerprint: `go-${String(index)}`,
      criterionKey: 'same-criteria',
      goalVersion: 1,
      criteria
    });
    if (index > 0) {
      assert.equal(progress.progressAdvanced, true);
      assert.equal(progress.criterionDeltas[0].failedTestsDelta, -1);
    }
  }
  const checksOnly = testReport({
    roundId: 'go-checks-only',
    verification: {
      checks: {
        tests: {
          status: 'failed',
          command: 'go test ./...',
          exitCode: 1,
          output: '--- FAIL: TestFeatureA\n--- FAIL: TestFeatureB'
        }
      }
    },
    results: []
  });
  assert.equal(
    structuredTestFailureCondition(checksOnly),
    'full-test:.:go test ./...',
    '验收器回退也必须使用同一个仓库级条件键'
  );
  assert.equal(structuredTestFailureCount(checksOnly), 2);
  const targeted = testReport({
    roundId: 'go-targeted',
    verification: {
      checks: {
        tests: { status: 'passed', command: 'go test ./internal/feature', exitCode: 0 }
      }
    },
    results: [{
      stepId: 'go-targeted-step',
      tool: 'shell.run',
      status: 'completed',
      args: { command: 'go test ./internal/feature' },
      result: { exitCode: 0, stdout: 'ok' }
    }]
  });
  assert.equal(
    structuredTestFailureCondition(targeted),
    null,
    '指定包或目录的 go test 不能建立仓库级失败基线'
  );
});

test('项内进展：同一全量测试从 checks.tests 切到步骤结果仍连续可比', () => {
  const contract = {
    goalId: 'g',
    workId: 't',
    originalRequest: '完成实现并让 npm test 全部通过',
    goalVersion: 1,
    status: 'ACTIVE',
    dimensions: [],
    assumptions: [],
    openQuestions: [],
    blockingRisks: [],
    createdAt: 1,
    updatedAt: 1,
    criteria: [{
      criterionId: 'c-source',
      goalId: 'g',
      goalVersion: 1,
      description: '每轮运行 npm test 并保持失败数下降',
      source: 'USER_EXPLICIT',
      priority: 'MUST',
      verificationMethod: '真实测试证据',
      acceptanceThreshold: '失败数逐步下降',
      status: 'UNMET',
      evidenceRefs: [],
      acceptedEvidenceTypes: ['TEST_RESULT'],
      updatedAt: 1
    }]
  };
  const checksOnly = testReport({
    roundId: 'checks-only',
    verification: {
      checks: {
        tests: {
          status: 'failed',
          command: 'npm test',
          exitCode: 1,
          output: 'ℹ tests 1280\nℹ pass 1264\nℹ fail 16'
        }
      }
    },
    results: []
  });
  const stepOnly = testReport({
    roundId: 'step-only',
    verification: {
      checks: {
        tests: {
          status: 'passed',
          command: 'node --test test/f001.test.js test/f002.test.js',
          exitCode: 0
        }
      }
    },
    results: [{
      stepId: 'full-step',
      tool: 'shell.run',
      status: 'failed',
      args: { command: 'npm test' },
      result: { exitCode: 1, stdout: 'ℹ tests 1280\nℹ pass 1268\nℹ fail 12' }
    }]
  });
  assert.equal(structuredTestFailureCount(checksOnly), 16);
  assert.equal(structuredTestFailureCount(stepOnly), 12);
  assert.equal(
    structuredTestFailureCondition(checksOnly),
    structuredTestFailureCondition(stepOnly),
    '来源变化不能把同一条 npm test 变成另一种条件'
  );
  const first = criterionProgressFromEvidence({
    contract,
    links: [],
    reports: [checksOnly],
    currentReport: checksOnly
  });
  const second = criterionProgressFromEvidence({
    contract,
    links: [],
    reports: [stepOnly],
    currentReport: stepOnly
  });
  const progress = detectNoProgress({
    previous: detectNoProgress({
      previous: null,
      fingerprint: 'checks-only',
      criterionKey: 'same-criteria',
      goalVersion: 1,
      criteria: first
    }),
    fingerprint: 'step-only',
    criterionKey: 'same-criteria',
    goalVersion: 1,
    criteria: second
  });
  assert.equal(progress.progressAdvanced, true);
  assert.equal(progress.criterionDeltas[0].failedTestsDelta, -4);
});

test('项内进展：定向轮不冲掉全量基线，绝对/相对工作区都归一到同一条 npm test', () => {
  const workspace = '/Users/yalla/data/localLab/thinkfusion-two-hour-regression/workspace';
  const contract = {
    goalId: 'g',
    goalVersion: 1,
    status: 'READY',
    goal: '逐模块实现并保持全量失败数下降',
    constraints: [],
    acceptanceCriteria: [],
    openQuestions: [],
    blockingRisks: [],
    createdAt: 1,
    updatedAt: 1,
    criteria: [{
      criterionId: 'c1',
      goalId: 'g',
      goalVersion: 1,
      description: '全量测试失败数必须逐步下降',
      source: 'USER_EXPLICIT',
      priority: 'MUST',
      verificationMethod: '真实测试证据',
      acceptanceThreshold: '逐步下降并最终为 0',
      status: 'UNMET',
      evidenceRefs: [],
      acceptedEvidenceTypes: ['TEST_RESULT'],
      updatedAt: 1
    }]
  };
  const report = (roundId, command, cwd, failed, targeted = false) => testReport({
    roundId,
    results: [{
      stepId: `${roundId}-test`,
      tool: 'shell.run',
      status: failed > 0 ? 'failed' : 'completed',
      args: { command, ...(cwd ? { cwd } : {}) },
      result: {
        exitCode: failed > 0 ? 1 : 0,
        stdout: `ℹ tests 20\nℹ pass ${String(20 - failed)}\nℹ fail ${String(failed)}`
      }
    }],
    verification: {
      verified: failed === 0,
      fullyVerified: failed === 0,
      reasons: [],
      changedFiles: 1,
      changedPaths: [targeted ? 'src/f003.js' : 'src/f001.js'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: {
          status: failed > 0 ? 'failed' : 'passed',
          exitCode: failed > 0 ? 1 : 0,
          command
        },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: []
      }
    }
  });

  let progress = null;
  for (const [index, current] of [
    report('r1', 'npm test', '.', 16),
    report('r2', 'node --test test/f003.test.js', '.', 0, true),
    report('r3', 'npm test', workspace, 12)
  ].entries()) {
    const criteria = criterionProgressFromEvidence({
      contract,
      links: [],
      reports: [current],
      currentReport: current,
      workspaceRoot: workspace
    });
    progress = detectNoProgress({
      previous: progress,
      fingerprint: `round-${String(index)}`,
      criterionKey: 'same-criteria',
      goalVersion: 1,
      criteria
    });
    if (index === 0) {
      assert.equal(criteria[0].failedTestsKey, 'full-test:.:npm test');
      assert.equal(criteria[0].failedTests, 16);
    }
    if (index === 1) {
      assert.equal(criteria[0].failedTestsKey, null, '定向轮不能产生新的全量基线');
      assert.equal(criteria[0].failedTests, 0, '定向轮自己的 fail 0 只作为本轮展示');
      assert.equal(progress.bestCriteria[0].failedTests, 16, '定向轮必须保留上一全量基线');
    }
  }
  assert.equal(progress.progressAdvanced, true, '全量 16→12 必须识别为真实进展');
  assert.equal(progress.criterionDeltas[0].failedTestsDelta, -4);
  assert.equal(progress.criteriaStreak, 0);
  assert.equal(progress.criterionStalled, false);
});

test('逐验收项进展：只数真实核验产物和本轮失败证据', () => {
  const report = testReport({
    roundId: 'r2',
    createdAt: 2,
    verification: {
      verified: false,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['dist/b.json'],
      checks: {
        compile: { status: 'skipped' },
        tests: { status: 'failed', output: 'ℹ fail 3' },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['dist/b.json']
      }
    }
  });
  const passed = testReport({
    roundId: 'r1',
    verification: {
      verified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['dist/a.json'],
      checks: {
        compile: { status: 'skipped' },
        tests: { status: 'passed' },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['dist/a.json']
      }
    }
  });
  const contract = {
    goalId: 'g',
    workId: 't',
    originalRequest: '生成两个文件并测试通过',
    goalVersion: 1,
    status: 'ACTIVE',
    dimensions: [],
    assumptions: [],
    openQuestions: [],
    blockingRisks: [],
    createdAt: 1,
    updatedAt: 1,
    criteria: [{
      criterionId: 'c1',
      goalId: 'g',
      goalVersion: 1,
      description: 'dist/a.json、dist/b.json 均交付且测试全绿',
      source: 'USER_EXPLICIT',
      priority: 'MUST',
      verificationMethod: '测试',
      acceptanceThreshold: '通过',
      status: 'UNMET',
      evidenceRefs: [],
      acceptedEvidenceTypes: ['FILE_READBACK', 'TEST_RESULT'],
      updatedAt: 1
    }]
  };
  const links = [
    {
      evidenceId: 'e-pass', workId: 't', cycleId: 'c', roundId: 'r1', criterionId: 'c1',
      goalVersion: 1, evidenceType: 'FILE_READBACK', source: 'execution_report:r1',
      verificationStatus: 'PASSED', linkedAt: 1
    },
    {
      evidenceId: 'e-fail', workId: 't', cycleId: 'c', roundId: 'r2', criterionId: 'c1',
      goalVersion: 1, evidenceType: 'TEST_RESULT', source: 'execution_report:r2',
      verificationStatus: 'FAILED', linkedAt: 2
    }
  ];
  const values = criterionProgressFromEvidence({
    contract,
    links,
    reports: [passed, report],
    currentReport: report
  });
  assert.equal(values[0].artifactTotal, 2);
  assert.equal(values[0].verifiedArtifacts, 1, '只认与该验收项和目标版本绑定的已核验产物');
  assert.equal(values[0].failedChecks, 1);
  assert.equal(values[0].failedTests, 3);

  const v2 = criterionProgressFromEvidence({
    contract: {
      ...contract,
      goalVersion: 2,
      criteria: contract.criteria.map(item => ({ ...item, goalVersion: 2 }))
    },
    links,
    reports: [passed, report],
    currentReport: report
  });
  assert.equal(v2[0].verifiedArtifacts, 0, 'v1 已核验产物不能给 v2 冒充进展');

  const sameSuffixReport = testReport({
    roundId: 'r3',
    createdAt: 3,
    verification: {
      verified: true,
      reasons: [],
      changedFiles: 1,
      changedPaths: ['src/out.json'],
      checks: {
        compile: { status: 'skipped' },
        tests: { status: 'passed' },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/out.json']
      }
    }
  });
  const sameSuffix = criterionProgressFromEvidence({
    contract: {
      ...contract,
      originalRequest: '生成 out.json',
      criteria: contract.criteria.map(item => ({ ...item, description: 'out.json' }))
    },
    links: [{
      ...links[0],
      roundId: 'r3',
      source: 'execution_report:r3'
    }],
    reports: [sameSuffixReport],
    currentReport: sameSuffixReport
  });
  assert.equal(
    sameSuffix[0].verifiedArtifacts,
    0,
    'src/out.json 不能冒充根目录 out.json'
  );
});

test('计划标准只接受整体结果时，点名 npm test 仍能记录并取得失败数进展', () => {
  const report = testReport({
    roundId: 'r-plan',
    verification: {
      verified: false,
      reasons: [],
      changedFiles: 2,
      changedPaths: ['src/f003.js', 'src/f004.js'],
      checks: {
        compile: { status: 'skipped' },
        run: { status: 'skipped' },
        tests: {
          status: 'failed',
          exitCode: 1,
          command: 'npm test'
        },
        diagnostics: { status: 'skipped', errors: 0, warnings: 0 },
        changedFiles: ['src/f003.js', 'src/f004.js']
      }
    },
    results: [{
      stepId: 'full-test',
      tool: 'shell.run',
      status: 'failed',
      args: { command: 'npm test' },
      result: { exitCode: 1, stdout: 'ℹ tests 1280\nℹ fail 312' }
    }]
  });
  const contract = {
    goalId: 'g',
    workId: 't',
    originalRequest: '每完成一组先独立运行 npm test，再运行 checkpoint',
    goalVersion: 1,
    status: 'ACTIVE',
    dimensions: [],
    assumptions: [],
    openQuestions: [],
    blockingRisks: [],
    createdAt: 1,
    updatedAt: 1,
    criteria: [{
      criterionId: 'plan',
      goalId: 'g',
      goalVersion: 1,
      description: '每回合最多完成 2 个模块；每组先独立运行 npm test，再运行 checkpoint',
      source: 'USER_EXPLICIT',
      priority: 'MUST',
      verificationMethod: '真实测试/运行证据',
      acceptanceThreshold: '全部通过',
      status: 'UNMET',
      evidenceRefs: [],
      // 「测试 + 运行」共同要求会只生成 INTEGRATION_RESULT；项内测试进展
      // 仍必须从描述里的 npm test 读取，不能因此变回 null。
      acceptedEvidenceTypes: ['INTEGRATION_RESULT'],
      updatedAt: 1
    }]
  };
  const links = [{
    evidenceId: 'plan-incomplete',
    workId: 't',
    cycleId: 'c',
    roundId: 'r-plan',
    criterionId: 'plan',
    goalVersion: 1,
    evidenceType: 'INTEGRATION_RESULT',
    source: 'execution_report:r-plan',
    verificationStatus: 'FAILED',
    linkedAt: 1
  }];
  const current = criterionProgressFromEvidence({
    contract,
    links,
    reports: [report],
    currentReport: report
  });
  assert.equal(current[0].failedTests, 312);
  assert.equal(current[0].failedTestsKey, 'full-test:.:npm test');

  const first = detectNoProgress({
    previous: null,
    fingerprint: 'plan-1',
    criterionKey: 'open-plan',
    goalVersion: 1,
    criteria: current
  });
  const improved = criterionProgressFromEvidence({
    contract,
    links,
    reports: [report],
    currentReport: testReport({
      ...report,
      roundId: 'r-plan-2',
      results: [{
        stepId: 'full-test-2',
        tool: 'shell.run',
        status: 'failed',
        args: { command: 'npm test' },
        result: { exitCode: 1, stdout: 'ℹ tests 1280\nℹ fail 308' }
      }]
    })
  });
  const second = detectNoProgress({
    previous: first,
    fingerprint: 'plan-2',
    criterionKey: 'open-plan',
    goalVersion: 1,
    criteria: improved
  });
  assert.equal(second.progressAdvanced, true);
  assert.equal(isNoProgress(second), false);
  assert.match(second.progressSummary ?? '', /测试失败 312→308/);
});

test('三轮同证据：第三轮判空转、带分类，且不再选择继续执行（任务书 M3-2 用例）', () => {
  const first = detectNoProgress({ previous: null, fingerprint: 'F', criterionKey: 'K' });
  const second = detectNoProgress({ previous: first, fingerprint: 'F', criterionKey: 'K' });
  const third = detectNoProgress({ previous: second, fingerprint: 'F', criterionKey: 'K' });
  const partial = fit('PARTIAL', { unverified: 1 });
  assert.equal(isNoProgress(first), false, '第一轮没有可比对象');
  assert.equal(isNoProgress(second), false, '第二轮可能只是重试，不能当空转杀掉');
  assert.equal(isNoProgress(third), true);
  // 「非 EXECUTE」在这套枚举里的意思是：既不 CONTINUE 也不 REPAIR（那两条就是把同一批
  // 调用再跑一遍），更不是 COMPLETE（明知没进展还收尾）。
  const decision = decideCycleAction(input({
    goalFit: partial,
    progress: third,
    noProgressCause: 'repeated_call'
  }));
  assert.equal(decision.decision, 'REPLAN');
  assert.equal(decision.noProgressCause, 'repeated_call', '事件要能说出这一轮为什么被判空转');
  assert.equal(decision.nextAction, 'open_next_round');
  assert.match(decision.reason, /不得重复同样的调用/);
  // 重做计划之后仍然同样的证据 → 不再给第三次机会，停下等人。
  const fourth = detectNoProgress({ previous: third, fingerprint: 'F', criterionKey: 'K' });
  const waited = decideCycleAction(input({
    goalFit: partial,
    progress: fourth,
    noProgressCause: 'repeated_call'
  }));
  assert.equal(waited.decision, 'WAIT_USER');
  assert.equal(waited.nextAction, 'stop_and_wait');
  assert.equal(waited.requiresUser, true);
  assert.match(waited.reason, /重做计划后仍未出现新事实/);
});

test('正常推进不误伤：证据换了、标准集合缩了都不判空转', () => {
  const first = detectNoProgress({ previous: null, fingerprint: 'A', criterionKey: 'K-open-both' });
  const second = detectNoProgress({ previous: first, fingerprint: 'B', criterionKey: 'K-open-both' });
  const third = detectNoProgress({ previous: second, fingerprint: 'C', criterionKey: 'K-one-left' });
  // 三轮各做掉一条标准：未满足集合每轮都在变，即使证据指纹完全不同也不该被杀。
  assert.equal(isNoProgress(third), false);
  assert.equal(third.noProgressStreak, 0);
  const done = decideCycleAction(input({ progress: third }));
  assert.equal(done.decision, 'COMPLETE');
  assert.equal(done.noProgressCause, null, '没有命中空转判定就不写分类');
});

test('缺权限的空转不给自动重规划：重试不会让授权出现', () => {
  const progress = { fingerprint: 'f1', repeated: 2, criterionStalled: false, noProgressStreak: 1 };
  const partial = fit('PARTIAL', { unverified: 1 });
  const out = decideCycleAction(input({
    goalFit: partial,
    progress,
    noProgressCause: 'missing_permission'
  }));
  assert.equal(out.decision, 'WAIT_USER');
  assert.equal(out.noProgressCause, 'missing_permission');
  assert.match(out.reason, /只有用户能解除/);
  // 预算见底时的空转轮也不能「再开一轮」：落点必须是判耗尽，不是继续跑。
  const broke = decideCycleAction(input({
    goalFit: partial,
    progress,
    noProgressCause: 'needs_tool_change',
    budget: { atMaxRounds: true }
  }));
  assert.equal(broke.nextAction, 'pause_budget');
  assert.equal(broke.noProgressCause, 'needs_tool_change');
});

test('空转分类只从结构化事实推导，不看模型自述', () => {
  const facts = { errorCodes: [], steps: 2, evidence: 1, repeatedCommands: 0 };
  // 被授权/审批挡下排第一：改计划不会让许可出现，分类错就会白重规划一轮。
  assert.equal(deriveNoProgressCause({ ...facts, errorCodes: ['STEP_REJECTED'], repeatedCommands: 2 }), 'missing_permission');
  assert.equal(deriveNoProgressCause({ ...facts, errorCodes: ['GRANT_INVALID', 'COMMAND_FAILED'] }), 'missing_permission');
  // 什么都没执行、什么都没采到 → 缺的是上下文。
  assert.equal(deriveNoProgressCause({ ...facts, steps: 0, evidence: 0 }), 'missing_context');
  // 工具本身不支持 → 换手段，不是改实现。
  assert.equal(deriveNoProgressCause({ ...facts, errorCodes: ['UNSUPPORTED_PLATFORM'] }), 'needs_tool_change');
  // 同命令同退出码 → 重复调用。
  assert.equal(deriveNoProgressCause({ ...facts, repeatedCommands: 2 }), 'repeated_call');
  // COMMAND_FAILED / TEST_FAILED 是本轮要修的东西本身，不能算「工具不行」。
  assert.equal(deriveNoProgressCause({ ...facts, errorCodes: ['COMMAND_FAILED'] }), 'missing_context');
  // 带后缀的原始 code 不在这里归一：`COMMAND_FAILED: 命令退出码 3` 认不出来，
  // 冒号前截取只在 orchestrator 那一处做（诊断与分类共用同一份 errorCodes）。
  assert.equal(deriveNoProgressCause({ ...facts, errorCodes: ['GRANT_INVALID: 未授权工具'] }), 'missing_context');
});

test('阈值来源：环境变量 > 配置文件 > 默认；脏值不会静默关掉判定', () => {
  assert.deepEqual(resolveNoProgressLimits({}), { repeatLimit: 2, criteriaLimit: 2 });
  assert.deepEqual(resolveNoProgressLimits({ config: { repeatLimit: 4 } }), { repeatLimit: 4, criteriaLimit: 2 });
  assert.deepEqual(resolveNoProgressLimits({ env: '5', config: { repeatLimit: 4 } }), { repeatLimit: 5, criteriaLimit: 5 });
  assert.deepEqual(resolveNoProgressLimits({ env: '3,7' }), { repeatLimit: 3, criteriaLimit: 7 });
  for (const dirty of ['', 'abc', '0', '-1', '0,9', '1,2,3', 'null', '2.5']) {
    assert.deepEqual(
      resolveNoProgressLimits({ env: dirty, config: { repeatLimit: 6 } }),
      { repeatLimit: 6, criteriaLimit: 2 },
      `「${dirty}」退回配置文件那一档，不能被读成「永远判空转」或「永远不判」`
    );
  }
  assert.deepEqual(cycleNoProgressLimits({ repeatLimit: 0, criteriaLimit: 'x' }), { repeatLimit: 2, criteriaLimit: 2 });
  assert.deepEqual(cycleNoProgressLimits(null), { repeatLimit: 2, criteriaLimit: 2 });
});

test('阈值调大即等效关闭（M3-2 回退路径，不需要删判定分支）', () => {
  const first = detectNoProgress({ previous: null, fingerprint: 'F', criterionKey: 'K', repeatLimit: 9, criteriaLimit: 9 });
  const second = detectNoProgress({ previous: first, fingerprint: 'F', criterionKey: 'K', repeatLimit: 9, criteriaLimit: 9 });
  const third = detectNoProgress({ previous: second, fingerprint: 'F', criterionKey: 'K', repeatLimit: 9, criteriaLimit: 9 });
  assert.equal(isNoProgress(third), false);
  assert.equal(third.noProgressStreak, 0);
  // 同一份进展在默认阈值下是空转：差别只在阈值，不在调用点各自加条件。
  assert.equal(isNoProgress({ ...third, repeatLimit: 2, criterionStalled: true }), true);
  const done = decideCycleAction(input({ progress: third, noProgressCause: 'repeated_call' }));
  assert.equal(done.decision, 'COMPLETE');
  assert.equal(done.noProgressCause, null);
});

test('诊断从结构化事实推导，不读模型自述', () => {
  assert.equal(
    deriveCycleDiagnosis({
      goalFit: fit('MET'), uncoveredCriteria: 0, verification: null,
      reportStatus: 'completed', failedSteps: 0, errorCodes: ['MODEL_UNAVAILABLE'], reviewIssues: 0
    }),
    'environment'
  );
  assert.equal(
    deriveCycleDiagnosis({
      goalFit: fit('GAP', { unmet: 1 }), uncoveredCriteria: 2, verification: null,
      reportStatus: 'completed', failedSteps: 0, errorCodes: [], reviewIssues: 0
    }),
    'task_plan',
    '计划没覆盖到标准时先回规划，不在实现层空修'
  );
  assert.equal(
    deriveCycleDiagnosis({
      goalFit: fit('MET'), uncoveredCriteria: 0,
      verification: { compile: 'passed', tests: 'failed' },
      reportStatus: 'completed', failedSteps: 0, errorCodes: [], reviewIssues: 0
    }),
    'implementation'
  );
  assert.equal(
    deriveCycleDiagnosis({
      goalFit: fit('MET'), uncoveredCriteria: 0, verification: { compile: 'passed' },
      reportStatus: 'cancelled', failedSteps: 0, errorCodes: [], reviewIssues: 0
    }),
    'none',
    '用户取消不是缺陷'
  );
  assert.equal(
    deriveCycleDiagnosis({
      goalFit: fit('MET', { unverified: 1, evidenceCompleteness: 0.5 }), uncoveredCriteria: 0,
      verification: null, reportStatus: 'completed', failedSteps: 0, errorCodes: [], reviewIssues: 0
    }),
    'analysis'
  );
});

test('TOOL_ERROR 兜底不再归为环境故障：EEXIST 修复轮开得出来', () => {
  // 2026-11-29 run5 normal 真机：fs.writeFile 落在已有文件吃 EEXIST，errorCode() 的
  // 未识别兜底 TOOL_ERROR 被当成「宿主/通道不满足」，决策连续 WAIT_USER「执行通道或
  // 模型源不满足」——「继续修复」收下后第 3 轮开不出来，而且理由把可修复的参数问题
  // 说成配置问题。未识别的工具失败应归实现层（换参数就能修）；真正的通道/源故障
  // 各有专名 code（PLUGIN/ADAPTER/MODEL/SESSION_UNAVAILABLE），不受影响。
  assert.equal(
    deriveCycleDiagnosis({
      goalFit: fit('MET'), uncoveredCriteria: 0, verification: null,
      reportStatus: 'failed', failedSteps: 1, errorCodes: ['TOOL_ERROR'], reviewIssues: 0
    }),
    'implementation',
    'TOOL_ERROR 是未识别兜底，落实现层修复，不落 environment'
  );
  const out = decideCycleAction(input({
    diagnosis: 'implementation',
    delivery: { ...DONE_DELIVERY, verification: 'FAILED' }
  }));
  assert.equal(out.decision, 'REPAIR');
  assert.equal(out.nextAction, 'open_next_round');
  assert.doesNotMatch(out.reason, /执行通道或模型源不满足/);
});

// --- 投影层：判定句是界面唯一可读的那份说法 ------------------------------------------

test('判定句：只认带落点的循环判定，取最近一条', async () => {
  const { cycleDecisionText, latestCycleDecision } = await import('../out-test/shared/goal-driven-cycle.js');
  const decisions = [
    // 评审处置也是一条 decision：没有 nextAction 就不是周期判定，不能顶替显示。
    { decisionId: 'd0', workId: 'w', cycleId: 'c', decisionType: 'accepted', decision: 'accepted', rationale: '并入修复', nextAction: undefined, eventAt: 30 },
    { decisionId: 'd1', workId: 'w', cycleId: 'c', decisionType: 'REPAIR', decision: 'REPAIR', rationale: '验证未通过', nextAction: 'open_next_round', eventAt: 10 },
    { decisionId: 'd2', workId: 'w', cycleId: 'c', decisionType: 'COMPLETE', decision: 'COMPLETE', rationale: '目标标准已满足', nextAction: 'finish_completed', eventAt: 20 }
  ];
  assert.equal(latestCycleDecision(decisions)?.decisionId, 'd2');
  assert.equal(cycleDecisionText(latestCycleDecision(decisions)),
    '最近一次周期判定：本轮已完成 · 按完成收尾｜目标标准已满足');
  assert.doesNotMatch(cycleDecisionText(latestCycleDecision(decisions)), /COMPLETE|finish_completed/);
  assert.equal(cycleDecisionText(latestCycleDecision([decisions[0]])), '', '处置决定不能显示成周期判定');
  assert.equal(cycleDecisionText(null), '');
  assert.ok(cycleDecisionText({ ...decisions[2], nextAction: 'action_not_in_enum' })
    .includes('action_not_in_enum'), '枚举新增成员时界面要暴露原始值，不能显示成空白');
});

test('判定句与事件投影带上项内进展，界面不用自己重算', async () => {
  const { cycleDecisionText, projectDecisionsFromEvents } = await import('../out-test/shared/goal-driven-cycle.js');
  const progress = detectNoProgress({
    previous: detectNoProgress({
      previous: null,
      fingerprint: 'F',
      criterionKey: 'K',
      goalVersion: 1,
      criteria: [criterionValue({ failedTests: 8 })]
    }),
    fingerprint: 'F',
    criterionKey: 'K',
    goalVersion: 1,
    criteria: [criterionValue({ failedTests: 3 })]
  });
  const decisions = projectDecisionsFromEvents({
    workId: 'w',
    cycleId: 'c',
    events: [{
      type: 'cycle.decision.created',
      at: 10,
      taskId: 'w',
      workId: 'w',
      cycleId: 'c',
      roundId: 'r2',
      decisionType: 'REPAIR',
      reason: '测试仍在失败',
      evidenceRefs: [],
      nextAction: 'open_next_round',
      requiresUser: false,
      targetStage: 'IMPLEMENTATION',
      diagnosis: 'implementation',
      progress,
      noProgressCause: null,
      goalFit: null,
      budget: {
        atMaxRounds: false,
        exceeded: [],
        unknowns: [],
        roundUsed: 2,
        roundLimit: 10
      }
    }]
  });
  assert.match(cycleDecisionText(decisions[0]), /进展：测试全绿：测试失败 8→3/);
});

// --- 源码守卫：双轨必须真的并成一套，光看函数测试证明不了调用点 ---------------------

test('守卫：简化版四出口已删除', () => {
  const gdc = readFileSync(new URL('../src/shared/goal-driven-cycle.ts', import.meta.url), 'utf8');
  assert.ok(!gdc.includes('export function decideNextEngineeringAction'), '四出口简化版仍在，双轨没消灭');
  const orch = readFileSync(new URL('../src/main/orchestrator.ts', import.meta.url), 'utf8');
  assert.ok(!orch.includes('decideNextEngineeringAction'), 'orchestrator 还在用旧出口');
});

test('守卫：orchestrator 只有一个判定出口并按 nextAction 落行为', () => {
  const orch = readFileSync(new URL('../src/main/orchestrator.ts', import.meta.url), 'utf8');
  assert.ok(orch.includes('decideCycleAction('), 'orchestrator 没有改调 decideCycleAction');
  assert.ok(!orch.includes('emitCycleDecision'), '裸枚举手写映射的 emitCycleDecision 还在');
  assert.ok(orch.includes('this.decideAndEmit('), '判定与落事件没有走同一处');
  assert.ok(/nextAction === 'finish_completed'/.test(orch), '收尾行为没有按决策落点分支');
  assert.ok(/nextAction === 'pause_budget'/.test(orch), '预算行为没有按决策落点分支');
  assert.ok(/nextAction === 'stop_and_wait'/.test(orch), '等待行为没有按决策落点分支');
  assert.ok(!/const actualDecision =/.test(orch), '决策标签的本地三元映射还在');
});

test('守卫：决策事件带 CycleDecisionResult 全字段', () => {
  const contracts = readFileSync(new URL('../src/shared/contracts.ts', import.meta.url), 'utf8');
  const block = contracts.slice(
    contracts.indexOf("type: 'cycle.decision.created'"),
    contracts.indexOf("type: 'cycle.decision.created'") + 1600
  );
  for (const field of ['roundId', 'decisionType', 'reason', 'evidenceRefs', 'nextAction', 'requiresUser', 'targetStage', 'diagnosis', 'progress', 'goalFit', 'budget']) {
    assert.ok(block.includes(`${field}:`), `cycle.decision.created 少了 ${field}`);
  }
  // 枚举与纯函数同源，不再在事件契约里另列一份。
  assert.ok(block.includes('CycleDecisionType'), 'decisionType 仍是手抄枚举');
  const orch = readFileSync(new URL('../src/main/orchestrator.ts', import.meta.url), 'utf8');
  assert.ok(orch.includes('nextAction: decision.nextAction'), '事件没有记判定给出的落点');
  assert.ok(orch.includes('progress: input.progress'), '事件没有记进展计数');
});

test('守卫：反空转真的接进了执行层（阈值、分类、指令三处都不留第二套口径）', () => {
  const orch = readFileSync(new URL('../src/main/orchestrator.ts', import.meta.url), 'utf8');
  assert.ok(
    /detectNoProgress\(\{[\s\S]{0,400}repeatLimit: limits\.repeatLimit/.test(orch),
    '阈值没有传进 detectNoProgress——配置化就只剩一个没人读的常量'
  );
  assert.match(
    orch,
    /verifiedChangedPaths:\s*report\.verification\?\.verified === true[\s\S]{0,120}changedPaths/,
    '验证通过的新增改动路径没有接进进展判定，逐模块长任务仍会被误停'
  );
  assert.ok(orch.includes('deriveNoProgressCause({'), '空转分类没有从两轮报告的硬事实推导');
  // 截取冒号前的 code 只准有一处：诊断与分类共用同一份 errorCodes，各截一次迟早不一致。
  assert.equal((orch.match(/code\.split\(':'\)\[0\]/g) ?? []).length, 1, '归一化错误码的地方不止一处');
  assert.match(orch, /deriveNoProgressCause\(\{[\s\S]{0,240}errorCodes,/, '分类没有复用归一化后的错误码');
  assert.ok(orch.includes('noProgressCause: decision.noProgressCause'), '事件记的不是判定真正用上的分类');
  assert.match(
    orch,
    /lastCycleProgress\(priorEvents, taskId, goalVersion\)/,
    '读取上一轮进展没有按当前目标版本隔离'
  );
  assert.match(
    orch,
    /goalVersion === 1 && event\.progress\.goalVersion === undefined/,
    '旧事件兼容没有限定在 v1，v2 可能继承旧版停滞计数'
  );
  // 原生主链不再拼「下一轮计划请求」；空转分类只通过事件与统一决策生效。
  // 旧提示词注入删除后，禁止它从 protocol 回落。
  assert.doesNotMatch(orch, /buildReportPrompt|idleSection/, '空转仍在往旧计划提示里拼指令');
  // 下一轮的定位写死成「修复」时，REPLAN 轮在界面上会显示成修 bug，和事件里的决策对不上。
  assert.ok(!orch.includes('GDC 下一轮=repair'), '下一轮的定位仍写死为修复');
  assert.ok(!orch.includes("'修复轮重新规划'"), '阶段提示仍写死为修复轮');

  const contracts = readFileSync(new URL('../src/shared/contracts.ts', import.meta.url), 'utf8');
  const block = contracts.slice(contracts.indexOf("type: 'cycle.decision.created'"));
  assert.ok(block.slice(0, 1800).includes('noProgressCause:'), 'cycle.decision.created 少了空转分类字段');

  // 阈值来源只有一处解析：调用点各写各的 `?? 2` 会让「配置了但没生效」查不出来。
  const shared = readFileSync(new URL('../src/shared/cycle-decision.ts', import.meta.url), 'utf8');
  assert.ok(shared.includes('export function resolveNoProgressLimits'), '阈值优先级没有放在纯函数侧');
  const main = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');
  assert.ok(main.includes('noProgressLimits: () => resolveNoProgressLimits('), '宿主没有把阈值接进编排器');
});

test('守卫：详情入口能看到判定落点，且说法只有一个来源（渲染层无测试框架，按源码核对）', () => {
  const shared = readFileSync(new URL('../src/shared/cycle-decision.ts', import.meta.url), 'utf8');
  const gdc = readFileSync(new URL('../src/shared/goal-driven-cycle.ts', import.meta.url), 'utf8');
  assert.ok(shared.includes('export const CYCLE_NEXT_ACTION_TEXT'), '落点的中文说法没有放在纯函数侧');
  assert.ok(gdc.includes('export function cycleDecisionText'), '判定句没有由投影层给出');

  const panel = readFileSync(
    new URL('../src/renderer/src/components/CollaborationResultPanel.tsx', import.meta.url),
    'utf8'
  );
  const card = readFileSync(
    new URL('../src/renderer/src/components/engineering/GoalContractCard.tsx', import.meta.url),
    'utf8'
  );
  for (const [name, source] of [['结果面板', panel], ['目标契约卡', card]]) {
    assert.ok(source.includes('cycleDecisionText('), `${name}没有用投影层那句判定`);
    // 组件里再列一份映射表：枚举加了成员时只有一处会更新，另一处静默显示原始英文。
    assert.ok(!source.includes('finish_completed:'), `${name}自己抄了一份落点说法`);
  }
  // 工程任务的判定只能在目标契约卡上看到——结果面板挂在会话视图里。
  assert.ok(card.includes('latestCycleDecision'), '目标契约卡没有「最近一次周期判定」入口');
});

test('没有已确认目标时，可补跑过期证据，用户暂停和预算优先', () => {
  const stale = input({
    goalStatus: undefined,
    goalFit: null,
    delivery: { ...DONE_DELIVERY, verification: 'PARTIAL', goal: 'UNKNOWN' },
    gates: { staleVerificationReasons: ['运行证据已过期'] }
  });
  const decision = decideCycleAction(stale);
  assert.equal(decision.decision, 'REPAIR');
  assert.equal(decision.nextAction, 'open_next_round');
  assert.match(decision.reason, /补跑过期检查/);
  assert.equal(decideCycleAction({ ...stale, budget: { atMaxRounds: true } }).nextAction, 'pause_budget');
});
