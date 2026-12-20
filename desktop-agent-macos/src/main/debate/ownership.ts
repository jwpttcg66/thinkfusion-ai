import type { ConversationExecutionConfig } from '../../shared/conversation';

/**
 * 这一轮执行阶段由哪一类成员负责。
 *
 * 归属规则（2026-11-06 用户裁决）：本地主导只用本地模型、网页主导只用网页、
 * 云端主导只用远程 API；混合先综合决定采用哪一种，再严格只用那一类。
 * 2026-12-14 起网页主导退役：网页只能是来源，不能主导。
 */
export type OwnershipMode = 'local' | 'cloud';

export interface Ownership {
  mode: OwnershipMode;
  reason: string;
}

/** 某位成员属于哪一类来源；CLI 归云端一类。 */
export type OwnershipSource = (agentId: string) => 'web' | 'local' | 'cloud' | undefined;

/**
 * 返回的是**实际**归属方式，不是界面上选的那一档。理由要落进主导人说明，
 * 用户能回答「这一轮到底用了谁」。
 */
export function ownershipOf(
  config: ConversationExecutionConfig,
  answers: ReadonlyArray<{ channelId: string }>,
  executorIds: ReadonlySet<string>,
  sourceOf: OwnershipSource
): Ownership {
  const explicit = config.leadAgentId;
  if (explicit) {
    // 先看来源再看「它答过没有」：CLI 也进 answers，先判 answers 会把点名的
    // CLI 主导算成网页主导。CLI 归云端一类，理由里写清是哪一种。
    const source = sourceOf(explicit);
    if (source === 'cloud') return { mode: 'cloud', reason: '你指定了云端模型（或 CLI）主导' };
    if (source === 'local') return { mode: 'local', reason: '你指定了本地模型主导' };
    // 网页只能是来源之一，不能主导：按执行档继续挑模型。
  }
  if (config.executionMode === 'hybrid') {
    const ids = [...executorIds];
    if (ids.some(id => sourceOf(id) === 'cloud')) {
      return { mode: 'cloud', reason: '混合：检测到可用远程 API 成员，优先用云端，不占本机算力' };
    }
    if (ids.some(id => sourceOf(id) === 'local')) {
      return { mode: 'local', reason: '混合：没有可用云端，但有本地模型' };
    }
    return { mode: 'cloud', reason: '混合：没有可用的本地/云端模型；网页只能作为来源，不能主导' };
  }
  const mode = config.executionMode === 'local' ? 'local' : 'cloud';
  return { mode, reason: `执行模式指定${mode === 'local' ? '本地模型主导' : '云端模型主导'}` };
}

/** 归属方式对应的辩手名单。网页不进辩手池，其余按成员来源过滤。 */
export function debatersFor(
  mode: OwnershipMode,
  _answers: ReadonlyArray<{ channelId: string }>,
  executorIds: ReadonlySet<string>,
  sourceOf: OwnershipSource
): string[] {
  return [...executorIds].filter(id => sourceOf(id) === mode);
}
