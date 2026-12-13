import React, { useEffect, useState } from 'react';
import type { AgentEvent } from '../../../shared/contracts';
import type { ConversationMessage } from '../../../shared/conversation';
import type { ContextStateView } from '../../../shared/context-state';
import { deriveProgress } from '../../../shared/progress';
import { sessionElapsed, sessionStatus } from '../../../shared/session-progress';
import { activeSessionMessage } from '../../../shared/session-scroll';
import { ContextMeter } from './ContextMeter';

export interface UserMsgTick {
  messageId: string;
  preview: string;
  replyPreview?: string;
}

/**
 * 工作计划胶囊：贴在输入框正上方居中，和正文滚动区分开。
 *
 * - 上半：工作计划摘要（绝不用用户原话；完成态绝不用「正在理解…」）
 * - 下半：圆环 + 当前步骤 + n/m
 * - 历史提问短杠不在这里：贴在整段正文左侧（见 UserMsgLocateRail）
 */
export function TaskPlanCapsule(props: {
  goalText: string | null;
  conversationStatus: string;
  taskStatus?: string | null;
  events: readonly AgentEvent[];
  startedAt: number | null;
  updatedAt?: number;
  messages?: readonly ConversationMessage[];
  /** App 的单一上下文投影；这里只做非交互 compact 展示。 */
  contextState?: ContextStateView | null;
  /** 仅用于屏蔽「用户原话」当工作计划；短杠定位在正文侧轨。 */
  userTicks: readonly UserMsgTick[];
}) {
  const [now, setNow] = useState(() => Date.now());
  const status = sessionStatus(props.taskStatus, props.conversationStatus);
  const terminal = ['completed', 'answered', 'failed', 'cancelled'].includes(props.taskStatus || props.conversationStatus);
  const view = deriveProgress({ conversationStatus: props.conversationStatus, taskStatus: props.taskStatus ?? null, events: props.events, startedAt: props.startedAt });
  useEffect(() => {
    if (!status.ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [status.ticking, props.startedAt]);
  const latestAt = props.events.reduce((latest, event) => Math.max(latest, event.at), props.startedAt ?? 0);
  const end = status.ticking ? null : view.endedAt ?? props.updatedAt ?? (latestAt || null);
  const elapsed = sessionElapsed(props.startedAt, end, now);
  const planText = resolveWorkPlanText({ goalText: props.goalText, events: props.events, messages: props.messages ?? [], bannedUserTexts: props.userTicks.map(item => item.preview), terminal, stageLabel: status.label, stageDetail: view.current?.detail });
  const observed = view.stages.filter(stage => stage.at !== null);
  return (
    <details className={'task-plan-capsule session-status-strip' + (!status.ticking ? ' is-terminal' : '')} aria-label="工作计划">
      <summary className="session-status-summary">
        <span className={'session-state-dot' + (status.ticking ? ' is-live' : '')} aria-hidden />
        <strong>{status.label}</strong>
        <span className="session-status-title">{planText}</span>
        <ContextMeter state={props.contextState ?? null} variant="inline" />
        {elapsed !== null && <time aria-label="任务历时">历时 {formatWaited(Math.round(elapsed / 1000))}</time>}
        <span className="session-status-expand">详情</span>
      </summary>
      <div className="session-status-details">
        <p>{planText}</p>
        {observed.map(stage => <div key={stage.stage} className="session-status-stage"><span>{stage.label}</span><span>{stage.detail || (stage.state === 'active' ? '进行中' : stage.state === 'failed' ? '失败' : stage.state === 'done' ? '已结束' : '尚未发生')}</span></div>)}
      </div>
    </details>
  );
}

/** 从 messages 投影短杠列表：只收用户发给任务的话。 */
export function userTicksFromMessages(messages: readonly ConversationMessage[]): UserMsgTick[] {
  const ticks: UserMsgTick[] = [];
  let current: UserMsgTick | undefined;
  for (const message of [...messages].sort((left, right) => left.at - right.at)) {
    if (message.role === 'user') {
      current = {
        messageId: message.messageId,
        preview: (message.text ?? '').trim().slice(0, 80) || message.messageId
      };
      ticks.push(current);
      continue;
    }
    if (!current) continue;
    const reply = message.role === 'synthesis'
      ? message.synthesis?.recommendation
      : message.role === 'channel' && message.channelId !== '__routing__' ? message.text : undefined;
    if (reply?.trim()) current.replyPreview = reply.trim().replace(/\s+/g, ' ').slice(0, 190);
  }
  return ticks;
}

/**
 * 上半只写「工作计划」：计划标题 / 判定后的执行方针 / 综合收口一句。
 * 完成态绝不能再显示「正在理解任务目标…」。
 */
function resolveWorkPlanText(input: {
  goalText: string | null;
  events: readonly AgentEvent[];
  messages: readonly ConversationMessage[];
  bannedUserTexts: readonly string[];
  terminal: boolean;
  stageLabel: string;
  stageDetail?: string;
}): string {
  const accept = (value?: string | null): string | null => {
    const text = value?.trim();
    if (!text) return null;
    if (isBannedUserText(text, input.bannedUserTexts)) return null;
    if (/^正在理解任务目标/.test(text)) return null;
    // 占位计划标题，不能当工作计划目标展示。
    if (/^(执行计划|工作计划|计划)$/.test(text)) return null;
    return text;
  };

  const fromGoal = accept(input.goalText);
  if (fromGoal) return fromGoal.startsWith('工作计划') ? fromGoal : `工作计划：${fromGoal}`;

  const fromPlan = accept(planTitleFromEvents(input.events, input.bannedUserTexts));
  if (fromPlan) return fromPlan.startsWith('工作计划') ? fromPlan : `工作计划：${fromPlan}`;

  const fromRouting = accept(routingPlanFromMessages(input.messages));
  if (fromRouting) return fromRouting;

  const fromSynthesis = accept(synthesisPlanFromMessages(input.messages));
  if (fromSynthesis) return fromSynthesis;

  if (input.terminal) {
    if (input.stageLabel === '已失败' || input.stageLabel === '失败') return '工作计划：本轮未完成';
    if (input.stageLabel === '已取消') return '工作计划：本轮已取消';
    return '工作计划：本轮问答已收口';
  }

  // 进行中：用当前阶段写成「计划在做什么」，而不是空喊理解目标。
  const detail = (input.stageDetail ?? '').trim();
  if (input.stageLabel === '判定') {
    return detail ? `工作计划：先判定任务类型（${detail}）` : '工作计划：先判定任务类型与参与者';
  }
  if (input.stageLabel === '提问') {
    return detail ? `工作计划：并行提问各通道（${detail}）` : '工作计划：并行提问各通道并收集回答';
  }
  if (input.stageLabel === '汇总') {
    return detail ? `工作计划：${detail}` : '工作计划：汇总各家回答并给出结论';
  }
  if (input.stageLabel === '执行') {
    return detail ? `工作计划：执行中（${detail}）` : '工作计划：按计划执行';
  }
  if (input.stageLabel === '评审') {
    return detail ? `工作计划：评审中（${detail}）` : '工作计划：独立评审结果';
  }
  return detail ? `工作计划：${input.stageLabel} · ${detail}` : `工作计划：${input.stageLabel}`;
}

function routingPlanFromMessages(messages: readonly ConversationMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role !== 'channel' || message.channelId !== '__routing__') continue;
    const raw = `${message.reasoning ?? ''}\n${message.text ?? ''}`.trim();
    if (!raw) continue;
    // 常见落盘：判定：工程分析（…） / JSON kind
    const kindMatch = raw.match(/"kind"\s*:\s*"(analysis|implementation|engineering)"/i);
    const labelMatch = raw.match(/判定[：:]\s*([^\n（(]+)/);
    if (kindMatch?.[1]?.toLowerCase() === 'analysis' || /只读回答|纯算术|无需工程|工程分析/.test(raw)) {
      return '工作计划：按问答处理——汇总回答后给出结论，不改工程';
    }
    if (kindMatch?.[1] || /转入工程|implementation|engineering|读工程/.test(raw)) {
      return '工作计划：转入工程——生成计划并在目录内执行';
    }
    if (labelMatch?.[1]) {
      return `工作计划：${labelMatch[1].trim()}`;
    }
  }
  // 系统提示里也常有一句判定说明
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role !== 'system') continue;
    const text = (message.text ?? '').trim();
    if (/纯算术|只读回答无需工程|按问答/.test(text)) {
      return '工作计划：按问答处理——汇总回答后给出结论，不改工程';
    }
    if (/转入工程工作空间/.test(text) && /判定为工程/.test(text)) {
      return '工作计划：转入工程——生成计划并在目录内执行';
    }
  }
  return null;
}

