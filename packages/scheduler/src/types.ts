/** A half-open time interval [start, end) in epoch milliseconds. start < end. */
export interface Interval {
  start: number;
  end: number;
}

/** A fixed, immovable calendar event (e.g. a meeting synced from Google). */
export interface FixedEvent {
  id: string;
  start: number;
  end: number;
}

/** A flexible task to be auto-scheduled. Lower `priority` number = scheduled first. */
export interface FlexibleTask {
  id: string;
  title: string;
  priority: number;
  /** User-chosen order among same-priority tasks (board position); lower first. Defaults to 0. */
  sortOrder?: number;
  /** Total work time required, in ms. */
  durationMs: number;
  /** Deadline: every placed chunk must end at or before this epoch ms. */
  dueBy: number;
  /**
   * Smallest acceptable single block, in ms. Pieces are never shorter than this
   * unless less than min is left in total. When min and max cannot both hold,
   * min wins (fewer, longer pieces); see `splitDuration`.
   */
  minChunkMs: number;
  /** Largest single block, in ms, as long as it is consistent with `minChunkMs`. */
  maxChunkMs: number;
  /**
   * Optional HARD restriction: placement is confined to these windows
   * (intersected with free time before the due date). A chunk that cannot fit
   * is left unscheduled. Omit for unrestricted placement (previous behavior).
   */
  allowedWindows?: Interval[];
  /**
   * Index of the first piece's id (`task:<id>:<index>`); default 0. The caller sets it past the
   * indices that earlier pieces of the same task still hold outside the engine (core: pieces
   * already worked on), so the remaining pieces keep the ids they had instead of shifting down.
   */
  firstChunkIndex?: number;
  /**
   * Piece indexes the ids never take, whatever the number of pieces (core: the keys held by the
   * task's Started rows). The pieces are numbered from `firstChunkIndex` up, skipping these.
   * Absent or empty = plain `firstChunkIndex + i`.
   */
  skipChunkIndexes?: number[];
  /**
   * No real deadline: `dueBy` is only a placement bound (core: the horizon end). Such a task sorts
   * after every dated one at equal priority and order — its bound moves with the horizon, so as a
   * tie it would swap with a dated task's due time once a day. Absent = dated (as before).
   */
  undated?: boolean;
}

/** A recurring flexible block. `perPeriod` occurrences of `chunkMs` within each period. */
export interface Habit {
  id: string;
  title: string;
  priority: number;
  /** Duration of a single occurrence, in ms. */
  chunkMs: number;
  /** Target number of occurrences per period. */
  perPeriod: number;
  /** Concrete period boundaries over the horizon (caller-supplied, e.g. weeks). */
  periods: Interval[];
  /**
   * Optional concrete preferred placement windows (e.g. "mornings").
   * The engine prefers these; if an occurrence cannot fit, it falls back in tiers:
   * first the free time inside working hours (when the caller supplies them), then any free time in the whole
   * eligible day (within the period) — after work, then before it, when `ScheduleInput.workDays` is given.
   */
  preferredWindows?: Interval[];
  /**
   * Optional HARD restriction: placement is confined to these windows
   * (intersected with each period). Unlike preferredWindows, the engine never
   * places outside allowedWindows — an occurrence that cannot fit there is left
   * unscheduled. Omit for unrestricted placement (previous behavior).
   */
  allowedWindows?: Interval[];
  /**
   * Optional prior placements of this habit, in any order. The engine keeps
   * each slot verbatim when it is still valid — `chunkMs` long, inside its period
   * and its allowed window, and still free — so a replan does not shuffle habits
   * the user has already seen. Kept slots count toward the period target, reserve their free
   * time (plus the buffer gap) and consume their day. Stale slots are re-placed.
   */
  existingSlots?: Interval[];
  /**
   * Optional start times of occurrences that are already SETTLED outside the engine —
   * user-pinned ones, and ones that have already begun (their start is in the past).
   * Their days are consumed (so no auto occurrence lands on the same day) but no block
   * is emitted for them here: pinned ones arrive via `ScheduleInput.pinnedBlocks`, and
   * begun ones simply stay in the caller's store, untouched.
   * Only meaningful together with `allowedWindows`: habits without them are exempt
   * from the one-per-day cap, so there is no day to consume and this is a no-op.
   */
  consumedSlotTimes?: number[];
  /**
   * Optional per-period occurrence targets, parallel to `periods`. When present,
   * periodTargets[i] is the number of occurrences to place in periods[i]
   * (0 places none). When absent, every period uses `perPeriod` (previous behavior).
   */
  periodTargets?: number[];
}

