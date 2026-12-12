import React, { useMemo } from 'react';
import type { AgentEvent } from '../../../../shared/contracts';
import type { ObservabilityEvent } from '../../../../shared/observability';
import {
  buildTrajectory,
  groupModelCalls,
  groupToolCalls,
  trajectoryNodeText,
  type TrajectoryNode
} from '../../../../shared/workbench-activity';
import { REENTRANT_STAGE_LABEL, STAGE_TRIGGER_LABEL } from '../../../../shared/reentrant-stage';

/**
 * 轨迹：一条按实际发生顺序的时间线。
 *
 * 阶段转移、工具调用、轮次/暂停/恢复/决策都在同一条线上；一次工具调用只占
 * 一条，准备/开始/结果收进展开详情。原始事件不在这里重铺，去输出页看。
 */

function formatTime(at: number): string {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatMs(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '未提供时长';
  if (value < 1000) return `${Math.round(value)} ms`;
  return `${(value / 1000).toFixed(1)} s`;
}

function statusText(node: Extract<TrajectoryNode, { kind: 'tool' }>): string {
  const row = node.tool;
  if (row.status === 'completed') return '完成';
  if (row.status === 'failed') return '执行失败';
  if (row.rejected) return '派发前拒绝';
  if (row.status === 'cancelled') return '已取消';
  if (row.status === 'unknown') return '结果未知';
  return '进行中';
}

export function TaskTrajectory(props: {
  events: readonly AgentEvent[];
  activity: readonly ObservabilityEvent[];
  plan?: { title: string; steps: ReadonlyArray<{ tool: string; description?: string }> } | null;
  onLocate?: (eventId: string) => void;
  onOpenFlow?: () => void;
  onOpenConversation?: () => void;
}) {
  const nodes = useMemo(
    () => buildTrajectory(props.events, props.activity),
    [props.events, props.activity]
  );
  const tools = useMemo(() => groupToolCalls(props.activity), [props.activity]);
  const models = useMemo(() => groupModelCalls(props.activity), [props.activity]);
  const rounds = new Set(nodes.map(node => {
    if (node.kind === 'stage') return node.transition.roundId;
    if (node.kind === 'tool') return node.tool.roundId ?? '';
    return node.roundId ?? '';
  }).filter(Boolean)).size;

  return (
    <section className="card task-trajectory" aria-label="任务轨迹">
      <div className="card-head">
        <div>
          <h2>任务轨迹</h2>
          <p className="muted">
            {rounds} 轮 · {models.length} 次模型调用 · {tools.length} 次工具调用 · {nodes.length} 个节点
          </p>
        </div>
        <div className="row">
          {props.onOpenConversation && (
            <button className="btn ghost" type="button" onClick={props.onOpenConversation}>原会话</button>
          )}
          {props.onOpenFlow && (
            <button className="btn ghost" type="button" onClick={props.onOpenFlow}>流程观察</button>
          )}
        </div>
      </div>

      {props.plan && props.plan.steps.length > 0 && (
        <details className="trace-plan">
          <summary>计划树 · {props.plan.steps.length} 步</summary>
          <ol>
            {props.plan.steps.map((step, index) => (
              <li key={`${step.tool}:${String(index)}`}>
                <b>{step.tool}</b> {step.description ?? ''}
              </li>
            ))}
          </ol>
        </details>
      )}

      {nodes.length === 0 ? (
        <p className="muted">还没有可展示的阶段或调用记录。</p>
      ) : (
        <ol className="trace-flow">
          {nodes.map(node => {
            if (node.kind === 'stage') {
              const transition = node.transition;
              const from = transition.from ? REENTRANT_STAGE_LABEL[transition.from] : '起始';
              return (
                <li key={node.key} className="trace-node is-stage" data-stage={transition.stage}>
                  <span className="trace-node-time">{formatTime(node.at)}</span>
                  <span className="trace-node-dot" aria-hidden="true" />
                  <div className="trace-node-body">
                    <div className="trace-node-head">
                      <b>{from} → {REENTRANT_STAGE_LABEL[transition.stage]}</b>
                      <span className="muted">
                        第 {transition.stageInstance} 次 · {STAGE_TRIGGER_LABEL[transition.trigger]}
                        {transition.roundNumber !== undefined ? ` · 第 ${transition.roundNumber} 轮` : ''}
                      </span>
                      {node.eventId && props.onLocate && (
                        <button className="btn ghost" type="button" onClick={() => props.onLocate?.(node.eventId!)}>
                          查看证据
                        </button>
                      )}
                    </div>
                    {transition.reason && <p>{transition.reason}</p>}
                    {transition.evidenceRefs.length > 0 && (
                      <details>
                        <summary>{transition.evidenceRefs.length} 条证据引用</summary>
                        <ul>{transition.evidenceRefs.map(ref => <li key={ref}><code>{ref}</code></li>)}</ul>
                      </details>
                    )}
                  </div>
                </li>
              );
            }
            if (node.kind === 'tool') {
              const row = node.tool;
              return (
                <li key={node.key} className={`trace-node is-tool is-${row.status}`}>
                  <span className="trace-node-time">{formatTime(node.at)}</span>
                  <span className="trace-node-dot" aria-hidden="true" />
                  <div className="trace-node-body">
                    <div className="trace-node-head">
                      <b>{row.tool}</b>
                      <span className="muted">
                        {row.owner ? `发起：${row.owner} · ` : ''}
                        {row.roundId ? `轮次 ${row.roundId.slice(0, 8)} · ` : ''}
                        {statusText(node)} · {formatMs(row.durationMs)}
                      </span>
                      {props.onLocate && (
                        <button className="btn ghost" type="button" onClick={() => props.onLocate?.(row.eventId)}>
                          查看证据
                        </button>
                      )}
                    </div>
                    <details>
                      <summary>参数与结果</summary>
                      {row.args && <pre className="md-code">{JSON.stringify(row.args, null, 2)}</pre>}
                      {row.error && <p className="warn-note">{row.error}</p>}
                    </details>
                  </div>
                </li>
              );
            }
            return (
              <li key={node.key} className={`trace-node is-marker is-${node.tone}`}>
                <span className="trace-node-time">{formatTime(node.at)}</span>
                <span className="trace-node-dot" aria-hidden="true" />
                <div className="trace-node-body">
                  <div className="trace-node-head">
                    <b>{node.label}</b>
                    {node.eventId && props.onLocate && (
                      <button className="btn ghost" type="button" onClick={() => props.onLocate?.(node.eventId)}>
                        查看记录
                      </button>
                    )}
                  </div>
                  {node.detail && <p>{node.detail}</p>}
                </div>
              </li>
            );
          })}
        </ol>
      )}
      <p className="muted">
        轨迹只列阶段、调用与状态变化；原始事件、参数与输出在「输出」页，统计只算次数与耗时。
      </p>
    </section>
  );
}
