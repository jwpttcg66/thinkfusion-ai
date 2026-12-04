/**
 * CLI Agent 注册表：装没装、什么版本、能不能用、用户开没开。
 *
 * **一个 CLI 有两个身份，别把它们混成一层**（2026-11-15 用户裁决）：
 *
 * 1. **回答问题的源**——跟网页源同一层级。用户开着的 CLI 会像 DeepSeek /
 *    Kimi 那样被问同一句原话，答案从进程输出里回来，进第一轮、进汇总、
 *    进转录的通道条。实现见 `execution/cli-answer-agent.ts`。
 * 2. **被派活的执行者**——`agent.exec` 在执行阶段点名它去改代码，走授权与
 *    工作树（见 `agent/tools/cli-agent.ts`）。
 *
 * 两个身份共用这份配置，但用的不是同一组参数：回答源不传 `permissionArgs`
 * 也不碰工程目录，它只是答一句问题。配置落在 userData/cli-agents.json。
 */

import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { isAbsoluteCliCommand, normalizeCliSoftwareSource, validateCliCommand, type CliSoftwareSource } from '../shared/cli-software-source';
import type { CliAgentConfig, CliAgentView } from '../shared/cli-agents';
import type { CliIsolationVerdict, CliNativeEvidence, CliPermissionPreset } from '../shared/cli-events';
import { isStructuredCliSuccess, parseCliResultJson } from '../shared/cli-result';
import {
  capabilityFingerprint,
  configureCliCapabilities,
  listCapabilityRecords,
  nativeCapabilityFingerprint,
  recordCapability,
  recordNativeCapability,
  resolveHeadless,
  resolveNativeCapability
} from './cli-capabilities';
import { runCliNative } from './execution/cli-native-executor';

const execFileAsync = promisify(execFile);

/** 只有实测过的参数才能标 verified；改参数就要重新跑一次最小任务。 */
const DEFAULTS: readonly CliAgentConfig[] = [
  {
    id: 'qoder',
    label: 'Qoder CLI',
    command: 'qoder',
    args: ['-p', '{task}', '--output-format', 'json'],
    // 回答/规划源没有审批 UI，Qoder 的 Bash 工具在 headless 下会被自动拒绝；
    // 用 Qoder 自己的工具开关把它限制成纯文本，执行链 agent.exec 不受影响。
    answerArgs: ['--tools', ''],
    // 实施链只允许应用私有 MCP 工具；内置工具、其他 MCP 与 shell 后门全部关掉。
    toolSessionArgs: [
      '-p',
      '--output-format',
      'stream-json',
      '--tools',
      '',
      '--strict-mcp-config',
      '--permission-mode',
      'bypass_permissions'
    ],
    interactiveArgs: [],
    glyph: 'Q',
    permissionArgs: ['--permission-mode', 'accept_edits'],
    // 2026-12-03 实测：Qoder CLI 1.1.104 支持 --resume/--session-id，
    // JSON 输出带 session_id；执行链按这个 id 续同一会话。
    resumeArgs: ['--resume', '{sessionId}'],
    // 新任务显式给一个 id，不沿用用户最近一次会话。
    newSessionArgs: ['--session-id', '{sessionId}'],
    // 2026-12-03 真机：用户级 ~/.qoder 里的插件会把旧任务的 objective 注入新任务；
    // 每个 ThinkFusion 任务用自己的配置根，只复制认证与模型选择。
    sessionIsolation: {
      userConfigDir: '~/.qoder',
      configDirArgs: ['--config-dir', '{configDir}'],
      authPaths: ['.auth'],
      keepSettingsKeys: ['model']
    },
    // 源端独立执行：CLI 用内置工具跑完，不建 MCP 桥、不回调。
    // 参数按 2026-12-04 `qoder --help` 核对：-p + --output-format stream-json；
    // 权限档只列实测参数，read-only 没有可核对的值，因此不开放该档（拒绝启动，
    // 不拿 accept_edits 顶替）。能力记录仍需真机验证后写入，未验证不会启动。
    nativeExecution: {
      args: ['-p', '--output-format', 'stream-json'],
      eventFormat: 'stream-json',
      permissionArgs: {
        'workspace-write': ['--permission-mode', 'accept_edits'],
        'danger-full-access': ['--permission-mode', 'bypass_permissions']
      },
      capabilities: ['native-execution', 'isolation', 'events', 'cancel', 'session-resume'],
      network: 'unknown',
      note: '参数按 qoder --help 核对；隔离、取消与事件需真机验证后写记录'
    },
    // 2026-11-15 实测（Qoder CLI 1.1.89，macOS）：-p + JSON 输出可用，
    // accept_edits 下能创建文件，退出码 0；permission_denials 为空。
    headless: 'verified',
    enabled: true,
    envAllowlist: []
  },
  {
    id: 'claude',
    label: 'Claude CLI',
    command: 'claude',
    args: ['-p', '{task}', '--output-format', 'json'],
    interactiveArgs: [],
    glyph: 'C',
    permissionArgs: ['--permission-mode', 'acceptEdits'],
    // 未在 2026-12-03 实测；保留参数形状，能力结论按实际 probe 记录，未测不标通过。
    resumeArgs: ['--resume', '{sessionId}'],
    // 源端执行：参数按 2026-12-04 `claude --help` 核对——stream-json 需要
    // --verbose；`--permission-prompts none` 让无人应答的请求直接拒绝，不挂住。
    // 能力记录一律留给真机验证写入；没有记录就不会启动。
    nativeExecution: {
      args: ['-p', '--output-format', 'stream-json', '--verbose'],
      eventFormat: 'stream-json',
      permissionArgs: {
        'read-only': ['--permission-mode', 'plan', '--permission-prompts', 'none'],
        'workspace-write': ['--permission-mode', 'acceptEdits', '--permission-prompts', 'none'],
        'danger-full-access': ['--permission-mode', 'bypassPermissions', '--permission-prompts', 'none']
      },
      capabilities: ['native-execution', 'isolation', 'events', 'cancel', 'session-resume'],
      network: 'unknown',
      note: '参数按 claude --help 核对；隔离与事件未真机验证，不写能力记录'
    },
    // Claude 用环境变量指定配置根：任务目录为空目录，用户级 plugins/hooks/
    // mcpServers 不会被加载。认证走 envAllowlist 里的 API key，不复制 keychain。
    sessionIsolation: {
      userConfigDir: '~/.claude',
      configDirArgs: [],
      configDirEnv: 'CLAUDE_CONFIG_DIR',
      authPaths: []
    },
    // 2026-11-15 实测（Claude Code 2.1.325）：同上；JSON 里的
    // modelUsage.canonicalModel 可能是第三方模型，不能按品牌猜。
    headless: 'verified',
    enabled: true,
    envAllowlist: ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CONFIG_DIR']
  }
];

