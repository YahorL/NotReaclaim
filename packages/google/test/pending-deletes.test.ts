import { describe, it, expect } from 'vitest';
import type { Habit, ScheduledBlock, Task } from '@notreclaim/db';
import type { SchedulingRepositories } from '@notreclaim/core';
import { reconcile, type ReconcileDeps } from '../src/reconcile.js';
import { syncPrimaryCalendar } from '../src/sync.js';
import { eventIdFor } from '../src/event-ids.js';
import {
  PENDING_DELETE_BACKOFF_MS, PENDING_DELETE_DRAIN_PER_CYCLE, PENDING_DELETE_MAX_AGE_MS, PENDING_DELETE_MAX_PER_USER, recordPendingDeletes,
} from '../src/pending-deletes.js';
import { GoogleApiError, GoogleTimeoutError } from '../src/errors.js';
import {
  FakeGoogleClient, fakeEventsRepo, fakePendingDeleteRepo, fakeScheduledBlockStore, fakeSyncStateRepo, fakeUserRepo,
  makeSettings, makeTask, makeUser,
} from './fakes.js';

/**
 * Durable pending Google deletes (spec 2026-11-30, first cut), over several cycles through a real
 * reconcile and a real inbound sync against a Google-like store: what is deleted in the app while
 * Google cannot be told reaches Google once it answers — across a RESTART (new process, same
 * database: a fresh deps object over the same stores), an outage mid-drain, a broken grant then a
 * reconnect, the 30-day retention and the per-user bound. Drift, apply and the planner never read
 * the list, so a pending event is never imported, pinned or adopted.
 *
 * The routes' part (record AFTER the row delete) is pinned in the server's
 * pending-deletes-order.test.ts; here a "route" is the same two steps: delete the row, then record.
 */
const M = 60_000;
const DAY = 24 * 60 * M;
const at = (hm: string, day = '05') => Date.parse(`2026-01-${day}T${hm}:00.000Z`); // 05 = Monday

function world(tasks: Task[], seed: { habits?: Habit[]; blocks?: ScheduledBlock[] } = {}) {
  const habits = seed.habits ?? [];
  const clock = { now: at('08:00') };
  const blocks = fakeScheduledBlockStore(seed.blocks ?? [], { realistic: true, snapshotReads: true, clock: () => clock.now });
  const client = new FakeGoogleClient();
  client.eventStore = { reserveDeletedIds: true, writeToDeleted: 'notFound' };
  client.eventClock = () => clock.now;
  client.filterListingWindow = true;
  const settings = makeSettings({
    horizonDays: 2, requireStartToTrack: false, fillShortGaps: false, taskBufferMs: 0,
    workingHours: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 540, endMinute: 1020 })) as never,
  });
  const repos: SchedulingRepositories = {
    settings: { getByUserId: async () => settings },
    calendarEvents: { listByUserInRange: async () => [] },
    tasks: { listByUser: async () => tasks },
    habits: { listByUser: async () => habits },
    scheduledBlocks: blocks,
    categories: { listByUser: async () => [] },
  };
  const users = fakeUserRepo([makeUser({ id: 'u1', googleRefreshToken: 'enc', autoScheduledCalendarId: 'cal-auto' })]);
  const pending = fakePendingDeleteRepo(); // "the database": shared by every process below
  const events = fakeEventsRepo();
  const syncState = fakeSyncStateRepo(null);
  const dropped: Array<{ reason: string; events: string[] }> = [];
  let tokenLookups = 0;
  /** One process's deps: everything in memory is fresh, the stores are the same. */
  const processDeps = (): ReconcileDeps => ({
    client, users, scheduledBlocks: blocks, schedulingRepos: repos,
    tokens: { getAccessToken: async () => { tokenLookups += 1; return 'tok'; } },
    stuckRows: new Map(), createdCalendars: new Map(),
    pendingDeletes: pending, onPendingDropped: (info) => dropped.push(info),
  });
  let deps = processDeps();
  const restart = () => { deps = processDeps(); };
  /** The poll: inbound sync of the primary calendar (when Google answers), then the replan. */
  const cycle = async (hm: string, day = '05') => cycleAt(at(hm, day));
  const cycleAt = async (now: number) => {
    clock.now = now;
    if (!client.unreachable && (await users.findById('u1'))?.googleAuthBrokenAt == null) {
      await syncPrimaryCalendar({ client, tokens: deps.tokens, syncState, events, pendingDeletes: pending }, 'u1', clock.now);
    }
    return reconcile(deps, 'u1', clock.now);
  };
  const row = (taskId: string) => blocks.all().find((b) => b.taskId === taskId);
  /** A route deleting a block row while Google cannot be told: row first, then record. */
  const routeDeletesBlock = async (b: ScheduledBlock) => {
    await blocks.delete('u1', b.id);
    await recordPendingDeletes(pending, 'u1', [b.googleEventId
      ? { calendarId: b.googleCalendarId!, eventId: b.googleEventId }
      : { calendarId: 'cal-auto', eventId: eventIdFor('block', b.id), speculative: true }], clock.now);
  };
  const writes = () => client.insertedEvents.length + client.updatedEvents.length + client.deletedEvents.length + client.patchedEvents.length;
  return {
    clock, blocks, client, tasks, users, pending, events, dropped, cycle, cycleAt, row, processDepsFor: processDeps, restart, routeDeletesBlock, writes,
    tokenLookups: () => tokenLookups,
  };
}
type World = ReturnType<typeof world>;

