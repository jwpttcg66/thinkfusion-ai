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

async function waitFor(cdp, expression, predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let value;
  while (Date.now() < deadline) {
    value = await cdp.evaluate(expression);
    if (predicate(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return value;
}

/**
 * 用户现场：网页源全关，点右侧 Qoder CLI，收起再展开。
 *
 * 这里走真实 DOM 点击，不用 agentAPI 直接开面板。修复前收起会主动清空
 * `terminalPaneSession`，展开后只剩主进程残留的 `deepseek`；修复后 Qoder
 * 必须仍是最后选中的来源，并且活动网页源不能指向任何关闭的网页。
 */
async function verifySidebarKeepsCli(probe, cdp, call) {
  await call('setPageCollapsed', false);
  await waitFor(cdp, 'Boolean(document.querySelector(".page-bar"))', Boolean);

  const hasQoder = await cdp.evaluate(`[...document.querySelectorAll('.rail-btn.cli')]
    .some(button => button.title.includes('Qoder CLI'))`);
  probe.check('来源栏出现 Qoder CLI 按钮', hasQoder === true, hasQoder);
  if (!hasQoder) return;

  const clicked = await cdp.evaluate(`(() => {
    const button = [...document.querySelectorAll('.rail-btn.cli')]
      .find(item => item.title.includes('Qoder CLI'));
    if (!button) return false;
    button.click();
    return true;
  })()`);
  probe.check('点击来源栏 Qoder CLI', clicked === true, clicked);
  await waitFor(
    cdp,
    `(() => {
      const pane = document.querySelector('.terminal-pane');
      const qoder = [...document.querySelectorAll('.rail-btn.cli')]
        .find(item => item.title.includes('Qoder CLI'));
      return { pane: Boolean(pane), qoderActive: Boolean(qoder?.classList.contains('active')) };
    })()`,
    value => value?.pane === true && value?.qoderActive === true
  );

  const opened = await cdp.evaluate(`(() => {
    const pane = document.querySelector('.terminal-pane');
    const qoder = [...document.querySelectorAll('.rail-btn.cli')]
      .find(item => item.title.includes('Qoder CLI'));
    return {
      pane: Boolean(pane),
      qoderActive: Boolean(qoder?.classList.contains('active')),
      pageName: document.querySelector('.page-name')?.textContent ?? null
    };
  })()`);
  probe.check('Qoder 终端在右侧面板打开', opened.pane === true, opened);
  probe.check('Qoder CLI 显示为选中', opened.qoderActive === true, opened);
  probe.check('页面栏显示「终端」', opened.pageName === '终端', opened.pageName);

  await cdp.evaluate(`document.querySelector('.rail-toggle').click()`);
  await waitFor(
    cdp,
    `document.querySelector('.rail-toggle')?.getAttribute('aria-label')`,
    value => value === '展开网页'
  );
  const folded = await cdp.evaluate(`(() => {
    const qoder = [...document.querySelectorAll('.rail-btn.cli')]
      .find(item => item.title.includes('Qoder CLI'));
    return {
      qoderActive: Boolean(qoder?.classList.contains('active')),
      paneCount: document.querySelectorAll('.terminal-pane').length
    };
  })()`);
  probe.check('收起后 Qoder 仍是最后选中的来源', folded.qoderActive === true, folded);
  probe.check('收起时终端面板随右侧栏一起隐藏', folded.paneCount === 0, folded);

  await cdp.evaluate(`document.querySelector('.rail-toggle').click()`);
  await waitFor(
    cdp,
    `(() => {
      const qoder = [...document.querySelectorAll('.rail-btn.cli')]
        .find(item => item.title.includes('Qoder CLI'));
      return {
        pane: Boolean(document.querySelector('.terminal-pane')),
        qoderActive: Boolean(qoder?.classList.contains('active')),
        pageName: document.querySelector('.page-name')?.textContent ?? null
      };
    })()`,
    value => value?.pane === true && value?.qoderActive === true
  );
  const expanded = await cdp.evaluate(`(() => {
    const qoder = [...document.querySelectorAll('.rail-btn.cli')]
      .find(item => item.title.includes('Qoder CLI'));
    return {
      pane: Boolean(document.querySelector('.terminal-pane')),
      qoderActive: Boolean(qoder?.classList.contains('active')),
      pageName: document.querySelector('.page-name')?.textContent ?? null,
      webActive: document.querySelectorAll('.rail-btn.active:not(.cli):not(.terminal)').length
    };
  })()`);
  probe.check('展开后仍回到 Qoder 终端', expanded.pane === true, expanded);
  probe.check('展开后 Qoder 仍高亮', expanded.qoderActive === true, expanded);
  probe.check('展开后没有网页源抢走选中态', expanded.webActive === 0, expanded);
  probe.check('展开后页面栏仍显示「终端」', expanded.pageName === '终端', expanded.pageName);

  const state = await call('getSources');
  const active = state.sources.find(source => source.id === state.activeId);
  probe.check(
    '活动网页源为空或确实是已启用的网页',
    state.activeId === '' || active?.enabled === true,
    { activeId: state.activeId, enabled: active?.enabled ?? null }
  );
  if (state.sources.every(source => !source.enabled)) {
    probe.check('网页源全关时 activeId 不再残留 DeepSeek', state.activeId === '', state.activeId);
  }
}

let app = null;

try {
  app = await openApp();
  const { call, cdp } = app;
  const cliAgents = await call('getCliAgents');
  const qoder = cliAgents.find(item => item.id === 'qoder' && item.available);
  probe.check('Qoder CLI 可用（不可用就直接失败，不换源）', Boolean(qoder), qoder ?? null);
  if (!qoder) throw new Error('Qoder CLI 不可用；按规则不换成本地或其他源');

  await verifySidebarKeepsCli(probe, cdp, call);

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
    var open = Boolean(document.querySelector('.model-popover-cli'));
    if (model && !open) model.click();
    return { chips: chips, open: open };
  })()`, 20_000);
  if (!ui.open) await new Promise(resolve => setTimeout(resolve, 400));
  const cli = await waitFor(cdp, `(function () {
    return Array.from(document.querySelectorAll('.model-popover-cli .model-option')).map(function (el) {
      var input = el.querySelector('input');
      return { text: (el.innerText || '').trim(), checked: input ? input.checked : null };
    });
  })()`, value => Array.isArray(value) && value.length > 0, 5000);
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
