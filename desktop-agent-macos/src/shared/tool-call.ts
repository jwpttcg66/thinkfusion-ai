import { StepSchema, TOOL_NAMES, type PlanStep, type ToolName } from './contracts';
import type { ZodTypeAny } from 'zod';

/**
 * 模型可见的原生工具名。
 *
 * OpenAI 兼容端点要求 function name 只能含字母、数字、下划线和短横线，
 * 所以 `fs.writeFile` 这类应用内部工具名要换成一个稳定别名。别名只用于
 * 传输；应用身份、授权和事件里的 `tool` 仍是 canonical 名。
 */
export function nativeToolName(tool: ToolName): string {
  return tool.replaceAll('.', '_');
}

const byNativeName = new Map<string, ToolName>(
  TOOL_NAMES.map(tool => [nativeToolName(tool), tool])
);

const byCanonicalName = new Map<string, ToolName>(TOOL_NAMES.map(tool => [tool, tool]));

/** 只认登记过的原名或稳定别名；其他名字一律视为未登记工具。 */
export function canonicalToolName(name: string): ToolName | null {
  return byCanonicalName.get(name) ?? byNativeName.get(name) ?? null;
}

const argsSchema = new Map<ToolName, ZodTypeAny>();
for (const option of StepSchema.options) {
  const tool = option.shape.tool.value as ToolName;
  argsSchema.set(tool, option.shape.args as unknown as ZodTypeAny);
}

export type ToolArgumentCheck =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; error: string; issues: string[] };

/**
 * 只校验业务参数，不扩权、不猜命令。
 *
 * 工具参数 schema 与 Runtime 共用同一份 `StepSchema`，所以这里能拒绝未登记
 * 字段（taskId/grant/verified 之类），也不会出现「schema 允许、Runtime 拒绝」
 * 的两套定义。
 */
export function checkToolArguments(tool: ToolName, args: unknown): ToolArgumentCheck {
  const schema = argsSchema.get(tool);
  if (!schema) return { ok: false, error: `未登记的工具：${tool}`, issues: [] };
  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue: { path: Array<string | number>; message: string }) => {
      const at = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
      return `${at}${issue.message}`;
    });
    return { ok: false, error: `工具参数不合法：${issues.join('；')}`, issues };
  }
  return { ok: true, args: parsed.data as Record<string, unknown> };
}

/** 应用生成的可信调用身份；模型提供的 id 只作来源关联。 */
export interface ToolCallIdentity {
  taskId: string;
  runId: string;
  roundId: string;
  callId: string;
  /** Provider/CLI 原生调用 id，只用于关联，不是授权。 */
  sourceCallId?: string;
  participantId?: string;
  sourceType: 'web' | 'local' | 'cloud' | 'cli';
  sourceId?: string;
}

export interface ToolCallRequest extends ToolCallIdentity {
  tool: ToolName;
  args: Record<string, unknown>;
  requestedAt: number;
}

export type ToolCallStatus = 'completed' | 'failed' | 'rejected' | 'cancelled';

export interface ToolCallResult {
  call: ToolCallRequest;
  status: ToolCallStatus;
  /** 工具真实返回；失败时为 undefined，错误另放。 */
  result?: unknown;
  error?: string;
  errorCode?: string;
  verified: boolean;
  durationMs: number;
  /** Runtime/工具实际观察到变化的路径；应用归集交付时使用。 */
  changedPaths?: string[];
}

export function changedPathsOf(result: unknown): string[] {
  if (!result || typeof result !== 'object') return [];
  const value = result as Record<string, unknown>;
  const paths = new Set<string>();
  for (const key of ['path', 'changedPath', 'target']) {
    if (typeof value[key] === 'string' && value[key]) paths.add(value[key]);
  }
  if (Array.isArray(value.changedPaths)) {
    for (const item of value.changedPaths) {
      if (typeof item === 'string' && item) paths.add(item);
    }
  }
  if (Array.isArray(value.files)) {
    for (const item of value.files) {
      if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).path === 'string') {
        paths.add(String((item as Record<string, unknown>).path));
      }
    }
  }
  return [...paths];
}
