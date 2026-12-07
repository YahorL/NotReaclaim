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

/**
 * A world that replans like planLocally through a counting mirror, over a store that stamps
 * `createdAt` with the clock and enforces the unique engine key; `notHere(row)` does what
 * DELETE /schedule/:id does for a future block (row and event gone, marker recorded).
 */
function world(tasks: Task[], s: Settings = settings()) {
  let clock = NOW;
  let rows: DbScheduledBlock[] = [];
  let k = 0;
  const markers: NotHereSlot[] = [];
  const google = { create: 0, update: 0, delete: 0 };
  const writesTo = new Map<string, number>();
  const touch = (id: string) => writesTo.set(id, (writesTo.get(id) ?? 0) + 1);
  const store = {
    listByUserInRange: async (_u: string, a: Date, b: Date) => rows.filter((r) => r.startsAt < b && r.endsAt > a),
    create: async (userId: string, data: Partial<DbScheduledBlock>) => {
      if (data.engineKey && rows.some((r) => r.engineKey === data.engineKey)) throw new Error(`unique key ${data.engineKey}`);
      const row = makeBlock({ id: `r${++k}`, userId, taskId: null, ...data, createdAt: new Date(clock) });
      rows.push(row);
      return row;
    },
    // Stamps updatedAt like Prisma's @updatedAt.
    update: async (_u: string, id: string, data: Partial<DbScheduledBlock>) => { touch(id); const row = rows.find((r) => r.id === id)!; Object.assign(row, data, { updatedAt: new Date(clock) }); return row; },
    delete: async (_u: string, id: string) => { touch(id); rows = rows.filter((r) => r.id !== id); },
  };
  const mirror = {
    create: async () => { google.create++; return { googleEventId: `g${k}`, googleCalendarId: 'auto' }; },
    update: async (_b: unknown, row: DbScheduledBlock) => { google.update++; touch(row.id); return undefined; },
    delete: async (row: DbScheduledBlock) => { google.delete++; touch(row.id); },
  };
  const rp = { ...fakeRepos({ settings: s, tasks }), scheduledBlocks: store, notHere: { listLive: async () => markers } };
  const replan = async (at2: number) => {
    clock = at2;
    const r = await computeDesiredSchedule(rp, 'u1', at2);
    await applyDesiredSchedule(store as never, 'u1', r, { now: at2, horizonEnd: horizonEndMs(at2, 7), requireStartToTrack: s.requireStartToTrack, requireStartSince: null, mirror: mirror as never });
    return r;
  };
  const notHere = (row: DbScheduledBlock, at2: number) => {
    clock = at2;
    rows = rows.filter((r) => r !== row);
    markers.push(marker({ id: row.id, taskId: row.taskId, habitId: row.habitId, engineKey: row.engineKey, startsAt: row.startsAt, endsAt: row.endsAt, createdAt: new Date(at2) }));
  };
  const of = (taskId: string) => rows.filter((r) => r.taskId === taskId).sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  const times = (taskId: string) => of(taskId).map((r) => `${r.startsAt.toISOString().slice(11, 16)}–${r.endsAt.toISOString().slice(11, 16)}${r.startedAt ? '*' : ''}`);
  return { store, replan, notHere, of, times, google, writesTo, rows: () => rows, markers };
}

