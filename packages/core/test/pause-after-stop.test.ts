/**
 * Pause after Stop (owner decision 2026-12-05): Stop on a running block sets the task's
 * `pausedUntil` = ceil5(max(press, new end)) + 30 min, and no new piece of that task is planned
 * before it (a clip beside the "schedule after" one in assemble). Only the stopped task waits;
 * other tasks may use the freed time. Start on any piece of the task, or Resume, clears it. A
 * dated task made late by the pause waits anyway and is reported unscheduled.
 *
 * The harness replans exactly like planLocally (compute + apply) through a counting mirror, over
 * a block store that enforces the real unique (userId, engineKey) key (as replan-after-started).
 */
import { describe, it, expect } from 'vitest';
import type {
  ScheduledBlock as DbScheduledBlock, CreateScheduledBlockInput, UpdateScheduledBlockInput, Settings, Task,
} from '@notreclaim/db';
import { assembleScheduleInput } from '../src/assemble.js';
import { computeDesiredSchedule } from '../src/compute.js';
import { applyDesiredSchedule, type ApplyCounts, type ScheduleMirror } from '../src/apply.js';
import { horizonEndMs } from '../src/time-windows.js';
import { computeSpentMs } from '../src/spent.js';
import {
  isStoppable, resumesStopped, startBlockPatch, stopBlockEndMs, stopPauseFor, stopPauseUntilMs, STOP_PAUSE_MS,
} from '../src/block-timer.js';
import { fakeRepos, makeSettings, makeTask, makeBlock, makeCategory } from './fakes.js';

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
  const taskOf = (taskId: string) => tasks.find((t) => t.id === taskId)!;
  const rowsOf = (taskId: string) => store.rows()
    .filter((r) => r.taskId === taskId)
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  /** "HH:MM–HH:MM" per row (with a * for a Started one), sorted by start. */
  const times = (taskId: string) => rowsOf(taskId).map((r) => {
    const hm = (d: Date) => d.toISOString().slice(11, 16);
    return `${hm(r.startsAt)}–${hm(r.endsAt)}${r.startedAt ? '*' : ''}`;
  });
  const minutes = (taskId: string) => rowsOf(taskId).reduce((a, r) => a + r.endsAt.getTime() - r.startsAt.getTime(), 0) / M;
  const spentMin = (taskId: string, now: number) => computeSpentMs(taskId, store.rows(), settings.requireStartToTrack, now) / M;
  /** POST /schedule/:id/start's own write, plus its clearing of the task's pause. */
  const start = (taskId: string, nth: number, now: number) => {
    const r = rowsOf(taskId)[nth]!;
    Object.assign(r, startBlockPatch(r.startsAt.getTime(), r.endsAt.getTime(), now));
    taskOf(taskId).pausedUntil = null;
    return r;
  };
  /** POST /schedule/:id/stop's writes: the block's new end, and the task's pause (stopPauseFor). */
  const stop = (r: DbScheduledBlock, now: number) => {
    expect(isStoppable(r, now, settings.requireStartToTrack)).toBe(true);
    const end = stopBlockEndMs(r.startsAt.getTime(), r.endsAt.getTime(), now);
    const t = taskOf(r.taskId!);
    const { untilMs, toPlanMs } = stopPauseFor({
      task: t, stopped: r, newEndMs: end, blocks: store.rows(), requireStartToTrack: settings.requireStartToTrack, now,
      horizonEndMs: horizonEndMs(now, settings.horizonDays),
    });
    Object.assign(r, { endsAt: new Date(end), pinned: true });
    if (untilMs != null) t.pausedUntil = new Date(untilMs);
    else if (toPlanMs <= 0) t.pausedUntil = null;
    return r;
  };
  /** Un-started rows of the task (what the replan places). */
  const planned = (taskId: string) => rowsOf(taskId).filter((r) => r.startedAt == null);
  return { settings, store, replan, preview, taskOf, rowsOf, times, minutes, spentMin, start, stop, planned };
}

