/**
 * 停住的任务怎么让用户选下一步。
 *
 * 参考本机 OpenCode / DeepSeek Harness 的提问交互：先给可选方案（推荐项第一），
 * 再保留自由输入，不让用户面对一段报错只能干看。这里只生成**真实可执行**的
 * 选项——每个 id 都对应一个已存在的动作（确认计划、恢复任务、去追加预算），
 * 不为凑选项造一个点了没反应的按钮。
 *
 * 纯函数，渲染层与回归测试共用；不读事件、不猜模型意图。
 */

export type TaskStopOptionId = 'approve' | 'resume' | 'budget';

export interface TaskStopOption {
  id: TaskStopOptionId;
  label: string;
  description: string;
  recommended: boolean;
}

export interface TaskStopDecision {
  problem: string;
  options: TaskStopOption[];
}

export interface TaskStopPlanSummary {
  planId: string;
  title: string;
  steps: readonly unknown[];
}

export interface TaskStopInput {
  status: string;
  error?: string | null;
  currentPlanId?: string | null;
  plan?: TaskStopPlanSummary | null;
}

const STOP_STATUSES = ['blocked', 'interrupted', 'budget_exhausted', 'paused'] as const;

function defaultProblem(status: string): string {
  switch (status) {
    case 'blocked':
      return '任务停在待处理，还没有执行完成。';
    case 'interrupted':
      return '任务被中断，已产生的证据保留。';
    case 'budget_exhausted':
      return '任务预算用尽，需要追加预算或改方案。';
    case 'paused':
      return '任务已暂停，等你决定是否继续。';
    default:
      return '任务已停下，等你决定下一步。';
  }
}

function resumeDescription(status: string): string {
  switch (status) {
    case 'paused':
      return '从暂停处继续，沿用原来的源和已经产生的结果。';
    case 'interrupted':
      return '继续被中断的任务；已生成的事件和执行证据都会保留。';
    default:
      return '先恢复任务：能续跑已批准的计划就续跑，否则重新规划并再次停下来等你确认。';
  }
}

/**
 * 只认真正停住、需要人决定的状态；运行中或已完成返回 null。
 *
 * 「确认并执行」只给 blocked 且界面上的计划就是任务当前计划的情况：
 * 计划过期、已被替换或只是历史事件时不能冒充现成计划。
 */
export function buildTaskStopDecision(input: TaskStopInput): TaskStopDecision | null {
  if (!(STOP_STATUSES as readonly string[]).includes(input.status)) return null;
  const problem = input.error?.trim() || defaultProblem(input.status);
  const plan = input.plan ?? null;
  const canApprovePlan = input.status === 'blocked'
    && Boolean(plan && input.currentPlanId && plan.planId === input.currentPlanId);

  if (canApprovePlan && plan) {
    return {
      problem,
      options: [
        {
          id: 'approve',
          label: '确认并执行这份计划',
          description: `按已生成的「${plan.title}」共 ${String(plan.steps.length)} 步执行；确认前不会改动任何文件。`,
          recommended: true
        }
      ]
    };
  }

  if (input.status === 'budget_exhausted') {
    return {
      problem,
      options: [
        {
          id: 'budget',
          label: '先追加预算',
          description: '预算用尽时继续会被门禁拦下；打开「统计」页的任务卡追加轮次或模型调用后再继续。',
          recommended: true
        }
      ]
    };
  }

  return {
    problem,
    options: [
      {
        id: 'resume',
        label: '继续任务',
        description: resumeDescription(input.status),
        recommended: true
      }
    ]
  };
}
