/**
 * 钩子运行时的装配点。
 *
 * ToolGateway 在深层的执行链里，不能为了钩子把 HooksStore 一路透传；
 * 主进程启动时装配一次，网关按任务读取。没有装配时钩子为空，行为不变。
 */

import type { HookDecision } from '../../shared/hooks';
import type { HookEventInput } from './runner';

export interface HooksRuntime {
  runHook(input: HookEventInput): Promise<HookDecision>;
  list(): Array<{ event: string; matcher: string | null; command: string; timeoutSec: number; dispatched: boolean }>;
  reload(): { entries: HooksRuntime['list'] extends () => infer R ? R : never; errors: string[]; path: string };
  save(raw: unknown): { entries: unknown[]; errors: string[] };
}

let runtime: HooksRuntime | null = null;

export function setHooksRuntime(value: HooksRuntime | null): void {
  runtime = value;
}

export function hooksRuntime(): HooksRuntime | null {
  return runtime;
}

/** 网关调用：没有装配或出错时返回空决定（放行），不改变已有授权结论。 */
export async function runConfiguredHooks(input: HookEventInput): Promise<HookDecision> {
  if (!runtime) return { permission: null };
  try {
    return await runtime.runHook(input);
  } catch {
    return { permission: 'deny', reason: '钩子运行失败，已按拒绝处理' };
  }
}
