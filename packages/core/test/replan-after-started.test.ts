/**
 * A task is held (hands-off) only while one of its Started blocks is running or still ahead
 * (`startedAt != null && endsAt > now`). While held, the engine gets no more than the task's
 * already-planned future pieces (`min(remaining, plannedAhead)`): pressing Start makes nothing
 * appear or disappear. Once no Started block of it is running or ahead, its remaining time
 * (duration − spent − pinned coverage) is planned again. Started rows never have their engine
 * key reissued (they are never moved by a replan).
 *
 * The harness replans exactly like planLocally (compute + apply) through a counting mirror,
 * over a block store that enforces the real unique (userId, engineKey) key — loudly.
 */
import { describe, it, expect } from 'vitest';
import type {
  ScheduledBlock as DbScheduledBlock, CreateScheduledBlockInput, UpdateScheduledBlockInput, Settings, Task,
} from '@notreclaim/db';
import { assembleScheduleInput } from '../src/assemble.js';
import { computeDesiredSchedule } from '../src/compute.js';
import { applyDesiredSchedule, planLocally, type ApplyCounts, type ScheduleMirror } from '../src/apply.js';
import { horizonEndMs } from '../src/time-windows.js';
import { computeSpentMs } from '../src/spent.js';
import { startBlockPatch, stopBlockEndMs } from '../src/block-timer.js';
import { fakeRepos, makeSettings, makeTask, makeBlock, makeCategory, makeHabit } from './fakes.js';

const at = (hhmm: string, day = '2026-01-05') => Date.parse(`${day}T${hhmm}:00.000Z`); // Monday 5 Jan 2026, UTC
const H = 3_600_000;
const M = 60_000;

function weekdaySettings(over: Partial<Settings> = {}): Settings {
  return makeSettings({
    workingHours: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 540, endMinute: 1020 })) as never,
    horizonDays: 7,
    ...over,
  });
}
const task = (id: string, hours: number, over: Partial<Task> = {}) =>
  makeTask({ id, title: id, durationMs: hours * H, minChunkMs: 30 * M, maxChunkMs: 60 * M, ...over });

function blockStore() {
  let rows: DbScheduledBlock[] = [];
  let n = 0;
  const assertKeyFree = (key: string | null | undefined, selfId: string | null) => {
    if (key != null && rows.some((r) => r.engineKey === key && r.id !== selfId)) {
      throw new Error(`unique (userId, engineKey) violated: ${key}`);
    }
  };
  return {
    rows: () => rows,
    listByUserInRange: async (_u: string, s: Date, e: Date) => rows.filter((b) => b.startsAt < e && b.endsAt > s),
    create: async (userId: string, data: CreateScheduledBlockInput) => {
      assertKeyFree(data.engineKey, null);
      const row = makeBlock({ id: `r${++n}`, userId, taskId: null, ...data });
      rows.push(row);
      return row;
    },
    update: async (_u: string, id: string, data: UpdateScheduledBlockInput) => {
      const row = rows.find((r) => r.id === id);
      if (!row) throw Object.assign(new Error(`ScheduledBlock ${id} not found`), { name: 'NotFoundError' });
      if ('engineKey' in data) assertKeyFree(data.engineKey, id);
      Object.assign(row, data);
      return row;
    },
    delete: async (_u: string, id: string) => { rows = rows.filter((r) => r.id !== id); },
  };
}

function countingMirror() {
  const calls = { create: 0, update: 0, delete: 0 };
  let ev = 0;
  const mirror: ScheduleMirror = {
    create: async () => { calls.create++; return { googleEventId: `g${++ev}`, googleCalendarId: 'auto' }; },
    update: async () => { calls.update++; return undefined; },
    delete: async () => { calls.delete++; },
  };
  return { calls, mirror };
}

