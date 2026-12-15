import { AnswerFooter } from './AnswerFooter';
import React, { useEffect, useRef, useState } from 'react';
import {
  normalizeExecutionConfig,
  type ChannelStatus,
  type Conversation,
  type ConversationExecutionConfig,
  type ConversationMessage,
  type Synthesis
} from '../../../shared/conversation';
import { splitSummarySections } from '../../../shared/text';
import type { DebateView } from '../../../shared/contracts';
import { routingLabel, workspaceLabel } from '../../../shared/workspace';
import { projectRunView, type RunView } from '../../../shared/task-view';
import type { TaskEventEnvelope } from '../../../shared/task-events';
import {
  contextComponentMarker,
  isContextComponentEvent,
  isContextComponentType,
  type ContextComponentEvent,
  type ContextComponentMarker
} from '../../../shared/context-component-events';
import { mergeConversationTimeline } from '../../../shared/conversation-timeline';
import { AutoFollowPre } from './AutoFollowPre';
import { MarkdownBody } from './MarkdownBody';
import { ConversationPlanCard } from './ConversationPlanCard';
import { useFilePreview } from './FilePreview';

/**
 * The conversation workspace: what the user reads and replies to.
 *
 * This is deliberately plain. It renders text that came from a chat page, plus
 * one structured block at the end that the app derived itself. Nothing here
 * shows a plan, a JSON block, or a step list — if a conversation ever needs
 * those, it went down the wrong path and the router should be fixed instead of
 * the view.
 */

const INTENT_LABEL: Record<Conversation['intent'], string> = {
  answer: '问答',
  research: '研究',
  compare: '比较',
  extract: '网页提取',
  workspace: '工作区任务'
};

/** Model Router 收敛后的模式名，和设置面板里的四档说法保持一致。 */
function modeLabelOf(mode: 'web' | 'local' | 'cloud' | 'hybrid'): string {
  if (mode === 'web') return '模型主导（旧网页档）';
  if (mode === 'local') return '本地主导';
  if (mode === 'cloud') return '云端主导';
  return '混合主导';
}

const GOAL_LABEL: Record<'active' | 'paused' | 'blocked' | 'done', string> = {
  active: '进行中',
  paused: '已暂停',
  blocked: '受阻',
  done: '已完成'
};

const STATUS_LABEL: Record<Conversation['status'], string> = {
  thinking: '思考中',
  collecting: '收集中',
  comparing: '比较中',
  synthesizing: '综合中',
  answered: '已回答',
  awaiting_user: '等待你补充',
  failed: '失败',
  cancelled: '已取消'
};

/** 导出结果里那句「12.4 KB」，比一串字节数好读。 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 这条会话自己用的执行模式。
 *
 * 底栏那行「当前：…」是**下一条提问**的草稿设置，跟正在看的这条会话没
 * 关系：打开一条混合模式的历史会话时，底栏仍写着「网页」，于是「网页模式
 * 怎么有本地模型在回答」看起来像个 bug。模式属于会话，就该出现在会话头部。
 */
const MODE_LABEL: Record<ConversationExecutionConfig['executionMode'], string> = {
  web: '模型主导（旧网页档）',
  local: '本地主导',
  cloud: '云端主导',
  hybrid: '混合主导'
};

