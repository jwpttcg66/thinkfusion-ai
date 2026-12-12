/**
 * MemoryService：应用级记忆门面（主进程单例）。
 *
 * 它是横切服务，不是第二套 Runtime：只管长期记忆的写入、召回、注入、治理与
 * 送达记录，不碰任务调度 / Journal / Verifier / EvidenceStore。
 *
 * 三条硬约束：
 * 1. 记忆库打不开 → `degraded`，回答照常，不注入、不写入、界面红字；
 * 2. 抽取、落库、usage 全部旁路，任何异常都不能把主链路带下去；
 * 3. 关闭记忆后不读、不写、不注入。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  MEMORY_DEFAULTS,
  RECALL_THRESHOLD,
  type MemoryCandidate,
  type MemoryContext,
  type MemoryRecord,
  type MemoryScope,
  type MemorySettings,
  type MemoryUsageEvent
} from '../../shared/memory';
import type { MemoryEnhancerAuditEvent } from '../../shared/memory-enhancer';
import type {
  GlobalMemoryProvenanceAudit,
  GlobalMemoryProvenanceClass
} from '../../shared/memory-api';
import type { MemoryUsageQuery } from '../../shared/memory-usage-view';
import type { SubAgentAnswer, SubAgentTask } from '../agents/types';
import { attachMemory, finalizeInjection, type AttachDeps, type AttachResult, type MemorySourceType } from './inject';
import type { PendingInjection } from './usage';
import { migrateLegacy, countOrphanLinks } from './migrate';
import {
  candidateToRecordInput,
  containsSensitive,
  decideCandidate,
  hasExplicitGlobalScopeEvidence,
  hasRevisionEvidence,
  isTaskLocalMemoryText,
  type CandidateReason
} from './policy';
import { extractFromMessage, extractFromTaskReport, type ExtractMessageInput, type ExtractResult, type TaskReportInput } from './extract';
import { fieldSimilarity, recallMemories, tokenize } from './recall';
import { degradedStatus, normalizeKey, openMemoryStore, MemoryStore } from './store';
import type {
  CandidateDecisionResult,
  CandidateInput,
  CandidateStatusFilter,
  ListRecordsQuery,
  MemoryExport,
  MemoryServiceOptions,
  MemoryServiceStatus,
  MemorySettingsPatch,
  MemoryStoreStatus,
  MigrationResult,
  RecallResult,
  RecordPatch,
  RememberInput
} from './types';
import { MEMORY_CONFLICT_HOLD_TAG } from './types';

/** degraded 时的空实现：让注入链路仍能走完（判 skipped），不落库也不抛错。 */
const NULL_STORE: Pick<MemoryStore, 'allForScopes' | 'upsertUsage'> = {
  allForScopes: () => [],
  upsertUsage: () => undefined
};

const IMPORT_KINDS = new Set([
  'preference',
  'decision',
  'constraint',
  'fact',
  'procedure',
  'problem_solution',
  'open_question'
]);
const IMPORT_SCOPES = new Set(['GLOBAL', 'PROJECT', 'WORKSPACE']);
const IMPORT_STATUSES = new Set(['candidate', 'active', 'superseded', 'refuted', 'expired', 'archived']);
const IMPORT_RISKS = new Set(['low', 'medium', 'high']);

function importedStringArray(value: unknown): string[] | null {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
    ? value.map(item => item.trim()).filter(Boolean)
    : null;
}

