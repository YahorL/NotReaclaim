import type { ScheduledBlock } from '@notreclaim/db';
import { computeSpentMs, coversTaskTime, wholeSecondsLeft } from './spent.js';
import { QUARTER_HOUR_MS, round15 } from './time-windows.js';

const SECOND_MS = 1_000;
const MINUTE_MS = 60_000;

export interface StartBlockPatch {
  pinned: true;
  startedAt: Date;
  startsAt?: Date;
  endsAt?: Date;
}

/**
 * Start: pin and stamp startedAt = now (the raw instant), then
 * - pressed BEFORE the block (now < startsAt): move it to round15(now), keeping its length —
 *   unless round15(now) is not earlier than its planned start (pressed within 7.5 minutes of a start
 *   that is not on the quarter grid), in which case its times are kept: Start never pushes a block
 *   later than planned. No clamping against what follows: the replan plans around it.
 * - pressed once it has begun (startsAt <= now, so also exactly at its start): pull the start to
 *   round15(now), keeping the end (it shrinks, or grows by up to 7.5 minutes when round15 lands
 *   before a start off the quarter grid) — unless round15(now) is not before the end.
 * A new start never lands on time that already counted: `recentEnds` are the ends
 * of the user's other task blocks that count as spent (the caller decides which), and a new start
 * before the latest of them that lies in (new start, now] is raised to it — never past the block's
 * own start (a block that already overlapped one keeps its start). Since that latest end is at
 * most `now`, the clamp never empties a block. A begun block whose start moves LATER is raised past
 * such an end the same way.
 * `from` replaces round15(now) as the candidate start in both branches (see exactStartMs); the
 * clamp then applies to it the same way, so the start is the later of the two.
 * A block so short that it would be over before the press even so begins at the press instead
 * (shortStartMs), so a block is never already over when it is Started.
 * `keepBegun` (automatic tracking, or a stopped block Started again: its time already counts): a
 * block that has begun keeps its times (stamp and pin only).
 */
export function startBlockPatch(
  startsAtMs: number, endsAtMs: number, now: number, recentEnds: number[] = [], from: number = round15(now),
  keepBegun = false,
): StartBlockPatch {
  const snapped = from;
  const patch: StartBlockPatch = { pinned: true, startedAt: new Date(now) };
  // `keepBegun` (automatic tracking, decision 2026-11-30): a block that has already begun has been
  // counting since its start, so Start only stamps and pins it — its start and minutes are kept.
  if (keepBegun && startsAtMs <= now) return patch;
  const short = shortStartMs(startsAtMs, endsAtMs, now, recentEnds, from);
  if (short != null) return { ...patch, startsAt: new Date(short), endsAt: new Date(short + (endsAtMs - startsAtMs)) };
  let start = now < startsAtMs ? Math.min(snapped, startsAtMs) : snapped;
  const counted = recentEnds.filter((end) => end > start && end <= now);
  if (counted.length > 0) {
    if (start < startsAtMs) start = Math.min(Math.max(...counted), startsAtMs);
    else if (startsAtMs <= now) start = Math.max(...counted);
  }
  if (now < startsAtMs) {
    if (start < startsAtMs) {
      patch.startsAt = new Date(start);
      patch.endsAt = new Date(start + (endsAtMs - startsAtMs));
    }
  } else if (start < endsAtMs) {
    patch.startsAt = new Date(start);
  }
  return patch;
}

/**
 * Start on a block still to come that is shorter than the distance Start would move it back: moved to
 * the snapped start (`from`, raised to a counted end in `recentEnds`, see startBlockPatch) and keeping
 * its length, it would already be over at the press (5 minutes at 10:30, Start at 10:06:30 →
 * 10:00–10:05), so the work it was Started for would not count. It begins at the current minute
 * instead, truncated like exactStartMs (10:06–10:11); the current second for a block under a minute
 * long, `now` for one under a second. Null for every other block, which keeps its snapped start: also
 * one that has begun (Start keeps its end, which lies ahead) or is about to (it keeps its times).
 * The caller treats this start as exact (running-pieces.ts): the block worked on until now ends there.
 */
