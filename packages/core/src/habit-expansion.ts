import { DateTime } from 'luxon';
import type { Habit as EngineHabit, Interval } from '@notreclaim/scheduler';
import type { Habit as DbHabit } from '@notreclaim/db';
import { InvalidHorizonError } from './errors.js';
import { assertValidZone, atMinuteOfDay, horizonEndMs } from './time-windows.js';

/**
 * Expand a DB habit (recurrence rule) into the engine Habit over the horizon:
 * ISO Monday-week `periods`, hard `allowedWindows` on eligible days, and soft
 * `preferredWindows` when a preferred time-of-day is set.
 *
 * `existingSlots` are the habit's current (non-pinned, future) placements; passing
 * them lets the engine keep still-valid occurrences verbatim across a replan.
 */
export function expandHabit(
  habit: DbHabit,
  timezone: string,
  now: number,
  horizonDays: number,
  existingSlots?: Interval[],
): EngineHabit & { allowedWindows: Interval[] } {
  assertValidZone(timezone);
  if (horizonDays <= 0) throw new InvalidHorizonError(horizonDays);

  const horizonEnd = horizonEndMs(now, horizonDays);

  // ISO Monday-week periods, clipped to the horizon.
  const periods: Interval[] = [];
  let weekStart = DateTime.fromMillis(now, { zone: timezone }).startOf('week');
  while (weekStart.toMillis() < horizonEnd) {
    const weekEnd = weekStart.plus({ weeks: 1 });
    const start = Math.max(weekStart.toMillis(), now);
    const end = Math.min(weekEnd.toMillis(), horizonEnd);
    if (end > start) periods.push({ start, end });
    weekStart = weekEnd;
  }

  // Eligible-day allowed windows (hard) + optional preferred windows (soft).
  const eligible = new Set(habit.eligibleDays);
  const hasPreferred =
    habit.preferredStartMinute != null && habit.preferredEndMinute != null;
  const allowedWindows: Interval[] = [];
  const preferredWindows: Interval[] = [];

  let day = DateTime.fromMillis(now, { zone: timezone }).startOf('day');
  while (day.toMillis() < horizonEnd) {
    if (eligible.has(day.weekday % 7)) {
      // Window STARTS are wall-clock anchors, never clipped to `now`: the engine keys a
      // capped habit occurrence by the allowed-window day it consumed, so clipping would
      // make today's key churn on every replan (deleting + recreating the row and its
      // mirrored Google event). Nothing is placed in the past regardless — the free
      // timeline these windows are intersected with starts at `now` (assemble hands the
      // engine a `horizon` envelope beginning at `now`), and `periods[0]` starts at `now`.
      const dayStart = day.toMillis();
      const dayEnd = Math.min(day.plus({ days: 1 }).toMillis(), horizonEnd);
      if (dayEnd > dayStart) allowedWindows.push({ start: dayStart, end: dayEnd });

      if (hasPreferred) {
        // Same wall-clock anchoring as above (soft windows, but kept consistent): an
        // already-passed preferred window simply finds no free room and the engine
        // falls back to the day's allowed window, exactly as before.
        const ps = atMinuteOfDay(day, habit.preferredStartMinute!);
        const pe = Math.min(atMinuteOfDay(day, habit.preferredEndMinute!), horizonEnd);
        if (pe > ps) preferredWindows.push({ start: ps, end: pe });
      }
    }
    day = day.plus({ days: 1 });
  }

  const result: EngineHabit & { allowedWindows: Interval[] } = {
    id: habit.id,
    title: habit.title,
    priority: habit.priority,
    chunkMs: habit.chunkMs,
    perPeriod: habit.perPeriod,
    periods,
    allowedWindows,
  };
  if (preferredWindows.length > 0) {
    result.preferredWindows = preferredWindows;
  }
  if (existingSlots && existingSlots.length > 0) {
    result.existingSlots = existingSlots;
  }
  return result;
}

