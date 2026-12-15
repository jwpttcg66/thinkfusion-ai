import type { ConversationMessage } from './conversation';
import type { ContextComponentMarker } from './context-component-events';

export type ConversationTimelineItem =
  | {
      kind: 'message';
      at: number;
      rank: number;
      message: ConversationMessage;
    }
  | {
      kind: 'context';
      at: number;
      rank: number;
      marker: ContextComponentMarker;
    };

/**
 * 普通对话的消息与技能/插件参与记录按真实发生时间合成一条时间线。
 *
 * 同一毫秒时用户问题先于参与记录，参与记录先于回答。这样技能加载不会被画到
 * 提问上方，也不会等到所有回答结束后才出现。
 */
export function mergeConversationTimeline(
  messages: readonly ConversationMessage[],
  markers: readonly ContextComponentMarker[] = []
): ConversationTimelineItem[] {
  return [
    ...messages.map(message => ({
      kind: 'message' as const,
      at: message.at,
      rank: message.role === 'user' ? 0 : 2,
      message
    })),
    ...markers.map(marker => ({
      kind: 'context' as const,
      at: marker.at,
      rank: 1,
      marker
    }))
  ].sort((left, right) => left.at - right.at || left.rank - right.rank);
}
