import { describe, it, expect } from 'vitest';
import { reconcile } from '../src/reconcile.js';
import { eventIdFor } from '../src/event-ids.js';
import { GoogleApiError, GoogleGrantRevokedError, GoogleTimeoutError } from '../src/errors.js';
import {
  FakeGoogleClient, fakeUserRepo, fakeScheduledBlockStore, fakeSchedulingRepos, fakeTokenProvider,
  makeUser, makeSettings, makeTask, makeScheduledBlock,
} from './fakes.js';

/**
 * The user deleted the NotReclaim calendar in Google (owner decision 2026-11-27: "fix the lost
 * calendar in this batch"). Drift's listing of it fails; only when the calendar resource ITSELF
 * then answers 404/410 is it taken as gone. Under the user lock (and only if it is still the
 * stored one): the Google ids of the user's rows on it are cleared, then the stored id forgotten;
 * the ensure path creates a new calendar, and the same cycle's apply re-sends the upcoming blocks
 * through the ordinary attach paths. One warn hook per recovery.
 */
const NOW = Date.parse('2026-01-05T00:00:00.000Z'); // Monday; the engine places t1 at 09:00–09:30

function world(opts: { exclusive?: (fn: () => Promise<unknown>) => Promise<unknown> } = {}) {
  const blocks = fakeScheduledBlockStore([
    // An engine row of t1 where the engine wants it (unchanged), mirrored on the lost calendar.
    makeScheduledBlock({ id: 'up', engineKey: 'task:t1:0', googleEventId: 'e-up', googleCalendarId: 'cal-lost', startsAt: new Date('2026-01-05T09:00:00.000Z'), endsAt: new Date('2026-01-05T09:30:00.000Z') }),
    // A pinned upcoming block of t2.
    makeScheduledBlock({ id: 'pin', taskId: 't2', pinned: true, googleEventId: 'e-pin', googleCalendarId: 'cal-lost', startsAt: new Date('2026-01-05T13:00:00.000Z'), endsAt: new Date('2026-01-05T13:30:00.000Z') }),
    // History: a past block of t2 (pinned, ended).
    makeScheduledBlock({ id: 'past', taskId: 't2', pinned: true, googleEventId: 'e-past', googleCalendarId: 'cal-lost', startsAt: new Date('2026-01-02T09:00:00.000Z'), endsAt: new Date('2026-01-02T09:30:00.000Z') }),
  ]);
  const all = blocks.listByUserInRange.bind(blocks);
  blocks.listByUserInRange = async (...args: Parameters<typeof all>) => {
    const [, start, end] = args as unknown as [string, Date, Date];
    return (await all()).filter((b) => b.startsAt < end && b.endsAt > start);
  };
  const client = new FakeGoogleClient();
  client.eventStore = { reserveDeletedIds: false, writeToDeleted: 'notFound' };
  client.goneCalendars.add('cal-lost');
  const users = fakeUserRepo([makeUser({ id: 'u1', autoScheduledCalendarId: 'cal-lost' })]);
  const lost: unknown[] = [];
  const deps = {
    client, tokens: fakeTokenProvider(), users, scheduledBlocks: blocks,
    schedulingRepos: fakeSchedulingRepos({ settings: makeSettings(), tasks: [makeTask({ id: 't1' }), makeTask({ id: 't2', durationMs: 1_800_000 })], blockStore: blocks }),
    onCalendarLost: (info: unknown) => lost.push(info),
    ...(opts.exclusive ? { exclusive: opts.exclusive as never } : {}),
  };
  const row = (id: string) => blocks.all().find((b) => b.id === id)!;
  return { blocks, client, users, deps, lost, row };
}

