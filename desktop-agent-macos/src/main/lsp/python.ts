/**
 * Python Provider：用标准 LSP 提供 Python 语义导航。
 *
 * 协议仍然只走 `StdioLspClient`；这里只负责找到并启动一个说标准 LSP 的
 * Python 语言服务。优先 Pyright（`pyright-langserver --stdio`），同时也
 * 接受 basedpyright 与 python-lsp-server（`pylsp`，默认 stdio）。
 *
 * 查找顺序：
 * 1. `THINKFUSION_PYTHON_LSP` / `THINKFUSION_PYRIGHT_LSP`（可执行文件、目录或 .js）；
 * 2. 调用方给的额外候选；
 * 3. 工程内 `node_modules/.bin/pyright-langserver`；
 * 4. PATH；
 * 5. 常见安装目录（Homebrew、npm 全局、`~/Library/Python/<version>/bin`、pyenv 等）；
 * 6. `python3 -m pylsp`（仅在模块已安装时）。
 *
 * 不自动安装任何语言服务；找不到时明确报 `LSP_UNAVAILABLE`。项目自己的
 * `pyrightconfig.json` / `pyproject.toml` / pylsp 配置由服务读取，这里不覆盖。
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LanguageProvider } from './providers';
import { StdioLspClient } from './stdio';
import type { LanguageServerClient } from './types';

export type PythonLspSource = 'pyright-langserver' | 'basedpyright-langserver' | 'pylsp';

export interface PythonLspLaunch {
  command: string;
  args: string[];
  source: PythonLspSource;
  /** 给人看的来源说明，例如 `pyright-langserver: /path/to/pyright-langserver`。 */
  detail: string;
}

export interface PythonLaunchSearchOptions {
  /** 是否搜索用户/系统常见安装目录；测试里可关掉以保证确定性。 */
  searchDefaultLocations?: boolean;
  /** 是否尝试 `python3 -m pylsp`；默认开启。 */
  allowModuleFallback?: boolean;
}

export interface PythonProviderOptions extends PythonLaunchSearchOptions {
  env?: NodeJS.ProcessEnv;
  extraCandidates?: readonly string[];
  diagnosticsTimeoutMs?: number;
  initializationOptions?: unknown;
  configuration?: unknown;
}

const LAUNCHER_NAMES: readonly PythonLspSource[] = [
  'pyright-langserver',
  'basedpyright-langserver',
  'pylsp'
];

export class PythonProvider implements LanguageProvider {
  readonly id = 'python';
  readonly label = 'Python（Pyright / pylsp）';
  readonly extensions: readonly string[] = ['.py', '.pyi'];
  private readonly env: NodeJS.ProcessEnv;
  private readonly extraCandidates: readonly string[];
  private readonly diagnosticsTimeoutMs: number;
  private readonly initializationOptions: unknown;
  private readonly configuration: unknown;
  private readonly searchOptions: PythonLaunchSearchOptions;
  private readonly clients = new Map<string, LanguageServerClient | null>();
  private readonly launches = new Map<string, PythonLspLaunch | null>();

  constructor(options: PythonProviderOptions = {}) {
    this.env = options.env ?? process.env;
    this.extraCandidates = options.extraCandidates ?? [];
    this.diagnosticsTimeoutMs = options.diagnosticsTimeoutMs ?? 15_000;
    this.initializationOptions = options.initializationOptions;
    this.configuration = options.configuration ?? {};
    this.searchOptions = {
      searchDefaultLocations: options.searchDefaultLocations ?? true,
      allowModuleFallback: options.allowModuleFallback ?? true
    };
  }

  probe(root: string): { available: boolean; detail?: string } {
    const launch = this.launchFor(root);
    if (!launch) {
      return {
        available: false,
        detail: '没有找到 Python 语言服务；安装 pyright（pyright-langserver）或 python-lsp-server（pylsp），或用 THINKFUSION_PYTHON_LSP 指向可执行文件或安装目录'
      };
    }
    return { available: true, detail: launch.detail };
  }

  client(root: string): LanguageServerClient | null {
    if (this.clients.has(root)) return this.clients.get(root) ?? null;
    const launch = this.launchFor(root);
    if (!launch) {
      this.clients.set(root, null);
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
      languageId: () => 'python'
    });
    this.clients.set(root, client);
    return client;
  }

  dispose(): void {
    for (const client of this.clients.values()) client?.dispose();
    this.clients.clear();
    this.launches.clear();
  }

  private launchFor(root: string): PythonLspLaunch | null {
    if (this.launches.has(root)) return this.launches.get(root) ?? null;
    const launch = resolvePythonLspLaunch(root, this.env, this.extraCandidates, this.searchOptions);
    this.launches.set(root, launch);
    return launch;
  }
}

export function resolvePythonLspLaunch(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
  extraCandidates: readonly string[] = [],
  options: PythonLaunchSearchOptions = {}
): PythonLspLaunch | null {
  const explicit = [
    env.THINKFUSION_PYTHON_LSP,
    env.THINKFUSION_PYRIGHT_LSP,
    ...extraCandidates
  ].filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  for (const candidate of explicit) {
    const launch = launchFromCandidate(candidate, env);
    if (launch) return launch;
  }

  const projectBins = [
    path.join(root, 'node_modules', '.bin'),
    path.join(root, '.venv', 'bin')
  ];
  for (const directory of projectBins) {
    const launch = launchFromDirectory(directory, env);
    if (launch) return launch;
  }

  for (const name of LAUNCHER_NAMES) {
    const executable = findExecutable(executableName(name, env), env);
    if (executable) return launchFromExecutable(executable, env);
  }

  if (options.searchDefaultLocations ?? true) {
    for (const directory of defaultSearchDirs()) {
      const launch = launchFromDirectory(directory, env);
      if (launch) return launch;
    }
  }

  if (options.allowModuleFallback ?? true) {
    const launch = launchFromPythonModule(env);
    if (launch) return launch;
  }
  return null;
}

