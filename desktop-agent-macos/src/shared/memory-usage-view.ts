import type { InjectionStatus, MemoryUsageEvent } from './memory';

export interface MemoryUsageQuery {
  conversationId?: string;
  taskId?: string;
  roundId?: string;
  limit?: number;
}

export interface MemoryUsageSummary {
  total: number;
  providerConfirmed: number;
  submitted: number;
  skipped: number;
  failed: number;
  hitIds: number;
  omittedIds: number;
}

export function normalizeMemoryUsageQuery(query?: string | MemoryUsageQuery): MemoryUsageQuery | undefined {
  if (typeof query === 'string') return query ? { conversationId: query } : undefined;
  if (!query) return undefined;
  const normalized: MemoryUsageQuery = {};
  if (query.conversationId) normalized.conversationId = query.conversationId;
  if (query.taskId) normalized.taskId = query.taskId;
  if (query.roundId) normalized.roundId = query.roundId;
  if (typeof query.limit === 'number' && Number.isFinite(query.limit)) {
    normalized.limit = Math.min(Math.max(Math.floor(query.limit), 1), 500);
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function memoryUsageQueryFromUnknown(input: unknown): MemoryUsageQuery | undefined {
  if (typeof input === 'string') return normalizeMemoryUsageQuery(input);
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const raw = input as Record<string, unknown>;
  return normalizeMemoryUsageQuery({
    ...(typeof raw.conversationId === 'string' ? { conversationId: raw.conversationId } : {}),
    ...(typeof raw.taskId === 'string' ? { taskId: raw.taskId } : {}),
    ...(typeof raw.roundId === 'string' ? { roundId: raw.roundId } : {}),
    ...(typeof raw.limit === 'number' ? { limit: raw.limit } : {})
  });
}

/** 客户端防御：旧主进程可能忽略对象参数并返回整段会话的记录。 */
export function usageMatchesQuery(event: MemoryUsageEvent, query?: MemoryUsageQuery): boolean {
  if (!query) return true;
  if (query.conversationId && event.conversationId !== query.conversationId) return false;
  if (query.taskId && event.taskId !== query.taskId) return false;
  if (query.roundId && event.roundId !== query.roundId) return false;
  return true;
}

export function isUsageDelivered(status: InjectionStatus): boolean {
  return status === 'provider-confirmed' || status === 'injected';
}

export function summarizeMemoryUsage(events: readonly MemoryUsageEvent[]): MemoryUsageSummary {
  const summary: MemoryUsageSummary = {
    total: events.length,
    providerConfirmed: 0,
    submitted: 0,
    skipped: 0,
    failed: 0,
    hitIds: 0,
    omittedIds: 0
  };
  for (const event of events) {
    if (event.status === 'provider-confirmed') summary.providerConfirmed += 1;
    else if (event.status === 'injected') summary.submitted += 1;
    else if (event.status === 'skipped') summary.skipped += 1;
    else summary.failed += 1;
    summary.hitIds += event.memoryIds.length;
    summary.omittedIds += event.omitted?.length ?? 0;
  }
  return summary;
}

export function formatContextWindow(event: Pick<MemoryUsageEvent, 'contextWindow' | 'contextWindowKnown'>): string {
  if (event.contextWindowKnown && event.contextWindow) return `窗口 ${String(event.contextWindow)} tokens`;
  if (event.contextWindow) return `窗口未知（保守上限 ${String(event.contextWindow)}）`;
  return '窗口未知';
}

export function sourceTypeLabel(sourceType: string | undefined): string {
  switch (sourceType) {
    case 'web':
      return '网页';
    case 'cli':
      return 'CLI';
    case 'cloud':
      return '云端模型';
    case 'local':
      return '本地模型';
    default:
      return sourceType || '来源未知';
  }
}