const task = (id: string, priority: number, minutes: number, over: Partial<Task> = {}) => makeTask({
  id, title: id.toUpperCase(), priority, durationMs: minutes * M, minChunkMs: minutes * M, maxChunkMs: minutes * M,
  dueBy: new Date(at('17:00', '06')), ...over,
});

/** One live event per upcoming mirrored row; no event without a row; no row without an event. */
function converged(w: World) {
  const live = w.client.liveEvents('cal-auto');
  const rows = w.blocks.all().filter((r) => r.endsAt.getTime() > w.clock.now);
  const problems: string[] = [];
  for (const r of rows) if (!r.googleEventId || !live.some((e) => e.id === r.googleEventId)) problems.push(`row ${r.taskId} has no event`);
  const referenced = new Set(w.blocks.all().map((r) => r.googleEventId));
  for (const e of live) if (!referenced.has(e.id)) problems.push(`orphan ${e.id}`);
  return problems;
}

/** An app event on the primary calendar, mirrored while Google answered. */
async function seedAppEvent(w: World, id: string) {
  await w.client.insertEvent('tok', 'primary', { summary: 'Standup', startDateTime: new Date(at('10:00')).toISOString(), endDateTime: new Date(at('10:30')).toISOString() }, { id });
  // The app row (as POST /calendar/events made it; `source` 'app' is not observable here).
  await w.events.upsertMany('u1', [{ googleCalendarId: 'primary', googleEventId: id, title: 'Standup', startsAt: new Date(at('10:00')), endsAt: new Date(at('10:30')) }]);
}

