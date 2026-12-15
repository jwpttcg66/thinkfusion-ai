/**
 * V2.1 工作空间与任务路由。
 *
 * 这一层是纯规则，不读文件、不调模型、不碰 IPC。理由和 `intent.ts` 一样：
 * 一条问题为什么被判成「分析」或「实施」必须能指着规则解释，否则用户没
 * 办法纠正它。
 *
 * 三条边界，写在这里防止以后被悄悄放宽：
 *
 * - **只对工程空间生效。** 知识空间的提问仍走 `classifyIntent()` 的五个旧值，
 *   老会话、老行为一个字节都不改。
 * - **识别不等于授权。** 这里返回 `execution` 只是说「用户想改东西」，
 *   写不写由 `TaskGrant` / 审批说了算。
 * - **不确定就问，但只问实施。** 规则认不出来的**实施类**表达一律 `clarify`，
 *   不猜、不默认执行。反过来，一条动词都没有的普通问题（「你是那个模型驱动的」）
 *   不再拦下等确认——它不会写任何文件，按只读问答自己驱动（2026-11-15 用户裁决：
 *   「应该跟云端模型一样，可以自己驱动的」）。剩下会拦的只有两种：只读词与
 *   改动词同时出现分不清主次，以及一句话里根本没有可识别的内容。
 */

import { classifyIntent, type IntentKind } from './intent';

export type WorkspaceMode = 'knowledge' | 'engineering';
export type EngineeringTaskKind = 'analysis' | 'execution';
/** 本轮输入框的显式选择：分析 / 只做计划 / 实施。 */
export type TaskModeOverride = EngineeringTaskKind | 'plan';
export type DebateMode = 'auto' | 'on' | 'off';

/** 路由结果。`taskKind` 是给界面看的，`engineeringKind` 是给执行链用的。 */
export type TaskRoutingKind =
  | IntentKind
  | 'engineering_analysis'
  | 'engineering_execution'
  | 'plan'
  | 'clarify';

export interface TaskRouting {
  workspaceMode: WorkspaceMode;
  taskKind: TaskRoutingKind;
  reason: string;
  /** 用户本轮明确指定、规则判的，还是模型判的。界面上要能看出区别。 */
  source: 'user_selected' | 'rule' | 'model';
  /** 只在工程空间有值。 */
  engineeringKind?: EngineeringTaskKind | 'clarify';
  /** 规则命中的词，供界面解释判据。 */
  signals?: string[];
  /** 「先分析再修改」这类两阶段请求。 */
  stages?: EngineeringTaskKind[];
  /** 需要用户补信息：缺项目、或表达含糊。 */
  needsProject?: boolean;
  needsClarification?: boolean;
  /**
   * 这一问要不要读工程目录里的文件。
   *
   * 只在 `source === 'model'` 且模型明确给了答案时才有值；`undefined` 表示模型
   * 没判（网页主导 / 超时 / 没接线），由 `needsProjectEvidence()` 按规则兜底。
   */
  readsProject?: boolean;
  /**
   * 用户这句话与会话计划的关系（只在模型判定时由模型给出，应用再校验）：
   * - confirm：确认执行某一版计划；
   * - new：提出与旧计划无关的新实施请求；
   * - discuss：继续讨论、修订或只分析计划；
   * - none：没有计划语境或无法判断。
   */
  planIntent?: ConversationPlanIntent;
  /** 模型指出的计划版本；confirm 时用于和会话里的真实版本核对。 */
  planVersion?: number;
  /**
   * 应用核对通过、真正要绑定的计划。模型只能给版本，身份由应用按会话里的
   * 真实计划填入；没有核对通过时不得出现。
   */
  planRef?: { planId: string; version: number };
  /** 计划引用不成立时的原因；有它时 taskKind 会被收敛成 clarify。 */
  planIssue?: string;
}

export type ConversationPlanIntent = 'confirm' | 'new' | 'discuss' | 'none';

export const DEFAULT_WORKSPACE_MODE: WorkspaceMode = 'knowledge';
export const DEFAULT_DEBATE_MODE: DebateMode = 'on';

