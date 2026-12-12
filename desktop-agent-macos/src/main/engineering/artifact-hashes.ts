import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { GoalContract } from '../../shared/goal-contract';
import {
  artifactPathsForContract,
  normalizeArtifactPath
} from '../../shared/artifact-freshness';

/**
 * 读取目标证据对应产物在当前工作区中的指纹。
 *
 * 收口和恢复都要回答同一个问题：报告曾经证明的内容，此刻盘上是否仍然一致。
 * 只读工作区内的普通文件；路径越界、目录、缺失或读取失败都记为 null，由
 * 证据层打开对应缺口，不能拿旧报告冒充当前版本。
 */
export function readArtifactHashesSync(
  workspaceRoot: string | undefined,
  contract: GoalContract
): Record<string, string | null> {
  if (!workspaceRoot) return {};
  let root: string;
  try {
    root = fs.realpathSync(path.resolve(workspaceRoot));
  } catch {
    return {};
  }
  const hashes: Record<string, string | null> = {};
  for (const relative of artifactPathsForContract(contract)) {
    const normalized = normalizeArtifactPath(relative);
    if (!normalized) continue;
    const absolute = path.resolve(root, normalized);
    const inside = path.relative(root, absolute);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) {
      hashes[normalized] = null;
      continue;
    }
    try {
      if (fs.lstatSync(absolute).isSymbolicLink()) {
        hashes[normalized] = null;
        continue;
      }
      const actual = fs.realpathSync(absolute);
      const actualRelative = path.relative(root, actual);
      if (!actualRelative || actualRelative.startsWith('..') || path.isAbsolute(actualRelative)) {
        hashes[normalized] = null;
        continue;
      }
      const stat = fs.statSync(actual);
      hashes[normalized] = stat.isFile()
        ? createHash('sha256').update(fs.readFileSync(actual)).digest('hex')
        : null;
    } catch {
      hashes[normalized] = null;
    }
  }
  return hashes;
}