describe('outage → deletes in the app → RESTART → Google answers: every event is gone, nothing comes back', () => {
  it('a mirrored block, a never-sent block whose insert landed, and an app event moved in Google meanwhile', async () => {
    const w = world([task('a', 3, 60), task('b', 4, 60), task('c', 5, 60)]);
    await seedAppEvent(w, 'nre-standup');
    // Cycle 1: a and b are sent; c's insert lands but its answer is lost as Google goes away.
    const insert = w.client.insertEvent.bind(w.client);
    w.client.insertEvent = async (...args) => {
      const r = await insert(...args);
      if (args[2].summary === 'C') { w.client.unreachable = new GoogleTimeoutError(15_000); throw new GoogleTimeoutError(15_000); }
      return r;
    };
    await w.cycle('08:00');
    w.client.insertEvent = insert;
    const a0 = w.row('a')!;
    const c0 = w.row('c')!;
    expect(a0.googleEventId).toBeTruthy();
    expect(c0.googleEventId).toBeNull();
    expect(w.client.liveEvent('cal-auto', eventIdFor('block', c0.id))).toBeTruthy(); // landed

    // The outage: the user deletes a's block (route), completes c (the deferred replan removes its
    // unsent row and records its derived id — after the row is gone), deletes the app event (route)
    // and, in Google, moves that same event.
    await w.routeDeletesBlock(a0);
    const enqueue = w.pending.enqueue.bind(w.pending);
    const rowsAtRecord: string[][] = [];
    w.pending.enqueue = async (...args) => { rowsAtRecord.push(w.blocks.all().map((b) => b.id)); return enqueue(...args); };
    w.tasks.find((t) => t.id === 'c')!.status = 'completed';
    expect(await w.cycle('08:10')).toMatchObject({ googleDeferred: true });
    w.pending.enqueue = enqueue;
    expect(rowsAtRecord).toHaveLength(1);
    expect(rowsAtRecord[0]).not.toContain(c0.id); // recorded AFTER the row delete
    await w.events.deleteByGoogleEventIds('u1', 'primary', ['nre-standup']);
    await recordPendingDeletes(w.pending, 'u1', [{ calendarId: 'primary', eventId: 'nre-standup' }], w.clock.now);
    w.client.unreachable = null;
    w.client.userMove('primary', 'nre-standup', at('14:00'), at('14:30'));
    w.client.unreachable = new GoogleTimeoutError(15_000);
    await w.cycle('08:20');
    expect(w.pending.all().map((e) => `${e.googleCalendarId}/${e.googleEventId}${e.speculative ? '?' : ''}`)).toEqual([
      `cal-auto/${a0.googleEventId}`, `cal-auto/${eventIdFor('block', c0.id)}?`, 'primary/nre-standup',
    ]);

    // RESTART: a new process over the same database; then Google answers.
    w.restart();
    w.client.unreachable = null;
    await w.cycle('08:30');
    expect(w.pending.all()).toEqual([]);
    expect(w.client.liveEvent('cal-auto', a0.googleEventId!)).toBeUndefined();
    expect(w.client.liveEvent('cal-auto', eventIdFor('block', c0.id))).toBeUndefined();
    expect(w.client.liveEvent('primary', 'nre-standup')).toBeUndefined();
    expect(w.events.all()).toEqual([]); // no read-only copy of the deleted app event, ever
    expect(converged(w)).toEqual([]);
    // No row ever took a deleted event (drift/apply never read the list).
    const gone = new Set([a0.googleEventId, eventIdFor('block', c0.id)]);
    expect(w.blocks.all().filter((b) => gone.has(b.googleEventId))).toEqual([]);
    expect(w.dropped).toEqual([]);
    const writes = w.writes();
    await w.cycle('08:35');
    expect(w.writes()).toBe(writes); // steady state
  });

  it('the app event: a sync during the outage-recovery window (before the drain) does not import it — full listing each time', async () => {
    const w = world([]);
    await seedAppEvent(w, 'nre-x');
    await w.cycle('08:00');
    // The route's Google delete failed; the row is gone, the event recorded.
    await w.events.deleteByGoogleEventIds('u1', 'primary', ['nre-x']);
    await recordPendingDeletes(w.pending, 'u1', [{ calendarId: 'primary', eventId: 'nre-x' }], w.clock.now);
    // Deletes fail for now, listings work: several syncs, never a copy.
    const del = w.client.deleteEvent.bind(w.client);
    w.client.deleteEvent = async () => { throw new GoogleApiError(503, 'backend error'); };
    for (const t of ['08:10', '08:20', '08:30']) {
      await w.cycle(t);
      expect(w.events.all(), t).toEqual([]);
    }
    // Tried at 08:10 and 08:20; at 08:30 it waits (20 minutes after a second failure: back-off).
    expect(w.pending.all()[0]).toMatchObject({ googleEventId: 'nre-x', attempts: 2 });
    w.client.deleteEvent = del;
    await w.cycle('08:40');
    expect(w.pending.all()).toEqual([]);
    expect(w.client.liveEvent('primary', 'nre-x')).toBeUndefined();
    expect(w.events.all()).toEqual([]);
  });
});

describe('a pending delete is never re-imported, pinned or adopted', () => {
  it('while its delete keeps failing, drift and apply leave its live event alone over many cycles; the drain removes it once Google takes it', async () => {
    const w = world([task('a', 3, 60)]);
    await w.cycle('08:00');
    const a0 = w.row('a')!;
    await w.routeDeletesBlock(a0); // the task stays: it is planned again in a new row
    const del = w.client.deleteEvent.bind(w.client);
    w.client.deleteEvent = async (t, cal, id) => {
      if (id === a0.googleEventId) throw new GoogleApiError(500, 'backend error');
      return del(t, cal, id);
    };
    for (const t of ['08:10', '08:20', '08:30']) {
      await w.cycle(t);
      expect(w.blocks.all().some((b) => b.googleEventId === a0.googleEventId), t).toBe(false); // not adopted
      expect(w.blocks.all().filter((b) => b.pinned), t).toEqual([]); // drift pinned nothing
      expect(w.blocks.all().filter((b) => b.taskId === 'a'), t).toHaveLength(1);
    }
    expect(w.client.liveEvent('cal-auto', a0.googleEventId!)).toBeTruthy();
    w.client.deleteEvent = del;
    await w.cycle('08:40');
    expect(w.client.liveEvent('cal-auto', a0.googleEventId!)).toBeUndefined();
    expect(converged(w)).toEqual([]);
  });
});

