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
import { fakeRepos, makeCategory, makeEvent, makeHabit, makeTask } from './fakes.js';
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
  it('a habit with a preferred window: the day waits for its LAST tier before the whole day — the later of its preferred window and the working hours', async () => {
    // Monday 08:00 + 7 days: the horizon ends next Monday 08:00; preferred 12:00–13:00, working
    // hours 09:00–17:00. Should the preferred window be booked, the occurrence falls back to the
    // working hours, so the day opens only when those are inside too: it then settles once.
    const early = (await input(preferred, at('08:00'))).habits[0]!;
    expect(hasDay(early.allowedWindows, NEXT_MON)).toBe(false);
    expect((early.preferredWindows ?? []).some((w) => w.start >= at('00:00', NEXT_MON))).toBe(false);
    expect(hasDay((await input(preferred, at('13:00'))).habits[0]!.allowedWindows, NEXT_MON)).toBe(false);
    expect(hasDay((await input(preferred, at('16:55'))).habits[0]!.allowedWindows, NEXT_MON)).toBe(false);
    const ready = (await input(preferred, at('17:00'))).habits[0]!;
    expect(hasDay(ready.allowedWindows, NEXT_MON)).toBe(true);
    expect(ready.preferredWindows).toContainEqual({ start: at('12:00', NEXT_MON), end: at('13:00', NEXT_MON) });
    // On a day without working hours the preferred window alone decides (next Saturday, 12:00–13:00).
    const sat = '2026-01-03';
    expect(hasDay((await input(preferred, at('12:40', sat))).habits[0]!.allowedWindows, NEXT_SAT)).toBe(false);
    expect(hasDay((await input(preferred, at('13:00', sat))).habits[0]!.allowedWindows, NEXT_SAT)).toBe(true);
  });

  it('no preferred window: the day waits for its working hours (09:00–17:00) to be fully inside', async () => {
    expect(hasDay((await input(plain, at('08:00'))).habits[0]!.allowedWindows, NEXT_MON)).toBe(false);
    expect(hasDay((await input(plain, at('16:55'))).habits[0]!.allowedWindows, NEXT_MON)).toBe(false);
    expect(hasDay((await input(plain, at('17:00'))).habits[0]!.allowedWindows, NEXT_MON)).toBe(true);
  });

  it('a day whose only tier is the whole day (no preferred window, no working hours) opens once one occurrence fits from the usual start of the working day', async () => {
    // Saturday has no working hours. The after-work fallback (2026-12-06) places a weekend habit
    // from the usual start of the working day (09:00 for Mon–Fri 09:00–17:00), so next Saturday
    // opens once 09:00 + its 45 minutes is inside — before 2026-12-06 it opened at 00:45 and the
    // occurrence landed (and stayed) at 00:00.
    const sat = '2026-01-03';
    expect(hasDay((await input(weekend, at('08:00', sat))).habits[0]!.allowedWindows, NEXT_SAT)).toBe(false);
    expect(hasDay((await input(weekend, at('00:45', sat))).habits[0]!.allowedWindows, NEXT_SAT)).toBe(false);
    expect(hasDay((await input(weekend, at('09:40', sat))).habits[0]!.allowedWindows, NEXT_SAT)).toBe(false);
    expect(hasDay((await input(weekend, at('09:45', sat))).habits[0]!.allowedWindows, NEXT_SAT)).toBe(true);
    // No "missed" is reported for the part of the day already inside.
    for (const now of [at('00:02', sat), at('00:20', sat), at('09:20', sat)]) {
      const desired = await computeDesiredSchedule(fakeRepos({ settings: weekdaySettings(), categories: [makeCategory()], habits: [weekend] }), 'u1', now);
      expect(desired.unscheduled, new Date(now).toISOString()).toEqual([]);
    }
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
    // Saturdays (no working hours): E prefers 07:00–08:00, P 12:00–13:00.
    const early = makeHabit({ id: 'E', title: 'E', priority: 3, chunkMs: 30 * M, perPeriod: 7, eligibleDays: [0, 1, 2, 3, 4, 5, 6], preferredStartMinute: 420, preferredEndMinute: 480 });
    const repos = (habits: Habit[]) => fakeRepos({ settings: weekdaySettings(), categories: [makeCategory()], habits });
    const sat = '2026-01-03';
    // Alone, E's 07:00–08:00 window is inside at 08:00, so its day is open…
    expect(hasDay((await assembleScheduleInput(repos([early]), 'u1', at('08:00', sat))).habits[0]!.allowedWindows, NEXT_SAT)).toBe(true);
    // …but with P (12:00–13:00) on that day it waits until 13:00, so it can never take a slot P
    // claims a few hours later.
    const both = await assembleScheduleInput(repos([early, preferred]), 'u1', at('08:00', sat));
    expect(both.habits.map((h) => hasDay(h.allowedWindows, NEXT_SAT))).toEqual([false, false]);
    const later = await assembleScheduleInput(repos([early, preferred]), 'u1', at('13:00', sat));
    expect(later.habits.map((h) => hasDay(h.allowedWindows, NEXT_SAT))).toEqual([true, true]);
    // A whole-day-only habit (weekend, 45 min) holds the day back until one occurrence fits from the
    // usual start of the working day: 09:45 (2026-12-06; it was 00:45).
    expect(hasDay((await assembleScheduleInput(repos([weekend, early]), 'u1', at('08:00', sat))).habits[1]!.allowedWindows, NEXT_SAT)).toBe(false);
    expect(hasDay((await assembleScheduleInput(repos([weekend, early]), 'u1', at('09:45', sat))).habits[1]!.allowedWindows, NEXT_SAT)).toBe(true);
  });

  it('re-closing never removes an occurrence already placed on the day: a habit with a row there keeps its window', async () => {
    // P is placed on next Monday once the day opens (17:00); then a habit with a later window
    // (22:00–22:30) is activated: the day closes again for it, but P keeps its occurrence.
    const late = makeHabit({ id: 'L', title: 'L', priority: 2, chunkMs: 30 * M, perPeriod: 7, eligibleDays: [0, 1, 2, 3, 4, 5, 6], preferredStartMinute: 1320, preferredEndMinute: 1350 });
    const habits: Habit[] = [preferred];
    const w = world([], {}, [], habits);
    await w.replan(at('17:05'));
    const pOnMon = w.store.rows().filter((r) => r.habitId === 'P' && r.startsAt.getTime() >= at('00:00', NEXT_MON));
    expect(pOnMon).toHaveLength(1);
    habits.push(late);
    const before = { ...w.google.calls };
    await w.replan(at('17:10'));
    expect(w.google.calls.delete - before.delete).toBe(0);
    expect(w.store.rows().filter((r) => r.habitId === 'P' && r.startsAt.getTime() >= at('00:00', NEXT_MON))).toEqual(pOnMon);
    // L waits for its 22:30 end before it gets next Monday.
    expect(w.store.rows().some((r) => r.habitId === 'L' && r.startsAt.getTime() >= at('00:00', NEXT_MON))).toBe(false);
    await w.replan(at('22:35'));
    expect(w.store.rows().some((r) => r.habitId === 'L' && r.startsAt.getTime() >= at('00:00', NEXT_MON))).toBe(true);
  });

  it('a habit on the day whose preferred window is then edited does not keep its stale slot: it waits for the new window instead of detouring through working hours', async () => {
    const edited = makeHabit({ id: 'A', title: 'A', priority: 2, chunkMs: 30 * M, perPeriod: 7, eligibleDays: [0, 1, 2, 3, 4, 5, 6], preferredStartMinute: 720, preferredEndMinute: 780 });
    const w = world([], {}, [], [edited]);
    await w.replan(at('17:05'));
    const onMonday = () => w.store.rows().filter((r) => r.habitId === 'A' && r.startsAt.getTime() >= at('00:00', NEXT_MON));
    expect(onMonday().map((r) => r.startsAt.getTime())).toEqual([at('12:00', NEXT_MON)]);
    // At 18:02 the window is edited to 22:00–22:30 (not inside the horizon until 22:30).
    Object.assign(edited, { preferredStartMinute: 1320, preferredEndMinute: 1350 });
    for (let now = at('18:02'); now <= at('22:42'); now += 20 * M) {
      await w.replan(now);
      for (const r of onMonday()) expect(r.startsAt.getTime(), new Date(now).toISOString()).toBeGreaterThanOrEqual(at('22:00', NEXT_MON));
    }
    expect(onMonday().map((r) => r.startsAt.getTime())).toEqual([at('22:00', NEXT_MON)]);
  });

  it('a booked preferred window settles once: with a daily meeting on it, the occurrence goes to working hours when the day opens and stays', async () => {
    // Preferred 07:00–07:30, but a meeting 07:00–08:00 every day books it.
    const morning = makeHabit({ id: 'B', title: 'B', priority: 2, chunkMs: 30 * M, perPeriod: 7, eligibleDays: [1, 2, 3, 4, 5], preferredStartMinute: 420, preferredEndMinute: 450 });
    const meetings = Array.from({ length: 21 }, (_, d) => {
      const day = new Date(at('00:00') + d * 86_400_000).toISOString().slice(0, 10);
      return makeEvent({ id: `m${d}`, startsAt: new Date(at('07:00', day)), endsAt: new Date(at('08:00', day)) });
    });
    const w = world([], {}, meetings, [morning]);
    const t0 = at('00:00') + 137_000;
    await w.replan(t0);
    const before = { ...w.google.calls };
    for (let now = t0 + 20 * M; now <= t0 + 10 * 24 * 60 * M; now += 20 * M) await w.replan(now);
    expect(w.google.calls.update - before.update).toBe(0);
    expect(w.google.calls.delete - before.delete).toBe(0);
    expect(w.store.rows().every((r) => r.startsAt.getUTCHours() === 9)).toBe(true);
  }, 60_000);

  it('today\'s last minutes do not count as room for the week when less than one occurrence fits in them', async () => {
    // A 1-day horizon at Thursday 23:09: once a week, 60 min, preferred 23:00–24:00. Friday (the
    // partial day) is closed until its window is inside, and only 51 minutes of Thursday are left —
    // nothing can be placed this week now, and nothing is reported missed.
    const weekly = makeHabit({ id: 'Y', title: 'Y', priority: 2, chunkMs: 60 * M, perPeriod: 1, eligibleDays: [0, 1, 2, 3, 4, 5, 6], preferredStartMinute: 1380, preferredEndMinute: 1440 });
    const repos = fakeRepos({ settings: weekdaySettings({ horizonDays: 1 }), categories: [makeCategory()], habits: [weekly] });
    const desired = await computeDesiredSchedule(repos, 'u1', at('23:09', '2026-01-08'));
    expect(desired.unscheduled).toEqual([]);
    expect((await assembleScheduleInput(repos, 'u1', at('23:09', '2026-01-08'))).habits[0]!.periodTargets).toEqual([0]);
  });

  it('…and on a 7-day horizon: Sunday 23:20 with a 60-minute once-a-week Sunday habit not done — nothing fits, nothing is reported', async () => {
    const sunday = makeHabit({ id: 'S', title: 'S', priority: 2, chunkMs: 60 * M, perPeriod: 1, eligibleDays: [0], preferredStartMinute: null, preferredEndMinute: null });
    const repos = fakeRepos({ settings: weekdaySettings(), categories: [makeCategory()], habits: [sunday] });
    const now = at('23:20', '2026-01-04');
    expect((await assembleScheduleInput(repos, 'u1', now)).habits[0]!.periodTargets![0]).toBe(0);
    expect((await computeDesiredSchedule(repos, 'u1', now)).unscheduled).toEqual([]);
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
          expect(midnight).toEqual([]);
          // Whole-day tier only: from the usual start of the working day (2026-12-06; was 00:00).
          if (h.id === 'W') expect(w.store.rows().every((r) => r.startsAt.getUTCHours() === 9)).toBe(true);
          if (h.id === 'P') expect(w.store.rows().every((r) => r.startsAt.getUTCHours() === 12)).toBe(true);
          if (h.id === 'N') expect(w.store.rows().every((r) => r.startsAt.getUTCHours() === 9)).toBe(true);
        }, 60_000);
      }
    }
  }
});

