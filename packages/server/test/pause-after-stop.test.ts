/**
 * Pause after Stop (owner decision 2026-12-05), through the routes: Stop on a RUNNING block ends it
 * and sets its task's `pausedUntil` (30 minutes after the press or the new end, whichever is later);
 * Stop on a block that is not running is refused; Start on any block of the task, or
 * PATCH /tasks/:id { pausedUntil: null } (Resume), ends the pause.
 */
import { describe, it, expect } from 'vitest';
import type { ScheduledBlock, Settings, Task } from '@notreclaim/db';
import { planLocally } from '@notreclaim/core';
import { ENDED_START_MESSAGE, NOT_RUNNING_STOP_MESSAGE } from '../src/schedule-routes.js';
import { buildTestApp, tokenFor } from './fakes.js';

const iso = (hhmm: string) => new Date(`2026-01-05T${hhmm.length === 5 ? `${hhmm}:00` : hhmm}.000Z`); // Monday, UTC

function settings(over: Partial<Settings> = {}): Settings {
  return {
    id: 's1', userId: 'u1', timezone: 'utc',
    workingHours: [{ weekday: 1, startMinute: 540, endMinute: 1020 }] as unknown as Settings['workingHours'],
    horizonDays: 7, defaultMinChunkMs: 1800000, defaultMaxChunkMs: 3600000,
    meetingBufferMs: 0, taskBufferMs: 0, requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
    createdAt: new Date(0), updatedAt: new Date(0), ...over,
  };
}
const task = (id: string, over: Partial<Task> = {}): Task => ({
  id, userId: 'u1', title: id, priority: 1, sortOrder: 0, durationMs: 3_600_000, dueBy: null, notBefore: null, pausedUntil: null,
  minChunkMs: 1_800_000, maxChunkMs: 3_600_000, categoryId: null, status: 'pending', completedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const block = (id: string, taskId: string, from: string, to: string, over: Partial<ScheduledBlock> = {}): ScheduledBlock => ({
  id, userId: 'u1', taskId, habitId: null, title: taskId, startsAt: iso(from), endsAt: iso(to),
  pinned: false, googleEventId: null, googleCalendarId: null, engineKey: `task:${taskId}:0`, startedAt: null, stoppedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const started = (id: string, taskId: string, from: string, to: string, startedAt = from) =>
  block(id, taskId, from, to, { pinned: true, startedAt: iso(startedAt) });

async function session(opts: { blocks: ScheduledBlock[]; tasks: Task[]; manual?: boolean }) {
  let clock = 0;
  const ctx = buildTestApp({
    blocks: opts.blocks, tasks: opts.tasks, settings: settings({ requireStartToTrack: opts.manual ?? false }), now: () => clock,
  });
  const token = await tokenFor(ctx.app);
  const send = async (method: 'POST' | 'PATCH', url: string, at: string, payload?: object) => {
    clock = iso(at).getTime();
    return ctx.app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
  };
  const pausedUntil = async (taskId: string) => (await ctx.tasks.findById('u1', taskId))?.pausedUntil ?? null;
  const rows = () => ctx.scheduledBlocks.listByUserInRange('u1', new Date(0), new Date('9999-12-31T23:59:59.999Z'));
  return { ctx, send, pausedUntil, rows };
}

describe('POST /schedule/:id/stop pauses the task', () => {
  for (const manual of [false, true]) {
    it(`${manual ? 'manual' : 'automatic'}: Stop at 09:15 on a Started block → ends at 09:15, the task waits until 09:45, and the replan puts the rest there`, async () => {
      const s = await session({ blocks: [started('b1', 'tX', '09:00', '10:00')], tasks: [task('tX')], manual });
      const res = await s.send('POST', '/schedule/b1/stop', '09:15');
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ endsAt: '2026-01-05T09:15:00.000Z', pinned: true });
      expect(await s.pausedUntil('tX')).toEqual(iso('09:45'));
      expect(s.ctx.reconcileCalls).toHaveLength(1); // the usual after-mutation replan
      expect(s.ctx.emitted).toContainEqual({ type: 'data.changed', userId: 'u1', resources: ['schedule', 'tasks'] });

      await planLocally(s.ctx.deps.repos, s.ctx.scheduledBlocks, 'u1', iso('09:15').getTime());
      const rest = (await s.rows()).filter((r) => r.id !== 'b1');
      expect(rest.map((r) => [r.startsAt.toISOString(), r.endsAt.toISOString()])).toEqual([['2026-01-05T09:45:00.000Z', '2026-01-05T10:30:00.000Z']]);
    });
  }

  it('Stop at 09:05 (the 15-minute floor leaves the end at 09:15) → the pause counts from the end: 09:45', async () => {
    const s = await session({ blocks: [started('b1', 'tX', '09:00', '10:00')], tasks: [task('tX')] });
    expect((await s.send('POST', '/schedule/b1/stop', '09:05')).json()).toMatchObject({ endsAt: '2026-01-05T09:15:00.000Z' });
    expect(await s.pausedUntil('tX')).toEqual(iso('09:45'));
  });

  it('Stop at 09:20 (the end snaps back to 09:15) → the pause counts from the press: 09:50', async () => {
    const s = await session({ blocks: [started('b1', 'tX', '09:00', '10:00')], tasks: [task('tX')] });
    expect((await s.send('POST', '/schedule/b1/stop', '09:20')).json()).toMatchObject({ endsAt: '2026-01-05T09:15:00.000Z' });
    expect(await s.pausedUntil('tX')).toEqual(iso('09:50'));
  });

  it('automatic tracking: Stop on a running piece that was never Started pauses its task too', async () => {
    const s = await session({ blocks: [block('b1', 'tX', '09:00', '10:00')], tasks: [task('tX')] });
    const res = await s.send('POST', '/schedule/b1/stop', '09:37');
    expect(res.json()).toMatchObject({ endsAt: '2026-01-05T09:30:00.000Z', pinned: true, startedAt: null });
    expect(await s.pausedUntil('tX')).toEqual(iso('10:10')); // ceil5(09:37) + 30
  });

  it('only the stopped task is paused', async () => {
    const s = await session({ blocks: [started('b1', 'tX', '09:00', '10:00'), block('b2', 'tY', '11:00', '12:00')], tasks: [task('tX'), task('tY')] });
    await s.send('POST', '/schedule/b1/stop', '09:15');
    expect(await s.pausedUntil('tY')).toBeNull();
  });
});

describe('Stop says whether it paused the task (taskPausedUntil), and pauses only when there is something to wait', () => {
  it('a pausing Stop answers the pause end', async () => {
    const s = await session({ blocks: [started('b1', 'tX', '09:00', '10:00')], tasks: [task('tX')] });
    const res = await s.send('POST', '/schedule/b1/stop', '09:15');
    expect(res.json()).toMatchObject({ id: 'b1', taskPausedUntil: '2026-01-05T09:45:00.000Z' });
  });

  it('a leftover fraction of a second (pieces planned before 2026-12-24) is nothing to wait for: no pause, and an earlier one is cleared', async () => {
    // 100 minutes in 7: six pieces of 857.143 s done, the last one in whole seconds (10:00:00–10:14:17).
    const piece = (id: string, from: number, ms: number) => ({ ...started(id, 'tX', '08:00', '08:01'), startsAt: new Date(from), endsAt: new Date(from + ms), startedAt: new Date(from), engineKey: null });
    const done = Array.from({ length: 6 }, (_, i) => piece(`d${i}`, iso('08:00').getTime() + i * 900_000, 857_143));
    const s = await session({
      blocks: [...done, piece('last', iso('10:00').getTime(), 857_000)],
      tasks: [task('tX', { durationMs: 6_000_000, minChunkMs: 600_000, maxChunkMs: 900_000, pausedUntil: iso('11:00') })],
    });
    const res = await s.send('POST', '/schedule/last/stop', '10:04');
    expect(res.json()).toMatchObject({ endsAt: '2026-01-05T10:14:17.000Z', taskPausedUntil: null });
    expect(await s.pausedUntil('tX')).toBeNull();
    await planLocally(s.ctx.deps.repos, s.ctx.scheduledBlocks, 'u1', iso('10:15').getTime());
    expect(await s.rows()).toHaveLength(7); // planning agrees: nothing more
  });

  for (const manual of [false, true]) {
    const mode = manual ? 'manual' : 'automatic';
    it(`${mode}: Stop exactly 5 minutes before the planned end (or later) pauses nothing; the later part stays`, async () => {
      const s = await session({
        blocks: [started('b1', 'tX', '09:00', '10:00'), block('b2', 'tX', '11:00', '12:00', { engineKey: 'task:tX:1' })],
        tasks: [task('tX', { durationMs: 2 * 3_600_000 })], manual,
      });
      const res = await s.send('POST', '/schedule/b1/stop', '09:55');
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ endsAt: '2026-01-05T10:00:00.000Z', pinned: true, taskPausedUntil: null });
      expect(await s.pausedUntil('tX')).toBeNull();
    });

    it(`${mode}: Stop more than 5 minutes before the planned end pauses, though the end does not move`, async () => {
      const s = await session({ blocks: [started('b1', 'tX', '09:00', '10:00')], tasks: [task('tX', { durationMs: 2 * 3_600_000 })], manual });
      const res = await s.send('POST', '/schedule/b1/stop', '09:54:59');
      expect(res.json()).toMatchObject({ endsAt: '2026-01-05T10:00:00.000Z', taskPausedUntil: '2026-01-05T10:30:00.000Z' });
      expect(await s.pausedUntil('tX')).toEqual(iso('10:30'));
    });

    it(`${mode}: a 15-minute piece Started 09:00 and Stopped 09:02 pauses the task until 09:45; the replan puts the next piece there`, async () => {
      const s = await session({
        blocks: [started('b1', 'tX', '09:00', '09:15')],
        tasks: [task('tX', { minChunkMs: 900_000, maxChunkMs: 900_000 })], manual,
      });
      const res = await s.send('POST', '/schedule/b1/stop', '09:02');
      expect(res.json()).toMatchObject({ endsAt: '2026-01-05T09:15:00.000Z', taskPausedUntil: '2026-01-05T09:45:00.000Z' });
      await planLocally(s.ctx.deps.repos, s.ctx.scheduledBlocks, 'u1', iso('09:15').getTime());
      const rest = (await s.rows()).filter((r) => r.id !== 'b1');
      expect(rest.length).toBeGreaterThan(0);
      expect(rest.every((r) => r.startsAt >= iso('09:45'))).toBe(true);
    });

    it(`${mode}, B: Stop that leaves the task nothing to plan pauses nothing (the stopped block counted at its new end)`, async () => {
      const s = await session({
        blocks: [started('a', 'tX', '08:00', '08:45'), started('b1', 'tX', '09:00', '10:00')], tasks: [task('tX')], manual,
      });
      const res = await s.send('POST', '/schedule/b1/stop', '09:05'); // the floor: ends 09:15, still ahead; 45 + 15 = 60
      expect(res.json()).toMatchObject({ endsAt: '2026-01-05T09:15:00.000Z', taskPausedUntil: null });
      expect(await s.pausedUntil('tX')).toBeNull();
    });

    it(`${mode}, B: an earlier pause still ahead is cleared when nothing is left`, async () => {
      const s = await session({
        blocks: [started('a', 'tX', '08:00', '08:45'), started('b1', 'tX', '09:00', '10:00')],
        tasks: [task('tX', { pausedUntil: iso('09:30') })], manual,
      });
      expect((await s.send('POST', '/schedule/b1/stop', '09:15')).json()).toMatchObject({ taskPausedUntil: null });
      expect(await s.pausedUntil('tX')).toBeNull();
    });
  }

  it('B uses the task view\'s spent rule: a finished never-Started block counts in automatic tracking, not in manual', async () => {
    const rows = () => [block('a', 'tX', '08:00', '08:45', { engineKey: null }), started('b1', 'tX', '09:00', '10:00')];
    const auto = await session({ blocks: rows(), tasks: [task('tX')] });
    expect((await auto.send('POST', '/schedule/b1/stop', '09:15')).json()).toMatchObject({ taskPausedUntil: null });
    const manual = await session({ blocks: rows(), tasks: [task('tX')], manual: true });
    expect((await manual.send('POST', '/schedule/b1/stop', '09:15')).json()).toMatchObject({ taskPausedUntil: '2026-01-05T09:45:00.000Z' });
  });

  it('B: the rest already placed by hand ahead (pinned) leaves nothing to plan: no pause, no wait for nothing', async () => {
    const s = await session({
      blocks: [started('b1', 'tX', '09:00', '10:00'), block('p', 'tX', '11:00', '11:45', { pinned: true, engineKey: null })], tasks: [task('tX')],
    });
    expect((await s.send('POST', '/schedule/b1/stop', '09:15')).json()).toMatchObject({ taskPausedUntil: null });
    expect(await s.pausedUntil('tX')).toBeNull();
  });

  it('the rest placed by hand beyond the horizon (planning ignores it) does not cancel the pause, nor clear an earlier one', async () => {
    const far = block('p', 'tX', '11:00', '11:45', { pinned: true, engineKey: null, startsAt: new Date('2026-01-15T11:00:00.000Z'), endsAt: new Date('2026-01-15T11:45:00.000Z') });
    const s = await session({
      blocks: [started('b1', 'tX', '09:00', '10:00'), far], tasks: [task('tX', { pausedUntil: iso('09:40') })],
    }); // horizon 7 days: it ends on 12 Jan
    expect((await s.send('POST', '/schedule/b1/stop', '09:15')).json()).toMatchObject({ taskPausedUntil: '2026-01-05T09:45:00.000Z' });
    expect(await s.pausedUntil('tX')).toEqual(iso('09:45'));
    await planLocally(s.ctx.deps.repos, s.ctx.scheduledBlocks, 'u1', iso('09:15').getTime());
    const placed = (await s.rows()).filter((r) => r.id !== 'b1' && r.id !== 'p');
    expect(placed.length).toBeGreaterThan(0);
    expect(placed.every((r) => r.startsAt >= iso('09:45'))).toBe(true);
  });

  it('another task\'s part placed by hand ahead does not cancel the pause', async () => {
    const s = await session({
      blocks: [started('b1', 'tX', '09:00', '10:00'), block('y', 'tY', '11:00', '11:45', { pinned: true, engineKey: null })],
      tasks: [task('tX'), task('tY')],
    });
    expect((await s.send('POST', '/schedule/b1/stop', '09:15')).json()).toMatchObject({ taskPausedUntil: '2026-01-05T09:45:00.000Z' });
  });

  it.each(['completed', 'backlog', 'archived'] as const)('a task already %s (Complete raced the Stop) is not paused', async (status) => {
    const s = await session({ blocks: [started('b1', 'tX', '09:00', '10:00')], tasks: [task('tX', { status })] });
    const res = await s.send('POST', '/schedule/b1/stop', '09:15');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ taskPausedUntil: null });
    expect(await s.pausedUntil('tX')).toBeNull();
  });

  it('the manual-tracking refusal comes first: a never-Started piece pressed early is refused, not paused', async () => {
    const s = await session({ blocks: [block('b1', 'tX', '09:00', '09:15')], tasks: [task('tX')], manual: true });
    expect((await s.send('POST', '/schedule/b1/stop', '09:02')).statusCode).toBe(400);
    expect(await s.pausedUntil('tX')).toBeNull();
  });

  it('Stop in the last 5 minutes with time left keeps an earlier pause as it is', async () => {
    const s = await session({
      blocks: [started('b1', 'tX', '09:00', '10:00')], tasks: [task('tX', { durationMs: 2 * 3_600_000, pausedUntil: iso('10:05') })],
    });
    expect((await s.send('POST', '/schedule/b1/stop', '09:55')).json()).toMatchObject({ taskPausedUntil: null });
    expect(await s.pausedUntil('tX')).toEqual(iso('10:05'));
  });
});

