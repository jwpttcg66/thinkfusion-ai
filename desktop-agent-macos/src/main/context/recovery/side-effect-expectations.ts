/**
 * 副作用核对条件：把一次工具调用翻译成「哪些路径应该存在/不存在、内容 hash 是多少」。
 *
 * 报告、事件流、Runtime journal 三处都必须用同一套翻译，否则暂停时写的账本
 * 和恢复时读的账本会对不上。这里只做纯计算，不读盘。
 */

import { createHash } from 'node:crypto';
import type { SideEffectCheck } from '../../../shared/context';

const PATH_KEYS = ['path', 'file', 'filePath', 'target', 'from', 'to', 'source', 'destination'] as const;
const PATH_LIST_KEYS = ['paths', 'files', 'changedPaths'] as const;

export const PATH_WRITE_TOOLS = new Set([
  'fs.mkdir', 'fs.writeFile', 'fs.edit', 'fs.remove', 'fs.move', 'fs.copy',
  'fs.applyPatch', 'fs.revert', 'archive.extract', 'archive.create',
  'image.resize', 'screen.capture'
]);

export const OPAQUE_WRITE_TOOLS = new Set([
  'test.run', 'shell.run', 'code.run', 'agent.exec', 'term.send',
  'git.stash', 'git.branch', 'git.worktree', 'clipboard.write'
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function stringArg(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

export function pathsFromArgs(args: Record<string, unknown> = {}): string[] {
  const found: string[] = [];
  for (const key of PATH_KEYS) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) found.push(value.trim());
  }
  for (const key of PATH_LIST_KEYS) {
    const value = args[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string' && item.trim()) found.push(item.trim());
      }
    }
  }
  return [...new Set(found)];
}

function resultRecord(result: unknown): Record<string, unknown> {
  return isRecord(result) ? result : {};
}

function resultHash(result: unknown): string | undefined {
  const value = resultRecord(result).sha256;
  return isSha256(value) ? value : undefined;
}

function resultPreviousHash(result: unknown): string | undefined {
  const value = resultRecord(result).previousSha256;
  return isSha256(value) ? value : undefined;
}

function argsExpectedHash(args: Record<string, unknown>): string | undefined {
  const value = args.expectedHash;
  return isSha256(value) ? value : undefined;
}

function argsContentHash(tool: string, args: Record<string, unknown>): string | undefined {
  // fs.writeFile 的目标内容就在参数里，写盘前就能算出「应该写成什么」。
  // fs.edit / fs.applyPatch 只知道改之前那一版，最终内容要等结果或回读。
  if (tool === 'fs.writeFile' && typeof args.content === 'string') {
    return sha256Text(args.content);
  }
  return undefined;
}

function moveTargets(args: Record<string, unknown>): { from?: string; to?: string } {
  return {
    ...(stringArg(args, ['from', 'source']) ? { from: stringArg(args, ['from', 'source']) } : {}),
    ...(stringArg(args, ['to', 'destination']) ? { to: stringArg(args, ['to', 'destination']) } : {})
  };
}

/**
 * 一次工具调用的路径条件。
 *
 * - `fs.remove`：路径应当消失；
 * - `fs.move`：源应当消失、目标应当存在；
 * - 其他写工具：路径应当存在；
 * - `fs.writeFile`：附带参数内容 hash；
 * - 有结果且结果带 `sha256`：附带写后内容 hash 与写前 hash。
 */
export function checksForTool(
  tool: string,
  args: Record<string, unknown> = {},
  result?: unknown,
  options: { contentHash?: boolean } = {}
): SideEffectCheck[] {
  const paths = pathsFromArgs(args);
  if (paths.length === 0) return [];

  if (tool === 'fs.remove') {
    return paths.map(path => ({ path, expectation: 'absent' as const }));
  }

  if (tool === 'fs.move') {
    const { from, to } = moveTargets(args);
    if (from || to) {
      return [
        ...(from ? [{ path: from, expectation: 'absent' as const }] : []),
        ...(to ? [{ path: to, expectation: 'present' as const }] : [])
      ];
    }
  }

  const withContent = options.contentHash !== false;
  const expected = withContent ? (resultHash(result) ?? argsContentHash(tool, args)) : undefined;
  const previous = withContent ? (resultPreviousHash(result) ?? argsExpectedHash(args)) : undefined;
  return paths.map((path, index) => ({
    path,
    expectation: 'present' as const,
    // 多路径工具（copy 等）没有单一路径的内容语义，不把同一个 hash 套到每一条上。
    ...(paths.length === 1 && expected ? { sha256: expected } : {}),
    ...(paths.length === 1 && previous ? { previousSha256: previous } : {})
  }));
}

/** 账本身份：同一个 stepId 每轮都会重新出现，必须带轮次才唯一。 */
export function sideEffectKey(entry: { roundId?: string; stepId: string }): string {
  return `${entry.roundId ?? ''}:${entry.stepId}`;
}