/** 全局默认：下次启动仍然停在用户上次的空间与项目。 */
export interface WorkspaceState {
  workspaceMode: WorkspaceMode;
  workspaceRoot: string;
  /**
   * 当前使用的工作区（侧栏分组里的那一个）。
   *
   * 和 `workspaceRoot` 分开存：工作区是「这条会话/下一问归在哪一组」，根目录
   * 是「工程分析读哪个目录」。知识空间也会挂在某个工作区下，但它不读目录，
   * 所以两者不能合并成一个字段。老文件没有它时为空，界面按未分组处理。
   */
  activeWorkspaceId: string;
}

export const DEFAULT_WORKSPACE_STATE: WorkspaceState = {
  workspaceMode: DEFAULT_WORKSPACE_MODE,
  workspaceRoot: '',
  activeWorkspaceId: ''
};

/** 坏文件、旧版本、不可信 IPC 输入统一收敛到这里。 */
export function normalizeWorkspaceState(raw: unknown): WorkspaceState {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_WORKSPACE_STATE };
  const value = raw as { workspaceMode?: unknown; workspaceRoot?: unknown; activeWorkspaceId?: unknown };
  return {
    workspaceMode: normalizeWorkspaceMode(value.workspaceMode),
    workspaceRoot: typeof value.workspaceRoot === 'string' ? value.workspaceRoot.slice(0, 2000) : '',
    activeWorkspaceId: typeof value.activeWorkspaceId === 'string' ? value.activeWorkspaceId.slice(0, 64) : ''
  };
}

// --- 工作区（多项目） -------------------------------------------------------

/**
 * 侧栏里的一个工作区：一个名字 + 一个本地目录。
 *
 * 这是 V2.1 之后新增的一层。此前只有「空间」（知识/工程）和「项目目录」，
 * 会话平铺在空间里；一旦同时做两个工程，历史就没有任何分组依据。工作区把
 * 同一目录下的会话收在一起，切换时只换分组，不删任何记录。
 *
 * `workspaceId` 是随机的、与目录无关的稳定 id：目录可以改名、移动，但已经
 * 归到这个名字下的会话不会因此丢掉分组。
 */
export interface WorkspaceEntry {
  workspaceId: string;
  name: string;
  root: string;
  createdAt: number;
  updatedAt: number;
}

/**
 * 侧栏里的逻辑目录。
 *
 * 它只负责把会话/任务归在一起，方便以后按目标找回来；不创建、不移动、也不
 * 授权任何磁盘目录。工程执行读写的目录仍然由会话/任务自己的 `workspaceRoot`
 * 决定。
 */
export interface WorkspaceFolder {
  folderId: string;
  workspaceId: string;
  name: string;
  createdAt: number;
  updatedAt: number;
}

export type WorkspaceFolderItemKind = 'conversation' | 'task';

export interface WorkspaceFolderAssignment {
  kind: WorkspaceFolderItemKind;
  itemId: string;
  folderId: string;
}

export interface WorkspaceFolderState {
  folders: WorkspaceFolder[];
  assignments: WorkspaceFolderAssignment[];
}

export const WORKSPACE_NAME_MAX = 60;
export const WORKSPACE_FOLDER_NAME_MAX = 60;
/** 侧栏里「未归类」筛选项的占位 id；它不是真实目录，也不会写进归属文件。 */
export const WORKSPACE_FOLDER_UNFILED = '__unfiled__';

/** 目录名去掉末尾斜杠。工作区比较、分组都靠它，避免 `/a/b` 与 `/a/b/` 分成两组。 */
export function normalizeWorkspaceRoot(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  // 只剪末尾斜杠：根目录 `/` 要保留。
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;
}

export function sameWorkspaceRoot(left: string, right: string): boolean {
  const normalized = normalizeWorkspaceRoot(left);
  return normalized !== '' && normalized === normalizeWorkspaceRoot(right);
}

