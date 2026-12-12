import React from 'react';
import type { AgentTask, Identity } from '../../../shared/contracts';
import type { Conversation } from '../../../shared/conversation';
import type {
  WorkspaceEntry,
  WorkspaceFolder,
  WorkspaceFolderItemKind,
  WorkspaceFolderState
} from '../../../shared/workspace';
import { groupByWorkspace, sameWorkspaceRoot, WORKSPACE_FOLDER_UNFILED } from '../../../shared/workspace';
import { goalVersionLabel, groupTasksByGoal, type GoalViewTask } from '../../../shared/goal-view';
import {
  ICON_CHEVRON_RIGHT_PATHS,
  ICON_FOLDER_PATHS,
  ICON_GAUGE_PATHS,
  ICON_GEAR_PATHS,
  ICON_MORE_FILL_PATHS,
  ICON_PLUS_PATHS,
  ICON_SEARCH_PATHS,
  ICON_TARGET_PATHS,
  ICON_UNFOLD_PATHS
} from '../../../shared/icons';
import { Glyph } from './Glyph';

/** 一个工作区行下面可能挂两种东西：会话，或没有会话的老任务。 */
type SidebarRow = {
  id: string;
  title: string;
  updatedAt: number;
  status: string;
  /** 会话关联的任务；没有关联任务的会话不填。 */
  taskId?: string;
  workspaceId?: string;
  workspaceRoot?: string;
  /** 任务上记了目标才带上，供「按目标」分组用；没记就是没记，不猜。 */
  goalId?: string;
  goalVersion?: number;
  goalText?: string;
} & (
  | { kind: 'conversation' }
  | { kind: 'task' }
);

/** 侧栏行 + 目标字段 = 目标投影的输入；taskId 与 id 同值，只为满足投影口径。 */
type GoalRow = SidebarRow & GoalViewTask;

/** 从任务上取分组字段：goalId 有才有组，版本与目标正文缺就不填。 */
function goalFields(task: AgentTask | undefined): Partial<SidebarRow> {
  if (!task) return {};
  const goalId = task.goalId ?? task.goalContract?.goalId;
  if (!goalId) return {};
  return {
    goalId,
    ...(typeof task.goalVersion === 'number' ? { goalVersion: task.goalVersion } : {}),
    ...(task.goalContract?.originalRequest ? { goalText: task.goalContract.originalRequest } : {})
  };
}


