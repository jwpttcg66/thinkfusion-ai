/**
 * 真机：第5项第二步/第三步——分析产物落盘 + UI 移交建议。
 *
 * 前提：ThinkFusion 已用 npm run dev:local 启动（CDP 9333，默认数据目录）。
 * 附着同一实例；探针自建会话由公共 harness 收尾清理，不碰用户会话。
 *
 * 口径：
 * - 提交后先验 analysis 声明（needed / recommendation，sources 空——此刻回答还没产生）；
 * - 等真实回答收口后验 analysis.sources 回填了真实来源（不是伪造的占位）；
 * - UI 结果卡显示移交建议，且只陈述建议、不替用户进入工程实施。
 */
import path from 'node:path';
import { openApp, createProbe } from './lib/live-harness.mjs';

const OUT_DIR = process.env.ITEM5_ANALYSIS_DIR
  ?? path.resolve('../docs/delivery/verification/evidence/v4-item5-analysis-products-20261201');
const TIMEOUT_MS = Number(process.env.ITEM5_ANALYSIS_TIMEOUT_MS ?? 300_000);
const PROBE_TEXT = '研究一下 Redis 连接数的常见做法';

const probe = createProbe({
  name: 'v4-item5-analysis-products',
  outDir: OUT_DIR,
  meta: { mode: '默认数据目录 / 附着已运行 dev:local / CDP 9333 / Qoder CLI 真实回答' }
});

const extra = {};
let app = null;

try {
  app = await openApp();
  extra.version = app.version;
  const { call, cdp } = app;

  const cliAgents = await call('getCliAgents');
  const qoder = (cliAgents ?? []).find(item => item.id === 'qoder' && item.available);
  probe.check('有可用的 Qoder CLI', Boolean(qoder), qoder?.id ?? null);
  if (!qoder) throw new Error('没有可用 Qoder CLI，无法采到真实回答');

  const defaults = await call('getExecutionDefaults');
  const started = await call('submitConversation', {
    text: PROBE_TEXT,
    workspaceMode: 'knowledge',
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
  probe.check('研究问题不建任务', !started?.taskId, started?.taskId ?? null);

  // 提交时：analysis 声明存在，sources 为空（回答还没发生）。
  const submittedConversation = await call('getConversation', conversationId);
  extra.submittedAnalysis = submittedConversation?.analysis ?? null;
  probe.check('提交时 intent=research', submittedConversation?.intent === 'research',
    submittedConversation?.intent ?? null);
  probe.check('提交时 analysis.needed=true', submittedConversation?.analysis?.needed === true,
    submittedConversation?.analysis ?? null);
  probe.check('提交时 analysis 尚无来源（回答未发生）',
    Array.isArray(submittedConversation?.analysis?.sources)
      && submittedConversation.analysis.sources.length === 0,
    submittedConversation?.analysis?.sources ?? null);

  // 等真实回答收口。
  const deadline = Date.now() + TIMEOUT_MS;
  let conversation = submittedConversation;
  while (Date.now() < deadline) {
    conversation = await call('getConversation', conversationId);
    if (['answered', 'failed', 'cancelled'].includes(conversation?.status)) break;
    await new Promise(resolve => setTimeout(resolve, 1200));
  }
  probe.check('会话真实收口为 answered', conversation?.status === 'answered', conversation?.status ?? null);

  // 收口后：sources 被真实产物回填。research 意图至少经 CLI 回答，应有 channel: 来源。
  extra.answeredAnalysis = conversation?.analysis ?? null;
  const sources = conversation?.analysis?.sources ?? [];
  probe.check('收口后 analysis.sources 非空（真实回填）', sources.length > 0, sources);
  probe.check('来源带 channel: 前缀（回答过的通道）',
    sources.some(source => source.startsWith('channel:')), sources);
  probe.check('recommendation 未被分析产物升格为实施',
    conversation?.analysis?.recommendation === 'answer_only',
    conversation?.analysis?.recommendation ?? null);
  probe.check('提交声明与收口来源数不同（确有回填动作）',
    extra.submittedAnalysis?.sources?.length === 0 && sources.length > 0,
    { submitted: extra.submittedAnalysis?.sources?.length ?? null, answered: sources.length });

  // UI：探针会话在「知识学习」空间，需先切到该 tab 才会出现在侧栏。
  const switched = await cdp.evaluate(`(function () {
    var tabs = Array.from(document.querySelectorAll('.workspace-tab'));
    var knowledge = tabs.find(function (el) { return (el.innerText || '').includes('知识学习'); });
    if (!knowledge) return false;
    knowledge.click();
    return true;
  })()`, 20_000);
  probe.check('切到知识学习 tab', switched === true, switched);
  await new Promise(resolve => setTimeout(resolve, 600));

  // 走真实用户入口点开会话，读结果卡里的移交建议。
  const opened = await cdp.evaluate(`(function () {
    var items = Array.from(document.querySelectorAll('.task-item[title]'));
    var item = items.find(function (el) { return el.title === ${JSON.stringify(PROBE_TEXT)}; });
    if (!item) return false;
    item.click();
    return true;
  })()`, 20_000);
  probe.check('侧栏点开探针会话', opened === true, opened);
  await new Promise(resolve => setTimeout(resolve, 800));

  const dom = await cdp.evaluate(`(function () {
    var section = document.querySelector('section[aria-label="结果"]');
    var handoff = document.querySelector('.collab-result-handoff');
    return {
      hasSection: Boolean(section),
      handoffText: handoff ? (handoff.innerText || handoff.textContent || '') : null
    };
  })()`, 30_000);
  extra.dom = dom;
  probe.check('结果卡存在', dom?.hasSection === true, dom?.hasSection);
  probe.check('结果卡显示分析移交建议', Boolean(dom?.handoffText?.includes('分析建议')), dom?.handoffText ?? null);
  probe.check('移交建议只陈述、不写「已进入工程实施」',
    !(dom?.handoffText ?? '').includes('已进入工程实施'), dom?.handoffText ?? null);
} catch (error) {
  probe.check('探针执行完成', false, error instanceof Error ? error.message : String(error));
} finally {
  await probe.finalize({ call: app?.call ?? (async () => null) });
  if (app) app.close();
}
