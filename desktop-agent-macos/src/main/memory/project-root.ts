/**
 * 记忆的项目身份必须对同一个目录稳定：`/tmp/x` 与 `/private/tmp/x` 在 macOS
 * 上指向同一个工程，但哈希不同。写入和召回都用 realpath 后再算 projectId，
 * 避免同一项目换一个路径写法就互相看不见。
 */

import fs from 'node:fs';
import path from 'node:path';
import { projectIdFor } from '../../shared/project-id';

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
