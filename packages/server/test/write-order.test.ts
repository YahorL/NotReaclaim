import { describe, it, expect, vi, afterEach } from 'vitest';
import { NotFoundError } from '@notreclaim/db';
import { GoogleApiError, GoogleAuthError, GoogleNotConnectedError, GoogleTimeoutError } from '@notreclaim/google';
import type { CalendarEvent, ScheduledBlock, Settings } from '@notreclaim/db';
import { buildTestApp, tokenFor, type TestAppOptions } from './fakes.js';

/**
 * Characterisation tests for the block and calendar routes: they pin TODAY's order of DB
 * writes, Google calls, `data.changed` announcements and replans, and which errors are
 * swallowed vs propagated — so moving this logic out of the handlers cannot silently reorder
 * it. The block routes' reads and writes run under the per-user lock (block-route-lock.test.ts
 * pins that); the traces here show the unlocked steps around it: the DELETE peek and the token
 * lookup, which both happen BEFORE the lock is taken. Some of the orders pinned here are known open defects (the Google delete runs BEFORE
 * the DB delete; Google is awaited before `data.changed`; the sweep is per row; the replan is
 * fire-and-forget). Those are fixed separately and on purpose: these tests change WITH that
 * fix, never in passing.
 */

type Ctx = ReturnType<typeof buildTestApp>;
type AnyFn = (...args: unknown[]) => Promise<unknown>;

const T = (iso: string) => new Date(iso);
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function block(over: Partial<ScheduledBlock> = {}): ScheduledBlock {
  return {
    id: 'b1', userId: 'u1', taskId: 't1', habitId: null, title: 'Focus',
    startsAt: T('2026-01-05T09:00:00.000Z'), endsAt: T('2026-01-05T09:30:00.000Z'),
    pinned: false, googleEventId: null, googleCalendarId: null, engineKey: null,
    startedAt: null, stoppedAt: null, createdAt: new Date(0), updatedAt: new Date(0), ...over,
  };
}
function settings(over: Partial<Settings> = {}): Settings {
  return {
    id: 's1', userId: 'u1', timezone: 'utc',
    workingHours: [{ weekday: 1, startMinute: 540, endMinute: 1020 }] as unknown as Settings['workingHours'],
    horizonDays: 1, defaultMinChunkMs: 1800000, defaultMaxChunkMs: 1800000,
    meetingBufferMs: 0, taskBufferMs: 0, requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
    createdAt: new Date(0), updatedAt: new Date(0), ...over,
  };
}
function event(over: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 'e1', userId: 'u1', googleCalendarId: 'primary', googleEventId: 'g1',
    title: 'Standup', source: 'app', kind: 'event',
    startsAt: T('2026-01-05T10:00:00.000Z'), endsAt: T('2026-01-05T10:30:00.000Z'),
    createdAt: new Date(0), updatedAt: new Date(0), ...over,
  };
}

/** Wrap repo methods so every call appends `<label>.<method> [id]` to the trace when it STARTS. */
function traceCalls(repo: object, label: string, methods: string[], trace: string[]): void {
  const r = repo as Record<string, AnyFn>;
  for (const m of methods) {
    const orig = r[m]!;
    r[m] = async (...args: unknown[]) => {
      trace.push(typeof args[1] === 'string' ? `${label}.${m} ${args[1]}` : `${label}.${m}`);
      return orig(...args);
    };
  }
}

/**
 * A test app whose repos, Google fakes and event bus all write into one ordered trace.
 * The Google fakes yield a macrotask first and record when they COMPLETE, together with what
 * the DB and the bus hold at that moment — so a Google call that is not awaited, or that runs
 * after a DB write it used to precede, shows up as a different trace.
 */
