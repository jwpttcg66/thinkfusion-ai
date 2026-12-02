/**
 * 单模型执行策略。
 *
 * 这里只描述“哪些可选协作调用被关闭”，不决定任务怎么调度。风险分级、计划
 * 校验、权限和恢复仍由各自既有模块负责；把判断堆到这里会变成第二套策略引擎。
 */

export type CollaborationProfile = 'existing' | 'single-model';

export interface EffectiveExecutionPolicy {
  version: 1;
  profile: CollaborationProfile;
  /** 实际规划/执行主成员的稳定 id，例如 `cli:qoder`、`web:kimi`、`provider:model`。 */
  selectedSourceId: string;
  origin: 'submission' | 'preference' | 'legacy';
}

export interface CollaborationProfileResolution {
  profile: CollaborationProfile;
  diagnostic?: string;
}

export function isSingleModelProfile(value: unknown): value is 'single-model' {
  return value === 'single-model';
}

export function isEffectiveExecutionPolicy(value: unknown): value is EffectiveExecutionPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const policy = value as Partial<EffectiveExecutionPolicy>;
  return policy.version === 1
    && (policy.profile === 'existing' || policy.profile === 'single-model')
    && typeof policy.selectedSourceId === 'string'
    && policy.selectedSourceId.trim().length > 0
    && (policy.origin === 'submission' || policy.origin === 'preference' || policy.origin === 'legacy');
}

/**
 * 缺失字段保持旧行为；损坏值失败关闭到单模型，并留下可展示诊断。
 *
 * 不能把非法值归成 `existing`：那会把损坏配置解释成“允许额外模型调用”。
 */
export function normalizeCollaborationProfile(value: unknown): CollaborationProfileResolution {
  if (value === undefined) return { profile: 'existing' };
  if (value === 'existing' || value === 'single-model') return { profile: value };
  return {
    profile: 'single-model',
    diagnostic: `单模型配置值非法（${String(value)}），已按单模型执行并关闭可选协作调用`
  };
}

export function collaborationProfileDiagnostic(value: unknown): string | null {
  return normalizeCollaborationProfile(value).diagnostic ?? null;
}

/**
 * 用户原文是否明确要求“多个模型/多视角”。
 *
 * 这不是新的意图分类器，只在单模型配置下做一次窄口径冲突保护：命中常见的
 * 显式措辞就停下让用户选，没命中仍交给既有路由与澄清逻辑。
 */
export function requiresMultiView(text: string): boolean {
  return /多视角|多方独立(?:意见|审核|评审)|多个模型(?:分别|同时|一起|交叉|比较)|用多个模型|换(?:一个|个)模型(?:复核|验证|审核)|第二个模型|第二意见/i
    .test(text);
}

export function singleModelTask(task: { executionPolicy?: EffectiveExecutionPolicy } | null | undefined): boolean {
  return task?.executionPolicy?.profile === 'single-model';
}

export function effectivePolicyForTask(
  profile: CollaborationProfile | undefined,
  selectedSourceId: string,
  origin: EffectiveExecutionPolicy['origin']
): EffectiveExecutionPolicy | undefined {
  if (!profile) return undefined;
  const sourceId = selectedSourceId.trim();
  if (!sourceId) throw new Error('执行策略缺少实际主源 id');
  return { version: 1, profile, selectedSourceId: sourceId, origin };
}

