/**
 * 真机回归：简单问答的答案不能被结果投影吞掉。
 *
 * 前提：ThinkFusion 已用 `npm run dev:local` 启动，CDP 9333 可用。
 * 只使用默认数据目录；探针结束时删除自己创建的会话。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { connect, findAppTarget, sleep } from './lib/cdp.mjs';
import { isConversationResultDisplayable, projectConversationCollaborationResult } from '../out-test/shared/collaboration-result.js';

const ENDPOINT = process.env.CDP_ENDPOINT ?? 'http://127.0.0.1:9333/json';
const OUT_DIR = process.env.SIMPLE_ANSWER_DIR
  ?? path.resolve('../docs/delivery/verification/evidence/v4-simple-answer-fix-20261130');
const TIMEOUT_MS = Number(process.env.SIMPLE_ANSWER_TIMEOUT_MS ?? 300_000);

const targets = await (await fetch(ENDPOINT)).json();
const app = findAppTarget(targets)
  ?? targets.find(target => target.type === 'page'
    && (target.title === 'ThinkFusion' || target.url.includes('localhost:5173')));
if (!app) throw new Error(`CDP ${ENDPOINT} 没有 ThinkFusion 渲染进程`);
const cdp = await connect(app);
const call = async (method, arg) => {
  const expression = arg === undefined
    ? `window.agentAPI.${method}()`
    : `window.agentAPI.${method}(${JSON.stringify(arg)})`;
  return cdp.evaluate(expression, 60_000);
};

fs.mkdirSync(OUT_DIR, { recursive: true });
const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail: detail ?? null });
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail === undefined ? '' : ` · ${JSON.stringify(detail)}`}`);
}

const run = {
  startedAt: new Date().toISOString(),
  mode: '默认数据目录 / 附着已运行的 ThinkFusion / CDP 9333',
  checks
};

let conversationId = '';
try {
  const defaults = await call('getExecutionDefaults');
  const options = await call('getExecutionOptions');
  const cliAgents = await call('getCliAgents');
  const qoder = cliAgents.find(item => item.id === 'qoder' && item.available);
  const local = (options.debateCandidates ?? []).find(item => item.type === 'local' && item.available);
  assert.ok(qoder || local, '没有可用的 Qoder CLI 或本地模型，探针无法提问');
  const source = qoder
    ? {
        label: `Qoder CLI ${qoder.version ?? ''}`.trim(),
        config: {
          ...defaults,
          executionMode: 'cloud',
          selectedCliAgents: [`cli:${qoder.id}`],
          selectedCloudModels: [],
          selectedWebChannels: []
        }
      }
    : {
        label: local.label,
        config: {
          ...defaults,
          executionMode: 'local',
          selectedCloudModels: [],
          selectedCliAgents: [],
          selectedWebChannels: []
        }
      };
  run.selectedSource = source.label;

  const started = await call('submitConversation', {
    text: '3+3',
    workspaceMode: 'engineering',
    executionConfig: source.config
  });
  conversationId = started.conversationId;
  check('提交立刻返回会话 id', Boolean(conversationId), conversationId);
  check('没有创建工程任务', !started.taskId, started.taskId ?? null);

  const deadline = Date.now() + TIMEOUT_MS;
  let conversation = started;
  while (Date.now() < deadline) {
    conversation = await call('getConversation', conversationId);
    if (['answered', 'failed', 'cancelled'].includes(conversation.status)) break;
    await sleep(1500);
  }
  check('会话已收口', conversation.status === 'answered', conversation.status);
  check('路由为普通问答', conversation.routing?.taskKind === 'answer', conversation.routing?.taskKind);
  check('只选一个回答源', conversation.modelRoute?.answerers?.length === 1, conversation.modelRoute);

  const messages = await call('getConversationMessages', conversationId);
  const answerTexts = messages
    .filter(message => message.role === 'channel' && message.channelId !== '__routing__')
    .map(message => message.text);
  check('模型回答真实落库', answerTexts.length === 1, answerTexts);
  check('回答里包含 6', answerTexts.some(text => /\b6\b/.test(text)), answerTexts);
  check('普通问答没有综合消息', !messages.some(message => message.role === 'synthesis'));

  const projected = projectConversationCollaborationResult({
    conversation,
    messages,
    scene: 'general'
  });
  check('没有综合消息也必须有最终结论卡', isConversationResultDisplayable(projected), {
    conclusion: projected.conclusion?.text ?? null,
    keyOpinions: projected.keyOpinions.length,
    disputes: projected.disputes.length
  });
  check('结论取真实回答原文，不伪造「已通过」', projected.conclusion?.text === answerTexts[0], {
    conclusion: projected.conclusion?.text ?? null,
    answer: answerTexts[0] ?? null
  });
  check('问答没有交付文件时不伪造目标物', (projected.deliverables ?? []).length === 0, projected.deliverables);
  run.messages = messages.map(message => ({
    role: message.role,
    channelId: message.channelId ?? null,
    text: message.text?.slice(0, 300) ?? null
  }));
} catch (error) {
  run.error = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  check('探针执行完成', false, run.error.split('\n')[0]);
} finally {
  if (conversationId) {
    try {
      await call('deleteConversation', conversationId);
      const gone = await call('getConversation', conversationId);
      run.cleanup = { conversationId, deleted: !gone };
    } catch (error) {
      run.cleanup = { conversationId, deleted: false, error: String(error) };
    }
  }
  run.finishedAt = new Date().toISOString();
  run.summary = {
    ok: checks.filter(item => item.ok).length,
    fail: checks.filter(item => !item.ok).length
  };
  fs.writeFileSync(path.join(OUT_DIR, 'live.json'), JSON.stringify(run, null, 2));
  cdp.close();
  console.log(`\n${run.summary.ok} passed, ${run.summary.fail} failed · ${OUT_DIR}/live.json`);
  if (run.summary.fail > 0) process.exitCode = 1;
}
