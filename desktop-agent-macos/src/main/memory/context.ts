/**
 * 上下文构建：把召回结果变成一段 system 文本，并算出 **L1** 指纹。
 *
 * 这一层不知道 Provider 存在（`GLOBAL_MEMORY.md` §1.1 第 3 条）：它只产出
 * 文本与指纹。L2 在调用点算、L3 在适配器算，三处互不引用。
 */

import {
  MEMORY_POLICY_VERSION,
  contextHashOf,
  memoryOverrideLine,
  renderMemoryBlock,
  type MemoryContext,
  type MemoryRecord
} from '../../shared/memory';
import { estimateTextTokens } from '../context/estimator';
import type { OmittedMemory } from './types';

export interface BuildContextInput {
  requestId: string;
  conversationId: string;
  workspaceId?: string;
  projectId?: string;
  records: readonly MemoryRecord[];
  omitted: readonly OmittedMemory[];
  /** 模型上下文窗口的物理上限；不是产品配额。未提供时不裁剪。 */
  maxTokens?: number;
  injectionPoint: string;
}

/**
 * 产品层不设固定条数/字符预算。只有调用方明确给出模型窗口物理上限时，
 * 才按分数从高到低装入；被裁掉的进 `omitted(budget)`。
 */
export function buildMemoryContext(input: BuildContextInput): MemoryContext {
  let rendered = renderMemoryBlock(input.records);
  if (
    input.maxTokens !== undefined
    && input.maxTokens >= 0
    && estimateTextTokens(rendered.text) > input.maxTokens
  ) {
    const accepted: MemoryRecord[] = [];
    rendered = renderMemoryBlock(accepted);
    for (const record of input.records) {
      const trial = renderMemoryBlock([...accepted, record]);
      if (estimateTextTokens(trial.text) > input.maxTokens) break;
      accepted.push(record);
      rendered = trial;
    }
  }
  const includedIds = rendered.includedIds;
  const includedSet = new Set(includedIds);
  // 只有物理上限确实裁掉了记录才记 budget；正常全量注入不会出现该原因。
  const budgetOmitted: OmittedMemory[] = input.records
    .filter(record => !includedSet.has(record.memoryId))
    .map(record => ({ memoryId: record.memoryId, reason: 'budget' as const }));
  const omitted = [...input.omitted, ...budgetOmitted].filter(
    (item, index, all) => all.findIndex(other => other.memoryId === item.memoryId) === index
  );

  return {
    requestId: input.requestId,
    conversationId: input.conversationId,
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    ...(input.projectId ? { projectId: input.projectId } : {}),
    includedMemoryIds: includedIds,
    omittedMemoryIds: omitted.map(item => item.memoryId),
    renderedText: rendered.text,
    renderedChars: rendered.text.length,
    contextHash: contextHashOf(rendered.text),
    policyVersion: MEMORY_POLICY_VERSION
  };
}

/**
 * 只把记忆追加到 `system`，`question` 一个字节都不动。
 *
 * `overrideLine` 用于工程/辩论：那边的 system 写着"只依据这些证据回答"，
 * 记忆一注入就会被合法忽略，所以要补一句"记忆不是证据"。
 */
export function attachSystemText(
  system: readonly string[] | undefined,
  renderedText: string,
  options: { overrideLine?: boolean } = {}
): string[] {
  const base = [...(system ?? [])].filter(part => part.trim().length > 0);
  if (!renderedText.trim()) return base;
  // 覆盖句必须在记忆块**之前**：记忆块固定是最后一段，`memoryBlockFromSystem`
  // 才能从「前缀到段末」原样抽回它，L1/L2/L3 才可能是同一个对象。
  const next = options.overrideLine ? [...base, memoryOverrideLine()] : [...base];
  next.push(renderedText);
  return next;
}
