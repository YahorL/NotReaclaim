import type {
  FlexibleTask,
  Habit,
  Interval,
  ScheduledBlock,
  UnscheduledItem,
  WorkDay,
} from './types.js';
import { intersectIntervals, mergeIntervals, subtractIntervals } from './intervals.js';
import { placeItem, placeItemLatest, placeTaskPieces, splitDuration } from './placement.js';

export interface ScheduleItemResult {
  blocks: ScheduledBlock[];
  free: Interval[];
  unscheduled: UnscheduledItem[];
}

/** How `scheduleTask` cuts a task; absent = today's even split, no piece ever shortened. */
export interface TaskPlacementOptions {
  /** Shorten a piece to fit an earlier gap (`placeTaskPieces`). */
  fillShortGaps?: boolean;
  /** With `fillShortGaps`: slots starting at or before this time take full pieces only. */
  protectUntil?: number;
  /** With `fillShortGaps`: the horizon end — no shortened piece into a slot it bounds. */
  horizonEnd?: number;
}

/**
 * The piece indexes of a task's ids: from `firstChunkIndex` up, never one in `skipChunkIndexes`.
 * Without skips this is exactly `firstChunkIndex + i`.
 */
function pieceIndexes(task: FlexibleTask, count: number): number[] {
  const skip = new Set(task.skipChunkIndexes ?? []);
  const out: number[] = [];
  for (let k = task.firstChunkIndex ?? 0; out.length < count; k++) if (!skip.has(k)) out.push(k);
  return out;
}

/** Split a task into chunks and place them before its due date. */
export function scheduleTask(
  free: Interval[],
  task: FlexibleTask,
  gapMs = 0,
  options: TaskPlacementOptions = {},
): ScheduleItemResult {
  const result = options.fillShortGaps
    ? placeTaskPieces(
      free, task.durationMs, task.minChunkMs, task.maxChunkMs, task.dueBy, task.allowedWindows, gapMs, options.protectUntil, options.horizonEnd,
    )
    : placeItem(free, splitDuration(task.durationMs, task.maxChunkMs, task.minChunkMs), task.dueBy, task.allowedWindows, gapMs);

  const indexes = pieceIndexes(task, result.placements.length);
  const blocks: ScheduledBlock[] = result.placements.map((p, i) => ({
    id: `task:${task.id}:${indexes[i]}`,
    sourceType: 'task',
    sourceId: task.id,
    title: task.title,
    start: p.start,
    end: p.end,
  }));

  const remainingMs = result.unplaced.reduce((a, b) => a + b, 0);
  const unscheduled: UnscheduledItem[] =
    remainingMs > 0
      ? [
          {
            sourceType: 'task',
            sourceId: task.id,
            title: task.title,
            reason: 'insufficient free time before due date',
            remainingMs,
          },
        ]
      : [];

  return { blocks, free: result.free, unscheduled };
}

/**
 * Cap state for "one habit occurrence per allowed-window day": the allowed (and
 * matching preferred) windows a habit may still be placed into. `allowed` stays
 * `undefined` for habits without `allowedWindows`, which are exempt from the cap.
 */
interface HabitWindowBudget {
  allowed: Interval[] | undefined;
  preferred: Interval[] | undefined;
}

/**
 * Drop the `allowed` entry containing `time` from the budget (and subtract it
 * from `preferred`), so no further occurrence can land on that day.
 *
 * Entries are day-granular by construction — core's `expandHabit` emits one per
 * eligible day — so consuming the containing entry is exactly "one per calendar
 * day" without any timezone logic in the engine.
 *
 * Returns the consumed entry (used as the occurrence's stable day identity), or
 * `undefined` when the habit is uncapped or the day was already consumed.
 */
function consumeWindowContaining(
  budget: HabitWindowBudget,
  time: number,
): Interval | undefined {
  if (!budget.allowed) return undefined;
  const day = budget.allowed.find((w) => time >= w.start && time < w.end);
  if (!day) return undefined;
  budget.allowed = budget.allowed.filter((w) => w !== day);
  if (budget.preferred) {
    budget.preferred = subtractIntervals(budget.preferred, [day]);
  }
  return day;
}