export function ConversationView(props: {
  conversation: Conversation;
  messages: ConversationMessage[];
  channelStatuses: ChannelStatus[];
  /** 通道 id → 站点图标（K / G / ✦），综合里的「观点A」要配上它。 */
  glyphs: ReadonlyMap<string, string>;
  phases: Record<string, { phase: string; detail?: string; at?: number }>;
  /** 流式增量：还没落盘的正文/推理，按 channelId 累积。 */
  deltas?: Record<string, { text: string; reasoning: string; done: boolean }>;
  /** 辩论进行中的轮次快照；没有就是这一轮没辩论。 */
  debate?: import('../../../shared/conversation').DebateSnapshot | null;
  busy: boolean;
  /**
   * U7：上方已有 CollaborationResultPanel 时，综合卡只保留交锋原文与过程，
   * 不再重复结论 / 结构化分歧 / 辩后裁决条。
   */
  acceptedPlanId?: string;
  suppressStructuredResult?: boolean;
  showAnswerStatus?: boolean;
  /** 从回答卡引用一段到输入框；不传就不显示引用按钮。 */
  onQuote?: (message: ConversationMessage) => void;
  /** CLI 来源续会失效时，用户明确新开一个来源会话。 */
  onResetSourceSessions?: () => void;
}) {
  const { conversation, messages } = props;
  const [runEvents, setRunEvents] = useState<TaskEventEnvelope[] | null>(null);
  const [liveContextEvents, setLiveContextEvents] = useState<ContextComponentEvent[]>([]);
  useEffect(() => {
    let alive = true;
    window.agentAPI.getConversationRunEvents(conversation.conversationId)
      .then((events: TaskEventEnvelope[]) => { if (alive) setRunEvents(events); })
      .catch(() => { if (alive) setRunEvents(null); });
    return () => { alive = false; };
  }, [conversation.conversationId]);
  useEffect(() => {
    setLiveContextEvents([]);
    return window.agentAPI.onConversationEvent(event => {
      if (!isContextComponentEvent(event)) return;
      if (event.conversationId !== conversation.conversationId) return;
      setLiveContextEvents(previous =>
        previous.some(item => item.contextEventId === event.contextEventId)
          ? previous
          : [...previous, event]
      );
    });
  }, [conversation.conversationId]);
  const runView = runEvents ? projectRunView(runEvents) : null;
  const synthesis = [...messages].reverse().find(message => message.synthesis)?.synthesis ?? null;
  /**
   * id -> display name, from the health record the main process already sends.
   * One map, built once per render, used by the strip, the answer cards and the
   * synthesis — so all three say the same name for the same site.
   */
  const labels = new Map(props.channelStatuses.map(status => [status.id, status.label]));
  const askedLabel = conversation.channels.map(id => labels.get(id) ?? id).join('、');
  // 老会话没有这个字段，归一化后就是默认的 web，不会因为缺字段显示成空白。
  const mode = MODE_LABEL[normalizeExecutionConfig(conversation.executionConfig).executionMode];

  // 每一轮问的通道都一样，但「这一轮谁答完了」只属于那一轮。以前这条状态条
  // 只挂在会话头部：第二轮开始后它还留在第一轮的位置，往上滚出去几屏——正在
  // 等谁、谁已经答完，界面上就看不见了。所以按轮次分组，每轮各带一条。
  const contextMarkers = React.useMemo(() => {
    const byId = new Map<string, ContextComponentMarker>();
    for (const event of runEvents ?? []) {
      if (!isContextComponentType(event.type)) continue;
      if (!isContextComponentEvent(event.payload)) continue;
      const marker = contextComponentMarker(event.payload, `run-${event.eventId}`);
      byId.set(marker.dedupeKey, marker);
    }
    for (const event of liveContextEvents) {
      const marker = contextComponentMarker(event);
      byId.set(marker.dedupeKey, marker);
    }
    return [...byId.values()].sort((left, right) => left.at - right.at);
  }, [liveContextEvents, runEvents]);
  const turns = groupTurns(messages, contextMarkers);
  const routingDelta = props.deltas?.__routing__;
  const lastAnsweredMessage = props.showAnswerStatus && conversation.status === 'answered'
    ? [...messages].reverse().find(message => message.role === 'channel' && message.channelId !== '__routing__' && message.text.trim())
    : undefined;
  const liveStatus: ReadonlyArray<Conversation['status']> = ['thinking', 'collecting', 'comparing', 'synthesizing'];

  // 新一轮在转录最下面。不把它带到眼前，「这一轮谁在答」还是得自己往下滚。  // 只在这一轮刚出现时对齐一次，之后回答流进来时不再动滚动位置——那会把
  // 正在往上读的人拽回来。
  /**
   * 导出：两种格式同一份内容，只是排版不同。
   *
   * 这里只负责叫主进程写文件——正文和排版都在主进程里完成（它自己读存的
   * 消息）。界面不把正文抄出来再传一遍，那样导出的东西就有可能和存的对不上。
   */
  const [exporting, setExporting] = useState<'md' | 'docx' | null>(null);
  const [exportNote, setExportNote] = useState<{ ok: boolean; text: string } | null>(null);

  async function handleExport(format: 'md' | 'docx') {
    if (exporting) return;
    setExporting(format);
    setExportNote(null);
    try {
      const result = await window.agentAPI.exportConversation({
        conversationId: conversation.conversationId,
        format
      });
      setExportNote(
        result
          ? { ok: true, text: `已保存：${result.path}（${formatBytes(result.bytes)}，${result.turns} 轮）` }
          : { ok: true, text: '已取消保存' }
      );
    } catch (error) {
      setExportNote({
        ok: false,
        text: `导出失败：${error instanceof Error ? error.message : String(error)}`
      });
    } finally {
      setExporting(null);
    }
  }

  const rootRef = useRef<HTMLElement | null>(null);
  const filePreview = useFilePreview();
  const lastTurnRef = useRef<HTMLElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const lifecycleLabel: Record<RunView['phase'], string> = {
    understanding: '理解任务', planning: '规划', approval: '等待审批',
    execution: '执行', verification: '验证', review: '评审', delivery: '交付',
    terminal: '已结束'
  };
  const lifecycleCard = runView && runView.count > 0 ? (
    <details className="session-disclosure run-view">
      <summary>会话轨迹 · {lifecycleLabel[runView.phase]} · {runView.count} 个事件</summary>
      <p className="muted">原始事件与执行详情可在轨迹页核对。</p>
    </details>
  ) : null;

  return (
    <section className="conversation" aria-label="对话" ref={rootRef}>
      <header className="conversation-head">
        <div className="conversation-top">
          <div className="conversation-title">
            <h2>{conversation.title}</h2>
            {!conversation.debateOnly && (
              <span className={`intent-badge intent-${conversation.intent}`}>{INTENT_LABEL[conversation.intent]}</span>
            )}
            {conversation.debateOnly && (
              <span className="intent-badge" title="这条会话是直接辩论，没有第一轮问答">辩论</span>
            )}
            {conversation.workspaceMode === 'engineering' && (
              <span className="intent-badge workspace-badge" title={conversation.workspaceRoot ?? ''}>
                {workspaceLabel('engineering')}
                {conversation.routing ? ` · ${routingLabel(conversation.routing)}` : ''}
              </span>
            )}
            <span className={`conv-status s-${conversation.status}`}>{STATUS_LABEL[conversation.status]}</span>
          </div>

          {/* 目标：会话标题下面一行。模型能建目标，但用户必须看得见它。 */}
          {conversation.goal && (
            <div className={`goal-line goal-${conversation.goal.status}`}>
              <span className="goal-tag">目标</span>
              <span className="goal-text">{conversation.goal.text}</span>
              <span className="goal-state">{GOAL_LABEL[conversation.goal.status]}</span>
            </div>
          )}

          {/* 任务板：只显示进度，完整列表由模型用 team.task.list 读。 */}
          {conversation.teamTasks && conversation.teamTasks.length > 0 && (
            <div className="goal-line team-line">
              <span className="goal-tag">任务板</span>
              <span className="goal-text">
                {conversation.teamTasks.filter(task => task.status === 'done').length}/{conversation.teamTasks.length} 完成
                {(() => {
                  const tasks = conversation.teamTasks ?? [];
                  const blocked = tasks.filter(task =>
                    task.status === 'blocked' ||
                    (task.dependsOn ?? []).some(id => tasks.find(item => item.id === id)?.status !== 'done')
                  ).length;
                  return blocked > 0 ? ` · 受阻 ${String(blocked)}` : '';
                })()}
              </span>
              {conversation.teamMembers && conversation.teamMembers.length > 0 && (
                <span className="goal-state">{conversation.teamMembers.length} 位成员</span>
              )}
            </div>
          )}
          {/* 导出：内容来自主进程存的这条会话，排版由导出模板定，不经过模型。
              默认存 Markdown；Word 要单独点，因为那是一条「排好版的文档」分支，
              不点就不会生成。 */}
          <div className="export-bar">
            <button
              type="button"
              className="export-btn"
              disabled={exporting !== null}
              onClick={() => void handleExport('md')}
              title="存成 Markdown（默认格式，纯文本，可 diff）"
            >
              {exporting === 'md' ? '导出中…' : '导出'}
            </button>
            <button
              type="button"
              className="export-btn is-ghost"
              disabled={exporting !== null}
              onClick={() => void handleExport('docx')}
              title="单独指定才生成 Word 文档（版式由模板定）"
            >
              {exporting === 'docx' ? '生成中…' : 'Word'}
            </button>
          </div>
        </div>
        {exportNote && (
          <p className={`export-note ${exportNote.ok ? '' : 'is-error'}`}>
            {exportNote.ok ? '' : '⚠ '}
            {exportNote.text}
          </p>
        )}
        <p className="conversation-why">
          {`这条用「${mode}」模式跑`}
          {' · '}
          路由依据：{conversation.intentReason}
          {/* 工程空间还有一份「分析 / 实施 / 待确认 + 要不要读工程」的判定。
              它和上面的知识意图不是同一件事，分开写，用户才知道这次是谁判的。 */}
          {conversation.routing && ` · 任务判定：${conversation.routing.reason}`}
          {/* 直接辩论没有「第一轮问谁」这回事，别写「同时问 N 个通道」。 */}
          {!conversation.debateOnly && ` · 同时问 ${askedLabel || '所有已开启的通道'}`}
          {/* V2.1 Model Router：这一轮原本打算用哪些模型、为什么。和上面
              「同时问」分开写，因为一个是事实（问了谁），一个是决定。 */}
          {conversation.modelRoute && (
            <>
              {` · 路由：${conversation.modelRoute.answerers.length} 个回答者 / ${modeLabelOf(conversation.modelRoute.mode)}`}
              {conversation.modelRoute.degraded ? `（${conversation.modelRoute.degraded}）` : ''}
            </>
          )}
          {conversation.error ? ` · ${conversation.error}` : ''}
          {conversation.error && Object.keys(conversation.sourceSessions ?? {}).length > 0 && props.onResetSourceSessions && (
            <button
              type="button"
              className="btn ghost"
              style={{ marginLeft: 8 }}
              onClick={props.onResetSourceSessions}
            >
              新开来源会话
            </button>
          )}
        </p>
      </header>
      {lifecycleCard}

      <div className="conversation-body">
        <ConversationPlanCard
          plan={conversation.plan}
          handedOff={Boolean(conversation.plan && conversation.plan.planId === props.acceptedPlanId)}
        />
        {/* V2.1 工程证据卡：路径、行号、指纹都是本机真实读盘的结果。
            放在最上面，读者能先核对「这轮到底看了哪些文件」，再读模型结论。 */}
        {conversation.engineeringEvidence && conversation.engineeringEvidence.length > 0 && (
          <section className="evidence-card" aria-label="工程证据">
            <div className="evidence-head">
              工程证据 · 实际读取 {conversation.engineeringEvidence.length} 个文件片段
            </div>
            <ul className="evidence-list">
              {conversation.engineeringEvidence.map(item => (
                <li key={`${item.path}:${item.line}:${item.sha256}`}>
                  {filePreview ? (
                    <button
                      type="button"
                      className="evidence-path evidence-path-link"
                      title={`${item.path}:${String(item.line)}`}
                      onClick={() => filePreview.open({
                        path: item.path,
                        line: item.line,
                        expectedSha256: item.sha256,
                        conversationId: conversation.conversationId,
                        source: 'evidence'
                      })}
                    >
                      {item.path}:{item.line}
                    </button>
                  ) : (
                    <span className="evidence-path">{item.path}:{item.line}</span>
                  )}
                  <span className="evidence-why">{item.why} · sha256 {item.sha256.slice(0, 12)}</span>
                  <pre className="evidence-excerpt">{item.excerpt}</pre>
                </li>
              ))}
            </ul>
          </section>
        )}
        {/* V2.1 网页证据卡：抓回来的正文，不是「回答里提到过一个链接」。
            extract 以前只是给通道贴标签，用户并不知道正文到底有没有取到；
            这里把标题、字数、状态码、抓取时间和指纹摆出来，能核对再读结论。 */}
        {conversation.pageEvidence && (
          <section className="evidence-card" aria-label="网页正文证据">
            <div className="evidence-head">
              网页正文 · {conversation.pageEvidence.title}（{conversation.pageEvidence.chars} 字）
            </div>
            <ul className="evidence-list">
              <li>
                <span className="evidence-path">{conversation.pageEvidence.url}</span>
                <span className="evidence-why">
                  HTTP {conversation.pageEvidence.status} · 抓取于{' '}
                  {new Date(conversation.pageEvidence.fetchedAt).toLocaleString('zh-CN')} · sha256{' '}
                  {conversation.pageEvidence.sha256.slice(0, 12)}
                  {conversation.pageEvidence.notes.length > 0
                    ? ` · ${conversation.pageEvidence.notes.join('；')}`
                    : ''}
                </span>
                <pre className="evidence-excerpt">
                  {conversation.pageEvidence.text.slice(0, 400)}
                  {conversation.pageEvidence.text.length > 400 ? '…' : ''}
                </pre>
              </li>
            </ul>
          </section>
        )}
        {messages.length === 0 && <p className="muted">还没有内容。</p>}

        {turns.map((turn, turnIndex) => {
          const answers = turn.blocks.flatMap(block => (block.kind === 'answers' ? block.messages : []));
          const answeredIds = answers.map(message => message.channelId).filter((id): id is string => !!id);
          const answered = new Set(answeredIds);
          // 只有最后一轮、并且这一轮还在跑，才用实时状态：更早的那几轮早就结束了，
          // 它们的「谁答完了」只能从自己的消息里数出来。
          const live = turnIndex === turns.length - 1 && (props.busy || liveStatus.includes(conversation.status));
          // 提问条按轮看：进行中的一轮用 runner 这一轮的 `channels`；已经结束的
          // 轮次只认本轮消息里出现过的通道——否则上一轮问过、这一轮关掉的模型
          // 还会挂在条上，看起来像「保存后还在问」。
          const stripChannels = live ? conversation.channels : answeredIds;
          const opinionTags = tagsForTurn(stripChannels, answered, labels, props.glyphs);

          return (
            <section
              className="turn"
              key={turnIndex === 0 && turn.user ? 'initial-user-turn' : turn.key}
              ref={turnIndex === turns.length - 1 ? lastTurnRef : undefined}
            >
              {turn.user && (
                <article
                  className="bubble role-user"
                  data-user-msg={turn.user.messageId}
                  id={`user-msg-${turn.user.messageId}`}
                >
                  <div className="bubble-who">
                    你
                    {turn.user.turnSource && (
                      <span className="turn-source-tag">
                        本轮来源：{turn.user.turnSource.label ?? turn.user.turnSource.id}
                      </span>
                    )}
                    {turn.user.references && turn.user.references.length > 0 && (
                      <span className="turn-source-tag">引用 {turn.user.references.length} 条</span>
                    )}
                  </div>
                  <div className="bubble-text">{turn.user.text}</div>
                </article>
              )}

              {/* 第一轮通道条：答完就冻结。主导人汇总等后续相位不回写到这里，
                  否则「已回答」又变成「汇总中」，像第一轮没完。 */}
              {turn.user && stripChannels.length > 0 && (
                <div className="round-block">
                  <div className="round-label">第一轮 · 各家回答</div>
                  <ChannelStrip
                    channels={stripChannels}
                    statuses={props.channelStatuses}
                    phases={live ? answerRoundPhases(props.phases, answered) : {}}
                    answered={answered}
                    live={live}
                    freezeAnswered
                    labels={labels}
                  />
                </div>
              )}

              {live && turnIndex === turns.length - 1 && !routingDelta?.done && routingDelta?.reasoning.trim() && (
                <ChannelReasoning text={routingDelta.reasoning} live />
              )}

              {live && turnIndex === turns.length - 1 && (
                <LiveChannelGrid
                  messages={turns[turnIndex].blocks.flatMap(block => (block.kind === 'answers' ? block.messages : []))}
                  deltas={props.deltas ?? {}}
                  channels={conversation.channels}
                  phases={props.phases}
                  answered={answered}
                  labels={labels}
                />
              )}

              {turn.blocks.map(block => {
                if (block.kind === 'answers') {
                  // 进行中的那一轮由上方的统一网格负责，避免同一批卡片渲染两次。
                  return live && turnIndex === turns.length - 1
                    ? null
                    : <ChannelGrid key={block.key} messages={block.messages} labels={labels} onQuote={props.onQuote} completedMessageId={lastAnsweredMessage?.messageId} />;
                }
                if (block.kind === 'context') {
                  return <ContextActivity key={block.key} marker={block.marker} />;
                }
                // 综合结论固定放在这一轮的最下面：它要压在所有回答和第二轮
                // 进度条之后，读者看完过程再看到结论，而不是先读结论再读过程。
                if (block.kind === 'synthesis') return null;
                if (block.message.channelId === '__routing__') {
                  // 仍带消息 id：卡片来源可以定位到这段判定说明。
                  return block.message.reasoning?.trim()
                    ? <div key={block.key} id={`parallel-msg-${block.message.messageId}`}><ChannelReasoning text={block.message.reasoning} /></div>
                    : null;
                }
                // 直接辩论落盘的那条消息：跟第一轮汇总同一张卡片、同一个抬头，
                // 不是另一个风格的裸面板。辩论就是答案，默认展开，裁决跟在后面。
                if (block.message.debate) {
                  return (
                    <article key={block.key} className="synthesis conv-debate-answer">
                      <div className="synthesis-head">
                        <span className="synthesis-mark">◈</span>
                        <b>正式辩论</b>
                        <span className="muted">跳过第一轮与汇总 · 成员与策略按研究设置</span>
                      </div>
                      <DebatePanel debate={block.message.debate} labels={labels} defaultOpen />
                      {block.message.debateId && (
                        <DebateVerdictStrip debateId={block.message.debateId} labels={labels} />
                      )}
                    </article>
                  );
                }
                return (
                  <p key={block.key} className="conv-system">
                    {block.message.text}
                  </p>
                );
              })}

              {/* 第二轮及以后：先有「第二轮 · 主导人汇总」这条进度卡，汇总的思考与
                  正文跟在它下面。顺序反了会出现「思考在标题上面」，读者不知道那段
                  思考属于谁。 */}
              {live && (
                <ExecutionRound
                  phases={props.phases}
                  statuses={props.channelStatuses}
                  labels={labels}
                  firstRoundAnswered={answered}
                />
              )}

              {live && turnIndex === turns.length - 1 && conversation.status === 'synthesizing' && props.deltas && (
                <LiveSummary deltas={props.deltas} labels={labels} />
              )}

              {/* 实时辩论：直接辩论挂在会话上时，状态可能已经是 answered，
                  但这条流仍然要出现——不能等到结束后才看到过程。 */}
              {turnIndex === turns.length - 1 && props.debate && (
                <DebatePanel debate={props.debate} labels={labels} live={props.debate.status === 'running'} />
              )}

              {turn.blocks
                .filter(block => block.kind === 'synthesis')
                .map(block => (
                  // 外层带消息 id：卡片来源可以精确滚到这里，而不是只能提示「不在视图」。
                  <div key={block.key} id={`synthesis-msg-${block.message.messageId}`}>
                    <SynthesisCard
                      synthesis={block.message.synthesis!}
                      reasoning={block.message.reasoning}
                      debate={block.message.debate}
                      labels={labels}
                      opinionTags={opinionTags}
                      suppressStructuredResult={props.suppressStructuredResult}
                    />
                  </div>
                ))}
            </section>
          );
        })}

        {/* 实时进度改挂 dock 任务规划胶囊；正文不再插 routing/思考中 条。 */}

        {/* 这句是规则版综合的读法（「句子没对上」）。主导人读过全文，它自己在
            【分歧】里说了有没有矛盾，这里再说一遍就成了第三套说法。 */}
        {synthesis && !(synthesis.leadSummary ?? synthesis.fusion?.leadAgentId) && !synthesis.degraded && synthesis.disputed.length === 0 && (
          <p className="conv-hint">
            各通道没有互相矛盾，但这不等于结论已经被验证——只说明没人提出反例。
          </p>
        )}
        <div ref={bottomRef} aria-hidden="true" />
      </div>
    </section>
  );
}

