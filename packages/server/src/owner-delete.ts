import type { FastifyInstance } from 'fastify';
import type { ScheduledBlock } from '@notreclaim/db';
import type { AppDeps } from './app.js';
import { isMirrored, prefetchAccessToken } from './google-writeback.js';
import { deleteEventsBestEffort, logLeft, runDetached } from './google-delete-loop.js';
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
  const { result, events, unmirrored, from } = await deps.withUserLock(userId, async () => {
    // Rows overlapping [now, ∞): exactly the blocks that end after now. The clock is read HERE,
    // under the lock: a delete queued behind a long apply must not take a block that ended while
    // it waited for an upcoming one ("keep past"). One `now` for both reads, so a row that merely
    // ends meanwhile is never taken for a deleted one.
    const from = new Date(deps.now());
    const upcoming = () => deps.repos.scheduledBlocks.listByUserInRange(userId, from, END_OF_TIME);
    const captured = (await upcoming()).filter(owns);
    const result = await deleteOwners();
    if (captured.length === 0) return { result, events: [], unmirrored: [], from };
    const remaining = new Set((await upcoming()).map((b) => b.id));
    const gone = captured.filter((b) => !remaining.has(b.id));
    return { result, events: gone.filter(isMirrored), unmirrored: gone.filter((b) => !isMirrored(b)), from };
  });
  // The Google side runs DETACHED (Review B): the request answers as soon as the database
  // delete has committed and the lock is free, instead of waiting for every event (N × up to the
  // 15 s timeout). Nothing references these events any more — the rows are gone and drift and
  // apply only walk rows — so the follow-up replan cannot meet or re-create them. A process cut
  // off mid-loop (shutdown) leaves the rest, exactly like a failure. Never rejects.
  if (events.length > 0 || unmirrored.length > 0) {
    runDetached(
      app, { fields: { userId, ...logFields }, message: 'google write-back failed: events of a deleted task or habit not removed remotely' },
      () => removeOwnerEvents(app, deps, userId, events, unmirrored, from.getTime(), logFields),
    );
  }
  return result;
}

/** The detached Google side of deleteWithMirroredEvents (see there). */
async function removeOwnerEvents(
  app: FastifyInstance,
  deps: Pick<AppDeps, 'google' | 'now'> & { repos: Pick<AppDeps['repos'], 'users'> },
  userId: string,
  events: readonly ScheduledBlock[],
  unmirrored: readonly ScheduledBlock[],
  now: number,
  logFields: Record<string, unknown>,
): Promise<void> {
  // Rows with no id: the event a lost insert may have left under each one's derived id.
  await removeUnadoptedEvents(app, deps, userId, unmirrored, now);
  if (events.length === 0) return;
  const warn = { fields: { userId, ...logFields }, message: 'google write-back failed: events of a deleted task or habit not removed remotely' };
  const refs = events.map((b) => ({ calendarId: b.googleCalendarId!, eventId: b.googleEventId! }));
  const token = await prefetchAccessToken(deps, userId);
  if ('error' in token) {
    logLeft(app, token.error, refs.map((r) => `${r.calendarId}/${r.eventId}`), warn);
    return;
  }
  await deleteEventsBestEffort(app, deps, token.accessToken, refs, warn);
}