const noWrites = { created: 0, updated: 0, deleted: 0, google: { create: 0, update: 0, delete: 0 } };

describe('stopPauseUntilMs and isStoppable', () => {
  it('counts 30 minutes from the later of the press and the new end, rounded up to 5 minutes', () => {
    expect(STOP_PAUSE_MS).toBe(30 * M);
    expect(stopPauseUntilMs(at('09:15'), at('09:15'))).toBe(at('09:45'));
    // Stop at 09:20 ends the block at 09:15 (nearest quarter): counted from the press.
    expect(stopPauseUntilMs(at('09:20'), at('09:15'))).toBe(at('09:50'));
    // Stop at 09:05 leaves the end at 09:15 (15-minute floor): counted from the end.
    expect(stopPauseUntilMs(at('09:05'), at('09:15'))).toBe(at('09:45'));
    // An off-grid press rounds up to the grid.
    expect(stopPauseUntilMs(at('09:21') + 13_000, at('09:15'))).toBe(at('09:55'));
  });

  it('a block is stoppable only while it is running (the web\'s running rule for the tracking mode)', () => {
    const b = (s: string, e: string, startedAt: string | null = null, taskId: string | null = 't1') =>
      makeBlock({ taskId, startsAt: new Date(at(s)), endsAt: new Date(at(e)), startedAt: startedAt ? new Date(at(startedAt)) : null });
    for (const manual of [false, true]) {
      expect(isStoppable(b('09:00', '10:00', '09:00'), at('09:30'), manual)).toBe(true);
      expect(isStoppable(b('09:15', '10:00', '09:08'), at('09:08'), manual)).toBe(true); // Started, snapped ahead
      expect(isStoppable(b('10:00', '11:00'), at('09:30'), manual)).toBe(false); // still to come
      expect(isStoppable(b('08:00', '09:00', '08:00'), at('09:30'), manual)).toBe(false); // ended
      expect(isStoppable(b('08:00', '09:30', '08:00'), at('09:30'), manual)).toBe(false); // ends exactly now
      expect(isStoppable(b('09:00', '10:00', null, null), at('09:30'), manual)).toBe(false); // not a task block
    }
    // Begun, never Started: running (and counting) in automatic tracking only.
    expect(isStoppable(b('09:00', '10:00'), at('09:30'), false)).toBe(true);
    expect(isStoppable(b('09:00', '10:00'), at('09:30'), true)).toBe(false);
  });

  it('a stopped block is not running, though its end is still ahead (both modes, Started or not)', () => {
    const stopped = (startedAt: Date | null) => makeBlock({
      taskId: 't1', startsAt: new Date(at('09:00')), endsAt: new Date(at('09:15')), startedAt, stoppedAt: new Date(at('09:05')),
    });
    for (const manual of [false, true]) {
      expect(isStoppable(stopped(new Date(at('09:00'))), at('09:06'), manual)).toBe(false);
      expect(isStoppable(stopped(null), at('09:06'), manual)).toBe(false);
    }
  });

  it('a stopped block runs again once an edit gives it a later end; the same or an earlier end leaves it stopped', () => {
    const b = (stoppedAt: Date | null) => makeBlock({ taskId: 't1', startsAt: new Date(at('09:00')), endsAt: new Date(at('09:15')), stoppedAt });
    const stopped = b(new Date(at('09:05')));
    expect(resumesStopped(stopped, at('09:45'), at('09:06'))).toBe(true);
    expect(resumesStopped(stopped, at('09:15'), at('09:06'))).toBe(false);
    expect(resumesStopped(stopped, at('09:10'), at('09:06'))).toBe(false);
    expect(resumesStopped(b(null), at('09:45'), at('09:06'))).toBe(false);
    // Edited after the fact: over by now too, so only the record changes.
    expect(resumesStopped(stopped, at('09:45'), at('09:45'))).toBe(false);
    expect(resumesStopped(stopped, at('09:45'), at('09:44'))).toBe(true);
  });
});