/** 第一轮条只用第一轮相位：已答完的、以及 leading（属第二轮）都不回写。 */
function answerRoundPhases(
  phases: Record<string, { phase: string; detail?: string; at?: number }>,
  answered: ReadonlySet<string>
): Record<string, { phase: string; detail?: string; at?: number }> {
  const out: Record<string, { phase: string; detail?: string; at?: number }> = {};
  for (const [id, item] of Object.entries(phases)) {
    if (item.phase === 'leading') continue;
    if (answered.has(id)) continue;
    out[id] = item;
  }
  return out;
}

/** 主对话里的技能/插件参与记录：与任务对话共用同一份事件措辞。 */
function ContextActivity({ marker }: { marker: ContextComponentMarker }) {
  return (
    <aside
      className={`conv-context is-${marker.component} tone-${marker.tone}`}
      data-context-event={marker.dedupeKey}
      aria-label={marker.component === 'skill' ? '技能参与' : '插件参与'}
    >
      <div className="conv-context-head">
        <span className="conv-context-badge">{marker.component === 'skill' ? '技能' : '插件'}</span>
        <span className="conv-context-title">{marker.title}</span>
      </div>
      <details className="conv-context-detail">
        <summary>查看来源与关联</summary>
        <pre>{marker.detail}</pre>
      </details>
    </aside>
  );
}