function harness(opts: TestAppOptions & { onGoogle?: (googleEventId: string) => Promise<void> } = {}) {
  const trace: string[] = [];
  let ctx: Ctx;
  let raw: { blocks: Ctx['scheduledBlocks']; events: Ctx['calendarEvents'] };
  const snapshot = async () => {
    const blocks = await raw.blocks.listByUserInRange('u1', new Date(0), new Date('9999-12-31T23:59:59.999Z'));
    const events = await raw.events.listByUserInRange('u1', new Date(0), new Date('9999-12-31T23:59:59.999Z'));
    const announced = ctx.emitted.filter((e) => e.type === 'data.changed').length;
    return `blocks=[${blocks.map((b) => b.id).join(',')}] events=[${events.map((e) => `${e.id}:${e.title}`).join(',')}]`
      + ` announced=${announced} replans=${ctx.reconcileCalls.length}`;
  };
  const { onGoogle, ...appOpts } = opts;
  ctx = buildTestApp({
    getAccessToken: async () => { trace.push('token'); return 'access-1'; },
    insertEvent: async (_t, calendarId, ev, insertOpts) => {
      await tick();
      trace.push(`google.insertEvent ${calendarId}${insertOpts?.id ? ` id=${insertOpts.id}` : ''} ${ev.summary} ${ev.startDateTime}..${ev.endDateTime} | ${await snapshot()}`);
      return { googleEventId: insertOpts?.id ?? 'g-new' };
    },
    deleteEvent: async (_t, calendarId, googleEventId) => {
      await tick();
      if (onGoogle) await onGoogle(googleEventId);
      trace.push(`google.deleteEvent ${calendarId}/${googleEventId} | ${await snapshot()}`);
    },
    patchEvent: async (_t, calendarId, googleEventId, ev) => {
      await tick();
      trace.push(`google.patchEvent ${calendarId}/${googleEventId} ${ev.summary} ${ev.startDateTime}..${ev.endDateTime} | ${await snapshot()}`);
    },
    ...appOpts,
  });
  raw = { blocks: { ...ctx.scheduledBlocks }, events: { ...ctx.calendarEvents } };
  ctx.events.subscribe((e) => {
    if (e.type === 'data.changed') trace.push(`emit data.changed [${e.resources.join(',')}] | replans=${ctx.reconcileCalls.length}`);
  });
  traceCalls(ctx.scheduledBlocks, 'blocks', ['listByUserInRange', 'findById', 'create', 'update', 'delete'], trace);
  traceCalls(ctx.calendarEvents, 'events', ['create', 'findById', 'update', 'rewriteOwnEdit', 'setGoogleIds', 'clearGoogleIds', 'delete'], trace);
  const send = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: Record<string, unknown>) => {
    const token = await tokenFor(ctx.app);
    return ctx.app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
  };
  const dataChangedCount = () => ctx.emitted.filter((e) => e.type === 'data.changed').length;
  return { ...ctx, trace, raw, send, dataChangedCount };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /schedule manual-mode sweep: order', () => {
  const wide = '?from=2026-01-01T00:00:00.000Z&to=2026-01-10T00:00:00.000Z';
  const manual = settings({ requireStartToTrack: true });

  it('looks up the token once before the lock, re-reads under it, deletes each discardable row, then awaits ITS Google delete, before touching the next row; announces once after the last Google call', async () => {
    const h = harness({
      settings: manual,
      blocks: [
        block({ id: 'a', startsAt: T('2026-01-04T09:00:00.000Z'), endsAt: T('2026-01-04T09:30:00.000Z'), googleEventId: 'g-a', googleCalendarId: 'cal-auto' }),
        // Habit block: never discarded (only task blocks are).
        block({ id: 'h', taskId: null, habitId: 'hab', startsAt: T('2026-01-04T10:00:00.000Z'), endsAt: T('2026-01-04T10:30:00.000Z'), googleEventId: 'g-h', googleCalendarId: 'cal-auto' }),
        // Started: it counts as spent time, so it stays.
        block({ id: 'k', startsAt: T('2026-01-04T11:00:00.000Z'), endsAt: T('2026-01-04T11:30:00.000Z'), startedAt: T('2026-01-04T11:00:00.000Z'), googleEventId: 'g-k', googleCalendarId: 'cal-auto' }),
        // An empty taskId is falsy: kept (the rule tests taskId truthiness).
        block({ id: 'blank', taskId: '', startsAt: T('2026-01-04T12:00:00.000Z'), endsAt: T('2026-01-04T12:30:00.000Z') }),
        // Ends exactly at now: discarded (endsAt <= now).
        block({ id: 'b', startsAt: T('2026-01-04T23:30:00.000Z'), endsAt: T('2026-01-05T00:00:00.000Z'), googleEventId: 'g-b', googleCalendarId: 'cal-auto' }),
        // In progress (ends after now): kept.
        block({ id: 'p', startsAt: T('2026-01-04T23:45:00.000Z'), endsAt: T('2026-01-05T00:30:00.000Z'), googleEventId: 'g-p', googleCalendarId: 'cal-auto' }),
        block({ id: 'f', startsAt: T('2026-01-06T09:00:00.000Z'), endsAt: T('2026-01-06T09:30:00.000Z') }),
      ],
    });
    const res = await h.send('GET', `/schedule${wide}`);
    expect(res.statusCode).toBe(200);
    expect((res.json() as ScheduledBlock[]).map((b) => b.id)).toEqual(['h', 'k', 'blank', 'p', 'f']);
    expect(h.trace).toEqual([
      'blocks.listByUserInRange',
      'token',
      'blocks.listByUserInRange',
      'blocks.delete a',
      'google.deleteEvent cal-auto/g-a | blocks=[h,k,blank,b,p,f] events=[] announced=0 replans=0',
      'blocks.delete b',
      'google.deleteEvent cal-auto/g-b | blocks=[h,k,blank,p,f] events=[] announced=0 replans=0',
      'emit data.changed [schedule] | replans=0',
      'blocks.listByUserInRange',
    ]);
    expect(h.reconcileCalls).toEqual([]);
  });

  it('a row another request already deleted (NotFound) is skipped: no Google call for it', async () => {
    const h = harness({
      settings: manual,
      blocks: [
        block({ id: 'a', startsAt: T('2026-01-04T09:00:00.000Z'), endsAt: T('2026-01-04T09:30:00.000Z'), googleEventId: 'g-a', googleCalendarId: 'cal-auto' }),
        block({ id: 'b', startsAt: T('2026-01-04T10:00:00.000Z'), endsAt: T('2026-01-04T10:30:00.000Z'), googleEventId: 'g-b', googleCalendarId: 'cal-auto' }),
      ],
      // A concurrent sweep removes 'b' while this one is busy with a's Google call.
      onGoogle: async (googleEventId) => { if (googleEventId === 'g-a') await h.raw.blocks.delete('u1', 'b'); },
    });
    const res = await h.send('GET', `/schedule${wide}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
    expect(h.trace).toEqual([
      'blocks.listByUserInRange',
      'token',
      'blocks.listByUserInRange',
      'blocks.delete a',
      'google.deleteEvent cal-auto/g-a | blocks=[] events=[] announced=0 replans=0',
      'blocks.delete b',
      'emit data.changed [schedule] | replans=0',
      'blocks.listByUserInRange',
    ]);
  });

  it('a NotFound row is not counted: when nothing else went, nothing is announced', async () => {
    const h = harness({
      settings: manual,
      blocks: [block({ id: 'a', startsAt: T('2026-01-04T09:00:00.000Z'), endsAt: T('2026-01-04T09:30:00.000Z'), googleEventId: 'g-a', googleCalendarId: 'cal-auto' })],
    });
    const traced = h.scheduledBlocks.delete;
    h.scheduledBlocks.delete = async (userId, id) => {
      await traced(userId, id);
      throw new NotFoundError(`ScheduledBlock ${id}`);
    };
    const res = await h.send('GET', `/schedule${wide}`);
    expect(res.statusCode).toBe(200);
    expect(h.trace).toEqual(['blocks.listByUserInRange', 'token', 'blocks.listByUserInRange', 'blocks.delete a', 'blocks.listByUserInRange']);
    expect(h.dataChangedCount()).toBe(0);
  });

  it('any other delete failure fails the GET (500); rows already swept stay swept and nothing is announced', async () => {
    const h = harness({
      settings: manual,
      blocks: [
        block({ id: 'a', startsAt: T('2026-01-04T09:00:00.000Z'), endsAt: T('2026-01-04T09:30:00.000Z'), googleEventId: 'g-a', googleCalendarId: 'cal-auto' }),
        block({ id: 'b', startsAt: T('2026-01-04T10:00:00.000Z'), endsAt: T('2026-01-04T10:30:00.000Z'), googleEventId: 'g-b', googleCalendarId: 'cal-auto' }),
      ],
    });
    const traced = h.scheduledBlocks.delete;
    h.scheduledBlocks.delete = async (userId, id) => {
      if (id !== 'b') return traced(userId, id);
      h.trace.push(`blocks.delete ${id}`);
      throw new Error('db down');
    };
    const res = await h.send('GET', `/schedule${wide}`);
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ code: 'internal_error', message: 'Internal Server Error' });
    expect(h.trace).toEqual([
      'blocks.listByUserInRange',
      'token',
      'blocks.listByUserInRange',
      'blocks.delete a',
      'google.deleteEvent cal-auto/g-a | blocks=[b] events=[] announced=0 replans=0',
      'blocks.delete b',
    ]);
    expect((await h.raw.blocks.listByUserInRange('u1', new Date(0), new Date('9999-12-31T23:59:59.999Z'))).map((b) => b.id)).toEqual(['b']);
    expect(h.dataChangedCount()).toBe(0);
  });

  it('a row with a googleEventId but no googleCalendarId is swept without a token lookup or Google call', async () => {
    const h = harness({
      settings: manual,
      blocks: [block({ id: 'a', startsAt: T('2026-01-04T09:00:00.000Z'), endsAt: T('2026-01-04T09:30:00.000Z'), googleEventId: 'g-a', googleCalendarId: null })],
    });
    const res = await h.send('GET', `/schedule${wide}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
    expect(h.trace).toEqual([
      'blocks.listByUserInRange',
      'blocks.listByUserInRange',
      'blocks.delete a',
      'emit data.changed [schedule] | replans=0',
      'blocks.listByUserInRange',
    ]);
  });
});

