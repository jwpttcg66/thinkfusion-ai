/**
 * 后台作业：按任务隔离、可跨 Runtime 重启核对、只按真实进程组收口。
 *
 * 作业元数据落在 `.../ThinkFusion/jobs/task-<hash>/<job-id>.json`。目录按
 * `grant.taskId` 隔离，别的任务拿着 jobId 也只能得到「不存在」。元数据用临时
 * 文件 + rename 原子替换，终态只能向前走，避免 Runtime 退出回调和并发查询互相
 * 覆盖。进程是否还活着看进程组，不只看 leader PID；leader 先退出但子进程还在时
 * 仍显示 running。
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TaskGrant } from '../../shared/contracts';
import { wrapWithSandbox } from './sandbox';

export const JOBS_DIR = path.join(
  os.homedir(),
  'Library',
  'Application Support',
  'ThinkFusion',
  'jobs'
);

const MAX_LOG_BYTES = 8 * 1024 * 1024;
const STARTING_GRACE_MS = 5000;
const TERM_GRACE_MS = 1500;
const KILL_GRACE_MS = 3000;

export const JOB_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const JOB_RETENTION_MAX = 50;

export type JobStatus = 'starting' | 'running' | 'exited' | 'killed' | 'lost';

export interface JobMeta {
  id: string;
  /** 作业归属。外来任务不能通过枚举目录或猜 id 读到它。 */
  taskId: string;
  /** 启动时的授权根目录；用于审计，不用于推导可写路径。 */
  rootDir: string;
  command: string;
  cwd: string;
  pid: number | null;
  /** detached 子进程的进程组 id，正常情况下等于 pid。 */
  pgid: number | null;
  /** leader 的 `ps lstart` 身份；只取开始时间，exec 换 argv 后仍保持稳定。 */
  processIdentity: string | null;
  startedAt: number;
  logPath: string;
  status: JobStatus;
  exitCode: number | null;
  exitSignal: string | null;
  finishedAt: number | null;
  /** leader 退出时刻；后代还活着时 finish 仍为空。 */
  leaderExitedAt?: number | null;
  killRequestedAt?: number | null;
  killSignal?: 'TERM' | 'KILL' | null;
  /** 信号真正送达进程组的时刻；只有它存在才允许把退出记成 killed。 */
  killDeliveredAt?: number | null;
  reconciledAt?: number | null;
  sandboxed?: boolean;
  sandboxReason?: string;
}

export interface JobPruneOptions {
  now?: number;
  maxAgeMs?: number;
  maxEntries?: number;
}

const lockTails = new Map<string, Promise<void>>();

function taskScope(taskId: string): string {
  if (typeof taskId !== 'string' || !taskId.trim()) throw new Error('缺少任务身份，不能访问后台作业');
  const hash = createHash('sha256').update(taskId).digest('hex').slice(0, 24);
  return `task-${hash}`;
}

/** 只给测试和审计使用；真实调用不应自己拼路径。 */
export function jobsDirForTask(taskId: string): string {
  return path.join(JOBS_DIR, taskScope(taskId));
}

function metaPath(taskId: string, id: string): string {
  assertJobId(id);
  return path.join(jobsDirForTask(taskId), `${id}.json`);
}

function logPath(taskId: string, id: string): string {
  assertJobId(id);
  return path.join(jobsDirForTask(taskId), `${id}.log`);
}

function assertJobId(id: string): void {
  if (!/^job-[a-z0-9-]{6,80}$/.test(id)) throw new Error('任务 id 格式不正确');
}

function isTerminal(status: JobStatus): boolean {
  return status === 'exited' || status === 'killed' || status === 'lost';
}

