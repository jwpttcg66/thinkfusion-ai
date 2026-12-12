/**
 * 生命周期钩子。
 *
 * 与 Codex / Claude Code 的 hooks.json 同形，因此可以直接使用 rtk 这类既有钩子
 * （例如 `rtk hook codex`）。钩子是用户配置的外部命令：应用把事件以 JSON 写到
 * 它的 stdin，按它的输出决定放行、拒绝或改写参数。
 *
 * 安全边界：钩子只能收紧或改写本次工具调用，不能越过 ToolGateway 已有的授权
 * （工具白名单、权限档、路径约束）；拒绝优先于允许。
 */

export const HOOK_EVENTS = [
  'PreToolUse',
  'PostToolUse',
  'UserPromptSubmit',
  'SessionStart',
  'Stop'
] as const;

export type HookEventName = (typeof HOOK_EVENTS)[number];

/** 本轮真正会派发的事件；其余事件可以在配置里出现，但不执行。 */
export const DISPATCHED_HOOK_EVENTS: readonly HookEventName[] = ['PreToolUse', 'PostToolUse'];

export interface HookCommand {
  type: 'command';
  command: string;
  /** 单条钩子的超时（秒），缺省 60。 */
  timeoutSec?: number;
}

export interface HookMatcher {
  /** 工具名的正则或精确名；空 / `*` 匹配全部。 */
  matcher?: string;
  hooks: HookCommand[];
}

export interface HooksConfig {
  hooks: Partial<Record<HookEventName, HookMatcher[]>>;
}

export interface HookEntryView {
  event: HookEventName;
  matcher: string | null;
  command: string;
  timeoutSec: number;
  /** 事件是否在本版本执行。 */
  dispatched: boolean;
}

const MAX_COMMAND = 4000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 读取 hooks.json。
 *
 * 宽容地忽略未知字段（Codex 的 hooks.json 还带别的键），但拒绝把不认识的结构
 * 当成钩子执行：不合法就返回空配置并给出错误。
 */
export function parseHooksConfig(raw: unknown): { config: HooksConfig; errors: string[] } {
  const errors: string[] = [];
  const config: HooksConfig = { hooks: {} };
  if (!isRecord(raw)) return { config, errors: ['配置必须是 JSON 对象'] };
  const hooksRaw = isRecord(raw.hooks) ? raw.hooks : raw;
  for (const [name, value] of Object.entries(hooksRaw)) {
    if (!(HOOK_EVENTS as readonly string[]).includes(name)) continue;
    const event = name as HookEventName;
    if (!Array.isArray(value)) {
      errors.push(`${name} 必须是数组`);
      continue;
    }
    const matchers: HookMatcher[] = [];
    for (const [index, item] of value.entries()) {
      if (!isRecord(item)) { errors.push(`${name}[${index}] 必须是对象`); continue; }
      if (!Array.isArray(item.hooks)) { errors.push(`${name}[${index}].hooks 必须是数组`); continue; }
      const hooks: HookCommand[] = [];
      for (const [hookIndex, hook] of item.hooks.entries()) {
        if (!isRecord(hook) || hook.type !== 'command' || typeof hook.command !== 'string' || !hook.command.trim()) {
          errors.push(`${name}[${index}].hooks[${hookIndex}] 只支持非空的 command 钩子`);
          continue;
        }
        if (hook.command.length > MAX_COMMAND) { errors.push(`${name}[${index}].hooks[${hookIndex}] 命令过长`); continue; }
        const timeoutSec = typeof hook.timeoutSec === 'number' && Number.isFinite(hook.timeoutSec) && hook.timeoutSec > 0
          ? Math.min(hook.timeoutSec, 600)
          : 60;
        hooks.push({ type: 'command', command: hook.command.trim(), timeoutSec });
      }
      if (hooks.length > 0) {
        matchers.push({
          ...(typeof item.matcher === 'string' && item.matcher.trim() ? { matcher: item.matcher.trim() } : {}),
          hooks
        });
      }
    }
    config.hooks[event] = matchers;
  }
  return { config, errors };
}