function world(tasks: Task[], over: Partial<Settings> = {}) {
  const settings = weekdaySettings(over);
  const store = blockStore();
  const google = countingMirror();
  const repos = () => ({
    ...fakeRepos({ settings, tasks }),
    scheduledBlocks: { listByUserInRange: store.listByUserInRange },
  });
  /** One replan at `now`: its DB counts and its Google writes. */
  const replan = async (now: number): Promise<ApplyCounts & { google: { create: number; update: number; delete: number } }> => {
    const before = { ...google.calls };
    const desired = await computeDesiredSchedule(repos(), 'u1', now);
    const counts = await applyDesiredSchedule(store, 'u1', desired, {
      now, horizonEnd: horizonEndMs(now, settings.horizonDays), mirror: google.mirror,
      requireStartToTrack: settings.requireStartToTrack, requireStartSince: settings.requireStartSince,
    });
    expect(counts).not.toHaveProperty('createFailed');
    expect(counts).not.toHaveProperty('updateFailed');
    expect(counts).not.toHaveProperty('deleteFailed');
    return {
      ...counts,
      google: { create: google.calls.create - before.create, update: google.calls.update - before.update, delete: google.calls.delete - before.delete },
    };
  };
  const preview = (now: number) => computeDesiredSchedule(repos(), 'u1', now);
  const rowsOf = (taskId: string) => store.rows()
    .filter((r) => r.taskId === taskId)
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  /** "HH:MM–HH:MM" per row (with a * for a Started one), sorted by start. */
  const times = (taskId: string) => rowsOf(taskId).map((r) => {
    const hm = (d: Date) => d.toISOString().slice(11, 16);
    const day = r.startsAt.toISOString().slice(0, 10) === '2026-01-05' ? '' : `${r.startsAt.toISOString().slice(5, 10)} `;
    return `${day}${hm(r.startsAt)}–${hm(r.endsAt)}${r.startedAt ? '*' : ''}`;
  });
  const minutes = (taskId: string) => rowsOf(taskId).reduce((a, r) => a + r.endsAt.getTime() - r.startsAt.getTime(), 0) / M;
  const spentMin = (taskId: string, now: number) => computeSpentMs(taskId, store.rows(), settings.requireStartToTrack, now) / M;
  /** POST /schedule/:id/start's own write (the route's ending of OTHER blocks is done by the test where it matters). */
  const start = (taskId: string, nth: number, now: number) => {
    const r = rowsOf(taskId)[nth]!;
    Object.assign(r, startBlockPatch(r.startsAt.getTime(), r.endsAt.getTime(), now));
    return r;
  };
  /** POST /schedule/:id/stop's write. */
  const stop = (r: DbScheduledBlock, now: number) =>
    Object.assign(r, { endsAt: new Date(stopBlockEndMs(r.startsAt.getTime(), r.endsAt.getTime(), now)), pinned: true });
  const snapshot = () => store.rows().map((r) => `${r.id}:${r.taskId}:${r.startsAt.getTime()}-${r.endsAt.getTime()}:${r.engineKey}`).sort();
  return { settings, store, replan, preview, rowsOf, times, minutes, spentMin, start, stop, snapshot };
}

const noWrites = { created: 0, updated: 0, deleted: 0, google: { create: 0, update: 0, delete: 0 } };

