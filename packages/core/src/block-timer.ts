import type { ScheduledBlock } from '@notreclaim/db';
import { computeSpentMs } from './spent.js';
import { QUARTER_HOUR_MS, round15 } from './time-windows.js';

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
 * Moving a start EARLIER never goes back over time that already counted: `recentEnds` are the ends
 * of the user's other task blocks that count as spent (the caller decides which), and a new start
 * before the latest of them that lies in (new start, now] is raised to it — never past the block's
 * own start (a block that already overlapped one keeps its start). Since that latest end is at
 * most `now` and the block's own start bounds it, the clamp never empties a block.
 * `from` replaces round15(now) as the candidate start in both branches (see exactStartMs); the
 * clamp then applies to it the same way, so the start is the later of the two.
 * `keepBegun` (automatic tracking): a block that has begun keeps its times (stamp and pin only).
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
  let start = now < startsAtMs ? Math.min(snapped, startsAtMs) : snapped;
  if (start < startsAtMs) {
    const counted = recentEnds.filter((end) => end > start && end <= now);
    if (counted.length > 0) start = Math.min(Math.max(...counted), startsAtMs);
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

const SECOND_MS = 1_000;
const MINUTE_MS = 60_000;

/**
 * Start at the exact minute (automatic tracking, owner decision). `startsToCut` are the starts of
 * the OTHER running hand-placed, never-Started task blocks that begin at or after the Started
 * block's snapped start, so Start would leave them whole beside it (both counting). Returns where
 * the Started block begins instead, so that they can end there: the current minute, truncated
 * (times without seconds), when every one that can be cut began before it; otherwise (pressed
 * within the minute one began) the current second, truncated. Always a whole second, never
 * milliseconds: Google keeps whole seconds, so a row with milliseconds would never match its event
 * (drift would rewrite it) and a block cut within a second would leave a zero-length event. So one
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
 * A block still to come, or already ended (ending exactly now included), is not.
 */
export function isStoppable(
  b: { taskId: string | null; startsAt: Date; endsAt: Date; startedAt: Date | null }, now: number,
  requireStartToTrack: boolean,
): boolean {
  if (b.taskId == null || b.endsAt.getTime() <= now) return false;
  return b.startedAt != null || (!requireStartToTrack && b.startsAt.getTime() <= now);
}

/**
 * Whether a Stop pauses its task (decisions 2026-12-05 and A/B of 2026-12-06), from the rows as
 * they are before the Stop's write:
 * - `untilMs`: the pause end (stopPauseUntilMs), or null when this Stop pauses nothing —
 *   A: it did not shorten the block (its new end is its planned end, e.g. Stop in the last 7.5
 *      minutes), so there is no freed time to keep the task out of;
 *   B: the task has nothing left to plan after it (`leftMs` <= 0).
 * - `leftMs`: the task's time left once the block ends at `newEndMs`, by the task view's spent
 *   rule in this tracking mode (computeSpentMs): its other finished blocks, plus the stopped block
 *   at its new length when it counts (always in automatic tracking; Started in manual) — even
 *   when that new end is still ahead (the 15-minute floor).
 */
export function stopPauseFor(input: {
  task: { id: string; durationMs: number };
  stopped: ScheduledBlock;
  newEndMs: number;
  blocks: readonly ScheduledBlock[];
  requireStartToTrack: boolean;
  now: number;
}): { untilMs: number | null; leftMs: number } {
  const { task, stopped, newEndMs, requireStartToTrack, now } = input;
  const others = input.blocks.filter((b) => b.id !== stopped.id);
  const counts = !requireStartToTrack || stopped.startedAt != null;
  const spent = computeSpentMs(task.id, others, requireStartToTrack, now)
    + (counts ? newEndMs - stopped.startsAt.getTime() : 0);
  const leftMs = task.durationMs - spent;
  const shortened = newEndMs < stopped.endsAt.getTime();
  return { untilMs: shortened && leftMs > 0 ? stopPauseUntilMs(now, newEndMs) : null, leftMs };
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
