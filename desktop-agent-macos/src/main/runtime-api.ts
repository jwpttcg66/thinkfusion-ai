/**
 * 共享应用服务 / Runtime API。
 *
 * 桌面 IPC、对外 MCP Server、对内 MCP 管理都通过这一层访问任务：
 * - 调用者身份与工作区/权限范围在这里检查，协议层不各自实现一套；
 * - 提交按 `(callerId, idempotencyKey)` 去重，重复请求返回同一个 taskId；
 * - 事件按任务内 `sequence` 游标补读，游标早于保留窗口时如实标记截断；
 * - 每个动作写一条审计记录，凭据与完整提问不进入日志。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentEvent, AgentTask, ExecutionReport, PermissionPreset, SubmitPromptInput } from '../shared/contracts';
import type { RuntimeCaller, RuntimeCallerView } from '../shared/mcp';
import type { SkillImportOptions, SkillPreview, SkillRecord, TaskSkillBinding } from '../shared/skills';
import type { AgentStore } from './store';
import { changedPathsOf } from '../shared/tool-call';

const PRESET_RANK: Record<PermissionPreset, number> = {
  'read-only': 0,
  'workspace-write': 1,
  'danger-full-access': 2
};

const TERMINAL_STATUSES = new Set<AgentTask['status']>(['completed', 'failed', 'cancelled']);

/**
 * 只有这些工具的真实结果才可能产生交付文件。
 *
 * `changedPathsOf` 会把任何结果里的 `path` 都读成路径；如果不过滤，`fs.readFile`
 * 读到的输入文件也会被当成“交付物”，最终结论就会把仓库里原有文件冒充成产出。
 */
const DELIVERABLE_TOOLS = new Set([
  'fs.writeFile',
  'fs.edit',
  'fs.applyPatch',
  'fs.move',
  'fs.copy',
  'archive.extract',
  'archive.create',
  'text.base64',
  'image.resize',
  'code.run'
]);

export interface RuntimeSubmitInput extends SubmitPromptInput {
  skillIds?: string[];
  /**
   * 幂等键。对外 MCP 提交必须提供；桌面 IPC 可以不提供。
   * 同一个调用者用同一个键但内容不同，返回冲突而不是静默改跑新任务。
   */
  idempotencyKey?: string;
}

export interface RuntimeOrigin {
  kind: 'desktop' | 'mcp';
  callerId: string;
  idempotencyKey?: string;
}

export interface TaskSnapshot {
  taskId: string;
  title: string;
  userPrompt: string;
  status: AgentTask['status'];
  permissionPreset: PermissionPreset;
  workspaceRoot?: string;
  createdAt: number;
  updatedAt: number;
  currentRoundId?: string;
  currentPlanId?: string;
  error?: string;
  origin?: AgentTask['origin'];
  skills: Array<{ id: string; name: string; version: string; fingerprint: string; pluginId?: string; pluginVersion?: string }>;
  lastSequence: number;
  terminal: boolean;
}

export interface RuntimeEventPage {
  taskId: string;
  cursor: number;
  nextCursor: number;
  events: AgentEvent[];
  /** 游标早于仍保留的最老事件时为 true：中间段已经无法补读。 */
  truncated: boolean;
  oldestSequence: number | null;
  latestSequence: number;
}

export interface RuntimeDeliverable {
  path: string;
  kind: 'changed' | 'artifact';
  rounds: string[];
}

export interface RuntimeReportView {
  taskId: string;
  latest: ExecutionReport | null;
  reports: ExecutionReport[];
}

interface RuntimeIndex {
  version: 1;
  idempotency: Record<string, { taskId: string; digest: string; at: number }>;
}

