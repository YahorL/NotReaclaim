import { DateTime } from 'luxon';
import { BadRequestError } from '../errors.js';

/** What a date-only input (`2026-11-28`) means for a field: end of that day, its start, or an error. */
export type DateOnly = 'endOfDay' | 'startOfDay' | 'reject';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
// A calendar date and at least HH:MM; seconds, a fraction and an offset (`Z` / `±HH:MM`) optional.
// luxon's fromISO also takes `2026`, `2026-11`, a bare `14:00`, week and ordinal dates — none of
// which an agent should be able to slip past the date-only rules, so the shape is checked first.
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/;

function invalid(input: string): BadRequestError {
  return new BadRequestError(
    `Invalid time "${input}": expected YYYY-MM-DD or YYYY-MM-DDTHH:MM[:SS[.fff]] with an optional Z or ±HH:MM offset ` +
      '(without one it is wall time in your timezone), e.g. 2026-11-28 or 2026-11-28T14:00',
  );
}

/**
 * An agent-supplied ISO 8601 time → ms epoch. Only two shapes are accepted: `YYYY-MM-DD` and a
 * date-time with at least `HH:MM` (anything else is a `BadRequestError`). An offset in the input wins; without one it is wall
 * time in `zone` (a wall time skipped by a DST gap resolves forward, as luxon does). A date-only
 * input is 23:59 (`endOfDay`, matching the web's due-date default) or 00:00 (`startOfDay`) that
 * day in `zone`, or an error (`reject`) for a field that needs a time of day.
 */
export function parseUserTime(input: string, zone: string, dateOnly: DateOnly): number {
  if (!DATE_ONLY.test(input) && !DATE_TIME.test(input)) throw invalid(input);
  let dt = DateTime.fromISO(input, { zone });
  if (DATE_ONLY.test(input)) {
    if (dateOnly === 'reject') throw new BadRequestError(`"${input}" is a date without a time of day; give a full time, e.g. ${input}T14:00`);
    if (dateOnly === 'endOfDay') dt = dt.set({ hour: 23, minute: 59 });
  }
  if (!dt.isValid) throw invalid(input);
  return dt.toMillis();
}

/** A time as tools echo it: ISO with the offset (no milliseconds) and a short human label. */
export interface TimeView {
  iso: string;
  label: string;
}

/** `ms` read in `zone`: `{ iso: '2026-11-27T14:00:00-05:00', label: 'Fri 27 Nov 14:00' }`. */
export function formatTime(ms: number, zone: string): TimeView {
  const dt = DateTime.fromMillis(ms, { zone }).startOf('second');
  const iso = dt.toISO({ suppressMilliseconds: true });
  if (iso === null) throw new Error(`Cannot format time ${ms} in zone "${zone}"`);
  return { iso, label: dt.toFormat('ccc d LLL HH:mm', { locale: 'en-US' }) };
}
