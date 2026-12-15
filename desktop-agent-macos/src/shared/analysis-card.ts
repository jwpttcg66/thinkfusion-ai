/**
 * 知识卡片：问题分析的结构化产物。
 *
 * 卡片可以来自普通会话，也可以来自工程任务；它只描述「发现了什么、证据在哪、
 * 还有什么未确认」，不修改任务状态、目标契约、权限或验收结果。
 *
 * 身份与归属：
 * - `cardId` 由「会话 + 问题 + 来源集合」稳定派生：同一次分析重放不会多出卡片；
 * - 来自工程任务时记录 taskId / runId / roundId / 阶段实例；
 * - 旧卡片缺归属字段时原样保留，不批量改写。
 *
 * 复用条件：目标版本一致、来源没有失效、卡片仍是 active。版本变化或来源失效时
 * 只重新评估对应条目，不推翻已确认的无关事实。
 */

export type AnalysisCardStatus = 'active' | 'superseded' | 'refuted';

export interface AnalysisCardOwnership {
  /** 来源会话；一问一卡。 */
  conversationId: string;
  /** 工程任务来源；普通知识问答没有。 */
  taskId?: string;
  runId?: string;
  roundId?: string;
  /** 阶段实例号：同一轮里再次进入问题分析时递增。 */
  stageInstance?: number;
  /** 项目作用域；只有确实绑定工程时才有。 */
  projectId?: string;
}

export interface AnalysisCardFinding {
  text: string;
  /** 证据引用：message:/page:/file:/tool:/cmd: 前缀。 */
  evidenceRefs: string[];
  /** 有真实来源支持为 true；只是模型说法为 false。 */
  confirmed: boolean;
}

export interface AnalysisCard {
  cardId: string;
  topicId?: string;
  question: string;
  /** 关键发现：每条都带证据引用。 */
  findings: AnalysisCardFinding[];
  /** 当前结论（一句话）。 */
  conclusion: string;
  /** 未确认事项。 */
  openItems: string[];
  sources: string[];
  ownership: AnalysisCardOwnership;
  /** 涉及计划/目标时保留版本；没有就不写。 */
  goalVersion?: number;
  planVersion?: string;
  status: AnalysisCardStatus;
  /** 内容指纹：来源或结论变化时更新，用于判断旧卡片能否复用。 */
  fingerprint: string;
  createdAt: number;
  updatedAt: number;
  supersedes?: string;
}