/** 工具名是否命中 matcher；非法正则按精确名比较，不因此放行或报错。 */
export function hookMatcherMatches(matcher: string | undefined, tool: string): boolean {
  const text = (matcher ?? '').trim();
  if (!text || text === '*') return true;
  try {
    return new RegExp(text, 'i').test(tool);
  } catch {
    return text.toLowerCase() === tool.toLowerCase();
  }
}

/** 界面上一条一条列出来的扁平清单。 */
export function hookEntries(config: HooksConfig): HookEntryView[] {
  const entries: HookEntryView[] = [];
  for (const event of HOOK_EVENTS) {
    for (const matcher of config.hooks[event] ?? []) {
      for (const hook of matcher.hooks) {
        entries.push({
          event,
          matcher: matcher.matcher ?? null,
          command: hook.command,
          timeoutSec: hook.timeoutSec ?? 60,
          dispatched: DISPATCHED_HOOK_EVENTS.includes(event)
        });
      }
    }
  }
  return entries;
}

export type HookPermission = 'allow' | 'deny' | 'ask';

export interface HookDecision {
  permission: HookPermission | null;
  reason?: string;
  /** PreToolUse 对 shell.run 的改写命令。 */
  updatedCommand?: string;
}

/**
 * 解析钩子的 stdout。
 *
 * 同时接受两种写法：
 * - rtk / opencode 插件式：`{"command": "..."}`；
 * - Claude / Codex 式：`{"hookSpecificOutput": {"permissionDecision": "...",
 *   "permissionDecisionReason": "...", "updatedInput": {"command": "..."}}}`。
 * 认不出就返回空决定，不影响调用。
 */
export function parseHookOutput(stdout: string): HookDecision {
  const text = stdout.trim();
  if (!text) return { permission: null };
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return { permission: null };
  let parsed: unknown;
  try { parsed = JSON.parse(text.slice(start, end + 1)); } catch { return { permission: null }; }
  if (!isRecord(parsed)) return { permission: null };
  const decision: HookDecision = { permission: null };
  if (typeof parsed.command === 'string' && parsed.command.trim()) decision.updatedCommand = parsed.command.trim();
  const specific = isRecord(parsed.hookSpecificOutput) ? parsed.hookSpecificOutput : null;
  const rawPermission = specific?.permissionDecision ?? parsed.permissionDecision;
  if (rawPermission === 'allow' || rawPermission === 'deny' || rawPermission === 'ask') {
    decision.permission = rawPermission;
  }
  const reason = specific?.permissionDecisionReason ?? parsed.permissionDecisionReason ?? parsed.reason;
  if (typeof reason === 'string' && reason.trim()) decision.reason = reason.trim().slice(0, 2000);
  const updated = isRecord(specific?.updatedInput) ? specific.updatedInput : isRecord(parsed.updatedInput) ? parsed.updatedInput : null;
  if (updated && typeof updated.command === 'string' && updated.command.trim()) decision.updatedCommand = updated.command.trim();
  return decision;
}

/** 合并同一事件多条钩子的决定：拒绝 > 询问 > 允许；后一条的改写覆盖前一条。 */
export function mergeHookDecisions(decisions: readonly HookDecision[]): HookDecision {
  const merged: HookDecision = { permission: null };
  const rank: Record<Exclude<HookPermission, null>, number> = { allow: 1, ask: 2, deny: 3 };
  for (const decision of decisions) {
    if (decision.updatedCommand) merged.updatedCommand = decision.updatedCommand;
    if (decision.permission) {
      if (!merged.permission || rank[decision.permission] >= rank[merged.permission]) {
        merged.permission = decision.permission;
        if (decision.reason) merged.reason = decision.reason;
      }
    }
  }
  return merged;
}
