import React from 'react';
import type { AgentTask } from '../../../../shared/contracts';
import { CliDelegationLauncher } from './CliDelegationDialog';
import { TaskSourceSwitch, type TaskSourceOption } from './TaskSourceSwitch';

/**
 * 工程工作台的四页骨架（V2.1 §16.6）。
 *
 * 为什么页签放在任务页而不复用会话页那三个：会话页的「对话/轨迹/统计」讲的是
 * 一次问答的三面，工程任务还多一面——每个模型各自的输出。四个页签对应四类
 * 问题：现在怎么样（对话）、原始细节是什么（输出）、按什么顺序发生（轨迹）、
 * 花了多少（统计）。切页只切渲染，不重开订阅、不重启执行。
 */

export type WorkbenchTab = 'conversation' | 'trajectory' | 'output' | 'stats';

export const WORKBENCH_TABS: ReadonlyArray<{ id: WorkbenchTab; label: string; hint: string }> = [
  { id: 'conversation', label: '对话', hint: '主任务进度与每个模型的输出' },
  { id: 'trajectory', label: '轨迹', hint: '阶段怎么推进、为什么回退、工具调用按次聚合' },
  { id: 'output', label: '输出', hint: '验收结论、交付物、改动与逐轮证据；原始事件在详情里' },
  { id: 'stats', label: '统计', hint: '耗时、轮次、模型/工具次数、Token、预算与失败分布' }
];

const STATUS_LABEL: Record<AgentTask['status'], string> = {
  created: '已创建',
  planning: '规划中',
  awaiting_clarification: '等待补充',
  plan_ready: '计划已生成',
  awaiting_approval: '等待审批',
  executing: '执行中',
  verifying: '验证中',
  report_pending: '待确认',
  awaiting_next_round: '可追问',
  pause_requested: '暂停请求中',
  pausing: '停止工具中',
  cancel_requested: '取消请求中',
  cancelling: '取消中',
  paused: '已暂停',
  interrupted: '已中断',
  budget_exhausted: '预算用尽',
  blocked: '受阻',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消'
};

const TERMINAL = new Set<AgentTask['status']>(['completed', 'failed', 'cancelled']);

export function EngineeringWorkbenchBar(props: {
  task: AgentTask;
  hideTabs?: boolean;
  tab: WorkbenchTab;
  onTab: (tab: WorkbenchTab) => void;
  onExport: () => void;
  onCancel: () => void;
  onPause: () => void;
  onResume: () => void;
  /** 任务主源与手动换源；不传就不显示，旧调用方行为不变。 */
  sourceSwitch?: {
    currentId?: string;
    currentLabel: string;
    options: readonly TaskSourceOption[];
    disabledReason?: string | null;
    busy?: boolean;
    onSwitch: (source: TaskSourceOption) => void;
  };
}) {
  return (
    <div className="wb-bar">
      <div className="wb-bar-task">
        <div className="wb-bar-identity">
          <div className="wb-bar-heading">
            <span className="wb-bar-title" title={props.task.title}>{props.task.title}</span>
            <span className={`pill s-${props.task.status}`}>{STATUS_LABEL[props.task.status]}</span>
          </div>
          {(props.task.workspaceRoot || props.task.acceptedConversationPlan) && (
            <div className="wb-bar-meta muted">
              {props.task.acceptedConversationPlan && (
                <span title={props.task.acceptedConversationPlan.goal}>
                  会话计划 v{props.task.acceptedConversationPlan.version}
                </span>
              )}
              {props.task.workspaceRoot && (
                <span className="wb-bar-root" title={props.task.workspaceRoot}>
                  {props.task.workspaceRoot}
                </span>
              )}
            </div>
          )}
          {props.sourceSwitch && (
            <div className="wb-bar-source">
              <TaskSourceSwitch {...props.sourceSwitch} />
            </div>
          )}
        </div>
        <div className="wb-bar-actions">
          <button className="btn ghost" type="button" onClick={props.onExport}>导出诊断</button>
          {/* 子任务委派：同一工作目录已有 CLI 在跑时，执行器会明确拒绝并发写入。 */}
          {!['cancelled', 'cancel_requested', 'cancelling'].includes(props.task.status) && (
            <CliDelegationLauncher task={props.task} />
          )}
          {/* 取消是整任务的动作，放任务头；审批按钮只在各自卡片上出现一次，
              不再另起一条悬浮栏，避免同一个「确认并执行」出现两遍。 */}
          {['paused', 'interrupted', 'budget_exhausted', 'blocked'].includes(props.task.status) && (
            <button className="btn" type="button" onClick={props.onResume}>继续任务</button>
          )}
          {!TERMINAL.has(props.task.status) && props.task.status !== 'paused' && (
            <button className="btn ghost" type="button" onClick={props.onPause}>暂停</button>
          )}
          {!TERMINAL.has(props.task.status) && (
            <button className="btn ghost" type="button" onClick={props.onCancel}>取消任务</button>
          )}
        </div>
      </div>
      {!props.hideTabs && <nav className="wb-tabs" role="tablist" aria-label="工程工作台">
        {WORKBENCH_TABS.map(item => (
          <button
            key={item.id}
            role="tab"
            type="button"
            aria-selected={props.tab === item.id}
            className={props.tab === item.id ? 'is-active' : undefined}
            title={item.hint}
            onClick={() => props.onTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </nav>}
    </div>
  );
}
