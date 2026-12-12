/** 自动判断候选是否可以进入长期记忆。弱证据和不可信来源保留判定记录。 */

import { containsSecret, redactSecrets } from '../../shared/redact';
import type { MemoryCandidate, MemoryKind, MemoryScope, MemorySettings } from '../../shared/memory';
import { normalizeKey } from './store';

/** 只有这些理由能生成候选；`tool-data` / `page-data` 永远不生成。 */
export type CandidateReason =
  | 'explicit-remember'
  | 'stable-preference'
  | 'stable-constraint'
  | 'stable-decision'
  | 'durable-fact'
  | 'task-decision'
  | 'verified-solution'
  | 'assistant-inference';

export interface RawCandidate {
  text: string;
  quote: string;
  kind: MemoryKind;
  scope: MemoryScope;
  scopeId: string;
  confidence: number;
  reason: CandidateReason;
  requiresConfirmation: boolean;
  sourceMessageIds: string[];
  riskLevel: MemoryCandidate['riskLevel'];
}

export interface PolicyDecision {
  action: 'auto-approve' | 'reject';
  reason: string;
  riskLevel: MemoryCandidate['riskLevel'];
}

/** 敏感内容一律不写入；这里用同一套 redact 规则，不另造关键词表。 */
export function containsSensitive(text: string): boolean {
  return containsSecret(text) || /\b(password|passwd|口令|密钥|私钥)\s*[:=：]\s*\S{4,}/i.test(text);
}

export function sanitizeForMemory(text: string): string {
  return redactSecrets(text).replace(/\r\n/g, '\n').trim();
}

/** 去重键：同 scope 同 key 视为同一条（跨 scope 不合并）。 */
export function dedupeKeyOf(input: {
  scope: MemoryScope;
  scopeId?: string;
  normalizedKey: string;
}): string {
  return `${input.scope}|${input.scopeId ?? ''}|${input.normalizedKey}`;
}

export interface DecideInput {
  reason: CandidateReason;
  kind: MemoryKind;
  scope: MemoryScope;
  scopeId?: string;
  confidence: number;
  sourceMessageIds: string[];
  text: string;
  settings: MemorySettings;
}

export function isTaskLocalMemoryText(text: string): boolean {
  return /(?:本次|这次|仅本轮|此任务|这项任务|这个任务|当前任务)/.test(text)
    || /(?:按|照|依|用)默认(?:的)?(?:设置|配置|语言|风格|方式|格式|偏好)/.test(text);
}

/**
 * GLOBAL 的第二种证据：用户自己的默认偏好。
 *
 * 不是所有“说得很肯定”的话都能跨项目；只有第一人称默认/习惯，或明确的
 * 跨项目词，才足以脱离当前项目。普通 durable 文本在缺少项目身份时会被
 * `global-scope-unverified` 拒绝，而不是被 secret 地放大到所有项目。
 */
export function hasExplicitGlobalScopeEvidence(text: string): boolean {
  if (/(这个项目|本项目|当前项目|这个工作区|本工作区|当前工作区)/i.test(text)) return false;
  const crossProject = /(所有项目|任何项目|跨项目|不分项目|所有仓库|每个项目|各个项目|全局(?:规则|记忆|偏好|默认|范围|生效)|通用(?:规则|默认|偏好))/i.test(text);
  if (crossProject) return true;

  const personalDefault = /(?:我|我的)[^。！？!?\n]{0,24}(?:通常|一般|平时|习惯|偏好|喜欢|默认|一直|始终|以后都|一律)/i.test(text);
  if (personalDefault) return true;

  const communicationDefault = /(?:默认|以后都|往后都|从现在开始|长期|一直|始终|一律)[^。！？!?\n]{0,32}(?:中文|英文|语言|回复|回答|沟通|交流|语气|格式|风格|提交信息|commit\s*message)/i.test(text);
  if (communicationDefault) return true;

  return /^(?:请)?(?:以后|往后|从现在开始|长期)(?:都|也|一律)?[^。！？!?\n]{0,40}(?:不要|不许|禁止|只能|必须|不得|不允许)/i.test(text);
}

