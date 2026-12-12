/**
 * 本机对外 MCP 的 Unix Socket 宿主 + stdio 代理生成。
 *
 * 单写者：socket 由主进程（唯一写 agent-store 的进程）持有，外部客户端只是
 * 第二个调用方。代理是零依赖 Node 脚本，MCP 客户端把它当 stdio 服务器启动，
 * 代理把换行分隔的 JSON-RPC 转发到 socket。
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { RuntimeCaller } from '../../shared/mcp';
import { writeFileAtomic } from '../atomic-write';
import type { RuntimeApi } from '../runtime-api';
import { McpAccessStore } from './access';
import { McpServerSession } from './server';
import { failure, RPC_ERRORS } from './protocol';

const MAX_LINE_BYTES = 2 * 1024 * 1024;

export const PROXY_SOURCE = String.raw`#!/usr/bin/env node
/**
 * ThinkFusion MCP stdio 代理（由应用生成，不要手改）。
 *
 * 客户端把它当 stdio MCP Server 启动；它把每一行 JSON-RPC 转发到应用主进程
 * 的 Unix Socket，并在 initialize 时附带本机 token。代理不读应用数据，也不
 * 缓存任务状态。
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

function userDataDir() {
  if (process.env.THINKFUSION_USER_DATA) return process.env.THINKFUSION_USER_DATA;
  if (process.platform === 'win32' && process.env.APPDATA) return path.join(process.env.APPDATA, 'thinkfusion-ai');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'thinkfusion-ai');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'thinkfusion-ai');
}

function die(message) {
  process.stderr.write('thinkfusion-mcp: ' + message + '\n');
  process.exit(1);
}

const configPath = process.env.THINKFUSION_MCP_CONFIG || path.join(userDataDir(), 'mcp', 'server.json');
let config;
try {
  config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
} catch (error) {
  die('读不到 MCP 配置 ' + configPath + '：' + (error && error.message ? error.message : String(error)) +
      '（请先启动 ThinkFusion 桌面应用生成配置）');
}

const socketPath = process.env.THINKFUSION_MCP_SOCKET || config.socketPath;
const token = process.env.THINKFUSION_MCP_TOKEN || config.token;
if (!socketPath) die('配置缺少 socketPath');
if (!token) die('配置缺少 token');

const socket = net.createConnection(socketPath);
let connected = false;
let stdinBuffer = '';
let socketBuffer = '';
let stdinEnded = false;
const pendingStdin = [];

function sendChunk(chunk) {
  stdinBuffer += chunk;
  let index;
  while ((index = stdinBuffer.indexOf('\n')) >= 0) {
    const line = stdinBuffer.slice(0, index).trim();
    stdinBuffer = stdinBuffer.slice(index + 1);
    if (line) sendLine(line);
  }
}

function sendLine(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    socket.write(line + '\n');
    return;
  }
  if (message && message.method === 'initialize') {
    message.params = message.params || {};
    const meta = message.params._meta && typeof message.params._meta === 'object' ? message.params._meta : {};
    meta.thinkfusion = { ...(meta.thinkfusion || {}), token };
    message.params._meta = meta;
  }
  socket.write(JSON.stringify(message) + '\n');
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  if (!connected) {
    pendingStdin.push(chunk);
    return;
  }
  sendChunk(chunk);
});
process.stdin.on('end', () => {
  stdinEnded = true;
  if (connected) socket.end();
});

socket.on('connect', () => {
  connected = true;
  for (const chunk of pendingStdin) sendChunk(chunk);
  pendingStdin.length = 0;
  if (stdinEnded) socket.end();
});
socket.on('data', chunk => {
  socketBuffer += chunk.toString('utf8');
  let index;
  while ((index = socketBuffer.indexOf('\n')) >= 0) {
    const line = socketBuffer.slice(0, index).trim();
    socketBuffer = socketBuffer.slice(index + 1);
    if (line) process.stdout.write(line + '\n');
  }
});
socket.on('error', error => die('连接 ThinkFusion 失败：' + (error && error.message ? error.message : String(error))));
socket.on('close', () => process.exit(0));
`;

export interface McpServerInfo {
  socketPath: string;
  proxyPath: string;
  configPath: string;
  clientId: string;
  token: string;
  config: {
    mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
  };
}

export interface McpSocketServerOptions {
  runtime: RuntimeApi;
  /** 通常是 userData/mcp。 */
  rootDir: string;
  /** 默认客户端的授权工作区；默认用户的 home。 */
  allowedWorkspaces: string[];
  onProtocolEvent?: (event: { type: string; method?: string; callerId?: string; ok?: boolean; error?: string }) => void;
}

