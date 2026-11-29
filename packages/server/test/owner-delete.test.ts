import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Habit, ScheduledBlock, Settings, Task } from '@notreclaim/db';
import { GoogleApiError, GoogleNotConnectedError, GoogleTimeoutError, reconcile } from '@notreclaim/google';
import { createUserLock } from '../src/user-lock.js';
import { buildTestApp, tokenFor, type TestAppOptions } from './fakes.js';

/**
 * Deleting a task or habit removes the Google events of its blocks that end after now (owner
 * decision 2026-11-27 "Remove upcoming, keep past"): past events stay as a record. The rows are
 * read and the task/habit deleted (cascading to its rows) under the per-user lock, so no replan
 * can mirror a new block of it in between; the Google deletions run after the lock is released.
 * Best effort: 404/410 = already gone; the first other failure stops the loop with one warn line
 * saying how many were left behind; the route answers 204 either way.
 */

const T = (iso: string) => new Date(iso);
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const flush = async (n = 20) => { for (let i = 0; i < n; i++) await tick(); };
// FIXED_NOW (fakes.ts) = 2026-01-05T00:00:00.000Z

function block(over: Partial<ScheduledBlock> = {}): ScheduledBlock {
  return {
    id: 'b1', userId: 'u1', taskId: 't1', habitId: null, title: 'Focus',
    startsAt: T('2026-01-05T09:00:00.000Z'), endsAt: T('2026-01-05T09:30:00.000Z'),
    pinned: false, googleEventId: null, googleCalendarId: null, engineKey: null,
    startedAt: null, createdAt: new Date(0), updatedAt: new Date(0), ...over,
  };
}
const mirrored = (id: string, over: Partial<ScheduledBlock> = {}) =>
  block({ id, googleEventId: `g-${id}`, googleCalendarId: 'cal-auto', ...over });
