/**
 * 通用 stdio LSP 客户端：一份 JSON-RPC 连接，服务任意「说标准 LSP」的语言服务器。
 *
 * 与 tsserver 客户端的分工：
 * - tsserver 说自己的协议，保留原实现；
 * - 这里只处理标准 LSP（`initialize` / `didOpen` / `definition` / `references` /
 *   `hover` / `documentSymbol` / `publishDiagnostics`），Java 的 JDT LS 与
 *   Python 的 pyright / basedpyright / pylsp 走这条。
 *
 * 不伪造结果：服务没启动、没声明能力、诊断没在时限内发布，都明确报错，
 * 不返回空数组冒充「没有问题」。
 *
 * 查询串行：同一个服务器一次只跑一个文档生命周期，didOpen/didClose 不会和
 * 另一个查询交错。不同工作区是不同实例，互不影响。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MessageDecoder, encodeMessage } from './framing';
import type {
  CodeDiagnostic,
  CodeHover,
  CodeLocation,
  CodePosition,
  CodeSymbol,
  LanguageServerClient
} from './types';

export interface StdioLspClientOptions {
  root: string;
  command: string;
  args: readonly string[];
  /** 结果里标注的来源，例如 jdtls。 */
  source: string;
  env?: NodeJS.ProcessEnv;
  initializationOptions?: unknown;
  /** 回答 workspace/configuration 的静态配置（按 section 取值）。 */
  configuration?: unknown;
  requestTimeoutMs?: number;
  initializeTimeoutMs?: number;
  diagnosticsTimeoutMs?: number;
  maxMessageBytes?: number;
  maxDocumentBytes?: number;
  languageId?: (file: string) => string;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface PushWaiter {
  after: number;
  resolve: (published: boolean) => void;
  timer: NodeJS.Timeout;
}

interface OpenedDocument {
  version: number;
  fingerprint: string;
}

interface WireServerCapabilities {
  positionEncoding?: string;
  textDocumentSync?: number | { openClose?: boolean; change?: number };
  definitionProvider?: unknown;
  referencesProvider?: unknown;
  hoverProvider?: unknown;
  documentSymbolProvider?: unknown;
  diagnosticProvider?: unknown;
}

interface JsonRpcFrame {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
}

const DEFAULT_MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  '.java': 'java',
  '.ts': 'typescript',
  '.tsx': 'typescriptreact',
  '.js': 'javascript',
  '.jsx': 'javascriptreact',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.json': 'json',
  '.py': 'python',
  '.pyi': 'python',
  '.go': 'go',
  '.rs': 'rust'
};

export class StdioLspClient implements LanguageServerClient {
  readonly source: string;
  private readonly root: string;
  private readonly command: string;
  private readonly args: readonly string[];
  private readonly env: NodeJS.ProcessEnv;
  private readonly initializationOptions: unknown;
  private readonly configuration: unknown;
  private readonly requestTimeoutMs: number;
  private readonly initializeTimeoutMs: number;
  private readonly diagnosticsTimeoutMs: number;
  private readonly decoder: MessageDecoder;
  private readonly maxDocumentBytes: number;
  private readonly languageIdFor: (file: string) => string;

