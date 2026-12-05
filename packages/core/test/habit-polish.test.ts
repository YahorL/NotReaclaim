/**
 * Habit polish (docs/superpowers/specs/2026-12-02-habit-polish-design.md):
 * 1. Tight-week reserve: when the week needs exactly the days it has left before the closed last
 *    day, one occurrence is held back for that day instead of crowding today (a worse tier).
 * 3. Late-evening miss: a period whose closed last day will offer the habit a day does not report
 *    one missed occurrence for it (main placed it there and did not warn).
 */
import { describe, it, expect } from 'vitest';
import type { Habit } from '@notreclaim/db';
import { assembleScheduleInput } from '../src/assemble.js';
import { computeDesiredSchedule } from '../src/compute.js';
import { fakeRepos, makeBlock, makeCategory, makeEvent, makeHabit } from './fakes.js';
import { at, M, weekdaySettings, world } from './replan-world.js';

// 2026-03-31 is a Tuesday. Working hours Mon–Fri 10:00–19:00, a 3-day horizon.
const TUE = '2026-03-31';
const WED = '2026-04-01';
const THU = '2026-04-02';
const FRI = '2026-04-03';
const hours = { workingHours: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 600, endMinute: 1140 })) as never, horizonDays: 3 };
const threeAWeek = makeHabit({ id: 'h', title: 'h', priority: 1, chunkMs: 15 * M, perPeriod: 3, eligibleDays: [0, 1, 2, 3, 4, 5, 6], preferredStartMinute: 420, preferredEndMinute: 450 });
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

