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
 * replans. The block takes the title of the task as read last.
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
    return deps.repos.scheduledBlocks.create(userId, {
      taskId: task.id, title: task.title, startsAt: input.startsAt, endsAt: input.endsAt, pinned: true,
    });
  });
  announceBlockWrite(deps, userId);
  const replan = ctx.afterMutation(userId);
  return { block, replan };
}

/**
 * Updates a block. An object patch without `pinned: false` is a blind update under the lock
 * (no read, no token lookup; 404 from the update). Otherwise the row is re-read under the lock
 * (404 if gone) and the patch — the function form computed from that row and the arrival clock,
 * where it may throw (e.g. BadRequestError) to write nothing — is applied to it.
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
  // Only a patch that is a function or unpins needs the row; any other is a blind update.
  const blind = typeof patch === 'function' || patch.pinned === false ? null : patch;
  const dataFor = (row: ScheduledBlock) => (typeof patch === 'function' ? patch(row, now) : patch);
  const removes = (row: ScheduledBlock, data: BlockPatch) => data.pinned === false && isOrphanOnUnpin(row, now);
  const onFailure = { fields: { blockId: id }, message: 'google write-back failed: unpinned block event not removed remotely' };

  // The row an unpin removed (for its possible unadopted event, after the lock).
  const removedRow: { row?: ScheduledBlock } = {};
  const attempt = (token: PrefetchedToken | null) => deps.withUserLock(userId, async (): Promise<UpdateBlockResult | 'needs-token'> => {
    if (blind) return { kind: 'updated', block: await deps.repos.scheduledBlocks.update(userId, id, blind) };
    const row = await deps.repos.scheduledBlocks.findById(userId, id);
    if (!row) throw new NotFoundError(`ScheduledBlock ${id} not found`);
    const data = dataFor(row);
    // Decision 2026-11-30: a Started block is tracked work and always stays pinned (core treats it
    // as pinned whatever its flag). Nothing is written, nothing announced, no replan.
    if (data.pinned === false && row.startedAt != null) throw new BadRequestError(STARTED_UNPIN_MESSAGE);
    if (removes(row, data)) {
      if (isMirrored(row) && !token) return 'needs-token';
      await removeBlockAndEvent(app, deps, userId, row, token, onFailure);
      removedRow.row = row;
      return { kind: 'removed', id: row.id };
    }
    return { kind: 'updated', block: await deps.repos.scheduledBlocks.update(userId, row.id, data) };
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
