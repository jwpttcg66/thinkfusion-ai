/**
 * 外部 CLI Agent 的共享形状。
 *
 * 这一层只描述「怎么启动、跑出了什么」，不描述「该不该跑」——授权在
 * `TaskGrant` / `assertGrant`，进程边界在 Runtime。主进程持有配置（userData），
 * 每次执行随 `tool.run` 下发一份只读快照，因此 Runtime 不需要读 userData，
 * 也就不需要为了配置把执行搬回主进程。
 *
 * 三个诚实的约束：
 *
 * 1. `headless: 'verified'` 只能由 Spike 实测后设置。默认 `unverified` 的 CLI
 *    会被 `agent.exec` 明确拒绝，不允许靠猜参数「先跑起来再说」。
 * 2. 参数模板是数组，不是 shell 字符串。`{task}` 是唯一占位符，替换后原样
 *    作为 argv 传入，不经过 shell，也就不存在引号与注入问题。
 * 3. 模型身份只记录 CLI 自己声明的值。Qoder 的 JSON 里 modelUsage 键是
 *    `auto` / `efficient`，那不是模型名；Claude 的 `canonicalModel` 可能是
 *    经由第三方 provider 的模型。都没声明时写 null，不按品牌推测。
 */

import type { AppearancePreferences } from './appearance';
import type { TerminalProcessState, TerminalConnectionState } from './terminal-state';
import type { CliErrorClassification } from './cli-errors';
import type { CliNativeCapabilityName, CliPermissionPreset } from './cli-events';
import type { CliSoftwareSource } from './cli-software-source';

export type { TerminalProcessState, TerminalConnectionState };

export type CliHeadlessSupport = 'verified' | 'unverified' | 'unsupported';

/**
 * 能力维度。`headless` 是 2026-11-15 的历史维度（纯文本非交互），保留给
 * `agent.exec` 与回答源；源端执行新增四项，见 ADR 0021。
 */
export type CliCapabilityName = 'headless' | 'text-answer' | CliNativeCapabilityName;

/**
 * CLI 原生工具会话的配置隔离。
 *
 * 用户级配置目录里除了登录凭据，还可能挂着用户自己的 plugins / hooks /
 * mcpServers。它们属于「用户此刻打开的 CLI」，不属于「ThinkFusion 这一个任务」；
 * 直接复用会让旧任务的插件提醒、旧会话目标串进新任务（2026-12-03 真机：
 * Qoder 读到了另一个任务的 `Remaining active task objective`）。
 *
 * 原生工具会话必须把配置根指到任务自己的目录：只复制认证与需要保留的
 * 最小设置，不复制插件、钩子和其他 MCP 配置。适配器差异用这份配置表达，
 * 不在 `CliAnswerAgent` 里按 CLI 品牌写分支。
 */
export interface CliSessionIsolation {
  /** 用户级配置根；`~` 按当前 HOME 展开。 */
  userConfigDir: string;
  /** 把配置根指向任务目录的参数模板；`{configDir}` 是唯一占位符。 */
  configDirArgs: string[];
  /** 要从用户级配置根复制进来的认证路径（相对路径）。 */
  authPaths: string[];
  /** 用户 settings.json 里允许带进任务配置根的键；其余一律不复制。 */
  keepSettingsKeys?: string[];
  /**
   * 有的 CLI 用环境变量而不是参数指定配置根（例如 Claude 的 CLAUDE_CONFIG_DIR）。
   * 有这一项时，执行期把该变量指向任务目录，用户级 plugins/hooks/MCP 不会被加载。
   */
  configDirEnv?: string;
}

/**
 * 源端独立执行的配置（ADR 0021）。
 *
 * 只描述「怎么启动、怎么约束、怎么读事件」，不描述「该不该跑」——
 * 授权在 `CliDelegation` / `assertCliNativeReady`，进程边界在执行器。
 *
 * 刻意不做的事：
 *
 * - 不在这里写品牌分支；Qoder 和 Claude 的差异全部由这份配置表达。
 * - `permissionArgs` 缺某个权限档，就表示该档**未实测**，执行器启动前拒绝，
 *   不拿更宽的档替代。
 * - `network` 只允许写 `unknown` 或 `isolated`，后者必须有实测依据；
 *   默认 `unknown`，界面不得宣称已隔离网络。
 */
export interface CliNativeExecution {
  /** 启动参数模板；`{task}` 是唯一占位符，没有它时问题追加在末尾。 */
  args: string[];
  /** 事件格式；决定用哪个解析器，不按 CLI 品牌猜。 */
  eventFormat: 'stream-json' | 'json' | 'text';
  /** 权限档 → 追加参数；缺项表示该档未实测、不开放。 */
  permissionArgs: Partial<Record<CliPermissionPreset, string[]>>;
  /** 已验证的源端能力；运行时还要核对指纹记录，不能只信这个常量。 */
  capabilities: CliNativeCapabilityName[];
  /** 网络是否受限；`unknown` 表示未验证，不能宣称隔离。 */
  network: 'unknown' | 'isolated';
  /** 实测说明：哪一版、怎么核对的隔离与事件，给审计看。 */
  note?: string;
}