/**
 * The horizon ends `horizonDays` × 24 h after `now`, so its last day is only partly inside it. On
 * that day habit occurrences wait until every habit's LAST tier before the whole day is fully
 * inside the horizon — the later of its preferred window and the day's schedulable hours (working
 * hours ∪ category windows) — instead of falling back to a worse tier merely because the horizon
 * clips the day (or because its preferred window turns out to be booked). Before, an occurrence was first placed at 00:00 by the whole-day fallback
 * (nothing better was inside yet), then moved into working hours, then into its preferred window:
 * one calendar insert and two updates per habit per day — and a habit with no preferred window
 * kept its 00:00 slot for good (a still-valid slot is sticky). The day waits for ALL habits, not
 * each one for itself: a habit placed there early would otherwise take a slot that a
 * higher-priority habit claims as soon as its own window is inside, and have to move.
 *
 * With the day gone from `allowedWindows`, the period's capacity — and with it `periodTargets` —
 * no longer counts it, so no "missed" warning is raised for it. A habit whose only tier on that
 * day IS the whole day (no preferred window, no schedulable hours, e.g. a weekend) holds the day
 * back only until one occurrence fits from the usual start of the working day (`edgeSpan`, the day's
 * zero-length span; 2026-12-06), and lands there. Tasks keep off the
 * day while it is closed (assemble.ts), and a habit that already has an occurrence there keeps its
 * window.
 */
export interface HorizonEdgeDay {
  /** Wall-clock midnight starting the partial last day (the habit's allowed-window anchor). */
  start: number;
  /** The next midnight (outside the horizon). */
  end: number;
  day: DateTime;
}

/** The partial last day of a horizon ending at `horizonEnd`; null when it ends exactly at midnight. */
export function horizonEdgeDay(timezone: string, horizonEnd: number): HorizonEdgeDay | null {
  const day = DateTime.fromMillis(horizonEnd, { zone: timezone }).startOf('day');
  const start = day.toMillis();
  return start < horizonEnd ? { start, end: day.plus({ days: 1 }).toMillis(), day } : null;
}

/**
 * When the LAST tier before the whole day of `habit` on the edge day ends — the tier it would fall
 * back to, should a better one be booked: the later of its preferred window and that day's
 * schedulable hours (working hours ∪ category windows, from `envelope`, which must be expanded past
 * the horizon so they are seen whole). With neither (e.g. a weekend, no preference) the whole day
 * is its only tier, and the day opens for it once one occurrence fits where the after-work fallback
 * puts it: at the usual start of the working day (`edgeSpan`, that day's zero-length span) plus the
 * habit's length; without `edgeSpan`, at the day's start plus the length. Null when the habit is not
 * eligible that day.
 */
export function edgeTierEnd(
  engineHabit: EngineHabit & { allowedWindows: Interval[] },
  habit: Pick<DbHabit, 'preferredStartMinute' | 'preferredEndMinute'>,
  edge: HorizonEdgeDay,
  envelope: Interval[],
  edgeSpan?: Interval,
): number | null {
  if (!engineHabit.allowedWindows.some((w) => w.start === edge.start)) return null;
  const hours = envelope.filter((w) => w.start < edge.end && w.end > edge.start);
  const hoursEnd = hours.length > 0 ? Math.min(Math.max(...hours.map((w) => w.end)), edge.end) : undefined;
  let preferredEnd: number | undefined;
  if (habit.preferredStartMinute != null && habit.preferredEndMinute != null) {
    const ps = atMinuteOfDay(edge.day, habit.preferredStartMinute);
    const pe = atMinuteOfDay(edge.day, habit.preferredEndMinute);
    if (pe > ps) preferredEnd = pe;
  }
  if (preferredEnd !== undefined) return hoursEnd !== undefined ? Math.max(preferredEnd, hoursEnd) : preferredEnd;
  if (hoursEnd !== undefined) return hoursEnd;
  // Whole-day only: the after-work fallback places it from the usual start of the working day (the
  // day's zero-length span), so the day opens once one occurrence fits there — not at 00:00 + length,
  // which would land it in the sliver of the day already inside (midnight) and keep it there.
  return (edgeSpan ? edgeSpan.start : edge.start) + engineHabit.chunkMs;
}

/** The habit without the edge day: its allowed window and any preferred window on it. */
export function withoutEdgeDay<H extends EngineHabit & { allowedWindows: Interval[] }>(engineHabit: H, edge: HorizonEdgeDay): H {
  const trimmed: H = { ...engineHabit, allowedWindows: engineHabit.allowedWindows.filter((w) => w.start !== edge.start) };
  if (engineHabit.preferredWindows) {
    const preferred = engineHabit.preferredWindows.filter((w) => w.start < edge.start);
    if (preferred.length > 0) trimmed.preferredWindows = preferred;
    else delete trimmed.preferredWindows;
  }
  return trimmed;
}

/** Start (epoch ms) of the ISO Monday week containing `now` in `timezone` — the habit period `now` is in. */
export function currentWeekStart(now: number, timezone: string): number {
  return DateTime.fromMillis(now, { zone: timezone }).startOf('week').toMillis();
}
