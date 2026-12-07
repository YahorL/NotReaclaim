/**
 * The habit-polish layouts of `habit-stay-on-day.test.ts`, run WITH work days (Mon–Fri 09:00–17:00,
 * the weekend without working hours, usual start 09:00, floor 06:00), as core always passes them since the
 * "after work" fallback (owner decisions 2026-12-06/07). The original file keeps pinning the path
 * without work days. Five layouts change on purpose, each marked "2026-12-06" or "2026-12-07" below:
 *   - a midnight row whose day has nothing better moves after work on its own day (re-judge);
 *   - a no-preference Saturday row in Saturday's band stays on Saturday (settle);
 *   - a weekend-only habit's taken slot is re-placed from the usual start, not at 00:00;
 *   - (two A4 layouts) an after-work row whose slot a meeting takes is re-placed on its own day
 *     first, keeping its key, not in another day's preferred window or working hours.
 *
 * Original header:
 * "Stay on its day" (owner decision 2026-12-02): once placed, a habit occurrence keeps its DAY.
 * It still moves back into its preferred window on that same day when the window frees up, and is
 * re-placed on another day only when its own day becomes impossible (no longer eligible, consumed,
 * or no room at all on it).
 */
import { describe, it, expect } from 'vitest';
import { schedule } from '../src/schedule.js';
import type { FixedEvent, Habit, Interval, ScheduleInput, WorkDay } from '../src/types.js';

const M = 60_000;
const t = (hm: string, day: string) => Date.parse(`2026-12-${day}T${hm}:00.000Z`); // 07 = Monday
const days = ['07', '08', '09', '10', '11'];
const dayWindow = (d: string): Interval => ({ start: t('00:00', d), end: t('00:00', String(Number(d) + 1).padStart(2, '0')) });
const habit = (over: Partial<Habit> = {}): Habit => ({
  id: 'H', title: 'H', priority: 1, chunkMs: 30 * M, perPeriod: 3,
  periods: [{ start: t('08:00', '07'), end: t('00:00', '12') }],
  allowedWindows: days.map(dayWindow),
  preferredWindows: days.map((d) => ({ start: t('07:00', d), end: t('08:00', d) })),
  ...over,
});
const WORK: WorkDay[] = ['06', '07', '08', '09', '10', '11', '12', '13', '14'].map((d) => ({
  start: t('00:00', d), end: t('00:00', String(Number(d) + 1).padStart(2, '0')), floor: t('06:00', d), usualStart: t('09:00', d),
  work: ['06', '12', '13', '14'].includes(d) ? [] : [{ start: t('09:00', d), end: t('17:00', d) }],
}));
const input = (h: Habit, fixedEvents: FixedEvent[] = []): ScheduleInput => ({
  workingWindows: days.map((d) => ({ start: Math.max(t('09:00', d), t('08:00', '07')), end: t('17:00', d) })),
  horizon: { start: t('08:00', '07'), end: t('00:00', '12') },
  fixedEvents, pinnedBlocks: [], tasks: [], habits: [h], workDays: WORK,
});
const ev = (id: string, a: string, b: string, d: string): FixedEvent => ({ id, start: t(a, d), end: t(b, d) });
const placed = (i: ScheduleInput) => schedule(i).blocks.map((b) => new Date(b.start).toISOString().slice(8, 16));
const slot = (hm: string, d: string): Interval => ({ start: t(hm, d), end: t(hm, d) + 30 * M });