function launchFromCandidate(candidate: string, env: NodeJS.ProcessEnv): PythonLspLaunch | null {
  const trimmed = candidate.trim();
  let stat: fs.Stats;
  try {
    stat = fs.statSync(trimmed);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return launchFromDirectory(trimmed, env);
  if (!stat.isFile()) return null;
  return launchFromFile(trimmed, env);
}

function launchFromDirectory(
  directory: string,
  env: NodeJS.ProcessEnv,
  depth = 0
): PythonLspLaunch | null {
  for (const name of LAUNCHER_NAMES) {
    const executable = path.join(directory, executableName(name, env));
    if (isExecutableFile(executable)) return launchFromExecutable(executable, env);
    // 目录可能直接包含 npm/pip 生成的 .js 入口。
    const script = path.join(directory, `${name}.js`);
    if (isReadableFile(script)) return launchFromScript(script, env);
  }
  // 允许显式传安装根目录：同时看它下面的 bin / node_modules/.bin。
  if (depth < 1) {
    for (const nested of ['bin', path.join('node_modules', '.bin')]) {
      const launch = launchFromDirectory(path.join(directory, nested), env, depth + 1);
      if (launch) return launch;
    }
  }
  return null;
}

function launchFromFile(file: string, env: NodeJS.ProcessEnv): PythonLspLaunch | null {
  if (isExecutableFile(file)) return launchFromExecutable(file, env);
  if (/\.[cm]?js$/i.test(file) && isReadableFile(file)) return launchFromScript(file, env);
  return null;
}

function launchFromExecutable(executable: string, env: NodeJS.ProcessEnv): PythonLspLaunch | null {
  const source = classifyLauncher(path.basename(executable));
  if (!source) return null;
  return {
    command: executable,
    args: argsFor(source),
    source,
    detail: `${source}: ${executable}`
  };
}

function launchFromScript(script: string, env: NodeJS.ProcessEnv): PythonLspLaunch | null {
  // 只有文件名能判定协议时才接受脚本，避免把任意 .js 当成语言服务。
  const source = classifyLauncher(path.basename(script));
  if (!source) return null;
  const node = findExecutable('node', env);
  if (!node) return null;
  return {
    command: node,
    args: [script, ...argsFor(source)],
    source,
    detail: `${source}: ${script}`
  };
}

function launchFromPythonModule(env: NodeJS.ProcessEnv): PythonLspLaunch | null {
  for (const python of pythonExecutables(env)) {
    const probe = spawnSync(python, ['-c', 'import pylsp'], {
      encoding: 'utf8',
      timeout: 5_000,
      env,
      stdio: 'ignore'
    });
    if (!probe.error && probe.status === 0) {
      return {
        command: python,
        args: ['-m', 'pylsp'],
        source: 'pylsp',
        detail: `pylsp: ${python} -m pylsp`
      };
    }
  }
  return null;
}

function classifyLauncher(name: string): PythonLspSource | null {
  const normalized = name.toLowerCase();
  if (normalized.includes('basedpyright-langserver')) return 'basedpyright-langserver';
  if (normalized.includes('pyright-langserver')) return 'pyright-langserver';
  if (/^pylsp(?:\.exe)?$/.test(normalized)) return 'pylsp';
  return null;
}

function argsFor(source: PythonLspSource): string[] {
  // pyright / basedpyright 必须显式要求 stdio；pylsp 默认就是 stdio。
  return source === 'pylsp' ? [] : ['--stdio'];
}

function executableName(name: string, env: NodeJS.ProcessEnv): string {
  return process.platform === 'win32' && env.PATHEXT !== undefined ? `${name}.cmd` : name;
}

function findExecutable(name: string, env: NodeJS.ProcessEnv): string | null {
  const pathValue = env.PATH ?? '';
  for (const directory of pathValue.split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function pythonExecutables(env: NodeJS.ProcessEnv): string[] {
  const found: string[] = [];
  for (const name of ['python3', 'python']) {
    const executable = findExecutable(executableName(name, env), env);
    if (executable && !found.includes(executable)) found.push(executable);
  }
  return found;
}

function defaultSearchDirs(): string[] {
  const home = os.homedir();
  const dirs = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.npm-packages', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.asdf', 'shims'),
    path.join(home, '.pyenv', 'shims'),
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ];
  dirs.push(...versionedBinDirs(path.join(home, 'Library', 'Python')));
  dirs.push(...versionedBinDirs(path.join(home, '.pyenv', 'versions')));
  dirs.push(...versionedBinDirs('/Library/Frameworks/Python.framework/Versions'));
  return [...new Set(dirs)];
}

function versionedBinDirs(base: string): string[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(base);
  } catch {
    return [];
  }
  const dirs: Array<{ directory: string; version: string }> = [];
  for (const entry of entries) {
    const directory = path.join(base, entry, 'bin');
    try {
      if (fs.statSync(directory).isDirectory()) dirs.push({ directory, version: entry });
    } catch {
      // 这个版本没有 bin
    }
  }
  // 新版本优先；字母序对 3.10 / 3.13 足够稳定。
  return dirs
    .sort((left, right) => right.version.localeCompare(left.version, undefined, { numeric: true }))
    .map(item => item.directory);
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

function isReadableFile(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}