describe('assemble: which tasks are held, and how much the engine gets', () => {
  const NOW = Date.parse('2026-01-05T12:00:00.000Z'); // Monday noon UTC
  const repos = (blocks: DbScheduledBlock[], over: Partial<Settings> = {}, t: Task = makeTask({ id: 't1', durationMs: 2 * H, minChunkMs: 30 * M, maxChunkMs: H })) => fakeRepos({
    settings: makeSettings({ workingHours: [{ weekday: 1, startMinute: 0, endMinute: 1440 }] as never, ...over }),
    categories: [makeCategory()],
    tasks: [t],
    blocks,
  });
  const startedBlock = (startsAt: string, endsAt: string, over: Partial<DbScheduledBlock> = {}) => makeBlock({
    id: 's', taskId: 't1', pinned: true, engineKey: 'task:t1:0',
    startsAt: new Date(`2026-01-05T${startsAt}:00.000Z`), endsAt: new Date(`2026-01-05T${endsAt}:00.000Z`),
    startedAt: new Date(`2026-01-05T${startsAt}:00.000Z`), ...over,
  });

  for (const requireStartToTrack of [false, true]) {
    const mode = requireStartToTrack ? 'manual' : 'automatic';

    it(`${mode}: a task whose Started block has ENDED is planned again: duration − spent`, async () => {
      const input = await assembleScheduleInput(repos([startedBlock('10:00', '10:30')], { requireStartToTrack }), 'u1', NOW);
      expect(input.tasks.find((t) => t.id === 't1')!.durationMs).toBe(90 * M);
    });

    it(`${mode}: boundary — a Started block ending exactly at now is not running: the task is planned, the block counts as spent`, async () => {
      const input = await assembleScheduleInput(repos([startedBlock('11:30', '12:00')], { requireStartToTrack }), 'u1', NOW);
      expect(input.tasks.find((t) => t.id === 't1')!.durationMs).toBe(90 * M);
      expect(input.pinnedBlocks).toEqual([]);
    });

    it(`${mode}: while a Started block runs, the engine gets no more than the pieces already planned ahead`, async () => {
      // Late Start: 11:45–12:30 covers 45 of 120 minutes, so 75 remain; 60 are planned ahead.
      const planned = makeBlock({
        id: 'p1', taskId: 't1', pinned: false, engineKey: 'task:t1:1',
        startsAt: new Date('2026-01-05T12:40:00.000Z'), endsAt: new Date('2026-01-05T13:40:00.000Z'),
      });
      const input = await assembleScheduleInput(repos([startedBlock('11:45', '12:30'), planned], { requireStartToTrack }), 'u1', NOW);
      expect(input.tasks.find((t) => t.id === 't1')).toMatchObject({ durationMs: 60 * M, firstChunkIndex: 1 });
    });

    it(`${mode}: a Started block still ahead (dragged to tomorrow) holds the task too`, async () => {
      const tomorrow = startedBlock('09:00', '09:30', {
        startsAt: new Date('2026-01-06T09:00:00.000Z'), endsAt: new Date('2026-01-06T09:30:00.000Z'),
        startedAt: new Date('2026-01-05T11:00:00.000Z'),
      });
      const input = await assembleScheduleInput(repos([tomorrow], { requireStartToTrack }), 'u1', NOW);
      expect(input.tasks.find((t) => t.id === 't1')).toBeUndefined(); // held, nothing planned ahead
    });
  }

  it('a pinned Started block beyond the horizon (read separately, range-honouring repo) holds the task and covers its length', async () => {
    const far = startedBlock('09:00', '10:00', {
      startsAt: new Date('2026-01-09T09:00:00.000Z'), endsAt: new Date('2026-01-09T10:00:00.000Z'),
      startedAt: new Date('2026-01-05T11:00:00.000Z'), engineKey: 'task:t1:0',
    });
    const planned = makeBlock({
      id: 'p1', taskId: 't1', pinned: false, engineKey: 'task:t1:1',
      startsAt: new Date('2026-01-05T13:00:00.000Z'), endsAt: new Date('2026-01-05T14:00:00.000Z'),
    });
    const rows = [far, planned];
    const base = repos(rows, { horizonDays: 1 });
    const input = await assembleScheduleInput({
      ...base,
      scheduledBlocks: { listByUserInRange: async (_u, s, e) => rows.filter((b) => b.startsAt < e && b.endsAt > s) },
    }, 'u1', NOW);
    // 120 − 60 (the far Started hour) = 60 remain; held, 60 planned ahead → 60, numbered past its key.
    expect(input.tasks.find((t) => t.id === 't1')).toMatchObject({ durationMs: 60 * M, firstChunkIndex: 1 });
    expect(input.pinnedBlocks).toEqual([]); // beyond the horizon: coverage only, never echoed to the engine
  });

  it.each<[number, number[], number, string]>([
    // [far Started minutes, planned-ahead rows (minutes), expected engine minutes, what it proves]
    [30, [60], 60, 'it HOLDS the task: capped to the 60 planned ahead (not 120 − 30 = 90)'],
    [60, [60, 30], 60, 'it COVERS its length: 120 − 60 = 60 (not the 90 planned ahead)'],
  ])('beyond the horizon, %i Started minutes with %j planned ahead → %i: %s', async (farMin, aheadMin, expected) => {
    const far = startedBlock('09:00', '09:00', {
      startsAt: new Date('2026-01-09T09:00:00.000Z'), endsAt: new Date(Date.parse('2026-01-09T09:00:00.000Z') + farMin * M),
      startedAt: new Date('2026-01-05T11:00:00.000Z'), engineKey: null,
    });
    const ahead = aheadMin.map((m, i) => makeBlock({
      id: `p${i}`, taskId: 't1', pinned: false, engineKey: `task:t1:${i}`,
      startsAt: new Date(Date.parse('2026-01-05T13:00:00.000Z') + i * 2 * H), endsAt: new Date(Date.parse('2026-01-05T13:00:00.000Z') + i * 2 * H + m * M),
    }));
    const rows = [far, ...ahead];
    const input = await assembleScheduleInput({
      ...repos(rows, { horizonDays: 1 }),
      scheduledBlocks: { listByUserInRange: async (_u, s, e) => rows.filter((b) => b.startsAt < e && b.endsAt > s) },
    }, 'u1', NOW);
    expect(input.tasks.find((t) => t.id === 't1')!.durationMs).toBe(expected * M);
  });

  it('an UN-pinned Started block beyond the horizon holds the task AND covers its length (a Started block counts as pinned)', async () => {
    const far = startedBlock('09:00', '09:00', {
      pinned: false, engineKey: null,
      startsAt: new Date('2026-01-09T09:00:00.000Z'), endsAt: new Date('2026-01-09T10:00:00.000Z'),
      startedAt: new Date('2026-01-05T11:00:00.000Z'),
    });
    const ahead = [60, 30].map((m, i) => makeBlock({
      id: `p${i}`, taskId: 't1', pinned: false, engineKey: `task:t1:${i}`,
      startsAt: new Date(Date.parse('2026-01-05T13:00:00.000Z') + i * 2 * H), endsAt: new Date(Date.parse('2026-01-05T13:00:00.000Z') + i * 2 * H + m * M),
    }));
    const rows = [far, ...ahead];
    const input = await assembleScheduleInput({
      ...repos(rows, { horizonDays: 1 }),
      scheduledBlocks: { listByUserInRange: async (_u, s, e) => rows.filter((b) => b.startsAt < e && b.endsAt > s) },
    }, 'u1', NOW);
    // Treated as pinned (decision 2026-11-30): it covers its hour, 120 − 60 = 60 (was 90: no coverage).
    expect(input.tasks.find((t) => t.id === 't1')!.durationMs).toBe(60 * M);
  });

  it('held task + a hand-placed (pinned, never Started) block ahead: the engine gets nothing extra for it', async () => {
    // Started 11:45–12:30 running (45), hand-placed 13:00–13:30 (30): 120 − 75 = 45 remain, nothing planned ahead.
    const hand = makeBlock({
      id: 'h', taskId: 't1', pinned: true, engineKey: null,
      startsAt: new Date('2026-01-05T13:00:00.000Z'), endsAt: new Date('2026-01-05T13:30:00.000Z'),
    });
    const input = await assembleScheduleInput(repos([startedBlock('11:45', '12:30'), hand]), 'u1', NOW);
    expect(input.tasks.find((t) => t.id === 't1')).toBeUndefined();
  });

  it('manual: an un-started piece of the task that has begun (it slides in manual) counts as planned ahead', async () => {
    const sliding = makeBlock({
      id: 'p1', taskId: 't1', pinned: false, engineKey: 'task:t1:1',
      startsAt: new Date('2026-01-05T11:50:00.000Z'), endsAt: new Date('2026-01-05T12:20:00.000Z'),
    });
    const input = await assembleScheduleInput(repos([startedBlock('11:45', '12:30'), sliding], { requireStartToTrack: true }), 'u1', NOW);
    expect(input.tasks.find((t) => t.id === 't1')!.durationMs).toBe(30 * M);
  });

  it('automatic: a frozen (begun, never Started) piece is coverage, never planned ahead (no double count)', async () => {
    const frozen = makeBlock({
      id: 'f', taskId: 't1', pinned: false, engineKey: 'task:t1:1',
      startsAt: new Date('2026-01-05T11:50:00.000Z'), endsAt: new Date('2026-01-05T12:20:00.000Z'),
    });
    // Started 13:00–13:30 ahead + frozen 30 running: 60 remain, none planned ahead → nothing reaches the engine.
    const input = await assembleScheduleInput(repos([startedBlock('13:00', '13:30'), frozen]), 'u1', NOW);
    expect(input.tasks.find((t) => t.id === 't1')).toBeUndefined();
  });

  it('pieces never take a key a Started row holds: numbered after it (running or ended)', async () => {
    // 90 minutes left → at most 2 pieces, :0 and :1; the ended Started row holds :1.
    const ended = startedBlock('10:00', '10:30', { engineKey: 'task:t1:1' });
    const input = await assembleScheduleInput(repos([ended]), 'u1', NOW);
    expect(input.tasks.find((t) => t.id === 't1')).toMatchObject({ durationMs: 90 * M, firstChunkIndex: 2 });
    const running = startedBlock('11:45', '12:30', { engineKey: 'task:t1:0' });
    const planned = makeBlock({
      id: 'p1', taskId: 't1', pinned: false, engineKey: 'task:t1:1',
      startsAt: new Date('2026-01-05T12:40:00.000Z'), endsAt: new Date('2026-01-05T13:40:00.000Z'),
    });
    const held = await assembleScheduleInput(repos([running, planned]), 'u1', NOW);
    expect(held.tasks.find((t) => t.id === 't1')).toMatchObject({ durationMs: 60 * M, firstChunkIndex: 1 });
  });

  it('a Started row holding a LATER key than the pieces to place does not renumber them', async () => {
    // Piece :0 done (frozen), Started :2 ended, 60 minutes left → one piece, :1 (free).
    const done = makeBlock({
      id: 'd', taskId: 't1', pinned: false, engineKey: 'task:t1:0',
      startsAt: new Date('2026-01-05T09:00:00.000Z'), endsAt: new Date('2026-01-05T09:30:00.000Z'),
    });
    const input = await assembleScheduleInput(repos([done, startedBlock('10:00', '10:30', { engineKey: 'task:t1:2' })]), 'u1', NOW);
    expect(input.tasks.find((t) => t.id === 't1')).toMatchObject({ durationMs: 60 * M, firstChunkIndex: 1 });
  });

  it('unscheduled: a held task is not reported for time it does not plan; once not held, a late remainder is', async () => {
    const pastDue = makeTask({ id: 't1', durationMs: 2 * H, minChunkMs: 30 * M, maxChunkMs: H, dueBy: new Date('2026-01-05T11:00:00.000Z') });
    const held = await computeDesiredSchedule(repos([startedBlock('11:45', '12:30')], {}, pastDue), 'u1', NOW);
    expect(held.unscheduled).toEqual([]);
    const free = await computeDesiredSchedule(repos([startedBlock('11:00', '11:45')], {}, pastDue), 'u1', NOW);
    expect(free.unscheduled).toEqual([expect.objectContaining({ sourceId: 't1', remainingMs: 75 * M })]);
  });
});

