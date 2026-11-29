/**
 * The horizon's last day is only partly inside it (the horizon ends `horizonDays` × 24 h after
 * now). Habit occurrences on that day wait until every habit's better tier there — its preferred
 * window, else the day's schedulable hours — is fully inside the horizon (habit-expansion.ts
 * `horizonEdgeDay`, `edgeTierEnd`, `withoutEdgeDay`). Before, an occurrence was placed at 00:00 by
 * the whole-day fallback, then moved into working hours, then into its preferred window (1 insert +
 * 2 updates per habit per day), and a habit with no preferred window kept its 00:00 slot for good.
 */
import { describe, it, expect } from 'vitest';
import type { Habit, Settings } from '@notreclaim/db';
import { assembleScheduleInput } from '../src/assemble.js';
import { computeDesiredSchedule } from '../src/compute.js';
import { fakeRepos, makeCategory, makeHabit } from './fakes.js';
import { at, M, weekdaySettings, world } from './replan-world.js';

const NEXT_MON = '2026-01-12';
const NEXT_SAT = '2026-01-10';

const preferred = makeHabit({ id: 'P', title: 'P', priority: 2, chunkMs: 30 * M, perPeriod: 7, eligibleDays: [0, 1, 2, 3, 4, 5, 6], preferredStartMinute: 720, preferredEndMinute: 780 });
const plain = makeHabit({ id: 'N', title: 'N', priority: 2, chunkMs: 30 * M, perPeriod: 5, eligibleDays: [1, 2, 3, 4, 5], preferredStartMinute: null, preferredEndMinute: null });
const weekend = makeHabit({ id: 'W', title: 'W', priority: 2, chunkMs: 45 * M, perPeriod: 2, eligibleDays: [0, 6], preferredStartMinute: null, preferredEndMinute: null });

const input = (h: Habit, now: number, over: Partial<Settings> = {}) =>
  assembleScheduleInput(fakeRepos({ settings: weekdaySettings(over), categories: [makeCategory()], habits: [h] }), 'u1', now);
const hasDay = (windows: { start: number }[] | undefined, day: string) => (windows ?? []).some((w) => w.start === at('00:00', day));

