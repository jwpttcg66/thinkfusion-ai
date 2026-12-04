import React, { useEffect, useMemo, useState } from 'react';
import type { AgentEvent, AgentTask } from '../../../../shared/contracts';
import type { GoalDrivenWorkbenchView } from '../../../../shared/goal-driven-cycle';
import { projectFlowObservation } from '../../../../shared/flow-observation';
import { activityDescription, type ObservabilityEvent } from '../../../../shared/observability';
import { TASK_MODEL_PURPOSE_LABEL } from '../../../../shared/task-stream';
import { EventInspector } from '../EventInspector';

const criterionText: Record<string, string> = { MET:'已满足', PARTIAL:'部分满足', UNMET:'未满足', UNVERIFIED:'未验证', WAIVED:'已豁免' };
const checkText: Record<string, string> = { passed:'通过', failed:'失败', skipped:'已跳过' };
const checkName: Record<string, string> = { compile:'编译／语法', run:'运行', tests:'测试', diagnostics:'诊断' };
const gapText: Record<string, string> = { failed:'失败', unverified:'未验证', stale:'证据过期' };
const time = (at: number) => new Date(at).toLocaleTimeString();

/** 不改变主会话布局和订阅，只有用户主动打开时挂载。 */
export function FlowObservationPanel(props: {
  task: AgentTask;
  events: readonly AgentEvent[];
  workbench?: GoalDrivenWorkbenchView | null;
  onClose: () => void;
  onLocate: (eventId: string) => void;
}) {
  const view = useMemo(() => projectFlowObservation(props.task, props.events, props.workbench), [props.task, props.events, props.workbench]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [rawOpen, setRawOpen] = useState(false);
  const selected = view.events.find(event => event.eventId === selectedId);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); props.onClose(); } };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [props.onClose]);
  const inspect = (event: ObservabilityEvent, text = '查看事件') => <button type="button" className="flow-event-link" onClick={() => setSelectedId(event.eventId)} data-flow-event={event.eventId}>{text}</button>;
  return (
    <aside className="flow-observation" id="flow-observation" aria-label="流程观察" data-task-id={view.taskId}>
      <header className="flow-observation-header">
        <div><h2>流程观察</h2><p>{props.task.title}</p></div>
        <button type="button" className="btn ghost" onClick={props.onClose} aria-label="关闭流程观察">关闭</button>
      </header>
      <div className="flow-observation-body">
        <section className="flow-overview" aria-label="流程状态">
          <span className={'pill' + (view.stopped ? '' : ' is-live')}>{view.status}</span>
          <dl>
            <div><dt>{view.currentStage ? '当前阶段' : '最近阶段'}</dt><dd>{view.currentStage ?? (view.latestStage ? `${view.latestStage.label} · ${view.latestStage.state}` : '尚未记录阶段事件')}</dd></div>
            <div><dt>当前动作</dt><dd>{view.active.length ? <ul>{view.active.map(event => <li key={event.eventId} data-flow-active={event.eventId}>{event.actor.label} · {String(event.payload.tool ?? TASK_MODEL_PURPOSE_LABEL[String(event.payload.purpose) as keyof typeof TASK_MODEL_PURPOSE_LABEL] ?? event.payload.purpose ?? '调用')} · {time(event.occurredAt)} 开始 {inspect(event)}</li>)}</ul> : view.stopped ? '没有显示为正在执行的调用' : '尚无未结束的模型或工具调用记录'}</dd></div>
            <div><dt>等待／停止原因</dt><dd>{view.waitingReason || (view.stopped ? '没有额外原因记录' : '没有记录需要用户处理的等待')}</dd></div>
            <div><dt>下一步</dt><dd>{view.next ?? (view.stopped ? '以当前任务状态为准；本轮未记录下一步决策' : '本轮尚未产生下一步决策')}</dd></div>
          </dl>
          <p className="flow-counts">{view.counts.models} 次模型调用 · {view.counts.tools} 次工具执行 · {view.counts.events} 条原始事件</p>
          {props.task.executionPolicy && <p className="muted">{props.task.executionPolicy.profile === 'single-model' ? '单模型' : '协作'} · {props.task.executionPolicy.selectedSourceId}</p>}
          {view.latestEvent && <p className="muted">最近记录 {time(view.latestEvent.occurredAt)} · {inspect(view.latestEvent, activityDescription(view.latestEvent) || String(view.latestEvent.payload.type))}</p>}
        </section>

        {view.warnings.length > 0 && <section className="flow-warnings" aria-label="记录待核对"><h3>记录待核对 · {view.warnings.length}</h3><p>这些是记录完整性提示，不代表后台仍在运行。</p><ul>{view.warnings.map((warning,index) => <li key={`${warning.event.eventId}:${index}`}>{warning.text} {inspect(warning.event)}</li>)}</ul></section>}

        <section aria-label="交付结论"><h3>交付结论</h3>
          {view.conclusion ? <>
            <p>{view.conclusion.acceptanceText ?? '没有记录验收结论'}</p>
            {view.stopReason && <p className="muted">停止／收口原因：{view.stopReason}</p>}
            {view.gaps.length > 0
              ? <><h4>未满足条件 · {view.gaps.length}</h4><ul className="flow-gaps">{view.gaps.map(gap => <li key={gap.id}><b>{gap.label}</b> · {gapText[gap.status] ?? gap.status}</li>)}</ul></>
              : <p className="muted">没有记录到未满足条件。</p>}
            {view.conclusion.facts.length > 0 && <ul className="flow-facts">{view.conclusion.facts.map((fact, index) => <li key={`${String(index)}:${fact}`}>{fact}</li>)}</ul>}
            <p className="muted">与主会话、结果面板共用同一份结论投影；这里不重新评估。</p>
          </> : <p>任务尚未结算，不生成结论；已记录的验证证据见下方。</p>}
        </section>

        <section aria-label="阶段记录"><h3>阶段记录</h3><p className="muted">仅列真实记录。未记录的阶段不代表已完成或已跳过。</p>
          {view.stages.length ? <ol className="flow-stage-list">{view.stages.map(stage => <li key={stage.event.eventId} data-stage-state={stage.event.phase}><div><b>{stage.label}</b><span>{stage.state}</span><time>{time(stage.event.occurredAt)}</time>{inspect(stage.event)}</div>{stage.reason && <p>{stage.reason}</p>}{stage.roundNumber !== undefined && <small>第 {stage.roundNumber} 轮</small>}</li>)}</ol> : <p>尚未记录阶段事件；旧任务不补造阶段。</p>}
        </section>

        <section aria-label="验收标准"><h3>验收标准</h3><p className="muted">显示系统已有判定，观察面板不重新评估目标。</p>
          {view.criteria.length ? <ul className="flow-criteria">{view.criteria.map(item => <li key={item.criterionId}><p>{item.description}</p><span>系统记录：{criterionText[item.status] ?? item.status}</span>{item.evidenceRefs.length ? <details><summary>{item.evidenceRefs.length} 条证据引用</summary><ul>{item.evidenceRefs.map(ref => <li key={ref}><code>{ref}</code></li>)}</ul></details> : <span className="muted"> · 未记录证据引用</span>}</li>)}</ul> : <p>没有记录到逐条验收标准。</p>}
          {view.criterionEvent && inspect(view.criterionEvent, '查看目标判定依据')}
        </section>

        <section aria-label="验证证据"><h3>验证证据</h3>
          {view.reports.length ? view.reports.map(({event,report}, index) => <div className="flow-report" key={event.eventId}><h4>执行报告 {index+1} · {time(event.occurredAt)}</h4>{report.verification?.checks ? <ul>{Object.entries(checkName).map(([key,label]) => {const check = report.verification?.checks?.[key as keyof NonNullable<typeof report.verification.checks>];const data = check && !Array.isArray(check) ? check : null;return <li key={key}><b>{label}</b> · {data ? checkText[data.status] ?? data.status : '未记录'}{data && 'exitCode' in data && data.exitCode !== undefined ? ` · 退出码 ${data.exitCode}` : ''}{data && 'command' in data && data.command ? <code>{data.command}</code> : null}{data?.detail && <p>{data.detail}</p>}</li>;})}</ul> : <p>本报告没有记录验证检查，不能当作通过。</p>}{inspect(event, '查看报告、输出与证据')}</div>) : <p>尚未记录执行验证报告。</p>}
        </section>

        <section aria-label="审核记录"><h3>审核记录</h3>{view.reviews.length ? view.reviews.map(({event,review}) => <div key={event.eventId}><p>{review.backend === 'rules' ? '规则检查（不代表模型审核已执行）' : '模型审核'} · {review.needsFix ? '需要修复' : '未要求修复'}</p>{review.reviewSkippedReason && <p>{review.reviewSkippedReason}</p>}{inspect(event, '查看审核依据')}</div>) : <p>尚未记录审核结果。</p>}</section>

        <section aria-label="循环决策"><h3>最近循环决策</h3>{view.decision ? <><p>{view.decision.value.decisionType} · {view.decision.value.reason}</p><p>{view.decision.value.requiresUser ? '需要用户处理' : '无需用户介入'} · {time(view.decision.event.occurredAt)}</p>{props.task.currentRoundId && view.decision.event.roundId !== props.task.currentRoundId && <p className="muted">这是历史轮次决策，不作为当前轮下一步。</p>}{inspect(view.decision.event, '查看决策与输入证据')}</> : <p>尚未记录循环决策。</p>}</section>

        <section aria-label="交付文件"><h3>当前目标物 · {view.deliverables.length}</h3>{view.deliverables.length ? <ul>{view.deliverables.map(path => { const source = view.files.find(file => file.path === path); return <li key={path}><code>{path}</code>{source ? <> {inspect(source.event, '来源报告')}</> : null}</li>; })}</ul> : <p>没有记录到交付文件。</p>}</section>

        <details className="flow-raw-events" onToggle={event => setRawOpen(event.currentTarget.open)}><summary>全部原始事件 · {view.counts.events}</summary>{rawOpen && <ol>{view.events.map(event => <li key={event.eventId}><time>{time(event.occurredAt)}</time> {event.actor.label} · {inspect(event, String(event.payload.type))}</li>)}</ol>}</details>
      </div>
      {selected && <section className="flow-event-inspector" aria-label="流程事件详情"><header><h3>事件详情</h3><button type="button" className="btn ghost" onClick={() => props.onLocate(selected.eventId)}>定位到输出页</button><button type="button" className="btn ghost" onClick={() => setSelectedId(null)} aria-label="关闭流程事件详情">关闭</button></header><p><code>{selected.eventId}</code> · task {selected.taskId} · run {selected.runId}</p><EventInspector event={selected} /></section>}
    </aside>
  );
}
