import type { FastifyInstance } from 'fastify';
import type { ScheduledBlock } from '@notreclaim/db';
import { GoogleApiError } from '@notreclaim/google';
import type { AppDeps } from './app.js';
import { isMirrored, prefetchAccessToken } from './google-writeback.js';
import { removeUnadoptedEvents } from './unadopted-events.js';

/** Upper bound for "every row from now on": a plain ISO year the database stores as is. */
const END_OF_TIME = new Date('9999-12-31T23:59:59.999Z');

/**
 * Delete tasks or habits together with the Google events of their blocks that END AFTER NOW
 * (upcoming and in-progress); past events stay as a record (owner decision 2026-11-27, "Remove
 * upcoming, keep past"). Without this the rows cascade away and nothing ever finds their
 * events again: drift and apply only walk rows. Entries left behind by deletes made before this
 * existed are not looked for.
 *
 * Under the per-user lock: read the owner's mirrored rows ending after now, run `deleteOwners`
 * (the cascade removes the rows), then re-read and keep only the events whose row is really
 * gone. A replan's compute + apply runs under the same lock, so it either finished before the
 * read (whatever it mirrored is read here) or starts after the delete (it reads no owner and no
 * rows of it), and once the rows are gone nothing references their events. Drift runs outside
 * the lock and only updates or deletes rows it read: a cascaded one fails that cycle with
 * NotFound, as any cascade did before — it never re-creates a row or an event
 * (owner-delete.test.ts pins all three timings against a real reconcile).
 *
 * After the lock: look up the token and delete the events one by one, best effort. 404/410 means
 * already gone. The first other failure (or a failed token lookup) stops the loop with one warn
 * line saying how many were left behind — each call can take up to Google's timeout, so the
 * request stays bounded. No Google call ever runs under the lock. Returns what `deleteOwners`
 * returned; a throw from it (404 for an unknown id) propagates with no Google call.
 */
export async function deleteWithMirroredEvents<T>(
  app: FastifyInstance,
  deps: Pick<AppDeps, 'google' | 'now' | 'withUserLock'> & { repos: Pick<AppDeps['repos'], 'scheduledBlocks' | 'users'> },
  userId: string,
  owns: (block: ScheduledBlock) => boolean,
  deleteOwners: () => Promise<T>,
  logFields: Record<string, unknown>,
): Promise<T> {
  const from = new Date(deps.now());
  const { result, events, unmirrored } = await deps.withUserLock(userId, async () => {
    // Rows overlapping [now, ∞): exactly the blocks that end after now. One `now` for both
    // reads, so a row that merely ends meanwhile is never taken for a deleted one.
    const upcoming = () => deps.repos.scheduledBlocks.listByUserInRange(userId, from, END_OF_TIME);
    const captured = (await upcoming()).filter(owns);
    const result = await deleteOwners();
    if (captured.length === 0) return { result, events: [], unmirrored: [] };
    const remaining = new Set((await upcoming()).map((b) => b.id));
    const gone = captured.filter((b) => !remaining.has(b.id));
    return { result, events: gone.filter(isMirrored), unmirrored: gone.filter((b) => !isMirrored(b)) };
  });
  // Rows with no id: the event a lost insert may have left under each one's derived id.
  await removeUnadoptedEvents(app, deps, userId, unmirrored, from.getTime());
  if (events.length === 0) return result;

  const warnLeft = (err: unknown, left: number) => app.log.warn(
    { err, userId, ...logFields, left },
    'google write-back failed: events of a deleted task or habit not removed remotely',
  );
  const token = await prefetchAccessToken(deps, userId);
  if ('error' in token) {
    warnLeft(token.error, events.length);
    return result;
  }
  for (const [i, row] of events.entries()) {
    try {
      await deps.google.client.deleteEvent(token.accessToken, row.googleCalendarId!, row.googleEventId!);
    } catch (err) {
      if (err instanceof GoogleApiError && (err.status === 404 || err.status === 410)) continue;
      warnLeft(err, events.length - i);
      return result;
    }
  }
  return result;
}
