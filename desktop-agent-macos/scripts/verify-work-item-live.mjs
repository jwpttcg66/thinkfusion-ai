/**
 * 真机：第5项统一入口在真实会话提交链路里产出 deliverable。
 *
 * 前提：ThinkFusion 已用 npm run dev:local 启动（OpenIDEA 的 ThinkFusion Dev 同样）。
 * 附着同一实例；默认数据目录；探针自建会话由公共 harness 收尾清理。
 * 只验「提交即落库」的字段，不等模型回答——交付/实施的决定发生在提交时。
 */
import path from 'node:path';
import { openApp, createProbe } from './lib/live-harness.mjs';

const OUT_DIR = process.env.WORK_ITEM_DIR
  ?? path.resolve('../docs/delivery/verification/evidence/v4-item5-20261201');

const probe = createProbe({
  name: 'v4-item5-work-item',
  outDir: OUT_DIR,
  meta: { mode: '默认数据目录 / 附着已运行 dev:local / CDP 9333' }
});

let app = null;
let submitted = 0;

try {
  app = await openApp();
  const { call } = app;
  const defaults = await call('getExecutionDefaults');
  const config = {
    ...defaults,
    executionMode: 'cloud',
    selectedCloudModels: [],
    selectedWebChannels: [],
    selectedCliAgents: []
  };

  // 知识空间：五类意图都该是 answer，且没有 taskId。
  const knowledgeCases = [
    ['3+3 等于几', 'answer'],
    ['研究一下 Redis 连接数的常见做法', 'research'],
    ['比较 React 和 Vue 的取舍', 'compare']
  ];
  for (const [text, intent] of knowledgeCases) {
    const started = await call('submitConversation', {
      text, workspaceMode: 'knowledge', executionConfig: config
    });
    if (started?.conversationId) probe.trackConversation(started.conversationId);
    submitted += 1;
    const saved = await call('getConversation', started?.conversationId);
    probe.check(`知识空间 ${intent} → deliverable=answer`,
      saved?.deliverable === 'answer' && saved?.intent === intent,
      { text, intent: saved?.intent, deliverable: saved?.deliverable });
    probe.check(`知识空间 ${intent} 不建任务`, !started?.taskId, started?.taskId ?? null);
  }

  // 工程空间：明确只读分析 → answer；明确实施 → implementation（但只验字段，不真跑工具）。
  const analysis = await call('submitConversation', {
    text: '3+3 等于几', workspaceMode: 'engineering',
    taskKindOverride: 'analysis', executionConfig: config
  });
  if (analysis?.conversationId) probe.trackConversation(analysis.conversationId);
  submitted += 1;
  const analysisSaved = await call('getConversation', analysis?.conversationId);
  probe.check('工程分析档 → deliverable=answer',
    analysisSaved?.deliverable === 'answer',
    { intent: analysisSaved?.intent, deliverable: analysisSaved?.deliverable });

  const execution = await call('submitConversation', {
    text: '3+3 等于几', workspaceMode: 'engineering',
    taskKindOverride: 'execution', executionConfig: config
  });
  if (execution?.conversationId) probe.trackConversation(execution.conversationId);
  submitted += 1;
  const executionSaved = await call('getConversation', execution?.conversationId);
  probe.check('工程实施档 → deliverable=implementation',
    executionSaved?.deliverable === 'implementation',
    { intent: executionSaved?.intent, deliverable: executionSaved?.deliverable });

  probe.check('五条探针会话已提交', submitted === 5, submitted);
} catch (error) {
  probe.check('探针执行完成', false, error instanceof Error ? error.message : String(error));
} finally {
  // 先清理再关连接：finalize 的 cleanup 要通过 app.call 走 CDP，
  // 先 close() 会让它拿一个已断开的 socket，卡到进程被 SIGTERM。
  await probe.finalize({ call: app?.call ?? (async () => null) });
  if (app) app.close();
}
