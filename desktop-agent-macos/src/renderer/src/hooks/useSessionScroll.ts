import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { nearSessionBottom } from '../../../shared/session-scroll';

export function useSessionScroll(root: HTMLElement | null, sessionKey: string, userMessageId: string) {
  const saved = useRef(new Map<string, { top: number; following: boolean }>());
  const followingRef = useRef(true);
  const [following, setFollowing] = useState(true);
  const [overflow, setOverflow] = useState(false);
  const changeFollowing = useCallback((value: boolean) => {
    followingRef.current = value;
    setFollowing(value);
  }, []);
  const followLatest = useCallback(() => {
    changeFollowing(true);
    if (root) root.scrollTop = root.scrollHeight;
  }, [root, changeFollowing]);
  const stopFollowing = useCallback(() => changeFollowing(false), [changeFollowing]);
  const lastMessage = useRef({ sessionKey, id: userMessageId });

  useLayoutEffect(() => {
    if (!root) { changeFollowing(true); setOverflow(false); return; }
    const cached = saved.current.get(sessionKey);
    let restoreTop = cached?.following === false ? cached.top : null;
    changeFollowing(cached?.following ?? true);
    root.scrollTop = cached?.following === false ? cached.top : root.scrollHeight;
    let previousTop = root.scrollTop;
    let frame = 0;
    let touchY = 0;
    let draggingScrollbar = false;
    const measure = () => {
      if (frame) return;
      const apply = () => {
        frame = 0;
        const bottom = Math.max(0, root.scrollHeight - root.clientHeight);
        setOverflow(bottom > 48);
        if (restoreTop !== null && root.querySelector('[data-user-msg], .session-timeline')) {
          root.scrollTop = Math.min(restoreTop, bottom);
          restoreTop = null;
        }
        if (followingRef.current && Math.abs(root.scrollTop - bottom) > 1) root.scrollTop = bottom;
        previousTop = root.scrollTop;
      };
      if (document.hidden) apply();
      else frame = requestAnimationFrame(apply);
    };
    const scroll = () => {
      const top = root.scrollTop;
      if (draggingScrollbar) changeFollowing(nearSessionBottom({ top, height: root.scrollHeight, viewport: root.clientHeight }));
      else if (top > previousTop && nearSessionBottom({ top, height: root.scrollHeight, viewport: root.clientHeight })) {
        changeFollowing(true);
      }
      previousTop = top;
    };
    const wheel = (event: WheelEvent) => {
      restoreTop = null;
      if (event.deltaY < 0) changeFollowing(false);
    };
    const touchStart = (event: TouchEvent) => { touchY = event.touches[0]?.clientY ?? 0; };
    const touchMove = (event: TouchEvent) => {
      const next = event.touches[0]?.clientY ?? touchY;
      restoreTop = null;
      if (next > touchY) changeFollowing(false);
      touchY = next;
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable="true"]')) return;
      if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey)) { restoreTop = null; changeFollowing(false); }
    };
    const pointerdown = (event: PointerEvent) => {
      if (event.target === root && event.clientX >= root.getBoundingClientRect().right - 16) {
        restoreTop = null;
        draggingScrollbar = true;
        changeFollowing(false);
      }
    };
    const pointerup = () => { draggingScrollbar = false; };
    const selection = () => {
      const selected = document.getSelection();
      if (selected && !selected.isCollapsed && selected.anchorNode && root.contains(selected.anchorNode)) changeFollowing(false);
    };
    root.addEventListener('scroll', scroll, { passive: true });
    root.addEventListener('wheel', wheel, { passive: true });
    root.addEventListener('touchstart', touchStart, { passive: true });
    root.addEventListener('touchmove', touchMove, { passive: true });
    root.addEventListener('keydown', keydown);
    root.addEventListener('pointerdown', pointerdown);
    window.addEventListener('pointerup', pointerup);
    document.addEventListener('selectionchange', selection);
    document.addEventListener('visibilitychange', measure);
    const resize = new ResizeObserver(measure);
    resize.observe(root);
    if (root.firstElementChild) resize.observe(root.firstElementChild);
    const mutation = new MutationObserver(measure);
    mutation.observe(root, { childList: true, characterData: true, subtree: true });
    measure();
    return () => {
      saved.current.set(sessionKey, { top: root.scrollTop, following: followingRef.current });
      cancelAnimationFrame(frame);
      resize.disconnect();
      mutation.disconnect();
      root.removeEventListener('scroll', scroll);
      root.removeEventListener('wheel', wheel);
      root.removeEventListener('touchstart', touchStart);
      root.removeEventListener('touchmove', touchMove);
      root.removeEventListener('keydown', keydown);
      root.removeEventListener('pointerdown', pointerdown);
      window.removeEventListener('pointerup', pointerup);
      document.removeEventListener('selectionchange', selection);
      document.removeEventListener('visibilitychange', measure);
    };
  }, [root, sessionKey, changeFollowing]);

  useLayoutEffect(() => {
    const previous = lastMessage.current;
    lastMessage.current = { sessionKey, id: userMessageId };
    if (previous.sessionKey === sessionKey && previous.id && userMessageId && previous.id !== userMessageId) followLatest();
  }, [sessionKey, userMessageId, followLatest]);

  return { following, overflow, followLatest, stopFollowing };
}