  private process: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | null = null;
  private disposed = false;
  private nextId = 1;
  private capabilities: WireServerCapabilities = {};
  private readonly pending = new Map<number, PendingRequest>();
  private readonly opened = new Map<string, OpenedDocument>();
  private readonly diagnosticsByUri = new Map<string, CodeDiagnostic[]>();
  private readonly pushSeq = new Map<string, number>();
  private readonly pushWaiters = new Map<string, PushWaiter[]>();
  private stderrTail = '';
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: StdioLspClientOptions) {
    this.root = options.root;
    this.command = options.command;
    this.args = options.args;
    this.source = options.source;
    this.env = options.env ?? process.env;
    this.initializationOptions = options.initializationOptions;
    this.configuration = options.configuration ?? {};
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.initializeTimeoutMs = options.initializeTimeoutMs ?? 60_000;
    this.diagnosticsTimeoutMs = options.diagnosticsTimeoutMs ?? 15_000;
    this.decoder = new MessageDecoder(options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES);
    this.maxDocumentBytes = options.maxDocumentBytes ?? DEFAULT_MAX_DOCUMENT_BYTES;
    this.languageIdFor = options.languageId ?? defaultLanguageId;
  }

  async definition(position: CodePosition): Promise<CodeLocation[]> {
    return this.enqueue(() => this.queryLocations('textDocument/definition', position, false));
  }

  async references(position: CodePosition): Promise<CodeLocation[]> {
    return this.enqueue(() => this.queryLocations('textDocument/references', position, true));
  }

  async hover(position: CodePosition): Promise<CodeHover | null> {
    return this.enqueue(async () => {
      await this.ensureStarted();
      this.requireCapability('hoverProvider', 'textDocument/hover');
      await this.ensureOpen(position.file);
      const payload = await this.rpcRequest(
        'textDocument/hover',
        {
          textDocument: { uri: toFileUri(position.file) },
          position: toWirePosition(position)
        },
        this.requestTimeoutMs
      );
      return normalizeHover(payload);
    });
  }

  async symbols(file: string, max = 200): Promise<CodeSymbol[]> {
    return this.enqueue(async () => {
      await this.ensureStarted();
      this.requireCapability('documentSymbolProvider', 'textDocument/documentSymbol');
      await this.ensureOpen(file);
      const payload = await this.rpcRequest(
        'textDocument/documentSymbol',
        { textDocument: { uri: toFileUri(file) } },
        this.requestTimeoutMs
      );
      return normalizeSymbols(payload, file, this.root, max);
    });
  }

  async diagnostics(file: string): Promise<CodeDiagnostic[]> {
    return this.enqueue(async () => {
      await this.ensureStarted();
      const uri = toFileUri(file);
      // 先记下当前发布序号，再打开/重开文档：这样「打开后才发布的诊断」都算数，
      // 打开前残留的旧诊断不会被当成本次结果。
      const before = this.pushSeq.get(uri) ?? 0;
      if (this.opened.has(file)) await this.reopen(file);
      else await this.ensureOpen(file);

      if (this.supportsPullDiagnostics()) {
        try {
          const payload = await this.rpcRequest(
            'textDocument/diagnostic',
            { textDocument: { uri } },
            this.requestTimeoutMs
          );
          return normalizePullDiagnostics(payload, file, this.root, this.source);
        } catch {
          // 服务声明了 pull 但这次没答上来：继续等 push，不把失败当「没有诊断」。
        }
      }

      const published = await this.waitForPublish(uri, before);
      if (!published) {
        throw new Error(
          `LSP_TIMEOUT：${this.source} 没有在 ${String(Math.round(this.diagnosticsTimeoutMs / 1000))} 秒内为 ${relativePathForDisplay(file, this.root)} 发布诊断`
        );
      }
      return this.diagnosticsByUri.get(uri) ?? [];
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const failure = new Error(`LSP_DISPOSED：${this.source} 客户端已关闭`);
    this.failAll(failure);
    for (const waiters of this.pushWaiters.values()) {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve(false);
      }
    }
    this.pushWaiters.clear();

    const child = this.process;
    if (!child) return;
    // 先按协议告别，再按时间升级；不能只 kill，否则服务器来不及落盘索引。
    void this.write({ jsonrpc: '2.0', id: this.nextId++, method: 'shutdown', params: null }).catch(() => undefined);
    void this.write({ jsonrpc: '2.0', method: 'exit', params: null }).catch(() => undefined);
    setTimeout(() => {
      if (child.exitCode === null) {
        try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
      }
    }, 500).unref();
    setTimeout(() => {
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      }
    }, 3000).unref();
  }

  /** 启动一次；重复调用复用同一个启动 Promise。 */
  private ensureStarted(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error(`LSP_DISPOSED：${this.source} 客户端已关闭`));
    if (!this.startPromise) {
      this.startPromise = this.start().catch(error => {
        this.startPromise = null;
        throw error;
      });
    }
    return this.startPromise;
  }

  private async start(): Promise<void> {
    const child = spawn(this.command, [...this.args], {
      cwd: this.root,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe']
    }) as ChildProcessWithoutNullStreams;
    this.process = child;
    child.stdout.on('data', (chunk: Buffer) => this.consume(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      // 只留尾部用于报错，不把服务器日志灌进主进程日志。
      this.stderrTail = `${this.stderrTail}${chunk.toString('utf8')}`.slice(-4000);
    });
    child.on('exit', (code, signal) => this.handleExit(code, signal));
    child.on('error', error => {
      this.failAll(new Error(`LSP_UNAVAILABLE：${this.source} 启动失败：${error.message}`));
    });

    try {
      const rootUri = toFileUri(this.root);
      const result = await this.rpcRequest(
        'initialize',
        {
          // 不把 Electron 主进程 pid 交给子进程：它会去监控一个无关进程。
          processId: null,
          clientInfo: { name: 'ThinkFusion', version: '0.3.0' },
          rootUri,
          rootPath: this.root,
          workspaceFolders: [{ uri: rootUri, name: path.basename(this.root) || 'workspace' }],
          capabilities: CLIENT_CAPABILITIES,
          initializationOptions: this.initializationOptions ?? null
        },
        this.initializeTimeoutMs
      );
      const capabilities = initializeCapabilities(result);
      const encoding = capabilities.positionEncoding;
      if (encoding !== undefined && encoding !== 'utf-16') {
        throw new Error(
          `LSP_UNSUPPORTED_ENCODING：${this.source} 协商成 ${encoding}，当前只支持 utf-16`
        );
      }
      if (!supportsOpenClose(capabilities.textDocumentSync)) {
        throw new Error(`LSP_UNSUPPORTED_OPERATION：${this.source} 不支持 didOpen/didClose 文档生命周期`);
      }
      this.capabilities = capabilities;
      await this.notify('initialized', {});
    } catch (error) {
      try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
      this.process = null;
      throw error;
    }
  }

  private consume(chunk: Buffer): void {
    let messages: unknown[];
    try {
      messages = this.decoder.push(chunk);
    } catch (error) {
      this.failAll(asError(error));
      try { this.process?.kill('SIGTERM'); } catch { /* 已退出 */ }
      return;
    }
    for (const message of messages) this.dispatch(message);
  }

  private dispatch(message: unknown): void {
    if (message === null || typeof message !== 'object') return;
    const frame = message as JsonRpcFrame;
    if (typeof frame.method === 'string') {
      if (frame.id !== undefined && frame.id !== null) {
        void this.answerServerRequest(frame.id, frame.method, frame.params);
        return;
      }
      if (frame.method === 'textDocument/publishDiagnostics') this.acceptDiagnostics(frame.params);
      return;
    }
    if (typeof frame.id === 'number') this.settleResponse(frame.id, frame);
  }

  private settleResponse(id: number, frame: JsonRpcFrame): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (frame.error !== undefined) {
      const detail = frame.error.message ?? '没有错误说明';
      entry.reject(new Error(`LSP_SERVER_ERROR：${this.source} ${entry.method} 失败：${detail}`));
      return;
    }
    entry.resolve(frame.result);
  }

  private async answerServerRequest(id: number | string, method: string, params: unknown): Promise<void> {
    let result: unknown = null;
    let error: { code: number; message: string } | undefined;
    try {
      switch (method) {
        case 'workspace/configuration':
          result = this.answerConfiguration(params);
          break;
        case 'workspace/workspaceFolders':
          result = [{ uri: toFileUri(this.root), name: path.basename(this.root) || 'workspace' }];
          break;
        case 'client/registerCapability':
        case 'client/unregisterCapability':
        case 'window/workDoneProgress/create':
        case 'window/showMessageRequest':
          result = null;
          break;
        case 'workspace/applyEdit':
          throw new Error('workspace/applyEdit is not permitted by this host');
        default:
          throw new Error(`unsupported server request: ${method}`);
      }
    } catch (caught) {
      error = { code: -32601, message: asError(caught).message };
    }
    await this.write({
      jsonrpc: '2.0',
      id,
      ...(error ? { error } : { result })
    }).catch(() => undefined);
  }

  private answerConfiguration(params: unknown): unknown[] {
    const items = (params as { items?: unknown } | null)?.items;
    if (!Array.isArray(items)) return [];
    return items.map(item => {
      const section = (item as { section?: unknown } | null)?.section;
      return this.lookupConfiguration(typeof section === 'string' ? section : undefined);
    });
  }

  private lookupConfiguration(section?: string): unknown {
    let current: unknown = this.configuration;
    if (!section) return current;
    for (const part of section.split('.')) {
      if (current === null || typeof current !== 'object') return null;
      current = (current as Record<string, unknown>)[part];
    }
    return current ?? null;
  }

  private acceptDiagnostics(params: unknown): void {
    const record = params as { uri?: unknown; diagnostics?: unknown } | null;
    if (!record || typeof record.uri !== 'string') return;
    const uri = record.uri;
    const list = normalizeDiagnosticItems(record.diagnostics, uri, this.root, this.source);
    this.diagnosticsByUri.set(uri, list);
    const seq = (this.pushSeq.get(uri) ?? 0) + 1;
    this.pushSeq.set(uri, seq);
    const waiters = this.pushWaiters.get(uri);
    if (!waiters) return;
    const remaining: PushWaiter[] = [];
    for (const waiter of waiters) {
      if (seq > waiter.after) {
        clearTimeout(waiter.timer);
        waiter.resolve(true);
      } else {
        remaining.push(waiter);
      }
    }
    if (remaining.length > 0) this.pushWaiters.set(uri, remaining);
    else this.pushWaiters.delete(uri);
  }

  private waitForPublish(uri: string, after: number): Promise<boolean> {
    if ((this.pushSeq.get(uri) ?? 0) > after) return Promise.resolve(true);
    return new Promise<boolean>(resolve => {
      const timer = setTimeout(() => {
        const waiters = this.pushWaiters.get(uri);
        if (waiters) {
          const remaining = waiters.filter(item => item !== waiter);
          if (remaining.length > 0) this.pushWaiters.set(uri, remaining);
          else this.pushWaiters.delete(uri);
        }
        resolve(false);
      }, this.diagnosticsTimeoutMs);
      const waiter: PushWaiter = { after, resolve, timer };
      const waiters = this.pushWaiters.get(uri) ?? [];
      waiters.push(waiter);
      this.pushWaiters.set(uri, waiters);
    });
  }

  private async queryLocations(
    method: 'textDocument/definition' | 'textDocument/references',
    position: CodePosition,
    includeDeclaration: boolean
  ): Promise<CodeLocation[]> {
    await this.ensureStarted();
    this.requireCapability(
      method === 'textDocument/definition' ? 'definitionProvider' : 'referencesProvider',
      method
    );
    await this.ensureOpen(position.file);
    const payload = await this.rpcRequest(
      method,
      {
        textDocument: { uri: toFileUri(position.file) },
        position: toWirePosition(position),
        ...(includeDeclaration ? { context: { includeDeclaration: true } } : {})
      },
      this.requestTimeoutMs
    );
    return normalizeLocations(payload, this.root);
  }

  private requireCapability(capability: keyof WireServerCapabilities, method: string): void {
    const value = this.capabilities[capability];
    if (value === undefined || value === false) {
      throw new Error(`LSP_UNSUPPORTED_OPERATION：${this.source} 不支持 ${method}`);
    }
  }

  private supportsPullDiagnostics(): boolean {
    const value = this.capabilities.diagnosticProvider;
    return value !== undefined && value !== false;
  }

  private async ensureOpen(file: string): Promise<void> {
    const fingerprint = this.fingerprint(file);
    const existing = this.opened.get(file);
    if (existing?.fingerprint === fingerprint) return;
    if (existing) await this.closeDocument(file);
    await this.openDocument(file, fingerprint);
  }

  private async reopen(file: string): Promise<void> {
    await this.closeDocument(file);
    await this.openDocument(file, this.fingerprint(file));
  }

  private async openDocument(file: string, fingerprint: string): Promise<void> {
    const stat = fs.statSync(file);
    if (stat.size > this.maxDocumentBytes) {
      throw new Error(
        `LSP_TOO_LARGE：${relativePathForDisplay(file, this.root)} 有 ${String(stat.size)} 字节，超过 ${String(this.maxDocumentBytes)} 字节上限`
      );
    }
    const text = fs.readFileSync(file, 'utf8');
    const version = 1;
    await this.notify('textDocument/didOpen', {
      textDocument: { uri: toFileUri(file), languageId: this.languageIdFor(file), version, text }
    });
    this.opened.set(file, { version, fingerprint });
  }

  private async closeDocument(file: string): Promise<void> {
    if (!this.opened.has(file)) return;
    await this.notify('textDocument/didClose', { textDocument: { uri: toFileUri(file) } });
    this.opened.delete(file);
  }

  private fingerprint(file: string): string {
    const stat = fs.statSync(file);
    return `${String(stat.mtimeMs)}:${String(stat.size)}`;
  }

  private rpcRequest(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const child = this.process;
    if (!child) {
      return Promise.reject(new Error(`LSP_SERVER_EXITED：${this.source} 没有运行`));
    }
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(`LSP_TIMEOUT：${this.source} ${method} 超过 ${String(Math.round(timeoutMs / 1000))} 秒`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      void this.write({ jsonrpc: '2.0', id, method, params }).catch(error => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(asError(error));
      });
    });
  }

  private notify(method: string, params: unknown): Promise<void> {
    return this.write({ jsonrpc: '2.0', method, params });
  }

  private write(message: unknown): Promise<void> {
    const child = this.process;
    if (!child) return Promise.reject(new Error(`LSP_SERVER_EXITED：${this.source} 没有运行`));
    return new Promise<void>((resolve, reject) => {
      try {
        child.stdin.write(encodeMessage(message), error => {
          if (error === undefined || error === null) {
            resolve();
            return;
          }
          const failure = new Error(`LSP_SERVER_EXITED：${this.source} 不再接收输入：${error.message}`);
          this.failAll(failure);
          reject(failure);
        });
      } catch (caught) {
        const failure = new Error(`LSP_SERVER_EXITED：${this.source} 不再接收输入：${asError(caught).message}`);
        this.failAll(failure);
        reject(failure);
      }
    });
  }

  private failAll(error: Error): void {
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const entry of waiting) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.process = null;
    this.startPromise = null;
    this.capabilities = {};
    this.opened.clear();
    this.diagnosticsByUri.clear();
    this.pushSeq.clear();
    const suffix = code !== null ? `（code ${String(code)}）` : signal ? `（${signal}）` : '';
    const tail = this.stderrTail.trim();
    this.failAll(
      new Error(
        `LSP_SERVER_EXITED：${this.source} 已退出${suffix}${tail ? `：${tail}` : ''}`
      )
    );
  }

  /** 同一个实例的查询串行执行；前一个失败不影响后一个排队。 */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }
}