describe('assemble: the horizon\'s partial last day', () => {
  it('a habit with a preferred window: the day is left out until its preferred window is fully inside', async () => {
    // Monday 08:00 + 7 days: the horizon ends next Monday 08:00; the preferred window is 12:00–13:00.
    const early = (await input(preferred, at('08:00'))).habits[0]!;
    expect(hasDay(early.allowedWindows, NEXT_MON)).toBe(false);
    expect((early.preferredWindows ?? []).some((w) => w.start >= at('00:00', NEXT_MON))).toBe(false);
    // 12:40: the window is partly inside (12:00–12:40), still not whole.
    expect(hasDay((await input(preferred, at('12:40'))).habits[0]!.allowedWindows, NEXT_MON)).toBe(false);
    // 13:00: the whole window is inside.
    const ready = (await input(preferred, at('13:00'))).habits[0]!;
    expect(hasDay(ready.allowedWindows, NEXT_MON)).toBe(true);
    expect(ready.preferredWindows).toContainEqual({ start: at('12:00', NEXT_MON), end: at('13:00', NEXT_MON) });
  });

  it('no preferred window: the day waits for its working hours (09:00–17:00) to be fully inside', async () => {
    expect(hasDay((await input(plain, at('08:00'))).habits[0]!.allowedWindows, NEXT_MON)).toBe(false);
    expect(hasDay((await input(plain, at('16:55'))).habits[0]!.allowedWindows, NEXT_MON)).toBe(false);
    expect(hasDay((await input(plain, at('17:00'))).habits[0]!.allowedWindows, NEXT_MON)).toBe(true);
  });

  it('a day whose only tier is the whole day (no preferred window, no working hours) is kept as before', async () => {
    // Saturday 08:00 + 7 days ends next Saturday 08:00; Saturday has no working hours.
    const sat = (await input(weekend, at('08:00', '2026-01-03'))).habits[0]!;
    expect(hasDay(sat.allowedWindows, NEXT_SAT)).toBe(true);
  });

  it('category windows count as schedulable hours', async () => {
    // A category open on Saturdays 10:00–12:00: the weekend habit now waits for it to be inside.
    const repos = (now: number) => fakeRepos({
      settings: weekdaySettings(), habits: [weekend],
      categories: [makeCategory(), makeCategory({ id: 'c2', isDefault: false, windows: [{ weekday: 6, startMinute: 600, endMinute: 720 }] as never })],
    });
    expect(hasDay((await assembleScheduleInput(repos(at('08:00', '2026-01-03')), 'u1', at('08:00', '2026-01-03'))).habits[0]!.allowedWindows, NEXT_SAT)).toBe(false);
    expect(hasDay((await assembleScheduleInput(repos(at('12:00', '2026-01-03')), 'u1', at('12:00', '2026-01-03'))).habits[0]!.allowedWindows, NEXT_SAT)).toBe(true);
  });

  it('the day opens for all habits together: one whose window is inside waits for one whose window is not', async () => {
    const early = makeHabit({ id: 'E', title: 'E', priority: 3, chunkMs: 30 * M, perPeriod: 7, eligibleDays: [0, 1, 2, 3, 4, 5, 6], preferredStartMinute: 420, preferredEndMinute: 480 });
    const repos = (habits: Habit[]) => fakeRepos({ settings: weekdaySettings(), categories: [makeCategory()], habits });
    // Alone, E's 07:00–08:00 window is inside at 08:00, so its day is open…
    expect(hasDay((await assembleScheduleInput(repos([early]), 'u1', at('08:00'))).habits[0]!.allowedWindows, NEXT_MON)).toBe(true);
    // …but with P (12:00–13:00) on that day it waits until 13:00, so it can never take a slot P
    // claims a few hours later.
    const both = await assembleScheduleInput(repos([early, preferred]), 'u1', at('08:00'));
    expect(both.habits.map((h) => hasDay(h.allowedWindows, NEXT_MON))).toEqual([false, false]);
    const later = await assembleScheduleInput(repos([early, preferred]), 'u1', at('13:00'));
    expect(later.habits.map((h) => hasDay(h.allowedWindows, NEXT_MON))).toEqual([true, true]);
    // A whole-day-only habit (weekend) does not hold the day back.
    expect(hasDay((await assembleScheduleInput(repos([weekend, early]), 'u1', at('08:00', '2026-01-03'))).habits[1]!.allowedWindows, NEXT_SAT)).toBe(true);
  });

  it('a horizon ending exactly at midnight has no partial day: nothing is left out', async () => {
    const i = (await input(preferred, at('00:00'))).habits[0]!;
    expect(i.allowedWindows!.at(-1)!.end).toBe(at('00:00', NEXT_MON));
    expect(i.allowedWindows).toHaveLength(7);
  });

  it('no phantom "missed" warning: the last period counts only the days it can use', async () => {
    // Sunday 08:00 + 7 days: the last ISO week runs Monday → next Sunday 08:00, and that Sunday is
    // the partial day. The daily habit is asked for the 6 whole days only (it was 7, with the 7th
    // placed at 00:00 on the partial day).
    const sun = '2026-01-04';
    const i = (await input(preferred, at('08:00', sun))).habits[0]!;
    expect(i.periodTargets!.at(-1)).toBe(6);
    for (const h of [preferred, plain, weekend]) {
      for (const now of [at('08:00'), at('12:40'), at('16:55'), at('23:30'), at('08:00', sun)]) {
        const desired = await computeDesiredSchedule(fakeRepos({ settings: weekdaySettings(), categories: [makeCategory()], habits: [h] }), 'u1', now);
        expect(desired.unscheduled, `${h.id} at ${new Date(now).toISOString()}`).toEqual([]);
      }
    }
  });
});

describe('30 days polled every 20 minutes, habits only: one insert per new occurrence, nothing else', () => {
  for (const h of [preferred, plain, weekend]) {
    for (const requireStartToTrack of [false, true]) {
      for (const fillShortGaps of [false, true]) {
        it(`${h.id}, ${requireStartToTrack ? 'manual' : 'automatic'} tracking, fill short gaps ${fillShortGaps ? 'on' : 'off'}`, async () => {
          const w = world([], { requireStartToTrack, fillShortGaps }, [], [h]);
          const t0 = at('00:00') + 137_000;
          await w.replan(t0);
          const before = { ...w.google.calls };
          const rowsBefore = w.store.rows().length;
          for (let now = t0 + 20 * M; now <= t0 + 30 * 24 * 60 * M; now += 20 * M) await w.replan(now);
          // Each new occurrence is inserted once, where it will stay; nothing is moved or removed.
          expect(w.google.calls.update - before.update).toBe(0);
          expect(w.google.calls.delete - before.delete).toBe(0);
          expect(w.google.calls.create - before.create).toBe(w.store.rows().length - rowsBefore);
          const midnight = w.store.rows().filter((r) => r.startsAt.getUTCHours() === 0);
          if (h.id === 'W') expect(midnight.length).toBe(w.store.rows().length); // whole-day tier only, as before
          else expect(midnight).toEqual([]);
          if (h.id === 'P') expect(w.store.rows().every((r) => r.startsAt.getUTCHours() === 12)).toBe(true);
          if (h.id === 'N') expect(w.store.rows().every((r) => r.startsAt.getUTCHours() === 9)).toBe(true);
        }, 60_000);
      }
    }
  }
});
