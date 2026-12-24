import { isDiscardableUnstarted, resumesStopped } from '@notreclaim/core';
import { NotFoundError, type ScheduledBlock, type TaskWithSubtasks } from '@notreclaim/db';
import type { AppDeps } from '../app.js';
import { isOrphanOnUnpin, removeBlockAndEvent } from '../block-removal.js';
import { removeUnadoptedEventsDetached } from '../unadopted-events.js';
import { dataChanged } from '../events.js';
import { isMirrored, prefetchAccessToken, type PrefetchedToken } from '../google-writeback.js';
import type { ServiceContext } from './context.js';
import { BadRequestError } from '../errors.js';

/**
 * Block writes shared by the `/schedule` routes and the MCP block tools. Each runs its
 * read-modify-write under `deps.withUserLock`, the lock a replan holds around its compute +
 * apply, so a write that arrives mid-replan waits and lands on top of the replan's result.
 * Inside the lock: only DB work and, for an unpin that removes the block, its one Google call.
 * Outside: the unlocked reads, the Google token lookup, the announcement and the follow-up
 * replan (which takes the lock itself, so it is started only after the section has returned).
 */

export type BlockPatch = { startsAt?: Date; endsAt?: Date; pinned?: boolean };

/** Why PATCH {pinned: false} on a Started block is refused (also the MCP tool's wording). */
export const STARTED_UNPIN_MESSAGE =
  'This block was started: a started block is tracked work and stays where it is. Use Stop to end it.';
/**
 * Why a task block is refused on a slot that has already ended while "Only count time after I
 * press Start" is on (400, like the other refusals). Answered only when the manual-mode sweep in
 * GET /schedule (manual-sweep.ts) would delete the row on the next load — before this, the write
 * answered 201/200 and the block silently vanished. The web says the same words (planner
 * endedSlot.ts ENDED_SLOT_TEXT) when it refuses such a slot before sending it.
 */
export const ENDED_SLOT_MESSAGE =
  'That time has already passed. With "Only count time after I press Start" on, a block there can\'t be counted. Pick a time that ends later.';

/**
 * Refuses a task block write that would leave a row the manual-mode sweep discards: core's own
 * rule (isDiscardableUnstarted), so it agrees exactly with the sweep — a slot that ended before
 * manual tracking was switched on (`requireStartSince`) is kept by the sweep and allowed here; a
 * Started block or a habit block is never swept. Settings are read only for a slot that has
 * ended, so a write to the future pays nothing. Automatic tracking (or no settings row) never
 * sweeps: there a finished block is the time log.
 */
async function refuseSweptSlot(
  deps: Pick<AppDeps, 'repos'>,
  userId: string,
  row: { taskId: string | null; startedAt: Date | null; endsAt: Date },
  now: number,
): Promise<void> {
  if (row.taskId == null || row.startedAt != null || row.endsAt.getTime() > now) return;
  const settings = await deps.repos.settings.getByUserId(userId);
  if (settings?.requireStartToTrack && isDiscardableUnstarted(row, now, settings.requireStartSince)) {
    throw new BadRequestError(ENDED_SLOT_MESSAGE);
  }
}

export type UpdateBlockResult = { kind: 'updated'; block: ScheduledBlock } | { kind: 'removed'; id: string };

/**
 * A block write can create, move, start, stop or remove time already spent, so it changes the
 * tasks' spentMs as well as the schedule.
 */
export function announceBlockWrite(deps: Pick<AppDeps, 'events'>, userId: string): void {
  deps.events.emit(dataChanged(userId, 'schedule', 'tasks'));
}

/**
 * A hand-placed (pinned) block for a task. The task is read unlocked first (404 if unknown).
 * With `check`, the task is read again under the lock and `check` runs on that fresh copy
 * (with the arrival clock) before the block is created: a throw writes nothing and never
 * replans. The block takes the title of the task as read last. A slot the manual-mode sweep
 * would discard (ended, "Only count time after I press Start" on) is refused under the lock,
 * after `check`, with ENDED_SLOT_MESSAGE (refuseSweptSlot).
 */
export async function createPinnedBlock(
  ctx: ServiceContext,
  userId: string,
  input: { taskId: string; startsAt: Date; endsAt: Date },
  check?: (task: TaskWithSubtasks, now: number) => void,
): Promise<{ block: ScheduledBlock; replan: Promise<void> }> {
  const { deps } = ctx;
  const now = deps.now();
  const read = async () => {
    const task = await deps.repos.tasks.findById(userId, input.taskId);
    if (!task) throw new NotFoundError(`Task ${input.taskId} not found`);
    return task;
  };
  const unlocked = await read();
  const block = await deps.withUserLock(userId, async () => {
    let task = unlocked;
    if (check) {
      task = await read();
      check(task, now);
    }
    // After `check`: a caller's own (stricter) refusal keeps its wording (MCP pin_task: past starts).
    await refuseSweptSlot(deps, userId, { taskId: task.id, startedAt: null, endsAt: input.endsAt }, now);
    return deps.repos.scheduledBlocks.create(userId, {
      taskId: task.id, title: task.title, startsAt: input.startsAt, endsAt: input.endsAt, pinned: true,
    });
  });
  announceBlockWrite(deps, userId);
  const replan = ctx.afterMutation(userId);
  return { block, replan };
}

