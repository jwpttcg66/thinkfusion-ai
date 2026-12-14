import { z } from 'zod';
import type { EffectiveExecution } from './redact';
import type { ConversationAttachment } from './attachments';
import type { CapabilityView } from './capabilities';
import type { EvidenceLedger } from './engineering-evidence';
import type { ExpertiseView } from './expertise';
import type { EmbeddingRequest, EmbeddingResult, EmbeddingStatus } from './embeddings';
import type { CodeIndexLink, CodeIndexLinkInput, CodeIndexMemory, CodeIndexMemoryInput, CodeIndexSearchInput, CodeIndexSearchResult, CodeIndexStatus, CodeIndexVectorResult } from './code-index';
import type { MemoryApi } from './memory-api';
import type { ContextEventPayload, ContextEventType } from './context';
import type { CodeIntelligenceConfig, CodeIntelligenceManagedAction, CodeIntelligenceManagedResult, CodeIntelligencePatch, CodeIntelligenceStatus } from './code-intelligence';
import type { PageSource } from './sources';
import type { AppearancePatch, AppearancePreferences } from './appearance';
import type { McpServerView } from './mcp';
import type { SkillImportOptions, SkillPreview, SkillRecord } from './skills';
import type { PluginPermissionDelta, PluginView } from './plugins';
import type { HookEntryView } from './hooks';
import type { FilePreviewInput, FilePreviewView } from './file-preview';
import type { UnresolvedCheckFailure } from './check-failures';
import type { ExecutionFact } from './execution-fact';
import type { CliPermissionPreset } from './cli-events';
import type { IntentKind } from './intent';
import type { TaskBudget } from './task-budget';
import type { BudgetDimension, BudgetState } from './task-budget';
import type {
  TaskModeOverride,
  TaskRouting,
  WorkspaceEntry,
  WorkspaceFolder,
  WorkspaceFolderItemKind,
  WorkspaceFolderState,
  WorkspaceMode,
  WorkspaceState
} from './workspace';
import type { EffectiveExecutionPolicy } from './execution-policy';
import { TEST_COMMANDS, type TestCommand } from './test-commands';
import type { LearnSelectorsReport } from './selectors';
import type { SearchSettingsPatch, SearchSettingsView, SearchTestResult } from './search';
import type {
  ExportConversationInput,
  ExportConversationResult,
  PageExtractPreview,
  SavePageDocumentInput,
  SavePageDocumentResult
} from './export';
import type {
  ChannelStatus,
  Conversation,
  ConversationDeleteOutcome,
  ConversationEvent,
  ConversationExecutionConfig,
  ConversationMessage,
  ExecutionMode,
  FollowupConversationInput,
  SubmitConversationInput,
  TurnSource
} from './conversation';
import type { TraceEntry, TraceTotals } from './trace';
import type {
  CliAgentView,
  CliCapabilityRecordView,
  CliTerminalState,
  CliVerifyResult,
  TerminalAttach,
  TerminalDataEvent,
  TerminalSessionSummary,
  TerminalWindowState
} from './cli-agents';
import type { CliSoftwareSource } from './cli-software-source';
import type {
  TaskWorktreeCommitInput,
  TaskWorktreeDiff,
  TaskWorktreeMergeResult,
  TaskWorktreeRemoveInput,
  TaskWorktreeView
} from './worktree';

/**
 * desktop-agent/v1 wire + IPC contracts.
 *
 * Everything that crosses a trust boundary (DeepSeek page -> main, renderer ->
 * main, main -> runtime) is described here or in schemas.ts. Nothing in this
 * file may depend on Electron so the runtime process can import it.
 */

export const PROTOCOL = 'desktop-agent/v1';

/**
 * V2.1 扩展了工具集，但顺序与语义保持兼容：前四个是 v1 原有的，
 * 老计划、老 grant、老 journal 里的工具名一个都没变。
 *
 * - `fs.tree` / `fs.search` / `fs.find`：工程理解要能递归看目录、按内容搜
 *   代码、按文件名/通配符找文件（只读）。
 * - `test.run`：工程实施要能拿到真实退出码，而不是模型自称「测试通过」。
 * - `shell.run`：对齐本地 harness 的 shell 能力。不是「再包一层白名单命令」——
 *   `workspace-write` 只放行只读与构建类命令，`danger-full-access` 才给真
 *   shell（仍然拦 `sudo` / `mkfs` / `rm -rf /` 这类不可回收的操作）。
 * - `screen.capture`：真实调用系统截图，产物落盘并带指纹，不是让模型描述
 *   一张「我想象的屏幕」。
 * - `app.open`：真实启动应用或打开文件，并回读进程是否存在。
 * - `fs.writeFile` 新增 `overwrite` + `expectedHash`：改已有文件必须先证明
 *   它还是当时读到的那一版，否则宁可拒绝，也不覆盖别人刚改的内容。
 */
