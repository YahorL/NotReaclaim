/**
 * Started tiles (decisions 2026-11-30): a Started block cannot be unpinned; a block that is running
 * right now cannot be deleted (Stop keeps the time worked); deleting a PAST task block removes it
 * from the record and its time is planned again at once; in automatic tracking Start on a piece
 * that is already running keeps its start; in manual tracking Start ends a running Started block at
 * the hand-over.
 */
import { describe, it, expect, vi } from 'vitest';
import type { ScheduledBlock, Settings } from '@notreclaim/db';
import { computeSpentMs, planLocally } from '@notreclaim/core';
import { buildTestApp, tokenFor } from './fakes.js';

const iso = (hm: string) => new Date(`2026-01-05T${hm}:00.000Z`);
function block(over: Partial<ScheduledBlock> = {}): ScheduledBlock {
  return {
    id: 'b1', userId: 'u1', taskId: 't1', habitId: null, title: 'Focus',
    startsAt: iso('09:00'), endsAt: iso('10:00'),
    pinned: false, googleEventId: null, googleCalendarId: null, engineKey: 'task:t1:0',
    startedAt: null, stoppedAt: null, createdAt: new Date(0), updatedAt: new Date(0), ...over,
  };
}
function settings(over: Partial<Settings> = {}): Settings {
  return {
    id: 's1', userId: 'u1', timezone: 'utc',
    workingHours: [{ weekday: 1, startMinute: 540, endMinute: 1020 }] as unknown as Settings['workingHours'],
    horizonDays: 7, defaultMinChunkMs: 1800000, defaultMaxChunkMs: 1800000,
    meetingBufferMs: 0, taskBufferMs: 0, requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
    createdAt: new Date(0), updatedAt: new Date(0), ...over,
  };
}
const started = (id: string, from: string, to: string, over: Partial<ScheduledBlock> = {}) =>
  block({ id, taskId: `t-${id}`, engineKey: null, pinned: true, startedAt: iso(from), startsAt: iso(from), endsAt: iso(to), ...over });

async function app(blocks: ScheduledBlock[], at: string, opts: { manual?: boolean; deleteEvent?: (id: string) => void; tasks?: string[] } = {}) {
  let clock = iso(at).getTime();
  const ctx = buildTestApp({
    blocks, settings: settings({ requireStartToTrack: opts.manual ?? false }), now: () => clock,
    tasks: (opts.tasks ?? []).map((id) => ({
      id, userId: 'u1', title: id, priority: 1, sortOrder: 0, durationMs: 3_600_000, dueBy: null, notBefore: null, pausedUntil: null,
      minChunkMs: 1_800_000, maxChunkMs: 3_600_000, categoryId: null, status: 'pending' as const, completedAt: null,
      createdAt: new Date(0), updatedAt: new Date(0),
    })),
    accessToken: 'access-1', deleteEvent: async (_t, _c, id) => { opts.deleteEvent?.(id); },
  });
  const token = await tokenFor(ctx.app);
  const send = (method: 'PATCH' | 'DELETE' | 'POST', url: string, payload?: Record<string, unknown>) =>
    ctx.app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
  const row = (id: string) => ctx.scheduledBlocks.findById('u1', id);
  const setClock = (hm: string, ms = 0) => { clock = iso(hm).getTime() + ms; };
  return { ...ctx, send, row, setClock };
}

