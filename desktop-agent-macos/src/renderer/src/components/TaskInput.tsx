import React, { useEffect, useRef, useState } from 'react';
import type { CloudMemberView, PermissionPreset } from '../../../shared/contracts';
import type { TaskModeOverride } from '../../../shared/workspace';
import type { ConversationReference, TurnSource } from '../../../shared/conversation';
import { describeBytes, type ConversationAttachment } from '../../../shared/attachments';
import type { ContextStateView } from '../../../shared/context-state';
import { PlusMenu, type PlusMenuProps } from './PlusMenu';
import { ContextMeter } from './ContextMeter';

const PERMISSIONS: Array<{ value: PermissionPreset; label: string; desc: string }> = [
  { value: 'read-only', label: '仅可查看', desc: '列目录、读文件，不允许写入；计划仍需你确认一次' },
  { value: 'workspace-write', label: '工作区内修改', desc: '只允许改动本次授权目录；计划仍需你确认一次' },
  { value: 'danger-full-access', label: '完全权限', desc: '计划自动批准并执行，步骤不再询问；受 macOS 权限与 TCC 约束' }
];

/** The same three labels are shown in 设置 · 通用设置, so they are defined once. */
export { PERMISSIONS };

export function TaskInput(props: {
  value: string;
  permission: PermissionPreset;
  /** 路由预览：判成什么、依据是什么、是用户指定还是规则判的。 */
  routing: { label: string; reason: string; source: 'user_selected' | 'rule' | 'model' } | null;
  /**
   * 云端/本地工程：发送后先由模型做预判分流（分析/实施），再决定是否交 Planner。
   * 输入框规则预览只是参考。
   */
  routingByModel?: boolean;
  taskKindOverride: TaskModeOverride | null;
  onTaskKindChange: (kind: TaskModeOverride | null) => void;
  /**
   * 研究设置的口子就开在这个输入框里。
   *
   * 它影响的是「下一条怎么问」（谁当主导人、哪些模型可以参辩、要不要出报告），
   * 和左边那两个胶囊是同一类东西；单占一行摆在框外，既多出一条横线，也让
   * 输入框上方空出一块不属于任何东西的地方。
   */
  researchLabel: string;
  researchDetail: string;
  /**
   * 这一问用哪些云端模型做推导。
   *
   * 模型清单来自主进程（服务 + 模型），不是界面写死的几个名字；勾选写回
   * `selectedCloudModels`，和「研究设置 → 参与成员」是同一份配置，两处
   * 永远说同一件事。放在输入框边上的理由：选模型是「这一问怎么跑」，
   * 不是应用级设置——它不该逼人先打开设置面板再回来提问。
   */
  models: {
    cloud: CloudMemberView[];
    /** undefined = 全部；空数组 = 一个都不用。 */
    selected?: string[];
    onChange: (next: string[]) => void;
  };
  /**
   * CLI 来源（回答源三类之一）跟在模型清单下面选。
   *
   * 同一种三态：`undefined` = 设置里开着的全部 CLI 都跟网页一起被问，
   * `[]` = 这一问一个都不问，非空 = 只勾的这些。清单来自主进程注册表，
   * 开着但不可用的照列出来——灭掉并写原因，不悄悄藏。
   */
  cliSources?: {
    all: Array<{ id: string; label: string; enabled: boolean; available: boolean; reason?: string }>;
    selected?: string[];
    onChange: (next: string[]) => void;
  };
  /**
   * 本次任务显式选用的已导入技能。只有新建任务时传；任务中途追问不再显示，
   * 避免让人以为中途换技能会改变当前任务冻结的版本。
   */
  skills?: {
    available: Array<{
      id: string;
      name: string;
      version: string;
      scope: 'user' | 'project';
      projectRoot?: string;
    }>;
    selected: string[];
    onChange: (next: string[]) => void;
  };
  /** 从回答卡引用的材料。 */
  references?: ConversationReference[];
  mentionOptions?: Array<TurnSource & { available?: boolean; reason?: string }>;
  mentionedSource?: TurnSource | null;
  onMentionChange: (source: TurnSource | null) => void;
  onRemoveReference?: (index: number) => void;
  /**
   * 开着某条会话时，这里写着它的标题；没有会话就是 null。
   *
   * 「接着上一条问」和「问个新问题」在输入框里长得一模一样，只有发出去之后才
   * 知道进了哪条——用户看到答案里带着上一条的上下文，会以为进了旧对话。把归属
   * 写在框上方，点一下就能改成新对话。
   */
  followupTitle?: string | null;
  /** 这一问要带出去的文件（「＋ · 添加文件」挑的）。 */
  attachments: ConversationAttachment[];
  /** 当前任务的上下文容量；由 App 的单一投影传入，组件不再自己算。 */
  contextState?: ContextStateView | null;
  /**
   * 「＋」菜单要的全部东西。
   *
   * 收成一个对象而不是十几个 prop：菜单里每一项都属于「往这一问里加什么」，
   * 分开传会让这个组件看起来像在管整台应用。
   */
  plus: Omit<PlusMenuProps, 'attachedPaths' | 'onClose' | 'onChooseSkills'>;
  disabled?: boolean;
  busy?: boolean;
  /** Lets the shell move the caret into the composer, e.g. after "新任务". */
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
  onChange: (value: string) => void;
  onPermissionChange: (preset: PermissionPreset) => void;
  onOpenResearch: () => void;
  /** 跳过第一轮与汇总，直接用输入框里的这句话开一场正式辩论。 */
  onStartDebate: () => void;
  onNewConversation: () => void;
  onRemoveAttachment: (id: string) => void;
  onSubmit: () => void;
}) {
  const [menu, setMenu] = useState<'none' | 'permission' | 'models' | 'skills' | 'mention' | 'plus'>('none');
  const [mention, setMention] = useState<{ query: string; start: number; end: number } | null>(null);
  const mentionItems = (props.mentionOptions ?? []).filter(item =>
    !mention || `${item.label ?? ''} ${item.id} ${item.kind}`.toLowerCase().includes(mention.query.toLowerCase())
  );

  function changeText(input: HTMLTextAreaElement) {
    props.onChange(input.value);
    const end = input.selectionStart;
    const match = /(?:^|\s)@([^\s@]*)$/.exec(input.value.slice(0, end));
    if (match && props.mentionOptions) {
      setMention({ query: match[1], start: end - match[1].length - 1, end });
      setMenu('mention');
    } else if (menu === 'mention') {
      setMenu('none');
    }
  }

  function chooseMention(source: TurnSource) {
    if (!mention) return;
    const left = props.value.slice(0, mention.start);
    const right = props.value.slice(mention.end);
    props.onChange(left + right);
    props.onMentionChange({ kind: source.kind, id: source.id, label: source.label });
    setMenu('none');
    requestAnimationFrame(() => {
      props.inputRef?.current?.focus();
      props.inputRef?.current?.setSelectionRange(left.length, left.length);
    });
  }

  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (menu === 'none') return;
    function onDown(event: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setMenu('none');
    }
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [menu]);

  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (menu === 'mention' && props.mentionOptions && !event.nativeEvent.isComposing) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMenu('none');
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        const candidate = mentionItems.find(item => item.available !== false);
        if (candidate) {
          event.preventDefault();
          chooseMention(candidate);
          return;
        }
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      // Enter is always forwarded, even with an empty box: the shell answers
      // "write a goal first" instead of swallowing the keystroke.
      if (!props.disabled) props.onSubmit();
    }
  }

  const permission = PERMISSIONS.find(item => item.value === props.permission) ?? PERMISSIONS[1];
  /**
   * 模型胶囊说两件事：能不能选、现在选了几个。
   *
   * 「全部」和「已选 2/7」都写出来，是因为 `undefined`（默认全部）和空数组
   * （一个都不用）在配置里是两个意思，在界面上却只差一次点击——不写清楚，
   * 用户会以为自己取消了一个而其实取消了全部。
   */
  const cloudModels = props.models.cloud;
  /** 只算真有 Key 的成员：没 Key 的那些运行时也调不通，不该算进「全部」。 */
  const selectableModels = cloudModels.filter(item => item.hasKey).map(item => item.id);
  const chosenModels = props.models.selected ?? cloudModels.map(item => item.id);
  const cliItems = props.cliSources?.all ?? [];
  const enabledCli = cliItems.filter(item => item.enabled);

  /**
   * 当前档位不调用哪一类来源，就在弹层里直说。
   *
   * 档位不再因为勾选被自动改写（切「本地主导」不会再被改回「云端主导」），
   * 于是「勾了但这一档不会问」必须由文字讲清楚，否则用户会以为勾了就等于
   * 会被调用。切不切由用户决定，这里只解释现状。
   */
  const modeNow = props.plus.executionMode;
  const modeNote = modeNow === 'local'
    ? '当前是本地主导：这里勾选的云端模型和 CLI 都不会被调用（本地档只问本机模型）。要问它们，去「＋ · 模式」切到云端或混合。'
    : modeNow === 'web'
      ? '当前是网页主导：勾选的云端 API 模型不会被调用，CLI 会参与；要问云端模型请切到混合。'
      : modeNow === 'cloud'
        ? '当前是云端主导：本地模型不参与，CLI 会跟云端模型一起被问。'
        : '';

  return (
    <div className="composer" style={{ position: 'relative' }} ref={rootRef}>
      {props.followupTitle && (
        <div className="composer-scope">
          <span className="scope-label" title={props.followupTitle}>
            追问《{props.followupTitle}》
          </span>
          <button
            className="scope-new"
            type="button"
            onClick={props.onNewConversation}
            disabled={props.disabled}
            title="不接这一条，按新对话提问"
          >
            新对话
          </button>
        </div>
      )}

      {props.routing && (
        <div className="routing-preview">
          <span className="routing-label" title={props.routing.reason}>
            {props.routingByModel && props.routing.source !== 'user_selected'
              ? '发送后由云端/本地模型判定分流（分析或实施）'
              : <>
                  本次判为「{props.routing.label}」· {props.routing.reason}
                  {props.routing.source === 'user_selected' ? '（你指定的）' : ''}
                </>}
          </span>
          <span className="routing-actions">
            {([
              { id: null, label: '自动' },
              { id: 'analysis', label: '分析' },
              { id: 'plan', label: '计划' },
              { id: 'execution', label: '实施' }
            ] as const).map(item => (
              <button
                key={item.label}
                type="button"
                className={`routing-btn${props.taskKindOverride === item.id ? ' active' : ''}`}
                disabled={props.disabled}
                onClick={() => props.onTaskKindChange(item.id)}
                title={item.id === 'execution'
                  ? '交去生成执行计划，仍需审批才可能改文件'
                  : item.id === 'plan'
                    ? '只生成会话计划并停止，不建任务、不改文件'
                    : '按只读分析跑'}
              >
                {item.label}
              </button>
            ))}
          </span>
        </div>
      )}

      {/* 附件写在输入框上方：它们是这一问的一部分，不是框外的设置。
          正文不进界面——这里只显示文件名和体积，正文在发送那一刻由主进程读。 */}
      {props.attachments.length > 0 && (
        <div className="attach-row">
          {props.attachments.map(item => (
            <span className="attach-chip" key={item.id} title={item.path}>
              <span className="attach-name">{item.name}</span>
              <span className="attach-size">{describeBytes(item.bytes)}</span>
              <button
                type="button"
                className="attach-remove"
                aria-label={`去掉附件 ${item.name}`}
                disabled={props.disabled}
                onClick={() => props.onRemoveAttachment(item.id)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}

      {props.references && props.references.length > 0 && (
        <div className="composer-references">
          <span className="settings-muted">本轮引用：</span>
          {props.references.map((reference, index) => (
            <span className="reference-chip" title={reference.text.slice(0, 200)} key={`${reference.sourceMessageId ?? 'ref'}-${index}`}>
              {reference.sourceLabel} · {reference.text.length} 字
              <button
                type="button"
                aria-label="移除这条引用"
                title="移除这条引用"
                onClick={() => props.onRemoveReference?.(index)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}

      {props.mentionOptions && props.mentionedSource && (
        <div className="composer-references">
          <span className="reference-chip">
            @{props.mentionedSource.label ?? props.mentionedSource.id}
            <button type="button" aria-label="取消点名" disabled={props.disabled} onClick={() => props.onMentionChange(null)}>×</button>
          </span>
        </div>
      )}
      <textarea
        className="composer-input"
        rows={2}
        ref={props.inputRef}
        value={props.value}
        disabled={props.disabled}
        placeholder="问点什么，或说要改哪个文件"
        onChange={event => changeText(event.currentTarget)}
        onKeyDown={onKeyDown}
      />

      <div className="composer-bar">
        <div className="chips">
          {/* 「＋」放在最左：它是「往这一问里加东西」的入口，和右边那几个
              「这一问怎么跑」的胶囊不是一类，位置把这件事说清楚。 */}
          <button
            className={`chip-btn plus-btn${menu === 'plus' ? ' active' : ''}`}
            type="button"
            disabled={props.disabled}
            aria-label="添加文件、模式、专家、技能或连接器"
            aria-expanded={menu === 'plus'}
            title="往这一问里加东西：文件、模式、专家、技能、连接器"
            onClick={() => setMenu(menu === 'plus' ? 'none' : 'plus')}
          >
            <span className="plus-glyph" aria-hidden="true">＋</span>
          </button>

          {/* 工作区不在输入框里选：左边侧栏已经有一整层工作区，两处入口
              只会让人以为它们不是同一件事。这里只留「这一问怎么跑」。 */}
          <button
            className="chip-btn"
            type="button"
            disabled={props.disabled}
            onClick={() => setMenu(menu === 'permission' ? 'none' : 'permission')}
          >
            <span>◐</span>
            <span className="label">{permission.label}</span>
            <span className="caret">▾</span>
          </button>

          <button
            className={`chip-btn${menu === 'models' ? ' active' : ''}`}
            type="button"
            disabled={props.disabled}
            aria-expanded={menu === 'models'}
            onClick={() => setMenu(menu === 'models' ? 'none' : 'models')}
          >
            <span className="label">模型与 CLI</span>
            <span className="caret" aria-hidden="true">▾</span>
          </button>

          <button
            className="chip-btn"
            type="button"
            onClick={props.onOpenResearch}
            title={`研究设置：主导人、参辩模型与报告。下一条提问用「${props.researchLabel} / ${props.researchDetail}」`}
            aria-label={`研究设置（下一条：${props.researchLabel}）`}
          >
            <span>◎</span>
            <span className="label">研究设置</span>
            <span className="chip-dot" aria-hidden="true">·</span>
            <span className="chip-sub">{props.researchLabel}</span>
          </button>
        </div>

        <div className="chips">
          <ContextMeter state={props.contextState ?? null} />
          <span className="hint">Enter 发送</span>
          <button
            className="send"
            type="button"
            title="发送任务"
            disabled={props.disabled || !props.value.trim()}
            onClick={props.onSubmit}
          >
            {props.busy ? '·' : '↑'}
          </button>
        </div>
      </div>

      {menu === 'mention' && props.mentionOptions && !props.disabled && (
        <div className="popover model-popover" style={{ left: 12, bottom: 46 }} aria-label="@ 候选">
          <div className="model-popover-list">
            {mentionItems.length === 0 && <p className="model-popover-empty">没有匹配的来源</p>}
            {mentionItems.map(item => (
              <button type="button" className="popover-item" key={item.id} disabled={item.available === false}
                title={item.reason} onClick={() => chooseMention(item)}>
                <b>{item.label ?? item.id}</b>
                <small>{{ web: '网页', cli: 'CLI', cloud: '云端', local: '本地' }[item.kind]}{item.available === false ? ' · 不可用' : ''}</small>
              </button>
            ))}
          </div>
        </div>
      )}

      {menu === 'skills' && props.skills && (
        <div className="popover model-popover" style={{ left: 12, bottom: 46 }}>
          <div className="model-popover-head">
            <b>本次任务选用技能</b>
            <span className="settings-spacer" />
            <button
              type="button"
              className="btn ghost"
              onClick={() => props.skills?.onChange(props.skills.available.map(item => item.id))}
            >
              全选
            </button>
            <button
              type="button"
              className="btn ghost"
              onClick={() => props.skills?.onChange([])}
            >
              清空
            </button>
          </div>
          <p className="model-popover-foot">
            任务创建时冻结版本；技能升级不影响已创建的任务。项目级技能只列当前工程可用的。
          </p>
          {props.skills.available.length === 0 && (
            <p className="model-popover-empty">
              还没有可用技能。去「设置 → 专家与技能 → 导入的技能」导入 SKILL.md、技能包或指定版本的仓库内容。
            </p>
          )}
          <div className="model-popover-list">
            {props.skills.available.map(item => (
              <label className="model-option" key={item.id} title={item.projectRoot ?? item.id}>
                <input
                  type="checkbox"
                  checked={props.skills!.selected.includes(item.id)}
                  onChange={() => props.skills!.onChange(
                    props.skills!.selected.includes(item.id)
                      ? props.skills!.selected.filter(id => id !== item.id)
                      : [...props.skills!.selected, item.id]
                  )}
                />
                <span className="model-option-label">{item.name} · v{item.version}</span>
                <span className="model-option-note">{item.scope === 'project' ? '项目' : '用户'}</span>
              </label>
            ))}
          </div>
        </div>
      )}

      {menu === 'permission' && (
        <div className="popover" style={{ left: 12, bottom: 46 }}>
          {PERMISSIONS.map(item => (
            <button
              key={item.value}
              className={`popover-item ${item.value === props.permission ? 'active' : ''}`}
              type="button"
              onClick={() => {
                props.onPermissionChange(item.value);
                setMenu('none');
              }}
            >
              <b>{item.label}</b>
              <small>{item.desc}</small>
            </button>
          ))}
        </div>
      )}

      {menu === 'models' && (
        <div className="popover model-popover" style={{ left: 12, bottom: 46 }}>
          <div className="model-popover-head">
            <b>这一问用哪些云端模型</b>
            <span className="settings-spacer" />
            <button
              type="button"
              className="btn ghost"
              disabled={selectableModels.length === 0}
              onClick={() => props.models.onChange(selectableModels)}
            >
              全选
            </button>
            <button
              type="button"
              className="btn ghost"
              disabled={cloudModels.length === 0}
              onClick={() => props.models.onChange([])}
            >
              清空
            </button>
          </div>
          {modeNote && <p className="model-popover-foot">{modeNote}</p>}
          {cloudModels.length === 0 && (
            <p className="model-popover-empty">
              还没有可用的云端模型。去「设置 → 模型 → 云端 API 模型」贴一个 Key，
              模型清单会由网关自动读回来，不用手填名字。
            </p>
          )}
          <div className="model-popover-list">
            {cloudModels.map(item => {
              const checked = item.hasKey && chosenModels.includes(item.id);
              return (
                <label
                  key={item.id}
                  className={`model-option${item.hasKey ? '' : ' off'}`}
                  title={item.hasKey ? item.label : '这个服务的 Key 还没配'}
                >
                  <input
                    type="checkbox"
                    disabled={!item.hasKey}
                    checked={checked}
                    onChange={() => props.models.onChange(
                      chosenModels.includes(item.id)
                        ? chosenModels.filter(id => id !== item.id)
                        : [...chosenModels, item.id]
                    )}
                  />
                  <span className="model-option-label">{item.label}</span>
                  {!item.hasKey && <span className="model-option-note">未配置 Key</span>}
                </label>
              );
            })}
          </div>
          <p className="model-popover-foot">
            勾选只影响这一问和它的追问。一个都不勾 = 这一轮云端模型不参与推导，
            只剩本地模型和网页通道。
          </p>

          {/* CLI 来源（回答源三类之一）跟在模型下面：同一层级的来源放在同一个
              弹层里选，比拆两个胶囊更像一件事。语义和云端一样——undefined 是
              「开着的全部」，清空是一个都不问。 */}
          {props.cliSources && cliItems.length > 0 && (
            <div className="model-popover-cli">
              <div className="model-popover-cli-head">
                <b>CLI 来源</b>
                <span className="settings-spacer" />
                <button
                  type="button"
                  className="btn ghost"
                  disabled={enabledCli.length === 0}
                  onClick={() => props.cliSources!.onChange(enabledCli.map(item => item.id))}
                >
                  全选
                </button>
                <button
                  type="button"
                  className="btn ghost"
                  onClick={() => props.cliSources!.onChange([])}
                >
                  清空
                </button>
              </div>
              <div className="model-popover-list">
                {cliItems.map(item => {
                  const selected = props.cliSources!.selected;
                  const checked = item.enabled
                    && (selected === undefined || selected.includes(item.id));
                  const note = !item.enabled
                    ? '已在设置里关闭'
                    : !item.available
                      ? (item.reason ?? '当前不可用')
                      : undefined;
                  return (
                    <label
                      key={item.id}
                      className={`model-option${item.enabled ? '' : ' off'}`}
                      title={item.enabled ? item.label : '先去「设置 → 智能体」打开它'}
                    >
                      <input
                        type="checkbox"
                        disabled={!item.enabled}
                        checked={checked}
                        onChange={() => {
                          const base = selected === undefined
                            ? enabledCli.map(enabled => enabled.id)
                            : [...selected];
                          props.cliSources!.onChange(
                            base.includes(item.id)
                              ? base.filter(id => id !== item.id)
                              : [...base, item.id]
                          );
                        }}
                      />
                      <span className="model-option-label">{item.label}</span>
                      {note && <span className="model-option-note">{note}</span>}
                    </label>
                  );
                })}
              </div>
              <p className="model-popover-foot">
                CLI 跟网页一样在第一轮被问（原话逐字发过去）。归属上算云端一类：
                网页 / 混合 / 云端主导都会问它，也能当主导、辩手；本地主导不问 CLI。
              </p>
            </div>
          )}
        </div>
      )}

      {menu === 'plus' && (
        <PlusMenu
          {...props.plus}
          attachedPaths={props.attachments.map(item => item.path)}
          busy={props.plus.busy || props.disabled}
          onClose={() => setMenu('none')}
          onChooseSkills={props.skills ? () => setMenu('skills') : undefined}
        />
      )}
    </div>
  );
}