describe('a broken grant, then a reconnect', () => {
  it('while broken: no token lookup, no call, the entries (and what a deferred plan removes) are kept; after the reconnect they are drained', async () => {
    const w = world([task('a', 3, 60), task('b', 4, 60)]);
    await w.cycle('08:00');
    const a0 = w.row('a')!;
    await w.users.update('u1', { googleAuthBrokenAt: new Date(at('08:05')) });
    await w.routeDeletesBlock(a0);
    const lookups = w.tokenLookups();
    const deletes = w.client.deletedEvents.length;
    expect(await w.cycle('08:10')).toMatchObject({ googleDeferred: true, googleBroken: true });
    expect(await w.cycle('08:20')).toMatchObject({ googleDeferred: true });
    expect(w.tokenLookups()).toBe(lookups);
    expect(w.client.deletedEvents).toHaveLength(deletes);
    expect(w.pending.all().map((e) => e.googleEventId)).toEqual([a0.googleEventId]);
    await w.users.update('u1', { googleAuthBrokenAt: null }); // reconnected
    await w.cycle('08:30');
    expect(w.pending.all()).toEqual([]);
    expect(w.client.liveEvent('cal-auto', a0.googleEventId!)).toBeUndefined();
    expect(converged(w)).toEqual([]);
  });
});

describe('an outage in the middle of a drain', () => {
  it('two answers in a row that Google cannot take more stop it (Google, not the entry); the rest stay, attempts counted on the two tried; the next healthy cycle finishes', async () => {
    const w = world([task('a', 3, 60)]);
    await w.cycle('08:00');
    for (const [i, id] of ['e1', 'e2', 'e3', 'e4'].entries()) {
      await recordPendingDeletes(w.pending, 'u1', [{ calendarId: 'cal-auto', eventId: id }], at('08:00') + i);
    }
    const del = w.client.deleteEvent.bind(w.client);
    w.client.deleteEvent = async (t, cal, id) => {
      if (id !== 'e1') throw new GoogleTimeoutError(15_000); // Google goes away after e1
      return del(t, cal, id);
    };
    await w.cycle('08:10');
    expect(w.pending.all().map((e) => [e.googleEventId, e.attempts])).toEqual([['e2', 1], ['e3', 1], ['e4', 0]]);
    w.client.deleteEvent = del;
    await w.cycle('08:20');
    expect(w.pending.all()).toEqual([]);
  });
});

