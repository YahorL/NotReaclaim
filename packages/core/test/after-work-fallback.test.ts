/**
 * "After work" (owner decision 2026-12-06) through core: the day spans assemble hands the engine, the
 * one-time move of rows left at midnight, a non-UTC zone across a DST change, and polled worlds —
 * a same-instant second replan writes nothing, and settling a row after work is what keeps tight
 * manual-tracking setups from bouncing. See docs/superpowers/specs/2026-12-06-after-work-fallback-design.md.
 */
import { describe, it, expect } from 'vitest';
import type { CalendarEvent, Habit, Task } from '@notreclaim/db';
import { assembleScheduleInput } from '../src/assemble.js';
import { fakeRepos, makeBlock, makeCategory, makeEvent, makeHabit, makeTask } from './fakes.js';
import { at, M, MON, noWrites, rng, weekdaySettings, world } from './replan-world.js';

const D = 86_400_000;
const day = (offset: number, base = MON) => new Date(Date.parse(`${base}T00:00:00.000Z`) + offset * D).toISOString().slice(0, 10);
const hm = (ms: number) => new Date(ms).toISOString().slice(11, 16);

describe('assemble: day spans', () => {
  it('one per calendar day from today to the horizon\'s last day: working hours ∪ category windows, else the usual start', async () => {
    const saturdayCategory = makeCategory({ id: 'c2', isDefault: false, windows: [{ weekday: 6, startMinute: 600, endMinute: 720 }] as never });
    const input = await assembleScheduleInput(
      fakeRepos({ settings: weekdaySettings(), categories: [makeCategory(), saturdayCategory] }), 'u1', at('13:00'),
    );
    const spans = input.daySpans!.map((s) => `${s.start === s.end ? '·' : ''}${new Date(s.start).toISOString().slice(5, 16)}–${hm(s.end)}`);
    // Monday 13:00 + 7 days: today's span is NOT clipped at now; Saturday holds the category's
    // 10:00–12:00; Sunday has nothing, so it is zero-length at the usual start (09:00).
    expect(spans).toEqual([
      '01-05T09:00–17:00', '01-06T09:00–17:00', '01-07T09:00–17:00', '01-08T09:00–17:00', '01-09T09:00–17:00',
      '01-10T10:00–12:00', '·01-11T09:00–09:00', '01-12T09:00–17:00',
    ]);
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
