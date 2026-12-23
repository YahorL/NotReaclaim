import { describe, it, expect, vi, afterEach } from 'vitest';
import type { CalendarEvent, Habit, ScheduledBlock, Settings, Task, User } from '@notreclaim/db';
import { GoogleApiError, eventIdFor } from '@notreclaim/google';
import { buildTestApp, fakePendingDeleteRepo, tokenFor, type TestAppOptions } from './fakes.js';

/**
 * Pending Google deletes (spec 2026-11-30): every site that removes a row whose Google event was
 * not confirmed removed records it AFTER its own row delete committed — never before. A crash
 * between the two steps must leave at worst an orphan event (as before), never a pending delete
 * for a LIVE row's event (the drain would delete it, the next drift would then delete the row).
 * Per site, both orders of failure:
 *  - the row delete fails (the process "dies" at the first step) → nothing is recorded;
 *  - at the moment the entry is recorded, the row is already gone; and when recording fails
 *    (the process "dies" at the second step) the row stays deleted and the request still succeeds.
 */

const T = (iso: string) => new Date(iso);
const flush = async (n = 60) => { for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r)); };
// FIXED_NOW = 2026-01-05T00:00:00.000Z

const user = (over: Partial<User> = {}): User => ({
  id: 'u1', email: 'a@example.com', passwordHash: null, isAdmin: false, googleId: 'g-1',
  googleRefreshToken: 'enc', googleAuthBrokenAt: null, autoScheduledCalendarId: 'cal-auto',
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
} as User);
const block = (id: string, over: Partial<ScheduledBlock> = {}): ScheduledBlock => ({
  id, userId: 'u1', taskId: 't1', habitId: null, title: 'Focus',
  startsAt: T('2026-01-05T09:00:00.000Z'), endsAt: T('2026-01-05T09:30:00.000Z'),
  pinned: true, googleEventId: `g-${id}`, googleCalendarId: 'cal-auto', engineKey: null,
  startedAt: null, stoppedAt: null, createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const task = (over: Partial<Task> = {}): Task => ({
  id: 't1', userId: 'u1', title: 'Focus', priority: 1, sortOrder: 0, durationMs: 1800000, dueBy: null, notBefore: null, pausedUntil: null,
  minChunkMs: 1800000, maxChunkMs: 1800000, categoryId: null, status: 'pending', completedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const habit = (): Habit => ({
  id: 'h1', userId: 'u1', title: 'Walk', durationMs: 1800000, perPeriod: 3, periodType: 'week',
  eligibleDays: [1, 2, 3, 4, 5], preferredStartMinute: null, preferredEndMinute: null, priority: 1,
  status: 'active', createdAt: new Date(0), updatedAt: new Date(0),
} as unknown as Habit);
const settings = (over: Partial<Settings> = {}): Settings => ({
  id: 's1', userId: 'u1', timezone: 'utc',
  workingHours: [{ weekday: 1, startMinute: 540, endMinute: 1020 }] as unknown as Settings['workingHours'],
  horizonDays: 1, defaultMinChunkMs: 1800000, defaultMaxChunkMs: 1800000,
  meetingBufferMs: 0, taskBufferMs: 0, requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const appEvent: CalendarEvent = {
  id: 'e1', userId: 'u1', googleCalendarId: 'primary', googleEventId: 'g-e1', title: 'Standup', source: 'app', kind: 'event',
  startsAt: T('2026-01-05T10:00:00.000Z'), endsAt: T('2026-01-05T10:30:00.000Z'), createdAt: new Date(0), updatedAt: new Date(0),
};

type Built = ReturnType<typeof buildTestApp>;
interface Site {
  name: string;
  method: 'GET' | 'DELETE' | 'PATCH' | 'POST';
  url: string;
  payload?: Record<string, unknown>;
  opts: TestAppOptions;
  /** Whether the removed row still exists. */
  rowExists: (h: Built) => Promise<boolean>;
  /** Make the site's row delete fail (the first step). */
  failRowDelete: (h: Built) => void;
  /** What ends up recorded when Google refuses for now. */
  recorded: string[];
}

const crash = () => { throw new Error('crash: the process died here'); };
const blockGone = (id: string) => async (h: Built) => (await h.scheduledBlocks.findById('u1', id)) != null;
const failBlockDelete = (h: Built) => { h.scheduledBlocks.delete = async () => crash(); };

const sites: Site[] = [
  {
    name: 'DELETE /schedule/:id', method: 'DELETE', url: '/schedule/b1',
    opts: { blocks: [block('b1')] }, rowExists: blockGone('b1'), failRowDelete: failBlockDelete, recorded: ['cal-auto/g-b1'],
  },
  {
    name: 'PATCH unpin that removes the block', method: 'PATCH', url: '/schedule/b1', payload: { pinned: false },
    opts: { blocks: [block('b1')] }, rowExists: blockGone('b1'), failRowDelete: failBlockDelete, recorded: ['cal-auto/g-b1'],
  },
  {
    name: 'POST /schedule/:id/start (Start next removes a short Started block)', method: 'POST', url: '/schedule/y/start',
    opts: {
      now: () => Date.parse('2026-01-05T09:30:00.000Z'),
      tasks: [task({ id: 'tX' }), task({ id: 'tY' })],
      blocks: [
        block('x', { taskId: 'tX', startedAt: T('2026-01-05T09:25:00.000Z'), startsAt: T('2026-01-05T09:25:00.000Z'), endsAt: T('2026-01-05T10:25:00.000Z') }),
        block('y', { taskId: 'tY', pinned: false, engineKey: 'task:tY:0', googleEventId: null, googleCalendarId: null, startsAt: T('2026-01-05T11:00:00.000Z'), endsAt: T('2026-01-05T12:00:00.000Z') }),
      ],
    },
    rowExists: blockGone('x'), failRowDelete: failBlockDelete, recorded: ['cal-auto/g-x'],
  },
  {
    name: 'completing a task (its short running piece is removed)', method: 'PATCH', url: '/tasks/t1', payload: { status: 'completed' },
    opts: {
      now: () => Date.parse('2026-01-05T09:03:00.000Z'),
      blocks: [block('p', { pinned: false, engineKey: 'task:t1:0', startsAt: T('2026-01-05T09:00:00.000Z'), endsAt: T('2026-01-05T10:00:00.000Z') })],
    },
    rowExists: blockGone('p'), failRowDelete: failBlockDelete, recorded: ['cal-auto/g-p'],
  },
  {
    name: 'the manual-mode sweep in GET /schedule', method: 'GET', url: '/schedule?from=2026-01-01T00:00:00.000Z&to=2026-01-10T00:00:00.000Z',
    opts: {
      settings: settings({ requireStartToTrack: true }),
      blocks: [block('missed', { pinned: false, engineKey: 'task:t1:0', startsAt: T('2026-01-04T09:00:00.000Z'), endsAt: T('2026-01-04T09:30:00.000Z') })],
    },
    rowExists: blockGone('missed'), failRowDelete: failBlockDelete, recorded: ['cal-auto/g-missed'],
  },
  {
    name: 'DELETE /tasks/:id', method: 'DELETE', url: '/tasks/t1',
    opts: { blocks: [block('b1')] }, rowExists: blockGone('b1'),
    failRowDelete: (h) => { h.tasks.delete = async () => crash(); }, recorded: ['cal-auto/g-b1'],
  },
  {
    name: 'DELETE /habits/:id', method: 'DELETE', url: '/habits/h1',
    opts: { habits: [habit()], blocks: [block('b1', { taskId: null, habitId: 'h1' })] }, rowExists: blockGone('b1'),
    failRowDelete: (h) => { h.habits.delete = async () => crash(); }, recorded: ['cal-auto/g-b1'],
  },
  {
    name: 'the 30-day purge in GET /tasks', method: 'GET', url: '/tasks',
    opts: {
      tasks: [task({ status: 'completed', completedAt: T('2025-11-01T00:00:00.000Z') })],
      blocks: [block('b1', { startsAt: T('2026-02-01T09:00:00.000Z'), endsAt: T('2026-02-01T09:30:00.000Z') })],
    },
    rowExists: blockGone('b1'),
    failRowDelete: (h) => { h.tasks.purgeCompletedBefore = async () => crash(); }, recorded: ['cal-auto/g-b1'],
  },
  {
    name: 'DELETE /calendar/events/:id (an app event on the primary calendar)', method: 'DELETE', url: '/calendar/events/e1',
    opts: { calendarEvents: [appEvent] },
    rowExists: async (h) => (await h.calendarEvents.findById('u1', 'e1')) != null,
    failRowDelete: (h) => { h.calendarEvents.delete = async () => crash(); }, recorded: ['primary/g-e1'],
  },
  {
    name: 'DELETE /schedule/:id of a never-sent row (its derived id, speculative)', method: 'DELETE', url: '/schedule/n1',
    opts: { blocks: [block('n1', { googleEventId: null, googleCalendarId: null })] }, rowExists: blockGone('n1'),
    failRowDelete: failBlockDelete, recorded: [`cal-auto/${eventIdFor('block', 'n1')}?`],
  },
];

function harness(site: Site, pendingDeletes = fakePendingDeleteRepo()) {
  // Fresh rows per test: the fake repositories update seeded objects in place, and a block a
  // previous test Started would change what Start does (it keeps an already-Started block).
  const copy = <T extends object>(xs: T[] | undefined) => xs?.map((x) => ({ ...x }));
  const opts: TestAppOptions = {
    ...site.opts, blocks: copy(site.opts.blocks), tasks: copy(site.opts.tasks), habits: copy(site.opts.habits),
    calendarEvents: copy(site.opts.calendarEvents),
  };
  const h = buildTestApp({
    settings: settings(), tasks: [task()], users: [user()], accessToken: 'access-1',
    // Google cannot take the delete now: every site leaves it recorded.
    deleteEvent: async () => { throw new GoogleApiError(503, 'backend error'); },
    pendingDeletes,
    ...Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)),
  });
  const send = async () => {
    const res = await h.app.inject({
      method: site.method, url: site.url, headers: { authorization: `Bearer ${await tokenFor(h.app)}` },
      ...(site.payload ? { payload: site.payload } : {}),
    });
    await flush();
    return res;
  };
  return { h, send };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('every site records a pending delete only AFTER its row delete committed', () => {
  it.each(sites.map((s) => [s.name, s] as const))('%s: Google refuses for now → the event is recorded', async (_n, site) => {
    const { h, send } = harness(site);
    const res = await send();
    expect(res.statusCode).toBeLessThan(300);
    expect(await site.rowExists(h)).toBe(false);
    expect(h.pendingDeletes.ids()).toEqual(site.recorded);
  });

  it.each(sites.map((s) => [s.name, s] as const))('%s: the row delete fails (death at step 1) → nothing recorded', async (_n, site) => {
    const { h, send } = harness(site);
    site.failRowDelete(h);
    await send();
    expect(await site.rowExists(h)).toBe(true);
    expect(h.pendingDeletes.ids()).toEqual([]);
  });

  it.each(sites.map((s) => [s.name, s] as const))('%s: when the entry is recorded the row is already gone; recording failing (death at step 2) keeps the delete and the answer', async (_n, site) => {
    const seen: boolean[] = [];
    let h!: Built;
    const pending = fakePendingDeleteRepo({
      onEnqueue: async () => { seen.push(await site.rowExists(h)); throw new Error('crash: the process died here'); },
    });
    const built = harness(site, pending);
    h = built.h;
    await h.app.ready();
    const warn = vi.spyOn(h.app.log, 'warn');
    const res = await built.send();
    expect(seen).toEqual([false]); // recorded after the delete, once
    expect(res.statusCode).toBeLessThan(300);
    expect(await site.rowExists(h)).toBe(false);
    expect(pending.ids()).toEqual([]);
    expect(warn.mock.calls.some(([, m]) => m === 'google: pending event deletes not recorded')).toBe(true);
  });

  it.each(sites.map((s) => [s.name, s] as const))('%s: while Google is marked unreachable for the user, no token lookup and no Google call — recorded at once, no warn line', async (_n, site) => {
    let lookups = 0;
    let calls = 0;
    const { h, send } = harness({
      ...site,
      opts: {
        ...site.opts,
        googleReachability: { unreachableSince: () => Date.parse('2026-01-04T23:00:00.000Z') },
        getAccessToken: async () => { lookups += 1; return 'access-1'; },
        deleteEvent: async () => { calls += 1; },
      },
    });
    await h.app.ready();
    const warn = vi.spyOn(h.app.log, 'warn');
    const res = await send();
    expect(res.statusCode).toBeLessThan(300);
    expect(await site.rowExists(h)).toBe(false);
    expect({ lookups, calls }).toEqual({ lookups: 0, calls: 0 });
    expect(h.pendingDeletes.ids()).toEqual(site.recorded);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('Google answering normally (not marked unreachable): the route still calls it and records nothing', () => {
  it.each(sites.map((s) => [s.name, s] as const))('%s', async (_n, site) => {
    let calls = 0;
    const { h, send } = harness({
      ...site,
      opts: { ...site.opts, googleReachability: { unreachableSince: () => null }, deleteEvent: async () => { calls += 1; } },
    });
    const res = await send();
    expect(res.statusCode).toBeLessThan(300);
    expect(calls).toBeGreaterThan(0);
    expect(h.pendingDeletes.ids()).toEqual([]);
  });
});
