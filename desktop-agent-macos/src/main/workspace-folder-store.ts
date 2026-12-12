/**
 * 工作区内的逻辑目录。
 *
 * 这不是磁盘目录：它只给会话/任务多一层用户自己的归类，用来快速找回某个目标
 * 下的记录。工程读写仍按会话/任务自己的 `workspaceRoot` 走，本文件不创建、
 * 不移动、也不授权任何路径。
 *
 * 单独落在 `userData/workspace-folders.json`：目录定义和归属是纯界面组织信息，
 * 坏了最多退回平铺列表，不能连带会话、任务或工作区文件一起失效。
 */

import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { writeFileAtomic } from './atomic-write';
import {
  normalizeWorkspaceFolderName,
  normalizeWorkspaceFolderState,
  type WorkspaceFolder,
  type WorkspaceFolderAssignment,
  type WorkspaceFolderItemKind,
  type WorkspaceFolderState
} from '../shared/workspace';

export class WorkspaceFolderStore {
  private state: WorkspaceFolderState = { folders: [], assignments: [] };

  constructor(
    private readonly file: string,
    private readonly workspaceExists: (workspaceId: string) => boolean
  ) {
    try {
      this.state = normalizeWorkspaceFolderState(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch {
      this.state = { folders: [], assignments: [] };
    }
  }

  get(): WorkspaceFolderState {
    return {
      folders: this.state.folders.map(folder => ({ ...folder })),
      assignments: this.state.assignments.map(assignment => ({ ...assignment }))
    };
  }

  add(workspaceId: string, rawName: string): WorkspaceFolder {
    if (!this.workspaceExists(workspaceId)) throw new Error('这个工作区已经不在了。');
    const name = normalizeWorkspaceFolderName(rawName);
    if (!name) throw new Error('目录名字不能是空的。');
    if (this.state.folders.some(folder => folder.workspaceId === workspaceId && folder.name === name)) {
      throw new Error('这个工作区已有同名目录。');
    }
    const now = Date.now();
    const folder: WorkspaceFolder = {
      folderId: randomUUID(),
      workspaceId,
      name,
      createdAt: now,
      updatedAt: now
    };
    this.state.folders.push(folder);
    this.persist();
    return { ...folder };
  }

  rename(folderId: string, rawName: string): WorkspaceFolder {
    const folder = this.state.folders.find(item => item.folderId === folderId);
    if (!folder) throw new Error('这个目录已经不在了。');
    const name = normalizeWorkspaceFolderName(rawName);
    if (!name) throw new Error('目录名字不能是空的。');
    if (name === folder.name) return { ...folder };
    if (this.state.folders.some(item =>
      item.folderId !== folderId && item.workspaceId === folder.workspaceId && item.name === name
    )) {
      throw new Error('这个工作区已有同名目录。');
    }
    folder.name = name;
    folder.updatedAt = Date.now();
    this.persist();
    return { ...folder };
  }

  remove(folderId: string): { folder: WorkspaceFolder; cleared: number } {
    const index = this.state.folders.findIndex(item => item.folderId === folderId);
    if (index < 0) throw new Error('这个目录已经不在了。');
    const [folder] = this.state.folders.splice(index, 1);
    const before = this.state.assignments.length;
    this.state.assignments = this.state.assignments.filter(item => item.folderId !== folderId);
    this.persist();
    return { folder: { ...folder }, cleared: before - this.state.assignments.length };
  }

  assign(kind: WorkspaceFolderItemKind, itemId: string, folderId: string): WorkspaceFolderAssignment {
    if (!itemId.trim()) throw new Error('缺少要归类的会话或任务。');
    const folder = this.state.folders.find(item => item.folderId === folderId);
    if (!folder) throw new Error('这个目录已经不在了。');
    const assignment: WorkspaceFolderAssignment = { kind, itemId, folderId };
    const index = this.state.assignments.findIndex(item => item.kind === kind && item.itemId === itemId);
    if (index >= 0) this.state.assignments[index] = assignment;
    else this.state.assignments.push(assignment);
    this.persist();
    return { ...assignment };
  }

  unassign(kind: WorkspaceFolderItemKind, itemId: string): boolean {
    const before = this.state.assignments.length;
    this.state.assignments = this.state.assignments.filter(item => !(item.kind === kind && item.itemId === itemId));
    if (this.state.assignments.length === before) return false;
    this.persist();
    return true;
  }

  removeItem(kind: WorkspaceFolderItemKind, itemId: string): boolean {
    return this.unassign(kind, itemId);
  }

  removeByWorkspace(workspaceId: string): number {
    const folderIds = new Set(
      this.state.folders.filter(folder => folder.workspaceId === workspaceId).map(folder => folder.folderId)
    );
    if (folderIds.size === 0) return 0;
    this.state.folders = this.state.folders.filter(folder => folder.workspaceId !== workspaceId);
    this.state.assignments = this.state.assignments.filter(item => !folderIds.has(item.folderId));
    this.persist();
    return folderIds.size;
  }

  private persist() {
    writeFileAtomic(this.file, JSON.stringify(this.state, null, 2));
  }
}
