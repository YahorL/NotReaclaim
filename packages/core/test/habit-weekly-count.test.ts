/**
 * "N per week" counts what already happened (owner decision 2026-11-30, "It counts"): once an
 * occurrence's time has begun — running or ended, pinned or not — it counts toward its week, and
 * a skipped one is not made up later that week. Before, only PINNED occurrences were subtracted,
 * so after each occurrence began the week asked for N more: a "2 a week" habit eligible every day
 * got one every day.
 */
import { describe, it, expect } from 'vitest';
import type { CalendarEvent, Habit, ScheduledBlock } from '@notreclaim/db';
import { assembleScheduleInput } from '../src/assemble.js';
import { computeDesiredSchedule } from '../src/compute.js';
import { isDiscardableUnstarted } from '../src/spent.js';
import { fakeRepos, makeBlock, makeCategory, makeEvent, makeHabit } from './fakes.js';
import { at, M, weekdaySettings, world } from './replan-world.js';

// Monday 5 Jan 2026 is the week start; the week runs to Sunday 11 Jan.
const WED = '2026-01-07';
const FRI = '2026-01-09';
const twice = makeHabit({ id: 'h1', title: 'Gym', priority: 2, chunkMs: 30 * M, perPeriod: 2, eligibleDays: [0, 1, 2, 3, 4, 5, 6], preferredStartMinute: 720, preferredEndMinute: 780 });
const row = (id: string, day: string, hhmm: string, over: Partial<ScheduledBlock> = {}) => makeBlock({
  id, taskId: null, habitId: 'h1', engineKey: `habit:h1:${id}`,
  startsAt: new Date(at(hhmm, day)), endsAt: new Date(at(hhmm, day) + 30 * M), ...over,
});
const repos = (habit: Habit, blocks: ScheduledBlock[], events: CalendarEvent[] = [], horizonDays = 3) =>
  fakeRepos({ settings: weekdaySettings({ horizonDays }), categories: [makeCategory()], habits: [habit], blocks, events });
const firstTarget = async (habit: Habit, blocks: ScheduledBlock[], now: number) =>
  (await assembleScheduleInput(repos(habit, blocks), 'u1', now)).habits[0]!.periodTargets![0];

describe('the week\'s target subtracts every occurrence that already happened', () => {
  it('nothing happened yet: the full count', async () => {
    expect(await firstTarget(twice, [], at('08:00', WED))).toBe(2);
  });

  it('one that ended earlier this week (Monday) counts, seen from Wednesday — the week began before now', async () => {
    expect(await firstTarget(twice, [row('mon', '2026-01-05', '12:00')], at('08:00', WED))).toBe(1);
  });

  it('one running right now counts (its day is consumed too)', async () => {
    expect(await firstTarget(twice, [row('wed', WED, '12:00')], at('12:10', WED))).toBe(1);
  });

  it('pinned: a past pinned one counts once, a running pinned one once, a future pinned one once — never twice', async () => {
    expect(await firstTarget(twice, [row('mon', '2026-01-05', '12:00', { pinned: true })], at('08:00', WED))).toBe(1);
    expect(await firstTarget(twice, [row('wed', WED, '12:00', { pinned: true })], at('12:10', WED))).toBe(1);
    expect(await firstTarget(twice, [row('wed', WED, '12:00', { pinned: true })], at('12:00', WED))).toBe(1); // begins exactly now
    expect(await firstTarget(twice, [row('fri', FRI, '12:00', { pinned: true })], at('08:00', WED))).toBe(1);
    expect(await firstTarget(twice, [row('mon', '2026-01-05', '12:00'), row('fri', FRI, '12:00', { pinned: true })], at('08:00', WED))).toBe(0);
  });

  it('last week\'s occurrences do not count toward this week', async () => {
    expect(await firstTarget(twice, [row('prev', '2026-01-04', '12:00'), row('prev2', '2026-01-03', '12:00')], at('08:00', WED))).toBe(2);
  });

  it('more happened than asked for (e.g. extra pinned ones): the target is 0, never negative', async () => {
    const done = ['2026-01-05', '2026-01-06'].map((d, i) => row(`d${i}`, d, '12:00'));
    expect(await firstTarget(twice, [...done, row('x', WED, '07:00', { pinned: true })], at('08:00', WED))).toBe(0);
  });

  it('a daily habit is unchanged: the days left are still asked for', async () => {
    const daily = makeHabit({ ...twice, perPeriod: 7 });
    const done = ['2026-01-05', '2026-01-06'].map((d, i) => row(`d${i}`, d, '12:00'));
    // Wednesday 08:00, 3-day horizon: Wed, Thu, Fri, then Sat 08:00 (partial, closed) → 3 days of
    // capacity, all asked for (7 − 2 done = 5 is more than the 3 days left), as before.
    expect(await firstTarget(daily, done, at('08:00', WED))).toBe(3);
  });

  it('perPeriod larger than the eligible days still warns (the misconfiguration stays actionable)', async () => {
    // 5 a week on Mon/Wed/Fri only; Monday and Wednesday done, seen on Friday morning.
    const five = makeHabit({ ...twice, perPeriod: 5, eligibleDays: [1, 3, 5] });
    const done = [row('mon', '2026-01-05', '12:00'), row('wed', WED, '12:00')];
    // (A 2-day horizon keeps next week out: its own share of the shortfall is reported there.)
    const desired = await computeDesiredSchedule(repos(five, done, [], 2), 'u1', at('08:00', FRI));
    // Friday is placed; the 2 that Mon/Wed/Fri can never hold are still reported.
    expect(desired.blocks.filter((b) => b.sourceType === 'habit').map((b) => new Date(b.start).toISOString().slice(0, 16))).toEqual(['2026-01-09T12:00']);
    expect(desired.unscheduled).toMatchObject([{ sourceId: 'h1', remainingMs: 2 * 30 * M }]);
  });
});

