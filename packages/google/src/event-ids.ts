/**
 * Client-chosen Google event ids, derived from the ROW that owns the event, so a write whose
 * outcome was lost (the reply, or the id write after it) can be repeated without creating a
 * second event: the repeat insert answers 409 and insertOrAdopt takes the existing event over.
 *
 * Google's rule (Events: insert): base32hex characters — lowercase a-v and 0-9 — 5 to 1024 long,
 * unique per calendar. A uuid's hex digits are a subset, so `nrb`/`nre` + the uuid without dashes
 * (35 characters) is valid. Any other id (tests, legacy) is spelled as the hex of its UTF-8 bytes.
 *
 * Never derived from an engine key: keys are reissued over time and handed from a pinned holder
 * to a new row, so a key-derived id would adopt the event of another (or a deleted) row.
 */
export type EventIdKind = 'block' | 'appEvent';

const PREFIX: Record<EventIdKind, string> = { block: 'nrb', appEvent: 'nre' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function eventIdFor(kind: EventIdKind, rowId: string): string {
  const lower = rowId.toLowerCase();
  const body = UUID.test(lower) ? lower.replace(/-/g, '') : Buffer.from(rowId, 'utf8').toString('hex');
  return `${PREFIX[kind]}${body}`.padEnd(5, '0');
}
