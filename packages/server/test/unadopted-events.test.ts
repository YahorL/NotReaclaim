import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ScheduledBlock, Settings, Task, User } from '@notreclaim/db';
import { GoogleApiError, GoogleAuthError, GoogleGrantRevokedError, GoogleNotConnectedError, eventIdFor, reconcile } from '@notreclaim/google';
import { buildTestApp, tokenFor, type TestAppOptions } from './fakes.js';

/**
 * Review A (MEDIUM): a block's insert under its row-derived id can land while its reply or the id
 * write is lost; the row then holds NO id until a later cycle adopts the event. If the row is
 * removed before that — by DELETE /schedule/:id, an unpin that removes it, the short-piece removal
 * of Start next or of completing its task, or deleting its task or habit — nothing references the
 * event any more and it stays in Google, so the block shows twice once it is planned again. Every
 * such server path now records, after the lock, the derived id of each removed row that held no id
 * and had not ended as a speculative pending delete (spec 2026-11-30), then asks Google once: 404/410
 * = nothing there (forgotten); anything else stays recorded for reconcile's drain. Nothing at all
 * for a user without Google or without a NotReclaim calendar yet.
 */

const T = (iso: string) => new Date(iso);
// FIXED_NOW = 2026-01-05T00:00:00.000Z

const connected = (over: Partial<User> = {}): User => ({
  id: 'u1', email: 'a@example.com', passwordHash: null, isAdmin: false, googleId: 'g-1',
  googleRefreshToken: 'enc', googleAuthBrokenAt: null, autoScheduledCalendarId: 'cal-auto',
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
} as User);
function block(over: Partial<ScheduledBlock> = {}): ScheduledBlock {
  return {
    id: 'b1', userId: 'u1', taskId: 't1', habitId: null, title: 'Focus',
    startsAt: T('2026-01-05T09:00:00.000Z'), endsAt: T('2026-01-05T09:30:00.000Z'),
    pinned: true, googleEventId: null, googleCalendarId: null, engineKey: null,
    startedAt: null, stoppedAt: null, createdAt: new Date(0), updatedAt: new Date(0), ...over,
  };
}
const settings: Settings = {
  id: 's1', userId: 'u1', timezone: 'utc',
  workingHours: [{ weekday: 1, startMinute: 540, endMinute: 1020 }] as unknown as Settings['workingHours'],
  horizonDays: 1, defaultMinChunkMs: 1800000, defaultMaxChunkMs: 1800000,
  meetingBufferMs: 0, taskBufferMs: 0, requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
  createdAt: new Date(0), updatedAt: new Date(0),
};
const task = (over: Partial<Task> = {}): Task => ({
  id: 't1', userId: 'u1', title: 'Focus', priority: 1, sortOrder: 0, durationMs: 1800000, dueBy: null, notBefore: null, pausedUntil: null,
  minChunkMs: 1800000, maxChunkMs: 1800000, categoryId: null, status: 'pending', completedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});

