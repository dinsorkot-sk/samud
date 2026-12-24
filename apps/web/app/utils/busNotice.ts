export type BusNotice = { kind: 'todo' } | { kind: 'message' } | { kind: 'text'; title: string; description?: string };

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/**
 * What a live event tells the person at the screen. Null for system events (record changes, done to-dos):
 * their names and channels are codes, so they must never be shown.
 */
export function busNotice(event: { event: string; data: unknown }): BusNotice | null {
  if (event.event === 'mail.activity.scheduled') return { kind: 'todo' };
  if (event.event === 'mail.message.posted') return { kind: 'message' };
  if (typeof event.data !== 'object' || event.data === null || Array.isArray(event.data)) return null;
  const { title, message } = event.data as Record<string, unknown>;
  if (!text(title)) return null;
  return { kind: 'text', title: text(title), ...(text(message) ? { description: text(message) } : {}) };
}