describe('stopPauseFor: whether a Stop pauses its task (2026-12-06/07: the 5-minute rule, B, nothing off the plan)', () => {
  const row = (id: string, s: string, e: string, startedAt: string | null = s) =>
    makeBlock({ id, taskId: 'X', startsAt: new Date(at(s)), endsAt: new Date(at(e)), startedAt: startedAt ? new Date(at(startedAt)) : null, pinned: startedAt != null });
  const decide = (o: { durationH?: number; blocks: DbScheduledBlock[]; stopped: DbScheduledBlock; press: string | number; manual?: boolean; status?: Task['status'] }) => {
    const now = typeof o.press === 'number' ? o.press : at(o.press);
    const newEndMs = stopBlockEndMs(o.stopped.startsAt.getTime(), o.stopped.endsAt.getTime(), now);
    return stopPauseFor({
      task: { id: 'X', durationMs: (o.durationH ?? 1) * H, status: o.status ?? 'pending' }, stopped: o.stopped, newEndMs,
      blocks: o.blocks, requireStartToTrack: o.manual ?? false, now, horizonEndMs: horizonEndMs(now, 7),
    });
  };

  it('a Stop well before the planned end, with time left, pauses: 30 minutes on', () => {
    const b = row('b', '09:00', '10:00');
    expect(decide({ blocks: [b], stopped: b, press: '09:15' })).toEqual({ untilMs: at('09:45'), toPlanMs: 45 * M });
  });

  for (const manual of [false, true]) {
    const mode = manual ? 'manual' : 'automatic';
    it(`${mode}: Stop pauses when pressed MORE than 5 minutes before the planned end — exactly 5 minutes, or later, does not`, () => {
      const b = () => row('b', '09:00', '10:00');
      // 09:54:59 — the end does not move (round15 = 10:00), but it is more than 5 minutes before it.
      expect(decide({ durationH: 2, blocks: [b()], stopped: b(), press: at('09:55') - 1000, manual }).untilMs).toBe(at('10:30'));
      expect(decide({ durationH: 2, blocks: [b()], stopped: b(), press: '09:55', manual })).toEqual({ untilMs: null, toPlanMs: 60 * M });
      expect(decide({ durationH: 2, blocks: [b()], stopped: b(), press: '09:58', manual }).untilMs).toBeNull();
    });

    it(`${mode}: a 15-minute piece Stopped at 09:02 pauses, though Stop cannot shorten it: until ceil5(09:15) + 30`, () => {
      const b = row('b', '09:00', '09:15');
      expect(decide({ blocks: [b], stopped: b, press: '09:02', manual })).toEqual({ untilMs: at('09:45'), toPlanMs: 45 * M });
    });
  }

  it('B: nothing left after the stop pauses nothing; the stopped block counts at its new end, even one still ahead (15-minute floor)', () => {
    const before = row('a', '08:00', '08:45');
    const b = row('b', '09:00', '10:00');
    expect(decide({ blocks: [before, b], stopped: b, press: '09:15' })).toEqual({ untilMs: null, toPlanMs: 0 });
    // Stop at 09:05: the end stays at 09:15, still ahead — 45 + 15 = the whole hour.
    expect(decide({ blocks: [before, b], stopped: b, press: '09:05' })).toEqual({ untilMs: null, toPlanMs: 0 });
    // A 15-minute task in one 15-minute piece: Stop early leaves nothing.
    const only = row('c', '09:00', '09:15');
    expect(decide({ durationH: 0.25, blocks: [only], stopped: only, press: '09:02' })).toEqual({ untilMs: null, toPlanMs: 0 });
  });

  it('B: less than a second left is nothing, as planning counts it; a whole second is something', () => {
    // 100 minutes in 7 pieces planned before 2026-12-24 (857.143 s), six done; the last one in whole seconds.
    const piece = (i: number, start: number, ms: number) => makeBlock({ id: `p${i}`, taskId: 'X', startsAt: new Date(start), endsAt: new Date(start + ms), startedAt: new Date(start), pinned: true });
    const done = Array.from({ length: 6 }, (_, i) => piece(i, at('08:00') + i * 15 * M, 857_143));
    const last = piece(6, at('10:00'), 857_000);
    for (const manual of [false, true]) {
      expect(decide({ durationH: 100 / 60, blocks: [...done, last], stopped: last, press: '10:04', manual })).toEqual({ untilMs: null, toPlanMs: 0 });
      const shorter = piece(6, at('10:00'), 856_000); // 1.142 s left
      expect(decide({ durationH: 100 / 60, blocks: [...done, shorter], stopped: shorter, press: '10:04', manual })).toEqual({ untilMs: at('10:45'), toPlanMs: 1000 });
    }
  });

  it('B follows the tracking mode\'s spent rule: a finished never-Started block counts in automatic tracking only', () => {
    const before = row('a', '08:00', '08:45', null);
    const b = row('b', '09:00', '10:00');
    expect(decide({ blocks: [before, b], stopped: b, press: '09:15' })).toEqual({ untilMs: null, toPlanMs: 0 });
    expect(decide({ blocks: [before, b], stopped: b, press: '09:15', manual: true })).toEqual({ untilMs: at('09:45'), toPlanMs: 45 * M });
  });

  it('nothing to plan when the rest is already placed by hand ahead (pinned or Started parts), as planning counts them', () => {
    const b = row('b', '09:00', '10:00');
    const pinnedAhead = makeBlock({ id: 'p', taskId: 'X', startsAt: new Date(at('11:00')), endsAt: new Date(at('11:45')), pinned: true });
    expect(decide({ blocks: [b, pinnedAhead], stopped: b, press: '09:15' })).toEqual({ untilMs: null, toPlanMs: 0 });
    // Only part of the rest placed by hand: the remainder still waits.
    const shortAhead = makeBlock({ id: 'p', taskId: 'X', startsAt: new Date(at('11:00')), endsAt: new Date(at('11:30')), pinned: true });
    expect(decide({ blocks: [b, shortAhead], stopped: b, press: '09:15' })).toEqual({ untilMs: at('09:45'), toPlanMs: 15 * M });
    // An auto-planned (un-pinned) piece ahead is not the user's: it is re-planned, so it waits.
    const autoAhead = makeBlock({ id: 'p', taskId: 'X', startsAt: new Date(at('11:00')), endsAt: new Date(at('11:45')) });
    expect(decide({ blocks: [b, autoAhead], stopped: b, press: '09:15' })).toEqual({ untilMs: at('09:45'), toPlanMs: 45 * M });
  });

  it('a part placed by hand beyond the horizon covers nothing (planning ignores it), unless it is Started', () => {
    const b = row('b', '09:00', '10:00');
    const far = (startedAt: Date | null) => makeBlock({
      id: 'p', taskId: 'X', startsAt: new Date(at('11:00', '2026-01-15')), endsAt: new Date(at('11:45', '2026-01-15')), pinned: true, startedAt,
    });
    expect(decide({ blocks: [b, far(null)], stopped: b, press: '09:15' })).toEqual({ untilMs: at('09:45'), toPlanMs: 45 * M });
    expect(decide({ blocks: [b, far(new Date(at('09:00')))], stopped: b, press: '09:15' })).toEqual({ untilMs: null, toPlanMs: 0 });
  });

  it('two parts of the task running at once: the other running part covers its length in automatic tracking (it counts by itself), not in manual', () => {
    const b = row('b', '09:00', '10:00');
    const running = makeBlock({ id: 'f', taskId: 'X', startsAt: new Date(at('09:00')), endsAt: new Date(at('10:15')) }); // auto-planned, never Started
    // 90 min − 15 (stopped at 09:15) − 75 (the other running part) = nothing to plan.
    expect(decide({ durationH: 1.5, blocks: [b, running], stopped: b, press: '09:15' })).toEqual({ untilMs: null, toPlanMs: 0 });
    expect(decide({ durationH: 1.5, blocks: [b, running], stopped: b, press: '09:15', manual: true })).toEqual({ untilMs: at('09:45'), toPlanMs: 75 * M });
  });

  it('another task\'s parts placed by hand or Started ahead do not cancel the pause', () => {
    const b = row('b', '09:00', '10:00');
    const otherPinned = makeBlock({ id: 'y1', taskId: 'Y', startsAt: new Date(at('11:00')), endsAt: new Date(at('11:45')), pinned: true });
    const otherStarted = makeBlock({ id: 'y2', taskId: 'Y', startsAt: new Date(at('09:00')), endsAt: new Date(at('10:00')), pinned: true, startedAt: new Date(at('09:00')) });
    expect(decide({ blocks: [b, otherPinned, otherStarted], stopped: b, press: '09:15' })).toEqual({ untilMs: at('09:45'), toPlanMs: 45 * M });
  });

  it.each(['completed', 'backlog', 'archived'] as const)('a task already %s (Complete, then Stop) is never paused', (status) => {
    const b = row('b', '09:00', '10:00');
    expect(decide({ blocks: [b], stopped: b, press: '09:15', status }).untilMs).toBeNull();
  });
});

