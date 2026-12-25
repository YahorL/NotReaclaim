import type { Interval } from './types.js';
import { intersectIntervals, subtractIntervals, mergeIntervals } from './intervals.js';

const SECOND_MS = 1_000;

/**
 * Split `durationMs` into chunk sizes summing exactly to it, distributed as evenly
 * as possible. Uses the fewest chunks such that none exceeds `maxChunkMs`; that
 * count already keeps every chunk >= `minChunkMs` whenever any count can satisfy
 * both bounds. Pieces are never shorter than min unless less than min is left in
 * total (then it is one piece of the remaining size). When min and max cannot
 * both hold (e.g. an unsplit task, min = max = 60m, whose duration grew to 90m),
 * min wins: fewer, longer pieces (`floor(d / min)`, at least one) that may exceed
 * max. A non-positive or non-finite `minChunkMs` is ignored (max-only split).
 * Pieces are whole seconds (as even as those allow: 100 minutes in 7 → 858 s, then 857 s each): a
 * calendar keeps no fraction of a second, so a piece with one never matched its own event. Only
 * sizes that are not whole seconds themselves are still split to the millisecond.
 */
export function splitDuration(durationMs: number, maxChunkMs: number, minChunkMs = 0): number[] {
  if (durationMs <= 0) return [];
  if (durationMs <= maxChunkMs) return [durationMs];

  let n = Math.ceil(durationMs / maxChunkMs);
  if (Number.isFinite(minChunkMs) && minChunkMs > 0 && n * minChunkMs > durationMs) {
    n = Math.max(1, Math.floor(durationMs / minChunkMs));
  }
  const bounds = Number.isFinite(minChunkMs) && minChunkMs > 0 ? [durationMs, maxChunkMs, minChunkMs] : [durationMs, maxChunkMs];
  const unit = bounds.every((ms) => ms % SECOND_MS === 0) ? SECOND_MS : 1;
  const base = Math.floor(durationMs / unit / n);
  const remainder = durationMs / unit - base * n;
  const chunks: number[] = [];
  for (let k = 0; k < n; k++) {
    chunks.push((base + (k < remainder ? 1 : 0)) * unit);
  }
  return chunks;
}

/**
 * Auto placements land on a 5-minute clock grid: "8:07 PM" reads as a glitch,
 * "8:10 PM" reads as a schedule. 5 divides 60, so plain epoch-ms rounding is
 * timezone-safe (every real UTC offset is a whole number of minutes, and the
 * grid repeats every 5).
 */
const GRID_MS = 5 * 60_000;

/**
 * Where a piece of `size` starts in the free `slot`: moved up to the 5-minute grid when it still ends
 * by the slot's end and the deadline; else up to the whole second (a slot that begins at "now" begins
 * at any millisecond); else at the slot's raw start.
 */
function startInSlot(slot: Interval, size: number, deadline: number): number {
  const fits = (start: number) => start + size <= slot.end && start + size <= deadline;
  const up = (step: number) => Math.ceil(slot.start / step) * step;
  return [up(GRID_MS), up(SECOND_MS)].find(fits) ?? slot.start;
}

export interface Placement {
  start: number;
  end: number;
}

export interface PlaceItemResult {
  placements: Placement[];
  /** Free timeline after removing the placed blocks. */
  free: Interval[];
  /** Chunk sizes that could not be placed. */
  unplaced: number[];
}

/**
 * Greedily place each chunk size into the earliest free slot large enough,
 * optionally restricted to `candidateWindows`, never ending after `deadline`.
 */
export function placeItem(
  free: Interval[],
  chunkSizes: number[],
  deadline: number,
  candidateWindows?: Interval[],
  gapMs = 0,
): PlaceItemResult {
  let remainingFree = mergeIntervals(free);
  const placements: Placement[] = [];
  const unplaced: number[] = [];

  for (const size of chunkSizes) {
    const candidates = candidateWindows
      ? intersectIntervals(remainingFree, candidateWindows)
      : remainingFree;

    const slot = candidates.find(
      (s) => s.end - s.start >= size && s.start + size <= deadline,
    );

    if (!slot) {
      unplaced.push(size);
      continue;
    }

    // Nudge the start up to the grid, but only when the chunk still fits the slot
    // it was chosen for and still beats the deadline. The slot search above stays
    // earliest-fit: an exact-fit window (Evening Routine's 23:29–23:59 × 30m) is
    // kept at its own start rather than skipped in favour of a later alignable one.
    const start = startInSlot(slot, size, deadline);

    const placement: Placement = { start, end: start + size };
    placements.push(placement);
    // Reserve the gap on BOTH sides so a later placement cannot butt up against
    // this one from the left either.
    remainingFree = subtractIntervals(remainingFree, [
      { start: placement.start - gapMs, end: placement.end + gapMs },
    ]);
  }

  return { placements, free: remainingFree, unplaced };
}

