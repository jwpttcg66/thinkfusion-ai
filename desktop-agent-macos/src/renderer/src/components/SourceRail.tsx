import React from 'react';
import type { PageSource } from '../../../shared/sources';
import { RAIL_WIDTH } from '../../../shared/layout';
import { ICON_TERMINAL_PATHS } from '../../../shared/icons';
import { useFilePreview } from './FilePreview';
import { Glyph } from './Glyph';

const WEB_PATHS = ['M2.5 4h11v8h-11z', 'M2.5 6.5h11'];
const PREVIEW_PATHS = ['M2.5 4a1.5 1.5 0 0 1 1.5-1.5h8A1.5 1.5 0 0 1 13.5 4v8a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 12z', 'M10 2.5v11'];

/** Right-edge controls stay outside the bounds of the native web view. */
export function SourceRail(props: {
  sources: PageSource[];
  activeId: string;
  /**
   * The source the agent plans through right now, which is not the same question
   * as `source.planning`: that flag says which source *ships* as the planner, and
   * it keeps that flag even while it is switched off. Drawing the dot and the
   * tooltip from the flag would leave a page labelled "Agent 通过这个页面规划"
   * when it is off and another one is doing the planning.
   */
  planningId: string | null;
  loading: boolean;
  webVisible: boolean;
  onSelect: (id: string) => void;
  onSetSourcePaneVisible: (visible: boolean) => void;
  /** 每个终端会话一个按钮；点击在右侧面板显示这一个。 */
  terminals?: Array<{ sessionId: string; label: string; exited: boolean }>;
  viewingTerminalId?: string | null;
  onSelectTerminal?: (sessionId: string) => void;
  /** 已启用的 CLI：跟网页源同一层级的回答源，点击看它的交互终端。 */
  cliAgents?: Array<{
    id: string;
    label: string;
    glyph: string;
    running: boolean;
    viewing: boolean;
    /** 能不能作为回答源被提问：装了、开着、非交互能力已验证。 */
    available: boolean;
  }>;
  onSelectCli?: (id: string) => void;
}) {
  const preview = useFilePreview();
  const webVisible = props.webVisible && !preview?.isOpen;
  const activeWeb = webVisible ? props.sources.find(source => source.id === props.activeId) : undefined;
  const activeCli = !preview?.isOpen ? props.cliAgents?.find(agent => agent.viewing) : undefined;
  const activeTerminal = !preview?.isOpen
    ? props.terminals?.find(terminal => terminal.sessionId === props.viewingTerminalId)
    : undefined;
  const activeSource = activeWeb ?? activeCli ?? activeTerminal;
  const sourcesOpen = Boolean(activeSource);
  const sourceLabel = activeSource ? `收起来源 · 当前：${activeSource.label}` : '打开来源窗口';
  const hasSources = props.sources.length > 0 || Boolean(props.cliAgents?.length || props.terminals?.length);
  return (
    <nav className="source-rail" style={{ width: RAIL_WIDTH }} aria-label="右侧栏">
      <div className={`sidebar-tools ${preview?.isOpen ? 'is-preview' : ''}`}>
        <button
          type="button"
          className="sidebar-tool sidebar-source-toggle"
          disabled={!hasSources}
          data-source-visible={Boolean(activeSource)}
          aria-label={sourceLabel}
          title={sourceLabel}
          aria-expanded={sourcesOpen && hasSources}
          aria-controls="sidebar-sources"
          onClick={() => {
            if (!sourcesOpen) preview?.hide();
            props.onSetSourcePaneVisible(!sourcesOpen);
          }}
        >
          {activeWeb || activeCli ? <span className="sidebar-source-glyph">{(activeWeb ?? activeCli)?.glyph}</span>
            : <Glyph paths={activeTerminal ? ICON_TERMINAL_PATHS : WEB_PATHS} size={13} />}
        </button>
        <button
          type="button"
          className="sidebar-tool"
          aria-label={preview?.isOpen ? '收起预览' : '打开预览'}
          aria-expanded={preview?.isOpen ?? false}
          title={preview?.isOpen ? '收起预览' : '打开预览'}
          onClick={() => {
            if (preview?.isOpen) preview.hide();
            else preview?.show();
          }}
        >
          <Glyph paths={PREVIEW_PATHS} size={14} />
        </button>
      </div>
      <div className="sidebar-sources" id="sidebar-sources" hidden={!sourcesOpen || !hasSources}>
        {props.sources.map(source => {
          const active = webVisible && source.id === props.activeId;
          const planning = source.id === props.planningId;
          return (
            <button
              key={source.id}
              type="button"
              className={`rail-btn ${active ? 'active' : ''}`}
              title={
                planning
                  ? `${source.label}（Agent 通过这个页面规划）`
                  : `${source.label}（仅供查看，Agent 不通过它规划）`
              }
              aria-pressed={active}
              onClick={() => {
                preview?.hide();
                props.onSelect(source.id);
              }}
            >
              <span className="rail-glyph">{source.glyph}</span>
              {active && props.loading && <span className="rail-spinner" />}
              {planning && <span className="rail-dot" />}
            </button>
          );
        })}
        {props.sources.length > 0 && Boolean(props.cliAgents?.length || props.terminals?.length) && (
          <span className="rail-sep" aria-hidden="true" />
        )}
        {(props.cliAgents ?? []).map(agent => (
          <button
            key={`cli-${agent.id}`}
            type="button"
            className={`rail-btn cli ${agent.viewing && !preview?.isOpen ? 'active' : ''}`}
            title={[
              `${agent.label} · 回答源（CLI）`,
              agent.available ? '会跟网页一起被提问' : '不可用，这一轮不会被问',
              agent.running ? '终端已运行' : '',
              '点击在右侧面板查看'
            ]
              .filter(Boolean)
              .join(' · ')}
            aria-pressed={agent.viewing && !preview?.isOpen}
            onClick={() => { preview?.hide(); props.onSelectCli?.(agent.id); }}
          >
            <span className="rail-glyph">{agent.glyph}</span>
            {/* 点的含义跟网页源一致：可用/不可用，而不是「终端有没有开」。
                终端状态写进 title，两件事不能共用一个点。 */}
            <span className={`rail-dot${agent.available ? '' : ' off'}`} />
          </button>
        ))}
        {(props.terminals ?? []).map(terminal => {
          const viewing = !preview?.isOpen && terminal.sessionId === props.viewingTerminalId;
          return (
            <button
              key={terminal.sessionId}
              type="button"
              className={`rail-btn terminal ${viewing ? 'active' : ''}`}
              title={`终端 · ${terminal.label} · ${terminal.sessionId.slice(-4)}${terminal.exited ? '（已退出）' : '（运行中）'} · 点击在右侧面板查看`}
              aria-pressed={viewing}
              onClick={() => { preview?.hide(); props.onSelectTerminal?.(terminal.sessionId); }}
            >
              <span className="rail-glyph">
                <Glyph paths={ICON_TERMINAL_PATHS} size={18} />
              </span>
              <span className={`rail-dot${terminal.exited ? ' off' : ''}`} />
            </button>
          );
        })}
      </div>
    </nav>
  );
}
