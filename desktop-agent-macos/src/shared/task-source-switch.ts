import type { AgentTask } from './contracts';
import type { TurnSource } from './conversation';

/**
 * 任务中途手动换源。
 *
 * 为什么需要一条独立规则：任务创建时会把主源冻结（`executionPolicy.selectedSourceId`
 * 或 `debateAgentIds[0]`），之后只按它重建适配器。用户明确要求换源时必须允许，
 * 但只能发生在**没有正在跑的工具循环、也没有一份得由旧来源执行的待确认计划**的
 * 落点上；否则换源会把旧来源刚生成的计划交给新来源执行，来源与计划对不上。
 */

/**
 * 可以换源的任务落点。
 *
 * - `report_pending` / `awaiting_next_round`：下一轮会重新规划，换源只影响后续；
 * - `paused` / `interrupted` / `blocked`：按用户方案重新规划，换源只影响后续；
 * - `budget_exhausted`：追加预算后才会开轮，换源先记下，不提前执行。
 *
 * 刻意不包含：
 * - `planning` / `executing` / `verifying` / 暂停与取消的在途状态：会与当前工具循环抢来源；
 * - `plan_ready` / `awaiting_approval`：计划是旧来源出的，换源后直接批准等于换源执行旧计划；
 * - `awaiting_clarification`：问题由旧来源提出，新来源没有这段上下文；
 * - `completed` / `failed` / `cancelled`：任务已结束，没有可继续的轮次。
 */
export const TASK_SOURCE_SWITCH_STATUSES: readonly AgentTask['status'][] = [
  'report_pending',
  'awaiting_next_round',
  'paused',
  'interrupted',
  'blocked',
  'budget_exhausted'
];

export function taskSourceSwitchBlocker(status: AgentTask['status']): string | null {
  if (TASK_SOURCE_SWITCH_STATUSES.includes(status)) return null;
  if (['planning', 'executing', 'verifying', 'pause_requested', 'pausing', 'cancel_requested', 'cancelling'].includes(status)) {
    return '任务正在执行或准备执行；等这一轮结束再换源，避免两条链路同时使用来源。';
  }
  if (status === 'plan_ready' || status === 'awaiting_approval') {
    return '当前有一份待确认的计划；先确认或拒绝这份计划，再换源。换源后不会执行旧来源生成的计划。';
  }
  if (status === 'awaiting_clarification') {
    return '来源正在等你补充信息；先回答或取消这轮提问，再换源。';
  }
  if (status === 'completed' || status === 'failed' || status === 'cancelled') {
    return '任务已经结束，没有可继续的轮次；要继续同一件事请新建任务重新授权。';
  }
  return '任务当前状态不能换源；等这一轮结束再试。';
}

export function canSwitchTaskSource(status: AgentTask['status']): boolean {
  return taskSourceSwitchBlocker(status) === null;
}

/**
 * 来源选择器里的 id → 任务记录里的主源 id。
 *
 * 网页通道在任务里存成 `web:<sourceId>`，另外三类本来就用完整 id。两处混用会
 * 让“当前来源”永远匹配不上，界面就会把已选来源显示成未选。
 */
export function taskSourceIdFor(kind: TurnSource['kind'], id: string): string {
  return kind === 'web' ? `web:${id}` : id;
}

export interface TaskSourceSwitchRemoval {
  id: string;
  why: string;
}

/**
 * 换主源时如何处置原成员。
 *
 * 只换主源，不顺带扩大或缩小协作范围：
 * - 单模型策略本来就只允许主源，旧成员不会再被问；
 * - 其他成员按来源大类保留：模型来源之间可以协作，网页与模型不混用；
 * - 被移除的成员逐条返回，界面与事件必须显示原因，不能静默减员。
 */
export function deriveTaskMembersAfterSourceSwitch(input: {
  members: readonly string[];
  oldLead?: string;
  newLead: string;
  singleModel: boolean;
}): { ids: string[]; removed: TaskSourceSwitchRemoval[] } {
  const newLead = input.newLead.trim();
  if (!newLead) return { ids: [], removed: [] };
  const oldMembers = [...new Set(input.members.filter(Boolean))];
  if (input.singleModel) {
    return {
      ids: [newLead],
      removed: oldMembers
        .filter(id => id !== newLead && id !== input.oldLead)
        .map(id => ({ id, why: '单模型策略只保留主源' }))
    };
  }
  const newIsWeb = newLead.startsWith('web:');
  const removed: TaskSourceSwitchRemoval[] = [];
  const keep: string[] = [];
  for (const id of oldMembers) {
    if (id === input.oldLead) continue;
    const isWeb = id.startsWith('web:');
    if (isWeb !== newIsWeb) {
      removed.push({
        id,
        why: newIsWeb ? '网页主源不与其他类的模型成员混用' : '模型主源不保留网页成员'
      });
      continue;
    }
    if (id !== newLead) keep.push(id);
  }
  return { ids: [newLead, ...keep], removed };
}