describe('unpin of a Started block is refused', () => {
  it.each([
    ['running', '09:00', '10:00', '09:30'],
    ['ended', '09:00', '10:00', '11:00'],
    ['ahead', '14:00', '15:00', '09:30'],
  ])('%s: 400 with a plain message, nothing written, no replan, nothing announced', async (_label, from, to, at) => {
    const a = await app([started('x', from, to)], at);
    const res = await a.send('PATCH', '/schedule/x', { pinned: false });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(/started/i);
    expect(res.json().message).toMatch(/Stop/);
    expect(await a.row('x')).toMatchObject({ pinned: true, startsAt: iso(from), endsAt: iso(to) });
    expect(a.reconcileCalls).toEqual([]);
    expect(a.emitted.filter((e) => e.type === 'data.changed')).toEqual([]);
  });

  it('a never-Started keyed block still unpins as before', async () => {
    const a = await app([block({ id: 'k', pinned: true })], '08:00');
    const res = await a.send('PATCH', '/schedule/k', { pinned: false });
    expect(res.statusCode).toBe(200);
    expect(await a.row('k')).toMatchObject({ pinned: false });
  });

  it('a drag (times + pinned: true) of a Started block is still allowed', async () => {
    const a = await app([started('x', '09:00', '10:00')], '09:30');
    const res = await a.send('PATCH', '/schedule/x', { startsAt: '2026-01-05T08:45:00.000Z', endsAt: '2026-01-05T10:00:00.000Z', pinned: true });
    expect(res.statusCode).toBe(200);
  });
});

describe('DELETE of a running Started block is refused; a past task block is removed from the record and planned again', () => {
  it.each([
    ['running', '09:00', '10:00', '09:30'],
    ['ahead (its start still to come)', '14:00', '15:00', '09:30'],
  ])('%s Started block: 400 "stop it first", row and event kept, no replan', async (_label, from, to, at) => {
    const removed: string[] = [];
    const a = await app([started('x', from, to, { googleEventId: 'g-x', googleCalendarId: 'cal-auto' })], at, { deleteEvent: (id) => removed.push(id) });
    const res = await a.send('DELETE', '/schedule/x');
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(/Stop/);
    expect(await a.row('x')).not.toBeNull();
    expect(removed).toEqual([]);
    expect(a.reconcileCalls).toEqual([]);
  });

  it.each([
    ['an ended Started block', () => started('x', '09:00', '10:00', { googleEventId: 'g-x', googleCalendarId: 'cal-auto' })],
    ['an ended never-Started task block', () => block({ id: 'x', googleEventId: 'g-x', googleCalendarId: 'cal-auto' })],
  ])('%s: 204, its event removed, the record gone, and the replan runs at once', async (_label, make) => {
    const removed: string[] = [];
    const a = await app([make()], '11:00', { deleteEvent: (id) => removed.push(id) });
    const res = await a.send('DELETE', '/schedule/x');
    expect(res.statusCode).toBe(204);
    expect(removed).toEqual(['g-x']);
    expect(await a.row('x')).toBeNull();
    await vi.waitFor(() => expect(a.reconcileCalls).toHaveLength(1));
    expect(a.emitted).toContainEqual({ type: 'data.changed', userId: 'u1', resources: ['schedule', 'tasks'] });
  });

  it('a PAST habit block: 204 and no replan (only task blocks leave the record; its day is no longer consumed by it)', async () => {
    const a = await app([block({ id: 'x', taskId: null, habitId: 'h1', engineKey: 'habit:h1:0' })], '11:00');
    expect((await a.send('DELETE', '/schedule/x')).statusCode).toBe(204);
    expect(await a.row('x')).toBeNull();
    await new Promise((r) => setImmediate(r));
    expect(a.reconcileCalls).toEqual([]);
  });

  it('a future, never-Started block: 204, "not here" (part 2, 2026-12-01): its slot remembered and re-planned at once', async () => {
    const a = await app([block({ id: 'x', startsAt: iso('14:00'), endsAt: iso('15:00') })], '11:00');
    expect((await a.send('DELETE', '/schedule/x')).statusCode).toBe(204);
    await vi.waitFor(() => expect(a.reconcileCalls).toHaveLength(1));
    expect(a.notHere.all()).toEqual([expect.objectContaining({ id: 'x', startsAt: iso('14:00'), endsAt: iso('15:00') })]);
  });

  it('a running never-Started block (automatic tracking): the API still deletes it (only the web hides its ×)', async () => {
    const a = await app([block({ id: 'x' })], '09:30');
    expect((await a.send('DELETE', '/schedule/x')).statusCode).toBe(204);
  });
});