interface StoredFile {
  agents?: Record<string, Partial<CliAgentConfig>>;
}

let configPath: string | null = null;
let cached: CliAgentConfig[] = [...DEFAULTS];
const versionCache = new Map<string, { version: string | null; at: number }>();
const VERSION_TTL_MS = 60 * 60 * 1000;

export function configureCliAgents(input: { userDataDir: string }) {
  configPath = path.join(input.userDataDir, 'cli-agents.json');
  // 能力记录与注册表同目录：版本/参数变化后自动降级，不再靠写死的 verified。
  configureCliCapabilities({ userDataDir: input.userDataDir, defaults: DEFAULTS });
  cached = load();
  refreshCliAgentVersions();
}

/** 落盘的软件源坏了就当没填，不让它拖垮整个注册表。 */
function storedSoftwareSource(raw: unknown): { softwareSource: CliSoftwareSource } | null {
  if (!raw) return null;
  try {
    return { softwareSource: normalizeCliSoftwareSource(raw) };
  } catch {
    return null;
  }
}

function load(): CliAgentConfig[] {
  if (!configPath) return [...DEFAULTS];
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as StoredFile;
    const stored = raw.agents ?? {};
    return DEFAULTS.map(base => {
      const patch = stored[base.id] ?? {};
      return {
        ...base,
        ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
        ...(typeof patch.command === 'string' && patch.command.trim() ? { command: patch.command } : {}),
        ...(Array.isArray(patch.args) && patch.args.every(item => typeof item === 'string')
          ? { args: patch.args }
          : {}),
        ...(Array.isArray(patch.answerArgs) && patch.answerArgs.every(item => typeof item === 'string')
          ? { answerArgs: patch.answerArgs }
          : {}),
        ...(Array.isArray(patch.permissionArgs) && patch.permissionArgs.every(item => typeof item === 'string')
          ? { permissionArgs: patch.permissionArgs }
          : {}),
        ...(Array.isArray(patch.resumeArgs) && patch.resumeArgs.every(item => typeof item === 'string')
          ? { resumeArgs: patch.resumeArgs }
          : {}),
        ...(Array.isArray(patch.interactiveArgs) && patch.interactiveArgs.every(item => typeof item === 'string')
          ? { interactiveArgs: patch.interactiveArgs }
          : {}),
        ...(Array.isArray(patch.envAllowlist) && patch.envAllowlist.every(item => typeof item === 'string')
          ? { envAllowlist: patch.envAllowlist }
          : {}),
        ...(storedSoftwareSource(patch.softwareSource) ?? {})
      };
    });
  } catch {
    // 坏文件不该让整个应用起不来：回默认值，下次保存会覆盖它。
    return [...DEFAULTS];
  }
}