describe('POST /schedule/:id/start and /stop: time snapping', () => {
  it('Start on a block that has ended (endsAt <= now, here at and before now) is refused with 400, nothing written (owner decision 2026-12-06)', async () => {
    const h = harness({
      settings: settings(),
      blocks: [
        block({ id: 'past', startsAt: T('2026-01-04T23:00:00.000Z'), endsAt: T('2026-01-04T23:30:00.000Z') }),
        block({ id: 'edge', startsAt: T('2026-01-04T23:30:00.000Z'), endsAt: T('2026-01-05T00:00:00.000Z') }), // endsAt === now
      ],
    });
    for (const id of ['past', 'edge']) {
      const res = await h.send('POST', `/schedule/${id}/start`);
      expect(res.statusCode, id).toBe(400);
      expect(res.json(), id).toEqual({ code: 'bad_request', message: 'This block has already ended.' });
    }
  });

  it('manual tracking: Start on a running block that ends at or before round15(now) keeps its start, but still stamps startedAt and pins', async () => {
    const now = T('2026-01-04T23:56:00.000Z').getTime(); // round15 = 00:00
    const h = harness({
      settings: settings({ requireStartToTrack: true }), now: () => now,
      blocks: [block({ id: 'edge', startsAt: T('2026-01-04T23:30:00.000Z'), endsAt: T('2026-01-05T00:00:00.000Z') })], // endsAt === round15(now)
    });
    const edge = await h.send('POST', '/schedule/edge/start');
    expect(edge.statusCode).toBe(200);
    expect(edge.json()).toMatchObject({
      startsAt: '2026-01-04T23:30:00.000Z', endsAt: '2026-01-05T00:00:00.000Z', startedAt: '2026-01-04T23:56:00.000Z', pinned: true,
    });
  });

  it('Start reads the clock ONCE: startedAt is that raw instant, startsAt its round15 (manual tracking: automatic keeps a begun start since 2026-11-30); then announces, then replans', async () => {
    // The clock moves on every read: 00:08 (→ 00:15), then 00:23 (→ 00:30), …
    const reads = [T('2026-01-05T00:08:00.000Z'), T('2026-01-05T00:23:00.000Z'), T('2026-01-05T00:41:00.000Z')].map((d) => d.getTime());
    let i = 0;
    const h = harness({
      settings: settings({ requireStartToTrack: true }),
      blocks: [block({ id: 'b1', startsAt: T('2026-01-05T00:00:00.000Z'), endsAt: T('2026-01-05T01:00:00.000Z') })],
      now: () => reads[Math.min(i++, reads.length - 1)]!,
    });
    const res = await h.send('POST', '/schedule/b1/start');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      startsAt: '2026-01-05T00:15:00.000Z', endsAt: '2026-01-05T01:00:00.000Z', startedAt: '2026-01-05T00:08:00.000Z', pinned: true,
    });
    // Under the lock, after the row read: the blocks that ended in the last 7.5 minutes (Start never
    // moves the block back over them), then the other running pieces to end (manual tracking: the
    // Started ones, since 2026-11-30), then the Start write.
    expect(h.trace).toEqual(['blocks.findById b1', 'blocks.listByUserInRange', 'blocks.listByUserInRange', 'blocks.update b1', 'emit data.changed [schedule,tasks] | replans=0']);
    expect(h.reconcileCalls).toEqual([{ userId: 'u1', now: reads[1] }]);
  });

  it('Stop reads the clock ONCE and ends the block at its round15; then announces, then replans', async () => {
    const reads = [T('2026-01-05T00:08:00.000Z'), T('2026-01-05T00:23:00.000Z'), T('2026-01-05T00:41:00.000Z')].map((d) => d.getTime());
    let i = 0;
    const h = harness({
      settings: settings(),
      blocks: [block({ id: 'b1', startsAt: T('2026-01-04T23:00:00.000Z'), endsAt: T('2026-01-05T01:00:00.000Z'), startedAt: T('2026-01-04T23:00:00.000Z') })],
      now: () => reads[Math.min(i++, reads.length - 1)]!,
    });
    const res = await h.send('POST', '/schedule/b1/stop');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      startsAt: '2026-01-04T23:00:00.000Z', endsAt: '2026-01-05T00:15:00.000Z', startedAt: '2026-01-04T23:00:00.000Z', pinned: true,
    });
    // The blocks read decides the task's pause (stopPauseFor), before the write, under the lock.
    expect(h.trace).toEqual(['blocks.findById b1', 'blocks.listByUserInRange', 'blocks.update b1', 'emit data.changed [schedule,tasks] | replans=0']);
    expect(h.reconcileCalls).toEqual([{ userId: 'u1', now: reads[1] }]);
  });
});