describe('Start on a piece that is already running', () => {
  it('automatic: keeps its start and minutes (09:00–10:00 pressed at 09:20 stays 09:00–10:00), stamps and pins it', async () => {
    const a = await app([block({ id: 'p' })], '09:20');
    const res = await a.send('POST', '/schedule/p/start');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ startsAt: '2026-01-05T09:00:00.000Z', endsAt: '2026-01-05T10:00:00.000Z', pinned: true, startedAt: '2026-01-05T09:20:00.000Z' });
    const rows = await a.scheduledBlocks.listByUserInRange('u1', new Date(0), new Date('9999-12-31T23:59:59.999Z'));
    expect(computeSpentMs('t1', rows, false, iso('10:00').getTime())).toBe(60 * 60_000);
  });

  // Review A (2026-11-30): when Start keeps a begun piece's start, the OTHER running blocks end at the
  // hand-over MOMENT (the exact minute), not at the piece's old start (where a block begun after it
  // would be kept whole, both counting from then on).
  const tracked = async (a: Awaited<ReturnType<typeof app>>, taskIds: string[], at: string) => {
    const rows = await a.scheduledBlocks.listByUserInRange('u1', new Date(0), new Date('9999-12-31T23:59:59.999Z'));
    return taskIds.reduce((sum, t) => sum + computeSpentMs(t, rows, false, iso(at).getTime()), 0) / 60_000;
  };
  it.each([
    ['hand-placed', { startedAt: null }],
    ['Started (09:30, 10 minutes before)', { startedAt: iso('09:30') }],
  ])('automatic: Y 09:00–10:00 running, %s H 09:30–10:30 over it, Start on Y at 09:40 → H ends 09:40; 70 tracked for 60 of wall time (09:30–09:40 is the user\'s own overlap)', async (_label, over) => {
    const h = block({ id: 'h', taskId: 'tH', engineKey: null, pinned: true, startsAt: iso('09:30'), endsAt: iso('10:30'), ...over });
    const a = await app([block({ id: 'y', taskId: 'tY' }), h], '09:40');
    expect((await a.send('POST', '/schedule/y/start')).json()).toMatchObject({ startsAt: '2026-01-05T09:00:00.000Z', endsAt: '2026-01-05T10:00:00.000Z' });
    expect(await a.row('h')).toMatchObject({ startsAt: iso('09:30'), endsAt: iso('09:40'), pinned: true });
    expect(await tracked(a, ['tY', 'tH'], '12:00')).toBe(70);
  });

  it('automatic: … a Started H begun under 7.5 minutes ago is removed (unchanged rule): 60 tracked for 60 of wall time', async () => {
    const h = block({ id: 'h', taskId: 'tH', engineKey: null, pinned: true, startedAt: iso('09:35'), startsAt: iso('09:35'), endsAt: iso('10:35') });
    const a = await app([block({ id: 'y', taskId: 'tY' }), h], '09:40');
    await a.send('POST', '/schedule/y/start');
    expect(await a.row('h')).toBeNull();
    expect(await tracked(a, ['tY', 'tH'], '12:00')).toBe(60);
  });

  it('automatic: a hand-placed H that began at this very second is left whole (the B2c same-second residual)', async () => {
    const h = block({ id: 'h', taskId: 'tH', engineKey: null, pinned: true, startsAt: iso('09:40'), endsAt: iso('10:40') });
    const a = await app([block({ id: 'y', taskId: 'tY' }), h], '09:40');
    a.setClock('09:40', 400); // pressed at 09:40:00.400: H began within this very second → left whole (the B2c residual), never cut to milliseconds
    await a.send('POST', '/schedule/y/start');
    expect(await a.row('h')).toMatchObject({ startsAt: iso('09:40'), endsAt: iso('10:40') });
  });

  it('automatic: a second press on the running Started block changes nothing (start and startedAt kept)', async () => {
    const a = await app([started('x', '09:30', '10:30')], '09:40');
    const res = await a.send('POST', '/schedule/x/start');
    expect(res.json()).toMatchObject({ startsAt: '2026-01-05T09:30:00.000Z', endsAt: '2026-01-05T10:30:00.000Z', startedAt: '2026-01-05T09:30:00.000Z' });
  });

  it('manual: a late Start still pulls the start to the quarter hour (un-started time never counted)', async () => {
    const a = await app([block({ id: 'p' })], '09:20', { manual: true });
    expect((await a.send('POST', '/schedule/p/start')).json()).toMatchObject({ startsAt: '2026-01-05T09:15:00.000Z', endsAt: '2026-01-05T10:00:00.000Z' });
  });
});