/**
 * One chunk as LATE as possible: the windows are tried in the order given (callers pass one per day,
 * earliest day first), and inside a window the latest free slot that fits wins. The end is the slot's
 * end (or the deadline, if earlier); the start is moved DOWN to the 5-minute grid when the chunk still
 * fits the slot, else the exact fit is kept — `placeItem`'s grid rule mirrored, so an exactly-sized
 * gap is still used. The buffer is reserved on both sides exactly as in `placeItem`.
 */
export function placeItemLatest(
  free: Interval[],
  size: number,
  deadline: number,
  windows: Interval[],
  gapMs = 0,
): PlaceItemResult {
  const merged = mergeIntervals(free);
  for (const w of windows) {
    const candidates = intersectIntervals(merged, [w]);
    for (let i = candidates.length - 1; i >= 0; i--) {
      const slot = candidates[i]!;
      const end = Math.min(slot.end, deadline);
      if (end - slot.start < size) continue;
      const aligned = Math.floor((end - size) / GRID_MS) * GRID_MS;
      const start = aligned >= slot.start ? aligned : end - size;
      const placement: Placement = { start, end: start + size };
      return {
        placements: [placement],
        free: subtractIntervals(merged, [{ start: placement.start - gapMs, end: placement.end + gapMs }]),
        unplaced: [],
      };
    }
  }
  return { placements: [], free: merged, unplaced: [size] };
}

/**
 * True when `ms` of work can be cut into pieces that are each within [min, max] (0 trivially
 * can). The fewest pieces that respect max is `ceil(ms / max)`; that count is the best chance
 * for min too, so it decides.
 */
export function isCuttable(ms: number, minChunkMs: number, maxChunkMs: number): boolean {
  return ms === 0 || (ms > 0 && Math.ceil(ms / maxChunkMs) * minChunkMs <= ms);
}

/**
 * The largest legal shortened piece for `slot` (0 = none): it starts at the slot's start moved
 * up to the 5-minute grid, its length is a 5-minute multiple, it is at least `minChunkMs` and
 * shorter than `target`, it ends by both the slot's end and the deadline, and it leaves a rest
 * that can still be cut into [min, max] pieces (`isCuttable`). "Leave at least min" alone is not
 * enough when min > max / 2: with 45/60, a 75-minute rest cannot be cut legally.
 */
function shortenedPieceMs(
  slot: Interval, target: number, rest: number, minChunkMs: number, maxChunkMs: number, deadline: number,
): number {
  const start = Math.ceil(slot.start / GRID_MS) * GRID_MS;
  let p = Math.floor(Math.min(Math.min(slot.end, deadline) - start, target - 1) / GRID_MS) * GRID_MS;
  for (; p > 0 && p >= minChunkMs; p -= GRID_MS) {
    if (isCuttable(rest - p, minChunkMs, maxChunkMs)) return p;
  }
  return 0;
}

/**
 * Manual tracking: an un-started piece placed in the gap that starts at "now" slides forward with
 * every replan, and so does whatever is placed right behind it — the start of the gap after it
 * moves with it. `frontier` is the end of that sliding chain (initially now): a placement that
 * starts at or before it (on the 5-minute grid) joins the chain and pushes it to its own end plus
 * the buffer. Slots starting at or before the frontier take full pieces only, so no shortened
 * piece sits in a gap that would shrink with every replan.
 */
export function slidingFrontier(frontier: number, placement: Placement, gapMs: number): number {
  return placement.start <= Math.ceil(frontier / GRID_MS) * GRID_MS ? Math.max(frontier, placement.end + gapMs) : frontier;
}