describe('with work days: a placed habit occurrence keeps its day', () => {
  it('outside its preferred window (booked) on Tuesday: it stays there, although Wednesday\'s preferred window is free', () => {
    // Tuesday 07:00–08:00 is booked; the occurrence sits at Tuesday 09:00. Wednesday and Thursday
    // already hold the other two at 07:00, Friday's preferred window is free.
    const h = habit({ perPeriod: 3, existingSlots: [slot('09:00', '08'), slot('07:00', '09'), slot('07:00', '10')] });
    expect(placed(input(h, [ev('m', '07:00', '08:00', '08')]))).toEqual(['08T09:00', '09T07:00', '10T07:00']);
  });

  it('outside its preferred window and that window still booked: the slot stays put, even when an earlier slot that day is free', () => {
    const h = habit({ perPeriod: 1, existingSlots: [slot('15:00', '08')] });
    expect(placed(input(h, [ev('m', '07:00', '08:00', '08')]))).toEqual(['08T15:00']);
  });

  it('…and moves back into its preferred window on that same day once it frees up (a move, not a new day)', () => {
    const h = habit({ perPeriod: 3, existingSlots: [slot('09:00', '08'), slot('07:00', '09'), slot('07:00', '10')] });
    expect(placed(input(h))).toEqual(['08T07:00', '09T07:00', '10T07:00']);
  });

  it('its slot taken (a meeting on it) but room left on its day: re-placed on the same day', () => {
    const h = habit({ perPeriod: 3, existingSlots: [slot('09:00', '08'), slot('07:00', '09'), slot('07:00', '10')] });
    const meetings = [ev('p', '07:00', '08:00', '08'), ev('m', '09:00', '10:00', '08')];
    expect(placed(input(h, meetings))).toEqual(['08T10:00', '09T07:00', '10T07:00']);
  });

  it('no room at all on its day: re-placed on another day (the earliest free preferred window)', () => {
    const h = habit({ perPeriod: 3, existingSlots: [slot('09:00', '08'), slot('07:00', '09'), slot('07:00', '10')] });
    const full: FixedEvent[] = [{ id: 'all', start: t('00:00', '08'), end: t('00:00', '09') }];
    const out = placed(input(h, full));
    expect(out.some((x) => x.startsWith('08'))).toBe(false);
    expect(out).toEqual(['09T07:00', '10T07:00', '11T07:00']);
  });

  it('its day no longer eligible (habit edited): re-placed on another day', () => {
    const h = habit({ perPeriod: 3, allowedWindows: ['07', '09', '10', '11'].map(dayWindow), existingSlots: [slot('09:00', '08'), slot('07:00', '09'), slot('07:00', '10')] });
    const out = placed(input(h));
    expect(out.some((x) => x.startsWith('08'))).toBe(false);
    expect(out).toHaveLength(3);
  });

  it('fewer per week asked (perPeriod lowered): the surplus is still removed', () => {
    const h = habit({ perPeriod: 2, existingSlots: [slot('09:00', '08'), slot('07:00', '09'), slot('07:00', '10')] });
    expect(placed(input(h, [ev('m', '07:00', '08:00', '08')]))).toHaveLength(2);
  });

  it('its length changed: re-placed at the new length on the same day', () => {
    const h = habit({ chunkMs: 45 * M, perPeriod: 1, existingSlots: [slot('09:00', '08')] });
    expect(schedule(input(h, [ev('m', '07:00', '08:00', '08')])).blocks.map((b) => [new Date(b.start).toISOString().slice(8, 16), (b.end - b.start) / M])).toEqual([['08T09:00', 45]]);
  });

  it('a habit without a preferred window keeps its day too when its slot is taken', () => {
    const h = habit({ perPeriod: 1, preferredWindows: undefined, existingSlots: [slot('11:00', '09')] });
    expect(placed(input(h, [ev('m', '11:00', '12:00', '09')]))).toEqual(['09T09:00']);
  });
});

/**
 * Review fix: staying on its day never means "any free minute, midnight included". On its own day an
 * occurrence uses only the tiers above the whole day — its preferred window, then working hours —
 * and stays put only where it is at least as good as the best of those still free. When its day has
 * nothing better, it goes to another day; only when no day has anything better does it keep its slot.
 * A habit whose only tier IS the whole day (no preference, no working hours on any day it may still
 * use this period — a weekend-only habit) keeps the old rule.
 */