describe('manual tracking: Start ends a running Started block at the hand-over', () => {
  it('X Started 09:00 (running), Start Y at 09:30 → X ends at 09:30 (startedAt kept), Y from 09:30: no overlap', async () => {
    const a = await app([started('x', '09:00', '10:00'), block({ id: 'y', taskId: 'tY', engineKey: 'task:tY:0', startsAt: iso('11:00'), endsAt: iso('12:00') })], '09:30', { manual: true });
    const res = await a.send('POST', '/schedule/y/start');
    expect(res.json()).toMatchObject({ startsAt: '2026-01-05T09:30:00.000Z' });
    expect(await a.row('x')).toMatchObject({ startsAt: iso('09:00'), endsAt: iso('09:30'), startedAt: iso('09:00'), pinned: true });
  });

  it('the Stop floor: X Started 09:00, stopped 09:05 (→ 09:15), Start Y at 09:10 → Y from 09:15, X 09:00–09:15: no overlap', async () => {
    const a = await app([started('x', '09:00', '10:00'), block({ id: 'y', taskId: 'tY', engineKey: 'task:tY:0', startsAt: iso('11:00'), endsAt: iso('12:00') })], '09:05', { manual: true });
    expect((await a.send('POST', '/schedule/x/stop')).json()).toMatchObject({ endsAt: '2026-01-05T09:15:00.000Z' });
    a.setClock('09:10');
    expect((await a.send('POST', '/schedule/y/start')).json()).toMatchObject({ startsAt: '2026-01-05T09:15:00.000Z' });
    expect(await a.row('x')).toMatchObject({ startsAt: iso('09:00'), endsAt: iso('09:15') });
  });

  it('a Started block begun under 7.5 minutes ago is removed at the hand-over (as in automatic tracking: "Remove X\'s block")', async () => {
    const a = await app([started('x', '09:00', '10:00'), block({ id: 'y', taskId: 'tY', engineKey: 'task:tY:0', startsAt: iso('11:00'), endsAt: iso('12:00') })], '09:03', { manual: true });
    expect((await a.send('POST', '/schedule/y/start')).statusCode).toBe(200);
    expect(await a.row('x')).toBeNull();
  });

  it('an un-started running block is never touched in manual tracking (it never counted)', async () => {
    const a = await app([block({ id: 'u' }), block({ id: 'y', taskId: 'tY', engineKey: 'task:tY:0', startsAt: iso('11:00'), endsAt: iso('12:00') })], '09:30', { manual: true });
    await a.send('POST', '/schedule/y/start');
    expect(await a.row('u')).toMatchObject({ startsAt: iso('09:00'), endsAt: iso('10:00'), pinned: false });
  });
});

