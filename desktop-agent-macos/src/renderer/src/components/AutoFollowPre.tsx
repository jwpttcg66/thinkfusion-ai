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
  const autoScrolling = useRef(false);
  const touchY = useRef(0);

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || !props.live || !following.current) return;
    autoScrolling.current = true;
    node.scrollTop = node.scrollHeight;
    window.requestAnimationFrame(() => {
      autoScrolling.current = false;
    });
  }, [props.live, props.text]);

  return (
    <pre
      ref={ref}
      className={props.className}
      onScroll={event => {
        if (autoScrolling.current) return;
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
