import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import type { TaskGrant } from '../../shared/contracts';
import { resolveGrantedPath } from '../policy';
import { withFileLock } from './file-lock';

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function ensureSafeDirectory(grant: TaskGrant, relativePath: string) {
  const target = await resolveGrantedPath(grant, relativePath, true);
  await fs.mkdir(target, { recursive: true, mode: 0o700 });
  // Re-resolve after creation to catch symlinks introduced during the operation.
  const checked = await resolveGrantedPath(grant, relativePath, false);
  const stat = await fs.stat(checked);
  if (!stat.isDirectory()) throw new Error('目标不是目录');
  return checked;
}

/**
 * 写入工具自己再挡一次只读授权。
 *
 * 运行时会先 `assertGrant`，但工具是导出的、可以被别处调用；只靠调用方自觉
 * 等于把「只读」变成约定而不是约束。两层都检查，任何一层漏了也写不进去。
 */
function assertWritable(grant: TaskGrant, action: string) {
  if (grant.permissionPreset === 'read-only') {
    throw new Error(`当前权限为“仅可查看”，禁止${action}`);
  }
}

export const filesystemTools = {
  async list(grant: TaskGrant, args: { path: string }) {
    const target = await resolveGrantedPath(grant, args.path, false);
    const stat = await fs.stat(target);
    if (!stat.isDirectory()) throw new Error('读取目标必须是目录');
    const entries = await fs.readdir(target, { withFileTypes: true });
    return entries.map(entry => ({ name: entry.name, type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other' }));
  },
  /**
   * 读文件：默认给前 2000 行，可按行分页。
   *
   * 为什么不是「超过 256KB 直接拒」：代码文件里最常超过这个数的是生成文件
   * 和日志，而模型要的是「第 1500 行附近」这一小段。整份拒掉只会让它去猜。
   * 现在先按上限载入（默认 8MB），再按 offset/limit 切窗口；行号另给一份
   * `numbered`，`content` 保持无前缀原文，`sha256` 永远按整份文件算——
   * `fs.edit` / `fs.writeFile` 的 expectedHash 才能对得上。
   *
   * 行号语义与工程分析那条只读通道（`research/project-tools.ts`）一致：
   * 1-based、总行数按整份文件、末尾换行不算一行。
   */
  async readFile(
    grant: TaskGrant,
    args: { path: string; maxBytes?: number; offset?: number; limit?: number }
  ) {
    const target = await resolveGrantedPath(grant, args.path, false);
    const handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error('读取目标必须是普通文件');
      const maxBytes = Math.min(args.maxBytes ?? 8 * 1024 * 1024, 8 * 1024 * 1024);
      if (stat.size > maxBytes) {
        throw new Error(
          `文件 ${stat.size} bytes 超过读取上限 ${maxBytes}；先用 fs.search 定位，或分几次读`
        );
      }
      const text = await handle.readFile({ encoding: 'utf8' });
      const lines = text.split('\n');
      if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
      const totalLines = lines.length;
      const offset = Math.min(Math.max(Math.floor(args.offset ?? 1), 1), Math.max(totalLines, 1));
      // 不设行数上限：不给 limit 就读到文件末尾，给了就按用户的数读。
      const limit = args.limit === undefined ? totalLines : Math.max(Math.floor(args.limit), 1);
      const start = offset - 1;
      const picked = lines.slice(start, start + limit);
      const endLine = picked.length > 0 ? start + picked.length : offset;
      // 窗口正文按「文件里的原始子串」给：只要最后一条选中行在文件里后面还有
      // 换行（不是最后一行，或整份文件以换行结尾），就带一个 '\n'。
      // 这样 fs.edit 拿到的 oldString 与磁盘上完全一致，分页读也不会漏掉换行。
      const endsWithNewline = text.endsWith('\n');
      const hasTrailing = endLine < totalLines || endsWithNewline;
      const windowText = picked.join('\n') + (hasTrailing && picked.length > 0 ? '\n' : '');
      return {
        path: target,
        bytes: stat.size,
        sha256: sha256(text),
        totalLines,
        startLine: offset,
        endLine,
        truncated: endLine < totalLines,
        /** 无行号前缀的窗口原文；整份文件不超过 limit 时就是全文。 */
        content: windowText,
        /** 带 1-based 行号的窗口，供模型引用「path:line」。 */
        numbered: picked.map((line, index) => `${String(start + index + 1)}\t${line}`).join('\n')
      };
    } finally { await handle.close(); }
  },
  async mkdir(grant: TaskGrant, args: { path: string }) {
    assertWritable(grant, '创建目录');
    const target = await ensureSafeDirectory(grant, args.path);
    return { created: true, path: target };
  },
  async writeFile(
    grant: TaskGrant,
    args: { path: string; content: string; overwrite?: boolean; expectedHash?: string }
  ) {
    assertWritable(grant, '写入文件');
    if (typeof args.content !== 'string' || Buffer.byteLength(args.content, 'utf8') > 1_000_000) throw new Error('文件内容超过 1 MB 限制');
    // schema 与协议工具表向模型承诺的语义：overwrite=true + expectedHash 改已有文件。
    // 此前这两个参数被静默忽略，连守协议带上它们的模型也在下面的 O_EXCL 上吃裸
    // EEXIST（2026-11-29 run5 normal 真机）。承诺了就要兑现：走 overwriteFile 的
    // 哈希核对 + 同目录临时文件原子替换。
    if (args.overwrite === true) {
      return filesystemTools.overwriteFile(grant, {
        path: args.path,
        content: args.content,
        expectedHash: args.expectedHash
      });
    }
    const target = await resolveGrantedPath(grant, args.path, true);
    let parent: string;
    if (grant.permissionPreset === 'danger-full-access') {
      parent = path.dirname(target);
      await fs.mkdir(parent, { recursive: true, mode: 0o700 });
    } else {
      const root = await fs.realpath(grant.rootDir);
      const parentRel = path.relative(root, path.dirname(target)) || '.';
      parent = await ensureSafeDirectory(grant, parentRel);
    }
    const finalPath = path.join(parent, path.basename(target));
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    let handle;
    try {
      handle = await fs.open(finalPath, flags, 0o600);
    } catch (error) {
      // 重跑同一任务时文件已在盘上：不能再用裸 O_EXCL 失败把整个工程任务卡死。
      // 两种情况放行，其余照旧拒绝：
      //   1) 内容字节完全一致——这条写已经做成过，幂等返回 created:false；
      //   2) danger-full-access（完全权限，本意就是允许改文件）——原子覆盖成新内容。
      // 非完全权限档下内容不同仍拒绝，避免拿新版本盖掉工作区里别人改过的东西。
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const existing = await fs.lstat(finalPath).catch(() => null);
      if (!existing || !existing.isFile() || existing.isSymbolicLink()) throw error;
      const current = await fs.readFile(finalPath, { encoding: 'utf8' });
      if (current === args.content) {
        return { created: false, path: finalPath, bytes: existing.size, unchanged: true };
      }
      if (grant.permissionPreset !== 'danger-full-access') {
        // 裸 EEXIST 只会说「文件已存在」，模型下一轮还是不知道该怎么改。
        // 把下一步直接写进错误文本：先读 sha256，带 overwrite+expectedHash 重发。
        throw new Error(
          `目标文件已存在且内容不同：fs.writeFile 只负责新建。要改已有文件，先 fs.readFile 取它当前的 sha256，`
          + `再把这一步重发为 overwrite:true 并附上该 expectedHash；确实要新建请换一个不存在的路径`
        );
      }
      // 完全权限：同目录临时文件 + rename，原子替换（和 overwriteFile 同一套安全写法）。
      // 写完回读核对，不一致不算成功；失败清掉临时文件，不留半成品。
      const temp = path.join(parent, `.thinkfusion-${randomUUID()}.tmp`);
      try {
        const tempHandle = await fs.open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
        try {
          await tempHandle.writeFile(args.content, { encoding: 'utf8' });
          await tempHandle.sync();
        } finally {
          await tempHandle.close();
        }
        await fs.rename(temp, finalPath);
      } catch (writeError) {
        await fs.unlink(temp).catch(() => undefined);
        throw writeError;
      }
      const written = await fs.readFile(finalPath, 'utf8');
      if (written !== args.content) throw new Error('写入后回读与预期内容不一致，拒绝把这一步算作成功');
      const stat2 = await fs.lstat(finalPath);
      return { created: false, replaced: true, path: finalPath, bytes: stat2.size };
    }
    try {
      await handle.writeFile(args.content, { encoding: 'utf8' });
      await handle.sync();
    } catch (error) {
      await handle.close();
      await fs.unlink(finalPath).catch(() => undefined);
      throw error;
    }
    await handle.close();
    const stat2 = await fs.lstat(finalPath);
    if (!stat2.isFile() || stat2.isSymbolicLink()) throw new Error('写入后文件类型校验失败');
    return { created: true, path: finalPath, bytes: stat2.size };
  },

  /**
   * 覆盖已有文件（V2.1 Phase F）。
   *
   * 「修改一个功能」以前做不到：`writeFile` 用 O_EXCL，遇到已有文件直接
   * EEXIST，而模型又不能凭空写出没读过的全文。现在要求调用方先读文件、
   * 把 `sha256` 回填，这里核对一致才允许替换——读完之后被人改过就拒绝，
   * 不会出现「拿旧版本盖掉别人刚改的内容」。
   *
   * 落地方式是「同目录临时文件 + rename」：不截断原文件，万一写一半失败，
   * 原文件仍是完好的；rename 在同一目录内是原子的。
   */
  async overwriteFile(
    grant: TaskGrant,
    args: { path: string; content: string; expectedHash?: string }
  ) {
    assertWritable(grant, '覆盖文件');
    if (typeof args.content !== 'string' || Buffer.byteLength(args.content, 'utf8') > 1_000_000) {
      throw new Error('文件内容超过 1 MB 限制');
    }
    if (!args.expectedHash || !/^[a-f0-9]{64}$/.test(args.expectedHash)) {
      throw new Error('覆盖已有文件必须提供先前读取到的 sha256');
    }
    const target = await resolveGrantedPath(grant, args.path, false);
    const before = await fs.lstat(target);
    if (!before.isFile() || before.isSymbolicLink()) throw new Error('覆盖目标必须是普通文件');

    return withFileLock(target, async () => {
      const handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let current: string;
      try {
        current = await handle.readFile({ encoding: 'utf8' });
      } finally {
        await handle.close();
      }
      const actual = sha256(current);
      if (actual !== args.expectedHash) {
        throw new Error('文件在读取之后已经变化，拒绝覆盖（请重新读取再生成计划）');
      }

      const dir = path.dirname(target);
      const temp = path.join(dir, `.thinkfusion-${randomUUID()}.tmp`);
      try {
        const tempHandle = await fs.open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
        try {
          await tempHandle.writeFile(args.content, { encoding: 'utf8' });
          await tempHandle.sync();
        } finally {
          await tempHandle.close();
        }
        await fs.rename(temp, target);
      } catch (error) {
        await fs.unlink(temp).catch(() => undefined);
        throw error;
      }
      const written = await fs.readFile(target, 'utf8');
      if (sha256(written) !== sha256(args.content)) {
        throw new Error('写入后回读与预期内容不一致，拒绝把这一步算作成功');
      }
      const after = await fs.lstat(target);
      return {
        replaced: true,
        path: target,
        bytes: after.size,
        previousSha256: actual,
        sha256: sha256(written)
      };
    });
  }
};