export interface RuntimeApiDeps {
  store: AgentStore;
  /** 走与桌面 `task:submit` 完全相同的提交链路（选源/权限/预算），不另写一套。 */
  submitTask: (input: RuntimeSubmitInput, origin: RuntimeOrigin) => Promise<AgentTask>;
  controls: {
    pause: (taskId: string) => Promise<void>;
    resume: (taskId: string) => Promise<void>;
    cancel: (taskId: string) => Promise<void>;
    approvePlan: (input: { taskId: string; roundId: string; planId: string }) => Promise<void>;
    approveStep: (input: { taskId: string; stepId: string; remember?: boolean }) => Promise<void>;
    rejectStep: (input: { taskId: string; stepId: string; reason?: string }) => Promise<void>;
  };
  skills?: {
    list: (filter?: { includeUninstalled?: boolean; enabledOnly?: boolean; projectRoot?: string }) => SkillRecord[];
    get: (id: string) => SkillRecord | null;
    import: (sourcePath: string, options?: SkillImportOptions) => { record: SkillRecord; upgraded: boolean };
    preview: (id: string) => SkillPreview;
    enable: (id: string) => SkillRecord;
    disable: (id: string) => SkillRecord;
    uninstall: (id: string) => SkillRecord;
  };
  internalMcp?: {
    listServers: () => unknown[];
    connect: (id: string) => Promise<unknown>;
    disconnect: (id: string) => void;
    refresh: (id: string) => Promise<unknown>;
    callTool: (serverId: string, tool: string, args: Record<string, unknown>, scope?: { rootDir?: string; mode?: 'read' | 'write' }) => Promise<unknown>;
    saveServer: (input: unknown) => unknown;
    removeServer: (id: string) => void;
    setEnabledTools?: (id: string, tools: string[] | null) => unknown;
    importConfig?: (input: unknown) => unknown;
  };
  /** 审计落盘目录；通常是 userData/mcp。 */
  dataDir: string;
  now?: () => number;
}

export function desktopCaller(): RuntimeCaller {
  return {
    id: 'desktop',
    kind: 'desktop',
    label: 'ThinkFusion 桌面',
    allowedWorkspaces: [os.homedir()],
    maxPermissionPreset: 'danger-full-access',
    canSubmit: true,
    canControl: true,
    canApprove: true,
    allowInternalTools: true
  };
}

export function callerView(caller: RuntimeCaller): RuntimeCallerView {
  return {
    id: caller.id,
    kind: caller.kind,
    ...(caller.label ? { label: caller.label } : {}),
    allowedWorkspaces: [...caller.allowedWorkspaces],
    maxPermissionPreset: caller.maxPermissionPreset,
    canSubmit: caller.canSubmit,
    canControl: caller.canControl,
    canApprove: caller.canApprove,
    allowInternalTools: caller.allowInternalTools
  };
}

function digestOf(input: RuntimeSubmitInput): string {
  return crypto.createHash('sha256').update(JSON.stringify({
    prompt: input.prompt,
    permissionPreset: input.permissionPreset,
    workspaceRoot: input.workspaceRoot ?? '',
    goalId: input.goalId ?? '',
    skillIds: [...(input.skillIds ?? [])].sort()
  })).digest('hex');
}

