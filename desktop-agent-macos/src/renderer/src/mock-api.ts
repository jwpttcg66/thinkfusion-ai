import type {
  AgentApi,
  AgentEvent,
  AgentTask,
  DeepSeekStatus,
  PermissionPreset,
  PlanPreview
} from '../../shared/contracts';
import { BUILTIN_SOURCES } from '../../shared/sources';
import type { SearchSettingsView } from '../../shared/search';
import type { Conversation } from '../../shared/conversation';
import type { WorkspaceEntry, WorkspaceFolderState } from '../../shared/workspace';
import { DEFAULT_APPEARANCE, mergeAppearance } from '../../shared/appearance';

/** The shipped list, as the preview's starting point. */
const PAGE_SOURCES = [...BUILTIN_SOURCES];
import { computeSplit } from '../../shared/layout';
import { describeCapabilities } from '../../shared/capabilities';
import { EXPERTISE_IDS, expertiseFallback, type ExpertiseView } from '../../shared/expertise';
import { OPENCODE_GO_MODELS } from '../../shared/opencode-models';
import { aggregateTotals, foldTrace, type TraceEntry } from '../../shared/trace';
import { buildExecutionHistory } from '../../shared/execution-history';
import { projectContextState } from '../../shared/context-state';
import { budgetStateOf, canOpenRound, extendTaskBudget, normalizeTaskBudget } from '../../shared/task-budget';
import { aggregateModelCallUsage } from '../../shared/model-call-accounting';
import type { TaskBudgetView } from '../../shared/task-budget-api';
import { MEMORY_DEFAULTS } from '../../shared/memory';

/**
 * Dev-only stand-in for the preload API so the renderer can be opened in a plain
 * browser (`npx vite --root src/renderer`) without Electron.
 *
 * Guarded by `import.meta.env.DEV` in main.tsx and therefore excluded from the
 * production bundle. It never touches the filesystem.
 */

const now = Date.now();

const plan: PlanPreview = {
  planId: 'plan-demo',
  taskId: 'task-demo',
  roundId: 'round-1',
  title: '分析项目结构并生成报告',
  description: '读取工作区目录与 package.json，汇总模块依赖后生成 Markdown 报告。',
  completion: 'reports/project-analysis.md 已生成且内容校验通过',
  steps: [
    { id: 'step-1', tool: 'fs.list', description: '列出项目根目录', args: { path: '.' } },
    { id: 'step-2', tool: 'fs.readFile', description: '读取 package.json', args: { path: 'package.json' } },
    { id: 'step-3', tool: 'fs.mkdir', description: '创建报告目录', args: { path: 'reports' } },
    {
      id: 'step-4',
      tool: 'fs.writeFile',
      description: '写入分析报告',
      args: { path: 'reports/project-analysis.md', content: '# 项目分析\n\n…' }
    }
  ]
};

const tasks: AgentTask[] = [
  {
    taskId: 'task-demo',
    title: '分析项目结构并生成报告',
    userPrompt: '分析当前项目，找出主要模块和依赖关系，生成一份 Markdown 项目分析报告。',
    status: 'awaiting_approval',
    permissionPreset: 'workspace-write',
    workspaceRoot: '/Users/example/workspace',
    currentRoundId: 'round-1',
    currentPlanId: 'plan-demo',
    createdAt: now - 1000 * 60 * 6,
    updatedAt: now - 1000 * 60 * 2,
    maxSteps: 30,
    timeoutMs: 180_000
  },
  {
    taskId: 'task-done',
    title: '检查 Netty 堆外内存泄漏',
    userPrompt: '检查当前 Java 项目的 Netty 堆外内存使用情况。',
    status: 'completed',
    permissionPreset: 'read-only',
    workspaceRoot: '/Users/example/workspace',
    createdAt: now - 1000 * 60 * 60 * 26,
    updatedAt: now - 1000 * 60 * 60 * 25,
    maxSteps: 30,
    timeoutMs: 180_000
  },
  {
    taskId: 'task-old',
    title: '生成发票获取脚本说明',
    userPrompt: '整理微信读书发票获取步骤。',
    status: 'failed',
    permissionPreset: 'workspace-write',
    workspaceRoot: '/Users/example/workspace',
    createdAt: now - 1000 * 60 * 60 * 24 * 5,
    updatedAt: now - 1000 * 60 * 60 * 24 * 5,
    maxSteps: 30,
    timeoutMs: 180_000
  }
];

const events: Record<string, AgentEvent[]> = {
  'task-demo': [
    { type: 'round.started', at: now - 120_000, taskId: 'task-demo', roundId: 'round-1', roundNumber: 1, inputType: 'user_prompt' },
    { type: 'round.answer', at: now - 90_000, taskId: 'task-demo', roundId: 'round-1', text: '（示例回答）' },
    { type: 'plan.ready', at: now - 88_000, taskId: 'task-demo', roundId: 'round-1', plan }
  ],
  'task-done': [
    { type: 'round.started', at: now - 90_000_000, taskId: 'task-done', roundId: 'r1', roundNumber: 1, inputType: 'user_prompt' },
    { type: 'report.ready', at: now - 89_000_000, taskId: 'task-done', roundId: 'r1', report: {
      protocol: 'desktop-agent/v1', type: 'execution_report', taskId: 'task-done', roundId: 'r1', planId: 'p1',
      status: 'completed', results: [], errors: [], nextAction: 'complete', createdAt: now - 89_000_000
    } },
    { type: 'task.completed', at: now - 88_900_000, taskId: 'task-done', summary: '已生成堆外内存排查报告' }
  ]
};

/** 预览与真机共用模型调用归并器；这里只补上预览已有的轮数，不另写用量算法。 */
export function mockTaskBudgetView(
  task: AgentTask,
  taskEvents: readonly AgentEvent[],
  rounds: number
): TaskBudgetView {
  const budget = task.budget ?? normalizeTaskBudget(task.maxRounds !== undefined ? { maxRounds: task.maxRounds } : undefined);
  const modelUsage = aggregateModelCallUsage(taskEvents, task.modelCallAccountingVersion);
  const usage = { rounds, modelCalls: modelUsage.modelCalls, tokens: modelUsage.tokens };
  return {
    budget,
    state: budgetStateOf({ budget, usage }),
    gate: canOpenRound({ budget, usage })
  };
}

/**
 * 浏览器预览里的轨迹样例：两答一败 + 汇总 + 综合。
 *
 * 和真机要保持同一种“未知”表达：网页通道没有 token，所以 usage 里是 null，
 * 不是 0。
 */