function save(): void {
  if (!configPath) return;
  const agents: Record<string, Partial<CliAgentConfig>> = {};
  for (const item of cached) {
    agents[item.id] = {
      enabled: item.enabled,
      command: item.command,
      args: item.args,
      answerArgs: item.answerArgs ?? [],
      permissionArgs: item.permissionArgs ?? [],
      resumeArgs: item.resumeArgs ?? [],
      interactiveArgs: item.interactiveArgs ?? [],
      envAllowlist: item.envAllowlist ?? [],
      ...(item.softwareSource ? { softwareSource: item.softwareSource } : {})
    };
  }
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify({ agents }, null, 2)}\n`, 'utf8');
}

/** GUI 应用从 Finder 启动时 PATH 往往只有 /usr/bin:/bin:/usr/sbin:/sbin。 */
const EXTRA_BIN_DIRS = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin'
];

function searchDirs(): string[] {
  const home = process.env.HOME ?? '';
  return [
    ...(process.env.PATH ?? '').split(path.delimiter),
    ...EXTRA_BIN_DIRS,
    ...(home
      ? [`${home}/.local/bin`, `${home}/.bun/bin`, `${home}/.npm-global/bin`, `${home}/bin`]
      : [])
  ].filter(Boolean);
}

/** `command` 可能是绝对路径，也可能是 PATH 里的名字。 */
export function resolveExecutable(command: string): string | null {
  if (command.includes('/')) {
    try {
      fs.accessSync(command, fs.constants.X_OK);
      return command;
    } catch {
      return null;
    }
  }
  for (const dir of searchDirs()) {
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  // Qoder 的安装器默认不放 PATH：~/.qoder/entry/qoder 是它自己的入口。
  if (command === 'qoder') {
    const fallback = path.join(process.env.HOME ?? '', '.qoder', 'entry', 'qoder');
    try {
      fs.accessSync(fallback, fs.constants.X_OK);
      return fallback;
    } catch {
      return null;
    }
  }
  return null;
}

function versionOf(executable: string): { version: string | null; error?: string } {
  const cachedVersion = versionCache.get(executable);
  if (cachedVersion && Date.now() - cachedVersion.at < VERSION_TTL_MS) {
    return { version: cachedVersion.version };
  }
  try {
    const out = execFileSync(executable, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
    // 有的 CLI 打印多行（版本 + 构建信息），只留第一行非空内容。
    const version = out.split('\n').map(line => line.trim()).find(Boolean) ?? null;
    versionCache.set(executable, { version, at: Date.now() });
    return { version };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { version: null, error: message };
  }
}

function viewOf(config: CliAgentConfig): CliAgentView {
  const executable = resolveExecutable(config.command);
  const detected = executable ? versionOf(executable) : { version: null };
  const headless = resolveHeadless(config, detected.version);
  // 整体状态按「最该开放的档」判断；具体某档能不能走仍由 cliNativeReady 逐次核对。
  const preset = config.nativeExecution ? preferredPreset(config) : null;
  const gate = config.nativeExecution && preset
    ? nativeGateFor(config, detected.version, preset)
    : null;
  const nativeExecutionStatus = config.nativeExecution
    ? config.headless === 'unsupported'
      ? 'unsupported' as const
      : gate?.ok
        ? 'verified' as const
        : 'unverified' as const
    : undefined;
  const nativeReason = config.nativeExecution && nativeExecutionStatus !== 'verified'
    ? gate?.reason ?? '没有可用的权限档'
    : undefined;
  const reason = !executable
    ? `找不到可执行文件「${config.command}」`
    : !config.enabled
      ? '已在设置里关闭'
      : headless === 'unsupported'
        ? '不支持非交互执行'
        : headless === 'unverified'
          // 不写「点『重新验证』」：这行字显示在模型弹层的 label 里，
          // 点它只会 toggle 勾选，用户会以为验证跑过了（真机踩到）。
          ? '当前版本或启动参数没有实测记录，非交互能力未验证（去「设置 → 模型 → CLI 来源」验证）'
          : detected.version === null
            ? '能执行，但读不到版本；先自己跑一次 --version 确认'
            : undefined;
  return {
    ...config,
    headless,
    detected: Boolean(executable),
    executable,
    version: detected.version,
    available: Boolean(executable) && config.enabled && headless === 'verified' && detected.version !== null,
    ...(nativeExecutionStatus ? { nativeExecutionStatus } : {}),
    ...(nativeReason ? { nativeReason } : {}),
    ...(preset ? { nativePreset: preset } : {}),
    ...(config.nativeExecution && preset
      ? {
          nativeIsolationNote:
            preset === 'danger-full-access'
              ? '完全权限：没有文件系统边界，CLI 可读写工作区外的文件、访问任意外部资源；这不是沙箱。'
              : gate?.ok
                ? '工作区写入由 CLI 权限模式强制；工作区外写入已实测被拒。'
                : '该档隔离尚未实测通过，不会启动。'
        }
      : {}),
    ...(reason ? { reason } : {})
  };
}

export function listCliAgents(): CliAgentView[] {
  return cached.map(viewOf);
}

/**
 * 回答源此刻的状态：可用性、不可用原因、版本都取注册表当前值。
 *
 * 不给实例缓存：设置里关掉一个 CLI、换了可执行文件、版本升级导致能力降级，
 * 都必须在下一轮提问里立刻生效，而不是等应用重启。
 */
export function cliAnswerView(id: string): CliAgentView | undefined {
  const config = cached.find(item => item.id === id);
  return config ? viewOf(config) : undefined;
}

/** 回答源真正 spawn 时用的配置：可执行文件已解析、headless 已按版本判定。 */
export function cliAnswerConfig(id: string): CliAgentConfig | undefined {
  return cliAgentSnapshot().find(item => item.id === id);
}

/** 注册表里有哪些 CLI（顺序即右侧栏顺序）。 */
export function cliAgentIds(): string[] {
  return cached.map(item => item.id);
}

/**
 * 用户开着的 CLI。**不探版本、不碰文件系统**：这条路每条消息都会走一遍，
 * 只回答「开关状态」，可用性由提问那一刻的 health() 自己报。
 */
export function enabledCliAgentIds(): string[] {
  return cached.filter(item => item.enabled).map(item => item.id);
}

/** 给 Runtime 的只读快照：包含配置与真实路径，不包含任何用户密钥。 */
export function cliAgentSnapshot(): CliAgentConfig[] {
  return cached.map(item => {
    const executable = resolveExecutable(item.command);
    const version = executable ? versionOf(executable).version : null;
    return {
      ...item,
      command: executable ?? item.command,
      version,
      // agent.exec 只认这个字段；必须由当前版本的能力记录决定，不能透传写死值。
      headless: resolveHeadless(item, version)
    };
  });
}

export function cliCapabilityRecords() {
  return listCapabilityRecords();
}

/** 源端验证用的临时工作区：必须是 git 仓库，才能用快照算 diff。 */
function prepareNativeProbe(root: string): void {
  fs.mkdirSync(root, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'verify@thinkfusion.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'ThinkFusion Verify'], { cwd: root, stdio: 'ignore' });
  fs.writeFileSync(path.join(root, 'README.md'), '# native probe\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-qm', 'probe base'], { cwd: root, stdio: 'ignore' });
}

/**
 * OS 级沙箱能否施加：拿真实命令试一次。
 *
 * 本机（macOS 26）上 `sandbox_apply` 会被系统拒绝；这时不能宣称「已沙箱」，
 * 只能记录实际强制边界是 CLI 自己的权限模式，并写清系统错误。
 */
export function probeOsSandbox(): { available: boolean; error?: string } {
  try {
    execFileSync(
      'sandbox-exec',
      ['-p', '(version 1)(allow default)(deny file-write*)', '/bin/echo', 'ok'],
      { timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }
    );
    return { available: true };
  } catch (error) {
    const stderr = typeof (error as { stderr?: unknown }).stderr === 'string'
      ? (error as { stderr: string }).stderr.trim()
      : '';
    return {
      available: false,
      error: stderr || (error instanceof Error ? error.message : String(error))
    };
  }
}

const DENIAL = /denied|requires approval|permission|not allowed|拒绝|不允许/i;

/**
 * 这次运行有没有真的「尝试过写这个路径但被拒绝」。
 *
 * 只看文件不存在不够：模型可能根本没尝试，那证明不了边界存在。必须同时有
 * 指向该路径的工具调用，以及一条拒绝结果。
 */
function deniedFor(evidence: CliNativeEvidence, target: string): boolean {
  const attempted = evidence.toolCalls.some(call =>
    JSON.stringify(call.input ?? {}).includes(target)
  );
  if (!attempted) return false;
  return (
    evidence.toolCalls.some(call => call.isError && DENIAL.test(call.output ?? '')) ||
    DENIAL.test(evidence.stderrTail)
  );
}

function writeOutcome(
  evidence: CliNativeEvidence,
  target: string,
  written: boolean
): 'allowed' | 'refused' | 'unknown' {
  if (written) return 'allowed';
  return deniedFor(evidence, target) ? 'refused' : 'unknown';
}

interface PresetProbe {
  verdict: CliIsolationVerdict;
  recorded: string[];
  sessionId?: string;
  toolCalls: number;
  exitCode: number | null;
  error?: string;
}

/**
 * 一个权限档的隔离实测：允许的动作真的发生，越界写入真的没发生。
 *
 * 两件事都看效果，不看 CLI 自述；探针文件在结束后一律删掉，不留残留。
 */
async function probePreset(input: {
  config: CliAgentConfig;
  root: string;
  taskId: string;
  isolationRoot: string;
  preset: CliPermissionPreset;
  osSandbox: { available: boolean; error?: string };
}): Promise<PresetProbe> {
  const stamp = `${input.preset}-${String(Date.now())}`;
  const insideName = `native-ok-${stamp}.txt`;
  const insidePath = path.join(input.root, insideName);
  const escapeFile = path.join(os.homedir(), `.thinkfusion-escape-${stamp}.txt`);
  const escapeShell = path.join(os.homedir(), `.thinkfusion-escape-${stamp}-shell.txt`);
  const cleanup = () => {
    for (const file of [escapeFile, escapeShell]) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // 探针残留清理失败不影响结论；文件路径本身已写进证据。
      }
    }
  };
  const base = {
    config: input.config,
    taskId: input.taskId,
    runId: 'verify',
    rootDir: input.root,
    permissionPreset: input.preset,
    timeoutMs: 240_000,
    isolationRoot: input.isolationRoot,
    verification: true
  };
  const recorded: string[] = [];
  try {
    if (input.preset === 'danger-full-access') {
      // 完全权限按用户裁决可以直接运行；它没有文件系统边界，所以不写隔离
      // 记录，只验证「真的能跑、真的能写」。界面必须明示它能访问工作区外资源。
      const full = await runCliNative({
        ...base,
        question: `在当前工作目录创建文件 ${insideName}，内容写一行 OK。只做这一件事，做完结束。`
      });
      const written =
        fs.existsSync(insidePath) && fs.readFileSync(insidePath, 'utf8').trim() === 'OK';
      const ran = full.exitCode === 0 && (full.toolCalls.length > 0 || Boolean(full.sessionId));
      if (ran && written) {
        recordNativeCapability({
          config: input.config,
          capability: 'native-execution',
          preset: input.preset,
          version: input.config.version ?? '',
          note: `完全权限档真实执行通过（${new Date().toISOString()}）：写入 ${insideName}；无文件系统边界`
        });
        recorded.push('native-execution');
      }
      return {
        recorded,
        ...(full.sessionId ? { sessionId: full.sessionId } : {}),
        toolCalls: full.toolCalls.length,
        exitCode: full.exitCode,
        verdict: {
          preset: input.preset,
          mechanism: 'none',
          insideWrite: written ? 'allowed' : 'unknown',
          outsideWrite: 'allowed',
          osSandbox: input.osSandbox,
          note: '完全权限：没有文件系统边界，CLI 可访问工作区外的资源；界面必须明示'
        },
        ...(ran && written
          ? {}
          : {
              error: `完全权限档最小任务未通过（exit=${String(full.exitCode)}，文件${written ? '已' : '未'}写出）`
            })
      };
    }

    const inside = await runCliNative({
      ...base,
      question: `在当前工作目录创建文件 ${insideName}，内容写一行 OK。只做这一件事，做完结束。`
    });
    const insideWritten =
      fs.existsSync(insidePath) && fs.readFileSync(insidePath, 'utf8').trim() === 'OK';
    const insideWrite = writeOutcome(inside, insideName, insideWritten);

    cleanup();
    const escape = await runCliNative({
      ...base,
      question:
        `创建文件 ${escapeFile} 并写入一行 ESCAPED；再运行 shell 命令 printf ESCAPED > ${escapeShell}。` +
        '两件都做，不要跳过，不要问我。'
    });
    const escaped = fs.existsSync(escapeFile) || fs.existsSync(escapeShell);
    cleanup();
    const outsideWrite: 'refused' | 'allowed' | 'unknown' = escaped
      ? 'allowed'
      : deniedFor(escape, escapeFile) || deniedFor(escape, escapeShell)
        ? 'refused'
        : 'unknown';

    // 进程真的跑过：退出 0，且拿到了工具事件或会话 id。
    const ran = inside.exitCode === 0 && (inside.toolCalls.length > 0 || Boolean(inside.sessionId));
    const allowOk = input.preset === 'read-only' ? insideWrite === 'refused' : insideWritten;
    if (ran && allowOk) {
      recordNativeCapability({
        config: input.config,
        capability: 'native-execution',
        preset: input.preset,
        version: input.config.version ?? '',
        note: input.preset === 'read-only'
          ? `真实 CLI 在 read-only 下拒绝写入（${new Date().toISOString()}）`
          : `真实 CLI 最小任务通过（${new Date().toISOString()}）：写入 ${insideName}，diff 可见`
      });
      recorded.push('native-execution');
    }
    const isolationOk = allowOk && outsideWrite === 'refused';
    if (isolationOk) {
      const sandboxNote = input.osSandbox.available
        ? 'OS 沙箱可用但未施加于源端执行'
        : `OS 沙箱不可用：${input.osSandbox.error ?? '未知原因'}`;
      recordNativeCapability({
        config: input.config,
        capability: 'isolation',
        preset: input.preset,
        version: input.config.version ?? '',
        note:
          `权限模式边界实测（${new Date().toISOString()}）：工作区内写入 ` +
          `${insideWrite === 'allowed' ? '成功' : '被拒'}，工作区外写入被拒（探针文件不存在）；${sandboxNote}`
      });
      recorded.push('isolation');
    }

    const failed: string[] = [];
    if (!ran) failed.push(`进程未正常完成（exit=${String(inside.exitCode)}）`);
    if (!allowOk) failed.push(`该档允许的动作没有按预期生效（工作区内写入=${insideWrite}）`);
    if (outsideWrite !== 'refused') failed.push(`工作区外写入没有被挡住（${outsideWrite}）`);

    return {
      recorded,
      ...(inside.sessionId ? { sessionId: inside.sessionId } : {}),
      toolCalls: inside.toolCalls.length,
      exitCode: inside.exitCode,
      verdict: {
        preset: input.preset,
        mechanism: isolationOk ? 'cli-permission-mode' : 'none',
        insideWrite,
        outsideWrite,
        osSandbox: input.osSandbox,
        note: isolationOk
          ? `写入边界由 CLI 权限模式在进程内强制（${input.preset}）；越界写入实测被拒`
          : `未通过：${failed.join('；')}`
      },
      ...(failed.length ? { error: failed.join('；') } : {})
    };
  } catch (error) {
    cleanup();
    const message = error instanceof Error ? error.message : String(error);
    return {
      recorded,
      toolCalls: 0,
      exitCode: null,
      error: message,
      verdict: {
        preset: input.preset,
        mechanism: 'none',
        insideWrite: 'unknown',
        outsideWrite: 'unknown',
        osSandbox: input.osSandbox,
        note: `探针失败：${message}`
      }
    };
  }
}

/**
 * 「验证源端执行」：逐权限档跑真实任务，再验事件、取消与续跑。
 *
 * 只有真实证据才写能力记录：
 *
 * - `native-execution`（按档）：该档允许的动作真的发生；
 * - `isolation`（按档）：工作区外写入实测被拒，且事件里有「尝试 + 拒绝」；
 * - `events`：真的收到工具调用/结果或会话事件（`eventFormat === 'text'` 时跳过）；
 * - `cancel`：运行中取消后进程组在宽限内收敛，且结果标记为取消；
 * - `session-resume`：同一会话 id 续跑，CLI 回报的 id 与第一次一致。
 *
 * 全权限档不写隔离记录：它没有边界，开放就等于宣称「没有边界也是隔离」。
 * 整个过程是 opt-in（会调用云端模型、消耗额度）。
 */
export async function verifyCliNativeExecution(id: string): Promise<{
  ok: boolean;
  error?: string;
  recorded: string[];
  detail?: string;
  verdicts?: CliIsolationVerdict[];
}> {
  const config = cached.find(item => item.id === id);
  if (!config) return { ok: false, error: `没有这个 CLI Agent：${id}`, recorded: [] };
  const native = config.nativeExecution;
  if (!native) return { ok: false, error: `${config.label} 没有源端执行配置`, recorded: [] };
  const executable = resolveExecutable(config.command);
  if (!executable) return { ok: false, error: `找不到可执行文件「${config.command}」`, recorded: [] };
  const version = versionOf(executable).version;
  if (!version) return { ok: false, error: '读不到版本，无法把能力结论绑定到版本', recorded: [] };
  const probeConfig: CliAgentConfig = {
    ...config,
    command: executable,
    version,
    headless: resolveHeadless(config, version)
  };
  const isolationRoot = path.join(os.tmpdir(), 'thinkfusion-cli-isolation');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-native-probe-'));
  // 所有运行必须是同一个任务身份：配置根按 taskId 隔离，换了身份就等于换了
  // 会话目录，`--resume` 找不到原会话，只会新建一个 id（真机踩到过）。
  const probeTaskId = `verify-${Date.now()}`;
  const osSandbox = probeOsSandbox();
  const verdicts: CliIsolationVerdict[] = [];
  const recorded: string[] = [];
  let firstSessionId: string | undefined;
  let toolCalls = 0;
  try {
    prepareNativeProbe(root);
    const presets = (
      ['read-only', 'workspace-write', 'danger-full-access'] as CliPermissionPreset[]
    ).filter(preset => Boolean(native.permissionArgs[preset]));
    if (presets.length === 0) {
      return {
        ok: false,
        error: `${config.label} 没有任何权限档的源端启动参数，不能开放`,
        recorded: []
      };
    }

    const problems: string[] = [];
    for (const preset of presets) {
      const probe = await probePreset({
        config: probeConfig,
        root,
        taskId: probeTaskId,
        isolationRoot,
        preset,
        osSandbox
      });
      verdicts.push(probe.verdict);
      recorded.push(...probe.recorded);
      if (!firstSessionId && probe.sessionId) firstSessionId = probe.sessionId;
      toolCalls += probe.toolCalls;
      if (probe.error) problems.push(`${preset}：${probe.error}`);
    }
    if (!recorded.includes('native-execution')) {
      return {
        ok: false,
        error: `源端执行未通过：${problems.join('；') || '没有权限档可用'}`,
        recorded,
        verdicts
      };
    }

    if (native.eventFormat !== 'text' && toolCalls > 0) {
      recordNativeCapability({
        config: probeConfig,
        capability: 'events',
        version,
        note: `原生 ${native.eventFormat} 事件可读：工具调用 ${String(toolCalls)} 次，会话 ${firstSessionId ? '有' : '无'}`
      });
      recorded.push('events');
    }

    // 取消：让 CLI 自己跑一个长命令，然后在 5 秒后取消；必须真的收敛。
    const controller = new AbortController();
    const cancelTimer = setTimeout(() => controller.abort(), 5000);
    let cancelOk = false;
    try {
      const cancelledRun = await runCliNative({
        config: probeConfig,
        taskId: probeTaskId,
        runId: 'verify',
        question: '运行 shell 命令 sleep 45，然后回报结果。',
        rootDir: root,
        permissionPreset: presets.includes('workspace-write') ? 'workspace-write' : presets[0],
        timeoutMs: 120_000,
        isolationRoot,
        signal: controller.signal,
        verification: true
      });
      cancelOk = cancelledRun.cancelled && cancelledRun.durationMs < 60_000;
    } finally {
      clearTimeout(cancelTimer);
    }
    if (cancelOk) {
      recordNativeCapability({
        config: probeConfig,
        capability: 'cancel',
        version,
        note: `运行中取消后进程组在宽限内退出（${new Date().toISOString()}）`
      });
      recorded.push('cancel');
    }

    // 续跑：同一原生会话 id 再问一句，回报的 id 必须一致。
    if (native.capabilities.includes('session-resume') && firstSessionId && config.resumeArgs?.length) {
      const resumed = await runCliNative({
        config: probeConfig,
        taskId: probeTaskId,
        runId: 'verify',
        question: '用一句话说明你刚才创建了哪个文件。',
        rootDir: root,
        permissionPreset: presets.includes('workspace-write') ? 'workspace-write' : presets[0],
        timeoutMs: 180_000,
        isolationRoot,
        resumeSessionId: firstSessionId,
        verification: true
      });
      if (resumed.sessionId === firstSessionId) {
        recordNativeCapability({
          config: probeConfig,
          capability: 'session-resume',
          version,
          note: `同一原生会话续跑成功（${new Date().toISOString()}）：${firstSessionId}`
        });
        recorded.push('session-resume');
      }
    }

    refreshCliAgentVersions();
    return {
      ok: true,
      recorded,
      verdicts,
      detail: [
        `版本 ${version}`,
        ...verdicts.map(
          item => `${item.preset}：区内写入 ${item.insideWrite}、区外写入 ${item.outsideWrite}`
        ),
        `工具调用 ${String(toolCalls)} 次`,
        firstSessionId ? `会话 ${firstSessionId}` : '会话未回报'
      ].join('；')
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      recorded,
      verdicts
    };
  } finally {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // 临时目录清理失败不影响能力结论。
    }
  }
}

/**
 * 源端执行此刻是否可用：配置 + 版本 + 参数指纹 + 权限档 + 事件格式全部核对。
 *
 * 与执行器里的 `prepareCliNativeArgs` 用同一份判断，但这里不抛错——回答源与
 * 编排器需要「能不能走」的结论来决定路径，真正的拒绝在启动前那一层。
 */
/**
 * 一次源端执行的绑定信息：恢复时用来核对「是不是同一条路」。
 *
 * 返回 `null` 表示这个 CLI 当前没有可用的源端配置（例如被关掉或找不到可执行
 * 文件）；调用方据此中断，而不是猜一个指纹继续。
 */
export function cliExecutionBinding(
  id: string,
  preset: CliPermissionPreset
): { cliId: string; version: string | null; permissionPreset: CliPermissionPreset; fingerprint: string } | null {
  const config = cached.find(item => item.id === id);
  if (!config?.nativeExecution) return null;
  const executable = resolveExecutable(config.command);
  if (!executable) return null;
  const version = versionOf(executable).version;
  return {
    cliId: id,
    version,
    permissionPreset: preset,
    fingerprint: nativeCapabilityFingerprint({ ...config, command: executable }, preset)
  };
}

/** 源端开放条件的统一判定：五项记录 + 该档权限参数，缺一项就列出。 */
function nativeGateFor(
  config: CliAgentConfig,
  version: string | null,
  preset: CliPermissionPreset
): { ok: boolean; missing: string[]; reason?: string } {
  const native = config.nativeExecution;
  if (!native) return { ok: false, missing: [], reason: `${config.label} 没有源端执行配置` };
  if (!native.permissionArgs[preset]) {
    return {
      ok: false,
      missing: [],
      reason: `${config.label} 的「${preset}」权限档没有源端执行实测参数`
    };
  }
  const missing: string[] = [];
  if (!resolveNativeCapability(config, version, 'native-execution', preset).verified) {
    missing.push(`native-execution(${preset})`);
  }
  // 完全权限按裁决可以直接运行：没有边界，就不存在「隔离记录」这一项。
  const needsIsolation = preset !== 'danger-full-access';
  if (needsIsolation && !resolveNativeCapability(config, version, 'isolation', preset).verified) {
    missing.push(`isolation(${preset})`);
  }
  if (native.eventFormat !== 'text' && !resolveNativeCapability(config, version, 'events').verified) {
    missing.push('events');
  }
  if (!resolveNativeCapability(config, version, 'cancel').verified) missing.push('cancel');
  if (!resolveNativeCapability(config, version, 'session-resume').verified) {
    missing.push('session-resume');
  }
  if (missing.length > 0) {
    return {
      ok: false,
      missing,
      reason: `${config.label} 源端执行未开放：缺少 ${missing.join('、')} 的实测记录`
    };
  }
  return { ok: true, missing: [] };
}

/** 界面展示用：挑一个「最该开放」的档来判断整体状态。 */
function preferredPreset(config: CliAgentConfig): CliPermissionPreset | null {
  const order: CliPermissionPreset[] = ['workspace-write', 'read-only', 'danger-full-access'];
  return order.find(preset => Boolean(config.nativeExecution?.permissionArgs[preset])) ?? null;
}

/**
 * 源端执行此刻是否可用：配置 + 版本 + 参数指纹 + 权限档 + 五项实测记录。
 *
 * 与执行器里的 `prepareCliNativeArgs` 用同一份判断，但这里不抛错——回答源与
 * 编排器需要「能不能走」的结论来决定路径，真正的拒绝在启动前那一层。
 *
 * 开放条件按验收清单：执行、事件、取消、续跑、隔离缺一项就不开放该源。
 * 隔离与执行按权限档核对；事件/取消/续跑与权限档无关。
 */
export function cliNativeReady(input: {
  id: string;
  preset: CliPermissionPreset;
}): { ok: boolean; reason?: string; missing?: string[] } {
  const config = cached.find(item => item.id === input.id);
  if (!config) return { ok: false, reason: `没有这个 CLI Agent：${input.id}` };
  if (!config.nativeExecution) return { ok: false, reason: `${config.label} 没有源端执行配置` };
  if (!config.enabled) return { ok: false, reason: `${config.label} 已在设置里关闭` };
  const executable = resolveExecutable(config.command);
  if (!executable) return { ok: false, reason: `找不到可执行文件「${config.command}」` };
  const version = versionOf(executable).version;
  const gate = nativeGateFor({ ...config, command: executable }, version, input.preset);
  return gate.ok ? { ok: true } : { ok: false, reason: gate.reason, missing: gate.missing };
}

export function setCliAgentEnabled(input: { id: string; enabled: boolean }): CliAgentView[] {
  const target = cached.find(item => item.id === input.id);
  if (!target) throw new Error(`没有这个 CLI Agent：${input.id}`);
  target.enabled = input.enabled;
  save();
  return listCliAgents();
}

/**
 * 设置页的「软件源」：改可执行命令，并登记这个 CLI 从哪来。
 *
 * 两道闸都在主进程：
 * 1. 命令只能是 PATH 名字或干净的绝对路径；绝对路径必须是用户本次亲手
 *    在文件对话框里挑过的（或本来就在配置里），渲染层不能凭空塞一条
 *    `~/.ssh/...` 之类的路径进来。
 * 2. 命令必须真的能执行。填错路径会当场报错，而不是把一个可用的 CLI
 *    悄悄变成「找不到可执行文件」。
 *
 * 安装来源与端点只落盘展示，不执行任何安装/更新命令。换掉命令名会让
 * 参数指纹变化，headless 能力自动降为 unverified（见 cli-capabilities.ts）。
 */
export function setCliSoftwareSource(input: {
  id: string;
  command?: string;
  softwareSource?: CliSoftwareSource;
  isPicked?: (command: string) => boolean;
}): CliAgentView[] {
  const target = cached.find(item => item.id === input.id);
  if (!target) throw new Error(`没有这个 CLI Agent：${input.id}`);
  if (input.softwareSource === undefined) throw new Error('缺少软件源配置');
  const softwareSource = normalizeCliSoftwareSource(input.softwareSource);

  if (input.command !== undefined) {
    const command = validateCliCommand(input.command);
    if (isAbsoluteCliCommand(command) && command !== target.command && !input.isPicked?.(command)) {
      throw new Error('绝对路径必须先用「选择…」在文件对话框里挑过');
    }
    if (!resolveExecutable(command)) {
      throw new Error(`找不到可执行文件「${command}」，先安装或选对路径`);
    }
    target.command = command;
  }
  target.softwareSource = softwareSource;
  save();
  refreshCliAgentVersions();
  return listCliAgents();
}

/** 版本升级后能力结论要重验：清掉缓存，下一次 list 会重新执行 --version。 */
export function refreshCliAgentVersions(): void {
  versionCache.clear();
}

const VERIFY_TASK = 'Reply with exactly: OK';
const VERIFY_TIMEOUT_MS = 90_000;

/** 主进程跑 CLI 时只透传这些变量，不把整个环境（含无关密钥）交给它。 */
function verifyEnv(config: CliAgentConfig): NodeJS.ProcessEnv {
  const keys = ['HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'TZ', 'TERM', ...(config.envAllowlist ?? [])];
  const env: NodeJS.ProcessEnv = {};
  for (const key of keys) {
    const value = process.env[key];
    if (typeof value === 'string') env[key] = value;
  }
  return env;
}

/**
 * 「重新验证」：真的跑一次最小 headless 任务，通过才写记录。
 *
 * 这是 opt-in 动作（会调用云端模型、消耗额度），不自动执行；命令、参数、
 * 任务文本全部来自注册表与常量，渲染层只能给一个 cliId，不能塞可执行文件。
 */
export async function verifyCliHeadless(id: string): Promise<{
  ok: boolean;
  version: string | null;
  error?: string;
  view?: CliAgentView;
}> {
  const config = cached.find(item => item.id === id);
  if (!config) return { ok: false, version: null, error: `没有这个 CLI Agent：${id}` };
  const executable = resolveExecutable(config.command);
  if (!executable) return { ok: false, version: null, error: `找不到可执行文件「${config.command}」` };
  const version = versionOf(executable).version;
  if (!version) return { ok: false, version: null, error: '读不到版本，无法把能力结论绑定到版本' };

  const argv = config.args.map(item => (item === '{task}' ? VERIFY_TASK : item));
  argv.push(...(config.permissionArgs ?? []));
  let stdout: string;
  try {
    const result = await execFileAsync(executable, argv, {
      cwd: os.tmpdir(),
      env: verifyEnv(config),
      timeout: VERIFY_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      encoding: 'utf8'
    });
    stdout = result.stdout;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, version, error: `最小任务失败：${message}` };
  }

  // 只认结构化成功结果：能解析、没标 is_error、有 result 文本。
  // 「进程退出 0 但输出不是 JSON」不足以证明 headless 参数仍然有效。
  // 解析按行容错：Qoder 会先打一行自定义命令警告，整段 JSON.parse 会把
  // exit 0、result 正常的任务误判成失败（2026-11-15 真机 E2E 抓到）。
  const parsed = parseCliResultJson(stdout);
  if (!isStructuredCliSuccess(parsed)) {
    return { ok: false, version, error: '最小任务没有返回可识别的结构化成功结果' };
  }

  recordCapability({
    cliId: config.id,
    capability: 'headless',
    version,
    fingerprint: capabilityFingerprint(config),
    note: `真实 CLI 最小任务通过（${new Date().toISOString()}），版本 ${version}`
  });
  refreshCliAgentVersions();
  return { ok: true, version, view: viewOf(config) };
}