describe('"not here" × keys and the hold (review 2026-11-30, item 3)', () => {
  it('a task not held: × on the 2nd of 3 pieces — the 3rd keeps its row, key and event (zero writes to it); one new piece elsewhere', async () => {
    const w = world([task('X', 3)]);
    await w.replan(NOW);
    expect(w.times('X')).toEqual(['09:00–10:00', '10:00–11:00', '11:00–12:00']);
    const [, second, third] = w.of('X');
    const thirdKey = third!.engineKey;
    const before = { ...w.google };
    const writesBefore = w.writesTo.get(third!.id) ?? 0;
    w.notHere(second!, at('08:05'));
    await w.replan(at('08:05'));
    expect(w.writesTo.get(third!.id) ?? 0).toBe(writesBefore);
    expect(w.of('X').find((r) => r.id === third!.id)).toMatchObject({ engineKey: thirdKey, startsAt: new Date(at('11:00')) });
    expect(w.times('X')).toEqual(['09:00–10:00', '11:00–12:00', '12:00–13:00']);
    expect({ create: w.google.create - before.create, update: w.google.update - before.update, delete: w.google.delete - before.delete }).toEqual({ create: 1, update: 0, delete: 0 });
  });

  it('a HELD task (piece 1 Started and running): × on piece 2 re-plans its hour elsewhere at once; piece 3 untouched; nothing unscheduled', async () => {
    const w = world([task('X', 3)]);
    await w.replan(NOW);
    const [first, second, third] = w.of('X');
    Object.assign(first!, { pinned: true, startedAt: new Date(at('09:00')) }); // Start on time
    await w.replan(at('09:00'));
    const before = { ...w.google };
    const writesBefore = w.writesTo.get(third!.id) ?? 0;
    w.notHere(second!, at('09:05'));
    const r = await w.replan(at('09:05'));
    expect(w.times('X')).toEqual(['09:00–10:00*', '11:00–12:00', '12:00–13:00']);
    expect(w.writesTo.get(third!.id) ?? 0).toBe(writesBefore);
    expect(r.unscheduled).toEqual([]);
    expect({ create: w.google.create - before.create, update: w.google.update - before.update, delete: w.google.delete - before.delete }).toEqual({ create: 1, update: 0, delete: 0 });
    // Later replans keep it: the marker no longer counts once its replacement exists (no growth).
    await w.replan(at('09:30'));
    expect(w.times('X')).toEqual(['09:00–10:00*', '11:00–12:00', '12:00–13:00']);
  });

  it('a HELD task after a LATE Start (15 minutes freed): × keeps the budget, and the freed time still waits for the block to end', async () => {
    const w = world([task('X', 3)]);
    await w.replan(NOW);
    const [first, second] = w.of('X');
    Object.assign(first!, { pinned: true, startedAt: new Date(at('09:20')), startsAt: new Date(at('09:15')) }); // late Start: 09:15–10:00
    await w.replan(at('09:20'));
    expect(w.of('X').reduce((a, b) => a + b.endsAt.getTime() - b.startsAt.getTime(), 0)).toBe(45 * M + 2 * H);
    w.notHere(second!, at('09:25'));
    await w.replan(at('09:25'));
    await w.replan(at('09:30'));
    // Still 45 (the Started block) + 120 planned ahead: the freed 15 minutes are not planned while it runs.
    expect(w.of('X').reduce((a, b) => a + b.endsAt.getTime() - b.startsAt.getTime(), 0)).toBe(45 * M + 2 * H);
    await w.replan(at('10:00'));
    expect(w.of('X').reduce((a, b) => a + b.endsAt.getTime() - b.startsAt.getTime(), 0)).toBe(3 * H);
  });

  it('a HELD task whose removed hour finds no room before its deadline: reported unscheduled (and stays so on the next replan)', async () => {
    const w = world([task('X', 3, { dueBy: new Date(at('12:00')) })]);
    await w.replan(NOW);
    const xs = w.of('X');
    expect(w.times('X')).toEqual(['09:00–10:00', '10:00–11:00', '11:00–12:00']);
    Object.assign(xs[0]!, { pinned: true, startedAt: new Date(at('09:00')) });
    await w.replan(at('09:00'));
    w.notHere(xs[1]!, at('09:05'));
    const r = await w.replan(at('09:05'));
    expect(r.unscheduled).toEqual([expect.objectContaining({ sourceId: 'X', remainingMs: H })]);
    const again = await w.replan(at('09:10'));
    expect(again.unscheduled).toEqual([expect.objectContaining({ sourceId: 'X', remainingMs: H })]);
  });
});

