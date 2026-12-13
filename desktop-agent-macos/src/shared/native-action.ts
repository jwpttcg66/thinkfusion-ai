import type { PermissionPreset } from './contracts';

/**
 * 原生工具循环的下一动作身份。
 *
 * 动作记录只描述“应用准备让同一来源做什么”，不是模型编写的执行协议。
 * 工具仍由 Runtime 逐次授权；这里解决的是重复报告、重启和多入口争抢
 * 同一个下一动作时的去重与对账。
 */
export type NativeActionTriggerKind =
  | 'initial'
  | 'execution_report'
  | 'user_instruction'
  | 'user_continue'
  | 'resume'
  | 'goal_revision';

export interface NativeActionTrigger {
  kind: NativeActionTriggerKind;
  /** 稳定的触发记录身份：报告轮次、指令 id、恢复依据或初始任务身份。 */
  id: string;
  at: number;
  /** 触发时对应的轮次；初始动作在创建轮次前可以没有。 */
  roundId?: string;
}

export type NativeActionState =
  /** 已和轮次一起落盘，可以安全派发。 */
  | 'prepared'
  /** 调用外部执行器前写入；进程若在此后退出，结果需要核对。 */
  | 'dispatching'
  /** 已有报告或明确未执行的事实，动作只保留历史。 */
  | 'settled'
  /** 目标、来源或用户指令让它不再适用。 */
  | 'superseded'
  /** 有派发意图但无法证明外部执行是否发生。 */
  | 'unknown';

export interface NativeInstructionRecord {
  id: string;
  text: string;
  at: number;
}

export interface NativeActionSettlement {
  at: number;
  kind:
    | 'reported'
    | 'superseded'
    | 'not_dispatched'
    | 'unknown'
    /** 恢复时从 Runtime journal 找回已完成的工具结果。 */
    | 'recovered_journal'
    /** 恢复时接回已 detached 启动、仍在运行（或已失联）的后台作业。 */
    | 'recovered_job';
  reportRoundId?: string;
  reason?: string;
}

export interface NativeActionRecord {
  actionId: string;
  taskId: string;
  goalVersion: number;
  sourceId?: string;
  permissionPreset: PermissionPreset;
  trigger: NativeActionTrigger;
  roundId: string;
  requestText: string;
  /** 已按当前目标/上一轮事实组装好的问题；缺省时按 requestText 重新附加目标。 */
  question?: string;
  instruction?: NativeInstructionRecord;
  state: NativeActionState;
  preparedAt: number;
  dispatchStartedAt?: number;
  /** 用户发起取消的时间；此后不再派发新的动作。 */
  cancelRequestedAt?: number;
  /** 运行器回执（或明确未能确认）在途执行已停止的时间。 */
  cancelConfirmedAt?: number;
  /** 取消是否得到运行器确认；unconfirmed 时任务停在“取消未确认”。 */
  cancelOutcome?: 'confirmed' | 'unconfirmed';
  /**
   * 派发意图经副作用核对确认“确实没执行”后，自动重新武装的次数。
   *
   * 只允许一次：同一次动作反复崩溃不能无限重试；第二次仍无法证明执行结果时
   * 留在 unknown，等人核对。
   */
  safeRecoveryAttempts?: number;
  lastSafeRecoveryAt?: number;
  /** 恢复时接回的工具事实；只记一次，避免把同一结果反复写进模型历史。 */
  recoveredFrom?: {
    kind: 'runtime_journal' | 'background_job';
    at: number;
    callId: string;
    jobId?: string;
  };
  settledAt?: number;
  settlement?: NativeActionSettlement;
}

export const NATIVE_ACTION_STATE_TEXT: Record<NativeActionState, string> = {
  prepared: '已准备，尚未派发',
  dispatching: '已写派发意图，结果待核对',
  settled: '已结算',
  superseded: '已由新动作取代',
  unknown: '可能已派发，结果未知'
};

export const NATIVE_ACTION_TRIGGER_TEXT: Record<NativeActionTriggerKind, string> = {
  initial: '首次提交',
  execution_report: '执行报告',
  user_instruction: '排队指令',
  user_continue: '用户要求再来一轮',
  resume: '恢复',
  goal_revision: '目标改版'
};

/** 同一触发+目标版本得到同一个动作身份；用户明确重试必须换触发身份。 */
export function nativeActionId(input: {
  taskId: string;
  goalVersion: number;
  trigger: Pick<NativeActionTrigger, 'kind' | 'id'>;
}): string {
  const trigger = input.trigger.id.replace(/[^a-zA-Z0-9_.:-]+/g, '-').slice(0, 160);
  return `action:${input.taskId}:${input.trigger.kind}:${trigger}:v${String(input.goalVersion)}`;
}

export function activeNativeAction(
  actions: readonly NativeActionRecord[] | undefined
): NativeActionRecord | null {
  if (!actions || actions.length === 0) return null;
  return [...actions].reverse().find(item =>
    item.state === 'prepared' || item.state === 'dispatching' || item.state === 'unknown'
  ) ?? null;
}
