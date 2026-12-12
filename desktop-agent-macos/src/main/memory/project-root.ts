/**
 * 记忆的项目身份必须对同一个目录稳定：`/tmp/x` 与 `/private/tmp/x` 在 macOS
 * 上指向同一个工程，但哈希不同。写入和召回都用 realpath 后再算 projectId，
 * 避免同一项目换一个路径写法就互相看不见。
 */

import fs from 'node:fs';
import path from 'node:path';
import { projectIdFor } from '../../shared/project-id';
import type { WorkspaceEntry } from '../../shared/workspace';

export function canonicalProjectRoot(root: string): string {
  try {
    return fs.realpathSync(root);
  } catch {
    return path.resolve(root);
  }
}

export function projectIdForRoot(root: string): string {
  return projectIdFor(canonicalProjectRoot(root));
}

export type MemoryIdentityStatus = 'resolved' | 'unknown' | 'conflict';

export interface MemoryProjectIdentity {
  status: MemoryIdentityStatus;
  reason: string;
  projectId?: string;
  projectRoot?: string;
  source?: 'canonical-root' | 'trusted-root';
}

export interface MemoryWorkspaceIdentity {
  status: MemoryIdentityStatus;
  reason: string;
  workspaceId?: string;
  workspaceRoot?: string;
  source?: 'explicit-id' | 'root-inference';
}

/**
 * 一次请求可使用的项目/工作区身份。
 *
 * `projectId` 仍是历史上真实的路径哈希，不能换算法；这里额外给出 resolved /
 * unknown / conflict 和机器可读原因，调用方据此决定是否把某个 scope 放进召回。
 * 无法证明的身份不能“猜一个最像的”，否则同名仓库或误绑工作区会把规则串用。
 */
export interface MemoryIdentity {
  project: MemoryProjectIdentity;
  workspace: MemoryWorkspaceIdentity;
}

export interface ResolveMemoryIdentityInput {
  workspaceId?: string;
  projectRoot?: string;
  /**
   * 已由任务/会话记录证明的项目根。任务 worktree 可把实际执行目录放在
   * `projectRoot`，同时在这里传入原项目根；绝不按目录名或父目录猜关系。
   */
  trustedProjectRoot?: string;
  /** 当前真实工作区清单；空数组表示工程没有工作区归属。 */
  workspaces?: readonly Pick<WorkspaceEntry, 'workspaceId' | 'root'>[];
}

function existingDirectory(rootInput: string | undefined): { root?: string; reason: string } {
  const root = rootInput?.trim();
  if (!root) return { reason: 'root-missing' };
  let real: string;
  try {
    real = fs.realpathSync(root);
  } catch {
    return { reason: 'root-unavailable' };
  }
  try {
    if (!fs.statSync(real).isDirectory()) return { reason: 'root-not-directory' };
  } catch {
    return { reason: 'root-unavailable' };
  }
  return { root: real, reason: 'root-resolved' };
}

/**
 * 解析记忆归属。项目与工作区分别判定，不能因为其中一个冲突就伪造另一个。
 *
 * - 项目：受信任原根优先；否则只对 realpath 后的完整目录取稳定 projectId。
 * - 工作区：显式 id 必须仍存在于清单；有项目根时还必须指回同一真实目录。
 * - 未给工作区 id 时只按完整真实根反查，多个工作区同根记为冲突。
 */
export function resolveMemoryIdentity(input: ResolveMemoryIdentityInput): MemoryIdentity {
  const trustRequested = Boolean(input.trustedProjectRoot?.trim());
  const trustedRoot = existingDirectory(input.trustedProjectRoot);
  const rawRoot = existingDirectory(input.projectRoot);
  const projectBase = trustRequested ? trustedRoot.root : rawRoot.root;
  const project: MemoryProjectIdentity = projectBase
    ? {
        status: 'resolved',
        reason: trustRequested ? 'trusted-root' : 'canonical-root',
        projectId: projectIdFor(projectBase),
        projectRoot: projectBase,
        source: trustRequested ? 'trusted-root' : 'canonical-root'
      }
    : {
        status: 'unknown',
        reason: trustRequested ? trustedRoot.reason : rawRoot.reason
      };

  const requestedWorkspaceId = input.workspaceId?.trim() ?? '';
  if (!input.workspaces) {
    return {
      project,
      workspace: { status: 'unknown', reason: 'workspace-registry-unavailable' }
    };
  }

  if (requestedWorkspaceId) {
    const entry = input.workspaces.find(item => item.workspaceId === requestedWorkspaceId);
    if (!entry) {
      return {
        project,
        workspace: { status: 'unknown', reason: 'workspace-id-unknown' }
      };
    }
    const resolved = existingDirectory(entry.root);
    if (!resolved.root) {
      return {
        project,
        workspace: { status: 'unknown', reason: `workspace-${resolved.reason}` }
      };
    }
    if (project.projectRoot && resolved.root !== project.projectRoot) {
      return {
        project,
        workspace: {
          status: 'conflict',
          reason: 'workspace-project-root-mismatch',
          workspaceId: requestedWorkspaceId,
          workspaceRoot: resolved.root,
          source: 'explicit-id'
        }
      };
    }
    return {
      project,
      workspace: {
        status: 'resolved',
        reason: 'workspace-id',
        workspaceId: requestedWorkspaceId,
        workspaceRoot: resolved.root,
        source: 'explicit-id'
      }
    };
  }

  if (!project.projectRoot) {
    return {
      project,
      workspace: { status: 'unknown', reason: 'workspace-id-missing' }
    };
  }

  const matches = input.workspaces
    .map(entry => ({ entry, resolved: existingDirectory(entry.root) }))
    .filter(item => item.resolved.root === project.projectRoot);
  if (matches.length === 0) {
    return {
      project,
      workspace: { status: 'unknown', reason: 'workspace-not-registered' }
    };
  }
  if (matches.length > 1) {
    return {
      project,
      workspace: {
        status: 'conflict',
        reason: 'workspace-root-ambiguous',
        workspaceRoot: project.projectRoot
      }
    };
  }

  const match = matches[0];
  return {
    project,
    workspace: {
      status: 'resolved',
      reason: 'workspace-root',
      workspaceId: match.entry.workspaceId,
      workspaceRoot: match.resolved.root,
      source: 'root-inference'
    }
  };
}

/** 只返回可用于召回/写入的身份字段；未知或冲突的 scope 不得混进请求。 */
export function proofOfMemoryIdentity(identity: MemoryIdentity): {
  projectId?: string;
  projectRoot?: string;
  workspaceId?: string;
} {
  return {
    ...(identity.project.status === 'resolved' && identity.project.projectId
      ? { projectId: identity.project.projectId, projectRoot: identity.project.projectRoot }
      : {}),
    ...(identity.workspace.status === 'resolved' && identity.workspace.workspaceId
      ? { workspaceId: identity.workspace.workspaceId }
      : {})
  };
}

export function memoryIdentityIssue(identity: MemoryIdentity): string | null {
  const issues: string[] = [];
  if (identity.project.status !== 'resolved') {
    issues.push(`project:${identity.project.status}:${identity.project.reason}`);
  }
  if (identity.workspace.status === 'conflict') {
    issues.push(`workspace:conflict:${identity.workspace.reason}`);
  } else if (
    identity.workspace.status === 'unknown'
    && !['workspace-id-missing', 'workspace-not-registered'].includes(identity.workspace.reason)
  ) {
    issues.push(`workspace:unknown:${identity.workspace.reason}`);
  }
  return issues.length > 0 ? issues.join(';') : null;
}