describe('assemble: the pause clips only the paused task', () => {
  const NOW = at('09:20');
  const repos = (tasks: Task[]) => fakeRepos({
    settings: weekdaySettings(), categories: [makeCategory()], tasks, blocks: [],
  });

  it('the paused task starts no earlier than pausedUntil; another task is untouched', async () => {
    const input = await assembleScheduleInput(repos([
      task('X', 1, { pausedUntil: new Date(at('09:45')) }), task('Y', 1),
    ]), 'u1', NOW);
    const x = input.tasks.find((t) => t.id === 'X')!;
    const y = input.tasks.find((t) => t.id === 'Y')!;
    expect(x.allowedWindows![0]!.start).toBe(at('09:45'));
    expect(y.allowedWindows![0]!.start).toBe(NOW);
  });

  it('a pause already over, or none, gives exactly the same input', async () => {
    const none = await assembleScheduleInput(repos([task('X', 1)]), 'u1', NOW);
    const past = await assembleScheduleInput(repos([task('X', 1, { pausedUntil: new Date(at('09:00')) })]), 'u1', NOW);
    const exact = await assembleScheduleInput(repos([task('X', 1, { pausedUntil: new Date(NOW) })]), 'u1', NOW);
    expect(past).toEqual(none);
    expect(exact).toEqual(none);
  });

  it('the later of "schedule after" and the pause wins', async () => {
    const later = await assembleScheduleInput(repos([
      task('X', 1, { pausedUntil: new Date(at('09:45')), notBefore: new Date(at('11:00')) }),
    ]), 'u1', NOW);
    expect(later.tasks[0]!.allowedWindows![0]!.start).toBe(at('11:00'));
    const earlier = await assembleScheduleInput(repos([
      task('X', 1, { pausedUntil: new Date(at('09:45')), notBefore: new Date(at('09:30')) }),
    ]), 'u1', NOW);
    expect(earlier.tasks[0]!.allowedWindows![0]!.start).toBe(at('09:45'));
  });
});

