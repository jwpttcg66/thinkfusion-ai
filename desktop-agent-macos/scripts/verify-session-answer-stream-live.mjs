import fs from 'node:fs';
import path from 'node:path';
import { openApp } from './lib/live-harness.mjs';

const dir = path.resolve('../docs/delivery/verification/evidence/main-session-stream-ui-20261203');
const prompt = '请解释 Java try-with-resources 的资源关闭顺序、异常处理和常见错误，给出一个简短示例。';
const app = await openApp();
let conversationId;
let outcome;
try {
  const config = await app.call('getExecutionDefaults');
  if (config.leadAgentId !== 'cli:qoder' || !config.selectedCliAgents?.includes('cli:qoder')) {
    throw Error('当前源与本探针核对的 Qoder 不一致，停止；不更换用户源');
  }
  await app.cdp.evaluate(`(() => {
    window.__uiAnswerProbe = { events: [] };
    window.__uiAnswerProbe.off = window.agentAPI.onConversationEvent(event => {
      if (event.type === 'answer.delta') window.__uiAnswerProbe.events.push({ type: event.type, conversationId: event.conversationId, channelId: event.channelId, at: Date.now() });
    });
  })()`);
  const created = await app.call('submitConversation', {
    text: prompt, permissionPreset: 'read-only', workspaceMode: 'engineering',
    taskKindOverride: 'analysis', executionConfig: config
  });
  conversationId = created.conversationId;
  if (!conversationId) throw Error('没有返回探针会话 ID');
  const deadline = Date.now() + 180_000;
  let opened = false;
  let detached = false;
  let detachedTop;
  let stableReading = true;
  let maxGap = 0;
  let observedLive = false;
  while (Date.now() < deadline) {
    if (!opened) {
      opened = await app.cdp.evaluate(`(() => {
        const row = Array.from(document.querySelectorAll('.task-item')).find(node => node.textContent.includes('请解释 Java try-with-resources'));
        if (!row) return false;
        row.click(); return true;
      })()`);
    }
    const conversation = await app.call('getConversation', conversationId);
    const layout = await app.cdp.evaluate(`(() => {
      const scroll = document.querySelector('.scroll.is-session');
      return { top:scroll?.scrollTop, gap:scroll ? scroll.scrollHeight-scroll.scrollTop-scroll.clientHeight : null,
        height:scroll?.scrollHeight, viewport:scroll?.clientHeight,
        live:document.querySelectorAll('.channel-card.is-live').length,
        overlay:Boolean(document.querySelector('vite-error-overlay')) };
    })()`);
    if (layout.overlay) throw Error('真实流式期间出现渲染错误');
    if (layout.live) observedLive = true;
    if (opened && !detached && layout.live && layout.height > layout.viewport + 160) {
      detachedTop = await app.cdp.evaluate(`(() => { const scroll=document.querySelector('.scroll'); scroll.dispatchEvent(new WheelEvent('wheel',{deltaY:-400})); scroll.scrollTop=20; return scroll.scrollTop; })()`);
      detached = true;
    } else if (detached && layout.live && Math.abs(layout.top - detachedTop) > 2) stableReading = false;
    else if (opened && !detached && layout.gap !== null) maxGap = Math.max(maxGap, layout.gap);
    if (['answered', 'failed', 'cancelled', 'awaiting_user'].includes(conversation.status)) {
      const messages = await app.call('getConversationMessages', conversationId);
      const answers = messages.filter(message=>message.role==='channel' && message.channelId!=='__routing__' && message.text?.trim());
      const deltaEvents = await app.cdp.evaluate(`window.__uiAnswerProbe.events.filter(event=>event.conversationId===${JSON.stringify(conversationId)})`);
      outcome = {
        conversationId, status:conversation.status, error:conversation.error,
        channels:conversation.channels, taskId:conversation.taskId ?? null,
        source:config.leadAgentId, observedLive, deltaEvents:deltaEvents.length,
        detachedDuringStream:detached, stableReading, maxGapBeforeDetach:maxGap,
        answers:answers.map(message=>({messageId:message.messageId,channelId:message.channelId,characters:message.text?.length ?? 0})),
        passed:conversation.status==='answered' && observedLive && deltaEvents.length>0 && stableReading && answers.length>0
      };
      break;
    }
    await new Promise(resolve=>setTimeout(resolve,300));
  }
  if (!outcome) throw Error('探针到达有界超时，保留会话与原源，不换源补跑');
  await app.cdp.evaluate('document.querySelector(".session-follow-latest")?.click()');
  await new Promise(resolve=>setTimeout(resolve,250));
  const screenshot = await app.cdp.send('Page.captureScreenshot',{format:'png'});
  fs.writeFileSync(path.join(dir,'qoder-answer.png'),Buffer.from(screenshot.data,'base64'));
  console.log(JSON.stringify(outcome));
  if (!outcome.passed) process.exitCode=1;
} finally {
  await app.cdp.evaluate('window.__uiAnswerProbe?.off?.();delete window.__uiAnswerProbe').catch(()=>{});
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'qoder-answer.json'),JSON.stringify(outcome ?? {conversationId,status:'incomplete'},null,2));
  app.close();
}
