/**
 * "After work" (owner decisions 2026-12-06/07) through core: the work days assemble hands the engine, the
 * one-time move of rows left at midnight, a non-UTC zone across a DST change, and polled worlds —
 * a same-instant second replan writes nothing, and settling a row after work is what keeps tight
 * manual-tracking setups from bouncing. See docs/superpowers/specs/2026-12-06-after-work-fallback-design.md.
 */
import { describe, it, expect } from 'vitest';
import type { CalendarEvent, Habit, Task } from '@notreclaim/db';
import { assembleScheduleInput } from '../src/assemble.js';
import { computeDesiredSchedule } from '../src/compute.js';
import { fakeRepos, makeBlock, makeCategory, makeEvent, makeHabit, makeTask } from './fakes.js';
import { at, M, MON, noWrites, rng, weekdaySettings, world } from './replan-world.js';

const D = 86_400_000;
const day = (offset: number, base = MON) => new Date(Date.parse(`${base}T00:00:00.000Z`) + offset * D).toISOString().slice(0, 10);
const hm = (ms: number) => new Date(ms).toISOString().slice(11, 16);

describe('assemble: work days', () => {
  it('one per calendar day from today to the horizon\'s last day: working hours only (category windows do not count), else the usual start', async () => {
    const saturdayCategory = makeCategory({ id: 'c2', isDefault: false, windows: [{ weekday: 6, startMinute: 600, endMinute: 720 }] as never });
    const eveningCategory = makeCategory({ id: 'c3', isDefault: false, windows: [{ weekday: 1, startMinute: 1140, endMinute: 1260 }] as never });
    const input = await assembleScheduleInput(
      fakeRepos({ settings: weekdaySettings(), categories: [makeCategory(), saturdayCategory, eveningCategory] }), 'u1', at('13:00'),
    );
    const days = input.workDays!.map((d) => `${new Date(d.start).toISOString().slice(5, 10)} ${d.work.map((w) => `${hm(w.start)}–${hm(w.end)}`).join(',') || `usual ${hm(d.usualStart)}`}`);
    // Monday 13:00 + 7 days: today is NOT clipped at now; Monday's 19:00–21:00 category window and
    // Saturday's 10:00–12:00 do not move "after work" (owner decision 2026-12-07).
    expect(days).toEqual([
      '01-05 09:00–17:00', '01-06 09:00–17:00', '01-07 09:00–17:00', '01-08 09:00–17:00', '01-09 09:00–17:00',
      '01-10 usual 09:00', '01-11 usual 09:00', '01-12 09:00–17:00',
    ]);
    expect(input.workDays!.every((d) => hm(d.floor) === '06:00')).toBe(true);
  });
});

describe('rows left at 00:xx by the old whole-day fallback move once, on their own day', () => {
  it('each moves after work with one update (same key: no delete, no create); the next replan writes nothing', async () => {
    // A daily no-preference habit whose weekday working hours are booked solid; its rows sit at 00:00.
    const daily = makeHabit({ id: 'D', title: 'D', priority: 2, chunkMs: 30 * M, perPeriod: 7, eligibleDays: [0, 1, 2, 3, 4, 5, 6] });
    const busy = [1, 2, 3, 4].map((d) => makeEvent({ id: `b${d}`, googleEventId: `gb${d}`, startsAt: new Date(at('09:00', day(d))), endsAt: new Date(at('17:00', day(d))) }));
    const w = world([], { taskBufferMs: 10 * M }, busy, [daily]);
    const offsets = [1, 2, 3, 4, 5, 6];
    for (const d of offsets) {
      w.store.rows().push(makeBlock({
        id: `old${d}`, taskId: null, habitId: 'D', title: 'D', engineKey: `habit:D:${at('00:00', day(d))}`,
        startsAt: new Date(at('00:00', day(d))), endsAt: new Date(at('00:30', day(d))), googleEventId: `g${d}`, googleCalendarId: 'auto',
      }));
    }
    const first = await w.replan(at('20:00'));
    expect(first).toMatchObject({ deleted: 0, google: { delete: 0 } });
    const moved = (d: number) => w.store.rows().find((r) => r.id === `old${d}`)!;
    // Tue–Fri after work (17:10, a buffer after 17:00); Saturday and Sunday from the usual start.
    expect(offsets.map((d) => `${moved(d).startsAt.toISOString().slice(5, 16)}`)).toEqual([
      '01-06T17:10', '01-07T17:10', '01-08T17:10', '01-09T17:10', '01-10T09:00', '01-11T09:00',
    ]);
    expect(first.updated).toBe(offsets.length);
    expect(first.google.update).toBe(offsets.length);
    expect(await w.replan(at('20:00'))).toMatchObject(noWrites);
  });
});