export function shortStartMs(
  startsAtMs: number, endsAtMs: number, now: number, recentEnds: number[] = [], from: number = round15(now),
): number | null {
  const lengthMs = endsAtMs - startsAtMs;
  const snapped = Math.max(from, ...recentEnds.filter((end) => end <= now));
  if (startsAtMs <= now || snapped + lengthMs > now) return null;
  const minute = Math.floor(now / MINUTE_MS) * MINUTE_MS;
  const second = Math.floor(now / SECOND_MS) * SECOND_MS;
  return [minute, second].find((start) => start + lengthMs > now) ?? now;
}

/**
 * Whether a block still has the times such a Start gave it: its start is the one shortStartMs picks for
 * its length at its press (`startedAt`). Another Start on it changes nothing in manual tracking, where a
 * begun block is otherwise pulled to round15(now): that slot was over before the first press, so moving
 * back there would only add minutes nobody worked. `startedAt` has to stay the first press for this to
 * hold at the next one. A block resized, dragged or shortened by a hand-over since is judged by the times
 * it has now, so it is usually no longer one.
 */
export function isShortStarted(b: { startsAt: Date; endsAt: Date; startedAt: Date | null }): boolean {
  if (b.startedAt == null) return false;
  const pressed = b.startedAt.getTime();
  // As it was at the press: still to come (any start after it), with this length.
  const planned = pressed + 1;
  return shortStartMs(planned, planned + b.endsAt.getTime() - b.startsAt.getTime(), pressed) === b.startsAt.getTime();
}

/**
 * Start at the exact minute (automatic tracking, owner decision). `startsToCut` are the starts of
 * the OTHER running hand-placed, never-Started task blocks that begin at or after the Started
 * block's snapped start, so Start would leave them whole beside it (both counting). Returns where
 * the Started block begins instead, so that they can end there: the current minute, truncated
 * (times without seconds), when every one that can be cut began before it; otherwise (pressed
 * within the minute one began) the current second, truncated. Always a whole second, never
 * milliseconds: Google keeps whole seconds, so a row with milliseconds would never quite match its
 * event, and a block cut within a second would leave a zero-length event. So one
 * that began within the current second (at or after it) cannot be cut: it is ignored here and left
 * whole by the caller. Null when none can be cut: Start keeps round15(now).
 */
export function exactStartMs(now: number, startsToCut: number[]): number | null {
  const second = Math.floor(now / SECOND_MS) * SECOND_MS;
  const cuttable = startsToCut.filter((s) => s < second);
  if (cuttable.length === 0) return null;
  const minute = Math.floor(now / MINUTE_MS) * MINUTE_MS;
  return minute > Math.max(...cuttable) ? minute : second;
}

/** How long the rest of a task waits after Stop (owner decision 2026-12-05). */
export const STOP_PAUSE_MS = 30 * MINUTE_MS;
/** The placement grid (scheduler placement.ts): a pause ends on it. */
const PAUSE_GRID_MS = 5 * MINUTE_MS;

/**
 * Whether Stop may act on a block at `now`: a task block that is running by the tracking mode's
 * rule — the web's own (currentOrNext.ts isRunningBlock), so Stop is never offered on a block the
 * server refuses:
 * - in both modes, a Started block that has not ended (Start snaps to the NEAREST quarter, so it
 *   may begin up to 7.5 minutes ahead; one dragged ahead is "running" too);
 * - in automatic tracking also a block that has begun and not ended, Started or not (it counts by
 *   itself). In manual tracking such a block never counts, so there is nothing to stop.
 * A block still to come, or already ended (ending exactly now included), is not; nor is a stopped
 * one (`stoppedAt`), whose end can still lie some minutes ahead (stopBlockEndMs): planning keeps
 * treating those minutes as the block's, but the user is not working on it any more.
 */
export function isStoppable(
  b: { taskId: string | null; startsAt: Date; endsAt: Date; startedAt: Date | null; stoppedAt: Date | null }, now: number,
  requireStartToTrack: boolean,
): boolean {
  if (b.taskId == null || b.stoppedAt != null || b.endsAt.getTime() <= now) return false;
  return b.startedAt != null || (!requireStartToTrack && b.startsAt.getTime() <= now);
}

/**
 * Whether giving a block the end `newEndMs` (a drag, a resize, an edit in Google) puts a stopped
 * one back to work, so its `stoppedAt` is cleared: only a LATER end that is still ahead does. Correcting
 * the record of a stopped block (a shorter one, one moved earlier, or a longer one that is over
 * too) leaves it stopped.
 */