/** 跨进程稳定的 32 位哈希（不依赖 node:crypto，渲染层也能跑）。 */
function hash32(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function analysisCardId(input: {
  conversationId: string;
  question: string;
  sources?: readonly string[];
}): string {
  return `card:${hash32([
    input.conversationId,
    input.question.trim(),
    [...(input.sources ?? [])].sort().join(',')
  ].join('|'))}`;
}

export function analysisCardFingerprint(input: {
  conclusion: string;
  findings: readonly AnalysisCardFinding[];
  sources: readonly string[];
}): string {
  return hash32(JSON.stringify({
    conclusion: input.conclusion.trim(),
    findings: input.findings.map(item => [item.text.trim(), [...item.evidenceRefs].sort(), item.confirmed]),
    sources: [...input.sources].sort()
  }));
}

/** 一条消息/页面/文件引用是否还能作为证据（旧卡片没有引用时保守视为可用）。 */
export function sourceStillValid(ref: string, knownRefs: ReadonlySet<string> | null): boolean {
  if (!knownRefs) return true;
  if (ref.startsWith('message:')) return knownRefs.has(ref);
  if (ref.startsWith('file:')) {
    // 同一文件的不同行也算来源仍在；只有整个文件从已知集合里消失才失效。
    const base = ref.slice('file:'.length).replace(/:\d+$/, '');
    return [...knownRefs].some(item =>
      item === ref || (item.startsWith('file:') && item.slice('file:'.length).replace(/:\d+$/, '') === base)
    );
  }
  return knownRefs.has(ref);
}

export interface CardReuseConditions {
  goalVersion?: number;
  planVersion?: string;
  knownSourceRefs?: ReadonlySet<string> | null;
}

/**
 * 卡片能否直接复用。
 * 返回原因，界面/协调器据此决定「复用」还是「重新评估」。
 */
export function cardReuseDecision(
  card: AnalysisCard,
  conditions: CardReuseConditions = {}
): { reusable: boolean; reason: string; staleFindings: number } {
  if (card.status !== 'active') {
    return { reusable: false, reason: `卡片状态为 ${card.status}`, staleFindings: card.findings.length };
  }
  if (
    conditions.goalVersion !== undefined &&
    card.goalVersion !== undefined &&
    conditions.goalVersion !== card.goalVersion
  ) {
    return {
      reusable: false,
      reason: `目标版本已从 v${String(card.goalVersion)} 变为 v${String(conditions.goalVersion)}`,
      staleFindings: card.findings.length
    };
  }
  if (
    conditions.planVersion !== undefined &&
    card.planVersion !== undefined &&
    conditions.planVersion !== card.planVersion
  ) {
    return {
      reusable: false,
      reason: `计划版本已从 ${card.planVersion} 变为 ${conditions.planVersion}`,
      staleFindings: card.findings.length
    };
  }
  const staleFindings = card.findings.filter(finding =>
    finding.evidenceRefs.some(ref => !sourceStillValid(ref, conditions.knownSourceRefs ?? null))
  ).length;
  if (staleFindings > 0) {
    return { reusable: false, reason: `${String(staleFindings)} 条发现的来源已失效`, staleFindings };
  }
  return { reusable: true, reason: '目标与来源未变，可直接复用', staleFindings: 0 };
}

export interface AnalysisCardInput {
  question: string;
  conclusion: string;
  findings?: readonly AnalysisCardFinding[];
  openItems?: readonly string[];
  sources?: readonly string[];
  ownership: AnalysisCardOwnership;
  goalVersion?: number;
  planVersion?: string;
  at: number;
  /** 同题旧卡：内容变化时新卡取代旧卡。 */
  previous?: AnalysisCard | null;
}

/**
 * 生成或复用卡片。
 *
 * 指纹相同就直接复用旧卡（不刷新时间）；不同则生成新卡并标记取代关系。
 */
export function buildAnalysisCard(input: AnalysisCardInput): AnalysisCard {
  const findings = [...(input.findings ?? [])];
  const sources = [...new Set(input.sources ?? findings.flatMap(item => item.evidenceRefs))].sort();
  const cardId = analysisCardId({
    conversationId: input.ownership.conversationId,
    question: input.question,
    sources
  });
  const fingerprint = analysisCardFingerprint({ conclusion: input.conclusion, findings, sources });
  const previous = input.previous;
  if (previous && previous.fingerprint === fingerprint && previous.status === 'active') {
    return previous;
  }
  return {
    cardId,
    question: input.question,
    findings,
    conclusion: input.conclusion,
    openItems: [...(input.openItems ?? [])],
    sources,
    ownership: { ...input.ownership },
    ...(input.goalVersion !== undefined ? { goalVersion: input.goalVersion } : {}),
    ...(input.planVersion ? { planVersion: input.planVersion } : {}),
    status: 'active',
    fingerprint,
    createdAt: previous?.createdAt ?? input.at,
    updatedAt: input.at,
    ...(previous ? { supersedes: previous.cardId } : {})
  };
}

/** 引用到输入框只填材料；真正提交仍走正常入口。 */
export function cardReferenceMaterial(card: AnalysisCard): string {
  const lines = [
    `【引用分析卡片 ${card.cardId}】`,
    `问题：${card.question}`,
    `结论：${card.conclusion}`,
    ...(card.findings.length > 0
      ? ['发现：', ...card.findings.map(item => `- ${item.text}（证据：${item.evidenceRefs.join('、') || '无'}）`)]
      : []),
    ...(card.openItems.length > 0 ? ['未确认：', ...card.openItems.map(item => `- ${item}`)] : []),
    ...(card.sources.length > 0 ? [`来源：${card.sources.join('、')}`] : [])
  ];
  return lines.join('\n');
}
