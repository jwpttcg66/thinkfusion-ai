/**
 * 真机：网页源出厂全关 + 右侧源窗口默认收起（2026-12-02）。
 *
 * 这一条只能真机验：默认值是两处（主进程 `pageCollapsed`、`BUILTIN_SOURCES`
 * 的 enabled），而「窗口看起来是收起的」是布局 + 原生视图边界的事，单测只能
 * 证明常量，证明不了界面上真的没有分栏。
 *
 * 口径：
 * - 自起一个隔离实例（`THINKFUSION_USER_DATA`），**不碰**默认数据目录；
 * - 隔离目录只拷模型配置，**不拷 sources.json**——要验的就是没有 sources.json
 *   时的出厂状态；
 * - 断言：页面状态 collapsed=true、五个网页源全 enabled=false、规划通道 null、
 *   来源栏 0 个按钮、没有建过任何 WebContentsView、设置页五个开关都是关 + 一句
 *   「网页源全部关闭」的说明；
 * - 收尾：杀进程组、比对真实 `agent-store.json` 的 sha256 前后一致。
 *
 * 一条命令跑完（别拆开调，dev 进程会随父进程结束被回收）：
 *   node scripts/verify-sources-default-off-live.mjs
 */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { connect, sleep } from './lib/cdp.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT_DIR = process.env.SOURCES_OFF_DIR
  ?? path.resolve(ROOT, '..', 'docs', 'delivery', 'verification', 'evidence', 'sources-default-off-20261202');
const PORT = Number(process.env.SOURCES_OFF_PORT ?? 9444);
const ENDPOINT = `http://127.0.0.1:${PORT}/json`;
const REAL_USER_DATA = path.join(os.homedir(), 'Library', 'Application Support', 'thinkfusion-ai');
const REAL_STORE = path.join(REAL_USER_DATA, 'agent-store.json');
const ISO_USER_DATA = process.env.SOURCES_OFF_USER_DATA ?? '/tmp/tf-sources-off-userdata';

/** 只拷「怎么连模型」，不拷「哪些网页开着」。 */
const CONFIG_FILES = [
  'api-keys.json', 'cloud-config.json', 'execution-defaults.json', 'permission-preset.json',
  'sources.json', 'settings.json', 'capabilities.json', 'cli-agents.json', 'cli-capabilities.json',
  'collaboration-mode.json', 'expertise.json', 'profile.json', 'workspaces.json',
  'workspace-state.json', 'code-intelligence.json'
];

const checks = [];
const evidence = { startedAt: new Date().toISOString(), endpoint: ENDPOINT, isolated: ISO_USER_DATA };
let failed = 0;