function within(root: string, target: string): boolean {
  const base = path.resolve(root);
  const value = path.resolve(target);
  return value === base || value.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`);
}

async function withKeyLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = lockTails.get(key) ?? Promise.resolve();
  const result = previous.catch(() => undefined).then(task);
  const tail = result.then(() => undefined, () => undefined);
  lockTails.set(key, tail);
  void tail.then(() => {
    if (lockTails.get(key) === tail) lockTails.delete(key);
  });
  return result;
}

async function atomicJsonWrite(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
    await fs.chmod(temp, 0o600);
    await fs.rename(temp, file);
  } finally {
    await fs.unlink(temp).catch(() => undefined);
  }
}

function normalizeMeta(taskId: string, id: string, raw: unknown): JobMeta {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('作业记录损坏');
  const value = raw as Partial<JobMeta>;
  if (value.id !== id || value.taskId !== taskId) throw new Error('作业不存在或不属于当前任务');
  return {
    id,
    taskId,
    rootDir: typeof value.rootDir === 'string' ? value.rootDir : '',
    command: typeof value.command === 'string' ? value.command : '',
    cwd: typeof value.cwd === 'string' ? value.cwd : '',
    pid: typeof value.pid === 'number' ? value.pid : null,
    pgid: typeof value.pgid === 'number' ? value.pgid : null,
    processIdentity: typeof value.processIdentity === 'string' ? value.processIdentity : null,
    startedAt: typeof value.startedAt === 'number' ? value.startedAt : 0,
    // 永远由任务身份和可信 id 派生，不读元数据里的任意路径。
    logPath: logPath(taskId, id),
    status: value.status === 'starting'
      || value.status === 'running'
      || value.status === 'exited'
      || value.status === 'killed'
      || value.status === 'lost'
      ? value.status
      : 'lost',
    exitCode: typeof value.exitCode === 'number' ? value.exitCode : null,
    exitSignal: typeof value.exitSignal === 'string' ? value.exitSignal : null,
    finishedAt: typeof value.finishedAt === 'number' ? value.finishedAt : null,
    leaderExitedAt: typeof value.leaderExitedAt === 'number' ? value.leaderExitedAt : null,
    killRequestedAt: typeof value.killRequestedAt === 'number' ? value.killRequestedAt : null,
    killSignal: value.killSignal === 'TERM' || value.killSignal === 'KILL' ? value.killSignal : null,
    killDeliveredAt: typeof value.killDeliveredAt === 'number' ? value.killDeliveredAt : null,
    reconciledAt: typeof value.reconciledAt === 'number' ? value.reconciledAt : null,
    sandboxed: value.sandboxed === true,
    sandboxReason: typeof value.sandboxReason === 'string' ? value.sandboxReason : undefined
  };
}

async function readMeta(taskId: string, id: string): Promise<JobMeta> {
  let text: string;
  try {
    text = await fs.readFile(metaPath(taskId, id), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('作业不存在或不属于当前任务');
    }
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('作业记录损坏，无法确认状态');
  }
  return normalizeMeta(taskId, id, raw);
}

/**
 * 只允许向后推进：terminal 不能被 exit 回调改回 running，kill 不能被普通 exit
 * 覆盖；已经摘到的退出码和结束时间也不会被迟到的空值冲掉。
 */
function mergeMeta(current: JobMeta, patch: Partial<JobMeta>): JobMeta {
  const next: JobMeta = { ...current, ...patch };
  if (isTerminal(current.status) && !isTerminal(next.status)) next.status = current.status;
  if (current.status === 'killed' && next.status === 'exited') next.status = 'killed';
  if (current.finishedAt !== null && next.finishedAt === null) next.finishedAt = current.finishedAt;
  if (current.exitCode !== null && next.exitCode === null) next.exitCode = current.exitCode;
  if (current.exitSignal !== null && next.exitSignal === null) next.exitSignal = current.exitSignal;
  if (current.killDeliveredAt !== null && current.killDeliveredAt !== undefined
    && (next.killDeliveredAt === null || next.killDeliveredAt === undefined)) {
    next.killDeliveredAt = current.killDeliveredAt;
  }
  return next;
}

async function updateMeta(
  taskId: string,
  id: string,
  patch: Partial<JobMeta>
): Promise<JobMeta> {
  const file = metaPath(taskId, id);
  return withKeyLock(file, async () => {
    const current = await readMeta(taskId, id);
    const next = mergeMeta(current, patch);
    await atomicJsonWrite(file, next);
    return next;
  });
}

function processIdentity(pid: number | null): string | null {
  if (!pid) return null;
  // 不能用 command 做身份：sandbox-exec 会在同一 PID 上 exec 成真正的 shell/命令，
  // argv 随即改变。开始时间在同一 PID 生命周期内不变，pid 复用时才会变化。
  const probe = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8',
    timeout: 1500,
    stdio: ['ignore', 'pipe', 'ignore']
  });
  const text = `${probe.stdout ?? ''}`.trim();
  return probe.status === 0 && text ? text : null;
}

async function processIdentityWithRetry(
  pid: number | null,
  attempts = 6,
  delayMs = 20
): Promise<string | null> {
  if (!pid) return null;
  for (let index = 0; index < attempts; index += 1) {
    const identity = processIdentity(pid);
    if (identity) return identity;
    if (index + 1 < attempts) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  return null;
}

function identityReused(meta: JobMeta): boolean {
  // 没有身份无法证明 PID/PGID 没有被复用；安全侧把它当成不可确认，
  // 后续不会向这个进程组发送任何信号。
  if (!meta.pid || !meta.processIdentity) return true;
  const current = processIdentity(meta.pid);
  // leader 已经退出时查不到身份；这时仍可能有同进程组的后代活着，不能据此判死。
  return current !== null && current !== meta.processIdentity;
}

function groupAlive(meta: JobMeta): boolean {
  if (process.platform === 'win32') {
    if (!meta.pid) return false;
    try {
      process.kill(meta.pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  }
  if (!meta.pgid) return false;
  if (identityReused(meta)) return false;
  try {
    process.kill(-meta.pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function terminalStatus(meta: JobMeta): JobStatus {
  if (meta.killDeliveredAt) return 'killed';
  // 只有真的拿到了退出码/终止信号才算 exited；Runtime 死亡后 leader 可能已经不在，
  // 但我们没看见退出结果，只能记 lost，不能拿「探测到 leader 不在了」冒充 exit 0。
  if (meta.exitCode !== null || meta.exitSignal !== null) return 'exited';
  return 'lost';
}

/**
 * 退出事实正在从子进程监听器写回磁盘的作业 id。
 *
 * 进程组消失和退出码落盘之间有一个窗口：对账若在这时读到「组没了、退出码还是
 * null」，就会把一个正常退出的快速命令记成 `lost`（并发跑全量测试时实测到）。
 * 监听器负责清掉这个标记，对账看到标记就先不下结论。
 */
const exitPending = new Set<string>();

async function reconcileMeta(meta: JobMeta): Promise<JobMeta> {
  if (meta.status === 'starting') {
    if (meta.pid === null && Date.now() - meta.startedAt < STARTING_GRACE_MS) return meta;
    if (!groupAlive(meta)) {
      if (exitPending.has(meta.id)) return meta;
      return updateMeta(meta.taskId, meta.id, {
        status: 'lost',
        reconciledAt: Date.now()
      });
    }
    return updateMeta(meta.taskId, meta.id, {
      status: 'running',
      reconciledAt: Date.now()
    });
  }
  if (meta.status !== 'running') return meta;
  if (groupAlive(meta)) return meta;
  // 退出码还在路上：先保持 running，下一次读盘就能拿到真实结果。
  if (exitPending.has(meta.id)) return meta;

  const status = terminalStatus(meta);
  return updateMeta(meta.taskId, meta.id, {
    status,
    // leader 可能早于后代退出；终态时间必须记进程组真正静下来的时刻，
    // 回填 leaderExitedAt 会让保留策略误以为作业早就结束。
    finishedAt: status === 'lost' ? null : Date.now(),
    reconciledAt: Date.now()
  });
}

export async function startJob(
  grant: TaskGrant,
  args: { command: string; cwd?: string }
): Promise<JobMeta> {
  const dir = jobsDirForTask(grant.taskId);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });

  const requestedCwd = path.resolve(args.cwd ?? grant.rootDir);
  const cwd = await fs.realpath(requestedCwd).catch(() => requestedCwd);
  const realRoot = await fs.realpath(grant.rootDir).catch(() => path.resolve(grant.rootDir));
  if (grant.permissionPreset !== 'danger-full-access' && !within(realRoot, cwd)) {
    throw new Error('后台作业的工作目录越过授权工作区');
  }

  const id = `job-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const startedAt = Date.now();
  const sandbox = wrapWithSandbox('/bin/sh', ['-c', args.command], {
    rootDir: grant.rootDir
  });
  const initial: JobMeta = {
    id,
    taskId: grant.taskId,
    rootDir: grant.rootDir,
    command: args.command,
    cwd,
    pid: null,
    pgid: null,
    processIdentity: null,
    startedAt,
    logPath: logPath(grant.taskId, id),
    status: 'starting',
    exitCode: null,
    exitSignal: null,
    finishedAt: null,
    leaderExitedAt: null,
    killRequestedAt: null,
    killSignal: null,
    killDeliveredAt: null,
    reconciledAt: null,
    sandboxed: sandbox.sandboxed,
    sandboxReason: sandbox.reason
  };

  // 先留意图，再产生进程副作用；崩溃后至少能看出这里曾经准备启动过。
  await atomicJsonWrite(metaPath(grant.taskId, id), initial);

  const handle = await fs.open(initial.logPath, 'a', 0o600);
  let child;
  try {
    child = spawn(sandbox.command, sandbox.argv, {
      cwd,
      shell: false,
      detached: true,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/local/bin',
        HOME: process.env.HOME ?? '',
        LANG: 'en_US.UTF-8',
        TERM: 'dumb',
        GOCACHE: path.join(os.tmpdir(), 'thinkfusion-go-cache'),
        CI: '1',
        NO_COLOR: '1'
      },
      stdio: ['ignore', handle.fd, handle.fd]
    });
  } catch (error) {
    await handle.close().catch(() => undefined);
    await updateMeta(grant.taskId, id, {
      status: 'lost',
      reconciledAt: Date.now(),
      sandboxReason: `${sandbox.reason}；spawn 失败：${(error as Error).message}`
    }).catch(() => undefined);
    throw error;
  }

  // 监听必须在 spawn 后立刻挂上。快速命令可能在进程身份探测或首次元数据
  // 写入前就退出；先缓存事实，等 PID/PGID 落盘后再合并，不能漏掉退出码。
  const pid = child.pid ?? null;
  const pgid = pid;
  // 从这里到退出事实落盘为止，对账不得把这条作业判成 lost。
  exitPending.add(id);
  let exitFact: { code: number | null; signal: string | null; observedAt: number } | null = null;
  let errorFact: Error | null = null;
  let setupComplete = false;
  let persistPromise: Promise<JobMeta> | null = null;

  const persistExit = (fact: { code: number | null; signal: string | null; observedAt: number }) => {
    persistPromise ??= (async () => {
      const current = await readMeta(grant.taskId, id);
      const stillActive = groupAlive({ ...current, pid, pgid });
      const stoppedAt = Date.now();
      // killRequestedAt 先于信号发送写入，killDeliveredAt 在发送后写入。
      // 只看后者会漏掉「退出事件正好挤在两者之间」的窗口，把被终止的作业
      // 记成自然退出；前者已经说明这一轮是要收掉它。
      const killed = current.killDeliveredAt != null || current.killRequestedAt != null;
      return updateMeta(grant.taskId, id, {
        status: stillActive ? 'running' : killed ? 'killed' : 'exited',
        exitCode: fact.code,
        exitSignal: fact.signal,
        leaderExitedAt: fact.observedAt,
        finishedAt: stillActive ? null : stoppedAt,
        reconciledAt: stoppedAt
      });
    })().finally(() => exitPending.delete(id));
    return persistPromise;
  };

  const persistError = (error: Error) => {
    persistPromise ??= updateMeta(grant.taskId, id, {
      status: 'lost',
      sandboxReason: `${sandbox.reason}；子进程错误：${error.message}`,
      reconciledAt: Date.now()
    }).finally(() => exitPending.delete(id));
    return persistPromise;
  };

  child.once('exit', (code, signal) => {
    exitFact = {
      code: typeof code === 'number' ? code : null,
      signal: signal ?? null,
      observedAt: Date.now()
    };
    if (setupComplete) void persistExit(exitFact).catch(() => undefined);
  });
  child.once('error', error => {
    errorFact = error;
    if (setupComplete && !exitFact) void persistError(error).catch(() => undefined);
  });

  child.unref();
  await handle.close().catch(() => undefined);

  const identity = await processIdentityWithRetry(pid);
  const running = await updateMeta(grant.taskId, id, {
    pid,
    pgid,
    processIdentity: identity,
    // 没有进程身份就不声称可安全接管；保守记为 lost，kill 也会拒绝。
    status: pid && identity ? 'running' : 'lost',
    reconciledAt: Date.now()
  });
  setupComplete = true;
  if (exitFact) return persistExit(exitFact);
  if (errorFact) return persistError(errorFact);
  return running;
}