describe('with work days: staying on its day uses only the tiers above the whole day', () => {
  const week = ['07', '08', '09', '10', '11', '12', '13']; // Mon … Sun
  const weekHabit = (over: Partial<Habit> = {}): Habit => habit({
    periods: [{ start: t('08:00', '07'), end: t('00:00', '14') }],
    allowedWindows: week.map(dayWindow),
    preferredWindows: week.map((d) => ({ start: t('07:00', d), end: t('08:00', d) })),
    ...over,
  });
  const weekInput = (h: Habit, fixedEvents: FixedEvent[] = [], now = t('08:00', '07')): ScheduleInput => ({
    workingWindows: days
      .map((d) => ({ start: Math.max(t('09:00', d), now), end: t('17:00', d) }))
      .filter((w) => w.end > w.start),
    horizon: { start: now, end: t('00:00', '14') },
    fixedEvents, pinnedBlocks: [], tasks: [], habits: [h], workDays: WORK,
  });

  it('A1: an old row at Tuesday 00:30, Tuesday\'s window booked, working hours free: moves into Tuesday\'s working hours', () => {
    const h = habit({ perPeriod: 3, existingSlots: [slot('00:30', '08'), slot('07:00', '09'), slot('07:00', '10')] });
    expect(placed(input(h, [ev('p', '07:00', '08:00', '08')]))).toEqual(['08T09:00', '09T07:00', '10T07:00']);
  });

  it('A5: its slot taken, its window booked, working hours full: another day\'s preferred window, never Tuesday 00:00', () => {
    const h = habit({ perPeriod: 1, existingSlots: [slot('09:00', '08')] });
    expect(placed(input(h, [ev('p', '07:00', '08:00', '08'), ev('w', '09:00', '17:00', '08')]))).toEqual(['09T07:00']);
  });

  it('2026-12-07 (own day first): at Monday 20:02 a meeting takes its 21:00 after-work slot: Monday 20:05, same key (was: Tuesday\'s preferred window)', () => {
    const now = t('20:02', '07');
    const h = weekHabit({ perPeriod: 1, periods: [{ start: now, end: t('00:00', '14') }], existingSlots: [slot('21:00', '07')] });
    expect(placed(weekInput(h, [ev('m', '21:00', '22:00', '07')], now))).toEqual(['07T20:05']);
  });

  it('2026-12-07 (own day first): A4 without a preference: Monday 20:05, same key (was: Tuesday\'s working hours)', () => {
    const now = t('20:02', '07');
    const h = weekHabit({ perPeriod: 1, preferredWindows: undefined, periods: [{ start: now, end: t('00:00', '14') }], existingSlots: [slot('21:00', '07')] });
    expect(placed(weekInput(h, [ev('m', '21:00', '22:00', '07')], now))).toEqual(['07T20:05']);
  });

  it('Saturday: its slot and window taken, no working hours that day: another day\'s preferred window, never Saturday 00:xx', () => {
    const h = weekHabit({ perPeriod: 3, existingSlots: [slot('07:00', '10'), slot('07:00', '11'), slot('07:00', '12')] });
    expect(placed(weekInput(h, [ev('s', '07:00', '08:00', '12')]))).toEqual(['08T07:00', '10T07:00', '11T07:00']);
  });

  it('2026-12-06: a midnight row whose day has nothing better and no other day has either: moves after work on its own day (was: kept at 00:30)', () => {
    const h = habit({ perPeriod: 1, existingSlots: [slot('00:30', '09')] });
    const booked = days.flatMap((d) => [ev(`p${d}`, '07:00', '08:00', d), ev(`w${d}`, '09:00', '17:00', d)]);
    expect(placed(input(h, booked))).toEqual(['09T17:00']);
  });

  it('a habit without a preference: a midnight row on a weekday moves into that day\'s free working hours', () => {
    const h = habit({ perPeriod: 1, preferredWindows: undefined, existingSlots: [slot('00:30', '09')] });
    expect(placed(input(h))).toEqual(['09T09:00']);
  });

  it('A4, a daily habit with no other day left: the last resort is still the whole evening (Monday 20:05, as before)', () => {
    const now = t('20:02', '07');
    const rows = [slot('21:00', '07'), ...['08', '09', '10', '11', '12', '13'].map((d) => slot('07:00', d))];
    const h = weekHabit({ perPeriod: 7, periods: [{ start: now, end: t('00:00', '14') }], existingSlots: rows });
    expect(placed(weekInput(h, [ev('m', '21:00', '22:00', '07')], now))[0]).toBe('07T20:05');
  });

  it('2026-12-06 (settle): a no-preference habit\'s Saturday 10:00 row is in Saturday\'s after-work band and stays there (was: moved to Monday 09:00)', () => {
    const h = weekHabit({ perPeriod: 1, preferredWindows: undefined, existingSlots: [slot('10:00', '12')] });
    expect(placed(weekInput(h))).toEqual(['12T10:00']);
  });

  describe('a weekend-only habit (no preference, no working hours on its days) keeps the old rule', () => {
    const weekend = weekHabit({ perPeriod: 1, preferredWindows: undefined, allowedWindows: ['12', '13'].map(dayWindow) });

    it('its slot free: stays put', () => {
      expect(placed(weekInput({ ...weekend, existingSlots: [slot('10:00', '13')] }))).toEqual(['13T10:00']);
    });

    it('2026-12-06: its slot taken: re-placed on its own day (Sunday) from the usual start, not Saturday (was: Sunday 00:00)', () => {
      expect(placed(weekInput({ ...weekend, existingSlots: [slot('10:00', '13')] }, [ev('m', '10:00', '11:00', '13')]))).toEqual(['13T09:00']);
    });
  });
});

describe('with work days: fewer per week asked: the best slots survive, not the earliest', () => {
  it('3 → 2 with Mon 15:00 (outside its window), Tue 07:00, Wed 07:00: keeps Tue and Wed', () => {
    const h = habit({ perPeriod: 2, existingSlots: [slot('15:00', '07'), slot('07:00', '08'), slot('07:00', '09')] });
    expect(placed(input(h)).sort()).toEqual(['08T07:00', '09T07:00']);
  });

  it('ties (all inside their window): the earliest are kept', () => {
    const h = habit({ perPeriod: 2, existingSlots: [slot('07:00', '08'), slot('07:00', '09'), slot('07:00', '10')] });
    expect(placed(input(h)).sort()).toEqual(['08T07:00', '09T07:00']);
  });

  it('working hours outrank the whole day: Tue 00:30, Wed 10:00, Thu 07:00 → 2 keeps Wed 10:00 and Thu 07:00', () => {
    const h = habit({ perPeriod: 2, existingSlots: [slot('00:30', '08'), slot('10:00', '09'), slot('07:00', '10')] });
    const booked = [ev('p8', '07:00', '08:00', '08'), ev('p9', '07:00', '08:00', '09')];
    expect(placed(input(h, booked)).sort()).toEqual(['09T10:00', '10T07:00']);
  });
});
