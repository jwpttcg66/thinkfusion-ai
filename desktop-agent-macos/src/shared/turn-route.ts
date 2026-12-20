import type { IntentKind } from './intent';
import type { TaskRouting } from './workspace';

/**
 * 一轮请求的路由视图：只读、可重复计算。
 *
 * 同一个决定目前分散在 `workspaceMode`（空间）、`intent`（知识意图）、
 * `routing`（工程分流）和 `deliverable`（交付形态）四个字段里，还会在
 * `start()` / `followup()` 里互相覆盖。这个视图不替换任何字段（落盘数据仍按
 * 原字段读），只让消费者问一次「这一轮到底是什么」，而不是各自拼条件。
 */
export interface TurnRoute {
  /** 是不是工程性质的回合。 */
  engineering: boolean;
  taskKind: string;
  intent: IntentKind;
  source: 'user_selected' | 'rule' | 'model';
  reason: string;
  deliverable: 'answer' | 'plan' | 'implementation';
}

export function turnRouteOf(input: {
  workspaceMode?: 'knowledge' | 'engineering';
  intent: IntentKind;
  intentReason?: string;
  routing?: TaskRouting;
  deliverable?: 'answer' | 'plan' | 'implementation';
}): TurnRoute {
  const routing = input.routing;
  const engineering =
    input.workspaceMode === 'engineering' ||
    routing?.taskKind === 'engineering_analysis' ||
    routing?.taskKind === 'engineering_execution';
  const deliverable: TurnRoute['deliverable'] =
    routing?.taskKind === 'plan'
      ? 'plan'
      : routing?.taskKind === 'engineering_execution' || routing?.stages?.includes('execution')
        ? 'implementation'
        : input.deliverable ?? 'answer';
  return {
    engineering,
    taskKind: routing?.taskKind ?? input.intent,
    intent: input.intent,
    source: routing?.source ?? 'rule',
    reason: routing?.reason ?? input.intentReason ?? '',
    deliverable
  };
}