describe('reconcile: the NotReclaim calendar was deleted in Google', () => {
  it.each([
    ['its listing answers 404', 'notFound' as const],
    ['its listing answers 410', 'gone' as const],
  ])('%s and the calendar itself is gone: a new calendar is created and the upcoming blocks are re-sent to it in the same cycle', async (_name, listing) => {
    const w = world();
    w.client.goneCalendarListing = listing;

    await reconcile(w.deps, 'u1', NOW);

    const user = await w.users.findById('u1');
    expect(user!.autoScheduledCalendarId).toBe('cal-auto');
    expect(w.client.createdCalendars).toEqual(['NotReclaim']);
    expect(w.lost).toEqual([{ lostCalendarId: 'cal-lost', clearedRows: 3 }]);
    // Upcoming blocks are on the new calendar under their row ids; the past one is not re-sent.
    expect(w.client.liveEvents('cal-auto').map((e) => e.id).sort()).toEqual([eventIdFor('block', 'pin'), eventIdFor('block', 'up')].sort());
    expect([w.row('up').googleCalendarId, w.row('pin').googleCalendarId]).toEqual(['cal-auto', 'cal-auto']);
    expect(w.row('past')).toMatchObject({ googleEventId: null, googleCalendarId: null });

    // Next cycle: drift lists the new calendar, finds every re-sent row, removes none; no second recovery.
    const next = await reconcile(w.deps, 'u1', NOW);
    expect(next).toMatchObject({ removed: 0, created: 0, attached: 0, pinnedSynced: 0 });
    expect(w.client.createdCalendars).toHaveLength(1);
    expect(w.lost).toHaveLength(1);
    expect(w.blocks.all().map((b) => b.id).sort()).toEqual(['past', 'pin', 'up']);
  });

  it('a calendar that still exists (its listing failed for another reason, or it is only hidden) is not replaced: the original error is thrown', async () => {
    const w = world();
    w.client.calendarExistsAnswer = true;
    await expect(reconcile(w.deps, 'u1', NOW)).rejects.toMatchObject({ status: 404 });
    expect(w.client.createdCalendars).toEqual([]);
    expect(w.row('up').googleEventId).toBe('e-up');
    expect((await w.users.findById('u1'))!.autoScheduledCalendarId).toBe('cal-lost');
  });

  it.each([
    ['a timeout', new GoogleTimeoutError(15_000)],
    ['a 503', new GoogleApiError(503, 'backend error')],
    ['a 403', new GoogleApiError(403, 'forbidden')],
  ])('the confirming call failing with %s acts on nothing: the original listing error is thrown', async (_name, err) => {
    const w = world();
    w.client.calendarExistsAnswer = err;
    await expect(reconcile(w.deps, 'u1', NOW)).rejects.toMatchObject({ status: 404 });
    expect(w.client.createdCalendars).toEqual([]);
    expect(w.row('up').googleEventId).toBe('e-up');
  });

  it('a listing failing with a 403 is never taken for a lost calendar (no confirming call)', async () => {
    const w = world();
    w.client.goneCalendars.clear();
    const err = new GoogleApiError(403, 'forbidden');
    w.client.listFailure = err;
    await expect(reconcile(w.deps, 'u1', NOW)).rejects.toBe(err);
    expect(w.client.calendarExistsCalls).toEqual([]);
    expect(w.client.createdCalendars).toEqual([]);
  });

  // Changed on purpose 2026-11-29 (Google unreachable batch): these used to reject with the
  // listing error; Google being unusable now plans without it instead (still never a lost calendar).
  it.each([
    ['a timeout', new GoogleTimeoutError(15_000)],
    ['a 5xx', new GoogleApiError(503, 'backend error')],
    ['a 429', new GoogleApiError(429, 'rate limited')],
  ])('a listing failing with %s is never taken for a lost calendar (no confirming call): the cycle is planned without Google', async (_name, err) => {
    const w = world();
    w.client.goneCalendars.clear();
    w.client.listFailure = err;
    expect(await reconcile(w.deps, 'u1', NOW)).toMatchObject({ googleDeferred: true });
    expect(w.client.calendarExistsCalls).toEqual([]);
    expect(w.client.createdCalendars).toEqual([]);
    expect(w.row('up').googleEventId).toBe('e-up');
  });

  // Changed on purpose 2026-11-29: was "fails before any listing"; now planned without Google.
  it('a revoked grant is caught before any listing: nothing is recovered, the cycle is planned without Google', async () => {
    const w = world();
    const revoked = new GoogleGrantRevokedError();
    expect(await reconcile({ ...w.deps, tokens: { getAccessToken: async () => { throw revoked; } } }, 'u1', NOW)).toMatchObject({ googleDeferred: true });
    expect(w.client.calendarExistsCalls).toEqual([]);
    expect(w.client.listCalls).toEqual([]);
    expect(w.row('up').googleEventId).toBe('e-up');
  });

  // Changed on purpose 2026-11-29: was "the cycle fails …"; the cycle is now planned without Google.
  it('creating the new calendar fails: the cycle is planned without Google with the rows already cleared and the id forgotten; the next cycle creates it and re-sends', async () => {
    const w = world();
    w.client.createCalendarFailure = new GoogleApiError(503, 'backend error');
    expect(await reconcile(w.deps, 'u1', NOW)).toMatchObject({ googleDeferred: true });
    expect((await w.users.findById('u1'))!.autoScheduledCalendarId).toBeNull();
    expect(w.row('up').googleEventId).toBeNull();

    w.client.createCalendarFailure = null;
    await reconcile(w.deps, 'u1', NOW);
    expect((await w.users.findById('u1'))!.autoScheduledCalendarId).toBe('cal-auto');
    expect(w.client.liveEvents('cal-auto')).toHaveLength(2);
    expect(w.lost).toHaveLength(1); // one warn per detection
  });

  it('the rows are cleared BEFORE the lost id is forgotten: a failure in between leaves it stored, so the next cycle recovers again (no row is ever left pointing at a calendar drift no longer lists)', async () => {
    const w = world();
    const clear = w.blocks.clearGoogleIdsForCalendar.bind(w.blocks);
    w.blocks.clearGoogleIdsForCalendar = async () => { throw Object.assign(new Error('Connection reset'), { code: 'P1017' }); };
    await expect(reconcile(w.deps, 'u1', NOW)).rejects.toThrow('Connection reset');
    expect((await w.users.findById('u1'))!.autoScheduledCalendarId).toBe('cal-lost');

    w.blocks.clearGoogleIdsForCalendar = clear;
    const next = await reconcile(w.deps, 'u1', NOW);
    expect(next.removed).toBe(0);
    expect(w.blocks.all().map((b) => b.id).sort()).toEqual(['past', 'pin', 'up']);
    expect(w.client.liveEvents('cal-auto')).toHaveLength(2);
  });

  it('under the lock the stored calendar is no longer the lost one (recovered meanwhile): nothing is cleared again', async () => {
    let w!: ReturnType<typeof world>;
    w = world({
      exclusive: async (fn) => {
        // Another recovery finished while this one waited for the lock.
        if ((await w.users.findById('u1'))!.autoScheduledCalendarId === 'cal-lost') await w.users.update('u1', { autoScheduledCalendarId: 'cal-other' });
        return fn();
      },
    });
    w.client.goneCalendars.add('cal-other'); // keep the test to one recovery attempt
    await expect(reconcile(w.deps, 'u1', NOW)).rejects.toBeTruthy();
    expect(w.row('up').googleEventId).toBe('e-up');
    expect(w.lost).toEqual([]);
  });

  it('at most one recovery per cycle: if the new calendar\'s listing fails too, that error is thrown', async () => {
    const w = world();
    w.client.goneCalendars.add('cal-auto'); // the new one "vanishes" as well
    await expect(reconcile(w.deps, 'u1', NOW)).rejects.toMatchObject({ status: 404 });
    expect(w.client.createdCalendars).toEqual(['NotReclaim']);
    expect(w.lost).toHaveLength(1);
  });
});

