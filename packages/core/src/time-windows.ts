import { DateTime, IANAZone } from 'luxon';
import { mergeIntervals, type Interval, type WorkDay } from '@notreclaim/scheduler';
import { InvalidHorizonError, InvalidTimezoneError } from './errors.js';

export const MS_PER_DAY = 24 * 60 * 60 * 1000;
export const QUARTER_HOUR_MS = 15 * 60 * 1000;

/**
 * The longest planning horizon, in days. Settings writes refuse a larger `horizonDays`
 * (server schemas.ts; the web Settings form mirrors it). Planning cost grows with the
 * horizon, and a far one passes year 9999, which the database refuses.
 */
export const MAX_HORIZON_DAYS = 90;

/**
 * The horizon planning uses for a stored `horizonDays`: at most MAX_HORIZON_DAYS. A row saved
 * before the cap keeps its value (GET /settings shows it); every read that turns the setting
 * into a range goes through here, so all of them agree on the same end.
 */
export function planningHorizonDays(storedHorizonDays: number): number {
  return Math.min(storedHorizonDays, MAX_HORIZON_DAYS);
}

/** End of the planning horizon: `horizonDays` whole days after `now` (epoch ms). */
export function horizonEndMs(now: number, horizonDays: number): number {
  return now + horizonDays * MS_PER_DAY;
}

/** Round an epoch-ms instant to the nearest 15 minutes. */
export function round15(ms: number): number {
  return Math.round(ms / QUARTER_HOUR_MS) * QUARTER_HOUR_MS;
}

/** A working-hours entry. weekday: 0 = Sunday .. 6 = Saturday. */
export interface WorkingHourEntry {
  weekday: number;
  startMinute: number;
  endMinute: number;
}

/**
 * The instant (epoch ms) at `minute` minutes past midnight on `day`, in `day`'s zone.
 * Uses wall-clock set (not plus) so DST transitions don't shift the hour.
 */
export function atMinuteOfDay(day: DateTime, minute: number): number {
  return day
    .set({ hour: Math.floor(minute / 60), minute: minute % 60, second: 0, millisecond: 0 })
    .toMillis();
}

/**
 * Whether `timezone` is a named IANA zone that every consumer accepts — for validating
 * client input before it is stored. Stricter than `assertValidZone` by construction (it
 * requires that check to pass too): luxon also accepts `local`/`system` (the server's own
 * zone) and `UTC+3`, and Node's Intl accepts bare offsets like `+03:00`; none is an IANA name.
 */
export function isValidTimezone(timezone: string): boolean {
  return IANAZone.isValidZone(timezone)
    && !/^[+-]/.test(timezone)
    && DateTime.fromMillis(0, { zone: timezone }).isValid;
}

/** Throw if the IANA timezone is invalid (clock-free check). */
export function assertValidZone(timezone: string): void {
  if (!DateTime.fromMillis(0, { zone: timezone }).isValid) {
    throw new InvalidTimezoneError(timezone);
  }
}

/**
 * Expand working-hours entries into concrete epoch-ms intervals over
 * [now, now + horizonDays days], computed per calendar day in `timezone`
 * (DST-correct via luxon). Intervals are clipped to the horizon and sorted.
 */
export function expandWorkingWindows(
  workingHours: WorkingHourEntry[],
  timezone: string,
  now: number,
  horizonDays: number,
): Interval[] {
  assertValidZone(timezone);
  if (horizonDays <= 0) throw new InvalidHorizonError(horizonDays);

  const horizonEnd = horizonEndMs(now, horizonDays);
  const windows: Interval[] = [];
  let day = DateTime.fromMillis(now, { zone: timezone }).startOf('day');

  while (day.toMillis() < horizonEnd) {
    const weekday = day.weekday % 7; // luxon Mon=1..Sun=7 -> Sun=0..Sat=6
    for (const wh of workingHours) {
      if (wh.weekday !== weekday) continue;
      const start = Math.max(atMinuteOfDay(day, wh.startMinute), now);
      const end = Math.min(atMinuteOfDay(day, wh.endMinute), horizonEnd);
      if (end > start) windows.push({ start, end });
    }
    day = day.plus({ days: 1 });
  }

  windows.sort((a, b) => a.start - b.start);
  return windows;
}

/** 09:00 — the usual start of the working day for a user with no working hours at all. */
export const DEFAULT_USUAL_START_MINUTE = 9 * 60;

/** 06:00 — a habit's fallback below its preferred window and the working hours never starts earlier. */
export const FALLBACK_FLOOR_MINUTE = 6 * 60;

/**
 * The usual start of the user's working day, where a day without working hours starts its after-work
 * time: the most common start minute among the working-hours entries (ties to the earliest), or 09:00
 * when there are none — and 09:00 too when that start is before 06:00 (a night shift: the habit
 * fallback never starts before 06:00, owner decision 2026-12-07). Mon–Fri 09:00–17:00 → 09:00.
 */
export function usualStartMinute(workingHours: WorkingHourEntry[]): number {
  const counts = new Map<number, number>();
  for (const e of workingHours) {
    if (e.endMinute > e.startMinute) counts.set(e.startMinute, (counts.get(e.startMinute) ?? 0) + 1);
  }
  let best = DEFAULT_USUAL_START_MINUTE;
  let bestCount = 0;
  for (const [minute, count] of [...counts].sort((a, b) => a[0] - b[0])) {
    if (count > bestCount) {
      best = minute;
      bestCount = count;
    }
  }
  return best < FALLBACK_FLOOR_MINUTE ? DEFAULT_USUAL_START_MINUTE : best;
}

/**
 * The user's working days for the habit fallback (the engine's `ScheduleInput.workDays`): one per
 * calendar day in `timezone`, from today's to the one holding the horizon end — its midnights, its
 * 06:00 floor, its working-hours blocks (merged), and the usual start `usualMinute` for a day without
 * any. Working hours only: category windows do not move "after work" (owner decision 2026-12-07).
 * Unlike `expandWorkingWindows` nothing is clipped at `now` or the horizon end — they describe the
 * day, not the free time in it. Wall-clock (`atMinuteOfDay`), so DST days keep their local hours.
 */
export function expandWorkDays(
  workingHours: WorkingHourEntry[],
  usualMinute: number,
  timezone: string,
  now: number,
  horizonDays: number,
): WorkDay[] {
  assertValidZone(timezone);
  if (horizonDays <= 0) throw new InvalidHorizonError(horizonDays);

  const horizonEnd = horizonEndMs(now, horizonDays);
  const days: WorkDay[] = [];
  let day = DateTime.fromMillis(now, { zone: timezone }).startOf('day');
  while (day.toMillis() < horizonEnd) {
    const weekday = day.weekday % 7;
    const work = mergeIntervals(workingHours
      .filter((e) => e.weekday === weekday && e.endMinute > e.startMinute)
      .map((e) => ({ start: atMinuteOfDay(day, e.startMinute), end: atMinuteOfDay(day, e.endMinute) })));
    const next = day.plus({ days: 1 });
    days.push({
      start: day.toMillis(),
      end: next.toMillis(),
      floor: atMinuteOfDay(day, FALLBACK_FLOOR_MINUTE),
      work,
      usualStart: atMinuteOfDay(day, usualMinute),
    });
    day = next;
  }
  return days;
}
