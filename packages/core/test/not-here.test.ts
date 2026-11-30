/**
 * "Not here" (2026-12-01): a future tile removed with × is remembered (NotHereSlot). The task's
 * pieces may not overlap that range again (other work may use it); for a habit, that occurrence's
 * eligible day is skipped and the week may place it on another day.
 */
import { describe, it, expect } from 'vitest';
import type { NotHereSlot, ScheduledBlock as DbScheduledBlock, Settings, Task } from '@notreclaim/db';
import { assembleScheduleInput, type SchedulingRepositories } from '../src/assemble.js';
import { computeDesiredSchedule } from '../src/compute.js';
import { applyDesiredSchedule } from '../src/apply.js';
import { horizonEndMs } from '../src/time-windows.js';
import { fakeRepos, makeSettings, makeTask, makeBlock, makeHabit } from './fakes.js';

const at = (hhmm: string, day = '2026-01-05') => Date.parse(`${day}T${hhmm}:00.000Z`); // Monday 5 Jan 2026, UTC
const H = 3_600_000;
const M = 60_000;
const settings = (over: Partial<Settings> = {}) => makeSettings({
  workingHours: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 540, endMinute: 1020 })) as never,
  horizonDays: 7, ...over,
});
const task = (id: string, hours: number, over: Partial<Task> = {}) =>
  makeTask({ id, title: id, durationMs: hours * H, minChunkMs: 30 * M, maxChunkMs: 60 * M, ...over });
let n = 0;
const marker = (over: Partial<NotHereSlot>): NotHereSlot => ({
  id: `m${++n}`, userId: 'u1', taskId: null, habitId: null, engineKey: null,
  startsAt: new Date(at('09:00')), endsAt: new Date(at('10:00')), createdAt: new Date(0), ...over,
});

function repos(opts: { tasks?: Task[]; habits?: ReturnType<typeof makeHabit>[]; blocks?: DbScheduledBlock[]; markers?: NotHereSlot[]; s?: Settings }): SchedulingRepositories {
  const rows = opts.blocks ?? [];
  return {
    ...fakeRepos({ settings: opts.s ?? settings(), tasks: opts.tasks ?? [], habits: opts.habits ?? [] }),
    scheduledBlocks: { listByUserInRange: async (_u, s, e) => rows.filter((b) => b.startsAt < e && b.endsAt > s) },
    ...(opts.markers ? { notHere: { listLive: async () => opts.markers! } } : {}),
  };
}

const NOW = at('08:00');
const taskBlocks = (r: Awaited<ReturnType<typeof computeDesiredSchedule>>, id: string) =>
  r.blocks.filter((b) => b.sourceId === id).map((b) => [new Date(b.start).toISOString().slice(5, 16), new Date(b.end).toISOString().slice(11, 16)]);

