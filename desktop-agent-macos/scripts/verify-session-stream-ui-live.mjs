import fs from 'node:fs';
import path from 'node:path';
import { openApp } from './lib/live-harness.mjs';

const evidenceDir = path.resolve('../docs/delivery/verification/evidence/main-session-stream-ui-20261203');
fs.mkdirSync(evidenceDir, { recursive: true });
const app = await openApp();
const checks = [];
const check = (name, pass, detail) => {
  checks.push({ name, pass: Boolean(pass), detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}`);
};
const wait = () => new Promise(resolve => setTimeout(resolve, 250));
const screenshot = async name => {
  const result = await app.cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(evidenceDir, name), Buffer.from(result.data, 'base64'));
};

try {
  if (!(await app.cdp.evaluate('Boolean(document.querySelector(".session-timeline"))'))) {
    const conversations = await app.call('getConversations');
    const linked = conversations.find(conversation => conversation.taskId);
    if (!linked) throw Error('默认数据中没有可验收的历史工程会话');
    await app.cdp.evaluate(`document.querySelector('[data-sidebar-id="${linked.conversationId}"]')?.click()`);
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  await app.cdp.evaluate('Array.from(document.querySelectorAll("button")).find(button=>button.textContent.trim()==="对话")?.click()');
  await new Promise(resolve => setTimeout(resolve, 700));
  const initial = await app.cdp.evaluate(`(() => {
    const scroll = document.querySelector('.scroll.is-session');
    const task = document.querySelector('.session-timeline');
    if (!scroll || !task) throw Error('必须先打开一条真实工程任务');
    window.__sessionUiOriginalTop = scroll.scrollTop;
    window.__sessionUiOriginalFocus = document.activeElement;
    return { taskId: task.dataset.taskId, models: task.querySelectorAll('.session-model').length,
      tools: task.querySelectorAll('[data-step-id]').length,
      deliverables: task.querySelectorAll('.chat-deliverable').length,
      overlays: document.querySelectorAll('vite-error-overlay').length };
  })()`);
  check('真实历史任务活动流已加载', initial.models > 0 && initial.tools > 0 && initial.overlays === 0, initial);
  check('最终目标物仍可见', initial.deliverables > 0, initial.deliverables);
  const beforeClock = await app.cdp.evaluate('document.querySelector(".session-status-summary time")?.textContent');
  await screenshot('history.png');
  await app.cdp.evaluate(`(() => {
    const content = document.querySelector('.scroll.is-session > .inner');
    const probe = document.createElement('div');
    probe.dataset.uiReplay = 'controlled-layout-test';
    probe.style.cssText = 'white-space:pre-wrap;padding:12px';
    probe.textContent = '受控布局测试（不是模型事件）\\n' + '布局增长样本\\n'.repeat(160);
    content.append(probe);
  })()`);
  await wait();
  await app.cdp.evaluate('document.querySelector(".session-follow-latest")?.click()');
  await wait();
  await app.cdp.evaluate('document.querySelector("[data-ui-replay]").append("后续增量\\n".repeat(30))');
  await wait();
  const followed = await app.cdp.evaluate('(()=>{const s=document.querySelector(".scroll");return s.scrollHeight-s.scrollTop-s.clientHeight})()');
  check('跟随模式下布局增长仍贴底', followed < 5, followed);
  await app.cdp.evaluate('document.querySelector("[data-ui-replay]").textContent="受控内容收缩\\n"');
  await wait();
  await app.cdp.evaluate('document.querySelector("[data-ui-replay]").append("再次增长\\n".repeat(90))');
  await wait();
  const resizedGap = await app.cdp.evaluate('(()=>{const s=document.querySelector(".scroll");return s.scrollHeight-s.scrollTop-s.clientHeight})()');
  check('内容收缩再增长不被误判为用户上翻', resizedGap < 5, resizedGap);
  const detachedTop = await app.cdp.evaluate(`(() => {
    const scroll = document.querySelector('.scroll');
    scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -700 }));
    scroll.scrollTop = 160;
    return scroll.scrollTop;
  })()`);
  await wait();
  await app.cdp.evaluate('document.querySelector("[data-ui-replay]").append("继续增量\\n".repeat(30))');
  await wait();
  const detached = await app.cdp.evaluate('({top:document.querySelector(".scroll").scrollTop,button:!!document.querySelector(".session-follow-latest")})');
  check('上翻后新增内容不抢阅读位置', Math.abs(detached.top - detachedTop) < 2, detached);
  check('离开最新区域出现返回入口', detached.button);
  await app.cdp.evaluate('Array.from(document.querySelectorAll("button")).find(button=>button.textContent.trim()==="轨迹")?.click()');
  await wait();
  await app.cdp.evaluate('Array.from(document.querySelectorAll("button")).find(button=>button.textContent.trim()==="对话")?.click()');
  await wait();
  const restoredTop = await app.cdp.evaluate('document.querySelector(".scroll").scrollTop');
  check('切换详情页后恢复原阅读位置', Math.abs(restoredTop - detachedTop) < 2, { detachedTop, restoredTop });
  await app.cdp.evaluate('document.querySelector(".session-follow-latest")?.click()');
  await wait();
  const rejoined = await app.cdp.evaluate('(()=>{const s=document.querySelector(".scroll");return {gap:s.scrollHeight-s.scrollTop-s.clientHeight,button:!!document.querySelector(".session-follow-latest")}})()');
  check('点击返回后重新贴底', rejoined.gap < 5 && !rejoined.button, rejoined);
  await app.cdp.evaluate(`(() => {
    const input = document.querySelector('.dock textarea');
    if (!input || input.disabled) throw Error('当前输入框不可用');
    input.focus({ preventScroll: true });
    window.__sessionUiInput = input;
    document.querySelector('[data-ui-replay]').append('焦点测试增量\\n');
  })()`);
  await wait();
  check('内容更新不抢输入焦点', await app.cdp.evaluate('document.activeElement === window.__sessionUiInput'));
  await new Promise(resolve => setTimeout(resolve, 1200));
  const afterClock = await app.cdp.evaluate('document.querySelector(".session-status-summary time")?.textContent');
  check('已完成任务计时冻结', Boolean(beforeClock) && beforeClock === afterClock, { beforeClock, afterClock });
  check('胶囊不再显示伪造固定阶段百分比', await app.cdp.evaluate('!document.querySelector(".task-plan-nm, .task-plan-ring")'));
  check('模型输出保留轮次和真实调用关联', await app.cdp.evaluate('Array.from(document.querySelectorAll(".session-model")).some(n=>Boolean(n.dataset.roundId && n.dataset.callId))'));
  await app.cdp.evaluate('document.querySelector("[data-ui-replay]")?.remove(); document.querySelector(".scroll").scrollTop=0');
  await wait();
  await screenshot('activity-top.png');
  const details = await app.cdp.evaluate(`(() => {
    const nodes = Array.from(document.querySelectorAll('.session-timeline .chat-step'));
    const first = nodes[0];
    if (!first) return false;
    first.querySelector('summary').click();
    const scroll = document.querySelector('.scroll');
    scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
    scroll.scrollTop += first.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 36;
    window.__sessionUiTool = first;
    return true;
  })()`);
  await wait();
  check('工具原位展开且保留参数与原始结果', details && await app.cdp.evaluate('window.__sessionUiTool.open && !!window.__sessionUiTool.querySelector(".chat-step-sub pre") && !!window.__sessionUiTool.querySelector(".chat-step-output")'));
  await screenshot('tool-details.png');
  await app.cdp.evaluate('window.__sessionUiTool?.querySelector("summary")?.click()');
  await app.cdp.evaluate('document.querySelector(".session-follow-latest")?.click()');
  await wait();
  await screenshot('delivery.png');
} finally {
  await app.cdp.evaluate(`(() => {
    document.querySelector('[data-ui-replay]')?.remove();
    const scroll = document.querySelector('.scroll');
    if (scroll && typeof window.__sessionUiOriginalTop === 'number') scroll.scrollTop = window.__sessionUiOriginalTop;
    window.__sessionUiOriginalFocus?.focus?.({ preventScroll: true });
    delete window.__sessionUiOriginalTop; delete window.__sessionUiOriginalFocus;
    delete window.__sessionUiTool; delete window.__sessionUiInput;
  })()`).catch(() => {});
  fs.writeFileSync(path.join(evidenceDir, 'ui-interactions.json'), JSON.stringify({
    date: '2026-12-03', version: app.version, checks,
    scope: '默认数据目录真实窗口，历史真实任务；布局增长为明确标记的临时 DOM 测试，不冒充模型事件。',
    passed: checks.length > 0 && checks.every(check => check.pass)
  }, null, 2));
  app.close();
}
if (!checks.length || checks.some(check => !check.pass)) process.exitCode = 1;