describe('"not here" × the held budget: no leak (2026-12-05)', () => {
  const total = (w: ReturnType<typeof world>, id: string) => w.of(id).reduce((a, b) => a + b.endsAt.getTime() - b.startsAt.getTime(), 0);
  /** X 3 h in 1-hour gaps (B 10–11 and C 12–13 pinned), Fill short gaps on; X's first piece Started late (09:15–10:00). */
  async function lateStartInGaps() {
    const w = world([task('X', 3, { maxChunkMs: 2 * H }), task('B', 1, { priority: 0 }), task('C', 1, { priority: 0 })], settings({ fillShortGaps: true }));
    await w.store.create('u1', { taskId: 'B', pinned: true, startsAt: new Date(at('10:00')), endsAt: new Date(at('11:00')) });
    await w.store.create('u1', { taskId: 'C', pinned: true, startsAt: new Date(at('12:00')), endsAt: new Date(at('13:00')) });
    await w.replan(NOW);
    expect(w.times('X')).toEqual(['09:00–10:00', '11:00–12:00', '13:00–14:00']);
    const [first, second] = w.of('X');
    Object.assign(first!, { pinned: true, startedAt: new Date(at('09:20')), startsAt: new Date(at('09:15')) }); // late Start: 15 min freed
    await w.replan(at('09:20'));
    expect(total(w, 'X')).toBe(45 * M + 2 * H);
    return { w, second: second! };
  }

  it('the removed hour re-placed by GROWING an existing piece (no new row): the marker stops counting — the freed 15 minutes still wait for the block to end', async () => {
    const { w, second } = await lateStartInGaps();
    w.notHere(second, at('09:25'));
    await w.replan(at('09:25'));
    expect(w.times('X')).toEqual(['09:15–10:00*', '13:00–15:00']); // the hour joined the 13:00 piece
    for (const t of ['09:30', '09:35', '09:40']) {
      await w.replan(at(t));
      expect(total(w, 'X'), t).toBe(45 * M + 2 * H); // was 45 + 134 (the marker counted again)
    }
    await w.replan(at('10:00'));
    expect(total(w, 'X')).toBe(3 * H);
  });

  it('a marker counts only while it is still ahead: endsAt = now no longer counts, endsAt = now + 1 ms still does', async () => {
    // X 3 h, its first piece Started and running (09:00–10:00) → held; one piece planned ahead 11:00–12:00.
    // The 1-hour marker (created after every row) would add its hour while it counts.
    const blocks = [
      makeBlock({ id: 's', taskId: 'X', pinned: true, startedAt: new Date(at('09:00')), startsAt: new Date(at('09:00')), endsAt: new Date(at('10:00')), engineKey: 'task:X:0' }),
      makeBlock({ id: 'a', taskId: 'X', startsAt: new Date(at('11:00')), endsAt: new Date(at('12:00')), engineKey: 'task:X:2' }),
    ];
    const now = at('09:30');
    const budget = async (endsAt: number) => {
      const input = await assembleScheduleInput(repos({
        tasks: [task('X', 3)], blocks,
        markers: [marker({ taskId: 'X', engineKey: 'task:X:1', startsAt: new Date(endsAt - H), endsAt: new Date(endsAt), createdAt: new Date(at('09:05')) })],
      }), 'u1', now);
      return input.tasks.find((t) => t.id === 'X')!.durationMs;
    };
    expect(await budget(now)).toBe(H); // ended exactly now: only the hour planned ahead
    expect(await budget(now + 1)).toBe(2 * H); // still ahead by 1 ms: the removed hour too
  });

  it('KNOWN LIMIT — × on the replacement after a late Start: the first marker counts again, so the freed 15 minutes are planned while held; never more than the task\'s remaining time', async () => {
    // The replacement row is what retired the first marker; once it is removed too, nothing left
    // shows that the first hour was re-placed (closing this needs the removed row's createdAt on
    // the marker: a schema change, left to the owner — spec 2026-12-05-small-leftovers-design.md).
    const w = world([task('X', 3)]);
    await w.replan(NOW);
    const [first, second] = w.of('X');
    Object.assign(first!, { pinned: true, startedAt: new Date(at('09:20')), startsAt: new Date(at('09:15')) }); // late Start
    await w.replan(at('09:20'));
    w.notHere(second!, at('09:25'));
    await w.replan(at('09:25'));
    expect(total(w, 'X')).toBe(45 * M + 2 * H);
    const replacement = w.of('X').find((r) => r.createdAt.getTime() === at('09:25'))!;
    w.notHere(replacement, at('09:35'));
    for (const t of ['09:35', '09:40', '09:45']) {
      await w.replan(at(t));
      expect(total(w, 'X'), t).toBe(3 * H); // 45 + 135: the 15 freed minutes too, bounded by `remaining`
    }
  });
  it('KNOWN LIMIT — a grown piece removed with × brings the first marker back the same way (bounded by remaining)', async () => {
    const { w, second } = await lateStartInGaps();
    w.notHere(second, at('09:25'));
    await w.replan(at('09:25'));
    const grown = w.of('X').find((r) => r.startedAt == null)!;
    expect(w.times('X')).toEqual(['09:15–10:00*', '13:00–15:00']); // the hour joined the 13:00 piece (an update retired the marker)
    w.notHere(grown, at('09:35'));
    for (const t of ['09:35', '09:40']) {
      await w.replan(at(t));
      expect(total(w, 'X'), t).toBe(3 * H); // 45 + 135: the first marker counts again, so the 15 freed minutes too — bounded by remaining
    }
  });

  it('ACCEPTED LIMIT (owner, 2026-12-06) — any later write to a row of the task retires the marker: the removed hour then waits for the Started block to end, its warning hidden until then; both come back at the end', async () => {
    const w = world([task('X', 3, { dueBy: new Date(at('12:00')) })]);
    await w.replan(NOW);
    const [first, second, third] = w.of('X');
    Object.assign(first!, { pinned: true, startedAt: new Date(at('09:00')) });
    await w.replan(at('09:00'));
    w.notHere(second!, at('09:05'));
    expect((await w.replan(at('09:05'))).unscheduled).toEqual([expect.objectContaining({ sourceId: 'X', remainingMs: H })]);
    // A write unrelated to the hour (say, its Google ids stored) lands on the 3rd piece after the ×.
    await w.store.update('u1', third!.id, { googleEventId: 'g-3', googleCalendarId: 'auto' });
    const held = await w.replan(at('09:10'));
    expect(held.unscheduled).toEqual([]); // the warning is gone while the block runs …
    expect(total(w, 'X')).toBe(2 * H); // … and nothing more is planned: never above remaining
    const after = await w.replan(at('10:00')); // the Started block has ended: the hold is over
    expect(after.unscheduled).toEqual([expect.objectContaining({ sourceId: 'X', remainingMs: H })]);
  });
});