/** 默认名字取目录最后一段；取不到就退回完整路径，不凭空造一个名字。 */
export function workspaceNameFromRoot(root: string): string {
  const normalized = normalizeWorkspaceRoot(root);
  if (!normalized) return '';
  const parts = normalized.split('/').filter(Boolean);
  return (parts[parts.length - 1] ?? normalized).slice(0, WORKSPACE_NAME_MAX);
}

export function normalizeWorkspaceName(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, WORKSPACE_NAME_MAX) : '';
}

export function normalizeWorkspaceFolderName(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, WORKSPACE_FOLDER_NAME_MAX) : '';
}

/** 坏条目跳过；同一目录只保留第一次出现的定义，assignments 不指向不存在的目录。 */
export function normalizeWorkspaceFolderState(raw: unknown): WorkspaceFolderState {
  if (!raw || typeof raw !== 'object') return { folders: [], assignments: [] };
  const value = raw as { folders?: unknown; assignments?: unknown };
  const folders: WorkspaceFolder[] = [];
  const seenIds = new Set<string>();
  for (const item of Array.isArray(value.folders) ? value.folders : []) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const folderId = typeof record.folderId === 'string' ? record.folderId.trim().slice(0, 80) : '';
    const workspaceId = typeof record.workspaceId === 'string' ? record.workspaceId.trim().slice(0, 64) : '';
    const name = normalizeWorkspaceFolderName(record.name);
    if (!folderId || !workspaceId || !name || seenIds.has(folderId)) continue;
    seenIds.add(folderId);
    const createdAt = Number.isFinite(record.createdAt) ? Number(record.createdAt) : 0;
    const updatedAt = Number.isFinite(record.updatedAt) ? Number(record.updatedAt) : createdAt;
    folders.push({ folderId, workspaceId, name, createdAt, updatedAt });
  }

  const assignments: WorkspaceFolderAssignment[] = [];
  const seenItems = new Set<string>();
  const folderIds = new Set(folders.map(folder => folder.folderId));
  for (const item of Array.isArray(value.assignments) ? value.assignments : []) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const kind = record.kind === 'conversation' || record.kind === 'task' ? record.kind : null;
    const itemId = typeof record.itemId === 'string' ? record.itemId.trim().slice(0, 120) : '';
    const folderId = typeof record.folderId === 'string' ? record.folderId.trim().slice(0, 80) : '';
    if (!kind || !itemId || !folderId || !folderIds.has(folderId)) continue;
    const key = `${kind}:${itemId}`;
    if (seenItems.has(key)) continue;
    seenItems.add(key);
    assignments.push({ kind, itemId, folderId });
  }
  return { folders, assignments };
}

/**
 * 读盘/读 IPC 的统一入口。
 *
 * 坏条目跳过而不是让整份列表失效——一个手改坏的工作区不该把其他工作区一起
 * 藏起来。同一个目录只留第一条，否则侧栏会出现两个同名分组。
 */
export function normalizeWorkspaceEntries(raw: unknown): WorkspaceEntry[] {
  if (!Array.isArray(raw)) return [];
  const seenRoots = new Set<string>();
  const seenIds = new Set<string>();
  const out: WorkspaceEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const value = item as Record<string, unknown>;
    const workspaceId = typeof value.workspaceId === 'string' ? value.workspaceId.trim().slice(0, 64) : '';
    const root = typeof value.root === 'string' ? normalizeWorkspaceRoot(value.root) : '';
    if (!workspaceId || !root || seenRoots.has(root) || seenIds.has(workspaceId)) continue;
    seenRoots.add(root);
    seenIds.add(workspaceId);
    const name = normalizeWorkspaceName(value.name) || workspaceNameFromRoot(root);
    const createdAt = Number.isFinite(value.createdAt) ? Number(value.createdAt) : 0;
    const updatedAt = Number.isFinite(value.updatedAt) ? Number(value.updatedAt) : createdAt;
    out.push({ workspaceId, name, root, createdAt, updatedAt });
  }
  return out;
}