describe('a non-UTC zone across a DST change (America/New_York, 8 March 2026)', () => {
  it('weekend from 09:00 local, weekdays a buffer after 17:00 local, on both sides of the change', async () => {
    const zone = 'America/New_York';
    // Friday 6 March 08:00 EST (13:00Z) + 7 days; working hours Mon–Fri 09:00–17:00 local, booked solid.
    const now = Date.parse('2026-03-06T13:00:00.000Z');
    const local = (date: string, time: string, offsetHours: number) => Date.parse(`${date}T${time}:00.000Z`) + offsetHours * 3_600_000;
    const days = [['2026-03-06', 5], ['2026-03-09', 4], ['2026-03-10', 4], ['2026-03-11', 4], ['2026-03-12', 4]] as const;
    const busy = days.map(([d, off], i) => makeEvent({ id: `b${i}`, googleEventId: `gb${i}`, startsAt: new Date(local(d, '09:00', off)), endsAt: new Date(local(d, '17:00', off)) }));
    const weekend = makeHabit({ id: 'W', title: 'W', priority: 2, chunkMs: 45 * M, perPeriod: 2, eligibleDays: [0, 6] });
    const weekday = makeHabit({ id: 'K', title: 'K', priority: 2, chunkMs: 30 * M, perPeriod: 5, eligibleDays: [1, 2, 3, 4, 5] });
    const w = world([], { timezone: zone, taskBufferMs: 10 * M }, busy, [weekend, weekday]);
    await w.replan(now);
    const of = (id: string) => w.store.rows().filter((r) => r.habitId === id).map((r) => r.startsAt.toISOString().slice(0, 16)).sort();
    // Saturday is EST (UTC−5), Sunday EDT (UTC−4): both 09:00 local.
    expect(of('W')).toEqual(['2026-03-07T14:00', '2026-03-08T13:00']);
    // 17:10 local: 22:10Z on Friday (EST), 21:10Z from Monday (EDT). The week's period ends Sunday,
    // so the next week holds Mon–Thu (Friday 13 is the horizon's partial last day).
    expect(of('K')).toEqual(['2026-03-06T22:10', '2026-03-09T21:10', '2026-03-10T21:10', '2026-03-11T21:10', '2026-03-12T21:10']);
    expect(await w.replan(now)).toMatchObject(noWrites);
  });
});

describe('before work only when every band is full: the LATEST slot, never before 06:00', () => {
  it('Tuesday booked 09:00–24:00: 08:20 (one buffer before work), not 06:00', async () => {
    const tue = makeHabit({ id: 'T', title: 'T', priority: 2, chunkMs: 30 * M, perPeriod: 1, eligibleDays: [2] });
    const busy = [makeEvent({ id: 'b', googleEventId: 'gb', startsAt: new Date(at('09:00', day(1))), endsAt: new Date(at('00:00', day(2))) })];
    const w = world([], { taskBufferMs: 10 * M }, busy, [tue]);
    await w.replan(at('20:00'));
    expect(w.store.rows().map((r) => r.startsAt.toISOString().slice(5, 16))).toEqual(['01-06T08:20']);
  });

  it('a legacy 00:30 row on a day with nothing free from 06:00: not kept there — missed, and reported', async () => {
    const tue = makeHabit({ id: 'T', title: 'T', priority: 2, chunkMs: 30 * M, perPeriod: 1, eligibleDays: [2] });
    const busy = [makeEvent({ id: 'b', googleEventId: 'gb', startsAt: new Date(at('06:00', day(1))), endsAt: new Date(at('00:00', day(2))) })];
    const w = world([], { taskBufferMs: 10 * M }, busy, [tue]);
    w.store.rows().push(makeBlock({
      id: 'old', taskId: null, habitId: 'T', title: 'T', engineKey: `habit:T:${at('00:00', day(1))}`,
      startsAt: new Date(at('00:30', day(1))), endsAt: new Date(at('01:00', day(1))), googleEventId: 'g', googleCalendarId: 'auto',
    }));
    await w.replan(at('20:00'));
    expect(w.store.rows()).toEqual([]);
    expect((await w.preview(at('20:00'))).unscheduled).toMatchObject([{ sourceType: 'habit', sourceId: 'T', remainingMs: 30 * M }]);
  });
});

