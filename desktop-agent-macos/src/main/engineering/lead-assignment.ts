/**
 * 规划主导的自主分配：只排序，不扩池。
 *
 * 边界见 ADR 0013。这里刻意是纯函数：不探活、不读配置、不发请求，
 * 调用方必须先把执行档、勾选名单与探活结果收敛成 `candidates`。
 * 这样“用户点名 → 执行档 → 能力/信号 → 理由”的四层顺序不会被实现细节打乱。
 */

export type LeadCapability =
  | 'privacy'
  | 'offline'
  | 'reasoning'
  | 'general'
  | 'tools'
  | 'code'
  | 'page-context';

export interface LeadCandidate {
  id: string;
  label?: string;
  /** 真实来源类别；不根据模型名猜能力。 */
  sourceType: string;
  /** 显式声明的能力；缺省时按来源类别推导。 */
  capabilities?: readonly LeadCapability[];
}

export interface LeadSignal {
  /** 用户原话，只读，不改写、不拼提示词。 */
  prompt: string;
  workspaceRoot?: string;
  permissionPreset?: string;
  strategy?: string;
}

export interface LeadRanking {
  selectedId: string | null;
  /** 人能核对的一句理由：命中信号、匹配能力、其余候选落选原因。 */
  reason: string;
  ranked: Array<{ id: string; score: number; why: string }>;
}

/** 来源类别的默认能力。只声明这一类“真做得到”的事，不替具体模型背书。 */
export function capabilitiesForSource(sourceType: string): LeadCapability[] {
  if (sourceType === 'local') return ['privacy', 'offline', 'reasoning'];
  if (sourceType === 'cloud') return ['general', 'reasoning'];
  if (sourceType === 'cli') return ['tools', 'code'];
  if (sourceType === 'web') return ['page-context'];
  return [];
}

const PRIVACY = /(隐私|不外传|不要上传|只在本地|离线|private|offline|local[- ]only)/i;
const IMPLEMENT = /(实现|编写|写一个|写个|改一下|改成|改掉|修改|改动|修复|新增|代码|脚本|程序|重构|implement|write|fix|refactor|create file)/i;
const ANALYSIS = /(分析|设计|架构|方案|比较|对比|权衡|为什么|如何|评估|评审|review|analy[sz]e|design|compare|architect)/i;

export interface DetectedSignal {
  primary: 'code' | 'reasoning' | 'privacy' | null;
  reason: string;
}

/** 任务信号只用于排序。没有信号时返回 null，由调用方保持原顺序。 */
export function detectTaskSignal(signal: LeadSignal): DetectedSignal {
  const prompt = (signal.prompt ?? '').trim();
  const writeIntent =
    Boolean(signal.workspaceRoot) ||
    /write/i.test(signal.permissionPreset ?? '');
  if (PRIVACY.test(prompt)) {
    return { primary: 'privacy', reason: `原话含隐私/本地信号（${prompt.length} 字）` };
  }
  if (writeIntent || IMPLEMENT.test(prompt)) {
    return {
      primary: 'code',
      reason: writeIntent
        ? `任务带工作区或写权限（${prompt.length} 字）`
        : `原话含实施类动词（${prompt.length} 字）`
    };
  }
  if (ANALYSIS.test(prompt)) {
    return { primary: 'reasoning', reason: `原话含分析/设计类动词（${prompt.length} 字）` };
  }
  return { primary: null, reason: '' };
}

const WANTED: Record<Exclude<DetectedSignal['primary'], null>, readonly LeadCapability[]> = {
  privacy: ['privacy', 'offline'],
  code: ['code', 'tools'],
  reasoning: ['reasoning', 'general']
};

/**
 * 在给定池内按能力/任务信号排序。输入顺序是同分时的稳定 tie-break。
 * 不返回池外成员；`selectedId` 为 null 表示这个池本身是空的。
 */
export function assignPlanningLead(
  candidates: readonly LeadCandidate[],
  signal: LeadSignal
): LeadRanking {
  const detected = detectTaskSignal(signal);
  const wanted = detected.primary ? WANTED[detected.primary] : [];
  const scored = candidates.map((candidate, index) => {
    const capabilities = candidate.capabilities ?? capabilitiesForSource(candidate.sourceType);
    const matched = wanted.filter(capability => capabilities.includes(capability));
    const score = matched.length > 0 ? 1 : 0;
    return {
      id: candidate.id,
      label: candidate.label,
      index,
      score,
      why: matched.length > 0
        ? `匹配 ${matched.join('/')}`
        : wanted.length > 0
          ? `未匹配 ${wanted.join('/')}`
          : '无能力差异'
    };
  });
  const ranked = [...scored].sort((a, b) =>
    b.score - a.score || a.index - b.index
  ).map(({ id, score, why }) => ({ id, score, why }));
  const selected = ranked[0] ?? null;
  const skipped = ranked.slice(1)
    .map(item => `${item.id}（${item.why}）`)
    .join('、');
  const skippedText = skipped ? `；其余 ${skipped}` : '；其余无（合法池仅 1 个候选）';
  const reason = selected === null
    ? '合法池为空，没有可当主导的成员'
    : detected.primary
      ? `按任务信号「${detected.primary}」${detected.reason}：选中 ${selected.id}（${selected.why}）${skippedText}`
      : `无明确任务信号，按执行档顺序取第一个可用候选 ${selected.id}${skippedText}`;
  return { selectedId: selected?.id ?? null, reason, ranked };
}