describe('manual tracking: Stop on a begun block that was never Started is refused (it never counted)', () => {
  it('400 with the plain message; nothing written', async () => {
    const s = await session({ blocks: [block('b1', 'tX', '09:00', '10:00')], tasks: [task('tX')], manual: true });
    const res = await s.send('POST', '/schedule/b1/stop', '09:15');
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ code: 'bad_request', message: NOT_RUNNING_STOP_MESSAGE });
    expect((await s.ctx.scheduledBlocks.findById('u1', 'b1'))!.endsAt).toEqual(iso('10:00'));
    expect(await s.pausedUntil('tX')).toBeNull();
    expect(s.ctx.emitted).toEqual([]);
  });
});

describe('leaving the plan ends the pause (decision D)', () => {
  for (const status of ['completed', 'backlog', 'archived'] as const) {
    it(`PATCH status ${status} clears pausedUntil`, async () => {
      const s = await session({ blocks: [], tasks: [task('tX', { pausedUntil: iso('09:45') })] });
      expect((await s.send('PATCH', '/tasks/tX', '09:20', { status })).statusCode).toBe(200);
      expect(await s.pausedUntil('tX')).toBeNull();
    });
  }

  it('a PATCH that keeps the task in the plan leaves the pause', async () => {
    const s = await session({ blocks: [], tasks: [task('tX', { pausedUntil: iso('09:45') })] });
    await s.send('PATCH', '/tasks/tX', '09:20', { status: 'pending', title: 'renamed' });
    expect(await s.pausedUntil('tX')).toEqual(iso('09:45'));
  });

  it('reopening a completed task plans it straight away (no pause left)', async () => {
    const s = await session({ blocks: [started('b1', 'tX', '09:00', '10:00')], tasks: [task('tX', { durationMs: 2 * 3_600_000 })] });
    await s.send('POST', '/schedule/b1/stop', '09:15');
    await s.send('PATCH', '/tasks/tX', '09:20', { status: 'completed' });
    await s.send('PATCH', '/tasks/tX', '09:25', { status: 'pending' });
    expect(await s.pausedUntil('tX')).toBeNull();
    await planLocally(s.ctx.deps.repos, s.ctx.scheduledBlocks, 'u1', iso('09:25').getTime());
    const rest = (await s.rows()).filter((r) => r.id !== 'b1');
    expect(rest[0]!.startsAt).toEqual(iso('09:25'));
  });
});