/**
 * 把消息切成「轮」。
 *
 * 一条会话是一串问答：用户那一句开头，后面跟着这一轮的通道回答、系统提示和
 * 综合结果。以前渲染只按消息类型走，所以「这一轮谁答完了」只能靠整条会话的
 * 消息算，第二轮一开始就全是「已回答」。分组之后每轮自带自己的答案集合。
 *
 * 没有用户消息的前导块（老会话、系统提示）单独成一轮，原样显示，不丢内容。
 */
function groupTurns(
  messages: ConversationMessage[],
  contextMarkers: readonly ContextComponentMarker[] = []
): Array<{
  key: string;
  user?: ConversationMessage;
  blocks: Array<
    | { kind: 'answers'; key: string; messages: ConversationMessage[] }
    | { kind: 'synthesis'; key: string; message: ConversationMessage }
    | { kind: 'system'; key: string; message: ConversationMessage }
    | { kind: 'context'; key: string; marker: ContextComponentMarker }
  >;
}> {
  const turns: Array<{
    key: string;
    user?: ConversationMessage;
    blocks: Array<
      | { kind: 'answers'; key: string; messages: ConversationMessage[] }
      | { kind: 'synthesis'; key: string; message: ConversationMessage }
      | { kind: 'system'; key: string; message: ConversationMessage }
      | { kind: 'context'; key: string; marker: ContextComponentMarker }
    >;
  }> = [];

  // 按时间排一遍：落盘顺序不一定等于发生顺序（并行回答是「谁先完成谁先写」），
  // 技能/插件旁注也按发生时间插进同一轮。同一毫秒时先放用户问题，再放参与
  // 记录，最后放回答，避免旁注跑到提问上方。
  for (const item of mergeConversationTimeline(messages, contextMarkers)) {
    if (item.kind === 'context') {
      if (turns.length === 0) turns.push({ key: 'turn-leading', blocks: [] });
      const turn = turns[turns.length - 1];
      turn.blocks.push({
        kind: 'context',
        key: `context-${item.marker.key}`,
        marker: item.marker
      });
      continue;
    }
    const message = item.message;
    if (message.role === 'user') {
      turns.push({ key: `turn-${message.messageId}`, user: message, blocks: [] });
      continue;
    }
    if (turns.length === 0) turns.push({ key: 'turn-leading', blocks: [] });
    const turn = turns[turns.length - 1];

    if (message.role === 'channel' && message.channelId !== '__routing__') {
      // 相邻的通道消息是同一轮的答案，合成一张网格——两张卡片才比得出来。
      const last = turn.blocks[turn.blocks.length - 1];
      if (last && last.kind === 'answers') last.messages.push(message);
      else turn.blocks.push({ kind: 'answers', key: `answers-${message.messageId}`, messages: [message] });
      continue;
    }
    if (message.role === 'synthesis' && message.synthesis) {
      turn.blocks.push({ kind: 'synthesis', key: message.messageId, message });
      continue;
    }
    turn.blocks.push({ kind: 'system', key: message.messageId, message });
  }

  return turns;
}

/**
 * 一条通道的显示名，as the main process reports it.
 *
 * Not a hardcoded `if (id === 'deepseek')`. That map was a third place a new
 * site had to be added, and the only one with no compiler behind it — the card
 * would have shown the raw id `claude` next to an answer while every other
 * surface showed "Claude".
 */
function labelOf(channelId: string | undefined, labels: ReadonlyMap<string, string>): string {
  if (!channelId) return '通道';
  if (channelId === '__routing__') return '工程判定';
  const known = labels.get(channelId);
  if (known) return known;
  // 本地/云端成员的 id 形如 `ollama:deepseek-r1:14b`，不在网页通道的状态表里。
  // 直接显示整串等于把内部 id 摊给用户，去掉提供方前缀后至少是模型名。
  const parts = channelId.split(':');
  return parts.length > 1 && parts[0].length > 0 ? parts.slice(1).join(':') : channelId;
}

