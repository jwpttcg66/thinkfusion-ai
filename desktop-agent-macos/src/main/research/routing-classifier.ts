/**
 * 工程空间的预判分流：交给云端/本地模型，而不是本机词表（AGENTS.md §9）。
 *
 * - **云端 / 本地 / 混合**：必须问选定的模型（`ROUTING_SYSTEM`），失败中断本轮。
 * - **网页主导**：不问网页做分类（污染会话），只用本机词表。
 * - **用户显式按分析/实施**：不问模型。
 * - **只判路由，不干活。** 只回标签 + 理由；模型不可用就中断。
 */

import type { ConversationPlanIntent, TaskRouting } from '../../shared/workspace';

export type RoutingKind = 'analysis' | 'execution' | 'clarify';

export interface RoutingPlanContext {
  /** 当前可执行计划；没有生成过计划时不传。 */
  current?: { planId: string; version: number; status: string; goal: string };
  /** 历史计划（已被替换或失败）；只报版本与状态，不把旧计划当可执行。 */
  history?: Array<{ version: number; status: string; goal: string }>;
}

export interface RoutingVerdict {
  kind: RoutingKind;
  reason: string;
  /**
   * 回答这句话需不需要读工程目录里的文件。
   *
   * `null` = 模型没答这一项（老模型只说 kind，或者只回了 kind+reason），
   * 调用方按规则兜底，不当成 false。
   */
  readsProject: boolean | null;
  /**
   * 这句话与会话计划的关系。
   *
   * `null` = 模型没答或答了不认识的值；应用不能猜成 confirm/new。
   */
  planIntent: ConversationPlanIntent | null;
  /** `confirm` 时模型指出的版本；其他情况或没答为 null。 */
  planVersion: number | null;
}

/** 本地判定给 4 秒：本机小模型通常够用，拖太久会占住唯一的推理槽。 */
export const ROUTING_TIMEOUT_MS = 4_000;

/**
 * 云端判定给 15 秒。
 *
 * 4 秒对远程网关经常不够（冷启动 / 排队），结果是「用户明明选了云端主导
 * 和具体模型，却退回动词表说『需要确认』」——那正是真机上
 * 「java和go谁更适合做游戏」被拦的原因。宁可多等一会儿，也不该假装没模型。
 */
export const CLOUD_ROUTING_TIMEOUT_MS = 15_000;

/**
 * 分类器的 system 段。
 *
 * 只描述「怎么分三类」和「只回 JSON」，不给例子堆砌——例子越多，模型越容易
 * 对着例子套而不是对着这句话判。
 */
export const ROUTING_SYSTEM = [
  '你在给一句工程请求分派处理方式，只做分类，不执行、不解释方案。',
  '三类：',
  'analysis —— 可直接回答的问候、普通聊天（如「可以聊天吗」）与只读问答，不要求有工程任务。',
  'execution —— 要交付文件或做系统动作：写可运行文件、修改、删除、运行命令/测试、截屏、打开应用。',
  'clarify —— 只有在这句话根本看不出要做什么（例如「嗯」「这个」）时才用。',
  '判断顺序：先看有没有改动意图，再看是不是只读；两者同时出现且分不清主次时才算 clarify。',
  '另外判断 read_project：回答这句话要不要读当前工程目录里的文件。默认 false。',
  '—— 只有这句话指向当前工程/仓库/本机代码，或明确要求查看、定位、修改本机代码 → true；',
  '—— 问候、普通聊天、通用知识、技术选型、方案比较、产品/职业建议（例如「go 适合做聊天工具吗」）→ false；',
  '—— 只问随附文件本身（有多少行、里面写了什么、按这个命令跑）→ false；附件要和工程对照才 true。',
  '如果提供了会话计划，再判断这句话与计划的关系：',
  'plan_intent —— confirm：明确要按某一版计划开始实施；new：提出与旧计划无关的新实施请求；discuss：继续讨论、修订或只分析计划；none：没有计划语境或无法判断。',
  'plan_version —— confirm 时给出要执行的版本号（整数）；其他情况留空。不要猜版本，也不要把历史版本说成可执行。',
  '只输出一行 JSON，不要代码块、不要多余文字：',
  '{"kind":"analysis|execution|clarify","read_project":true|false,"plan_intent":"confirm|new|discuss|none","plan_version":2,"reason":"不超过20个字的中文理由"}'
].join('\n');

/** 判定时每份附件最多带多少字。判定只需要看出「这是命令清单 / 需求 / 日志」。 */
export const ROUTING_EXCERPT_CHARS = 800;

/**
 * 给模型的那一问。
 *
 * 用户的句子原样放在里面（不改写、不套引导语）。附件报名字，并各带一小段
 * 开头——只报名字时，「把这个 run.sh 跑一遍」和「这个方案」在模型眼里一样，
 * 判定只能靠猜；800 字足够看出文件是命令清单、需求还是日志。
 */
