/**
 * Java Provider：用 JDT LS 通过标准 LSP 提供 Java 语义导航。
 *
 * 只做「找到并启动 JDT LS」，协议在 `StdioLspClient`。查找顺序：
 * 1. 环境变量 `THINKFUSION_JDTLS`（可执行文件或安装目录）与 `JDTLS_HOME`；
 * 2. PATH 里的 `jdtls`；
 * 3. 常见安装位置：Homebrew、`~/.local/share/jdtls`、VS Code / Cursor 的
 *    `redhat.java` 扩展（`.../redhat.java-<version>/server`）。
 *
 * 安装目录必须带 `plugins/org.eclipse.equinox.launcher_*.jar` 和 `config_*`；
 * 缺任何一项都明确报不可用，不去猜一个近似布局。
 * 每个工作区用独立的 `-data` 目录，索引不写进用户工程。
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LanguageProvider } from './providers';
import { StdioLspClient } from './stdio';
import type { LanguageServerClient } from './types';

export interface JdtlsLaunch {
  command: string;
  args: string[];
  /** 给人看的来源说明，例如 `JDT LS: /path/to/jdtls`。 */
  detail: string;
}

export interface JavaProviderOptions {
  /** 所有工作区 `-data` 目录的父目录，通常放在 userData 下。 */
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  extraCandidates?: readonly string[];
  diagnosticsTimeoutMs?: number;
  initializationOptions?: unknown;
  configuration?: unknown;
}

const JDTLS_CONFIGURATION = {
  java: {
    import: {
      gradle: { enabled: true },
      maven: { enabled: true }
    },
    configuration: { updateBuildConfiguration: 'automatic' },
    autobuild: { enabled: true },
    signatureHelp: { enabled: true },
    references: { includeDecompiledSources: true }
  }
};

const JDTLS_INITIALIZATION_OPTIONS = {
  settings: JDTLS_CONFIGURATION,
  extendedClientCapabilities: {
    progressReportProvider: false
  }
};

interface JavaRuntimeStatus {
  available: boolean;
  detail: string;
}

export class JavaProvider implements LanguageProvider {
  readonly id = 'java';
  readonly label = 'Java（JDT LS）';
  readonly extensions: readonly string[] = ['.java'];
  private readonly dataDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly extraCandidates: readonly string[];
  private readonly diagnosticsTimeoutMs: number;
  private readonly initializationOptions: unknown;
  private readonly configuration: unknown;
  private readonly clients = new Map<string, LanguageServerClient | null>();
  private readonly launches = new Map<string, JdtlsLaunch | null>();
  private readonly runtimeChecks = new Map<string, JavaRuntimeStatus>();

  constructor(options: JavaProviderOptions) {
    this.dataDir = options.dataDir;
    this.env = options.env ?? process.env;
    this.extraCandidates = options.extraCandidates ?? [];
    this.diagnosticsTimeoutMs = options.diagnosticsTimeoutMs ?? 15_000;
    this.initializationOptions = options.initializationOptions ?? JDTLS_INITIALIZATION_OPTIONS;
    this.configuration = options.configuration ?? JDTLS_CONFIGURATION;
  }

  probe(root: string): { available: boolean; detail?: string } {
    const launch = this.launchFor(root);
    if (!launch) {
      return {
        available: false,
        detail: '没有找到 JDT LS；用 THINKFUSION_JDTLS 指向 jdtls 或安装目录，或安装 jdtls'
      };
    }
    const runtime = this.runtimeStatus();
    if (!runtime.available) {
      return { available: false, detail: `Java 运行时不可用：${runtime.detail}` };
    }
    return { available: true, detail: `${launch.detail}；${runtime.detail}` };
  }

  client(root: string): LanguageServerClient | null {
    if (this.clients.has(root)) return this.clients.get(root) ?? null;
    const launch = this.launchFor(root);
    const runtime = this.runtimeStatus();
    if (!launch || !runtime.available) {
      this.clients.set(root, null);
      return null;
    }
    const client = new StdioLspClient({
      root,
      command: launch.command,
      args: launch.args,
      source: 'jdtls',
      env: this.env,
      initializationOptions: this.initializationOptions,
      configuration: this.configuration,
      diagnosticsTimeoutMs: this.diagnosticsTimeoutMs,
      languageId: () => 'java'
    });
    this.clients.set(root, client);
    return client;
  }

