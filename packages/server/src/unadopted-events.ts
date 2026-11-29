import type { FastifyInstance } from 'fastify';
import type { ScheduledBlock } from '@notreclaim/db';
import { GoogleGrantRevokedError, GoogleNotConnectedError, eventIdFor } from '@notreclaim/google';
import type { AppDeps } from './app.js';
import { isGoogleConnected } from './auth/google-connection.js';
import { isMirrored, prefetchAccessToken } from './google-writeback.js';
import { deleteEventsBestEffort, logLeft, runDetached } from './google-delete-loop.js';

/**
 * After block rows were removed (call it AFTER the user lock is released): delete the event a
 * lost insert may have left for each removed row that held NO Google id and had not ended.
 *
 * Every block insert carries the id derived from its row (eventIdFor). When the insert landed but
 * its reply or the id write was lost, the row holds no id until a later cycle adopts the event
 * (409); a row removed before that leaves the event in Google for good — nothing references it
 * (drift and apply only walk rows) — and the block shows twice once it is planned again.
 *
 * - Only the removed row itself could ever have used that id (ids are per row; a row only inserts
 *   its own), so no live row's event is ever deleted here.
 * - Bound: rows that end after `now`. Past rows are history; the manual-mode sweep removes only
 *   ended rows, so it never makes this call. Normally a connected user's rows hold their id, so
 *   this is one call per removed row at most, and Google usually answers 404 (= done).
 * - No call at all for a user without Google or without a NotReclaim calendar yet (nothing can
 *   have been inserted), or whose connection is already flagged broken; a "not connected" or
 *   "grant revoked" token answer is silent too — the event is usually not there, and the broken
 *   connection is already surfaced. Any other failure stays loud.
 * - Best effort (google-delete-loop.ts): 404/410 = done, an answer about one event goes on, one
 *   that Google cannot take more stops; one warn line lists the ids left.
 */
export async function removeUnadoptedEvents(
  app: FastifyInstance,
  deps: Pick<AppDeps, 'google' | 'now'> & { repos: Pick<AppDeps['repos'], 'users'> },
  userId: string,
  removed: readonly ScheduledBlock[],
  now: number,
): Promise<void> {
  const rows = removed.filter((b) => !isMirrored(b) && b.endsAt.getTime() > now);
  if (rows.length === 0) return;
  const user = await deps.repos.users.findById(userId);
  const calendarId = user?.autoScheduledCalendarId;
  if (!isGoogleConnected(user) || !calendarId || user?.googleAuthBrokenAt != null) return;
  const warn = { fields: { userId }, message: 'google write-back failed: possible event of a removed unmirrored block not removed remotely' };
  const refs = rows.map((row) => ({ calendarId, eventId: eventIdFor('block', row.id) }));
  const token = await prefetchAccessToken(deps, userId);
  if ('error' in token) {
    if (!(token.error instanceof GoogleNotConnectedError) && !(token.error instanceof GoogleGrantRevokedError)) logLeft(app, token.error, refs.map((r) => `${r.calendarId}/${r.eventId}`), warn);
    return;
  }
  await deleteEventsBestEffort(app, deps, token.accessToken, refs, warn);
}

/**
 * removeUnadoptedEvents DETACHED from the request (re-review B): the routes that remove a row
 * answer, announce and replan without waiting for Google — exactly when such rows exist, Google
 * is often slow or down. Only this derived-id clean-up detaches; removing a MIRRORED row's event
 * keeps its own order (Google first, while the row still exists, under the lock).
 */
export function removeUnadoptedEventsDetached(
  app: FastifyInstance,
  deps: Pick<AppDeps, 'google' | 'now'> & { repos: Pick<AppDeps['repos'], 'users'> },
  userId: string,
  removed: readonly ScheduledBlock[],
  now: number,
): void {
  if (!removed.some((b) => !isMirrored(b) && b.endsAt.getTime() > now)) return;
  runDetached(
    app, { fields: { userId }, message: 'google write-back failed: possible event of a removed unmirrored block not removed remotely' },
    () => removeUnadoptedEvents(app, deps, userId, removed, now),
  );
}