/**
 * Stable id for one habit occurrence.
 *
 * Capped habits (those with `allowedWindows`) key on the allowed entry the
 * occurrence's day was consumed from: the one-per-day cap makes that day unique
 * within a run, so an occurrence keeps its id across replans no matter how many
 * other occurrences appear, move or disappear — no index shifting exists.
 * Uncapped habits have no day identity and fall back to the ordinal.
 */
function occurrenceId(habitId: string, day: Interval | undefined, index: number): string {
  return `habit:${habitId}:${day ? day.start : index}`;
}

/** True when `time` still falls in an unconsumed allowed entry (always for uncapped habits). */
function dayAvailable(budget: HabitWindowBudget, time: number): boolean {
  if (!budget.allowed) return true;
  return budget.allowed.some((w) => time >= w.start && time < w.end);
}

/**
 * When a habit states a preference, stickiness must not outrank it: a prior slot
 * sitting outside every preferred window is re-placed (preferred-first) instead
 * of being kept forever. Habits with no preference keep their slots unchanged.
 *
 * `preferred` is expected pre-merged (see `preferredBounds`), so a slot straddling
 * two touching preferred windows still counts as "fully inside one".
 */
function insidePreferred(preferred: Interval[] | undefined, slot: Interval): boolean {
  if (!preferred) return true;
  return preferred.some((w) => slot.start >= w.start && slot.end <= w.end);
}

/** True when `slot` lies wholly inside one of the (merged) `windows`. */
function within(windows: Interval[], slot: Interval): boolean {
  return mergeIntervals(windows).some((w) => slot.start >= w.start && slot.end <= w.end);
}

/** The tiers above the whole day, best first: the preferred window, then working hours (1, 2). */
interface Tier {
  rank: number;
  windows: Interval[];
}

function tiersAboveWholeDay(
  bound: Interval[],
  preferred: Interval[] | undefined,
  workingWindows: Interval[] | undefined,
): Tier[] {
  const tiers: Tier[] = [];
  if (preferred && preferred.length > 0) tiers.push({ rank: 1, windows: preferred });
  if (workingWindows && workingWindows.length > 0) {
    const inHours = intersectIntervals(bound, workingWindows);
    if (inHours.length > 0) tiers.push({ rank: 2, windows: inHours });
  }
  return tiers;
}

/**
 * Place one occurrence in the tiers above the whole day, trying ever-wider windows:
 *   1. `preferred` — what the user asked for;
 *   2. `bound ∩ workingWindows` — the user is awake and available there.
 * `undefined` when neither has room; the caller then falls back below them (`placeBelow`):
 * after work, then just before it, when `ScheduleInput.workDays` is given (`afterWork`);
 * without work days, `bound` — the whole eligible day, which starts at midnight.
 *
 * Tier 2 keeps a habit whose preference is booked out inside the user's day; it is
 * skipped when the caller supplies no working windows (direct engine callers) or
 * when they do not overlap `bound` at all.
 *
 * Every tier is the SAME plain `placeItem` call (R25): the block buffer applies
 * inside a preferred window exactly as it does anywhere else, so the tiers differ
 * only in which candidate windows they offer. What keeps an exactly-sized window
 * usable is ordering, not an exemption — `schedule()` lets the habit with the least
 * room to spare claim its window before anyone else's reservation can encroach.
 *
 * Note that `placeItem`'s FIT never consults `gapMs` (only its reservation does), so
 * a window whose interior is still free is filled exactly — Morning 10:00–11:00 with
 * working hours starting at 10:00 is placed 10:00–11:00 and pads outward only.
 */
function placeAboveWholeDay(
  free: Interval[],
  chunkMs: number,
  deadline: number,
  tiers: Tier[],
  gapMs: number,
): ReturnType<typeof placeItem> | undefined {
  for (const tier of tiers) {
    const result = placeItem(free, [chunkMs], deadline, tier.windows, gapMs);
    if (result.placements.length > 0) return result;
  }
  return undefined;
}