function realOrResolved(candidate: string): string {
  const resolved = path.resolve(candidate);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function workspaceInside(root: string, candidate: string): boolean {
  const resolvedRoot = realOrResolved(root);
  const resolved = realOrResolved(candidate);
  const rel = path.relative(resolvedRoot, resolved);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export class RuntimeApi {
  private readonly indexFile: string;
  private readonly auditFile: string;

  constructor(private readonly deps: RuntimeApiDeps) {
    this.indexFile = path.join(deps.dataDir, 'runtime-index.json');
    this.auditFile = path.join(deps.dataDir, 'audit.jsonl');
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private loadIndex(): RuntimeIndex {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexFile, 'utf8')) as Partial<RuntimeIndex>;
      return {
        version: 1,
        idempotency: parsed.idempotency && typeof parsed.idempotency === 'object' ? parsed.idempotency : {}
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, idempotency: {} };
      try {
        fs.renameSync(this.indexFile, `${this.indexFile}.corrupt-${Date.now()}`);
      } catch {
        /* best effort */
      }
      return { version: 1, idempotency: {} };
    }
  }

  private saveIndex(index: RuntimeIndex): void {
    fs.mkdirSync(this.deps.dataDir, { recursive: true, mode: 0o700 });
    const entries = Object.entries(index.idempotency).sort((a, b) => b[1].at - a[1].at).slice(0, 2000);
    const tmp = `${this.indexFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, idempotency: Object.fromEntries(entries) }), { mode: 0o600 });
    fs.renameSync(tmp, this.indexFile);
  }

  /** 审计只写可核对的事实，不写 token，也不写完整提问正文。 */
  private audit(caller: RuntimeCaller, action: string, detail: Record<string, unknown>): void {
    try {
      fs.mkdirSync(this.deps.dataDir, { recursive: true, mode: 0o700 });
      const line = JSON.stringify({
        at: this.now(),
        callerId: caller.id,
        callerKind: caller.kind,
        action,
        ...detail
      });
      fs.appendFileSync(this.auditFile, `${line}\n`, { mode: 0o600 });
    } catch {
      /* 审计失败不能改变业务结果；调用方仍能看到本次响应 */
    }
  }

  private deny(caller: RuntimeCaller, action: string, reason: string): never {
    this.audit(caller, action, { ok: false, error: reason });
    throw new Error(reason);
  }

  private assertPermission(caller: RuntimeCaller, preset: PermissionPreset): void {
    if (!(preset in PRESET_RANK)) this.deny(caller, 'permission', `未知权限档：${String(preset)}`);
    // 对外连接永远不能拿到完全访问：它没有桌面逐次审批的上下文。
    if (caller.kind !== 'desktop' && preset === 'danger-full-access') {
      this.deny(caller, 'permission', '外部 MCP 客户端不能申请 danger-full-access');
    }
    if (PRESET_RANK[preset] > PRESET_RANK[caller.maxPermissionPreset]) {
      this.deny(caller, 'permission', `权限超过授权范围：${preset} > ${caller.maxPermissionPreset}`);
    }
  }

  private assertWorkspace(caller: RuntimeCaller, workspaceRoot: string | undefined, action: string): void {
    if (caller.kind === 'desktop') return;
    if (!workspaceRoot) {
      this.deny(caller, action, '外部 MCP 客户端提交工程任务必须指定 workspaceRoot');
    }
    const absolute = path.resolve(workspaceRoot);
    let real = absolute;
    try {
      real = fs.realpathSync(absolute);
    } catch {
      this.deny(caller, action, `工作区不存在：${workspaceRoot}`);
    }
    if (!fs.statSync(real).isDirectory()) this.deny(caller, action, `工作区不是目录：${workspaceRoot}`);
    if (!caller.allowedWorkspaces.some(root => workspaceInside(root, real))) {
      this.deny(caller, action, `工作区不在授权范围内：${workspaceRoot}`);
    }
  }

  /** 外部客户端只能看见自己提交的任务或授权工作区内的任务。 */
  private canSeeTask(caller: RuntimeCaller, task: AgentTask): boolean {
    if (caller.kind === 'desktop') return true;
    if (task.origin?.callerId === caller.id) return true;
    if (!task.workspaceRoot) return false;
    return caller.allowedWorkspaces.some(root => workspaceInside(root, task.workspaceRoot!));
  }

  private requireTask(caller: RuntimeCaller, taskId: string, action: string): AgentTask {
    const task = this.deps.store.getTask(taskId);
    if (!task) this.deny(caller, action, `任务不存在：${taskId}`);
    if (!this.canSeeTask(caller, task)) this.deny(caller, action, `无权访问任务：${taskId}`);
    return task;
  }

  /** 控制动作只允许任务提交者；授权工作区不等于授权取消别人的任务。 */
  private requireControl(caller: RuntimeCaller, taskId: string, action: string): AgentTask {
    const task = this.requireTask(caller, taskId, action);
    if (caller.kind === 'desktop') return task;
    if (!caller.canControl) this.deny(caller, action, '当前客户端没有任务控制权限');
    if (task.origin?.callerId !== caller.id) {
      this.deny(caller, action, '只能控制自己提交的任务');
    }
    return task;
  }

  /** 审批是独立授权：能暂停/取消不等于能替任务批准写盘。 */
  private requireApprove(caller: RuntimeCaller, taskId: string, action: string): AgentTask {
    const task = this.requireControl(caller, taskId, action);
    if (caller.kind === 'desktop') return task;
    if (!caller.canApprove) this.deny(caller, action, '当前客户端没有审批权限');
    return task;
  }

  snapshot(task: AgentTask): TaskSnapshot {
    const events = this.deps.store.listEvents(task.taskId);
    const lastSequence = events.reduce((max, event) => Math.max(max, typeof event.sequence === 'number' ? event.sequence : 0), 0);
    return {
      taskId: task.taskId,
      title: task.title,
      userPrompt: task.userPrompt,
      status: task.status,
      permissionPreset: task.permissionPreset,
      ...(task.workspaceRoot ? { workspaceRoot: task.workspaceRoot } : {}),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      ...(task.currentRoundId ? { currentRoundId: task.currentRoundId } : {}),
      ...(task.currentPlanId ? { currentPlanId: task.currentPlanId } : {}),
      ...(task.error ? { error: task.error } : {}),
      ...(task.origin ? { origin: task.origin } : {}),
      skills: (task.selectedSkills ?? []).map(skill => ({
        id: skill.id,
        name: skill.name,
        version: skill.version,
        fingerprint: skill.fingerprint,
        ...(skill.pluginId ? { pluginId: skill.pluginId } : {}),
        ...(skill.pluginVersion ? { pluginVersion: skill.pluginVersion } : {})
      })),
      lastSequence,
      terminal: TERMINAL_STATUSES.has(task.status)
    };
  }

  async submitTask(caller: RuntimeCaller, input: RuntimeSubmitInput): Promise<{ task: TaskSnapshot; idempotentReplay: boolean }> {
    if (!caller.canSubmit) this.deny(caller, 'submit_task', '当前客户端没有提交任务权限');
    this.assertPermission(caller, input.permissionPreset);
    this.assertWorkspace(caller, input.workspaceRoot, 'submit_task');
    if (caller.kind !== 'desktop' && !input.idempotencyKey?.trim()) {
      this.deny(caller, 'submit_task', '外部 MCP 提交必须提供 idempotencyKey');
    }
    const key = `${caller.id}\u0000${input.idempotencyKey ?? ''}`;
    if (input.idempotencyKey) {
      const existing = this.loadIndex().idempotency[key];
      if (existing) {
        const task = this.deps.store.getTask(existing.taskId);
        if (task && existing.digest === digestOf(input)) {
          this.audit(caller, 'submit_task', { ok: true, taskId: task.taskId, idempotentReplay: true });
          return { task: this.snapshot(task), idempotentReplay: true };
        }
        if (task) this.deny(caller, 'submit_task', '同一个 idempotencyKey 被用于不同内容');
      }
    }

    const task = await this.deps.submitTask(input, {
      kind: caller.kind === 'desktop' ? 'desktop' : 'mcp',
      callerId: caller.id,
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {})
    });
    if (input.idempotencyKey) {
      const index = this.loadIndex();
      index.idempotency[key] = { taskId: task.taskId, digest: digestOf(input), at: this.now() };
      this.saveIndex(index);
    }
    this.audit(caller, 'submit_task', {
      ok: true,
      taskId: task.taskId,
      workspaceRoot: input.workspaceRoot ?? null,
      permissionPreset: input.permissionPreset,
      skillIds: input.skillIds ?? []
    });
    return { task: this.snapshot(task), idempotentReplay: false };
  }

  getTask(caller: RuntimeCaller, taskId: string): TaskSnapshot {
    const task = this.requireTask(caller, taskId, 'get_task');
    this.audit(caller, 'get_task', { ok: true, taskId });
    return this.snapshot(task);
  }

  listTasks(caller: RuntimeCaller, filter: { status?: AgentTask['status']; workspaceRoot?: string; limit?: number } = {}): TaskSnapshot[] {
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const tasks = this.deps.store.listTasks()
      .filter(task => this.canSeeTask(caller, task))
      .filter(task => (filter.status ? task.status === filter.status : true))
      .filter(task => (filter.workspaceRoot ? task.workspaceRoot === filter.workspaceRoot : true))
      .slice(0, limit);
    this.audit(caller, 'list_tasks', { ok: true, count: tasks.length });
    return tasks.map(task => this.snapshot(task));
  }

  private readEvents(taskId: string, cursor: number, limit: number): RuntimeEventPage {
    const all = this.deps.store.listEvents(taskId);
    const bySequence = all
      .filter(event => typeof event.sequence === 'number')
      .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
    const oldest = bySequence.length > 0 ? (bySequence[0].sequence ?? 0) : null;
    const latest = bySequence.length > 0 ? (bySequence[bySequence.length - 1].sequence ?? 0) : 0;
    const pageSize = Math.min(Math.max(limit, 1), 500);
    const events = bySequence.filter(event => (event.sequence ?? 0) > cursor).slice(0, pageSize);
    const nextCursor = events.length > 0 ? (events[events.length - 1].sequence ?? cursor) : Math.max(cursor, latest);
    return {
      taskId,
      cursor,
      nextCursor,
      events,
      truncated: oldest !== null && cursor > 0 && cursor < oldest - 1,
      oldestSequence: oldest,
      latestSequence: latest
    };
  }

  listEvents(caller: RuntimeCaller, taskId: string, cursor = 0, limit = 100): RuntimeEventPage {
    this.requireTask(caller, taskId, 'list_events');
    const page = this.readEvents(taskId, cursor, limit);
    this.audit(caller, 'list_events', { ok: true, taskId, cursor, returned: page.events.length });
    return page;
  }

  async waitTask(
    caller: RuntimeCaller,
    taskId: string,
    options: { afterSequence?: number; timeoutMs?: number } = {}
  ): Promise<{ task: TaskSnapshot; events: RuntimeEventPage; timedOut: boolean }> {
    const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 30_000, 0), 300_000);
    const cursor = options.afterSequence ?? 0;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const task = this.requireTask(caller, taskId, 'wait_task');
      const page = this.readEvents(taskId, cursor, 200);
      const snapshot = this.snapshot(task);
      const hasNew = page.events.some(event => (event.sequence ?? 0) > cursor);
      if (hasNew || snapshot.terminal || Date.now() >= deadline) {
        this.audit(caller, 'wait_task', { ok: true, taskId, cursor, timedOut: !hasNew && !snapshot.terminal });
        return { task: snapshot, events: page, timedOut: !hasNew && !snapshot.terminal };
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }

  getReport(caller: RuntimeCaller, taskId: string, roundId?: string): RuntimeReportView {
    this.requireTask(caller, taskId, 'get_report');
    const reports = this.deps.store.allReportsFor(taskId)
      .filter(report => (roundId ? report.roundId === roundId : true))
      .sort((a, b) => a.createdAt - b.createdAt);
    this.audit(caller, 'get_report', { ok: true, taskId, reports: reports.length });
    return { taskId, latest: reports.length > 0 ? reports[reports.length - 1] : null, reports };
  }

  /**
   * 交付文件来自全部轮次执行报告的并集。
   * 只看最后一轮会把修复轮之前写出的目标物冲掉（AGENTS §8.2）。
   */
  listDeliverables(caller: RuntimeCaller, taskId: string): RuntimeDeliverable[] {
    this.requireTask(caller, taskId, 'list_deliverables');
    const found = new Map<string, RuntimeDeliverable>();
    for (const report of this.deps.store.allReportsFor(taskId)) {
      const add = (filePath: string, kind: 'changed' | 'artifact') => {
        if (!filePath) return;
        const key = path.resolve(filePath);
        const existing = found.get(key);
        if (existing) {
          if (!existing.rounds.includes(report.roundId)) existing.rounds.push(report.roundId);
        } else {
          found.set(key, { path: key, kind, rounds: [report.roundId] });
        }
      };
      for (const filePath of report.verification?.changedPaths ?? []) add(filePath, 'changed');
      for (const result of report.results ?? []) {
        if (!DELIVERABLE_TOOLS.has(result.tool)) continue;
        for (const filePath of changedPathsOf(result.result)) add(filePath, 'artifact');
      }
    }
    const deliverables = [...found.values()].sort((a, b) => a.path.localeCompare(b.path));
    this.audit(caller, 'list_deliverables', { ok: true, taskId, count: deliverables.length });
    return deliverables;
  }

  async pauseTask(caller: RuntimeCaller, taskId: string): Promise<TaskSnapshot> {
    this.requireControl(caller, taskId, 'pause_task');
    await this.deps.controls.pause(taskId);
    const task = this.deps.store.getTask(taskId);
    this.audit(caller, 'pause_task', { ok: true, taskId });
    return this.snapshot(task!);
  }

  async resumeTask(caller: RuntimeCaller, taskId: string): Promise<TaskSnapshot> {
    this.requireControl(caller, taskId, 'resume_task');
    await this.deps.controls.resume(taskId);
    const task = this.deps.store.getTask(taskId);
    this.audit(caller, 'resume_task', { ok: true, taskId });
    return this.snapshot(task!);
  }

  async cancelTask(caller: RuntimeCaller, taskId: string): Promise<TaskSnapshot> {
    this.requireControl(caller, taskId, 'cancel_task');
    await this.deps.controls.cancel(taskId);
    const task = this.deps.store.getTask(taskId);
    this.audit(caller, 'cancel_task', { ok: true, taskId });
    return this.snapshot(task!);
  }

  async approvePlan(caller: RuntimeCaller, input: { taskId: string; roundId: string; planId: string }): Promise<TaskSnapshot> {
    this.requireApprove(caller, input.taskId, 'approve_plan');
    await this.deps.controls.approvePlan(input);
    this.audit(caller, 'approve_plan', { ok: true, ...input });
    return this.snapshot(this.deps.store.getTask(input.taskId)!);
  }

  async approveStep(caller: RuntimeCaller, input: { taskId: string; stepId: string; remember?: boolean }): Promise<TaskSnapshot> {
    this.requireApprove(caller, input.taskId, 'approve_step');
    await this.deps.controls.approveStep(input);
    this.audit(caller, 'approve_step', { ok: true, ...input });
    return this.snapshot(this.deps.store.getTask(input.taskId)!);
  }

  async rejectStep(caller: RuntimeCaller, input: { taskId: string; stepId: string; reason?: string }): Promise<TaskSnapshot> {
    this.requireApprove(caller, input.taskId, 'reject_step');
    await this.deps.controls.rejectStep(input);
    this.audit(caller, 'reject_step', { ok: true, ...input });
    return this.snapshot(this.deps.store.getTask(input.taskId)!);
  }

  // --- 技能（只读对外；写操作只给 desktop） --------------------------------

  listSkills(caller: RuntimeCaller, filter: { includeUninstalled?: boolean; enabledOnly?: boolean; projectRoot?: string } = {}): SkillRecord[] {
    if (!this.deps.skills) this.deny(caller, 'list_skills', '技能服务未初始化');
    const skills = this.deps.skills.list(filter);
    this.audit(caller, 'list_skills', { ok: true, count: skills.length });
    return skills;
  }

  importSkill(caller: RuntimeCaller, sourcePath: string, options: SkillImportOptions = {}): { record: SkillRecord; upgraded: boolean } {
    if (!caller.allowInternalTools || caller.kind !== 'desktop') {
      this.deny(caller, 'import_skill', '只有桌面应用可以导入本机技能');
    }
    if (!this.deps.skills) this.deny(caller, 'import_skill', '技能服务未初始化');
    const result = this.deps.skills.import(sourcePath, options);
    this.audit(caller, 'import_skill', {
      ok: true,
      skillId: result.record.id,
      upgraded: result.upgraded,
      scope: result.record.scope,
      sourceKind: result.record.sourceKind,
      ...(result.record.sourceRef ? { sourceRef: result.record.sourceRef } : {}),
      ...(result.record.sourceCommit ? { sourceCommit: result.record.sourceCommit } : {})
    });
    return result;
  }

  previewSkill(caller: RuntimeCaller, id: string): SkillPreview {
    if (!caller.allowInternalTools || caller.kind !== 'desktop') {
      this.deny(caller, 'preview_skill', '只有桌面应用可以预览技能');
    }
    if (!this.deps.skills) this.deny(caller, 'preview_skill', '技能服务未初始化');
    const preview = this.deps.skills.preview(id);
    this.audit(caller, 'preview_skill', { ok: true, skillId: id });
    return preview;
  }

  setSkillEnabled(caller: RuntimeCaller, id: string, enabled: boolean): SkillRecord {
    if (!caller.allowInternalTools || caller.kind !== 'desktop') {
      this.deny(caller, 'set_skill_enabled', '只有桌面应用可以启停技能');
    }
    if (!this.deps.skills) this.deny(caller, 'set_skill_enabled', '技能服务未初始化');
    const record = enabled ? this.deps.skills.enable(id) : this.deps.skills.disable(id);
    this.audit(caller, 'set_skill_enabled', { ok: true, skillId: id, enabled });
    return record;
  }

  uninstallSkill(caller: RuntimeCaller, id: string): SkillRecord {
    if (!caller.allowInternalTools || caller.kind !== 'desktop') {
      this.deny(caller, 'uninstall_skill', '只有桌面应用可以卸载技能');
    }
    if (!this.deps.skills) this.deny(caller, 'uninstall_skill', '技能服务未初始化');
    const record = this.deps.skills.uninstall(id);
    this.audit(caller, 'uninstall_skill', { ok: true, skillId: id });
    return record;
  }

  // --- 对内 MCP（只给 desktop） --------------------------------------------

  listMcpServers(caller: RuntimeCaller): unknown[] {
    if (!caller.allowInternalTools) this.deny(caller, 'mcp_list_servers', '当前客户端不能读取对内 MCP 配置');
    if (!this.deps.internalMcp) this.deny(caller, 'mcp_list_servers', '对内 MCP 服务未初始化');
    return this.deps.internalMcp.listServers();
  }

  async mcpConnect(caller: RuntimeCaller, serverId: string): Promise<unknown> {
    if (!caller.allowInternalTools) this.deny(caller, 'mcp_connect', '当前客户端不能连接对内 MCP 服务器');
    if (!this.deps.internalMcp) this.deny(caller, 'mcp_connect', '对内 MCP 服务未初始化');
    return this.deps.internalMcp.connect(serverId);
  }

  async mcpListTools(caller: RuntimeCaller, serverId: string): Promise<unknown> {
    if (!caller.allowInternalTools) this.deny(caller, 'mcp_list_tools', '当前客户端不能发现对内 MCP 工具');
    if (!this.deps.internalMcp) this.deny(caller, 'mcp_list_tools', '对内 MCP 服务未初始化');
    return this.deps.internalMcp.refresh(serverId);
  }

  async mcpCallTool(
    caller: RuntimeCaller,
    serverId: string,
    tool: string,
    args: Record<string, unknown>,
    scope: { rootDir?: string; mode?: 'read' | 'write' } = {}
  ): Promise<unknown> {
    if (!caller.allowInternalTools) this.deny(caller, 'mcp_call_tool', '当前客户端不能调用对内 MCP 工具');
    if (!this.deps.internalMcp) this.deny(caller, 'mcp_call_tool', '对内 MCP 服务未初始化');
    const result = await this.deps.internalMcp.callTool(serverId, tool, args, scope);
    this.audit(caller, 'mcp_call_tool', { ok: true, serverId, tool });
    return result;
  }
}

export type { TaskSkillBinding };
