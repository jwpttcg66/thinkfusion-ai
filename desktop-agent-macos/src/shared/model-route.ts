import type { ExecutionMode } from './conversation';

/**
 * Model Router（产品定义第 8 节：Model Router 负责「选择合适模型」）。
 *
 * 这里只有纯规则，因为它要回答的是一个产品问题：**这一轮到底会用到哪些模型，
 * 为什么是它们**。它不推翻用户的选择。
 *
 * 2026-12-14 用户裁决：网页只能是来源之一，不能主导一轮；旧 `web` 档一律按
 * 模型主导读取。网页在显式勾选时可以参与回答，但不进汇总/主导名单。
 *
 * 三条底线：
 * 1. 主导与汇总只来自本地/远程模型或 CLI；网页只回答，不主导。
 * 2. 不为了「多模型」而多调模型。`estimatedCalls` 就是把这件事摊开给人看。
 * 3. 缺成员时降级要说出来（`degraded`），不能静默少问一家。
 */
export type RouteTaskKind =
  | 'answer'
  | 'research'
  | 'compare'
  | 'extract'
  | 'engineering_analysis'
  | 'engineering_execution';

export interface ModelRouteInput {
  taskKind: RouteTaskKind;
  /** 用户在这一轮选定的执行模式。 */
  executionMode: ExecutionMode;
  available: {
    /** 已开启且可用的网页通道 id。 */
    web: string[];
    /** 可用的本地模型 id。 */
    local: string[];
    /** 可用（配了 Key 且健康）的云端模型 id。 */
    cloud: string[];
    /**
     * 开着的 CLI 软件源 id（`cli:<id>`）。第三类回答源，归属上算云端一类
     * （2026-11-15 裁决：可以主导、回答、辩论、执行）。
     */
    cli?: string[];
  };
  /** 用户点名只用这几条网页通道时，按这个来。 */
  selectedWebChannels?: string[];
  /** 云端主导时用户勾选的参与模型；空数组 = 一个都不问。 */
  selectedCloudModels?: string[];
  /** 这一问勾选的 CLI 来源；undefined = 开着的全部。 */
  selectedCliAgents?: string[];
  /** 用户点名的主导人；有值就直接用，不再挑。 */
  leadAgentId?: string;
}

export interface ModelRoute {
  /** 这一轮真的会去问的第一手成员（网页或本地/云端模型）。 */
  answerers: string[];
  /** 可用作主导/汇总的成员（按执行模式的归属规则收敛）。 */
  synthesizers: string[];
  /** 可用作辩论、评审、规划的 API 成员（本地 + 云端）。 */
  executors: string[];
  /** 收敛后的实际模式。请求的模式没有可用成员时会降级。 */
  mode: ExecutionMode;
  /** 为什么这么选。 */
  reason: string;
  /** 保守估计这一轮的模型调用次数：回答者数 + 汇总一次。 */
  estimatedCalls: number;
  /** 降级说明；没有降级时为空。 */
  degraded?: string;
}

const KNOWLEDGE_KINDS: RouteTaskKind[] = ['answer', 'research', 'compare', 'extract'];

/**
 * 把会话/路由里的任务名收敛成路由认识的那几个。
 *
 * `workspace` 是旧意图名，等价于「要对工程动手」，按工程实施算；`clarify`
 * 表示还说不清要做什么，这时按工程分析估算最保守（只读、不写）。
 */
export function toRouteTaskKind(kind: string): RouteTaskKind {
  if (kind === 'workspace') return 'engineering_execution';
  if (kind === 'clarify') return 'engineering_analysis';
  if (kind === 'engineering_execution' || kind === 'engineering_analysis') return kind;
  if (kind === 'research' || kind === 'compare' || kind === 'extract') return kind;
  return 'answer';
}

function pickCloud(available: string[], selected?: string[], leadAgentId?: string): string[] {
  let pool =
    selected === undefined
      ? [...available]
      : available.filter(id => selected.includes(id));
  if (leadAgentId && available.includes(leadAgentId) && !pool.includes(leadAgentId)) {
    pool = [...pool, leadAgentId];
  }
  return [...new Set(pool)];
}