describe('one entry Google keeps failing on does not hold the others back (head-of-line, review 2026-11-30)', () => {
  it('a 5xx on one entry followed by an answer on the next: it is that entry — the drain goes on; the entry sinks behind the others', async () => {
    const w = world([task('a', 3, 60)]);
    await w.cycle('08:00');
    await recordPendingDeletes(w.pending, 'u1', [{ calendarId: 'cal-auto', eventId: 'stuck' }], at('08:00'));
    for (const [i, id] of ['e1', 'e2'].entries()) await recordPendingDeletes(w.pending, 'u1', [{ calendarId: 'cal-auto', eventId: id }], at('08:01') + i);
    const del = w.client.deleteEvent.bind(w.client);
    const tried: string[] = [];
    w.client.deleteEvent = async (t, cal, id) => {
      if (['stuck', 'e1', 'e2', 'e3'].includes(id)) tried.push(id);
      if (id === 'stuck') throw new GoogleApiError(503, 'backend error');
      return del(t, cal, id);
    };
    await w.cycle('08:10');
    expect(w.pending.all().map((e) => [e.googleEventId, e.attempts])).toEqual([['stuck', 1]]);
    // Recorded later: still tried BEFORE the entry that failed.
    await recordPendingDeletes(w.pending, 'u1', [{ calendarId: 'cal-auto', eventId: 'e3' }], at('08:15'));
    tried.length = 0;
    await w.cycle('08:20');
    expect(tried).toEqual(['e3', 'stuck']);
    expect(w.pending.all().map((e) => [e.googleEventId, e.attempts])).toEqual([['stuck', 2]]);
  });

  it('failures separated by an answer are not "in a row": the drain goes through', async () => {
    const w = world([task('a', 3, 60)]);
    await w.cycle('08:00');
    for (const [i, id] of ['x1', 'ok1', 'x2', 'ok2'].entries()) {
      await recordPendingDeletes(w.pending, 'u1', [{ calendarId: 'cal-auto', eventId: id }], at('08:00') + i);
    }
    const del = w.client.deleteEvent.bind(w.client);
    w.client.deleteEvent = async (t, cal, id) => {
      if (id.startsWith('x')) throw new GoogleApiError(503, 'backend error');
      return del(t, cal, id);
    };
    await w.cycle('08:10');
    expect(w.pending.all().map((e) => [e.googleEventId, e.attempts])).toEqual([['x1', 1], ['x2', 1]]);
  });

  it('the cost of entries Google keeps failing on is bounded: at most two failing calls per healthy cycle however many are stuck, and they take turns', async () => {
    const w = world([task('a', 3, 60)]);
    await w.cycle('08:00');
    const stuck = ['s1', 's2', 's3', 's4', 's5'];
    for (const [i, id] of stuck.entries()) await recordPendingDeletes(w.pending, 'u1', [{ calendarId: 'cal-auto', eventId: id }], at('08:00') + i);
    const calls: string[] = [];
    w.client.deleteEvent = async (_t, _cal, id) => {
      if (stuck.includes(id)) { calls.push(id); throw new GoogleApiError(503, 'backend error'); }
    };
    for (const [i, t] of ['08:10', '08:15', '08:20', '08:25', '08:30'].entries()) {
      await w.cycle(t);
      expect(calls.length, t).toBe(2 * (i + 1));
    }
    expect(w.pending.all().map((e) => e.attempts)).toEqual([2, 2, 2, 2, 2]);
  });

  it('two stuck entries at the head stop the first cycle, but the next cycle tries the others first: nothing waits behind them for 30 days', async () => {
    const w = world([task('a', 3, 60)]);
    await w.cycle('08:00');
    for (const [i, id] of ['s1', 's2', 'e1', 'e2', 'e3'].entries()) {
      await recordPendingDeletes(w.pending, 'u1', [{ calendarId: 'cal-auto', eventId: id }], at('08:00') + i);
    }
    const del = w.client.deleteEvent.bind(w.client);
    w.client.deleteEvent = async (t, cal, id) => {
      if (id.startsWith('s')) throw new GoogleApiError(429, 'rate limited');
      return del(t, cal, id);
    };
    await w.cycle('08:10');
    expect(w.pending.all().map((e) => e.googleEventId)).toEqual(['s1', 's2', 'e1', 'e2', 'e3']); // stopped: two in a row
    await w.cycle('08:20');
    expect(w.pending.all().map((e) => [e.googleEventId, e.attempts])).toEqual([['s1', 2], ['s2', 2]]);
  });
});