export async function listJobs(grant: TaskGrant): Promise<JobMeta[]> {
  const dir = jobsDirForTask(grant.taskId);
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const jobs: JobMeta[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    try {
      const meta = await readMeta(grant.taskId, id);
      jobs.push(await reconcileMeta(meta));
    } catch {
      continue;
    }
  }
  jobs.sort((a, b) => b.startedAt - a.startedAt);
  await pruneJobs(grant).catch(() => undefined);
  return jobs;
}

export async function jobOutput(
  grant: TaskGrant,
  args: { id: string; tailBytes?: number }
) {
  const meta = await reconcileMeta(await readMeta(grant.taskId, args.id));
  await trimJobLog(meta.logPath).catch(() => undefined);
  const stat = await fs.stat(meta.logPath).catch(() => null);
  if (!stat) throw new Error('这个作业没有输出文件');
  const tail = Math.min(args.tailBytes ?? 32 * 1024, 262_144);
  const start = Math.max(0, stat.size - tail);
  const length = Math.min(tail, stat.size);
  const handle = await fs.open(meta.logPath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    return {
      id: meta.id,
      command: meta.command,
      status: meta.status,
      running: meta.status === 'running' || meta.status === 'starting',
      pid: meta.pid,
      pgid: meta.pgid,
      cwd: meta.cwd,
      sandbox: meta.sandboxed === true,
      sandboxReason: meta.sandboxReason ?? '后台作业没有记录沙箱状态',
      exitCode: meta.exitCode,
      exitSignal: meta.exitSignal,
      finishedAt: meta.finishedAt,
      bytes: stat.size,
      truncated: start > 0,
      output: buffer.toString('utf8')
    };
  } finally {
    await handle.close();
  }
}