describe('warnings', () => {
  it('"2 a week" with 2 done: nothing planned, nothing reported', async () => {
    const done = [row('mon', '2026-01-05', '12:00'), row('tue', '2026-01-06', '12:00')];
    const desired = await computeDesiredSchedule(repos(twice, done), 'u1', at('08:00', WED));
    expect(desired.blocks.filter((b) => b.sourceType === 'habit')).toEqual([]);
    expect(desired.unscheduled).toEqual([]);
  });

  it('"2 a week" with 1 done and no room left this week: it warns for the one', async () => {
    // Saturday 08:00: only Sat and Sun are left this week, and meetings fill both days.
    const sat = '2026-01-10';
    const busy = ['2026-01-10', '2026-01-11'].map((d, i) => makeEvent({ id: `b${i}`, startsAt: new Date(at('00:00', d)), endsAt: new Date(at('23:59', d)) }));
    const desired = await computeDesiredSchedule(repos(twice, [row('mon', '2026-01-05', '12:00')], busy), 'u1', at('08:00', sat));
    expect(desired.unscheduled).toMatchObject([{ sourceId: 'h1', remainingMs: 30 * M }]);
  });
});

describe('what "happened" rests on', () => {
  it('habit rows are never swept by the manual-mode discard of un-started past blocks', () => {
    expect(isDiscardableUnstarted(row('mon', '2026-01-05', '12:00'), at('08:00', WED), null)).toBe(false);
  });

  it('a past occurrence whose row was deleted no longer counts: the week asks for it again', async () => {
    expect(await firstTarget(twice, [], at('08:00', WED))).toBe(2);
  });
});

describe('a week polled every 20 minutes (automatic tracking)', () => {
  for (const requireStartToTrack of [false, true]) {
    it(`"2 a week" on every day gets exactly 2 per week (${requireStartToTrack ? 'manual' : 'automatic'} tracking)`, async () => {
      const w = world([], { requireStartToTrack, horizonDays: 7 }, [], [twice]);
      const t0 = at('00:00') + 137_000;
      for (let now = t0; now <= t0 + 14 * 24 * 60 * M; now += 20 * M) await w.replan(now);
      const inWeek = (from: string, to: string) => w.store.rows().filter((r) => r.startsAt >= new Date(`${from}T00:00:00Z`) && r.startsAt < new Date(`${to}T00:00:00Z`)).length;
      expect(inWeek('2026-01-05', '2026-01-12')).toBe(2);
      expect(inWeek('2026-01-12', '2026-01-19')).toBe(2);
    }, 60_000);
  }
});

describe('the week boundary is the user\'s, not UTC\'s', () => {
  // New York: a Sunday evening there is already Monday in UTC, and a Monday 00:30 there is still
  // Monday morning UTC of the same week.
  const ny = (blocks: ScheduledBlock[]) => fakeRepos({ settings: weekdaySettings({ timezone: 'America/New_York', horizonDays: 3 }), categories: [makeCategory()], habits: [twice], blocks });
  const local = (iso: string) => Date.parse(iso); // ISO with an explicit offset
  const nyRow = (id: string, iso: string) => makeBlock({ id, taskId: null, habitId: 'h1', engineKey: `habit:h1:${id}`, startsAt: new Date(local(iso)), endsAt: new Date(local(iso) + 30 * M) });

  it('Sunday evening in New York (Monday in UTC): Monday and Tuesday of the local week still count', async () => {
    const done = [nyRow('mon', '2026-01-05T12:00:00-05:00'), nyRow('tue', '2026-01-06T12:00:00-05:00')];
    const now = local('2026-01-11T20:00:00-05:00');
    expect((await assembleScheduleInput(ny(done), 'u1', now)).habits[0]!.periodTargets![0]).toBe(0);
  });

  it('Monday 00:30 in New York: Sunday 23:00 there belongs to last week, although it is Monday in UTC', async () => {
    const now = local('2026-01-12T00:30:00-05:00');
    expect((await assembleScheduleInput(ny([nyRow('sun', '2026-01-11T23:00:00-05:00')]), 'u1', now)).habits[0]!.periodTargets![0]).toBe(2);
  });

  it('a DST week (clocks go forward on Sunday 8 March 2026): the local week still holds Monday and Tuesday', async () => {
    const done = [nyRow('mon', '2026-03-02T12:00:00-05:00'), nyRow('tue', '2026-03-03T12:00:00-05:00')];
    const now = local('2026-03-08T21:00:00-04:00');
    expect((await assembleScheduleInput(ny(done), 'u1', now)).habits[0]!.periodTargets![0]).toBe(0);
  });
});