/**
 * "Fill short gaps" placement for one task's remaining `durationMs`.
 *
 * Pieces are today's even split (`splitDuration`) placed earliest-first with `placeItem`'s exact
 * fit and grid rule — until a candidate slot comes BEFORE any slot the next piece fits in full and
 * can hold a legal shortened piece (`shortenedPieceMs`). That shorter piece is placed there and
 * the rest is split evenly again, exactly as a fresh task of that size would be. So:
 *   - nothing shortened → the very same placements as `placeItem(splitDuration(...))`;
 *   - a replan after a piece is done (or Started) cuts the rest just as this run did: the even
 *     split is self-similar, so later pieces never change when an earlier one begins (owner
 *     decision 2026-11-28, "equal parts" — a greedy re-cut changed them at every hand-over).
 *
 * A task that cannot be cut into [min, max] pieces at all ("min wins", or less than min in total)
 * is never shortened, and neither is a piece in a slot bounded by `horizonEnd` (it moves with every
 * replan). Slots starting at or before `protectUntil` (the gap that starts at "now",
 * manual tracking, extended over the sliding chain — `slidingFrontier`) take full pieces only. The buffer is reserved around each piece exactly as in
 * `placeItem`; the fit never consults it.
 */
export function placeTaskPieces(
  free: Interval[],
  durationMs: number,
  minChunkMs: number,
  maxChunkMs: number,
  deadline: number,
  candidateWindows?: Interval[],
  gapMs = 0,
  protectUntil?: number,
  horizonEnd?: number,
): PlaceItemResult {
  let queue = splitDuration(durationMs, maxChunkMs, minChunkMs);
  if (!(durationMs >= minChunkMs && isCuttable(durationMs, minChunkMs, maxChunkMs))) {
    return placeItem(free, queue, deadline, candidateWindows, gapMs);
  }

  let remainingFree = mergeIntervals(free);
  const placements: Placement[] = [];
  const unplaced: number[] = [];
  // In time order from the first shortening on: a shortened piece, and every piece after one,
  // only goes AFTER the task's latest piece. Before any shortening the pieces are placeItem's,
  // already in time order. So a task's pieces always run in placement (key) order, and the rest
  // after the earliest one is exactly what a fresh plan of that rest gives — which keeps a piece
  // beginning, or Start pressed on it, free of writes. It also closes the gap that starts now to
  // the smaller pieces of a re-split rest (protected, it takes full pieces only).
  let latestEnd = -Infinity;
  let anyShortened = false;
  // The protected (sliding) region: a piece of this task placed in it slides too, so the gap
  // behind that piece is protected as well (see `slidingFrontier`).
  let frontier = protectUntil;

  while (queue.length > 0) {
    const target = queue[0]!;
    const rest = queue.reduce((a, b) => a + b, 0);
    const candidates = candidateWindows
      ? intersectIntervals(remainingFree, candidateWindows)
      : remainingFree;

    let placement: Placement | undefined;
    let shortened = 0;
    for (const s of candidates) {
      const afterLatest = s.start >= latestEnd;
      if (anyShortened && !afterLatest) continue;
      if (s.end - s.start >= target && s.start + target <= deadline) {
        const start = startInSlot(s, target, deadline); // placeItem's rule
        placement = { start, end: start + target };
        break;
      }
      if (!afterLatest || (frontier !== undefined && s.start <= frontier)) continue;
      // Never into a slot the horizon end bounds (directly, or through a deadline at or past it —
      // an undated task's deadline IS the horizon end): that bound moves forward with every
      // replan, so the piece would grow at every poll. A full piece there is fine (fixed size).
      if (horizonEnd !== undefined && Math.min(s.end, deadline) >= horizonEnd) continue;
      const p = shortenedPieceMs(s, target, rest, minChunkMs, maxChunkMs, deadline);
      if (p > 0) {
        const start = Math.ceil(s.start / GRID_MS) * GRID_MS;
        placement = { start, end: start + p };
        shortened = p;
        break;
      }
    }

    if (!placement) {
      unplaced.push(target);
      queue = queue.slice(1);
      continue;
    }

    placements.push(placement);
    latestEnd = Math.max(latestEnd, placement.end);
    if (frontier !== undefined) frontier = slidingFrontier(frontier, placement, gapMs);
    if (shortened > 0) anyShortened = true;
    remainingFree = subtractIntervals(remainingFree, [
      { start: placement.start - gapMs, end: placement.end + gapMs },
    ]);
    queue = shortened > 0 ? splitDuration(rest - shortened, maxChunkMs, minChunkMs) : queue.slice(1);
  }

  return { placements, free: remainingFree, unplaced };
}