function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  checks.push({ label, ok, actual, expected });
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : `（实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}）`}`);
}

function checkTrue(label, value, detail) {
  checks.push({ label, ok: Boolean(value), detail: detail ?? null });
  if (!value) failed += 1;
  console.log(`${value ? 'ok  ' : 'FAIL'} ${label}${detail ? `（${detail}）` : ''}`);
}

const sha256 = file => (fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null);

function prepareIsolatedData() {
  fs.rmSync(ISO_USER_DATA, { recursive: true, force: true });
  fs.mkdirSync(ISO_USER_DATA, { recursive: true });
  const copied = [];
  for (const name of CONFIG_FILES) {
    if (name === 'sources.json') continue; // 要验的就是「没有这个文件」
    const from = path.join(REAL_USER_DATA, name);
    if (!fs.existsSync(from)) continue;
    fs.copyFileSync(from, path.join(ISO_USER_DATA, name));
    copied.push(name);
  }
  evidence.copiedConfig = copied;
  evidence.hasSourcesFile = fs.existsSync(path.join(ISO_USER_DATA, 'sources.json'));
}

async function waitForTarget(timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(ENDPOINT);
      if (response.ok) {
        const targets = await response.json();
        const app = targets.find(target => target.type === 'page' && /localhost:5\d{3}|index\.html/.test(target.url))
          ?? targets.find(target => target.type === 'page' && target.title === 'ThinkFusion');
        if (app) return app;
      }
    } catch {
      /* 还没起来 */
    }
    await sleep(500);
  }
  throw new Error('CDP 目标在 120 秒内没有出现');
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const storeBefore = sha256(REAL_STORE);
  evidence.realStoreBefore = storeBefore;
  prepareIsolatedData();

  execFileSync('npm', ['run', 'build:agent'], { cwd: ROOT, stdio: 'inherit' });

  const child = spawn(
    'npx',
    ['electron-vite', 'dev', '--noSandbox', '--remoteDebuggingPort', String(PORT)],
    {
      cwd: ROOT,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, THINKFUSION_USER_DATA: ISO_USER_DATA }
    }
  );
  const logs = [];
  child.stdout.on('data', chunk => logs.push(String(chunk)));
  child.stderr.on('data', chunk => logs.push(String(chunk)));

  let cdp = null;
  try {
    const target = await waitForTarget();
    evidence.target = { url: target.url, title: target.title };
    cdp = await connect(target);

    // 首帧落地：等 agentAPI 与 sources 都到位，别把「还在初始化」当成「全关」。
    await sleep(1500);

    const pageState = await cdp.evaluate('window.agentAPI.getPageState()');
    evidence.pageState = pageState;
    check('页面默认收起', pageState?.collapsed, true);
    check('没有分离的页面窗口', pageState?.detachedId, null);

    const sources = await cdp.evaluate('window.agentAPI.getSources()');
    evidence.sources = {
      ids: (sources?.sources ?? []).map(source => source.id),
      enabled: (sources?.sources ?? []).filter(source => source.enabled).map(source => source.id),
      activeId: sources?.activeId ?? null,
      planningId: sources?.planningId ?? null
    };
    check('出厂仍是五个提供商', evidence.sources.ids, ['deepseek', 'chatgpt', 'kimi', 'gemini', 'workbuddy']);
    check('一个都没开', evidence.sources.enabled, []);
    check('全关时没有「当前网页源」，不残留 DeepSeek', evidence.sources.activeId, '');
    check('没有规划通道', evidence.sources.planningId, null);

    // 来源栏还挂着 CLI / 终端按钮，所以只数「网页源」那一类。
    const railButtons = await cdp.evaluate(
      `document.querySelectorAll('.source-rail .rail-btn:not(.cli):not(.terminal)').length`
    );
    check('来源栏没有网页按钮', railButtons, 0);
    const railToggle = await cdp.evaluate(
      `(() => { const el = document.querySelector('.source-rail .rail-toggle'); return el ? el.getAttribute('aria-label') : null; })()`
    );
    check('收起态的开关写着「展开网页」', railToggle, '展开网页');

    const bounds = await cdp.evaluate('window.agentAPI.getViewBounds()');
    evidence.viewBounds = bounds ?? {};
    check('没有为任何网页建视图', Object.keys(bounds ?? {}).length, 0);

    // 通道清单是「网页 + CLI」两类的并集（CLI 也是回答源），所以网页关掉之后
    // 剩下的只该是 CLI；用网页 id 过滤，不能直接数总数。
    const channels = await cdp.evaluate('window.agentAPI.getChannelStatuses()');
    const pageChannels = (channels ?? []).filter(channel =>
      ['deepseek', 'chatgpt', 'kimi', 'gemini', 'workbuddy'].includes(channel.id)
    );
    evidence.channels = {
      total: (channels ?? []).length,
      page: pageChannels.map(channel => channel.id),
      cli: (channels ?? []).filter(channel => !['deepseek', 'chatgpt', 'kimi', 'gemini', 'workbuddy'].includes(channel.id)).map(channel => channel.id)
    };
    check('网页通道一条都不剩', evidence.channels.page, []);

    // 布局：应用列表自占整窗（右边只留 46px 来源栏）。
    const layout = await cdp.evaluate(`(() => {
      const rail = document.querySelector('.source-rail');
      return {
        inner: window.innerWidth,
        rail: rail ? Math.round(rail.getBoundingClientRect().width) : 0,
        pagePane: document.querySelector('.page-pane') ? Math.round(document.querySelector('.page-pane').getBoundingClientRect().width) : null
      };
    })()`);
    evidence.layout = layout;
    check('来源栏仍然留着（46px，收起的唯一入口）', layout.rail, 46);
    checkTrue('没有可见的网页分栏', layout.pagePane === null || layout.pagePane <= 0, JSON.stringify(layout));

    const shotCollapsed = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT_DIR, '01-collapsed.png'), Buffer.from(shotCollapsed.data, 'base64'));

    // 设置页：五个开关都是关 + 一句说明。
    await cdp.evaluate(`document.querySelector('.side-foot-btn[aria-label="设置"]').click()`);
    await sleep(600);
    const panel = await cdp.evaluate(`(() => {
      const panel = document.querySelector('.settings-panel');
      if (!panel) return { open: false };
      // 模型页里有两组列表：网页源（五个提供商）和云端 API 模型。只取网页源那组。
      const lists = [...panel.querySelectorAll('.settings-list')].map(list =>
        [...list.querySelectorAll('.settings-row')].map(row => ({
          name: row.querySelector('.settings-row-name')?.textContent ?? '',
          checked: row.querySelector('.settings-switch')?.getAttribute('aria-checked') ?? '',
          disabled: Boolean(row.querySelector('.settings-switch')?.disabled)
        }))
      );
      const web = lists.find(rows => rows.some(row => row.name === 'WorkBuddy')) ?? [];
      return {
        open: true,
        names: web.map(row => row.name),
        checked: web.map(row => row.checked),
        disabled: web.map(row => row.disabled),
        hints: [...panel.querySelectorAll('.settings-hint, .settings-lead')].map(node => node.textContent ?? '')
      };
    })()`);
    evidence.panel = panel;
    check('设置页打开了', panel.open, true);
    check('五个开关全部是关', panel.checked, ['false', 'false', 'false', 'false', 'false']);
    check('开关都能点（没有「最后一个不许关」的禁用）', panel.disabled, [false, false, false, false, false]);
    checkTrue(
      '面板明说「网页源全部关闭」并指出仍可提问',
      panel.hints.some(text => text.includes('网页源全部关闭') && text.includes('模型')),
      panel.hints.find(text => text.includes('网页源全部关闭')) ?? '没找到说明'
    );

    const shotSettings = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT_DIR, '02-settings-all-off.png'), Buffer.from(shotSettings.data, 'base64'));

    cdp.close();
  } finally {
    evidence.logTail = logs.join('').split('\n').slice(-25).join('\n');
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      /* 已经退了 */
    }
    await sleep(2500);
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      /* 已经退了 */
    }
  }

  const storeAfter = sha256(REAL_STORE);
  evidence.realStoreAfter = storeAfter;
  check('真实数据目录的 store 一个字节没动', storeAfter, storeBefore);
}

main()
  .catch(error => {
    failed += 1;
    evidence.error = String(error?.stack ?? error);
    console.error(error);
  })
  .finally(() => {
    evidence.finishedAt = new Date().toISOString();
    evidence.checks = checks;
    evidence.failed = failed;
    evidence.passed = checks.filter(item => item.ok).length;
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, 'live.json'), `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(`\n${evidence.passed}/${checks.length} 通过，${failed} 失败 → ${OUT_DIR}`);
    process.exit(failed === 0 ? 0 : 1);
  });
