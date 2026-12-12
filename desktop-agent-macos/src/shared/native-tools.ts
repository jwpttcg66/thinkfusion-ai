/** 工具参数 schema 导出草稿；Runtime 的完整校验与权限仍是后续必需闸门。 */
import type { ZodTypeAny } from 'zod';
import { StepSchema } from './contracts';
import type { NativeTool } from './tool-session';
import { nativeToolName } from './tool-call';
function schema(type: ZodTypeAny): Record<string, unknown> {
  const d = type._def as any;
  switch (d.typeName) {
    case 'ZodOptional': case 'ZodDefault': return schema(d.innerType);
    case 'ZodNullable': return { anyOf: [schema(d.innerType), { type: 'null' }] };
    case 'ZodEffects': return schema(d.schema);
    case 'ZodString': return { type: 'string', ...Object.fromEntries((d.checks ?? []).filter((c:any)=>c.kind==='min'||c.kind==='max').map((c:any)=>[c.kind==='min'?'minLength':'maxLength',c.value])) };
    case 'ZodNumber': return { type: (d.checks ?? []).some((c:any)=>c.kind==='int') ? 'integer' : 'number' };
    case 'ZodBoolean': return { type: 'boolean' };
    case 'ZodLiteral': return { type: typeof d.value, enum: [d.value] };
    case 'ZodEnum': return { type: 'string', enum: d.values };
    case 'ZodArray': return { type: 'array', items: schema(d.type) };
    case 'ZodUnion': return { anyOf: d.options.map(schema) };
    case 'ZodRecord': return { type: 'object', additionalProperties: schema(d.valueType) };
    case 'ZodObject': {
      const shape = type instanceof Object ? d.shape() as Record<string,ZodTypeAny> : {};
      const fields = Object.entries(shape).filter(([key])=>key!=='expectedHash');
      return { type: 'object', properties: Object.fromEntries(fields.map(([key,value])=>[key,schema(value)])), required: fields.filter(([,value])=>!value.isOptional()).map(([key])=>key), additionalProperties: false };
    }
    default: return {};
  }
}
/** 模型只看到业务参数；系统身份与并发校验 hash 不进入模型工具 schema。 */
export function nativeTools(allowed: readonly string[]): NativeTool[] {
  return StepSchema.options
    .filter(option => allowed.includes(option.shape.tool.value))
    .map(option => ({
      name: nativeToolName(option.shape.tool.value),
      tool: option.shape.tool.value,
      description: option.shape.tool.value === 'fs.remove'
        ? '删除用户要求移除的文件。保留构建产物，除非用户要求清理。'
        : option.shape.tool.value === 'shell.run'
          ? '在授权目录执行命令。停止验证进程时无需删除可执行文件。构建、测试与端口探测可独立执行，以记录各自的退出码。'
          : option.shape.tool.value,
      inputSchema: schema(option.shape.args)
    }));
}