describe('DELETE /schedule/:id: order', () => {
  const mirrored = block({ id: 'b1', pinned: true, googleEventId: 'g-1', googleCalendarId: 'cal-auto' });

  it('peeks, looks up the token, then re-reads and awaits the Google delete while the row still exists, then deletes the row, then announces, then (a future block: "not here") ONE replan', async () => {
    const h = harness({ settings: settings(), blocks: [mirrored] });
    const res = await h.send('DELETE', '/schedule/b1');
    expect(res.statusCode).toBe(204);
    expect(h.trace).toEqual([
      'blocks.findById b1',
      'token',
      'blocks.findById b1',
      'google.deleteEvent cal-auto/g-1 | blocks=[b1] events=[] announced=0 replans=0',
      'blocks.delete b1',
      'emit data.changed [schedule,tasks] | replans=0',
    ]);
    expect(h.reconcileCalls).toHaveLength(1);
  });

  it('a mirrored, ENDED Started block (removed from the record): the same order, then ONE replan after the announcement', async () => {
    const h = harness({ settings: settings(), blocks: [{ ...mirrored, startedAt: new Date('2026-01-05T09:00:00.000Z') }], now: () => T('2026-01-05T10:00:00.000Z').getTime() });
    const res = await h.send('DELETE', '/schedule/b1');
    expect(res.statusCode).toBe(204);
    expect(h.trace).toEqual([
      'blocks.findById b1',
      'token',
      'blocks.findById b1',
      'google.deleteEvent cal-auto/g-1 | blocks=[b1] events=[] announced=0 replans=0',
      'blocks.delete b1',
      'emit data.changed [schedule,tasks] | replans=0',
    ]);
    expect(h.reconcileCalls).toHaveLength(1);
  });

  it('an unknown id never reaches for a token: the peek 404s before any delete, nothing is announced', async () => {
    const h = harness({ settings: settings(), blocks: [mirrored] });
    const res = await h.send('DELETE', '/schedule/nope');
    expect(res.statusCode).toBe(404);
    expect(h.trace).toEqual(['blocks.findById nope']);
    expect(h.dataChangedCount()).toBe(0);
  });

  it('a row that vanishes during the Google call (drift): Google delete already done, the delete still succeeded — 204 and announced', async () => {
    const h = harness({ settings: settings(), blocks: [mirrored] });
    const traced = h.scheduledBlocks.delete;
    h.scheduledBlocks.delete = async (userId, id) => {
      await traced(userId, id);
      throw new NotFoundError(`ScheduledBlock ${id}`);
    };
    const res = await h.send('DELETE', '/schedule/b1');
    expect(res.statusCode).toBe(204);
    expect(h.trace).toEqual([
      'blocks.findById b1',
      'token',
      'blocks.findById b1',
      'google.deleteEvent cal-auto/g-1 | blocks=[b1] events=[] announced=0 replans=0',
      'blocks.delete b1',
      'emit data.changed [schedule,tasks] | replans=0',
    ]);
    expect(h.dataChangedCount()).toBe(1);
  });

  it('a row with a googleEventId but no googleCalendarId never reaches for a token: the row is deleted, then announced', async () => {
    const h = harness({ settings: settings(), blocks: [block({ id: 'b1', pinned: true, googleEventId: 'g-1', googleCalendarId: null })] });
    const res = await h.send('DELETE', '/schedule/b1');
    expect(res.statusCode).toBe(204);
    expect(h.trace).toEqual([
      'blocks.findById b1',
      'blocks.findById b1',
      'blocks.delete b1',
      'emit data.changed [schedule,tasks] | replans=0',
    ]);
    expect(await h.raw.blocks.listByUserInRange('u1', new Date(0), new Date('9999-12-31T23:59:59.999Z'))).toEqual([]);
  });
});

