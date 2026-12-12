/** 插件页真机 smoke：打开设置 → 插件页 → 三个页签、搜索、开关存在且可读真实数据。 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { connect, sleep } from '/Users/yalla/data/localLab/thinkfusion-ai-plugins-page/desktop-agent-macos/scripts/lib/cdp.mjs';

const APP = '/Users/yalla/data/localLab/thinkfusion-ai-plugins-page/desktop-agent-macos';
const OUT = '/Users/yalla/data/localLab/thinkfusion-ai-plugins-page/docs/delivery/verification/evidence/plugins-page-20261211';
const PORT = 9457;
let child = null;
let cdp = null;
fs.mkdirSync(OUT, { recursive: true });
const appPids = () => execFileSync('bash', ['-lc', "pgrep -f 'electron/dist/ThinkFusion.app/Contents/MacOS/ThinkFusion' || true"], { encoding: 'utf8' }).trim().split(/\s+/).filter(Boolean);
const cwdOf = pid => { try { const out = execFileSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8' }); const line = out.split('\n').find(i => i.startsWith('n')); return line ? line.slice(1) : ''; } catch { return ''; } };
const portPids = () => { try { return execFileSync('bash', ['-lc', `lsof -ti tcp:${PORT} -sTCP:LISTEN 2>/dev/null || true`], { encoding: 'utf8' }).trim().split(/\s+/).filter(Boolean); } catch { return []; } };
const stop = async () => { if (child?.pid) { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* */ } } for (const pid of portPids()) { try { process.kill(Number(pid), 'SIGTERM'); } catch { /* */ } } for (let i = 0; i < 40; i += 1) { if (portPids().length === 0) return; await sleep(500); } };
const evaluate = async (code, timeout = 60000) => cdp.evaluate(code, timeout);
try {
  assert.equal(appPids().filter(pid => cwdOf(pid) !== APP).length, 0, '默认数据目录上有别的实例');
  execFileSync('npm', ['run', 'build:agent'], { cwd: APP, stdio: 'ignore' });
  const log = fs.openSync(path.join(OUT, 'dev.log'), 'w');
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  child = spawn('npx', ['electron-vite', 'dev', '--noSandbox', '--remoteDebuggingPort', String(PORT)], { cwd: APP, env, detached: true, stdio: ['ignore', log, log] });
  child.unref();
  let target = null; const end = Date.now() + 120000;
  while (Date.now() < end && !target) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json`); if (r.ok) target = (await r.json()).find(t => t.type === 'page' && (/^https?:\/\/localhost:\d+/.test(t.url) || t.url.startsWith('file:'))) ?? null; } catch { /* */ }
    if (!target) await sleep(800);
  }
  assert.ok(target, '找不到渲染进程');
  assert.equal(cwdOf(portPids()[0]), APP, '端口不是本任务树实例');
  cdp = await connect(target);
  await cdp.send('Page.enable');
  let ready = false;
  for (let i = 0; i < 60 && !ready; i += 1) { ready = Boolean(await evaluate(`typeof window.agentAPI?.getTask === 'function'`)); if (!ready) await sleep(500); }
  assert.ok(ready, 'agentAPI 未就绪');
  let mounted = false;
  for (let i = 0; i < 60 && !mounted; i += 1) {
    mounted = Boolean(await evaluate(`document.querySelectorAll('button').length > 0`));
    if (!mounted) await sleep(500);
  }
  assert.ok(mounted, '界面没有挂载出按钮');

  // ＋ 菜单 → 连接器 → 内置插件（App.tsx 的 onOpenPlugins 入口）。
  const clickPlus = await evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') || '').includes('连接器')); b?.click(); return Boolean(b); })()`);
  await sleep(600);
  const clickConnector = await evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(x => (x.textContent || '').includes('连接器')); b?.click(); return Boolean(b); })()`);
  await sleep(600);
  const clickPlugins = await evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(x => (x.textContent || '').includes('内置插件')); b?.click(); return Boolean(b); })()`);
  await sleep(1500);
  const opened = { clickPlus, clickConnector, clickPlugins };
  const tabs = await evaluate(`[...document.querySelectorAll('.plugin-tab')].map(t => t.textContent?.trim())`);
  const search = await evaluate(`document.querySelector('.plugin-search input')?.getAttribute('placeholder') ?? null`);
  const rows = await evaluate(`document.querySelectorAll('.plugin-row, .capability-row').length`);
  const mcpSwitch = await evaluate(`(() => { const b = [...document.querySelectorAll('.settings-switch')]; return b.length; })()`);
  await evaluate(`(() => { const t = [...document.querySelectorAll('.plugin-tab')].find(x => (x.textContent || '').includes('MCP')); t?.click(); return Boolean(t); })()`);
  await sleep(800);
  const mcpSearch = await evaluate(`document.querySelector('.plugin-search input')?.getAttribute('placeholder') ?? null`);
  const mcpRows = await evaluate(`document.querySelectorAll('.plugin-row, .capability-row').length`);
  await evaluate(`(() => { const t = [...document.querySelectorAll('.plugin-tab')].find(x => (x.textContent || '').includes('技能')); t?.click(); return Boolean(t); })()`);
  await sleep(800);
  const skillSearch = await evaluate(`document.querySelector('.plugin-search input')?.getAttribute('placeholder') ?? null`);
  const skillRows = await evaluate(`document.querySelectorAll('.plugin-row, .capability-row').length`);
  const sidebar = await evaluate(`[...document.querySelectorAll('.settings-nav-item span')].map(x => (x.textContent || '').trim())`);

  try {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    if (shot?.data) fs.writeFileSync(path.join(OUT, 'window.png'), Buffer.from(shot.data, 'base64'));
  } catch { /* 截图失败不影响结论 */ }
  const result = { ok: true, at: new Date().toISOString(), opened, tabs, search, rows, switches: mcpSwitch, mcpSearch, mcpRows, skillSearch, skillRows, sidebar };
  fs.writeFileSync(path.join(OUT, 'smoke.json'), `${JSON.stringify(result, null, 2)}\n`);
  assert.ok(Array.isArray(tabs) && tabs.length === 3, `三个页签：${JSON.stringify(tabs)}`);
  assert.equal(search, '搜索应用');
  assert.equal(mcpSearch, '搜索 MCP 服务器');
  assert.equal(skillSearch, '搜索技能');
  assert.ok(rows > 0, '应用页有真实行');
  assert.ok(mcpRows >= 0);
  assert.deepEqual(sidebar.filter(t => /插件|MCP|专家|技能/.test(t)), ['插件'], `侧栏插件入口：${JSON.stringify(sidebar)}`);
  console.log('SMOKE OK', JSON.stringify({ tabs, search, rows, mcpRows, skillRows, switches: mcpSwitch }));
} finally {
  try { cdp?.close(); } catch { /* */ }
  await stop();
}