/**
 * 把会话（或任务）按工作区分组。
 *
 * 三级回退，顺序是刻意的：
 * 1. 会话自己记着 `workspaceId` —— 新数据，最准确；
 * 2. 没有 id 时按 `workspaceRoot` 找同名目录 —— 这次升级前的会话仍能归位，
 *    不需要改一次盘；
 * 3. 都找不到 —— 归到「未分组」，而不是塞进第一个工作区。
 *
 * 空工作区也返回，这样用户能看到自己添加过它；「未分组」只在有内容时返回。
 */
export interface WorkspaceGroupable {
  workspaceId?: string;
  workspaceRoot?: string;
  updatedAt?: number;
}

export interface WorkspaceGroup<T> {
  /** 空串代表「未分组」。 */
  workspaceId: string;
  name: string;
  root: string;
  items: T[];
  updatedAt: number;
}

export function groupByWorkspace<T extends WorkspaceGroupable>(
  items: readonly T[],
  workspaces: readonly WorkspaceEntry[],
  ungroupedName = '未分组'
): Array<WorkspaceGroup<T>> {
  const byId = new Map<string, WorkspaceEntry>();
  const byRoot = new Map<string, WorkspaceEntry>();
  const groups = new Map<string, WorkspaceGroup<T>>();
  for (const workspace of workspaces) {
    byId.set(workspace.workspaceId, workspace);
    byRoot.set(normalizeWorkspaceRoot(workspace.root), workspace);
    groups.set(workspace.workspaceId, {
      workspaceId: workspace.workspaceId,
      name: workspace.name,
      root: workspace.root,
      items: [],
      updatedAt: workspace.updatedAt
    });
  }

  const loose: WorkspaceGroup<T> = { workspaceId: '', name: ungroupedName, root: '', items: [], updatedAt: 0 };
  for (const item of items) {
    const byIdMatch = item.workspaceId ? byId.get(item.workspaceId) : undefined;
    const byRootMatch = !byIdMatch && item.workspaceRoot
      ? byRoot.get(normalizeWorkspaceRoot(item.workspaceRoot))
      : undefined;
    const matched = byIdMatch ?? byRootMatch;
    const group = matched ? groups.get(matched.workspaceId) ?? loose : loose;
    group.items.push(item);
    if ((item.updatedAt ?? 0) > group.updatedAt) group.updatedAt = item.updatedAt ?? 0;
  }

  const list = [...groups.values()];
  if (loose.items.length > 0) list.push(loose);
  // 最近用过的排前面；空工作区排在最后（按创建/更新时间），未分组固定末尾。
  return list.sort((left, right) => {
    if (!left.workspaceId) return 1;
    if (!right.workspaceId) return -1;
    const leftEmpty = left.items.length === 0;
    const rightEmpty = right.items.length === 0;
    if (leftEmpty !== rightEmpty) return leftEmpty ? 1 : -1;
    return right.updatedAt - left.updatedAt || left.name.localeCompare(right.name);
  });
}

export function normalizeWorkspaceMode(value: unknown): WorkspaceMode {
  return value === 'engineering' ? 'engineering' : DEFAULT_WORKSPACE_MODE;
}

export function normalizeDebateMode(value: unknown): DebateMode {
  // off 是用户明确关闭可选辩论；auto/on 与非法值维持历史兼容。
  return value === 'off' ? 'off' : value === 'auto' ? 'auto' : 'on';
}

// --- 工程意图 ---------------------------------------------------------------

/**
 * 明确的改动动词。旧的 `intent.ts` 只认「修改/创建/删除 + 文件线索」，
 * 所以「实现一个功能」「重构这个模块」全被判成闲聊。这里把工程空间里
 * 真正会落到文件上的动词补齐。
 */