export const TOOL_NAMES = [
  'fs.list', 'fs.readFile', 'fs.mkdir', 'fs.writeFile',
  'fs.tree', 'fs.search', 'fs.find', 'fs.stat', 'fs.edit', 'fs.remove', 'fs.move', 'fs.copy', 'fs.readImage',
  'fs.applyPatch', 'fs.revert', 'git.worktree', 'project.dependencies', 'project.outline',
  'git.status', 'git.diff', 'git.log', 'git.show', 'git.stash', 'git.branch',
  'json.query', 'csv.summary', 'sqlite.query',
  'archive.list', 'archive.extract', 'archive.create',
  'text.diff', 'text.base64',
  'image.resize',
  'env.read', 'port.list', 'app.list', 'window.list', 'dns.lookup', 'time.now',
  'process.tree',
  'fs.du',
  'test.run', 'shell.run', 'ask.user', 'code.diagnostics',
  'code.definition', 'code.references', 'code.symbols', 'code.hover', 'code.context', 'code.impact', 'code.ast',
  'code.search', 'code.team.run',
  'term.open', 'term.read', 'term.send', 'term.signal', 'term.close', 'term.list',
  'session.search', 'plugin.inspect', 'mcp.call', 'mcp.read',
  'goal.create', 'goal.get', 'goal.update',
  'schedule.create', 'schedule.edit', 'schedule.list', 'schedule.view',
  'team.spawn', 'team.task.create', 'team.task.get', 'team.task.list', 'team.task.update', 'team.wait',
  'job.list', 'job.output', 'job.kill',
  'screen.capture', 'app.open',
  'computer.capabilities', 'computer.windows', 'computer.screenshot', 'computer.ax.tree', 'computer.ax.find',
  'computer.click', 'computer.type', 'computer.keypress', 'computer.scroll', 'computer.drag', 'computer.focus',
  'computer.verify', 'computer.stop',
  'clipboard.read', 'clipboard.write', 'notify', 'system.info', 'process.list', 'process.kill',
  'web.fetch', 'web.search', 'code.run',
  /**
   * 把一个工程任务交给外部 CLI Agent（Qoder / Claude）执行。
   *
   * 它不是「又一个 shell.run」：进程自带工具循环，TaskGrant 拦不到它内部的
   * 每一次读写与命令。因此只在 danger-full-access 下放行，见 assertGrant。
   */
  'agent.exec'
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/**
 * 只读工具。read-only 预设只允许这些。
 *
 * `test.run` / `shell.run` / `screen.capture` / `app.open` 都会产生副作用
 * （构建产物、系统命令、截图文件、启动进程），一个都不能放进来——只读就是
 * 只读，不能因为「它看起来像查看」就放宽。`web.fetch` 虽然不改本机，但会把
 * 工作区内容发到外网，同样不算只读。
 */
export const READ_ONLY_TOOLS: readonly ToolName[] = [
  'fs.list', 'fs.readFile', 'fs.tree', 'fs.search', 'fs.find', 'fs.stat', 'fs.readImage',
  'project.dependencies', 'project.outline', 'git.status', 'git.diff', 'git.log', 'git.show',
  'json.query', 'csv.summary', 'sqlite.query', 'archive.list', 'text.diff',
  'env.read', 'port.list', 'app.list', 'window.list', 'time.now', 'process.tree', 'fs.du',
  'system.info', 'process.list', 'clipboard.read',
  // 提问不改本机，但会阻塞计划；只读档位下允许，因为它反而是在收敛风险。
  'ask.user',
  // tsc --noEmit 不写盘；eslint 不传 --cache。诊断属于「看」，不属于「改」。
  'code.diagnostics', 'code.definition', 'code.references', 'code.symbols', 'code.hover', 'code.context', 'code.impact', 'code.ast', 'code.search',
  // 只读主进程查询：会话检索、能力清单、目标/任务板读取，都不改任何状态。
  'session.search', 'plugin.inspect', 'mcp.read',
  'goal.get', 'schedule.list', 'schedule.view',
  'team.task.get', 'team.task.list', 'team.wait',
  'computer.capabilities', 'computer.windows', 'computer.screenshot', 'computer.ax.tree', 'computer.ax.find',
  'computer.verify', 'computer.stop'
];

/** 有副作用的工具。审批界面据此提示，Runtime 据此在只读授权下拒绝。 */
export const MUTATING_TOOLS: readonly ToolName[] = [
  'fs.mkdir', 'fs.writeFile', 'fs.edit', 'fs.remove', 'fs.move', 'fs.copy', 'fs.applyPatch', 'fs.revert',
  'git.worktree', 'git.stash', 'git.branch',
  'archive.extract', 'archive.create', 'text.base64', 'image.resize',
  'test.run', 'shell.run', 'job.list', 'job.output', 'job.kill',
  'screen.capture', 'app.open',
  'clipboard.write', 'notify', 'process.kill', 'dns.lookup', 'web.fetch', 'web.search', 'code.run', 'code.team.run',
  'term.open', 'term.read', 'term.send', 'term.signal', 'term.close', 'term.list',
  'goal.create', 'goal.update', 'schedule.create', 'schedule.edit',
  'team.spawn', 'team.task.create', 'team.task.update',
  // 对内 MCP 工具按 serverId 注册，真实副作用由外部服务器决定；一律按有副作用处理。
  'mcp.call',
  // 外部 Agent 会改文件、跑命令、访问网络；副作用远超单个 fs.* 工具。
  'agent.exec',
  'computer.click', 'computer.type', 'computer.keypress', 'computer.scroll', 'computer.drag', 'computer.focus'
];

/** `code.run` 支持的解释器。三种都是真实的本地解释器，不是伪执行。 */
export const CODE_LANGUAGES = ['node', 'python3', 'bash'] as const;
export type CodeLanguage = (typeof CODE_LANGUAGES)[number];

export { TEST_COMMANDS, type TestCommand };

export type PermissionPreset = 'read-only' | 'workspace-write' | 'danger-full-access';

const Id = z.string().min(1).max(80);
const RelativePath = z.string().min(1).max(500);
/**
 * 写已有文件前的版本证明。
 *
 * 既可以直接写 64 位 sha256，也可以引用本计划里更早的 fs.readFile / fs.stat
 * 步骤：`step:<stepId>`。后者在 Runtime 真正执行时才解析成当时的 sha256，
 * 这样模型不必把前一轮报告里的哈希抄进下一轮计划，也不会拿占位值通过校验。
 */
const ExpectedHash = z.string().regex(/^(?:[a-f0-9]{64}|step:.+)$/);

/** 桌面按键白名单。Helper 里的 keyCodes 必须与这份名单一致。 */
export const COMPUTER_KEYS = [
  'return', 'tab', 'escape', 'space', 'delete', 'forwarddelete',
  'left', 'right', 'down', 'up',
  'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm',
  'n', 'o', 'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9'
] as const;

const ComputerExpect = z.object({
  textIncludes: z.string().min(1).max(500).optional(),
  value: z.string().min(1).max(500).optional(),
  role: z.string().min(1).max(120).optional(),
  title: z.string().min(1).max(200).optional(),
  windowId: z.string().min(1).max(160).optional()
});

// ---------------------------------------------------------------------------
// Plan (produced by DeepSeek, never trusted until validated)
// ---------------------------------------------------------------------------

/**
 * 步骤上的说明性字段。
 *
 * 它们不是执行参数，模型却常写：`acceptance` / `acceptanceCriteria` 说明
 * 「这一步怎么算做到」。以前每个分支都是 `.strict()`，模型多写一句就让整份
 * 计划判成 `plan.invalid`，界面上是「计划不合规，准备重出」，用户等到的是
 * 一轮重来。这里把它们接住：执行器忽略，计划与评审材料能看到。
 *
 * M3-4d 补上三个真机样本里出现过的键（2026-11-28，`acceptance/v4-p1-m3-1-20261128`
 * 的事件导出：8 个步骤全带 `dependsOn`/`expect`，5 个还带 `checksCategory`）：
 * - `dependsOn`：模型自己画的步骤依赖。执行器按数组顺序跑，**不会强制**这个关系，
 *   所以 `task-fault.ts` 的 `describeIgnoredAnnotations` 要把这件事说出来；
 * - `checksCategory`：模型声明这一步属于四类检查里的哪一类（compile/run/tests/diagnostics）；
 * - `expect`：步骤级预期。注意它和 `computer.*` 的 `args.expect` 不是一回事——
 *   真机写的是 `{ exitCode: 0, stdout: "" }` 这类自由对象，所以这里不收成 `ComputerExpect`，
 *   否则 `.strict()` 又会把整份计划拒掉，等于白改。
 */
const stepNotes = {
  description: z.string().max(500).optional(),
  // P0-D 真机第二轮（`acceptance/v4-p0-flow-20261128/run2-simple-normal/normal.events.json`）：
  // 模型给步骤写的说明用的是单数 `note`（「运行全部测试以覆盖回归」这类），而这里只认复数，
  // 于是 `.strict()` 把整份计划拒了。它和上面几条一样是注释，不是执行参数。
  note: z.string().max(500).optional(),
  acceptance: z
    .union([z.string().max(1000), z.array(z.string().min(1).max(300)).max(8)])
    .optional(),
  acceptanceCriteria: z.array(z.string().min(1).max(300)).max(8).optional(),
  dependsOn: z.array(z.string().min(1).max(200)).max(30).optional(),
  checksCategory: z.string().max(60).optional(),
  expect: z.union([z.string().max(1000), z.record(z.unknown())]).optional()
};

export const StepSchema = z.discriminatedUnion('tool', [
  z.object({ id: Id, tool: z.literal('fs.list'), args: z.object({ path: RelativePath }).strict(), ...stepNotes }).strict(),
  z.object({
    id: Id,
    tool: z.literal('fs.readFile'),
    args: z.object({
      path: RelativePath,
      /** 载入内存的上限；超过就拒绝，提示改用搜索/分页（默认 8 MB）。 */
      maxBytes: z.number().int().min(1).max(8_388_608).optional(),
      /** 从第几行开始读（1-based）。 */
      offset: z.number().int().min(1).max(1_000_000_000).optional(),
      /** 读多少行；默认 2000，上限 2000。 */
      limit: z.number().int().min(1).max(2000).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({ id: Id, tool: z.literal('fs.mkdir'), args: z.object({ path: RelativePath }).strict(), ...stepNotes }).strict(),
  z.object({
    id: Id,
    tool: z.literal('fs.writeFile'),
    args: z.object({
      path: RelativePath,
      content: z.string().max(1_000_000),
      /** 要改已有文件，必须同时给出当时读到的 sha256。 */
      overwrite: z.boolean().optional(),
      expectedHash: ExpectedHash.optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('fs.tree'),
    args: z.object({
      path: RelativePath,
      maxDepth: z.number().int().min(1).max(6).optional(),
      maxEntries: z.number().int().min(1).max(500).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('fs.search'),
    args: z.object({
      query: z.string().min(1).max(200),
      path: RelativePath.optional(),
      maxResults: z.number().int().min(1).max(100).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('fs.find'),
    args: z.object({
      /** 文件名通配：`*.ts`、`src/**\/*.test.ts`、`README*`。 */
      pattern: z.string().min(1).max(200),
      path: RelativePath.optional(),
      maxResults: z.number().int().min(1).max(200).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('fs.stat'),
    args: z.object({ path: RelativePath }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('fs.edit'),
    args: z.object({
      path: RelativePath,
      /** 必须与文件里的文本逐字一致；默认要求只出现一次。 */
      oldString: z.string().min(1).max(20_000),
      newString: z.string().max(200_000),
      replaceAll: z.boolean().optional(),
      /** 读到的 sha256，用于确认改的是当时那一版。 */
      expectedHash: ExpectedHash.optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('fs.remove'),
    args: z.object({
      path: RelativePath,
      /** 目录必须显式声明，避免一次误删整棵树。 */
      recursive: z.boolean().optional(),
      /** 直接删除而不是移到废纸篓；只有完全权限才会执行。 */
      permanent: z.boolean().optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('fs.move'),
    args: z.object({ from: RelativePath, to: RelativePath }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('fs.copy'),
    args: z.object({ from: RelativePath, to: RelativePath }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('fs.readImage'),
    args: z.object({ path: RelativePath }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('test.run'),
    args: z.object({ command: z.enum(TEST_COMMANDS) }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('shell.run'),
    args: z.object({
      command: z.string().min(1).max(2000),
      /** 相对工作区的目录；不给就是工作区根目录。 */
      cwd: RelativePath.optional(),
      timeoutMs: z.number().int().min(1000).max(1_800_000).optional(),
      /** 放到后台跑，立刻返回作业 id；后续用 job.output / job.kill。 */
      background: z.boolean().optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('agent.exec'),
    args: z.object({
      /** CliAgentRegistry 里的稳定 id，例如 qoder / claude。 */
      cli: z.string().min(1).max(60),
      /** 交给这个 CLI 的任务原文；不再拼角色设定或格式话术。 */
      task: z.string().min(1).max(20_000),
      /** 相对授权工作区的目录；不给就是工作区根目录。必须是已创建 Worktree 或任务工作区。 */
      cwd: RelativePath.optional(),
      /** 单次执行上限；同时会被授权剩余时间截断。 */
      timeoutMs: z.number().int().min(1000).max(1_800_000).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('job.list'),
    args: z.object({}).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('job.output'),
    args: z.object({
      id: z.string().min(1).max(120),
      tailBytes: z.number().int().min(1000).max(262_144).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('job.kill'),
    args: z.object({
      id: z.string().min(1).max(120),
      signal: z.enum(['TERM', 'KILL']).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('screen.capture'),
    args: z.object({
      target: z.enum(['screen', 'region']).optional(),
      /** target=region 时必须给，单位是屏幕像素点。 */
      region: z.object({
        x: z.number().int().min(0).max(20_000),
        y: z.number().int().min(0).max(20_000),
        width: z.number().int().min(1).max(20_000),
        height: z.number().int().min(1).max(20_000)
      }).strict().optional(),
      /** 相对工作区（或完全权限下的绝对路径）；不给就落在应用缓存目录。 */
      path: RelativePath.optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('app.open'),
    args: z.object({
      /** 应用名，例如 "TextEdit"、"Safari"。与 path 二选一。 */
      app: z.string().min(1).max(200).optional(),
      /** 要打开的文件/目录。与 app 二选一。 */
      path: RelativePath.optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('computer.capabilities'),
    args: z.object({}).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('computer.windows'),
    args: z.object({ maxEntries: z.number().int().min(1).max(200).optional() }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('computer.screenshot'),
    args: z.object({
      target: z.enum(['screen', 'region']).optional(),
      region: z.object({
        x: z.number().int().min(0).max(20_000),
        y: z.number().int().min(0).max(20_000),
        width: z.number().int().min(1).max(20_000),
        height: z.number().int().min(1).max(20_000)
      }).strict().optional(),
      path: RelativePath.optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('computer.ax.tree'),
    args: z.object({
      maxDepth: z.number().int().min(1).max(32).optional(),
      bundleId: z.string().min(1).max(200).optional(),
      windowId: z.string().min(1).max(160).optional()
    }),
    ...stepNotes
  }),
  z.object({
    id: Id,
    tool: z.literal('computer.ax.find'),
    args: z.object({
      snapshotId: z.string().min(4).max(80).optional(),
      role: z.string().min(1).max(120).optional(),
      title: z.string().min(1).max(200).optional(),
      value: z.string().max(500).optional(),
      windowId: z.string().min(1).max(160).optional()
    }),
    ...stepNotes
  }),
  z.object({
    id: Id,
    tool: z.literal('computer.click'),
    args: z.object({
      snapshotId: z.string().min(4).max(80).optional(),
      bundleId: z.string().min(1).max(200).optional(),
      app: z.string().min(1).max(200).optional(),
      elementId: z.string().min(1).max(200).optional(),
      x: z.number().min(0).max(20_000).optional(),
      y: z.number().min(0).max(20_000).optional(),
      confirmRisk: z.boolean().optional(),
      expect: ComputerExpect.optional()
    }),
    ...stepNotes
  }),
  z.object({
    id: Id,
    tool: z.literal('computer.type'),
    args: z.object({
      snapshotId: z.string().min(4).max(80).optional(),
      bundleId: z.string().min(1).max(200).optional(),
      app: z.string().min(1).max(200).optional(),
      elementId: z.string().min(1).max(200).optional(),
      text: z.string().min(1).max(2_000),
      confirmRisk: z.boolean().optional(),
      expect: ComputerExpect.optional()
    }),
    ...stepNotes
  }),
  z.object({
    id: Id,
    tool: z.literal('computer.keypress'),
    args: z.object({
      snapshotId: z.string().min(4).max(80).optional(),
      bundleId: z.string().min(1).max(200).optional(),
      app: z.string().min(1).max(200).optional(),
      elementId: z.string().min(1).max(200).optional(),
      key: z.enum(COMPUTER_KEYS),
      modifiers: z.array(z.enum(['command', 'shift', 'option', 'control'])).max(4).optional(),
      confirmRisk: z.boolean().optional(),
      expect: ComputerExpect.optional()
    }),
    ...stepNotes
  }),
  z.object({
    id: Id,
    tool: z.literal('computer.scroll'),
    args: z.object({
      snapshotId: z.string().min(4).max(80).optional(),
      bundleId: z.string().min(1).max(200).optional(),
      app: z.string().min(1).max(200).optional(),
      elementId: z.string().min(1).max(200).optional(),
      x: z.number().min(0).max(20_000).optional(),
      y: z.number().min(0).max(20_000).optional(),
      deltaX: z.number().min(-5_000).max(5_000).optional(),
      deltaY: z.number().min(-5_000).max(5_000).optional(),
      expect: ComputerExpect.optional()
    }),
    ...stepNotes
  }),
  z.object({
    id: Id,
    tool: z.literal('computer.drag'),
    args: z.object({
      snapshotId: z.string().min(4).max(80).optional(),
      bundleId: z.string().min(1).max(200).optional(),
      app: z.string().min(1).max(200).optional(),
      fromX: z.number().min(0).max(20_000),
      fromY: z.number().min(0).max(20_000),
      toX: z.number().min(0).max(20_000),
      toY: z.number().min(0).max(20_000),
      expect: ComputerExpect.optional()
    }),
    ...stepNotes
  }),
  z.object({
    id: Id,
    tool: z.literal('computer.focus'),
    args: z.object({
      snapshotId: z.string().min(4).max(80).optional(),
      bundleId: z.string().min(1).max(200).optional(),
      app: z.string().min(1).max(200).optional(),
      windowId: z.string().min(1).max(160).optional(),
      expect: ComputerExpect.optional()
    }),
    ...stepNotes
  }),
  z.object({
    id: Id,
    tool: z.literal('computer.verify'),
    args: z.object({
      bundleId: z.string().min(1).max(200).optional(),
      role: z.string().min(1).max(120).optional(),
      title: z.string().min(1).max(200).optional(),
      value: z.string().max(500).optional(),
      windowId: z.string().min(1).max(160).optional(),
      expect: ComputerExpect.optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('computer.stop'),
    args: z.object({}).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('clipboard.read'),
    args: z.object({}).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('clipboard.write'),
    args: z.object({ text: z.string().max(262_144) }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('notify'),
    args: z.object({
      title: z.string().min(1).max(120),
      message: z.string().max(1000).optional(),
      subtitle: z.string().max(120).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('system.info'),
    args: z.object({
      scope: z.enum(['all', 'os', 'cpu', 'memory', 'disk', 'battery']).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('process.list'),
    args: z.object({
      filter: z.string().max(120).optional(),
      limit: z.number().int().min(1).max(200).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('process.kill'),
    args: z.object({
      pid: z.number().int().min(1).max(999_999),
      signal: z.enum(['TERM', 'KILL']).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('web.fetch'),
    args: z.object({
      url: z.string().min(1).max(2000),
      method: z.enum(['GET', 'POST']).optional(),
      headers: z.record(z.string().max(200)).optional(),
      body: z.string().max(100_000).optional(),
      maxBytes: z.number().int().min(1024).max(2_000_000).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('web.search'),
    args: z.object({
      query: z.string().min(1).max(300),
      maxResults: z.number().int().min(1).max(20).optional(),
      /** 限定站点，例如 `github.com`。 */
      site: z.string().min(1).max(120).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('fs.revert'),
    args: z.object({}).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('fs.applyPatch'),
    args: z.object({
      path: RelativePath,
      /** 单文件 unified diff（含 @@ hunk 头）；上下文对不上就整份拒绝。 */
      patch: z.string().min(1).max(512_000),
      expectedHash: ExpectedHash.optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('git.worktree'),
    args: z.object({
      action: z.enum(['list', 'add', 'remove']),
      /** add / remove 必填，相对授权目录。 */
      path: RelativePath.optional(),
      /** add 必填，只允许普通分支名，不接受以 - 开头的选项。 */
      branch: z.string().min(1).max(120).optional(),
      /** add：分支不存在时用 -b 新建。 */
      create: z.boolean().optional(),
      /** remove：工作树有未提交改动时必须显式 force。 */
      force: z.boolean().optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('project.dependencies'),
    args: z.object({
      path: RelativePath.optional(),
      maxEntries: z.number().int().min(1).max(200).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('project.outline'),
    args: z.object({
      path: RelativePath.optional(),
      maxFiles: z.number().int().min(1).max(500).optional(),
      maxSymbols: z.number().int().min(1).max(1000).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('git.status'),
    args: z.object({
      path: RelativePath.optional(),
      maxEntries: z.number().int().min(1).max(10_000).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('git.diff'),
    args: z.object({
      path: RelativePath.optional(),
      /** true 看暂存区（--cached）。 */
      staged: z.boolean().optional(),
      /** 看某次提交与当前工作区的差异；只接受普通引用名。 */
      commit: z.string().min(1).max(160).optional(),
      maxBytes: z.number().int().min(1024).max(262_144).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('git.log'),
    args: z.object({
      path: RelativePath.optional(),
      limit: z.number().int().min(1).max(200).optional(),
      maxEntries: z.number().int().min(1).max(200).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('git.show'),
    args: z.object({
      commit: z.string().min(1).max(160),
      /** true 只看每条文件的增删行数。 */
      stat: z.boolean().optional(),
      maxBytes: z.number().int().min(1024).max(262_144).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('git.stash'),
    args: z.object({
      action: z.enum(['list', 'push', 'pop', 'drop']),
      message: z.string().max(200).optional(),
      /** drop / pop 指定第几条；drop 必须给。 */
      index: z.number().int().min(0).max(1000).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('git.branch'),
    args: z.object({
      action: z.enum(['list', 'create', 'switch']),
      name: z.string().min(1).max(120).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('json.query'),
    args: z.object({
      path: RelativePath,
      /** `a.b[0].c` 或 JSON Pointer `/a/0/b`；不给就是整个文档。 */
      pointer: z.string().max(400).optional(),
      maxChars: z.number().int().min(200).max(20_000).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('csv.summary'),
    args: z.object({
      path: RelativePath,
      /** 不给就按首行猜（, / 制表符 / ; / |）。 */
      delimiter: z.string().length(1).optional(),
      maxRows: z.number().int().min(1).max(100_000).optional(),
      samples: z.number().int().min(0).max(10).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('sqlite.query'),
    args: z.object({
      path: RelativePath,
      sql: z.string().min(1).max(4000),
      maxRows: z.number().int().min(1).max(2000).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('archive.list'),
    args: z.object({
      path: RelativePath,
      maxEntries: z.number().int().min(1).max(5000).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('archive.extract'),
    args: z.object({
      path: RelativePath,
      destination: RelativePath.optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('archive.create'),
    args: z.object({
      output: RelativePath,
      sources: z.array(RelativePath).min(1).max(100)
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('text.diff'),
    args: z.object({ pathA: RelativePath, pathB: RelativePath }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('text.base64'),
    args: z.object({
      action: z.enum(['encode', 'decode']),
      path: RelativePath,
      /** decode 时可选：落盘路径，已存在会被拒绝。 */
      output: RelativePath.optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('image.resize'),
    args: z.object({
      path: RelativePath,
      output: RelativePath,
      maxDimension: z.number().int().min(1).max(8192).optional(),
      width: z.number().int().min(1).max(8192).optional(),
      height: z.number().int().min(1).max(8192).optional(),
      format: z.enum(['jpeg', 'png']).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('env.read'),
    args: z.object({
      names: z.array(z.string().min(1).max(200)).max(200).optional(),
      maxEntries: z.number().int().min(1).max(200).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('port.list'),
    args: z.object({
      port: z.number().int().min(1).max(65_535).optional(),
      maxEntries: z.number().int().min(1).max(500).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('app.list'),
    args: z.object({ maxEntries: z.number().int().min(1).max(1000).optional() }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('window.list'),
    args: z.object({}).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('dns.lookup'),
    args: z.object({ host: z.string().min(3).max(253) }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('time.now'),
    args: z.object({}).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('process.tree'),
    args: z.object({
      pid: z.number().int().min(1).optional(),
      filter: z.string().max(200).optional(),
      maxEntries: z.number().int().min(1).max(500).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('fs.du'),
    args: z.object({
      path: RelativePath.optional(),
      maxEntries: z.number().int().min(1).max(500).optional(),
      maxNodes: z.number().int().min(100).max(200_000).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('code.run'),
    args: z.object({
      language: z.enum(CODE_LANGUAGES),
      code: z.string().min(1).max(200_000),
      timeoutMs: z.number().int().min(1000).max(1_800_000).optional(),
      /** 相对工作区的运行目录；不给就在本次运行自己的临时目录里跑。 */
      cwd: RelativePath.optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('goal.create'),
    args: z.object({ text: z.string().min(1).max(500) }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('goal.get'),
    args: z.object({}).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('goal.update'),
    args: z.object({
      status: z.enum(['active', 'blocked', 'done']),
      note: z.string().max(500).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('schedule.create'),
    args: z.object({
      text: z.string().min(1).max(2000),
      mode: z.enum(['local', 'cloud']),
      at: z.number().int().positive().optional(),
      repeatMinutes: z.number().int().min(5).max(10_080).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('schedule.edit'),
    args: z.object({
      id: z.string().min(1).max(80),
      text: z.string().min(1).max(2000).optional(),
      mode: z.enum(['local', 'cloud']).optional(),
      at: z.number().int().positive().optional(),
      repeatMinutes: z.number().int().min(5).max(10_080).optional(),
      enabled: z.boolean().optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('schedule.list'),
    args: z.object({}).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('schedule.view'),
    args: z.object({ id: z.string().min(1).max(80) }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('team.spawn'),
    args: z.object({
      members: z.array(z.string().min(1).max(80)).min(1).max(8),
      /** 可选：这些成员的上级成员 id；只用于记录成员树，不创建新成员。 */
      parent: z.string().min(1).max(80).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('team.task.create'),
    args: z.object({
      title: z.string().min(1).max(200),
      detail: z.string().max(1000).optional(),
      assignee: z.string().min(1).max(80).optional(),
      /** 依赖的任务 id；创建时逐个校验存在。 */
      dependsOn: z.array(z.string().min(1).max(80)).max(20).optional(),
      /** read 可与别人共享工作区；write 同一工作区同时只能有一个 doing。 */
      mode: z.enum(['read', 'write']).optional(),
      /** 允许动的目录；write 任务用它做隔离。 */
      workspace: z.string().min(1).max(2000).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('team.task.get'),
    args: z.object({ id: z.string().min(1).max(80) }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('team.task.list'),
    args: z.object({}).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('team.task.update'),
    args: z.object({
      id: z.string().min(1).max(80),
      status: z.enum(['todo', 'doing', 'done', 'blocked']),
      /** 必填：拿旧的 revision 覆盖会得到 CAS_CONFLICT。 */
      expectedRevision: z.number().int().min(1).max(1_000_000),
      note: z.string().max(500).optional(),
      /** done 时至少一条；其他状态可选。 */
      evidence: z.array(z.object({
        kind: z.enum(['execution_report', 'test', 'diagnostic', 'commit', 'note']),
        ref: z.string().max(200).optional(),
        detail: z.string().min(1).max(500)
      }).strict()).max(20).optional(),
      workspace: z.string().min(1).max(2000).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('team.wait'),
    args: z.object({ timeoutMs: z.number().int().min(1000).max(120_000).optional() }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('session.search'),
    args: z.object({
      query: z.string().min(1).max(200),
      limit: z.number().int().min(1).max(20).optional(),
      conversationId: z.string().min(1).max(80).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('plugin.inspect'),
    args: z.object({ id: z.string().min(1).max(80).optional() }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('mcp.call'),
    args: z.object({
      serverId: z.string().min(2).max(41),
      tool: z.string().min(1).max(200),
      arguments: z.record(z.unknown()).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('mcp.read'),
    args: z.object({
      serverId: z.string().min(2).max(41),
      tool: z.string().min(1).max(200),
      arguments: z.record(z.unknown()).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('term.open'),
    args: z.object({
      cwd: RelativePath.optional(),
      cols: z.number().int().min(20).max(400).optional(),
      rows: z.number().int().min(5).max(200).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('term.read'),
    args: z.object({
      sessionId: z.string().min(1).max(80),
      maxChars: z.number().int().min(1).max(40_000).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('term.send'),
    args: z.object({
      sessionId: z.string().min(1).max(80),
      input: z.string().max(8000),
      submit: z.boolean().optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('term.signal'),
    args: z.object({
      sessionId: z.string().min(1).max(80),
      signal: z.enum(['SIGINT', 'SIGTERM', 'SIGKILL', 'SIGHUP', 'SIGQUIT']).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('term.close'),
    args: z.object({ sessionId: z.string().min(1).max(80) }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('term.list'),
    args: z.object({}).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('code.diagnostics'),
    args: z.object({
      path: RelativePath.optional(),
      /** 只检查这些文件（相对工作区）；不给就按 path/工程根扫。 */
      paths: z.array(RelativePath).min(1).max(50).optional(),
      maxItems: z.number().int().min(1).max(200).optional(),
      timeoutMs: z.number().int().min(1000).max(1_800_000).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('code.definition'),
    args: z.object({
      path: RelativePath,
      /** 1-based 行号。 */
      line: z.number().int().min(1).max(1_000_000),
      /** 1-based 列号（UTF-16 单元）。 */
      character: z.number().int().min(1).max(100_000)
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('code.references'),
    args: z.object({
      path: RelativePath,
      line: z.number().int().min(1).max(1_000_000),
      character: z.number().int().min(1).max(100_000),
      includeDeclaration: z.boolean().optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('code.symbols'),
    args: z.object({
      path: RelativePath,
      max: z.number().int().min(1).max(500).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('code.search'),
    args: z.object({
      query: z.string().min(1).max(4000),
      mode: z.enum(['CODE', 'MEMORY', 'HYBRID']).optional(),
      limit: z.number().int().min(1).max(50).optional(),
      /** 需要一段可直接放进上下文的文本时置 true。 */
      context: z.boolean().optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('code.team.run'),
    args: z.object({
      task: z.string().min(1).max(4000),
      files: z.array(RelativePath).max(20).optional(),
      members: z.array(z.string().min(1).max(120)).min(1).max(4).optional(),
      maxParallel: z.number().int().min(1).max(4).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('code.impact'),
    args: z.object({
      path: RelativePath,
      line: z.number().int().min(1).max(1_000_000),
      character: z.number().int().min(1).max(100_000)
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('code.ast'),
    args: z.object({
      path: RelativePath,
      max: z.number().int().min(1).max(500).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('code.context'),
    args: z.object({
      path: RelativePath,
      line: z.number().int().min(1).max(1_000_000).optional(),
      character: z.number().int().min(1).max(100_000).optional(),
      max: z.number().int().min(1).max(500).optional()
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('code.hover'),
    args: z.object({
      path: RelativePath,
      line: z.number().int().min(1).max(1_000_000),
      character: z.number().int().min(1).max(100_000)
    }).strict(),
    ...stepNotes
  }).strict(),
  z.object({
    id: Id,
    tool: z.literal('ask.user'),
    args: z.object({
      question: z.string().min(1).max(500),
      /** 给选项就让用户点，不给就是自由文本。 */
      options: z.array(z.string().min(1).max(120)).min(1).max(6).optional(),
      allowFreeText: z.boolean().optional(),
      timeoutMs: z.number().int().min(1000).max(600_000).optional()
    }).strict(),
    ...stepNotes
  }).strict()
]);

/**
 * 模型主动请求的工程上下文条目（P1-01）。单独导出：协议解析层对写歪的条目做
 * 机械修正（截断/丢弃/剥未知键）时按同一条 schema 判定，枚举与必填不在此处之外复写。
 */
export const ContextRequestSchema = z
  .object({
    kind: z.enum([
      'FILE_READ',
      'DIRECTORY_DISCOVERY',
      'SYMBOL_LOOKUP',
      'CALL_RELATION',
      'TEST_DISCOVERY',
      'DIFF_READ'
    ]),
    reason: z.string().min(1).max(500),
    paths: z.array(RelativePath).min(1).max(12).optional(),
    directory: RelativePath.optional(),
    symbol: z.string().min(1).max(200).optional(),
    baseRef: z.string().min(1).max(200).optional()
  })
  .strict();

export const PlanSchema = z
  .object({
    protocol: z.literal(PROTOCOL),
    type: z.literal('plan'),
    taskId: Id,
    roundId: Id,
    planId: Id.optional(),
    title: z.string().min(1).max(120),
    description: z.string().max(2000),
    /** 云端 Planner 标记：设计文档/观点，或实现计划。 */
    kind: z.enum(['design', 'implementation']).default('implementation'),
    /** kind=design 时必填：设计文档正文与观点。 */
    design: z
      .object({
        document: z.string().min(1).max(20000),
        viewpoints: z.array(z.string().min(1).max(1000)).min(1).max(20)
      })
      .strict()
      .optional(),
    steps: z.array(StepSchema).min(1).max(30),
    /**
     * 可选的任务分解（TDL L2）：把步骤按「可独立验收的子任务」分组。
     * 只有分组，不替代步骤本身；没给就保持 L1→L3 的平面结构，由界面标注未分解。
     */
    decomposition: z
      .array(
        z
          .object({
            id: Id,
            title: z.string().min(1).max(120),
            description: z.string().max(2000).optional(),
            acceptanceCriteria: z.array(z.string().min(1).max(300)).min(1).max(8).optional(),
            stepIds: z.array(Id).min(1).max(30)
          })
          .strict()
      )
      .max(12)
      .optional(),
    completion: z.object({ condition: z.string().min(1).max(1000) }).strict(),
    /**
     * 模型主动请求的工程上下文（P1-01）。
     *
     * 只有这一步是「模型自己说要看什么」：符号定义、调用关系、测试位置、
     * 目录结构、这次改动的 diff。系统会按类型去真实读取并回填到上下文包，
     * 读不到就如实标注。没有本字段就沿用「按计划路径补」的旧行为。
     */
    contextRequests: z.array(ContextRequestSchema).max(6).optional(),
    /**
     * 主导模型自己提出的评审议题（可选）。
     * 系统不得按步数/工具名套模板编造辩论；没有本字段就不开方案辩论。
     */
    concerns: z
      .array(
        z
          .object({
            topic: z.string().min(1).max(500),
            /** 为什么要辩这条。 */
            reason: z.string().max(1000).optional(),
            /** 辩清后要落到什么裁定。 */
            goal: z.string().max(1000).optional()
          })
          .strict()
      )
      .max(5)
      .optional()
  })
  .strict()
  .refine(plan => new Set(plan.steps.map(step => step.id)).size === plan.steps.length, {
    message: 'step id 必须唯一'
  })
  .refine(
    plan => {
      const decomposition = plan.decomposition ?? [];
      const stepIds = new Set(plan.steps.map(step => step.id));
      const seen = new Set<string>();
      for (const item of decomposition) {
        for (const stepId of item.stepIds) {
          if (!stepIds.has(stepId)) return false;
          if (seen.has(stepId)) return false;
          seen.add(stepId);
        }
      }
      return new Set(decomposition.map(item => item.id)).size === decomposition.length;
    },
    { message: 'decomposition.stepIds 必须引用已存在的步骤且不得重复；子任务 id 不得重复' }
  )
  .refine(plan => plan.kind !== 'design' || !!plan.design, {
    message: 'kind=design 必须提供 design.document 与 viewpoints'
  })
  .refine(
    plan => plan.steps.every(step =>
      step.tool !== 'fs.writeFile' || !step.args.overwrite || !!step.args.expectedHash
    ),
    { message: '覆盖已有文件的步骤必须带 expectedHash' }
  )
  .refine(
    plan => plan.steps.every(step => {
      if (step.tool === 'fs.edit' || step.tool === 'fs.applyPatch') return !!step.args.expectedHash;
      return true;
    }),
    { message: '修改已有文件必须先读、并带 expectedHash（fs.edit / fs.applyPatch）' }
  )
  .refine(
    plan => {
      const normalize = (value: unknown) =>
        typeof value === 'string' ? value.replace(/^\.\//, '').replace(/\/+/g, '/') : '';
      const indexes = new Map(plan.steps.map((step, index) => [step.id, index]));
      return plan.steps.every((step, index) => {
        const value = (step.args as Record<string, unknown>).expectedHash;
        if (typeof value !== 'string' || !value.startsWith('step:')) return true;
        const sourceIndex = indexes.get(value.slice('step:'.length));
        if (sourceIndex === undefined || sourceIndex >= index) return false;
        const source = plan.steps[sourceIndex];
        if (source.tool !== 'fs.readFile' && source.tool !== 'fs.stat') return false;
        return normalize((source.args as Record<string, unknown>).path)
          === normalize((step.args as Record<string, unknown>).path);
      });
    },
    {
      message:
        'expectedHash 的 step:<id> 只能引用本步骤之前、同一路径的 fs.readFile / fs.stat；'
        + '跨路径、前向引用或引用非读取步骤都会被拒绝'
    }
  )
  .refine(
    plan => plan.steps.every(step => {
      if (step.tool === 'app.open') return Boolean(step.args.app) !== Boolean(step.args.path);
      if (step.tool === 'screen.capture' || step.tool === 'computer.screenshot') return step.args.target !== 'region' || Boolean(step.args.region);
      if (step.tool === 'computer.click') return Boolean(step.args.elementId) || (typeof step.args.x === 'number' && typeof step.args.y === 'number');
      if (step.tool === 'computer.ax.find') return Boolean(step.args.role || step.args.title || step.args.value);
      if (step.tool === 'computer.scroll') return (step.args.deltaX ?? 0) !== 0 || (step.args.deltaY ?? 0) !== 0;
      return true;
    }),
    { message: 'app.open 必须且只能给 app 或 path 之一；截图 target=region 时必须给 region；点击要有控件或坐标；查找要有条件；滚动距离不能为 0' }
  );

export type AgentPlan = z.infer<typeof PlanSchema>;
export type PlanStep = z.infer<typeof StepSchema>;

export const ClarificationSchema = z
  .object({
    protocol: z.literal(PROTOCOL),
    type: z.literal('clarification_required'),
    taskId: Id,
    roundId: Id,
    questions: z.array(z.string().min(1).max(500)).min(1).max(5)
  })
  .strict();

export const TaskCompleteSchema = z
  .object({
    protocol: z.literal(PROTOCOL),
    type: z.literal('task_complete'),
    taskId: Id,
    roundId: Id,
    summary: z.string().max(2000)
  })
  .strict();

/** Every structured message DeepSeek is allowed to send back. */
export const WireMessageSchema = z.union([PlanSchema, ClarificationSchema, TaskCompleteSchema]);

export type WireMessage = z.infer<typeof WireMessageSchema>;

// ---------------------------------------------------------------------------
// Task / Round / Plan records (local truth, persisted)
// ---------------------------------------------------------------------------

export type TaskStatus =
  | 'created'
  | 'planning'
  /**
   * DeepSeek asked a question and nothing can proceed until it is answered.
   *
   * Distinct from `planning` on purpose. While it was folded into `planning`,
   * the task sat in a state that reads as "the app is working" while the app
   * was in fact waiting for the user — the pill said 正在规划, the composer was
   * disabled, and the only way forward was a card further up the page. That
   * looks exactly like a hang.
   */
  | 'awaiting_clarification'
  | 'plan_ready'
  | 'awaiting_approval'
  | 'executing'
  | 'verifying'
  | 'report_pending'
  | 'awaiting_next_round'
  /** P0-4：请求态与实际态分开；请求发出不等于工具已经停。 */
  | 'pause_requested'
  | 'pausing'
  | 'cancel_requested'
  | 'cancelling'
  | 'paused'
  | 'interrupted'
  | 'budget_exhausted'
  | 'blocked'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type RoundStatus =
  | 'sending'
  | 'awaiting_answer'
  | 'answer_ready'
  | 'plan_ready'
  | 'plan_invalid'
  | 'executing'
  | 'report_sent'
  | 'completed'
  | 'failed'
  | 'cancelled';

/** 一次用户发起的任务主源切换；只记录真实发生的动作。 */
export interface TaskSourceSwitchRecord {
  at: number;
  from: string;
  to: string;
  fromLabel?: string;
  toLabel?: string;
  reason?: string;
  /** 换源后旧来源的原生会话/历史是否被重置。 */
  sessionReset?: boolean;
  /** 因来源大类不兼容或单模型策略而没有继续参加的成员。 */
  removedMembers?: Array<{ id: string; label?: string; why: string }>;
}

export interface AgentTask {
  taskId: string;
  /**
   * 执行引擎身份。
   *
   * 新任务标记为单次原生工具循环；旧任务没有这个字段，恢复时必须拒绝，
   * 不能把历史 AgentPlan 重新编译成执行步骤。
   */
  executionEngine?: 'single-tool-loop/v1';
  /**
   * 任务创建时冻结的技能版本（E2）。
   * 执行期间只读这份绑定，不再按“当前启用版本”重新解析；升级技能不影响旧任务。
   */
  selectedSkills?: import('./skills').TaskSkillBinding[];
  /**
   * 任务来源。桌面提交与外部 MCP 提交都记；外部客户端只能控制自己提交的任务。
   */
  origin?: {
    kind: 'desktop' | 'mcp';
    callerId: string;
    idempotencyKey?: string;
  };
  /** 原生会话的完整消息历史；只由应用与源适配器追加，不从计划反推。 */
  nativeHistory?: import('./tool-session').NativeMessage[];
  /**
   * 运行中排队的用户指令（「中间插入」）。
   *
   * 任务在跑时界面不再禁用输入框：这一句先落在这里，本轮收口后作为下一轮的
   * 要求执行。同一任务只保留一条，新的一条替换旧的（用户最后说的算）。
   * 取消/失败时由应用清掉，不能让排队指令在任务结束后自己冒出来。
   */
  pendingInstruction?: { id?: string; text: string; at: number };
  /**
   * 原生工具循环的下一动作记录（最新在后）。
   *
   * 报告、排队指令、恢复和首次提交都先用它落一份稳定身份，再调用外部
   * 执行器。动作记录与轮次在同一份 journal 快照里提交；重启后按状态续跑、
   * 只读核对或等待用户，不靠内存队列猜。
   */
  nativeActions?: import('./native-action').NativeActionRecord[];
  /** CLI/Provider 自己声明的原生会话 id；只作关联，不跨任务共享。 */
  nativeSessionId?: string;
  /**
   * 本任务锁定的执行模式。
   *
   * 第一次执行确定后就不在轮次之间自由改选：源端会话与 MCP 桥会话不能互认，
   * 悄悄换路等于拿另一条链路的 session id 假装续跑。模式不可用时应中断并
   * 让用户选择新尝试，而不是静默降级。
   */
  nativeExecutionMode?: 'native' | 'bridge';
  /**
   * 原生检查点的连续性字段：恢复前逐项核对源、模式、目录、权限档与参数指纹。
   * 任一项不符就不沿用这个会话（不自动重放有副作用的动作）。
   */
  nativeCheckpoint?: {
    cliId?: string;
    mode: 'native' | 'bridge';
    cwd: string;
    permissionPreset: PermissionPreset;
    version?: string | null;
    fingerprint: string;
  };
  /**
   * 一次连续执行过程的身份；暂停/恢复复用，明确重跑才变化。
   * 老任务没有这个字段，读取方按 taskId 兼容处理。
   */
  runId?: string;
  /** 当前使用的上下文版本；LT-P0 只定义，未接线。 */
  contextId?: string;
  /** 最近一次已提交的上下文检查点；LT-P0 只定义，未接线。 */
  checkpointId?: string;
  /** 与 checkpointId 一起构成 Journal 活动指针；LT-P0 只定义。 */
  activeRunId?: string;
  /** 暂停/中断/预算/阻塞前状态；恢复时回到这里。 */
  resumeStatus?: TaskStatus;
  /** CLI 原生会话关联：cliId → 该任务的 session id；只保存 id，不复制凭据。 */
  cliSessions?: Record<string, string>;
  /** 父任务派发过的 CLI 子任务；只保留最近 20 条，证据由父任务验收。 */
  cliDelegations?: import('./cli-delegation').CliDelegationView[];
  /** 编码工作流的业务状态；老任务没有这个字段，按 task.status 推导。 */
  codingState?: import('./coding-workflow').CodingState;
  title: string;
  userPrompt: string;
  status: TaskStatus;
  permissionPreset: PermissionPreset;
  workspaceRoot?: string;
  /**
   * 任务绑定的目标与版本（P0-03）。
   *
   * 目标变了但旧任务还在跑，是长任务最常见的错误来源：任务树、贡献和证据
   * 都会指向一个已经不成立的目标。版本号随任务创建写入，再由种树传给每个
   * WorkTask；目标修订时只重打受影响任务，不重建无关子树。
   */
  goalId?: string;
  goalVersion?: number;
  /** 目标成功标准：判断「澄清 / 优化 / 变更」的依据，缺省表示尚未写明。 */
  goalCriteria?: string[];
  /**
   * GCE：目标契约正文。只在计划生成时建立，后续只由证据/Criterion 更新；
   * 不从任务摘要或执行完成反推。老任务没有该字段，读取方按缺失处理。
   */
  goalContract?: import('./goal-contract').GoalContract;
  /** 任务选定的模型；方案评审只能使用这些模型。 */
  debateAgentIds?: string[];
  /**
   * 创建时冻结的实际执行策略。旧任务没有该字段，读取方必须沿用旧字段行为；
   * 修改全局偏好不能重写它。
   *
   * 用户中途明确换源时只改 `selectedSourceId`，不改 profile/origin；换源记录
   * 另存 `sourceSwitches`，两者不互相冒充。
   */
  executionPolicy?: EffectiveExecutionPolicy;
  /**
   * 用户中途换主源的审计记录。
   *
   * 只记录用户明确发起的换源；模型、预算或失败恢复都不能写这里。每条包含
   * 原/新来源、移除的成员及原因，供活动流与任务详情核对。
   */
  sourceSwitches?: TaskSourceSwitchRecord[];
  conversationId?: string;
  /** 会话转交时带来的前序事实（回答、证据路径），只作为规划数据。 */
  sourceFacts?: string[];
  /** 用户显式转交实施时冻结的会话计划版本。 */
  acceptedConversationPlan?: import('./conversation-plan').ConversationPlanArtifact;
  currentRoundId?: string;
  currentPlanId?: string;
  /**
   * V2.1：这份计划要不要先做方案评审辩论。
   *
   * 和会话里的 `debateMode` 是同一个开关，但在这里必须落一份：任务可能来自
   * 没有会话的执行入口，而且审批发生在计划生成之后，那时已经不该再去读会话。
   * 老任务没有这个字段，读到时按 `auto` 处理（`auto` 由风险与复杂度决定是否评审，
   * L0/L1 默认不评审；见 ADR 0012 与 `shouldReviewPlan`）。
   */
  planDebate?: 'auto' | 'on' | 'off';
  createdAt: number;
  updatedAt: number;
  /**
   * 轮数上限的显示别名。真正的预算读的是 `budget`（M3-3 单点），这里保留是为了
   * 老任务与老界面；两处若不同步，以 `budget.maxRounds` 为准。写 `budget` 时一起写。
   * 缺省表示没有轮数上限（不再默认 20 轮）。
   */
  maxRounds?: number;
  /**
   * 任务级预算（轮数 / 模型调用 / tokens）。没写＝沿用默认（只有轮数有上限），
   * 不是「关掉预算」也不是「上限 0」。超限的落点是 `budget_exhausted`（可恢复），
   * 不是 `failed`（终态，用户加完预算接不回去）。
   */
  budget?: TaskBudget;
  /** P1：新任务开始写模型调用账本；老任务没有该标记时保持未知。 */
  modelCallAccountingVersion?: 1;
  /**
   * 判定要开下一轮时是否自动开（V4 P1 M3-4c）。
   *
   * 缺省（`undefined`）＝自动开，与这条开关出现之前的行为逐字一致：`open_next_round`
   * 那一支本来就直接开执行轮，中间没有等人点的环节。置 `false` 才停：轮次停在
   * `awaiting_next_round`，事件说明「为什么停 / 怎么回来」，人点了才开新一轮。
   * 用 `!== false` 判，不要把缺省读成关（那等于给每个老任务悄悄改了行为）。
   */
  autoContinue?: boolean;
  maxSteps: number;
  timeoutMs: number;
  error?: string;
  summary?: string;
  /**
   * FV-01：当前验收结论。`status` 只表示执行/流程状态；是否验收通过只看这里。
   * 老任务没有该字段＝验收状态未知，不从 completed 反推通过。
   */
  acceptance?: import('./acceptance').AcceptanceConclusion;
  /** 验收、循环决策、目标缺口和下一动作的同一次完成判定。 */
  completionDecision?: import('./completion-decision').CompletionDecision;
  /** 用户针对当前缺口明确登记的风险接受；新证据出现后由证据版本判为失效。 */
  riskAcceptance?: import('./acceptance').AcceptanceRiskAcceptance;
}

export interface AgentRound {
  roundId: string;
  taskId: string;
  roundNumber: number;
  requestId: string;
  /**
   * `plan_repair`：模型上一轮的计划没通过校验，这一轮带着失败原因让它改。
   * 单独一类而不是复用 `user_prompt`，因为「问了几次才对」必须能数出来。
   * `user_continue`：交付停在待确认时，用户给了条指令要求换手段再来一轮（M3-4b）。
   * 单独一类是因为它既不是原任务、也不是模型自己判出来的下一轮——无人值守跑过的轮数
   * 与人工介入的轮数必须能分开数，否则「≥1 次用户介入后继续」没法从数据里核实。
   */
  inputType: 'user_prompt' | 'execution_report' | 'clarification_answer' | 'plan_repair' | 'user_continue';
  requestText: string;
  answerText?: string;
  status: RoundStatus;
  /** Questions DeepSeek asked in this round, kept so the answer can be matched to them. */
  pendingQuestions?: string[];
  createdAt: number;
  completedAt?: number;
}

export interface StoredPlan {
  planId: string;
  taskId: string;
  roundId: string;
  plan: AgentPlan;
  contentHash: string;
  approvalStatus: 'pending' | 'approved' | 'rejected' | 'expired';
  createdAt: number;
  /**
   * 审批窗起点：计划在方案评审前落库，评审本身要跑几分钟到十几分钟；
   * 10 分钟过期窗若从落库时间起算，Deep 路径会在审批门打开前就过期
   * （2026-11-29 真机）。评审结束转 awaiting_approval 时写入；缺省回退
   * createdAt（工作流等未经评审直接开门的路径行为不变）。
   */
  approvalOpenedAt?: number;
}

/**
 * 方案评审辩论（V2.1 D-03 / 任务书 Phase F「任务拆分与方案评审（辩论可选）」）。
 *
 * 只影响「这份计划要不要辩、辩了什么」，不改变计划的执行语义：辩完仍要人
 * 点确认。`skippedReason` 是刻意保留的——没辩和辩了没结论是两件不同的事，
 * 界面不能都显示成空白。
 */
/**
 * 计划辩论落到事件里的结构化切片（V3 主活动区 U2）。
 *
 * 完整 DebateState 仍在辩论存档里；这里只带主活动区需要的主张、争议、
 * 交锋与裁决，避免刷新后只剩一段 summary。老事件没有这个字段。
 */
export interface PlanDebateResultSlice {
  claims: Array<{ claimId: string; author: string; text: string; kind?: string }>;
  disputes: Array<{
    disputeId: string;
    type: string;
    reason: string;
    claimIds: [string, string];
    agents: [string, string];
  }>;
  exchanges: Array<{
    author: string;
    kind: string;
    text: string;
    roundIndex: number;
    phase?: string;
  }>;
  verdict?: {
    verdict: string;
    conclusion: string | null;
    rationale: string;
    unresolved: string[];
    backend: string;
  };
}

export interface PlanDebate {
  /** 真的开了辩论才有；没开时空缺。 */
  debateId?: string;
  status: 'completed' | 'stopped' | 'skipped';
  /** 辩题：从计划的步骤、风险、验收条件里取的争议点。 */
  topics: string[];
  /**
   * 与 topics 一一对应的决策目标：辩清该题后要落到什么裁定。
   * 老记录没有；缺失时界面只显示议题原文。
   */
  topicGoals?: string[];
  /** 需要对什么表达立场（计划对象）。老记录没有。 */
  expressTarget?: string;
  /** 表态要产出什么可审批判断。老记录没有。 */
  expressGoal?: string;
  /** 参与者（模型 id）。 */
  participants: string[];
  /** 辩论结论摘要，供审批前阅读。 */
  summary: string;
  /**
   * 主导模型五段原文（【结论】【一致】【分歧】【存疑】【辩题】）。
   * 与知识问答同一套；议题从这里的【辩题】解析。老记录没有。
   */
  leadSummary?: string;
  /** 结构化切片：主张 / 争议 / 交锋 / 裁决。老记录没有。 */
  result?: PlanDebateResultSlice;
  /** 实际跑了几轮；由分歧收敛决定，不是固定值。老记录没有这个字段。 */
  rounds?: number;
  /** 本次允许的上限轮数；实际轮次可能更少。 */
  maxRounds?: number;
  /** 为什么取这个轮数（按计划规模决定），界面直接显示。 */
  roundsReason?: string;
  /** 为什么没辩：模式是 off / 计划太小 / 没有可用成员。 */
  skippedReason?: string;
  /**
   * 原风险策略要求独立模型审核，但本轮单模型配置关闭了该调用。
   * 这不是“审核通过”；任务必须停在待用户处理的真实状态。
   */
  requiredReviewMissing?: boolean;
  /** 为什么辩：设计文档强制 / 设置开启 / auto 按计划规模与风险判断。 */
  reason?: string;
  /**
   * DMOCA：正式决策引用的贡献快照（P0-05）。
   *
   * 只记「最终计划」是不够的：结论用的是哪一版发言必须能回查。快照与决策
   * 一起落在 plan.debated 上，旧决策永远指向它自己那一版，不被后续修订覆盖。
   */
  contributionSnapshot?: import('./dmoca').ContributionSnapshotView;
  decisionSnapshot?: import('./dmoca').DecisionSnapshotView;
  at: number;
}

/**
 * 独立评审的单条问题（V3 主活动区 U3）。
 *
 * `issues: string[]` 仍保留作兼容；有 `issueDetails` 时主活动区优先读它。
 * disposition 默认 pending——有评审事件不等于问题已处理。
 */
export interface ReviewIssueDetail {
  issueId: string;
  title: string;
  description: string;
  severity: 'high' | 'medium' | 'low' | 'unknown';
  /** 判断理由；规则降级时可说明「仅由原文推断」。 */
  rationale?: string;
  recommendation?: string;
  /** 审核给出的复验方式；没有就留空，不猜。 */
  reverify?: string;
  /** 这条发现应回到的阶段；由应用按原文关键词保守归类。 */
  targetStage?: 'GOAL_UNDERSTANDING' | 'ANALYSIS' | 'PLANNING' | 'IMPLEMENTATION' | 'VERIFICATION';
  /** 影响对象（文件/步骤/能力）；没有就不填，禁止伪造。 */
  targetRef?: string;
  /** 可读证据标签（命令、报告摘要等），不是伪造 messageId。 */
  evidenceLabels?: string[];
  /** 审核来源；只作展示，不进 issueId，避免后端切换丢失用户处置。 */
  source?: 'rules' | 'model' | 'rules-fallback';
  disposition: 'accepted' | 'rejected' | 'deferred' | 'pending';
  dispositionReason?: string;
}

export interface PlanPreview {
  planId: string;
  taskId: string;
  roundId: string;
  title: string;
  description: string;
  completion: string;
  steps: Array<{ id: string; tool: ToolName; description?: string; args: Record<string, unknown> }>;
  /** TDL L2：模型给出的子任务分组；缺省表示这份计划没有分解。 */
  decomposition?: Array<{
    id: string;
    title: string;
    description?: string;
    acceptanceCriteria?: string[];
    stepIds: string[];
  }>;
  /** V2.1：方案评审辩论结果。没开启辩论时为空。 */
  debate?: PlanDebate;
  /** 计划门禁：缺哪些判据。空/缺失表示没发现问题。 */
  warnings?: string[];
}

// ---------------------------------------------------------------------------
// Grant / execution
// ---------------------------------------------------------------------------

export const STEP_APPROVAL_MODES = ['every', 'mutating', 'off'] as const;

/**
 * 审批粒度。
 *
 * - `every`：每一步都先问一次（最严，harness 的 pre-execute 语义）；
 * - `mutating`：只问有副作用的步骤（缺省值）——只读步骤也弹窗会把用户训练成
 *   无脑点批准，反而更不安全；
 * - `off`：批准整份计划后一路跑完，与升级前一致。
 */
export type StepApprovalMode = (typeof STEP_APPROVAL_MODES)[number];

export const TaskGrantSchema = z
  .object({
    taskId: Id,
    permissionPreset: z.enum(['read-only', 'workspace-write', 'danger-full-access']),
    approvalPolicy: z.literal('ask'),
    rootDir: z.string().min(1).max(2000),
    /**
     * 外部 Agent 的独立工作树；由主进程在审批时创建并写进授权。
     * 缺省表示没有工作树（例如不含 agent.exec 的普通计划）。
     */
    worktreeDir: z.string().min(1).max(2000).optional(),
    allowedTools: z.array(z.enum(TOOL_NAMES)).min(1).max(TOOL_NAMES.length),
    expiresAt: z.number().int().positive(),
    maxSteps: z.number().int().min(1).max(30),
    grantVersion: z.number().int().min(1).optional(),
    /** 缺省 `mutating`：老计划、老脚本不带这个字段时按「只问写操作」处理。 */
    stepApproval: z.enum(STEP_APPROVAL_MODES).optional(),
    /** 已保存的 CLI 原生会话；执行链按 cliId 取 resume id，不跨任务共享。 */
    cliSessions: z.record(z.string(), z.string()).optional()
  })
  .strict();

export type TaskGrant = z.infer<typeof TaskGrantSchema>;

export interface StepResult {
  stepId: string;
  tool: ToolName;
  status: 'completed' | 'failed' | 'skipped';
  verified: boolean;
  result?: unknown;
  error?: string;
  durationMs: number;
  /** 这一步实际用的参数；新报告才带，用来核对改了哪些文件。 */
  args?: Record<string, unknown>;
  /**
   * 检查点续跑（M2-2）：这一步本轮没跑，因为它在同一个计划的上一轮执行里已经
   * completed，检查点与副作用账本都核对得过。带这个字段的 skipped 不是「跳过没做」，
   * 主进程收尾时会把它还原成上轮的真实结果，界面据此标注「复用自上次执行」。
   */
  reusedFrom?: { checkpointId: string; executedAt: number };
}

/**
 * 逐文件改动明细（对话流阶段 1）：与总数出自同一次 `git diff --numstat`。
 * 二进制文件记 `binary:true`、行数 0，不虚构 `+0 / -0`。
 * 老报告没有这个字段，读取方必须容忍。
 */
export interface DiffFileStat {
  path: string;
  insertions: number;
  deletions: number;
  binary?: boolean;
}

export interface ExecutionReport {
  protocol: typeof PROTOCOL;
  type: 'execution_report';
  taskId: string;
  roundId: string;
  planId: string;
  status: 'completed' | 'partial' | 'failed' | 'cancelled';
  results: StepResult[];
  errors: Array<{ stepId?: string; code: string; message: string }>;
  nextAction: 'continue' | 'complete' | 'retry' | 'stop';
  createdAt: number;
  /**
   * 本轮最终回答的元数据；纯回答任务用它作为交付证据。
   * 只存长度与指纹，不重复存正文（正文仍在 `round.answer` 事件）。
   */
  answer?: { chars: number; sha256: string };
  /** 执行证据账本；老报告没有这个字段，读取方要按缺失处理。 */
  evidence?: EvidenceLedger;
  /**
   * 执行事实（步骤 3）：每一步的真实程序、参数、目录、退出码归属与执行状态。
   * 老报告没有这个字段，读取方用 `factsFromReport()` 按 results 推导并标 legacy。
   */
  executionFacts?: ExecutionFact[];
  /**
   * 本轮验没验过：改了文件却没有成功的测试/诊断时 verified=false。
   * 老报告没有这个字段，读取方按「未记录」处理，不默认算过。
   */
  verification?: {
    verified: boolean;
    /**
     * 更严格的完成口径：改了代码时，编译 / 运行 / 测试 / 诊断四项都通过。
     * 旧报告没有这个字段，读取方回退到 checks 现算。
     */
    fullyVerified?: boolean;
    /**
     * 本轮用户/计划明确要求的检查类别。跨轮收口时，只有这里点名的检查
     * 过期才阻断；辅助脚本（例如 record-checkpoint）过期不能被读成
     * “用户要求的程序运行没有复验”。老报告没有这个字段，按旧口径处理。
     */
    plannedKinds?: Array<'compile' | 'run' | 'tests' | 'diagnostics'>;
    reasons: string[];
    changedFiles: number;
    changedPaths?: string[];
    /** 写后真正读回过的路径；老报告没有，读取方按缺失处理。 */
    readbackPaths?: string[];
    /** 报告形成时的产物内容指纹；用于重启后的工作区漂移复核。 */
    artifactHashes?: Record<string, string>;
    /**
     * 真实改动量（阶段 B3）：由主进程在读报告形成阶段跑 `git diff --numstat`
     * 得到，不是从路径数组推算的。老报告没有这两个字段。
     */
    insertions?: number;
    deletions?: number;
    /**
     * 统计到底拿没拿到：`false` 表示取 diff 失败。界面必须显示「统计不可用」，
     * 不能把失败画成 `+0 / -0`。
     */
    diffAvailable?: boolean;
    /**
     * 逐文件明细（阶段 1）：同一次 numstat 解析产出，与 insertions/deletions 同源，
     * 行数之和必须等于总数。`diffFilesAvailable:false` 表示明细不完整（如未跟踪文件
     * 无法采集），界面不得伪造列表。
     */
    diffFiles?: DiffFileStat[];
    diffFilesAvailable?: boolean;
    /**
     * V1.3：compile / run / tests / diagnostics 各自的状态与退出码。
     * 老报告没有 `run` 字段，界面按「未记录」处理，不补默认值。
     */
    checks?: {
      compile: { status: 'passed' | 'failed' | 'skipped'; exitCode?: number; command?: string; detail?: string; output?: string; stale?: boolean };
      /** 程序真的跑起来了吗：`java X` / `python x.py` / `node x.js` / `./bin`。 */
      run?: { status: 'passed' | 'failed' | 'skipped'; exitCode?: number; command?: string; detail?: string; output?: string; stale?: boolean };
      tests: { status: 'passed' | 'failed' | 'skipped'; exitCode?: number; command?: string; detail?: string; output?: string; stale?: boolean };
      diagnostics: { status: 'passed' | 'failed' | 'skipped'; errors: number; warnings: number; source?: string; path?: string; detail?: string; stale?: boolean };
      changedFiles: string[];
    };
    /** 任务级仍未通过的检查；后面的空轮只记「本轮未复验」，不能清掉。 */
    unresolvedChecks?: UnresolvedCheckFailure[];
  };
}

// ---------------------------------------------------------------------------
// Events (main -> renderer)
// ---------------------------------------------------------------------------

export interface AgentEventBase {
  at: number;
  /** 统一任务事件字段；旧事件可能没有，读取方必须容忍。 */
  eventId?: string;
  runId?: string;
  sequence?: number;
  phase?: TaskEventPhase;
  /**
   * V2.1：这条事件属于哪个成员（模型 / CLI / 网页通道）。
   *
   * 与 CollaborationState 里的 participant 同源，不另造一套 id。工程工作台要按
   * 成员分列显示独立输出，没有它就分不清「这个工具是谁发起的」。
   * 旧事件没有这个字段，按「单成员」退化显示。
   */
  participantId?: string;
  /** V2.1：同一步骤的重试序号。没有重试就不写，不拿 0 冒充「第一次」。 */
  attemptId?: string;
}

export type TaskEventPhase =
  | 'understanding'
  | 'planning'
  | 'approval'
  | 'execution'
  | 'verification'
  | 'review'
  | 'delivery'
  | 'terminal';

/**
 * 删除任务时顺带回收的附属实体（V4 P1 M2-2 垃圾回收）。
 *
 * 判据写在调用方：检查点按 owner（任务没了就再没人寻得到），目标按「最后一条绑定
 * 任务被删」。这里只如实记录回收结果，没回收过就报 false/0，不粉饰成「已清理」。
 */
export interface TaskCleanup {
  taskId: string;
  /** 检查点 owner 文件是否真的删掉一份。 */
  checkpointsRemoved: boolean;
  /** 随该 owner 一起删掉的归档段数量。 */
  archiveSegments: number;
  /** 该任务绑的目标 id（旧任务可能没有）。 */
  goalId?: string;
  /** 目标实体是否被回收——只有最后一条绑定任务被删才为真。 */
  goalReclaimed: boolean;
}

/**
 * 启动扫描回收的残留（V4 P1 M2-2 垃圾回收）。
 *
 * 与 `TaskCleanup` 的区别是触发时机：删除任务时只能收掉「这一条」，而回收逻辑上线
 * 之前删掉的任务留下的归属文件没有任何动作会再来碰它。判据同样是「任务表里查不到」。
 */
export interface OrphanCleanup {
  /** 扫描时任务表里的条数：0 条任务 + 若干残留才说明是真孤儿。 */
  liveTasks: number;
  checkpointsRemoved: number;
  archiveSegments: number;
  goalsRemoved: number;
}

export type ModelCallPurpose =
  | 'goal_analysis'
  | 'planning_selection'
  | 'planning_consultation'
  | 'planning'
  | 'tool_loop'
  | 'plan_repair'
  | 'plan_review_lead'
  | 'debate_analysis'
  | 'debate_challenge'
  | 'debate_response'
  | 'context_summary'
  | 'execution_review';

export type ModelCallSourceType = 'web' | 'local' | 'cloud' | 'cli';
export type ModelCallStatus = 'completed' | 'failed' | 'timeout' | 'cancelled' | 'interrupted';

export interface ModelCallUsage {
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
}

export type AgentEvent = AgentEventBase &
  (
    | {
        type: 'task.model.call.started';
        taskId: string;
        roundId?: string;
        callId: string;
        requestId: string;
        purpose: ModelCallPurpose;
        sourceType: ModelCallSourceType;
        providerId?: string;
        modelId?: string;
        participantId?: string;
        /** 实际送入模型的字符数与 SHA-256；用于核对原话直达，不复制 prompt。 */
        inputChars?: number;
        inputHash?: string;
        /** 计划生成调用所依据的主导回复哈希；不复制回复正文。 */
        leadResponseHash?: string;
      }
    | {
        type: 'task.model.call.finished';
        taskId: string;
        roundId?: string;
        callId: string;
        requestId: string;
        purpose: ModelCallPurpose;
        sourceType: ModelCallSourceType;
        providerId?: string;
        modelId?: string;
        status: ModelCallStatus;
        usage?: ModelCallUsage | null;
        finishReason?: string;
        truncated?: boolean;
        outputChars?: number;
        reasoningChars?: number;
        error?: string;
        participantId?: string;
      }
    | { type: 'task.updated'; task: AgentTask }
    | {
        type: 'task.instruction.queued';
        taskId: string;
        instructionId: string;
        instruction: string;
        status: AgentTask['status'];
        /** 已中止当前模型回合、准备按这句重新执行；不是任务取消。 */
        interrupting?: boolean;
        /** 排队时正在跑的轮次；用于活动流把它挂到这一轮后面。 */
        roundId?: string;
        replaced?: boolean;
      }
    | {
        type: 'task.instruction.consumed';
        taskId: string;
        roundId: string;
        instructionId?: string;
        actionId?: string;
        instruction: string;
      }
    | {
        type: 'task.next_action.prepared';
        taskId: string;
        action: import('./native-action').NativeActionRecord;
      }
    | {
        type: 'task.next_action.updated';
        taskId: string;
        actionId: string;
        state: import('./native-action').NativeActionState;
        roundId?: string;
        goalVersion: number;
        reason?: string;
      }
    | {
        type: 'goal.evidence.satisfied';
        taskId: string;
        roundId: string;
        goalVersion: number;
        reason: string;
        evidenceRefs: string[];
        blockedCallCount: number;
      }
    | {
        type: 'task.completion.decided';
        taskId: string;
        decision: import('./completion-decision').CompletionDecision;
      }
    | {
        type: 'task.source.switched';
        at: number;
        taskId: string;
        from: string;
        to: string;
        fromLabel?: string;
        toLabel?: string;
        reason?: string;
        sessionReset?: boolean;
        removedMembers?: Array<{ id: string; label?: string; why: string }>;
      }
    | { type: 'round.started'; taskId: string; roundId: string; roundNumber: number; inputType: AgentRound['inputType']; modelCallId?: string }
    | {
        type: 'round.answer';
        taskId: string;
        roundId: string;
        text: string;
        modelCallId?: string;
        purpose?: ModelCallPurpose;
        /**
         * 这次回答所属的目标版本。目标在模型生成期间被修订时，迟到回答
         * 仍要留下它实际依据的版本，不能按“当前版本”补写。
         */
        goalVersion?: number;
      }
    | { type: 'round.delta'; taskId: string; roundId: string; streamId?: string; modelCallId?: string; text?: string; reasoning?: string; reset?: boolean; mode?: 'snapshot' | 'delta'; providerId?: string; modelId?: string; purpose?: ModelCallPurpose }
    /**
     * 并行参与本轮提问的成员（主导之外的模型 / CLI / 网页通道）。
     *
     * 为什么要单独的收口事件：`round.delta` 只说明「有字来了」，说不出这个成员
     * 是还在跑、已经答完、还是限流失败；而工作台要给每个模型一张卡片，卡片的
     * 终态（Completed / Failed / Interrupted）必须有来源。delta 仍复用
     * `round.delta` + `participantId`，这里只记生命周期与最终全文。
     *
     * 一个成员一个 `memberId`，与 `participantId` 同源。主导也用这个事件报
     * 「开始了」和「失败了」，但它的成功不在这里收口——那由 `round.answer`
     * 表示「本轮计划来自谁」，两处都写会把同一次回答说两遍。
     */
    | {
        type: 'round.peer';
        taskId: string;
        roundId: string;
        memberId: string;
        label: string;
        status: 'started' | 'answered' | 'failed' | 'cancelled';
        text?: string;
        /**
         * 模型返回的推理内容。方案评审的成员用同一种卡片展示，所以要能带上
         * 「它是怎么想的」，而不是只给一段结论。
         */
        reasoning?: string;
        error?: string;
        durationMs?: number;
        providerId?: string;
        modelId?: string;
        usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number } | null;
        /** 同一轮内区分目标理解与计划生成；旧事件没有此字段。 */
        purpose?: ModelCallPurpose;
      }
    | { type: 'plan.ready'; taskId: string; roundId: string; plan: PlanPreview }
    | {
        type: 'plan.invalid';
        taskId: string;
        roundId: string;
        error: string;
        /**
         * 为什么不能用这份回答。旧事件没有此字段；`truncated` 表示模型已经
         * 开始写协议块但输出中途结束，不能当成普通计划不合规展示。
         */
        cause?: 'protocol_missing' | 'truncated' | 'invalid' | 'conflict';
      }
    | { type: 'clarification.required'; taskId: string; roundId: string; questions: string[] }
    | {
        type: 'step.preparing';
        taskId: string;
        roundId: string;
        stepId: string;
        /** 工具调用的稳定身份；计划驱动时等于 stepId。 */
        callId: string;
        tool: string;
        args?: Record<string, unknown>;
      }
    | {
        type: 'step.started';
        taskId: string;
        stepId: string;
        /** V2.1：归属轮次。执行期由主进程按 step.preparing 补，旧事件没有。 */
        roundId?: string;
        tool: string;
        callId?: string;
        /** 这一步的真实参数；界面不用等结果就能显示「改哪个文件/跑什么命令」。 */
        args?: Record<string, unknown>;
      }
    /**
     * 逐次审批：某一步马上就要执行，等用户点头。
     *
     * 与 `plan.ready` 的区别是「批准整份计划」与「批准这一次调用」——
     * 前者不知道上下文会变成什么样，后者知道前几步真跑出了什么结果。
     */
    | {
        type: 'step.approval';
        taskId: string;
        stepId: string;
        tool: string;
        /** 第几步 / 共几步，界面用它显示进度。 */
        index: number;
        total: number;
        /** 参数预览（截断后），用户要看着参数点头，而不是看一句描述。 */
        argsPreview: string;
        risk: 'read' | 'write' | 'danger';
        /**
         * 展开后的最终有效参数：CLI 类型、实际权限模式、真实工作目录、
         * 是否允许改文件、是否高风险、启动 argv（已脱敏）。
         * 老事件没有这个字段，界面要能容忍缺省。
         */
        effective?: EffectiveExecution;
        /** 到期时间：到点没答复按拒绝处理。 */
        expiresAt: number;
      }
    /**
     * 执行中提问：模型跑到一半发现必须由用户决定（用哪个目录、要不要覆盖、
     * 两个方案选哪个）。与 `clarification.required` 的区别是它发生在执行中。
     */
    | {
        type: 'step.question';
        taskId: string;
        stepId: string;
        tool: string;
        question: string;
        options?: string[];
        allowFreeText?: boolean;
        expiresAt: number;
      }
    | { type: 'step.question-resolved'; taskId: string; stepId: string; answered: boolean; reason?: string }
    /** 结果回执，让界面上那条待确认的卡片能收起来。 */
    | {
        type: 'step.approval-resolved';
        taskId: string;
        stepId: string;
        approved: boolean;
        reason?: string;
      }
    | {
        type: 'step.completed';
        taskId: string;
        stepId: string;
        /** V2.1：与 `step.preparing` 同一个 callId / roundId，三阶段才能聚成一张卡。 */
        roundId?: string;
        callId?: string;
        tool: string;
        result: unknown;
        /** 本步耗时；老事件没有这个字段。 */
        durationMs?: number;
      }
    /**
     * 检查点续跑（M2-2）：这一步本轮没有执行，因为上一轮已按同一份已批准计划
     * 跑成功、且副作用账本核对得过。它必须单独成事件——续跑与「跳过未做」在
     * 报告里都是 skipped，只看报告分不出来，界面也不能把复用的步骤画成没执行。
     */
    | {
        type: 'step.reused';
        taskId: string;
        stepId: string;
        roundId?: string;
        tool: string;
        /** 依据哪个检查点判定「这步已经做过」。 */
        checkpointId?: string;
        /** 上一次真正执行这一步的时间。 */
        executedAt: number;
      }
    | {
        type: 'step.failed';
        taskId: string;
        stepId: string;
        roundId?: string;
        callId?: string;
        tool: string;
        error: string;
        /**
         * 失败命令仍可能带真实输出和退出码。执行结论以 error 为准，
         * result 只作为可核对证据，不能因为失败就把 stdout/stderr 丢掉。
         */
        result?: unknown;
        args?: Record<string, unknown>;
        /** 本步耗时；审批被拒时没有执行，通常为 0。 */
        durationMs?: number;
      }
    | { type: 'report.ready'; taskId: string; roundId: string; report: ExecutionReport }
    /** V2.1：执行之后由独立评审给出的结论。修复仍需用户重新批准计划。 */
    /**
     * 审核请求：实际交给审核者的证据包摘要。
     *
     * 只记「问了什么、给了哪些证据、包有多大、来源是谁」；审核结论仍以
     * `review.ready` 为准。请求来源与实际后台不一致时，两处都要能读出来。
     */
    | {
        type: 'review.requested';
        taskId: string;
        roundId: string;
        stage: import('./cycle-decision').GceCycleStage;
        trigger: 'PLANNED_REVIEW';
        requestedSource: 'rules' | 'model' | 'mcp';
        question: string;
        evidenceRefs: string[];
        packetHash: string;
        packetChars: number;
      }
    | {
        type: 'review.ready';
        taskId: string;
        roundId: string;
        reviewer: string;
        backend: 'model' | 'rules';
        /** 审核实际走到哪一步；与「有没有发现问题」分开。 */
        reviewStatus?: 'completed' | 'not_required' | 'source_unavailable' | 'call_failed' | 'no_valid_conclusion';
        reviewRequired?: boolean;
        requiredMissing?: boolean;
        contradiction?: boolean;
        verdict: string;
        /** 模型/规则原文；有 issueDetails 时界面优先展示结构化问题。 */
        rawVerdict?: string;
        issues: string[];
        issueDetails?: ReviewIssueDetail[];
        needsFix: boolean;
        /**
         * 这次模型审核调了没有、依据是什么（ADR 0012）。
         * 「没审」和「审了说没问题」是两种事实，界面与复盘都要分得开（AGENTS.md §8）。
         */
        modelReview?: { model: boolean; reason: string; factors: string[] };
        /** 原策略要求模型审核但本轮被单模型配置关闭；界面不得显示为已审核。 */
        modelReviewRequired?: boolean;
        /** 跳过模型审核时的完整说明：必须点明五项不得关闭的检查仍然执行。 */
        reviewSkippedReason?: string;
      }
    /**
     * 评审问题的处理决定（V3 U3 闭环）。
     *
     * 权威写在事件里：投影从 `review.ready` + 本事件重建 disposition，
     * 不改写历史上的 `issueDetails`。拒绝/暂缓必须带 reason。
     */
    | {
        type: 'review.disposition';
        taskId: string;
        /** 对应那次 `review.ready` 的 roundId；缺失时按 issueId 全局匹配。 */
        roundId?: string;
        issueId: string;
        disposition: 'accepted' | 'rejected' | 'deferred' | 'pending';
        reason: string;
        /** 采纳后进入的修正轮（若已创建）。 */
        repairRoundId?: string;
      }
    /** V2.1 D-03：计划生成后、审批前的方案评审辩论。 */
    | { type: 'plan.debated'; taskId: string; roundId: string; planId: string; debate: PlanDebate }
    /**
     * 方案评审进行中的心跳。辩论最长静默三分钟，没有它界面和卡死没有区别。
     * 审批仍只看 `plan.debated` + 任务状态；这里的 `done` 只表示等待结束。
     */
    | {
        type: 'plan.review.progress';
        taskId: string;
        roundId: string;
        planId: string;
        state: 'started' | 'waiting' | 'done';
        topics: number;
        /** 辩题原文。旧事件只有数量，缺失时界面按数量显示。 */
        topicTexts?: string[];
        /** 与 topicTexts 一一对应的决策目标；旧事件没有。 */
        topicGoals?: string[];
        /** 需要对什么表达立场；旧事件没有。 */
        expressTarget?: string;
        /** 表态要产出什么判断；旧事件没有。 */
        expressGoal?: string;
        /**
         * 主导模型五段原文。五段一出就带上，不必等辩完；旧心跳没有。
         * 后续心跳若不带此字段，投影必须保留已有值，不能被空覆盖。
         */
        leadSummary?: string;
        /** 为什么开这场评审；旧事件没有。 */
        reason?: string;
        /** 实际已完成的轮次；等待中通常还没有。 */
        rounds?: number;
        /** 本次最多允许几轮；实际按分歧收敛决定。 */
        maxRounds?: number;
        /** 轮次规则或结束原因；旧事件没有。 */
        roundsReason?: string;
        elapsedMs: number;
        message: string;
      }
    /**
     * 方案评审轮间桥接：先画出「对什么质疑 / 对什么回应」，再开下一轮。
     * 只报「还有 N 条争议」不够；targets 带双方主张原文与判定理由。
     */
    | {
        type: 'plan.review.bridge';
        taskId: string;
        roundId: string;
        planId: string;
        action: 'continue' | 'stop';
        fromRound: number;
        fromPhase: 'analysis' | 'challenge' | 'response';
        fromPhaseLabel: string;
        nextPhase?: 'challenge' | 'response';
        nextPhaseLabel?: string;
        message: string;
        targets: Array<{
          left: string;
          right: string;
          reason: string;
          agents: [string, string];
        }>;
      }
    /**
     * 执行前桥接：审批通过后、工具开动前，先画出将执行的步骤依据。
     */
    | {
        type: 'execution.bridge';
        taskId: string;
        roundId: string;
        planId: string;
        message: string;
        steps: Array<{
          index: number;
          tool: string;
          description: string;
          target?: string;
        }>;
      }
    | { type: 'report.sent'; taskId: string; roundId: string }
    | {
        type: 'task.completed';
        taskId: string;
        summary?: string;
        /** FV-01：执行结束时的验收结论；老事件没有该字段。 */
        acceptance?: import('./acceptance').AcceptanceConclusion;
      }
    | { type: 'task.failed'; taskId: string; error: string }
    | { type: 'task.cancelled'; taskId: string }
    /**
     * Emitted on delete, so a list built from events drops the row too.
     *
     * `cleanup` 记录这次删除顺带回收了哪些附属实体。它是删除之后唯一的观测落点：
     * 任务自己的事件已随删除一起清掉，再发一条带 taskId 的事件只会留下没人认领的孤儿。
     */
    | { type: 'task.deleted'; taskId: string; at?: number; cleanup?: TaskCleanup }
    /**
     * 超限暂停（M3-3）：门禁拦下「再开一轮」并把任务放进可恢复的 `budget_exhausted`。
     * 这条事件是「任务为什么停在这里」的落点——不能只改状态不发声，
     * 否则活动流里看不到停手原因，用户只能猜。
     */
    | {
        type: 'task.budget.exhausted';
        taskId: string;
        /** `canOpenRound().reason`，形如「轮数 20/20」。 */
        reason: string;
        budget: TaskBudget | null;
        /** 叫 `budgetUsage` 而不是 `usage`：后者在成员事件里是 token 用量，同名会让事件归约把两类事件混为一类。 */
        budgetUsage: { rounds: number; modelCalls: number | null; tokens: number | null };
      }
    /**
     * 预算变更（M3-3）：用户追加轮数/模型调用/tokens 上限，或超限暂停后选择收口。
     * 只增不减由 `extendTaskBudget` 保证，这里记的是变更后的实际生效值与来源，
     * 供详情核对「加完预算之后门禁确实放行了」而不是只发了条提示。
     */
    | {
        type: 'task.budget.updated';
        taskId: string;
        budget: TaskBudget;
        /** 变更前的预算（老任务没有 budget 字段时为 null，不拿默认值冒充）。 */
        previous: TaskBudget | null;
        /** 谁改的：用户从界面追加、模型建议、还是超限暂停后的收口决定。 */
        source: 'user' | 'model' | 'resume';
        /** 变更后立刻重算的门禁结果：追加预算必须能看见「现在还能不能开一轮」。 */
        gate: { ok: boolean; reason: string; blockedBy: import('./task-budget').BudgetDimension[] };
      }
    /**
     * 用户要求换手段再来一轮（M3-4b）：这一轮不是模型判出来的，是人要的。
     *
     * 记 `instruction` 原文与 `means`（上一轮真实用过的做法清单）：这两样就是发给模型的
     * 那段计划请求的内容，落库后事后能核对「用户说的那条指令到底进没进下一轮」，
     * 而不是只在界面上闪一下。`gate` 记开轮时的预算读数，与 M3-3 同一个单一读点。
     */
    | {
        type: 'task.round.user_continue';
        taskId: string;
        roundId: string;
        /** 开这一轮之前任务停在哪：现在只有待确认的交付可以要求再来一轮。 */
        fromStatus: AgentTask['status'];
        instruction: string;
        means: string[];
        gate: { ok: boolean; reason: string };
      }
    /**
     * 自动续轮被关掉之后停在轮次开始前（V4 P1 M3-4c）。
     *
     * 判定已经给出「要开下一轮」，但没有真的开——这条记录的就是「停」这个动作本身。
     * 没有它，事后只看得到轮数不涨，看不出是被设置停住的还是循环卡死了。
     * `purpose`/`reason` 沿用判定原话，与 `cycle.decision.created` 同一个口径。
     */
    | {
        type: 'task.round.await_user';
        taskId: string;
        purpose: string;
        reason: string;
        gate: { ok: boolean; reason: string };
      }
    /**
     * 无人值守开关变更（V4 P1 M3-4c）：谁改的、改成什么、当前判定是什么。
     * 与预算同类：改设置必须留痕，否则「这一轮为什么没自己开」只能靠猜。
     */
    | {
        type: 'task.auto_continue.updated';
        taskId: string;
        autoContinue: boolean;
        /** 变更前的生效值（老任务没写过这个字段时按默认「自动续轮」计）。 */
        previous: boolean;
        source: 'user';
      }
    /**
     * 异常把任务停在**可恢复**的那一侧（V4 P1 M3-4d）。
     *
     * 原来错在哪：旧执行轮的六条 `.catch(this.fail)` 把所有异常一律写成终态 `failed`，
     * 「模型连续 120 秒没有输出」「请求超时」这类通道故障因此和「任务做错了」共用一个下场——
     * 而 `failed` 没有出边，用户换好网络也只能重新提问。真机留证见
     * `acceptance/v4-p1-m3-3-20261128`：用户正在取消（`cancelling`）时一条「请求超时」把任务判成了失败。
     * 这条事件是「它自己停下来的那些次」的落点：分类、原文、实际落点、怎么回来，一次记全。
     */
    | {
        type: 'task.fault.stopped';
        taskId: string;
        roundId?: string;
        kind: import('./task-fault').FaultKind;
        /** 原始错误文本（截断）：只留分类名，用户看不出是网络还是模型。 */
        error: string;
        /** 实际落点：`interrupted` / `blocked` / `cancelled` / `paused` / `failed`。 */
        landedStatus: AgentTask['status'];
        headline: string;
        howBack: string;
      }
    /**
     * GDC：循环阶段快照（派生决策的可观测落点，不是第二套状态库）。
     * 权威仍是既有 plan/report/review/task 事件；本事件记录协调结论便于 UI/恢复对账。
     */
    | {
        type: 'cycle.snapshot';
        taskId: string;
        cycleId: string;
        cycleNumber: number;
        currentStage: string;
        conclusionType: string;
        nextAction: string;
        debateSkipped: boolean;
        decision: 'complete' | 'repair' | 'fail_budget' | 'fail_delivery' | 'observe';
        budget: { roundCount: number; maxIterations: number; nearLimit: boolean };
      }
    /** GDC：目标符合度评估快照。 */
    | {
        type: 'goal.fit';
        taskId: string;
        /** 旧读模型字段；GCE 扩展字段为可选，不新增第二套 goal.fit 事件。 */
        fit: 'pending' | 'met' | 'gap' | 'unknown';
        notes: string[];
        goalVersion?: number;
        criteria?: Array<{
          criterionId: string;
          status: string;
          description?: string;
          priority?: 'MUST' | 'SHOULD' | 'NICE';
          evidenceRefs?: string[];
        }>;
        /** GCE 新口径；旧读模型只看 fit。 */
        gceFit?: import('./goal-contract').GoalContractFit;
        met?: number;
        partial?: number;
        unmet?: number;
        unverified?: number;
        waived?: number;
        evidenceCompleteness?: number;
        blockingRisks?: string[];
      }
    /**
     * 执行前的目标理解：本轮选定的模型在首次调用工具前，用一句话目标、
     * 交付物、验收标准和待确认事项说明它理解的任务；后续验收引用这些标准。
     */
    | {
        type: 'goal.understanding.created';
        taskId: string;
        roundId?: string;
        goal: string;
        deliverables: string[];
        acceptance: string[];
        pending: string[];
        /** 这次理解针对的目标版本与那句话；用于多轮去重。 */
        goalVersion?: number;
        question?: string;
      }
    /** GCE：目标契约创建/更新。正文只用于恢复；旧 UI 继续读 goal.fit 派生视图。 */
    | {
        type: 'goal.contract.updated';
        taskId: string;
        contract: import('./goal-contract').GoalContract;
      }
    /** GCE：恢复时发现目标契约过期；旧契约不得继续显示为当前目标。 */
    | {
        type: 'goal.contract.stale';
        taskId: string;
        goalId: string;
        goalVersion: number;
        reasons: string[];
      }
    /**
     * V4 M1-3：重大目标变更停在「等用户确认影响面」这一步（P0-03 只发了一行日志，
     * 用户在界面上看不到到底会牵动哪些任务）。确认前不抬版本、不改任务，
     * 所以这条事件是待办的唯一凭据：重进任务还要能把卡片的原话端出来。
     */
    | {
        type: 'goal.revision.pending';
        taskId: string;
        goalId: string;
        /** 当前版本与确认后要抬到的版本，卡片上要写清楚不是悄悄改。 */
        fromVersion: number;
        nextVersion: number;
        /** 为什么算重大变更（如「删除了 2 条成功标准」）。 */
        reason: string;
        /** 确认后会生效的成功标准原文。 */
        nextCriteria: string[];
        impactedTaskIds: string[];
        /** 受影响子任务的快照；只写事件当时真的知道的标题与状态。 */
        impactedTasks: { workTaskId: string; title: string; status: string }[];
        /** 不受影响、可继承成果的子任务数。 */
        inheritedCount: number;
        /**
         * V4 M1-2：确认后会一起抬版本的本目标全部任务（事件当时的快照）。
         * 目标实体化后一次修订不再只动一条任务，卡片要能说清还有谁被带着走。
         */
        goalTasks?: { taskId: string; title: string; status: string }[];
        at: number;
      }

    /** GCE：真实阶段入口发出的阶段事件；不从旧事件反推。 */
    | {
        type: 'cycle.stage.started' | 'cycle.stage.completed' | 'cycle.stage.skipped';
        taskId: string;
        workId: string;
        cycleId: string;
        stage: import('./cycle-decision').GceCycleStage;
        reason?: string;
        artifactRefs?: string[];
      }
    /**
     * 长任务可重入：一次阶段转移的持久记录。
     *
     * 影子记录：不改变原有调度；`cycle.stage.*` 仍照旧写。投影有记录时用记录，
     * 没有时按旧阶段事件派生。`record.transitionId` 由输入内容派生，重放去重。
     */
    | {
        type: 'stage.transition.recorded';
        taskId: string;
        workId: string;
        cycleId: string;
        record: import('./reentrant-stage').StageTransitionRecord;
      }
    /**
     * 模型提出阶段调整，应用校验后的决定。
     *
     * 建议只含阶段、理由与证据引用；`accepted` 与拒绝原因由应用写，模型不能
     * 自行切换阶段、回填终态或伪造执行结果。
     */
    /**
     * 本条来源能不能在同一轮内切换阶段。
     *
     * 应用执行与 CLI 应用桥接有可观测的工具边界；CLI 源端独立执行没有可靠的
     * 暂停/交接点，只能按轮次边界切换。界面与诊断读这一条，不靠猜。
     */
    | {
        type: 'stage.switch.capability';
        taskId: string;
        roundId?: string;
        sourceType: string;
        executionPath: 'native' | 'bridge' | 'provider';
        sameRound: boolean;
        reason: string;
      }
    /**
     * 恢复执行：重启或中断后按已记录事件重建阶段，并从同一来源继续。
     * 只记重建事实与证据版本，不把历史阶段重放成新动作。
     */
    | {
        type: 'stage.recovered';
        taskId: string;
        roundId?: string;
        previousStage: import('./reentrant-stage').ReentrantStage | null;
        goalVersion?: number;
        planVersion?: string;
        evidenceVersion?: string;
        transitionCount: number;
        note: string;
      }
    | {
        type: 'stage.proposal.decided';
        taskId: string;
        roundId?: string;
        proposal: import('./reentrant-stage').StageProposal;
        accepted: boolean;
        message: string;
        code?: import('./reentrant-stage').StageProposalRejectionCode;
        from?: import('./reentrant-stage').ReentrantStage | null;
        trigger?: 'MODEL_PROPOSAL';
      }
    /** GCE：本轮实际决策（不是建议），供重放与详情核对。 */
    | {
        type: 'cycle.decision.created';
        taskId: string;
        workId: string;
        cycleId: string;
        roundId: string;
        /** 与纯函数的判定同一套枚举，不再在事件里另列一份。 */
        decisionType: import('./cycle-decision').CycleDecisionType;
        reason: string;
        evidenceRefs: string[];
        /** 判定落点：这条决策实际让 orchestrator 做什么，与事件标签必须同源。 */
        nextAction: import('./cycle-decision').CycleNextAction;
        /** 是否停在人这里（WAIT_USER/CLARIFY_GOAL/CHANGE_PROPOSED）。 */
        requiresUser: boolean;
        targetStage: import('./cycle-decision').GceCycleStage;
        /** 判定依据：诊断结论与无进展计数，供「为什么是这一步」核对。 */
        diagnosis: import('./cycle-decision').CycleDiagnosis;
        progress: import('./cycle-decision').CycleProgress;
        /** 空转判定的原因分类（M3-2）：重复调用 / 缺上下文 / 缺权限 / 需换工具；没命中就是 null。 */
        noProgressCause: import('./cycle-decision').CycleNoProgressCause | null;
        /** 目标层证据：fit 与风险，缺契约时为 null，不伪造。 */
        goalFit: { fit: string; met: number; unmet: number; unverified: number; blockingRisks: string[] } | null;
        /**
         * 预算层证据：判定用的是哪一侧的数；拿不到就记 null，不用 0 冒充。
         * `exceeded` 直接抄 `budgetStateOf().exceeded`——事件只转述核算结果，
         * 不能在事件里再算一遍，否则「单点记账」又是一句空话。
         * `unknowns` 记有上限但记不了账的维度（现网 token 通道不回报就是常态）。
         */
        budget: {
          atMaxRounds: boolean;
          exceeded: import('./task-budget').BudgetDimension[];
          unknowns: import('./task-budget').BudgetDimension[];
          roundUsed: number | null;
          roundLimit: number | null;
          /** `canOpenRound().reason`，形如「轮数 20/20，模型调用 9/4」。 */
          note?: string;
        };
      }
    /** TDL：单个 L2 子任务的独立循环快照（分析→设计→实现→审核）。 */
    | {
        type: 'cycle.subtask.snapshot';
        taskId: string;
        workId: string;
        workTaskId: string;
        cycleId: string;
        cycle: import('./subtask-cycle').SubtaskCycleView;
      }
    /** TDL：跨子任务写冲突（主任务集成时必须可见）。 */
    | {
        type: 'cycle.subtask.conflict';
        taskId: string;
        conflicts: import('./subtask-cycle').SubtaskConflict[];
      }
    /** DMOCA：本阶段参与决策（选人/角色/跳过辩论与模型审核的理由）。 */
    | {
        type: 'model.participation.selected';
        taskId: string;
        /** 决策自身的 id：事件与决策一一对应，回放时不再靠时间戳拼。 */
        decisionId: string;
        workTaskId?: string;
        cycleId?: string;
        stage: string;
        risk: 'L0' | 'L1' | 'L2' | 'L3';
        participants: Array<{
          participantId: string;
          roles: string[];
          /** ECO 门禁摘掉的正式角色；有值表示此人只能旁听/辅助分析。 */
          blockedRoles?: string[];
          reason: string;
        }>;
        excluded: Array<{ participantId: string; reason: string }>;
        debate: 'skip' | 'on_demand' | 'required';
        modelReview: 'skip' | 'on_demand' | 'required';
        /** 允许追加的模型数：预算边界，UI 需要它解释「为什么不再问」。 */
        maxExtraModels: number;
        reasons: string[];
        userPinned: boolean;
        ecoGate?: {
          sufficiency: 'sufficient' | 'partial' | 'insufficient' | 'stale';
          formalRolesBlocked: boolean;
          reason: string;
          /** 逐人的角色限制；界面据此区分「旁听 / 辅助分析 / 正式审核」。 */
          restrictions?: Array<{
            participantId: string;
            blockedRoles: string[];
            allowedRoles: string[];
            reason: string;
          }>;
          /** 门禁依据的工程上下文版本。 */
          contextVersion?: number;
        };
      }
    /** ECO：工程上下文包已准备（充分度与版本可审计）。 */
    | {
        type: 'eco.context.prepared';
        taskId: string;
        package: import('./eco').EngineeringContextPackage;
      }
    /** ECO：模型请求补充工程上下文。 */
    | {
        type: 'eco.context.requested';
        taskId: string;
        request: import('./eco').ContextRequest;
      }
    /** ECO：已有上下文包因代码/目标变化而失效（不是「重新准备」，是「旧的作废」）。 */
    | {
        type: 'eco.context.invalidated';
        taskId: string;
        contextPackageId: string;
        contextVersion: number;
        reason: string;
      }
    /** Workflow：固定流程提交执行（无模型规划），跳过与串行化说明都记在这里。 */
    | {
        type: 'workflow.run';
        taskId: string;
        workflowId: string;
        title: string;
        stepCount: number;
        skipped: Array<{ nodeId: string; reason: string }>;
        notes: string[];
        requiresApproval: boolean;
      }
    /** 版本链核对（Goal → WorkTask → ECO → 贡献 → 决策）：恢复/继承前的权威判定。 */
    | {
        type: 'version.consistency';
        taskId: string;
        consistent: boolean;
        issues: Array<{ layer: string; id: string; reason: string }>;
        inheritable: string[];
        expired: string[];
        requiresReplan: boolean;
        requiresContextRefresh: boolean;
        notes: string[];
        /** P0-1：每层比对值取自任务记录还是事件流，避免「自己跟自己比」。 */
        sources?: import('./version-consistency').ResumeVersionSources;
        /** P0-2：本次核对是否真的触发了重规划门禁，而不是只写进提示词。 */
        actedOnReplan?: boolean;
      }
    /** DMOCA：正式决策引用了哪一版贡献（贡献版本被钉住，可追溯）。 */
    | {
        type: 'model.decision.snapshot';
        taskId: string;
        cycleId?: string;
        snapshot: import('./dmoca').DecisionSnapshotView;
      }
    /** TDL：分解图首次建立。 */
    | {
        type: 'work.breakdown.created';
        taskId: string;
        workId: string;
        title: string;
      }
    /** TDL：子任务创建或字段更新。 */
    | {
        type: 'work.task.upserted';
        taskId: string;
        workId: string;
        task: import('./task-decomposition').WorkTask;
      }
    /** TDL：子任务状态迁移。 */
    | {
        type: 'work.task.status';
        taskId: string;
        workId: string;
        workTaskId: string;
        status: import('./task-decomposition').WorkTaskStatus;
        expectedRevision: number;
        evidence?: import('./task-decomposition').WorkTaskEvidence[];
        blockedReason?: string;
      }
    /** TDL：子任务阻塞。 */
    | {
        type: 'work.task.blocked';
        taskId: string;
        workId: string;
        workTaskId: string;
        expectedRevision: number;
        reason: string;
      }
    /** TDL：子任务验收通过。 */
    | {
        type: 'work.task.accepted';
        taskId: string;
        workId: string;
        workTaskId: string;
        expectedRevision: number;
        evidence: import('./task-decomposition').WorkTaskEvidence[];
      }
    /** TDL：局部重规划。 */
    | {
        type: 'work.breakdown.replanned';
        taskId: string;
        workId: string;
        impactedIds: string[];
      }
    | { type: 'log'; taskId?: string; level: 'info' | 'warn' | 'error'; message: string }
    /**
     * CLI 源端执行事件（ADR 0021）。
     *
     * CLI 自己跑工具循环，应用不回调、不代理工具；这些事件是应用能观测到的
     * **全部**事实边界：进程、输出、源真的回报了的工具调用/结果、会话 id、
     * 工作区 diff、退出。拿不到的类型不生成，界面显示「未提供」。
     *
     * 事件不携带授权：任务级授权在 `CliDelegation`；这里不给模型填任何字段。
     */
    | {
        type: 'cli.process.start';
        taskId: string;
        roundId?: string;
        attemptId: string;
        cliId: string;
        version: string | null;
        /** 已脱敏的启动参数；不包含环境变量值。 */
        argv: string[];
        cwd: string;
        permissionPreset: CliPermissionPreset;
      }
    | {
        type: 'cli.output';
        taskId: string;
        roundId?: string;
        attemptId: string;
        stream: 'stdout' | 'stderr';
        text: string;
      }
    | {
        type: 'cli.tool.call';
        taskId: string;
        roundId?: string;
        attemptId: string;
        toolCallId: string;
        name: string;
        input?: Record<string, unknown>;
      }
    | {
        type: 'cli.tool.result';
        taskId: string;
        roundId?: string;
        attemptId: string;
        toolCallId: string;
        name: string;
        isError: boolean;
        output?: string;
        workspaceChangedPaths?: string[];
      }
    | {
        type: 'cli.session';
        taskId: string;
        roundId?: string;
        attemptId: string;
        sessionId: string;
        resumed: boolean;
      }
    | {
        type: 'cli.workspace.changed';
        taskId: string;
        roundId?: string;
        attemptId: string;
        paths: string[];
        removedPaths?: string[];
      }
    | {
        type: 'cli.evidence';
        taskId: string;
        roundId?: string;
        attemptId: string;
        exitCode: number | null;
        signal: string | null;
        timedOut: boolean;
        cancelled: boolean;
        changedPaths: string[];
        removedPaths?: string[];
        stdoutTail: string;
        stderrTail: string;
      }
    | {
        type: 'cli.process.exit';
        taskId: string;
        roundId?: string;
        attemptId: string;
        exitCode: number | null;
        signal: string | null;
        timedOut: boolean;
        cancelled: boolean;
        durationMs: number;
      }
    /**
     * 上下文压缩/恢复事件。owner 可以是 AgentTask，也可以是 Conversation；
     * 事件只带 checkpointId 与预览，完整来源在检查点文件。
     */
    | {
        type: 'context.event';
        taskId?: string;
        conversationId?: string;
        event: ContextEventType;
        context: ContextEventPayload;
      }
    /** P0-4：暂停/取消检查点，带足以在恢复前核对的任务状态。 */
    | {
        type: 'context.checkpoint.paused';
        taskId: string;
        reason: 'pause' | 'cancel';
        goalVersion: number;
        taskRevision: number;
        needsReconciliation: number;
        /**
         * 检查点提交成功时带完整 Journal 指针三要素。任务字段丢了也能靠
         * 这条事件重建指针（M2-1），所以 contextId/checkpointId 必须成对出现。
         */
        checkpointId?: string;
        contextId?: string;
        activeRunId?: string;
        /** 没有检查点能力（测试宿主）时如实写明，不假装已落盘。 */
        unavailableReason?: string;
        /** 快照差属于哪一轮；恢复对账时不能把后续轮次的空快照套到旧轮上。 */
        roundId?: string;
        /**
         * 本轮开始到暂停时的真实工作区差集（来自应用自己的快照，不是模型自述）。
         * 恢复时用它核对没有路径记录的在途调用：差集为空＝没有发生写入。
         */
        roundChangedPaths?: string[];
      }
  );

export type DeepSeekEvent =
  | { type: 'status'; status: DeepSeekStatus }
  | { type: 'send.failed'; requestId: string; reason: string };

export interface DeepSeekStatus {
  url: string;
  pageReady: boolean;
  loggedIn: boolean;
  hasInput: boolean;
  hasSendButton: boolean;
  generating: boolean;
  messageCount: number;
  /** 站点说这条会话的上下文已满（见 `ChannelStatus.contextFull`）。 */
  contextFull?: boolean;
  detail?: string;
  diagnostics?: PageDiagnostics;
}

/**
 * What the probe actually saw, in enough detail to debug a selector failure
 * without a debugger.
 *
 * The selectors are guesses about someone else's markup. When they stop
 * matching, the only useful output is "which candidate matched, how many times,
 * and how much text was found" — a bare "页面异常" cannot be acted on.
 */
export interface PageDiagnostics {
  probeVersion: string;
  /** Hit count per selector, so a dead selector is visibly zero. */
  selectorHits: Record<string, number>;
  /** Which selector (or structural fallback) won for each role. */
  chosen: Record<string, string>;
  composerChars: number;
  conversationChars: number;
}

export interface DeepSeekDiagnostics {
  probeVersion: string;
  /**
   * Which channel was read.
   *
   * The panel can diagnose any channel, not just the one in the pane, so the
   * reply has to say which page these numbers came from — otherwise the header
   * can name Gemini while the numbers are ChatGPT's.
   */
  sourceId?: string;
  url: string;
  title: string;
  status: DeepSeekStatus;
  selectors: Record<string, string[]>;
  /**
   * Where the native page view actually is.
   *
   * The page is a `WebContentsView` laid over the window, not an element, so
   * nothing in the app's DOM can report this — which is exactly how it ended up
   * painted on top of the app's own column without anything noticing. These are
   * the numbers the main process passed to `setBounds`, i.e. the truth.
   */
  view: { x: number; y: number; width: number; height: number } | null;
  /** True while a divider drag has the view parked outside the window. */
  dragging: boolean;
  probe: {
    hasInput: boolean;
    inputKind: string;
    hasSendButton: boolean;
    generating: boolean;
    messageCount: number;
    /**
     * Characters sitting in the composer.
     *
     * Load bearing for the verdict, not decoration: Gemini only renders its
     * send button once there is something to send, so "no send button" on an
     * empty composer is the normal state of a perfectly working page.
     */
    composerChars: number;
    lastTextPreview: string;
    selectorHits: Record<string, number>;
    chosen: Record<string, string>;
  };
}

/** Width of the pane reserved for the embedded page, in CSS pixels. */
export interface LayoutInfo {
  split: number;
  /**
   * True while the page pane is folded away.
   *
   * `split` alone cannot say it: while folded the right edge still has to
   * reserve the rail, so the number is small but not zero, and a
   * renderer that only compared it to zero would draw a page bar over a pane
   * that is not there.
   */
  collapsed: boolean;
}

/**
 * Which embedded pages exist and which one is on screen.
 *
 * The rail on the right edge renders straight from this, so the list of sources
 * is defined once (shared/sources.ts) instead of being duplicated in the UI.
 *
 * `sources` carries disabled ones too. The rail filters them out, and the
 * settings panel needs the whole list — sending two different lists would mean
 * two chances for them to disagree about which sources exist.
 */
export interface SourcesState {
  sources: PageSource[];
  /**
   * 当前在屏上的网页源；空字符串表示没有网页在屏上（例如网页源全部关闭，
   * 正在看 CLI / 终端）。这个值永远不会指向一个已关闭的网页源。
   */
  activeId: string;
  /**
   * The source the agent plans through, as it is right now.
   *
   * Not `source.planning`: that flag says which source *ships* as the planner,
   * and the user can switch it off. When they do, planning falls to the next
   * enabled source, and a panel that kept drawing the tag on the shipped one
   * would be pointing at a page the app no longer uses.
   */
  planningId: string | null;
  /** True while the active source's view is still being created or loaded. */
  loading: boolean;
  /**
   * When false, enabled sources stay closed at app start and open on demand.
   * Default true so an untouched install still primes every enabled page.
   */
  openOnLaunch: boolean;
  /**
   * Whether any web-source WebContentsView is alive right now.
   *
   * 「启动时打开」关掉后冷启动为 false；点来源栏或提问建起视图后为 true。
   * 顶栏的「页面就绪 / 未登录 / 诊断」只在有页面时有意义。
   */
  webViewsOpen: boolean;
}

/** An edit to one source, from 设置 · 模型. */
export interface SourcePatch {
  /** The address to load. Normalized and allow-list-checked in the main process. */
  url?: string;
  /** Whether the source is part of the app right now. */
  enabled?: boolean;
}

/** A source the user adds in 设置. */
export interface NewSourceInput {
  label: string;
  url: string;
}

/**
 * The name on the row at the bottom of the sidebar.
 *
 * There is no account system and this does not pretend to be one: it is a name
 * the person chose, defaulting to 本机用户, so the bottom of the sidebar has
 * something to say other than "本地工作区". Everything stays on this machine,
 * which is the honest description of what the app actually is.
 *
 * Note what is *not* here: nothing read from the operating system about its
 * owner. See `shared/identity.ts` for why that matters.
 */
export interface Identity {
  name: string;
  /** One character for the avatar square. */
  initial: string;
  /** Platform description — "这台 Mac", not the machine's name. */
  device: string;
}

/**
 * Whether a page has been pulled out into its own window.
 *
 * The main window cannot see a native view, so "the pane looks empty" and "the
 * page is in another window" are the same pixels. This is the fact that tells
 * the two apart, and it is what flips the button between 放大 and 吸附回来.
 */
export interface PageState {
  detachedId: string | null;
  /**
   * True while the pane is folded shut.
   *
   * Separate from `detachedId` on purpose: a folded page is still *here* — the
   * same view, the same viewport, still askable — it is simply not painted. A
   * detached page is somewhere else. Folding one does not detach it, and
   * unfolding must not reload anything.
   */
  collapsed: boolean;
}

/** Where one native page view currently sits, in window coordinates. */
export interface ViewRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Every created view's position, keyed by source id.
 *
 * These views are painted above the DOM, so the app cannot observe them by
 * querying elements — the same blindness that once let a page view sit on top
 * of the app column unnoticed. Anything that needs to prove "the buttons are
 * not covered" or "the parked page really is offscreen" has to ask here.
 */
export type ViewBoundsMap = Record<string, ViewRect>;

// ---------------------------------------------------------------------------
// IPC surface
// ---------------------------------------------------------------------------

export interface CreateTaskInput {
  prompt: string;
  permissionPreset: PermissionPreset;
  workspaceRoot: string;
}

export interface SubmitPromptInput {
  prompt: string;
  permissionPreset: PermissionPreset;
  workspaceRoot?: string;
  /** 任务选定的模型；方案评审只能使用这些模型。 */
  debateAgentIds?: string[];
  /** V4 M1-2：把这条新任务挂到既有目标下（采用该目标当前版本与成功标准）。 */
  goalId?: string;
}

export interface ApprovePlanInput {
  taskId: string;
  roundId: string;
  planId: string;
  approved: true;
}

/** 新建对话设置页能看到的选项。刻意不含 API Key 明文或密文。 */
export interface DebateCandidateView {
  id: string;
  label: string;
  type: 'web' | 'local' | 'cloud';
  available: boolean;
  detail?: string;
  /**
   * CLI 来源：归属上算云端一类（2026-11-15 裁决），但开关与名单独立
   * （`selectedCliAgents` 而不是 `selectedCloudModels`）。
   */
  cli?: boolean;
}

export interface CloudProviderView {
  id: string;
  label: string;
  baseUrl: string;
  models: string[];
  /**
   * 这家网关报过的**全部**模型（未勾选的也在里面）。
   *
   * 「选择模型」拿它当候选：`models` 是这一问实际会用的子集，`catalog` 是
   * 可选的完整清单。旧版没有这个字段，按 `models` 处理。
   */
  catalog?: string[];
  /** 这个服务有哪些模型不能用、为什么。界面照实显示。 */
  note?: string;
  hasKey: boolean;
  /**
   * 模型清单是不是从网关 `/models` 读回来的。
   *
   * `false` 表示现在列出来的还是预设的几条兜底，不是这家真实有哪些模型——
   * 界面据此决定打开时要不要顺手再问一次，也避免把预设当成事实展示。
   */
  modelsDiscovered?: boolean;
  /** 用户加的服务（目录项或自定义端点）：可以整个删掉；内置三条只能清 Key。 */
  custom?: boolean;
}

/**
 * 勾选清单里的一个云端成员。
 *
 * `id` 是 `provider:model`，不是裸模型名：DeepSeek 和 OpenCode Zen 都有
 * `deepseek-v4-flash`，用模型名当 id 会出现两个一模一样的复选框，而且勾一
 * 个等于把两家一起勾上——用户没法只问其中一家。
 */
export interface CloudMemberView {
  id: string;
  /** 带服务名前缀，界面上才分得清是哪一家。 */
  label: string;
  /** 服务级的 Key 配了没有。没配的成员运行时会被 health() 挡掉。 */
  hasKey: boolean;
}

/**
 * 「添加云模型」里可挑的服务。
 *
 * 与 `CloudProviderView` 的区别：那是「已经装上的」，这是「还能装的」。
 * 目录只收 OpenAI 兼容端点，因为本应用的云端 Provider 只会说
 * Chat Completions。
 */
export interface ProviderCatalogView {
  id: string;
  label: string;
  baseUrl: string;
  models: string[];
  note?: string;
  /** 自定义项：端点为空白，必须自己填。 */
  custom?: boolean;
}

export interface ExecutionOptions {
  modes: readonly ExecutionMode[];
  webChannels: Array<{ id: string; label: string }>;
  localModels: string[];
  cloudMembers: CloudMemberView[];
  providers: Array<{ id: string; label: string; type: 'web' | 'local' | 'cloud'; hasKey: boolean }>;
  /** 各云端服务的端点与模型（预设 + 用户覆盖）。 */
  cloudProviders: CloudProviderView[];
  /** 「添加云模型」的候选目录；旧版没有这个字段时按空处理。 */
  providerCatalog?: ProviderCatalogView[];
  /** 辩论用的真实可用成员；health() 判出来的，不是注册表里的名字。 */
  debateCandidates: DebateCandidateView[];
}

/** Phase F 的子任务执行记录。放在 shared 是为了让 renderer 不依赖 main。 */
/** 辩论的界面契约。结构与 main/debate/types.ts 一致，避免 renderer 依赖 main。 */
/** 裁决的界面契约。字段与 main/judge/types.ts 对齐。 */
export interface JudgeVerdictView {
  verdictId: string;
  debateId: string;
  createdAt: number;
  judgeAgentId: string | null;
  /** 实际向裁判模型问了几次；解析失败会重试一次。老记录没有。 */
  judgeAttempts?: number;
  judgeMode?: 'self-review' | 'participant-review' | 'independent-judge' | 'rules-fallback';
  judgeIndependent?: boolean;
  modelIndependence?: boolean;
  judgeProviderId?: string;
  judgeModelId?: string;
  independenceReason?: string;
  /** 题目类型：FACT 必须给结论；CONTEXTUAL 给条件/边界；INSUFFICIENT 才说信息不足。 */
  questionType?: 'FACT' | 'CONTEXTUAL' | 'INSUFFICIENT';
  sharedWith?: string;
  backend: 'model' | 'rules';
  conclusion: string | null;
  undetermined: boolean;
  reason: string;
  disagreement: string;
  evidence: Array<{ messageId: string; agentId: string; score: number; why: string; signals: string[] }>;
  argumentQuality: Array<{ agentId: string; score: number; why: string; responded: boolean }>;
  minorities: Array<{ messageId: string; agentId: string; text: string; why: string }>;
  unresolved: Array<{ question: string; why: string; sourceMessageIds: string[] }>;
  confidence: { level: 'low' | 'medium' | 'high'; why: string };
  sourceMessageIds: string[];
  supportCount: Record<string, number>;
  fallbackReason?: string;
  /** P1 自动质量报告；老记录没有。事实维度只能是 model-assessed/unknown。 */
  quality?: DebateQualityReportView;
  /** P2 Final Judge 决策；不改写结论，只给可审计的最终处理建议。 */
  finalDecision?: FinalDebateDecisionView;
}

export type DebateQualityStatusView =
  | 'supported'
  | 'model-assessed'
  | 'contradicted'
  | 'insufficient'
  | 'unknown';

export interface DebateQualityDimensionView {
  status: DebateQualityStatusView;
  basis: string[];
  evidenceRefs?: string[];
  note?: string;
}

/** P1 质量报告。`passed` 只表示评估流程完整，不表示事实已核验。 */
export interface DebateQualityReportView {
  debateId: string;
  status: 'passed' | 'needs_revision' | 'insufficient_evidence' | 'inconclusive' | 'failed';
  dimensions: {
    factualAccuracy: DebateQualityDimensionView;
    logicalValidity: DebateQualityDimensionView;
    evidenceQuality: DebateQualityDimensionView;
    counterargumentCoverage: DebateQualityDimensionView;
    revisionQuality: DebateQualityDimensionView;
    contradictionDetection: DebateQualityDimensionView;
    uncertaintyCalibration: DebateQualityDimensionView;
    conclusionConsistency: DebateQualityDimensionView;
  };
  unresolvedDisputes: string[];
  criticalIssues: string[];
  recommendedAction:
    | 'accept'
    | 'continue_debate'
    | 'request_evidence'
    | 'independent_review'
    | 'stop_with_uncertainty';
  explanation: string;
  modelAssessed: boolean;
}

/** P2 Final Judge 决策，映射到既有五档结论，不新增第三套结论状态。 */
export interface FinalDebateDecisionView {
  debateId: string;
  /** 复用现有五档结论，不新增第三套结论状态。 */
  verdict: DebateVerdictView['verdict'];
  /** 基于结论与质量报告的处理建议；它是动作，不是事实判断。 */
  action: 'accept' | 'accept_with_caveats' | 'reject' | 'hold';
  conclusion: string | null;
  supportingArguments: string[];
  opposingArguments: string[];
  unresolvedDisputes: string[];
  uncertainty: { level: string; explanation: string };
  reviewSummary: string;
  recommendedFollowUp?: string;
}

export type DebateLeadMode = 'local' | 'web' | 'cloud' | 'hybrid';

/**
 * 协作策略（任务书 4.2）。六个可选值 + 两个只用于读旧记录的名字。
 * 行为在 `main/debate/strategies.ts`，渲染层只需要这个联合类型。
 */
export type DebateStrategyId =
  | 'truth'
  | 'adversarial'
  | 'expert'
  | 'assumption'
  | 'solution'
  | 'discovery'
  | 'standard'
  | 'deep';

export interface DebateConfigInput {
  strategy?: DebateStrategyId;
  maxRounds?: number;
  participants?: string[];
  convergenceStop?: boolean;
  /** 连续两轮没进展就停，默认关闭。 */
  earlyStopOnStall?: boolean;
  /**
   * 预算覆盖（任务书 §10）。主进程的 `normalizeDebateConfig` 一直支持，但渲染层
   * 契约漏了这个字段，UI 之外的调用方传了也会被类型挡掉；三项都可选，不传用
   * 默认值（单次 60s / 并发 3 / 不设整场总时限）。Token 与费用没有数据来源，
   * 契约里也不留这两个字段。
   */
  budget?: {
    stageTimeoutMs?: number;
    totalMs?: number;
    maxConcurrency?: number;
  };
  /** 谁主导这一场：本地 / 网页 / 云端 / 混合（混合会先综合决定采用哪一种）。 */
  leadMode?: DebateLeadMode;
  /** 用户指定的主辩；不传由 planLead 按模式挑。 */
  leadAgentId?: string;
}

export interface DebateLeadView {
  mode: DebateLeadMode;
  agentId: string | null;
  label: string;
  reason: string;
  /** 流程由代码编排，不是模型主持。 */
  drivenBy: 'orchestrator';
}

export interface DebatePlanView {
  reason: string;
  warnings: string[];
  excluded: Array<{ id: string; reason: string }>;
  openingSpeakers: string[];
  debaters: string[];
  webOnly: string[];
  participants: string[];
}

export interface DebateCleanupOutcome {
  cleaned: string[];
  reset: string[];
  failed: Array<{ agentId: string; detail: string }>;
  /** 网页成员回答了但页面没给地址，无法按地址删除，如实列出。 */
  noAddress: string[];
}

export interface DebateMessageView {
  messageId: string;
  roundIndex: number;
  agentId: string;
  role: 'proposer' | 'critic' | 'peer' | 'domain_expert' | 'evidence_reviewer' | 'responder';
  kind: 'position' | 'question' | 'rebuttal' | 'revision';
  text: string;
  targetMessageId?: string;
  /** 只有网页成员有；清理网页侧会话靠它。 */
  threadUrl?: string;
  createdAt: number;
  /** 这一条发言从开始问模型到拿到回答的时间；老辩论记录没有。 */
  startedAt?: number;
  endedAt?: number;
}

/** 一条主张。报告里的「关键主张」读这个。 */
export interface DebateClaimView {
  claimId: string;
  messageId: string;
  agentId: string;
  text: string;
  kind: string;
  kindCue?: string;
  assumptions: string[];
  status: string;
}

export interface DebateRoundView {
  index: number;
  /** 还在等发言的成员；进行中的轮次用它显示「等待 X 发言」。 */
  pending?: string[];
  messages: DebateMessageView[];
  startedAt: number;
  endedAt?: number;
  converged: boolean;
  failures: Array<{ agentId: string; detail: string }>;
  /** 这一轮切出来的主张。老辩论文件没有这个字段。 */
  claims?: DebateClaimView[];
}

/** 证据（Phase 3）。界面用它画证据链：来源、地址、可核验程度。 */
export interface DebateEvidenceView {
  evidenceId: string;
  claimIds: string[];
  kind: string;
  excerpt: string;
  url?: string;
  finalUrl?: string;
  pageTitle?: string;
  sourceId: string;
  roundIndex: number;
  fetchedAt?: number;
  fingerprint: string;
  originKey: string | null;
  verified: 'page-link' | 'reported' | 'unverified';
  independent: boolean;
  duplicateOf?: string;
  assessment: string;
}

export interface DebateDisputeView {
  disputeId: string;
  roundIndex: number;
  claimIds: [string, string];
  agents: [string, string];
  type: string;
  reason: string;
  status: string;
}

export interface DebateRevisionView {
  revisionId: string;
  agentId: string;
  roundIndex: number;
  decision: string | null;
  source: string;
  reason: string;
  before: string;
  after: string;
}

export interface DebateJudgmentView {
  claimId: string;
  claimText: string;
  agentId: string;
  verdict: string;
  rationale: string;
  dimensions: Array<{ dimension: string; outcome: string; rationale: string }>;
  evidenceIds: string[];
}

/** 质量指标（Phase 5）。比率没有分母时是 null，不是 0。 */
export interface DebateMetricsView {
  rounds: number;
  traceability: { judged: number; traceable: number; rate: number | null };
  invalidRounds: { total: number; invalid: number; rate: number | null };
  minority: { count: number; preserved: number; rate: number | null };
  latency: { totalMs: number; averageRoundMs: number | null };
  calls: { messages: number; failures: number };
}

/**
 * 一场辩论的三维结论，界面读这一份（Phase 3）。
 *
 * 三个维度各自带着 outcome 与理由，**没有总分**：逻辑对而证据不足，和
 * 证据强而推理跳步，是两种不同的判断，压成一个数字就再也分不开。
 * `backend: 'rules'` 说明这是本地规则算的，不是模型裁决。
 */
export interface DebateVerdictView {
  verdict:
    | 'supported'
    | 'partially_supported'
    | 'unsupported'
    | 'contradicted'
    | 'insufficient_evidence';
  conclusion: string | null;
  rationale: string;
  /** 被支持的结论来自少数派发言：它赢在证据，不在人数。 */
  minorityWins: boolean;
  minorityReason?: string;
  unresolved: string[];
  dimensions: Array<{
    dimension: 'logic' | 'evidence' | 'counterexample';
    outcome: string;
    rationale: string;
  }>;
  backend: 'rules';
}

export interface DebateView {
  debateId: string;
  conversationId?: string;
  question: string;
  config: {
    strategy: DebateStrategyId;
    /** `null` 表示不设固定轮数，由收敛条件收口。 */
    maxRounds: number | null;
    participants: string[];
    convergenceStop: boolean;
    earlyStopOnStall?: boolean;
    leadMode: DebateLeadMode;
    leadAgentId?: string;
  };
  lead: DebateLeadView;
  plan: DebatePlanView;
  status: 'running' | 'completed' | 'stopped' | 'cancelled';
  rounds: DebateRoundView[];
  /** 正在跑、还没收口的那一轮；界面用它显示「等待谁发言」。 */
  runningRound?: DebateRoundView;
  minorities: DebateMessageView[];
  createdAt: number;
  updatedAt: number;
  stopReason?: string;
  /**
   * 跑完才有的五档结论。`debate:get` 返回的就是落盘的辩论状态，所以这个
   * 字段直接来自那份文件，不需要第二个接口。
   */
  verdict?: DebateVerdictView;
  /** 每条主张的三维判断（Phase 4 报告用）。 */
  judgments?: DebateJudgmentView[];
  /** 证据链（Phase 4 报告用）。 */
  evidence?: DebateEvidenceView[];
  /** 逐轮争议。 */
  disputes?: DebateDisputeView[];
  /** 修订记录：观点怎么因为证据变了。 */
  revisions?: DebateRevisionView[];
  /** 质量指标（Phase 5）。 */
  metrics?: DebateMetricsView;
}

/** 与当前问题相似的历史辩论。只作提示，不会自动跳过或复用结论。 */
export interface RelatedDebateView {
  debateId: string;
  question: string;
  similarity: number;
  verdict: DebateVerdictView['verdict'] | null;
  conclusion: string | null;
  strategy: DebateStrategyId;
  status: 'running' | 'completed' | 'stopped' | 'cancelled';
  createdAt: number;
  updatedAt: number;
}

export interface UsageSummary {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cost: Array<{ currency: string; amount: number }>;
  unknownUsageCalls: number;
}

export interface CollaborationTaskRecord {
  taskId: string;
  agentId: string;
  label: string;
  stage: number;
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  attempts: number;
  contextCount: number;
  startedAt?: number;
  endedAt?: number;
  latencyMs?: number;
  text?: string;
  error?: string;
}

export interface ProviderHealthInfo {
  available: boolean;
  detail?: string;
  checkedAt: number;
}

/** 轨迹查询：默认取最近 500 条，`beforeSeq` 向上翻。 */
export interface TraceQuery {
  conversationId: string;
  beforeSeq?: number;
  limit?: number;
}

export interface TraceResult {
  entries: TraceEntry[];
  hasMore: boolean;
  /**
   * `trace` 是新的追加日志；`messages` 是旧会话的回退——
   * 只有消息时间，没有 token / 首 token / 失败原因。
   */
  source: 'trace' | 'messages';
  /** 整份文件的全量合计，不受 entries 分页影响。 */
  totals: TraceTotals;
}

export interface CollaborationParticipantView {
  participantId: string;
  role: 'answerer' | 'questioner';
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  outputPreview?: string;
  reason?: string;
  taskIds: string[];
}

export interface CollaborationEvidenceView {
  evidenceId: string;
  kind: 'web' | 'code' | 'execution' | 'knowledge' | 'tool';
  summary: string;
  source: string;
  trust: 'verified' | 'unverified' | 'degraded';
  taskId?: string;
}

export interface CollaborationDeliverableView {
  content: string;
  stopReason: string;
  evidenceCoverage: number;
  openQuestions: string[];
  claims: Array<{ text: string; relation: 'supports' | 'contradicts' | 'context' | 'unverified' }>;
}

export interface CollaborationEngineeringView {
  repoRoot: string;
  branch?: string;
  start?: { commit: string; dirty: boolean; snapshot: string };
  end?: { commit: string; dirty: boolean; snapshot: string; diffHash?: string; diff?: string };
  progress?: { done: number; total: number };
  tests: Array<{ command: string; status: string }>;
  build?: { status: string };
  review?: { verdict: string; issues: string[] };
}

export interface CollaborationKnowledgeView {
  confirmed: Array<{ statement: string; evidenceRefs: string[] }>;
  disputed: Array<{ statement: string; evidenceRefs: string[] }>;
  unanswered: Array<{ statement: string; evidenceRefs: string[] }>;
}

export interface CollaborationDetailsView {
  participants: CollaborationParticipantView[];
  evidence: CollaborationEvidenceView[];
  deliverable?: CollaborationDeliverableView;
  engineering?: CollaborationEngineeringView;
  knowledge?: CollaborationKnowledgeView;
}

export interface CollaborationTaskView {
  taskId: string;
  kind: string;
  status: 'pending' | 'assigned' | 'running' | 'retrying' | 'done' | 'failed' | 'blocked' | 'skipped' | 'cancelled';
  participantId?: string;
  attempts: number;
  reason?: string;
}

export interface CollaborationPlanView {
  goalId: string;
  planId: string;
  version: number;
  behavior?: 'independent' | 'parallel' | 'progressive' | 'crosscheck';
  behaviorReason?: string;
  tasks: CollaborationTaskView[];
  participants: Array<{ participantId: string; reason: string }>;
  skipped: Array<{ participantId: string; reason: string }>;
  stopReason?: string;
}

export interface AgentApi {
  /**
   * 全局记忆（横切服务）：状态、设置、候选审批、记录治理、送达轨迹。
   *
   * 单独成组而不是平铺：记忆是一整套生命周期，平铺进这 100 多个方法里
   * 既不好找，也会让「关掉记忆」这类整体操作没有归属。
   */
  memory: MemoryApi;

  // conversations — the primary path
  /**
   * Ask something. The router decides whether this becomes a conversation or a
   * workspace task; the caller does not have to know which.
   */
  submitConversation(input: SubmitConversationInput): Promise<Conversation>;
  /**
   * Ask the router what it would do, without doing it.
   *
   * `submitConversation` is not a dry run: a `workspace` verdict immediately
   * sends the planning prompt to a real web page, which then keeps that thread
   * in its history forever. Anything that only wants to inspect routing — the
   * routing preview in the UI, a check script — has to be able to ask without
   * leaving a conversation behind on somebody's account.
   */
  classifyIntent(text: string): Promise<{ intent: IntentKind; reason: string }>;
  /** V2.1：纯函数式路由预览，无任何副作用。 */
  routeConversation(input: {
    text: string;
    workspaceMode: WorkspaceMode;
    hasProject: boolean;
    override?: TaskModeOverride;
    /** 随这一问带了几份文件：带文件时「没说做什么」按只读分析，不再要求确认。 */
    attachmentCount?: number;
  }): Promise<TaskRouting>;
  /** V2.1：新会话默认用哪个空间、绑哪个项目。 */
  getWorkspace(): Promise<WorkspaceState>;
  setWorkspace(patch: Partial<WorkspaceState>): Promise<WorkspaceState>;
  /** 多项目工作区清单：侧栏按它分组，会话记住自己属于哪一组。 */
  getWorkspaces(): Promise<WorkspaceEntry[]>;
  addWorkspace(input: { root: string; name?: string }): Promise<{
    workspace: WorkspaceEntry;
    created: boolean;
    workspaces: WorkspaceEntry[];
  }>;
  renameWorkspace(input: { workspaceId: string; name: string }): Promise<{
    workspace: WorkspaceEntry;
    workspaces: WorkspaceEntry[];
  }>;
  /** 移除分组，不删会话：它们会出现在「未分组」里，历史一条不少。 */
  removeWorkspace(workspaceId: string): Promise<{
    workspaces: WorkspaceEntry[];
    removed: WorkspaceEntry;
    clearedConversations: number;
    removedFolders: number;
  }>;
  /** 工作区内的逻辑目录：只做会话/任务归类，不映射磁盘目录。 */
  getWorkspaceFolders(): Promise<WorkspaceFolderState>;
  addWorkspaceFolder(input: { workspaceId: string; name: string }): Promise<{
    folder: WorkspaceFolder;
    state: WorkspaceFolderState;
  }>;
  renameWorkspaceFolder(input: { folderId: string; name: string }): Promise<{
    folder: WorkspaceFolder;
    state: WorkspaceFolderState;
  }>;
  removeWorkspaceFolder(folderId: string): Promise<{
    folder: WorkspaceFolder;
    cleared: number;
    state: WorkspaceFolderState;
  }>;
  assignWorkspaceFolder(input: {
    kind: WorkspaceFolderItemKind;
    itemId: string;
    folderId: string | null;
  }): Promise<{ state: WorkspaceFolderState }>;
  /** 联网搜索的凭据。key 只回传「是否已填」，不回传原文。 */
  getSearchSettings(): Promise<SearchSettingsView>;
  saveSearchSettings(patch: SearchSettingsPatch): Promise<SearchSettingsView>;
  /** 用当前凭据真发一次请求，验证能不能搜到。 */
  testSearchSettings(patch: SearchSettingsPatch): Promise<SearchTestResult>;
  followupConversation(input: FollowupConversationInput): Promise<Conversation>;
  /**
   * 把当前的研究设置存到这个会话上。
   *
   * 追问本身会带上设置，但那份设置只活在提问那一刻：不存下来，换个会话再
   * 回来（或重开应用）面板就退回默认值，下一条追问照着默认跑。
   */
  updateConversationConfig(input: {
    conversationId: string;
    executionConfig: Partial<ConversationExecutionConfig>;
  }): Promise<Conversation>;
  getConversations(): Promise<Conversation[]>;
  getConversation(conversationId: string): Promise<Conversation | null>;
  getConversationMessages(conversationId: string): Promise<ConversationMessage[]>;
  /** 统一 TaskEvent：General/Knowledge 会话事件映射后的持久化记录。 */
  getConversationRunEvents(conversationId: string): Promise<import('./task-events').TaskEventEnvelope[]>;
  /** 导出脱敏后的任务诊断包，返回文件路径。 */
  exportTaskDiagnostics(taskId: string): Promise<string>;
  /**
   * 轨迹与统计的原始记录。旧会话没有 trace 文件时回退到消息级时间线，
   * `source` 会明确写 `messages`，界面不能把它当成完整统计。
   */
  getTrace(input: TraceQuery): Promise<TraceResult>;
  cancelConversation(conversationId: string): Promise<void>;
  /** 清除 CLI 来源的原生会话；只由用户明确点击「新开来源会话」时调用。 */
  resetSourceSession(input: { conversationId: string; agentId?: string }): Promise<Conversation>;
  deleteConversation(conversationId: string): Promise<ConversationDeleteOutcome>;
  /**
   * 把这条会话导出成本机文件（Markdown / Word）。
   *
   * 内容由主进程从自己的存盘里读，排版由模板定，全程不经过模型——导出的
   * 是会话里已经写好的那段话，不是重新总结一遍。返回 `null` 表示用户在
   * 保存对话框里点了取消（不是失败，界面上不该报错）。
   */
  exportConversation(input: ExportConversationInput): Promise<ExportConversationResult | null>;
  /**
   * 内置插件的全量清单：本地能力与保存能力，含权限与当前开关。
   * 清单由主进程给，界面不另抄一份名字。
   */
  getCapabilities(): Promise<CapabilityView[]>;
  /** 启用 / 停用一个插件，返回更新后的清单。停用的插件执行时会明确报错。 */
  setCapabilityEnabled(id: string, enabled: boolean): Promise<CapabilityView[]>;
  /**
   * 专家与技能的清单：主进程从磁盘读到的两份 .md，含来源、状态与可替换路径。
   * 它们是内容，不是能力插件——只影响工程空间第一意见的 system 轮次。
   */
  getExpertise(): Promise<ExpertiseView[]>;
  /** 启用 / 停用一位专家或一个技能，返回更新后的清单。 */
  setExpertiseEnabled(id: string, enabled: boolean): Promise<ExpertiseView[]>;
  /**
   * 输入框「＋ · 添加文件」：弹系统文件选择框，返回挑中的文件引用。
   *
   * 只回路径与体积，正文不发到渲染层——发送时主进程按当时的磁盘内容读。
   * 用户取消返回空数组（不是失败，界面上不该报错）。
   */
  chooseAttachments(): Promise<ConversationAttachment[]>;
  /** Per-channel availability, so the UI can say *which* page needs a login. */
  getChannelStatuses(): Promise<ChannelStatus[]>;

  // 执行模式（Phase E）
  getExecutionOptions(): Promise<ExecutionOptions>;
  /**
   * 跨会话的研究设置默认值（主导人、参与的云端模型等）。
   * 新对话与重启后用这份；某一条会话自己的 `executionConfig` 仍跟那条线程。
   */
  getExecutionDefaults(): Promise<ConversationExecutionConfig>;
  /** 把当前研究设置记成默认值，下次新对话 / 重启还用。 */
  setExecutionDefaults(config: Partial<ConversationExecutionConfig>): Promise<ConversationExecutionConfig>;
  /**
   * 只写主进程的密文库；返回值里没有 Key。
   *
   * 保存成功后会顺手向网关 `/models` 要一次真实模型清单：`models` 是拿到
   * 的清单（拿不到就是原来那份），`modelNote` 说明为什么没拿到——Key 本身
   * 已经存好了，这条注记不该让用户以为保存失败。
   */
  setApiKey(input: { id: string; key: string }): Promise<{
    id: string;
    configured: boolean;
    models?: string[];
    catalog?: string[];
    modelNote?: string;
  }>;
  removeApiKey(id: string): Promise<{ id: string; configured: boolean }>;
  /** 改云端服务的端点或模型列表；不含 API Key。 */
  setCloudConfig(input: { id: string; baseUrl?: string; models?: string[] }): Promise<CloudProviderView>;
  /**
   * 从「选择模型」的完整候选里勾出这一问要用的一部分。
   *
   * 与 `setCloudConfig.models` 的区别：那条路把清单标成「手写」；这里勾的
   * 就是网关报过的模型，来源仍是 `/models`，不该因为取消勾选几条就退回
   * 「预设兜底」并触发下一次启动重新覆盖用户的勾选。
   */
  setCloudModels(input: { id: string; models: string[] }): Promise<CloudProviderView>;
  /**
   * 从目录加一个云端服务（`catalogId` 对应主进程的目录条目，`custom` 表自定义）。
   * 端点/模型不填就取目录里的默认值；Key 一并存进密文库。
   */
  addCloudProvider(input: {
    catalogId: string;
    label?: string;
    baseUrl?: string;
    models?: string[];
    key?: string;
  }): Promise<CloudProviderView>;
  /** 删掉用户自己加的服务（内置的只允许清 Key）。 */
  removeCloudProvider(id: string): Promise<{ id: string; removed: boolean }>;
  /** 用端点 + Key 去读 `/models`。带 `id` 时主进程会把结果记进配置。 */
  discoverCloudModels(input: { baseUrl: string; key?: string; id?: string }): Promise<{
    /** 网关报的完整清单（「选择模型」的候选）。 */
    models: string[];
    /** 记进配置之后这一问实际会用的子集；用户勾过的不会被新清单覆盖。 */
    selected?: string[];
  }>;
  getProviderHealth(): Promise<Record<string, ProviderHealthInfo>>;
  getCollaborationRecords(): Promise<CollaborationTaskRecord[]>;
  getUsage(): Promise<UsageSummary | null>;
  startDebate(input: {
    question: string;
    config: DebateConfigInput;
    conversationId?: string;
    /** 把这场辩论挂到当前空间/工作区下，侧栏里才找得到。 */
    workspaceMode?: 'knowledge' | 'engineering';
    workspaceId?: string;
    workspaceRoot?: string;
  }): Promise<DebateView>;
  getDebate(debateId: string): Promise<DebateView | null>;
  listDebates(): Promise<DebateView[]>;
  /** 历史上辩过相似问题的记录（Phase 5）。只读，不改任何状态。 */
  relatedDebates(input: { question: string; exclude?: string }): Promise<RelatedDebateView[]>;
  stopDebate(debateId: string): Promise<DebateView | null>;
  resumeDebate(debateId: string): Promise<DebateView | null>;
  cleanupDebateWeb(debateId: string): Promise<DebateCleanupOutcome>;
  removeDebate(debateId: string): Promise<{ id: string; removed: boolean }>;
  adjudicate(debateId: string): Promise<JudgeVerdictView>;
  getVerdict(debateId: string): Promise<JudgeVerdictView | null>;

  // task lifecycle
  submitPrompt(input: SubmitPromptInput): Promise<AgentTask>;
  getTask(taskId: string): Promise<AgentTask | null>;
  getTaskHistory(): Promise<AgentTask[]>;
  getTaskEvents(taskId: string): Promise<AgentEvent[]>;
  /** 对内 MCP：服务器配置、连接、发现与工具启用范围。 */
  listMcpServers(): Promise<McpServerView[]>;
  importMcpServers(input: unknown): Promise<McpServerView[]>;
  saveMcpServer(input: unknown): Promise<McpServerView>;
  removeMcpServer(id: string): Promise<void>;
  connectMcpServer(id: string): Promise<McpServerView>;
  disconnectMcpServer(id: string): Promise<McpServerView | null>;
  refreshMcpServer(id: string): Promise<McpServerView>;
  setMcpServerTools(id: string, tools: string[] | null): Promise<McpServerView>;
  /** 启用/停用一个 MCP 服务器；停用会断开连接，配置与凭据保留。 */
  setMcpServerEnabled(id: string, enabled: boolean): Promise<McpServerView>;
  /** 已导入技能：列表、导入、启停与卸载。 */
  listSkills(filter?: { includeUninstalled?: boolean; enabledOnly?: boolean; projectRoot?: string }): Promise<SkillRecord[]>;
  importSkill(sourcePath: string, options?: SkillImportOptions): Promise<{ record: SkillRecord; upgraded: boolean }>;
  previewSkill(id: string): Promise<SkillPreview>;
  setSkillEnabled(id: string, enabled: boolean): Promise<SkillRecord>;
  uninstallSkill(id: string): Promise<SkillRecord>;
  /** 声明式插件：技能 + MCP 连接声明。 */
  listPlugins(includeUninstalled?: boolean): Promise<PluginView[]>;
  installPlugin(sourcePath: string): Promise<{
    view: PluginView;
    upgraded: boolean;
    permissionDelta: PluginPermissionDelta;
    needsPermissionReview: boolean;
  }>;
  setPluginEnabled(input: { id: string; enabled: boolean; acceptPermissions?: boolean }): Promise<PluginView>;
  upgradePlugin(input: { id: string; sourcePath: string }): Promise<{
    view: PluginView;
    upgraded: boolean;
    permissionDelta: PluginPermissionDelta;
    needsPermissionReview: boolean;
  }>;
  rollbackPlugin(id: string): Promise<PluginView>;
  setPluginPreference(input: { pluginId: string; featureId: string; enabled: boolean }): Promise<PluginView>;
  /** 生命周期钩子：来自用户 hooks.json 的扁平清单；与 Codex / Claude 同形。 */
  listHooks(): Promise<HookEntryView[]>;
  /** 重新读盘并返回清单与解析错误。 */
  reloadHooks(): Promise<{ entries: HookEntryView[]; errors: string[]; path: string }>;
  /** 保存一份 hooks.json（只接受合法结构）。 */
  saveHooks(raw: unknown): Promise<{ entries: HookEntryView[]; errors: string[] }>;
  uninstallPlugin(id: string): Promise<PluginView>;
  /**
   * 一个任务的执行历史（V4 M1-1 只读投影）。
   * 一次执行 = 一轮，由 store 的 rounds + reports + events 推导，不落新表。
   */
  getTaskExecutions(taskId: string): Promise<import('./execution-history').ExecutionRecord[]>;
  /**
   * 一个任务的上下文状态（V4 P1 M2-3 只读投影）。
   * 当前 contextId、检查点存档、副作用核对、上次重建时间与原因——全部来自既有
   * context.* 事件，不新增事件、不在这里读检查点文件。
   */
  getTaskContext(taskId: string): Promise<import('./context-state').ContextStateView>;
  /**
   * 追加任务预算并接回超限暂停的任务（V4 P1 M3-3）。
   *
   * 只增不减（`extendTaskBudget` 的约定）。返回生效后的预算、当场重算的门禁与任务状态：
   * 界面要能说「加完了，现在还能不能再开一轮」，而不是只回一句成功。
   */
  setTaskBudget(input: {
    taskId: string;
    maxRounds?: number;
    maxModelCalls?: number;
  }): Promise<{ budget: TaskBudget; gate: { ok: boolean; reason: string; blockedBy: BudgetDimension[] }; status: TaskStatus; state: BudgetState }>;
  /**
   * 用户明确更换任务主源。
   *
   * 只影响后续轮次；正在执行的轮次、待确认的旧计划与旧来源的原生会话都不
   * 会被新来源接管。被移除的协作者会逐条返回，界面必须显示。
   */
  switchTaskSource(input: {
    taskId: string;
    source: TurnSource;
    reason?: string;
  }): Promise<{
    task: AgentTask;
    from: string;
    to: string;
    fromLabel?: string;
    toLabel?: string;
    removedMembers: Array<{ id: string; label?: string; why: string }>;
    sessionReset: boolean;
  }>;
  /**
   * 换手段再来一轮（V4 P1 M3-4b）：交付停在待确认时，用户给一条指令开新一轮。
   *
   * 与 `resumeRepair` 的区别：那条先过「验证是否已做全」，做全就抛错；这条要的不是
   * 再验一次，而是按人说的换个做法再来。返回新轮次与开轮时的预算读数，界面必须能
   * 说清「第几轮开了、门禁怎么算的」，不能只回一句成功。
   */
  continueWithUserInstruction(input: {
    taskId: string;
    instruction: string;
  }): Promise<{
    roundId: string;
    roundNumber: number;
    fromStatus: TaskStatus;
    means: string[];
    gate: { ok: boolean; reason: string };
    status: TaskStatus;
  }>;
  /**
   * 运行中排队的用户指令（「中间插入」）。
   *
   * 不打断当前步骤：先落库并回执，等本轮收口后由编排器作为下一轮要求执行。
   * 同一任务只留最后一条，`replaced` 说明这次是否替换了还没执行的那一条。
   */
  queueTaskInstruction(input: {
    taskId: string;
    instruction: string;
  }): Promise<{
    queued: true;
    replaced: boolean;
    /** 当前模型回合已被中止，将按这句重新执行。 */
    interrupting: boolean;
    at: number;
    status: TaskStatus;
    roundId?: string;
  }>;
  /**
   * 无人值守开关（V4 P1 M3-4c）：判定要开下一轮时自动开还是停下等人。
   * 返回变更后的生效值与当前停在哪，界面要能说「从现在起会自己开轮 / 会停在这里」。
   */
  setTaskAutoContinue(input: { taskId: string; autoContinue: boolean }): Promise<{
    autoContinue: boolean;
    previous: boolean;
    status: TaskStatus;
  }>;
  approvePlan(input: ApprovePlanInput): Promise<void>;
  rejectPlan(input: { taskId: string; planId: string; reason?: string }): Promise<void>;
  /** 逐次审批：放行某一步。`remember` 表示本次任务的同类步骤不再问。 */
  approveStep(input: { taskId: string; stepId: string; remember?: boolean }): Promise<void>;
  /** 逐次审批：拒绝某一步，该步失败并停止整份计划。 */
  rejectStep(input: { taskId: string; stepId: string; reason?: string }): Promise<void>;
  cancelTask(taskId: string): Promise<void>;
  /** 暂停任务；恢复回到暂停前状态。 */
  pauseTask(taskId: string): Promise<void>;
  /** 继续任务；中断/预算/阻塞会开新一轮。 */
  resumeTask(taskId: string): Promise<void>;
  /** 停住的任务：确认当前现成计划并立即开始执行。 */
  resumeTaskAndApprove(taskId: string): Promise<{ status: TaskStatus }>;
  /** 停住的任务：按用户写下的下一步方案重新规划。 */
  resumeTaskWithInstruction(input: {
    taskId: string;
    instruction: string;
  }): Promise<{
    roundId: string;
    roundNumber: number;
    fromStatus: TaskStatus;
    status: TaskStatus;
  }>;
  /**
   * 目标修订：澄清/优化不抬版本；重大变更需要 userConfirmedChange，
   * 未确认时返回 requiresUserConfirmation=true 且不落库。
   */
  reviseTaskGoal(input: {
    taskId: string;
    nextCriteria: string[];
    userConfirmedChange?: boolean;
    changedTaskIds?: string[];
  }): Promise<{
    kind: 'clarify' | 'optimize' | 'change';
    nextVersion: number;
    versionChanged: boolean;
    requiresUserConfirmation: boolean;
    impactedTaskIds: string[];
    inheritedTaskIds: string[];
    reason: string;
  }>;
  /** 生产工作流注册表（只组合已有能力，不带模型/提示词）。 */
  listWorkflows(): Promise<
    Array<{
      id: string;
      title: string;
      description: string;
      nodeCount: number;
      capabilities: string[];
    }>
  >;
  /**
   * 提交一条固定工作流。可以给已注册 id、可以按目标选择，也可以直接给定义；
   * 条件/循环在提交前展开成真实步骤，approval 节点强制人工批准。
   */
  runWorkflow(input: {
    workflowId?: string;
    goal?: string;
    workflow?: import('./workflow').WorkflowDefinition;
    permissionPreset?: PermissionPreset;
    workspaceRoot?: string;
    argsByNode?: Record<string, Record<string, unknown>>;
    inputs?: Record<string, unknown>;
    completionCondition?: string;
  }): Promise<AgentTask>;
  /**
   * 用当前口径重新判定这一轮的验证结论（只读已落库的报告，不重跑步骤）。
   * 通过则任务按完成收尾；没通过原样返回原因。
   */
  recheckVerification(taskId: string): Promise<{ verified: boolean; reasons: string[] }>;
  /** 明确接受「未验证」并收尾；缺口保留在报告里，不会被当成已验证。 */
  acceptUnverified(taskId: string): Promise<void>;
  /** 按当前环境重新规划并执行，专门修复未验证的失败；会真的再跑命令。 */
  resumeRepair(taskId: string): Promise<void>;
  /**
   * 写回单条评审问题的处理决定（采纳/拒绝/暂缓/待决定）。
   * 落 `review.disposition` 事件；拒绝与暂缓必须带 reason。
   */
  setReviewDisposition(input: {
    taskId: string;
    issueId: string;
    disposition: 'accepted' | 'rejected' | 'deferred' | 'pending';
    reason: string;
    roundId?: string;
  }): Promise<void>;
  answerClarification(input: { taskId: string; answer: string }): Promise<void>;
  /** 执行中提问的回答；`cancelled` 表示用户放弃回答，模型必须按未回答处理。 */
  answerStepQuestion(input: { taskId: string; stepId: string; answer?: string; cancelled?: boolean }): Promise<void>;
  deleteTask(taskId: string): Promise<void>;

  // CLI 来源：第三类回答源（网页 / 模型 / CLI），同时也是执行者
  /** 安装/版本/可用性/开关；不包含任何密钥。 */
  getCliAgents(): Promise<CliAgentView[]>;
  setCliAgentEnabled(input: { id: string; enabled: boolean }): Promise<CliAgentView[]>;
  /** 版本/参数绑定的能力验证记录；界面据此说明「为什么这一版不可用」。 */
  getCliCapabilities(): Promise<CliCapabilityRecordView[]>;
  /** 主动重新验证：真的跑一次 headless 最小任务，会消耗云端额度。 */
  verifyCliAgent(id: string): Promise<CliVerifyResult>;
  /**
   * 验证源端独立执行：真实跑一次 CLI（写文件）、取消与续跑，逐项写能力记录。
   * 会消耗模型额度；未验证前该源不会走源端执行。
   */
  verifyCliNative(id: string): Promise<{
    ok: boolean;
    error?: string;
    recorded: string[];
    detail?: string;
    verdicts?: import('./cli-events').CliIsolationVerdict[];
  }>;
  /**
   * 父任务派发一个 CLI 子任务：独立会话与 taskId，权限不超过父任务上限，
   * 父任务取消会传播到子进程；结果带真实证据与父任务验收结论。
   */
  delegateCliSubtask(input: import('./cli-delegation').CliDelegationRequest): Promise<
    import('./cli-delegation').CliDelegationView
  >;
  /** 用系统文件对话框亲手挑一个可执行文件；只返回路径，不执行。 */
  pickCliExecutable(): Promise<{ canceled: boolean; path?: string }>;
  /** 登记软件来源 / 改可执行命令；绝对路径必须是上一步挑过的。 */
  setCliSoftwareSource(input: {
    id: string;
    command?: string;
    softwareSource: CliSoftwareSource;
  }): Promise<CliAgentView[]>;

  // Terminal — 附加到 Runtime 里已经存在的 PTY 会话
  attachTerminal(sessionId: string): Promise<TerminalAttach>;
  /** 当前 Runtime 里真实还开着的 PTY 会话；用于侧栏的终端按钮。 */
  listTerminals(): Promise<TerminalSessionSummary[]>;
  /** 已打开的终端独立窗口对应的会话 id。 */
  listTerminalWindows(): Promise<string[]>;
  /** 关闭某个会话的独立窗口；会话本身不结束。 */
  closeTerminalWindow(sessionId: string): Promise<void>;
  /** 窗口开/关事件；侧栏按钮据此保持「开就是开」。 */
  onTerminalWindow(listener: (event: TerminalWindowState) => void): () => void;
  /** 某个会话被显式结束；面板据此立即退出，不等轮询。 */
  onTerminalEnded(listener: (sessionId: string) => void): () => void;
  /** 打开/关闭主窗口右侧的终端面板；打开时主进程会把内嵌网页停止绘制。 */
  setTerminalPane(open: boolean): Promise<void>;
  /** 放大窗口「吸附回来」时，主窗口据此把该会话放回面板。 */
  onTerminalSelect(listener: (sessionId: string) => void): () => void;
  /** 把终端移到独立窗口（与网页的「放大」同一套交互）。 */
  detachTerminal(sessionId: string): Promise<void>;
  /** 为某个已启用的 CLI 打开交互式终端；返回 Runtime 里的会话 id。 */
  openCliTerminal(cliId: string): Promise<string>;
  /** 每个 CLI 当前的交互终端与窗口是否打开。 */
  listCliTerminals(): Promise<CliTerminalState[]>;
  writeTerminal(sessionId: string, data: string): Promise<void>;
  resizeTerminal(sessionId: string, cols: number, rows: number): Promise<void>;
  closeTerminal(sessionId: string): Promise<void>;
  /** 主进程推送的终端增量；返回取消订阅函数。 */
  onTerminalData(listener: (event: TerminalDataEvent) => void): () => void;

  // 任务级 Worktree — 外部 Agent 的隔离工作区，合并/清理都要用户显式点
  getTaskWorktree(taskId: string): Promise<TaskWorktreeView | null>;
  openTaskWorktree(taskId: string): Promise<{ opened: boolean; error?: string }>;
  copyTaskWorktreePath(taskId: string): Promise<void>;
  getTaskWorktreeDiff(taskId: string): Promise<TaskWorktreeDiff>;
  commitTaskWorktree(input: TaskWorktreeCommitInput): Promise<TaskWorktreeView>;
  mergeTaskWorktree(taskId: string): Promise<TaskWorktreeMergeResult>;
  removeTaskWorktree(input: TaskWorktreeRemoveInput): Promise<void>;

  // 工程文件预览：只读、按任务/会话归属解析，渲染层不能自填读取根
  /** 打开/收起右侧预览面板；主进程据此把内嵌页面移出屏幕。 */
  setFilePreviewPane(open: boolean): Promise<void>;
  /** 读取一个真实文件；失败也返回结构化原因，不抛裸错误给界面。 */
  readFilePreview(input: FilePreviewInput): Promise<FilePreviewView>;
  /** 复制预览里的真实路径。 */
  copyFilePath(path: string): Promise<{ ok: boolean }>;

  // environment
  getCollaborationPlanView(conversationId: string): Promise<CollaborationPlanView | null>;
  getCollaborationDetails(conversationId: string): Promise<CollaborationDetailsView | null>;
  getCollaborationSettings(): Promise<{
    mode: 'legacy' | 'shadow' | 'active';
    gate: { ok: boolean; reasons: string[] };
    metrics: { questions: number; planned: number; covered: number; maxTasksSimple: number };
  } | null>;
  setCollaborationMode(mode: 'legacy' | 'shadow' | 'active'): Promise<{
    mode: 'legacy' | 'shadow' | 'active';
    gate: { ok: boolean; reasons: string[] };
    metrics: { questions: number; planned: number; covered: number; maxTasksSimple: number };
  } | null>;
  getPermissionPreset(): Promise<PermissionPreset>;
  setPermissionPreset(preset: PermissionPreset): Promise<{ preset: PermissionPreset; approvalPolicy: 'ask' }>;
  chooseDirectory(): Promise<string | null>;
  getPlatform(): Promise<string>;
  /**
   * 当前运行实例的实际版本与默认目录。长任务验收必须记录真实运行信息，
   * 不能从源码常量或命令行参数猜默认数据目录。
   */
  getRuntimeInfo(): Promise<{
    appVersion: string;
    packaged: boolean;
    userData: string;
    appData: string;
    resourcesPath: string;
    electron: string;
    chrome: string;
    node: string;
    platform: string;
    arch: string;
  }>;
  getDeepSeekStatus(): Promise<DeepSeekStatus>;
  /**
   * Read one channel's page. Without an id it reads the planning channel —
   * kept so an old caller (and the sources-reload window) still gets an answer.
   */
  getDeepSeekDiagnostics(sourceId?: string): Promise<DeepSeekDiagnostics>;
  getAccessibilitySnapshot(): Promise<AccessibilitySnapshot>;

  // layout
  getLayout(): Promise<LayoutInfo>;
  /**
   * Ask for a page-pane width. The value is clamped in the main process, and
   * the reply is the width that was actually applied — the renderer must use
   * the reply, not its own request, or the two panes drift apart mid-drag.
   * Passing 0 restores the default ratio.
   */
  setSplit(value: number): Promise<LayoutInfo>;
  /**
   * Tell the main process a divider drag started or ended. While dragging, the
   * native page view is parked outside the window so it cannot swallow the
   * pointer moves the drag depends on.
   */
  setPageDragging(active: boolean): Promise<void>;

  // embedded sources
  /** The pages this app embeds, and which one is currently on screen. */
  getSources(): Promise<SourcesState>;
  /**
   * Bring one embedded page to the front. The view is created on first use, so
   * the reply returns before the page has loaded — `loading` says so, and a
   * `sources:changed` event follows when the view is actually up.
   */
  setSource(id: string): Promise<SourcesState>;
  /**
   * Where the native page views are right now.
   *
   * Only the ones that have been created appear. A view missing from the map
   * has never been shown; a view present but with `x` past the window width is
   * parked, which is how a hidden-but-alive page looks.
   */
  getViewBounds(): Promise<ViewBoundsMap>;
  /**
   * Change one source: its address, whether it is on, or both.
   *
   * The URL is normalized and checked against the source's allow-list before
   * anything is written, and the reply is the resulting state — a rejected
   * address must not leave the panel showing something that was never saved.
   */
  saveSource(id: string, patch: SourcePatch): Promise<SourcesState>;
  /** Add a web page as a new source. Its first address is its allow-list. */
  addSource(input: NewSourceInput): Promise<SourcesState>;
  /** Remove a source that was added in 设置. Built-ins are only disabled. */
  removeSource(id: string): Promise<SourcesState>;
  /**
   * Whether enabled web sources open when the app starts.
   *
   * Saving false closes every open source view immediately and leaves them
   * closed on the next launch until something needs them. Saving true opens
   * the enabled ones now (same as a cold start with the switch on).
   */
  setSourcesOpenOnLaunch(open: boolean): Promise<SourcesState>;

  // 外观设置：主进程持久化并同步到所有应用窗口/独立终端。
  getAppearance(): Promise<AppearancePreferences>;
  setAppearance(patch: AppearancePatch): Promise<AppearancePreferences>;
  resetAppearance(): Promise<AppearancePreferences>;

  /**
   * 「刷新」: load the page again, in place.
   *
   * Not a navigation back to the home address — the thread that is open stays
   * open, because the point is to recover a page that stopped responding, not to
   * abandon the conversation. The home address is only used as a fallback when
   * the reload itself does not settle, which is the one case where the old
   * document is unreachable anyway.
   */
  reloadPage(id?: string): Promise<SourcesState>;

  /** The display name, for the row at the bottom of the sidebar. */
  getIdentity(): Promise<Identity>;
  /**
   * Rename the row at the bottom of the sidebar.
   *
   * Pass an empty string to go back to the shipped name. The reply is the
   * resulting identity, so the caller never has to guess how the input was
   * normalized (trimmed, upper-cased initial) before showing it.
   */
  setDisplayName(name: string): Promise<Identity>;

  // page pane
  /** Which page, if any, is currently in its own window. */
  getPageState(): Promise<PageState>;
  /**
   * Pull a page out into its own window — the 「放大」 button.
   *
   * This moves the live view, it does not reload the site: a half-written answer
   * keeps writing, and the session is the same one. Closing that window (or
   * pressing 吸附回去) puts it back.
   */
  detachPage(sourceId?: string): Promise<PageState>;
  /** Put the detached page back into the main window. */
  reattachPage(): Promise<PageState>;
  /**
   * Fold the page pane away, or unfold it — the chevron on the page bar.
   *
   * Folding hides the view without shrinking it, so the page keeps the viewport
   * it was given and can still be asked questions while the app column uses the
   * full window. Unfolding restores the width the user had dragged to.
   */
  setPageCollapsed(collapsed: boolean): Promise<PageState>;
  /**
   * Re-read the page and repair selectors that no longer match.
   *
   * Runs in the page, validates the proposal against a real probe, and persists
   * only what measurably fixed something. Safe to press on a healthy page: it
   * reports that nothing needed changing.
   */
  learnSelectors(sourceId?: string): Promise<LearnSelectorsReport>;
  /**
   * 「保存文档」: read the live page's assistant answers (documents and the
   * plan/checklist lines inside them) and write them to a local file.
   *
   * Defaults to Markdown; Word is produced only when explicitly requested.
   * Returns null when the user cancels the save dialog.
   */
  savePageDocument(input: SavePageDocumentInput): Promise<SavePageDocumentResult | null>;
  /** 还原本轮改过的文件（按 taskId）；没有快照就是空结果。 */
  revertTaskSnapshot(taskId: string): Promise<{ taskId: string; restored: string[]; removed: string[]; failed: Array<{ path: string; detail: string }> }>;
  /** Embedding 提供方状态：本地 Ollama 有没有 embedding 模型、云端能不能用。 */
  embeddingStatus(): Promise<EmbeddingStatus>;
  /** 文本 → 向量；只提供这一层，不建代码索引（与 opencode 的 provider API 对齐）。 */
  embedTexts(input: EmbeddingRequest): Promise<EmbeddingResult>;
  /** 本地代码索引状态：READY generation、文件/节点/边/文档数。 */
  getCodeIndexStatus(root: string): Promise<CodeIndexStatus>;
  /** 建立/更新本地代码索引；没有 Python/Neo4j 时走 AST + SQLite 回退。 */
  buildCodeIndex(root: string): Promise<CodeIndexStatus>;
  /** 为当前索引建向量（本地 Ollama / 云端 embedding）。 */
  buildCodeVectors(root: string): Promise<CodeIndexVectorResult>;
  /** 工程检索：CODE / MEMORY / HYBRID；context=true 时附预算内上下文。 */
  searchCodeIndex(input: CodeIndexSearchInput): Promise<CodeIndexSearchResult>;
  /** 写入一条工程记忆；confirmed 只能由用户动作调用。 */
  rememberCodeMemory(input: CodeIndexMemoryInput): Promise<CodeIndexMemory>;
  /** 列出当前工程的记忆，供关联面板选择。 */
  listCodeMemories(root: string): Promise<CodeIndexMemory[]>;
  /** 把当前代码位置关联到一条工程记忆。 */
  linkCodeMemory(input: CodeIndexLinkInput): Promise<CodeIndexLink>;
  /** 工程智能运行模式与外部服务配置。 */
  getCodeIntelligenceConfig(): Promise<CodeIntelligenceConfig>;
  setCodeIntelligenceConfig(patch: CodeIntelligencePatch): Promise<CodeIntelligenceConfig>;
  testCodeIntelligence(): Promise<CodeIntelligenceStatus>;
  managedCodeIntelligence(action: CodeIntelligenceManagedAction): Promise<CodeIntelligenceManagedResult>;
  /** 删除工程索引/记忆/关联/向量；external=true 时尝试清外部 CGC。 */
  deleteCodeIndex(root: string, external?: boolean): Promise<{ local: Record<string, number>; external: number; warnings: string[] }>;
  /** 监听工作区源码变化，后台自动更新索引。 */
  watchCodeIndex(root: string): Promise<{ watching: boolean }>;
  unwatchCodeIndex(root: string): Promise<void>;
  /** 保存前的勾选列表：页面上有哪些对话可保存。只读，不写盘。 */
  extractPage(input?: { sourceId?: string }): Promise<PageExtractPreview>;

  // streams
  onAgentEvent(callback: (event: AgentEvent) => void): () => void;
  onDeepSeekEvent(callback: (event: DeepSeekEvent) => void): () => void;
  onLayoutChanged(callback: (info: LayoutInfo) => void): () => void;
  onSourcesChanged(callback: (state: SourcesState) => void): () => void;
  /** 外观变更事件：主窗口、独立终端和系统配色变化共用。 */
  onAppearanceChanged(callback: (preferences: AppearancePreferences) => void): () => void;
  onPageChanged(callback: (state: PageState) => void): () => void;
  onPageSaveRequest(callback: (request: { sourceId: string; format: 'md' | 'docx'; returnToDetached: boolean }) => void): () => void;
  focusDetachedPage(sourceId: string): Promise<boolean>;
  onConversationEvent(callback: (event: ConversationEvent) => void): () => void;
}

export interface AccessibilitySnapshot {
  available: boolean;
  application: { name: string; bundleId?: string } | null;
  tree: Array<{ role: string; title?: string; value?: string; children?: unknown[] }>;
}
