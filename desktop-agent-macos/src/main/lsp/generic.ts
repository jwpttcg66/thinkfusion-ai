/**
 * 通用 LSP Provider：没有专用 Provider 的语言默认落到这里。
 *
 * 专用 Provider（TypeScript / Java / Python）先按扩展名匹配；匹配不到时，
 * `LspProviderRegistry` 使用本 Provider。它按「扩展名 → 语言服务」查表，
 * 启动真实的 stdio LSP，不把文本搜索或空结果冒充语义结果。
 *
 * 默认表只覆盖常见、启动方式稳定的服务（gopls、rust-analyzer、clangd 等）。
 * 用户可以在 `<userData>/lsp-servers.json` 里增加或覆盖条目，也可以用
 * `THINKFUSION_LSP_SERVERS` 指向另一个配置文件：
 *
 * ```json
 * {
 *   "servers": {
 *     ".go": { "command": "gopls", "args": [], "languageId": "go" },
 *     "*": { "command": "/path/to/universal-lsp", "args": ["--stdio"], "languageId": "plaintext" }
 *   }
 * }
 * ```
 *
 * `"*"` 是可选通配项，只给没有专门条目的扩展名兜底；专用 Provider 仍然优先。
 * 命令不存在、配置缺失或服务启动失败都明确报 `LSP_UNAVAILABLE`。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LanguageProvider } from './providers';
import { StdioLspClient } from './stdio';
import type { LanguageServerClient } from './types';

export interface GenericLspServer {
  command: string;
  args?: readonly string[];
  languageId?: string;
  /** 结果来源；不填就用命令 basename。 */
  source?: string;
}

export interface GenericLspProviderOptions {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  diagnosticsTimeoutMs?: number;
  initializationOptions?: unknown;
  configuration?: unknown;
  /** 测试或嵌入方可替换默认表；用户配置文件仍会覆盖它。 */
  defaultServers?: Readonly<Record<string, GenericLspServer>>;
}

export const DEFAULT_GENERIC_LSP_SERVERS: Readonly<Record<string, GenericLspServer>> = {
  '.go': { command: 'gopls', languageId: 'go' },
  '.rs': { command: 'rust-analyzer', languageId: 'rust' },
  '.c': { command: 'clangd', languageId: 'c' },
  '.h': { command: 'clangd', languageId: 'c' },
  '.cc': { command: 'clangd', languageId: 'cpp' },
  '.cpp': { command: 'clangd', languageId: 'cpp' },
  '.cxx': { command: 'clangd', languageId: 'cpp' },
  '.hpp': { command: 'clangd', languageId: 'cpp' },
  '.hh': { command: 'clangd', languageId: 'cpp' },
  '.hxx': { command: 'clangd', languageId: 'cpp' },
  '.m': { command: 'clangd', languageId: 'objective-c' },
  '.mm': { command: 'clangd', languageId: 'objective-cpp' },
  '.swift': { command: 'sourcekit-lsp', languageId: 'swift' },
  '.kt': { command: 'kotlin-language-server', languageId: 'kotlin' },
  '.kts': { command: 'kotlin-language-server', languageId: 'kotlin' },
  '.lua': { command: 'lua-language-server', languageId: 'lua' },
  '.sh': { command: 'bash-language-server', args: ['start'], languageId: 'shellscript' },
  '.bash': { command: 'bash-language-server', args: ['start'], languageId: 'shellscript' },
  '.zsh': { command: 'bash-language-server', args: ['start'], languageId: 'shellscript' },
  '.dart': { command: 'dart', args: ['language-server'], languageId: 'dart' },
  '.zig': { command: 'zls', languageId: 'zig' },
  '.rb': { command: 'ruby-lsp', languageId: 'ruby' },
  '.php': { command: 'intelephense', args: ['--stdio'], languageId: 'php' },
  '.vue': { command: 'vue-language-server', args: ['--stdio'], languageId: 'vue' },
  '.svelte': { command: 'svelteserver', args: ['--stdio'], languageId: 'svelte' }
};

