import type { ServerReliableMsg } from './types';

// A failed command can already have changed part of a patch. Ask for the
// authoritative snapshot instead of restoring a stale optimistic value.
export function finishCommand(
  pending: Map<number, string>,
  ack: Extract<ServerReliableMsg, { type: 'ack' }>,
  report: (message: string) => void,
  sync: () => void,
): Set<string> {
  pending.delete(ack.cmd_id);
  if (!ack.ok) {
    report(ack.error || '调音台未确认操作，正在重新同步。');
    sync();
  }
  return new Set([...pending.values()].filter(Boolean));
}