describe('POST /calendar/events: order', () => {
  // Non-canonical instants (no milliseconds): the Google insert gets the body's strings verbatim.
  const body = { title: 'Standup', startsAt: '2026-01-06T09:00:00Z', endsAt: '2026-01-06T09:30:00Z' };

  /** The created row is handed out as a detached copy, so only setGoogleIds' return can carry the ids. */
  function detachCreate(h: ReturnType<typeof harness>) {
    const traced = h.calendarEvents.create;
    h.calendarEvents.create = async (userId, data) => ({ ...(await traced(userId, data)) });
  }

  // C9 (hazard 6.4): the event's id (nre + the row's uuid) is stored on the row BEFORE the
  // insert, so a sync that lists the new event meanwhile matches this row (no second, read-only
  // row), and no DB write follows a successful insert (nothing to lose after it).
  const NRE = 'nre63616c2d31'; // eventIdFor('appEvent', 'cal-1')

  it('commits the row, looks up the token, stores the event id, THEN inserts under it, THEN announces and replans; the reply carries the ids', async () => {
    const h = harness();
    detachCreate(h);
    const res = await h.send('POST', '/calendar/events', body);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ id: 'cal-1', googleCalendarId: 'primary', googleEventId: NRE, startsAt: '2026-01-06T09:00:00.000Z' });
    expect(h.trace).toEqual([
      'events.create',
      'token',
      'events.setGoogleIds cal-1',
      `google.insertEvent primary id=${NRE} Standup 2026-01-06T09:00:00Z..2026-01-06T09:30:00Z | blocks=[] events=[cal-1:Standup] announced=0 replans=0`,
      'emit data.changed [calendarEvents,schedule] | replans=0',
    ]);
    expect(h.reconcileCalls).toHaveLength(1);
  });

  it('a failing id pre-store makes no insert at all (nothing can be orphaned): 201 with null ids, one warn line', async () => {
    const h = harness();
    detachCreate(h);
    const dbDown = new Error('db down');
    h.calendarEvents.setGoogleIds = async () => { throw dbDown; };
    await h.app.ready();
    const warn = vi.spyOn(h.app.log, 'warn');
    const res = await h.send('POST', '/calendar/events', body);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ id: 'cal-1', googleCalendarId: null, googleEventId: null });
    expect(h.trace.some((t) => t.startsWith('google.'))).toBe(false);
    expect(warn.mock.calls).toEqual([[{ err: dbDown, eventId: 'cal-1' }, 'google write-back failed: event not mirrored']]);
  });

  it('an insert answered 409 (the id exists: an earlier attempt landed) adopts the event with a PATCH; the ids stay', async () => {
    const h = harness({
      insertEvent: async () => { throw new GoogleApiError(409, 'duplicate', 'duplicate', 'global'); },
    });
    detachCreate(h);
    const res = await h.send('POST', '/calendar/events', body);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ googleCalendarId: 'primary', googleEventId: NRE });
    expect(h.trace.filter((t) => t.startsWith('google.')).map((t) => t.split(' | ')[0])).toEqual([
      `google.patchEvent primary/${NRE} Standup 2026-01-06T09:00:00Z..2026-01-06T09:30:00Z`,
    ]);
  });

  it.each([
    ['a 403', new GoogleApiError(403, 'forbidden')],
    ['a 400', new GoogleApiError(400, 'bad request')],
  ])('a definite refusal (%s) clears the ids again: 201 with null ids, one warn line', async (_name, refusal) => {
    const h = harness({ insertEvent: async () => { throw refusal; } });
    detachCreate(h);
    await h.app.ready();
    const warn = vi.spyOn(h.app.log, 'warn');
    const res = await h.send('POST', '/calendar/events', body);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ googleCalendarId: null, googleEventId: null });
    expect(h.trace).toEqual(['events.create', 'token', 'events.setGoogleIds cal-1', 'events.clearGoogleIds cal-1', 'emit data.changed [calendarEvents,schedule] | replans=0']);
    expect(warn.mock.calls).toEqual([[{ err: refusal, eventId: 'cal-1' }, 'google write-back failed: event not mirrored']]);
  });

  it.each([
    ['a timeout (the insert may have landed)', new GoogleTimeoutError(15_000)],
    ['a 5xx (it may have been applied)', new GoogleApiError(503, 'backend error')],
    ['a network failure', new TypeError('fetch failed')],
  ])('%s keeps the ids: a later edit or delete then targets the right event', async (_name, failure) => {
    const h = harness({ insertEvent: async () => { throw failure; } });
    detachCreate(h);
    const res = await h.send('POST', '/calendar/events', body);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ googleCalendarId: 'primary', googleEventId: NRE });
    expect(h.trace).not.toContain('events.clearGoogleIds cal-1');
  });

  it('blocked time: create, announce, replan — no token, no Google', async () => {
    const h = harness();
    const res = await h.send('POST', '/calendar/events', { ...body, kind: 'blocked' });
    expect(res.statusCode).toBe(201);
    expect(h.trace).toEqual(['events.create', 'emit data.changed [calendarEvents,schedule] | replans=0']);
    expect(h.reconcileCalls).toHaveLength(1);
  });
});