describe('tasks keep off the partial last day while it is closed to habits', () => {
  it('a no-preference habit lands in working hours when the day opens, and the task pieces already there do not move', async () => {
    const tasks = [makeTask({ id: 't1', title: 't1', priority: 3, durationMs: 80 * 60 * M, minChunkMs: 30 * M, maxChunkMs: 60 * M, dueBy: null })];
    for (const fillShortGaps of [false, true]) {
      const w = world(tasks, { taskBufferMs: 10 * M, fillShortGaps }, [], [plain]);
      const t0 = at('00:00') + 137_000;
      await w.replan(t0);
      const before = { ...w.google.taskCalls };
      for (let now = t0 + 20 * M; now <= t0 + 3 * 24 * 60 * M; now += 20 * M) await w.replan(now);
      // New pieces may be inserted as the horizon grows; none is moved or removed.
      expect(w.google.taskCalls.update - before.update, `fill ${fillShortGaps}`).toBe(0);
      expect(w.google.taskCalls.delete - before.delete, `fill ${fillShortGaps}`).toBe(0);
    }
  }, 60_000);

  it('the clip never costs a DATED task time: on a short horizon where the closed day is the only working day left, it gets that day back', async () => {
    // Friday 15:20 + 3 days: the horizon ends Monday 15:20, and Monday is closed (the habit prefers
    // Monday 16:00–17:00). A 10-hour task due Wednesday: kept off Monday it would get only
    // Friday's 1 h 40; it gets Monday's 09:00–15:20 too, exactly as without the habit.
    const fri = '2026-01-09';
    const mondayHabit = makeHabit({ id: 'M', title: 'M', priority: 2, chunkMs: 60 * M, perPeriod: 1, eligibleDays: [1], preferredStartMinute: 960, preferredEndMinute: 1020 });
    const task = makeTask({ id: 'big', title: 'big', priority: 1, durationMs: 600 * M, minChunkMs: 30 * M, maxChunkMs: 60 * M, dueBy: new Date(at('17:00', '2026-01-14')) });
    const run = (habits: Habit[]) => computeDesiredSchedule(fakeRepos({ settings: weekdaySettings({ horizonDays: 3 }), categories: [makeCategory()], habits, tasks: [task] }), 'u1', at('15:20', fri));
    const withHabit = await run([mondayHabit]);
    const without = await run([]);
    expect(withHabit.unscheduled.filter((u) => u.sourceType === 'task')).toEqual(without.unscheduled.filter((u) => u.sourceType === 'task'));
    expect(withHabit.blocks.some((b) => b.sourceType === 'task' && b.start >= at('00:00', NEXT_MON))).toBe(true);
  });

  it('…and that choice is stable: polled through the afternoon, nothing is moved or removed', async () => {
    const fri = '2026-01-09';
    const mondayHabit = makeHabit({ id: 'M', title: 'M', priority: 2, chunkMs: 60 * M, perPeriod: 1, eligibleDays: [1], preferredStartMinute: 960, preferredEndMinute: 1020 });
    const tasks = [
      makeTask({ id: 'big', title: 'big', priority: 1, durationMs: 600 * M, minChunkMs: 30 * M, maxChunkMs: 60 * M, dueBy: new Date(at('17:00', '2026-01-14')) }),
      makeTask({ id: 'loose', title: 'loose', priority: 2, durationMs: 300 * M, minChunkMs: 30 * M, maxChunkMs: 60 * M, dueBy: null }),
    ];
    const w = world(tasks, { horizonDays: 3 }, [], [mondayHabit]);
    await w.replan(at('15:20', fri) + 137_000);
    const before = { ...w.google.taskCalls };
    for (let now = at('15:30', fri) + 137_000; now <= at('19:00', fri); now += 10 * M) await w.replan(now);
    expect(w.google.taskCalls.update - before.update).toBe(0);
    expect(w.google.taskCalls.delete - before.delete).toBe(0);
  });

  it('…without letting a lower-priority dated task borrow the closed day: priority decides exactly as without the clip, so nothing is evicted when it opens', async () => {
    // Friday 08:02 + 3 days: Monday is the partial day, closed until a daily habit's 22:00–22:30
    // window is inside (Friday 22:30). U (undated, priority 1, 30 h) and D (dated, priority 3,
    // 10 h, due Wednesday) both need more than Friday holds. Planning only D with Monday would give
    // D Monday piece by piece through the day, and U would take it back at 22:32: D's pieces deleted.
    const fri = '2026-01-09';
    const evening = makeHabit({ id: 'E', title: 'E', priority: 2, chunkMs: 30 * M, perPeriod: 7, eligibleDays: [0, 1, 2, 3, 4, 5, 6], preferredStartMinute: 1320, preferredEndMinute: 1350 });
    const tasks = [
      makeTask({ id: 'U', title: 'U', priority: 1, durationMs: 30 * 60 * M, minChunkMs: 30 * M, maxChunkMs: 60 * M, dueBy: null }),
      makeTask({ id: 'D', title: 'D', priority: 3, durationMs: 10 * 60 * M, minChunkMs: 30 * M, maxChunkMs: 60 * M, dueBy: new Date(at('17:00', '2026-01-14')) }),
    ];
    const w = world(tasks, { horizonDays: 3 }, [], [evening]);
    const control = world(tasks, { horizonDays: 3 }, [], []);
    await w.replan(at('08:02', fri));
    await control.replan(at('08:02', fri));
    const before = { ...w.google.taskCalls };
    for (let now = at('08:32', fri); now <= at('23:32', fri); now += 30 * M) {
      await w.replan(now);
      await control.replan(now);
    }
    expect(w.google.taskCalls.delete - before.delete).toBe(0);
    // Once the day is open, the tasks sit exactly where they do without the habit (no clip at all).
    const times = (x: typeof w, id: string) => x.rowsOf(id).map((r) => `${r.startsAt.toISOString()}-${r.endsAt.toISOString()}`);
    expect(times(w, 'U')).toEqual(times(control, 'U'));
    expect(times(w, 'D')).toEqual(times(control, 'D'));
  });

  it('re-closing does not move task pieces already on the day either', async () => {
    // The day opens at 17:00 and the backlog fills next Monday; then a habit with a 22:00 window is
    // activated and the day closes again — the pieces already there stay where they are.
    const tasks = [makeTask({ id: 't1', title: 't1', priority: 3, durationMs: 80 * 60 * M, minChunkMs: 30 * M, maxChunkMs: 60 * M, dueBy: null })];
    const late = makeHabit({ id: 'L', title: 'L', priority: 2, chunkMs: 30 * M, perPeriod: 7, eligibleDays: [0, 1, 2, 3, 4, 5, 6], preferredStartMinute: 1320, preferredEndMinute: 1350 });
    const habits: Habit[] = [plain];
    const w = world(tasks, {}, [], habits);
    await w.replan(at('17:05'));
    const onMonday = () => w.rowsOf('t1').filter((r) => r.startsAt.getTime() >= at('00:00', NEXT_MON)).map((r) => `${r.id}@${r.startsAt.toISOString()}`);
    const before = onMonday();
    expect(before.length).toBeGreaterThan(0);
    habits.push(late);
    const calls = { ...w.google.taskCalls };
    await w.replan(at('17:10'));
    expect(w.google.taskCalls.update - calls.update).toBe(0);
    expect(w.google.taskCalls.delete - calls.delete).toBe(0);
    expect(onMonday()).toEqual(before);
  });

  it('assemble: while the day is closed, task windows stop before it (the unclipped ones are kept for the dated fallback); a task due on it and a world without habits are untouched', async () => {
    const undated = makeTask({ id: 'u', title: 'u', durationMs: 60 * M, dueBy: null });
    const later = makeTask({ id: 'd', title: 'd', durationMs: 60 * M, dueBy: new Date(at('17:00', '2026-01-14')) });
    const dueOnDay = makeTask({ id: 'e', title: 'e', durationMs: 60 * M, dueBy: new Date(at('12:00', NEXT_MON)) });
    const build = (habits: Habit[]) => assembleScheduleInput(fakeRepos({ settings: weekdaySettings(), categories: [makeCategory()], habits, tasks: [undated, later, dueOnDay] }), 'u1', at('10:00'));
    const onDay = (ws: { start: number; end: number }[] | undefined) => (ws ?? []).some((w) => w.end > at('00:00', NEXT_MON));
    const closed = await build([plain]);
    const byId = (id: string) => closed.tasks.find((t) => t.id === id)!;
    expect(onDay(byId('u').allowedWindows)).toBe(false);
    expect(onDay(byId('d').allowedWindows)).toBe(false);
    expect(onDay(byId('e').allowedWindows)).toBe(true);
    expect(Object.keys(closed.edgeUnclippedWindows ?? {}).sort()).toEqual(['d', 'u']);
    expect(onDay(closed.edgeUnclippedWindows!.d)).toBe(true);
    const noHabits = await build([]);
    expect(noHabits.tasks.every((t) => onDay(t.allowedWindows))).toBe(true);
    expect(noHabits).not.toHaveProperty('edgeUnclippedWindows');
  });

  it('a task due on the partial last day still uses it', async () => {
    // Monday 10:00 + 7 days: next Monday is partial (until 10:00) and closed to the habit (its
    // hours end at 17:00). A task due next Monday 10:00 with no other room keeps 09:00–10:00.
    const busy = Array.from({ length: 7 }, (_, d) => {
      const day = new Date(at('00:00') + d * 86_400_000).toISOString().slice(0, 10);
      return makeEvent({ id: `b${d}`, startsAt: new Date(at('00:00', day)), endsAt: new Date(at('23:59', day) + 60_000) });
    });
    const t = makeTask({ id: 'due', title: 'due', durationMs: 60 * M, minChunkMs: 60 * M, maxChunkMs: 60 * M, dueBy: new Date(at('10:00', NEXT_MON)) });
    const desired = await computeDesiredSchedule(fakeRepos({ settings: weekdaySettings(), categories: [makeCategory()], habits: [plain], tasks: [t], events: busy }), 'u1', at('10:00'));
    expect(desired.blocks.filter((b) => b.sourceType === 'task').map((b) => new Date(b.start).toISOString())).toEqual([new Date(at('09:00', NEXT_MON)).toISOString()]);
    expect(desired.unscheduled.filter((u) => u.sourceType === 'task')).toEqual([]);
  });
});