export class McpSocketServer {
  private readonly access: McpAccessStore;
  private readonly socketPath: string;
  private readonly proxyPath: string;
  private readonly configPath: string;
  private server: net.Server | null = null;
  private info: McpServerInfo | null = null;

  constructor(private readonly options: McpSocketServerOptions) {
    this.access = new McpAccessStore(options.rootDir);
    this.socketPath = path.join(options.rootDir, 'thinkfusion.sock');
    this.proxyPath = path.join(options.rootDir, 'thinkfusion-mcp.mjs');
    this.configPath = path.join(options.rootDir, 'server.json');
  }

  status(): McpServerInfo | null {
    return this.info;
  }

  accessStore(): McpAccessStore {
    return this.access;
  }

  async start(): Promise<McpServerInfo> {
    fs.mkdirSync(this.options.rootDir, { recursive: true, mode: 0o700 });
    const client = this.access.ensureDefaultClient({ allowedWorkspaces: this.options.allowedWorkspaces });
    fs.writeFileSync(this.proxyPath, PROXY_SOURCE, { mode: 0o755 });
    try {
      fs.chmodSync(this.proxyPath, 0o755);
    } catch {
      /* 文件系统不支持 chmod 时仍可被 node 读取 */
    }
    const config = {
      mcpServers: {
        thinkfusion: {
          command: 'node',
          args: [this.proxyPath]
        }
      }
    };
    this.info = {
      socketPath: this.socketPath,
      proxyPath: this.proxyPath,
      configPath: this.configPath,
      clientId: client.id,
      token: client.token,
      config
    };
    writeFileAtomic(this.configPath, JSON.stringify({
      version: 1,
      socketPath: this.socketPath,
      proxyPath: this.proxyPath,
      clientId: client.id,
      token: client.token,
      config
    }, null, 2), 0o600);

    if (this.server) return this.info;
    try {
      const stat = fs.lstatSync(this.socketPath);
      if (!stat.isSocket()) throw new Error(`MCP socket 路径已被非 socket 文件占用：${this.socketPath}`);
      fs.unlinkSync(this.socketPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    await new Promise<void>((resolve, reject) => {
      const server = net.createServer(socket => this.handleConnection(socket));
      server.once('error', reject);
      server.listen(this.socketPath, () => {
        server.removeListener('error', reject);
        server.on('error', error => {
          this.options.onProtocolEvent?.({ type: 'server-error', ok: false, error: error.message });
        });
        try {
          fs.chmodSync(this.socketPath, 0o600);
        } catch {
          /* best effort */
        }
        this.server = server;
        resolve();
      });
    });
    this.options.onProtocolEvent?.({ type: 'listening', ok: true });
    return this.info;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    try {
      fs.rmSync(this.socketPath, { force: true });
    } catch {
      /* best effort */
    }
  }

  private handleConnection(socket: net.Socket): void {
    const session = new McpServerSession({
      runtime: this.options.runtime,
      resolveCaller: (token: string): RuntimeCaller | null => this.access.resolve(token),
      ...(this.options.onProtocolEvent ? { onProtocolEvent: this.options.onProtocolEvent } : {})
    });
    let buffer = '';
    let queue: Promise<void> = Promise.resolve();
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > MAX_LINE_BYTES * 2) {
        socket.destroy(new Error('请求行超过上限'));
        return;
      }
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        queue = queue.then(async () => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            socket.write(`${JSON.stringify(failure(null, RPC_ERRORS.parse, 'JSON 解析失败'))}\n`);
            return;
          }
          const response = await session.handle(parsed);
          if (response && !socket.destroyed) socket.write(`${JSON.stringify(response)}\n`);
        }).catch(error => {
          if (!socket.destroyed) {
            socket.write(`${JSON.stringify(failure(null, RPC_ERRORS.internal, error instanceof Error ? error.message : String(error)))}\n`);
          }
        });
      }
    });
    socket.on('error', () => {
      /* 客户端断开不是应用错误 */
    });
  }
}
