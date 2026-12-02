/**
 * 真机：第5项第二步/第三步——分析产物落盘 + UI 移交建议。
 *
 * 前提：ThinkFusion 已用 npm run dev:local 启动（CDP 9333，默认数据目录）。
 * 附着同一实例；探针自建会话由公共 harness 收尾清理，不碰用户会话。
 *
 * 口径：
 * - 提交后先验 analysis 声明（needed / recommendation，sources 空——此刻回答还没产生）；
 * - 等真实回答收口后验 analysis.sources 回填了真实来源（不是伪造的占位）；
 * - 知识问答并入工程分析链路：分析来源真实回填，结果卡保留“是否实施”移交建议。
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
  meta: { mode: '默认数据目录 / 附着已运行 dev:local / CDP 9333 / 可用云端模型或 CLI 真实回答' }
});

const extra = {};
let app = null;

try {
  app = await openApp();
  extra.version = app.version;
  const { call, cdp } = app;

  const defaults = await call('getExecutionDefaults');
  const cliAgents = await call('getCliAgents');
  const qoder = (cliAgents ?? []).find(item => item.id === 'qoder' && item.available);
  const options = await call('getExecutionOptions');
  const cloudMembers = options?.cloudMembers ?? [];
  const preferred = process.env.ITEM5_MODEL || defaults?.selectedCloudModels?.[0];
  const cloud = cloudMembers.find(item => item.id === preferred && item.hasKey)
    ?? cloudMembers.find(item => item.hasKey);
  probe.check('有可用的真实回答源', Boolean(cloud || qoder), {
    cloud: cloud?.id ?? null,
    cli: qoder?.id ?? null
  });
  if (!cloud && !qoder) throw new Error('没有可用云端模型或 CLI，无法采到真实回答');

  const started = await call('submitConversation', {
    text: PROBE_TEXT,
    workspaceMode: 'engineering',
    executionConfig: {
      ...defaults,
      executionMode: 'cloud',
      selectedCliAgents: qoder ? [`cli:${qoder.id}`] : [],
      selectedCloudModels: cloud ? [cloud.id] : [],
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

  // 统一侧栏直接列出所有会话，不再先切空间页签。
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
  probe.check('知识问答按统一分析流程显示移交建议', Boolean(dom?.handoffText), dom?.handoffText ?? null);
} catch (error) {
  probe.check('探针执行完成', false, error instanceof Error ? error.message : String(error));
} finally {
  await probe.finalize({ call: app?.call ?? (async () => null) });
  if (app) app.close();
}