/** 明确的修订语句；只有它（或同来源链/用户确认）才能自动替代旧版本。 */
export function hasRevisionEvidence(text: string): boolean {
  return /(改为|改成|换成|修订为|更新为|调整为|以后改用|不再使用|不再采用|替换为|instead\s+of|replace\s+with|change\s+to)/i.test(text);
}

/** 工作区规则必须有可验证的 workspaceId；缺失时只留拒绝候选。 */
export function hasWorkspaceScopeEvidence(text: string, workspaceId?: string): boolean {
  return /(这个工作区|本工作区|当前工作区)/i.test(text) && Boolean(workspaceId?.trim());
}

/**
 * 唯一策略入口。
 *
 * 拒绝优先于批准：先看有没有 messageId、有没有密钥、是不是低置信推断。
 * 顺序错了会出现"带密钥但被显式批准"的记录。
 */
export function decideCandidate(input: DecideInput): PolicyDecision {
  if (input.sourceMessageIds.length === 0) {
    return { action: 'reject', reason: 'no-source-message', riskLevel: 'high' };
  }
  if (containsSensitive(input.text)) {
    return { action: 'reject', reason: 'dropped-secret', riskLevel: 'high' };
  }
  if (input.reason === 'assistant-inference' && input.confidence < 0.5) {
    return { action: 'reject', reason: 'low-confidence-inference', riskLevel: 'high' };
  }

  if (!input.settings.enabled) {
    return { action: 'reject', reason: 'memory-disabled', riskLevel: 'low' };
  }
  if (input.confidence < 0.6) {
    return { action: 'reject', reason: 'low-confidence', riskLevel: 'medium' };
  }
  const scoped = input.scope === 'GLOBAL'
    || ((input.scope === 'PROJECT' || input.scope === 'WORKSPACE') && Boolean(input.scopeId?.trim()));
  if (!scoped) return { action: 'reject', reason: 'scope-unknown', riskLevel: 'medium' };
  if (input.scope === 'GLOBAL' && !hasExplicitGlobalScopeEvidence(input.text)) {
    return { action: 'reject', reason: 'global-scope-unverified', riskLevel: 'medium' };
  }
  if (isTaskLocalMemoryText(input.text)) {
    return { action: 'reject', reason: 'task-local', riskLevel: 'low' };
  }
  return { action: 'auto-approve', reason: 'automatic-memory', riskLevel: 'low' };
}

/** 候选内容归一化：脱敏并保留全文；quote 仅作为单行原文摘要。 */
export function prepareCandidateText(text: string): { content: string; quote: string } {
  const clean = sanitizeForMemory(text);
  return {
    content: clean,
    quote: clean.replace(/\s+/g, ' ').trim().slice(0, 200)
  };
}

/**
 * 候选 → 记录字段（确认时用）。
 *
 * 工程记忆带 `projectRoot` 与 `codeRefs` 时，`scopeId` 必须是 projectId；
 * 这里不重新算 id，调用方给什么用什么，避免两处算法漂移。
 */
export function candidateToRecordInput(
  candidate: MemoryCandidate
): {
  kind: MemoryKind;
  scope: MemoryScope;
  scopeId: string;
  title: string;
  content: string;
  normalizedKey: string;
  sourceRefs: string[];
  confidence: number;
  riskLevel: MemoryCandidate['riskLevel'];
  tags: string[];
} {
  return {
    kind: candidate.proposedKind,
    scope: candidate.proposedScope,
    scopeId: candidate.proposedScopeId,
    title: candidate.proposedTitle,
    content: candidate.proposedContent,
    normalizedKey: normalizeKey(candidate.proposedTitle),
    sourceRefs: candidate.sourceRefs,
    confidence: candidate.confidence,
    riskLevel: candidate.riskLevel,
    tags: []
  };
}