const EXECUTION_VERBS =
  /(修改|改成|改一下|改这个|编辑|写入|写到|覆盖|替换|实现|新增|添加|加上|补上|创建|新建|制作|生成|搭建|初始化|脚手架|删除|删掉|移除|重命名|移动|重构|重写|修复|修好|解决这个\s?bug|接入|集成|升级|安装|提交|回滚|跑一下测试|执行测试|跑测试|执行命令|执行(?:这个|以下)?命令|跑命令|跑(?:这个)?命令|截屏|截图|打开(?:应用|软件|程序)|启动(?:应用|软件|程序)|搜索文件|查找文件|找文件|列出文件|抓取|抓一下网页|发(?:一)?条[^。；]{0,6}通知|发送[^。；]{0,6}通知|列出[^。；]{0,20}进程|结束进程|搜索(?:一下|下)?|搜一下|搜搜|联网搜|检索|查资料|查找资料|最新消息|官网地址|跑(?:一段|这个|一下)?代码|运行代码|执行代码|跑(?:一段|这个)?脚本|试一下这段代码)/;

/**
 * “写/编写/开发/测试”只看动词后面的直接宾语：
 * 「写一个 Python 脚本 / 开发一个游戏 / 测试这个项目」是实施；
 * 「编写一首唐诗 / 写一篇 Go 入门文章 / 写一个关于 Python 的段子」是普通写作。
 * 不维护第二套意图引擎，只在已有动词规则里加一层宾语判据。
 */
const ENGINEERING_WRITE_PATTERN = /(编写|写一下|写一个|写个|开发|测试)/g;
const ENGINEERING_ARTIFACT_HINTS =
  /(代码|脚本|程序|软件|系统|模块|接口|函数|方法|组件|页面|服务|应用|网站|项目|工程|功能|文件|游戏|爬虫|插件|工具|库|包|平台|客户端|服务端|API|demo|hello\s*world)/i;
const ENGINEERING_TARGET_HINTS =
  /(代码|脚本|程序|软件|系统|模块|接口|函数|方法|组件|页面|服务|应用|网站|项目|工程|功能|文件|游戏|爬虫|插件|工具|库|包|平台|客户端|服务端|API|demo|hello\s*world|python|go|java|typescript|javascript|rust|c\+\+|sql)/i;
const ORDINARY_WRITING_HINTS =
  /(文章|诗文|诗歌|唐诗|宋词|诗词|段子|故事|小说|散文|随笔|邮件|信件|文案|总结|报告|教程|指南|手册|演讲稿|致辞|祝福|朋友圈|微博)/;
/** 产物词与普通写作词之间的用途动词：说明产物才是直接宾语，写作词只是内容。 */
const PURPOSE_CONNECTORS =
  /(展示|记录|收集|读取|输出|包含|生成|讲解|介绍|实现|完成|处理|下载|上传|解析|搜索|计算|统计|验证|测试|爬取|抓取)/;

function engineeringWriteHit(input: string): string | undefined {
  const targetAtEnd = new RegExp(`${ENGINEERING_TARGET_HINTS.source}$`, 'i');
  for (const match of input.matchAll(ENGINEERING_WRITE_PATTERN)) {
    const tail = input
      .slice((match.index ?? 0) + match[0].length)
      .split(/[，,。；;\n]|并|且|同时|然后|再/)[0]
      .trim();
    if (!tail) continue;
    // 工程对象作宾语结尾：「文章推荐插件」「Python 脚本」都是实施。
    if (targetAtEnd.test(tail)) return match[0];
    const ordinaryAt = tail.search(ORDINARY_WRITING_HINTS);
    const artifactAt = tail.search(ENGINEERING_ARTIFACT_HINTS);
    const targetAt = tail.search(ENGINEERING_TARGET_HINTS);
    if (ordinaryAt >= 0) {
      // 产物词后面若没有「的」，它就是直接工程宾语，末尾唐诗/小说只是用途宾语，仍是实施。
      if (artifactAt >= 0 && artifactAt < ordinaryAt) {
        const artifactWord = ENGINEERING_ARTIFACT_HINTS.exec(tail.slice(artifactAt))?.[0] ?? '';
        const between = tail.slice(artifactAt + artifactWord.length, ordinaryAt);
        // 产物词后面若跟着用途动词，产物才是直接宾语（脚本展示唐诗、爬虫收集小说）；
        // 其余情况（「爬虫指南」「脚本入门教程」「关于 Python 脚本的文章」）写作词才是宾语。
        if (PURPOSE_CONNECTORS.test(between)) return match[0];
      }
      // 「关于 Python 脚本的文章」「介绍爬虫的故事」里产物词在修饰从句中，宾语仍是文章/故事。
      continue;
    }
    if (targetAt >= 0) return match[0];
  }
  return undefined;
}

