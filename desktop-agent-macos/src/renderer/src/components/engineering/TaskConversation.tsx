import { AnswerFooter } from '../AnswerFooter';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { AgentEvent, AgentTask, DiffFileStat } from '../../../../shared/contracts';
import type { StepCard } from '../../../../shared/execution-timeline';
import { duration, statusText, target, toolLabel } from '../../../../shared/execution-timeline';
import {
  TASK_MODEL_PURPOSE_LABEL,
  taskAcceptsLiveStream,
  type TaskMemberStream
} from '../../../../shared/task-stream';
import { AutoFollowPre } from '../AutoFollowPre';
import { MarkdownBody } from '../MarkdownBody';
import { ArtifactLink } from '../ArtifactLink';
import {
  agentRoleLabel,
  buildTaskConversation,
  currentReasoningKeys,
  interactionEntries,
  liveElapsedText,
  memberBodyView,
  modelOutputParts,
  needsLiveTimer,
  noteEmphasisOf,
  overlayLiveTaskConversation,
  protocolDerivation,
  protocolSummary,
  stepElapsedMs,
  streamAnchorId,
  verificationOutcomeText,
  type ConversationEntry,
  type ConversationEntryView,
  type ConversationScope,
  type ConversationProtocol,
  type ConversationTone,
  type DiffSummary,
} from '../../../../shared/task-conversation';
/**
 * 对话流（工程空间主界面）。
 *
 * 默认整条时序流：提问 / 计划 / 执行 / 评审 / 结论都是流式短记，按事件时间排列。
 * **只有多模型辩论里实际发言的一方**才出 Member 卡片；单模型、主导五段、终态协议
 * 一律不出卡。时间线不再单独挂一条定位列表：每个里程碑本来就对应流里的一条记录，
 * 直接在正文中按顺序出现，读者不用在「列表」和「正文」之间来回对照。
 *
 * 只画真的发生过的东西：没有结论文本就不要编一句。协议 JSON 原文去「输出」页。
 */

