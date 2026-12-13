/**
 * 真机验收共用到具：附着同一个 dev:local 实例，统一版本检查、CDP 附着、
 * 有界超时与探针清理。
 *
 * 设计边界（AGENTS.md §10）：
 * - 不启动第二个 Electron，不设置 THINKFUSION_USER_DATA，不复制用户数据。
 * - 业务断言只读事件与文件；截图只用于视觉问题，且按需。
 * - 每个探针登记自己创建的 task/conversation/夹具，收尾时逐一删除并复查。
 * - 任何一步失败都要留下可核对的证据文件，不能把失败当成通过。
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { connect } from './cdp.mjs';

export const DEFAULT_ENDPOINT = 'http://127.0.0.1:9333/json';

export function endpointFromEnv() {
  return process.env.CDP_ENDPOINT ?? DEFAULT_ENDPOINT;
}

/** dev:local 的渲染进程 URL 是 localhost:5173，打包后才是 file:。 */
export function findAppTarget(targets) {
  const list = Array.isArray(targets) ? targets : [];
  return list.find(target => target.type === 'page' && target.url.startsWith('file:'))
    ?? list.find(target => target.type === 'page' && target.url.includes('localhost:5173'))
    ?? list.find(target => target.type === 'page' && target.title === 'ThinkFusion')
    ?? null;
}

/** 构建产物早于当前提交就说明实例是旧的；探针必须拒绝把旧版本当新版本验收。 */
export function isStaleBuild({ commitTimeMs, builtMtimeMs }) {
  if (!Number.isFinite(commitTimeMs) || !Number.isFinite(builtMtimeMs)) return true;
  return builtMtimeMs < commitTimeMs;
}

/**
 * 真机探针只读事件时，去掉界面专用的整份任务快照与大段正文。
 *
 * `task.updated` 会带上 `nativeHistory`（真实任务里单条就超过 100KB），
 * 一条长任务累计可达数 MB；CDP `Runtime.evaluate` 返回这种负载时浏览器
 * 会直接收掉 WebSocket。这里保留验收需要的标识、状态、参数、结果和检查
 * 结论，只截断正文输出，并丢掉 `round.delta` 的流式增量。
 */
