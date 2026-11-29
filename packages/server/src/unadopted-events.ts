import type { FastifyInstance } from 'fastify';
import type { PendingDeleteRef, ScheduledBlock } from '@notreclaim/db';
import { eventIdFor } from '@notreclaim/google';
import type { AppDeps } from './app.js';
import { isGoogleConnected } from './auth/google-connection.js';
import { isMirrored } from './google-writeback.js';
import { runDetached } from './google-delete-loop.js';
import { deleteRecordedEvents, recordPendingDeletes } from './pending-deletes.js';

type Deps = Pick<AppDeps, 'google' | 'now'> & { repos: Pick<AppDeps['repos'], 'users' | 'pendingGoogleDeletes'> };

/**
 * The events a lost insert may have left for removed rows that held NO Google id and had not
 * ended, as speculative pending deletes on the user's NotReclaim calendar.
 *
 * Every block insert carries the id derived from its row (eventIdFor). When the insert landed but
 * its reply or the id write was lost, the row holds no id until a later cycle adopts the event
 * (409); a row removed before that leaves the event in Google for good — nothing references it
 * (drift and apply only walk rows) — and the block shows twice once it is planned again.
 *
 * - Only the removed row itself could ever have used that id (ids are per row; a row only inserts
 *   its own), so no live row's event is ever deleted for it.
 * - Bound: rows that end after `now`. Past rows are history; the manual-mode sweep removes only
 *   ended rows.
 * - None for a user without Google or without a NotReclaim calendar yet (nothing can have been
 *   inserted). A broken grant still gets them: they are drained after reconnecting.
 */
export async function unadoptedRefs(
  deps: { repos: Pick<AppDeps['repos'], 'users'> }, userId: string, removed: readonly ScheduledBlock[], now: number,
): Promise<PendingDeleteRef[]> {
  const rows = removed.filter((b) => !isMirrored(b) && b.endsAt.getTime() > now);
  if (rows.length === 0) return [];
  const user = await deps.repos.users.findById(userId);
  const calendarId = user?.autoScheduledCalendarId;
  if (!isGoogleConnected(user) || !calendarId) return [];
  return rows.map((row) => ({ calendarId, eventId: eventIdFor('block', row.id), speculative: true }));
}

/**
 * After block rows were removed (call it AFTER the user lock is released, the rows' delete
 * committed): record the events a lost insert may have left (unadoptedRefs), then try them once
 * (pending-deletes.ts deleteRecordedEvents: usually 404 = done). What is left waits for
 * reconcile's drain; nothing is logged per call.
 */
export async function removeUnadoptedEvents(
  app: FastifyInstance, deps: Deps, userId: string, removed: readonly ScheduledBlock[], now: number,
): Promise<void> {
  const refs = await unadoptedRefs(deps, userId, removed, now);
  if (refs.length === 0) return;
  await recordPendingDeletes(app, deps, userId, refs, deps.now());
  await deleteRecordedEvents(deps, userId, refs);
}

/**
 * removeUnadoptedEvents DETACHED from the request (re-review B): the routes that remove a row
 * answer, announce and replan without waiting for Google — exactly when such rows exist, Google
 * is often slow or down. Only this derived-id clean-up detaches; removing a MIRRORED row's event
 * keeps its own order (Google first, while the row still exists, under the lock).
 */
export function removeUnadoptedEventsDetached(
  app: FastifyInstance,
  deps: Deps,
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