function optionalTimestamp(value: unknown): number | undefined | null {
  if (value === undefined || value === null) return undefined;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 导入不是低层 SQL 恢复：它和新写入走同一套范围、来源、敏感内容与
 * GLOBAL 证据门槛。单条不合格只跳过该条，并留下可查审计。
 */
function prepareImportedRecord(
  raw: unknown
): { record: MemoryRecord } | { memoryId?: string; reason: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { reason: 'record-invalid' };
  const value = raw as Record<string, unknown>;
  const memoryId = typeof value.memoryId === 'string' ? value.memoryId.trim() : '';
  const title = typeof value.title === 'string' ? value.title.trim() : '';
  const content = typeof value.content === 'string' ? value.content.trim() : '';
  if (!memoryId || !title || !content) return { ...(memoryId ? { memoryId } : {}), reason: 'record-invalid' };

  const kind = typeof value.kind === 'string' && IMPORT_KINDS.has(value.kind) ? value.kind : '';
  const scope = typeof value.scope === 'string' && IMPORT_SCOPES.has(value.scope) ? value.scope : '';
  const status = typeof value.status === 'string' && IMPORT_STATUSES.has(value.status) ? value.status : '';
  const riskLevel = typeof value.riskLevel === 'string' && IMPORT_RISKS.has(value.riskLevel) ? value.riskLevel : '';
  if (!kind || !scope || !status || !riskLevel) return { memoryId, reason: 'record-invalid' };

  const scopeId = typeof value.scopeId === 'string' ? value.scopeId.trim() : null;
  if (scopeId === null) return { memoryId, reason: 'scope-invalid' };
  if (scope === 'GLOBAL' ? scopeId !== '' : !scopeId) return { memoryId, reason: 'scope-invalid' };

  const sourceRefs = importedStringArray(value.sourceRefs);
  const evidenceRefs = importedStringArray(value.evidenceRefs);
  const tags = importedStringArray(value.tags);
  const supersedes = importedStringArray(value.supersedes);
  const codeRefs = Array.isArray(value.codeRefs)
    && value.codeRefs.every(item => item && typeof item === 'object' && !Array.isArray(item)
      && typeof (item as Record<string, unknown>).symbolKey === 'string')
    ? value.codeRefs as MemoryRecord['codeRefs']
    : null;
  if (!sourceRefs || !evidenceRefs || !tags || !supersedes || !codeRefs) {
    return { memoryId, reason: 'record-invalid' };
  }

  const confidence = typeof value.confidence === 'number' && Number.isFinite(value.confidence)
    && value.confidence >= 0 && value.confidence <= 1
    ? value.confidence
    : null;
  const createdAt = optionalTimestamp(value.createdAt);
  const updatedAt = optionalTimestamp(value.updatedAt);
  const validFrom = optionalTimestamp(value.validFrom);
  const expiresAt = optionalTimestamp(value.expiresAt);
  const lastConfirmedAt = optionalTimestamp(value.lastConfirmedAt);
  if (confidence === null || createdAt === null || createdAt === undefined
    || updatedAt === null || updatedAt === undefined
    || validFrom === null || expiresAt === null || lastConfirmedAt === null) {
    return { memoryId, reason: 'record-invalid' };
  }
  const projectRoot = value.projectRoot === undefined || value.projectRoot === null
    ? undefined
    : typeof value.projectRoot === 'string' ? value.projectRoot.trim() : null;
  const supersededBy = value.supersededBy === undefined || value.supersededBy === null
    ? undefined
    : typeof value.supersededBy === 'string' ? value.supersededBy : null;
  if (projectRoot === null || supersededBy === null) return { memoryId, reason: 'record-invalid' };

  const text = `${title}\n${content}`;
  if (value.sensitivity === 'sensitive' || containsSensitive(text)) {
    return { memoryId, reason: 'sensitive-content' };
  }

  if (status === 'active') {
    if (confidence < 0.6) return { memoryId, reason: 'low-confidence' };
    if (riskLevel === 'high') return { memoryId, reason: 'risk-too-high' };
    if (!sourceRefs.some(ref => !ref.startsWith('scope:'))) return { memoryId, reason: 'source-missing' };
    if (isTaskLocalMemoryText(text)) return { memoryId, reason: 'task-local' };
    if (scope === 'GLOBAL' && !hasExplicitGlobalScopeEvidence(text)) {
      return { memoryId, reason: 'global-scope-unverified' };
    }
  }

  return {
    record: {
      memoryId,
      kind: kind as MemoryRecord['kind'],
      scope: scope as MemoryRecord['scope'],
      scopeId,
      ...(projectRoot ? { projectRoot } : {}),
      title,
      content,
      normalizedKey: normalizeKey(title),
      sourceRefs,
      evidenceRefs,
      codeRefs,
      tags,
      confidence,
      status: status as MemoryRecord['status'],
      riskLevel: riskLevel as MemoryRecord['riskLevel'],
      sensitivity: 'normal',
      createdAt,
      updatedAt,
      ...(validFrom === undefined ? {} : { validFrom }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
      ...(lastConfirmedAt === undefined ? {} : { lastConfirmedAt }),
      supersedes,
      ...(supersededBy ? { supersededBy } : {}),
      schemaVersion: typeof value.schemaVersion === 'number' ? value.schemaVersion : 0
    }
  };
}

export interface AttachExtra {
  sourceType: MemorySourceType;
  agentId: string;
  providerId?: string;
  modelId?: string;
}

export interface ConflictingGroup {
  scope: string;
  scopeId: string;
  normalizedKey: string;
  memoryIds: string[];
}

export class MemoryService {
  readonly file: string;
  readonly legacyFile?: string;
  readonly settingsFile: string;
  private readonly now: () => number;
  private readonly sourceMessages: MemoryServiceOptions['sourceMessages'];
  private settings: MemorySettings;
  private baseStatus: MemoryStoreStatus;
  private migration: MigrationResult;
  /**
   * requestId 的序号。**从随机基数起步**，不是从 0。
   *
   * 真机验收踩到：重启后 seq 从 1 重来，`req_0_<agent>_1` 与上一轮同值，
   * `upsertUsage` 把上一条 usage 直接覆盖——历史送达证据就丢了。
   * 格式仍是 `req_<turn>_<agent>_<seq>`，只是 seq 跨进程不保证连续。
   */
  private seq = Math.floor(Math.random() * 1_000_000);
  private store: MemoryStore | null;

  constructor(options: MemoryServiceOptions) {
    this.file = options.file;
    this.legacyFile = options.legacyFile;
    this.settingsFile = options.settingsFile ?? path.join(path.dirname(options.file), 'settings.json');
    this.now = options.now ?? Date.now;
    this.sourceMessages = options.sourceMessages;
    this.settings = { ...MEMORY_DEFAULTS };

    const opened = openMemoryStore(this.file, { now: this.now });
    this.store = opened.store;
    this.migration = { status: 'absent' };

    if (!this.store) {
      this.baseStatus = degradedStatus(this.file, opened.error ?? 'unknown');
      return;
    }

    this.settings = this.loadSettings();
    this.baseStatus = this.readStoreStatus();
    try {
      this.migration = migrateLegacy({
        store: this.store,
        ...(this.legacyFile ? { legacyFile: this.legacyFile } : {}),
        backupDir: path.join(path.dirname(this.file), 'backups'),
        now: this.now
      });
      this.baseStatus = this.readStoreStatus();
      if (this.legacyFile) {
        const orphanLinks = countOrphanLinks(this.legacyFile, this.store);
        this.store.recordAudit('migration.orphan-links', undefined, `orphanLinks=${String(orphanLinks)}`);
      }
    } catch (error) {
      this.migration = {
        status: 'failed',
        detail: error instanceof Error ? error.message : String(error)
      };
      this.baseStatus = { ...this.baseStatus, migration: 'failed', migrationDetail: this.migration.detail };
    }
    this.settleLegacyCandidates();
  }

  // ---- 设置与状态 ----

  private loadSettings(): MemorySettings {
    try {
      const raw = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8')) as Partial<MemorySettings>;
      const merged = { ...MEMORY_DEFAULTS };
      for (const key of Object.keys(MEMORY_DEFAULTS) as Array<keyof MemorySettings>) {
        const value = raw[key];
        if (typeof value === typeof MEMORY_DEFAULTS[key]) (merged as Record<string, unknown>)[key] = value;
      }
      if (merged.minScore === MEMORY_DEFAULTS.minScore) merged.minScore = RECALL_THRESHOLD;
      return merged;
    } catch {
      return { ...MEMORY_DEFAULTS };
    }
  }

  private writeSettings(): void {
    fs.mkdirSync(path.dirname(this.settingsFile), { recursive: true });
    const tmp = `${this.settingsFile}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(this.settings, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, this.settingsFile);
  }

  private readStoreStatus(): MemoryStoreStatus {
    if (!this.store) return degradedStatus(this.file, this.baseStatus?.detail ?? 'unavailable');
    const counts = this.store.counts();
    return {
      state: 'ready',
      file: this.file,
      schemaVersion: this.store.schemaVersion(),
      records: counts.records,
      candidates: counts.candidates,
      migration: 'absent'
    };
  }

  status(): MemoryServiceStatus {
    /**
     * 计数必须**每次现读**，不能用构造时的 `baseStatus` 快照。
     *
     * 真机验收发现的缺陷：`baseStatus` 在启动时算一次，之后写入再多，
     * 设置页的「记录 / 待审候选」仍显示 0——而 `listRecords` 明明有数据。
     * 单测只断言了 `store.counts()`，没断言 `service.status()`，所以漏了。
     */
    const live = this.store
      ? { ...this.baseStatus, ...this.store.counts() }
      : this.baseStatus;
    return {
      ...live,
      migration: this.migration.status,
      ...(this.migration.detail ? { migrationDetail: this.migration.detail } : {}),
      settings: { ...this.settings },
      enabled: live.state === 'ready' && this.settings.enabled
    };
  }

  getSettings(): MemorySettings {
    return { ...this.settings };
  }

  updateSettings(patch: MemorySettingsPatch): MemorySettings {
    const next = { ...this.settings };
    for (const key of Object.keys(MEMORY_DEFAULTS) as Array<keyof MemorySettings>) {
      if (patch[key] !== undefined) (next as Record<string, unknown>)[key] = patch[key];
    }
    const enabling = !this.settings.enabled && next.enabled;
    this.settings = next;
    if (enabling) this.settleLegacyCandidates();
    try {
      this.writeSettings();
    } catch (error) {
      this.store?.recordAudit('settings.write-failed', undefined, String(error));
    }
    return { ...next };
  }

  /** 只读查看底层 store（测试与迁移核对用）。 */
  rawStore(): MemoryStore | null {
    return this.store;
  }

  // ---- 注入与送达 ----

  attach(task: SubAgentTask, extra: AttachExtra): AttachResult {
    const deps: AttachDeps = {
      store: this.store ?? NULL_STORE,
      settings: { ...this.settings, enabled: this.status().enabled },
      sourceType: extra.sourceType,
      agentId: extra.agentId,
      ...(extra.providerId ? { providerId: extra.providerId } : {}),
      ...(extra.modelId ? { modelId: extra.modelId } : {}),
      now: this.now,
      seq: () => ++this.seq
    };
    return attachMemory(task, deps);
  }

  finalize(
    pending: PendingInjection,
    answer: Pick<SubAgentAnswer, 'systemHash' | 'supportsSystemHash'> | undefined,
    extra: { providerId?: string; modelId?: string; error?: string } = {}
  ): MemoryUsageEvent {
    return finalizeInjection(pending, answer, {
      store: this.store ?? NULL_STORE,
      ...(extra.providerId ? { providerId: extra.providerId } : {}),
      ...(extra.modelId ? { modelId: extra.modelId } : {}),
      ...(extra.error ? { error: extra.error } : {})
    });
  }

  /** 直接按问题召回（设置页/测试用，不注入）。 */
  recall(query: {
    question: string;
    conversationId: string;
    projectId?: string;
    workspaceId?: string;
    now?: number;
    /** 项目当前 HEAD，用于决策类记忆的 stale 判定（MEM-05）。 */
    headCommit?: string;
  }): RecallResult {
    if (!this.store) return { included: [], omitted: [], scores: [], threshold: this.settings.minScore };
    const scopes: Array<{ scope: MemoryScope; scopeId: string }> = [{ scope: 'GLOBAL', scopeId: '' }];
    if (query.projectId) scopes.push({ scope: 'PROJECT', scopeId: query.projectId });
    if (query.workspaceId) scopes.push({ scope: 'WORKSPACE', scopeId: query.workspaceId });
    return recallMemories(this.store.allForScopes(scopes), query, {
      threshold: this.settings.minScore,
      now: query.now ?? this.now(),
      ...(query.headCommit ? { headCommit: query.headCommit } : {})
    });
  }

  // ---- 记录 ----

  remember(input: RememberInput): MemoryRecord | null {
    if (!this.canWrite()) return null;
    return this.store!.createRecord(input);
  }

  private canWrite(): boolean {
    return this.store !== null && this.settings.enabled;
  }

  getRecord(memoryId: string): MemoryRecord | null {
    return this.store?.getRecord(memoryId) ?? null;
  }

  listRecords(query: ListRecordsQuery = {}): MemoryRecord[] {
    return this.store?.listRecords(query) ?? [];
  }

  patchRecord(memoryId: string, patch: RecordPatch): MemoryRecord | null {
    if (!this.canWrite()) return null;
    return this.store!.patchRecord(memoryId, patch);
  }

  deleteRecord(memoryId: string): boolean {
    if (!this.canWrite()) return false;
    return this.store!.deleteRecord(memoryId);
  }

  // ---- 候选与抽取 ----

  addCandidate(input: CandidateInput): CandidateDecisionResult {
    if (!this.canWrite()) {
      return { candidate: null, reason: 'memory-disabled' };
    }
    // 同 scope + 同标题但内容不同，不等于用户修订。先保留候选并判定证据：
    // 只有明确修订语句或同一任务来源链才允许 supersede；
    // requiresConfirmation 只表示旧候选待确认，不是用户已经确认。
    const normalizedKey = normalizeKey(input.proposedTitle);
    const scopeRecords = this.store!
      .listRecords({
        scope: input.proposedScope,
        scopeId: input.proposedScopeId ?? '',
        status: 'active'
      });
    let existingActive = scopeRecords.find(record => record.normalizedKey === normalizedKey);
    let revisionTargetId: string | undefined;
    let possibleRevisionTargets: MemoryRecord[] = existingActive ? [existingActive] : [];
    const revisionSignal = hasRevisionEvidence(input.proposedContent);
    if (!existingActive && (revisionSignal || Boolean(input.sourceTaskId))) {
      const related = scopeRecords
        .filter(record => record.content !== input.proposedContent)
        .map(record => ({
          record,
          score: Math.max(
            fieldSimilarity(tokenize(input.proposedTitle), record.title),
            fieldSimilarity(tokenize(input.proposedContent), record.content)
          )
        }))
        .filter(item => item.score >= 0.35)
        .sort((left, right) => right.score - left.score);
      const best = related[0];
      const second = related[1];
      const uniqueBest = Boolean(best && (!second || best.score - second.score >= 0.12));
      if (best && uniqueBest) {
        existingActive = best.record;
        revisionTargetId = best.record.memoryId;
        possibleRevisionTargets = [best.record];
      } else if (best) {
        possibleRevisionTargets = related.map(item => item.record);
      }
    }
    const contentChanged = possibleRevisionTargets.some(
      record => record.content !== input.proposedContent
    );
    const sameSourceChain = Boolean(input.sourceTaskId)
      && possibleRevisionTargets.some(
        record => record.sourceRefs.includes(`task:${input.sourceTaskId}`)
      );
    const revisionConfirmed = contentChanged
      && (revisionSignal || sameSourceChain);
    const revisionAmbiguous = !existingActive && possibleRevisionTargets.length > 1;
    const changeFingerprint = contentChanged
      ? createHash('sha256').update(input.proposedContent).digest('hex').slice(0, 16)
      : null;
    const dedupeKey = changeFingerprint ? `${input.dedupeKey}|rev|${changeFingerprint}` : input.dedupeKey;
    const { candidate, duplicate } = this.store!.addCandidate({ ...input, dedupeKey, requiresConfirmation: false });
    if (duplicate && candidate.status !== 'pending') return { candidate, reason: 'duplicate' };
    if (contentChanged && possibleRevisionTargets.length > 0) {
      if (revisionAmbiguous) {
        const reason = revisionConfirmed ? 'revision-target-ambiguous' : 'revision-unconfirmed';
        const skipped = this.skipCandidate(candidate, reason);
        this.pauseConflictedRecall(possibleRevisionTargets, reason, candidate.candidateId);
        return skipped;
      }
      if (!revisionConfirmed) {
        const skipped = this.skipCandidate(candidate, 'revision-unconfirmed');
        this.pauseConflictedRecall(possibleRevisionTargets, 'revision-unconfirmed', candidate.candidateId);
        return skipped;
      }
    }
    return this.decideAndSettle(candidate, false, revisionConfirmed, revisionTargetId);
  }

  /** 未决修订不猜测胜者：暂停相关 active 的下一次召回，保留记录和审计。 */
  private pauseConflictedRecall(
    records: readonly MemoryRecord[],
    reason: string,
    candidateId: string
  ): void {
    for (const record of records) {
      try {
        if (!record.tags.includes(MEMORY_CONFLICT_HOLD_TAG)) {
          this.store!.patchRecord(record.memoryId, {
            tags: [...record.tags, MEMORY_CONFLICT_HOLD_TAG]
          });
        }
        this.store!.recordAudit(
          'memory.recall-paused',
          record.memoryId,
          `${reason}:${candidateId}`
        );
      } catch {
        this.store?.recordAudit(
          'memory.recall-pause-failed',
          record.memoryId,
          `${reason}:${candidateId}`
        );
      }
    }
  }

  listCandidates(status: CandidateStatusFilter = 'pending'): MemoryCandidate[] {
    return this.store?.listCandidates(status) ?? [];
  }

  private decideAndSettle(
    candidate: MemoryCandidate,
    legacy = false,
    allowRevision = false,
    revisionTargetId?: string
  ): CandidateDecisionResult {
    const decision = decideCandidate({
      reason: candidate.reason as CandidateReason,
      kind: candidate.proposedKind,
      scope: candidate.proposedScope,
      scopeId: candidate.proposedScopeId,
      confidence: candidate.confidence,
      sourceMessageIds: candidate.sourceMessageIds,
      text: candidate.proposedContent,
      settings: this.settings
    });
    if (decision.action === 'reject') return this.skipCandidate(candidate, decision.reason);
    if (candidate.riskLevel === 'high' || containsSensitive(candidate.quote)) {
      return this.skipCandidate(candidate, 'risk-or-sensitive');
    }
    if (legacy && !this.matchesOriginalUserRule(candidate)) {
      return this.skipCandidate(candidate, 'legacy-source-unverified');
    }
    return this.writeCandidate(candidate, legacy, allowRevision, revisionTargetId);
  }

  private matchesOriginalUserRule(candidate: MemoryCandidate): boolean {
    const messages = this.sourceMessages?.(candidate.sourceConversationId) ?? [];
    return messages.some(message => message.role === 'user' && candidate.sourceMessageIds.includes(message.messageId)
      && extractFromMessage({
        conversationId: candidate.sourceConversationId,
        role: 'user',
        messageId: message.messageId,
        text: message.text,
        ...(candidate.proposedScope === 'PROJECT' ? { projectId: candidate.proposedScopeId } : {}),
        ...(candidate.proposedScope === 'WORKSPACE' ? { workspaceId: candidate.proposedScopeId } : {})
      }, this.settings).candidates.some(current =>
        current.proposedScope === candidate.proposedScope
        && current.proposedScopeId === candidate.proposedScopeId
        && current.proposedContent === candidate.proposedContent
      ));
  }

  private settleLegacyCandidates(): void {
    if (!this.canWrite()) return;
    try {
      for (let batch = this.listCandidates('pending'); batch.length > 0; batch = this.listCandidates('pending')) {
        for (const candidate of batch) this.decideAndSettle(candidate, true);
      }
    } catch (error) {
      this.store?.recordAudit('candidate.automatic-resolution-failed', undefined, String(error));
    }
  }

  private skipCandidate(candidate: MemoryCandidate, reason: string): CandidateDecisionResult {
    const settled = this.store!.setCandidateStatus(candidate.candidateId, 'rejected') ?? candidate;
    this.store!.recordAudit('candidate.auto-skipped', candidate.candidateId, reason);
    return { candidate: settled, reason };
  }

  private writeCandidate(
    candidate: MemoryCandidate,
    legacy: boolean,
    allowRevision: boolean,
    revisionTargetId?: string
  ): CandidateDecisionResult {
    const candidateId = candidate.candidateId;
    const fields = candidateToRecordInput(candidate);
    const tags = [candidate.reason, 'auto-written'];
    const activeByKey = this.store!
      .listRecords({
        scope: candidate.proposedScope,
        scopeId: candidate.proposedScopeId,
        status: 'active'
      })
      .find(record => record.normalizedKey === fields.normalizedKey);
    const active = activeByKey
      ?? (revisionTargetId ? this.store!.getRecord(revisionTargetId) : null);
    if (active && active.content === fields.content) {
      // 重复表达：已有同一规则的有效版本，不新增第二条。
      if (active.tags.includes(MEMORY_CONFLICT_HOLD_TAG)) {
        this.store!.patchRecord(active.memoryId, {
          tags: active.tags.filter(tag => tag !== MEMORY_CONFLICT_HOLD_TAG)
        });
        this.store!.recordAudit('memory.recall-resumed', active.memoryId, candidateId);
      }
      const approved = this.store!.setCandidateStatus(candidateId, 'approved') ?? candidate;
      this.store!.recordAudit('candidate.approved-existing', active.memoryId, candidateId);
      return { candidate: approved, record: active, reason: 'already-active' };
    }
    if (active && legacy) return this.skipCandidate(candidate, 'legacy-conflicts-with-active');
    if (active && allowRevision) {
      const replaced = this.supersede(active.memoryId, {
        ...fields,
        ...(candidate.projectRoot ? { projectRoot: candidate.projectRoot } : {}),
        sourceRefs: candidate.sourceRefs,
        tags: [...tags, 'revision'],
        status: 'active',
        riskLevel: candidate.riskLevel,
        sensitivity: 'normal'
      });
      if (replaced) {
        const approved = this.store!.setCandidateStatus(candidateId, 'approved') ?? candidate;
        this.store!.recordAudit('candidate.revised', replaced.record.memoryId, candidateId);
        return { candidate: approved, record: replaced.record, reason: 'superseded' };
      }
    }
    if (active) {
      // 没有修订证据时保留旧 active；新候选明确拒绝，不能静默覆盖。
      return this.skipCandidate(candidate, 'revision-unconfirmed');
    }
    const record = this.store!.createRecord({
      ...fields,
      ...(candidate.projectRoot ? { projectRoot: candidate.projectRoot } : {}),
      sourceRefs: candidate.sourceRefs,
      tags,
      status: 'active',
      riskLevel: candidate.riskLevel,
      sensitivity: 'normal'
    });
    const approved = this.store!.setCandidateStatus(candidateId, 'approved') ?? candidate;
    this.store!.recordAudit('candidate.approved', record.memoryId, candidateId);
    return { candidate: approved, record };
  }

  /** 一条消息 → 候选（规则通道）。抽取失败不影响调用方，返回 dropped 供审计。 */
  extractMessage(input: ExtractMessageInput): ExtractResult & { stored: MemoryCandidate[]; failed?: string } {
    try {
      const result = extractFromMessage(input, this.settings);
      const stored: MemoryCandidate[] = [];
      for (const candidateInput of result.candidates) {
        const outcome = this.addCandidate(candidateInput);
        // duplicate 是「已存在（含曾被拒绝）」的回显，不是新提出的候选；
        // 把它算进 stored 会让「拒绝后不再提」看起来又被提了一次。
        if (outcome.candidate && outcome.reason !== 'duplicate' && outcome.reason !== 'memory-disabled') {
          stored.push(outcome.candidate);
        }
      }
      return { ...result, stored };
    } catch (error) {
      const failed = error instanceof Error ? error.message : String(error);
      this.store?.recordAudit('extraction.failed', undefined, failed);
      return { candidates: [], dropped: [{ reason: 'extraction.failed', quote: failed }], stored: [], failed };
    }
  }

  extractTaskReport(input: TaskReportInput): ExtractResult & { stored: MemoryCandidate[]; failed?: string } {
    try {
      if (!this.canWrite()) return { candidates: [], dropped: [], stored: [] };
      const result = extractFromTaskReport(input);
      const stored: MemoryCandidate[] = [];
      for (const candidateInput of result.candidates) {
        const outcome = this.addCandidate(candidateInput);
        // duplicate 是「已存在（含曾被拒绝）」的回显，不是新提出的候选；
        // 把它算进 stored 会让「拒绝后不再提」看起来又被提了一次。
        if (outcome.candidate && outcome.reason !== 'duplicate' && outcome.reason !== 'memory-disabled') {
          stored.push(outcome.candidate);
        }
      }
      return { ...result, stored };
    } catch (error) {
      const failed = error instanceof Error ? error.message : String(error);
      this.store?.recordAudit('extraction.failed', undefined, failed);
      return { candidates: [], dropped: [{ reason: 'extraction.failed', quote: failed }], stored: [], failed };
    }
  }

  // ---- 治理 ----

  /** 新事实不静默覆盖旧事实：留 supersedes + 旧状态变更 + audit。 */
  supersede(oldMemoryId: string, input: RememberInput): { record: MemoryRecord; previous: MemoryRecord | null } | null {
    if (!this.canWrite()) return null;
    const previous = this.store!.getRecord(oldMemoryId);
    const record = this.store!.createRecord({
      ...input,
      status: 'active',
      supersedes: [...(input.supersedes ?? []), oldMemoryId]
    });
    if (previous) {
      this.store!.patchRecord(oldMemoryId, { status: 'superseded', supersededBy: record.memoryId });
      this.store!.recordAudit('governance.supersede', record.memoryId, oldMemoryId);
    }
    return { record, previous };
  }

  refute(memoryId: string): MemoryRecord | null {
    const record = this.patchRecord(memoryId, { status: 'refuted' });
    if (record) this.store!.recordAudit('governance.refute', memoryId);
    return record;
  }

  expire(memoryId: string): MemoryRecord | null {
    const record = this.patchRecord(memoryId, { status: 'expired' });
    if (record) this.store!.recordAudit('governance.expire', memoryId);
    return record;
  }

  archive(memoryId: string): MemoryRecord | null {
    const record = this.patchRecord(memoryId, { status: 'archived' });
    if (record) this.store!.recordAudit('governance.archive', memoryId);
    return record;
  }

  /** 同 scope 同 key 的多条 active：只报，不自动合并（由用户裁决）。 */
  detectConflicts(): ConflictingGroup[] {
    const groups = new Map<string, MemoryRecord[]>();
    for (const record of this.listRecords({ status: 'active' })) {
      const key = `${record.scope}|${record.scopeId}|${record.normalizedKey}`;
      const list = groups.get(key);
      if (list) list.push(record);
      else groups.set(key, [record]);
    }
    return [...groups.entries()]
      .filter(([, list]) =>
        list.length > 1 || list.some(record => record.tags.includes(MEMORY_CONFLICT_HOLD_TAG))
      )
      .map(([key, list]) => {
        const [scope, scopeId, normalizedKey] = key.split('|');
        return { scope, scopeId, normalizedKey, memoryIds: list.map(r => r.memoryId).sort() };
      });
  }

  // ---- 使用记录 / 导出 / 链接 ----

  getUsage(requestId: string): MemoryUsageEvent | null {
    return this.store?.getUsage(requestId) ?? null;
  }

  listUsage(query?: string | MemoryUsageQuery): MemoryUsageEvent[] {
    return this.store?.listUsage(query) ?? [];
  }

  listAudit(limit = 50): Array<{ at: number; action: string; memoryId?: string; detail?: string }> {
    return this.store?.listAudit(limit) ?? [];
  }

  /**
   * 存量 GLOBAL 只读对账。
   *
   * 优先回查原用户消息，其次才看历史标签；输出只含 ID、来源类型、标签和时间，
   * 不复制正文，也不改写记录。无法证明跨项目依据的条目列为待复核。
   */
  auditGlobalProvenance(): GlobalMemoryProvenanceAudit {
    const records = this.store?.listRecords({ scope: 'GLOBAL', status: 'active' }) ?? [];
    const messageCache = new Map<string, ReturnType<NonNullable<MemoryServiceOptions['sourceMessages']>>>();
    const messagesFor = (conversationId: string) => {
      if (!this.sourceMessages) return [];
      if (!messageCache.has(conversationId)) {
        try {
          messageCache.set(conversationId, this.sourceMessages(conversationId));
        } catch {
          messageCache.set(conversationId, []);
        }
      }
      return messageCache.get(conversationId) ?? [];
    };

    const items = records.map(record => {
      const sourceTypes = [...new Set(record.sourceRefs
        .map(ref => ref.split(':', 1)[0])
        .filter((value): value is string => Boolean(value)))].sort();
      const messageIds = new Set(record.sourceRefs
        .filter(ref => ref.startsWith('message:'))
        .map(ref => ref.slice('message:'.length)));
      const conversationIds = record.sourceRefs
        .filter(ref => ref.startsWith('conversation:'))
        .map(ref => ref.slice('conversation:'.length));
      const evidenceTexts = conversationIds
        .flatMap(conversationId => messagesFor(conversationId))
        .filter(message => message.role === 'user' && messageIds.has(message.messageId))
        .map(message => message.text);
      const explicitByTag = record.tags.some(tag =>
        tag === 'explicit-cross-project'
        || tag === 'personal-default-global'
        || tag === 'explicit-global-default'
      );
      const explicit = explicitByTag
        || evidenceTexts.some(text => hasExplicitGlobalScopeEvidence(text));
      const held = record.tags.includes(MEMORY_CONFLICT_HOLD_TAG);
      const classification: GlobalMemoryProvenanceClass = explicit
        ? (held ? 'review-required' : 'explicit-global')
        : record.sourceRefs.length === 0
          ? 'source-unverified'
          : (held ? 'review-required' : 'legacy-fallback');
      return {
        memoryId: record.memoryId,
        classification,
        sourceTypes,
        sourceRefCount: record.sourceRefs.length,
        tags: [...record.tags].sort(),
        createdAt: record.createdAt,
        updatedAt: record.updatedAt
      };
    });
    const count = (classification: GlobalMemoryProvenanceClass) =>
      items.filter(item => item.classification === classification).length;
    return {
      generatedAt: this.now(),
      total: items.length,
      explicitGlobal: count('explicit-global'),
      legacyFallback: count('legacy-fallback'),
      sourceUnverified: count('source-unverified'),
      reviewRequired: count('review-required'),
      items
    };
  }

  /** 外部增强器审计：只记标识、范围、工具和结果，不复制事件正文或插件输出。 */
  recordEnhancerAudit(event: MemoryEnhancerAuditEvent): void {
    try {
      const usage = event.usage;
      this.store?.recordAudit(
        `enhancer.${usage.operation}.${usage.status}`,
        undefined,
        JSON.stringify({
          usageId: usage.usageId,
          pluginId: event.pluginId,
          contractVersion: usage.contractVersion,
          enhancerId: usage.enhancerId,
          enhancerVersion: usage.enhancerVersion,
          scope: usage.scope,
          tool: event.tool,
          taskId: usage.taskId,
          conversationId: usage.conversationId,
          roundId: usage.roundId,
          callId: usage.callId,
          payloadHash: usage.payloadHash,
          inputItems: usage.inputItems,
          outputItems: usage.outputItems,
          acceptedItems: usage.acceptedItems,
          droppedItems: usage.droppedItems,
          redacted: usage.redacted,
          durationMs: usage.durationMs,
          circuitBefore: event.circuitBefore,
          circuitAfter: event.circuitAfter
        })
      );
    } catch {
      // 审计写入失败不能把外部增强器故障扩大成主任务失败。
    }
  }

  exportAll(): MemoryExport {
    return this.store?.exportAll() ?? { version: 1, exportedAt: this.now(), records: [], candidates: [] };
  }

  importAll(data: MemoryExport): { imported: number; archivedForConflict: number; skipped: number } {
    if (!this.canWrite()) return { imported: 0, archivedForConflict: 0, skipped: 0 };
    if (!data || typeof data !== 'object'
      || !Array.isArray(data.records) || !Array.isArray(data.candidates)) {
      throw new Error('记忆导入文件格式无效：缺少 records / candidates 数组');
    }
    const records: MemoryRecord[] = [];
    const skipped: Array<{ memoryId?: string; reason: string }> = [];
    for (const raw of data.records) {
      const prepared = prepareImportedRecord(raw);
      if (!('record' in prepared)) {
        skipped.push(prepared);
      } else if (prepared.record.status === 'active' && !this.importedMessageSourcesExist(prepared.record)) {
        skipped.push({ memoryId: prepared.record.memoryId, reason: 'source-unverified' });
      } else {
        records.push(prepared.record);
      }
    }
    for (const item of skipped) {
      this.store!.recordAudit('export.skipped', item.memoryId, item.reason);
    }
    const result = this.store!.importAll({ ...data, records, candidates: [] });
    return { ...result, skipped: skipped.length };
  }

  /** 有真实消息库时，导入记录里的 message/conversation 引用必须对得上。 */
  private importedMessageSourcesExist(record: MemoryRecord): boolean {
    const messageIds = record.sourceRefs
      .filter(ref => ref.startsWith('message:'))
      .map(ref => ref.slice('message:'.length))
      .filter(Boolean);
    if (messageIds.length === 0) return true;
    const conversationIds = record.sourceRefs
      .filter(ref => ref.startsWith('conversation:'))
      .map(ref => ref.slice('conversation:'.length))
      .filter(Boolean);
    if (!this.sourceMessages) return true;
    if (conversationIds.length !== 1) return false;
    try {
      const known = new Set(this.sourceMessages(conversationIds[0]).map(message => message.messageId));
      return messageIds.every(id => known.has(id));
    } catch {
      return false;
    }
  }

  linksForMemory(memoryId: string): Array<{ symbolKey: string; linkType: string; filePath?: string }> {
    return this.store?.linksForMemory(memoryId, this.legacyFile) ?? [];
  }

  orphanLinks(): number {
    if (!this.store || !this.legacyFile) return 0;
    return countOrphanLinks(this.legacyFile, this.store);
  }

  migrationResult(): MigrationResult {
    return { ...this.migration };
  }

  close(): void {
    this.store?.close();
    this.store = null;
  }
}

/** 供测试与 UI 展示用：把召回结果转成可解释的上下文摘要。 */
export function contextSummary(context: MemoryContext | undefined): string {
  if (!context) return '本轮没有构建记忆上下文';
  return `命中 ${String(context.includedMemoryIds.length)} 条，排除 ${String(context.omittedMemoryIds.length)} 条，实际渲染 ${String(context.renderedChars)} 字`;
}
