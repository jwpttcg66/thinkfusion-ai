import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { AgentEvent, AgentTask } from '../../../../shared/contracts';
import type { ExecutionRecord } from '../../../../shared/execution-history';
import type { ObservabilityEvent } from '../../../../shared/observability';
import { BUDGET_DIMENSION_TEXT } from '../../../../shared/task-budget';
import type { TaskBudgetView } from '../../../../shared/task-budget-api';
import { autoContinueOf } from '../../../../shared/task-continue';
import {
  groupModelCalls,
  groupToolCalls,
  summarizeModelCalls,
  summarizeToolCalls,
  verificationFailures,
  type CallStatus
} from '../../../../shared/workbench-activity';

/**
 * 统计：只回答「这次花了多久、用了多少」。
 * 逐轮报告、验证详情、恢复卡不在这里；它们分别在输出与轨迹。
 */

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

const CALL_STATUS_LABEL: Record<CallStatus, string> = {
  running: '进行中',
  completed: '完成',
  failed: '执行失败',
  cancelled: '已取消',
  rejected: '派发前拒绝',
  unknown: '未记录结束'
};

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '未提供';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${String(minutes)} 分 ${String(seconds)} 秒`;
}

export function TaskStats(props: {
  task: AgentTask;
  activity: readonly ObservabilityEvent[];
  events?: readonly AgentEvent[];
  onOpenOutput?: (eventId?: string) => void;
  onOpenTrajectory?: (roundId?: string) => void;
}) {
  const { task, activity } = props;
  const activityRounds = activity.filter(item => item.payload.type === 'round.started').length;
  const [executions, setExecutions] = useState<ExecutionRecord[]>([]);
  const [executionsLoading, setExecutionsLoading] = useState(true);
  const [executionsError, setExecutionsError] = useState('');
  const executionTaskId = useRef(task.taskId);
  const executionRevision = (props.events ?? [])
    .filter(event => [
      'round.started',
      'report.ready',
      'review.ready',
      'cycle.decision.created',
      'task.completed',
      'task.failed',
      'task.cancelled'
    ].includes(event.type))
    .map(event => event.eventId ?? `${event.type}:${String(event.sequence ?? event.at)}`)
    .join('|');
  useEffect(() => {
    let active = true;
    if (executionTaskId.current !== task.taskId) {
      executionTaskId.current = task.taskId;
      setExecutions([]);
    }
    setExecutionsLoading(true);
    setExecutionsError('');
    void window.agentAPI.getTaskExecutions(task.taskId)
      .then(records => {
        if (!active) return;
        setExecutions(records);
      })
      .catch(cause => {
        if (!active) return;
        setExecutionsError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (active) setExecutionsLoading(false);
      });
    return () => { active = false; };
  }, [task.taskId, executionRevision]);
  // 统计页必须读完整持久化账本；activity 是当前窗口（会被事件配额裁剪），
  // 不能拿它单独推导总轮次。账本未到时才暂时显示活动窗口里的轮次。
  const rounds = Math.max(activityRounds, executions.length);
  const endedAt = activity
    .filter(item => ['task.completed', 'task.failed', 'task.cancelled'].includes(String(item.payload.type)))
    .map(item => item.occurredAt)
    .at(-1) ?? null;
  const elapsed = (endedAt ?? Date.now()) - task.createdAt;

  const toolRows = useMemo(() => groupToolCalls(activity), [activity]);
  const modelRows = useMemo(() => groupModelCalls(activity), [activity]);
  const tools = useMemo(() => summarizeToolCalls(toolRows), [toolRows]);
  const models = useMemo(() => summarizeModelCalls(modelRows), [modelRows]);
  // 概览和按轮次的总量必须来自完整持久化账本；activity 只用于当前窗口的
  // 明细、Token 与耗时补充，不能拿它冒充全任务总量。
  const activityModelCalls = modelRows.length;
  const callDuration =
    modelRows.reduce((sum, row) => sum + (row.durationMs ?? 0), 0) +
    toolRows.reduce((sum, row) => sum + (row.durationMs ?? 0), 0);
  const timedCalls = modelRows.filter(row => row.durationMs !== null).length
    + toolRows.filter(row => row.durationMs !== null).length;
  const tokenKnownCalls = modelRows.filter(row => row.tokens !== null).length;
  const tokenSum = modelRows.reduce((sum, row) => sum + (row.tokens ?? 0), 0);

  const roundNumber = new Map<string, number>();
  for (const item of activity) {
    if (item.payload.type === 'round.started' && item.roundId) {
      const number = Number(item.payload.roundNumber ?? NaN);
      if (Number.isFinite(number)) roundNumber.set(item.roundId, number);
    }
  }
  const checkFailures = useMemo(() => verificationFailures(props.events ?? []), [props.events]);
  const failureRows = useMemo(() => {
    const map = new Map<string, { roundId: string | null; tool: string; failed: number; rejected: number; eventId: string }>();
    for (const row of toolRows) {
      const failed = row.status === 'failed';
      if (!failed && !row.rejected) continue;
      const key = `${row.roundId ?? ''}:${row.tool}`;
      const hit = map.get(key) ?? { roundId: row.roundId, tool: row.tool, failed: 0, rejected: 0, eventId: row.eventId };
      if (failed) hit.failed += 1;
      if (row.rejected) hit.rejected += 1;
      map.set(key, hit);
    }
    const toolFailures = [...map.values()].sort((left, right) => (right.failed + right.rejected) - (left.failed + left.rejected));
    return [
      ...toolFailures,
      ...checkFailures.map(row => ({
        roundId: row.roundId,
        tool: row.label,
        failed: row.failed,
        rejected: 0,
        eventId: row.eventId ?? ''
      }))
    ];
  }, [toolRows, checkFailures]);

  const roundRows = useMemo(() => {
    const map = new Map<string, {
      roundId: string;
      number: number | null;
      modelCalls: number | null;
      toolCalls: number | null;
      failed: number | null;
      rejected: number | null;
      activityModelCalls: number;
      activityToolCalls: number;
      activityFailed: number;
      activityRejected: number;
      startedAt: number;
      endedAt: number;
    }>();
    for (const record of executions) {
      const roundId = record.roundId ?? record.executionId;
      const startedAt = record.startedAt ?? 0;
      map.set(roundId, {
        roundId,
        number: record.roundNumber ?? roundNumber.get(roundId) ?? null,
        modelCalls: record.calls.modelCalls,
        toolCalls: record.calls.toolCalls,
        failed: record.calls.failed,
        rejected: record.calls.rejected,
        activityModelCalls: 0,
        activityToolCalls: 0,
        activityFailed: 0,
        activityRejected: 0,
        startedAt,
        endedAt: record.endedAt ?? startedAt
      });
    }
    for (const item of activity) {
      if (item.payload.type !== 'round.started' || !item.roundId) continue;
      const hit = map.get(item.roundId);
      if (hit) {
        if (hit.startedAt === 0) hit.startedAt = item.occurredAt;
        if (hit.number === null) hit.number = roundNumber.get(item.roundId) ?? null;
        hit.endedAt = Math.max(hit.endedAt, item.occurredAt);
      } else {
        map.set(item.roundId, {
          roundId: item.roundId,
          number: roundNumber.get(item.roundId) ?? null,
          modelCalls: 0,
          toolCalls: 0,
          failed: 0,
          rejected: 0,
          activityModelCalls: 0,
          activityToolCalls: 0,
          activityFailed: 0,
          activityRejected: 0,
          startedAt: item.occurredAt,
          endedAt: item.occurredAt
        });
      }
    }
    for (const row of modelRows) {
      if (!row.roundId) continue;
      const hit = map.get(row.roundId);
      if (!hit) continue;
      // 账本缺这条历史事件时才用活动窗口补；账本已知时不能重复累计。
      hit.activityModelCalls += 1;
      hit.endedAt = Math.max(hit.endedAt, row.endedAt ?? row.startedAt);
    }
    for (const row of toolRows) {
      if (!row.roundId) continue;
      const hit = map.get(row.roundId);
      if (!hit) continue;
      hit.activityToolCalls += 1;
      if (row.status === 'failed') hit.activityFailed += 1;
      if (row.rejected) hit.activityRejected += 1;
      hit.endedAt = Math.max(hit.endedAt, row.endedAt ?? row.startedAt);
    }
    return [...map.values()].map(row => {
      const activityTools = row.activityToolCalls > 0;
      return {
        roundId: row.roundId,
        number: row.number,
        modelCalls: row.modelCalls ?? (row.activityModelCalls > 0 ? row.activityModelCalls : null),
        toolCalls: row.toolCalls ?? (activityTools ? row.activityToolCalls : null),
        failed: row.failed ?? (activityTools ? row.activityFailed : null),
        rejected: row.rejected ?? (activityTools ? row.activityRejected : null),
        startedAt: row.startedAt,
        endedAt: row.endedAt
      };
    }).sort((left, right) => {
      const leftNumber = left.number ?? Number.MAX_SAFE_INTEGER;
      const rightNumber = right.number ?? Number.MAX_SAFE_INTEGER;
      if (leftNumber !== rightNumber) return leftNumber - rightNumber;
      return left.startedAt - right.startedAt;
    });
  }, [activity, executions, modelRows, toolRows, roundNumber]);

  const sumKnown = (values: Array<number | null>): number =>
    values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  const modelCallsKnown = roundRows.every(row => row.modelCalls !== null);
  const toolCallsKnown = roundRows.every(row => row.toolCalls !== null);
  const failedCallsKnown = roundRows.every(row => row.failed !== null);
  const rejectedCallsKnown = roundRows.every(row => row.rejected !== null);
  const modelCallTotal = sumKnown(roundRows.map(row => row.modelCalls));
  const toolCallTotal = sumKnown(roundRows.map(row => row.toolCalls));
  const failedCallTotal = sumKnown(roundRows.map(row => row.failed));
  const rejectedCallTotal = sumKnown(roundRows.map(row => row.rejected));
  const aggregateCountText = (value: number, known: boolean): string =>
    known ? String(value) : `${String(value)} + 未记录`;
  const rowCountText = (value: number | null): string =>
    value === null ? '未记录' : String(value);
  const modelCallText = aggregateCountText(modelCallTotal, modelCallsKnown);
  const toolCallText = aggregateCountText(toolCallTotal, toolCallsKnown);
  const failedCallText = aggregateCountText(failedCallTotal, failedCallsKnown);
  const rejectedCallText = aggregateCountText(rejectedCallTotal, rejectedCallsKnown);

  /**
   * 预算（P1）：主进程 TaskManager.budgetView 是唯一核算入口。
   * 只在任务切换或账本相关事件变化时重读；流式 delta 不触发 IPC。
   */
  const budgetEvents = props.events ?? [];
  const lastBudget = [...budgetEvents].reverse()
    .filter((event): event is Extract<AgentEvent, { type: 'cycle.decision.created' }> => event.type === 'cycle.decision.created')
    .at(-1)?.budget ?? null;
  const exhaustedAt = [...budgetEvents].reverse()
    .filter((event): event is Extract<AgentEvent, { type: 'task.budget.exhausted' }> => event.type === 'task.budget.exhausted')
    .at(-1) ?? null;
  const budgetRevision = budgetEvents
    .filter(event => event.type === 'round.started' || event.type === 'task.model.call.started'
      || event.type === 'task.model.call.finished' || event.type === 'task.budget.updated')
    .map(event => `${String(event.sequence ?? event.at)}:${event.eventId ?? event.type}`)
    .join('|');
  const budgetTaskId = useRef(task.taskId);
  const [budgetView, setBudgetView] = useState<TaskBudgetView | null>(null);
  const [budgetLoading, setBudgetLoading] = useState(true);
  const [budgetError, setBudgetError] = useState('');

  useEffect(() => {
    let active = true;
    if (budgetTaskId.current !== task.taskId) {
      budgetTaskId.current = task.taskId;
      setBudgetView(null);
    }
    setBudgetError('');
    setBudgetLoading(true);
    void window.agentAPI.getTaskBudget(task.taskId)
      .then(view => { if (active) setBudgetView(view); })
      .catch(cause => { if (active) setBudgetError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { if (active) setBudgetLoading(false); });
    return () => { active = false; };
  }, [task.taskId, budgetRevision]);

  const budget = budgetView?.budget ?? task.budget ?? null;
  const budgetState = budgetView?.state ?? null;
  const limitText = (used: number | null, limit: number | null | 'unknown') => {
    const measured = used === null ? '未记账' : String(used);
    if (limit === null) return measured;
    if (limit === 'unknown') return `${measured} / 上限未知`;
    return `${measured}/${String(limit)}`;
  };
  const [extraRounds, setExtraRounds] = useState('');
  const [budgetMsg, setBudgetMsg] = useState('');
  const [budgetBusy, setBudgetBusy] = useState(false);
  const [autoBusy, setAutoBusy] = useState(false);
  const [autoMsg, setAutoMsg] = useState('');
  const autoOn = autoContinueOf(task);
  const toggleAutoContinue = async (next: boolean) => {
    setAutoBusy(true);
    try {
      const result = await window.agentAPI.setTaskAutoContinue({ taskId: task.taskId, autoContinue: next });
      setAutoMsg(result.autoContinue ? '已打开：判定要开下一轮时自动开' : '已关闭：判定要开下一轮时停在等待你继续');
    } catch (err) {
      setAutoMsg(`设置失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setAutoBusy(false);
    }
  };
  const addRounds = async () => {
    if (!budgetView) { setBudgetMsg('预算读取完成后再追加'); return; }
    const add = Number.parseInt(extraRounds, 10);
    if (!Number.isInteger(add) || add <= 0) {
      setBudgetMsg('要追加的轮数得是正整数');
      return;
    }
    const current = budgetView.budget.maxRounds ?? budgetView.state.limits.maxRounds;
    if (typeof current !== 'number') {
      setBudgetMsg('当前没有轮数上限，不需要追加');
      return;
    }
    setBudgetBusy(true);
    try {
      const result = await window.agentAPI.setTaskBudget({
        taskId: task.taskId,
        maxRounds: current + add
      });
      setBudgetView({ budget: result.budget, state: result.state, gate: result.gate });
      setBudgetMsg(
        result.gate.ok
          ? `轮数上限已调到 ${String(result.budget.maxRounds ?? current)}：${result.gate.reason}；任务状态 ${STATUS_LABEL[result.status]}`
          : `已写入但仍不放行：${result.gate.reason}`
      );
      setExtraRounds('');
    } catch (err) {
      setBudgetMsg(`追加失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBudgetBusy(false);
    }
  };

  return (
    <div className="task-stats">
      <section className="card">
        <div className="card-head">
          <h2>概览</h2>
          <span className={`pill s-${task.status}`}>{STATUS_LABEL[task.status]}</span>
        </div>
        <div className="stats-grid">
          <div><span className="task-progress-key">任务</span><b>{task.title}</b></div>
          <div><span className="task-progress-key">任务总耗时</span><b>{formatDuration(elapsed)}</b></div>
          <div><span className="task-progress-key">轮次</span><b>{rounds}</b></div>
          <div><span className="task-progress-key">模型调用</span><b>{modelCallText}</b></div>
          <div><span className="task-progress-key">工具调用</span><b>{toolCallText}</b></div>
          <div><span className="task-progress-key">工具失败 / 拒绝</span><b>{failedCallText} / {rejectedCallText}</b></div>
          <div><span className="task-progress-key">验证失败</span><b>{checkFailures.reduce((sum, row) => sum + row.failed, 0)}</b></div>
          <div><span className="task-progress-key">调用耗时之和</span><b>{timedCalls === 0 ? '未提供' : formatDuration(callDuration)}</b></div>
          <div><span className="task-progress-key">Token</span><b>{tokenKnownCalls === 0 ? '未提供' : `${String(tokenSum)}（当前窗口 ${String(tokenKnownCalls)}/${String(activityModelCalls)} 次有数据）`}</b></div>
        </div>
        <p className="muted">
          任务总耗时按任务创建到收尾计算；调用耗时之和只累加有记录的调用，可能小于或大于总耗时（并行执行时）。
        </p>
        {executionsError && (
          <p role="alert" className="settings-error">
            完整轮次账本读取失败：{executionsError}。当前只显示活动窗口里的轮次，可能少于真实执行次数。
          </p>
        )}
        <div className="row">
          <label>
            <input type="checkbox" checked={autoOn} disabled={autoBusy} onChange={event => void toggleAutoContinue(event.target.checked)} />
            无人值守：判定要开下一轮时自动开
          </label>
          {autoMsg && <span className="muted">{autoMsg}</span>}
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <h2>预算</h2>
          <span className="muted">
            {budgetLoading && !budgetView ? '读取中…' : budgetError ? '读取失败' : budgetView
              ? budgetView.state.exceeded.length > 0
                ? `已用尽：${budgetView.state.exceeded.map(dim => BUDGET_DIMENSION_TEXT[dim]).join('、')}`
                : '仍可开新一轮'
              : '未读取'}
          </span>
        </div>
        {budgetError && <p role="alert" className="settings-error">预算读取失败：{budgetError}。未使用本地估算。</p>}
        {budgetState && (
          <div className="stats-grid">
            <div><span className="task-progress-key">轮数</span><b>{limitText(budgetState.usage.rounds, budgetState.limits.maxRounds)}</b></div>
            <div><span className="task-progress-key">模型调用</span><b>{limitText(budgetState.usage.modelCalls, budgetState.limits.maxModelCalls)}</b></div>
            <div><span className="task-progress-key">Token 用量</span><b>{limitText(budgetState.usage.tokens, null)}</b></div>
            <div><span className="task-progress-key">判定用的数</span><b>{lastBudget?.note ?? '本轮还没有判定'}</b></div>
          </div>
        )}
        {budget?.dirty && budget.dirty.length > 0 && <p className="muted">预算里写错的字段已回落默认：{budget.dirty.join('、')}。</p>}
        {exhaustedAt && budget && (
          <div className="stats-grid">
            <div>
              <span className="task-progress-key">追加轮数</span>
              <input type="number" min={1} value={extraRounds} disabled={budgetBusy} onChange={e => setExtraRounds(e.target.value)} />
              <button type="button" disabled={budgetBusy || !budgetView} onClick={() => void addRounds()}>
                {budgetBusy ? '提交中…' : '追加并继续'}
              </button>
            </div>
            {budgetMsg && <div><span className="task-progress-key">结果</span><b>{budgetMsg}</b></div>}
          </div>
        )}
      </section>

      <section className="card">
        <div className="card-head">
          <h2>按模型</h2>
          <span className="muted">当前窗口 {activityModelCalls} 次调用 · Token {tokenKnownCalls === 0 ? '未提供' : `${String(tokenKnownCalls)} 次有数据`}</span>
        </div>
        {models.length === 0 ? <p className="muted">还没有模型调用记录。</p> : (
          <table className="stats-table">
            <thead><tr><th>来源 / 用途</th><th>调用</th><th>累计耗时</th><th>Token</th><th>轮次</th></tr></thead>
            <tbody>
              {models.map(row => (
                <tr key={`${row.source}:${row.purpose}`}>
                  <td>{row.source} · {row.purpose}</td>
                  <td>{row.calls}</td>
                  <td>{row.timed === 0 ? '未提供' : formatDuration(row.durationMs)}</td>
                  <td>{row.tokenCalls === 0 ? '未提供' : `${String(row.tokens)}（${String(row.tokenCalls)}/${String(row.calls)}）`}</td>
                  <td>{row.rounds.length}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="muted">Token 只汇总有 usage 记录的调用；缺失不补 0。</p>
      </section>

      <section className="card">
        <div className="card-head">
          <h2>按工具</h2>
          <span className="muted">完整账本 {toolCallText} 次 · 失败 {failedCallText} · 拒绝 {rejectedCallText}；下表为当前窗口</span>
        </div>
        {tools.length === 0 ? <p className="muted">还没有工具调用。</p> : (
          <table className="stats-table">
            <thead><tr><th>工具</th><th>调用</th><th>执行失败</th><th>派发前拒绝</th><th>累计耗时</th><th></th></tr></thead>
            <tbody>
              {tools.map(row => (
                <tr key={row.tool}>
                  <td>{row.tool}</td>
                  <td>{row.calls}</td>
                  <td>{row.failed}</td>
                  <td>{row.rejected}</td>
                  <td>{row.timed === 0 ? '未提供' : formatDuration(row.durationMs)}</td>
                  <td>{row.locate && props.onOpenOutput && (
                    <button className="btn ghost" type="button" onClick={() => props.onOpenOutput?.(row.locate!.eventId)}>定位</button>
                  )}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="muted">准备/开始/结果只算一次；下表按当前活动窗口展示工具明细，历史轮次总量以概览与按轮次为准。</p>
      </section>

      <section className="card">
        <div className="card-head">
          <h2>失败分布</h2>
          <span className="muted">{failureRows.length} 组（当前窗口）</span>
        </div>
        {failureRows.length === 0 ? <p className="muted">没有执行失败或派发前拒绝。</p> : (
          <table className="stats-table">
            <thead><tr><th>轮次</th><th>工具</th><th>执行失败</th><th>拒绝</th><th></th></tr></thead>
            <tbody>
              {failureRows.map(row => (
                <tr key={`${row.roundId ?? ''}:${row.tool}`}>
                  <td>{row.roundId ? (roundNumber.get(row.roundId) ? `第 ${String(roundNumber.get(row.roundId))} 轮` : row.roundId.slice(0, 8)) : '未记录轮次'}</td>
                  <td>{row.tool}</td>
                  <td>{row.failed}</td>
                  <td>{row.rejected}</td>
                  <td>{props.onOpenOutput && row.eventId && (
                    <button className="btn ghost" type="button" onClick={() => props.onOpenOutput?.(row.eventId)}>定位</button>
                  )}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="card">
        <div className="card-head">
          <h2>按轮次</h2>
          <span className="muted">
            {roundRows.length} 轮 · {executionsLoading ? '读取完整账本…' : '完整持久化账本'} · 逐轮报告与验证在输出页
          </span>
        </div>
        {roundRows.length === 0 ? <p className="muted">还没有轮次记录。</p> : (
          <table className="stats-table">
            <thead><tr><th>轮次</th><th>模型</th><th>工具</th><th>失败/拒绝</th><th>轮内耗时</th><th></th></tr></thead>
            <tbody>
              {roundRows.map(row => (
                <tr key={row.roundId}>
                  <td>{row.number !== null ? `第 ${String(row.number)} 轮` : row.roundId.slice(0, 8)}</td>
                  <td>{rowCountText(row.modelCalls)}</td>
                  <td>{rowCountText(row.toolCalls)}</td>
                  <td>{rowCountText(row.failed)} / {rowCountText(row.rejected)}</td>
                  <td>{formatDuration(row.endedAt - row.startedAt)}</td>
                  <td className="row">
                    {props.onOpenTrajectory && (
                      <button className="btn ghost" type="button" onClick={() => props.onOpenTrajectory?.(row.roundId)}>轨迹</button>
                    )}
                    {props.onOpenOutput && (
                      <button className="btn ghost" type="button" onClick={() => props.onOpenOutput?.()}>输出</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
