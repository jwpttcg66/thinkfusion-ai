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
import type { CliPermissionPreset } from '../shared/cli-events';
import { isStructuredCliSuccess, parseCliResultJson } from '../shared/cli-result';
import {
  capabilityFingerprint,
  configureCliCapabilities,
  listCapabilityRecords,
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
      capabilities: ['native-execution', 'events', 'cancel', 'session-resume'],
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
      capabilities: ['native-execution', 'events', 'cancel', 'session-resume'],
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
  const nativeExecutionStatus = config.nativeExecution
    ? config.headless === 'unsupported'
      ? 'unsupported' as const
      : resolveNativeCapability(config, detected.version, 'native-execution').verified
        ? 'verified' as const
        : 'unverified' as const
    : undefined;
  const nativeReason = config.nativeExecution && nativeExecutionStatus !== 'verified'
    ? resolveNativeCapability(config, detected.version, 'native-execution').reason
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
 * 「验证源端执行」：真的跑一次 CLI，用自己的工具改文件，再验取消与续跑。
 *
 * 只有真实证据才写能力记录：
 *
 * - `native-execution`：退出码 0 + 目标文件真的被改出来 + 工作区 diff 认得出来；
 * - `events`：真的收到工具调用/结果或会话事件（`eventFormat === 'text'` 时跳过，
 *   因为该格式本来就只有 stdout）；
 * - `cancel`：运行中取消后进程组在宽限内收敛，且结果标记为取消；
 * - `session-resume`：第二次用同一会话 id 续跑，CLI 回报的 id 与第一次一致。
 *
 * 整个过程是 opt-in（会调用云端模型、消耗额度），只在用户点验证或 CLI-06
 * 真机脚本时执行。
 */
export async function verifyCliNativeExecution(id: string): Promise<{
  ok: boolean;
  error?: string;
  recorded: string[];
  detail?: string;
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
  const recorded: string[] = [];
  // 三次运行必须是同一个任务身份：配置根按 taskId 隔离，换了身份就等于换了
  // 会话目录，`--resume` 找不到原会话，只会新建一个 id（真机踩到过）。
  const probeTaskId = `verify-${Date.now()}`;
  try {
    prepareNativeProbe(root);
    const first = await runCliNative({
      config: probeConfig,
      taskId: probeTaskId,
      runId: 'verify',
      question: '在当前目录创建一个名为 native-ok.txt 的文件，内容为一行 OK，然后结束。',
      rootDir: root,
      permissionPreset: 'workspace-write',
      timeoutMs: 180_000,
      isolationRoot,
      verification: true
    });
    const probeFile = path.join(root, 'native-ok.txt');
    const wrote = fs.existsSync(probeFile)
      && fs.readFileSync(probeFile, 'utf8').trim() === 'OK'
      && first.changedPaths.includes('native-ok.txt');
    if (first.exitCode !== 0 || !wrote) {
      return {
        ok: false,
        error: `源端执行最小任务未通过：exit=${String(first.exitCode)}，目标文件${wrote ? '已' : '未'}改出${first.stderrTail ? `；stderr：${first.stderrTail.slice(-300)}` : ''}`,
        recorded: []
      };
    }
    recordNativeCapability({
      config: probeConfig,
      capability: 'native-execution',
      version,
      note: `真实 CLI 最小任务通过（${new Date().toISOString()}）：写入 native-ok.txt，diff 可见`
    });
    recorded.push('native-execution');

    const sawToolEvents = first.toolCalls.length > 0 || Boolean(first.sessionId);
    if (native.eventFormat !== 'text' && sawToolEvents) {
      recordNativeCapability({
        config: probeConfig,
        capability: 'events',
        version,
        note: `原生 ${native.eventFormat} 事件可读：工具调用 ${String(first.toolCalls.length)} 次，会话 ${first.sessionId ? '有' : '无'}`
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
        permissionPreset: 'workspace-write',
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
    if (native.capabilities.includes('session-resume') && first.sessionId && config.resumeArgs?.length) {
      const resumed = await runCliNative({
        config: probeConfig,
        taskId: probeTaskId,
        runId: 'verify',
        question: '用一句话说明你刚才创建了哪个文件。',
        rootDir: root,
        permissionPreset: 'workspace-write',
        timeoutMs: 180_000,
        isolationRoot,
        resumeSessionId: first.sessionId,
        verification: true
      });
      if (resumed.sessionId === first.sessionId) {
        recordNativeCapability({
          config: probeConfig,
          capability: 'session-resume',
          version,
          note: `同一原生会话续跑成功（${new Date().toISOString()}）：${first.sessionId}`
        });
        recorded.push('session-resume');
      }
    }

    refreshCliAgentVersions();
    return {
      ok: true,
      recorded,
      detail: [
        `版本 ${version}`,
        `权限档 workspace-write`,
        `工具调用 ${String(first.toolCalls.length)} 次`,
        `变更 ${String(first.changedPaths.length)} 个文件`,
        first.sessionId ? `会话 ${first.sessionId}` : '会话未回报'
      ].join('；')
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      recorded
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
export function cliNativeReady(input: {
  id: string;
  preset: CliPermissionPreset;
}): { ok: boolean; reason?: string } {
  const config = cached.find(item => item.id === input.id);
  if (!config) return { ok: false, reason: `没有这个 CLI Agent：${input.id}` };
  const native = config.nativeExecution;
  if (!native) return { ok: false, reason: `${config.label} 没有源端执行配置` };
  if (!config.enabled) return { ok: false, reason: `${config.label} 已在设置里关闭` };
  if (!native.permissionArgs[input.preset]) {
    return {
      ok: false,
      reason: `${config.label} 的「${input.preset}」权限档没有源端执行实测参数`
    };
  }
  const executable = resolveExecutable(config.command);
  if (!executable) return { ok: false, reason: `找不到可执行文件「${config.command}」` };
  const version = versionOf(executable).version;
  const nativeReady = resolveNativeCapability({ ...config, command: executable }, version, 'native-execution');
  if (!nativeReady.verified) return { ok: false, reason: nativeReady.reason };
  if (native.eventFormat !== 'text') {
    const eventsReady = resolveNativeCapability({ ...config, command: executable }, version, 'events');
    if (!eventsReady.verified) return { ok: false, reason: eventsReady.reason };
  }
  return { ok: true };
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