  dispose(): void {
    for (const client of this.clients.values()) client?.dispose();
    this.clients.clear();
    this.launches.clear();
  }

  private launchFor(root: string): JdtlsLaunch | null {
    if (this.launches.has(root)) return this.launches.get(root) ?? null;
    let launch: JdtlsLaunch | null = null;
    try {
      const dataDir = this.dataDirFor(root);
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      launch = resolveJdtlsLaunch(dataDir, this.env, this.extraCandidates);
    } catch {
      launch = null;
    }
    this.launches.set(root, launch);
    return launch;
  }

  private dataDirFor(root: string): string {
    const digest = createHash('sha256').update(root).digest('hex').slice(0, 16);
    return path.join(this.dataDir, digest);
  }

  /** `java -version` 只跑一次：既确认有 JDK，也把版本写进 probe 说明。 */
  private runtimeStatus(): JavaRuntimeStatus {
    const java = findJava(this.env);
    if (!java) {
      return { available: false, detail: '没有找到 java（设置 JAVA_HOME 或把 java 放进 PATH）' };
    }
    const cached = this.runtimeChecks.get(java);
    if (cached) return cached;
    const result = spawnSync(java, ['-version'], {
      encoding: 'utf8',
      timeout: 8_000,
      env: this.env
    });
    const output = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim();
    const firstLine = output.split('\n').map(line => line.trim()).find(line => line.length > 0) ?? '';
    if (result.error || result.status !== 0) {
      const status: JavaRuntimeStatus = {
        available: false,
        detail: result.error?.message ?? (firstLine || `java -version 退出码 ${String(result.status)}`)
      };
      this.runtimeChecks.set(java, status);
      return status;
    }
    const status: JavaRuntimeStatus = {
      available: true,
      detail: firstLine || 'java 可用'
    };
    this.runtimeChecks.set(java, status);
    return status;
  }
}

export function resolveJdtlsLaunch(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
  extraCandidates: readonly string[] = []
): JdtlsLaunch | null {
  const explicit = [env.THINKFUSION_JDTLS, env.JDTLS_HOME, ...extraCandidates]
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  for (const candidate of explicit) {
    const launch = launchFromPath(candidate, dataDir, env);
    if (launch) return launch;
  }

  const wrapper = findExecutable('jdtls', env);
  if (wrapper) return launchFromExecutable(wrapper, dataDir);

  for (const installDir of defaultInstallDirs(env)) {
    const launch = launchFromInstallDir(installDir, dataDir, env);
    if (launch) return launch;
  }
  return null;
}

function launchFromPath(candidate: string, dataDir: string, env: NodeJS.ProcessEnv): JdtlsLaunch | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(candidate);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return launchFromInstallDir(candidate, dataDir, env);
  if (!stat.isFile()) return null;
  if (path.extname(candidate).toLowerCase() === '.jar') {
    return launchFromLauncherJar(candidate, dataDir, env);
  }
  return launchFromExecutable(candidate, dataDir);
}

function launchFromExecutable(executable: string, dataDir: string): JdtlsLaunch {
  // 官方 `jdtls` 启动脚本自己处理 `-configuration`；这里只指定每个工作区的数据目录。
  return {
    command: executable,
    args: ['-data', dataDir],
    detail: `JDT LS: ${executable}`
  };
}

function launchFromInstallDir(
  installDir: string,
  dataDir: string,
  env: NodeJS.ProcessEnv
): JdtlsLaunch | null {
  const launcher = findLauncherJar(installDir);
  if (!launcher) return null;
  return launchFromLauncherJar(launcher, dataDir, env, installDir);
}

function launchFromLauncherJar(
  launcher: string,
  dataDir: string,
  env: NodeJS.ProcessEnv,
  hintDir?: string
): JdtlsLaunch | null {
  const installDir = hintDir ?? path.resolve(path.dirname(launcher), '..');
  const configDir = findConfigDir(installDir) ?? findConfigDir(path.dirname(launcher));
  if (!configDir) return null;
  const java = findJava(env);
  if (!java) return null;
  return {
    command: java,
    args: [
      '-Declipse.application=org.eclipse.jdt.ls.core.id1',
      '-Dosgi.bundles.defaultStartLevel=4',
      '-Declipse.product=org.eclipse.jdt.ls.core.product',
      '-Dlog.level=WARN',
      '-Xms256m',
      '-Xmx1G',
      '-jar',
      launcher,
      '-configuration',
      configDir,
      '-data',
      dataDir
    ],
    detail: `JDT LS: ${installDir}`
  };
}