function relTime(ts: number): string {
  const diff = Date.now() - ts;
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天`;
  return `${Math.floor(days / 30)} 个月`;
}

export function TaskSidebar(props: {
  /** 用户维护的工作区清单。没有工作区时会话落在「未分组」。 */
  workspaces: WorkspaceEntry[];
  activeWorkspaceId: string;
  onSelectWorkspace: (workspaceId: string) => void;
  onAddWorkspace: () => void;
  /** 返回空串表示成功；非空是给人看的原因，显示在重命名输入框下面。 */
  onRenameWorkspace: (workspaceId: string, name: string) => Promise<string>;
  onRemoveWorkspace: (workspaceId: string) => Promise<string>;
  /** 工作区内的逻辑目录；只做归类，不创建磁盘目录。 */
  workspaceFolders: WorkspaceFolderState;
  activeFolderId: string;
  onSelectFolder: (folderId: string) => void;
  onCreateFolder: (workspaceId: string, name: string) => Promise<string>;
  onRenameFolder: (folderId: string, name: string) => Promise<string>;
  onRemoveFolder: (folderId: string) => Promise<string>;
  onAssignFolder: (
    kind: WorkspaceFolderItemKind,
    itemId: string,
    folderId: string | null
  ) => Promise<string>;
  tasks: AgentTask[];
  activeId: string | null;
  onSelect: (taskId: string) => void;
  onDelete: (taskId: string) => void;
  onNew: () => void;
  conversations: Conversation[];
  activeConversationId: string | null;
  onSelectConversation: (conversationId: string) => void;
  onDeleteConversation: (conversationId: string) => void;
  identity: Identity | null;
  onOpenSettings: () => void;
  onOpenDiagnostics: () => void;
}) {
  const [searchOpen, setSearchOpen] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [collapsed, setCollapsed] = React.useState<Set<string>>(new Set());
  /**
   * M1-2：目标聚合开关。默认开——同一目标下的多条任务挤在一起按时间排，
   * 看不出哪几条属于同一件事。关掉就回到原来的平铺，出问题时可以立刻退回。
   */
  const [groupByGoal, setGroupByGoal] = React.useState(true);

  const [rowMenu, setRowMenu] = React.useState<string | null>(null);
  const [renaming, setRenaming] = React.useState<string | null>(null);
  const [renameDraft, setRenameDraft] = React.useState('');
  const [renameError, setRenameError] = React.useState('');
  const [folderMenu, setFolderMenu] = React.useState<string | null>(null);
  const [folderRenaming, setFolderRenaming] = React.useState<string | null>(null);
  const [folderRenameDraft, setFolderRenameDraft] = React.useState('');
  const [folderRenameError, setFolderRenameError] = React.useState('');
  const [folderCreateFor, setFolderCreateFor] = React.useState<string | null>(null);
  const [folderCreateDraft, setFolderCreateDraft] = React.useState('');
  const [folderCreateError, setFolderCreateError] = React.useState('');
  const [assignMenu, setAssignMenu] = React.useState<string | null>(null);
  const [assignError, setAssignError] = React.useState('');

  // 点空白处收起菜单。不用 `onBlur`：重命名输入框在菜单外面，失焦会把刚
  // 打开的面板关掉，用户还没点「保存」就没了。
  React.useEffect(() => {
    if (!rowMenu && !folderMenu && !assignMenu) return;
    const close = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest(
        '.ws-row, .ws-menu, .folder-row, .folder-menu, .folder-rename, .folder-create, .task-folder, .task-folder-menu'
      )) return;
      setRowMenu(null);
      setFolderMenu(null);
      setAssignMenu(null);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [rowMenu, folderMenu, assignMenu]);

  /**
   * 列表里到底有什么。
   *
   * 只有一个统一入口：所有会话都列出来，不再按旧 workspaceMode 过滤；任务只收
   * 「没有对应会话」的那些——有会话的任务已经从会话那行进得去，再列一遍就是
   * 同一件事两个入口。
   */
  const rows = React.useMemo<SidebarRow[]>(() => {
    const visibleConversations = props.conversations;
    const linkedTaskIds = new Set(
      props.conversations.map(item => item.taskId).filter((id): id is string => Boolean(id))
    );
    const taskById = new Map(props.tasks.map(task => [task.taskId, task]));
    const workspaceIdForRoot = (root?: string): string =>
      root
        ? props.workspaces.find(workspace => sameWorkspaceRoot(workspace.root, root))?.workspaceId ?? ''
        : '';
    const conversationRows: SidebarRow[] = visibleConversations.map(item => ({
      kind: 'conversation',
      id: item.conversationId,
      title: item.title,
      updatedAt: item.updatedAt,
      status: item.status,
      // 会话挂在它绑定的那条任务的目标上；没绑任务，或任务没记目标，就留在「未绑定目标」。
      ...goalFields(item.taskId ? taskById.get(item.taskId) : undefined),
      ...(item.taskId ? { taskId: item.taskId } : {}),
      ...(item.workspaceId || item.workspaceRoot
        ? { workspaceId: item.workspaceId || workspaceIdForRoot(item.workspaceRoot) }
        : {}),
      ...(item.workspaceRoot ? { workspaceRoot: item.workspaceRoot } : {})
    }));
    const taskRows: SidebarRow[] = props.tasks
      .filter(task => !linkedTaskIds.has(task.taskId))
      .map(task => ({
        kind: 'task',
        id: task.taskId,
        title: task.title,
        updatedAt: task.updatedAt,
        status: task.status,
        ...goalFields(task),
        ...(task.workspaceRoot ? { workspaceId: workspaceIdForRoot(task.workspaceRoot) } : {}),
        ...(task.workspaceRoot ? { workspaceRoot: task.workspaceRoot } : {})
      }));
    return [...conversationRows, ...taskRows];
  }, [props.conversations, props.tasks, props.workspaces]);


  const filteredRows = React.useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return rows;
    return rows.filter(row => row.title.toLowerCase().includes(needle));
  }, [rows, query]);

  const folderById = React.useMemo(
    () => new Map(props.workspaceFolders.folders.map(folder => [folder.folderId, folder])),
    [props.workspaceFolders.folders]
  );
  const foldersByWorkspace = React.useMemo(() => {
    const map = new Map<string, WorkspaceFolder[]>();
    for (const folder of props.workspaceFolders.folders) {
      const list = map.get(folder.workspaceId) ?? [];
      list.push(folder);
      map.set(folder.workspaceId, list);
    }
    return map;
  }, [props.workspaceFolders.folders]);
  const assignmentByKey = React.useMemo(
    () => new Map(
      props.workspaceFolders.assignments.map(item => [`${item.kind}:${item.itemId}`, item.folderId] as const)
    ),
    [props.workspaceFolders.assignments]
  );

  const groups = React.useMemo(
    () => groupByWorkspace(filteredRows, props.workspaces),
    [filteredRows, props.workspaces]
  );
  /** 搜索时把空工作区藏起来：结果为空还留一排空文件夹，是在占地方。 */
  const visibleGroups = query.trim() ? groups.filter(group => group.items.length > 0) : groups;
  const realWorkspaceCount = props.workspaces.length;
  const allCollapsed = visibleGroups.length > 0 && visibleGroups.every(group => collapsed.has(group.workspaceId));

  function toggleGroup(workspaceId: string) {
    setCollapsed(prev => {
      const next = new Set(prev);
      if (next.has(workspaceId)) next.delete(workspaceId);
      else next.add(workspaceId);
      return next;
    });
  }

  function toggleAll() {
    if (allCollapsed) setCollapsed(new Set());
    else setCollapsed(new Set(visibleGroups.map(group => group.workspaceId)));
  }

  function rowKey(row: SidebarRow): string {
    return `${row.kind}:${row.id}`;
  }

  /**
   * 一条会话/任务实际显示在哪个目录。
   *
   * 会话和它关联的任务是同一件事：任一边有归属都算，优先会话自己的记录。
   * 这样从工程任务返回侧栏时，不会因为行类型不同而看起来「归类丢了」。
   */
  function folderIdForRow(row: SidebarRow): string {
    const direct = assignmentByKey.get(`${row.kind}:${row.id}`);
    if (direct) return direct;
    if (row.kind === 'conversation' && row.taskId) {
      return assignmentByKey.get(`task:${row.taskId}`) ?? '';
    }
    return '';
  }

  function countInFolder(items: SidebarRow[], folderId: string): number {
    return items.filter(row => folderIdForRow(row) === folderId).length;
  }

  function countUnfiled(items: SidebarRow[]): number {
    return items.filter(row => !folderIdForRow(row)).length;
  }

  function beginRename(workspace: WorkspaceEntry) {
    setRowMenu(null);
    setRenaming(workspace.workspaceId);
    setRenameDraft(workspace.name);
    setRenameError('');
  }

  async function commitRename() {
    if (!renaming) return;
    const error = await props.onRenameWorkspace(renaming, renameDraft);
    if (error) {
      setRenameError(error);
      return;
    }
    setRenaming(null);
    setRenameDraft('');
    setRenameError('');
  }

  async function removeWorkspace(workspace: WorkspaceEntry) {
    setRowMenu(null);
    const error = await props.onRemoveWorkspace(workspace.workspaceId);
    if (error) setRenameError(error);
  }

  function beginCreateFolder(workspaceId: string) {
    setRowMenu(null);
    setFolderCreateFor(workspaceId);
    setFolderCreateDraft('');
    setFolderCreateError('');
    setCollapsed(prev => {
      const next = new Set(prev);
      next.delete(workspaceId);
      return next;
    });
  }

  async function commitCreateFolder() {
    if (!folderCreateFor) return;
    const error = await props.onCreateFolder(folderCreateFor, folderCreateDraft);
    if (error) {
      setFolderCreateError(error);
      return;
    }
    setFolderCreateFor(null);
    setFolderCreateDraft('');
    setFolderCreateError('');
  }

  function beginFolderRename(folder: WorkspaceFolder) {
    setFolderMenu(null);
    setFolderRenaming(folder.folderId);
    setFolderRenameDraft(folder.name);
    setFolderRenameError('');
  }

  async function commitFolderRename() {
    if (!folderRenaming) return;
    const error = await props.onRenameFolder(folderRenaming, folderRenameDraft);
    if (error) {
      setFolderRenameError(error);
      return;
    }
    setFolderRenaming(null);
    setFolderRenameDraft('');
    setFolderRenameError('');
  }

  async function removeFolder(folder: WorkspaceFolder) {
    setFolderMenu(null);
    const error = await props.onRemoveFolder(folder.folderId);
    if (error) setFolderRenameError(error);
  }

  async function assignRow(row: SidebarRow, folderId: string | null) {
    const error = await props.onAssignFolder(row.kind, row.id, folderId);
    if (error) {
      setAssignError(error);
      return;
    }
    setAssignMenu(null);
    setAssignError('');
  }

  function renderRow(row: SidebarRow) {
    const key = rowKey(row);
    const assignedFolderId = folderIdForRow(row);
    const assignedFolder = folderById.get(assignedFolderId);
    const workspaceId = row.workspaceId ?? '';
    const rowFolders = foldersByWorkspace.get(workspaceId) ?? [];
    return (
      <div
        key={key}
        data-sidebar-id={row.id}
        data-sidebar-kind={row.kind}
        className={`task-item${
          (row.kind === 'conversation' && props.activeConversationId === row.id) ||
          (row.kind === 'task' && props.activeId === row.id)
            ? ' active'
            : ''
        }`}
        onClick={() =>
          row.kind === 'conversation'
            ? props.onSelectConversation(row.id)
            : props.onSelect(row.id)
        }
        title={row.title}
      >
        <span className={`task-dot s-${row.status}`} />
        <span className="task-title">{row.title}</span>
        <span className="task-time">{relTime(row.updatedAt)}</span>
        <button
          className="task-delete"
          title={
            row.kind === 'conversation'
              ? '删除这条对话记录'
              : '删除本地任务记录（不会删除工作区文件）'
          }
          onPointerDown={event => event.stopPropagation()}
          onClick={event => {
            event.stopPropagation();
            if (row.kind === 'conversation') props.onDeleteConversation(row.id);
            else props.onDelete(row.id);
          }}
        >
          删除
        </button>
        <button
          className={`task-folder${assignedFolder ? ' on' : ''}`}
          type="button"
          title={assignedFolder
            ? `已归入「${assignedFolder.name}」；点击更改`
            : '归入一个目录（只改侧栏归类，不移动文件）'}
          aria-label={assignedFolder ? `已归入目录 ${assignedFolder.name}` : '归入目录'}
          onPointerDown={event => event.stopPropagation()}
          onClick={event => {
            event.stopPropagation();
            setAssignError('');
            setAssignMenu(current => current === key ? null : key);
          }}
        >
          <Glyph paths={ICON_FOLDER_PATHS} size={12} />
        </button>
        {assignMenu === key && (
          <div
            className="side-menu task-folder-menu"
            role="menu"
            onPointerDown={event => event.stopPropagation()}
            onClick={event => event.stopPropagation()}
          >
            <p className="side-menu-heading">归入目录</p>
            {rowFolders.length === 0 && (
              <p className="side-menu-note">这个工作区还没有目录。</p>
            )}
            {rowFolders.map(folder => (
              <button
                className={`side-menu-item${assignedFolderId === folder.folderId ? ' selected' : ''}`}
                type="button"
                role="menuitem"
                key={folder.folderId}
                onClick={() => void assignRow(row, folder.folderId)}
              >
                <span className="menu-folder-dot" aria-hidden="true" />
                <span className="menu-item-label">{folder.name}</span>
                {assignedFolderId === folder.folderId && <span className="menu-check">✓</span>}
              </button>
            ))}
            {assignedFolderId && (
              <button
                className="side-menu-item danger"
                type="button"
                role="menuitem"
                onClick={() => void assignRow(row, null)}
              >
                移出目录
              </button>
            )}
            {workspaceId && (
              <button
                className="side-menu-item"
                type="button"
                role="menuitem"
                onClick={() => {
                  setAssignMenu(null);
                  beginCreateFolder(workspaceId);
                }}
              >
                ＋ 新建目录…
              </button>
            )}
            {assignError && <p className="ws-error">{assignError}</p>}
            <p className="side-menu-note">只改侧栏归类；会话、任务和文件都不动。</p>
          </div>
        )}
      </div>
    );
  }

  /** 平铺还是按目标分组，只看这一处；关掉开关就回到原来的时间序列表。 */
  function renderRows(items: SidebarRow[]) {
    if (!groupByGoal) return items.map(renderRow);
    const goalRows: GoalRow[] = items.map(row => ({ ...row, taskId: row.id }));
    return groupTasksByGoal(goalRows).map(goal => {
      const hasHead = goal.items.length > 1;
      return (
        <div
          className={`goal-group${hasHead ? ' has-head' : ''}`}
          key={goal.goalId ?? '__unbound__'}
        >
          {hasHead && (
            <div className="goal-head">
              <span className="goal-name" title={goal.unbound ? '这些任务建时还没写目标' : goal.label}>
                {goal.label}
              </span>
              {goalVersionLabel(goal) && <span className="goal-ver">{goalVersionLabel(goal)}</span>}
              <span className="goal-count">{goal.items.length}</span>
            </div>
          )}
          {goal.items.map(renderRow)}
        </div>
      );
    });
  }

  return (
    <aside className="sidebar">
      <div className="sidebar-top">
        <span className="brand-mini">
          <span className="brand-mark">◈</span>
          ThinkFusion
        </span>
      </div>

      <button className="new-task" onClick={props.onNew}>
        <Glyph paths={ICON_PLUS_PATHS} size={14} />
        新对话
      </button>

      <div className="side-section">
        <span className="side-section-title">
          工作区
          <span className="side-count">{realWorkspaceCount}</span>
        </span>
        <span className="actions" role="toolbar" aria-label="工作区操作">
          <button
            className={`side-icon${searchOpen ? ' on' : ''}`}
            type="button"
            title="搜索会话"
            aria-label="搜索会话"
            onClick={() => {
              setSearchOpen(open => !open);
              if (searchOpen) setQuery('');
            }}
          >
            <Glyph paths={ICON_SEARCH_PATHS} size={14} />
          </button>
          <button
            className="side-icon"
            type="button"
            title={allCollapsed ? '全部展开' : '全部收起'}
            aria-label={allCollapsed ? '全部展开' : '全部收起'}
            onClick={toggleAll}
          >
            <Glyph paths={ICON_UNFOLD_PATHS} size={14} />
          </button>
          <button
            className={`side-icon${groupByGoal ? ' on' : ''}`}
            type="button"
            aria-pressed={groupByGoal}
            title={groupByGoal ? '已按目标分组，点击改回按时间平铺' : '点击把同一目标下的任务归到一组'}
            aria-label="按目标分组"
            onClick={() => setGroupByGoal(value => !value)}
          >
            <Glyph paths={ICON_TARGET_PATHS} size={14} />
          </button>

          <button
            className="side-icon"
            type="button"
            title="添加工作区"
            aria-label="添加工作区"
            onClick={props.onAddWorkspace}
          >
            <Glyph paths={ICON_PLUS_PATHS} size={14} />
          </button>
        </span>
      </div>

      {searchOpen && (
        <input
          className="workspace-search"
          value={query}
          autoFocus
          placeholder="搜索会话"
          aria-label="搜索会话"
          onChange={event => setQuery(event.target.value)}
        />
      )}

      <div className="task-scroll">
        {visibleGroups.map(group => {
          const isCollapsed = collapsed.has(group.workspaceId);
          const workspace = props.workspaces.find(item => item.workspaceId === group.workspaceId) ?? null;
          const isRenaming = workspace !== null && renaming === workspace.workspaceId;
          const isActiveGroup = group.workspaceId === props.activeWorkspaceId;
          const groupFolders = workspace ? foldersByWorkspace.get(workspace.workspaceId) ?? [] : [];
          const folderFilter = isActiveGroup ? props.activeFolderId : '';
          const visibleItems = !folderFilter
            ? group.items
            : group.items.filter(row => folderFilter === WORKSPACE_FOLDER_UNFILED
              ? !folderIdForRow(row)
              : folderIdForRow(row) === folderFilter);
          const unfiledCount = countUnfiled(group.items);
          const isCreatingFolder = workspace !== null && folderCreateFor === workspace.workspaceId;
          return (
            <div className="ws-group" key={group.workspaceId || '__loose__'}>
              <div
                className={`ws-row${group.workspaceId === props.activeWorkspaceId ? ' active' : ''}`}
                onClick={() => {
                  if (group.workspaceId) {
                    props.onSelectWorkspace(group.workspaceId);
                    if (isActiveGroup && folderFilter) {
                      setCollapsed(prev => {
                        const next = new Set(prev);
                        next.delete(group.workspaceId);
                        return next;
                      });
                      return;
                    }
                  }
                  toggleGroup(group.workspaceId);
                }}
                title={group.root || undefined}
              >
                <span className={`ws-caret${isCollapsed ? '' : ' open'}`} aria-hidden="true">
                  <Glyph paths={ICON_CHEVRON_RIGHT_PATHS} size={11} />
                </span>
                <span className="ws-folder" aria-hidden="true">
                  <Glyph paths={ICON_FOLDER_PATHS} size={13} />
                </span>
                <span className="ws-name">{group.name}</span>
                <span className="ws-count">{group.items.length}</span>
                {workspace && (
                  <button
                    className="ws-more"
                    type="button"
                    aria-label="工作区菜单"
                    title="新建目录、重命名或移除这个工作区"
                    onClick={event => {
                      event.stopPropagation();
                      setRowMenu(current => (current === workspace.workspaceId ? null : workspace.workspaceId));
                    }}
                  >
                    <Glyph paths={[]} filled={ICON_MORE_FILL_PATHS} size={13} />
                  </button>
                )}
                {workspace && rowMenu === workspace.workspaceId && (
                  <div className="side-menu ws-menu" role="menu">
                    <button
                      className="side-menu-item"
                      type="button"
                      role="menuitem"
                      onClick={event => {
                        event.stopPropagation();
                        beginCreateFolder(workspace.workspaceId);
                      }}
                    >
                      ＋ 新建目录…
                    </button>
                    <button
                      className="side-menu-item"
                      type="button"
                      role="menuitem"
                      onClick={event => {
                        event.stopPropagation();
                        beginRename(workspace);
                      }}
                    >
                      重命名
                    </button>
                    <button
                      className="side-menu-item danger"
                      type="button"
                      role="menuitem"
                      onClick={event => {
                        event.stopPropagation();
                        void removeWorkspace(workspace);
                      }}
                    >
                      移除工作区
                    </button>
                    <p className="side-menu-note">目录只做侧栏归类；移除工作区不会删会话与文件。</p>
                  </div>
                )}
              </div>

              {isRenaming && workspace && (
                <div className="ws-rename">
                  <input
                    value={renameDraft}
                    autoFocus
                    aria-label="工作区名字"
                    onChange={event => {
                      setRenameDraft(event.target.value);
                      if (renameError) setRenameError('');
                    }}
                    onKeyDown={event => {
                      if (event.key === 'Enter') void commitRename();
                      if (event.key === 'Escape') {
                        setRenaming(null);
                        setRenameError('');
                      }
                    }}
                  />
                  <button className="btn ghost" type="button" onClick={() => void commitRename()}>保存</button>
                  <button
                    className="btn ghost"
                    type="button"
                    onClick={() => {
                      setRenaming(null);
                      setRenameError('');
                    }}
                  >
                    取消
                  </button>
                  {renameError && <p className="ws-error">{renameError}</p>}
                </div>
              )}

              {!isCollapsed && workspace && (groupFolders.length > 0 || isCreatingFolder) && (
                <div className="ws-folder-list" aria-label={`${group.name} 的逻辑目录`}>
                  {groupFolders.length > 0 && (
                    <>
                      {groupFolders.map(folder => (
                        <React.Fragment key={folder.folderId}>
                          <div
                            className={`folder-row${isActiveGroup && folderFilter === folder.folderId ? ' active' : ''}`}
                            onClick={() => {
                              props.onSelectWorkspace(group.workspaceId);
                              props.onSelectFolder(folder.folderId);
                            }}
                            title={`只看「${folder.name}」；只改侧栏归类，不移动文件`}
                          >
                            <span className="folder-icon" aria-hidden="true">
                              <Glyph paths={ICON_FOLDER_PATHS} size={12} />
                            </span>
                            <span className="folder-name">{folder.name}</span>
                            <span className="folder-count">{countInFolder(group.items, folder.folderId)}</span>
                            <button
                              className="folder-more"
                              type="button"
                              aria-label={`目录 ${folder.name} 的菜单`}
                              title="重命名或删除这个目录"
                              onClick={event => {
                                event.stopPropagation();
                                setFolderMenu(current => current === folder.folderId ? null : folder.folderId);
                              }}
                            >
                              <Glyph paths={[]} filled={ICON_MORE_FILL_PATHS} size={12} />
                            </button>
                            {folderMenu === folder.folderId && (
                              <div
                                className="side-menu folder-menu"
                                role="menu"
                                onClick={event => event.stopPropagation()}
                              >
                                <button
                                  className="side-menu-item"
                                  type="button"
                                  role="menuitem"
                                  onClick={() => beginFolderRename(folder)}
                                >
                                  重命名
                                </button>
                                <button
                                  className="side-menu-item danger"
                                  type="button"
                                  role="menuitem"
                                  onClick={() => void removeFolder(folder)}
                                >
                                  删除目录
                                </button>
                                <p className="side-menu-note">删除只取消归类，会话、任务和文件都不删。</p>
                              </div>
                            )}
                          </div>
                          {folderRenaming === folder.folderId && (
                            <div className="folder-rename">
                              <input
                                value={folderRenameDraft}
                                autoFocus
                                aria-label="目录名字"
                                onChange={event => {
                                  setFolderRenameDraft(event.target.value);
                                  if (folderRenameError) setFolderRenameError('');
                                }}
                                onKeyDown={event => {
                                  if (event.key === 'Enter') void commitFolderRename();
                                  if (event.key === 'Escape') {
                                    setFolderRenaming(null);
                                    setFolderRenameError('');
                                  }
                                }}
                              />
                              <button className="btn ghost" type="button" onClick={() => void commitFolderRename()}>
                                保存
                              </button>
                              <button
                                className="btn ghost"
                                type="button"
                                onClick={() => {
                                  setFolderRenaming(null);
                                  setFolderRenameError('');
                                }}
                              >
                                取消
                              </button>
                              {folderRenameError && <p className="ws-error">{folderRenameError}</p>}
                            </div>
                          )}
                        </React.Fragment>
                      ))}
                      {(unfiledCount > 0 || folderFilter === WORKSPACE_FOLDER_UNFILED) && (
                        <div
                          className={`folder-row folder-unfiled${
                            isActiveGroup && folderFilter === WORKSPACE_FOLDER_UNFILED ? ' active' : ''
                          }`}
                          onClick={() => {
                            props.onSelectWorkspace(group.workspaceId);
                            props.onSelectFolder(WORKSPACE_FOLDER_UNFILED);
                          }}
                          title="只看还没有归入目录的会话"
                        >
                          <span className="folder-icon" aria-hidden="true">
                            <span className="folder-dot" />
                          </span>
                          <span className="folder-name">未归类</span>
                          <span className="folder-count">{unfiledCount}</span>
                        </div>
                      )}
                    </>
                  )}

                  {isCreatingFolder && (
                    <div className="folder-create">
                      <input
                        value={folderCreateDraft}
                        autoFocus
                        aria-label="新目录名字"
                        placeholder="目录名，例如：发票自动化"
                        onChange={event => {
                          setFolderCreateDraft(event.target.value);
                          if (folderCreateError) setFolderCreateError('');
                        }}
                        onKeyDown={event => {
                          if (event.key === 'Enter') void commitCreateFolder();
                          if (event.key === 'Escape') {
                            setFolderCreateFor(null);
                            setFolderCreateError('');
                          }
                        }}
                      />
                      <button className="btn ghost" type="button" onClick={() => void commitCreateFolder()}>
                        创建
                      </button>
                      <button
                        className="btn ghost"
                        type="button"
                        onClick={() => {
                          setFolderCreateFor(null);
                          setFolderCreateError('');
                        }}
                      >
                        取消
                      </button>
                      {folderCreateError && <p className="ws-error">{folderCreateError}</p>}
                      <p className="folder-hint">只做会话归类，不会在磁盘上创建同名文件夹。</p>
                    </div>
                  )}
                </div>
              )}

              {!isCollapsed && (
                <div className="ws-rows">
                  {renderRows(visibleItems)}
                  {visibleItems.length === 0 && (
                    <p className="ws-empty">
                      {query.trim()
                        ? '这个目录里没有匹配的会话'
                        : folderFilter === WORKSPACE_FOLDER_UNFILED
                          ? '没有未归类的会话'
                          : folderFilter
                            ? '这个目录还没有会话；在这里新建对话会自动归入'
                            : '暂无会话，下一问会归到这里'}
                    </p>
                  )}
                </div>
              )}

            </div>
          );
        })}

        {visibleGroups.length === 0 && (
          <p className="empty">
            {query.trim()
              ? '没有匹配的会话。'
              : '还没有内容。直接提一个问题就能开始。'}
          </p>
        )}
      </div>

      {/* The account row.
          Not a login: there is no account. It is a name the person chose, and
          saying so is more useful than the "本地工作区" label it replaced — that
          line named a folder while looking like a profile. The two buttons are
          the two things a person reaches for from the bottom of a sidebar: how
          the pages are doing, and where the settings are.
          It used to show the operating system's user name. It no longer does,
          and the tooltip no longer shows the machine's name: neither is
          something this app was given. */}
      <div className="side-foot">
        <span className="side-foot-avatar" aria-hidden="true">
          {props.identity?.initial ?? '·'}
        </span>
        <span className="side-foot-name" title={props.identity?.device ?? ''}>
          {props.identity?.name ?? '本机用户'}
        </span>
        <span className="side-foot-actions">
          <button
            className="side-foot-btn"
            type="button"
            onClick={props.onOpenDiagnostics}
            aria-label="页面诊断"
            title="页面诊断：看内嵌页面的真实状态"
          >
            <Glyph paths={ICON_GAUGE_PATHS} />
          </button>
          <button
            className="side-foot-btn"
            type="button"
            onClick={props.onOpenSettings}
            aria-label="设置"
            title="设置：模型、网址、权限"
          >
            <Glyph paths={ICON_GEAR_PATHS} />
          </button>
        </span>
      </div>
    </aside>
  );
}