export function routeModels(input: ModelRouteInput): ModelRoute {
  // 网页只是来源之一：只有用户明确勾选时才参与，不因执行档自动加入。
  const explicitWebChannels = input.selectedWebChannels ?? [];
  const webAnswerers = input.available.web.filter(id => explicitWebChannels.includes(id));
  // 旧会话可能还传着 `web`：按模型主导读取（2026-12-14 用户裁决）。
  const requestedMode: ExecutionMode = input.executionMode === 'web' ? 'cloud' : input.executionMode;
  // CLI 是第三类回答源，归属上算云端一类：没勾（undefined）= 开着的全部，
  // 明确清空（[]）= 这一问一个都不问。
  const cliAnswerers = (input.available.cli ?? []).filter(
    id => input.selectedCliAgents === undefined || input.selectedCliAgents.includes(id)
  );
  // 云端勾选名单：空数组 = 一个都不问；undefined = 可用清单全开。
  const cloudSelected = pickCloud(input.available.cloud, input.selectedCloudModels, input.leadAgentId);

  const notes: string[] = [];
  let mode: ExecutionMode = requestedMode;
  let synthesizers: string[] = [];
  let answerers: string[] = [];
  /** 辩论/评审/规划池：必须跟本轮勾选一致，不能把未勾选的 OpenAI/本地悄悄塞进来。 */
  let executors: string[] = [];

  if (requestedMode === 'cloud') {
    const models = cloudSelected;
    // 汇总/主导只从模型里选：网页只是来源，回答完就交回模型。
    const modelAnswerers = [...new Set([...models, ...cliAnswerers])];
    answerers = [...new Set([...modelAnswerers, ...webAnswerers])];
    synthesizers = input.leadAgentId && modelAnswerers.includes(input.leadAgentId)
      ? [input.leadAgentId]
      : [...modelAnswerers];
    executors = [...modelAnswerers];
    if (answerers.length === 0) {
      notes.push('云端主导但没有可用/勾选的云端模型或 CLI：这一轮无法回答，不退回网页');
    } else {
      notes.push(`云端主导：第一手与汇总都走模型与 CLI（${models.length} 个模型 + ${cliAnswerers.length} 个 CLI${webAnswerers.length > 0 ? `，另有 ${webAnswerers.length} 个网页来源参与回答` : ''}）`);
    }
  } else if (requestedMode === 'local') {
    const locals = [...input.available.local];
    answerers = [...new Set([...locals, ...webAnswerers])];
    synthesizers = input.leadAgentId && locals.includes(input.leadAgentId)
      ? [input.leadAgentId]
      : [...locals];
    executors = [...locals];
    if (answerers.length === 0) {
      notes.push('本地主导但没有可用本地模型：这一轮无法回答，不退回网页');
    } else {
      notes.push(`本地主导：第一手与汇总都走本机模型（${input.available.local.length} 个${webAnswerers.length > 0 ? `，另有 ${webAnswerers.length} 个网页来源参与回答` : ''}）`);
    }
  } else {
    // hybrid：网页（显式勾选时）、CLI 与模型都可作为来源，但综合/主导只从模型里选。
    answerers = [...new Set([...webAnswerers, ...cliAnswerers, ...cloudSelected, ...input.available.local])];
    executors = [...new Set([...input.available.local, ...cloudSelected, ...cliAnswerers])];
    if (cliAnswerers.length > 0) {
      notes.push(`另有 CLI 来源 ${cliAnswerers.length} 个一起被问（属云端一类，可主导与辩论）`);
    }
    if (input.leadAgentId) {
      synthesizers = [input.leadAgentId];
      notes.push(`主导人由用户指定：${input.leadAgentId}`);
    } else {
      // hybrid：这一层才是真正在「综合决定」。
      if (input.taskKind === 'engineering_execution' && cloudSelected.length > 0) {
        mode = 'cloud';
        synthesizers = cloudSelected;
        notes.push('混合：工程实施交给云端模型规划与评审');
      } else if (
        input.available.local.length > 0 &&
        (input.taskKind === 'answer' || input.taskKind === 'engineering_analysis')
      ) {
        mode = 'local';
        synthesizers = input.available.local;
        notes.push('混合：短结论类任务交给本地模型，不上网');
      } else if (cloudSelected.length > 0 || cliAnswerers.length > 0) {
        mode = 'cloud';
        synthesizers = [...new Set([...cloudSelected, ...cliAnswerers])];
        notes.push('混合：长链条任务交给云端模型与 CLI');
      } else if (input.available.local.length > 0) {
        mode = 'local';
        synthesizers = input.available.local;
        notes.push('混合：没有云端模型，改用本地模型');
      } else {
        // 网页不能主导：没有模型时保留混合档、不选汇总人，让调用方明确报错，
        // 而不是把网页悄悄升成主导。
        notes.push('混合：没有可用模型；网页来源只能参与回答，不能主导或汇总');
      }
    }
  }

  if (answerers.length === 0) {
    notes.push('没有可用的回答来源：请检查本轮勾选的模型、CLI 或网页通道');
  }
  if (KNOWLEDGE_KINDS.includes(input.taskKind) && executors.length === 0) {
    notes.push('没有本地/云端模型：辩论与独立评审将不可用');
  }

  const estimatedCalls = answerers.length + (synthesizers.length > 0 ? 1 : 0);
  const degraded =
    mode !== requestedMode
      ? `请求的是${modeLabel(requestedMode)}，实际按${modeLabel(mode)}执行`
      : undefined;

  return {
    answerers,
    synthesizers: [...new Set(synthesizers)],
    executors,
    mode,
    reason: notes.join('；'),
    estimatedCalls,
    ...(degraded ? { degraded } : {})
  };
}

function modeLabel(mode: ExecutionMode): string {
  if (mode === 'web') return '网页来源（旧网页主导已退役）';
  if (mode === 'local') return '本地主导';
  if (mode === 'cloud') return '云端主导';
  return '混合主导';
}
