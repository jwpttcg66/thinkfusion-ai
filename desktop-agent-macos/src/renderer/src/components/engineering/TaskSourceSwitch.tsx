import React, { useEffect, useRef, useState } from 'react';
import type { TurnSource } from '../../../../shared/conversation';
import { taskSourceIdFor } from '../../../../shared/task-source-switch';

export interface TaskSourceOption {
  kind: TurnSource['kind'];
  id: string;
  label: string;
  typeLabel: string;
  available?: boolean;
  reason?: string;
}

/**
 * 任务主源与「换源」。
 *
 * 只在任务头显示一件事：当前这条任务后续轮次用谁。换源是用户动作，不能由
 * 失败恢复或模型自己触发；这里的清单只列能执行工程工具的来源。
 */
export function TaskSourceSwitch(props: {
  currentId?: string;
  currentLabel: string;
  options: readonly TaskSourceOption[];
  disabledReason?: string | null;
  busy?: boolean;
  onSwitch: (source: TaskSourceOption) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);
  const blocked = props.busy || Boolean(props.disabledReason);
  return (
    <div className="task-source-switch" ref={rootRef}>
      <span className="task-source-current" title={props.currentId ?? ''}>
        主源 {props.currentLabel}
      </span>
      <button
        className="btn ghost task-source-switch-btn"
        type="button"
        aria-expanded={open}
        disabled={blocked}
        title={props.disabledReason ?? '更换这条任务后续轮次使用的主源'}
        onClick={() => setOpen(value => !value)}
      >
        换源
      </button>
      {open && (
        <div className="popover task-source-popover" role="dialog" aria-label="更换任务主源">
          <div className="model-popover-head">
            <b>任务主源</b>
            <span className="settings-spacer" />
            <button type="button" className="btn ghost" onClick={() => setOpen(false)}>关闭</button>
          </div>
          <p className="model-popover-foot">
            只影响后续轮次；正在执行的轮次不能换。换源后新来源从新会话开始，
            不继承旧来源的原生会话与历史；任务记录、报告和文件保留。
          </p>
          <div className="model-popover-list">
            {props.options.length === 0 && (
              <p className="model-popover-empty">
                没有可换的模型或 CLI 来源；请先在设置里启用并探活一个能执行工具的来源。
              </p>
            )}
            {props.options.map(option => {
              const id = taskSourceIdFor(option.kind, option.id);
              const current = id === props.currentId;
              const unavailable = option.available === false || current;
              return (
                <button
                  key={`${option.kind}:${option.id}`}
                  type="button"
                  className={`popover-item${current ? ' active' : ''}`}
                  disabled={unavailable}
                  title={current ? '已经是当前主源' : option.available === false ? option.reason ?? '当前不可用' : option.label}
                  onClick={() => {
                    setOpen(false);
                    props.onSwitch(option);
                  }}
                >
                  <b>{option.label}</b>
                  <small>
                    {option.typeLabel}
                    {current ? ' · 当前主源' : ''}
                    {!current && option.available === false ? ` · 不可用（${option.reason ?? '未探活成功'}）` : ''}
                  </small>
                </button>
              );
            })}
          </div>
          <p className="model-popover-foot">
            网页来源只提供回答，不能执行工程工具，因此不在换源列表里。
          </p>
        </div>
      )}
    </div>
  );
}