/** 明确只读的动词。先判这类，避免「分析一下怎么改」被误判成实施。 */
const ANALYSIS_VERBS =
  /(分析|解释|说明|看一下|看看|读一下|梳理|理解|定位|排查|追查|评审|评估|审阅|review|为什么|为何|原因|原理|机制|调用链|调用关系|依赖|架构|结构|影响范围|性能瓶颈|代码走查)/i;

/**
 * 强动作：说到它就是在要求系统做一件事，不是"顺便看看"。
 *
 * 「帮我截屏，看看当前界面」同时命中「截屏」和「看看」，按原来的冲突规则
 * 会退成 clarify——用户明明说清了要截屏，却被告知"请明确是分析还是实施"。
 * 这类动词本身就是动作，目的词（看看/分析一下）不该把它降级。
 */
const STRONG_EXEC_VERBS = /(执行命令|运行命令|跑命令|截屏|截图|打开(?:应用|软件|程序)|启动(?:应用|软件|程序)|搜索(?:一下|下)?|搜一下|联网搜|查资料|跑(?:一段|这个|一下)?代码|运行代码|执行代码)/;

/** 「先分析再修改」这类两阶段请求，顺序词出现就把两段都记下来。 */
const TWO_STAGE = /(先.{0,12}(分析|看|排查|定位|评审).{0,12}(再|然后|之后|接着).{0,12}(改|修改|实现|修|重构|写))|(分析.{0,8}(后|完).{0,8}(再|然后)?(改|修改|实现|修))/;

export interface EngineeringIntent {
  kind: EngineeringTaskKind | 'clarify';
  reason: string;
  /** 命中了哪些词，界面上可以显示「为什么这么判」。 */
  signals: string[];
  stages?: EngineeringTaskKind[];
}

export function classifyEngineeringIntent(text: string): EngineeringIntent {
  const input = text.trim();
  if (!input) return { kind: 'clarify', reason: '没有可识别的内容', signals: [] };

  const execHit = EXECUTION_VERBS.exec(input)?.[0] ?? engineeringWriteHit(input);
  const analysisHit = ANALYSIS_VERBS.exec(input)?.[0];
  const twoStage = TWO_STAGE.test(input);

  if (twoStage) {
    return {
      kind: 'analysis',
      reason: '先分析再修改：本轮先只读分析，实施需要下一轮明确确认',
      signals: [analysisHit, execHit].filter((item): item is string => !!item),
      stages: ['analysis', 'execution']
    };
  }

  // 两边都命中且没有顺序词时，按「不确定」处理，不擅自进入高权限执行。
  // 例外：命中强动作词（截屏/执行命令/打开应用）时，目的词只是补充说明。
  if (execHit && analysisHit) {
    if (STRONG_EXEC_VERBS.test(input)) {
      return { kind: 'execution', reason: `出现系统动作「${STRONG_EXEC_VERBS.exec(input)?.[0]}」`, signals: [execHit, analysisHit] };
    }
    return {
      kind: 'clarify',
      reason: `同时出现只读词「${analysisHit}」与改动词「${execHit}」，请明确这次是分析还是实施`,
      signals: [analysisHit, execHit]
    };
  }

  if (execHit) {
    return { kind: 'execution', reason: `出现改动动词「${execHit}」`, signals: [execHit] };
  }
  if (analysisHit) {
    return { kind: 'analysis', reason: `出现只读分析词「${analysisHit}」`, signals: [analysisHit] };
  }
  // 一条动词都没有：不拦。没有改动词就不会写任何文件，普通问答按只读分析
  // 自己驱动（2026-11-15 用户裁决，覆盖旧的「没有动词就等确认」）；真正危险
  // 的是改动词，那类早就被上面的分支接住了。
  return { kind: 'analysis', reason: '没有改动意图，按只读问答处理', signals: [] };
}