const task = (over: Partial<Task> = {}): Task => ({
  id: 't1', userId: 'u1', title: 'Focus', priority: 1, sortOrder: 0, durationMs: 1800000, dueBy: null, notBefore: null,
  minChunkMs: 1800000, maxChunkMs: 1800000, categoryId: null, status: 'pending', completedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const habit = (over: Partial<Habit> = {}): Habit => ({
  id: 'h1', userId: 'u1', title: 'Walk', durationMs: 1800000, perPeriod: 3, periodType: 'week',
  eligibleDays: [1, 2, 3, 4, 5], preferredStartMinute: null, preferredEndMinute: null, priority: 1,
  status: 'active', createdAt: new Date(0), updatedAt: new Date(0), ...over,
} as unknown as Habit);
const settings: Settings = {
  id: 's1', userId: 'u1', timezone: 'utc',
  workingHours: [{ weekday: 1, startMinute: 540, endMinute: 1020 }] as unknown as Settings['workingHours'],
  horizonDays: 1, defaultMinChunkMs: 1800000, defaultMaxChunkMs: 1800000,
  meetingBufferMs: 0, taskBufferMs: 0, requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
  createdAt: new Date(0), updatedAt: new Date(0),
};

/** One task t1 (and t2) with: upcoming + in-progress mirrored rows, a past mirrored row, an unmirrored one; t2's row. */
function seededBlocks(owner: { taskId: string | null; habitId: string | null } = { taskId: 't1', habitId: null }) {
  return [
    mirrored('up', { ...owner, startsAt: T('2026-01-05T09:00:00.000Z'), endsAt: T('2026-01-05T09:30:00.000Z') }),
    mirrored('running', { ...owner, startsAt: T('2026-01-04T23:45:00.000Z'), endsAt: T('2026-01-05T00:15:00.000Z') }),
    mirrored('past', { ...owner, startsAt: T('2026-01-04T09:00:00.000Z'), endsAt: T('2026-01-04T09:30:00.000Z') }),
    // Ends exactly at now: past (only blocks that END AFTER now lose their event).
    mirrored('ended-now', { ...owner, startsAt: T('2026-01-04T23:30:00.000Z'), endsAt: T('2026-01-05T00:00:00.000Z') }),
    block({ id: 'local', ...owner, startsAt: T('2026-01-05T10:00:00.000Z'), endsAt: T('2026-01-05T10:30:00.000Z') }),
    mirrored('other', { taskId: 't2', habitId: null, startsAt: T('2026-01-05T11:00:00.000Z'), endsAt: T('2026-01-05T11:30:00.000Z') }),
  ];
}

function harness(opts: TestAppOptions & { onDelete?: (googleEventId: string) => Promise<void> | void } = {}) {
  const trace: string[] = [];
  const { onDelete, ...appOpts } = opts;
  // The real lock, counting the sections taken: `held()` proves no Google call runs under it.
  const lock = createUserLock();
  let lockSections = 0;
  const withUserLock = Object.assign(
    <R>(userId: string, fn: () => Promise<R>) => { lockSections += 1; return lock(userId, fn); },
    { held: lock.held },
  );
  const ctx = buildTestApp({
    settings,
    withUserLock,
    getAccessToken: async () => { trace.push('token'); return 'access-1'; },
    deleteEvent: async (_token, calendarId, googleEventId) => {
      await tick();
      trace.push(`google.deleteEvent ${calendarId}/${googleEventId} | lockHeld=${lock.held()}`);
      await onDelete?.(googleEventId);
    },
    ...appOpts,
  });
  const realTaskDelete = ctx.tasks.delete;
  ctx.tasks.delete = async (userId, id) => { trace.push(`tasks.delete ${id}`); return realTaskDelete(userId, id); };
  const realHabitDelete = ctx.habits.delete;
  ctx.habits.delete = async (userId, id) => { trace.push(`habits.delete ${id}`); return realHabitDelete(userId, id); };
  const realPurge = ctx.tasks.purgeCompletedBefore;
  ctx.tasks.purgeCompletedBefore = async (userId, cutoff) => { trace.push('tasks.purgeCompletedBefore'); return realPurge(userId, cutoff); };
  /** The reply only — the Google side runs detached (Review B). */
  const sendRaw = async (method: 'GET' | 'DELETE', url: string) => {
    const token = await tokenFor(ctx.app);
    return ctx.app.inject({ method, url, headers: { authorization: `Bearer ${token}` } });
  };
  /** The reply, then the detached Google side settled. */
  const send = async (method: 'GET' | 'DELETE', url: string) => {
    const res = await sendRaw(method, url);
    await flush(60);
    return res;
  };
  const rowIds = async () => (await ctx.scheduledBlocks.listByUserInRange('u1', new Date(0), new Date(8.64e15))).map((b) => b.id);
  return { ...ctx, trace, send, sendRaw, rowIds, lockSections: () => lockSections };
}

async function captureWarn(h: ReturnType<typeof harness>) {
  await h.app.ready();
  return vi.spyOn(h.app.log, 'warn');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('DELETE /tasks/:id removes the Google events of its upcoming and in-progress blocks', () => {
  it('deletes the task (its rows cascade) under the lock, THEN removes exactly the events of blocks ending after now, with the lock released; past events are kept', async () => {
    const h = harness({ tasks: [task(), task({ id: 't2' })], blocks: seededBlocks() });
    const warn = await captureWarn(h);

    const res = await h.send('DELETE', '/tasks/t1');

    expect(res.statusCode).toBe(204);
    expect(h.trace).toEqual([
      'tasks.delete t1',
      'token',
      'google.deleteEvent cal-auto/g-up | lockHeld=0',
      'google.deleteEvent cal-auto/g-running | lockHeld=0',
    ]);
    expect(await h.rowIds()).toEqual(['other']);
    expect(warn).not.toHaveBeenCalled();
    expect(h.emitted).toContainEqual({ type: 'task.changed', userId: 'u1', taskId: 't1', action: 'deleted' });
    expect(h.reconcileCalls).toHaveLength(1);
  });

  it('a task with no mirrored block left never looks up a token', async () => {
    const h = harness({ tasks: [task()], blocks: [block({ id: 'local' }), mirrored('past', { startsAt: T('2026-01-04T09:00:00.000Z'), endsAt: T('2026-01-04T09:30:00.000Z') })] });
    const res = await h.send('DELETE', '/tasks/t1');
    expect(res.statusCode).toBe(204);
    expect(h.trace).toEqual(['tasks.delete t1']);
  });

  it('an unknown task answers 404 with no token lookup and no Google call', async () => {
    const h = harness({ tasks: [task()], blocks: seededBlocks() });
    const res = await h.send('DELETE', '/tasks/nope');
    expect(res.statusCode).toBe(404);
    expect(h.trace).toEqual(['tasks.delete nope']);
    expect(h.reconcileCalls).toHaveLength(0);
  });

  it('a 404 or 410 from Google counts as already gone: the loop goes on, no warn line', async () => {
    const h = harness({
      tasks: [task()], blocks: seededBlocks(),
      onDelete: (id) => { if (id === 'g-up') throw new GoogleApiError(404, 'Not Found'); if (id === 'g-running') throw new GoogleApiError(410, 'Gone'); },
    });
    const warn = await captureWarn(h);
    const res = await h.send('DELETE', '/tasks/t1');
    expect(res.statusCode).toBe(204);
    expect(h.trace.filter((t) => t.startsWith('google'))).toHaveLength(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['a 5xx', new GoogleApiError(503, 'backend error')],
    ['a timeout', new GoogleTimeoutError(15_000)],
    ['a 401', new GoogleApiError(401, 'invalid credentials')],
    ['a 429', new GoogleApiError(429, 'rate limited')],
    ['a 403 usage limit', new GoogleApiError(403, 'rate limited', 'userRateLimitExceeded', 'usageLimits')],
    ['no answer at all', new TypeError('fetch failed')],
  ])('%s stops the loop: one warn line listing every event left (ids only), the task is still deleted, 204', async (_name, failure) => {
    const h = harness({ tasks: [task()], blocks: seededBlocks(), onDelete: (id) => { if (id === 'g-up') throw failure; } });
    const warn = await captureWarn(h);
    const res = await h.send('DELETE', '/tasks/t1');
    expect(res.statusCode).toBe(204);
    expect(h.trace.filter((t) => t.startsWith('google'))).toEqual(['google.deleteEvent cal-auto/g-up | lockHeld=0']); // g-running skipped
    expect(warn.mock.calls).toEqual([[
      { err: failure, userId: 'u1', taskId: 't1', left: 2, remaining: ['cal-auto/g-up', 'cal-auto/g-running'] },
      'google write-back failed: events of a deleted task or habit not removed remotely',
    ]]);
    expect(await h.rowIds()).toEqual(['other']);
  });

  it.each([
    ['a 403 about that event', new GoogleApiError(403, 'forbidden', 'forbiddenForNonOrganizer', 'calendar')],
    ['a 400', new GoogleApiError(400, 'bad request')],
  ])('%s is about that one event: the loop goes on; the warn line lists only it', async (_name, failure) => {
    const h = harness({ tasks: [task()], blocks: seededBlocks(), onDelete: (id) => { if (id === 'g-up') throw failure; } });
    const warn = await captureWarn(h);
    expect((await h.send('DELETE', '/tasks/t1')).statusCode).toBe(204);
    expect(h.trace.filter((t) => t.startsWith('google'))).toEqual([
      'google.deleteEvent cal-auto/g-up | lockHeld=0',
      'google.deleteEvent cal-auto/g-running | lockHeld=0',
    ]);
    expect(warn.mock.calls).toEqual([[
      { err: failure, userId: 'u1', taskId: 't1', left: 1, remaining: ['cal-auto/g-up'] },
      'google write-back failed: events of a deleted task or habit not removed remotely',
    ]]);
  });

  it('the reply does not wait for Google: 204 while the deletes are still pending; the loop then runs to completion', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = harness({ tasks: [task()], blocks: seededBlocks(), onDelete: () => gate });
    const res = await h.sendRaw('DELETE', '/tasks/t1');
    expect(res.statusCode).toBe(204);
    expect(await h.rowIds()).toEqual(['other']); // the database delete has committed
    await flush(20);
    expect(h.trace.filter((t) => t.startsWith('google'))).toEqual(['google.deleteEvent cal-auto/g-up | lockHeld=0']); // still pending
    expect(h.reconcileCalls).toHaveLength(1); // the follow-up replan did not wait either
    release();
    await flush(60);
    expect(h.trace.filter((t) => t.startsWith('google'))).toEqual([
      'google.deleteEvent cal-auto/g-up | lockHeld=0',
      'google.deleteEvent cal-auto/g-running | lockHeld=0',
    ]);
  });

  it('a failed token lookup (even "not connected": the rows carry Google ids) is one warn line with the count left', async () => {
    const notConnected = new GoogleNotConnectedError('u1');
    const h = harness({ tasks: [task()], blocks: seededBlocks(), getAccessToken: async () => { throw notConnected; } });
    const warn = await captureWarn(h);
    const res = await h.send('DELETE', '/tasks/t1');
    expect(res.statusCode).toBe(204);
    expect(h.trace).toEqual(['tasks.delete t1']);
    expect(warn.mock.calls).toEqual([[
      { err: notConnected, userId: 'u1', taskId: 't1', left: 2, remaining: ['cal-auto/g-up', 'cal-auto/g-running'] },
      'google write-back failed: events of a deleted task or habit not removed remotely',
    ]]);
  });

  it('waits for a replan holding the lock, and includes the block that replan mirrored meanwhile', async () => {
    const h = harness({ tasks: [task()], blocks: [] });
    let release!: () => void;
    const held = h.withUserLock('u1', async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      // The "replan" mirrors a new block of t1 while holding the lock.
      await h.scheduledBlocks.create('u1', { taskId: 't1', title: 'Focus', startsAt: T('2026-01-05T09:00:00.000Z'), endsAt: T('2026-01-05T09:30:00.000Z'), engineKey: 'task:t1:0', googleEventId: 'g-new', googleCalendarId: 'cal-auto' });
    });
    const pending = h.send('DELETE', '/tasks/t1');
    await flush();
    expect(h.trace).toEqual([]); // not even the task delete: everything waits for the lock
    release();
    await held;
    const res = await pending;
    expect(res.statusCode).toBe(204);
    expect(h.trace).toEqual(['tasks.delete t1', 'token', 'google.deleteEvent cal-auto/g-new | lockHeld=0']);
  });

  it('the clock is read inside the lock: a block that ended while the delete waited is past — its event is kept', async () => {
    let clock = Date.parse('2026-01-05T00:00:00.000Z');
    const h = harness({ tasks: [task()], blocks: seededBlocks(), now: () => clock });
    let release!: () => void;
    const held = h.withUserLock('u1', () => new Promise<void>((resolve) => { release = resolve; }));
    const pending = h.send('DELETE', '/tasks/t1');
    await flush();
    clock = Date.parse('2026-01-05T00:20:00.000Z'); // 'running' (to 00:15) ended while the delete waited
    release();
    await held;
    expect((await pending).statusCode).toBe(204);
    expect(h.trace.filter((t) => t.startsWith('google'))).toEqual(['google.deleteEvent cal-auto/g-up | lockHeld=0']);
  });

  it('only the deleted task\'s rows count: another row vanishing meanwhile (drift, outside the lock) is not touched on Google', async () => {
    const h = harness({ tasks: [task(), task({ id: 't2' })], blocks: seededBlocks() });
    const del = h.tasks.delete;
    h.tasks.delete = async (userId, id) => { await del(userId, id); await h.scheduledBlocks.delete('u1', 'other'); };
    expect((await h.send('DELETE', '/tasks/t1')).statusCode).toBe(204);
    expect(h.trace.filter((t) => t.startsWith('google'))).toEqual([
      'google.deleteEvent cal-auto/g-up | lockHeld=0',
      'google.deleteEvent cal-auto/g-running | lockHeld=0',
    ]);
  });

  it('a failed task delete removes no event', async () => {
    const h = harness({ tasks: [task()], blocks: seededBlocks() });
    h.tasks.delete = async () => { throw new Error('db down'); };
    const res = await h.send('DELETE', '/tasks/t1');
    expect(res.statusCode).toBe(500);
    expect(h.trace.filter((t) => t.startsWith('google') || t === 'token')).toEqual([]);
  });
});

describe('DELETE /habits/:id removes the Google events of its upcoming and in-progress blocks', () => {
  it('same rule as tasks: under the lock, then Google after it; past kept; 204', async () => {
    const h = harness({ habits: [habit()], blocks: seededBlocks({ taskId: null, habitId: 'h1' }) });
    const res = await h.send('DELETE', '/habits/h1');
    expect(res.statusCode).toBe(204);
    expect(h.trace).toEqual([
      'habits.delete h1',
      'token',
      'google.deleteEvent cal-auto/g-up | lockHeld=0',
      'google.deleteEvent cal-auto/g-running | lockHeld=0',
    ]);
    expect(await h.rowIds()).toEqual(['other']);
    expect(h.emitted).toContainEqual({ type: 'data.changed', userId: 'u1', resources: ['habits', 'schedule'] });
    expect(h.reconcileCalls).toHaveLength(1);
  });

  it('a Google failure warns with the habit id and the count left; 204', async () => {
    const failure = new GoogleApiError(500, 'backend error');
    const h = harness({ habits: [habit()], blocks: seededBlocks({ taskId: null, habitId: 'h1' }), onDelete: () => { throw failure; } });
    const warn = await captureWarn(h);
    expect((await h.send('DELETE', '/habits/h1')).statusCode).toBe(204);
    expect(warn.mock.calls).toEqual([[
      { err: failure, userId: 'u1', habitId: 'h1', left: 2, remaining: ['cal-auto/g-up', 'cal-auto/g-running'] },
      'google write-back failed: events of a deleted task or habit not removed remotely',
    ]]);
  });
});

describe('GET /tasks purge of tasks completed over 30 days ago', () => {
  const OLD = T('2025-11-01T00:00:00.000Z');
  const RECENT = T('2026-01-01T00:00:00.000Z');

  it('removes the events of the purged tasks\' future blocks (a pinned block survives completion), not those of a recent one', async () => {
    const h = harness({
      tasks: [task({ id: 't1', status: 'completed', completedAt: OLD }), task({ id: 't2', status: 'completed', completedAt: RECENT })],
      blocks: [
        mirrored('old-future', { taskId: 't1', pinned: true, startsAt: T('2026-02-01T09:00:00.000Z'), endsAt: T('2026-02-01T09:30:00.000Z') }),
        mirrored('old-past', { taskId: 't1', pinned: true, startsAt: T('2025-10-31T09:00:00.000Z'), endsAt: T('2025-10-31T09:30:00.000Z') }),
        mirrored('recent-future', { taskId: 't2', pinned: true, startsAt: T('2026-02-02T09:00:00.000Z'), endsAt: T('2026-02-02T09:30:00.000Z') }),
      ],
    });
    const res = await h.send('GET', '/tasks');
    expect(res.statusCode).toBe(200);
    expect(res.json().map((t: { id: string }) => t.id)).toEqual(['t2']);
    expect(h.trace).toEqual(['tasks.purgeCompletedBefore', 'token', 'google.deleteEvent cal-auto/g-old-future | lockHeld=0']);
    expect(await h.rowIds()).toEqual(['recent-future']);
    expect(h.emitted).toEqual([{ type: 'data.changed', userId: 'u1', resources: ['tasks', 'schedule'] }]);
  });

  it('a task un-completed between the peek and the purge keeps its rows AND their events', async () => {
    // Only events whose row the purge really removed are deleted (re-read under the lock).
    const h = harness({
      tasks: [task({ id: 't1', status: 'completed', completedAt: OLD }), task({ id: 't2', status: 'completed', completedAt: OLD })],
      blocks: [
        mirrored('b1', { taskId: 't1', pinned: true, startsAt: T('2026-02-01T09:00:00.000Z'), endsAt: T('2026-02-01T09:30:00.000Z') }),
        mirrored('b2', { taskId: 't2', pinned: true, startsAt: T('2026-02-02T09:00:00.000Z'), endsAt: T('2026-02-02T09:30:00.000Z') }),
      ],
    });
    const purge = h.tasks.purgeCompletedBefore;
    h.tasks.purgeCompletedBefore = async (userId, cutoff) => {
      await h.tasks.update(userId, 't1', { status: 'pending', completedAt: null }); // PATCH /tasks/t1 takes no lock
      return purge(userId, cutoff);
    };
    const res = await h.send('GET', '/tasks');
    expect(res.statusCode).toBe(200);
    expect(h.trace).toEqual(['tasks.purgeCompletedBefore', 'token', 'google.deleteEvent cal-auto/g-b2 | lockHeld=0']);
    expect(await h.rowIds()).toEqual(['b1']);
  });

  it('the peek reads ids only (Review B): never every completed task with its subtasks', async () => {
    const h = harness({ tasks: [task({ status: 'completed', completedAt: RECENT })] });
    const listByUser = vi.spyOn(h.tasks, 'listByUser');
    const peek = vi.spyOn(h.tasks, 'listCompletedIdsBefore');
    expect((await h.send('GET', '/tasks')).statusCode).toBe(200);
    expect(peek).toHaveBeenCalledWith('u1', new Date(h.FIXED_NOW - 30 * 24 * 60 * 60 * 1000));
    expect(listByUser.mock.calls.filter(([, opts]) => (opts as { status?: string } | undefined)?.status === 'completed')).toEqual([]);
  });

  it('nothing to purge: no purge, no lock, no token', async () => {
    // GET /tasks must not queue behind a running replan just to find nothing to purge.
    const h = harness({ tasks: [task({ status: 'completed', completedAt: RECENT })], blocks: [mirrored('b', { pinned: true })] });
    const res = await h.send('GET', '/tasks');
    expect(res.statusCode).toBe(200);
    expect(h.trace).toEqual([]);
    expect(h.lockSections()).toBe(0);
    expect(h.emitted).toEqual([]);
  });
});

/**
 * The delete against a REAL reconcile (google package) running at the same time, over the
 * test app's own repos and lock and one fake Google calendar. Reconcile holds rows in memory in
 * two places: drift (outside the lock: Google listing, then a row read, then per-row writes) and
 * compute + apply (inside the lock, which re-read everything). Neither may re-create a deleted
 * task's block or its event.
 */
describe('DELETE /tasks/:id while a Google replan is running', () => {
  type Gate = { armed: boolean; reached: Promise<void>; release: () => void };
  function gate(): Gate {
    let reach!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((r) => { reach = r; });
    const released = new Promise<void>((r) => { release = r; });
    const g: Gate & { wait: () => Promise<void> } = {
      armed: false, reached, release,
      wait: async () => { if (!g.armed) return; g.armed = false; reach(); await released; },
    };
    return g;
  }

  function world() {
    const calendar = new Map<string, { summary: string; start: string; end: string }>();
    let n = 0;
    const listGate = gate() as ReturnType<typeof gate> & { wait: () => Promise<void> };
    const insertGate = gate() as ReturnType<typeof gate> & { wait: () => Promise<void> };
    const rowReadGate = gate() as ReturnType<typeof gate> & { wait: () => Promise<void> };
    let inserts = 0;
    const client = {
      async listEvents() {
        const snapshot = [...calendar].map(([id, e]) => ({
          id, status: 'confirmed', summary: e.summary, start: { dateTime: e.start }, end: { dateTime: e.end },
        }));
        await listGate.wait();
        return { events: snapshot };
      },
      async createCalendar(): Promise<{ calendarId: string }> { throw new Error('unused: the user has a calendar'); },
      async insertEvent(_t: string, _c: string, ev: { summary: string; startDateTime: string; endDateTime: string }) {
        await insertGate.wait();
        inserts += 1;
        const id = `g${++n}`;
        calendar.set(id, { summary: ev.summary, start: ev.startDateTime, end: ev.endDateTime });
        return { googleEventId: id };
      },
      async updateEvent(_t: string, _c: string, id: string, ev: { summary: string; startDateTime: string; endDateTime: string }) {
        if (!calendar.has(id)) throw new GoogleApiError(404, 'Not Found');
        calendar.set(id, { summary: ev.summary, start: ev.startDateTime, end: ev.endDateTime });
      },
      async patchEvent(): Promise<void> { throw new Error('unused'); },
      async deleteEvent(_t: string, _c: string, id: string) { calendar.delete(id); },
    };
    const ctx = buildTestApp({
      settings: { ...settings, horizonDays: 2 },
      tasks: [task()],
      accessToken: 'access-1',
      deleteEvent: client.deleteEvent,
      users: [{
        id: 'u1', email: 'a@example.com', passwordHash: null, isAdmin: false, googleId: 'g-1',
        googleRefreshToken: 'enc', googleAuthBrokenAt: null, autoScheduledCalendarId: 'cal-auto',
        createdAt: new Date(0), updatedAt: new Date(0),
      } as never],
    });
    const readRows = ctx.scheduledBlocks.listByUserInRange;
    // Holds the next block read AFTER it has read: the reader then holds those rows in memory.
    ctx.scheduledBlocks.listByUserInRange = async (...args) => { const read = await readRows(...args); await rowReadGate.wait(); return read; };
    const replan = () => reconcile({
      client: client as never,
      tokens: { getAccessToken: async () => 'access-1' },
      users: ctx.users,
      scheduledBlocks: ctx.scheduledBlocks,
      schedulingRepos: {
        settings: ctx.settings, calendarEvents: ctx.calendarEvents, tasks: ctx.tasks,
        habits: ctx.habits, scheduledBlocks: ctx.scheduledBlocks, categories: ctx.categories,
      },
      exclusive: (fn) => ctx.withUserLock('u1', fn),
    }, 'u1', ctx.FIXED_NOW);
    const send = async (url: string) => ctx.app.inject({ method: 'DELETE', url, headers: { authorization: `Bearer ${await tokenFor(ctx.app)}` } });
    const rows = () => readRows('u1', new Date(0), new Date(8.64e15));
    return { ctx, calendar, client, replan, send, rows, listGate, insertGate, rowReadGate, inserts: () => inserts };
  }

  it('a replan holding the lock (mid-apply, inserting the task\'s event): the delete waits, then removes that event too', async () => {
    const w = world();
    w.insertGate.armed = true;
    const cycle = w.replan();
    await w.insertGate.reached; // apply, under the lock, is inserting t1's event
    const deleting = w.send('/tasks/t1');
    await flush();
    expect(await w.ctx.tasks.findById('u1', 't1')).not.toBeNull(); // the delete waits for the lock
    w.insertGate.release();
    expect(await cycle).toMatchObject({ created: 1 });
    expect((await deleting).statusCode).toBe(204);
    expect(await w.rows()).toEqual([]);
    expect([...w.calendar.keys()]).toEqual([]); // the event the replan just inserted is gone too
    // And the next cycle re-creates nothing.
    expect(await w.replan()).toMatchObject({ created: 0, deleted: 0 });
    expect(w.inserts()).toBe(1);
    expect([...w.calendar.keys()]).toEqual([]);
  });

  it('a replan in drift that listed Google before the delete: its apply re-reads, so nothing is re-created or re-mirrored', async () => {
    const w = world();
    await w.replan(); // t1 placed and mirrored (g1)
    expect([...w.calendar.keys()]).toEqual(['g1']);
    w.listGate.armed = true;
    const cycle = w.replan();
    await w.listGate.reached; // drift holds a listing that still shows g1
    expect((await w.send('/tasks/t1')).statusCode).toBe(204);
    expect([...w.calendar.keys()]).toEqual([]);
    w.listGate.release();
    expect(await cycle).toMatchObject({ created: 0, updated: 0, deleted: 0, pinnedSynced: 0 });
    expect(w.inserts()).toBe(1);
    expect([...w.calendar.keys()]).toEqual([]);
    expect(await w.rows()).toEqual([]);
  });

  it('a replan in drift that already read the rows: its write to the cascaded row fails THAT cycle with NotFound (as any cascade did before this change); nothing is re-created, the next cycle is clean', async () => {
    const w = world();
    await w.replan(); // g1 mirrored at the engine's slot
    // The user moved the event in Google: drift will want to pin the row at the new time.
    const g1 = w.calendar.get('g1')!;
    w.calendar.set('g1', { ...g1, start: '2026-01-05T15:00:00.000Z', end: '2026-01-05T15:30:00.000Z' });
    w.rowReadGate.armed = true;
    const cycle = w.replan();
    await w.rowReadGate.reached; // drift has listed Google (g1 moved) and holds t1's row
    expect((await w.send('/tasks/t1')).statusCode).toBe(204); // no lock held by drift: it completes
    expect([...w.calendar.keys()]).toEqual([]);
    w.rowReadGate.release();
    // Drift pins the stale row at Google's time: the row is gone, so the cycle fails before compute.
    await expect(cycle).rejects.toMatchObject({ name: 'NotFoundError' });
    expect(await w.rows()).toEqual([]);
    expect([...w.calendar.keys()]).toEqual([]);
    expect(await w.replan()).toMatchObject({ created: 0, deleted: 0 });
    expect(w.inserts()).toBe(1);
  });
});
