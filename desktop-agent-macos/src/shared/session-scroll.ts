export interface ScrollPosition {
  top: number;
  height: number;
  viewport: number;
}

export function nearSessionBottom(position: ScrollPosition, threshold = 48): boolean {
  return position.height - position.top - position.viewport <= threshold;
}

export function activeSessionMessage(
  messages: readonly { id: string; top: number }[],
  viewportTop: number
): string | null {
  if (messages.length === 0) return null;
  let active = messages[0].id;
  for (const message of messages) {
    if (message.top > viewportTop + 64) break;
    active = message.id;
  }
  return active;
}
