/**
 * 对外 MCP 客户端的 token 与授权范围。
 *
 * 文件权限 0600，目录 0700。MCP 是“同机同用户”接入：同一用户下的进程能读这个
 * 文件，因此不把它描述成跨用户鉴权。不同客户端仍各有 token 与范围，互相不能
 * 冒充或越权；token 不出现在审计、事件与普通日志里。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { McpClientEntry, RuntimeCaller } from '../../shared/mcp';
import type { PermissionPreset } from '../../shared/contracts';
import { writeFileAtomic } from '../atomic-write';

interface AccessFile {
  version: 1;
  clients: Array<McpClientEntry & { token: string }>;
}

export interface AccessClientInput {
  id: string;
  label?: string;
  allowedWorkspaces?: string[];
  maxPermissionPreset?: PermissionPreset;
  canSubmit?: boolean;
  canControl?: boolean;
  canApprove?: boolean;
}

export interface IssuedClient {
  id: string;
  label: string;
  token: string;
  allowedWorkspaces: string[];
  maxPermissionPreset: PermissionPreset;
  canSubmit: boolean;
  canControl: boolean;
  canApprove: boolean;
}

function tokenHash(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export class McpAccessStore {
  private readonly file: string;

  constructor(private readonly rootDir: string) {
    this.file = path.join(rootDir, 'access.json');
  }

  private load(): AccessFile {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<AccessFile>;
      return {
        version: 1,
        clients: Array.isArray(parsed.clients)
          ? parsed.clients.filter(item =>
              item &&
              typeof item.id === 'string' &&
              typeof item.token === 'string' &&
              typeof item.tokenHash === 'string'
            )
          : []
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, clients: [] };
      try {
        fs.renameSync(this.file, `${this.file}.corrupt-${Date.now()}`);
      } catch {
        /* best effort */
      }
      return { version: 1, clients: [] };
    }
  }

  private save(data: AccessFile): void {
    fs.mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    writeFileAtomic(this.file, JSON.stringify(data, null, 2), 0o600);
  }

  /** 首次运行生成一个默认本机客户端；不覆盖用户已改过的范围。 */
  ensureDefaultClient(input: { allowedWorkspaces: string[] }): IssuedClient {
    const data = this.load();
    const existing = data.clients.find(item => item.id === 'local-default');
    if (existing) {
      return {
        id: existing.id,
        label: existing.label ?? '本机 MCP 客户端',
        token: existing.token,
        allowedWorkspaces: [...existing.allowedWorkspaces],
        maxPermissionPreset: existing.maxPermissionPreset,
        canSubmit: existing.canSubmit,
        canControl: existing.canControl,
        canApprove: existing.canApprove ?? existing.canControl
      };
    }
    return this.addClient({
      id: 'local-default',
      label: '本机 MCP 客户端',
      allowedWorkspaces: input.allowedWorkspaces,
      maxPermissionPreset: 'workspace-write',
      canSubmit: true,
      canControl: true,
      canApprove: true
    });
  }

  addClient(input: AccessClientInput): IssuedClient {
    if (!/^[a-z0-9][a-z0-9._-]{1,40}$/.test(input.id)) {
      throw new Error('客户端 id 只能使用小写字母、数字、点、下划线与短横线（2–41 字符）');
    }
    const maxPermissionPreset = input.maxPermissionPreset ?? 'read-only';
    if (maxPermissionPreset === 'danger-full-access') {
      throw new Error('外部 MCP 客户端不能配置 danger-full-access');
    }
    const workspaces = (input.allowedWorkspaces && input.allowedWorkspaces.length > 0
      ? input.allowedWorkspaces
      : [os.homedir()]
    ).map(item => {
      const resolved = path.resolve(item);
      try {
        return fs.realpathSync(resolved);
      } catch {
        return resolved;
      }
    });
    const token = crypto.randomBytes(32).toString('hex');
    const data = this.load();
    const record: McpClientEntry & { token: string } = {
      id: input.id,
      ...(input.label ? { label: input.label } : {}),
      token,
      tokenHash: tokenHash(token),
      allowedWorkspaces: workspaces,
      maxPermissionPreset,
      canSubmit: input.canSubmit ?? false,
      canControl: input.canControl ?? false,
      canApprove: input.canApprove ?? false
    };
    data.clients = [record, ...data.clients.filter(item => item.id !== record.id)];
    this.save(data);
    return {
      id: record.id,
      label: record.label ?? record.id,
      token,
      allowedWorkspaces: [...record.allowedWorkspaces],
      maxPermissionPreset: record.maxPermissionPreset,
      canSubmit: record.canSubmit,
      canControl: record.canControl,
      canApprove: record.canApprove
    };
  }

  removeClient(id: string): boolean {
    const data = this.load();
    const before = data.clients.length;
    data.clients = data.clients.filter(item => item.id !== id);
    if (data.clients.length === before) return false;
    this.save(data);
    return true;
  }

  listClients(): Array<Omit<IssuedClient, 'token'> & { tokenHash: string }> {
    return this.load().clients.map(item => ({
      id: item.id,
      label: item.label ?? item.id,
      tokenHash: item.tokenHash,
      allowedWorkspaces: [...item.allowedWorkspaces],
      maxPermissionPreset: item.maxPermissionPreset,
      canSubmit: item.canSubmit,
      canControl: item.canControl,
      canApprove: item.canApprove ?? item.canControl
    }));
  }

  resolve(token: string): RuntimeCaller | null {
    if (!token) return null;
    const data = this.load();
    for (const client of data.clients) {
      if (!constantTimeEqual(tokenHash(token), client.tokenHash)) continue;
      return {
        id: client.id,
        kind: 'mcp',
        label: client.label ?? client.id,
        allowedWorkspaces: [...client.allowedWorkspaces],
        maxPermissionPreset: client.maxPermissionPreset,
        canSubmit: client.canSubmit,
        canControl: client.canControl,
        canApprove: client.canApprove ?? client.canControl,
        allowInternalTools: false
      };
    }
    return null;
  }
}
