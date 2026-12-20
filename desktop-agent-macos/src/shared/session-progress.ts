const SESSION_STATUS: Record<string, string> = {
  planning: '正在规划', plan_ready: '计划已生成', awaiting_approval: '等待确认计划',
  awaiting_clarification: '等待补充信息', executing: '正在执行', verifying: '正在验证',
  report_pending: '正在收尾', awaiting_next_round: '等待继续', paused: '已暂停',
  pausing: '正在暂停', pause_requested: '正在暂停', interrupted: '已中断',
  blocked: '需要处理', budget_exhausted: '预算已用尽', completed: '已完成',
  failed: '失败', cancelled: '已取消', cancel_requested: '正在取消', cancelling: '正在取消',
  thinking: '思考中', collecting: '正在收集', comparing: '正在比较',
  synthesizing: '正在整理', answered: '已回答', awaiting_user: '等待补充信息'
};
const STOPPED = new Set(['completed', 'answered', 'failed', 'cancelled', 'paused', 'interrupted', 'blocked', 'budget_exhausted', 'awaiting_user', 'awaiting_clarification', 'awaiting_approval', 'awaiting_next_round']);

/**
 * 会话状态的唯一分类。
 *
 * 之前「进行中」的名单在五个地方各写了一份（主进程两处、渲染层两处、
 * ConversationRunner 一处），加一个状态就要记得改五处，漏一处就是界面上
 * 转圈而主进程已经不忙、或者反过来。
 *
 * `comparing` 是早期设计留下的值：当前没有任何代码会写它。保留是因为
 * 旧数据里可能有，读到时要按「进行中」显示，直到那一轮被对账成终态。
 */
const CONVERSATION_ACTIVE = new Set(['thinking', 'collecting', 'comparing', 'synthesizing']);
const CONVERSATION_WAITING = new Set(['awaiting_user']);
const CONVERSATION_TERMINAL = new Set(['answered', 'failed', 'cancelled']);

/** 这一轮还在跑（含只在旧数据里出现的 `comparing`）。 */
export function isConversationActive(status: string): boolean {
  return CONVERSATION_ACTIVE.has(status);
}

/** 这一轮在等人：不是忙，也不是终态。 */
export function isConversationWaiting(status: string): boolean {
  return CONVERSATION_WAITING.has(status);
}

/** 这一轮已经结束，不会再有后续写入。 */
export function isConversationTerminal(status: string): boolean {
  return CONVERSATION_TERMINAL.has(status);
}

export function sessionStatus(taskStatus: string | null | undefined, conversationStatus: string) {
  const status = taskStatus || conversationStatus;
  return { label: SESSION_STATUS[status] ?? status, ticking: !STOPPED.has(status) };
}

export function sessionElapsed(start: number | null, end: number | null, now: number): number | null {
  if (start === null || !Number.isFinite(start)) return null;
  if (end !== null && !Number.isFinite(end)) return null;
  return Math.max(0, (end ?? now) - start);
}
