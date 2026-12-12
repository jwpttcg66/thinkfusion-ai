/**
 * 真机验收：输出页与对话流的目标物链接样式，且没有预览残留。
 *
 * 附着已有 dev:local 实例（CDP 9333），只用默认数据目录，不改源、不提交任务。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const outputDirectory = process.argv[2];
if (!outputDirectory) throw new Error('用法：node scripts/verify-artifact-link-live.mjs <新证据目录> [历史任务标题片段]');
const OUT = path.resolve(outputDirectory);
const taskTitle = process.argv[3] ?? '本机编写一个java';
await mkdir(OUT);

const list = await (await fetch('http://127.0.0.1:9333/json/list')).json();
const page = list.find(item => item.type === 'page' && item.title === 'ThinkFusion');
if (!page) throw new Error('没有找到 ThinkFusion 页面');
const ws = new WebSocket(page.webSocketDebuggerUrl);
let seq = 0;
const pending = new Map();
ws.onmessage = event => {
  const message = JSON.parse(event.data);
  if (pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); }
};
await new Promise(resolve => { ws.onopen = resolve; });
function call(method, params = {}) {
  return new Promise(resolve => {
    const id = ++seq;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const response = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (response.result.exceptionDetails) throw new Error(response.result.exceptionDetails.text);
  return response.result.result.value;
}
async function shot(name) {
  const response = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await writeFile(path.join(OUT, name), Buffer.from(response.result.data, 'base64'));
}
await call('Page.enable');
await call('Runtime.enable');

// 打开已有真实任务，不改源、不新建任务。
const opened = await evaluate(`(() => {
  const item = [...document.querySelectorAll('.task-title')].find(el => el.textContent.includes(${JSON.stringify(taskTitle)}));
  if (!item) return false;
  item.click();
  return true;
})()`);
if (!opened) throw new Error('侧栏没有找到已有任务');
await new Promise(resolve => setTimeout(resolve, 2000));

const clickTab = async label => {
  const ok = await evaluate(`(() => {
    const tab = [...document.querySelectorAll('button')].find(b => b.innerText.trim() === ${JSON.stringify(label)});
    if (!tab) return false;
    tab.click();
    return true;
  })()`);
  if (!ok) throw new Error(`没有找到 ${label} 页签`);
  await new Promise(resolve => setTimeout(resolve, 1000));
};

await clickTab('输出');
const output = await evaluate(`(() => {
  const links = [...document.querySelectorAll('.artifact-link')].map(el => ({
    text: el.textContent.trim(),
    title: el.title,
    tag: el.tagName,
    color: getComputedStyle(el).color,
    decoration: getComputedStyle(el).textDecorationLine
  }));
  const delivery = [...document.querySelectorAll('h5')].find(h => h.textContent.includes('目标物'))?.parentElement?.innerText.slice(0, 400) ?? '';
  return {
    links,
    delivery,
    previewPanels: document.querySelectorAll('.artifact-preview-pane, .artifact-preview').length,
    previewIpc: typeof window.agentAPI?.previewArtifact
  };
})()`);
await shot('01-output-artifact-links.png');

await clickTab('对话');
const chat = await evaluate(`(() => ({
  links: [...document.querySelectorAll('.artifact-link')].map(el => ({ text: el.textContent.trim(), title: el.title })),
  previewPanels: document.querySelectorAll('.artifact-preview-pane, .artifact-preview').length
}))()`);
await shot('02-conversation-artifact-links.png');

const report = {
  at: new Date().toISOString(),
  run: 'npm run dev:local（CDP 9333，默认数据目录）',
  task: taskTitle,
  source: '未改源；沿用任务已有来源',
  output,
  chat
};
await writeFile(path.join(OUT, 'live.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
ws.close();
if (output.links.length === 0 || chat.links.length === 0) {
  throw new Error('两处目标物链接未同时出现，详见 live.json');
}