describe('"not here" for a task', () => {
  it('its piece is never placed over the remembered range again; another task may use that time', async () => {
    const without = await computeDesiredSchedule(repos({ tasks: [task('X', 1, { priority: 0 }), task('Y', 1)] }), 'u1', NOW);
    expect(taskBlocks(without, 'X')).toEqual([['01-05T09:00', '10:00']]);
    const withMarker = await computeDesiredSchedule(repos({
      tasks: [task('X', 1, { priority: 0 }), task('Y', 1)], markers: [marker({ taskId: 'X' })],
    }), 'u1', NOW);
    expect(taskBlocks(withMarker, 'X')).toEqual([['01-05T10:00', '11:00']]);
    expect(taskBlocks(withMarker, 'Y')).toEqual([['01-05T09:00', '10:00']]); // the slot is free for other work
  });

  it('a partial overlap is cut too (a 60-minute piece never touches 09:30–10:00)', async () => {
    const r = await computeDesiredSchedule(repos({
      tasks: [task('X', 1)], markers: [marker({ taskId: 'X', startsAt: new Date(at('09:30')), endsAt: new Date(at('10:00')) })],
    }), 'u1', NOW);
    expect(taskBlocks(r, 'X')).toEqual([['01-05T10:00', '11:00']]);
  });

  it('a marker whose range is past has no effect; another task\'s marker has no effect', async () => {
    const r = await computeDesiredSchedule(repos({
      tasks: [task('X', 1)], markers: [marker({ taskId: 'X', startsAt: new Date(at('07:00')), endsAt: new Date(at('07:30')) }), marker({ taskId: 'Z' })],
    }), 'u1', NOW);
    expect(taskBlocks(r, 'X')).toEqual([['01-05T09:00', '10:00']]);
  });

  it('a dated task the marker leaves no room for is reported as unscheduled, like any shortage', async () => {
    const due = task('X', 1, { dueBy: new Date(at('10:00')) });
    const r = await computeDesiredSchedule(repos({ tasks: [due], markers: [marker({ taskId: 'X' })] }), 'u1', NOW);
    expect(taskBlocks(r, 'X')).toEqual([]);
    expect(r.unscheduled).toEqual([expect.objectContaining({ sourceId: 'X', remainingMs: H })]);
  });

  it('"Fill short gaps" on: the same cut applies', async () => {
    const r = await computeDesiredSchedule(repos({
      tasks: [task('X', 1)], markers: [marker({ taskId: 'X' })], s: settings({ fillShortGaps: true }),
    }), 'u1', NOW);
    expect(r.blocks.filter((b) => b.sourceId === 'X').every((b) => b.start >= at('10:00') || b.end <= at('09:00'))).toBe(true);
    expect(r.blocks.filter((b) => b.sourceId === 'X').reduce((a, b) => a + b.end - b.start, 0)).toBe(H);
  });
});

describe('"not here" for a habit occurrence: that day is skipped', () => {
  const habit = (over: Partial<ReturnType<typeof makeHabit>> = {}) =>
    makeHabit({ id: 'h1', title: 'Walk', perPeriod: 2, eligibleDays: [1, 2, 3, 4, 5], chunkMs: 30 * M, ...over });
  const days = (r: Awaited<ReturnType<typeof computeDesiredSchedule>>) =>
    r.blocks.filter((b) => b.sourceId === 'h1' && b.start < at('00:00', '2026-01-12')).map((b) => new Date(b.start).toISOString().slice(0, 10));

  it('the week places it on another eligible day', async () => {
    const without = await computeDesiredSchedule(repos({ habits: [habit()] }), 'u1', NOW);
    expect(days(without)).toEqual(['2026-01-05', '2026-01-06']);
    const r = await computeDesiredSchedule(repos({
      habits: [habit()], markers: [marker({ habitId: 'h1', startsAt: new Date(at('09:00')), endsAt: new Date(at('09:30')) })],
    }), 'u1', NOW);
    expect(days(r)).toEqual(['2026-01-06', '2026-01-07']);
    expect(r.unscheduled).toEqual([]);
  });

  it('later the same day (the occurrence time already past) the day stays skipped', async () => {
    const r = await computeDesiredSchedule(repos({
      habits: [habit()], markers: [marker({ habitId: 'h1', startsAt: new Date(at('09:00')), endsAt: new Date(at('09:30')) })],
    }), 'u1', at('12:00'));
    expect(days(r)).not.toContain('2026-01-05');
  });

  it('no room left in the week (every eligible day wanted): skipped, and not reported as missed', async () => {
    const daily = habit({ perPeriod: 5 });
    const r = await computeDesiredSchedule(repos({
      habits: [daily], markers: [marker({ habitId: 'h1', startsAt: new Date(at('09:00')), endsAt: new Date(at('09:30')) })],
    }), 'u1', NOW);
    expect(days(r)).toEqual(['2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09']);
    expect(r.unscheduled.filter((u) => u.sourceId === 'h1')).toEqual([]);
  });
});