describe('POST /schedule/:id/stop refuses a block that is not running', () => {
  it.each([
    ['still to come', block('b1', 'tX', '11:00', '12:00')],
    ['already ended', started('b1', 'tX', '08:00', '09:00')],
    ['ending exactly now', started('b1', 'tX', '08:30', '09:15')],
  ])('%s: 400 with a plain message; nothing written, announced or re-planned', async (_name, row) => {
    const s = await session({ blocks: [row], tasks: [task('tX')] });
    const before = { ...(await s.ctx.scheduledBlocks.findById('u1', 'b1'))! };
    const res = await s.send('POST', '/schedule/b1/stop', '09:15');
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ code: 'bad_request', message: NOT_RUNNING_STOP_MESSAGE });
    expect(await s.ctx.scheduledBlocks.findById('u1', 'b1')).toEqual(before);
    expect(await s.pausedUntil('tX')).toBeNull();
    expect(s.ctx.reconcileCalls).toHaveLength(0);
    expect(s.ctx.emitted).toEqual([]);
  });

  it('a Started block whose snapped start is still ahead is running: Stop works', async () => {
    // Start at 09:08 snapped the block to 09:15–10:15.
    const s = await session({ blocks: [started('b1', 'tX', '09:15', '10:15', '09:08')], tasks: [task('tX')] });
    const res = await s.send('POST', '/schedule/b1/stop', '09:10');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ endsAt: '2026-01-05T09:30:00.000Z' });
    expect(await s.pausedUntil('tX')).toEqual(iso('10:00'));
  });
});