function synthesisPlanFromMessages(messages: readonly ConversationMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role !== 'synthesis' || !message.synthesis) continue;
    const opinion = message.synthesis.finalOpinion?.trim();
    if (opinion) {
      const line = firstLine(opinion);
      if (line) return `工作计划收口：${line}`;
    }
    const rec = message.synthesis.recommendation?.trim();
    if (rec) {
      const line = firstLine(rec);
      if (line) return `工作计划收口：${line}`;
    }
  }
  return null;
}

function firstLine(text: string): string {
  return text
    .replace(/^【[^】]*】\s*/gm, '')
    .split(/\n+/)
    .map(line => line.trim())
    .find(Boolean)
    ?.slice(0, 120) ?? '';
}

function planTitleFromEvents(
  events: readonly AgentEvent[],
  bannedUserTexts: readonly string[] = []
): string | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event.type !== 'plan.ready') continue;
    const title = (event as { plan?: { title?: string; description?: string } }).plan?.title?.trim();
    if (title && !isBannedUserText(title, bannedUserTexts)) return title;
    const desc = (event as { plan?: { description?: string } }).plan?.description?.trim();
    if (desc) {
      const short = desc.slice(0, 120);
      if (!isBannedUserText(short, bannedUserTexts)) return short;
    }
  }
  return null;
}