describe('tight-week reserve', () => {
  it('3 a week with Tue (afternoon), Wed and Thu left before the closed Friday: Wed and Thu at 07:00, nothing crowded into this afternoon', async () => {
    const desired = await computeDesiredSchedule(fakeRepos({ settings: weekdaySettings(hours), categories: [makeCategory()], habits: [threeAWeek] }), 'u1', at('15:16', TUE));
    const placed = desired.blocks.filter((b) => b.sourceType === 'habit').map((b) => new Date(b.start).toISOString().slice(5, 16));
    expect(placed).toEqual(['04-01T07:00', '04-02T07:00']);
    expect(desired.unscheduled).toEqual([]);
  });

  it('the held-back occurrence lands on Friday at 07:00 once Friday opens; polled through the day: 3 that week, nothing moved, never a warning', async () => {
    const w = world([], hours, [], [threeAWeek]);
    const t0 = at('15:16', TUE);
    await w.replan(t0);
    const before = { ...w.google.calls };
    for (let now = t0 + 10 * M; now <= at('23:50', TUE); now += 10 * M) {
      await w.replan(now);
      expect((await w.preview(now)).unscheduled, new Date(now).toISOString()).toEqual([]);
    }
    expect(w.google.calls.update - before.update).toBe(0);
    expect(w.google.calls.delete - before.delete).toBe(0);
    const week = w.store.rows().filter((r) => r.habitId === 'h' && r.startsAt.getTime() < at('00:00', '2026-04-06'));
    expect(week.map((r) => r.startsAt.toISOString().slice(5, 16)).sort()).toEqual(['04-01T07:00', '04-02T07:00', '04-03T07:00']);
  });

  it('only one miss is set aside for the closed day: with the rest of today and Wednesday booked, Thursday now and Friday later — the third is still reported', async () => {
    const busy = [makeEvent({ id: 'b1', startsAt: new Date(at('15:00', TUE)), endsAt: new Date(at('00:00', THU)) })];
    const desired = await computeDesiredSchedule(fakeRepos({ settings: weekdaySettings(hours), categories: [makeCategory()], habits: [threeAWeek], events: busy }), 'u1', at('15:16', TUE));
    // Thursday now, Friday held back for its opening: 2 of the 3 — the third has no day.
    expect(desired.blocks.filter((b) => b.sourceType === 'habit').map((b) => day(b.start))).toEqual([THU]);
    expect(desired.unscheduled).toMatchObject([{ sourceId: 'h', remainingMs: 15 * M }]);
  });

  it('a reserved occurrence is not also dropped from the warning: with Wednesday and Thursday booked, the one the week cannot hold is reported', async () => {
    // First plan: this afternoon (a worse slot) and 2 missed. Reserved for Friday: this afternoon
    // and 1 missed — the week has this afternoon and Friday for its 3, so 1 really is missing.
    const busy = [makeEvent({ id: 'b2', startsAt: new Date(at('00:00', WED)), endsAt: new Date(at('00:00', FRI)) })];
    const desired = await computeDesiredSchedule(fakeRepos({ settings: weekdaySettings(hours), categories: [makeCategory()], habits: [threeAWeek], events: busy }), 'u1', at('15:16', TUE));
    expect(desired.blocks.filter((b) => b.sourceType === 'habit').map((b) => day(b.start))).toEqual([TUE]);
    expect(desired.unscheduled).toMatchObject([{ sourceId: 'h', remainingMs: 15 * M }]);
  });

  it('an occurrence already on the calendar in the worse slot is left there (reserving now would delete it, then create one on Friday)', async () => {
    const row = makeBlock({ id: 'r', taskId: null, habitId: 'h', engineKey: 'habit:h:x', startsAt: new Date(at('15:20', TUE)), endsAt: new Date(at('15:35', TUE)) });
    const desired = await computeDesiredSchedule(fakeRepos({ settings: weekdaySettings(hours), categories: [makeCategory()], habits: [threeAWeek], blocks: [row] }), 'u1', at('15:16', TUE));
    expect(desired.blocks.filter((b) => b.sourceType === 'habit').map((b) => new Date(b.start).toISOString().slice(5, 16))).toEqual(['03-31T15:20', '04-01T07:00', '04-02T07:00']);
  });

  it('no reserve when nothing would be crowded: 2 a week, Monday and Tuesday preferred windows free before a closed Wednesday — both placed now', async () => {
    const twiceWeekdays = makeHabit({ id: 'g', title: 'g', priority: 2, chunkMs: 30 * M, perPeriod: 2, eligibleDays: [1, 2, 3, 4, 5], preferredStartMinute: 600, preferredEndMinute: 660 });
    const desired = await computeDesiredSchedule(fakeRepos({ settings: weekdaySettings({ horizonDays: 2 }), categories: [makeCategory()], habits: [twiceWeekdays] }), 'u1', at('08:00', '2026-01-05'));
    expect(desired.blocks.filter((b) => b.sourceType === 'habit').map((b) => new Date(b.start).toISOString().slice(5, 16))).toEqual(['01-05T10:00', '01-06T10:00']);
    expect(desired.unscheduled).toEqual([]);
  });

  it('no reserve for a habit whose preferred window is too short to hold it: its working-hours slot is as good as the closed day would give', async () => {
    // 60 minutes, "preferring" a 30-minute window: it can only ever go to working hours.
    const tooShort = makeHabit({ ...threeAWeek, chunkMs: 60 * M, preferredStartMinute: 780, preferredEndMinute: 810 });
    const desired = await computeDesiredSchedule(fakeRepos({ settings: weekdaySettings(hours), categories: [makeCategory()], habits: [tooShort] }), 'u1', at('15:16', TUE));
    expect(desired.blocks.filter((b) => b.sourceType === 'habit').map((b) => day(b.start))).toEqual([TUE, WED, THU]);
  });

  it('no reserve when the week has room to spare (2 a week, 3 days left): both placed now, as before', async () => {
    const twice = makeHabit({ ...threeAWeek, perPeriod: 2 });
    const input = await assembleScheduleInput(fakeRepos({ settings: weekdaySettings(hours), categories: [makeCategory()], habits: [twice] }), 'u1', at('15:16', TUE));
    expect(input.habits[0]!.periodTargets).toEqual([2]);
  });

  it('no reserve when the week needs more than all the days left (daily): every day is needed anyway', async () => {
    const daily = makeHabit({ ...threeAWeek, perPeriod: 7 });
    const input = await assembleScheduleInput(fakeRepos({ settings: weekdaySettings(hours), categories: [makeCategory()], habits: [daily] }), 'u1', at('15:16', TUE));
    expect(input.habits[0]!.periodTargets).toEqual([3]);
  });

  it('no reserve when the closed day cannot take it (not eligible): the week asks for what it can hold', async () => {
    const noFriday = makeHabit({ ...threeAWeek, eligibleDays: [0, 1, 2, 3, 4, 6] });
    const input = await assembleScheduleInput(fakeRepos({ settings: weekdaySettings(hours), categories: [makeCategory()], habits: [noFriday] }), 'u1', at('15:16', TUE));
    expect(input.habits[0]!.periodTargets).toEqual([3]);
  });

  it('a meeting lands on Monday\'s occurrence: it is re-placed on Monday, and the reserve does not drop Tuesday\'s free window instead (the next replan changes nothing)', async () => {
    // Sunday 00:58, 3-day horizon: Monday and Tuesday open, Wednesday closed. 2 a week, preferring
    // 12:00–13:00; working hours Mon–Sat 08:00–16:00. Monday's row at 12:00 is now under a meeting.
    const SUN = '2026-03-29';
    const MON = '2026-03-30';
    const g = makeHabit({ id: 'g', title: 'g', priority: 1, chunkMs: 45 * M, perPeriod: 2, eligibleDays: [0, 1, 2, 3, 4, 5, 6], preferredStartMinute: 720, preferredEndMinute: 780 });
    const settings = weekdaySettings({ workingHours: [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startMinute: 480, endMinute: 960 })) as never, horizonDays: 3 });
    const meeting = makeEvent({ id: 'm', startsAt: new Date(at('12:00', MON)), endsAt: new Date(at('13:00', MON)) });
    const habitRow = (id: string, start: number, end: number) => makeBlock({ id, taskId: null, habitId: 'g', engineKey: `habit:g:${id}`, startsAt: new Date(start), endsAt: new Date(end) });
    const now = at('00:58', SUN);
    const plan = async (rows: ReturnType<typeof makeBlock>[]) => computeDesiredSchedule(
      fakeRepos({ settings, categories: [makeCategory()], habits: [g], blocks: rows, events: [meeting] }), 'u1', now);
    const thisWeek = (d: Awaited<ReturnType<typeof plan>>) => d.blocks
      .filter((b) => b.sourceType === 'habit' && b.start >= at('00:00', MON))
      .map((b) => new Date(b.start).toISOString().slice(5, 16));

    const first = await plan([habitRow('r', at('12:00', MON), at('12:45', MON))]);
    expect(thisWeek(first)).toEqual(['03-30T08:00', '03-31T12:00']);
    const again = await plan(first.blocks.filter((b) => b.sourceType === 'habit' && b.start >= at('00:00', MON)).map((b) => habitRow(b.id, b.start, b.end)));
    expect(thisWeek(again)).toEqual(thisWeek(first));
  });
});