async function sendGroupSignal(meta: JobMeta, signal: 'TERM' | 'KILL'): Promise<boolean> {
  if (!meta.pgid) return false;
  // 等锁、等输出或等待退出期间 PID 可能已经被系统复用；发信号前再核身份。
  if (identityReused(meta)) return false;
  try {
    // Node 的 signal 名要求 SIGTERM / SIGKILL；工具协议用的是 TERM / KILL。
    const nativeSignal = signal === 'TERM' ? 'SIGTERM' : 'SIGKILL';
    process.kill(process.platform === 'win32' ? meta.pgid : -meta.pgid, nativeSignal);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilStopped(
  taskId: string,
  id: string,
  timeoutMs: number
): Promise<JobMeta> {
  const deadline = Date.now() + timeoutMs;
  let meta = await readMeta(taskId, id);
  while (Date.now() < deadline) {
    meta = await reconcileMeta(meta);
    if (meta.status !== 'running' && meta.status !== 'starting') return meta;
    await new Promise(resolve => setTimeout(resolve, 50));
    meta = await readMeta(taskId, id);
  }
  return reconcileMeta(meta);
}

async function terminateJob(
  taskId: string,
  args: { id: string; signal?: 'TERM' | 'KILL' }
) {
  let meta = await reconcileMeta(await readMeta(taskId, args.id));
  if (meta.status === 'running' || meta.status === 'starting') {
    const refreshed = await processIdentityWithRetry(meta.pid, 3, 20);
    if (refreshed && refreshed !== meta.processIdentity) {
      meta = await updateMeta(taskId, meta.id, {
        processIdentity: refreshed,
        reconciledAt: Date.now()
      });
    }
  }
  if (identityReused(meta)) {
    meta = await updateMeta(taskId, meta.id, {
      status: 'lost',
      reconciledAt: Date.now()
    });
    throw new Error('作业进程身份无法确认或与记录不一致，拒绝发送信号');
  }
  if (meta.status !== 'running' && meta.status !== 'starting') {
    throw new Error('进程已经退出');
  }
  if (!meta.pgid) throw new Error('这个作业还在启动，尚未记录进程组；请稍后重试');

  const requested = args.signal ?? 'TERM';
  meta = await updateMeta(taskId, meta.id, {
    killRequestedAt: meta.killRequestedAt ?? Date.now(),
    killSignal: requested,
    reconciledAt: Date.now()
  });

  let delivered = await sendGroupSignal(meta, requested);
  let finalSignal: 'TERM' | 'KILL' = requested;
  if (!delivered) {
    const latest = await reconcileMeta(await readMeta(taskId, meta.id));
    if (latest.status !== 'running' && latest.status !== 'starting') {
      throw new Error('进程已经退出');
    }
    throw new Error('无法向作业进程组发送终止信号');
  }
  meta = await updateMeta(taskId, meta.id, {
    killDeliveredAt: Date.now(),
    reconciledAt: Date.now()
  });

  meta = await waitUntilStopped(
    taskId,
    meta.id,
    requested === 'KILL' ? KILL_GRACE_MS : TERM_GRACE_MS
  );
  if (meta.status === 'running' || meta.status === 'starting') {
    finalSignal = 'KILL';
    await updateMeta(meta.taskId, meta.id, {
      killSignal: 'KILL',
      reconciledAt: Date.now()
    });
    delivered = (await sendGroupSignal(meta, 'KILL')) || delivered;
    meta = await waitUntilStopped(taskId, meta.id, KILL_GRACE_MS);
  }

  const stillRunning = meta.status === 'running' || meta.status === 'starting';
  return {
    id: meta.id,
    signal: requested,
    finalSignal,
    delivered,
    pid: meta.pid,
    pgid: meta.pgid,
    status: meta.status,
    exitCode: meta.exitCode,
    exitSignal: meta.exitSignal,
    finishedAt: meta.finishedAt,
    stillRunning,
    confirmedStopped: !stillRunning
  };
}

export async function killJob(
  grant: TaskGrant,
  args: { id: string; signal?: 'TERM' | 'KILL' }
) {
  return terminateJob(grant.taskId, args);
}

/**
 * 任务取消时收掉这个任务留下的后台作业。
 *
 * 作业是 detached 的，Runtime 的任务取消消息不能只让下一轮别再派发；已经
 * 启动的构建/测试必须先终止。没有正在运行的作业时静默完成，避免取消一个
 * 已经结束的任务反而报错。
 */
export async function cancelTaskJobs(
  taskId: string,
  signal: 'TERM' | 'KILL' = 'TERM'
): Promise<{ cancelled: number; failed: Array<{ id: string; error: string }> }> {
  const dir = jobsDirForTask(taskId);
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const ids = names.filter(name => name.endsWith('.json')).map(name => name.slice(0, -5));
  let cancelled = 0;
  const failed: Array<{ id: string; error: string }> = [];

  for (let pass = 0; pass < 3; pass += 1) {
    let pending = 0;
    for (const id of ids) {
      try {
        const meta = await reconcileMeta(await readMeta(taskId, id));
        if (meta.status !== 'running' && meta.status !== 'starting') continue;
        pending += 1;
        await terminateJob(taskId, { id, signal });
        cancelled += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/进程已经退出|作业不存在/.test(message)) failed.push({ id, error: message });
      }
    }
    if (pending === 0) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return { cancelled, failed };
}

/** 日志超过上限时只保留尾部，避免长作业把磁盘写满。 */
export async function trimJobLog(file: string): Promise<void> {
  const stat = await fs.stat(file).catch(() => null);
  if (!stat || stat.size <= MAX_LOG_BYTES) return;
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.alloc(MAX_LOG_BYTES / 2);
    await handle.read(buffer, 0, buffer.length, stat.size - buffer.length);
    await fs.writeFile(file, buffer, { mode: 0o600 });
  } finally {
    await handle.close();
  }
}

/**
 * 仅清理本任务已确认终态的旧记录；running/starting/lost 都保留，避免把
 * 「不知道有没有副作用」的作业当作普通历史删掉。
 */
export async function pruneJobs(
  grant: TaskGrant,
  options: JobPruneOptions = {}
): Promise<number> {
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? JOB_RETENTION_MS;
  const maxEntries = options.maxEntries ?? JOB_RETENTION_MAX;
  const dir = jobsDirForTask(grant.taskId);
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const terminal: JobMeta[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    try {
      const meta = await readMeta(grant.taskId, id);
      if (meta.status === 'exited' || meta.status === 'killed') terminal.push(meta);
    } catch {
      continue;
    }
  }
  terminal.sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt));
  const remove = terminal.filter((meta, index) => {
    const finished = meta.finishedAt ?? meta.startedAt;
    return index >= maxEntries || now - finished > maxAgeMs;
  });
  for (const meta of remove) {
    await fs.unlink(metaPath(meta.taskId, meta.id)).catch(() => undefined);
    await fs.unlink(meta.logPath).catch(() => undefined);
  }
  return remove.length;
}
