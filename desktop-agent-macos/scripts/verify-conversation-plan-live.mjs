/**
 * 真机：独立「计划」模式。
 *
 * 前提：ThinkFusion 已用 npm run dev:local 启动（CDP 9333，默认数据目录）。
 * 附着同一实例；项目夹具由公共 harness 收尾删除，探针会话也逐条清理。
 *
 * 验收点：
 * - 输入框四档：自动 / 只分析 / 计划 / 实施；
 * - 计划提交后只产出 ConversationPlanArtifact，不建任务、不改项目；
 * - 计划卡显示步骤、风险、验收、回退与「尚未实施」；
 * - 再出一版时旧版标 superseded，版本递增；
 * - 原始 JSON 不落成聊天气泡。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureScreenshot, createProbe, openApp } from './lib/live-harness.mjs';

const OUT_DIR = process.env.CONVERSATION_PLAN_DIR
  ?? path.resolve(process.cwd(), '../docs/delivery/verification/evidence/unified-knowledge-plan-20261202');
const TIMEOUT_MS = Number(process.env.CONVERSATION_PLAN_TIMEOUT_MS ?? 240_000);
const FIRST_TEXT = '先给一个给这个示例项目接入 Redis 连接池的计划，不要改代码';
const SECOND_TEXT = '在这个计划上再补一版，仍然不要改代码';

const CLOUD_CANDIDATES = [
  'user:超算:Qwen4-Max',
  'user:超算:DeepSeek-V4.1-Flash',
  'user:超算:GLM-5.3',
  'opencode-go:glm-5.3',
  'opencode-go:gpt-5.6-luna'
];

const probe = createProbe({
  name: 'conversation-plan-live',
  outDir: OUT_DIR,
  meta: { mode: '默认数据目录 / 附着已运行 dev:local / CDP 9333 / 真实回答源（本地 Ollama 优先）' }
});

function snapshot(root) {
  const out = {};
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(file);
      } else if (entry.isFile()) {
        out[path.relative(root, file)] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      }
    }
  };
  walk(root);
  return out;
}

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

async function openConversation(cdp, text) {
  const clicked = await cdp.evaluate(`(function () {
    var items = Array.from(document.querySelectorAll('.task-item[title]'));
    var item = items.find(function (el) { return el.title === ${JSON.stringify(text)}; });
    if (!item) return false;
    item.click();
    return true;
  })()`, 20_000);
  if (clicked) await new Promise(resolve => setTimeout(resolve, 800));
  return clicked === true;
}

let app = null;

try {
  app = await openApp();
  const { call, cdp } = app;
  const defaults = await call('getExecutionDefaults');
  const options = await call('getExecutionOptions');
  const byId = new Map((options?.cloudMembers ?? []).map(item => [item.id, item]));
  const localIds = (options?.debateCandidates ?? [])
    .filter(item => item.type === 'local' && item.available)
    .map(item => item.id);
  const cloudIds = CLOUD_CANDIDATES.filter(id => byId.get(id)?.hasKey);
  const candidates = [
    ...localIds.map(id => ({
      id,
      config: {
        ...defaults,
        executionMode: 'local',
        selectedCloudModels: [],
        selectedWebChannels: [],
        selectedCliAgents: []
      }
    })),
    ...cloudIds.map(id => ({
      id,
      config: {
        ...defaults,
        executionMode: 'cloud',
        selectedCloudModels: [id],
        selectedWebChannels: [],
        selectedCliAgents: []
      }
    }))
  ];
  probe.check('有可用的真实回答源候选', candidates.length > 0, candidates.map(item => item.id));
  if (candidates.length === 0) throw new Error('没有可用模型，无法做真实计划验收');

  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-plan-live-'));
  probe.trackFixture(fixture);
  fs.mkdirSync(path.join(fixture, 'src'), { recursive: true });
  fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify({
    name: 'redis-plan-fixture',
    private: true,
    scripts: { test: 'node test.mjs' }
  }, null, 2));
  fs.writeFileSync(path.join(fixture, 'src', 'config.ts'), [
    'export interface Config { redisUrl?: string }',
    'export const config: Config = {};',
    ''
  ].join('\n'));
  fs.writeFileSync(path.join(fixture, 'src', 'server.ts'), [
    'import { config } from "./config";',
    'export function start() { return config.redisUrl ?? null; }',
    ''
  ].join('\n'));
  const before = snapshot(fixture);
  const tasksBefore = (await call('getTaskHistory')) ?? [];

  let config = null;
  let conversationId = null;
  let first = null;
  let successText = FIRST_TEXT;
  const attempts = [];
  for (const candidate of candidates) {
    const attemptText = attempts.length === 0
      ? FIRST_TEXT
      : `${FIRST_TEXT}（候选 ${attempts.length + 1}）`;
    const attemptConfig = candidate.config;
    const started = await call('submitConversation', {
      text: attemptText,
      workspaceMode: 'engineering',
      workspaceRoot: fixture,
      permissionPreset: 'read-only',
      taskKindOverride: 'plan',
      executionConfig: attemptConfig
    });
    probe.trackConversation(started?.conversationId);
    const conversation = await waitForConversation(call, started?.conversationId);
    attempts.push({
      model: candidate.id,
      status: conversation?.status ?? null,
      planStatus: conversation?.plan?.status ?? null,
      taskId: conversation?.taskId ?? null,
      error: conversation?.plan?.error ?? conversation?.error ?? null
    });
    if (conversation?.plan?.status === 'ready') {
      config = attemptConfig;
      conversationId = conversation.conversationId;
      first = conversation;
      successText = attemptText;
      break;
    }
  }
  probe.check('至少一个候选产出可解析计划', Boolean(first), attempts);
  if (!first) throw new Error(`所有候选都没有产出计划：${JSON.stringify(attempts)}`);
  probe.check('提交返回会话 id', Boolean(conversationId), conversationId);
  probe.check('计划提交不建任务', !first?.taskId, first?.taskId ?? null);

  probe.check('计划会话真实收口', first?.status === 'answered', first?.status ?? null);
  probe.check('路由为 plan', first?.routing?.taskKind === 'plan', first?.routing?.taskKind ?? null);
  probe.check('交付目标为 plan', first?.deliverable === 'plan', first?.deliverable ?? null);
  probe.check('计划解析成功', first?.plan?.status === 'ready', first?.plan?.status ?? null);
  probe.check('计划 v1', first?.plan?.version === 1, first?.plan?.version ?? null);
  probe.check('计划有步骤', (first?.plan?.steps?.length ?? 0) > 0, first?.plan?.steps?.length ?? 0);
  probe.check('计划有验收/风险/回退中的至少一项',
    Boolean(first?.plan?.acceptance?.length || first?.plan?.risks?.length || first?.plan?.rollback?.length),
    {
      acceptance: first?.plan?.acceptance?.length ?? 0,
      risks: first?.plan?.risks?.length ?? 0,
      rollback: first?.plan?.rollback?.length ?? 0
    });
  probe.check('计划来源含真实文件与通道',
    (first?.plan?.evidenceRefs ?? []).some(ref => ref.startsWith('file:')) &&
    (first?.plan?.evidenceRefs ?? []).some(ref => ref.startsWith('channel:')),
    first?.plan?.evidenceRefs ?? []);
  probe.check('提交后仍无任务号', !first?.taskId, first?.taskId ?? null);

  const after = snapshot(fixture);
  probe.check('计划模式零项目写入', JSON.stringify(before) === JSON.stringify(after), {
    before: Object.keys(before),
    after: Object.keys(after)
  });
  const tasksAfter = (await call('getTaskHistory')) ?? [];
  probe.check('任务列表零新增', tasksAfter.length === tasksBefore.length, {
    before: tasksBefore.length,
    after: tasksAfter.length
  });

  const opened = await openConversation(cdp, successText);
  probe.check('侧栏点开计划会话', opened, opened);
  await cdp.evaluate(`(function () {
    var input = document.querySelector('textarea.composer-input');
    if (!input) return false;
    var setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(input, '接入 Redis 连接池的计划');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`, 20_000);
  await new Promise(resolve => setTimeout(resolve, 400));
  const ui1 = await cdp.evaluate(`(function () {
    var buttons = Array.from(document.querySelectorAll('.routing-btn')).map(function (el) {
      return (el.innerText || el.textContent || '').trim();
    });
    var card = document.querySelector('section.conversation-plan');
    var body = card ? (card.innerText || card.textContent || '') : '';
    return {
      routingButtons: buttons,
      hasPlanCard: Boolean(card),
      planText: body,
      hasRawJson: body.indexOf('"steps"') >= 0,
      sidebarItemCount: document.querySelectorAll('.task-item').length
    };
  })()`, 30_000);
  probe.check('输入框四档齐全',
    ['自动', '只分析', '计划', '实施'].every(label => ui1?.routingButtons?.includes(label)),
    ui1?.routingButtons ?? []);
  probe.check('计划卡显示 v1', Boolean(ui1?.planText?.includes('计划 v1')), ui1?.planText ?? null);
  probe.check('计划卡显示尚未实施',
    Boolean(ui1?.planText?.includes('尚未实施')), ui1?.planText ?? null);
  probe.check('计划卡不显示原始 JSON', ui1?.hasRawJson === false, ui1?.hasRawJson ?? null);
  await cdp.evaluate(`(function () {
    var input = document.querySelector('textarea.composer-input');
    if (!input) return false;
    var setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`, 20_000);

  await call('followupConversation', {
    conversationId,
    text: SECOND_TEXT,
    executionConfig: config,
    taskKindOverride: 'plan'
  });
  const second = await waitForConversation(call, conversationId);
  probe.check('第二版计划收口', second?.status === 'answered', second?.status ?? null);
  probe.check('第二版版本递增', second?.plan?.version === 2, second?.plan?.version ?? null);
  probe.check('旧版进入计划历史并标 superseded',
    second?.planHistory?.length === 1 && second.planHistory[0].status === 'superseded',
    second?.planHistory?.map(item => ({ version: item.version, status: item.status })) ?? []);
  probe.check('旧版指向新 planId',
    second?.planHistory?.[0]?.supersededBy === second?.plan?.planId,
    {
      supersededBy: second?.planHistory?.[0]?.supersededBy ?? null,
      planId: second?.plan?.planId ?? null
    });

  const ui2 = await cdp.evaluate(`(function () {
    var card = document.querySelector('section.conversation-plan');
    var body = card ? (card.innerText || card.textContent || '') : '';
    return { hasPlanCard: Boolean(card), planText: body };
  })()`, 30_000);
  probe.check('计划卡更新到 v2', Boolean(ui2?.planText?.includes('计划 v2')), ui2?.planText ?? null);
  probe.check('第二版仍未建任务', !second?.taskId, second?.taskId ?? null);
  probe.check('第二版仍零项目写入',
    JSON.stringify(before) === JSON.stringify(snapshot(fixture)),
    Object.keys(snapshot(fixture)));

  const shot = await captureScreenshot(cdp, OUT_DIR, 'plan-card.png');
  fs.writeFileSync(path.join(OUT_DIR, 'ui.json'), JSON.stringify({
    first: ui1,
    second: ui2,
    attempts,
    screenshot: shot,
    conversationId,
    taskCountBefore: tasksBefore.length,
    taskCountAfter: tasksAfter.length
  }, null, 2), 'utf8');
} catch (error) {
  probe.check('计划真机探针完成', false, error instanceof Error ? error.message : String(error));
} finally {
  await probe.finalize({ call: app?.call ?? (async () => null) });
  if (app) app.close();
}