/**
 * The fallback below the preferred window and the schedulable hours, "after work" (owner decisions
 * 2026-12-06/07; replaces the whole day's earliest minute, which was midnight on every day but today).
 * Built only from `ScheduleInput.workDays` — the user's working-hours blocks per calendar day — and the
 * habit's day windows.
 *
 * On each allowed day (a whole wall-clock day, as `expandHabit` emits it; matched to its `WorkDay` by
 * its start):
 *   - the BANDS run from one buffer after each working block's end to one buffer before the next
 *     block (the last to midnight) — a lunch gap, the time between a morning and an evening shift,
 *     the evening. A day without working hours has one band, from the usual start of the working day
 *     to midnight. Tier 3: earliest day with room, earliest slot. Keeping a buffer off the blocks
 *     keeps the occurrence's ± buffer out of working hours, so no task loses time to it, and keeps it
 *     clear of task pieces sliding inside the hours;
 *   - EARLY is the morning up to one buffer before the first block (before the usual start on a day
 *     without hours). Tier 4: earliest day with room, LATEST slot — as close to the start of work as
 *     possible. Not used on the horizon's clipped last day: its bands are still partly outside, and
 *     a habit placed early there would move into them as the horizon advances (core holds it back);
 *   - nothing starts before the day's FLOOR (06:00 local); what fits nowhere is missed.
 * Slot rank (sticky slots): 3 inside one of its day's bands, 4 anywhere else outside the tiers above.
 * A day without a `WorkDay` (a caller passing fewer) keeps the whole day as its band, as before.
 */
interface AfterWork {
  /** Rank of a slot outside the preferred window and working hours: 3 inside one of its day's bands, else 4. */
  rank(slot: Interval): 3 | 4;
  /** True when the slot starts before its day's floor (06:00): never a fallback placement. */
  beforeFloor(slot: Interval): boolean;
  /** The bands of the allowed day holding `time`, clipped to `within`. */
  bandOn(time: number, within: Interval[]): Interval[];
  /** Tier 3, then tier 4, over `bound` (allowed days, possibly clipped to a period or one day). */
  place(free: Interval[], chunkMs: number, deadline: number, bound: Interval[], gapMs: number): ReturnType<typeof placeItem>;
}

function afterWork(allowed: Interval[], workDays: WorkDay[], gapMs: number): AfterWork {
  const dayOf = (time: number) => allowed.find((w) => time >= w.start && time < w.end);
  // Matched by start: the allowed window's END is clipped at the horizon end, so "a work day starting
  // inside it" would miss the last day's (a weekend day's 09:00 usual start after a 07:30 horizon end).
  const infoOf = (day: Interval) => workDays.find((d) => d.start === day.start);
  const fromFloor = (info: WorkDay, parts: Interval[]): Interval[] => parts
    .map((p) => ({ start: Math.max(p.start, info.floor), end: p.end }))
    .filter((p) => p.end > p.start);
  // Unclipped (to the day's real end): a rank must not change as the horizon end moves.
  const bands = (day: Interval): Interval[] => {
    const info = infoOf(day);
    if (!info) return [day];
    const { work } = info;
    if (work.length === 0) return fromFloor(info, [{ start: info.usualStart, end: info.end }]);
    return fromFloor(info, work.map((b, i) => ({ start: b.end + gapMs, end: i + 1 < work.length ? work[i + 1]!.start - gapMs : info.end })));
  };
  const early = (day: Interval): Interval[] => {
    const info = infoOf(day);
    if (!info || day.end < info.end) return [];
    const end = info.work.length > 0 ? info.work[0]!.start - gapMs : info.usualStart;
    return fromFloor(info, [{ start: info.start, end }]);
  };
  // Each allowed day's bands (or morning), cut to `bound` — in day order. Never derived from `bound`'s
  // own pieces: `intersectIntervals` merges adjacent open days into ONE piece (Thursday 00:00 to
  // Saturday 00:00), and treating that as Thursday ran Thursday's band past midnight — a slot at
  // Friday 00:15 counted as "after work", then the next run re-judged it as Friday's morning and moved
  // it (the prototype's fixed-point failure, seed 15).
  const per = (bound: Interval[], part: (day: Interval) => Interval[]) =>
    allowed.flatMap((day) => intersectIntervals(intersectIntervals(part(day), [day]), bound));
  return {
    rank(slot) {
      const day = dayOf(slot.start);
      return !day || bands(day).some((b) => slot.start >= b.start && slot.end <= b.end) ? 3 : 4;
    },
    beforeFloor(slot) {
      const day = dayOf(slot.start);
      const info = day && infoOf(day);
      return info != null && slot.start < info.floor;
    },
    bandOn(time, within) {
      const day = dayOf(time);
      return day ? intersectIntervals(intersectIntervals(bands(day), [day]), within) : [];
    },
    place(free, chunkMs, deadline, bound, gap) {
      const inBand = placeItem(free, [chunkMs], deadline, per(bound, bands), gap);
      if (inBand.placements.length > 0) return inBand;
      return placeItemLatest(free, chunkMs, deadline, per(bound, early), gap);
    },
  };
}