describe('timelines: pressing Start changes nothing for the Started task; its rest returns once the block is over', () => {
  for (const requireStartToTrack of [false, true]) {
    const mode = requireStartToTrack ? 'manual' : 'automatic';

    it(`${mode}: 1 h task, Started 09:00, Stopped 09:15 → the other 45 minutes are planned at Stop's replan`, async () => {
      const w = world([task('X', 1)], { requireStartToTrack, taskBufferMs: 10 * M });
      await w.replan(at('08:00'));
      const r = w.start('X', 0, at('09:00'));
      expect(await w.replan(at('09:00'))).toMatchObject(noWrites);
      w.stop(r, at('09:15'));
      await w.replan(at('09:15'));
      // Automatic: after the 10-minute trailing buffer; manual: no trailing buffer, the rest sits at now and slides.
      expect(w.times('X')).toEqual(['09:00–09:15*', requireStartToTrack ? '09:15–10:00' : '09:25–10:10']);
      expect(w.spentMin('X', at('09:15'))).toBe(15); // tracked == wall time at the Stop
      expect(w.rowsOf('X')[0]).toMatchObject({ engineKey: 'task:X:0' }); // the Started row keeps its key
    });

    it(`${mode}: 2 h task, on-time Start on the first part → no row created, deleted or moved and no Google write at the press; the next part follows`, async () => {
      const w = world([task('X', 2)], { requireStartToTrack, taskBufferMs: 10 * M });
      await w.replan(at('08:00'));
      expect(w.times('X')).toEqual(['09:00–10:00', '10:10–11:10']);
      const before = w.snapshot();
      w.start('X', 0, at('09:00'));
      expect(await w.replan(at('09:00'))).toMatchObject(noWrites);
      expect(w.snapshot()).toEqual(before);
      expect(w.times('X')).toEqual(['09:00–10:00*', '10:10–11:10']); // before the change: the 10:10 part was swept
    });

    it(`${mode}: late Start (09:20 → 09:15–10:00) on a 2-part task → nothing at the press; at 10:00 the freed 15 minutes join the rest`, async () => {
      const w = world([task('X', 2)], { requireStartToTrack, taskBufferMs: 10 * M });
      await w.replan(at('08:00'));
      w.start('X', 0, at('09:20'));
      expect(await w.replan(at('09:20'))).toMatchObject(noWrites);
      expect(await w.replan(at('09:40'))).toMatchObject(noWrites);
      expect(w.times('X')).toEqual(['09:15–10:00*', '10:10–11:10']);
      await w.replan(at('10:00'));
      expect(w.spentMin('X', at('10:00'))).toBe(45); // tracked == wall time
      expect(w.minutes('X')).toBe(45 + 75); // the whole duration is on the calendar again
      // Automatic: after the 10-minute trailing buffer; manual has none.
      const earliest = requireStartToTrack ? at('10:00') : at('10:10');
      expect(w.rowsOf('X').filter((r) => r.startedAt == null).every((r) => r.startsAt.getTime() >= earliest)).toBe(true);
    });

    it(`${mode}: Started 09:00, Stopped 09:05 (the 15-minute floor ends it at 09:15, still ahead) → nothing at Stop's replan; the rest at the first replan from 09:15`, async () => {
      const w = world([task('X', 1), task('Y', 1)], { requireStartToTrack });
      await w.replan(at('08:00'));
      const r = w.start('X', 0, at('09:00'));
      await w.replan(at('09:00'));
      w.stop(r, at('09:05'));
      await w.replan(at('09:05'));
      expect(w.times('X')).toEqual(['09:00–09:15*']);
      await w.replan(at('09:15')); // exactly at the end: no longer held
      expect(w.minutes('X')).toBe(60);
      expect(w.rowsOf('X')[1]!.startsAt.getTime()).toBeGreaterThanOrEqual(at('09:15'));
      expect(w.spentMin('X', at('09:15'))).toBe(15);
    });
  }

  it('automatic: early Start (08:30 on the 10:10 part) → no row of the Started task created or deleted, no Google insert/delete', async () => {
    const w = world([task('Y', 1, { priority: 0 }), task('X', 2)], { taskBufferMs: 10 * M });
    await w.replan(at('08:00'));
    expect(w.times('X')).toEqual(['10:10–11:10', '11:20–12:20']);
    w.start('X', 0, at('08:30'));
    const res = await w.replan(at('08:30'));
    expect(res).toMatchObject({ created: 0, deleted: 0, google: { create: 0, delete: 0 } });
    // The other part stays (re-flowed earlier into the time the move opened, like any replan); Y moves off the Started block.
    expect(w.times('X')).toEqual(['08:30–09:30*', '10:50–11:50']);
  });

  it('automatic: a Start that pulls the start back to the quarter hour LENGTHENS the block, so the later part shrinks at the press (nothing created or deleted)', async () => {
    const w = world([task('X', 2)], { taskBufferMs: 15 * M });
    // Off-grid parts, as after a meeting moved: 09:05–10:05 and 10:20–11:20.
    w.store.rows().push(
      // Already on the calendar (mirrored), so the counting mirror sees only what this press causes.
      makeBlock({ id: 'a', taskId: 'X', title: 'X', engineKey: 'task:X:0', startsAt: new Date(at('09:05')), endsAt: new Date(at('10:05')), googleEventId: 'g-a', googleCalendarId: 'auto' }),
      makeBlock({ id: 'b', taskId: 'X', title: 'X', engineKey: 'task:X:1', startsAt: new Date(at('10:20')), endsAt: new Date(at('11:20')), googleEventId: 'g-b', googleCalendarId: 'auto' }),
    );
    w.start('X', 0, at('09:06')); // round15(09:06) = 09:00: begun branch keeps the end → 09:00–10:05 (65 minutes)
    const res = await w.replan(at('09:06'));
    expect(res).toMatchObject({ created: 0, deleted: 0, google: { create: 0, delete: 0 } });
    expect(w.times('X')).toEqual(['09:00–10:05*', '10:20–11:15']); // 120 − 65 = 55 left for the later part
  });

  it('automatic: Start on a later part (the second of three, the first done) → no write at the press; the rest keeps its key', async () => {
    const w = world([task('X', 3)], { taskBufferMs: 10 * M });
    await w.replan(at('08:00'));
    expect(await w.replan(at('10:05'))).toMatchObject(noWrites);
    w.start('X', 1, at('10:10'));
    expect(await w.replan(at('10:10'))).toMatchObject(noWrites);
    expect(w.rowsOf('X').map((r) => r.engineKey)).toEqual(['task:X:0', 'task:X:1', 'task:X:2']);
    await w.replan(at('11:10'));
    expect(w.minutes('X')).toBe(180);
    expect(w.spentMin('X', at('11:10'))).toBe(115); // 09:00–10:00 + 10:15–11:10 (Start snapped 10:10 to 10:15)
  });

  it('automatic: "Start next" X → Y at 09:30 (X ends at the hand-over) → X\'s other 30 minutes are planned after Y', async () => {
    const w = world([task('X', 1), task('Y', 1)]);
    await w.replan(at('08:00'));
    const x = w.start('X', 0, at('09:00'));
    await w.replan(at('09:00'));
    const y = w.rowsOf('Y')[0]!;
    const patch = startBlockPatch(y.startsAt.getTime(), y.endsAt.getTime(), at('09:30'));
    Object.assign(x, { endsAt: patch.startsAt!, pinned: true }); // the route's Stop-like write on X
    Object.assign(y, patch);
    await w.replan(at('09:30'));
    expect(w.times('X')).toEqual(['09:00–09:30*', '10:30–11:00']);
    expect(w.times('Y')).toEqual(['09:30–10:30*']);
    await w.replan(at('11:00'));
    expect(w.spentMin('X', at('11:00')) + w.spentMin('Y', at('11:00'))).toBe(120);
  });

  it('a Started block removed ("Remove X\'s block") on a task Started before → its whole rest is planned again', async () => {
    const w = world([task('X', 1)]);
    // Started yesterday-like: an ended Started row of 15 minutes this morning.
    w.store.rows().push(makeBlock({
      id: 'old', taskId: 'X', pinned: true, engineKey: null, startedAt: new Date(at('08:00')),
      startsAt: new Date(at('08:00')), endsAt: new Date(at('08:15')),
    }));
    await w.replan(at('09:02'));
    expect(w.minutes('X')).toBe(60);
    expect(w.rowsOf('X')[1]!.startsAt.getTime()).toBeGreaterThanOrEqual(at('09:02'));
  });

  it('manual: an UNPINNED ended Started block is never moved by the replan that plans the rest (its key is never reissued)', async () => {
    // Local user: Started 09:00, the block runs to 10:00 with no replan in between, then the user Unpins the ended tile.
    const w = world([task('X', 2)], { requireStartToTrack: true });
    await w.replan(at('08:00'));
    const r = w.start('X', 0, at('09:00'));
    await w.replan(at('09:00'));
    Object.assign(r, { pinned: false });
    await w.replan(at('10:05'));
    expect(w.rowsOf('X')[0]).toMatchObject({ id: r.id, startsAt: new Date(at('09:00')), endsAt: new Date(at('10:00')), startedAt: new Date(at('09:00')) });
    expect(w.spentMin('X', at('10:05'))).toBe(60);
    expect(w.minutes('X')).toBe(120);
  });

  for (const requireStartToTrack of [false, true]) {
    it(`${requireStartToTrack ? 'manual' : 'automatic'}: a Started block dragged BEYOND the horizon still holds its task and covers its time (nothing planned twice)`, async () => {
      // Horizon 1 day; the Started hour is dragged to Thursday (day 4).
      const w = world([task('X', 1)], { requireStartToTrack, horizonDays: 1 });
      await w.replan(at('08:00'));
      const r = w.start('X', 0, at('08:30'));
      await w.replan(at('08:30'));
      Object.assign(r, { startsAt: new Date(at('09:00', '2026-01-08')), endsAt: new Date(at('10:00', '2026-01-08')) });
      await w.replan(at('08:35'));
      expect(w.times('X')).toEqual(['01-08 09:00–10:00*']); // was: another hour planned today (120 for a 60-minute task)
      expect(w.minutes('X')).toBe(60);
    });
  }

  it('through planLocally: a Started block beyond the horizon — the task gets nothing more planned today', async () => {
    const settings = weekdaySettings({ horizonDays: 1 });
    const store = blockStore();
    store.rows().push(makeBlock({
      id: 'far', taskId: 'X', pinned: true, engineKey: 'task:X:0', startedAt: new Date(at('08:30')),
      startsAt: new Date(at('09:00', '2026-01-08')), endsAt: new Date(at('10:00', '2026-01-08')),
    }));
    const repos = { ...fakeRepos({ settings, tasks: [task('X', 1)] }), scheduledBlocks: { listByUserInRange: store.listByUserInRange } };
    const counts = await planLocally(repos, store, 'u1', at('08:35'));
    expect(counts).toMatchObject({ created: 0, deleted: 0 });
    expect(store.rows().map((r) => r.id)).toEqual(['far']);
  });

  for (const requireStartToTrack of [true, false]) {
    it(`${requireStartToTrack ? 'manual' : 'automatic'}: an UN-pinned Started block still running is treated as pinned — kept, busy, coverage; steady state writes nothing (decision 2026-11-30; it used to be swept)`, async () => {
      const w = world([task('X', 2), task('Y', 1)], { requireStartToTrack });
      await w.replan(at('08:00'));
      const r = w.start('X', 0, at('09:00'));
      await w.replan(at('09:00'));
      Object.assign(r, { pinned: false }); // a row left un-pinned by the old Unpin button
      await w.replan(at('09:10'));
      expect(w.rowsOf('X')[0]).toMatchObject({ id: r.id, startsAt: new Date(at('09:00')), endsAt: new Date(at('10:00')), startedAt: new Date(at('09:00')) });
      expect(w.minutes('X')).toBe(120); // coverage: the other hour stays planned, nothing planned twice
      // Busy: nothing else is placed over it.
      expect(w.store.rows().filter((b) => b.id !== r.id && b.startsAt.getTime() < at('10:00') && b.endsAt.getTime() > at('09:10'))).toEqual([]);
      expect(await w.replan(at('09:15'))).toMatchObject(noWrites);
      await w.replan(at('10:05'));
      expect(w.spentMin('X', at('10:05'))).toBe(60);
    });
  }

  it('automatic: an UN-pinned Started block still AHEAD (dragged to later today) is kept, busy and coverage', async () => {
    const w = world([task('X', 1)]);
    await w.replan(at('08:00'));
    const r = w.start('X', 0, at('08:30')); // early Start → 08:30–09:30
    await w.replan(at('08:30'));
    Object.assign(r, { pinned: false, startsAt: new Date(at('14:00')), endsAt: new Date(at('15:00')) });
    await w.replan(at('08:35'));
    expect(w.times('X')).toEqual(['14:00–15:00*']);
  });
});