describe('only the Settings working hours define "after work" (owner decision 2026-12-07)', () => {
  it('hours 09–17 and a 19–21 category window, both booked: 17:10, not after the category window', async () => {
    const evening = makeCategory({ id: 'c2', isDefault: false, windows: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 1140, endMinute: 1260 })) as never });
    const tue = makeHabit({ id: 'T', title: 'T', priority: 2, chunkMs: 30 * M, perPeriod: 1, eligibleDays: [2] });
    const busy = [
      makeEvent({ id: 'w', googleEventId: 'gw', startsAt: new Date(at('09:00', day(1))), endsAt: new Date(at('17:00', day(1))) }),
      makeEvent({ id: 'c', googleEventId: 'gc', startsAt: new Date(at('19:00', day(1))), endsAt: new Date(at('21:00', day(1))) }),
    ];
    const w = world([], { taskBufferMs: 10 * M }, busy, [tue]);
    const plan = await computeDesiredSchedule({ ...fakeRepos({ settings: w.settings, events: busy, habits: [tue], categories: [makeCategory(), evening] }), scheduledBlocks: { listByUserInRange: w.store.listByUserInRange } }, 'u1', at('20:00'));
    expect(plan.blocks.map((b) => new Date(b.start).toISOString().slice(5, 16))).toEqual(['01-06T17:10']);
  });
});

describe('night shift and early hours (owner decisions 2026-12-07)', () => {
  it('Mon–Fri 00:00–06:00 + 22:00–24:00 booked: weekdays right after the morning block (06:10); the weekend from 09:00, not the 00:00 usual start', async () => {
    const hours = [1, 2, 3, 4, 5].flatMap((weekday) => [{ weekday, startMinute: 0, endMinute: 360 }, { weekday, startMinute: 1320, endMinute: 1440 }]);
    const daily = makeHabit({ id: 'D', title: 'D', priority: 2, chunkMs: 30 * M, perPeriod: 7, eligibleDays: [0, 1, 2, 3, 4, 5, 6] });
    const busy = [0, 1, 2, 3, 4, 5, 6].flatMap((d) => [
      makeEvent({ id: `a${d}`, googleEventId: `ga${d}`, startsAt: new Date(at('00:00', day(d))), endsAt: new Date(at('06:00', day(d))) }),
      makeEvent({ id: `b${d}`, googleEventId: `gb${d}`, startsAt: new Date(at('22:00', day(d))), endsAt: new Date(at('00:00', day(d + 1))) }),
    ]);
    const w = world([], { taskBufferMs: 10 * M, workingHours: hours as never }, busy, [daily]);
    await w.replan(at('20:00'));
    // Today (Monday 20:00) is inside the band between the blocks already.
    expect(w.store.rows().map((r) => r.startsAt.toISOString().slice(5, 16)).sort()).toEqual([
      '01-05T20:00', '01-06T06:10', '01-07T06:10', '01-08T06:10', '01-09T06:10', '01-10T09:00', '01-11T09:00',
    ]);
    expect(await w.replan(at('20:00'))).toMatchObject(noWrites);
  });
});

describe('the horizon\'s last day: no before-work placement while its evening is still partly outside', () => {
  it('Mon–Fri 09:00–17:00 booked, buffer 10, three daily habits, polled for two days: every occurrence created once, never moved, nothing reported missed', async () => {
    const busy = Array.from({ length: 16 }, (_, d) => d).filter((d) => d % 7 < 5).map((d) => makeEvent({
      id: `b${d}`, googleEventId: `gb${d}`, startsAt: new Date(at('09:00', day(d))), endsAt: new Date(at('17:00', day(d))),
    }));
    const habits = [[1, 30], [2, 45], [3, 60]].map(([priority, len], i) => makeHabit({
      id: `h${i}`, title: `h${i}`, priority: priority!, chunkMs: len! * M, perPeriod: 7, eligibleDays: [0, 1, 2, 3, 4, 5, 6],
    }));
    const w = world([], { taskBufferMs: 10 * M }, busy, habits);
    const t0 = at('06:00') + 137_000;
    await w.replan(t0);
    const before = { ...w.google.calls };
    let missed = 0;
    for (let now = t0 + 10 * M; now <= t0 + 2 * D; now += 10 * M) {
      await w.replan(now);
      missed += (await w.preview(now)).unscheduled.length;
    }
    expect({ update: w.google.calls.update - before.update, delete: w.google.calls.delete - before.delete, missed }).toEqual({ update: 0, delete: 0, missed: 0 });
    // Weekdays after work, the weekend from the usual start: nothing before work.
    for (const r of w.store.rows()) {
      const weekend = [0, 6].includes(r.startsAt.getUTCDay());
      expect(r.startsAt.getUTCHours() >= (weekend ? 9 : 17)).toBe(true);
    }
  }, 60_000);

  it('a weekend habit preferring 06:00–07:00 (booked), Saturday 07:30: next Saturday\'s occurrence is created once at 09:00 — never at 00:00 first', async () => {
    const weekend = makeHabit({ id: 'W', title: 'W', priority: 2, chunkMs: 30 * M, perPeriod: 2, eligibleDays: [0, 6], preferredStartMinute: 360, preferredEndMinute: 420 });
    const busy = [5, 6, 12, 13].map((d) => makeEvent({ id: `p${d}`, googleEventId: `gp${d}`, startsAt: new Date(at('06:00', day(d))), endsAt: new Date(at('07:00', day(d))) }));
    const w = world([], { taskBufferMs: 10 * M }, busy, [weekend]);
    const t0 = at('07:30', day(5));
    for (let now = t0; now <= t0 + 4 * 60 * M; now += 10 * M) await w.replan(now);
    expect(w.google.calls.update).toBe(0);
    expect(w.store.rows().map((r) => r.startsAt.toISOString().slice(5, 16)).sort()).toEqual(['01-10T09:00', '01-11T09:00', '01-17T09:00']);
  });
});