// A 5-minute block snapped to 10:00 is over by 10:05: Started at 10:06:30 it was over at once, the work
// after it uncounted, and the block worked on before ended at 10:00.
describe('Start on a block too short for its snapped start: it begins at the press (both modes)', () => {
  const short = () => block({ id: 'y', taskId: 'tY', engineKey: 'task:tY:0', startsAt: iso('10:30'), endsAt: iso('10:35') });
  const press = async (blocks: ScheduledBlock[], manual: boolean) => {
    const a = await app(blocks, '10:06', { manual });
    a.setClock('10:06', 30_000);
    const res = await a.send('POST', '/schedule/y/start');
    expect(res.statusCode).toBe(200);
    return { a, y: res.json() };
  };

  it.each([['automatic', false], ['manual', true]])('%s: pressed at 10:06:30 → 10:06–10:11, still running and stoppable', async (_label, manual) => {
    const { a, y } = await press([short()], manual);
    expect(y).toMatchObject({ startsAt: '2026-01-05T10:06:00.000Z', endsAt: '2026-01-05T10:11:00.000Z', startedAt: '2026-01-05T10:06:30.000Z', pinned: true });
    expect((await a.send('POST', '/schedule/y/stop')).statusCode).toBe(200);
  });

  it.each([
    ['automatic, an auto piece', false, () => block({ id: 'x', startsAt: iso('09:50'), endsAt: iso('10:20') })],
    ['automatic, a Started block', false, () => started('x', '09:50', '10:20')],
    ['manual, a Started block', true, () => started('x', '09:50', '10:20')],
  ])('%s running since 09:50 ends exactly there: no minute counted twice or nowhere', async (_label, manual, x) => {
    const { a, y } = await press([x(), short()], manual);
    expect(y).toMatchObject({ startsAt: '2026-01-05T10:06:00.000Z', endsAt: '2026-01-05T10:11:00.000Z' });
    expect(await a.row('x')).toMatchObject({ startsAt: iso('09:50'), endsAt: iso('10:06') });
  });

  it.each([['automatic', false], ['manual', true]])('%s: pressing Start again while it runs changes nothing, however often (it became 10:00–10:11)', async (_label, manual) => {
    const { a } = await press([short()], manual);
    const first = { ...(await a.row('y'))!, updatedAt: expect.any(Date) }; // a copy: the fake store hands out its own row
    for (const [hm, ms] of [['10:06', 50_000], ['10:07', 10_000], ['10:07', 20_000], ['10:07', 40_000], ['10:10', 59_000]] as const) {
      a.setClock(hm, ms);
      expect((await a.send('POST', '/schedule/y/start')).statusCode).toBe(200);
      expect(await a.row('y')).toEqual(first);
    }
  });

  it('manual: Stopped, then Started twice more: its start stays, and it runs again', async () => {
    const { a } = await press([short()], true);
    a.setClock('10:06', 50_000);
    expect((await a.send('POST', '/schedule/y/stop')).statusCode).toBe(200);
    for (const ms of [10_000, 20_000]) {
      a.setClock('10:07', ms);
      expect((await a.send('POST', '/schedule/y/start')).json()).toMatchObject({ startsAt: '2026-01-05T10:06:00.000Z', endsAt: '2026-01-05T10:11:00.000Z', stoppedAt: null });
    }
  });

  it('manual: begun at the exact second (a stopped block began within the minute): that block\'s end holds its start at the second press', async () => {
    // Started earlier, dragged here since and stopped, so its record is kept and cut (not removed).
    const x = started('x', '10:06', '10:40', { startedAt: iso('09:00'), stoppedAt: iso('10:06') });
    const { a, y } = await press([x, short()], true);
    expect(y).toMatchObject({ startsAt: '2026-01-05T10:06:30.000Z', endsAt: '2026-01-05T10:11:30.000Z' });
    a.setClock('10:06', 50_000);
    expect((await a.send('POST', '/schedule/y/start')).json()).toMatchObject({ startsAt: '2026-01-05T10:06:30.000Z', endsAt: '2026-01-05T10:11:30.000Z' });
  });

  it('manual: a second Start on any other running block still pulls its start to the quarter hour', async () => {
    // Dragged to an off-grid start after its Start; and a short one whose start is not the minute it was Started.
    for (const [x, at, startsAt] of [
      [started('x', '10:06', '10:40', { startedAt: iso('10:06') }), '10:07', '10:00'],
      [started('x', '10:04', '10:12', { startedAt: iso('10:06') }), '10:07', '10:00'],
      [started('x', '09:00', '11:00'), '10:08', '10:15'],
    ] as const) {
      const a = await app([x], at, { manual: true });
      expect((await a.send('POST', '/schedule/x/start')).json()).toMatchObject({ startsAt: iso(startsAt).toISOString(), endsAt: x.endsAt.toISOString(), startedAt: iso(at).toISOString() });
    }
  });

  it('a 15-minute block is snapped as before (10:00–10:15), and the running one ends there', async () => {
    const { a, y } = await press([started('x', '09:50', '10:20'), { ...short(), endsAt: iso('10:45') }], false);
    expect(y).toMatchObject({ startsAt: '2026-01-05T10:00:00.000Z', endsAt: '2026-01-05T10:15:00.000Z' });
    expect(await a.row('x')).toMatchObject({ endsAt: iso('10:00') });
  });
});