describe('late-evening miss before a closed last day', () => {
  // Tuesday 22:59, a 2-day horizon (ends Thursday 22:59, Thursday closed until its 24:00 window
  // end). Both habits prefer 23:00–24:00 every day; H2 (priority 1, 30 min) takes 23:00–23:30
  // tonight, so H1 (60 min) cannot have tonight. Thursday will give it a day.
  const h2 = makeHabit({ id: 'H2', title: 'H2', priority: 1, chunkMs: 30 * M, perPeriod: 7, eligibleDays: [0, 1, 2, 3, 4, 5, 6], preferredStartMinute: 1380, preferredEndMinute: 1440 });
  const h1 = makeHabit({ id: 'H1', title: 'H1', priority: 2, chunkMs: 60 * M, perPeriod: 7, eligibleDays: [0, 1, 2, 3, 4, 5, 6], preferredStartMinute: 1380, preferredEndMinute: 1440 });
  const repos = (habits: Habit[]) => fakeRepos({ settings: weekdaySettings({ horizonDays: 2 }), categories: [makeCategory()], habits });

  it('H1 is not reported missed: the closed Thursday will take it', async () => {
    const desired = await computeDesiredSchedule(repos([h2, h1]), 'u1', at('22:59', TUE));
    expect(desired.unscheduled).toEqual([]);
    // Placement is unchanged: H1 still has Wednesday.
    expect(desired.blocks.filter((b) => b.sourceId === 'H1').map((b) => day(b.start))).toEqual([WED]);
  });

  it('nothing is held back for a closed day the habit is not eligible on: its misses are reported as before', async () => {
    // Not on Thursdays: tonight's miss stands, plus the one a 7-a-week habit on 6 days always lacks.
    const noThursday = makeHabit({ ...h1, eligibleDays: [0, 1, 2, 3, 5, 6] });
    const desired = await computeDesiredSchedule(repos([h2, noThursday]), 'u1', at('22:59', TUE));
    expect(desired.unscheduled).toMatchObject([{ sourceId: 'H1', remainingMs: 2 * 60 * M }]);
  });

  it('…and once Thursday opens, H1 has its day there and nothing is reported', async () => {
    const desired = await computeDesiredSchedule(repos([h2, h1]), 'u1', at('00:00', WED) + 60_000);
    expect(desired.unscheduled).toEqual([]);
    expect(desired.blocks.some((b) => b.sourceId === 'H1' && day(b.start) === THU)).toBe(true);
  });
});

void FRI;

describe('stay on its day (owner decision 2026-12-02)', () => {
  it('an occurrence placed outside its preferred window stays on its day when the closed last day opens with a free preferred window', async () => {
    // Monday 08:00, 3-day horizon: Thursday is the partial last day (opens at 17:00, when its
    // working hours are inside). Meetings book 12:00–13:00 Monday to Wednesday, so "2 a week"
    // preferring 12:00 lands at 09:00 Monday and Tuesday. When Thursday opens, its 12:00 is free:
    // Tuesday's occurrence used to jump there (a delete + a create); now it stays.
    const twice = makeHabit({ id: 'j', title: 'j', priority: 2, chunkMs: 30 * M, perPeriod: 2, eligibleDays: [1, 2, 3, 4, 5], preferredStartMinute: 720, preferredEndMinute: 780 });
    const lunch = ['2026-01-05', '2026-01-06', '2026-01-07'].map((d, i) => makeEvent({ id: `l${i}`, startsAt: new Date(at('12:00', d)), endsAt: new Date(at('13:00', d)) }));
    const w = world([], { horizonDays: 3 }, lunch, [twice]);
    await w.replan(at('08:00'));
    const first = w.store.rows().filter((r) => r.habitId === 'j').map((r) => r.startsAt.toISOString().slice(5, 16)).sort();
    expect(first).toEqual(['01-05T09:00', '01-06T09:00']);
    const before = { ...w.google.calls };
    for (let now = at('08:20'); now <= at('20:00'); now += 20 * M) await w.replan(now);
    expect(w.google.calls.delete - before.delete).toBe(0);
    expect(w.google.calls.update - before.update).toBe(0);
    expect(w.store.rows().filter((r) => r.habitId === 'j').map((r) => r.startsAt.toISOString().slice(5, 16)).sort()).toEqual(first);
  });
});