describe('the open last day: held back, but only for its own occurrence', () => {
  // Wednesday 7 Jan 17:40 + 7 days: the last day is Wednesday 14 Jan, open (its 09:00–17:00 hours end
  // inside the horizon) with its hours booked; Tuesday 13 Jan is booked all day.
  const now = at('17:40', day(2));
  const busy = () => [
    makeEvent({ id: 'tue', googleEventId: 'gt', startsAt: new Date(at('00:00', day(8))), endsAt: new Date(at('00:00', day(9))) }),
    makeEvent({ id: 'wed', googleEventId: 'gw', startsAt: new Date(at('09:00', day(9))), endsAt: new Date(at('17:00', day(9))) }),
  ];

  it('an occurrence already placed on the open last day: Tuesday\'s miss is real and reported', async () => {
    const daily = makeHabit({ id: 'H', title: 'H', priority: 2, chunkMs: 30 * M, perPeriod: 7, eligibleDays: [0, 1, 2, 3, 4, 5, 6] });
    const w = world([], { taskBufferMs: 10 * M }, busy(), [daily]);
    const plan = await w.preview(now);
    expect(plan.blocks.filter((b) => b.start >= at('00:00', day(9))).map((b) => new Date(b.start).toISOString().slice(5, 16))).toEqual(['01-14T17:10']);
    expect(plan.unscheduled.map((u) => [u.sourceId, u.remainingMs / M])).toEqual([['H', 30]]);
  });

  it('the tight-week reserve is for a CLOSED last day only: open, the held-back habit is not tight', async () => {
    // Monday 12 to Wednesday 14 is all the week has inside the horizon: 3 days for 3 a week.
    const three = makeHabit({ id: 'T', title: 'T', priority: 2, chunkMs: 30 * M, perPeriod: 3, eligibleDays: [0, 1, 2, 3, 4, 5, 6] });
    const input = await assembleScheduleInput(fakeRepos({ settings: weekdaySettings({ taskBufferMs: 10 * M }), events: busy(), habits: [three] }), 'u1', now);
    expect(input.edgeHeldBack).toEqual({ T: { periodIndex: 1, tight: false } });
  });
});

/** A generated world: tasks, habits (some outranking the tasks), meetings landing as it is polled. */
function genWorld(seed: number, opts: { manual: boolean; buffer: number; zone: string; habitsFirst: boolean; t0: number }) {
  const { next, pick } = rng(seed);
  const tasks: Task[] = Array.from({ length: 2 + Math.floor(next() * 4) }, (_, i) => makeTask({
    id: `t${i}`, title: `t${i}`, priority: 2 + Math.floor(next() * 2), sortOrder: i,
    durationMs: (2 + Math.floor(next() * 6)) * 60 * M, minChunkMs: 30 * M, maxChunkMs: pick([60, 120]) * M,
    dueBy: next() < 0.5 ? new Date(opts.t0 + (2 + Math.floor(next() * 4)) * D) : null,
  }));
  const habits: Habit[] = Array.from({ length: 1 + Math.floor(next() * 3) }, (_, i) => {
    const pref = next() < 0.4 ? pick([420, 480, 720, 1200, 1320]) : null;
    return makeHabit({
      id: `h${i}`, title: `h${i}`, priority: opts.habitsFirst && next() < 0.5 ? 1 : 4, chunkMs: pick([15, 30, 45, 60]) * M,
      perPeriod: pick([5, 7]), eligibleDays: next() < 0.7 ? [0, 1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5],
      preferredStartMinute: pref, preferredEndMinute: pref == null ? null : pref + 60,
    });
  });
  const events: CalendarEvent[] = [];
  const w = world(tasks, { requireStartToTrack: opts.manual, taskBufferMs: opts.buffer, timezone: opts.zone }, events, habits);
  let n = 0;
  const maybeLand = (now: number) => {
    if (next() >= 0.15) return;
    const s = Math.round((now + 60 * M + next() * 4 * D) / (15 * M)) * 15 * M;
    events.push(makeEvent({ id: `m${n}`, googleEventId: `gm${n++}`, startsAt: new Date(s), endsAt: new Date(s + pick([30, 60, 90, 120]) * M) }));
  };
  return { w, maybeLand };
}