const CLIENT_CAPABILITIES = {
  general: { positionEncodings: ['utf-16'] },
  workspace: { workspaceFolders: true, configuration: true },
  textDocument: {
    synchronization: { dynamicRegistration: false, didSave: false, willSave: false, willSaveWaitUntil: false },
    hover: { contentFormat: ['markdown', 'plaintext'] },
    definition: { linkSupport: true },
    implementation: { linkSupport: true },
    references: {},
    documentSymbol: { hierarchicalDocumentSymbolSupport: true },
    publishDiagnostics: { relatedInformation: false },
    diagnostic: {}
  },
  window: { workDoneProgress: true }
} as const;

function initializeCapabilities(result: unknown): WireServerCapabilities {
  if (result === null || typeof result !== 'object') {
    throw new Error('LSP_MALFORMED_RESPONSE：initialize 返回值不是对象');
  }
  const capabilities = (result as Record<string, unknown>).capabilities;
  if (capabilities === null || typeof capabilities !== 'object') {
    throw new Error('LSP_MALFORMED_RESPONSE：initialize 返回值没有 capabilities');
  }
  return capabilities as WireServerCapabilities;
}

function supportsOpenClose(sync: WireServerCapabilities['textDocumentSync']): boolean {
  if (sync === undefined) return false;
  if (typeof sync === 'number') return sync === 1 || sync === 2;
  return sync.openClose === true;
}