export function buildRoutingQuestion(input: {
  text: string;
  attachmentNames?: readonly string[];
  attachmentExcerpts?: ReadonlyArray<{ name: string; text: string }>;
  hasProject?: boolean;
  plans?: RoutingPlanContext;
  /** 同一会话的前几轮（已截断）；只用于理解指代，不改变是否读工程的判断。 */
  conversationContext?: readonly string[];
}): string {
  const lines = [`用户的这句话：${input.text}`];
  const context = (input.conversationContext ?? []).filter(item => item && item.trim());
  if (context.length > 0) {
    lines.push(
      '同一会话的前文（只用来理解这句话指代什么；是否需要读工程仍按这句话判断）：',
      ...context.map(item => `—— ${item.trim().slice(0, 400)}`)
    );
  }
  const excerpts = (input.attachmentExcerpts ?? []).filter(item => item && item.name);
  const names = (input.attachmentNames ?? []).filter(Boolean);
  if (excerpts.length > 0) {
    lines.push(`随这句话附了 ${String(excerpts.length)} 个文件，文件名与开头如下：`);
    for (const item of excerpts) {
      const body = item.text.replace(/\s+/g, ' ').trim().slice(0, ROUTING_EXCERPT_CHARS);
      lines.push(`—— ${item.name} ——\n${body || '（空文件）'}`);
    }
  } else if (names.length > 0) {
    lines.push(`随这句话附了 ${names.length} 个文件：${names.join('、')}`);
  }
  lines.push(
    `工程目录：${input.hasProject ? '已选择（只有这句话指向它时才需要读）' : '未选择'}`
  );
  if (input.plans?.current || (input.plans?.history && input.plans.history.length > 0)) {
    lines.push('会话计划：');
    if (input.plans.current) {
      const current = input.plans.current;
      lines.push(`—— 当前 v${String(current.version)}（${current.status}）：${current.goal}`);
    }
    for (const item of input.plans.history ?? []) {
      lines.push(`—— 历史 v${String(item.version)}（${item.status}）：${item.goal}`);
    }
    lines.push('用户这句话是在确认执行某一版计划做实施，还是提出新的实施请求，或只是继续讨论/修订？');
  }
  return lines.join('\n');
}

/**
 * 解析模型回的那一行。
 *
 * 宽容但不瞎猜：只认 JSON 里的 kind，允许被代码块包着、允许前后有多余文字；
 * 认不出就返回 null，由调用方退回规则——不能把解析失败当成「分析」。
 */
export function parseRoutingVerdict(raw: string): RoutingVerdict | null {
  if (typeof raw !== 'string') return null;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const value = parsed as {
    kind?: unknown;
    reason?: unknown;
    read_project?: unknown;
    plan_intent?: unknown;
    plan_version?: unknown;
  };
  const kind = normalizeKind(value.kind);
  if (!kind) return null;
  const reason = typeof value.reason === 'string' ? value.reason.trim().slice(0, 60) : '';
  return {
    kind,
    reason: reason || '模型未给出理由',
    readsProject: normalizeBoolean(value.read_project),
    planIntent: normalizePlanIntent(value.plan_intent),
    planVersion: normalizePlanVersion(value.plan_version)
  };
}

/**
 * `read_project` 的宽松解析：认 true / "true" / "yes" / "是"，认 false / "false" /
 * "no" / "否"，其余（没写、写了个问号、写成 null）一律 null——**不认识就是没答**，
 * 不能默认成 false 把工程证据省掉。
 */
function normalizeBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  if (['true', 'yes', 'y', '1', '是', '需要'].includes(text)) return true;
  if (['false', 'no', 'n', '0', '否', '不需要'].includes(text)) return false;
  return null;
}

/** 模型偶尔会写中文或大小写变体，这里收敛成固定值。不认识的返回 null。 */
function normalizePlanIntent(value: unknown): ConversationPlanIntent | null {
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  if (['confirm', 'confirmed', 'execute', 'run', '确认', '执行'].includes(text)) return 'confirm';
  if (['new', 'restart', 'another', '新', '新请求', '另起'].includes(text)) return 'new';
  if (['discuss', 'revise', 'analysis', '讨论', '修订', '分析'].includes(text)) return 'discuss';
  if (['none', 'na', '无', '没有'].includes(text)) return 'none';
  return null;
}

function normalizePlanVersion(value: unknown): number | null {
  const number = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : NaN;
  if (!Number.isInteger(number) || number <= 0) return null;
  return number;
}

/** 模型偶尔会写中文或大小写变体，这里收敛成三个固定值。 */
function normalizeKind(value: unknown): RoutingKind | null {
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  if (['analysis', 'analyse', 'analyze', 'read', '分析', '只读'].includes(text)) return 'analysis';
  if (['execution', 'execute', 'write', '实施', '执行', '改动'].includes(text)) return 'execution';
  if (['clarify', 'unknown', 'ask', '待确认', '澄清'].includes(text)) return 'clarify';
  return null;
}

/**
 * 把模型结论套回 `routeTask()` 的形状。
 *
 * 只改判定与理由，`needsProject` / `stages` 这些由规则算出来的信息保留：
 * 「项目还没选」「先分析再修改」都不是模型该覆盖的事实。
 */
export function applyRoutingVerdict(rule: TaskRouting, verdict: RoutingVerdict): TaskRouting {
  const reason = `模型判定：${verdict.reason}`;
  // 模型没答 read_project 时留空，交给 `needsProjectEvidence()` 按规则兜底；
  // 写成 false 会把工程证据整段省掉，那是最危险的方向。
  const readsProject = verdict.readsProject ?? undefined;
  const planFields = {
    ...(verdict.planIntent === null ? {} : { planIntent: verdict.planIntent }),
    ...(verdict.planVersion === null ? {} : { planVersion: verdict.planVersion })
  };
  if (verdict.kind === 'clarify') {
    return {
      ...rule,
      taskKind: 'clarify',
      engineeringKind: 'clarify',
      reason,
      source: 'model',
      signals: [],
      stages: undefined,
      needsClarification: true,
      ...(readsProject === undefined ? {} : { readsProject }),
      ...planFields
    };
  }
  return {
    ...rule,
    taskKind: verdict.kind === 'analysis' ? 'engineering_analysis' : 'engineering_execution',
    engineeringKind: verdict.kind,
    reason,
    source: 'model',
    signals: [],
    // 模型判成实施时，「先分析再修改」的两阶段记录仍然有效。
    needsClarification: undefined,
    ...(readsProject === undefined ? {} : { readsProject }),
    ...planFields
  };
}