// --- 总路由 -----------------------------------------------------------------

export interface RouteInput {
  text: string;
  workspaceMode?: WorkspaceMode;
  /** 用户在输入框里手动选的「本次按分析 / 本次按实施」。 */
  override?: TaskModeOverride | null;
  /** 工程空间是否已有项目目录。 */
  hasProject?: boolean;
  /**
   * 这一问随行的附件数量。
   *
   * 「附了文件却没说做什么」（比如只写「这个方案」或文件名）在规则里没有动词，
   * 原来一律落到 clarify，用户点发送后被要求「明确说分析还是实施」——附件已经
   * 挑好了，等于把已经表达的动作意图丢掉。带附件时默认只读分析：方向安全
   * （不写文件），也不违反「不确定不默认执行」。
   */
  attachmentCount?: number;
}

/**
 * 唯一入口：把一句话变成一个 `TaskRouting`。
 *
 * 优先级按 V2.1 §5：用户本轮明确指令 > 用户选择的工作空间 > 工程上下文 > 规则。
 * 知识空间直接复用旧的 `classifyIntent`，所以老 behavior 完全不变。
 */
export function routeTask(input: RouteInput): TaskRouting {
  const workspaceMode = normalizeWorkspaceMode(input.workspaceMode);
  const text = (input.text ?? '').trim();

  if (input.override === 'analysis' || input.override === 'execution' || input.override === 'plan') {
    if (input.override === 'plan') {
      return {
        workspaceMode,
        taskKind: 'plan',
        reason: '用户本轮明确只做计划',
        source: 'user_selected',
        // 计划要对着真实工程写才有用；只读扫描，不写文件。没有项目时按
        // 通用计划走，不强行要求先选项目。
        ...(input.hasProject ? { readsProject: true } : {})
      };
    }
    return {
      workspaceMode,
      taskKind: input.override === 'analysis' ? 'engineering_analysis' : 'engineering_execution',
      reason: '用户本轮明确指定',
      source: 'user_selected',
      engineeringKind: input.override,
      // 显式分析可以在没有项目时直接回答；只有明确实施才必须先选项目。
      ...(input.override === 'execution' ? { needsProject: !input.hasProject } : {})
    };
  }

  // 空间字段只用于展示/兼容：本轮意图由同一套规则判断，知识空间不再另走旧分支。

  const classified = classifyEngineeringIntent(text);
  const needsProject = !input.hasProject;
  const attachmentCount = Math.max(0, Math.floor(input.attachmentCount ?? 0));

  // 附件优先于「动词缺失」：用户亲手挑了文件就是明确要「看这个文件」。
  // 只读分析本来就不写文件；这条兜底现在只剩「正文一个字都没有但带了附件」
  // 这一种情况（没有动词的话已经直接按只读问答处理了）。同时命中只读词与
  // 改动词（signals 非空）仍然是「不确定就问」，附件不该替用户化解这条冲突。
  if (classified.kind === 'clarify' && classified.signals.length === 0 && attachmentCount > 0) {
    return {
      workspaceMode,
      taskKind: 'answer',
      reason: `随这一问附了 ${attachmentCount} 个文件，按普通问答处理`,
      source: 'rule',
      engineeringKind: 'analysis',
      signals: [],
      needsProject: false
    };
  }

  if (classified.kind === 'clarify') {
    return {
      workspaceMode,
      taskKind: 'clarify',
      reason: classified.reason,
      source: 'rule',
      engineeringKind: 'clarify',
      signals: classified.signals,
      needsClarification: true,
      needsProject
    };
  }

  if (classified.kind === 'analysis' && !classified.stages) {
    const need = needsProjectEvidence({ text, attachmentCount });
    if (!need.read) {
      // 不读工程的普通问题：保留通用的研究/比较/提取意图（它们决定要不要
      // 多通道研究与分析阶段），不因为进入工程空间就一律压成 answer。
      const generic = classifyIntent(text);
      if (generic.kind !== 'answer' && attachmentCount === 0) {
        return {
          workspaceMode,
          taskKind: generic.kind,
          reason: generic.reason,
          source: 'rule',
          engineeringKind: 'analysis',
          signals: classified.signals,
          needsProject: false
        };
      }
      return {
        workspaceMode,
        taskKind: 'answer',
        reason: `普通问答：${need.reason}`,
        source: 'rule',
        engineeringKind: 'analysis',
        signals: classified.signals,
        needsProject: false
      };
    }
  }

  return {
    workspaceMode,
    taskKind: classified.kind === 'analysis' ? 'engineering_analysis' : 'engineering_execution',
    reason: classified.reason,
    source: 'rule',
    engineeringKind: classified.kind,
    stages: classified.stages,
    signals: classified.signals,
    needsProject
  };
}

