import React, { useLayoutEffect, useRef, useState } from 'react';

const STORAGE_KEY = 'thinkfusion.sidebar-width';
const DEFAULT_WIDTH = 248;
const MIN_WIDTH = 160;
const MAX_WIDTH = 440;

export function SidebarDivider() {
  const divider = useRef<HTMLDivElement>(null);
  const drag = useRef<AbortController | null>(null);
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  const [dragging, setDragging] = useState(false);
  const desiredWidth = useRef(DEFAULT_WIDTH);

  useLayoutEffect(() => {
    const app = divider.current?.parentElement;
    const sidebar = divider.current?.previousElementSibling;
    if (!app || !sidebar) return;
    const stored = Number(window.localStorage.getItem(STORAGE_KEY));
    if (stored >= MIN_WIDTH && stored <= MAX_WIDTH) desiredWidth.current = stored;
    app.style.setProperty('--left-sidebar-width', `${desiredWidth.current}px`);
    const observer = new ResizeObserver(() => setWidth(Math.round(sidebar.getBoundingClientRect().width)));
    observer.observe(sidebar);
    return () => { observer.disconnect(); drag.current?.abort(); };
  }, []);

  function resize(next: number, persist = false) {
    const app = divider.current?.parentElement;
    if (!app) return;
    const available = app.clientWidth - parseFloat(getComputedStyle(app).paddingRight);
    const max = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, available - 320));
    desiredWidth.current = Math.round(Math.max(MIN_WIDTH, Math.min(max, next)));
    app.style.setProperty('--left-sidebar-width', `${desiredWidth.current}px`);
    setWidth(desiredWidth.current);
    if (persist) window.localStorage.setItem(STORAGE_KEY, String(desiredWidth.current));
  }

  function startDrag(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || drag.current) return;
    event.preventDefault();
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startWidth = width;
    const controller = new AbortController();
    const { signal } = controller;
    drag.current = controller;
    setDragging(true);

    function finish() {
      controller.abort();
      drag.current = null;
      setDragging(false);
      window.localStorage.setItem(STORAGE_KEY, String(desiredWidth.current));
    }

    window.addEventListener('pointermove', move => {
      if (move.pointerId !== pointerId) return;
      if ((move.buttons & 1) === 0) { finish(); return; }
      resize(startWidth + move.clientX - startX);
    }, { capture: true, signal });
    const finishPointer = (end: PointerEvent) => { if (end.pointerId === pointerId) finish(); };
    window.addEventListener('pointerup', finishPointer, { capture: true, signal });
    window.addEventListener('pointercancel', finishPointer, { capture: true, signal });
    window.addEventListener('blur', finish, { signal });
  }

  return (
    <div
      ref={divider}
      className={`sidebar-divider${dragging ? ' is-dragging' : ''}`}
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label="调整左侧栏宽度"
      aria-valuemin={MIN_WIDTH}
      aria-valuemax={MAX_WIDTH}
      aria-valuenow={width}
      aria-valuetext={`${width} 像素`}
      title="拖动调整左侧栏宽度，双击恢复默认"
      onPointerDown={startDrag}
      onDoubleClick={() => resize(DEFAULT_WIDTH, true)}
      onKeyDown={event => {
        const next = { ArrowLeft: width - 16, ArrowRight: width + 16, Home: MIN_WIDTH, End: MAX_WIDTH }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        resize(next, true);
      }}
    />
  );
}