/** Engine output: a concrete placement bound to a task or habit. */
export interface ScheduledBlock {
  /**
   * Deterministic id, e.g. "task:<id>:<index>" or "habit:<id>:<index>". Habits with
   * `allowedWindows` key on the day instead — "habit:<id>:<allowedWindowStart>" —
   * so an occurrence keeps its id across replans even when others come and go.
   */
  id: string;
  sourceType: 'task' | 'habit';
  sourceId: string;
  title: string;
  start: number;
  end: number;
}

/** An item (or portion of one) that could not be placed. */
export interface UnscheduledItem {
  sourceType: 'task' | 'habit';
  sourceId: string;
  title: string;
  reason: string;
  /** Amount of work time that could not be placed, in ms. */
  remainingMs: number;
}

/** Input to the scheduling engine. All times are epoch ms. */
export interface ScheduleInput {
  /** Available working time over the horizon (already expanded by the caller). */
  workingWindows: Interval[];
  /**
   * Optional full planning envelope [now, horizonEnd). When present the free
   * timeline spans the whole horizon rather than only `workingWindows`, so
   * habits (whose `allowedWindows` are full eligible days) may be placed outside
   * working hours — preferring, in order, their `preferredWindows`, then
   * `workingWindows`, then the whole eligible day. TASKS stay confined: their
   * candidate windows are intersected with `workingWindows`.
   *
   * Omitting this restores the previous FREE-TIMELINE behavior (free = working
   * hours) only. It is not a blanket engine-wide back-compat switch: the habit
   * sticky-slot rule ("a kept slot must lie inside a preferred window") applies
   * unconditionally.
   */
  horizon?: Interval;
  /** Immovable events that block time. */
  fixedEvents: FixedEvent[];
  /** Already-fixed engine blocks (user-pinned). Treated as busy AND echoed in output. */
  pinnedBlocks: ScheduledBlock[];
  tasks: FlexibleTask[];
  habits: Habit[];
  /**
   * Minimum free gap (ms) reserved on BOTH sides of every placed and pinned task/habit
   * block. Fixed events are not padded here (meeting padding happens upstream). Default 0.
   */
  blockBufferMs?: number;
  /**
   * Fill short gaps (tasks only): a task piece that fits no earlier gap may be shortened to fit
   * one — never below the task's min, on the 5-minute grid, leaving a rest that can still be cut
   * into [min, max] pieces — and the rest is then split evenly again. Absent/false = today's
   * placement, byte for byte.
   */
  fillShortGaps?: boolean;
  /**
   * With `fillShortGaps`: the gap that starts at `horizon.start` ("now") takes full pieces only
   * (manual tracking — an un-started piece there would shrink at every replan). No effect without
   * `fillShortGaps` or without a `horizon`.
   */
  protectNowGap?: boolean;
  /**
   * The user's working days, one per calendar day of the horizon, for the habit fallback below its
   * preferred window and the schedulable hours ("after work", owner decisions 2026-12-06/07). See
   * `WorkDay`. When present, such a habit goes to the first free time after one of its day's working
   * blocks (earliest block first, one buffer after it; from the usual start on a day without working
   * hours), and only when all of those are full, right before the day's first block, as late as
   * possible — never before the day's `floor` (06:00 local). A row placed after work is settled (see
   * `scheduleHabit`). Absent = the previous whole-day fallback (earliest free time of the earliest
   * open day), byte for byte.
   */
  workDays?: WorkDay[];
}

/**
 * One calendar day in the user's zone, for the habit fallback (`ScheduleInput.workDays`). Wall-clock
 * instants, never clipped at now or the horizon end: they describe the day, not the free time in it.
 */
export interface WorkDay {
  /** Local midnight starting the day — equal to the start of a habit's allowed window for that day. */
  start: number;
  /** The next local midnight. A habit's allowed window ending earlier is clipped by the horizon. */
  end: number;
  /** The earliest a fallback placement may start on this day (06:00 local). */
  floor: number;
  /** The day's working-hours blocks (Settings working hours only), merged and sorted; empty on a day without. */
  work: Interval[];
  /** A day without working hours: where its after-work time starts (the usual start of the working day). */
  usualStart: number;
}

/** Result of the scheduling engine. */
export interface ScheduleResult {
  blocks: ScheduledBlock[];
  unscheduled: UnscheduledItem[];
}
