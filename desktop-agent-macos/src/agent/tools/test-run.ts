/**
 * V2.1 Phase F：真实执行测试，把结果写回执行报告。
 *
 * 模型不能自称「测试通过」——它得给出真实命令、工作目录、退出码、输出和
 * 耗时。所以这里不解析任意命令行，只认一份固定映射：命令字符串 → argv。
 * 没有 shell、没有管道、没有参数插值，模型输出永远变不成系统指令。
 *
 * 边界：
 * - 命令在授权根目录里跑（cwd = realpath(rootDir)）；
 * - 固定白名单，参数写死；
 * - 环境变量只带运行所需的最小集合，不带 API Key；
 * - 输出与时长都有上限，超时杀掉整个进程组；
 * - 不把非零退出码吞掉，如实返回 `exitCode`。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { TEST_COMMANDS, type TaskGrant, type TestCommand } from '../../shared/contracts';
import { wrapWithSandbox } from './sandbox';

const ARGV: Record<TestCommand, string[]> = {
  'npm test': ['npm', 'test'],
  'npm run typecheck': ['npm', 'run', 'typecheck'],
  'npm run build': ['npm', 'run', 'build'],
  'npm run build:agent': ['npm', 'run', 'build:agent'],
  'npm run test:protocol': ['npm', 'run', 'test:protocol']
};

const MAX_OUTPUT = 64 * 1024;
const MAX_DURATION_MS = 120_000;

export interface TestRunResult {
  command: TestCommand;
  cwd: string;
  sandboxed: boolean;
  sandboxReason: string;
  exitCode: number | null;
  /** 真实信号（被信号终止时有值）；正常退出为 null。 */
  signal: string | null;
  /** 实际程序与参数：模型与消费者看到的是真正跑过的东西，不是命令文本。 */
  program: string;
  argv: string[];
  /**
   * 覆盖范围：npm test 是全量套件；test:protocol 等固定脚本是定向套件。
   * 编译类命令不是测试，不给 tests 范围。
   */
  checkScope?: { kind: 'full' | 'targeted'; suite: string };
  /** 机器可读的汇总行（ℹ tests/pass/fail 等），与 stdout 独立保存。 */
  summary: string[];
  startedAt: number;
  endedAt: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
}

export async function runTest(grant: TaskGrant, args: { command: string }): Promise<TestRunResult> {
  if (!TEST_COMMANDS.includes(args.command as TestCommand)) {
    throw new Error(`不在允许的命令清单里：${args.command}`);
  }
  const command = args.command as TestCommand;
  const cwd = await fs.realpath(grant.rootDir);
  // 没有 package.json 的目录里跑 npm 只会得到一串无意义的报错，先说清楚。
  await fs.stat(`${cwd}/package.json`).catch(() => {
    throw new Error('授权目录里没有 package.json，无法运行测试命令');
  });

  const started = Date.now();
  // 构建与测试要往工作区写产物，除此之外不该有写权限。
  const sandbox = wrapWithSandbox(ARGV[command][0], ARGV[command].slice(1), { rootDir: cwd });
  const child = spawn(sandbox.command, sandbox.argv, {
    cwd,
    shell: false,
    detached: true,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/local/bin',
      HOME: process.env.HOME ?? '',
      LANG: 'en_US.UTF-8',
      CI: '1',
      FORCE_COLOR: '0',
      NO_COLOR: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  // 截断时保留头部与尾部。Node 测试的 `ℹ tests / pass / fail` 汇总可能
  // 出现在大段失败明细之前；只留头部会在长输出里把失败数截掉，独立测试
  // 就无法与 checkpoint 的真实失败数对账。
  const createCollector = () => {
    const headLimit = Math.floor(MAX_OUTPUT / 2);
    const tailLimit = MAX_OUTPUT - headLimit;
    const head: Buffer[] = [];
    let headBytes = 0;
    let tail = Buffer.alloc(0);
    let droppedBytes = 0;
    const decoder = new StringDecoder('utf8');
    let summaryCarry = '';
    const summaries: string[] = [];
    const summaryPattern = /^\s*(?:ℹ|#)\s*(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b|^\s*CHECKPOINT_(?:GROUP|FAILED|EXIT_CODE|SHA|REFUSED)=/;
    const collectSummary = (text: string) => {
      const lines = (summaryCarry + text).split('\n');
      summaryCarry = lines.pop() ?? '';
      if (summaryCarry.length > 8_000) summaryCarry = summaryCarry.slice(-8_000);
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed && summaryPattern.test(trimmed)) summaries.push(trimmed);
        if (summaries.length >= 40) summaries.splice(0, summaries.length - 40);
      }
    };
    return {
      push(chunk: Buffer) {
        collectSummary(decoder.write(chunk));
        let rest = chunk;
        if (headBytes < headLimit) {
          const take = Math.min(headLimit - headBytes, rest.length);
          if (take > 0) {
            head.push(rest.subarray(0, take));
            headBytes += take;
            rest = rest.subarray(take);
          }
        }
        if (rest.length === 0) return;
        tail = Buffer.concat([tail, rest]);
        if (tail.length > tailLimit) {
          droppedBytes += tail.length - tailLimit;
          tail = tail.subarray(tail.length - tailLimit);
        }
      },
      summaries(): string[] {
        return [...new Set(summaries)];
      },
      finish(): { text: string; truncated: boolean } {
        collectSummary(decoder.end());
        const headText = Buffer.concat(head).toString('utf8');
        const tailText = tail.toString('utf8');
        if (droppedBytes === 0) return { text: headText + tailText, truncated: false };
        const summary = [...new Set(summaries)]
          .filter(line => line && !headText.includes(line) && !tailText.includes(line));
        return {
          text: `${headText}\n…[truncated ${String(droppedBytes)} bytes]…` +
            `${summary.length ? `\n…[structured summary]\n${summary.join('\n')}` : ''}\n${tailText}`,
          truncated: true
        };
      }
    };
  };
  const stdoutCollector = createCollector();
  const stderrCollector = createCollector();
  child.stdout?.on('data', (chunk: Buffer) => { stdoutCollector.push(chunk); });
  child.stderr?.on('data', (chunk: Buffer) => { stderrCollector.push(chunk); });

  let timedOut = false;
  let endedAt = started;
  const timer = setTimeout(() => {
    timedOut = true;
    try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* 已经退了 */ }
  }, MAX_DURATION_MS);

  const closed = await new Promise<{ exitCode: number | null; signal: string | null }>(resolve => {
    child.on('error', () => resolve({ exitCode: null, signal: null }));
    child.on('close', (code, signal) => resolve({ exitCode: code, signal: signal ?? null }));
  });
  clearTimeout(timer);
  endedAt = Date.now();
  const stdoutResult = stdoutCollector.finish();
  const stderrResult = stderrCollector.finish();
  const checkScope = command === 'npm test'
    ? { kind: 'full' as const, suite: 'npm test' }
    : command.startsWith('npm run test:')
      ? { kind: 'targeted' as const, suite: command }
      : undefined;

  return {
    command,
    cwd,
    sandboxed: sandbox.sandboxed,
    sandboxReason: sandbox.reason,
    exitCode: closed.exitCode,
    signal: closed.signal,
    program: ARGV[command][0],
    argv: ARGV[command],
    ...(checkScope ? { checkScope } : {}),
    summary: stdoutCollector.summaries(),
    startedAt: started,
    endedAt,
    stdout: stdoutResult.text,
    stderr: stderrResult.text,
    durationMs: endedAt - started,
    timedOut,
    truncated: stdoutResult.truncated || stderrResult.truncated
  };
}
