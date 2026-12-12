/**
 * 执行前的「目标理解」。
 *
 * 本轮选定的模型在第一次调用工具前，先说明它理解的目标、交付物、验收标准和
 * 待确认事项。它是分析结果，不是执行协议：应用只解析这四个字段，不据此授权
 * 任何工具；验收标准会作为 MODEL_INFERRED 的契约标准被后续验收引用。
 */

export interface GoalUnderstanding {
  goal: string;
  deliverables: string[];
  acceptance: string[];
  pending: string[];
}

const MAX_ITEMS = 12;
const MAX_TEXT = 500;

/**
 * 模型把「这次回答要遵守的格式」误当成任务要求时的自指条目。
 *
 * 真机 2026-12-11：目标理解被问「只输出 JSON，字段…」后，模型把
 * 「不调用任何工具 / 只输出一个 JSON 对象 / 字段完整且用中文短句」写进
 * deliverables 和 acceptance，应用据此建了一条永远无法验收的强制标准。
 * 这些描述的是提问格式，不是用户目标。
 */
export const INTERNAL_INSTRUCTION = /(不调用任何工具|只输出.{0,8}(JSON|json)|输出.{0,4}JSON.{0,4}对象|字段完整|中文短句|执行前.{0,8}理解|核对理解|理解\s*JSON)/;

/** 这句话是在约束「分析摘要怎么写」，不是用户要求的交付验收。 */
export function isInternalInstructionText(text: string): boolean {
  return INTERNAL_INSTRUCTION.test(text);
}

function taskItems(items: readonly string[]): string[] {
  return items.filter(item => !isInternalInstructionText(item));
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(
    value
      .filter((item): item is string => typeof item === 'string')
      .map(item => item.trim().slice(0, MAX_TEXT))
      .filter(Boolean)
  )].slice(0, MAX_ITEMS);
}

/**
 * 从模型正文里解析目标理解。
 *
 * 宽容但不猜：允许被代码块或说明文字包着，只认第一个完整 JSON 对象里的四个字段。
 * 解析不出来返回 null，调用方记一条日志继续执行，不伪造一份摘要。
 */
export function parseGoalUnderstanding(raw: string): GoalUnderstanding | null {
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
  const record = parsed as Record<string, unknown>;
  const goal = typeof record.goal === 'string' ? record.goal.trim().slice(0, MAX_TEXT) : '';
  const deliverables = stringList(record.deliverables);
  const acceptance = stringList(record.acceptance);
  const pending = stringList(record.pending);
  const cleanDeliverables = taskItems(deliverables);
  const cleanAcceptance = taskItems(acceptance);
  const cleanPending = taskItems(pending);
  if (!goal && cleanAcceptance.length === 0 && cleanDeliverables.length === 0) return null;
  // 格式要求被滤掉后没有可用验收标准：用模型自己概括的目标兜底；目标也自指就不造。
  const finalAcceptance = cleanAcceptance.length > 0
    ? cleanAcceptance
    : goal && !isInternalInstructionText(goal) ? [goal] : [];
  return { goal, deliverables: cleanDeliverables, acceptance: finalAcceptance, pending: cleanPending };
}