describe('"not here": the assembled engine input', () => {
  it('the task\'s windows have exactly the range cut out (touching edges kept)', async () => {
    const input = await assembleScheduleInput(repos({ tasks: [task('X', 1)], markers: [marker({ taskId: 'X' })] }), 'u1', NOW);
    const monday = input.tasks[0]!.allowedWindows!.filter((w) => w.start < at('00:00', '2026-01-06'));
    expect(monday).toEqual([{ start: at('10:00'), end: at('17:00') }]);
    const twoCuts = await assembleScheduleInput(repos({ tasks: [task('X', 1)], markers: [
      marker({ taskId: 'X', startsAt: new Date(at('11:00')), endsAt: new Date(at('12:00')) }), marker({ taskId: 'X' }),
    ] }), 'u1', NOW);
    expect(twoCuts.tasks[0]!.allowedWindows!.filter((w) => w.start < at('00:00', '2026-01-06'))).toEqual([
      { start: at('10:00'), end: at('11:00') }, { start: at('12:00'), end: at('17:00') },
    ]);
  });

  it('a habit loses that day\'s allowed AND preferred windows, nothing else', async () => {
    const h = makeHabit({ id: 'h1', perPeriod: 2, eligibleDays: [1, 2, 3, 4, 5], chunkMs: 30 * M, preferredStartMinute: 600, preferredEndMinute: 660 });
    const plain = (await assembleScheduleInput(repos({ habits: [h] }), 'u1', NOW)).habits[0]!;
    const skipped = (await assembleScheduleInput(repos({ habits: [h], markers: [marker({ habitId: 'h1', startsAt: new Date(at('10:00')), endsAt: new Date(at('10:30')) })] }), 'u1', NOW)).habits[0]!;
    const isMonday = (w: { start: number }) => w.start < at('00:00', '2026-01-06');
    expect(plain.allowedWindows!.some(isMonday) && plain.preferredWindows!.some(isMonday)).toBe(true);
    expect(skipped.allowedWindows).toEqual(plain.allowedWindows!.filter((w) => !isMonday(w)));
    expect(skipped.preferredWindows).toEqual(plain.preferredWindows!.filter((w) => !isMonday(w)));
  });
});

describe('"not here": no churn, and no markers means nothing changes', () => {
  it('an idle replan after a "not here" writes nothing', async () => {
    let rows: DbScheduledBlock[] = [];
    let k = 0;
    const store = {
      listByUserInRange: async (_u: string, s: Date, e: Date) => rows.filter((b) => b.startsAt < e && b.endsAt > s),
      create: async (userId: string, data: Partial<DbScheduledBlock>) => { const row = makeBlock({ id: `r${++k}`, userId, taskId: null, ...data }); rows.push(row); return row; },
      update: async (_u: string, id: string, data: Partial<DbScheduledBlock>) => { const row = rows.find((r) => r.id === id)!; Object.assign(row, data); return row; },
      delete: async (_u: string, id: string) => { rows = rows.filter((r) => r.id !== id); },
    };
    const markers = [marker({ taskId: 'X' })];
    const rp = { ...fakeRepos({ settings: settings(), tasks: [task('X', 1)] }), scheduledBlocks: store, notHere: { listLive: async () => markers } };
    const plan = async (now: number) => applyDesiredSchedule(store as never, 'u1', await computeDesiredSchedule(rp, 'u1', now), {
      now, horizonEnd: horizonEndMs(now, 7), requireStartToTrack: false, requireStartSince: null,
    });
    await plan(NOW);
    expect(rows.map((r) => r.startsAt.toISOString().slice(11, 16))).toEqual(['10:00']);
    expect(await plan(NOW + 5 * M)).toMatchObject({ created: 0, updated: 0, deleted: 0 });
  });

  it('no notHere repository and an empty one assemble the same input', async () => {
    const base = { tasks: [task('X', 1), task('Y', 2)], habits: [makeHabit({ eligibleDays: [1, 2, 3, 4, 5] })] };
    const a = await assembleScheduleInput(repos(base), 'u1', NOW);
    const b = await assembleScheduleInput(repos({ ...base, markers: [] }), 'u1', NOW);
    expect(b).toEqual(a);
  });
});