export function scheduleHabit(
  free: Interval[],
  habit: Habit,
  gapMs = 0,
  workingWindows?: Interval[],
  workDays?: WorkDay[],
): ScheduleItemResult {
  // Capped habits only: an uncapped one (no day windows; direct engine callers) has no day to anchor.
  const after = workDays && habit.allowedWindows ? afterWork(habit.allowedWindows, workDays, gapMs) : undefined;
  // The fallback below the tiers above the whole day: after work, else (no work days) the whole day.
  const placeBelow = (freeNow: Interval[], deadline: number, bound: Interval[]) => (after
    ? after.place(freeNow, habit.chunkMs, deadline, bound, gapMs)
    : placeItem(freeNow, [habit.chunkMs], deadline, bound, gapMs));
  let remainingFree = free;
  const blocks: ScheduledBlock[] = [];
  let missed = 0;
  let index = 0;

  // Shared across the preferred-first attempt, the bound fallback and all
  // periods (allowed entries are period-disjoint anyway).
  const budget: HabitWindowBudget = {
    allowed: habit.allowedWindows,
    preferred: habit.preferredWindows,
  };

  // Hoisted out of the sticky loop: merged so a slot straddling two TOUCHING
  // preferred windows still counts as "fully inside one". `undefined` = the
  // habit states no preference, so stickiness is unconstrained by one.
  const preferredBounds =
    habit.preferredWindows && habit.preferredWindows.length > 0
      ? mergeIntervals(habit.preferredWindows)
      : undefined;

  // The days this habit may still use within one period. Called afresh at each use
  // (never hoisted): consumed days shrink the budget as occurrences are placed.
  const boundFor = (periodWindow: Interval[]): Interval[] =>
    budget.allowed ? intersectIntervals(budget.allowed, periodWindow) : periodWindow;

  // Record one occurrence: consume its day first, so the id keys on that day.
  const emit = (start: number, end: number): void => {
    const day = consumeWindowContaining(budget, start);
    blocks.push({
      id: occurrenceId(habit.id, day, index),
      sourceType: 'habit',
      sourceId: habit.id,
      title: habit.title,
      start,
      end,
    });
    index++;
  };

  // Occurrences settled outside the engine (user-pinned, or already begun) are not
  // emitted here, but their days are off-limits so an auto occurrence cannot double
  // up on them.
  for (const time of habit.consumedSlotTimes ?? []) {
    consumeWindowContaining(budget, time);
  }

  for (let i = 0; i < habit.periods.length; i++) {
    const period = habit.periods[i]!;
    const target = habit.periodTargets?.[i] ?? habit.perPeriod;
    const periodWindow: Interval[] = [period];
    let placed = 0;

    // Sticky slots first: keep prior placements that are still valid, so a
    // replan does not move habits the user has already seen. When fewer are asked for
    // than there are (perPeriod lowered), the best survive: in-window slots first, then
    // those in working hours, ties to the earliest — never simply the earliest.
    const inPeriod = (habit.existingSlots ?? []).filter(
      (s) => s.start >= period.start && s.end <= period.end,
    );
    // 1 inside the preferred window, 2 inside working hours, 3 anywhere else (the whole day) — with
    // work days, 3 in an after-work band and 4 anywhere else (see `afterWork`).
    const slotRank = (s: Interval): number =>
      preferredBounds && insidePreferred(preferredBounds, s) ? 1
        : workingWindows && within(workingWindows, s) ? 2 : after ? after.rank(s) : 3;
    const slots = inPeriod.length > target
      ? [...inPeriod].sort((x, y) => slotRank(x) - slotRank(y) || x.start - y.start)
      : inPeriod;
    // Slots whose day has nothing better than the whole day: kept only when no other day
    // offers better either (the loop below uses them before its whole-day fallback).
    const deferred: Interval[] = [];
    // Never before 06:00 in the fallback (owner decision 2026-12-07): a row there below the tiers
    // above — one left at 00:xx by the old whole-day rule — is re-placed, not kept.
    const keepable = (slot: Interval): boolean =>
      slot.end - slot.start === habit.chunkMs
      && dayAvailable(budget, slot.start)
      && !(after && slotRank(slot) >= 3 && after.beforeFloor(slot))
      && intersectIntervals(remainingFree, boundFor(periodWindow))
        .some((iv) => iv.start <= slot.start && iv.end >= slot.end);
    const keep = (slot: Interval): void => {
      // One buffer rule everywhere (R25): a kept slot reserves its ± gap like any
      // other block, whether or not it sits inside a preferred window.
      remainingFree = subtractIntervals(remainingFree, [
        { start: slot.start - gapMs, end: slot.end + gapMs },
      ]);
      emit(slot.start, slot.end);
    };
    // Re-judge (after work): a slot before its day's band (rank 4 — a row left at 00:xx, or one placed
    // early while every evening was full) moves into that band on its own day once it has room. The
    // same day keeps the occurrence's key: one calendar update, never a delete and a create.
    const intoBand = (slot: Interval): ReturnType<typeof placeItem> | undefined => {
      if (!after || slotRank(slot) !== 4) return undefined;
      const res = placeItem(remainingFree, [habit.chunkMs], period.end, after.bandOn(slot.start, periodWindow), gapMs);
      return res.placements.length > 0 ? res : undefined;
    };
    // Keep `slot`, or move it into its day's band when the re-judge says so.
    const keepOrRejudge = (slot: Interval): void => {
      const moved = intoBand(slot);
      if (!moved) {
        keep(slot);
        return;
      }
      remainingFree = moved.free;
      emit(moved.placements[0]!.start, moved.placements[0]!.end);
    };

    for (const slot of slots) {
      if (placed >= target) break;
      if (!dayAvailable(budget, slot.start)) continue;
      // A length mismatch means the user changed the habit's duration since the slot
      // was placed — it is not keepable and is re-placed at the new chunkMs.
      const canKeep = keepable(slot);

      // Stay on its day (owner decision 2026-12-02): an occurrence already placed keeps its DAY —
      // but only in the tiers above the whole day. On its day it takes the best of its preferred
      // window and working hours still free, and stays put where it already is at least that good.
      // When its day has nothing better than the whole day it is left to the loop below (another
      // day; kept only if no day offers better). A habit whose ONLY tier is the whole day — no
      // preference, no working hours on any day it may still use this period (a weekend-only
      // habit) — keeps the old rule: stay put, or re-place on its own day. (Judged over the
      // period, as the loop below sees it, not per day: core clips today's working hours at
      // `now`, so per day a weekday evening would look like a day without any.)
      // Uncapped habits have no day: they keep the old rule (stay put if inside the preference).
      const day = budget.allowed?.find((w) => slot.start >= w.start && slot.start < w.end);
      if (!day) {
        if (canKeep && insidePreferred(preferredBounds, slot)) {
          keep(slot);
          placed++;
        }
        continue;
      }
      const dayBound = intersectIntervals([day], periodWindow);
      const preferredIn = (bound: Interval[]): Interval[] | undefined =>
        preferredBounds && budget.preferred ? intersectIntervals(budget.preferred, bound) : undefined;
      const bound = boundFor(periodWindow);
      const wholeDayOnly = tiersAboveWholeDay(bound, preferredIn(bound), workingWindows).length === 0;
      const tiers = tiersAboveWholeDay(dayBound, preferredIn(dayBound), workingWindows);

      if (wholeDayOnly) {
        if (canKeep) {
          keepOrRejudge(slot);
          placed++;
          continue;
        }
        const res = placeBelow(remainingFree, period.end, dayBound);
        if (res.placements.length === 0) continue;
        remainingFree = res.free;
        emit(res.placements[0]!.start, res.placements[0]!.end);
        placed++;
        continue;
      }

      const rank = slotRank(slot);
      // Settled after work (owner decision 2026-12-06): a row in its day's after-work band stays put —
      // it does not move up into working hours that free up, nor to another day. Only its own day's
      // preferred window, once free, pulls it away. Without this the band only adds churn: several
      // habits queue after work, and each one moving up into the hours shifts the others along.
      if (after && canKeep && rank === 3) {
        const windowTier = tiers.find((tier) => tier.rank === 1);
        const res = windowTier && placeAboveWholeDay(remainingFree, habit.chunkMs, period.end, [windowTier], gapMs);
        if (res) {
          remainingFree = res.free;
          emit(res.placements[0]!.start, res.placements[0]!.end);
        } else {
          keep(slot);
        }
        placed++;
        continue;
      }
      let settled = false;
      for (const tier of tiers) {
        if (canKeep && rank <= tier.rank) {
          keep(slot);
          settled = true;
          break;
        }
        const res = placeAboveWholeDay(remainingFree, habit.chunkMs, period.end, [tier], gapMs);
        if (res) {
          remainingFree = res.free;
          emit(res.placements[0]!.start, res.placements[0]!.end);
          settled = true;
          break;
        }
      }
      if (settled) placed++;
      else if (canKeep && after) {
        // With work days a row below the tiers above stays on its day too (2026-12-07): no room above
        // on its day, so it moves into its day's band if there is room, else stays. Sending it to
        // other days' hours (the deferral below) disagreed with the own-day re-place of a taken row:
        // a taken Tue 17:10 row went to Tue 08:20 (own day), and the next run moved that to Monday.
        keepOrRejudge(slot);
        placed++;
      } else if (canKeep) deferred.push(slot);
      else if (after && rank >= 3) {
        // A row already below the tiers above (after work, before it, or a legacy 00:xx row) whose
        // slot was taken — or is no longer legal: with no room above on its day, it is re-placed
        // below them on that SAME day first — after work, then before it — keeping its key (one
        // calendar update; owner review 2026-12-07). Only then the loop below tries other days. A row
        // that was in its preferred window or working hours keeps the 2026-12-02 rule (other days'
        // windows and hours first).
        const res = placeBelow(remainingFree, period.end, dayBound);
        if (res.placements.length > 0) {
          remainingFree = res.free;
          emit(res.placements[0]!.start, res.placements[0]!.end);
          placed++;
        }
      }
    }

    for (let k = placed; k < target; k++) {
      // Recomputed per occurrence: consumed days shrink the budget as we go.
      const bound = boundFor(periodWindow);
      const preferred = budget.preferred
        ? intersectIntervals(budget.preferred, bound)
        : undefined;

      let res = placeAboveWholeDay(
        remainingFree, habit.chunkMs, period.end, tiersAboveWholeDay(bound, preferred, workingWindows), gapMs,
      );
      if (!res) {
        // No day offers better than the whole day: a slot that was waiting for one stays put.
        const waiting = deferred.findIndex(keepable);
        if (waiting >= 0) {
          keepOrRejudge(deferred[waiting]!);
          deferred.splice(0, waiting + 1);
          continue;
        }
        res = placeBelow(remainingFree, period.end, bound);
      }

      if (res.placements.length === 0) {
        // A miss changes nothing above (free time, day budget, deferred slots, ids), so every
        // later attempt in this period would miss the same way: count them all and move on. A
        // perPeriod far above the days left otherwise made one futile attempt per extra occurrence.
        missed += target - k;
        break;
      }

      const p = res.placements[0]!;
      // Whichever tier placed it, `placeItem` already took `[start − gap, end + gap]`.
      remainingFree = res.free;
      emit(p.start, p.end);
    }
  }

  const unscheduled: UnscheduledItem[] =
    missed > 0
      ? [
          {
            sourceType: 'habit',
            sourceId: habit.id,
            title: habit.title,
            reason: 'could not place all habit occurrences in free time',
            remainingMs: missed * habit.chunkMs,
          },
        ]
      : [];

  return { blocks, free: remainingFree, unscheduled };
}
