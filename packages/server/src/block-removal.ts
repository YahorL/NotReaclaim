import type { FastifyInstance } from 'fastify';
import { NotFoundError, type ScheduledBlock } from '@notreclaim/db';
import type { AppDeps } from './app.js';
import { removeMirroredEventWithToken, type PrefetchedToken } from './google-writeback.js';

/**
 * Remove a block row together with its mirrored Google event. Call it while holding the user
 * lock, with a token fetched BEFORE taking it (see PrefetchedToken), so a replan can never run
 * between the two deletes (it would PUT to the event just removed). The Google delete is best
 * effort (logged with `onFailure`, the row still goes); with no token there is no Google call.
 * A row that drift (which runs outside the lock) removed meanwhile counts as deleted.
 */
export async function removeBlockAndEvent(
  app: FastifyInstance,
  deps: Pick<AppDeps, 'repos' | 'google'>,
  userId: string,
  row: ScheduledBlock,
  token: PrefetchedToken | null,
  onFailure: { fields: Record<string, unknown>; message: string },
): Promise<void> {
  if (token) await removeMirroredEventWithToken(app, deps, token, row, onFailure);
  try {
    await deps.repos.scheduledBlocks.delete(userId, row.id);
  } catch (err) {
    if (!(err instanceof NotFoundError)) throw err;
  }
}

/**
 * True when unpinning `row` must remove it instead (spec, "Unpin fix"): a task block with no
 * engineKey, never Started and not yet begun. Unpinned, such a row is invisible to the replan —
 * apply diffs or sweeps only keyed unpinned rows, and assemble treats only pinned or frozen rows
 * as busy — so it would stay (with its Google event) while the engine places its time again.
 * Every other unpin stays a plain update: apply reclaims a keyed row, and in automatic tracking a
 * begun row is frozen history whose finished part is spent time.
 */
export function isOrphanOnUnpin(row: ScheduledBlock, now: number): boolean {
  return row.taskId != null && row.engineKey == null && row.startedAt == null && row.startsAt.getTime() > now;
}
