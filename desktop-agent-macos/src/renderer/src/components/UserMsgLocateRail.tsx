import React, { useEffect, useId, useRef, useState } from 'react';
import type { UserMsgTick } from './TaskPlanCapsule';

type TickTarget = { id: string; y: number };

/** 默认是等长短杠，指向某一轮时才展开邻近刻度和内容预览。 */
export function UserMsgLocateRail(props: {
  ticks: readonly UserMsgTick[];
  activeUserMsgId: string | null;
  onJump: (messageId: string) => void;
}) {
  const railRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const tooltipId = useId();
  const [hovered, setHovered] = useState<TickTarget | null>(null);
  const [focused, setFocused] = useState<TickTarget | null>(null);
  const target = hovered ?? focused;
  const activeIndex = props.ticks.findIndex(tick => tick.messageId === props.activeUserMsgId);
  const previewIndex = target ? props.ticks.findIndex(tick => tick.messageId === target.id) : -1;
  const preview = props.ticks[previewIndex];

  useEffect(() => {
    const list = listRef.current;
    const marker = list?.querySelector<HTMLElement>('[aria-current="location"]');
    if (!list || !marker) return;
    const top = marker.offsetTop;
    const bottom = top + marker.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }, [activeIndex]);

  function locate(id: string, button: HTMLElement): TickTarget {
    const rect = button.getBoundingClientRect();
    return { id, y: rect.top + rect.height / 2 - (railRef.current?.getBoundingClientRect().top ?? 0) };
  }

  function dismiss() {
    setHovered(null);
    setFocused(null);
  }

  return (
    <nav
      ref={railRef}
      className="user-msg-locate-rail"
      aria-label="正文历史提问定位"
      onPointerLeave={() => setHovered(null)}
      onKeyDown={event => { if (event.key === 'Escape') dismiss(); }}
    >
      <div className="user-msg-locate-list" ref={listRef} onScroll={dismiss}>
        {props.ticks.map((tick, index) => {
          const distance = previewIndex < 0 ? -1 : Math.abs(index - previewIndex);
          const active = index === activeIndex;
          return (
            <button
              key={tick.messageId}
              type="button"
              className="user-msg-locate-hit"
              data-distance={distance >= 0 && distance < 3 ? distance : undefined}
              aria-current={active ? 'location' : undefined}
              aria-label={`定位到：${tick.preview}`}
              aria-describedby={preview?.messageId === tick.messageId ? tooltipId : undefined}
              onPointerEnter={event => setHovered(locate(tick.messageId, event.currentTarget))}
              onFocus={event => {
                if (event.currentTarget.matches(':focus-visible')) setFocused(locate(tick.messageId, event.currentTarget));
              }}
              onBlur={() => setFocused(null)}
              onClick={() => {
                dismiss();
                props.onJump(tick.messageId);
              }}
            >
              <span className="user-msg-locate-hit-bar" aria-hidden="true" />
            </button>
          );
        })}
      </div>
      {preview && target && (
        <aside className="user-msg-locate-preview" id={tooltipId} role="tooltip" style={{ '--tick-y': `${target.y}px` } as React.CSSProperties}>
          <b>{preview.preview}</b>
          {preview.replyPreview && <p>{preview.replyPreview}</p>}
        </aside>
      )}
    </nav>
  );
}