function harness(opts: TestAppOptions = {}) {
  const deleted: Array<[string, string]> = [];
  let tokenLookups = 0;
  const ctx = buildTestApp({
    settings, tasks: [task()], users: [connected()],
    getAccessToken: async () => { tokenLookups += 1; return 'access-1'; },
    deleteEvent: async (_t, calendarId, googleEventId) => { deleted.push([calendarId, googleEventId]); },
    ...opts,
  });
  /** The reply only: the clean-up runs detached (re-review B). */
  const sendRaw = async (method: 'DELETE' | 'PATCH' | 'POST', url: string, payload?: Record<string, unknown>) =>
    ctx.app.inject({ method, url, headers: { authorization: `Bearer ${await tokenFor(ctx.app)}` }, ...(payload ? { payload } : {}) });
  /** The reply, then the detached clean-up settled. */
  const send = async (method: 'DELETE' | 'PATCH' | 'POST', url: string, payload?: Record<string, unknown>) => {
    const res = await sendRaw(method, url, payload);
    for (let i = 0; i < 60; i++) await new Promise<void>((r) => setImmediate(r));
    return res;
  };
  return { ...ctx, deleted, send, sendRaw, tokenLookups: () => tokenLookups };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('removing a block row that holds no Google id also removes its row-derived event', () => {
  it('DELETE /schedule/:id of a future row with no id: the derived event is deleted in the NotReclaim calendar (recorded, then forgotten)', async () => {
    const recorded: string[] = [];
    const h = harness({ blocks: [block()] });
    h.pendingDeletes.onEnqueue = (_u, refs) => { recorded.push(...refs.map((r) => `${r.calendarId}/${r.eventId}${r.speculative ? '?' : ''}`)); };
    expect((await h.send('DELETE', '/schedule/b1')).statusCode).toBe(204);
    expect(h.deleted).toEqual([['cal-auto', eventIdFor('block', 'b1')]]);
    expect(await h.scheduledBlocks.findById('u1', 'b1')).toBeNull();
    expect(recorded).toEqual([`cal-auto/${eventIdFor('block', 'b1')}?`]);
    expect(h.pendingDeletes.ids()).toEqual([]);
  });

  it('a user without Google (even one who still has a calendar id from an earlier link): no token lookup, no call, no warn line', async () => {
    const h = harness({ blocks: [block()], users: [connected({ googleRefreshToken: null })] });
    await h.app.ready();
    const warn = vi.spyOn(h.app.log, 'warn');
    expect((await h.send('DELETE', '/schedule/b1')).statusCode).toBe(204);
    expect(h.tokenLookups()).toBe(0);
    expect(h.deleted).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    expect(h.pendingDeletes.ids()).toEqual([]); // nothing recorded: nothing could ever drain it
  });

  it('a connected user with no NotReclaim calendar yet (nothing can have been inserted): no call', async () => {
    const h = harness({ blocks: [block()], users: [connected({ autoScheduledCalendarId: null })] });
    await h.send('DELETE', '/schedule/b1');
    expect(h.tokenLookups()).toBe(0);
    expect(h.deleted).toEqual([]);
  });

  it('the bound: a row that has already ended is history — no call', async () => {
    const h = harness({ blocks: [block({ startsAt: T('2026-01-04T09:00:00.000Z'), endsAt: T('2026-01-04T09:30:00.000Z') })] });
    await h.send('DELETE', '/schedule/b1');
    expect(h.tokenLookups()).toBe(0);
    expect(h.deleted).toEqual([]);
  });

  it('a 404 (nothing was there — the usual answer) is silent', async () => {
    const h = harness({ blocks: [block()], deleteEvent: async () => { throw new GoogleApiError(404, 'Not Found'); } });
    await h.app.ready();
    const warn = vi.spyOn(h.app.log, 'warn');
    expect((await h.send('DELETE', '/schedule/b1')).statusCode).toBe(204);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a failed token lookup ("not connected" or any other) is silent: the derived id stays recorded for the drain', async () => {
    for (const failure of [new GoogleNotConnectedError('u1'), new Error('token endpoint down')]) {
      const h = harness({ blocks: [block()], getAccessToken: async () => { throw failure; } });
      await h.app.ready();
      const warn = vi.spyOn(h.app.log, 'warn');
      expect((await h.send('DELETE', '/schedule/b1')).statusCode).toBe(204);
      expect(warn).not.toHaveBeenCalled();
      expect(h.pendingDeletes.ids()).toEqual([`cal-auto/${eventIdFor('block', 'b1')}?`]);
    }
  });

  it('a mirrored row is unchanged: its stored event is deleted, no derived call', async () => {
    const h = harness({ blocks: [block({ googleEventId: 'g-b1', googleCalendarId: 'cal-auto' })] });
    await h.send('DELETE', '/schedule/b1');
    expect(h.deleted).toEqual([['cal-auto', 'g-b1']]);
  });

  // Each site's own rows: the row it removes holds no Google id and has not ended.
  const startNext = {
    now: () => Date.parse('2026-01-05T09:30:00.000Z'),
    tasks: [task({ id: 'tX' }), task({ id: 'tY' })],
    blocks: [
      block({ id: 'x', taskId: 'tX', startedAt: T('2026-01-05T09:25:00.000Z'), startsAt: T('2026-01-05T09:25:00.000Z'), endsAt: T('2026-01-05T10:25:00.000Z') }),
      block({ id: 'y', taskId: 'tY', pinned: false, engineKey: 'task:tY:0', startsAt: T('2026-01-05T11:00:00.000Z'), endsAt: T('2026-01-05T12:00:00.000Z') }),
    ],
  };
  const shortPiece = (status: string) => ({
    now: () => Date.parse('2026-01-05T09:03:00.000Z'),
    blocks: [block({ id: 'p', pinned: false, engineKey: 'task:t1:0', startsAt: T('2026-01-05T09:00:00.000Z'), endsAt: T('2026-01-05T10:00:00.000Z') })],
    status,
  });
  it.each([
    ['DELETE /schedule/:id', 'DELETE', '/schedule/b1', undefined, { blocks: [block()] }],
    ['PATCH unpin that removes the block', 'PATCH', '/schedule/b1', { pinned: false }, { blocks: [block()] }],
    ['POST /schedule/:id/start (Start next removes a short piece)', 'POST', '/schedule/y/start', undefined, startNext],
    ['completing a task (its short running piece is removed)', 'PATCH', '/tasks/t1', { status: 'completed' }, shortPiece('completed')],
    ['backlogging a task (its short running piece is removed)', 'PATCH', '/tasks/t1', { status: 'backlog' }, shortPiece('backlog')],
  ] as const)('%s answers without waiting for the clean-up; it still runs to the end', async (_name, method, url, payload, setup) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started = 0;
    let finished = 0;
    const { status: _status, ...opts } = setup as typeof setup & { status?: string };
    const h = harness({ ...(opts as object), deleteEvent: async () => { started += 1; await gate; finished += 1; } });
    const res = await h.sendRaw(method, url, payload);
    expect([200, 204]).toContain(res.statusCode);
    for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r));
    expect(started).toBe(1); // the Google call is pending, the reply is out
    expect(finished).toBe(0);
    release();
    for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r));
    expect(finished).toBe(1); // the clean-up still ran to the end
  });

  it('a broken Google connection (flagged): no token lookup, no call, no warn line — recorded for after the reconnect', async () => {
    const h = harness({ blocks: [block()], users: [connected({ googleAuthBrokenAt: new Date(0) })] });
    await h.app.ready();
    const warn = vi.spyOn(h.app.log, 'warn');
    expect((await h.send('DELETE', '/schedule/b1')).statusCode).toBe(204);
    expect(h.tokenLookups()).toBe(0);
    expect(h.deleted).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    expect(h.pendingDeletes.ids()).toEqual([`cal-auto/${eventIdFor('block', 'b1')}?`]);
  });

  it('a token lookup that finds the grant revoked, or another auth failure: silent, recorded', async () => {
    for (const failure of [new GoogleGrantRevokedError(), new GoogleAuthError('token endpoint down')]) {
      const h = harness({ blocks: [block()], getAccessToken: async () => { throw failure; } });
      await h.app.ready();
      const warn = vi.spyOn(h.app.log, 'warn');
      await h.send('DELETE', '/schedule/b1');
      expect(warn).not.toHaveBeenCalled();
      expect(h.pendingDeletes.ids()).toEqual([`cal-auto/${eventIdFor('block', 'b1')}?`]);
    }
  });

  it('PATCH unpin that removes a hand-placed, not begun block with no id: the derived event goes too', async () => {
    const h = harness({ blocks: [block()] });
    expect((await h.send('PATCH', '/schedule/b1', { pinned: false })).statusCode).toBe(200);
    expect(h.deleted).toEqual([['cal-auto', eventIdFor('block', 'b1')]]);
  });

  it('completing a task removes its short running piece with no id: the derived event goes too', async () => {
    const h = harness({
      now: () => Date.parse('2026-01-05T09:03:00.000Z'),
      blocks: [block({ id: 'p', pinned: false, engineKey: 'task:t1:0', startsAt: T('2026-01-05T09:00:00.000Z'), endsAt: T('2026-01-05T10:00:00.000Z') })],
    });
    expect((await h.send('PATCH', '/tasks/t1', { status: 'completed' })).statusCode).toBe(200);
    expect(await h.scheduledBlocks.findById('u1', 'p')).toBeNull();
    expect(h.deleted).toEqual([['cal-auto', eventIdFor('block', 'p')]]);
  });

  it('Start next removes a Started block begun under 7.5 minutes ago with no id: the derived event goes too', async () => {
    const h = harness({
      now: () => Date.parse('2026-01-05T09:30:00.000Z'),
      tasks: [task({ id: 'tX' }), task({ id: 'tY' })],
      blocks: [
        block({ id: 'x', taskId: 'tX', startedAt: T('2026-01-05T09:25:00.000Z'), startsAt: T('2026-01-05T09:25:00.000Z'), endsAt: T('2026-01-05T10:25:00.000Z') }),
        block({ id: 'y', taskId: 'tY', pinned: false, engineKey: 'task:tY:0', startsAt: T('2026-01-05T11:00:00.000Z'), endsAt: T('2026-01-05T12:00:00.000Z') }),
      ],
    });
    expect((await h.send('POST', '/schedule/y/start')).statusCode).toBe(200);
    expect(await h.scheduledBlocks.findById('u1', 'x')).toBeNull();
    expect(h.deleted).toEqual([['cal-auto', eventIdFor('block', 'x')]]);
  });

  it('deleting a task: the derived events of its future rows with no id go too; a past one is left', async () => {
    const h = harness({
      blocks: [
        block({ id: 'f' }),
        block({ id: 'past', startsAt: T('2026-01-04T09:00:00.000Z'), endsAt: T('2026-01-04T09:30:00.000Z') }),
        block({ id: 'm', googleEventId: 'g-m', googleCalendarId: 'cal-auto', startsAt: T('2026-01-05T11:00:00.000Z'), endsAt: T('2026-01-05T11:30:00.000Z') }),
      ],
    });
    expect((await h.send('DELETE', '/tasks/t1')).statusCode).toBe(204);
    expect(h.deleted).toEqual([['cal-auto', eventIdFor('block', 'f')], ['cal-auto', 'g-m']]);
  });
});

