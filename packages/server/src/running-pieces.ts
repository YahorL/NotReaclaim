import type { FastifyInstance } from 'fastify';
import { QUARTER_HOUR_MS, stopBlockEndMs } from '@notreclaim/core';
import { NotFoundError, type ScheduledBlock } from '@notreclaim/db';
import type { AppDeps } from './app.js';
import { isMirrored, type PrefetchedToken } from './google-writeback.js';
import { removeBlockAndEvent } from './block-removal.js';

/**
 * A running piece ended less than half a quarter hour after its start is DELETED instead of
 * stopped: Stop's arithmetic (round15, floored at start + 15 min) would leave a 15-minute block
 * ending in the future and counting 15 minutes for a few minutes of work, if any.
 */
export const SHORT_PIECE_MS = QUARTER_HOUR_MS / 2;

type Deps = Pick<AppDeps, 'repos' | 'google' | 'now'>;

/**
 * The user's task blocks running at `now` that `isTarget` picks: start ≤ now < end, or Started
 * with a start still ahead — Start snaps to the NEAREST quarter, so a block Started at 09:08 runs
 * from 09:15 (at most 7.5 minutes ahead); it is running all the same (the web's rule is
 * `startedAt != null && endsAt > now`) and, having begun "in the future", it is short. A stopped block
 * whose end is still ahead is a target too: it is not worked on, but it still takes up its time, so
 * it must end where the next one begins (or both would count).
 */
export async function runningTargets(deps: Deps, userId: string, now: number, isTarget: (b: ScheduledBlock) => boolean) {
  return (await deps.repos.scheduledBlocks.listByUserInRange(userId, new Date(now), new Date(now + SHORT_PIECE_MS + 1)))
    .filter((b) => b.taskId != null && b.endsAt.getTime() > now
      && (b.startsAt.getTime() <= now || b.startedAt != null) && isTarget(b));
}

/**
 * When the user began working on a piece. Start snaps a block's start to the NEAREST quarter (up
 * to 7.5 minutes either way), so when a Started block's `startedAt` lies within that distance of
 * its start, the piece began at the EARLIER of the two: Started at 09:08 → runs from 09:15, so at
 * 09:22 it has been worked on for 14 minutes, not 7; Started at 09:07 on a block that began at
 * 09:00 → it began at 09:00 (Start did not move it), as did a Started block dragged earlier ("I
 * actually began at 9"). Otherwise — never Started, or Started long ago and dragged since — its
 * start.
 */
function beganAt(b: ScheduledBlock): number {
  const start = b.startsAt.getTime();
  const started = b.startedAt?.getTime();
  return started != null && started >= start - SHORT_PIECE_MS ? Math.min(started, start) : start;
}

const isShort = (b: ScheduledBlock, now: number) => now - beganAt(b) < SHORT_PIECE_MS;

/**
 * Whether Start (automatic tracking) deletes this running block instead of ending it: begun less
 * than SHORT_PIECE_MS ago and either an auto piece never Started, or Started — whatever its
 * origin (owner decision 2026-11-27, "Remove X's block": the user moved on within moments, so the
 * block goes and its task returns to automatic planning; those few minutes are not counted). A
 * hand-placed (pinned) block that was never Started is never deleted, nor is one the user stopped
 * (owner decision 2026-12-23: its record stays, however short). `stoppedAt` as read before this
 * hand-over tells: an earlier hand-over marks only blocks it did not find short, and those never
 * become short later.
 */
export const deletedOnStart = (b: ScheduledBlock, now: number) =>
  b.stoppedAt == null && isShort(b, now) && (b.startedAt != null || !b.pinned);

/**
 * Where a running block's record begins once another block is Started: its start — except for one
 * Started, then stopped within SHORT_PIECE_MS, whose start was snapped AHEAD of the press (Started 09:08,
 * so 09:15–09:30; stopped 09:10). The new block begins there too, which would leave this one no
 * room: it is recorded from the minute it was Started, but not over time that a block which has
 * ended since already counts (`recentEnds`).
 */
export function recordStartMs(b: ScheduledBlock, recentEnds: number[]): number {
  const start = b.startsAt.getTime();
  const began = beganAt(b);
  if (b.stoppedAt == null || began >= start || !isShort(b, b.stoppedAt.getTime())) return start;
  return Math.min(start, Math.max(Math.floor(began / 60_000) * 60_000, ...recentEnds));
}

/**
 * Under the user lock: end every running task piece `isTarget` picks, as of `now` (the arrival
 * clock). See endRunningPieces.
 */
export async function endRunningPiecesUnderLock(
  app: FastifyInstance,
  deps: Deps,
  userId: string,
  now: number,
  isTarget: (b: ScheduledBlock) => boolean,
  token: PrefetchedToken | null,
  removed?: ScheduledBlock[],
): Promise<number | 'needs-token'> {
  return endRunningPieces(app, deps, userId, now, await runningTargets(deps, userId, now, isTarget), token, undefined, removed);
}

