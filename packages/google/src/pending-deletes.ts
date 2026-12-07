import type { PendingDeleteRef, PendingGoogleDelete, PendingGoogleDeleteRepository } from '@notreclaim/db';
import type { GoogleClient } from './client.js';
import { GoogleApiError, isGoogleUnusable } from './errors.js';

/**
 * Durable pending Google deletes (spec 2026-11-30-pending-google-deletes-design.md): an event
 * whose app row is already gone but whose Google delete has not been confirmed — Google was
 * unreachable, backed off, refused for now, or the grant is broken. Recorded only AFTER the
 * row's own delete committed (a crash in between leaves an orphan event, never a pending delete
 * for a live row's event). Drained by reconcile's healthy path, outside the user lock.
 */

/** Entries older than this are dropped (owner decision 2026-11-30: keep retrying for 30 days). */
export const PENDING_DELETE_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
/** At most this many entries per user; beyond it the oldest are dropped. */
export const PENDING_DELETE_MAX_PER_USER = 1000;
/** At most this many deletes per healthy cycle, oldest first (most answer 404: nothing there). */
export const PENDING_DELETE_DRAIN_PER_CYCLE = 25;
/**
 * Per-entry back-off (2026-12-05): an entry that failed `n` times is not tried again until
 * min(2^n × 5 min, 1 h) after its last failed try — 10 min, 20, 40, then every hour (owner
 * decision 2026-12-06: 1 h, not 6 h). Index
 * `n` is the wait after `n` failures; the last value holds beyond (listToTry's RetryBackoff).
 */
export const PENDING_DELETE_BACKOFF_MS: readonly number[] = [0, 1, 2, 3, 4]
  .map((n) => Math.min(2 ** n * 5 * 60_000, 60 * 60_000));

/** Why entries were dropped without being confirmed: too old, over the bound, or refused for good. */
export type PendingDropReason = 'age' | 'bound' | 'refused';
/** Told once per drop, with `calendarId/eventId` only (no title, no token). */
export type OnPendingDropped = (info: { reason: PendingDropReason; events: string[] }) => void;

export type PendingDeleteStore = Pick<PendingGoogleDeleteRepository, 'enqueue' | 'listToTry' | 'remove' | 'recordAttempt' | 'takeOlderThan'>;

const labels = (rows: readonly PendingGoogleDelete[]) =>
  rows.map((r) => `${r.googleCalendarId}/${r.googleEventId}${r.speculative ? ' (speculative)' : ''}`);

function report(onDropped: OnPendingDropped | undefined, reason: PendingDropReason, rows: readonly PendingGoogleDelete[]): void {
  if (rows.length === 0) return;
  try {
    onDropped?.({ reason, events: labels(rows) });
  } catch {
    // reporting is best effort
  }
}

/**
 * Record refs (call it AFTER the rows' delete committed), keeping at most
 * PENDING_DELETE_MAX_PER_USER per user — the oldest beyond it are dropped and reported.
 */
export async function recordPendingDeletes(
  store: Pick<PendingGoogleDeleteRepository, 'enqueue'>,
  userId: string,
  refs: readonly PendingDeleteRef[],
  now: number,
  onDropped?: OnPendingDropped,
): Promise<void> {
  if (refs.length === 0) return;
  const { evicted } = await store.enqueue(userId, refs, { now: new Date(now), maxPerUser: PENDING_DELETE_MAX_PER_USER });
  report(onDropped, 'bound', evicted);
}

/**
 * One healthy cycle's drain: drop (and report) entries past PENDING_DELETE_MAX_AGE_MS, then try
 * at most PENDING_DELETE_DRAIN_PER_CYCLE of the rest that are due (PENDING_DELETE_BACKOFF_MS after
 * their last failed try) — fewest failed attempts first, then oldest (listToTry), so an entry
 * Google keeps failing on sinks behind the others and is tried less and less often.
 * - success, 404 or 410 → done (removed);
 * - any other 4xx that is not a usage limit is a definite refusal about that one event → dropped
 *   and reported;
 * - an answer that Google cannot take more (isGoogleUnusable: no answer, 401, 429, a usage limit,
 *   5xx) or a non-Google error → `attempts` + 1 and `lastAttemptAt` = now, kept (and backed off). Is it the entry or Google? The next entry
 *   is tried: if that one gets an answer, it was the entry and the drain goes on; a SECOND such
 *   failure in a row stops the drain (Google), the rest wait for the next healthy cycle
 *   (head-of-line review, 2026-11-30).
 * Only the entries' own ids are ever deleted: their rows are gone, and row ids are never reused.
 */
export async function drainPendingDeletes(
  deps: { client: Pick<GoogleClient, 'deleteEvent'>; pendingDeletes: PendingDeleteStore; onPendingDropped?: OnPendingDropped },
  userId: string,
  accessToken: string,
  now: number,
): Promise<void> {
  const store = deps.pendingDeletes;
  report(deps.onPendingDropped, 'age', await store.takeOlderThan(userId, new Date(now - PENDING_DELETE_MAX_AGE_MS)));
  const batch = await store.listToTry(userId, PENDING_DELETE_DRAIN_PER_CYCLE, { now: new Date(now), waitMs: PENDING_DELETE_BACKOFF_MS });
  const done: string[] = [];
  const refused: PendingGoogleDelete[] = [];
  const failed: string[] = [];
  let failuresInARow = 0;
  for (const entry of batch) {
    try {
      await deps.client.deleteEvent(accessToken, entry.googleCalendarId, entry.googleEventId);
      done.push(entry.id);
      failuresInARow = 0;
    } catch (err) {
      if (err instanceof GoogleApiError && (err.status === 404 || err.status === 410)) { done.push(entry.id); failuresInARow = 0; continue; }
      if (!isGoogleUnusable(err) && err instanceof GoogleApiError && err.status >= 400 && err.status < 500) {
        refused.push(entry);
        failuresInARow = 0;
        continue;
      }
      failed.push(entry.id);
      if (++failuresInARow >= 2) break; // two in a row: Google, not the entry
    }
  }
  await store.remove(userId, [...done, ...refused.map((r) => r.id)]);
  await store.recordAttempt(userId, failed, new Date(now));
  report(deps.onPendingDropped, 'refused', refused);
}