describe('timelines: after Stop the rest of the task waits 30 minutes', () => {
  for (const requireStartToTrack of [false, true]) {
    const mode = requireStartToTrack ? 'manual' : 'automatic';
    for (const buffer of [0, 10]) {
      it(`${mode}, buffer ${buffer}: 1 h task Started 09:00, Stopped 09:15 → the other 45 minutes at 09:45, not right away`, async () => {
        const w = world([task('X', 1)], { requireStartToTrack, taskBufferMs: buffer * M });
        await w.replan(at('08:00'));
        const r = w.start('X', 0, at('09:00'));
        expect(await w.replan(at('09:00'))).toMatchObject(noWrites);
        w.stop(r, at('09:15'));
        expect(w.taskOf('X').pausedUntil?.getTime()).toBe(at('09:45'));
        await w.replan(at('09:15'));
        // Before the pause: 09:15 (manual, buffer 0) or 09:25 (automatic, buffer 10) — now 09:45 in every case.
        expect(w.times('X')).toEqual(['09:00–09:15*', '09:45–10:30']);
        expect(w.spentMin('X', at('09:15'))).toBe(15); // time tracking is unchanged
      });
    }

    it(`${mode}: Stopped 09:05 (the 15-minute floor ends it at 09:15, still ahead) → nothing at Stop's replan; the rest at 09:45 from the replan at 09:15`, async () => {
      const w = world([task('X', 1)], { requireStartToTrack });
      await w.replan(at('08:00'));
      const r = w.start('X', 0, at('09:00'));
      await w.replan(at('09:00'));
      w.stop(r, at('09:05'));
      expect(w.taskOf('X').pausedUntil?.getTime()).toBe(at('09:45')); // from the new end, not the press
      await w.replan(at('09:05'));
      expect(w.times('X')).toEqual(['09:00–09:15*']); // still held
      await w.replan(at('09:15')); // the block-end wake-up
      expect(w.times('X')).toEqual(['09:00–09:15*', '09:45–10:30']);
    });

    it(`${mode}: a task planned in 15-minute pieces, Started 09:00 and Stopped 09:02 → the next piece waits until 09:45 (it used to follow at 09:15)`, async () => {
      const w = world([task('X', 1, { minChunkMs: 15 * M, maxChunkMs: 15 * M })], { requireStartToTrack });
      await w.replan(at('08:00'));
      expect(w.times('X')[0]).toBe('09:00–09:15');
      const r = w.start('X', 0, at('09:00'));
      await w.replan(at('09:00'));
      w.stop(r, at('09:02')); // Stop cannot shorten a 15-minute block: it still ends at 09:15
      expect(r.endsAt.getTime()).toBe(at('09:15'));
      expect(w.taskOf('X').pausedUntil?.getTime()).toBe(at('09:45'));
      await w.replan(at('09:02'));
      await w.replan(at('09:15')); // the block-end wake-up
      expect(w.minutes('X')).toBe(60);
      expect(w.planned('X').every((p) => p.startsAt.getTime() >= at('09:45'))).toBe(true);
    });

    it(`${mode}: Stopped 09:20 (end snapped back to 09:15) → the pause counts from the press: the rest at 09:50`, async () => {
      const w = world([task('X', 1)], { requireStartToTrack });
      await w.replan(at('08:00'));
      const r = w.start('X', 0, at('09:00'));
      await w.replan(at('09:00'));
      w.stop(r, at('09:20'));
      await w.replan(at('09:20'));
      expect(w.times('X')).toEqual(['09:00–09:15*', '09:50–10:35']);
    });

    it(`${mode}: idle replans during the pause, and at its end, write nothing`, async () => {
      const w = world([task('X', 1)], { requireStartToTrack });
      await w.replan(at('08:00'));
      const r = w.start('X', 0, at('09:00'));
      await w.replan(at('09:00'));
      w.stop(r, at('09:15'));
      await w.replan(at('09:15'));
      for (const t of ['09:16', '09:30', '09:44', '09:45']) expect(await w.replan(at(t))).toMatchObject(noWrites);
      expect(w.times('X')).toEqual(['09:00–09:15*', '09:45–10:30']);
    });

    // The clearing itself is the Start route's write (server test/pause-after-stop.test.ts): the
    // harness's `start` only mirrors it. What this checks is the plan once it is cleared.
    it(`${mode}: once Start on the waiting piece has cleared the pause, the piece is worked from now`, async () => {
      const w = world([task('X', 1)], { requireStartToTrack });
      await w.replan(at('08:00'));
      const r = w.start('X', 0, at('09:00'));
      await w.replan(at('09:00'));
      w.stop(r, at('09:15'));
      await w.replan(at('09:15'));
      w.start('X', 1, at('09:30')); // the 09:45 piece, pressed early: moved to 09:30
      expect(w.taskOf('X').pausedUntil).toBeNull();
      await w.replan(at('09:30'));
      expect(w.times('X')).toEqual(['09:00–09:15*', '09:30–10:15*']);
    });

    it(`${mode}: Resume (pause cleared) puts the rest back at the first free time`, async () => {
      const w = world([task('X', 1)], { requireStartToTrack });
      await w.replan(at('08:00'));
      const r = w.start('X', 0, at('09:00'));
      await w.replan(at('09:00'));
      w.stop(r, at('09:15'));
      await w.replan(at('09:15'));
      w.taskOf('X').pausedUntil = null;
      await w.replan(at('09:20'));
      expect(w.planned('X')[0]!.startsAt.getTime()).toBe(at('09:20'));
    });

    it(`${mode}: a 2 h task → every planned piece of it waits, the later part included`, async () => {
      const w = world([task('X', 2)], { requireStartToTrack });
      await w.replan(at('08:00'));
      expect(w.times('X')).toEqual(['09:00–10:00', '10:00–11:00']);
      const r = w.start('X', 0, at('09:00'));
      await w.replan(at('09:00'));
      w.stop(r, at('09:15'));
      await w.replan(at('09:15'));
      expect(w.minutes('X')).toBe(120);
      expect(w.planned('X').every((p) => p.startsAt.getTime() >= at('09:45'))).toBe(true);
    });

    it(`${mode}: with "Fill short gaps" on, no shortened piece of the paused task goes into the pause`, async () => {
      const w = world([task('X', 1)], { requireStartToTrack, fillShortGaps: true });
      await w.replan(at('08:00'));
      const r = w.start('X', 0, at('09:00'));
      await w.replan(at('09:00'));
      w.stop(r, at('09:15'));
      await w.replan(at('09:15'));
      expect(w.minutes('X')).toBe(60);
      expect(w.planned('X').every((p) => p.startsAt.getTime() >= at('09:45'))).toBe(true);
    });
  }

  it('automatic: Stop on a running piece that was never Started pauses the task too', async () => {
    const w = world([task('X', 1)]);
    await w.replan(at('08:00'));
    const r = w.rowsOf('X')[0]!;
    w.stop(r, at('09:15')); // running since 09:00, counting on its own
    await w.replan(at('09:15'));
    expect(w.times('X')).toEqual(['09:00–09:15', '09:45–10:30']);
    expect(w.spentMin('X', at('09:15'))).toBe(15);
  });

  it('only the stopped task waits: a lower-ranked task that fits takes the freed time', async () => {
    const w = world([task('X', 1, { priority: 0 }), task('Y', 0.5, { priority: 2 })]);
    await w.replan(at('08:00'));
    expect(w.times('Y')).toEqual(['10:00–10:30']);
    const r = w.start('X', 0, at('09:00'));
    await w.replan(at('09:00'));
    w.stop(r, at('09:15'));
    await w.replan(at('09:15'));
    expect(w.times('X')).toEqual(['09:00–09:15*', '09:45–10:30']);
    expect(w.times('Y')).toEqual(['09:15–09:45']);
  });

  it('a lower-ranked piece that does not fit leaves the freed time empty', async () => {
    const w = world([task('X', 1, { priority: 0 }), task('Y', 1, { priority: 2 })]);
    await w.replan(at('08:00'));
    const r = w.start('X', 0, at('09:00'));
    await w.replan(at('09:00'));
    w.stop(r, at('09:15'));
    await w.replan(at('09:15'));
    expect(w.times('X')).toEqual(['09:00–09:15*', '09:45–10:30']);
    expect(w.times('Y')).toEqual(['10:30–11:30']);
  });

  it('a lower-ranked task longer than the gap does not move in, even with a small minimum piece', async () => {
    const w = world([task('X', 1, { priority: 0 }), task('Y', 1, { priority: 2, minChunkMs: 15 * M })]);
    await w.replan(at('08:00'));
    const r = w.start('X', 0, at('09:00'));
    await w.replan(at('09:00'));
    w.stop(r, at('09:15'));
    await w.replan(at('09:15'));
    expect(w.times('Y')).toEqual(['10:30–11:30']);
  });

  for (const requireStartToTrack of [false, true]) {
    const mode = requireStartToTrack ? 'manual' : 'automatic';
    it(`${mode}: a part the user places by hand inside the pause stays there through the replans (decision C)`, async () => {
      const w = world([task('X', 1)], { requireStartToTrack });
      await w.replan(at('08:00'));
      const r = w.start('X', 0, at('09:00'));
      await w.replan(at('09:00'));
      w.stop(r, at('09:15'));
      await w.replan(at('09:15'));
      // Dragged from the panel onto 09:20–09:40 (POST /schedule: a pinned row with no engine key).
      await w.store.create('u1', { taskId: 'X', habitId: null, title: 'X', startsAt: new Date(at('09:20')), endsAt: new Date(at('09:40')), pinned: true, engineKey: null });
      for (const t of ['09:16', '09:20', '09:30', '09:40']) await w.replan(at(t));
      expect(w.times('X')).toContain('09:20–09:40');
      expect(w.taskOf('X').pausedUntil?.getTime()).toBe(at('09:45'));
      // It counts like any of the task's blocks: by itself in automatic tracking, once Started in manual.
      expect(w.spentMin('X', at('09:40'))).toBe(requireStartToTrack ? 15 : 35);
    });
  }

  it('a dated task made late by the pause waits anyway and is reported unscheduled', async () => {
    const w = world([task('X', 1, { dueBy: new Date(at('10:00')) })]);
    await w.replan(at('08:00'));
    const r = w.start('X', 0, at('09:00'));
    await w.replan(at('09:00'));
    w.stop(r, at('09:15'));
    await w.replan(at('09:15'));
    expect(w.planned('X')).toEqual([]); // 09:45–10:00 is shorter than the 30-minute minimum piece
    const preview = await w.preview(at('09:15'));
    expect(preview.unscheduled).toEqual([expect.objectContaining({ sourceType: 'task', sourceId: 'X', remainingMs: 45 * M })]);
  });
});

