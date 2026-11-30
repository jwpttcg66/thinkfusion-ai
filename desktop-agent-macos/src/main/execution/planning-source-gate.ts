import type { ChannelStatus } from '../../shared/conversation';
import type { PageSource } from '../../shared/sources';

export type WebPlanningSourceSelection =
  | { ok: true; source: PageSource }
  | { ok: false; error: string };

function unusableReason(source: PageSource, status: ChannelStatus | undefined): string | null {
  if (!source.enabled) return `${source.label} 还没启用，先在设置里打开`;
  if (!status) return null;
  if (status.generating) return `${source.label} 正在生成上一条回答，请等待完成后再提交`;
  if (!status.loggedIn) return `${source.label} 未登录：${status.detail ?? '请先在内嵌页面登录'}`;
  if (!status.pageReady || !status.available) {
    return `${source.label} 页面不可用：${status.detail ?? '请检查通道状态后重试'}`;
  }
  return null;
}

/**
 * 选工程规划用的网页源。
 *
 * 显式勾选与缺省是两套语义：
 * - 显式勾选：只认本轮名单，选中的源不可用就点名阻止，绝不换另一条；
 * - 缺省：保留旧行为，规划源优先，坏掉时在已启用且可用的源里回退。
 */
export function selectWebPlanningSource(input: {
  sources: readonly PageSource[];
  statuses: readonly ChannelStatus[];
  selectedWebChannels?: readonly string[];
  leadAgentId?: string;
}): WebPlanningSourceSelection {
  const selected = input.selectedWebChannels === undefined
    ? null
    : [...new Set(input.selectedWebChannels)];

  if (selected && selected.length === 0) {
    return { ok: false, error: '没有勾选网页通道：请先在设置里选择一条网页通道。' };
  }

  const statusById = new Map(input.statuses.map(status => [status.id, status]));
  const sourceById = new Map(input.sources.map(source => [source.id, source]));
  const prefixedPin = input.leadAgentId?.startsWith('web:') === true;
  const rawPinnedId = prefixedPin
    ? input.leadAgentId!.slice('web:'.length)
    : input.leadAgentId;
  if (prefixedPin && rawPinnedId && !sourceById.has(rawPinnedId)) {
    return { ok: false, error: `点名的网页通道不存在或已删除：${rawPinnedId}。请重新选择。` };
  }
  const pinnedId = rawPinnedId && sourceById.has(rawPinnedId) ? rawPinnedId : undefined;

  if (selected) {
    const missing = selected.filter(id => !sourceById.has(id));
    if (missing.length > 0) {
      return { ok: false, error: `勾选的网页通道不存在或已删除：${missing.join('、')}。请重新选择。` };
    }
    if (pinnedId && !selected.includes(pinnedId)) {
      return { ok: false, error: `点名的网页通道 ${pinnedId} 不在本轮勾选名单内。请调整选择后再提交。` };
    }
    const chosen = (pinnedId ? sourceById.get(pinnedId) : undefined)
      ?? selected.map(id => sourceById.get(id)!).find(source => source.planning)
      ?? sourceById.get(selected[0]!)!;
    const reason = unusableReason(chosen, statusById.get(chosen.id));
    return reason ? { ok: false, error: reason } : { ok: true, source: chosen };
  }

  if (pinnedId) {
    const pinned = sourceById.get(pinnedId)!;
    const reason = unusableReason(pinned, statusById.get(pinned.id));
    return reason ? { ok: false, error: reason } : { ok: true, source: pinned };
  }

  const enabled = input.sources.filter(source => source.enabled);
  const usable = enabled.filter(source => !unusableReason(source, statusById.get(source.id)));
  const chosen = usable.find(source => source.planning) ?? usable[0];
  if (chosen) return { ok: true, source: chosen };

  const preferred = enabled.find(source => source.planning) ?? enabled[0];
  if (preferred) {
    return { ok: false, error: unusableReason(preferred, statusById.get(preferred.id)) ?? `${preferred.label} 当前不可用` };
  }
  return { ok: false, error: '没有已启用的网页通道：请先在设置里打开一条网页通道。' };
}
