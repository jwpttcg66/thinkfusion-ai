import type { StepResult } from '../../shared/contracts';

const SHA256 = /^[a-f0-9]{64}$/;

export function isExpectedHashReference(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('step:');
}

/**
 * 把计划里的 `expectedHash: "step:<id>"` 解析成前序读取步骤真实返回的 sha256。
 *
 * 解析只发生在 Runtime 执行时：计划通过校验时还没有任何步骤结果，模型也不该
 * 被要求跨轮抄哈希。引用不到、前序步骤失败或结果里没有 sha256 时明确拒绝，
 * 不退化成“不校验直接写”。
 */
export function resolveExpectedHashReference(
  args: Record<string, unknown>,
  prior: readonly Pick<StepResult, 'stepId' | 'status' | 'result'>[]
): Record<string, unknown> {
  const reference = args.expectedHash;
  if (!isExpectedHashReference(reference)) return args;
  const stepId = reference.slice('step:'.length);
  const source = prior.find(item => item.stepId === stepId && item.status === 'completed');
  const result = source?.result && typeof source.result === 'object'
    ? source.result as { sha256?: unknown }
    : null;
  const hash = result?.sha256;
  if (typeof hash !== 'string' || !SHA256.test(hash)) {
    throw new Error(
      `expectedHash 引用 ${reference} 无法解析：前序步骤必须已完成并返回 sha256`
    );
  }
  return { ...args, expectedHash: hash };
}
