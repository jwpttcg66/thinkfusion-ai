#!/usr/bin/env node
/**
 * Claude-Mem -> ThinkFusion memoryEnhancer 适配器。
 *
 * 对宿主暴露契约要求的只读工具：
 * - health_check
 * - search_memory
 *
 * 底层启动并调用真实的 Claude-Mem MCP（`claude-mem mcp`），
 * 使用独立的 CLAUDE_MEM_HOME，避免改动用户的 agent 配置。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLAUDE_MEM_HOME = process.env.CLAUDE_MEM_HOME || '';
const vendoredCli = path.resolve(here, '../vendor/claude-mem/dist/npx-cli/index.js');
const CLAUDE_MEM_CLI = process.env.CLAUDE_MEM_CLI || (fs.existsSync(vendoredCli) ? vendoredCli : 'claude-mem');
const CLAUDE_MEM_VERSION = '17.4.0';
const PROJECT = process.env.CLAUDE_MEM_PROJECT || '';

function cliCommand(args) {
  return CLAUDE_MEM_CLI.endsWith('.js')
    ? [process.execPath, [CLAUDE_MEM_CLI, ...args]]
    : [CLAUDE_MEM_CLI, args];
}

function cliEnv() {
  return { ...process.env, ...(CLAUDE_MEM_HOME ? { HOME: CLAUDE_MEM_HOME } : {}) };
}

const TOOLS = [
  {
    name: 'health_check',
    description: 'Check the Claude-Mem MCP bridge.',
    inputSchema: { type: 'object', properties: { contractVersion: { type: 'number' } }, additionalProperties: true }
  },
  {
    name: 'observe_event',
    description: 'Store a redacted ThinkFusion task event in Claude-Mem.',
    inputSchema: {
      type: 'object',
      properties: { event: { type: 'object' } },
      required: ['event'],
      additionalProperties: false
    }
  },
  {
    name: 'search_memory',
    description: 'Search Claude-Mem observations and return lookup-only hits.',
    inputSchema: {
      type: 'object',
      properties: {
        queryId: { type: 'string' },
        query: { type: 'string' },
        scope: { type: 'object' },
        now: { type: 'number' },
        maxResults: { type: 'number' }
      },
      required: ['queryId', 'query', 'scope'],
      additionalProperties: true
    }
  }
];

class ClaudeMemClient {
  constructor() {
    this.child = null;
    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    this.ready = null;
  }

  ensureWorker() {
    return new Promise(resolve => {
      const [command, args] = cliCommand(['worker', 'start']);
      const child = spawn(command, args, { env: cliEnv(), stdio: 'ignore' });
      const timer = setTimeout(() => { child.kill('SIGTERM'); resolve(); }, 15_000);
      child.on('exit', () => { clearTimeout(timer); resolve(); });
      child.on('error', () => { clearTimeout(timer); resolve(); });
    });
  }

  start() {
    if (this.ready) return this.ready;
    this.ready = this.ensureWorker().then(() => new Promise((resolve, reject) => {
      const [command, args] = cliCommand(['mcp']);
      const child = spawn(command, args, { env: cliEnv(), stdio: ['pipe', 'pipe', 'inherit'] });
      this.child = child;
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => this.onData(chunk));
      child.on('exit', code => {
        for (const { reject: fail } of this.pending.values()) fail(new Error(`Claude-Mem MCP exited: ${code}`));
        this.pending.clear();
        this.child = null;
        this.ready = null;
      });
      this.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'thinkfusion-claude-mem-adapter', version: '1.0.0' }
      }, 20_000).then(result => {
        this.child?.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
        resolve(result);
      }, reject);
    }));
    return this.ready;
  }

  onData(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const waiter = this.pending.get(message.id);
      if (!waiter) continue;
      this.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(new Error(message.error.message || 'Claude-Mem MCP error'));
      else waiter.resolve(message.result);
    }
  }

  request(method, params, timeoutMs = 30_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Claude-Mem MCP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async callTool(name, args = {}, timeoutMs = 30_000) {
    await this.start();
    const result = await this.request('tools/call', { name, arguments: args }, timeoutMs);
    return result?.content?.map(item => item.text).filter(text => typeof text === 'string').join('\n') ?? '';
  }

  close() {
    this.child?.stdin.end();
    this.child?.kill('SIGTERM');
    this.child = null;
  }
}

const client = new ClaudeMemClient();

function searchIds(text) {
  const ids = [];
  for (const match of text.matchAll(/^\|\s*#(\d+)\s*\|/gm)) ids.push(Number(match[1]));
  return [...new Set(ids)];
}

function observationBlocks(text) {
  const blocks = text.split(/\n(?=#\d+ — )/);
  const parsed = [];
  for (const block of blocks) {
    const header = block.match(/^#(\d+) — (.+?)(?: \(([^)]+)\))?\n([\s\S]*)$/);
    if (!header) continue;
    const [, id, title, project, rest] = header;
    const lines = rest.split('\n');
    let index = 0;
    while (index < lines.length && lines[index].trim()) index += 1;
    const content = lines.slice(index + 1).join('\n').trim();
    parsed.push({ id: Number(id), title: title.trim(), project: project?.trim() ?? '', content });
  }
  return parsed;
}

function hitsFrom(queryScope, text) {
  return observationBlocks(text).map(block => ({
    sourceMemoryId: `claude-mem:${block.id}`,
    sourceRef: `claude-mem://observation/${block.id}`,
    provenance: `claude-mem${block.project ? ` project=${block.project}` : ''}`,
    sourceVersion: CLAUDE_MEM_VERSION,
    scope: queryScope,
    title: block.title || `Claude-Mem observation #${block.id}`,
    content: block.content || `Claude-Mem observation #${block.id}`,
    confidence: 0.6,
    observedAt: Date.now()
  }));
}

async function healthCheck() {
  try {
    await client.start();
    return { status: 'ok', checkedAt: Date.now(), version: CLAUDE_MEM_VERSION, detail: 'Claude-Mem MCP bridge' };
  } catch (error) {
    return { status: 'unavailable', checkedAt: Date.now(), version: CLAUDE_MEM_VERSION, detail: String(error?.message ?? error) };
  }
}

async function observeEvent(args) {
  const event = args?.event;
  if (!event || typeof event !== 'object') throw new Error('缺少 event');
  const summary = typeof event.summary === 'string' ? event.summary : '';
  const refs = Array.isArray(event.sourceRefs) ? event.sourceRefs.join(', ') : '';
  const title = `ThinkFusion ${event.eventType || 'task'}: ${summary.slice(0, 60) || event.eventId}`;
  const text = [
    summary,
    refs ? `来源：${refs}` : '',
    event.scope ? `作用域：${event.scope.scope} ${event.scope.scopeId}` : ''
  ].filter(Boolean).join('\n');
  await client.callTool('save_memory', {
    text,
    title,
    project: PROJECT || 'thinkfusion',
    metadata: { source: 'thinkfusion', eventId: event.eventId, taskId: event.taskId }
  }, 60_000);
  return { candidates: [] };
}

async function searchMemory(args) {
  const query = typeof args?.query === 'string' ? args.query : '';
  const scope = args?.scope;
  const limit = Math.max(1, Math.min(Number(args?.maxResults) || 10, 50));
  if (!query || !scope) throw new Error('缺少 query 或 scope');
  const index = await client.callTool('search', {
    query,
    limit,
    ...(PROJECT ? { project: PROJECT } : {})
  }, 60_000);
  const ids = searchIds(index).slice(0, limit);
  if (!ids.length) return { hits: [] };
  const details = await client.callTool('get_observations', { ids }, 60_000);
  return { hits: hitsFrom(scope, details).slice(0, limit) };
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function handle(message) {
  const { id, method, params } = message;
  if (method === undefined) return;
  const respond = result => send({ jsonrpc: '2.0', id, result });
  const fail = error => send({ jsonrpc: '2.0', id, error: { code: -32000, message: String(error?.message ?? error) } });
  switch (method) {
    case 'initialize':
      return respond({
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'claude-mem-adapter', version: '1.0.0' }
      });
    case 'notifications/initialized':
      return;
    case 'ping':
      return respond({});
    case 'tools/list':
      return respond({ tools: TOOLS });
    case 'tools/call': {
      const name = params?.name;
      const args = params?.arguments ?? {};
      const work = name === 'health_check'
        ? healthCheck()
        : name === 'observe_event'
          ? observeEvent(args)
          : name === 'search_memory'
            ? searchMemory(args)
            : Promise.reject(new Error(`未知工具：${name}`));
      return work.then(payload => respond({
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        structuredContent: payload
      }), fail);
    }
    default:
      return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    try { handle(JSON.parse(line)); } catch (error) { process.stderr.write(`bad message: ${String(error)}\n`); }
  }
});
process.stdin.on('end', () => { client.close(); });
process.on('SIGTERM', () => { client.close(); process.exit(0); });