function toWirePosition(position: { line: number; character: number }): { line: number; character: number } {
  return { line: Math.max(0, position.line - 1), character: Math.max(0, position.character - 1) };
}

function toFileUri(file: string): string {
  return pathToFileURL(file).href;
}

function fileUriToPath(uri: string, root: string): string {
  let absolute: string;
  try {
    absolute = fileURLToPath(uri);
  } catch {
    return uri;
  }
  const relative = path.relative(root, absolute);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return absolute;
  return relative.split(path.sep).join('/');
}

function relativePathForDisplay(file: string, root: string): string {
  const relative = path.relative(root, file);
  return relative.startsWith('..') || path.isAbsolute(relative)
    ? file
    : relative.split(path.sep).join('/');
}

function lineAt(file: string, zeroBasedLine: number): string | undefined {
  try {
    const value = fs.readFileSync(file, 'utf8').split('\n')[zeroBasedLine];
    return value === undefined ? undefined : value.trim().slice(0, 200);
  } catch {
    return undefined;
  }
}

function normalizeLocations(payload: unknown, root: string): CodeLocation[] {
  if (payload === null || payload === undefined) return [];
  const elements = Array.isArray(payload) ? payload : [payload];
  const locations: CodeLocation[] = [];
  const seen = new Set<string>();
  for (const element of elements) {
    if (element === null || typeof element !== 'object') continue;
    const record = element as Record<string, unknown>;
    const uri = typeof record.targetUri === 'string'
      ? record.targetUri
      : typeof record.uri === 'string'
        ? record.uri
        : null;
    const range = record.targetSelectionRange ?? record.targetRange ?? record.range;
    const start = readStart(range);
    if (!uri || !start) continue;
    const relative = fileUriToPath(uri, root);
    const absolute = uri.startsWith('file:') ? safeFileURLToPath(uri) : null;
    const preview = absolute ? lineAt(absolute, start.line) : undefined;
    const location: CodeLocation = {
      path: relative,
      line: start.line + 1,
      character: start.character + 1,
      ...(preview ? { preview } : {})
    };
    const key = `${location.path}:${String(location.line)}:${String(location.character)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    locations.push(location);
  }
  return locations;
}

function readStart(range: unknown): { line: number; character: number } | null {
  if (range === null || typeof range !== 'object') return null;
  const start = (range as { start?: unknown }).start;
  if (start === null || typeof start !== 'object') return null;
  const line = (start as { line?: unknown }).line;
  const character = (start as { character?: unknown }).character;
  if (typeof line !== 'number' || typeof character !== 'number') return null;
  return { line, character };
}

function safeFileURLToPath(uri: string): string | null {
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

function normalizeHover(payload: unknown): CodeHover | null {
  if (payload === null || typeof payload !== 'object') return null;
  const contents = renderHoverContents((payload as { contents?: unknown }).contents);
  if (!contents) return null;
  // 大多数服务器（包括 JDT LS）把签名和文档放进一个 Markdown 代码块：
  // 第一行当签名，其余当文档，界面与模型都能直接用。
  const withoutFence = contents
    .replace(/^\s*```[^\n]*\n/, '')
    .replace(/\n\s*```\s*$/, '')
    .trim();
  if (!withoutFence) return null;
  const lines = withoutFence.split('\n');
  return {
    display: (lines[0] ?? '').trim(),
    documentation: lines.slice(1).join('\n').trim()
  };
}

function renderHoverContents(contents: unknown): string | null {
  if (contents === null || contents === undefined) return null;
  if (typeof contents === 'string') return contents;
  if (Array.isArray(contents)) {
    return contents
      .map(item => renderMarkedString(item))
      .filter((item): item is string => item !== null)
      .join('\n\n');
  }
  if (typeof contents !== 'object') return null;
  const record = contents as Record<string, unknown>;
  if (
    (record.kind === 'markdown' || record.kind === 'plaintext') &&
    typeof record.value === 'string'
  ) {
    return record.value;
  }
  if (typeof record.language === 'string' && typeof record.value === 'string') {
    return `\`\`\`${record.language}\n${record.value}\n\`\`\``;
  }
  return null;
}