interface GenericLaunch {
  command: string;
  args: string[];
  source: string;
  languageId: string;
}

interface LoadedServers {
  servers: Map<string, GenericLspServer>;
  error?: string;
}

export class GenericLspProvider implements LanguageProvider {
  readonly id = 'generic';
  readonly label = '通用 LSP';
  private readonly env: NodeJS.ProcessEnv;
  private readonly configPath: string | undefined;
  private readonly diagnosticsTimeoutMs: number;
  private readonly initializationOptions: unknown;
  private readonly configuration: unknown;
  private readonly servers: Map<string, GenericLspServer>;
  private readonly configError: string | undefined;
  private readonly clients = new Map<string, LanguageServerClient | null>();
  private readonly launches = new Map<string, GenericLaunch | null>();

  constructor(options: GenericLspProviderOptions = {}) {
    this.env = options.env ?? process.env;
    this.configPath = options.configPath;
    this.diagnosticsTimeoutMs = options.diagnosticsTimeoutMs ?? 15_000;
    this.initializationOptions = options.initializationOptions;
    this.configuration = options.configuration ?? {};
    const defaults = options.defaultServers ?? DEFAULT_GENERIC_LSP_SERVERS;
    const loaded = loadServers(defaults, this.configPath);
    this.servers = loaded.servers;
    this.configError = loaded.error;
  }

  get extensions(): readonly string[] {
    return [...this.servers.keys()].filter(extension => extension !== '*');
  }

  probe(root: string): { available: boolean; detail?: string } {
    const entries = [...this.servers.entries()].filter(([extension]) => extension !== '*');
    const hasWildcard = this.servers.has('*');
    const executable = entries.some(([, server]) => resolveCommand(server.command, root, this.env))
      || (hasWildcard && resolveCommand(this.servers.get('*')?.command ?? '', root, this.env) !== null);
    const detail = [
      `通用 LSP：${String(entries.length)} 个扩展名${hasWildcard ? ' + * 通配' : ''}`,
      ...(this.configPath ? [`配置：${this.configPath}`] : []),
      ...(this.configError ? [`配置错误：${this.configError}`] : []),
      ...(executable ? [] : ['当前 PATH 里没有找到已配置语言服务的可执行文件'])
    ].join('；');
    return { available: executable, detail };
  }

  client(root: string, file?: string): LanguageServerClient | null {
    if (!file) return null;
    const extension = extensionOf(file);
    const key = `${root}\u0000${extension}`;
    if (this.clients.has(key)) return this.clients.get(key) ?? null;
    const launch = this.launchFor(root, extension);
    if (!launch) {
      this.clients.set(key, null);
      return null;
    }
    const client = new StdioLspClient({
      root,
      command: launch.command,
      args: launch.args,
      source: launch.source,
      env: this.env,
      initializationOptions: this.initializationOptions,
      configuration: this.configuration,
      diagnosticsTimeoutMs: this.diagnosticsTimeoutMs,
      languageId: () => launch.languageId
    });
    this.clients.set(key, client);
    return client;
  }

  unavailableReasonFor(file: string, root?: string): string | undefined {
    const extension = extensionOf(file);
    const server = this.serverFor(extension);
    const configHint = this.configPath
      ? `在 ${this.configPath} 里为 ${extension} 配置 command / args / languageId`
      : '配置通用 LSP 服务';
    const configSuffix = this.configError ? `（配置读取失败：${this.configError}）` : '';
    if (!server) {
      return `通用 LSP 没有为 ${extension} 配置语言服务；${configHint}${configSuffix}`;
    }
    const workdir = root ?? process.cwd();
    if (!resolveCommand(server.command, workdir, this.env)) {
      return `通用 LSP 为 ${extension} 配置了 ${server.command}，但没有找到可执行文件；检查 PATH 或写成绝对路径${configSuffix}`;
    }
    return undefined;
  }

  dispose(): void {
    for (const client of this.clients.values()) client?.dispose();
    this.clients.clear();
    this.launches.clear();
  }

