import { describe, it, expect } from 'vitest';
import type { Habit, ScheduledBlock, Task } from '@notreclaim/db';
import type { SchedulingRepositories } from '@notreclaim/core';
import { reconcile, rememberUnadoptedEvents, STUCK_HOLD_MS, UNADOPTED_MAX_AGE_MS, UNADOPTED_MAX_PER_USER, type ReconcileDeps } from '../src/reconcile.js';
import { GoogleApiError, GoogleAuthError, GoogleGrantRevokedError, GoogleNetworkError, GoogleTimeoutError } from '../src/errors.js';
import { FakeGoogleClient, fakeScheduledBlockStore, fakeUserRepo, makeSettings, makeTask, makeUser } from './fakes.js';

/**
 * Google unreachable (owner decisions 2026-11-28): "blocks already in Google stay put and new
 * work is planned around them; everything reshuffles when Google is back", and "only a piece
 * still running when Google returns is sent once". Through a real reconcile against a
 * Google-like store (edit stamps, window-filtered listings, an outage switch) and a
 * Postgres-like block store (unique engine key, stamps, range filter).
 */
const M = 60_000;
const at = (hm: string, day = '05') => Date.parse(`2026-01-${day}T${hm}:00.000Z`); // 05 = Monday

function world(opts: { tasks?: Task[]; habits?: Habit[]; requireStartToTrack?: boolean } = {}) {
  const clock = { now: at('08:00') };
  const blocks = fakeScheduledBlockStore([], { realistic: true, snapshotReads: true, clock: () => clock.now });
  const client = new FakeGoogleClient();
  client.eventStore = { reserveDeletedIds: true, writeToDeleted: 'notFound' };
  client.eventClock = () => clock.now;
  client.filterListingWindow = true;
  const tasks = opts.tasks ?? [];
  const habits = opts.habits ?? [];
  const settings = makeSettings({
    horizonDays: 2, requireStartToTrack: opts.requireStartToTrack ?? false,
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
  let tokenError: Error | null = null;
  const tokenCalls: number[] = [];
  const unusable: unknown[] = [];
  const deps: ReconcileDeps = {
    client, users, scheduledBlocks: blocks, schedulingRepos: repos,
    tokens: { getAccessToken: async (_u, now) => { tokenCalls.push(now); if (tokenError) throw tokenError; return 'tok'; } },
    stuckRows: new Map(),
    onUnusable: (cause) => unusable.push(cause),
  };
  const writes = () => ({ insert: client.insertedEvents.length, update: client.updatedEvents.length, delete: client.deletedEvents.length });
  const cycle = async (hm: string, day = '05') => {
    clock.now = at(hm, day);
    return reconcile(deps, 'u1', clock.now);
  };
  const row = (taskId: string) => blocks.all().find((b) => b.taskId === taskId);
  return {
    clock, blocks, client, tasks, habits, users, deps, writes, cycle, row, unusable, tokenCalls,
    setTokenError: (e: Error | null) => { tokenError = e; },
  };
}
type World = ReturnType<typeof world>;

const task = (id: string, priority: number, minutes: number, over: Partial<Task> = {}) => makeTask({
  id, title: id.toUpperCase(), priority, durationMs: minutes * M, minChunkMs: Math.min(minutes, 60) * M, maxChunkMs: Math.min(minutes, 60) * M,
  dueBy: new Date(at('17:00', '06')), ...over,
});

/** The steady-state checks: one live event per mirrored upcoming row, at its times; no orphan; no overlap. */
function converged(w: World) {
  const now = w.clock.now;
  const live = w.client.liveEvents('cal-auto');
  const rows = w.blocks.all();
  const upcoming = rows.filter((r) => r.endsAt.getTime() > now);
  const problems: string[] = [];
  for (const r of upcoming) {
    if (!r.googleEventId) { problems.push(`unsent ${r.taskId}`); continue; }
    const e = live.find((x) => x.id === r.googleEventId);
    if (!e) problems.push(`no event for ${r.taskId}`);
    else if (Date.parse(e.startDateTime) !== r.startsAt.getTime() || Date.parse(e.endDateTime) !== r.endsAt.getTime()) problems.push(`stale event for ${r.taskId}`);
  }
  const referenced = new Set(rows.map((r) => r.googleEventId));
  for (const e of live) if (!referenced.has(e.id)) problems.push(`orphan event ${e.summary}`);
  for (let i = 0; i < upcoming.length; i++) {
    for (let j = i + 1; j < upcoming.length; j++) {
      const a = upcoming[i]!; const b = upcoming[j]!;
      if (a.startsAt < b.endsAt && b.startsAt < a.endsAt) problems.push(`overlap ${a.taskId}×${b.taskId}`);
    }
  }
  return problems;
}
const mirroredSnapshot = (w: World) => new Map(w.blocks.all().filter((r) => r.googleEventId).map((r) => [r.id, JSON.stringify(r)]));
const hm = (r: ScheduledBlock | undefined) => (r ? `${r.startsAt.toISOString().slice(8, 16).replace('T', ' ')}-${r.endsAt.toISOString().slice(11, 16)}` : 'none');
const hmAll = (w: { blocks: { all(): ScheduledBlock[] } }, taskId: string) => w.blocks.all().filter((b) => b.taskId === taskId).map(hm).sort();

describe('outage → deferred cycles with edits on both sides → recovery → steady state', () => {
  it.each([
    ['every Calendar call times out', () => new GoogleTimeoutError(15_000)],
    ['the network is down', () => new GoogleNetworkError(new TypeError('fetch failed'))],
  ])('%s: blocks Google shows stay put; recovery converges with no duplicate, no orphan, drift pins only what the user moved in Google; then zero writes', async (_n, outage) => {
    const w = world({ tasks: [task('a', 3, 60), task('b', 4, 60), task('e', 5, 60), task('f', 6, 60)] });
    await w.cycle('08:00');
    expect(converged(w)).toEqual([]);
    expect(w.blocks.all()).toHaveLength(4);

    // The outage.
    w.client.unreachable = outage();
    const before = mirroredSnapshot(w);
    const offline = async (time: string) => {
      const writes = w.writes();
      const r = await w.cycle(time);
      expect(r).toMatchObject({ googleDeferred: true, pinned: 0, removed: 0 });
      expect(w.writes()).toEqual(writes); // no Google write
      for (const [id, json] of before) {
        const row = w.blocks.all().find((x) => x.id === id);
        if (row && !userTouched.has(row.taskId!)) expect(JSON.stringify(row), `${time}: mirrored row ${row.taskId} written`).toBe(json);
      }
      return r;
    };
    const userTouched = new Set<string>();
    w.tasks.push(task('c', 1, 120)); // urgent new work
    await offline('08:10');
    expect(hmAll(w, 'c')).toEqual(['05 13:00-14:00', '05 14:00-15:00']); // around A, B, E, F (09:00–13:00)
    w.tasks.find((t) => t.id === 'b')!.status = 'completed';
    await offline('08:15');
    expect(w.row('b')).toBeDefined(); // its block stays until Google can be told
    // The user drags A in the app (the route pins it and stamps it).
    userTouched.add('a');
    w.clock.now = at('08:20');
    await w.blocks.update('u1', w.row('a')!.id, { startsAt: new Date(at('16:00')), endsAt: new Date(at('17:00')), pinned: true });
    await offline('08:20');
    // The user, in Google: moves E to Tuesday, deletes F.
    w.clock.now = at('08:25');
    w.client.userMove('cal-auto', w.row('e')!.googleEventId!, at('10:00', '06'), at('11:00', '06'));
    w.client.userDelete('cal-auto', w.row('f')!.googleEventId!);
    await offline('08:25');
    expect(w.unusable.length).toBe(4);

    // Google is back.
    w.client.unreachable = null;
    const back = await w.cycle('08:40');
    expect(back).not.toHaveProperty('googleDeferred');
    expect(back).toMatchObject({ pinned: 1, removed: 1 }); // drift: E pinned at Google's time; F removed
    expect(converged(w)).toEqual([]);
    expect(hm(w.row('e'))).toBe('06 10:00-11:00');
    expect(w.row('e')).toMatchObject({ pinned: true, engineKey: null });
    expect(hm(w.row('a'))).toBe('05 16:00-17:00'); // the app's drag reached Google (app newer)
    expect(w.client.liveEvents('cal-auto').find((e) => e.id === w.row('a')!.googleEventId)!.startDateTime).toBe(new Date(at('16:00')).toISOString());
    expect(w.row('b')).toBeUndefined(); // swept with its event
    expect(hmAll(w, 'c')).toEqual(['05 09:00-10:00', '05 10:00-11:00']); // everything reshuffled: the urgent task first
    expect(w.row('f')).toBeDefined(); // re-placed (R10) under a new row
    const pinnedNotByUser = w.blocks.all().filter((r) => r.pinned && r.taskId !== 'a');
    expect(pinnedNotByUser.map((r) => r.taskId)).toEqual(['e']); // only what the user moved in Google

    // Steady state: zero writes, twice.
    for (const time of ['08:42', '08:44']) {
      const writes = w.writes();
      const r = await w.cycle(time);
      expect(r).toMatchObject({ created: 0, updated: 0, deleted: 0, attached: 0, pinnedSynced: 0, pinned: 0, removed: 0 });
      expect(w.writes()).toEqual(writes);
      expect(converged(w)).toEqual([]);
    }
  });

  it('a failed token refresh plans without Google (no listing) and catches up when the refresh works again', async () => {
    const w = world({ tasks: [task('a', 3, 60)] });
    await w.cycle('08:00');
    w.setTokenError(new GoogleAuthError('token endpoint down'));
    w.tasks.push(task('c', 1, 60));
    const lists = w.client.listCalls.length;
    expect(await w.cycle('08:10')).toMatchObject({ googleDeferred: true, created: 1 });
    expect(w.client.listCalls).toHaveLength(lists);
    expect(w.unusable).toEqual([expect.any(GoogleAuthError)]);
    w.setTokenError(null);
    await w.cycle('08:20');
    expect(converged(w)).toEqual([]);
  });

  it('a broken connection (revoked grant) plans without Google and never even asks for a token until the user reconnects', async () => {
    const w = world({ tasks: [task('a', 3, 60)] });
    await w.cycle('08:00');
    const calls = w.tokenCalls.length;
    await w.users.update('u1', { googleAuthBrokenAt: new Date(at('07:00')) });
    w.tasks.push(task('c', 1, 60));
    expect(await w.cycle('08:10')).toMatchObject({ googleDeferred: true, googleBroken: true, created: 1 });
    expect(await w.cycle('08:20')).toMatchObject({ googleDeferred: true, googleBroken: true });
    expect(w.tokenCalls).toHaveLength(calls);
    // Not "unreachable": nothing syncs until the user reconnects (Review B, 2026-11-29). Was [null, null].
    expect(w.unusable).toEqual([]);
    await w.users.update('u1', { googleAuthBrokenAt: null }); // reconnected
    await w.cycle('08:30');
    expect(converged(w)).toEqual([]);
  });

  it('a revoked grant found at the token refresh is a broken connection, not an outage: googleBroken, never reported unusable', async () => {
    const w = world({ tasks: [task('a', 3, 60)] });
    await w.cycle('08:00');
    w.setTokenError(new GoogleGrantRevokedError());
    expect(await w.cycle('08:10')).toMatchObject({ googleDeferred: true, googleBroken: true });
    expect(w.unusable).toEqual([]);
  });

  it('a piece planned while Google was unreachable that begins before it is back: sent once while it still runs, never again; a finished one stays app-only', async () => {
    const w = world({ tasks: [task('a', 3, 60)] });
    await w.cycle('08:00');
    w.client.unreachable = new GoogleTimeoutError(15_000);
    w.tasks.push(task('n', 1, 60));
    await w.cycle('08:30'); // n is placed after A (A is held): 10:00–11:00, unsent
    expect(hm(w.row('n'))).toBe('05 10:00-11:00');
    await w.cycle('10:20'); // n has begun (frozen, automatic tracking)
    w.client.unreachable = null;
    const inserts = w.client.insertedEvents.length;
    await w.cycle('10:30');
    expect(w.client.insertedEvents.length).toBe(inserts + 1);
    expect(w.row('n')!.googleEventId).not.toBeNull();
    const writes = w.writes();
    await w.cycle('10:35');
    await w.cycle('11:30');
    expect(w.writes()).toEqual(writes);
  });

  it('…and a piece that finished before Google is back stays app-only', async () => {
    const w = world({ tasks: [task('a', 3, 60)] });
    await w.cycle('08:00');
    w.client.unreachable = new GoogleTimeoutError(15_000);
    w.tasks.push(task('n', 1, 60));
    await w.cycle('08:30');
    await w.cycle('11:20');
    w.client.unreachable = null;
    await w.cycle('11:30');
    expect(w.row('n')!.googleEventId).toBeNull();
  });
});

describe('a row Google refused for good is remembered and planned around (no churn)', () => {
  it('held for STUCK_HOLD_MS, then tried again', async () => {
    const w = world({ tasks: [task('a', 3, 60)] });
    await w.cycle('08:00');
    const a = w.row('a')!;
    // A definite refusal: a 403 about that one event.
    w.client.onUpdateEvent = (id) => { if (id === a.googleEventId) throw new GoogleApiError(403, 'forbidden', 'forbiddenForNonOrganizer', 'calendar'); };
    w.tasks.push(task('c', 1, 60));
    await w.cycle('08:10');
    expect(w.deps.stuckRows!.get('u1')!.get(a.id)).toBe(at('08:10') + STUCK_HOLD_MS);
    expect(converged(w).filter((p) => p.startsWith('overlap'))).toEqual([]);
    const updates = w.client.updatedEvents.length;
    await w.cycle('08:15');
    expect(w.client.updatedEvents.length).toBe(updates); // A not tried again, nothing moved
    w.client.onUpdateEvent = null;
    await w.cycle('08:45'); // past the hold: tried again, accepted
    expect(w.deps.stuckRows!.get('u1')!.has(a.id)).toBe(false);
    expect(converged(w)).toEqual([]);
  });
});

describe('an outage that begins in the middle of an apply (Review A, 2026-11-29)', () => {
  it('B\'s move gets no answer and Google stays away: A is never sent onto B; no overlap through the outage and after; tracked time = union; steady state zero writes', async () => {
    const w = world({ tasks: [task('a', 3, 60), task('b', 4, 60), task('c', 5, 60)] });
    await w.cycle('08:00');
    expect([hm(w.row('a')), hm(w.row('b')), hm(w.row('c'))]).toEqual(['05 09:00-10:00', '05 10:00-11:00', '05 11:00-12:00']);
    const bEvent = w.row('b')!.googleEventId!;
    w.client.onUpdateEvent = (id) => {
      if (id === bEvent) {
        w.client.unreachable = new GoogleTimeoutError(15_000); // and Google stays away
        throw new GoogleTimeoutError(15_000);
      }
    };
    w.tasks.push(task('u', 1, 60));
    expect(await w.cycle('08:10')).toMatchObject({ googleDeferred: true });
    expect(converged(w).filter((p) => p.startsWith('overlap'))).toEqual([]);
    expect(hm(w.row('a'))).toBe('05 09:00-10:00'); // never sent onto B
    for (const t of ['08:30', '09:30', '10:30', '11:30']) {
      await w.cycle(t);
      expect(converged(w).filter((p) => p.startsWith('overlap')), t).toEqual([]);
    }
    w.client.onUpdateEvent = null;
    w.client.unreachable = null;
    await w.cycle('12:30');
    const writes = w.writes();
    await w.cycle('12:35');
    expect(w.writes()).toEqual(writes);
    expect(converged(w)).toEqual([]);
    // Every begun task row counts once: the sum of the tasks' recorded time equals the union.
    const rows = w.blocks.all().filter((r) => r.endsAt.getTime() <= at('12:35'));
    const sum = rows.reduce((x, r) => x + r.endsAt.getTime() - r.startsAt.getTime(), 0);
    const sorted = rows.map((r) => [r.startsAt.getTime(), r.endsAt.getTime()] as const).sort((x, y) => x[0] - y[0]);
    let union = 0; let end = -Infinity;
    for (const [a, b] of sorted) { if (b <= end) continue; union += b - Math.max(a, end); end = b; }
    expect(sum).toBe(union);
  });
});

describe('a habit under the hold, through reconcile', () => {
  it('mirrored occurrences stay put through an outage while urgent work goes around them; recovery converges; zero writes after', async () => {
    const habit = {
      id: 'h', userId: 'u1', title: 'H', priority: 2, chunkMs: 30 * M, perPeriod: 5, periodType: 'week', preferredStartMinute: 600, preferredEndMinute: 660,
      eligibleDays: [1, 2, 3, 4, 5], status: 'active', createdAt: new Date(0), updatedAt: new Date(0),
    } as unknown as Habit;
    const w = world({ tasks: [task('a', 3, 60)], habits: [habit] });
    await w.cycle('08:00');
    expect(converged(w)).toEqual([]);
    const occurrences = () => w.blocks.all().filter((r) => r.habitId === 'h').map((r) => JSON.stringify(r));
    const before = occurrences();
    w.client.unreachable = new GoogleTimeoutError(15_000);
    w.tasks.push(task('u', 1, 180));
    for (const t of ['08:10', '08:20']) {
      await w.cycle(t);
      expect(occurrences()).toEqual(before);
      expect(converged(w).filter((p) => p.startsWith('overlap'))).toEqual([]);
    }
    w.client.unreachable = null;
    await w.cycle('08:40');
    expect(converged(w)).toEqual([]);
    const writes = w.writes();
    await w.cycle('08:45');
    expect(w.writes()).toEqual(writes);
  });
});

describe('a landed insert whose row is removed during the outage (Review A, 2026-11-29)', () => {
  it('its derived event is removed on the first healthy cycle; no orphan; the memory empties', async () => {
    const w = world({ tasks: [task('a', 3, 60)] });
    w.deps.unadoptedEvents = new Map();
    // The insert lands but its answer is lost; then Google goes away.
    const insert = w.client.insertEvent.bind(w.client);
    w.client.insertEvent = async (...args) => {
      await insert(...args);
      w.client.unreachable = new GoogleTimeoutError(15_000);
      throw new GoogleTimeoutError(15_000);
    };
    await w.cycle('08:00');
    expect(w.row('a')!.googleEventId).toBeNull();
    expect(w.client.liveEvents('cal-auto')).toHaveLength(1); // landed
    w.client.insertEvent = insert;
    w.tasks.find((t) => t.id === 'a')!.status = 'completed';
    await w.cycle('08:10'); // deferred: the row goes, its event cannot be looked for
    expect(w.row('a')).toBeUndefined();
    expect(w.deps.unadoptedEvents.get('u1')?.size).toBe(1);
    w.client.unreachable = null;
    await w.cycle('08:20');
    expect(w.client.liveEvents('cal-auto')).toEqual([]);
    expect(w.deps.unadoptedEvents.has('u1')).toBe(false);
    expect(converged(w)).toEqual([]);
  });
});

describe('the unadopted-event memory is bounded', () => {
  it('per user at most UNADOPTED_MAX_PER_USER (oldest dropped); entries older than UNADOPTED_MAX_AGE_MS are dropped without a call', async () => {
    const store = new Map<string, Map<string, number>>();
    rememberUnadoptedEvents(store, 'u1', Array.from({ length: UNADOPTED_MAX_PER_USER + 2 }, (_, i) => `r${i}`), 1);
    expect(store.get('u1')!.size).toBe(UNADOPTED_MAX_PER_USER);
    expect(store.get('u1')!.has('r0')).toBe(false);

    const w = world({ tasks: [task('a', 3, 60)] });
    await w.cycle('08:00');
    w.deps.unadoptedEvents = new Map([['u1', new Map([['old-row', at('08:00') - UNADOPTED_MAX_AGE_MS - 1]])]]);
    const deletes = w.client.deletedEvents.length;
    await w.cycle('08:10');
    expect(w.client.deletedEvents).toHaveLength(deletes);
    expect(w.deps.unadoptedEvents.has('u1')).toBe(false);
  });
});
