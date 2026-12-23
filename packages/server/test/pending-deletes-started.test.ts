import { describe, it, expect } from 'vitest';
import type { ScheduledBlock, Settings, Task, User } from '@notreclaim/db';
import { GoogleApiError } from '@notreclaim/google';
import { buildTestApp, fakePendingDeleteRepo, tokenFor, type TestAppOptions } from './fakes.js';

/**
 * Pending Google deletes × "Started tiles" (decisions 2026-11-30): a refusal records nothing; a
 * delete that really happened records its event after the row is gone — the past-task-block
 * delete (which re-plans), Start's hand-overs (manual tracking and the press moment) and
 * completion's targets (a legacy un-pinned Started piece counts as pinned).
 */

const T = (iso: string) => new Date(iso);
const flush = async (n = 60) => { for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r)); };

const user = (): User => ({
  id: 'u1', email: 'a@example.com', passwordHash: null, isAdmin: false, googleId: 'g-1',
  googleRefreshToken: 'enc', googleAuthBrokenAt: null, autoScheduledCalendarId: 'cal-auto',
  createdAt: new Date(0), updatedAt: new Date(0),
} as User);
const block = (id: string, over: Partial<ScheduledBlock> = {}): ScheduledBlock => ({
  id, userId: 'u1', taskId: 't1', habitId: null, title: 'Focus',
  startsAt: T('2026-01-05T09:00:00.000Z'), endsAt: T('2026-01-05T10:00:00.000Z'),
  pinned: true, googleEventId: `g-${id}`, googleCalendarId: 'cal-auto', engineKey: null,
  startedAt: null, stoppedAt: null, createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const task = (over: Partial<Task> = {}): Task => ({
  id: 't1', userId: 'u1', title: 'Focus', priority: 1, sortOrder: 0, durationMs: 3600000, dueBy: null, notBefore: null, pausedUntil: null,
  minChunkMs: 1800000, maxChunkMs: 3600000, categoryId: null, status: 'pending', completedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const settings = (over: Partial<Settings> = {}): Settings => ({
  id: 's1', userId: 'u1', timezone: 'utc',
  workingHours: [{ weekday: 1, startMinute: 540, endMinute: 1020 }] as unknown as Settings['workingHours'],
  horizonDays: 1, defaultMinChunkMs: 1800000, defaultMaxChunkMs: 1800000,
  meetingBufferMs: 0, taskBufferMs: 0, requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});

function harness(opts: TestAppOptions) {
  let calls = 0;
  const seenAtRecord: string[][] = [];
  let h!: ReturnType<typeof buildTestApp>;
  const pending = fakePendingDeleteRepo({
    onEnqueue: async () => { seenAtRecord.push((await h.scheduledBlocks.listByUserInRange('u1', new Date(0), new Date('9999-12-31T23:59:59.999Z'))).map((b) => b.id)); },
  });
  h = buildTestApp({
    settings: settings(), tasks: [task()], users: [user()], accessToken: 'access-1', pendingDeletes: pending,
    deleteEvent: async () => { calls += 1; throw new GoogleApiError(503, 'backend error'); },
    ...opts,
  });
  const send = async (method: 'DELETE' | 'PATCH' | 'POST', url: string, payload?: Record<string, unknown>) => {
    const res = await h.app.inject({ method, url, headers: { authorization: `Bearer ${await tokenFor(h.app)}` }, ...(payload ? { payload } : {}) });
    await flush();
    return res;
  };
  const rowIds = async () => (await h.scheduledBlocks.listByUserInRange('u1', new Date(0), new Date('9999-12-31T23:59:59.999Z'))).map((b) => b.id);
  return { h, send, rowIds, calls: () => calls, seenAtRecord };
}

describe('(a) DELETE /schedule/:id after "Started tiles"', () => {
  it('a running Started block is refused (400): no Google call, nothing recorded, the row stays', async () => {
    const t = harness({
      now: () => Date.parse('2026-01-05T09:30:00.000Z'),
      blocks: [block('s', { startedAt: T('2026-01-05T09:00:00.000Z') })],
    });
    const res = await t.send('DELETE', '/schedule/s');
    expect(res.statusCode).toBe(400);
    expect(t.calls()).toBe(0);
    expect(t.h.pendingDeletes.ids()).toEqual([]);
    expect(await t.rowIds()).toEqual(['s']);
  });

  it('a PAST task block is removed from the record: its event is recorded after the row delete, and the task is re-planned', async () => {
    const t = harness({
      now: () => Date.parse('2026-01-05T12:00:00.000Z'),
      blocks: [block('past', { startedAt: T('2026-01-05T09:00:00.000Z') })],
    });
    const res = await t.send('DELETE', '/schedule/past');
    expect(res.statusCode).toBe(204);
    expect(await t.rowIds()).toEqual([]);
    expect(t.h.pendingDeletes.ids()).toEqual(['cal-auto/g-past']);
    expect(t.seenAtRecord).toEqual([[]]); // the row was already gone
    expect(t.h.reconcileCalls).toHaveLength(1);
  });
});

describe('(b) Start\'s hand-overs remove short pieces through removeBlockAndEvent', () => {
  it('manual tracking: a Started block begun under 7.5 minutes ago is removed at the hand-over — recorded, after its delete', async () => {
    const t = harness({
      now: () => Date.parse('2026-01-05T09:30:00.000Z'),
      settings: settings({ requireStartToTrack: true }),
      tasks: [task({ id: 'tX' }), task({ id: 'tY' })],
      blocks: [
        block('x', { taskId: 'tX', startedAt: T('2026-01-05T09:25:00.000Z'), startsAt: T('2026-01-05T09:25:00.000Z'), endsAt: T('2026-01-05T10:25:00.000Z') }),
        block('y', { taskId: 'tY', pinned: false, engineKey: 'task:tY:0', googleEventId: null, googleCalendarId: null, startsAt: T('2026-01-05T11:00:00.000Z'), endsAt: T('2026-01-05T12:00:00.000Z') }),
      ],
    });
    expect((await t.send('POST', '/schedule/y/start')).statusCode).toBe(200);
    expect(await t.rowIds()).not.toContain('x');
    expect(t.h.pendingDeletes.ids()).toEqual(['cal-auto/g-x']);
    expect(t.seenAtRecord[0]).not.toContain('x');
  });

  it('automatic tracking, Start on a block already begun (the press moment): the other short running piece is removed — recorded', async () => {
    const t = harness({
      now: () => Date.parse('2026-01-05T09:30:00.000Z'),
      tasks: [task({ id: 'tX' }), task({ id: 'tY' })],
      blocks: [
        block('x', { taskId: 'tX', startedAt: T('2026-01-05T09:25:00.000Z'), startsAt: T('2026-01-05T09:25:00.000Z'), endsAt: T('2026-01-05T10:25:00.000Z') }),
        block('y', { taskId: 'tY', pinned: false, engineKey: 'task:tY:0', googleEventId: null, googleCalendarId: null, startsAt: T('2026-01-05T09:20:00.000Z'), endsAt: T('2026-01-05T10:20:00.000Z') }),
      ],
    });
    expect((await t.send('POST', '/schedule/y/start')).statusCode).toBe(200);
    expect(await t.rowIds()).not.toContain('x');
    expect(t.h.pendingDeletes.ids()).toEqual(['cal-auto/g-x']);
    expect(t.seenAtRecord[0]).not.toContain('x');
  });
});

describe('(c) completion targets use isPinnedRow', () => {
  it('manual tracking: completing a task removes its legacy UN-pinned Started piece begun 3 minutes ago — recorded, after its delete', async () => {
    const t = harness({
      now: () => Date.parse('2026-01-05T09:03:00.000Z'),
      settings: settings({ requireStartToTrack: true }),
      blocks: [block('p', { pinned: false, startedAt: T('2026-01-05T09:00:00.000Z') })],
    });
    expect((await t.send('PATCH', '/tasks/t1', { status: 'completed' })).statusCode).toBe(200);
    expect(await t.rowIds()).toEqual([]);
    expect(t.h.pendingDeletes.ids()).toEqual(['cal-auto/g-p']);
    expect(t.seenAtRecord).toEqual([[]]);
  });
});

describe('(d) unpinning a Started block is refused', () => {
  it('400: no Google call, nothing recorded, the row stays', async () => {
    const t = harness({
      now: () => Date.parse('2026-01-04T20:00:00.000Z'),
      blocks: [block('s', { startedAt: T('2026-01-04T19:00:00.000Z'), startsAt: T('2026-01-05T09:00:00.000Z') })],
    });
    const res = await t.send('PATCH', '/schedule/s', { pinned: false });
    expect(res.statusCode).toBe(400);
    expect(t.calls()).toBe(0);
    expect(t.h.pendingDeletes.ids()).toEqual([]);
    expect(await t.rowIds()).toEqual(['s']);
  });
});
