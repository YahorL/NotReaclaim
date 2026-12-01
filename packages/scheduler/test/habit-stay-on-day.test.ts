/**
 * "Stay on its day" (owner decision 2026-12-02): once placed, a habit occurrence keeps its DAY.
 * It still moves back into its preferred window on that same day when the window frees up, and is
 * re-placed on another day only when its own day becomes impossible (no longer eligible, consumed,
 * or no room at all on it).
 */
import { describe, it, expect } from 'vitest';
import { schedule } from '../src/schedule.js';
import type { FixedEvent, Habit, Interval, ScheduleInput } from '../src/types.js';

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
const input = (h: Habit, fixedEvents: FixedEvent[] = []): ScheduleInput => ({
  workingWindows: days.map((d) => ({ start: Math.max(t('09:00', d), t('08:00', '07')), end: t('17:00', d) })),
  horizon: { start: t('08:00', '07'), end: t('00:00', '12') },
  fixedEvents, pinnedBlocks: [], tasks: [], habits: [h],
});
const ev = (id: string, a: string, b: string, d: string): FixedEvent => ({ id, start: t(a, d), end: t(b, d) });
const placed = (i: ScheduleInput) => schedule(i).blocks.map((b) => new Date(b.start).toISOString().slice(8, 16));
const slot = (hm: string, d: string): Interval => ({ start: t(hm, d), end: t(hm, d) + 30 * M });

describe('a placed habit occurrence keeps its day', () => {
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