function mockTrace(conversationId: string): TraceEntry[] {
  const t = now;
  const base = { conversationId, at: t, turn: 1 };
  return [
    { ...base, seq: 1, step: 0, kind: 'turn', phase: 'start', status: 'running', startedAt: t, inputPreview: '分析一下这个工程为什么启动慢', meta: { executionMode: 'web', selectedCloudModels: 2 } },
    { ...base, seq: 2, step: 0, kind: 'event', phase: 'instant', stage: 'route', group: 'prepare', status: 'ok', reason: '用户问原因，按研究处理' },
    { ...base, seq: 3, step: 1, kind: 'step', phase: 'start', stage: 'answer', group: 'first', status: 'running', actorId: 'deepseek', actorLabel: 'DeepSeek', sourceType: 'web', startedAt: t + 100, inputPreview: '分析一下这个工程为什么启动慢' },
    { ...base, seq: 4, step: 2, kind: 'step', phase: 'start', stage: 'answer', group: 'first', status: 'running', actorId: 'chatgpt', actorLabel: 'ChatGPT', sourceType: 'web', startedAt: t + 100, inputPreview: '分析一下这个工程为什么启动慢' },
    { ...base, seq: 5, step: 3, kind: 'step', phase: 'start', stage: 'answer', group: 'first', status: 'running', actorId: 'hy4', actorLabel: 'Ollama · hy4', sourceType: 'local', startedAt: t + 100, inputPreview: '分析一下这个工程为什么启动慢' },
    { ...base, seq: 6, step: 1, kind: 'step', phase: 'end', status: 'ok', endedAt: t + 12_400, outputPreview: '先看启动脚本和依赖初始化顺序……', usage: { inputTokens: null, outputTokens: null }, meta: { outputChars: 320 } },
    { ...base, seq: 7, step: 2, kind: 'step', phase: 'end', status: 'failed', endedAt: t + 3_100, error: { code: 'auth', detail: '还没有配置 API Key' } },
    { ...base, seq: 8, step: 3, kind: 'step', phase: 'end', status: 'ok', endedAt: t + 28_700, outputPreview: '本地模型给出的排查顺序……', usage: { inputTokens: 820, outputTokens: 460 }, meta: { outputChars: 460 } },
    { ...base, seq: 9, step: 4, kind: 'step', phase: 'start', stage: 'lead', group: 'lead', status: 'running', actorId: 'deepseek', actorLabel: 'DeepSeek', sourceType: 'web', startedAt: t + 29_000, reason: '汇总' },
    { ...base, seq: 10, step: 4, kind: 'step', phase: 'end', status: 'ok', endedAt: t + 38_800, outputPreview: '【结论】启动慢主要来自……', usage: { inputTokens: null, outputTokens: null }, meta: { claims: 2, disputes: 1, gaps: 1 } },
    { ...base, seq: 11, step: 5, kind: 'step', phase: 'start', stage: 'synthesis', group: 'synthesis', status: 'running', actorId: 'system', actorLabel: '综合', sourceType: 'system', startedAt: t + 39_000 },
    { ...base, seq: 12, step: 5, kind: 'step', phase: 'end', status: 'ok', endedAt: t + 39_200, outputPreview: '3 个通道里 2 个给出了回答……', meta: { claims: 2, disputes: 1, gaps: 1, degraded: false } },
    { ...base, seq: 13, step: 0, kind: 'turn', phase: 'end', status: 'ok', endedAt: t + 39_300 }
  ];
}

