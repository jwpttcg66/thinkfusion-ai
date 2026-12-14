/**
 * 故障分流与可恢复落点。
 *
 * 旧版本还夹带「整份计划判废后自纠」「executeApprovedPlan 的 catch」这些
 * 正文协议执行链的断言。那条链已经删除，这里只保留仍然成立的边界：
 * - 通道停住/超时/源关闭/计划不可用要停在可恢复侧，不能一律 failed；
 * - 用户正在暂停/取消时，后续异常不能顶掉用户选的结局；
 * - fail() 是唯一分类落点，落点写不进去时状态与事件不许对不上；
 * - 评审期间取消，审核信号必须被 abort，收尾不能把已取消任务推回等待态。
 *
 * Run: npm run test:task-fault
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  PlanUnusableError,
  classifyFault,
  describeIgnoredAnnotations,
  isChannelRetryableFault,
  isContextLimitError,
  stopIntent
} from '../out-test/shared/task-fault.js';
import { buildTaskConversation } from '../out-test/shared/task-conversation.js';
import { AgentStore } from '../out-test/main/store.js';
import { TaskManager } from '../out-test/main/task-manager.js';
import { AgentOrchestrator } from '../out-test/main/orchestrator.js';
import { ProviderError } from '../out-test/main/providers/types.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(path.join(ROOT, rel), 'utf8');

const TASK = 'task-fault';
const ROUND = 'round-1';

test('通道停住不落终态：模型无输出停在可恢复那侧', () => {
  const verdict = classifyFault(new Error('模型连续 120 秒没有输出，已停止。请重试或换模型。'));
  assert.equal(verdict.kind, 'channel_stall');
  assert.equal(verdict.status, 'interrupted');
  assert.match(verdict.howBack, /继续任务/);
});

test('通道超时与网络断同样停在「已中断」', () => {
  for (const message of ['请求超时', 'fetch failed', 'socket hang up', 'read ECONNRESET', 'terminated']) {
    const verdict = classifyFault(new Error(message));
    assert.equal(verdict.kind, 'channel_timeout', message);
    assert.equal(verdict.status, 'interrupted', message);
    assert.equal(isChannelRetryableFault(new Error(message)), true, message);
  }
});

test('「连不上」是通道没接上，不是任务失败', () => {
  const live = [
    '主导模型五段汇总失败：连不上 https://api.scnet.cn/api/llm/v1',
    '连不上 Ollama（http://127.0.0.1:11434）。确认 ollama serve 在运行'
  ];
  for (const message of live) {
    const verdict = classifyFault(new Error(message));
    assert.equal(verdict.kind, 'channel_timeout', message);
    assert.equal(verdict.status, 'interrupted', message);
  }
  const openai = read('src/main/providers/openai-compatible.ts');
  const ollama = read('src/main/providers/ollama.ts');
  assert.match(openai, /连不上 \$\{this\.baseUrl\}/);
  assert.match(ollama, /连不上 Ollama（\$\{this\.baseUrl\}）/);
});

test('会话上下文已满不是任务失败：它要的是一条新会话', () => {
  const verdict = classifyFault(new Error('ChatGPT 这条会话的上下文已满，自动开新会话也没成功（站点拒绝新建）。'));
  assert.equal(verdict.kind, 'channel_context_full');
  assert.equal(verdict.status, 'interrupted');
  assert.match(verdict.howBack, /检查点/);
});

test('网页源没打开停在「受阻」：要的是拨开关，不是重新提问', () => {
  for (const message of ['ChatGPT 还没启用，先在设置里打开', '网页源已关闭，这条追问接不回原会话。']) {
    const verdict = classifyFault(new Error(message));
    assert.equal(verdict.kind, 'source_disabled', message);
    assert.equal(verdict.status, 'blocked', message);
    assert.match(verdict.howBack, /设置/);
  }
  const main = read('src/main/index.ts');
  assert.match(main, /throw new Error\(`\$\{source\.label\} 还没启用，先在设置里打开`\)/);
  const driver = read('src/main/adapters/browser/page-driver.ts');
  assert.match(driver, /if \(closed\) throw new Error\(closed\);/);
});

test('来源限流/不可用停在可恢复侧，不把任务判死', () => {
  const unavailable = [
    new ProviderError('busy', '上游拒绝，原因没写状态码', 'cloud:test'),
    new ProviderError('busy', '云端限流（429）：rate limit', 'cloud:test'),
    new ProviderError('unavailable', '来源暂时不可用', 'cloud:test'),
    new ProviderError('unavailable', '云端服务错误 503：busy', 'cloud:test'),
    new Error('HTTP 503 Service Unavailable'),
    new Error('rate limit exceeded')
  ];
  for (const error of unavailable) {
    const verdict = classifyFault(error);
    assert.equal(verdict.kind, 'source_unavailable', error.message);
    assert.equal(verdict.status, 'blocked', error.message);
    assert.match(verdict.howBack, /继续任务/);
  }

  const network = classifyFault(new ProviderError('unavailable', '连不上 https://api.example.test', 'cloud:test'));
  assert.equal(network.kind, 'channel_timeout');
  assert.equal(network.status, 'interrupted');
});

test('计划不能用停在「受阻」，不是判死', () => {
  const verdict = classifyFault(new PlanUnusableError('计划校验失败：steps.0：Unrecognized key(s) in object'));
  assert.equal(verdict.kind, 'plan_unusable');
  assert.equal(verdict.status, 'blocked');
});

test('与通道无关的异常照旧判失败', () => {
  const verdict = classifyFault(new Error('工作区目录不存在，无法授权执行'));
  assert.equal(verdict.kind, 'task_fault');
  assert.equal(verdict.status, 'failed');
});

test('用户正在暂停/取消时，异常不许顶掉用户选的结局', () => {
  // 取消请求没有 Runtime 回执时只能算“停止未确认”，异常落可恢复中断态；
  // 只有 cancel() 拿到确认后才能写终态 cancelled。
  assert.equal(stopIntent('cancelling'), 'interrupted');
  assert.equal(stopIntent('cancel_requested'), 'interrupted');
  assert.equal(stopIntent('pausing'), 'paused');
  assert.equal(stopIntent('pause_requested'), 'paused');
  assert.equal(stopIntent('executing'), null);
});

test('说明字段被保留但不会被强制执行，提示必须说出来', () => {
  const text = describeIgnoredAnnotations([
    { id: 'a', tool: 'fs.list', args: { path: '.' }, dependsOn: [], expect: { exitCode: 0 } },
    { id: 'b', tool: 'fs.list', args: { path: '.' }, dependsOn: ['a'] }
  ]);
  assert.ok(text);
  assert.match(text, /dependsOn ×2/);
  assert.match(text, /不会被强制/);
});

test('活动流：异常停住要留下一行「停在哪、怎么回来」', () => {
  const entries = buildTaskConversation([
    { type: 'round.started', at: 10, taskId: TASK, roundId: ROUND, roundNumber: 1, inputType: 'execution_report' },
    {
      type: 'task.fault.stopped',
      at: 11,
      taskId: TASK,
      roundId: ROUND,
      kind: 'channel_stall',
      error: '模型连续 120 秒没有输出，已停止。请重试或换模型。',
      landedStatus: 'interrupted',
      headline: '这一轮模型不再输出，是通道停住了',
      howBack: '不是任务做错了：换模型或等通道恢复后点「继续任务」。'
    }
  ]);
  const note = entries.find(entry => entry.subtype === 'fault');
  assert.ok(note);
  assert.match(note.text, /通道停住了/);
  assert.match(note.text, /停在「interrupted」/);
  assert.match(note.detail, /继续任务/);
});

test('主进程：异常收敛按分类落点，直接写 failed 的地方可数', () => {
  const main = read('src/main/orchestrator.ts');
  const body = main.slice(main.indexOf('  private fail(taskId: string, error: unknown) {'));
  assert.ok(body.length > 200);
  assert.match(body, /classifyFault\(/);
  assert.match(body, /stopIntent\(task\.status\)/);
  assert.match(body, /this\.tasks\.transition\(taskId, landed/);
  assert.match(body, /type: 'task\.fault\.stopped'/);
  assert.match(body, /if \(landed === 'failed'\)/);
  assert.match(body, /连失败落点也没写进去/);
  const direct = [...main.matchAll(/this\.tasks\.transition\((?:task\.taskId|taskId), 'failed'/g)];
  assert.equal(direct.length, 3, `直接写 failed 的地方变成 ${String(direct.length)} 处，逐条核对是否绕开了 classifyFault`);
});

test('主进程：原生循环异常交给 fail() 分类，不再有自己的判死出口', () => {
  const main = read('src/main/orchestrator.ts');
  const start = main.indexOf('private async runNativeRound(');
  assert.ok(start > 0);
  const body = main.slice(start, main.indexOf('\n  private ', start + 10));
  assert.match(body, /runNativeTask\(\{/);
  assert.match(body, /for \(let attempt = 1; ; attempt \+= 1\)/);
  assert.match(body, /isChannelRetryableFault\(error\)/);
  assert.match(main, /CHANNEL_RETRY_LIMIT = 5/);
  assert.match(body, /attempt >= CHANNEL_RETRY_LIMIT/);
  assert.match(body, /自动重连/);
  assert.doesNotMatch(body, /transition\([^)]*'failed'/, '原生轮次里不许直接写终态');
  assert.match(main, /\.catch\(error => this\.fail\((?:taskId|task\.taskId), error\)\)/);
});

test('旧整份计划执行入口已删除', () => {
  const main = read('src/main/orchestrator.ts');
  for (const name of ['executeApprovedPlan', 'dispatchPlan', 'repairPlan', 'driveRound', 'buildReportPrompt']) {
    assert.doesNotMatch(
      main,
      new RegExp(`\\b(?:private\\s+)?(?:async\\s+)?${name}\\s*\\(`),
      `${name}() 仍在 orchestrator 中`
    );
  }
});

test('状态表（真跑）：可恢复落点到得了、也接得回去', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tf-fault-landing-'));
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const tasks = new TaskManager(store, () => {});
  const open = status => {
    const task = tasks.create({ prompt: '落点', permissionPreset: 'read-only', workspaceRoot: dir });
    tasks.transition(task.taskId, 'planning');
    tasks.transition(task.taskId, status);
    return task.taskId;
  };
  for (const from of ['blocked', 'budget_exhausted']) {
    const taskId = open(from);
    assert.doesNotThrow(() => tasks.transition(taskId, 'interrupted'), `${from} → interrupted 不可达`);
    assert.doesNotThrow(() => tasks.transition(taskId, 'budget_exhausted'), `${from} 中断后回不到预算落点`);
  }
  const parked = tasks.create({ prompt: '收口', permissionPreset: 'read-only', workspaceRoot: dir });
  for (const step of ['planning', 'plan_ready', 'awaiting_approval', 'executing', 'verifying', 'report_pending', 'awaiting_next_round']) {
    tasks.transition(parked.taskId, step);
  }
  assert.doesNotThrow(() => tasks.transition(parked.taskId, 'completed'));
});

test('真跑 fail()：受阻/超预算遇上通道故障只留 fault，不发终态', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tf-fault-fail-'));
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const emit = event => {
    events.push(event);
    if (event.taskId) store.appendEvent({ ...event, eventId: `ev_${String(events.length)}`, runId: event.taskId });
  };
  const tasks = new TaskManager(store, emit);
  const orch = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => ({ cancelWait: () => {} }),
    emit,
    dbPath: () => path.join(dir, 'journal.json')
  });
  const park = async status => {
    const task = tasks.create({ prompt: '在途故障', permissionPreset: 'read-only', workspaceRoot: dir });
    tasks.transition(task.taskId, 'planning');
    tasks.transition(task.taskId, status);
    events.length = 0;
    await orch.fail(task.taskId, new Error('主导模型五段汇总失败：连不上 https://api.scnet.cn/api/llm/v1'));
    return task.taskId;
  };
  for (const status of ['blocked', 'budget_exhausted']) {
    const taskId = await park(status);
    assert.equal(tasks.get(taskId).status, 'interrupted');
    assert.equal(events.filter(event => event.type === 'task.failed').length, 0);
    assert.ok(events.find(event => event.type === 'task.fault.stopped'));
  }
  const doomed = tasks.create({ prompt: '真失败', permissionPreset: 'read-only', workspaceRoot: dir });
  tasks.transition(doomed.taskId, 'planning');
  events.length = 0;
  await orch.fail(doomed.taskId, new Error('本地状态与完成声明不一致'));
  assert.equal(tasks.get(doomed.taskId).status, 'failed');
  assert.equal(events.filter(event => event.type === 'task.failed').length, 1);
});

test('用户取消执行后审核时，审核信号必须被 abort，收尾不再改写状态', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tf-fault-review-cancel-'));
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const emit = event => {
    events.push(event);
    if (event.taskId) store.appendEvent({ ...event, eventId: `ev_${String(events.length)}`, runId: event.taskId });
  };
  const tasks = new TaskManager(store, emit);
  let reviewSignal = null;
  const orch = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => ({ cancelWait: () => {} }),
    emit,
    dbPath: () => path.join(dir, 'journal.json'),
    review: async (_report, _plan, _task, signal) => {
      reviewSignal = signal;
      return new Promise(resolve => {
        signal?.addEventListener('abort', () => resolve({
          reviewer: '本机规则',
          backend: 'rules',
          verdict: '审核已取消',
          issues: [],
          needsFix: false,
          modelReview: { model: false, reason: '任务已取消', factors: [] },
          at: Date.now()
        }), { once: true });
      });
    }
  });
  const task = tasks.create({ prompt: '取消审核', permissionPreset: 'read-only', workspaceRoot: dir });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'executing');
  const round = tasks.createRound({ taskId: task.taskId, inputType: 'user_prompt', requestText: 'x' });
  const results = [{
    call: {
      taskId: task.taskId,
      runId: task.taskId,
      roundId: round.roundId,
      callId: 'call-1',
      sourceType: 'cloud',
      tool: 'fs.readFile',
      args: { path: 'README.md' },
      requestedAt: Date.now()
    },
    status: 'completed',
    verified: true,
    durationMs: 1,
    result: { path: 'README.md', content: '# x', sha256: 'a'.repeat(64) }
  }];
  const closing = orch.finishNativeExecution(task.taskId, round.roundId, results);
  await new Promise(resolve => setImmediate(resolve));
  await orch.cancel(task.taskId);
  await closing;
  assert.ok(reviewSignal, '编排器必须把取消信号传给审核依赖');
  assert.equal(reviewSignal.aborted, true);
  assert.equal(tasks.get(task.taskId).status, 'cancelled');
});

test('取消已送达但未确认停止：停在可恢复中断态，不冒充已取消', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tf-fault-cancel-unconfirmed-'));
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const emit = event => {
    events.push(event);
    if (event.taskId) store.appendEvent({ ...event, eventId: `ev_${String(events.length)}`, runId: event.taskId });
  };
  const tasks = new TaskManager(store, emit);
  const orch = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => ({ cancelWait: () => {} }),
    emit,
    dbPath: () => path.join(dir, 'journal.json'),
    cancelPlan: async () => ({ sent: true, confirmed: false })
  });
  const task = tasks.create({ prompt: '取消未确认', permissionPreset: 'read-only', workspaceRoot: dir });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'executing');
  tasks.createRound({ taskId: task.taskId, inputType: 'user_prompt', requestText: 'x' });

  await orch.cancel(task.taskId);

  const stopped = tasks.get(task.taskId);
  assert.equal(stopped.status, 'interrupted');
  assert.equal(stopped.resumeStatus, 'executing');
  assert.match(stopped.error, /取消未确认/);
  assert.equal(events.filter(event => event.type === 'task.cancelled').length, 0);
  assert.ok(events.some(event =>
    event.type === 'context.checkpoint.paused'
    && event.reason === 'cancel'
    && event.taskId === task.taskId
  ));
});

test('取消已确认停止：仍按用户选择落 cancelled', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tf-fault-cancel-confirmed-'));
  const store = new AgentStore(path.join(dir, 'agent-store.json'));
  const events = [];
  const emit = event => {
    events.push(event);
    if (event.taskId) store.appendEvent({ ...event, eventId: `ev_${String(events.length)}`, runId: event.taskId });
  };
  const tasks = new TaskManager(store, emit);
  const orch = new AgentOrchestrator({
    tasks,
    store,
    adapter: () => ({ cancelWait: () => {} }),
    emit,
    dbPath: () => path.join(dir, 'journal.json'),
    cancelPlan: async () => ({ sent: true, confirmed: true })
  });
  const task = tasks.create({ prompt: '取消确认', permissionPreset: 'read-only', workspaceRoot: dir });
  tasks.transition(task.taskId, 'planning');
  tasks.transition(task.taskId, 'executing');
  tasks.createRound({ taskId: task.taskId, inputType: 'user_prompt', requestText: 'x' });

  await orch.cancel(task.taskId);

  assert.equal(tasks.get(task.taskId).status, 'cancelled');
  assert.equal(events.filter(event => event.type === 'task.cancelled').length, 1);
});

test('存储：解释停止原因的事件不被 800 条窗口挤掉', () => {
  const main = read('src/main/store.ts');
  const region = main.slice(main.indexOf('const KEEP_FOREVER'), main.indexOf(']);', main.indexOf('const KEEP_FOREVER')));
  for (const type of ['task.fault.stopped', 'task.round.await_user', 'task.round.user_continue', 'task.auto_continue.updated']) {
    assert.ok(region.includes(`'${type}'`), `${type} 不在常驻名单里`);
  }
});

test('收口出口：三个收尾动作共用一份允许状态', () => {
  const shared = read('src/shared/task-continue.ts');
  assert.match(shared, /export const DELIVERY_CLOSE_STATUSES[^=]*= \['report_pending', 'awaiting_next_round'\]/);
  const main = read('src/main/orchestrator.ts');
  assert.equal(main.match(/isDeliveryCloseAllowed\(task\.status\)/g)?.length, 3);
  assert.equal(main.match(/task\.status !== 'report_pending'/g)?.length ?? 0, 0);
});


test('远端上下文超限原文按可恢复的「上下文满」处理，不判成任务失败', () => {
  const remote = new Error('云端说请求有问题（400）：{"error":{"message":"Your request resulted in more tokens than this model\'s maximum context length allows. Please reduce the length of the messages or run compaction."}}');
  assert.equal(isContextLimitError(remote), true);
  const verdict = classifyFault(remote);
  assert.equal(verdict.kind, 'channel_context_full');
  assert.equal(verdict.status, 'interrupted');
  assert.match(verdict.howBack, /同一条任务|不新建对话/);
  assert.equal(isContextLimitError(new Error('ENOENT: 文件不存在')), false);
});
