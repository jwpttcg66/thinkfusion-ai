/**
 * 转交工程时挑主导模型的探活范围。
 *
 * 真机：OpenCode Go 一个 Provider 挂 30 个模型，每个模型是一个 SubAgent。
 * 旧逻辑对 30 个串行打 `/models`，转交后空等十几秒，界面只剩「正在生成计划」。
 * 健康检查按 Provider 去重、只探真正可能当主导的那几个。
 */

export interface PlanningHealthAgent {
  id: string;
  sourceType: 'web' | 'local' | 'cloud' | string;
  providerId?: string;
}

export function planningHealthShortlist<T extends PlanningHealthAgent>(
  agents: readonly T[],
  input: {
    executionMode: 'local' | 'cloud' | 'hybrid';
    plannerAgentId?: string;
    selectedCloudModels?: readonly string[];
  }
): T[] {
  const modeOk = (agent: T): boolean => {
    if (input.executionMode === 'local') return agent.sourceType === 'local';
    if (input.executionMode === 'cloud') return agent.sourceType === 'cloud';
    return agent.sourceType === 'local' || agent.sourceType === 'cloud';
  };
  let shortlist = agents.filter(modeOk);
  if (input.plannerAgentId) {
    const preferred = shortlist.filter(agent => agent.id === input.plannerAgentId);
    if (preferred.length > 0) return preferred;
  }
  if (input.executionMode === 'cloud' && input.selectedCloudModels && input.selectedCloudModels.length > 0) {
    const selected = shortlist.filter(agent => input.selectedCloudModels!.includes(agent.id));
    if (selected.length > 0) shortlist = selected;
  }
  return shortlist;
}

/** 同一 Provider 只留一个代表去探活；没 providerId 的各自探。 */
export function uniqueByProvider<T extends PlanningHealthAgent>(agents: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const agent of agents) {
    const key = agent.providerId ? `provider:${agent.providerId}` : `agent:${agent.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(agent);
  }
  return out;
}

/**
 * 规划前探活允许一次短暂的失败。
 *
 * Provider 冷启动、代理刚拉起或机器恢复网络时，第一次 `/models` 可能瞬时
 * 失败；紧接着再探一次就恢复。这里只做有限重试，最终仍不可用就原样返回，
 * 不换源、不把失败改写成可用。
 */
export async function probePlanningHealthWithRetry<T extends { available: boolean }>(
  probe: () => Promise<T>,
  options: {
    attempts?: number;
    delayMs?: number;
    timeoutMs?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {}
): Promise<T> {
  const attempts = Math.max(1, Math.floor(options.attempts ?? 2));
  const delayMs = Math.max(0, options.delayMs ?? 500);
  const timeoutMs = Math.max(1, options.timeoutMs ?? 5_500);
  const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt += 1) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let result: T;
    try {
      result = await Promise.race([
        probe(),
        new Promise<T>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`规划探活超过 ${String(timeoutMs)}ms`)),
            timeoutMs
          );
        })
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    } catch (error) {
      if (attempt >= attempts) throw error;
      await sleep(delayMs);
      continue;
    }
    if (result.available || attempt >= attempts) return result;
    await sleep(delayMs);
  }
}