  private serverFor(extension: string): GenericLspServer | null {
    return this.servers.get(extension) ?? this.servers.get('*') ?? null;
  }

  private launchFor(root: string, extension: string): GenericLaunch | null {
    if (this.launches.has(`${root}\u0000${extension}`)) {
      return this.launches.get(`${root}\u0000${extension}`) ?? null;
    }
    const server = this.serverFor(extension);
    const executable = server ? resolveCommand(server.command, root, this.env) : null;
    const launch = server && executable
      ? {
          command: executable,
          args: [...(server.args ?? [])],
          source: server.source ?? sourceName(executable),
          languageId: server.languageId ?? (extension === '*' ? 'plaintext' : extension.slice(1))
        }
      : null;
    this.launches.set(`${root}\u0000${extension}`, launch);
    return launch;
  }
}

function loadServers(
  defaults: Readonly<Record<string, GenericLspServer>>,
  configPath?: string
): LoadedServers {
  const servers = new Map<string, GenericLspServer>();
  for (const [extension, server] of Object.entries(defaults)) {
    const normalized = normalizeServer(server);
    if (normalized) servers.set(normalizeExtension(extension), normalized);
  }
  if (!configPath) return { servers };

  let text: string;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) return { servers };
    return { servers, error: errorMessage(error) };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { servers, error: `JSON 解析失败：${errorMessage(error)}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { servers, error: '顶层必须是对象' };
  }
  const record = parsed as Record<string, unknown>;
  const custom = record.servers;
  if (custom !== undefined && (!custom || typeof custom !== 'object' || Array.isArray(custom))) {
    return { servers, error: 'servers 必须是对象' };
  }
  const table = custom && typeof custom === 'object' && !Array.isArray(custom)
    ? custom as Record<string, unknown>
    : record;
  const errors: string[] = [];
  for (const [extension, value] of Object.entries(table)) {
    if (extension === 'servers') continue;
    const server = normalizeServer(value);
    if (!server) {
      errors.push(`${extension} 缺少 command`);
      continue;
    }
    servers.set(normalizeExtension(extension), server);
  }
  return {
    servers,
    ...(errors.length > 0 ? { error: errors.join('；') } : {})
  };
}

function normalizeServer(value: unknown): GenericLspServer | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.command !== 'string' || record.command.trim().length === 0) return null;
  const args = Array.isArray(record.args)
    ? record.args.filter((item): item is string => typeof item === 'string')
    : [];
  return {
    command: record.command.trim(),
    args,
    ...(typeof record.languageId === 'string' && record.languageId.trim()
      ? { languageId: record.languageId.trim() }
      : {}),
    ...(typeof record.source === 'string' && record.source.trim()
      ? { source: record.source.trim() }
      : {})
  };
}

function normalizeExtension(extension: string): string {
  const value = extension.trim().toLowerCase();
  if (!value) return value;
  if (value === '*') return '*';
  return value.startsWith('.') ? value : `.${value}`;
}

function extensionOf(file: string): string {
  return path.extname(file).toLowerCase() || '这个文件';
}

function resolveCommand(command: string, root: string, env: NodeJS.ProcessEnv): string | null {
  const value = expandHome(command.trim());
  if (!value) return null;
  if (value.includes('/') || value.includes(path.sep)) {
    const candidate = path.isAbsolute(value) ? value : path.resolve(root, value);
    return isExecutableFile(candidate) ? candidate : null;
  }
  const names = process.platform === 'win32'
    ? [value, `${value}.cmd`, `${value}.exe`]
    : [value];
  for (const name of names) {
    const found = findExecutable(name, env);
    if (found) return found;
  }
  return null;
}

function expandHome(command: string): string {
  if (command === '~') return os.homedir();
  if (command.startsWith('~/')) return path.join(os.homedir(), command.slice(2));
  return command;
}

function findExecutable(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const directory of (env.PATH ?? '').split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function isExecutableFile(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function sourceName(executable: string): string {
  return path.basename(executable).replace(/\.(cmd|exe)$/i, '');
}

function isMissingFile(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