export function resumesStopped(b: { stoppedAt: Date | null; endsAt: Date }, newEndMs: number, now: number): boolean {
  return b.stoppedAt != null && newEndMs > b.endsAt.getTime() && newEndMs > now;
}

/** Stop pauses only when pressed MORE than this before the block's planned end (owner decision 2026-12-07). */
export const STOP_PAUSE_LEAD_MS = 5 * MINUTE_MS;

/**
 * Whether a Stop pauses its task (decisions of 2026-12-05/06/07), from the rows as they are before
 * the Stop's write. `stopped` must be stoppable in this tracking mode (isStoppable), so it always
 * counts: every running block does in automatic tracking, and only Started ones run in manual.
 * - `untilMs`: the pause end (stopPauseUntilMs), or null when this Stop pauses nothing:
 *   - pressed 5 minutes or less before the block's planned end (STOP_PAUSE_LEAD_MS; strictly more
 *     pauses, whether or not Stop shortens the block — a 15-minute piece cannot be shortened);
 *   - the task has left the plan (completed, backlog, archived: a Complete that raced the Stop);
 *   - B: nothing of the task is left to plan (`toPlanMs` <= 0).
 * - `toPlanMs`: what planning would still place once the block ends at `newEndMs`, counted as
 *   assemble does: the duration, minus spent by the task view's rule in this mode (computeSpentMs
 *   over its other finished blocks), minus the stopped block at its new length (spent, or pinned
 *   coverage while its floor end is still ahead), minus the full length of its other parts that
 *   cover time as planning counts them (spent.ts coversTaskTime: pinned, Started or running, not
 *   ended; beyond the horizon only Started ones), in whole seconds (spent.ts wholeSecondsLeft).
 */
export function stopPauseFor(input: {
  task: { id: string; durationMs: number; status: string };
  stopped: ScheduledBlock;
  newEndMs: number;
  blocks: readonly ScheduledBlock[];
  requireStartToTrack: boolean;
  now: number;
  /** The planning horizon's end (horizonEndMs): beyond it only a Started part covers time. */
  horizonEndMs: number;
}): { untilMs: number | null; toPlanMs: number } {
  const { task, stopped, newEndMs, requireStartToTrack, now } = input;
  const others = input.blocks.filter((b) => b.taskId === task.id && b.id !== stopped.id);
  const coveredAheadMs = others
    .filter((b) => coversTaskTime(b, now, { requireStartToTrack }, input.horizonEndMs))
    .reduce((sum, b) => sum + (b.endsAt.getTime() - b.startsAt.getTime()), 0);
  const toPlanMs = wholeSecondsLeft(task.durationMs
    - computeSpentMs(task.id, others, requireStartToTrack, now)
    - (newEndMs - stopped.startsAt.getTime())
    - coveredAheadMs);
  const inPlan = task.status === 'pending' || task.status === 'scheduled';
  const early = stopped.endsAt.getTime() - now > STOP_PAUSE_LEAD_MS;
  return { untilMs: inPlan && early && toPlanMs > 0 ? stopPauseUntilMs(now, newEndMs) : null, toPlanMs };
}

/**
 * Pause after Stop (2026-12-05): the stopped task's rest is not planned before this instant. Counted
 * from the press or the block's new end, whichever is later (Stop can leave the end up to 15
 * minutes ahead), rounded UP to the 5-minute placement grid, plus STOP_PAUSE_MS. A stored, fixed
 * instant: every replan during the pause sees the same boundary, so idle replans write nothing.
 */
export function stopPauseUntilMs(pressMs: number, newEndMs: number): number {
  return Math.ceil(Math.max(pressMs, newEndMs) / PAUSE_GRID_MS) * PAUSE_GRID_MS + STOP_PAUSE_MS;
}

/** Stop: end at round15(now), never before start+15min, never after the original end. */
export function stopBlockEndMs(startsAtMs: number, endsAtMs: number, now: number): number {
  const minEnd = startsAtMs + QUARTER_HOUR_MS;
  // End the running block now: snap end to the nearest 15 min, never below start+15 min
  // (no zero-length block) and never past the original end (Stop only shortens).
  return Math.min(endsAtMs, Math.max(round15(now), minEnd));
}