describe('PATCH /calendar/events/:id: order', () => {
  /** findById hands out a detached snapshot, so the pre-update row and the updated row differ. */
  function detachFind(h: ReturnType<typeof harness>) {
    const traced = h.calendarEvents.findById;
    h.calendarEvents.findById = async (userId, id) => {
      const row = await traced(userId, id);
      return row ? { ...row } : row;
    };
  }

  it('commits the update, awaits the Google patch with the MERGED values, re-writes the row once (the app\'s edit wins), THEN announces and replans; replies with the updated row', async () => {
    const h = harness({ settings: settings(), calendarEvents: [event()] });
    detachFind(h);
    const res = await h.send('PATCH', '/calendar/events/e1', { title: 'Renamed', startsAt: '2026-01-05T09:00:00Z' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 'e1', title: 'Renamed', startsAt: '2026-01-05T09:00:00.000Z', endsAt: '2026-01-05T10:30:00.000Z' });
    expect(h.trace).toEqual([
      'events.findById e1',
      'events.update e1',
      'token',
      'google.patchEvent primary/g1 Renamed 2026-01-05T09:00:00.000Z..2026-01-05T10:30:00.000Z | blocks=[] events=[e1:Renamed] announced=0 replans=0',
      // After a successful patch: the same merged values again, so the row's updatedAt is later
      // than any sync listing that could predate the patch — only while the row still holds
      // this request's write, or the pre-edit values a stale listing put back (Review B).
      'events.rewriteOwnEdit e1',
      'emit data.changed [calendarEvents,schedule] | replans=0',
    ]);
    expect(h.reconcileCalls).toHaveLength(1);
  });

  // Re-review B: a listing taken after this request's write but before its patch reached Google
  // still shows the PRE-EDIT values; its upsert (let through by the guard: the row was written
  // before the listing) lands between the patch and the re-write. The re-write recognises the
  // pre-edit values and puts the edit back at once.
  it('a stale sync upsert landing between the update and the patch is re-written over at once (the row holds the pre-edit values)', async () => {
    let ctx!: ReturnType<typeof harness>;
    const h = harness({
      settings: settings(), calendarEvents: [event()],
      patchEvent: async () => {
        // The poller's upsert of a listing taken before this edit (it ignores app rows only when
        // they are newer than the listing; this one predates the edit) writes the old values.
        await ctx.raw.events.update('u1', 'e1', { title: 'Standup', startsAt: T('2026-01-05T10:00:00.000Z') });
      },
    });
    ctx = h;
    const res = await h.send('PATCH', '/calendar/events/e1', { title: 'Renamed', startsAt: '2026-01-05T09:00:00Z' });
    expect(res.json()).toMatchObject({ title: 'Renamed', startsAt: '2026-01-05T09:00:00.000Z' });
    expect(await h.raw.events.findById('u1', 'e1')).toMatchObject({ title: 'Renamed', startsAt: T('2026-01-05T09:00:00.000Z') });
  });

  /** PATCHes whose Google calls answer in a chosen order (each held until released). */
  function overlapping() {
    const gates = new Map<string, () => void>();
    const googleTitles: string[] = [];
    const h = harness({
      settings: settings(), calendarEvents: [event()],
      patchEvent: async (_t, _c, _id, ev) => {
        googleTitles.push(ev.summary);
        await new Promise<void>((resolve) => gates.set(ev.summary, resolve));
      },
    });
    const send = (title: string) => h.send('PATCH', '/calendar/events/e1', { title });
    const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };
    const answer = async (title: string) => { gates.get(title)!(); await settle(); };
    return { h, send, settle, answer, googleTitles, row: () => h.raw.events.findById('u1', 'e1') };
  }

  it('A then B, Google answers A FIRST (after B is written): A misses (B is newer), B re-writes itself — row B', async () => {
    const o = overlapping();
    const a = o.send('A'); await o.settle();
    const b = o.send('B'); await o.settle();
    await o.answer('A'); await o.answer('B');
    await Promise.all([a, b]);
    expect(o.googleTitles).toEqual(['A', 'B']);
    expect(await o.row()).toMatchObject({ title: 'B' });
  });

  it('three overlapping edits answered out of order: the last write wins in the row', async () => {
    const o = overlapping();
    const a = o.send('A'); await o.settle();
    const b = o.send('B'); await o.settle();
    const c = o.send('C'); await o.settle();
    await o.answer('C'); await o.answer('A'); await o.answer('B');
    await Promise.all([a, b, c]);
    expect(await o.row()).toMatchObject({ title: 'C' });
  });

  it('an edit, then a DELETE while its patch is in flight: the re-write never resurrects the row', async () => {
    const o = overlapping();
    const a = o.send('A'); await o.settle();
    expect((await o.h.send('DELETE', '/calendar/events/e1')).statusCode).toBe(204);
    await o.answer('A');
    expect((await a).statusCode).toBe(200);
    expect(await o.row()).toBeNull();
  });

  it('two overlapping edits (A, then B while A\'s Google call is pending; Google answers A last): A does not re-write over B — row and Google both say B', async () => {
    let releaseA!: () => void;
    const aPending = new Promise<void>((resolve) => { releaseA = resolve; });
    const googleTitles: string[] = [];
    const h = harness({
      settings: settings(), calendarEvents: [event()],
      patchEvent: async (_t, _c, _id, ev) => {
        googleTitles.push(ev.summary); // Google applies A, then B …
        if (ev.summary === 'A') await aPending; // … but answers A last
      },
    });
    const a = h.send('PATCH', '/calendar/events/e1', { title: 'A' });
    for (let i = 0; i < 20; i++) await tick();
    expect((await h.send('PATCH', '/calendar/events/e1', { title: 'B' })).statusCode).toBe(200);
    releaseA();
    expect((await a).statusCode).toBe(200);
    expect(googleTitles).toEqual(['A', 'B']);
    expect(await h.raw.events.findById('u1', 'e1')).toMatchObject({ title: 'B' });
  });

  it.each([
    ['the patch fails', { patchEvent: async () => { throw new GoogleApiError(503, 'backend error'); } }],
    ['the row was never mirrored', { calendarEvents: [event({ googleEventId: null, googleCalendarId: null })] }],
  ])('no re-write when %s', async (_name, over) => {
    const h = harness({ settings: settings(), calendarEvents: [event()], ...over });
    const res = await h.send('PATCH', '/calendar/events/e1', { title: 'Renamed' });
    expect(res.statusCode).toBe(200);
    expect(h.trace.filter((t) => t === 'events.update e1')).toHaveLength(1);
  });

  it('an inverted merged range replies 400 invalid_range before any write', async () => {
    const h = harness({ settings: settings(), calendarEvents: [event()] });
    const res = await h.send('PATCH', '/calendar/events/e1', { endsAt: '2026-01-05T09:00:00.000Z' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ code: 'invalid_range', message: 'endsAt must be after startsAt' });
    expect(h.trace).toEqual(['events.findById e1']);
    expect(h.reconcileCalls).toEqual([]);
  });
});

