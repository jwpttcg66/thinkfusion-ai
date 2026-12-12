/**
 * 真机：任何会话收口后都要有「结果」展示，标题不是「结论」，内容取真实回答原文。
 *
 * 前提：ThinkFusion 已用 npm run dev:local 启动（OpenIDEA 的 ThinkFusion Dev 配置同样）。
 * 附着同一个实例；默认数据目录；探针自建会话由公共 harness 在收尾时清理。
 */
import path from 'node:path';
import { openApp, createProbe, captureScreenshot } from './lib/live-harness.mjs';

const OUT_DIR = process.env.RESULT_DISPLAY_DIR
  ?? path.resolve('../docs/delivery/verification/evidence/conversation-result-display-20261201');
const TIMEOUT_MS = Number(process.env.RESULT_DISPLAY_TIMEOUT_MS ?? 300_000);
const PROBE_TEXT = '3+3 等于几';

const probe = createProbe({
  name: 'conversation-result-display',
  outDir: OUT_DIR,
  meta: { mode: '默认数据目录 / 附着已运行的 ThinkFusion / CDP 9333' }
});
const extra = {};
let app = null;

try {
  app = await openApp();
  extra.version = app.version;
  extra.endpoint = app.endpoint;
  const { call, cdp } = app;

  const cliAgents = await call('getCliAgents');
  const qoder = (cliAgents ?? []).find(item => item.id === 'qoder' && item.available);
  probe.check('有可用的 Qoder CLI', Boolean(qoder), qoder?.id ?? null);
  if (!qoder) throw new Error('没有可用 Qoder CLI，无法采到真实回答');

  const defaults = await call('getExecutionDefaults');
  const started = await call('submitConversation', {
    text: PROBE_TEXT,
    workspaceMode: 'engineering',
    executionConfig: {
      ...defaults,
      executionMode: 'cloud',
      selectedCliAgents: [`cli:${qoder.id}`],
      selectedCloudModels: [],
      selectedWebChannels: []
    }
  });
  const conversationId = started?.conversationId;
  probe.trackConversation(conversationId);
  probe.check('提交返回会话 id', Boolean(conversationId), conversationId ?? null);
  probe.check('普通问答不建任务', !started?.taskId, started?.taskId ?? null);

  const deadline = Date.now() + TIMEOUT_MS;
  let conversation = started;
  while (Date.now() < deadline) {
    conversation = await call('getConversation', conversationId);
    if (['answered', 'failed', 'cancelled'].includes(conversation?.status)) break;
    await new Promise(resolve => setTimeout(resolve, 1200));
  }
  probe.check('会话已收口', conversation?.status === 'answered', conversation?.status ?? null);

  const messages = await call('getConversationMessages', conversationId);
  const answerTexts = (messages ?? [])
    .filter(message => message.role === 'channel' && message.channelId !== '__routing__' && message.text?.trim())
    .map(message => message.text.trim());
  probe.check('有真实回答消息', answerTexts.length >= 1, answerTexts);

  // CDP 直接调 API 绕过了 UI 提交处理，界面还停在空状态。按侧栏 title 点开这条会话，
  // 走真实用户入口后再读 DOM，避免把探针接线缺口当成产品缺口。
  const opened = await cdp.evaluate(`(function () {
    var items = Array.from(document.querySelectorAll('.task-item[title]'));
    var item = items.find(function (el) { return el.title === ${JSON.stringify(PROBE_TEXT)}; });
    if (!item) return false;
    item.click();
    return true;
  })()`, 20_000);
  probe.check('侧栏点开探针会话', opened === true, opened);
  await new Promise(resolve => setTimeout(resolve, 800));

  // 结果卡要贴在会话末尾，由渲染层投影；DOM 断言验证「结果」标题与真实回答原文。
  const dom = await cdp.evaluate(`(function () {
    var section = document.querySelector('section[aria-label="结果"]');
    return {
      hasSection: Boolean(section),
      text: section ? (section.innerText || section.textContent || '') : null,
      hasOldLabel: document.body.innerText.includes('核心结论')
    };
  })()`, 30_000);
  extra.dom = dom;
  probe.check('末尾有「结果」卡', dom?.hasSection === true, dom?.hasSection);
  probe.check('卡内含真实回答原文', answerTexts.some(text => (dom?.text ?? '').includes(text)), {
    card: (dom?.text ?? '').slice(0, 300), answers: answerTexts
  });
  probe.check('标题不再写「核心结论」', dom?.hasOldLabel === false, dom?.hasOldLabel);
  const cardText = dom?.text ?? '';
  probe.check('卡片不套工程结论口径',
    !cardText.includes('已通过') && !cardText.includes('已形成会话结论'),
    cardText.slice(0, 300));

  if (dom?.hasSection) {
    extra.screenshot = await captureScreenshot(cdp, OUT_DIR, 'result-card.png');
  }
} catch (error) {
  extra.error = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  probe.check('探针执行完成', false, extra.error.split('\n')[0]);
} finally {
  if (app) app.close();
  await probe.finalize({ call: app?.call ?? (async () => null), extra });
}