/** 界面上的短标签。 */
export function routingLabel(routing: TaskRouting | null | undefined): string {
  if (!routing) return '';
  switch (routing.taskKind) {
    case 'engineering_analysis': return '工程分析';
    case 'engineering_execution': return '工程实施';
    case 'plan': return '计划';
    case 'clarify': return '待确认';
    case 'workspace': return '工作区任务';
    case 'research': return '专题研究';
    case 'compare': return '技术比较';
    case 'extract': return '网页提取';
    default: return '日常问答';
  }
}

export function workspaceLabel(mode: WorkspaceMode): string {
  return mode === 'engineering' ? '工作空间' : '知识问答';
}

// --- 要不要读工程目录 -------------------------------------------------------

/**
 * 一句话里提到了工程本身（而不是随附的那份文件）时，才算「要看工程」。
 *
 * 只用于**模型没给结论时的兜底**，不是主判据。2026-11-10 收紧：默认不读，
 * 只有话里点到工程/本机代码才读——否则「java 和 go 谁更适合做游戏服务器」
 * 这种常识题也会把整个 Downloads 扫一遍，再逼模型去 fs.search。
 */
const PROJECT_TERMS =
  /工程|项目|仓库|代码|源码|模块|函数|接口|调用|依赖|目录|文件树|结构|架构|配置|实现|编译|测试|本机|workspace|repo\b/i;

export interface ProjectNeedInput {
  /** 用户原话（不含附件正文）。 */
  text: string;
  /** 这一问随行附件数量。 */
  attachmentCount: number;
  /** 模型判定给的结论；`undefined` / `null` 表示模型没给。 */
  modelReadsProject?: boolean | null;
}

/**
 * 这一问要不要先读工程目录。
 *
 * 2026-11-09 用户裁决：「为什么要读取工程目录内容，只有需要的时候才需要读啊。」
 * 2026-11-10 再收紧：用户选了「本次按分析」会跳过模型判定，旧默认「其余照旧读」
 * 会把 Downloads 扫成「工程证据」，再开放读文件工具，常识题答成「无法确定」。
 *
 * 顺序：模型说了算 → 模型没给时，话里点到工程才读，否则不读。
 * 一旦决定要读，证据照旧真实读取，绝不拿上一轮的旧证据顶。
 */
export function needsProjectEvidence(input: ProjectNeedInput): { read: boolean; reason: string } {
  if (input.modelReadsProject === true) {
    return { read: true, reason: '模型判定这一问要看工程里的文件' };
  }
  if (input.modelReadsProject === false) {
    return { read: false, reason: '模型判定这一问不必看工程目录' };
  }
  if (PROJECT_TERMS.test(input.text)) {
    return { read: true, reason: '问题提到了工程或本机代码，按规则读取工程目录' };
  }
  if (input.attachmentCount > 0) {
    return {
      read: false,
      reason: `这一问只问了随附的 ${String(input.attachmentCount)} 个文件，没有提到工程`
    };
  }
  return { read: false, reason: '问题没有提到工程或本机代码，不读目录，按原话回答' };
}
