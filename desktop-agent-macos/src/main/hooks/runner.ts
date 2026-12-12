/**
 * 钩子执行。
 *
 * 只执行配置里匹配当前事件的 command 钩子：把事件 JSON 写进 stdin，
 * 有超时上限，输出按 shared/hooks 的规则解析。钩子失败/超时按「拒绝」处理
 * （fail closed）：一个挂住的钩子不能悄悄让调用通过。
 */

import { spawn } from 'node:child_process';
import {
  hookMatcherMatches,
  mergeHookDecisions,
  parseHookOutput,
  type HookDecision,
  type HooksConfig
} from '../../shared/hooks';

export interface HookEventInput {
  event: 'PreToolUse' | 'PostToolUse';
  tool: string;
  args: Record<string, unknown>;
  cwd?: string;
  taskId?: string;
  roundId?: string;
  callId?: string;
  /** PostToolUse 的结果摘要。 */
  result?: unknown;
}

interface HookRunOutcome {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
}

function runCommand(
  command: string,
  stdin: string,
  timeoutSec: number
): Promise<HookRunOutcome> {
  return new Promise(resolve => {
    const child = spawn('bash', ['-lc', command], {
      detached: true,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const settle = (exitCode: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout: stdout.slice(0, 20_000), stderr: stderr.slice(0, 20_000), exitCode, signal, timedOut });
    };
    const stop = () => { try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* 已退出 */ } };
    const timer = setTimeout(() => { timedOut = true; stop(); setTimeout(stop, 1500).unref?.(); }, Math.max(1, timeoutSec) * 1000);
    child.stdout.on('data', (chunk: Buffer) => { if (stdout.length < 20_000) stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 20_000) stderr += chunk.toString(); });
    child.on('error', (error: Error) => { stderr += String(error); settle(null, null); });
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => settle(code, signal));
    child.stdin.on('error', () => { /* 钩子不读 stdin 时 ignore */ });
    child.stdin.end(stdin);
  });
}

/** 执行匹配当前事件的全部钩子，合并决定。 */
export async function runHooks(config: HooksConfig, input: HookEventInput): Promise<HookDecision> {
  const matchers = config.hooks[input.event] ?? [];
  const commands = matchers
    .filter(matcher => hookMatcherMatches(matcher.matcher, input.tool))
    .flatMap(matcher => matcher.hooks);
  if (commands.length === 0) return { permission: null };
  const payload = JSON.stringify({
    hook_event_name: input.event,
    event: input.event,
    tool_name: input.tool,
    tool_input: input.args,
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(input.taskId ? { task_id: input.taskId } : {}),
    ...(input.roundId ? { round_id: input.roundId } : {}),
    ...(input.callId ? { call_id: input.callId } : {}),
    ...(input.event === 'PostToolUse' && input.result !== undefined ? { tool_response: input.result } : {})
  });
  const decisions: HookDecision[] = [];
  for (const hook of commands) {
    const outcome = await runCommand(hook.command, payload, hook.timeoutSec ?? 60);
    if (outcome.timedOut) {
      decisions.push({ permission: 'deny', reason: `钩子超时（${String(hook.timeoutSec ?? 60)}s）：${hook.command}` });
      continue;
    }
    // 退出码 2 = 明确阻止（Claude / Codex 约定），stderr 是原因。
    if (outcome.exitCode === 2) {
      decisions.push({ permission: 'deny', reason: outcome.stderr.trim().slice(0, 2000) || `钩子拒绝：${hook.command}` });
      continue;
    }
    if (outcome.exitCode !== 0 && outcome.exitCode !== null) {
      // 非 0/2 的失败不当作允许，也不编造拒绝理由之外的结论。
      decisions.push({ permission: 'deny', reason: `钩子执行失败（退出码 ${String(outcome.exitCode)}）：${hook.command}` });
      continue;
    }
    decisions.push(parseHookOutput(outcome.stdout));
  }
  return mergeHookDecisions(decisions);
}