function findLauncherJar(installDir: string): string | null {
  const plugins = path.join(installDir, 'plugins');
  for (const directory of [plugins, installDir]) {
    try {
      const entries = fs.readdirSync(directory)
        .filter(name => /^org\.eclipse\.equinox\.launcher_.*\.jar$/.test(name))
        .sort();
      const last = entries[entries.length - 1];
      if (last) return path.join(directory, last);
    } catch {
      // 继续看下一个目录
    }
  }
  return null;
}

function findConfigDir(installDir: string): string | null {
  const preferred = process.platform === 'darwin'
    ? ['config_mac', 'config_mac_arm', 'config_linux', 'config_win']
    : process.platform === 'win32'
      ? ['config_win', 'config_linux', 'config_mac']
      : ['config_linux', 'config_mac', 'config_win'];
  for (const name of preferred) {
    const candidate = path.join(installDir, name);
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      // 下一个
    }
  }
  try {
    const fallback = fs.readdirSync(installDir)
      .filter(name => name.startsWith('config_'))
      .sort()[0];
    if (fallback) return path.join(installDir, fallback);
  } catch {
    // 没有安装目录
  }
  return null;
}

function findJava(env: NodeJS.ProcessEnv): string | null {
  const candidates: string[] = [];
  if (env.JAVA_HOME) candidates.push(path.join(env.JAVA_HOME, 'bin', 'java'));
  const home = os.homedir();
  candidates.push(
    path.join(home, '.sdkman', 'candidates', 'java', 'current', 'bin', 'java'),
    '/opt/homebrew/opt/openjdk/bin/java',
    '/opt/homebrew/opt/openjdk@21/bin/java',
    '/opt/homebrew/opt/openjdk@17/bin/java',
    '/usr/local/opt/openjdk/bin/java',
    '/usr/local/opt/openjdk@21/bin/java',
    '/usr/local/opt/openjdk@17/bin/java'
  );
  const onPath = findExecutable('java', env);
  if (onPath) candidates.push(onPath);
  candidates.push('/usr/bin/java');
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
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

function isExecutableFile(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultInstallDirs(env: NodeJS.ProcessEnv): string[] {
  const home = os.homedir();
  const dirs = [
    path.join(home, '.local', 'share', 'jdtls'),
    path.join(home, 'jdtls'),
    path.join(home, '.jdtls'),
    '/opt/homebrew/opt/jdtls/libexec',
    '/usr/local/opt/jdtls/libexec',
    '/opt/homebrew/opt/jdtls',
    '/usr/local/opt/jdtls'
  ];
  dirs.push(...homebrewCellarDirs());
  dirs.push(...extensionServerDirs(home));
  return dirs;
}

function homebrewCellarDirs(): string[] {
  const directories: string[] = [];
  for (const base of ['/opt/homebrew/Cellar/jdtls', '/usr/local/Cellar/jdtls']) {
    try {
      for (const version of fs.readdirSync(base)) {
        directories.push(path.join(base, version, 'libexec'));
      }
    } catch {
      // 没装 Homebrew 的 jdtls
    }
  }
  return directories;
}

function extensionServerDirs(home: string): string[] {
  const roots = [
    path.join(home, '.vscode', 'extensions'),
    path.join(home, '.vscode-insiders', 'extensions'),
    path.join(home, '.vscode-oss', 'extensions'),
    path.join(home, '.cursor', 'extensions'),
    path.join(home, '.vscode-server', 'extensions')
  ];
  const directories: Array<{ directory: string; mtime: number }> = [];
  for (const root of roots) {
    let entries: string[];
    try {
      entries = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!/^redhat\.java-/.test(entry)) continue;
      const server = path.join(root, entry, 'server');
      try {
        const stat = fs.statSync(server);
        if (stat.isDirectory()) directories.push({ directory: server, mtime: stat.mtimeMs });
      } catch {
        // 这个扩展没有 server 目录
      }
    }
  }
  // 新装/刚更新的扩展优先。
  return directories
    .sort((left, right) => right.mtime - left.mtime)
    .map(item => item.directory);
}