function renderMarkedString(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value === null || typeof value !== 'object') return null;
  const record = value as { language?: unknown; value?: unknown };
  if (typeof record.language === 'string' && typeof record.value === 'string') {
    return `\`\`\`${record.language}\n${record.value}\n\`\`\``;
  }
  return null;
}

function normalizeSymbols(payload: unknown, file: string, root: string, max: number): CodeSymbol[] {
  if (!Array.isArray(payload)) return [];
  const out: CodeSymbol[] = [];
  const visited = new Set<unknown>();

  const push = (name: string, kind: unknown, range: unknown, uri?: string): void => {
    if (out.length >= max) return;
    const start = readStart(range);
    if (!start || !name) return;
    const pathValue = uri ? fileUriToPath(uri, root) : relativePathForDisplay(file, root);
    out.push({
      name,
      kind: symbolKindName(kind),
      path: pathValue,
      line: start.line + 1,
      character: start.character + 1
    });
  };

  const walk = (node: unknown): void => {
    if (out.length >= max || node === null || typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);
    const record = node as Record<string, unknown>;
    const location = record.location as Record<string, unknown> | undefined;
    const name = typeof record.name === 'string' ? record.name : '';
    if (location && typeof location.uri === 'string') {
      // SymbolInformation 形态。
      push(name, record.kind, location.range, location.uri);
      return;
    }
    // DocumentSymbol 形态：selectionRange 指向名字本身。
    push(name, record.kind, record.selectionRange ?? record.range, undefined);
    if (Array.isArray(record.children)) {
      for (const child of record.children) walk(child);
    }
  };

  for (const item of payload) walk(item);
  return out;
}

