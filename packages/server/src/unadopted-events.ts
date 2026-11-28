import type { FastifyInstance } from 'fastify';
import type { ScheduledBlock } from '@notreclaim/db';
import { GoogleApiError, GoogleNotConnectedError, eventIdFor } from '@notreclaim/google';
import type { AppDeps } from './app.js';
import { isGoogleConnected } from './auth/google-connection.js';
import { isMirrored, prefetchAccessToken } from './google-writeback.js';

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
 *   have been inserted); a "not connected" token answer is silent too.
 * - Best effort: the first failure other than 404/410 stops with one warn line giving the count left.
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
  if (!isGoogleConnected(user) || !calendarId) return;
  const warnLeft = (err: unknown, left: number) => app.log.warn(
    { err, userId, left }, 'google write-back failed: possible event of a removed unmirrored block not removed remotely',
  );
  const token = await prefetchAccessToken(deps, userId);
  if ('error' in token) {
    if (!(token.error instanceof GoogleNotConnectedError)) warnLeft(token.error, rows.length);
    return;
  }
  for (const [i, row] of rows.entries()) {
    try {
      await deps.google.client.deleteEvent(token.accessToken, calendarId, eventIdFor('block', row.id));
    } catch (err) {
      if (err instanceof GoogleApiError && (err.status === 404 || err.status === 410)) continue;
      warnLeft(err, rows.length - i);
      return;
    }
  }
}
