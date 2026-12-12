/**
 * CLI 原生工具会话的任务级配置隔离。
 *
 * 为什么不直接复用用户级配置目录：用户目录代表「用户此刻的 CLI」，里面可能
 * 挂着插件、hooks、其他 MCP 与历史会话。原生工具循环代表「ThinkFusion 的这一个
 * 任务」，两者生命周期不同。2026-12-03 真机里，Qoder 用户级插件把另一个任务的
 * `Remaining active task objective` 注入到新任务，模型随后去读
 * `/app/project/README.md` 并失败，任务被拖进额外修复轮。
 *
 * 这里只做两件事：把认证复制到任务目录；按白名单保留最小设置。插件、hooks、
 * mcpServers 一律不带入。具体参数由 `CliAgentConfig.sessionIsolation` 描述，
 * 不在适配器里按 CLI 品牌写分支。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CliAgentConfig } from '../../shared/cli-agents';

export interface PrepareCliSessionInput {
  /** ThinkFusion 管理的隔离根，通常是 userData/cli-isolation。 */
  isolationRoot: string;
  /** 任务 id；同一任务跨轮恢复必须落到同一个目录。 */
  taskId: string;
}

function expandHome(value: string): string {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return value;
}

/** 目录名只接受稳定字符；taskId 是 UUID，但不要假设调用方一定给对。 */
function safeSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'unknown';
}

function copyAuthPath(source: string, target: string, label: string): void {
  if (!fs.existsSync(source)) {
    throw new Error(`找不到 ${label}：${source}。请先在 CLI 里登录，再重试；不会改用其他源`);
  }
  fs.cpSync(source, target, { recursive: true, force: true, errorOnExist: false });
}

function writeMinimalSettings(source: string, target: string, keys: readonly string[]): void {
  let kept: Record<string, unknown> = {};
  if (fs.existsSync(source)) {
    try {
      const raw = JSON.parse(fs.readFileSync(source, 'utf8')) as Record<string, unknown>;
      for (const key of keys) {
        if (raw[key] !== undefined) kept[key] = raw[key];
      }
    } catch {
      // 用户 settings 坏了：不把坏文件带进任务，让 CLI 用自己的默认值。
      kept = {};
    }
  }
  const file = path.join(target, 'settings.json');
  if (Object.keys(kept).length === 0) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.writeFileSync(file, `${JSON.stringify(kept, null, 2)}\n`, 'utf8');
}

/**
 * 准备任务级配置根，返回本次会话应该使用的目录。
 *
 * 没有配置隔离的 CLI 返回 null；配置了但缺少 taskId 时明确拒绝，绝不悄悄
 * 退回用户级目录——那正是旧任务串进新任务的路径。
 */
export function prepareCliSessionConfig(
  config: CliAgentConfig,
  input: PrepareCliSessionInput
): string | null {
  const isolation = config.sessionIsolation;
  if (!isolation) return null;
  if (!input.taskId) {
    throw new Error(`${config.label} 需要 taskId 才能隔离会话配置，拒绝使用用户级配置`);
  }
  const userDir = expandHome(isolation.userConfigDir);
  const configDir = path.join(
    input.isolationRoot,
    safeSegment(config.id),
    safeSegment(input.taskId)
  );
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  for (const relative of isolation.authPaths) {
    const source = path.join(userDir, relative);
    const target = path.join(configDir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    copyAuthPath(source, target, `${config.label} 登录凭据 ${relative}`);
  }
  if (isolation.keepSettingsKeys?.length) {
    writeMinimalSettings(
      path.join(userDir, 'settings.json'),
      configDir,
      isolation.keepSettingsKeys
    );
  }
  return configDir;
}

/** 把 `configDirArgs` 模板展开成 argv；没有隔离配置时返回空数组。 */
export function configDirArgs(config: CliAgentConfig, configDir: string | null): string[] {
  if (!configDir || !config.sessionIsolation) return [];
  return config.sessionIsolation.configDirArgs.map(arg => arg.split('{configDir}').join(configDir));
}