function isBannedUserText(text: string, bannedUserTexts: readonly string[]): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  for (const user of bannedUserTexts) {
    const u = user.trim();
    if (!u) continue;
    if (u === trimmed) return true;
    if (u.startsWith(trimmed) || trimmed.startsWith(u.slice(0, Math.min(40, u.length)))) return true;
  }
  return false;
}

function formatWaited(seconds: number): string {
  if (seconds < 60) return `${String(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${String(minutes)}:${String(rest).padStart(2, '0')}`;
}

function escapeAttr(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * 供 App 计算工作计划文案：goal.text > workbench intent > null（组件内再补计划/判定/收口）。
 * 明确禁止把用户原话当成工作计划。
 */
export function resolvePlanGoalText(input: {
  goalText?: string | null;
  workbenchIntent?: string | null;
  userTexts?: readonly string[];
}): string | null {
  const banned = input.userTexts ?? [];
  const accept = (value?: string | null): string | null => {
    const text = value?.trim();
    if (!text) return null;
    if (isBannedUserText(text, banned)) return null;
    if (/^正在理解任务目标/.test(text)) return null;
    if (/^(执行计划|工作计划|计划)$/.test(text)) return null;
    return text;
  };
  return accept(input.goalText) ?? accept(input.workbenchIntent) ?? null;
}

export function useUserMsgActiveId(
  messageIds: readonly string[],
  scrollRoot: HTMLElement | null
): string | null {
  const [activeId, setActiveId] = useState<string | null>(null);
  const key = messageIds.join('|');
  useEffect(() => {
    if (!scrollRoot || !key) { setActiveId(null); return; }
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const top = scrollRoot.getBoundingClientRect().top;
        const positions = Array.from(scrollRoot.querySelectorAll<HTMLElement>('[data-user-msg]'))
          .filter(node => messageIds.includes(node.dataset.userMsg ?? ''))
          .map(node => ({ id: node.dataset.userMsg!, top: node.getBoundingClientRect().top - top }));
        setActiveId(activeSessionMessage(positions, 0));
      });
    };
    const resize = new ResizeObserver(measure);
    resize.observe(scrollRoot);
    if (scrollRoot.firstElementChild) resize.observe(scrollRoot.firstElementChild);
    const mutation = new MutationObserver(measure);
    mutation.observe(scrollRoot, { childList: true, subtree: true, characterData: true });
    scrollRoot.addEventListener('scroll', measure, { passive: true });
    measure();
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect(); mutation.disconnect();
      scrollRoot.removeEventListener('scroll', measure);
    };
  }, [scrollRoot, key]);
  return activeId;
}