export interface CliAgentConfig {
  /** 稳定 id，计划步骤里的 `cli` 字段用它。 */
  id: string;
  label: string;
  /** 可执行文件名或绝对路径。绝对路径只在注册表内部使用，不接受模型传入。 */
  command: string;
  /** 参数模板：必须且只能含一个 `{task}` 占位符。 */
  args: string[];
  /**
   * 只作为回答/规划源时追加的参数。
   *
   * 回答源没有可应答审批的界面，不应该带着 Qoder 的 Bash/Edit 工具去尝试执行；
   * 这里用 CLI 自己的“禁用内置工具”参数把它限制成纯文本回答。执行链
   * `agent.exec` 不读这个字段，仍按任务权限另走一套参数。
   */
  answerArgs?: string[];
  /**
   * 实施模式追加参数：原生工具循环只允许应用私有 MCP 代理，内置工具与其他
   * MCP 必须同时禁用。没有这一项表示该 CLI 未核对原生工具传输。
   */
  toolSessionArgs?: string[];
  /**
   * 交互模式参数。空数组表示直接运行 CLI 本身（Qoder / Claude 不带参数就是交互模式）。
   * 与 headless 参数分开，避免把 `-p` 带到终端窗口里。
   */
  interactiveArgs?: string[];
  /** 右侧栏按钮上的一个字符。 */
  glyph?: string;
  /** 权限参数单独列，便于界面说明与按版本调整；同样逐项作为 argv。 */
  permissionArgs?: string[];
  /**
   * 原生续会话参数；`{sessionId}` 是唯一占位符。没有这一项表示该 CLI
   * 未核对原生 resume，适配器必须明确报「不支持原生恢复」，不能把重新发问
   * 当作恢复原会话。
   */
  resumeArgs?: string[];
  /**
   * 开新原生会话时显式指定会话 id 的参数；`{sessionId}` 是唯一占位符。
   * 没有这一项表示由 CLI 自己生成，ThinkFusion 只保存它回报的 id。
   */
  newSessionArgs?: string[];
  /** 原生工具会话的配置隔离。没有这一项表示该 CLI 的会话状态可以由
   * 用户级配置共享；有这一项就必须按任务建独立配置根。 */
  sessionIsolation?: CliSessionIsolation;
  /**
   * 源端独立执行配置。没有这一项表示该 CLI 只有「经应用 MCP 桥」这一条
   * 实施路径；有这一项也必须通过能力记录核对后才真正启动。
   */
  nativeExecution?: CliNativeExecution;
  /**
   * 除基础变量外，额外透传的环境变量名。
   * 基础变量固定为 HOME / PATH / USER / LOGNAME / SHELL / TMPDIR / LANG / TZ / TERM。
   */
  envAllowlist?: string[];
  /** 非交互能力：只有实测通过的配置才允许被 agent.exec 启动。 */
  headless: CliHeadlessSupport;
  enabled: boolean;
  /** 检测到的版本；能力结论与它绑定，升级后要重验。 */
  version?: string | null;
  /**
   * 这个 CLI 从哪来（手动 / npm / brew / https 地址）与它用的端点。
   * 只作记录与排障，主进程不会据此安装、更新或联网；改 `command` 才会影响执行。
   */
  softwareSource?: CliSoftwareSource;
}

export interface CliAgentView extends CliAgentConfig {
  detected: boolean;
  executable: string | null;
  version: string | null;
  /** 现在能不能用：能执行文件 + 已启用 + headless 已实测。 */
  available: boolean;
  /** 不可用的原因；可用时为 undefined。 */
  reason?: string;
  /** 源端执行能力此刻的结论；没有配置 nativeExecution 时为 undefined。 */
  nativeExecutionStatus?: 'verified' | 'unverified' | 'unsupported';
  /** 源端执行不能启动的原因（能力未验证/权限档缺失等）。 */
  nativeReason?: string;
  /** 界面判断整体状态时用的权限档。 */
  nativePreset?: CliPermissionPreset;
  /**
   * 该执行档的真实边界说明。完全权限会写明「可访问工作区外的资源」，
   * 不允许把它写成「已隔离」。
   */
  nativeIsolationNote?: string;
}

/** 能力验证记录的只读视图：哪一版、哪组参数、什么时候、验了什么。 */
export interface CliCapabilityRecordView {
  cliId: string;
  capability: CliCapabilityName;
  version: string;
  os: string;
  fingerprint: string;
  verifiedAt: number;
  result: 'pass';
  note: string;
}

export interface CliVerifyResult {
  ok: boolean;
  version: string | null;
  error?: string;
  view?: CliAgentView;
}

