import { describe, it, expect } from 'vitest';
import { scheduleHabit } from '../src/items.js';
import type { Habit, Interval } from '../src/types.js';

// A period's placement loop stops at its first miss and counts every occurrence still asked for
// as missed (a miss changes no state, so each later attempt would miss the same way). Equivalence
// with the loop before the change was shown once over random inputs (commit f50ad99, test removed
// since); these pin the accounting: missed = target − placed, per period.

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const BASE = Date.parse('2026-01-05T00:00:00.000Z'); // a Monday
const CHUNK = 30 * MIN;

const days = (from: number, n: number, keep: (d: number) => boolean = () => true): Interval[] =>
  Array.from({ length: n }, (_, i) => from + i).filter(keep).map((d) => ({ start: BASE + d * DAY, end: BASE + (d + 1) * DAY }));
const weeks = (n: number): Interval[] => Array.from({ length: n }, (_, w) => ({ start: BASE + w * 7 * DAY, end: BASE + (w + 1) * 7 * DAY }));
const habit = (over: Partial<Habit>): Habit => ({ id: 'h', title: 'H', priority: 3, chunkMs: CHUNK, perPeriod: 1, periods: weeks(1), ...over });
const missedOf = (r: ReturnType<typeof scheduleHabit>) => (r.unscheduled[0]?.remainingMs ?? 0) / CHUNK;

describe('scheduleHabit: a period stops at its first miss, counting the rest as missed', () => {
  it('1000 a week, every day free: one a day, the rest of each week missed', () => {
    const periods = weeks(13); // 91 days
    const r = scheduleHabit([{ start: BASE, end: BASE + 91 * DAY }], habit({ perPeriod: 1000, periods, allowedWindows: days(0, 91) }));
    expect(r.blocks).toHaveLength(91);
    expect(missedOf(r)).toBe(13 * 1000 - 91);
  });

  it('per period: placed up to the days it has, missed = target − placed (period targets honoured)', () => {
    // Mon/Wed/Fri only; week 1 asks 5 (3 placed, 2 missed), week 2 asks 2 (2 placed), week 3 asks 0.
    const r = scheduleHabit([{ start: BASE, end: BASE + 21 * DAY }], habit({
      perPeriod: 5, periods: weeks(3), periodTargets: [5, 2, 0], allowedWindows: days(0, 21, (d) => [0, 2, 4].includes(d % 7)),
    }));
    expect(r.blocks.filter((b) => b.start < BASE + 7 * DAY)).toHaveLength(3);
    expect(r.blocks.filter((b) => b.start >= BASE + 7 * DAY && b.start < BASE + 14 * DAY)).toHaveLength(2);
    expect(r.blocks.filter((b) => b.start >= BASE + 14 * DAY)).toHaveLength(0);
    expect(missedOf(r)).toBe(2);
  });

  it('a period with no free time at all misses its whole target; the next period still places', () => {
    // Week 1 fully busy (free time starts at week 2).
    const r = scheduleHabit([{ start: BASE + 7 * DAY, end: BASE + 14 * DAY }], habit({
      perPeriod: 4, periods: weeks(2), allowedWindows: days(0, 14),
    }));
    expect(r.blocks).toHaveLength(4);
    expect(r.blocks.every((b) => b.start >= BASE + 7 * DAY)).toBe(true);
    expect(missedOf(r)).toBe(4);
  });

  it('a chunk that fits no allowed day: every occurrence asked for is missed, nothing placed', () => {
    // Mon/Wed/Fri (not adjacent, so no window spans 25 h).
    const r = scheduleHabit([{ start: BASE, end: BASE + 14 * DAY }], habit({
      chunkMs: 25 * 60 * MIN, perPeriod: 7, periods: weeks(2), allowedWindows: days(0, 14, (d) => [0, 2, 4].includes(d % 7)),
    }));
    expect(r.blocks).toHaveLength(0);
    expect(r.unscheduled[0]!.remainingMs).toBe(14 * 25 * 60 * MIN);
  });

  it('an uncapped habit (no day windows) is not limited to one a day: 1000 a week fills free time, then misses', () => {
    // One free hour: two 30-minute occurrences fit, 998 are missed.
    const r = scheduleHabit([{ start: BASE + 9 * 60 * MIN, end: BASE + 10 * 60 * MIN }], habit({ perPeriod: 1000 }));
    expect(r.blocks).toHaveLength(2);
    expect(missedOf(r)).toBe(998);
  });
});
