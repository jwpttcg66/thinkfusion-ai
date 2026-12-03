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

export function sessionStatus(taskStatus: string | null | undefined, conversationStatus: string) {
  const status = taskStatus || conversationStatus;
  return { label: SESSION_STATUS[status] ?? status, ticking: !STOPPED.has(status) };
}

export function sessionElapsed(start: number | null, end: number | null, now: number): number | null {
  if (start === null || !Number.isFinite(start)) return null;
  if (end !== null && !Number.isFinite(end)) return null;
  return Math.max(0, (end ?? now) - start);
}