/**
 * Updates a block. An object patch without `pinned: false` never looks up a token, and without a new
 * end it is a blind update under the lock (no read; 404 from the update). Otherwise the row is re-read under the lock
 * (404 if gone) and the patch — the function form computed from that row and the arrival clock,
 * where it may throw (e.g. BadRequestError) to write nothing — is applied to it. A patch whose
 * new end is at or before now also reads the row: a move or resize the manual-mode sweep would
 * discard is refused (ENDED_SLOT_MESSAGE, refuseSweptSlot), nothing written. A later end that is still
 * ahead puts a stopped block back to work (core resumesStopped).
 *
 * Unpin fix: when the patch unpins a hand-placed task block that was never Started and has not
 * begun (isOrphanOnUnpin, clocked at arrival), the row is removed with its Google event instead
 * (`{ kind: 'removed' }`), and the replan that follows re-places its time — unless the task is held
 * (a Started block of it runs or lies ahead, core assemble.ts): then that time is planned only by
 * the replan once that block ends (block-end-wake.ts). No "not here" marker is recorded (unlike
 * `DELETE /schedule/:id`), so the replan may choose the same slot again. The token for that
 * Google call is looked up before taking the lock: decided on an unlocked peek, and fetched only
 * when the row will be removed and is mirrored. If a replan mirrored it while this waited, the
 * locked section lets go and the call comes back once with a token.
 *
 * A patch function is evaluated on the peek too, only to decide that prefetch (a throw there is
 * ignored: the locked evaluation is the authoritative one), and again on every locked attempt —
 * so it must be free of side effects.
 */
export async function updateBlock(
  ctx: ServiceContext,
  userId: string,
  id: string,
  patch: BlockPatch | ((row: ScheduledBlock, now: number) => BlockPatch),
): Promise<{ result: UpdateBlockResult; replan: Promise<void> }> {
  const { app, deps } = ctx;
  const now = deps.now();
  // Only a patch that is a function, unpins, or ends the block at or before now (the manual-mode
  // sweep check below) needs the unlocked peek; any other goes straight to the lock.
  const endsInPast = (p: BlockPatch) => p.endsAt != null && p.endsAt.getTime() <= now;
  const blind = typeof patch === 'function' || patch.pinned === false || endsInPast(patch) ? null : patch;
  const dataFor = (row: ScheduledBlock) => (typeof patch === 'function' ? patch(row, now) : patch);
  const removes = (row: ScheduledBlock, data: BlockPatch) => data.pinned === false && isOrphanOnUnpin(row, now);
  const onFailure = { fields: { blockId: id }, message: 'google write-back failed: unpinned block event not removed remotely' };

  // The row an unpin removed (for its possible unadopted event, after the lock).
  const removedRow: { row?: ScheduledBlock } = {};
  const attempt = (token: PrefetchedToken | null) => deps.withUserLock(userId, async (): Promise<UpdateBlockResult | 'needs-token'> => {
    if (blind && !blind.endsAt) return { kind: 'updated', block: await deps.repos.scheduledBlocks.update(userId, id, blind) };
    const row = await deps.repos.scheduledBlocks.findById(userId, id);
    if (!row) throw new NotFoundError(`ScheduledBlock ${id} not found`);
    const data = dataFor(row);
    // Decision 2026-11-30: a Started block is tracked work and always stays pinned (core treats it
    // as pinned whatever its flag). Nothing is written, nothing announced, no replan.
    if (data.pinned === false && row.startedAt != null) throw new BadRequestError(STARTED_UNPIN_MESSAGE);
    // A move or resize onto a slot that has ended: refused when the manual-mode sweep would
    // discard the result (the row's own task and Started state, the new end).
    if (data.endsAt) await refuseSweptSlot(deps, userId, { taskId: row.taskId, startedAt: row.startedAt, endsAt: data.endsAt }, now);
    if (removes(row, data)) {
      if (isMirrored(row) && !token) return 'needs-token';
      await removeBlockAndEvent(app, deps, userId, row, token, onFailure);
      removedRow.row = row;
      return { kind: 'removed', id: row.id };
    }
    const resumes = data.endsAt != null && resumesStopped(row, data.endsAt.getTime(), now);
    return { kind: 'updated', block: await deps.repos.scheduledBlocks.update(userId, row.id, { ...data, ...(resumes ? { stoppedAt: null } : {}) }) };
  });

  let token: PrefetchedToken | null = null;
  if (!blind) {
    const peek = await deps.repos.scheduledBlocks.findById(userId, id);
    let prefetch = false;
    try {
      prefetch = peek != null && removes(peek, dataFor(peek)) && isMirrored(peek);
    } catch {
      // Stale data: the locked evaluation decides (and throws, if it still applies).
    }
    if (prefetch) token = await prefetchAccessToken(deps, userId);
  }
  let result = await attempt(token);
  // Mirrored by a replan while this waited, with no token fetched: come back once with one.
  if (result === 'needs-token') result = await attempt(await prefetchAccessToken(deps, userId));
  if (result === 'needs-token') throw new Error('unreachable: a token was passed');
  // A removed row with no id: the event a lost insert may have left (unadopted-events.ts).
  if (removedRow.row) removeUnadoptedEventsDetached(app, deps, userId, [removedRow.row], now);
  announceBlockWrite(deps, userId);
  const replan = ctx.afterMutation(userId);
  return { result, replan };
}