const SYMBOL_KINDS: Record<number, string> = {
  1: 'file',
  2: 'module',
  3: 'namespace',
  4: 'package',
  5: 'class',
  6: 'method',
  7: 'property',
  8: 'field',
  9: 'constructor',
  10: 'enum',
  11: 'interface',
  12: 'function',
  13: 'variable',
  14: 'constant',
  15: 'string',
  16: 'number',
  17: 'boolean',
  18: 'array',
  19: 'object',
  20: 'key',
  21: 'null',
  22: 'enum-member',
  23: 'struct',
  24: 'event',
  25: 'operator',
  26: 'type-parameter'
};

function symbolKindName(kind: unknown): string {
  if (typeof kind === 'number') return SYMBOL_KINDS[kind] ?? `kind-${String(kind)}`;
  if (typeof kind === 'string') return kind;
  return 'unknown';
}

function normalizePullDiagnostics(
  payload: unknown,
  file: string,
  root: string,
  source: string
): CodeDiagnostic[] {
  if (payload === null || typeof payload !== 'object') return [];
  const items = (payload as { items?: unknown }).items;
  const pathValue = relativePathForDisplay(file, root);
  if (!Array.isArray(items)) return [];
  return normalizeDiagnosticItems(items, toFileUri(file), root, source, pathValue);
}

function normalizeDiagnosticItems(
  value: unknown,
  uri: string,
  root: string,
  source: string,
  pathOverride?: string
): CodeDiagnostic[] {
  if (!Array.isArray(value)) return [];
  const pathValue = pathOverride ?? fileUriToPath(uri, root);
  const out: CodeDiagnostic[] = [];
  for (const item of value) {
    if (item === null || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const start = readStart(record.range);
    const message = typeof record.message === 'string' ? record.message : '';
    if (!start || message.length === 0) continue;
    out.push({
      path: pathValue,
      line: start.line + 1,
      column: start.character + 1,
      severity: record.severity === 1 ? 'error' : 'warning',
      message,
      source,
      ...(codeToString(record.code) ? { code: codeToString(record.code) } : {})
    });
  }
  return out;
}

function codeToString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (value !== null && typeof value === 'object') {
    const inner = (value as { value?: unknown }).value;
    if (typeof inner === 'string' || typeof inner === 'number') return String(inner);
  }
  return undefined;
}

function defaultLanguageId(file: string): string {
  return LANGUAGE_BY_EXTENSION[path.extname(file).toLowerCase()] ?? 'plaintext';
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