describe('ScheduledBlock.stoppedAt changes no plan: a stopped block is busy, covers its time and holds its task until its end', () => {
  for (const manual of [false, true]) {
    it(`${manual ? 'manual' : 'automatic'}: the same rows plan the same with and without the mark, before and after the end`, async () => {
      const plan = async (stoppedAt: Date | null, now: string) => {
        const row = makeBlock({
          id: 's', taskId: 'X', engineKey: null, pinned: true, startedAt: new Date(at('09:00')), stoppedAt,
          startsAt: new Date(at('09:00')), endsAt: new Date(at('09:15')),
        });
        const ahead = makeBlock({ id: 'n', taskId: 'X', engineKey: 'task:X:1', startsAt: new Date(at('09:45')), endsAt: new Date(at('10:45')) });
        const repos = fakeRepos({
          settings: weekdaySettings({ requireStartToTrack: manual }), blocks: [row, ahead],
          tasks: [task('X', 2, { pausedUntil: new Date(at('09:45')) }), task('Y', 1, { priority: 3 })],
        });
        return computeDesiredSchedule(repos, 'u1', at(now));
      };
      for (const now of ['09:06', '09:14', '09:15', '09:20']) {
        expect(await plan(new Date(at('09:05')), now)).toEqual(await plan(null, now));
      }
    });
  }
});
