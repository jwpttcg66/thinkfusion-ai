/**
 * 真机：显式勾选的来源必须真的被调用。
 *
 * 复现现场：执行档停在「本地主导」，用户在模型弹层勾了 Qoder CLI，
 * 结果 Ollama 回答了问题。修复后应自动切到能调用 CLI 的云端档，并把
 * 用户勾选的 CLI 钉为主导；不允许换成本地模型或其他源。
 *
 * 前提：ThinkFusion 已用 `npm run dev:local` 启动，CDP 9333 可用。
 * 只用默认数据目录；探针结束时删除自己创建的会话。
 */
import path from 'node:path';
import { openApp, createProbe } from './lib/live-harness.mjs';

const OUT_DIR = process.env.SOURCE_SELECTION_DIR
  ?? path.resolve(process.cwd(), '../docs/delivery/verification/evidence/source-selection-lock-20261202');
const TIMEOUT_MS = Number(process.env.SOURCE_SELECTION_TIMEOUT_MS ?? 180_000);
const TEXT = '3+3，只回答数字';
const CLI_ID = 'cli:qoder';

const probe = createProbe({
  name: 'source-selection-live',
  outDir: OUT_DIR,
  meta: { mode: '默认数据目录 / 附着已运行 dev:local / CDP 9333 / 显式勾选 Qoder CLI' }
});

async function waitForConversation(call, conversationId) {
  const deadline = Date.now() + TIMEOUT_MS;
  let conversation = null;
  while (Date.now() < deadline) {
    conversation = await call('getConversation', conversationId);
    if (['answered', 'failed', 'cancelled'].includes(conversation?.status)) return conversation;
    await new Promise(resolve => setTimeout(resolve, 1200));
  }
  return conversation;
}

let app = null;

try {
  app = await openApp();
  const { call, cdp } = app;
  const cliAgents = await call('getCliAgents');
  const qoder = cliAgents.find(item => item.id === 'qoder' && item.available);
  probe.check('Qoder CLI 可用（不可用就直接失败，不换源）', Boolean(qoder), qoder ?? null);
  if (!qoder) throw new Error('Qoder CLI 不可用；按规则不换成本地或其他源');

  const started = await call('submitConversation', {
    text: TEXT,
    workspaceMode: 'engineering',
    executionConfig: {
      executionMode: 'local',
      selectedCloudModels: [],
      selectedCliAgents: [CLI_ID],
      selectedWebChannels: []
    }
  });
  probe.trackConversation(started?.conversationId);
  probe.check('提交返回会话 id', Boolean(started?.conversationId), started?.conversationId ?? null);
  probe.check('本地档勾 CLI 后自动切到云端档',
    started?.executionConfig?.executionMode === 'cloud',
    started?.executionConfig ?? null);
  probe.check('勾选的 CLI 被钉为主导',
    started?.executionConfig?.leadAgentId === CLI_ID,
    started?.executionConfig?.leadAgentId ?? null);

  const conversation = await waitForConversation(call, started.conversationId);
  probe.check('会话已收口', conversation?.status === 'answered', conversation?.status ?? null);
  probe.check('实际回答者只有 Qoder',
    conversation?.modelRoute?.answerers?.length === 1 &&
    conversation.modelRoute.answerers[0] === CLI_ID,
    conversation?.modelRoute ?? null);
  probe.check('没有换成本地 Ollama',
    !(conversation?.modelRoute?.answerers ?? []).some(id => id.startsWith('ollama:')),
    conversation?.modelRoute?.answerers ?? []);

  const messages = await call('getConversationMessages', conversation.conversationId);
  const answers = messages.filter(message =>
    message.role === 'channel' && message.channelId !== '__routing__'
  );
  probe.check('回答落库到 Qoder 通道',
    answers.length === 1 && answers[0].channelId === CLI_ID,
    answers.map(message => ({ channelId: message.channelId, text: message.text?.slice(0, 120) })));
  probe.check('回答内容非空', answers.some(message => Boolean(message.text?.trim())), answers);

  const opened = await cdp.evaluate(`(function () {
    var items = Array.from(document.querySelectorAll('.task-item[title]'));
    var item = items.find(function (el) { return el.title === ${JSON.stringify(TEXT)}; });
    if (!item) return false;
    item.click();
    return true;
  })()`, 20_000);
  probe.check('侧栏点开这条会话', opened === true, opened);
  await new Promise(resolve => setTimeout(resolve, 700));
  const ui = await cdp.evaluate(`(function () {
    var chips = Array.from(document.querySelectorAll('.chip-btn')).map(function (el) {
      return (el.innerText || el.textContent || '').trim();
    });
    var model = Array.from(document.querySelectorAll('.chip-btn')).find(function (el) {
      return (el.innerText || '').includes('模型');
    });
    if (model) model.click();
    return { chips: chips };
  })()`, 20_000);
  await new Promise(resolve => setTimeout(resolve, 400));
  const cli = await cdp.evaluate(`(function () {
    return Array.from(document.querySelectorAll('.model-popover-cli .model-option')).map(function (el) {
      var input = el.querySelector('input');
      return { text: (el.innerText || '').trim(), checked: input ? input.checked : null };
    });
  })()`, 20_000);
  probe.check('界面显示云端主导', (ui?.chips ?? []).some(text => text.includes('云端主导')), ui?.chips ?? []);
  probe.check('界面保留 Qoder 勾选',
    cli.some(item => item.text.includes('Qoder CLI') && item.checked === true),
    cli);
} catch (error) {
  probe.check('来源选择真机探针完成', false, error instanceof Error ? error.message : String(error));
} finally {
  await probe.finalize({ call: app?.call ?? (async () => null) });
  if (app) app.close();
}