/** 「观点A/B/C」和具体是谁的对应关系，一条一枚。 */
interface OpinionTag {
  tag: string;
  letter: string;
  channelId: string;
  label: string;
  glyph: string;
}

/**
 * 这一轮里，「观点A」是谁。
 *
 * 标签按**提问顺序**发，和主进程递给主导人的顺序是同一个：参与通道的顺序
 * 就是 `conversation.channels`，答过的那几家按它排列。所以界面上 A、B、C
 * 永远指向同一家，不随回答到达的先后漂移——三家同时答完时（很常见）它们的
 * 消息顺序本来就是乱的。
 */
function tagsForTurn(
  channels: string[],
  answered: ReadonlySet<string>,
  labels: ReadonlyMap<string, string>,
  glyphs: ReadonlyMap<string, string>
): OpinionTag[] {
  return channels
    .filter(id => answered.has(id))
    .slice(0, 6)
    .map((channelId, index) => {
      const letter = String.fromCharCode(65 + index);
      const label = labelOf(channelId, labels);
      return {
        tag: `观点${letter}`,
        letter,
        channelId,
        label,
        glyph: glyphs.get(channelId) ?? label.slice(0, 1)
      };
    });
}

/**
 * 把结论正文里的「观点A」画成一枚带站点图标的标签。
 *
 * 主导人写的是「观点A」三个字，读者得自己回头找 A 是哪一家。图标补上这一步：
 * 同一个字母永远配同一个图标，扫一眼就知道说的是哪个网页。
 */
function SourceRefText({ text, tags }: { text: string; tags: OpinionTag[] }) {
  const byLetter = new Map(tags.map(item => [item.letter, item]));
  const parts = text.split(/(观点\s*[A-Za-z])/g);
  return (
    <>
      {parts.map((part, index) => {
        const match = part.match(/^观点\s*([A-Za-z])$/);
        const tag = match ? byLetter.get(match[1].toUpperCase()) : undefined;
        if (!tag) return <React.Fragment key={index}>{part}</React.Fragment>;
        return <OpinionChip key={index} tag={tag} />;
      })}
    </>
  );
}

function OpinionChip({ tag }: { tag: OpinionTag }) {
  return (
    <span className="opinion-tag" title={tag.label}>
      <span className="opinion-glyph" aria-hidden="true">{tag.glyph}</span>
      {tag.tag}
    </span>
  );
}

/** 结构化段落里引用某一家时用同一枚标签，读起来和正文是一套。 */
function tagOfChannel(tags: OpinionTag[], channelId: string | undefined): OpinionTag | undefined {
  if (!channelId) return undefined;
  return tags.find(item => item.channelId === channelId);
}

/**
 * One turn's channel answers, each in its own card.
 *
 * The grid is auto-fitting rather than a fixed two columns: in the app's narrow
 * default pane two 240px cards still fit, and when the pane is dragged wider
 * they stay readable instead of stretching into unreadable lines.
 */
function ChannelReasoning({ text, live = false }: { text: string; live?: boolean }) {
  return (
    <details className={`channel-reasoning${live ? ' is-live' : ''}`} open={live}>
      <summary>{live ? '思考中' : '思考过程'}（{text.length} 字）</summary>
      <AutoFollowPre text={text} live={live} />
    </details>
  );
}

function AnswerCard({ message, labels, onQuote, statusText }: { message: ConversationMessage; labels: ReadonlyMap<string, string>; onQuote?: (message: ConversationMessage) => void; statusText?: string }) {
  return (
    <article className={`channel-card ch-${message.channelId ?? 'unknown'}`} id={`parallel-msg-${message.messageId}`}>
      <header className="channel-card-head">
        <span className="channel-dot" />
        <b>{labelOf(message.channelId, labels)}</b>
        <span className="channel-chars">{message.text.length} 字</span>
      </header>
      {message.reasoning && <ChannelReasoning text={message.reasoning} />}
      <div className="channel-card-body">
        <MarkdownBody text={message.text} />
      </div>
      <AnswerFooter
        answerId={message.messageId}
        text={message.text}
        at={message.at}
        statusText={statusText}
        onQuote={onQuote ? () => onQuote(message) : undefined}
      />
    </article>
  );
}

function LiveCard({
  channelId,
  delta,
  labels
}: {
  channelId: string;
  delta: { text: string; reasoning: string; done: boolean } | undefined;
  labels: ReadonlyMap<string, string>;
}) {
  return (
    <article className={`channel-card ch-${channelId} is-live`}>
      <header className="channel-card-head">
        <span className="channel-dot" />
        <b>{labelOf(channelId, labels)}</b>
        <span className="channel-chars">{delta?.done ? '收尾中' : '写作中'}</span>
      </header>
      {/* 思考条从卡片出现就在，不等到第一块推理才插进来——插进来会把下面的
          正文整体推下去，看起来就是「突然出现在最上方」。 */}
      {delta?.reasoning
        ? <ChannelReasoning text={delta.reasoning} live={!delta.done} />
        : <span className="session-reasoning-unavailable">思考过程未提供</span>}
      <div className="channel-card-body">
        {delta?.text ? <MarkdownBody text={delta.text} /> : <span className="muted">正在思考…</span>}
        {!delta?.done && <span className="stream-cursor" aria-hidden="true" />}
      </div>
    </article>
  );
}

/**
 * 进行中的一轮：落盘的卡片和还在写的卡片放在**同一个网格、同一个顺序**里。
 *
 * 顺序取这一轮被问到的成员顺序（`conversation.channels`），不是「谁先答完谁
 * 先出现」。否则并行成员会一张张插进来、答完后又要从下面的实时区挪到上面的
 * 回答区，用户看到的就是界面乱跳。
 */
function LiveChannelGrid(props: {
  messages: ConversationMessage[];
  deltas: Record<string, { text: string; reasoning: string; done: boolean }>;
  channels: readonly string[];
  phases: Record<string, { phase: string; detail?: string; at?: number }>;
  answered: ReadonlySet<string>;
  labels: ReadonlyMap<string, string>;
}) {
  const byChannel = new Map(props.messages.map(message => [message.channelId ?? '', message]));
  const order = props.channels.length > 0
    ? [...props.channels, ...[...byChannel.keys()].filter(id => !props.channels.includes(id))]
    : [...byChannel.keys()];
  const entries = order
    .filter(channelId => channelId !== '__routing__')
    .map(channelId => ({ channelId, message: byChannel.get(channelId) }))
    .filter(entry => {
      if (entry.message) return true;
      const phase = props.phases[entry.channelId]?.phase;
      return Boolean(props.deltas[entry.channelId]) || phase === 'asking' || phase === 'leading';
    });
  if (entries.length === 0) return null;
  return (
    <div className="channel-grid">
      {entries.map(({ channelId, message }) =>
        message
          ? <AnswerCard key={channelId} message={message} labels={props.labels} />
          : <LiveCard key={channelId} channelId={channelId} delta={props.deltas[channelId]} labels={props.labels} />
      )}
    </div>
  );
}

/**
 * 主导人汇总的实时输出。
 *
 * 第一轮回答已经落盘，主导人又是其中一位；再按 channelId 找卡片时命中的是
 * 第一轮那张旧卡，汇总的流式内容就被盖住了。所以汇总单独一块，放在第二轮
 * 进度卡下面：思考与正文都跟着流式长。
 */