describe('a legacy UN-pinned Started block counts as pinned on the server too (review A, 2026-11-30)', () => {
  it('manual tracking: completing its task ends it like any running Started block (Stop\'s write)', async () => {
    const a = await app([started('x', '09:00', '10:00', { pinned: false })], '09:30', { manual: true, tasks: ['t-x'] });
    const res = await a.send('PATCH', '/tasks/t-x', { status: 'completed' });
    expect(res.statusCode).toBe(200);
    expect(await a.row('x')).toMatchObject({ startsAt: iso('09:00'), endsAt: iso('09:30'), pinned: true, startedAt: iso('09:00') });
  });
});

describe('a deleted PAST habit occurrence × the weekly count (integration with main, 2026-11-30)', () => {
  it('204 with no immediate replan; the next replan plans another occurrence this week (a deleted past one no longer counts)', async () => {
    const wed = new Date('2026-01-07T12:00:00.000Z').getTime();
    const habit = {
      id: 'h1', userId: 'u1', title: 'Walk', priority: 2, chunkMs: 1_800_000, perPeriod: 1, periodType: 'week' as const,
      preferredStartMinute: null, preferredEndMinute: null, eligibleDays: [1, 2, 3, 4, 5], status: 'active' as const,
      createdAt: new Date(0), updatedAt: new Date(0),
    };
    const ctx = buildTestApp({
      habits: [habit], now: () => wed,
      settings: settings({ workingHours: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 540, endMinute: 1020 })) as unknown as Settings['workingHours'] }),
      blocks: [block({ id: 'mon', taskId: null, habitId: 'h1', engineKey: 'habit:h1:x', startsAt: iso('09:00'), endsAt: iso('09:30') })],
    });
    const token = await tokenFor(ctx.app);
    const res = await ctx.app.inject({ method: 'DELETE', url: '/schedule/mon', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(204);
    await new Promise((r) => setImmediate(r));
    expect(ctx.reconcileCalls).toEqual([]);
    const repos = {
      settings: ctx.settings, calendarEvents: ctx.calendarEvents, scheduledBlocks: ctx.scheduledBlocks,
      tasks: { listByUser: async () => [] }, habits: { listByUser: async () => [habit] }, categories: { listByUser: async () => [] },
    };
    await planLocally(repos, ctx.scheduledBlocks, 'u1', wed);
    const thisWeek = (await ctx.scheduledBlocks.listByUserInRange('u1', new Date(wed), new Date('2026-01-12T00:00:00.000Z')))
      .filter((b) => b.habitId === 'h1');
    expect(thisWeek).toHaveLength(1);
  });
});