describe('"not here" × other rules (review 2026-11-30, item 4)', () => {
  it('a dated task on the closed edge day: its fallback windows see the cut too', async () => {
    // Horizon 2 days from Monday 16:00: Wednesday is the partial edge day, kept closed by a habit
    // whose preferred window (17:00–18:00) lies past the horizon end. A task due Thursday (after the
    // edge day, so kept off it) has no room before: the dated fallback plans it on Wednesday
    // morning (edgeUnclippedWindows) — and its marker 09:00–09:30 there must still be avoided.
    const now = at('16:00');
    const s = settings({ horizonDays: 2 });
    const due = task('X', 0.5, { dueBy: new Date(at('10:00', '2026-01-08')) });
    const evening = makeHabit({ id: 'h1', perPeriod: 1, eligibleDays: [3], chunkMs: 30 * M, preferredStartMinute: 1020, preferredEndMinute: 1080 });
    const busy = [makeBlock({ id: 'mon', taskId: 'B', pinned: true, startsAt: new Date(at('16:00')), endsAt: new Date(at('17:00')) }),
      makeBlock({ id: 'tue', taskId: 'B', pinned: true, startsAt: new Date(at('09:00', '2026-01-06')), endsAt: new Date(at('17:00', '2026-01-06')) })];
    const base = { tasks: [due], habits: [evening], blocks: busy, s };
    const without = await computeDesiredSchedule(repos(base), 'u1', now);
    expect(without.blocks.filter((b) => b.sourceId === 'X').map((b) => b.start)).toEqual([at('09:00', '2026-01-07')]);
    const r = await computeDesiredSchedule(repos({ ...base, markers: [marker({ taskId: 'X', startsAt: new Date(at('09:00', '2026-01-07')), endsAt: new Date(at('09:30', '2026-01-07')) })] }), 'u1', now);
    expect(r.blocks.filter((b) => b.sourceId === 'X').map((b) => b.start)).toEqual([at('09:30', '2026-01-07')]);
  });

  it('one habit\'s marker never affects another habit', async () => {
    const h = (id: string) => makeHabit({ id, title: id, perPeriod: 2, eligibleDays: [1, 2, 3, 4, 5], chunkMs: 30 * M });
    const r = await computeDesiredSchedule(repos({
      habits: [h('h1'), h('h2')], markers: [marker({ habitId: 'h1', startsAt: new Date(at('09:00')), endsAt: new Date(at('09:30')) })],
    }), 'u1', NOW);
    const daysOf = (id: string) => r.blocks.filter((b) => b.sourceId === id && b.start < at('00:00', '2026-01-12')).map((b) => new Date(b.start).toISOString().slice(0, 10));
    expect(daysOf('h1')).not.toContain('2026-01-05');
    expect(daysOf('h2')).toContain('2026-01-05');
  });

  it('the day a habit marker skips is the occurrence\'s START day (a 23:30–00:00 occurrence skips Monday, not Tuesday)', async () => {
    const late = makeHabit({ id: 'h1', perPeriod: 2, eligibleDays: [1, 2, 3, 4, 5], chunkMs: 30 * M, preferredStartMinute: 1410, preferredEndMinute: 1440 });
    const r = await computeDesiredSchedule(repos({
      habits: [late], markers: [marker({ habitId: 'h1', startsAt: new Date(at('23:30')), endsAt: new Date(at('00:00', '2026-01-06')) })],
    }), 'u1', NOW);
    const days = r.blocks.filter((b) => b.sourceId === 'h1' && b.start < at('00:00', '2026-01-12')).map((b) => new Date(b.start).toISOString().slice(0, 10));
    expect(days).not.toContain('2026-01-05');
    expect(days).toContain('2026-01-06');
  });
});