describe('Started tiles × the habit and edge rules merged from main (integration, 2026-11-30)', () => {
  it('a deleted PAST habit occurrence no longer counts toward its week: the next replan plans one again (1 per week, done Monday)', async () => {
    // Wednesday noon; the weekly habit already happened Monday 09:00. Deleting that past block ("×")
    // makes the week come up short again, so the next replan places one (consistent with main's
    // "an occurrence that happened counts, a deleted past one no longer does").
    const NOW = at('12:00', '2026-01-07');
    const settings = weekdaySettings({ horizonDays: 7 });
    const habit = makeHabit({ perPeriod: 1, eligibleDays: [1, 2, 3, 4, 5], chunkMs: 30 * M });
    const done = makeBlock({ id: 'mon', taskId: null, habitId: 'h1', engineKey: 'habit:h1:x', startsAt: new Date(at('09:00')), endsAt: new Date(at('09:30')) });
    const planned = async (rows: DbScheduledBlock[]) => (await computeDesiredSchedule({
      ...fakeRepos({ settings, habits: [habit] }), scheduledBlocks: { listByUserInRange: async () => rows },
    }, 'u1', NOW)).blocks.filter((b) => b.sourceType === 'habit' && b.start >= NOW && b.start < at('00:00', '2026-01-12')); // this week
    expect(await planned([done])).toEqual([]);
    expect(await planned([])).toHaveLength(1);
  });

  it('isPinnedRow on a habit row is its pinned flag: only Start sets startedAt, and Start refuses non-task blocks', () => {
    // (Started tiles never reach habit code: the habit rules reading the raw flag stay exact.)
    const habitRow = makeBlock({ taskId: null, habitId: 'h1', pinned: false, startedAt: null });
    expect([habitRow, { ...habitRow, pinned: true }].map((b) => b.pinned || b.startedAt != null)).toEqual([false, true]);
  });

  it('automatic, "Fill short gaps" on: Start keeping a running piece\'s start changes nothing for the plan (no write)', async () => {
    const w = world([task('X', 2), task('Y', 1)], { fillShortGaps: true, taskBufferMs: 10 * M });
    await w.replan(at('08:00'));
    const r = w.rowsOf('X')[0]!;
    Object.assign(r, startBlockPatch(r.startsAt.getTime(), r.endsAt.getTime(), at('09:20'), [], undefined, true));
    expect(r.startsAt).toEqual(new Date(at('09:00')));
    expect(await w.replan(at('09:20'))).toMatchObject(noWrites);
  });
});