export function createMockApi(): AgentApi {
  /** 预览里的终端窗口开关；让侧栏按钮在浏览器里也能真的开/关。 */
  const openTerminalWindows = new Set<string>(['term-preview-a1']);
  /** 预览里的 CLI 交互终端：点侧栏按钮时才创建，和真实实现一致。 */
  const cliTerminals = new Map<string, string>();
  // 模拟真实启动：设置里两个 CLI 都开着，终端会话已就绪，但默认不弹窗。
  cliTerminals.set('qoder', 'term-cli-qoder');
  cliTerminals.set('claude', 'term-cli-claude');
  const terminalWindowListeners = new Set<(event: { sessionId: string; open: boolean }) => void>();
  const notifyTerminalWindows = (sessionId: string, open: boolean) => {
    for (const listener of terminalWindowListeners) listener({ sessionId, open });
  };
  let capabilityDisabled: string[] = [];
  let expertiseDisabled: string[] = [];
  /** 浏览器预览读不到 .md：给一份静态清单让设置页能看，不假装有文件内容。 */
  const previewExpertise = (): ExpertiseView[] =>
    EXPERTISE_IDS.map(id => ({
      ...expertiseFallback(id),
      enabled: !expertiseDisabled.includes(id),
      source: 'builtin' as const,
      filePath: '（浏览器预览不读磁盘）',
      userPath: '（浏览器预览不读磁盘）',
      chars: 0
    }));
  let preset: PermissionPreset = 'workspace-write';
  // 预览里的工作区：一个真实目录名，让侧栏的分组标题不是占位符。第二个空
  // 工作区是为了能看到「还没有会话」那一行——只放一个有内容的组，折叠与空
  // 状态在预览里就永远走不到。
  let workspaces: WorkspaceEntry[] = [
    {
      workspaceId: 'ws-example',
      name: 'workspace',
      root: '/Users/example/workspace',
      createdAt: now - 1000 * 60 * 60 * 24 * 30,
      updatedAt: now - 1000 * 60 * 60 * 2
    },
    {
      workspaceId: 'ws-notes',
      name: '笔记整理',
      root: '/Users/example/notes',
      createdAt: now - 1000 * 60 * 60 * 24 * 7,
      updatedAt: now - 1000 * 60 * 60 * 24 * 7
    }
  ];
  let activeWorkspaceId = 'ws-example';
  let workspaceMode: 'knowledge' | 'engineering' = 'knowledge';
  let workspaceRoot = '/Users/example/workspace';
  let workspaceFolders: WorkspaceFolderState = {
    folders: [
      {
        folderId: 'folder-gateway',
        workspaceId: 'ws-example',
        name: '网关选型',
        createdAt: now - 1000 * 60 * 60 * 3,
        updatedAt: now - 1000 * 60 * 60 * 3
      }
    ],
    assignments: [
      { kind: 'conversation', itemId: 'conv-1', folderId: 'folder-gateway' }
    ]
  };
  const folderState = (): WorkspaceFolderState => ({
    folders: workspaceFolders.folders.map(item => ({ ...item })),
    assignments: workspaceFolders.assignments.map(item => ({ ...item }))
  });
  // 侧栏分组在预览里也要有东西可分：三问落在第一个工作区，一问故意不给归属，
  // 这样「未分组」那条回退路径也能看见，而不是只存在于单元测试里。
  let conversations: Conversation[] = [
    {
      conversationId: 'conv-1',
      title: 'Java 和 Go 谁更适合做网关',
      intent: 'answer',
      intentReason: '默认按问答处理',
      status: 'answered',
      channels: ['deepseek', 'chatgpt', 'gemini'],
      workspaceId: 'ws-example',
      workspaceMode: 'knowledge',
      createdAt: now - 1000 * 60 * 12,
      updatedAt: now - 1000 * 60 * 4
    },
    {
      conversationId: 'conv-2',
      title: '整理这周的阅读笔记',
      intent: 'answer',
      intentReason: '默认按问答处理',
      status: 'answered',
      channels: ['deepseek'],
      workspaceId: 'ws-example',
      workspaceMode: 'knowledge',
      createdAt: now - 1000 * 60 * 60 * 26,
      updatedAt: now - 1000 * 60 * 60 * 25
    },
    {
      conversationId: 'conv-3',
      title: '向量数据库的索引怎么选',
      intent: 'answer',
      intentReason: '默认按问答处理',
      status: 'answered',
      channels: ['deepseek', 'kimi'],
      workspaceId: 'ws-example',
      workspaceMode: 'knowledge',
      createdAt: now - 1000 * 60 * 60 * 24 * 3,
      updatedAt: now - 1000 * 60 * 60 * 24 * 3
    },
    {
      conversationId: 'conv-loose',
      title: '一个还没归类的问题',
      intent: 'answer',
      intentReason: '默认按问答处理',
      status: 'answered',
      channels: ['deepseek'],
      createdAt: now - 1000 * 60 * 60 * 24 * 5,
      updatedAt: now - 1000 * 60 * 60 * 24 * 5
    }
  ];
  // 预览环境不读盘：这里给的是「没配凭据」的真实形态，不是假的可搜状态。
  let searchSettings: SearchSettingsView = {
    hasKey: false,
    fromEnv: false,
    configPath: '/Users/example/Library/Application Support/ThinkFusion/search-config.json',
    fallbackOnly: true
  };

  const budgetViewOf = (taskId: string): TaskBudgetView => {
    const task = tasks.find(item => item.taskId === taskId);
    if (!task) throw new Error(`预览环境找不到任务：${taskId}`);
    const taskEvents = events[taskId] ?? [];
    const rounds = taskEvents.filter(event => event.type === 'round.started').length;
    return mockTaskBudgetView(task, taskEvents, rounds);
  };

  const memory: AgentApi['memory'] = {
    status: async () => ({
      state: 'degraded',
      detail: '浏览器预览没有记忆库（真实应用在 userData/memory.sqlite）',
      file: '（预览不读磁盘）',
      schemaVersion: 0,
      records: 0,
      candidates: 0,
      migration: 'absent',
      settings: MEMORY_DEFAULTS,
      enabled: false
    }),
    getSettings: async () => MEMORY_DEFAULTS,
    setSettings: async patch => ({ ...MEMORY_DEFAULTS, ...patch }),
    listCandidates: async () => [],
    listRecords: async () => [],
    getRecord: async () => null,
    remember: async () => { throw new Error('预览环境不能写记忆'); },
    patchRecord: async () => null,
    deleteRecord: async () => false,
    conflicts: async () => [],
    refute: async () => null,
    expire: async () => null,
    archive: async () => null,
    supersede: async () => null,
    getUsage: async () => null,
    listUsage: async () => [],
    audit: async () => [],
    auditGlobalProvenance: async () => ({
      generatedAt: Date.now(),
      total: 0,
      explicitGlobal: 0,
      legacyFallback: 0,
      sourceUnverified: 0,
      reviewRequired: 0,
      items: []
    }),
    exportAll: async () => ({ version: 1, exportedAt: Date.now(), records: [], candidates: [] }),
    exportToFile: async () => { throw new Error('预览环境不能导出到磁盘'); },
    importAll: async () => ({ imported: 0, archivedForConflict: 0 }),
    links: async () => [],
    extract: async () => { throw new Error('预览环境不能抽取候选'); },
    listEnhancers: async () => [],
    saveEnhancerConfig: async () => { throw new Error('预览环境不能配置外部记忆增强器'); }
  };

  return {
    memory,
    getSearchSettings: async () => searchSettings,
    saveSearchSettings: async patch => {
      searchSettings = {
        ...searchSettings,
        provider: patch.provider ?? undefined,
        hasKey: !!patch.apiKey,
        fromEnv: false,
        fallbackOnly: !patch.provider
      };
      return searchSettings;
    },
    testSearchSettings: async () => ({ ok: false, note: '预览环境不发真实请求' }),
    submitPrompt: async () => tasks[0],
    getTask: async taskId => tasks.find(task => task.taskId === taskId) ?? null,
    getTaskHistory: async () => tasks,
    getTaskEvents: async taskId => events[taskId] ?? [],
    listMcpServers: async () => [],
    importMcpServers: async () => [],
    saveMcpServer: async () => { throw new Error('预览环境不写 MCP 配置'); },
    removeMcpServer: async () => undefined,
    connectMcpServer: async () => { throw new Error('预览环境不连接 MCP 服务器'); },
    disconnectMcpServer: async () => null,
    refreshMcpServer: async () => { throw new Error('预览环境不连接 MCP 服务器'); },
    setMcpServerTools: async () => { throw new Error('预览环境不写 MCP 配置'); },
    setMcpServerEnabled: async () => { throw new Error('预览环境不写 MCP 配置'); },
    listHooks: async () => [],
    reloadHooks: async () => ({ entries: [], errors: [], path: '' }),
    saveHooks: async () => ({ entries: [], errors: [] }),
    listSkills: async () => [],
    importSkill: async () => { throw new Error('预览环境不导入技能'); },
    previewSkill: async () => { throw new Error('预览环境不预览技能'); },
    setSkillEnabled: async () => { throw new Error('预览环境不写技能'); },
    uninstallSkill: async () => { throw new Error('预览环境不卸载技能'); },
    listPlugins: async () => [],
    installPlugin: async () => { throw new Error('预览环境不安装插件'); },
    setPluginEnabled: async () => { throw new Error('预览环境不启用插件'); },
    upgradePlugin: async () => { throw new Error('预览环境不升级插件'); },
    rollbackPlugin: async () => { throw new Error('预览环境不回退插件'); },
    setPluginPreference: async () => { throw new Error('预览环境不改插件偏好'); },
    uninstallPlugin: async () => { throw new Error('预览环境不卸载插件'); },
    getTaskExecutions: async taskId =>
      buildExecutionHistory({
        task: tasks.find(task => task.taskId === taskId) ?? null,
        events: events[taskId] ?? []
      }),
    getTaskContext: async taskId => projectContextState(events[taskId] ?? []),
    getTaskBudget: async taskId => budgetViewOf(taskId),
    // 预览只改内存中的预算；写入后的读数与 getTaskBudget 走同一份归并结果。
    setTaskBudget: async input => {
      const task = tasks.find(item => item.taskId === input.taskId);
      if (!task) throw new Error(`预览环境找不到任务：${input.taskId}`);
      const budget = extendTaskBudget(task.budget, {
        ...(input.maxRounds !== undefined ? { maxRounds: input.maxRounds } : {}),
        ...(input.maxModelCalls !== undefined ? { maxModelCalls: input.maxModelCalls } : {}),
      });
      task.budget = budget;
      if (budget.maxRounds !== undefined) task.maxRounds = budget.maxRounds;
      return { ...budgetViewOf(task.taskId), status: task.status };
    },
    // 预览环境只改内存里的任务记录，让换源入口可点可看；不执行、不调模型。
    switchTaskSource: async input => {
      const task = tasks.find(item => item.taskId === input.taskId);
      if (!task) throw new Error(`预览环境找不到任务：${input.taskId}`);
      const from = task.executionPolicy?.selectedSourceId ?? task.debateAgentIds?.[0] ?? '';
      const to = input.source.kind === 'web' ? `web:${input.source.id}` : input.source.id;
      if (from === to) throw new Error('这已经是任务当前主源，没有换源。');
      task.executionPolicy = task.executionPolicy
        ? { ...task.executionPolicy, selectedSourceId: to }
        : { version: 1, profile: 'existing', selectedSourceId: to, origin: 'submission' };
      task.debateAgentIds = [to];
      task.sourceSwitches = [
        ...(task.sourceSwitches ?? []),
        {
          at: Date.now(),
          from,
          to,
          ...(input.source.label ? { toLabel: input.source.label } : {}),
          sessionReset: false
        }
      ].slice(-20);
      return {
        task,
        from,
        to,
        ...(input.source.label ? { toLabel: input.source.label } : {}),
        removedMembers: [],
        sessionReset: false
      };
    },
    // 预览环境不会真的开轮：只回门禁读数，让「换手段再来一轮」这条入口在预览里可点可看。
    queueTaskInstruction: async input => ({
      queued: true as const,
      replaced: false,
      interrupting: true,
      at: Date.now(),
      status: 'executing' as const,
      ...(input.taskId ? {} : {})
    }),
    continueWithUserInstruction: async input => {
      const task = tasks.find(item => item.taskId === input.taskId);
      if (!task) throw new Error(`预览环境找不到任务：${input.taskId}`);
      const view = budgetViewOf(task.taskId);
      return {
        roundId: 'round-preview',
        roundNumber: view.state.usage.rounds + 1,
        fromStatus: task.status,
        means: [],
        gate: view.gate,
        status: 'planning'
      };
    },
    setTaskAutoContinue: async input => {
      const task = tasks.find(item => item.taskId === input.taskId);
      return { autoContinue: input.autoContinue, previous: task?.autoContinue !== false, status: task?.status ?? 'report_pending' };
    },
    approvePlan: async () => undefined,
    rejectPlan: async () => undefined,
    approveStep: async () => undefined,
    rejectStep: async () => undefined,
    answerStepQuestion: async () => undefined,
    cancelTask: async () => undefined,
    pauseTask: async () => undefined,
    resumeTask: async () => undefined,
    resumeTaskAndApprove: async () => ({ status: 'executing' as const }),
    resumeTaskWithInstruction: async input => ({
      roundId: 'round-preview',
      roundNumber: 1,
      fromStatus: tasks.find(item => item.taskId === input.taskId)?.status ?? 'blocked',
      status: 'planning' as const
    }),
    reviseTaskGoal: async () => ({
      kind: 'optimize' as const,
      nextVersion: 1,
      versionChanged: false,
      requiresUserConfirmation: false,
      impactedTaskIds: [],
      inheritedTaskIds: [],
      reason: 'mock'
    }),
    recheckVerification: async () => ({ verified: true, reasons: [] }),
    listWorkflows: async () => [],
    runWorkflow: async () => {
      throw new Error('预览模式不执行工作流');
    },
    acceptUnverified: async () => undefined,
    resumeRepair: async () => undefined,
    setReviewDisposition: async () => undefined,
    answerClarification: async () => undefined,
    deleteTask: async () => undefined,
    getCliAgents: async () => [
      {
        id: 'qoder',
        label: 'Qoder CLI',
        command: 'qoder',
        args: ['-p', '{task}', '--output-format', 'json'],
        interactiveArgs: [],
        glyph: 'Q',
        headless: 'verified',
        enabled: true,
        detected: true,
        executable: '/preview/bin/qoder',
        version: '1.1.89',
        available: true
      },
      {
        id: 'claude',
        label: 'Claude CLI',
        command: 'claude',
        args: ['-p', '{task}', '--output-format', 'json'],
        interactiveArgs: [],
        glyph: 'C',
        headless: 'verified',
        enabled: true,
        detected: true,
        executable: '/preview/bin/claude',
        version: '2.1.325',
        available: true
      }
    ],
    setCliAgentEnabled: async () => [],
    getCliCapabilities: async () => [],
    verifyCliAgent: async () => ({ ok: false, version: null, error: '预览模式不能运行真实 CLI 验证' }),
    verifyCliNative: async () => ({ ok: false, error: '预览模式不能运行真实 CLI 验证', recorded: [] }),
    delegateCliSubtask: async () => {
      throw new Error('预览模式不能派发真实 CLI 子任务');
    },
    pickCliExecutable: async () => ({ canceled: true }),
    setCliSoftwareSource: async () => [],
    attachTerminal: async sessionId => ({
      sessionId,
      cols: 120,
      rows: 30,
      backlog: `预览终端 ${sessionId}\n$ `,
      cursor: 10,
      dropped: 0,
      exited: sessionId.endsWith('c3'),
      ...(sessionId.endsWith('c3') ? { exitCode: 0 } : {})
    }),
    // 预览模式固定两个会话：一个运行中、一个已退出，用来检查右侧栏
    // 「一个终端一个按钮」和状态点，不需要真实 PTY。
    listTerminals: async () => [
      ...[...cliTerminals].map(([cliId, sessionId]) => ({
        sessionId,
        pid: 2000,
        shell: '/bin/zsh',
        cwd: `/preview/${cliId}`,
        cols: 120,
        rows: 30,
        exited: false,
        pending: 0
      })),
      {
        sessionId: 'term-preview-a1',
        pid: 1001,
        shell: '/bin/zsh',
        cwd: '/preview/repo-a',
        cols: 120,
        rows: 30,
        exited: false,
        pending: 0
      },
      {
        sessionId: 'term-preview-b2',
        pid: 1002,
        shell: '/bin/zsh',
        cwd: '/preview/repo-b',
        cols: 120,
        rows: 30,
        exited: false,
        pending: 0
      },
      {
        sessionId: 'term-preview-c3',
        pid: 1003,
        shell: '/bin/zsh',
        cwd: '/preview/repo-c',
        cols: 120,
        rows: 30,
        exited: true,
        exitCode: 0,
        pending: 0
      }
    ],
    listTerminalWindows: async () => [...openTerminalWindows],
    closeTerminalWindow: async sessionId => {
      if (openTerminalWindows.delete(sessionId)) notifyTerminalWindows(sessionId, false);
    },
    onTerminalEnded: () => () => undefined,
    onTerminalWindow: listener => {
      terminalWindowListeners.add(listener);
      return () => {
        terminalWindowListeners.delete(listener);
      };
    },
    setTerminalPane: async () => undefined,
    onTerminalSelect: () => () => undefined,
    detachTerminal: async sessionId => {
      if (!openTerminalWindows.has(sessionId)) {
        openTerminalWindows.add(sessionId);
        notifyTerminalWindows(sessionId, true);
      }
    },
    openCliTerminal: async cliId => {
      const existing = cliTerminals.get(cliId);
      if (existing) return existing;
      const sessionId = `term-cli-${cliId}`;
      cliTerminals.set(cliId, sessionId);
      if (!openTerminalWindows.has(sessionId)) {
        openTerminalWindows.add(sessionId);
        notifyTerminalWindows(sessionId, true);
      }
      return sessionId;
    },
    listCliTerminals: async () =>
      [...cliTerminals.entries()].map(([id, sessionId]) => ({
        id,
        sessionId,
        running: true,
        open: openTerminalWindows.has(sessionId)
      })),
    writeTerminal: async () => undefined,
    resizeTerminal: async () => undefined,
    closeTerminal: async () => undefined,
    onTerminalData: () => () => undefined,
    getTaskWorktree: async taskId => ({
      taskId,
      rootDir: '/preview/project',
      dir: `/preview/worktrees/project-${taskId}-abc123`,
      branch: `tf/${taskId}-abc123`,
      baseBranch: 'main',
      baseCommit: 'abc1234',
      createdAt: Date.now(),
      exists: true,
      dirty: false,
      changedFiles: [],
      ahead: 0,
      merged: false
    }),
    openTaskWorktree: async () => ({ opened: false, error: '预览模式没有工作树' }),
    copyTaskWorktreePath: async () => undefined,
    getTaskWorktreeDiff: async taskId => ({
      dir: `/preview/${taskId}`,
      branch: `tf/${taskId}`,
      diff: '',
      untracked: [],
      truncated: false
    }),
    commitTaskWorktree: async () => {
      throw new Error('预览模式没有工作树');
    },
    mergeTaskWorktree: async taskId => ({
      taskId,
      branch: `tf/${taskId}`,
      commit: 'preview',
      message: '预览模式没有合并'
    }),
    removeTaskWorktree: async () => undefined,
    setFilePreviewPane: async () => undefined,
    readFilePreview: async input => ({
      ok: true,
      requestedPath: input.path,
      resolvedPath: input.path.startsWith('/') ? input.path : `/preview/project/${input.path}`,
      displayPath: input.path,
      name: input.path.split('/').slice(-1)[0] ?? input.path,
      workspaceRoot: '/preview/project',
      workspaceName: 'preview',
      kind: 'source',
      lines: [{ number: input.line ?? 1, text: '// 预览模式：真实内容由主进程读取' }],
      startLine: input.line ?? 1,
      endLine: input.line ?? 1,
      totalLines: input.line ?? 1,
      ...(input.line ? { targetLine: input.line } : {})
    }),
    copyFilePath: async () => ({ ok: true }),
    getCollaborationPlanView: async () => null,
    getCollaborationDetails: async () => null,
    getCollaborationSettings: async () => null,
    setCollaborationMode: async () => null,
    getPermissionPreset: async () => preset,
    setPermissionPreset: async (next: PermissionPreset) => {
      preset = next;
      return { preset, approvalPolicy: 'ask' as const };
    },
    chooseDirectory: async () => '/Users/example/workspace',
    getPlatform: async () => 'darwin',
    getRuntimeInfo: async () => ({
      appVersion: 'preview',
      packaged: false,
      userData: '/tmp/thinkfusion-preview',
      appData: '/tmp',
      resourcesPath: '/tmp/thinkfusion-preview',
      electron: 'preview',
      chrome: 'preview',
      node: 'preview',
      platform: 'darwin',
      arch: 'arm64'
    }),
    getDeepSeekStatus: async (): Promise<DeepSeekStatus> => ({
      url: 'https://chat.deepseek.com/',
      pageReady: true,
      loggedIn: true,
      hasInput: true,
      hasSendButton: true,
      generating: false,
      messageCount: 3
    }),
    getDeepSeekDiagnostics: async () => ({
      probeVersion: 'mock',
      url: 'https://chat.deepseek.com/',
      title: 'DeepSeek',
      status: {
        url: 'https://chat.deepseek.com/',
        pageReady: true,
        loggedIn: true,
        hasInput: true,
        hasSendButton: true,
        generating: false,
        messageCount: 3
      },
      selectors: {},
      view: { x: Math.round(window.innerWidth * 0.58), y: 0, width: computeSplit(window.innerWidth, null) - 10, height: window.innerHeight },
      dragging: false,
      probe: {
        hasInput: true,
        inputKind: 'contenteditable',
        hasSendButton: true,
        generating: false,
        messageCount: 3,
        composerChars: 0,
        lastTextPreview: '（mock 诊断数据）',
        selectorHits: { 'input:#chat-input': 1, 'input:div[contenteditable="true"]': 1 },
        chosen: { input: '#chat-input' }
      }
    }),
    // Mirrors the main process's split so the browser preview reserves the same
    // column the native page view would occupy. There is no native view here,
    // so a drag just reports the clamped width straight back.
    getLayout: async () => ({ split: computeSplit(window.innerWidth, null), collapsed: false }),
    setSplit: async (value: number) => ({ split: computeSplit(window.innerWidth, value), collapsed: false }),
    setPageDragging: async () => undefined,
    getAppearance: async () => ({ ...DEFAULT_APPEARANCE }),
    setAppearance: async patch => {
      const current = { ...DEFAULT_APPEARANCE };
      return mergeAppearance(current, patch);
    },
    resetAppearance: async () => ({ ...DEFAULT_APPEARANCE }),
    getSources: async () => ({
      sources: [...PAGE_SOURCES],
      activeId: PAGE_SOURCES[0].id,
      planningId: PAGE_SOURCES[0].id,
      loading: false,
      openOnLaunch: true,
      webViewsOpen: true
    }),
    setSource: async (id: string) => ({
      sources: [...PAGE_SOURCES],
      activeId: id,
      planningId: PAGE_SOURCES[0].id,
      loading: false,
      openOnLaunch: true,
      webViewsOpen: true
    }),
    getViewBounds: async () => ({}),
    // The preview keeps its edits in memory: there is no user-data directory in
    // a browser tab, and the point of the mock is that the panel renders both
    // states, not that it survives a reload.
    saveSource: async (id: string, patch: { url?: string; enabled?: boolean }) => ({
      sources: PAGE_SOURCES.map(source => (source.id === id ? { ...source, ...patch } : source)),
      activeId: PAGE_SOURCES[0].id,
      planningId: PAGE_SOURCES[0].id,
      loading: false,
      openOnLaunch: true,
      webViewsOpen: true
    }),
    addSource: async (input: { label: string; url: string }) => ({
      sources: [
        ...PAGE_SOURCES,
        {
          id: `custom-${input.label}`,
          label: input.label,
          glyph: input.label[0] ?? '?',
          url: input.url,
          hosts: [],
          planning: false,
          enabled: true,
          custom: true
        }
      ],
      activeId: PAGE_SOURCES[0].id,
      planningId: PAGE_SOURCES[0].id,
      loading: false,
      openOnLaunch: true,
      webViewsOpen: true
    }),
    removeSource: async () => ({
      sources: [...PAGE_SOURCES],
      activeId: PAGE_SOURCES[0].id,
      planningId: PAGE_SOURCES[0].id,
      loading: false,
      openOnLaunch: true,
      webViewsOpen: true
    }),
    setSourcesOpenOnLaunch: async (open: boolean) => ({
      sources: [...PAGE_SOURCES],
      activeId: PAGE_SOURCES[0].id,
      planningId: PAGE_SOURCES[0].id,
      loading: false,
      openOnLaunch: open,
      webViewsOpen: open
    }),
    // There is no native page to reload in the preview; the button still has to
    // exist and still has to bounce back to "not loading".
    reloadPage: async () => ({
      sources: [...PAGE_SOURCES],
      activeId: PAGE_SOURCES[0].id,
      planningId: PAGE_SOURCES[0].id,
      loading: false,
      openOnLaunch: true,
      webViewsOpen: true
    }),
    getIdentity: async () => ({ name: '本机用户', initial: '本', device: '这台 Mac' }),
    setDisplayName: async (name: string) => ({
      name: name || '本机用户',
      initial: (name || '本机用户').slice(0, 1),
      device: '这台 Mac'
    }),
    // No native views in the browser preview, so a detach is just a flag: the
    // page header still has to render both states.
    getPageState: async () => ({ detachedId: null, collapsed: false }),
    detachPage: async (sourceId?: string) => ({ detachedId: sourceId ?? PAGE_SOURCES[0].id, collapsed: false }),
    reattachPage: async () => ({ detachedId: null, collapsed: false }),
    setPageCollapsed: async (collapsed: boolean) => ({ detachedId: null, collapsed }),
    learnSelectors: async (sourceId?: string) => ({
      sourceId: sourceId ?? PAGE_SOURCES[0].id,
      learned: [],
      intact: ['input', 'sendButton', 'assistant'],
      failed: [],
      probe: { hasInput: true, hasSendButton: true, messageCount: 3, viewportWidth: window.innerWidth },
      message: '（mock）现有选择器都还命中，不需要更新'
    }),
    submitConversation: async (input: { text: string }) => ({
      conversationId: 'mock-conversation',
      title: input.text.slice(0, 42),
      intent: 'answer' as const,
      intentReason: '默认按问答处理',
      status: 'answered' as const,
      channels: ['deepseek'],
      createdAt: Date.now(),
      updatedAt: Date.now()
    }),
    classifyIntent: async () => ({ intent: 'answer' as const, reason: '默认按问答处理' }),
    routeConversation: async (input: { text: string; workspaceMode: 'knowledge' | 'engineering'; hasProject: boolean }) => ({
      workspaceMode: input.workspaceMode,
      taskKind: input.workspaceMode === 'knowledge' ? ('answer' as const) : input.hasProject ? ('engineering_analysis' as const) : ('clarify' as const),
      reason: '（mock）预览',
      source: 'rule' as const
    }),
    getWorkspace: async () => ({ workspaceMode, workspaceRoot, activeWorkspaceId }),
    setWorkspace: async (patch: { workspaceMode?: 'knowledge' | 'engineering'; workspaceRoot?: string; activeWorkspaceId?: string }) => {
      if (patch.workspaceMode) workspaceMode = patch.workspaceMode;
      if (typeof patch.workspaceRoot === 'string') workspaceRoot = patch.workspaceRoot;
      if (typeof patch.activeWorkspaceId === 'string') activeWorkspaceId = patch.activeWorkspaceId;
      return { workspaceMode, workspaceRoot, activeWorkspaceId };
    },
    getWorkspaces: async () => [...workspaces],
    addWorkspace: async (input: { root: string; name?: string }) => {
      const existing = workspaces.find(item => item.root === input.root);
      if (existing) {
        activeWorkspaceId = existing.workspaceId;
        workspaceRoot = existing.root;
        return { workspace: existing, created: false, workspaces: [...workspaces] };
      }
      const entry: WorkspaceEntry = {
        workspaceId: `ws-${String(Date.now())}`,
        name: input.name ?? input.root.split('/').filter(Boolean).pop() ?? input.root,
        root: input.root,
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      workspaces = [...workspaces, entry];
      activeWorkspaceId = entry.workspaceId;
      workspaceRoot = entry.root;
      return { workspace: entry, created: true, workspaces: [...workspaces] };
    },
    renameWorkspace: async (input: { workspaceId: string; name: string }) => {
      // 和主进程保持同一条规则：空名字拒绝。预览若默默接受，界面上就看不出
      // 「重命名失败要就地报错」这条路径。
      const name = input.name.trim();
      if (!name) throw new Error('工作区名字不能是空的。');
      const existing = workspaces.find(item => item.workspaceId === input.workspaceId);
      if (!existing) throw new Error('这个工作区已经不在了。');
      workspaces = workspaces.map(item =>
        item.workspaceId === input.workspaceId ? { ...item, name, updatedAt: Date.now() } : item
      );
      return { workspace: workspaces.find(item => item.workspaceId === input.workspaceId)!, workspaces: [...workspaces] };
    },
    removeWorkspace: async (workspaceId: string) => {
      const removed = workspaces.find(item => item.workspaceId === workspaceId);
      if (!removed) throw new Error('这个工作区已经不在了。');
      workspaces = workspaces.filter(item => item.workspaceId !== workspaceId);
      const removedFolderIds = new Set(
        workspaceFolders.folders
          .filter(item => item.workspaceId === workspaceId)
          .map(item => item.folderId)
      );
      workspaceFolders = {
        folders: workspaceFolders.folders.filter(item => item.workspaceId !== workspaceId),
        assignments: workspaceFolders.assignments.filter(item => !removedFolderIds.has(item.folderId))
      };
      // 会话不删，只掉出分组：和主进程一样返回被清掉归属的条数。
      let clearedConversations = 0;
      conversations = conversations.map(item => {
        if (item.workspaceId !== workspaceId) return item;
        clearedConversations += 1;
        const next = { ...item };
        delete next.workspaceId;
        return next;
      });
      if (activeWorkspaceId === workspaceId) {
        activeWorkspaceId = '';
        workspaceRoot = '';
      }
      return {
        workspaces: [...workspaces],
        removed,
        clearedConversations,
        removedFolders: removedFolderIds.size
      };
    },
    getWorkspaceFolders: async () => folderState(),
    addWorkspaceFolder: async (input: { workspaceId: string; name: string }) => {
      const workspace = workspaces.find(item => item.workspaceId === input.workspaceId);
      if (!workspace) throw new Error('这个工作区已经不在了。');
      const name = input.name.trim();
      if (!name) throw new Error('目录名字不能是空的。');
      if (workspaceFolders.folders.some(item => item.workspaceId === input.workspaceId && item.name === name)) {
        throw new Error('这个工作区已有同名目录。');
      }
      const folder = {
        folderId: `folder-${String(Date.now())}`,
        workspaceId: input.workspaceId,
        name,
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      workspaceFolders = { ...workspaceFolders, folders: [...workspaceFolders.folders, folder] };
      return { folder, state: folderState() };
    },
    renameWorkspaceFolder: async (input: { folderId: string; name: string }) => {
      const name = input.name.trim();
      if (!name) throw new Error('目录名字不能是空的。');
      const folder = workspaceFolders.folders.find(item => item.folderId === input.folderId);
      if (!folder) throw new Error('这个目录已经不在了。');
      if (workspaceFolders.folders.some(item =>
        item.folderId !== folder.folderId && item.workspaceId === folder.workspaceId && item.name === name
      )) {
        throw new Error('这个工作区已有同名目录。');
      }
      workspaceFolders = {
        ...workspaceFolders,
        folders: workspaceFolders.folders.map(item =>
          item.folderId === input.folderId ? { ...item, name, updatedAt: Date.now() } : item
        )
      };
      return { folder: { ...folder, name }, state: folderState() };
    },
    removeWorkspaceFolder: async (folderId: string) => {
      const folder = workspaceFolders.folders.find(item => item.folderId === folderId);
      if (!folder) throw new Error('这个目录已经不在了。');
      const before = workspaceFolders.assignments.length;
      workspaceFolders = {
        folders: workspaceFolders.folders.filter(item => item.folderId !== folderId),
        assignments: workspaceFolders.assignments.filter(item => item.folderId !== folderId)
      };
      return {
        folder,
        cleared: before - workspaceFolders.assignments.length,
        state: folderState()
      };
    },
    assignWorkspaceFolder: async (input: {
      kind: 'conversation' | 'task';
      itemId: string;
      folderId: string | null;
    }) => {
      if (input.folderId !== null) {
        const folder = workspaceFolders.folders.find(item => item.folderId === input.folderId);
        if (!folder) throw new Error('这个目录已经不在了。');
      }
      const assignments = workspaceFolders.assignments.filter(item =>
        !(item.kind === input.kind && item.itemId === input.itemId)
      );
      if (input.folderId !== null) {
        assignments.push({ kind: input.kind, itemId: input.itemId, folderId: input.folderId });
      }
      workspaceFolders = { ...workspaceFolders, assignments };
      return { state: folderState() };
    },
    updateConversationConfig: async (input: { conversationId: string; executionConfig?: unknown }) => ({
      conversationId: input.conversationId,
      title: '',
      intent: 'answer' as const,
      intentReason: '默认按问答处理',
      status: 'answered' as const,
      channels: [],
      executionConfig: input.executionConfig as never,
      createdAt: Date.now(),
      updatedAt: Date.now()
    }),
    followupConversation: async (input: { conversationId: string; text: string; executionConfig?: unknown }) => ({
      conversationId: input.conversationId,
      title: input.text.slice(0, 42),
      intent: 'answer' as const,
      intentReason: '默认按问答处理',
      status: 'answered' as const,
      channels: ['deepseek'],
      createdAt: Date.now(),
      updatedAt: Date.now()
    }),
    getConversations: async () => conversations,
    getConversation: async conversationId => conversations.find(item => item.conversationId === conversationId) ?? null,
    getConversationMessages: async () => [],
    getConversationRunEvents: async () => [],
    exportTaskDiagnostics: async () => '/tmp/mock-diagnostics.json',
    getTrace: async ({ conversationId }: { conversationId: string }) => {
      const entries = mockTrace(conversationId);
      return {
        entries,
        hasMore: false,
        source: 'trace' as const,
        totals: aggregateTotals(foldTrace(entries))
      };
    },
    cancelConversation: async () => undefined,
    resetSourceSession: async () => { throw new Error('预览环境不管理来源会话'); },
    deleteConversation: async (conversationId: string) => {
      conversations = conversations.filter(item => item.conversationId !== conversationId);
      return { cleaned: [], reset: [], failed: [] };
    },
    exportConversation: async () => null,
    getCapabilities: async () => describeCapabilities(capabilityDisabled),
    setCapabilityEnabled: async (id: string, enabled: boolean) => {
      capabilityDisabled = enabled
        ? capabilityDisabled.filter(item => item !== id)
        : [...new Set([...capabilityDisabled, id])];
      return describeCapabilities(capabilityDisabled);
    },
    getExpertise: async () => previewExpertise(),
    setExpertiseEnabled: async (id: string, enabled: boolean) => {
      expertiseDisabled = enabled
        ? expertiseDisabled.filter(item => item !== id)
        : [...new Set([...expertiseDisabled, id])];
      return previewExpertise();
    },
    // 预览环境没有系统对话框：返回空数组等价于「用户取消了」，界面行为一致。
    chooseAttachments: async () => [],
    // 浏览器预览里没有真实的网页视图，也没有文件系统：不假装保存成功。
    savePageDocument: async () => { throw new Error('浏览器预览里不能读取网页或写文件'); },
    // 预览里没有真实页面：给一份示例列表，好检查「保存网页对话」的多选面板。
    revertTaskSnapshot: async (taskId: string) => ({ taskId, restored: [], removed: [], failed: [] }),
    embeddingStatus: async () => ({ ollama: { available: false, models: [], detail: '预览环境没有 Ollama' }, openai: { configured: false, detail: '预览环境没有 Key' } }),
    embedTexts: async () => { throw new Error('浏览器预览里不能调用 embedding'); },
    getCodeIndexStatus: async () => ({ projectId: 'preview', generation: null, files: 0, nodes: 0, edges: 0, docs: 0, vectors: 0 }),
    buildCodeIndex: async () => ({ projectId: 'preview', generation: 1, files: 12, nodes: 40, edges: 80, docs: 30, vectors: 0, complete: true, truncated: false, warnings: [] }),
    buildCodeVectors: async () => ({ count: 0, model: 'preview' }),
    searchCodeIndex: async () => ({ items: [], sources: { graph: false, fullText: false, memory: false, vector: false }, warnings: ['预览环境没有真实工程'], stale: true }),
    rememberCodeMemory: async () => { throw new Error('预览环境不能写工程记忆'); },
    listCodeMemories: async () => [],
    linkCodeMemory: async () => { throw new Error('预览环境不能关联记忆'); },
    getCodeIntelligenceConfig: async () => ({ mode: 'local', cgcEnabled: true, graphitiEnabled: true, neo4jUrl: '', neo4jUser: 'neo4j', managed: false, autoStart: false, autoStop: false, neo4jHome: '', passwordConfigured: false }),
    setCodeIntelligenceConfig: async () => ({ mode: 'local', cgcEnabled: true, graphitiEnabled: true, neo4jUrl: '', neo4jUser: 'neo4j', managed: false, autoStart: false, autoStop: false, neo4jHome: '', passwordConfigured: false }),
    testCodeIntelligence: async () => ({ configured: false, mode: 'local', cgc: 'disabled', graphiti: 'disabled', detail: '预览环境', lastCheckedAt: Date.now() }),
    managedCodeIntelligence: async action => ({ action, status: 'unavailable', detail: '预览环境' }),
    deleteCodeIndex: async () => ({ local: {}, external: 0, warnings: ['预览环境'] }),
    watchCodeIndex: async () => ({ watching: false }),
    unwatchCodeIndex: async () => undefined,
    extractPage: async () => ({
      sourceLabel: 'ChatGPT',
      pageTitle: '消防安全通知',
      url: 'https://chatgpt.com/c/demo',
      items: [
        { index: 0, role: 'user', title: '帮我把消防安全的通知整理一下', excerpt: '帮我把消防安全的通知整理一下，顺便看看有没有反诈的内容。', chars: 31 },
        { index: 1, role: 'assistant', title: '校园消防安全指南', excerpt: '@师生家长，这份校园消防安全指南请收藏。来源 | 中国消防微博', chars: 42 },
        { index: 2, role: 'assistant', title: '鄂邑反诈日报', excerpt: '警方提醒：近期出现冒充快递客服的诈骗电话，请勿向任何人透露验证码。', chars: 68 },
        { index: 3, role: 'assistant', title: '假召回 真骗局', excerpt: '国家反诈中心提醒：接到自称商家的召回电话，先挂断再通过官方渠道核实。', chars: 55 }
      ],
      totalChars: 196,
      transcriptChars: 900
    }),
    getChannelStatuses: async () => [],
    getExecutionDefaults: async () => ({
      executionMode: 'web' as const,
      selectedCloudModels: [],
      fallbackEnabled: false,
      privacyMode: 'allow-cloud' as const
    }),
    setExecutionDefaults: async config => ({
      executionMode: 'web' as const,
      selectedCloudModels: [],
      fallbackEnabled: false,
      privacyMode: 'allow-cloud' as const,
      ...config
    }),
    getExecutionOptions: async () => ({
      modes: ['web', 'local', 'cloud', 'hybrid'],
      webChannels: [],
      localModels: ['local-test:7b'],
      cloudMembers: [
        { id: 'openai:gpt-4o-mini', label: 'OpenAI · gpt-4o-mini', hasKey: false },
        { id: 'deepseek:deepseek-v4-flash', label: 'DeepSeek · deepseek-v4-flash', hasKey: false },
        ...OPENCODE_GO_MODELS.map(model => ({
          id: `opencode-go:${model}`,
          label: `OpenCode Go · ${model}`,
          hasKey: false
        }))
      ],
      cloudProviders: [
        { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', models: ['gpt-4o-mini'], catalog: ['gpt-4o-mini'], hasKey: false },
        { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-v4-flash', 'deepseek-v4-pro'], catalog: ['deepseek-v4-flash', 'deepseek-v4-pro'], hasKey: false },
        {
          id: 'opencode-go',
          label: 'OpenCode Go',
          baseUrl: 'https://opencode.ai/inference/go/openai/v1',
          models: [...OPENCODE_GO_MODELS],
          catalog: [...OPENCODE_GO_MODELS],
          hasKey: false,
          note: '订阅制：额度按模型月度上限算，本界面不估算单价'
        }
      ],
      providers: [],
      debateCandidates: [
        { id: 'chatgpt', label: 'ChatGPT', type: 'web', available: true },
        { id: 'kimi', label: 'Kimi', type: 'web', available: true },
        { id: 'ollama:local-test:7b', label: 'Ollama · local-test:7b', type: 'local', available: true },
        { id: 'openai:gpt-4o-mini', label: 'OpenAI · gpt-4o-mini', type: 'cloud', available: false, detail: '浏览器预览里没有 API Key' }
      ]
    }),
    setApiKey: async ({ id }) => ({ id, configured: true }),
    removeApiKey: async id => ({ id, configured: false }),
    setCloudConfig: async ({ id, baseUrl, models }) => ({
      id, label: id, baseUrl: baseUrl ?? '', models: models ?? [], catalog: models ?? [], hasKey: false
    }),
    setCloudModels: async ({ id, models }) => ({
      id, label: id, baseUrl: '', models, catalog: models, hasKey: false
    }),
    addCloudProvider: async ({ catalogId, label, baseUrl, models }) => ({
      id: `user:${catalogId}`,
      label: label ?? catalogId,
      baseUrl: baseUrl ?? '',
      models: models ?? [],
      hasKey: false,
      custom: true
    }),
    removeCloudProvider: async id => ({ id, removed: true }),
    discoverCloudModels: async () => { throw new Error('浏览器预览里不能访问云端接口'); },
    getProviderHealth: async () => ({}),
    getCollaborationRecords: async () => [],
    getUsage: async () => null,
    startDebate: async () => { throw new Error('浏览器预览里不能发起辩论'); },
    getDebate: async () => null,
    listDebates: async () => [],
    relatedDebates: async () => [],
    stopDebate: async () => null,
    resumeDebate: async () => null,
    cleanupDebateWeb: async () => ({ cleaned: [], reset: [], failed: [], noAddress: [] }),
    removeDebate: async id => ({ id, removed: false }),
    adjudicate: async () => { throw new Error('浏览器预览里不能裁决'); },
    getVerdict: async () => null,
    onConversationEvent: () => () => undefined,
    getAccessibilitySnapshot: async () => ({ available: false, application: null, tree: [] }),
    onAgentEvent: () => () => undefined,
    onDeepSeekEvent: () => () => undefined,
    onLayoutChanged: () => () => undefined,
    onSourcesChanged: () => () => undefined,
    onAppearanceChanged: () => () => undefined,
    onPageChanged: () => () => undefined,
    onPageSaveRequest: () => () => undefined,
    focusDetachedPage: async () => false
  };
}