describe('the reviewer\'s scenario through a real reconcile: DELETE, then a re-plan → exactly ONE event', () => {
  it('insert landed, id write lost; the user deletes the block; the next replan plans the task again: one live event', async () => {
    const events = new Map<string, unknown>();
    const client = {
      async listEvents() { return { events: [...events.keys()].map((id) => ({ id, status: 'confirmed', summary: 'Focus', start: { dateTime: '2026-01-05T09:00:00.000Z' }, end: { dateTime: '2026-01-05T09:30:00.000Z' } })) }; },
      async createCalendar(): Promise<{ calendarId: string }> { throw new Error('unused'); },
      async calendarExists() { return true; },
      async insertEvent(_t: string, _c: string, _ev: unknown, opts?: { id?: string }) {
        const id = opts!.id!;
        if (events.has(id)) throw new GoogleApiError(409, 'duplicate', 'duplicate', 'global');
        events.set(id, {});
        return { googleEventId: id };
      },
      async updateEvent(_t: string, _c: string, id: string) { if (!events.has(id)) throw new GoogleApiError(404, 'Not Found'); },
      async patchEvent(): Promise<void> {},
      async deleteEvent(_t: string, _c: string, id: string) { events.delete(id); },
    };
    const h = harness({ tasks: [task({ dueBy: T('2026-01-05T17:00:00.000Z') })], deleteEvent: client.deleteEvent });
    const cycle = () => reconcile({
      client: client as never, tokens: { getAccessToken: async () => 'access-1' }, users: h.users,
      scheduledBlocks: h.scheduledBlocks,
      schedulingRepos: { settings: h.settings, calendarEvents: h.calendarEvents, tasks: h.tasks, habits: h.habits, scheduledBlocks: h.scheduledBlocks, categories: h.categories },
    }, 'u1', h.FIXED_NOW);

    // Cycle 1: the row is saved, its insert lands, the id write is lost.
    const update = h.scheduledBlocks.update;
    h.scheduledBlocks.update = async (u, id, data) => {
      if (data.googleEventId) { h.scheduledBlocks.update = update; throw Object.assign(new Error('Connection reset'), { code: 'P1017' }); }
      return update(u, id, data);
    };
    await expect(cycle()).rejects.toThrow('Connection reset');
    const [row] = await h.scheduledBlocks.listByUserInRange('u1', new Date(0), new Date('9999-12-31T23:59:59.999Z'));
    expect(row!.googleEventId).toBeNull();
    expect([...events.keys()]).toEqual([eventIdFor('block', row!.id)]);

    expect((await h.send('DELETE', `/schedule/${row!.id}`)).statusCode).toBe(204);
    expect([...events.keys()]).toEqual([]);

    await cycle(); // the task is planned again: a new row, a new event
    const rows = await h.scheduledBlocks.listByUserInRange('u1', new Date(0), new Date('9999-12-31T23:59:59.999Z'));
    expect(rows).toHaveLength(1);
    expect([...events.keys()]).toEqual([eventIdFor('block', rows[0]!.id)]);
  });
});