function timeText(at: number): string {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function elapsedText(value: number | null): string {
  if (value === null || !Number.isFinite(value) || value < 0) return '';
  if (value < 1000) return `${String(Math.round(value))}ms`;
  return `${(value / 1000).toFixed(1)}s`;
}

/** 把一步的真实结果压成几行能读的东西；压不出来就留 JSON 原文。 */
function stepOutput(card: StepCard): { text: string; language: 'text' | 'json' } {
  const data = card.result as Record<string, unknown> | null | undefined;
  if (!data || typeof data !== 'object') {
    return { text: card.result === undefined ? '' : String(card.result), language: 'text' };
  }
  const pick = (key: string): string => (typeof data[key] === 'string' ? String(data[key]) : '');
  const stdout = pick('stdout');
  const stderr = pick('stderr');
  // 主对话只留命令的真实输出。命令本身（参数）和退出码是执行细节，
  // 已经能在步骤头/「输出」页与事件里核对，不再在正文重复一遍。
  if (stdout || stderr || pick('command')) {
    const body = [
      stdout.trim(),
      stderr.trim() ? `[stderr]\n${stderr.trim()}` : ''
    ].filter(Boolean).join('\n\n');
    return { text: body, language: 'text' };
  }
  if (typeof data.content === 'string') {
    return { text: data.content, language: 'text' };
  }
  if (typeof data.patch === 'string') return { text: data.patch, language: 'text' };
  if (typeof data.before === 'string' && typeof data.after === 'string') {
    return { text: `改之前\n${data.before}\n\n改之后\n${data.after}`, language: 'text' };
  }
  let json = '';
  try {
    json = JSON.stringify(data, null, 2);
  } catch {
    json = String(data);
  }
  return { text: json, language: 'json' };
}

function ToneClass(tone: ConversationTone): string {
  return `t-${tone}`;
}

function protocolLabel(protocol: ConversationProtocol): string {
  switch (protocol) {
    case 'plan':
      return '计划';
    case 'execution_report':
      return '执行报告';
    case 'clarification_required':
      return '澄清请求';
    case 'task_complete':
      return '完成报告';
    default:
      return '协议对象';
  }
}

function MemberMessage(props: {
  entry: Extract<ConversationEntry, { kind: 'member' }>;
  now: number;
  defaultReasoningOpen: boolean;
}) {
  const { entry } = props;
  const [reasoningExpanded, setReasoningExpanded] = useState<boolean | null>(null);
  const reasoningOpen = reasoningExpanded ?? props.defaultReasoningOpen;
  // C4：流式画 pre、完成后画 Markdown div，两个元素各用独立 ref，效果里读当前可见的那个。
  const preRef = useRef<HTMLPreElement | null>(null);
  const mdRef = useRef<HTMLDivElement | null>(null);
  const activeRef = (): HTMLElement | null => preRef.current ?? mdRef.current;
  const live = entry.status === 'streaming';
  const elapsed = entry.durationMs ?? (live && entry.at ? props.now - entry.at : null);
  const summary = entry.protocol ? protocolSummary(entry.text) : null;
  const derivation = entry.protocol ? protocolDerivation(entry.text) : null;
  // 正文默认只露 5 行，和思考折叠一样点开才看全文。短正文不出现按钮。
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  // 用户往上翻看前文时不要被流式输出拽回底部；滚回底部附近才继续跟随。
  const stickRef = useRef(true);
  const followScroll = () => {
    const el = activeRef();
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  };
  // 正文框与思考折叠的分工统一由 shared 层决定：流式期间只有一处展示内容，
  // 不让同一份 thinking 在正文框和折叠里各铺一遍。
  // waitMs：deepseek 一类会先内部想很久才吐首字，空「等待模型输出」像卡死。
  const view = memberBodyView({ ...entry, waitMs: elapsed });
  // 流式期间自动跟到底部（露最新几行）；结束后回到顶部，别停在流式的最后一屏。
  useEffect(() => {
    const el = activeRef();
    if (!el) return;
    if (!live) {
      el.scrollTop = 0;
      stickRef.current = true;
      return;
    }
    if (stickRef.current) el.scrollTop = el.scrollHeight;
  }, [live, entry.text, entry.reasoning]);
  // 5 行以外还有内容才给「展开全文」；展开后按钮保留，用于收起。
  useEffect(() => {
    const el = activeRef();
    if (!el || entry.protocol) return;
    setOverflowing(el.scrollHeight > el.clientHeight + 1);
  }, [entry.text, entry.protocol, expanded, view.bodyText]);

  return (
    <article className={`chat-member is-${entry.status}`}>
      <header className="chat-member-head">
        <span className="chat-avatar" aria-hidden>{entry.label.slice(0, 1)}</span>
        <div className="chat-member-title">
          <b>{entry.label}</b>
          <span className="chat-meta">
            {entry.roundNumber ? `第 ${String(entry.roundNumber)} 轮 · ` : ''}
            {timeText(entry.at)}
            {elapsed !== null ? ` · ${elapsedText(elapsed)}` : ''}
            {` · ${String(view.displayLength)} 字符`}
          </span>
        </div>
        <span className={`member-pill is-${entry.status}`}>
          {live && <span className="spinner" />}
          {live ? '输出中' : entry.status === 'completed' ? '已完成' : entry.status === 'failed' ? '失败' : '已取消'}
        </span>
      </header>
      {entry.error && <p className="chat-member-error">{entry.error}</p>}
      <div className="chat-member-body">
        {entry.protocol ? (
          <>
            {/* 协议 JSON 原文去输出页；主页面必须留下可读推导与思考，不能整段推走。 */}
            <p className="chat-protocol-note">
              这一路返回的是{protocolLabel(entry.protocol)}（机器协议）；下方是可读摘要与思考，完整 JSON 在「输出」页。
            </p>
            {summary && <p className="chat-protocol-summary">{summary}</p>}
            {derivation && (
              <pre className="chat-member-text chat-protocol-derivation">{derivation}</pre>
            )}
          </>
        ) : (
          <>
            {/* 思考也是输出。很多模型先写几十秒推理再出正文，只显示「等待模型
                输出…」会让这一分钟看起来像卡死；正文没来之前就把推理摊开，
                字一行行长，等正文到了再切换过去。此时底部折叠收掉，同一份
                内容只出现一次。 */}
            {view.showLiveThinking && (
              <p className="chat-reasoning-live">思考中 · 已写 {entry.reasoning.length} 字符</p>
            )}
            {/* C4：流式期间按纯文本画（半成品表格/代码块自然降级，不做每字符重排）；
                这条回答结束后再用 MarkdownBody 完整排版。两种画法用的是同一份原文，
                不改模型输出一个字，展开/收起只改呈现。 */}
            {live ? (
              <pre className={`chat-member-text${expanded ? '' : ' is-clamped'}`} ref={preRef} onScroll={followScroll}>
                {view.bodyText || view.placeholder}
              </pre>
            ) : (
              <div className="chat-member-md" ref={mdRef}>
                <MarkdownBody text={view.bodyText ?? view.placeholder ?? ''} />
              </div>
            )}
            {live && (overflowing || expanded) && (
              <button className="chat-member-more" type="button" onClick={() => setExpanded(value => !value)}>
                {expanded ? '收起全文' : '展开全文'}
              </button>
            )}
          </>
        )}
        {view.showReasoningDetails && (
          <details className="chat-reasoning" open={reasoningOpen}>
            <summary onClick={event => { event.preventDefault(); setReasoningExpanded(!reasoningOpen); }}>思考过程{entry.reasoning ? `（${entry.reasoning.length} 字符）` : ''}</summary>
            {entry.reasoning
              ? <AutoFollowPre text={entry.reasoning} live={live} />
              : <p className="muted">这个来源本次没有返回思考内容。</p>}
          </details>
        )}
      </div>
    </article>
  );
}

/** 计划：流式短记；步骤列表进详情，不占整张卡。 */
function PlanStreamNote(props: { entry: Extract<ConversationEntry, { kind: 'plan' }> }) {
  const { entry } = props;
  const head = `计划 · ${entry.title} · ${timeText(entry.at)} · ${String(entry.steps.length)} 步`;
  const detail = [
    entry.description?.trim() || '',
    entry.completion ? `执行目标：${entry.completion}` : '',
    entry.steps.length > 0
      ? entry.steps.map((step, index) => {
          const targetText = target(step.tool, step.args);
          return `${String(index + 1)}. ${toolLabel(step.tool)}${step.description ? ` — ${step.description}` : ''}${targetText ? ` · ${targetText}` : ''}`;
        }).join('\n')
      : '',
    entry.warnings.length > 0 ? `注意：\n${entry.warnings.join('\n')}` : ''
  ].filter(Boolean).join('\n\n');
  return (
    <div className="chat-note is-focus">
      <span className="chat-stream-badge">重点</span>
      <span className="chat-note-text">{head}</span>
      {detail ? (
        <details className="chat-note-detail">
          <summary>展开计划步骤</summary>
          <pre>{detail}</pre>
        </details>
      ) : null}
    </div>
  );
}

/** 轮间 / 执行前桥接：流式短记。 */
function BridgeStreamNote(props: { entry: Extract<ConversationEntry, { kind: 'bridge' }> }) {
  const { entry } = props;
  const actionLabel = entry.action === 'execute'
    ? '将执行'
    : entry.action === 'stop'
      ? '已收尾'
      : entry.nextPhase === 'response'
        ? '将回应'
        : entry.nextPhase === 'challenge'
          ? '将质疑'
          : '将继续';
  const head = `${entry.title} · ${timeText(entry.at)} · ${actionLabel}`;
  const detailParts = [entry.message?.trim() || ''];
  if (entry.targets.length > 0) {
    detailParts.push(entry.targets.map((item, index) => (
      `${String(index + 1)}. ${item.left} ↔ ${item.right}\n依据：${item.reason}${item.agents ? `\n成员：${item.agents.join(' · ')}` : ''}`
    )).join('\n\n'));
  }
  if (entry.steps && entry.steps.length > 0) {
    detailParts.push(entry.steps.map(step => (
      `${String(step.index)}. ${toolLabel(step.tool)} — ${step.description}${step.target ? ` · ${step.target}` : ''}`
    )).join('\n'));
  }
  const detail = detailParts.filter(Boolean).join('\n\n');
  return (
    <div className={`chat-note is-aside ${ToneClass(entry.tone)}`}>
      <span className="chat-note-text">{head}</span>
      {detail ? (
        <details className="chat-note-detail">
          <summary>展开桥接详情</summary>
          <pre>{detail}</pre>
        </details>
      ) : null}
    </div>
  );
}

/** 参与者 ≥ 2 才算多模型辩论/审核。 */
function isMultiModelDebate(entry: Extract<ConversationEntry, { kind: 'debate' }>): boolean {
  const names = [...new Set(entry.participants.map(item => item.trim()).filter(Boolean))];
  return names.length >= 2;
}

/**
 * 只有实际在辩论轮次里发言的模型才出卡片（表态 / 质疑 / 回应）。
 * 主导写五段、普通规划回答、终态协议输出一律走流式，不因「同轮有辩论」整轮变卡。
 */
function isDebatePeerLabel(label: string): boolean {
  return /轮评审\s*·\s*(表态|质疑|回应)/u.test(label);
}

/** 流式层级：重点正文 vs 旁注里程碑。判定收在 shared 的 noteEmphasisOf（C1）。 */
type StreamEmphasis = 'focus' | 'aside';

function wrapAnchor(entryKey: string, node: React.ReactNode): React.ReactNode {
  return (
    <div
      key={entryKey}
      className="chat-stream-anchor"
      data-stream-anchor={entryKey}
      id={streamAnchorId(entryKey)}
    >
      {node}
    </div>
  );
}

/** 方案评审总览：始终流式旁注；多模型时各辩论方另出 Member 卡。 */
function DebateStreamNote(props: { entry: Extract<ConversationEntry, { kind: 'debate' }> }) {
  const { entry } = props;
  const multi = isMultiModelDebate(entry);
  const label = entry.status === 'running'
    ? '进行中'
    : entry.status === 'completed'
      ? '已辩完'
      : entry.status === 'skipped'
        ? '未进行'
        : '已停止';
  const head = [
    `方案评审 · ${label}`,
    multi ? `多模型 ${String(entry.participants.length)} 方` : (entry.participants[0] || '单模型'),
    timeText(entry.at),
    entry.elapsedMs > 0 ? `已等 ${String(Math.round(entry.elapsedMs / 1000))} 秒` : '',
    typeof entry.rounds === 'number' ? `实际 ${String(entry.rounds)} 轮` : '',
    entry.skippedReason ? `跳过：${entry.skippedReason}` : ''
  ].filter(Boolean).join(' · ');
  const detail = [
    entry.leadSummary ? `主导五段：\n${entry.leadSummary}` : '',
    entry.topics.length > 0 ? `议题：\n${entry.topics.map((t, i) => `${String(i + 1)}. ${t}`).join('\n')}` : '',
    entry.summary || '',
    entry.roundsReason || '',
    entry.reason ? `为什么评审：${entry.reason}` : ''
  ].filter(Boolean).join('\n\n');
  const tone: ConversationTone = entry.status === 'completed'
    ? 'ok'
    : entry.status === 'running'
      ? 'info'
      : 'muted';
  return (
    <div className={`chat-note is-aside ${ToneClass(tone)}`}>
      <span className="chat-note-text">{head}</span>
      {detail ? (
        <details className="chat-note-detail">
          <summary>展开评审原文</summary>
          <pre>{detail}</pre>
        </details>
      ) : null}
    </div>
  );
}

/** 流式成员输出：重点正文加粗层级，旁注更淡；协议/终态也走这条，不出辩论卡。 */
function MemberStreamNote(props: {
  entry: Extract<ConversationEntry, { kind: 'member' }>;
  now: number;
  emphasis?: StreamEmphasis;
  defaultReasoningOpen: boolean;
}) {
  const { entry } = props;
  const live = entry.status === 'streaming';
  const [reasoningExpanded, setReasoningExpanded] = useState<boolean | null>(null);
  const reasoningOpen = reasoningExpanded ?? props.defaultReasoningOpen;
  const purpose = entry.purpose ? TASK_MODEL_PURPOSE_LABEL[entry.purpose] : '模型输出';
  const elapsed = entry.durationMs ?? (live ? Math.max(0, props.now - entry.at) : null);
  const output = modelOutputParts(entry.text, entry.purpose);
  const body = output.body;
  return (
    <article className={'session-model is-' + entry.status} data-call-id={entry.callId} data-round-id={entry.roundId ?? undefined}>
      <header className="session-event-heading">
        <span className={'session-state-dot' + (live ? ' is-live' : '')} aria-hidden />
        <strong>{purpose}</strong><span>{entry.label}</span>
        {entry.roundNumber ? <span>第 {entry.roundNumber} 轮</span> : null}
        <time dateTime={new Date(entry.at).toISOString()}>{timeText(entry.at)}</time>
        {elapsed !== null && <span>{elapsedText(elapsed)}</span>}
        <span className="session-event-state">{live ? '输出中' : entry.status === 'completed' ? '已完成' : entry.status === 'failed' ? '失败' : '已取消'}</span>
      </header>
      {entry.error && <pre className="chat-step-error">{entry.error}</pre>}
      {entry.reasoning ? (
        <details className="session-disclosure session-thinking" open={reasoningOpen}>
          <summary onClick={event => { event.preventDefault(); setReasoningExpanded(!reasoningOpen); }}>模型思考 · {entry.reasoning.length} 字符</summary>
          <AutoFollowPre text={entry.reasoning} live={live} />
        </details>
      ) : !live && <span className="session-reasoning-unavailable">模型未提供思考内容</span>}
      {output.protocol && <p className="session-plan-summary">{live ? '正在生成结构化计划，原文可在协议详情中查看。' : '结构化输出已返回；计划是否可执行，以后续校验与计划记录为准。'}</p>}
      {body ? <div className="session-model-body">{live ? <pre>{body}</pre> : <MarkdownBody text={body} />}</div> : !entry.reasoning && live ? <p className="muted">等待模型返回内容…</p> : null}
      {output.protocol && <details className="session-disclosure session-protocol"><summary>计划协议详情{live ? ' · 生成中' : ''}</summary><pre>{entry.text}</pre></details>}
    </article>
  );
}

function StepMessage(props: { entry: Extract<ConversationEntry, { kind: 'step' }>; now: number }) {
  const { card } = props.entry;
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const open = expanded ?? (card.status === 'running' || card.status === 'failed' || card.status === 'waiting');
  const output = useMemo(() => stepOutput(card), [card]);
  const head = target(card.tool, card.args);
  // 运行中的那一步要能看见秒数在走：数据早就在 `step.startedAt` 里，只是没人算。
  const live = card.status === 'running' ? stepElapsedMs(card, props.now) : null;
  const meta = [
    // 运行中直接用「执行中 · 8 秒」替掉状态词，免得同一行出现两次「执行中」。
    live !== null ? `执行中 · ${liveElapsedText(live)}` : statusText(card),
    duration(card.durationMs)
  ].filter(Boolean).join(' · ');
  return (
    <details className={`chat-step is-${card.status}`} data-step-id={card.stepId} data-round-id={card.roundId ?? undefined} open={open}>
      <summary className="chat-step-head" onClick={event => { event.preventDefault(); setExpanded(!open); }}>
        <span className="chat-step-dot" aria-hidden />
        <b>{toolLabel(card.tool)}</b>
        {head && <code className="chat-step-target">{head}</code>}
        <span className="chat-step-meta">{meta}</span>
      </summary>
      <div className="chat-step-body">
        {card.approval === 'rejected' && <p className="chat-note-line is-bad">已拒绝：{card.approvalReason ?? '用户拒绝'}</p>}
        {card.error && <pre className="chat-step-error">{card.error}</pre>}
        {/* 参数与步骤关联 JSON 按用户要求不在主对话里铺开：
            完整参数/结果仍在「输出」页的步骤卡和事件详情里可核对。 */}
        {output.text
          ? <pre className="chat-step-output">{output.text}</pre>
          : <p className="muted">
              {card.status === 'running' ? '正在执行，还没有返回输出。'
                : card.status === 'waiting' ? '等待处理中。'
                  : card.status === 'failed' ? '这一步失败，没有返回输出。'
                    : '这一步没有可展示的输出。'}
            </p>}
      </div>
    </details>
  );
}

/**
 * D1 子 Agent 卡：数据全部来自 `code.team.run` 的真实 proposals。
 *
 * 状态/耗时/输出/身份都是那次执行的原文，卡片不新造 AgentRun，也不把普通
 * step 改名冒充。没有真实输出时不编一句，只画真实可用的字段。
 */
function AgentCard(props: { entry: Extract<ConversationEntry, { kind: 'agent' }> }) {
  const { entry } = props;
  const failed = entry.status === 'failed';
  const meta = [
    agentRoleLabel(entry.role),
    entry.stepStartedAt !== null ? `${timeText(entry.stepStartedAt)} 起` : '',
    entry.durationMs !== null ? duration(entry.durationMs) : '',
    entry.patchCount !== undefined ? `${String(entry.patchCount)} 个补丁` : ''
  ].filter(Boolean).join(' · ');
  return (
    <article className={`chat-agent is-${entry.status} is-role-${entry.role}`}>
      <header className="chat-agent-head">
        <span className="chat-agent-dot" aria-hidden />
        <div className="chat-agent-title">
          <b>{entry.label}</b>
          <span className="chat-agent-id">{entry.agentId}</span>
        </div>
        <span className={`chat-agent-pill is-${entry.status}`}>
          {failed ? '失败' : '子 Agent 已完成'}
        </span>
      </header>
      <div className="chat-agent-meta">{meta}</div>
      {entry.task && (
        <div className="chat-agent-task">
          <span className="chat-agent-task-label">承担任务</span>
          <span>{entry.task}</span>
        </div>
      )}
      {entry.workTask && (
        <div className="chat-agent-worktask">
          对应 WorkTask · {entry.workTask.title}
          <code>{entry.workTask.workTaskId}</code>
        </div>
      )}
      {entry.error && <pre className="chat-agent-error">{entry.error}</pre>}
      {entry.text ? (
        <details className="chat-agent-output" open={failed}>
          <summary>真实输出（{String(entry.text.length)} 字符）</summary>
          <div className="chat-member-md"><MarkdownBody text={entry.text} /></div>
        </details>
      ) : (
        <p className="muted">{failed ? '这次运行失败，没有返回输出。' : '这次运行没有返回文本输出。'}</p>
      )}
      {entry.context.length > 0 && (
        <details className="chat-agent-context">
          <summary>上游交接（{String(entry.context.length)} 条）</summary>
          <ol>
            {entry.context.map((line, index) => <li key={index}>{line}</li>)}
          </ol>
        </details>
      )}
    </article>
  );
}

/** 路径过长只留尾段，title 里保留完整路径（逐文件明细看得到、点得到）。 */
function shortPath(path: string): string {
  const parts = path.split(/[\\/]/u).filter(Boolean);
  if (parts.length <= 2) return path;
  return `…/${parts.slice(-2).join('/')}`;
}

/**
 * C3a 会话聚合胶囊：inline 压缩计数，原地改写，不追加消息。
 * 只有汇总数字，没有也不展示逐文件明细——那是 C3b 的事。
 */
function DiffCapsule(props: { diff: DiffSummary }) {
  const { diff } = props;
  const working = diff.available !== false && typeof diff.insertions === 'number';
  const body = diff.available === false
    ? '改动量统计不可用'
    : working
      ? `+${String(diff.insertions)} / -${String(diff.deletions)}`
      : '';
  return (
    <div className="chat-diff-capsule" title={diff.available === false ? '取 diff 失败，未填 0' : '改动量汇总'}>
      <span>{String(diff.files)} 个文件已修改</span>
      {body && <span className="chat-diff-capsule-num">{body}</span>}
    </div>
  );
}

/**
 * C3b 独立文件变更块：不是胶囊的展开态。带外框、标题、逐文件增删、审阅入口、收起。
 * 逐文件数字只取 `diff.fileStats`，绝不按总数平均分配；明细不完整就不出这个块。
 */
function DiffChangeBlock(props: {
  diff: DiffSummary;
  files: readonly DiffFileStat[];
  onReview?: () => void;
}) {
  const { diff, files } = props;
  const [collapsed, setCollapsed] = useState(false);
  const hasNumbers = diff.available !== false && typeof diff.insertions === 'number';
  return (
    <div className="chat-diff-block">
      <div className="chat-diff-head">
        <span className="chat-diff-icon" aria-hidden>▤</span>
        <div className="chat-diff-title">
          <b>已编辑 {String(diff.files)} 个文件</b>
          {hasNumbers && (
            <span className="chat-diff-total">
              <span className="is-plus">+{String(diff.insertions)}</span>
              <span className="is-minus">-{String(diff.deletions)}</span>
            </span>
          )}
        </div>
        {/* 审阅是独立动作入口；没有真实面板就不塞空按钮，等有 IPC 再接。 */}
        {props.onReview && (
          <button className="chat-diff-review" type="button" onClick={props.onReview}>审阅</button>
        )}
      </div>
      {!collapsed && (
        <ul className="chat-diff-files">
          {files.map(file => (
            <li key={file.path} title={file.path}>
              <code className="chat-diff-file-path">{shortPath(file.path)}</code>
              {file.binary
                ? <span className="chat-diff-file-num is-binary">二进制</span>
                : <span className="chat-diff-file-num">
                    <span className="is-plus">+{String(file.insertions)}</span>
                    <span className="is-minus">-{String(file.deletions)}</span>
                  </span>}
            </li>
          ))}
        </ul>
      )}
      <button className="chat-diff-collapse" type="button" onClick={() => setCollapsed(value => !value)}>
        {collapsed ? `展开文件（${String(files.length)}）⌄` : '收起文件 ⌃'}
      </button>
    </div>
  );
}

/** C3c 交付产物卡片：只展示真实路径；没有也保留「目标物」栏并如实写空。 */
function DeliverableCards(props: {
  paths: readonly string[];
  workspaceRoot?: string | null;
  taskId?: string;
}) {
  return (
    <div className="chat-deliverable-block">
      <span className="chat-deliverable-label">目标物</span>
      {props.paths.length === 0 ? (
        <span className="muted">没有记录到交付文件</span>
      ) : (
        <ul className="chat-deliverables">
          {props.paths.map(path => {
            const name = path.split(/[\\/]/u).filter(Boolean).slice(-1)[0] ?? path;
            const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toUpperCase() : 'FILE';
            return (
              <li key={path} className="chat-deliverable" title={path}>
                <span className="chat-deliverable-icon" aria-hidden>▤</span>
                <ArtifactLink
                  path={path}
                  workspaceRoot={props.workspaceRoot}
                  taskId={props.taskId}
                  source="deliverable"
                  className="chat-deliverable-link"
                />
                <span className="chat-deliverable-tag">{ext.slice(0, 6)}</span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

const ConversationRow = React.memo(function ConversationRow(props: {
  entry: ConversationEntryView;
  now: number;
  defaultReasoningOpen: boolean;
  hasMultiModelDebate: boolean;
  isLastConclusion: boolean;
  statusText?: string;
  workspaceRoot?: string | null;
  taskId: string;
}) {
  const { entry } = props;
  if (entry.kind === 'user') {
    return wrapAnchor(entry.key, (
      <div className="chat-row is-user is-focus">
        <div className="chat-user-bubble">
          <span className="chat-who">你 · {timeText(entry.at)}</span>
          <p>{entry.text}</p>
        </div>
      </div>
    ));
  }
  if (entry.kind === 'member') {
    const useCard = props.hasMultiModelDebate && isDebatePeerLabel(entry.label);
    return wrapAnchor(
      entry.key,
      useCard
        ? <MemberMessage entry={entry} now={props.now} defaultReasoningOpen={props.defaultReasoningOpen} />
        : <MemberStreamNote entry={entry} now={props.now} defaultReasoningOpen={props.defaultReasoningOpen} emphasis="focus" />
    );
  }
  if (entry.kind === 'step') {
    return wrapAnchor(entry.key, (
      <div className="chat-stream-block is-focus">
        <StepMessage entry={entry} now={props.now} />
      </div>
    ));
  }
  if (entry.kind === 'agent') {
    return wrapAnchor(entry.key, <AgentCard entry={entry} />);
  }
  if (entry.kind === 'plan') {
    return wrapAnchor(entry.key, <PlanStreamNote entry={entry} />);
  }
  if (entry.kind === 'debate') {
    return wrapAnchor(entry.key, <DebateStreamNote entry={entry} />);
  }
  if (entry.kind === 'bridge') {
    return wrapAnchor(entry.key, <BridgeStreamNote entry={entry} />);
  }
  if (entry.kind === 'verification') {
    const label = verificationOutcomeText(entry);
    const tone = entry.verified
      ? 'ok'
      : entry.reportStatus === 'partial' || entry.reportStatus === 'cancelled'
        ? 'info'
        : 'warn';
    return wrapAnchor(entry.key, (
      <div className={`chat-note is-aside ${ToneClass(tone)}`}>
        <span className="chat-note-text">
          第 {String(entry.index)} 次验证 · {label} · {timeText(entry.at)}
        </span>
      </div>
    ));
  }
  if (entry.kind === 'review') {
    return wrapAnchor(entry.key, (
      <div className={`chat-note is-aside ${ToneClass(entry.needsFix ? 'warn' : 'ok')}`}>
        <span className="chat-note-text">
          第 {String(entry.index)} 次核查 · {entry.needsFix ? '需修复' : '已返回'}
          {' · '}{timeText(entry.at)}
        </span>
        {entry.verdict ? (
          <details className="chat-note-detail">
            <summary>展开评审</summary>
            <pre>{entry.verdict}</pre>
          </details>
        ) : null}
      </div>
    ));
  }
  if (entry.kind === 'conclusion') {
    const deliverables = entry.deliverables ?? [];
    const detailId = `closeout-details-${entry.key}`;
    // 目标物已从纯文本详情里拆出独立卡片（C3c），详情里不再重复列一遍。
    const detail = [
      entry.executionGoal ? `执行目标：${entry.executionGoal}` : '',
      entry.executionResults && entry.executionResults.length > 0
        ? `执行结果：\n${entry.executionResults.join('\n')}`
        : '',
      entry.facts.length > 0 ? entry.facts.join('\n') : ''
    ].filter(Boolean).join('\n\n');
    return wrapAnchor(entry.key, (
      <div className={`chat-note task-conclusion-compact ${ToneClass(entry.tone)}`}>
        <span className="chat-note-text">
          结论 · {timeText(entry.at)}
          {deliverables.length > 0 ? ` · 目标物 ${String(deliverables.length)} 项` : ''}
        </span>
        <p className="chat-note-text">
          验收结论：{entry.acceptanceText ?? '没有记录验收结论'}
        </p>
        {entry.text && <div className="session-conclusion-body"><MarkdownBody text={entry.text} /></div>}
        {detail ? (
          <details className="chat-note-detail" id={detailId}>
            <summary>执行依据与验收详情</summary>
            <pre>{detail}</pre>
          </details>
        ) : null}
        <DeliverableCards
          paths={deliverables}
          workspaceRoot={props.workspaceRoot}
          taskId={props.taskId}
        />
        {entry.text && (
          <AnswerFooter
            answerId={entry.key}
            text={entry.text}
            at={entry.at}
            statusText={props.isLastConclusion ? props.statusText : undefined}
            onShowDetails={detail ? () => {
              const panel = document.getElementById(detailId);
              if (panel instanceof HTMLDetailsElement) {
                panel.open = true;
                panel.querySelector('summary')?.focus();
              }
            } : undefined}
          />
        )}
      </div>
    ));
  }
  if (entry.kind === 'note' && entry.subtype === 'diff' && entry.diff) {
    const diff = entry.diff;
    // 有完整逐文件明细 → 独立变更块（C3b）；只有汇总/统计不可用 → 胶囊（C3a）。
    // 两者是独立组件，变更块不是胶囊的展开态（不变量 18）。
    const node = Array.isArray(diff.fileStats) && diff.filesAvailable && diff.fileStats.length > 0
      ? <DiffChangeBlock diff={diff} files={diff.fileStats} />
      : <DiffCapsule diff={diff} />;
    return wrapAnchor(entry.key, node);
  }
  const emphasis = noteEmphasisOf(entry.kind === 'note' ? entry.subtype : undefined);
  return wrapAnchor(entry.key, (
    <div
      className={`chat-note is-${emphasis} ${ToneClass(entry.tone)}`}
      data-note-subtype={entry.kind === 'note' ? entry.subtype : undefined}
    >
      {emphasis === 'focus' && <span className="chat-stream-badge">重点</span>}
      <span className="chat-note-text">{entry.text}</span>
      {entry.detail && (
        <details className="chat-note-detail">
          <summary>详情</summary>
          <pre>{entry.detail}</pre>
        </details>
      )}
    </div>
  ));
});


export function TaskConversation(props: {
  task: AgentTask;
  statusText?: string;
  showPrompt?: boolean;
  events: readonly AgentEvent[];
  live: {
    roundId: string | null;
    streamId?: string | null;
    text: string;
    reasoning: string;
    providerId: string | null;
    modelId: string | null;
  } | null;
  liveMembers?: readonly TaskMemberStream[];
}) {
  const {
    userPrompt,
    summary: taskSummary,
    status: taskStatus,
    error: taskError
  } = props.task;
  const settledEntries = useMemo(
    () => buildTaskConversation(props.events, {
      prompt: props.showPrompt === false ? undefined : userPrompt,
      summary: taskSummary,
      status: taskStatus,
      error: taskError
    }),
    [props.events, userPrompt, taskSummary, taskStatus, taskError, props.showPrompt]
  );
  // 终态/等待态不再叠加实时输出：否则遗留的 streaming 快照会永远显示「输出中」。
  const acceptsLive = taskAcceptsLiveStream(taskStatus);
  const entries = useMemo(
    () => overlayLiveTaskConversation(
      settledEntries,
      acceptsLive ? props.liveMembers : [],
      acceptsLive ? props.live : null
    ),
    [settledEntries, acceptsLive, props.liveMembers, props.live]
  );
  // 主对话默认只放交互；过程（阶段、决策、工具、评审）在轨迹/输出页。
  const [scope, setScope] = useState<ConversationScope>('interaction');
  const shownEntries = useMemo(
    () => scope === 'interaction' ? interactionEntries(entries) : entries,
    [entries, scope]
  );
  const hiddenCount = entries.length - shownEntries.length;
  const lastConclusion = [...entries].reverse().find(entry => entry.kind === 'conclusion');
  const openReasoning = useMemo(
    () => currentReasoningKeys(entries, props.task.status, props.events),
    [entries, props.task.status, props.events]
  );
  // 有流式成员、或有步骤在跑，都要每秒重画：只盯成员会让执行中的秒数停住。
  const hasLive = needsLiveTimer(entries);
  const [now, setNow] = useState(Date.now());
  // C2：连续工具步骤的聚合分组。分组只影响呈现，原始 entries 一个都不删。
  // 场上是否存在多模型辩论：只给「表态/质疑/回应」发言方出卡，不按整轮 roundId 开卡。
  const hasMultiModelDebate = useMemo(
    () => entries.some(entry => entry.kind === 'debate' && isMultiModelDebate(entry)),
    [entries]
  );

  useEffect(() => {
    if (!hasLive) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasLive]);

  // 工具调用数要算上 CLI 源端自己发起的调用：那些调用没有经过应用的 Step
  // 运行时（执行期不回调），但界面上明明列着「CLI 调用工具：Write」。只数
  // step 会让这条任务显示「0 次工具调用」，与正下方的步骤自相矛盾。
  const toolCallCount = useMemo(
    () => entries.filter(entry => entry.kind === 'step').length
      + props.events.filter(event => event.type === 'cli.tool.call').length,
    [entries, props.events]
  );

  return (
    <section className="chat-feed-layout session-timeline" aria-label="任务对话" data-task-id={props.task.taskId}>
      <header className="session-timeline-heading">
        <div className="conversation-scope" role="tablist" aria-label="主对话显示范围">
          <button
            role="tab"
            type="button"
            aria-selected={scope === 'interaction'}
            className={scope === 'interaction' ? 'is-active' : undefined}
            onClick={() => setScope('interaction')}
            title="只显示你说的话、模型回答、结论和需要你处理的事"
          >
            交互
          </button>
          <button
            role="tab"
            type="button"
            aria-selected={scope === 'all'}
            className={scope === 'all' ? 'is-active' : undefined}
            onClick={() => setScope('all')}
            title="显示全部过程：阶段、决策、工具步骤、评审与验证"
          >
            全部过程
          </button>
        </div>
        <span>
          {scope === 'interaction'
            ? `${shownEntries.length} 条交互${hiddenCount > 0 ? ` · ${hiddenCount} 条过程已收起` : ''}`
            : `${props.events.length} 条原始事件 · ${toolCallCount} 次工具调用`}
        </span>
      </header>
      <section className="chat-feed" aria-label="任务对话">
      {shownEntries.length === 0 ? (
        <div className="chat-stream-placeholder" aria-live="polite">
          <b>这一轮还没有可展示的内容</b>
          <p className="muted">模型开始输出后，问题、回答、执行过程和结论都会按顺序出现在这里。</p>
        </div>
      ) : null}
      {shownEntries.map(entry => (
        <ConversationRow
          key={entry.id}
          entry={entry}
          now={now}
          defaultReasoningOpen={openReasoning.has(entry.key)}
          hasMultiModelDebate={hasMultiModelDebate}
          isLastConclusion={entry === lastConclusion}
          statusText={props.statusText}
          workspaceRoot={props.task.workspaceRoot}
          taskId={props.task.taskId}
        />
      ))}
      </section>
    </section>
  );
}

/**
 * 协议原文归档（「输出」页）。
 *
 * 主界面只留摘要，但原文不能丢：这里按轮次列出每一路返回的机器协议 JSON，
 * 用户点开就能看到完整原文。数据直接来自同一份对话投影，不另存一份。
 */
export function ProtocolArchive(props: {
  task: AgentTask;
  events: readonly AgentEvent[];
}) {
  const entries = useMemo(
    () => buildTaskConversation(props.events, {
      prompt: props.task.userPrompt,
      summary: props.task.summary,
      status: props.task.status,
      error: props.task.error
    }),
    [props.events, props.task]
  );
  const protocols = entries.filter(
    (entry): entry is Extract<ConversationEntryView, { kind: 'member' }> =>
      entry.kind === 'member' && entry.protocol !== null
  );
  if (protocols.length === 0) return null;

  return (
    <details className="card protocol-archive" id="protocol-archive" open>
      <summary>协议原文（{protocols.length} 条 · 机器读的 JSON）</summary>
      <p className="muted">
        主界面只显示摘要；每一路返回的完整原文都在这里，按轮次排列。
      </p>
      {protocols.map(entry => (
        <details key={entry.key} className="protocol-archive-item">
          <summary>
            {entry.label}
            {entry.roundNumber ? ` · 第 ${String(entry.roundNumber)} 轮` : ''}
            {` · ${protocolLabel(entry.protocol)} · ${String(entry.text.length)} 字符`}
          </summary>
          <pre className="chat-member-text">{entry.text}</pre>
        </details>
      ))}
    </details>
  );
}