function LiveSummary(props: {
  deltas: Record<string, { text: string; reasoning: string; done: boolean }>;
  labels: ReadonlyMap<string, string>;
}) {
  const entries = Object.entries(props.deltas).filter(([, delta]) => delta.text || delta.reasoning);
  if (entries.length === 0) return null;
  return (
    <div className="live-summary">
      {entries.map(([channelId, delta]) => (
        <article key={channelId} className={`channel-card ch-${channelId} is-live`}>
          <header className="channel-card-head">
            <span className="channel-dot" />
            <b>{labelOf(channelId, props.labels)}</b>
            <span className="channel-chars">{delta.done ? '汇总完成' : '汇总中'}</span>
          </header>
          <details className="channel-reasoning is-live" open={!delta.done}>
            <summary>{delta.reasoning ? `思考中（${delta.reasoning.length} 字）` : '思考中…'}</summary>
            <AutoFollowPre text={delta.reasoning} live={!delta.done} />
          </details>
          <div className="channel-card-body">
            {delta.text ? <MarkdownBody text={delta.text} /> : <span className="muted">正在写汇总…</span>}
            {!delta.done && <span className="stream-cursor" aria-hidden="true" />}
          </div>
        </article>
      ))}
    </div>
  );
}

function ChannelGrid({ messages, labels, onQuote, completedMessageId }: { messages: ConversationMessage[]; labels: ReadonlyMap<string, string>; onQuote?: (message: ConversationMessage) => void; completedMessageId?: string }) {
  return (
    <div className="channel-grid">
      {messages.map(message => <AnswerCard key={message.messageId} message={message} labels={labels} onQuote={onQuote} statusText={message.messageId === completedMessageId ? '完成' : undefined} />)}
    </div>
  );
}