describe('reconcile: a lost calendar × Started, frozen, past and beyond-horizon rows (re-plan after Started)', () => {
  // Changed on purpose 2026-11-29 (owner decision 2026-11-28, "only a piece still running when
  // Google returns is sent once"): the running frozen piece is now re-sent too (it was not).
  it('every row\'s ids are cleared, no row\'s times or Started stamp change; the running pieces (pinned Started, and frozen) are re-sent, the others are not; the next cycle removes nothing', async () => {
    const startedAt = new Date('2026-01-04T23:45:00.000Z');
    const blocks = fakeScheduledBlockStore([
      // Started, pinned, running at NOW (00:00).
      makeScheduledBlock({ id: 'run', taskId: 't9', pinned: true, startedAt, googleEventId: 'e-run', googleCalendarId: 'cal-lost', startsAt: startedAt, endsAt: new Date('2026-01-05T00:30:00.000Z') }),
      // Automatic tracking, begun, never Started, un-pinned: frozen (a recorded piece).
      makeScheduledBlock({ id: 'frozen', taskId: 't8', engineKey: 'task:t8:0', googleEventId: 'e-frozen', googleCalendarId: 'cal-lost', startsAt: new Date('2026-01-04T23:50:00.000Z'), endsAt: new Date('2026-01-05T00:20:00.000Z') }),
      // Started and pinned, dragged beyond the horizon.
      makeScheduledBlock({ id: 'far', taskId: 't9', pinned: true, startedAt, googleEventId: 'e-far', googleCalendarId: 'cal-lost', startsAt: new Date('2026-02-01T09:00:00.000Z'), endsAt: new Date('2026-02-01T09:30:00.000Z') }),
      // History.
      makeScheduledBlock({ id: 'past', taskId: 't9', pinned: true, startedAt: new Date('2026-01-02T09:00:00.000Z'), googleEventId: 'e-past', googleCalendarId: 'cal-lost', startsAt: new Date('2026-01-02T09:00:00.000Z'), endsAt: new Date('2026-01-02T09:30:00.000Z') }),
    ]);
    const all = blocks.listByUserInRange.bind(blocks);
    blocks.listByUserInRange = async (...args: Parameters<typeof all>) => {
      const [, start, end] = args as unknown as [string, Date, Date];
      return (await all()).filter((b) => b.startsAt < end && b.endsAt > start);
    };
    const before = blocks.all().map((b) => ({ id: b.id, startsAt: b.startsAt, endsAt: b.endsAt, startedAt: b.startedAt, pinned: b.pinned, engineKey: b.engineKey }));
    const client = new FakeGoogleClient();
    client.eventStore = { reserveDeletedIds: false, writeToDeleted: 'notFound' };
    client.goneCalendars.add('cal-lost');
    const users = fakeUserRepo([makeUser({ id: 'u1', autoScheduledCalendarId: 'cal-lost' })]);
    const deps = {
      client, tokens: fakeTokenProvider(), users, scheduledBlocks: blocks,
      schedulingRepos: fakeSchedulingRepos({ settings: makeSettings(), tasks: [], blockStore: blocks }),
    };

    await reconcile(deps, 'u1', NOW);

    const after = blocks.all();
    expect(after.map((b) => ({ id: b.id, startsAt: b.startsAt, endsAt: b.endsAt, startedAt: b.startedAt, pinned: b.pinned, engineKey: b.engineKey }))).toEqual(before);
    const ids = Object.fromEntries(after.map((b) => [b.id, b.googleEventId]));
    expect(ids).toEqual({ run: eventIdFor('block', 'run'), frozen: eventIdFor('block', 'frozen'), far: null, past: null });
    expect(client.liveEvents('cal-auto').map((e) => e.id).sort()).toEqual([eventIdFor('block', 'frozen'), eventIdFor('block', 'run')].sort());
    // Clearing ids never turns into bulk deletes of derived ids against the NEW calendar: no row
    // here is swept (pinned, frozen, past), so no delete at all (Review A bound).
    expect(client.deletedEvents).toEqual([]);

    const next = await reconcile(deps, 'u1', NOW);
    expect(next.removed).toBe(0);
    expect(blocks.all().map((b) => b.id).sort()).toEqual(['far', 'frozen', 'past', 'run']);
  });
});

describe('reconcile: a calendar this process created a few minutes ago is never declared lost (Review B)', () => {
  it('inside the window a listing 404 + confirming 404 is an ordinary failure; after it, the recovery runs', async () => {
    const w = world();
    const createdCalendars = new Map<string, { calendarId: string; at: number }>();
    const deps = { ...w.deps, createdCalendars };
    await reconcile(deps, 'u1', NOW); // recovers: creates cal-auto at NOW
    expect(createdCalendars.get('u1')).toEqual({ calendarId: 'cal-auto', at: NOW });

    w.client.goneCalendars.add('cal-auto'); // Google answers 404 for the brand-new calendar
    await expect(reconcile(deps, 'u1', NOW + 5 * 60_000)).rejects.toMatchObject({ status: 404 });
    expect(w.client.createdCalendars).toHaveLength(1);
    expect((await w.users.findById('u1'))!.autoScheduledCalendarId).toBe('cal-auto');
    expect(w.lost).toHaveLength(1);

    await reconcile(deps, 'u1', NOW + 11 * 60_000); // past the window: declared lost, recovered
    expect(w.client.createdCalendars).toHaveLength(2);
    expect(w.lost).toHaveLength(2);
  });
});
