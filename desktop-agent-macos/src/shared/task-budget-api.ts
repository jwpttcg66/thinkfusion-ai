/**
 * 任务预算的只读 IPC 视图。
 *
 * 主进程的 TaskManager.budgetView 是唯一核算入口；渲染层与浏览器预览只读结果，
 * 不自行归并模型调用事件。类型放在 contracts 的接口扩展里，避免把主进程实现带进渲染层。
 */
import type { BudgetDimension, BudgetState, TaskBudget } from './task-budget';

export interface TaskBudgetView {
  budget: TaskBudget;
  state: BudgetState;
  gate: {
    ok: boolean;
    reason: string;
    blockedBy: BudgetDimension[];
  };
}

declare module './contracts' {
  interface AgentApi {
    /** 读取主进程当场核算的预算、用量与开轮门禁；不修改任务。 */
    getTaskBudget(taskId: string): Promise<TaskBudgetView>;
  }
}