function ChannelStrip(props: {
  channels: string[];
  statuses: ChannelStatus[];
  phases: Record<string, { phase: string; detail?: string; at?: number }>;
  answered: Set<string>;
  /** 这一轮还在跑：状态来自实时事件；已经结束的轮次只看消息。 */
  live: boolean;
  /**
   * 第一轮条专用：只要本轮消息里已经有回答，就钉死「已回答」，
   * 后面 leading / 再 asking 只写到后面几轮的条上。
   */
  freezeAnswered?: boolean;
  labels: ReadonlyMap<string, string>;
}) {
  // A page can take minutes, so "提问中" has to move. Ticking locally rather
  // than streaming an event every second keeps the main process out of it: the
  // only thing that changes is a number the renderer can derive from the phase's
  // own timestamp.
  const [now, setNow] = useState(() => Date.now());
  const ticking = Object.values(props.phases).some(
    item => item.phase === 'asking' || item.phase === 'leading'
  );

  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);

  if (props.channels.length === 0) return null;

  return (
    <ul className="channel-strip">
      {props.channels.map(channelId => {
        const status = props.statuses.find(item => item.id === channelId);
        const phase = props.phases[channelId];
        const frozen = props.freezeAnswered && props.answered.has(channelId);
        // 结束的那几轮：「有它的消息」就是答了，没有就是没答。用实时阶段会在
        // 历史轮次上显示出上一轮残留的「提问中」，或者干脆全是「已回答」。
        const label = frozen
          ? 'answered'
          : props.live
            ? phase?.phase ?? (props.answered.has(channelId) ? 'answered' : status?.available ? 'idle' : 'unavailable')
            : props.answered.has(channelId)
              ? 'answered'
              : 'no-answer';
        const waited =
          !frozen &&
          props.live &&
          (phase?.phase === 'asking' || phase?.phase === 'leading') &&
          phase.at
            ? Math.max(0, Math.round((now - phase.at) / 1000))
            : 0;
        return (
          <li
            key={channelId}
            className={`channel-chip phase-${label}`}
            title={frozen ? undefined : phase?.detail ?? status?.detail}
          >
            <span className="channel-name">{labelOf(channelId, props.labels)}</span>
            <span className="channel-phase">
              {phaseLabel(label)}
              {waited > 0 && <span className="channel-elapsed"> {formatWaited(waited)}</span>}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** Seconds until a minute, then m:ss — the same shape as a call timer. */
function formatWaited(seconds: number): string {
  if (seconds < 60) return `${String(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${String(minutes)}:${String(rest).padStart(2, '0')}`;
}

function phaseLabel(phase: string): string {
  switch (phase) {
    case 'resetting':
      return '开新会话';
    case 'asking':
      return '提问中';
    case 'leading':
      // 主导人第一轮答完后还要汇总；不能再写「提问中」，否则卡片里已有
      // 回答、条上却像卡住。
      return '汇总中';
    case 'answered':
      return '已回答';
    case 'failed':
      return '失败';
    case 'busy':
      return '忙，已跳过';
    case 'unavailable':
      return '不可用';
    case 'no-answer':
      return '没有回答';
    default:
      return '待命';
  }
}

/**
 * 第二轮（执行阶段）：自己的通道条 + 进度说明。
 *
 * 第一轮条答完就冻结；这里才是「汇总中 / 最终意见」的最新状态落点。
 * 主导汇总只显示一个人；追加提问时再把正在 asking 的通道挂上来。
 *
 * 不靠 `status === synthesizing` 单独点亮：状态会先于 leading 相位到达，
 * 空壳「第二轮」卡会把第一轮顶掉——真机 2026-11-10「上来就总结了」。
 */
function ExecutionRound(props: {
  phases: Record<string, { phase: string; detail?: string; at?: number }>;
  statuses: ChannelStatus[];
  labels: ReadonlyMap<string, string>;
  firstRoundAnswered: ReadonlySet<string>;
}) {
  const [now, setNow] = useState(() => Date.now());
  // 主导只能有一个：即便相位里误留了多个 leading，条上也只认最先那个。
  const leadingEntries = Object.entries(props.phases).filter(([, item]) => item.phase === 'leading');
  const lead = leadingEntries[0] ?? null;
  const deepenAsking = Object.entries(props.phases).filter(
    ([id, item]) => item.phase === 'asking' && props.firstRoundAnswered.has(id)
  );
  const active = lead !== null || deepenAsking.length > 0;

  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);

  if (!active) return null;

  const agentId = lead?.[0];
  const detail = lead?.[1]?.detail ?? (deepenAsking.length > 0 ? '追加提问中' : '综合各家回答');
  const startedAt = lead?.[1]?.at ?? deepenAsking[0]?.[1]?.at;
  const waited = startedAt ? Math.max(0, Math.round((now - startedAt) / 1000)) : 0;
  const roundLabel = detail.includes('最终意见')
    ? '第二轮 · 最终意见'
    : detail.includes('更新汇总') || detail.includes('补充后')
      ? '追加轮 · 更新汇总'
      : deepenAsking.length > 0 && !lead
        ? '追加轮 · 提问'
        : '第二轮 · 主导人汇总';
  // 主导汇总：只挂这一人。追加提问：挂正在问的通道（可多人）。
  const roundChannels = lead ? [lead[0]] : deepenAsking.map(([id]) => id);
  const roundPhases = lead
    ? { [lead[0]]: lead[1] }
    : Object.fromEntries(deepenAsking);
  const roundAnswered = new Set<string>();

  return (
    <section className="execution-round" aria-live="polite">
      <div className="round-label">{roundLabel}</div>
      <article className="execution-stage-card">
        <header className="execution-stage-head">
          <span className="dot-pulse" />
          <b>{lead ? '汇总中' : '提问中'}</b>
          {waited > 0 && <span className="execution-stage-elapsed">{formatWaited(waited)}</span>}
        </header>
        <p className="execution-stage-body">
          {agentId ? (
            <>
              <span className="execution-stage-who">{labelOf(agentId, props.labels)}</span>
              <span className="execution-stage-sep">·</span>
            </>
          ) : null}
          <span>{detail}</span>
        </p>
      </article>
      {roundChannels.length > 0 && (
        <ChannelStrip
          channels={roundChannels}
          statuses={props.statuses}
          phases={roundPhases}
          answered={roundAnswered}
          live
          labels={props.labels}
        />
      )}
    </section>
  );
}

/**
 * 辩论过程：每一轮的发言按顺序列出。
 *
 * 进行中默认展开（用户要看过程），落盘后默认收起；没有辩论就整块不出现，
 * 不拿「辩论中」占位。
 */
function DebatePanel({
  debate,
  labels,
  live = false,
  defaultOpen = false
}: {
  debate: import('../../../shared/conversation').DebateSnapshot;
  labels: ReadonlyMap<string, string>;
  live?: boolean;
  /** 直接辩论的落盘卡片默认展开：辩论本身就是这一问的答案。 */
  defaultOpen?: boolean;
}) {
  return (
    <details className="debate-panel" open={live || defaultOpen}>
      <summary>
        辩论过程 · {debate.status}（{debate.rounds.length} 轮）
        {debate.stopReason ? ` · ${debate.stopReason}` : ''}
      </summary>
      {debate.rounds.map(round => (
        <section key={round.index} className="debate-round">
          <h5>
            第 {round.index + 1} 轮{round.phase ? ` · ${round.phase}` : ''}
          </h5>
          {round.pending && round.pending.length > 0 && (
            <p className="debate-pending">
              <span className="dot-pulse" /> 等待 {round.pending.map(id => labelOf(id, labels)).join('、')} 发言…
            </p>
          )}
          {round.messages.map((message, index) => (
            <div key={index} className="debate-message">
              <span className="debate-who">
                {labelOf(message.author, labels)} · {KIND_LABEL[message.kind] ?? message.kind}
              </span>
              {message.reasoning && <ChannelReasoning text={message.reasoning} />}
              <div className="debate-text"><MarkdownBody text={message.text} /></div>
            </div>
          ))}
        </section>
      ))}
    </details>
  );
}

/**
 * 五段各自的颜色。结论不是一段灰字：每一段（结论/一致/分歧/存疑/辩题）
 * 有各自的底色与左边线，扫一眼就能分出哪段是结论、哪段是要注意的分歧。
 */
function sectionClass(title: string | null | undefined): string {
  switch (title) {
    case '结论': return ' is-conclusion';
    case '一致': return ' is-agreement';
    case '分歧': return ' is-dispute';
    case '存疑': return ' is-doubt';
    case '辩题': return ' is-topic';
    default: return '';
  }
}

/**
 * The structured result. Every section is rendered even when empty, because
 * "no gaps found" and "we could not look for gaps" must not look the same.
 */
function SynthesisCard({
  synthesis,
  reasoning,
  debate,
  labels,
  opinionTags,
  suppressStructuredResult
}: {
  synthesis: Synthesis;
  /** 主导人写这段汇总时的推理；有就折叠显示，不能只活在流式预览里。 */
  reasoning?: string;
  /** 辩论过程；按时间顺序放在「辩前汇总」和「辩后最终意见」之间。 */
  debate?: import('../../../shared/conversation').DebateSnapshot;
  labels: ReadonlyMap<string, string>;
  opinionTags: OpinionTag[];
  /** 结果面板已展示结论/意见/争议时，本卡只留交锋原文。 */
  suppressStructuredResult?: boolean;
}) {
  /**
   * 这张卡里只有一套结论。
   *
   * `recommendation` 是主导人写的五段汇总时（runner 会记下 leadAgentId），
   * 【一致】【分歧】【存疑】都在那段话里；规则引擎按句子比对算出来的
   * 「共同提到 / 分歧 / 覆盖缺口 / 只有一个通道提到的」是另一份判断，而且更弱。
   * 两者一起显示时，同一张卡上会出现「没有实质性结论冲突」和「分歧（3）」并存，
   * 那三条还是拿同一家的半截话凑的。所以有主导人汇总时只显示它，规则版留给
   * 主导人没成的那一轮。
   */
  const led = Boolean(synthesis.leadSummary ?? synthesis.fusion?.leadAgentId);
  const sections = led ? splitSummarySections(synthesis.recommendation) : [];
  const structured = !led;
  /**
   * 有辩论时，「结论」这一段不能出现在辩论之前。
   *
   * 辩前汇总是主导人在交锋前写的；用户看到的第一块却是结论，会以为
   * 「还没辩就下结论了」。现在把结论单独拿出来，放到辩论与裁判之后；
   * 一致/分歧/存疑/辩题仍留在前面，作为辩题从哪来的上下文。
   */
  const showConclusionLast = Boolean(debate);
  const leadingSections = showConclusionLast ? sections.filter(section => section.title !== '结论') : sections;
  const conclusionSections = showConclusionLast ? sections.filter(section => section.title === '结论') : [];

  // U7：结果面板负责「得出了什么」；时间线只保留交锋原文与过程入口。
  if (suppressStructuredResult) {
    return (
      <article className="synthesis is-process-only">
        <div className="synthesis-head">
          <span className="synthesis-mark">◈</span>
          <b>综合过程与原文</b>
          <span className="muted">结构化结论与争议见下方「任务结果」</span>
        </div>
        {reasoning && <ChannelReasoning text={reasoning} />}
        {debate && <DebatePanel debate={debate} labels={labels} />}
        {!debate && (
          <p className="muted">本轮没有辩论交锋原文；通道回答仍按时间显示在上方。</p>
        )}
      </article>
    );
  }

  return (
    <article className={`synthesis ${structured && synthesis.degraded ? 'degraded' : ''}`}>
      <div className="synthesis-head">
        <span className="synthesis-mark">◈</span>
        <b>ThinkFusion 综合分析</b>
        {structured && synthesis.degraded && <span className="synthesis-warn">未形成共识，以下是并列结果</span>}
      </div>

      {reasoning && <ChannelReasoning text={reasoning} />}

      {sections.length > 0 ? (
        <div className="summary-sections">
          {leadingSections.map((section, index) => (
            <section
              key={index}
              className={`summary-section${sectionClass(section.title)}${section.title ? '' : ' no-title'}`}
            >
              {section.title && <h4 className="summary-section-title">{section.title}</h4>}
              <p className="summary-section-body">
                <SourceRefText text={section.body || '没有'} tags={opinionTags} />
              </p>
            </section>
          ))}
        </div>
      ) : (
        <p className="synthesis-lead">
          <SourceRefText text={synthesis.recommendation} tags={opinionTags} />
        </p>
      )}

      {/* 时间顺序：辩前汇总 → 辩论过程 → 辩后最终意见。辩论放在综合卡中间，
          不能整块挂在卡前面，否则「结论」会出现在它自己的辩论之后。 */}
      {debate && <DebatePanel debate={debate} labels={labels} />}

      {synthesis.fusion?.debateId && <DebateVerdictStrip debateId={synthesis.fusion.debateId} labels={labels} />}

      {/* 辩论与裁判之后再给「结论」：用户要的是「辩完才看结论」。 */}
      {conclusionSections.length > 0 && (
        <div className="summary-sections">
          {conclusionSections.map((section, index) => (
            <section
              key={`conclusion-${String(index)}`}
              className={`summary-section${sectionClass(section.title)}`}
            >
              {section.title && <h4 className="summary-section-title">{section.title}</h4>}
              <p className="summary-section-body">
                <SourceRefText text={section.body || '没有'} tags={opinionTags} />
              </p>
            </section>
          ))}
        </div>
      )}

      {/* 辩后意见单独一块：它回答的是「辩完到底信哪个」，和上面那段辩前
          汇总不是同一件东西。以前它被当成唯一结论，五段汇总因此整段消失。 */}
      {synthesis.finalOpinion && (
        <div className="synthesis-block synthesis-final">
          <h4>辩后最终意见</h4>
          <div className="synthesis-final-body">
            <MarkdownBody text={synthesis.finalOpinion} />
          </div>
        </div>
      )}

      {structured && synthesis.overlap && synthesis.overlap.length > 0 && (
        <p className="synthesis-overlap">
          <span className="synthesis-overlap-label">共同提到</span>
          {synthesis.overlap.map(item => (
            <span key={item} className="synthesis-term">
              {item}
            </span>
          ))}
        </p>
      )}

      {structured && synthesis.disputed.length > 0 && (
        <div className="synthesis-block">
          <h4>分歧（{synthesis.disputed.length}）</h4>
          {synthesis.disputed.map((dispute, index) => (
            <div key={index} className="dispute">
              <p className="dispute-topic">{dispute.topic}</p>
              <p className="dispute-pivot">分歧点：{dispute.pivot}</p>
              <ul>
                {dispute.positions.map((position, positionIndex) => (
                  <li key={positionIndex}>
                    <span className="who">
                      {tagOfChannel(opinionTags, position.channelId)
                        ? <OpinionChip tag={tagOfChannel(opinionTags, position.channelId)!} />
                        : labelOf(position.channelId, labels)}
                    </span>
                    {position.stance}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}

      {structured && synthesis.consensus.length > 0 && (
        <div className="synthesis-block">
          <h4>共识（{synthesis.consensus.length}）</h4>
          <ul>
            {synthesis.consensus.map((claim, index) => (
              <li key={index}>
                {claim.text}
                <span className="claim-src">
                  {claim.sources
                    .map(source => tagOfChannel(opinionTags, source.channelId)?.tag ?? labelOf(source.channelId, labels))
                    .filter((value, i, all) => all.indexOf(value) === i)
                    .join(' / ')}
                </span>
                {/* Without the figures the claim cannot be checked, and "why do
                    these two agree" becomes a matter of trust. */}
                {claim.evidence.length > 0 && <span className="claim-evidence">{claim.evidence.join(' · ')}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {structured && synthesis.gaps.length > 0 && (
        <div className="synthesis-block">
          <h4>覆盖缺口（{synthesis.gaps.length}）</h4>
          <ul>
            {synthesis.gaps.map((gap, index) => (
              <li key={index}>
                <b>{gap.topic}</b>
                <span className="muted"> — {gap.why}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {structured && synthesis.unique.length > 0 && (
        <details className="synthesis-block">
          <summary>只有一个通道提到的（{synthesis.unique.length}）</summary>
          <ul>
            {synthesis.unique.map((claim, index) => (
              <li key={index}>
                {claim.text}
                <span className="claim-src">
                  {tagOfChannel(opinionTags, claim.sources[0]?.channelId)?.tag ?? labelOf(claim.sources[0]?.channelId, labels)}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {synthesis.fusion && (
        <footer className="synthesis-meta">
          <span>结论来源：{BACKEND_LABEL[synthesis.fusion.backend]}</span>
          {synthesis.fusion.leadAgentId && (
            <span>
              主导：{labelOf(synthesis.fusion.leadAgentId, labels)}
              {synthesis.fusion.leadAuto
                ? `（系统自动选择${synthesis.fusion.leadReason ? `：${synthesis.fusion.leadReason}` : ''}）`
                : '（手动指定）'}
            </span>
          )}
        </footer>
      )}
    </article>
  );
}

/** 综合卡页脚用：结论由谁算的，界面上必须能一眼分清。 */
const BACKEND_LABEL: Record<NonNullable<Synthesis['fusion']>['backend'], string> = {
  local: '本地规则（按句子比对，不联网）',
  'local-model': '本地模型（读完各家回答后归纳）',
  remote: '远程模型 API',
  web: '网页模型主导（读完全部回答后评判）'
};

/**
 * 这一轮辩论的五档结论（Phase 4 的「结果展示」）。
 *
 * 只显示**能复核**的东西：结论档位、三维各自的判断、可追溯率与少数派。
 * 完整的证据链与修订记录在「研究设置 → 辩论」里，这里不把整份报告塞进
 * 对话流——对话要能读，不是要能查。
 *
 * 读不到辩论（记录被删、文件损坏）就整块不显示：综合卡本身仍然成立，
 * 不该为了一个附加块让整轮回答看起来失败了。
 */
function DebateVerdictStrip({
  debateId,
  labels
}: {
  debateId: string;
  labels: ReadonlyMap<string, string>;
}) {
  const [debate, setDebate] = useState<DebateView | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const next = await window.agentAPI.getDebate(debateId);
        if (alive) setDebate(next);
      } catch {
        if (alive) setDebate(null);
      }
    })();
    return () => { alive = false; };
  }, [debateId]);

  if (!debate?.verdict) return null;
  const verdict = debate.verdict;
  const metrics = debate.metrics;

  return (
    <div className="conversation-verdict">
      <div className={`verdict-banner verdict-${verdict.verdict}`}>
        <b>{VERDICT_LABEL[verdict.verdict] ?? verdict.verdict} · 辩后裁判</b>
        <span>{verdict.conclusion ?? '没有可判定的结论'}</span>
        {verdict.minorityWins && <span>少数派胜出：{verdict.minorityReason ?? '它的证据比多数派更强'}</span>}
      </div>
      <div className="verdict-dimensions">
        {verdict.dimensions.map(dimension => (
          <div key={dimension.dimension} className="verdict-dimension">
            <b>{DIMENSION_LABEL[dimension.dimension] ?? dimension.dimension} · {dimension.outcome}</b>
            <span>{dimension.rationale}</span>
          </div>
        ))}
      </div>
      {metrics && (
        <p className="muted">
          证据可追溯 {metrics.traceability.rate === null ? '无法计算' : `${Math.round(metrics.traceability.rate * 100)}%`}
          （{metrics.traceability.traceable}/{metrics.traceability.judged} 条主张有页面来源）
          {' · '}无效轮次 {metrics.invalidRounds.invalid}/{metrics.invalidRounds.total}
          {' · '}{metrics.rounds} 轮 / {Math.round(metrics.latency.totalMs / 1000)} 秒
        </p>
      )}
    </div>
  );
}

/** 交锋里每种发言的读法。原样显示 `position` 只会让人以为界面没做完。 */
const KIND_LABEL: Record<string, string> = {
  position: '立论',
  question: '质疑',
  rebuttal: '回应',
  revision: '修正'
};

const VERDICT_LABEL: Record<string, string> = {
  supported: '有证据支持',
  partially_supported: '部分支持',
  unsupported: '不成立',
  contradicted: '被反证推翻',
  insufficient_evidence: '证据不足（不等于错）'
};

const DIMENSION_LABEL: Record<string, string> = {
  logic: '逻辑',
  evidence: '证据',
  counterexample: '反例'
};
