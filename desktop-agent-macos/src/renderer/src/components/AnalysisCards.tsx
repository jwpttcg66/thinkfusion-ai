import React, { useState } from 'react';
import type { AnalysisCard } from '../../../shared/analysis-card';
import { cardReuseDecision } from '../../../shared/analysis-card';

/**
 * 知识卡片列表：结论、带证据的发现、未确认项、来源。
 *
 * 只展示已存在的事实；「引用到输入」只把材料填进输入框，提交仍走正常入口。
 * 卡片不会修改任务状态、目标或验收。
 */
export function AnalysisCards(props: {
  cards: readonly AnalysisCard[];
  title?: string;
  onReference?: (card: AnalysisCard) => void;
  onLocateSource?: (sourceRef: string) => void;
  /** 已知来源集合：用于如实标出哪些发现已失效；不传就不判。 */
  knownSourceRefs?: ReadonlySet<string> | null;
}) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  if (props.cards.length === 0) return null;
  const toggle = (cardId: string) => setOpen(prev => ({ ...prev, [cardId]: !prev[cardId] }));
  return (
    <section className="analysis-cards" aria-label={props.title ?? '知识卡片'}>
      <div className="analysis-cards-head">
        <h3>{props.title ?? '知识卡片'}</h3>
        <span className="muted">{props.cards.length} 张 · 只读产物，不改变任务状态</span>
      </div>
      {props.cards.map(card => {
        const reuse = cardReuseDecision(card, {
          ...(props.knownSourceRefs !== undefined ? { knownSourceRefs: props.knownSourceRefs } : {}),
          ...(typeof card.goalVersion === 'number' ? { goalVersion: card.goalVersion } : {})
        });
        const expanded = open[card.cardId] ?? false;
        return (
          <article key={card.cardId} className={`analysis-card is-${card.status}`} data-card-id={card.cardId}>
            <header className="analysis-card-head">
              <div>
                <b>{card.question}</b>
                <p>{card.conclusion}</p>
              </div>
              <div className="analysis-card-badges">
                <span className="pill">{card.status === 'active' ? '有效' : card.status === 'superseded' ? '已被取代' : '已反驳'}</span>
                {!reuse.reusable && <span className="pill s-failed" title={reuse.reason}>需重新评估</span>}
                <button className="btn ghost" type="button" onClick={() => toggle(card.cardId)}>
                  {expanded ? '收起' : '展开'}
                </button>
                {props.onReference && (
                  <button className="btn ghost" type="button" onClick={() => props.onReference?.(card)}>
                    引用到输入
                  </button>
                )}
              </div>
            </header>
            <div className="analysis-card-meta muted">
              {card.ownership.taskId ? `任务 ${card.ownership.taskId.slice(0, 8)} · ` : ''}
              {card.ownership.roundId ? `轮次 ${card.ownership.roundId.slice(0, 8)} · ` : ''}
              {card.ownership.stageInstance !== undefined ? `第 ${card.ownership.stageInstance} 次分析 · ` : ''}
              {card.goalVersion !== undefined ? `目标 v${card.goalVersion} · ` : ''}
              {card.planVersion ? `计划 ${card.planVersion.slice(0, 12)} · ` : ''}
              更新于 {new Date(card.updatedAt).toLocaleTimeString()}
            </div>
            {expanded && (
              <>
                <h4>发现 · {card.findings.length}</h4>
                {card.findings.length === 0
                  ? <p className="muted">没有记录到带证据的发现。</p>
                  : (
                    <ul className="analysis-card-findings">
                      {card.findings.map((finding, index) => (
                        <li key={`${String(index)}:${finding.text}`}>
                          <p>{finding.text} {finding.confirmed ? '' : <span className="muted">（未确认）</span>}</p>
                          {finding.evidenceRefs.length > 0 && (
                            <div className="analysis-card-refs">
                              {finding.evidenceRefs.map(ref => (
                                <button
                                  key={ref}
                                  className="analysis-card-ref"
                                  type="button"
                                  title={props.onLocateSource ? '定位来源' : ref}
                                  onClick={() => props.onLocateSource?.(ref)}
                                  disabled={!props.onLocateSource}
                                >
                                  <code>{ref}</code>
                                </button>
                              ))}
                            </div>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                <h4>未确认 · {card.openItems.length}</h4>
                {card.openItems.length === 0
                  ? <p className="muted">没有未确认项。</p>
                  : <ul className="analysis-card-open">{card.openItems.map(item => <li key={item}>{item}</li>)}</ul>}
                <h4>来源 · {card.sources.length}</h4>
                {card.sources.length === 0
                  ? <p className="muted">没有记录来源。</p>
                  : <div className="analysis-card-refs">{card.sources.map(ref => <code key={ref}>{ref}</code>)}</div>}
                {card.supersedes && <p className="muted">取代：<code>{card.supersedes}</code></p>}
                {!reuse.reusable && <p className="warn-note">复用判定：{reuse.reason}</p>}
              </>
            )}
          </article>
        );
      })}
    </section>
  );
}