describe('per-entry back-off (2026-12-05): an entry Google keeps failing on is tried less and less often', () => {
  it('the waits: min(2^attempts × 5 min, 6 h) — 10, 20, 40, 80, 160, 320 minutes, then 6 hours', () => {
    expect(PENDING_DELETE_BACKOFF_MS.map((ms) => ms / M)).toEqual([5, 10, 20, 40, 80, 160, 320, 360]);
  });

  it('polled every 5 minutes: a stuck entry is tried at 08:10, 08:20, 08:40, 09:20, 10:40 — while a new entry is drained at once', async () => {
    const w = world([task('a', 3, 60)]);
    await w.cycle('08:00');
    await recordPendingDeletes(w.pending, 'u1', [{ calendarId: 'cal-auto', eventId: 'stuck' }], at('08:00'));
    const del = w.client.deleteEvent.bind(w.client);
    const triedAt: string[] = [];
    let clock = '';
    w.client.deleteEvent = async (t, cal, id) => {
      if (id === 'stuck') { triedAt.push(clock); throw new GoogleApiError(503, 'backend error'); }
      return del(t, cal, id);
    };
    for (let m = 10; m <= 165; m += 5) {
      clock = `${String(8 + Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
      if (clock === '09:00') await recordPendingDeletes(w.pending, 'u1', [{ calendarId: 'cal-auto', eventId: 'new' }], at('08:58'));
      await w.cycle(clock);
      if (clock === '09:00') expect(w.pending.all().map((e) => e.googleEventId)).toEqual(['stuck']); // 'new' went at once
    }
    expect(triedAt).toEqual(['08:10', '08:20', '08:40', '09:20', '10:40']);
    expect(w.pending.all()).toMatchObject([{ googleEventId: 'stuck', attempts: 5, lastAttemptAt: new Date(at('10:40')) }]);
  });
});

describe('retention and bounds', () => {
  it('30 days: an entry recorded on day 0 and still not drained (Google away all along) is dropped on the first healthy cycle after, with one report and no call', async () => {
    const w = world([]);
    await w.cycle('08:00');
    await recordPendingDeletes(w.pending, 'u1', [{ calendarId: 'cal-auto', eventId: 'old' }], at('08:00'));
    await recordPendingDeletes(w.pending, 'u1', [{ calendarId: 'cal-auto', eventId: 'young' }], at('08:00') + 2 * DAY);
    w.client.unreachable = new GoogleTimeoutError(15_000);
    expect(await w.cycleAt(at('08:00') + PENDING_DELETE_MAX_AGE_MS + 60 * M)).toMatchObject({ googleDeferred: true });
    expect(w.pending.all()).toHaveLength(2); // nothing is dropped while Google is away
    w.client.unreachable = null;
    const deletes = w.client.deletedEvents.map((d) => d.googleEventId);
    await w.cycleAt(at('08:00') + PENDING_DELETE_MAX_AGE_MS + 120 * M);
    expect(w.dropped).toEqual([{ reason: 'age', events: ['cal-auto/old'] }]);
    expect(w.client.deletedEvents.map((d) => d.googleEventId).slice(deletes.length)).not.toContain('old');
    expect(w.pending.all()).toEqual([]); // the young one was drained
  });

  it(`at most PENDING_DELETE_MAX_PER_USER (${PENDING_DELETE_MAX_PER_USER}) per user: the oldest are dropped first, reported once`, async () => {
    const pending = fakePendingDeleteRepo();
    const dropped: Array<{ reason: string; events: string[] }> = [];
    const refs = Array.from({ length: PENDING_DELETE_MAX_PER_USER }, (_, i) => ({ calendarId: 'cal-auto', eventId: `e${i}` }));
    await recordPendingDeletes(pending, 'u1', refs, 1, (d) => dropped.push(d));
    expect(dropped).toEqual([]);
    await recordPendingDeletes(pending, 'u1', [{ calendarId: 'cal-auto', eventId: 'n1' }, { calendarId: 'cal-auto', eventId: 'n2' }], 2, (d) => dropped.push(d));
    expect(pending.all()).toHaveLength(PENDING_DELETE_MAX_PER_USER);
    expect(dropped).toEqual([{ reason: 'bound', events: ['cal-auto/e0', 'cal-auto/e1'] }]);
    expect(pending.all().slice(-2).map((e) => e.googleEventId)).toEqual(['n1', 'n2']);
  });

  it(`drains at most PENDING_DELETE_DRAIN_PER_CYCLE (${PENDING_DELETE_DRAIN_PER_CYCLE}) per cycle`, async () => {
    const w = world([]);
    await w.cycle('08:00');
    await recordPendingDeletes(w.pending, 'u1', Array.from({ length: PENDING_DELETE_DRAIN_PER_CYCLE * 2 + 1 }, (_, i) => ({ calendarId: 'cal-auto', eventId: `e${i}` })), at('08:00'));
    await w.cycle('08:10');
    expect(w.pending.all()).toHaveLength(PENDING_DELETE_DRAIN_PER_CYCLE + 1);
    await w.cycle('08:20');
    await w.cycle('08:30');
    expect(w.pending.all()).toEqual([]);
  });
});

describe('a re-link to another account, or a lost NotReclaim calendar', () => {
  it('entries for the old calendar answer 404 → done; the new calendar\'s events are untouched', async () => {
    const w = world([task('a', 3, 60)]);
    await w.cycle('08:00');
    await recordPendingDeletes(w.pending, 'u1', [{ calendarId: 'cal-of-the-old-account', eventId: 'nrb-old' }], at('08:00'));
    const del = w.client.deleteEvent.bind(w.client);
    w.client.deleteEvent = async (t, cal, id) => {
      if (cal === 'cal-of-the-old-account') throw new GoogleApiError(404, 'Not Found', 'notFound', 'global');
      return del(t, cal, id);
    };
    const live = w.client.liveEvents('cal-auto').map((e) => e.id);
    await w.cycle('08:10');
    expect(w.pending.all()).toEqual([]);
    expect(w.dropped).toEqual([]);
    expect(w.client.liveEvents('cal-auto').map((e) => e.id)).toEqual(live);
  });
});

describe('the pending-delete store failing never fails the replan', () => {
  it('a store that cannot be read: the healthy cycle still plans and sends; the failure is reported', async () => {
    const w = world([task('a', 3, 60)]);
    const errors: unknown[] = [];
    w.pending.listToTry = async () => { throw new Error('db down'); };
    w.pending.takeOlderThan = async () => { throw new Error('db down'); };
    const deps = { ...w.processDepsFor(), onPendingStoreError: (e: unknown) => errors.push(e) };
    w.clock.now = at('08:00');
    const r = await reconcile(deps, 'u1', w.clock.now);
    expect(r).toMatchObject({ created: 1 });
    expect(w.row('a')!.googleEventId).toBeTruthy();
    expect(errors).toHaveLength(1);
  });

  it('a store that cannot be written after a deferred plan removed unsent rows: the replan still resolves (googleDeferred); reported', async () => {
    const w = world([task('a', 3, 60)]);
    w.client.unreachable = new GoogleTimeoutError(15_000);
    await w.cycle('08:00'); // a's row is planned, unsent
    w.tasks.find((t) => t.id === 'a')!.status = 'completed';
    const errors: unknown[] = [];
    w.pending.enqueue = async () => { throw new Error('db down'); };
    const deps = { ...w.processDepsFor(), onPendingStoreError: (e: unknown) => errors.push(e) };
    w.clock.now = at('08:10');
    await expect(reconcile(deps, 'u1', w.clock.now)).resolves.toMatchObject({ googleDeferred: true });
    expect(w.row('a')).toBeUndefined();
    expect(errors).toHaveLength(1);
  });

  it('online: rows with no id removed by a pass whose circuit opened are recorded after the pass (and a store failure there is reported, not thrown)', async () => {
    const w = world([task('a', 3, 60), task('b', 4, 60)]);
    w.client.unreachable = new GoogleTimeoutError(15_000);
    await w.cycle('08:00'); // both planned, unsent
    w.client.unreachable = null;
    w.tasks.find((t) => t.id === 'b')!.status = 'completed';
    const b0 = w.row('b')!;
    // Every insert gets no answer: the circuit opens before the sweep reaches b's row.
    w.client.insertEvent = async () => { throw new GoogleTimeoutError(15_000); };
    w.client.deleteEvent = async () => { throw new GoogleTimeoutError(15_000); };
    await w.cycle('08:10');
    expect(w.row('b')).toBeUndefined();
    expect(w.pending.all().map((e) => e.googleEventId)).toEqual([eventIdFor('block', b0.id)]);
  });
});

describe('pending deletes × main\'s other batches', () => {
  it('(f) surplus habit occurrences the sweep removes: a MIRRORED one stays a row while Google refuses for now or is away (nothing recorded), and goes with its event once Google answers', async () => {
    const habit = {
      id: 'h', userId: 'u1', title: 'H', priority: 2, chunkMs: 30 * M, perPeriod: 2, periodType: 'week', preferredStartMinute: 600, preferredEndMinute: 660,
      eligibleDays: [1, 2, 3, 4, 5], status: 'active', createdAt: new Date(0), updatedAt: new Date(0),
    } as unknown as Habit;
    const w = world([], { habits: [habit] });
    await w.cycle('08:00');
    const occurrences = () => w.blocks.all().filter((b) => b.habitId === 'h');
    expect(occurrences()).toHaveLength(2);
    expect(occurrences().every((b) => b.googleEventId)).toBe(true);
    habit.perPeriod = 1; // one occurrence is now surplus
    const del = w.client.deleteEvent.bind(w.client);
    w.client.deleteEvent = async () => { throw new GoogleApiError(503, 'backend error'); };
    await w.cycle('08:10'); // the sweep's Google delete fails: the row is kept, retried next cycle
    expect(occurrences()).toHaveLength(2);
    expect(w.pending.all()).toEqual([]);
    w.client.unreachable = new GoogleTimeoutError(15_000);
    await w.cycle('08:20'); // deferred: mirrored rows are held, nothing is swept
    expect(occurrences()).toHaveLength(2);
    expect(w.pending.all()).toEqual([]);
    w.client.unreachable = null;
    w.client.deleteEvent = del;
    await w.cycle('08:30');
    expect(occurrences()).toHaveLength(1);
    expect(w.pending.all()).toEqual([]);
    expect(converged(w)).toEqual([]);
  });

  it('(f) an UNSENT surplus occurrence swept while Google is away: its derived id is recorded (speculative) and drained on recovery', async () => {
    const habit = {
      id: 'h', userId: 'u1', title: 'H', priority: 2, chunkMs: 30 * M, perPeriod: 2, periodType: 'week', preferredStartMinute: 600, preferredEndMinute: 660,
      eligibleDays: [1, 2, 3, 4, 5], status: 'active', createdAt: new Date(0), updatedAt: new Date(0),
    } as unknown as Habit;
    const w = world([], { habits: [habit] });
    w.client.unreachable = new GoogleTimeoutError(15_000);
    await w.cycle('08:00'); // planned, unsent
    const before = w.blocks.all().filter((b) => b.habitId === 'h').map((b) => b.id);
    habit.perPeriod = 1;
    await w.cycle('08:10');
    const gone = before.filter((id) => !w.blocks.all().some((b) => b.id === id));
    expect(gone).toHaveLength(1);
    expect(w.pending.all().map((e) => `${e.googleEventId}${e.speculative ? '?' : ''}`)).toEqual([`${eventIdFor('block', gone[0]!)}?`]);
    w.client.unreachable = null;
    await w.cycle('08:20');
    expect(w.pending.all()).toEqual([]);
    expect(converged(w)).toEqual([]);
  });

  it('(e) the pinned pass sending a legacy UN-pinned Started row creates its event; the pending list is neither read nor written for it', async () => {
    const started = {
      id: 'legacy', userId: 'u1', taskId: 'a', habitId: null, title: 'A', startsAt: new Date(at('09:00')), endsAt: new Date(at('10:00')),
      pinned: false, engineKey: null, googleEventId: null, googleCalendarId: null, startedAt: new Date(at('07:55')),
      createdAt: new Date(0), updatedAt: new Date(0),
    } as ScheduledBlock;
    const w = world([task('a', 3, 60)], { blocks: [started] });
    await recordPendingDeletes(w.pending, 'u1', [{ calendarId: 'cal-auto', eventId: 'other-removed' }], at('07:00'));
    const writes: string[] = [];
    const enqueue = w.pending.enqueue.bind(w.pending);
    w.pending.enqueue = async (...args) => { writes.push('enqueue'); return enqueue(...args); };
    await w.cycle('08:00');
    const row = w.blocks.all().find((b) => b.id === 'legacy')!;
    expect(row.googleEventId).toBe(eventIdFor('block', 'legacy'));
    expect(w.client.liveEvent('cal-auto', row.googleEventId!)).toBeTruthy();
    expect(writes).toEqual([]);
    expect(w.pending.all()).toEqual([]); // only the unrelated entry, drained
  });
});

describe('the drain runs outside the user lock', () => {
  it('no pending delete is sent while reconcile holds the lock (a route waiting for it is never held up by Google)', async () => {
    const w = world([task('a', 3, 60)]);
    await w.cycle('08:00');
    await recordPendingDeletes(w.pending, 'u1', [{ calendarId: 'cal-auto', eventId: 'gone-1' }], at('08:00'));
    let locked = false;
    let lockSections = 0;
    const exclusive = async <T>(fn: () => Promise<T>) => { lockSections += 1; locked = true; try { return await fn(); } finally { locked = false; } };
    const lockedAtDelete: boolean[] = [];
    const del = w.client.deleteEvent.bind(w.client);
    w.client.deleteEvent = async (t, cal, id) => { if (id === 'gone-1') lockedAtDelete.push(locked); return del(t, cal, id); };
    w.clock.now = at('08:10');
    await reconcile({ ...w.processDepsFor(), exclusive }, 'u1', w.clock.now);
    expect(lockSections).toBeGreaterThan(0);
    expect(lockedAtDelete).toEqual([false]);
    expect(w.pending.all()).toEqual([]);
  });
});