export function compactTaskEvents(events) {
  const MAX_STRING = 2_000;
  const MAX_ARRAY = 100;
  const trimString = value => {
    if (value.length <= MAX_STRING) return value;
    const tail = value.slice(-MAX_STRING);
    // Node test 的 `ℹ tests/pass/fail` 汇总可能出现在大段失败明细之前；
    // 只保留尾部会把结构化失败数丢掉。验收趋势仍要基于真实汇总行，
    // 因此截断时额外保留这些摘要（已在尾部的不重复追加）。
    const summaryPatterns = [
      /^\s*(?:ℹ|#)\s*(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b.*$/gm,
      /^\s*CHECKPOINT_(?:GROUP|FAILED|EXIT_CODE|SHA|REFUSED)=.*$/gm
    ];
    const summary = [...new Set(summaryPatterns.flatMap(pattern =>
      [...value.matchAll(pattern)].map(match => match[0].trim())
    ))]
      .filter(line => line && !tail.includes(line))
      .slice(0, 40);
    return `…[truncated ${String(value.length - MAX_STRING)} chars]` +
      `${summary.length ? `\n…[structured summary]\n${summary.join('\n')}` : ''}\n${tail}`;
  };
  const walk = value => {
    if (typeof value === 'string') return trimString(value);
    if (Array.isArray(value)) return value.slice(0, MAX_ARRAY).map(walk);
    if (!value || typeof value !== 'object') return value;
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = walk(item);
    return out;
  };
  const compactReport = report => {
    if (!report || typeof report !== 'object') return report;
    const verification = report.verification && typeof report.verification === 'object'
      ? {
          verified: report.verification.verified,
          fullyVerified: report.verification.fullyVerified,
          plannedKinds: report.verification.plannedKinds,
          reasons: report.verification.reasons,
          changedFiles: report.verification.changedFiles,
          changedPaths: report.verification.changedPaths,
          checks: Object.fromEntries(
            Object.entries(report.verification.checks ?? {}).map(([kind, check]) => [
              kind,
              check && typeof check === 'object'
                ? {
                    status: check.status,
                    exitCode: check.exitCode,
                    command: check.command,
                    detail: check.detail,
                    stale: check.stale,
                    errors: check.errors,
                    warnings: check.warnings
                  }
                : check
            ])
          ),
          unresolvedChecks: report.verification.unresolvedChecks
        }
      : report.verification;
    return {
      reportId: report.reportId,
      roundId: report.roundId,
      status: report.status,
      nextAction: report.nextAction,
      verification,
      answer: report.answer
    };
  };
  return (Array.isArray(events) ? events : []).map(event => {
    if (!event || typeof event !== 'object') return event;
    if (event.type === 'task.updated') {
      const task = event.task && typeof event.task === 'object' ? event.task : {};
      const rest = { ...event };
      delete rest.task;
      return {
        ...walk(rest),
        task: {
          taskId: task.taskId,
          status: task.status,
          currentRoundId: task.currentRoundId,
          createdAt: task.createdAt,
          updatedAt: task.updatedAt,
          executionPolicy: walk(task.executionPolicy),
          acceptance: task.acceptance && typeof task.acceptance === 'object'
            ? { verdict: task.acceptance.verdict, unmet: walk(task.acceptance.unmet ?? []) }
            : task.acceptance,
          goalContract: task.goalContract && typeof task.goalContract === 'object'
            ? { status: task.goalContract.status, version: task.goalContract.version }
            : task.goalContract
        }
      };
    }
    if (event.type === 'round.delta') {
      return {
        at: event.at,
        eventId: event.eventId,
        type: event.type,
        taskId: event.taskId,
        roundId: event.roundId,
        modelCallId: event.modelCallId,
        streamId: event.streamId,
        participantId: event.participantId,
        purpose: event.purpose,
        mode: event.mode
      };
    }
    if (event.type === 'report.ready') {
      return { ...walk({ ...event, report: undefined }), report: walk(compactReport(event.report)) };
    }
    return walk(event);
  });
}

const COMPACT_EVENTS_FN = compactTaskEvents.toString();

/**
 * `getTask` 会带完整原生会话与动作记录，长任务里可达数 MB。验收只需要任务
 * 状态、目标、验收和策略，不能让每 30 秒一次的只读采集把 CDP 连接或状态
 * 文件拖死。重字段不传回探针，只留下条数供证据核对。
 */
export function compactTaskForProbe(task) {
  if (!task || typeof task !== 'object') return task;
  const result = { ...task };
  const counts = {};
  for (const [field, countField] of [
    ['nativeHistory', 'nativeHistoryCount'],
    ['nativeActions', 'nativeActionsCount'],
    ['cliDelegations', 'cliDelegationsCount'],
    ['selectedSkills', 'selectedSkillsCount'],
    ['sourceFacts', 'sourceFactsCount']
  ]) {
    if (Array.isArray(result[field])) counts[countField] = result[field].length;
    delete result[field];
  }
  delete result.acceptedConversationPlan;
  if (result.pendingInstruction && typeof result.pendingInstruction === 'object') {
    result.pendingInstruction = {
      id: result.pendingInstruction.id ?? null,
      text: typeof result.pendingInstruction.text === 'string'
        ? result.pendingInstruction.text.slice(0, 2_000)
        : null,
      at: result.pendingInstruction.at ?? null
    };
  }
  return { ...result, ...counts };
}

const COMPACT_TASK_FN = compactTaskForProbe.toString();

/**
 * 读取当前 git 提交与 out/main/index.js 的构建时间。
 * 只做只读检查，不改文件；返回 stale 时调用方应要求重启 dev:local。
 */
export function checkSourceVersion({
  repoRoot = path.resolve('..'),
  builtRelative = path.join('desktop-agent-macos', 'out', 'main', 'index.js')
} = {}) {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  const committedAt = execFileSync('git', ['show', '-s', '--format=%ct', 'HEAD'], {
    cwd: repoRoot, encoding: 'utf8'
  }).trim();
  const built = path.join(repoRoot, builtRelative);
  const builtMtimeMs = fs.existsSync(built) ? fs.statSync(built).mtimeMs : Number.NaN;
  const commitTimeMs = Number(committedAt) * 1000;
  return {
    head,
    commitTimeMs,
    builtMtimeMs: Number.isFinite(builtMtimeMs) ? builtMtimeMs : null,
    stale: isStaleBuild({ commitTimeMs, builtMtimeMs })
  };
}

/**
 * 附着已运行的 ThinkFusion。只附着，不启动；连通性用 1+1 这种无副作用表达式验证。
 */
export async function openApp({
  endpoint = endpointFromEnv(),
  evalTimeoutMs = 60_000,
  livenessTimeoutMs = 5_000,
  allowStaleBuild = process.env.PROBE_ALLOW_STALE_BUILD === '1'
} = {}) {
  const resolveTarget = async () => {
    const response = await fetch(endpoint);
    if (!response.ok) throw new Error(`CDP ${endpoint} 返回 ${response.status}`);
    const targets = await response.json();
    const target = findAppTarget(targets);
    if (!target) throw new Error(`CDP ${endpoint} 没有 ThinkFusion 渲染进程`);
    return target;
  };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const target = await resolveTarget();
  let cdp = await connect(target);
  try {
    const alive = await cdp.evaluate('1+1', livenessTimeoutMs);
    if (alive !== 2) throw new Error(`渲染进程无响应（1+1=${JSON.stringify(alive)}）`);
    const version = checkSourceVersion();
    if (version.stale && !allowStaleBuild) {
      throw new Error(
        `运行实例可能不是当前代码：HEAD ${version.head} 提交于 ${new Date(version.commitTimeMs).toISOString()}，` +
        `但 out/main/index.js 构建于 ${version.builtMtimeMs ? new Date(version.builtMtimeMs).toISOString() : '不存在'}。` +
        '请重启 dev:local 后重试（确需豁免设 PROBE_ALLOW_STALE_BUILD=1）。'
      );
    }
    // 真机长任务收口时，Chromium 偶发直接收掉页面 CDP WebSocket；页面本身
    // 没有重载（performance.timeOrigin 不变）。只读调用必须能重连后继续，
    // 否则会把真实完成/终态误记成探针失败。写操作不在这一层自动重试，
    // 避免重复提交、暂停或取消。
    let reconnecting = null;
    const reconnect = async () => {
      if (reconnecting) return reconnecting;
      reconnecting = (async () => {
        let lastError = null;
        for (let attempt = 0; attempt < 12; attempt += 1) {
          try {
            const next = await connect(await resolveTarget());
            const nextAlive = await next.evaluate('1+1', livenessTimeoutMs);
            if (nextAlive !== 2) {
              next.close();
              throw new Error(`重连后渲染进程无响应（1+1=${JSON.stringify(nextAlive)}）`);
            }
            const previous = cdp;
            cdp = next;
            try { previous.close(); } catch { /* 旧连接已经断开 */ }
            return;
          } catch (error) {
            lastError = error;
            await wait(Math.min(2_000, 200 * (attempt + 1)));
          }
        }
        throw new Error(`CDP 重连失败：${lastError instanceof Error ? lastError.message : String(lastError)}`);
      })().finally(() => { reconnecting = null; });
      return reconnecting;
    };
    const evaluate = async expression => {
      try {
        return await cdp.evaluate(expression, evalTimeoutMs);
      } catch (error) {
        if (!/CDP socket closed/.test(String(error))) throw error;
        await reconnect();
        return cdp.evaluate(expression, evalTimeoutMs);
      }
    };
    const call = async (method, arg) => {
      const expression = arg === undefined
        ? `window.agentAPI.${method}()`
        : `window.agentAPI.${method}(${JSON.stringify(arg)})`;
      return evaluate(expression);
    };
    const taskEvents = async taskId => evaluate(
      `window.agentAPI.getTaskEvents(${JSON.stringify(taskId)}).then(events => (${COMPACT_EVENTS_FN})(events))`
    );
    const taskSummary = async taskId => evaluate(
      `window.agentAPI.getTask(${JSON.stringify(taskId)}).then(task => (${COMPACT_TASK_FN})(task))`
    );
    return {
      get cdp() { return cdp; },
      call,
      evaluate,
      taskEvents,
      taskSummary,
      endpoint,
      target,
      version,
      close: () => cdp.close()
    };
  } catch (error) {
    cdp.close();
    throw error;
  }
}

/**
 * 探针状态：断言计数 + 清理登记 + 证据落盘。
 * 清理在 finally 统一执行，成功与失败都写证据文件。
 */
export function createProbe({ name, outDir, meta = {} }) {
  fs.mkdirSync(outDir, { recursive: true });
  const checks = [];
  const tasks = new Set();
  const conversations = new Set();
  const fixtures = new Set();
  const cleanup = [];

  function check(label, ok, detail) {
    const passed = Boolean(ok);
    checks.push({ name: label, ok: passed, detail: detail ?? null });
    console.log(`${passed ? 'ok  ' : 'FAIL'}  ${label}${detail === undefined ? '' : ` · ${JSON.stringify(detail)}`}`);
    return passed;
  }

  function trackTask(taskId) { if (taskId) tasks.add(taskId); }
  function trackConversation(conversationId) { if (conversationId) conversations.add(conversationId); }
  function trackFixture(dir) { if (dir) fixtures.add(dir); }

  async function finalize({ call, extra = {}, setExitCode = true } = {}) {
    for (const taskId of tasks) {
      const entry = { kind: 'task', id: taskId };
      try {
        await call('cancelTask', taskId);
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
          const task = await call('getTask', taskId).catch(() => null);
          if (!task || ['cancelled', 'completed', 'failed'].includes(task.status)) break;
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        await call('deleteTask', taskId);
        entry.removed = !(await call('getTask', taskId));
      } catch (error) {
        entry.removed = false;
        entry.error = String(error);
      }
      cleanup.push(entry);
    }
    for (const conversationId of conversations) {
      const entry = { kind: 'conversation', id: conversationId };
      try {
        await call('deleteConversation', conversationId);
        entry.removed = !(await call('getConversation', conversationId));
      } catch (error) {
        entry.removed = false;
        entry.error = String(error);
      }
      cleanup.push(entry);
    }
    for (const dir of fixtures) {
      const entry = { kind: 'fixture', id: dir };
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        entry.removed = !fs.existsSync(dir);
      } catch (error) {
        entry.removed = false;
        entry.error = String(error);
      }
      cleanup.push(entry);
    }
    const summary = {
      ok: checks.filter(item => item.ok).length,
      fail: checks.filter(item => !item.ok).length
    };
    const evidence = {
      name,
      startedAt: meta.startedAt ?? new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      meta,
      checks,
      cleanup,
      summary,
      ...extra
    };
    const file = path.join(outDir, 'live.json');
    fs.writeFileSync(file, JSON.stringify(evidence, null, 2), 'utf8');
    console.log(`\n${summary.ok} passed, ${summary.fail} failed · ${file}`);
    if (setExitCode && summary.fail > 0) process.exitCode = 1;
    return evidence;
  }

  return { check, trackTask, trackConversation, trackFixture, finalize, checks, cleanup };
}

/** 视觉问题才调用：把当前 CDP 页面截图写到证据目录，返回绝对路径。 */
export async function captureScreenshot(cdp, outDir, filename) {
  const result = await cdp.send('Page.captureScreenshot', { format: 'png' }, 60_000);
  if (!result?.data) throw new Error('CDP 没有返回截图数据');
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, filename);
  fs.writeFileSync(file, Buffer.from(result.data, 'base64'));
  return file;
}