/**
 * Under the user lock: end the running task pieces `targets` (from runningTargets), as of `now`
 * (the arrival clock). A piece that ran at least SHORT_PIECE_MS gets Stop's write — end =
 * stopBlockEndMs, pinned (a Started one keeps its startedAt), marked stopped (`stoppedAt`: its end can
 * lie minutes ahead), so it is never re-planned, counts once it has ended, and the pinned pass
 * pushes the new end to Google even when it is already in the past. A shorter one is deleted with
 * its Google event (best effort, like DELETE /schedule/:id) — unless the user had stopped it (owner
 * decision 2026-12-24): it stays like a longer one, with the end Stop gave it. With `startedBlock` (Start), a piece
 * that would run past the started block's new start ends there instead; a hand-placed (pinned)
 * block that was never Started is never deleted: young or not, it ends at the started block's
 * start, or is left as it is when that would leave it with no length; a Started block is deleted
 * when begun under SHORT_PIECE_MS ago (deletedOnStart), and otherwise ended like a hand-placed one. A Started block always ends
 * exactly at the started block's start when that lies inside it, even where Stop's arithmetic
 * would end it earlier (the recent-end clamp can raise the new start above round15(now)): it was
 * the user's explicit timer, running up to the hand-over. With `startedBlock.exact` (Start at the exact
 * minute, see exactStartMs) every piece begun before the started block's start ends exactly
 * there, even where Stop's arithmetic would end it earlier (round15(now) rounded down), so no
 * minute between the two is left uncounted. A block the user had stopped is ended there like a Started one,
 * never deleted; when its record moves back to the minute it was Started (recordStartMs), a block it
 * had taken over from ends at that minute. Returns how many pieces changed, or 'needs-token'
 * when a piece to delete has a Google event and the caller passed no token: it then lets go of
 * the lock, looks one up (token lookups never run under the lock) and comes back once. Nothing is
 * written before that answer. Callers start without a token: a piece to delete that is mirrored
 * is rare (begun under 7.5 minutes ago), and no read happens before the lock.
 */
export async function endRunningPieces(
  app: FastifyInstance,
  deps: Deps,
  userId: string,
  now: number,
  targets: ScheduledBlock[],
  token: PrefetchedToken | null,
  startedBlock?: { start: number; exact: boolean; recentEnds: number[] },
  // Collects every row deleted here, so the caller can look for a lost insert's event after the
  // lock (unadopted-events.ts).
  removed?: ScheduledBlock[],
): Promise<number | 'needs-token'> {
  // What becomes of each piece: a new end, 'delete' (begun less than SHORT_PIECE_MS ago), or
  // 'keep' (a hand-placed block that Start may not shorten to nothing).
  const fate = (b: ScheduledBlock): number | 'delete' | 'keep' => {
    // Start never deletes a hand-placed (pinned) block that was never Started: the user put it
    // there. A Started block begun under SHORT_PIECE_MS ago is deleted (deletedOnStart); a longer
    // one (pinned or unpinned since through PATCH) is ended like a hand-placed block.
    const handPlaced = startedBlock != null && (b.pinned || b.startedAt != null);
    if (startedBlock ? deletedOnStart(b, now) : b.stoppedAt == null && isShort(b, now)) return 'delete';
    const end = stopBlockEndMs(b.startsAt.getTime(), b.endsAt.getTime(), now);
    if (!startedBlock) return end;
    const start = recordStartMs(b, startedBlock.recentEnds);
    // Start: the block being started now counts from its (new) start, so the ended piece stops
    // there. Stop's 15-minute floor and a start off the quarter grid would otherwise make the
    // two overlap (10:10 running, Start at 10:19: ended at 10:25, Started from 10:15).
    if (startedBlock.start > start && startedBlock.start < end) return startedBlock.start;
    // At the exact minute (at most `now`, so before the piece's end): ending at round15(now) would
    // leave a gap before it (a piece running at 09:17 would end at 09:15, the Started one 09:17).
    if (startedBlock.exact && startedBlock.start > start && startedBlock.start < b.endsAt.getTime()) return startedBlock.start;
    // A Started block (automatic tracking, "Start next") ran up to the hand-over: it ends exactly there.
    if (b.startedAt != null && startedBlock.start > start && startedBlock.start < b.endsAt.getTime()) return startedBlock.start;
    // A hand-placed block that begins where (or after) the Started block begins would be left
    // with no length at all: it is left as it is. An auto piece in that position (only a Started
    // block that has already ended can begin before it) keeps Stop's arithmetic.
    if (handPlaced && startedBlock.start <= start) return 'keep';
    return end;
  };
  const plan = targets.map((b) => ({ b, end: fate(b), startsAt: undefined as Date | undefined })).filter(({ end }) => end !== 'keep');
  if (startedBlock) {
    for (const p of plan) {
      const start = recordStartMs(p.b, startedBlock.recentEnds);
      if (typeof p.end !== 'number' || p.end >= p.b.endsAt.getTime() || start === p.b.startsAt.getTime()) continue;
      p.startsAt = new Date(start);
      for (const o of plan) if (o !== p && typeof o.end === 'number' && o.b.startsAt.getTime() < start && o.end > start) o.end = start;
    }
  }
  if (!token && plan.some(({ b, end }) => end === 'delete' && isMirrored(b))) return 'needs-token';
  for (const { b, end, startsAt } of plan) {
    if (typeof end === 'number') {
      try {
        await deps.repos.scheduledBlocks.update(userId, b.id, { ...(startsAt ? { startsAt } : {}), endsAt: new Date(end), pinned: true, stoppedAt: b.stoppedAt ?? new Date(now) });
      } catch (err) {
        // Gone since it was read (drift runs outside the user lock, or a cascade): nothing left to
        // end — the same as the delete below. Any other error still propagates.
        if (!(err instanceof NotFoundError)) throw err;
      }
      continue;
    }
    // Gone meanwhile (a cascade or drift) counts as done; an event not confirmed removed is
    // recorded as a pending delete after the row delete (block-removal.ts).
    await removeBlockAndEvent(app, deps, userId, b, token, {
      fields: { blockId: b.id }, message: 'google write-back failed: ended piece event not removed remotely',
    });
    removed?.push(b);
  }
  return plan.length;
}