export interface CliModelIdentity {
  cliId: string;
  cliVersion: string | null;
  /** CLI 输出里声明的模型名；没有就 null。 */
  declaredModel: string | null;
  /** 声明里的 provider 字段；没有就 null。 */
  provider: string | null;
  /** native = CLI 结构化输出里读到；unverified = 没有可核对来源。 */
  provenance: 'native' | 'unverified';
}

export interface CliRunResult {
  cli: string;
  /** 实际执行目录：独立工作树，或授权根目录。 */
  cwd: string;
  /** 进程退出码；被信号终止或超时为 null。 */
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  /** 用户取消（任务被取消）与超时分开记，报告里不能混为一谈。 */
  cancelled: boolean;
  durationMs: number;
  stdoutBytes: number;
  stderrBytes: number;
  /** 截断后的尾部；完整输出不塞进上下文。 */
  stdoutTail: string;
  stderrTail: string;
  truncated: boolean;
  /** 运行前后 git status 的差集，已做去重与排序；不是 CLI 自报。 */
  changedPaths: string[];
  /** 改动文件的内容指纹：同路径同大小但内容不同也算一次变更（FV-02）。 */
  changedSha256?: Record<string, string>;
  /** CLI 结构化输出里的最终文本；解析失败时是 stdout 尾部。 */
  text: string;
  model: CliModelIdentity;
  costUsd: number | null;
  sessionId: string | null;
  permissionDenials: string[];
  /**
   * 失败原因分类：优先 CLI 结构化字段，其次进程事实，最后 stderr 文本。
   * 文本兜底会标 low 置信度；成功时为 null/undefined，不硬塞一个「无错误」类。
   */
  errorClassification?: CliErrorClassification | null;
  /** 供后续交互式接管的会话 id；headless 执行没有 PTY，因此为 null。 */
  terminalSessionId: string | null;
}

/** 终端面板 attach 时拿到的现状：一次把 backlog 和 cursor 给全。 */
export interface TerminalAttach {
  sessionId: string;
  cols: number;
  rows: number;
  /** 自上次读取以来（对本面板而言）的新输出。 */
  backlog: string;
  cursor: number;
  dropped: number;
  exited: boolean;
  /** 会话已经被结束：界面显示「已结束」，不再订阅/缩放。 */
  missing?: boolean;
  exitCode?: number;
  /** 进程状态与面板连接状态分开：关掉面板不等于进程退出。 */
  state?: TerminalProcessState;
  startedAt?: number;
  durationMs?: number;
  /** 这份会话的审计记录写失败过，不能当作完整审计。 */
  auditIncomplete?: boolean;
  /** 审计记录超过了单文件上限，正文不再落盘。 */
  auditTruncated?: boolean;
  /** 终止失败时保留的错误说明。 */
  terminateError?: string;
}

/** 连接状态由渲染层维护，不混进进程状态；类型见文件头的 re-export。 */

export interface TerminalDataEvent {
  sessionId: string;
  data: string;
  /** 环缓冲已经丢弃的字节数；非 0 时界面要如实说。 */
  dropped: number;
  exited: boolean;
  exitCode?: number;
}

/** 主窗口与独立终端窗口共用的一份会话摘要。 */
export interface TerminalSessionSummary {
  sessionId: string;
  pid: number;
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
  exited: boolean;
  exitCode?: number;
  pending: number;
  /** 进程状态；与界面有没有 attach 无关。 */
  state?: TerminalProcessState;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  auditIncomplete?: boolean;
  auditTruncated?: boolean;
  terminateError?: string;
}

export interface TerminalWindowState {
  sessionId: string;
  open: boolean;
}

/** 某个 CLI 当前的交互终端：主进程记账，界面只读。 */
export interface CliTerminalState {
  id: string;
  sessionId: string;
  /** 会话还活着（PTY 没退出）。 */
  running: boolean;
  /** 它自己的窗口是否打开。 */
  open: boolean;
}

/**
 * 独立终端窗口的桥。只暴露终端本身，不暴露任务、文件或设置——
 * 那个窗口只需要显示和接管一个 PTY。
 */
export interface TerminalWindowApi {
  list(): Promise<TerminalSessionSummary[]>;
  attach(sessionId: string): Promise<TerminalAttach>;
  write(sessionId: string, data: string): Promise<void>;
  resize(sessionId: string, cols: number, rows: number): Promise<void>;
  close(sessionId: string): Promise<void>;
  onData(listener: (event: TerminalDataEvent) => void): () => void;
  /** 外观偏好；独立终端与主窗口共用同一份。 */
  appearance(): Promise<AppearancePreferences>;
  onAppearanceChanged(listener: (preferences: AppearancePreferences) => void): () => void;
  /** 吸附回主窗口（即关闭这个窗口）。 */
  reattach(): Promise<void>;
}
