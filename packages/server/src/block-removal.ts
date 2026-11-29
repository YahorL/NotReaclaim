import type { FastifyInstance } from 'fastify';
import { NotFoundError, type ScheduledBlock } from '@notreclaim/db';
import type { AppDeps } from './app.js';
import { isMirrored, removeMirroredEventWithToken, type PrefetchedToken } from './google-writeback.js';
import { recordPendingDeletes } from './pending-deletes.js';

/**
 * Remove a block row together with its mirrored Google event. Call it while holding the user
 * lock, with a token fetched BEFORE taking it (see PrefetchedToken), so a replan can never run
 * between the two deletes (it would PUT to the event just removed). The Google delete is best
 * effort (logged with `onFailure`, the row still goes); with no token there is no Google call.
 * An event not confirmed removed is recorded as a pending delete AFTER the row delete committed
 * (pending-deletes.ts), for reconcile's drain. A row that drift (which runs outside the lock)
 * removed meanwhile counts as deleted, and records nothing: its remover owns it.
 */
export async function removeBlockAndEvent(
  app: FastifyInstance,
  deps: Pick<AppDeps, 'repos' | 'google' | 'now'>,
  userId: string,
  row: ScheduledBlock,
  token: PrefetchedToken | null,
  onFailure: { fields: Record<string, unknown>; message: string },
): Promise<void> {
  const gone = token ? await removeMirroredEventWithToken(app, deps, token, row, onFailure) : !isMirrored(row);
  try {
    await deps.repos.scheduledBlocks.delete(userId, row.id);
  } catch (err) {
    if (!(err instanceof NotFoundError)) throw err;
    return;
  }
  if (!gone) {
    await recordPendingDeletes(app, deps, userId, [{ calendarId: row.googleCalendarId!, eventId: row.googleEventId! }], deps.now());
  }
}

/**
 * True when unpinning `row` must remove it instead (spec, "Unpin fix"): a task block with no
 * engineKey, never Started and not yet begun. Unpinned, such a row is not busy time for assemble
 * (only pinned or frozen rows are), so the engine places its time again; removing it here makes
 * that immediate. Apply's sweep would remove it at the next replan too (B2c C4, the same rule; it
 * also heals rows unpinned before this fix existed).
 * Every other unpin stays a plain update: apply reclaims a keyed row, and in automatic tracking a
 * begun row is frozen history whose finished part is spent time.
 */
export function isOrphanOnUnpin(row: ScheduledBlock, now: number): boolean {
  return row.taskId != null && row.engineKey == null && row.startedAt == null && row.startsAt.getTime() > now;
}