describe('the pause ends early', () => {
  it('Start on any block of the paused task clears it (in the same locked write)', async () => {
    const s = await session({
      blocks: [started('b1', 'tX', '09:00', '10:00'), block('b2', 'tX', '11:00', '12:00', { engineKey: 'task:tX:1' })],
      tasks: [task('tX', { durationMs: 2 * 3_600_000 })],
    });
    await s.send('POST', '/schedule/b1/stop', '09:15');
    expect(await s.pausedUntil('tX')).toEqual(iso('09:45'));
    expect((await s.send('POST', '/schedule/b2/start', '09:30')).statusCode).toBe(200);
    expect(await s.pausedUntil('tX')).toBeNull();
  });

  it('manual tracking: Start clears it too', async () => {
    const s = await session({
      blocks: [started('b1', 'tX', '09:00', '10:00'), block('b2', 'tX', '11:00', '12:00', { engineKey: 'task:tX:1' })],
      tasks: [task('tX', { durationMs: 2 * 3_600_000 })], manual: true,
    });
    await s.send('POST', '/schedule/b1/stop', '09:15');
    await s.send('POST', '/schedule/b2/start', '09:30');
    expect(await s.pausedUntil('tX')).toBeNull();
  });

  it('Start on a block of the paused task that has already ended is refused, and the pause stays', async () => {
    const s = await session({
      blocks: [started('b1', 'tX', '09:00', '10:00'), block('old', 'tX', '07:00', '08:00', { engineKey: 'task:tX:1' })],
      tasks: [task('tX', { durationMs: 3 * 3_600_000 })],
    });
    await s.send('POST', '/schedule/b1/stop', '09:15');
    expect(await s.pausedUntil('tX')).toEqual(iso('09:45'));
    const res = await s.send('POST', '/schedule/old/start', '09:20');
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ code: 'bad_request', message: ENDED_START_MESSAGE });
    expect(await s.pausedUntil('tX')).toEqual(iso('09:45'));
  });

  it('Start on ANOTHER task leaves the paused one paused', async () => {
    const s = await session({ blocks: [started('b1', 'tX', '09:00', '10:00'), block('b2', 'tY', '11:00', '12:00')], tasks: [task('tX'), task('tY')] });
    await s.send('POST', '/schedule/b1/stop', '09:15');
    await s.send('POST', '/schedule/b2/start', '09:20');
    expect(await s.pausedUntil('tX')).toEqual(iso('09:45'));
  });

  it.each([
    ['no pause', null],
    ['a pause already over', iso('09:00')],
  ])('Start on a task with %s writes nothing to the task', async (_name, pausedUntil) => {
    const s = await session({ blocks: [block('b1', 'tX', '11:00', '12:00')], tasks: [task('tX', { pausedUntil })] });
    const before = { ...(await s.ctx.tasks.findById('u1', 'tX'))! };
    await s.send('POST', '/schedule/b1/start', '09:30');
    expect(await s.ctx.tasks.findById('u1', 'tX')).toEqual(before);
  });

  it('Resume: PATCH /tasks/:id { pausedUntil: null } clears it and re-plans', async () => {
    const s = await session({ blocks: [started('b1', 'tX', '09:00', '10:00')], tasks: [task('tX')] });
    await s.send('POST', '/schedule/b1/stop', '09:15');
    const res = await s.send('PATCH', '/tasks/tX', '09:20', { pausedUntil: null });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ pausedUntil: null });
    expect(await s.pausedUntil('tX')).toBeNull();
    expect(s.ctx.reconcileCalls).toHaveLength(2); // Stop's, then Resume's
  });

  it('PATCH /tasks/:id cannot SET a pause (only Stop does)', async () => {
    const s = await session({ blocks: [], tasks: [task('tX')] });
    const res = await s.send('PATCH', '/tasks/tX', '09:20', { pausedUntil: '2026-01-05T10:00:00.000Z' });
    expect(res.statusCode).toBe(400);
    expect(await s.pausedUntil('tX')).toBeNull();
  });
});

describe('the hand-over that cuts the stopped block keeps the pause', () => {
  it('X Started 09:08 (→ 09:15), stopped 09:10 (→ 09:15–09:30), Start Y at 09:11 → X\'s block kept as 09:08–09:15, X still waits until 10:00', async () => {
    const s = await session({
      blocks: [block('x', 'tX', '11:00', '12:00'), block('y', 'tY', '13:00', '14:00')],
      tasks: [task('tX'), task('tY')],
    });
    await s.send('POST', '/schedule/x/start', '09:08');
    expect((await s.send('POST', '/schedule/x/stop', '09:10')).json()).toMatchObject({ endsAt: '2026-01-05T09:30:00.000Z' });
    expect((await s.send('POST', '/schedule/y/start', '09:11')).statusCode).toBe(200);
    expect(await s.ctx.scheduledBlocks.findById('u1', 'x')).toMatchObject({ startsAt: iso('09:08'), endsAt: iso('09:15') });
    expect(await s.pausedUntil('tX')).toEqual(iso('10:00')); // ceil5(max(09:10, 09:30)) + 30
  });
});