describe('polled generated worlds: a same-instant second replan writes nothing', () => {
  const configs = [
    { manual: false, buffer: 0, zone: 'UTC', habitsFirst: false, t0: at('07:00') + 137_000 },
    // Friday 6 March 2026, 08:02 in New York: the 8 March DST change is polled through.
    { manual: false, buffer: 10 * M, zone: 'America/New_York', habitsFirst: true, t0: Date.parse('2026-03-06T13:02:17.000Z') },
    // Friday 27 March 2026 in Berlin: the 29 March DST change is polled through.
    { manual: true, buffer: 0, zone: 'Europe/Berlin', habitsFirst: true, t0: Date.parse('2026-03-27T06:02:17.000Z') },
    { manual: true, buffer: 10 * M, zone: 'UTC', habitsFirst: false, t0: at('07:00') + 137_000 },
  ];
  for (const [c, cfg] of configs.entries()) {
    it(`${cfg.manual ? 'manual' : 'automatic'}, buffer ${cfg.buffer / M}, ${cfg.zone} from ${new Date(cfg.t0).toISOString().slice(0, 10)}, ${cfg.habitsFirst ? 'some habits outrank the tasks' : 'tasks first'}`, async () => {
      for (let k = 0; k < 6; k++) {
        const seed = 4100 + c * 100 + k;
        const { w, maybeLand } = genWorld(seed, cfg);
        const t0 = cfg.t0;
        await w.replan(t0);
        for (let now = t0 + 20 * M; now <= t0 + 3 * D; now += 20 * M) {
          maybeLand(now);
          await w.replan(now);
          expect(await w.replan(now), `seed ${seed} at ${new Date(now).toISOString()}`).toMatchObject(noWrites);
        }
      }
    }, 120_000);
  }
});

describe('settle is load-bearing: tight manual tracking, no preferences', () => {
  it('habit rows are moved far less than when an after-work row could move back into working hours', async () => {
    let habitUpdates = 0;
    let early = 0;
    for (let k = 0; k < 4; k++) {
      const { next, pick } = rng(5200 + k);
      // Undated pieces that never get Started slide forward with every poll and fill the hours;
      // the habits rank after them.
      const tasks = Array.from({ length: 4 }, (_, i) => makeTask({
        id: `t${i}`, title: `t${i}`, priority: 1, sortOrder: i, durationMs: (3 + Math.floor(next() * 5)) * 60 * M,
        minChunkMs: 30 * M, maxChunkMs: pick([60, 120]) * M, dueBy: null,
      }));
      const habits = Array.from({ length: 3 }, (_, i) => makeHabit({
        id: `h${i}`, title: `h${i}`, priority: 3, chunkMs: pick([15, 30, 45]) * M, perPeriod: 7, eligibleDays: [0, 1, 2, 3, 4, 5, 6],
      }));
      const w = world(tasks, { requireStartToTrack: true, taskBufferMs: 10 * M }, [], habits);
      const t0 = at('08:00') + 137_000;
      await w.replan(t0);
      const before = { ...w.google.calls };
      const beforeTasks = { ...w.google.taskCalls };
      for (let now = t0 + 10 * M; now <= t0 + 2 * D; now += 10 * M) await w.replan(now);
      habitUpdates += (w.google.calls.update - before.update) - (w.google.taskCalls.update - beforeTasks.update);
      early += w.store.rows().filter((r) => r.habitId != null && r.startsAt.getUTCHours() < 6).length;
    }
    expect(early).toBe(0);
    // Measured (2026-12-06): 149 habit updates with settle, 547 with it switched off (a rank-3 row
    // judged afresh each poll, so it moves back into the hours whenever they open up).
    expect(habitUpdates).toBeLessThanOrEqual(SETTLE_BOUND);
  }, 120_000);
});

const SETTLE_BOUND = 300;
