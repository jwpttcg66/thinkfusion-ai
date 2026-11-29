/** 云端/本地 Provider 规划适配器：不依赖网页登录。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ProviderPlanningAdapter } from '../out-test/main/execution/provider-planning-adapter.js';
import { ProviderBackedSubAgent } from '../out-test/main/execution/provider-sub-agent.js';

function agent(available = true) {
  return {
    id: 'cloud', label: 'Cloud', sourceType: 'cloud', provider: { id: 'cloud' },
    health: async () => ({ available, detail: available ? undefined : 'no key' }),
    ask: async () => ({ text: '{"type":"plan"}' }),
    cancel: () => {}
  };
}

test('Provider 规划：status 可用；send/wait 返回计划文本', async () => {
  const adapter = new ProviderPlanningAdapter(agent());
  const status = await adapter.getStatus();
  assert.equal(status.loggedIn, true);
  assert.equal(status.pageReady, true);
  const sent = await adapter.sendMessage('plan this', 'r1');
  assert.equal(sent.submitted, true);
  const text = await adapter.waitForAnswer('r1', sent.snapshotBefore, 1000);
  assert.match(text, /plan/);
});

test('流式规划即使调用方关闭总超时，适配器自己的总上限仍然生效', { timeout: 1000 }, async () => {
  const stuck = {
    id: 'cloud', label: 'Cloud', sourceType: 'cloud', provider: { id: 'cloud' },
    health: async () => ({ available: true }),
    askStream: async () => new Promise(() => {})
  };
  const adapter = new ProviderPlanningAdapter(stuck, 30);
  const sent = await adapter.sendMessage('plan', 'r1', () => {});
  await assert.rejects(
    () => adapter.waitForAnswer('r1', sent.snapshotBefore, 0),
    /超时/
  );
});

test('流式规划不把每个 chunk 的完整快照都推给界面', async () => {
  const deltas = [];
  const agent = {
    id: 'cloud', label: 'Cloud', sourceType: 'cloud', provider: { id: 'cloud' },
    health: async () => ({ available: true }),
    askStream: async (_task, onDelta) => {
      for (const text of ['a', 'b', 'c', 'd']) onDelta({ text });
      return { text: 'abcd' };
    }
  };
  const adapter = new ProviderPlanningAdapter(agent);
  const sent = await adapter.sendMessage('plan', 'r1', chunk => deltas.push(chunk));
  const text = await adapter.waitForAnswer('r1', sent.snapshotBefore, 1000);
  assert.equal(text, 'abcd');
  assert.ok(deltas.length <= 2, `完整快照最多首包+收尾，实际 ${String(deltas.length)} 条`);
  assert.equal(deltas.at(-1)?.text, 'abcd');
});
test('Provider 规划把外层 requestId 传给流式与非流式调用，取消能落到真实请求', async () => {
  for (const streaming of [false, true]) {
    let seenTask = null;
    let cancelledId = null;
    const agent = {
      id: 'cloud', label: 'Cloud', sourceType: 'cloud', provider: { id: 'cloud' },
      health: async () => ({ available: true }),
      ask: async task => {
        seenTask = task;
        return new Promise(() => {});
      },
      ...(streaming ? {
        askStream: async task => {
          seenTask = task;
          return new Promise(() => {});
        }
      } : {}),
      cancel: requestId => { cancelledId = requestId; }
    };
    const adapter = new ProviderPlanningAdapter(agent);
    await adapter.sendMessage('plan', `outer-${String(streaming)}`, streaming ? () => {} : undefined);
    await new Promise(resolve => setImmediate(resolve));
    adapter.cancelWait(`outer-${String(streaming)}`);
    assert.equal(seenTask?.requestId, `outer-${String(streaming)}`);
    assert.equal(cancelledId, `outer-${String(streaming)}`);
    if (streaming) assert.equal(seenTask?.signal?.aborted, true);
  }
});
test('非流式规划超时也必须取消真实 Provider 请求', async () => {
  let cancelledId = null;
  const agent = {
    id: 'cloud', label: 'Cloud', sourceType: 'cloud', provider: { id: 'cloud' },
    health: async () => ({ available: true }),
    ask: async () => new Promise(() => {}),
    cancel: requestId => { cancelledId = requestId; }
  };
  const adapter = new ProviderPlanningAdapter(agent, 30);
  const sent = await adapter.sendMessage('plan', 'timeout-request');
  await assert.rejects(() => adapter.waitForAnswer('timeout-request', sent.snapshotBefore, 1000), /超时/);
  assert.equal(cancelledId, 'timeout-request');
});
test('ProviderBackedSubAgent 非流式 ask 也响应 AbortSignal', async () => {
  let cancelledId = null;
  const provider = {
    id: 'cloud', label: 'Cloud', type: 'cloud',
    health: async () => ({ available: true }),
    generate: () => new Promise((_resolve, reject) => {
      provider.cancel = requestId => {
        cancelledId = requestId;
        reject(new Error('已取消'));
      };
    }),
    cancel: () => {}
  };
  const agent = new ProviderBackedSubAgent(provider);
  const controller = new AbortController();
  const pending = agent.ask({ question: 'plan', stage: 'initial', requestId: 'signal-request', signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(() => pending, /取消/);
  assert.equal(cancelledId, 'signal-request');
});
test('Provider 不可用时 status 明确', async () => {
  const adapter = new ProviderPlanningAdapter(agent(false));
  const status = await adapter.getStatus();
  assert.equal(status.loggedIn, false);
  assert.match(status.detail, /no key/);
});


test('规划阶段只输出 reasoning 时按硬超时失败，不一直转圈', async () => {
  const stuck = {
    id: 'cloud', label: 'Cloud', sourceType: 'cloud', provider: { id: 'cloud' },
    health: async () => ({ available: true }),
    ask: async () => ({ text: '' }),
    askStream: async (_task, onDelta) => {
      onDelta({ reasoning: '推理'.repeat(5) });
      return new Promise(() => {});
    },
    cancel: () => {}
  };
  const adapter = new ProviderPlanningAdapter(stuck, 50);
  const sent = await adapter.sendMessage('plan', 'r1', () => {});
  await assert.rejects(
    () => adapter.waitForAnswer('r1', sent.snapshotBefore, 5000),
    /超时.*推理/
  );
});