describe('DELETE /calendar/events/:id: order', () => {
  it('awaits the Google delete while the row still exists, then deletes the row, then announces and replans', async () => {
    const h = harness({ settings: settings(), calendarEvents: [event()] });
    const res = await h.send('DELETE', '/calendar/events/e1');
    expect(res.statusCode).toBe(204);
    expect(h.trace).toEqual([
      'events.findById e1',
      'token',
      'google.deleteEvent primary/g1 | blocks=[] events=[e1:Standup] announced=0 replans=0',
      'events.delete e1',
      'emit data.changed [calendarEvents,schedule] | replans=0',
    ]);
    expect(h.reconcileCalls).toHaveLength(1);
  });

  it('an unknown id 404s before anything else', async () => {
    const h = harness({ settings: settings(), calendarEvents: [event()] });
    const res = await h.send('DELETE', '/calendar/events/nope');
    expect(res.statusCode).toBe(404);
    expect(h.trace).toEqual(['events.findById nope']);
  });

  it('a row with a googleEventId but no googleCalendarId never reaches for a token: the row is deleted, then announced and replanned', async () => {
    const h = harness({ settings: settings(), calendarEvents: [event({ googleEventId: 'g1', googleCalendarId: null })] });
    const res = await h.send('DELETE', '/calendar/events/e1');
    expect(res.statusCode).toBe(204);
    expect(h.trace).toEqual([
      'events.findById e1',
      'events.delete e1',
      'emit data.changed [calendarEvents,schedule] | replans=0',
    ]);
    expect(await h.raw.events.listByUserInRange('u1', new Date(0), new Date('9999-12-31T23:59:59.999Z'))).toEqual([]);
    expect(h.reconcileCalls).toHaveLength(1);
  });
});

describe('Google write-back failures are swallowed with a warn line', () => {
  const googleDown = new Error('google down');
  const failing = {
    insertEvent: async () => { throw googleDown; },
    deleteEvent: async () => { throw googleDown; },
    patchEvent: async () => { throw googleDown; },
  };

  async function sendAndCaptureWarn(h: ReturnType<typeof harness>, ...args: Parameters<ReturnType<typeof harness>['send']>) {
    await h.app.ready();
    const warn = vi.spyOn(h.app.log, 'warn');
    const res = await h.send(...args);
    return { res, calls: warn.mock.calls };
  }

  it('GET /schedule sweep', async () => {
    const h = harness({
      ...failing,
      settings: settings({ requireStartToTrack: true }),
      blocks: [block({ id: 'a', startsAt: T('2026-01-04T09:00:00.000Z'), endsAt: T('2026-01-04T09:30:00.000Z'), googleEventId: 'g-a', googleCalendarId: 'cal-auto' })],
    });
    const { res, calls } = await sendAndCaptureWarn(h, 'GET', '/schedule');
    expect(res.statusCode).toBe(200);
    expect(calls).toEqual([[{ err: googleDown, blockId: 'a' }, 'google write-back failed: discarded block event not removed remotely']]);
    expect(h.dataChangedCount()).toBe(1);
  });

  it('GET /schedule sweep with no Google account (the token lookup fails)', async () => {
    const notConnected = new Error('not connected');
    const h = harness({
      getAccessToken: async () => { throw notConnected; },
      settings: settings({ requireStartToTrack: true }),
      blocks: [block({ id: 'a', startsAt: T('2026-01-04T09:00:00.000Z'), endsAt: T('2026-01-04T09:30:00.000Z'), googleEventId: 'g-a', googleCalendarId: 'cal-auto' })],
    });
    const { res, calls } = await sendAndCaptureWarn(h, 'GET', '/schedule');
    expect(res.statusCode).toBe(200);
    expect(calls).toEqual([[{ err: notConnected, blockId: 'a' }, 'google write-back failed: discarded block event not removed remotely']]);
  });

  it('DELETE /schedule/:id', async () => {
    const h = harness({ ...failing, settings: settings(), blocks: [block({ id: 'b1', googleEventId: 'g-1', googleCalendarId: 'cal-auto' })] });
    const { res, calls } = await sendAndCaptureWarn(h, 'DELETE', '/schedule/b1');
    expect(res.statusCode).toBe(204);
    expect(calls).toEqual([[{ err: googleDown, blockId: 'b1' }, 'google write-back failed: block event not removed remotely']]);
  });

  it('POST /calendar/events (insert fails)', async () => {
    const h = harness({ ...failing });
    const { res, calls } = await sendAndCaptureWarn(h, 'POST', '/calendar/events', { title: 'Standup', startsAt: '2026-01-06T09:00:00.000Z', endsAt: '2026-01-06T09:30:00.000Z' });
    expect(res.statusCode).toBe(201);
    expect(calls).toEqual([[{ err: googleDown, eventId: 'cal-1' }, 'google write-back failed: event not mirrored']]);
  });

  it('POST /calendar/events (storing the event id before the insert fails)', async () => {
    const dbDown = new Error('db down');
    const h = harness();
    h.calendarEvents.setGoogleIds = async () => { throw dbDown; };
    const { res, calls } = await sendAndCaptureWarn(h, 'POST', '/calendar/events', { title: 'Standup', startsAt: '2026-01-06T09:00:00.000Z', endsAt: '2026-01-06T09:30:00.000Z' });
    expect(res.statusCode).toBe(201);
    expect(calls).toEqual([[{ err: dbDown, eventId: 'cal-1' }, 'google write-back failed: event not mirrored']]);
  });

  it('POST /calendar/events by a user with no Google account: no warn line, 201, null ids', async () => {
    // Every event such a user creates would otherwise log a full warn with a stack.
    const h = harness({ getAccessToken: async () => { throw new GoogleNotConnectedError('u1'); } });
    const { res, calls } = await sendAndCaptureWarn(h, 'POST', '/calendar/events', { title: 'Standup', startsAt: '2026-01-06T09:00:00.000Z', endsAt: '2026-01-06T09:30:00.000Z' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ googleEventId: null, googleCalendarId: null });
    expect(calls).toEqual([]);
  });

  it('POST /calendar/events with a broken Google connection still warns', async () => {
    const broken = new GoogleAuthError('invalid_grant');
    const h = harness({ getAccessToken: async () => { throw broken; } });
    const { res, calls } = await sendAndCaptureWarn(h, 'POST', '/calendar/events', { title: 'Standup', startsAt: '2026-01-06T09:00:00.000Z', endsAt: '2026-01-06T09:30:00.000Z' });
    expect(res.statusCode).toBe(201);
    expect(calls).toEqual([[{ err: broken, eventId: 'cal-1' }, 'google write-back failed: event not mirrored']]);
  });

  // A row that carries Google ids while the account is gone: its Google copy goes stale or is
  // orphaned, so those stay loud.
  it.each([
    ['PATCH', '/calendar/events/e1', { title: 'Renamed' }, 200, 'google write-back failed: event edit not mirrored'],
    ['DELETE', '/calendar/events/e1', undefined, 204, 'google write-back failed: event not removed remotely'],
  ] as const)('%s %s of a mirrored event with no Google account still warns', async (method, url, payload, status, message) => {
    const notConnected = new GoogleNotConnectedError('u1');
    const h = harness({ getAccessToken: async () => { throw notConnected; }, settings: settings(), calendarEvents: [event()] });
    const { res, calls } = await sendAndCaptureWarn(h, method, url, payload);
    expect(res.statusCode).toBe(status);
    expect(calls).toEqual([[{ err: notConnected, eventId: 'e1' }, message]]);
  });

  it('PATCH /calendar/events/:id', async () => {
    const h = harness({ ...failing, settings: settings(), calendarEvents: [event()] });
    const { res, calls } = await sendAndCaptureWarn(h, 'PATCH', '/calendar/events/e1', { title: 'Renamed' });
    expect(res.statusCode).toBe(200);
    expect(calls).toEqual([[{ err: googleDown, eventId: 'e1' }, 'google write-back failed: event edit not mirrored']]);
  });

  it('DELETE /calendar/events/:id', async () => {
    const h = harness({ ...failing, settings: settings(), calendarEvents: [event()] });
    const { res, calls } = await sendAndCaptureWarn(h, 'DELETE', '/calendar/events/e1');
    expect(res.statusCode).toBe(204);
    expect(calls).toEqual([[{ err: googleDown, eventId: 'e1' }, 'google write-back failed: event not removed remotely']]);
  });
});

