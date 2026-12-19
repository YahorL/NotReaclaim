import { describe, it, expect } from 'vitest';
import { scheduleHabit } from '../src/items.js';
import { subtractIntervals } from '../src/intervals.js';
import type { Habit, Interval, WorkDay } from '../src/types.js';
import { scheduleHabit as scheduleHabitBefore } from './fixtures/items-before-early-exit.js';

// The per-period placement loop stops at the first occurrence that does not fit and counts the
// rest as missed. A miss changes no state (free time, day budget, deferred slots, ids), so every
// later attempt in the period would miss the same way: the result must be exactly the old one.
// This compares the whole result (blocks with ids, free time, unscheduled) with the engine as it
// was before the change, over random habits that miss often.

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// A Monday, 00:00 UTC.
const BASE = Date.parse('2026-01-05T00:00:00.000Z');

/** mulberry32: a small seeded PRNG, so a failure names a reproducible seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Scenario {
  free: Interval[];
  habit: Habit;
  gapMs: number;
  workingWindows?: Interval[];
  workDays?: WorkDay[];
}

function scenario(seed: number): Scenario {
  const r = rng(seed);
  const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
  const pick = <T>(xs: T[]) => xs[int(0, xs.length - 1)]!;
  const chance = (p: number) => r() < p;

  const days = int(3, 21);
  // "now" somewhere in the first day, so the first period is partial, as core hands it over.
  const now = BASE + int(0, 23) * HOUR + pick([0, 7, 15, 30]) * MIN;
  const end = BASE + days * DAY - (chance(0.5) ? int(0, 20) * HOUR : 0);

  const periods: Interval[] = [];
  for (let s = BASE; s < end; s += 7 * DAY) periods.push({ start: Math.max(s, now), end: Math.min(s + 7 * DAY, end) });

  const eligible = new Set<number>();
  const eligibleCount = int(0, 7);
  while (eligible.size < eligibleCount) eligible.add(int(0, 6));
  const capped = !chance(0.15);

  const allowedWindows: Interval[] = [];
  const preferredWindows: Interval[] = [];
  const hasPreferred = chance(0.6);
  const prefStart = int(0, 22) * HOUR;
  const prefEnd = Math.min(DAY, prefStart + pick([30 * MIN, HOUR, 2 * HOUR, 5 * HOUR]));
  for (let d = 0; d < days; d++) {
    const dayStart = BASE + d * DAY;
    if (!eligible.has(d % 7)) continue;
    const dayEnd = Math.min(dayStart + DAY, end);
    if (dayEnd > dayStart) allowedWindows.push({ start: dayStart, end: dayEnd });
    if (hasPreferred) {
      const ps = dayStart + prefStart;
      const pe = Math.min(dayStart + prefEnd, end);
      if (pe > ps) preferredWindows.push({ start: ps, end: pe });
    }
  }

  // Free time: the horizon minus many random busy ranges (a dense calendar forces misses).
  let free: Interval[] = [{ start: now, end }];
  const busyCount = pick([0, 5, 20, 60, 150]);
  const busy: Interval[] = [];
  for (let i = 0; i < busyCount; i++) {
    const s = BASE + int(0, days * 24 * 4) * 15 * MIN;
    busy.push({ start: s, end: s + int(1, 24) * 15 * MIN });
  }
  free = subtractIntervals(free, busy);

  const workingWindows: Interval[] = [];
  const workDays: WorkDay[] = [];
  for (let d = 0; d < days; d++) {
    const dayStart = BASE + d * DAY;
    const weekday = d % 7;
    const work = weekday < 5 && chance(0.85)
      ? (chance(0.5) ? [{ start: dayStart + 9 * HOUR, end: dayStart + 17 * HOUR }]
        : [{ start: dayStart + 8 * HOUR, end: dayStart + 12 * HOUR }, { start: dayStart + 13 * HOUR, end: dayStart + 17 * HOUR }])
      : [];
    workingWindows.push(...work);
    workDays.push({ start: dayStart, end: dayStart + DAY, floor: dayStart + 6 * HOUR, work, usualStart: dayStart + 9 * HOUR });
  }

  const chunkMs = pick([15 * MIN, 30 * MIN, 45 * MIN, HOUR, 90 * MIN, 3 * HOUR, 10 * HOUR, 20 * HOUR]);
  const perPeriod = pick([1, 2, 3, 5, 7, 8, 14, 40]);

  // Prior placements: mostly the right length, some not (stale), some in busy time.
  const existingSlots: Interval[] = [];
  for (let i = int(0, 10); i > 0; i--) {
    const s = now + int(0, Math.max(1, Math.floor((end - now) / (5 * MIN)))) * 5 * MIN;
    const len = chance(0.8) ? chunkMs : chunkMs + 15 * MIN;
    if (s + len <= end) existingSlots.push({ start: s, end: s + len });
  }
  existingSlots.sort((a, b) => a.start - b.start);
  const consumedSlotTimes: number[] = [];
  for (let i = int(0, 3); i > 0; i--) consumedSlotTimes.push(BASE + int(0, days * 24) * HOUR);
  consumedSlotTimes.sort((a, b) => a - b);

  const habit: Habit = {
    id: `h${seed}`,
    title: 'Habit',
    priority: int(1, 4),
    chunkMs,
    perPeriod,
    periods,
    ...(capped ? { allowedWindows } : {}),
    ...(preferredWindows.length > 0 ? { preferredWindows } : {}),
    ...(existingSlots.length > 0 ? { existingSlots } : {}),
    ...(consumedSlotTimes.length > 0 ? { consumedSlotTimes } : {}),
    ...(chance(0.5) ? { periodTargets: periods.map(() => pick([0, 1, 3, 7, 9, perPeriod])) } : {}),
  };

  return {
    free,
    habit,
    gapMs: pick([0, 0, 5 * MIN, 10 * MIN, 30 * MIN]),
    ...(chance(0.75) ? { workingWindows } : {}),
    ...(chance(0.7) ? { workDays } : {}),
  };
}

describe('scheduleHabit: the per-period early exit changes nothing', () => {
  it('equals the engine before the change on 4000 random habits (whole result: ids, free, unscheduled)', () => {
    const seen = { missed: 0, uncapped: 0, sticky: 0, consumed: 0, workDays: 0, targets: 0, placed: 0 };
    for (let seed = 1; seed <= 4000; seed++) {
      const s = scenario(seed);
      const before = scheduleHabitBefore(s.free, s.habit, s.gapMs, s.workingWindows, s.workDays);
      const after = scheduleHabit(s.free, s.habit, s.gapMs, s.workingWindows, s.workDays);
      expect(after, `seed ${seed}`).toEqual(before);
      if (before.unscheduled.length > 0) seen.missed++;
      if (!s.habit.allowedWindows) seen.uncapped++;
      if (s.habit.existingSlots) seen.sticky++;
      if (s.habit.consumedSlotTimes) seen.consumed++;
      if (s.workDays) seen.workDays++;
      if (s.habit.periodTargets) seen.targets++;
      if (before.blocks.length > 0) seen.placed++;
    }
    // The random inputs reach every path the loop can take (a vacuous run would prove nothing).
    expect(seen.missed).toBeGreaterThan(1000);
    expect(seen.placed).toBeGreaterThan(1000);
    for (const [k, v] of Object.entries(seen)) expect(v, k).toBeGreaterThan(300);
  });

  it('a habit asking for far more than its days stops trying once a period is out of room', () => {
    // 1000 a week over 90 days, every day eligible: the old loop made ~1000 attempts per week.
    const days = 90;
    const allowedWindows = Array.from({ length: days }, (_, d) => ({ start: BASE + d * DAY, end: BASE + (d + 1) * DAY }));
    const periods: Interval[] = [];
    for (let s = BASE; s < BASE + days * DAY; s += 7 * DAY) periods.push({ start: s, end: Math.min(s + 7 * DAY, BASE + days * DAY) });
    const habit: Habit = { id: 'h', title: 'H', priority: 3, chunkMs: 30 * MIN, perPeriod: 1000, periods, allowedWindows };
    const free = [{ start: BASE, end: BASE + days * DAY }];
    // Timed against the old loop in the same run (a ratio, so a busy machine slows both alike):
    // measured ~100 ms before vs ~1 ms after.
    const t0 = performance.now();
    const before = scheduleHabitBefore(free, habit);
    const t1 = performance.now();
    const after = scheduleHabit(free, habit);
    const t2 = performance.now();
    expect(after).toEqual(before);
    expect(after.blocks).toHaveLength(days);
    expect(after.unscheduled[0]!.remainingMs).toBe((1000 * periods.length - days) * 30 * MIN);
    expect(t2 - t1).toBeLessThan((t1 - t0) / 10);
  });
});
