import React, { useLayoutEffect, useRef } from 'react';

function nearBottom(node: HTMLPreElement): boolean {
  return node.scrollHeight - node.scrollTop - node.clientHeight < 24;
}

export function AutoFollowPre(props: {
  text: string;
  live: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLPreElement | null>(null);
  const following = useRef(true);
  const autoScrollingUntil = useRef(0);
  const wasLive = useRef(false);
  const touchY = useRef(0);

  const stickToBottom = (node: HTMLPreElement) => {
    // 滚动事件通常在下一帧才到；只看一个 RAF 会把程序化滚动误判成用户
    // 上翻，之后不再跟随。给一个短保护窗口，期间 scroll 事件不改变意向。
    autoScrollingUntil.current = performance.now() + 250;
    node.scrollTop = node.scrollHeight;
    window.requestAnimationFrame(() => {
      if (following.current) node.scrollTop = node.scrollHeight;
    });
  };

  useLayoutEffect(() => {
    if (props.live && !wasLive.current) following.current = true;
    wasLive.current = props.live;
    if (!props.live) return;
    const node = ref.current;
    if (!node || !following.current) return;
    stickToBottom(node);
  }, [props.live, props.text]);

  // 折叠展开时 DOM 才拿到真实高度，文本本身可能已经不再变化。ResizeObserver
  // 负责补这一帧，让展开后仍然停在最新一行；用户主动上翻后不再打扰。
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || !props.live) return;
    const observer = new ResizeObserver(() => {
      if (following.current) stickToBottom(node);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [props.live]);

  return (
    <pre
      ref={ref}
      className={props.className}
      onScroll={event => {
        if (performance.now() < autoScrollingUntil.current || nearBottom(event.currentTarget)) {
          following.current = true;
          return;
        }
        following.current = nearBottom(event.currentTarget);
      }}
      onWheel={event => {
        if (event.deltaY < 0) following.current = false;
        else if (nearBottom(event.currentTarget)) following.current = true;
      }}
      onTouchStart={event => {
        touchY.current = event.touches[0]?.clientY ?? 0;
      }}
      onTouchMove={event => {
        const next = event.touches[0]?.clientY ?? touchY.current;
        if (next > touchY.current) following.current = false;
        else if (nearBottom(event.currentTarget)) following.current = true;
        touchY.current = next;
      }}
      onKeyDown={event => {
        if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) following.current = false;
        else if (['ArrowDown', 'PageDown', 'End'].includes(event.key) && nearBottom(event.currentTarget)) {
          following.current = true;
        }
      }}
    >
      {props.text}
    </pre>
  );
}