describe('mutation routes reply without waiting for their replan (fire-and-forget)', () => {
  const cases: Array<{ name: string; method: 'POST' | 'PATCH' | 'DELETE'; url: string; payload?: Record<string, unknown>; status: number }> = [
    { name: 'POST /schedule', method: 'POST', url: '/schedule', payload: { taskId: 't1', startsAt: '2026-01-05T11:00:00.000Z', endsAt: '2026-01-05T11:30:00.000Z' }, status: 201 },
    { name: 'PATCH /schedule/:id', method: 'PATCH', url: '/schedule/b1', payload: { pinned: true }, status: 200 },
    { name: 'POST /schedule/:id/start', method: 'POST', url: '/schedule/b1/start', status: 200 },
    { name: 'POST /schedule/:id/stop', method: 'POST', url: '/schedule/b1/stop', status: 200 },
    { name: 'POST /calendar/events', method: 'POST', url: '/calendar/events', payload: { title: 'Standup', startsAt: '2026-01-06T09:00:00.000Z', endsAt: '2026-01-06T09:30:00.000Z' }, status: 201 },
    { name: 'PATCH /calendar/events/:id', method: 'PATCH', url: '/calendar/events/e1', payload: { title: 'Renamed' }, status: 200 },
    { name: 'DELETE /calendar/events/:id', method: 'DELETE', url: '/calendar/events/e1', status: 204 },
  ];

  it.each(cases)('$name', async (c) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const h = harness({
      settings: settings(),
      tasks: [{
        id: 't1', userId: 'u1', title: 'T', priority: 1, sortOrder: 0, durationMs: 1800000, dueBy: null, notBefore: null, pausedUntil: null,
        minChunkMs: 1800000, maxChunkMs: 1800000, categoryId: null, status: 'pending', completedAt: null,
        createdAt: new Date(0), updatedAt: new Date(0),
      }],
      blocks: [block({ id: 'b1', startsAt: T('2026-01-04T23:00:00.000Z'), endsAt: T('2026-01-05T01:00:00.000Z') })],
      calendarEvents: [event()],
      replanGate: () => held,
    });
    const res = await h.send(c.method, c.url, c.payload);
    expect(res.statusCode).toBe(c.status);
    // The replan has been invoked but is still held, and the reply is already out.
    expect(h.reconcileCalls).toHaveLength(1);
    expect(h.emitted.some((e) => e.type === 'schedule.updated')).toBe(false);
    release();
    await vi.waitFor(() => expect(h.emitted.some((e) => e.type === 'schedule.updated')).toBe(true));
  });
});
