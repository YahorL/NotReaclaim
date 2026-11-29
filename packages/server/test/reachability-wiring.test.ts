import { describe, it, expect, vi } from 'vitest';
import { GoogleApiError, GoogleGrantRevokedError, GoogleTimeoutError, type ReconcileResult } from '@notreclaim/google';
import { createReachabilityWiring } from '../src/google-reachability.js';
import { makeReplan } from '../src/replan-router.js';
import { pollAndReplan } from '../src/replan.js';
import { createEventBus, type ServerEvent } from '../src/events.js';

/**
 * Review B (2026-11-29): the "unreachable / answers again" state must change only when Google's
 * usability really changes — never per poll. A working inbound sync only lifts the back-off (so
 * the following replan tries Google); "answers again" is declared only by a replan that used
 * Google. A broken connection (revoked grant) is never reported as unreachable.
 */
const COUNTS: ReconcileResult = { created: 0, updated: 0, deleted: 0, pinned: 0, removed: 0, pinnedSynced: 0, pinnedFailed: 0 };
const DEFERRED: ReconcileResult = { ...COUNTS, googleDeferred: true };
const BROKEN: ReconcileResult = { ...COUNTS, googleDeferred: true, googleBroken: true };
const NOW = Date.parse('2026-11-30T13:00:00.000Z');
const POLL = 5 * 60_000;

function world(results: Array<ReconcileResult | 'sync-fails'>) {
  const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn() };
  const bus = createEventBus();
  const events: ServerEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const wiring = createReachabilityWiring({ log, emit: (e) => bus.emit(e) });
  let i = 0;
  let current: ReconcileResult | 'sync-fails' = COUNTS;
  const reconcile = vi.fn(async () => {
    if (current === 'sync-fails') return DEFERRED;
    return current;
  });
  const replan = makeReplan({
    reconcile, planLocally: vi.fn(), planDeferred: vi.fn(async () => DEFERRED), isConnected: async () => true,
    reachability: wiring.reachability,
  });
  const poll = async (now: number) => {
    current = results[Math.min(i, results.length - 1)]!;
    i += 1;
    await pollAndReplan({
      sync: async () => { if (current === 'sync-fails') throw new GoogleTimeoutError(15_000); return { upserted: 0, deleted: 0, fullResync: false }; },
      replan, bus, now: () => now, onSyncOk: wiring.onSyncOk, onSyncFailed: (id, err) => wiring.onSyncFailed(id, err, now),
    }, 'u1');
  };
  const statusEvents = () => events.filter((e) => e.type === 'google.status');
  return { log, events, statusEvents, poll, wiring, reconcile };
}

describe('reachability wiring over polls', () => {
  it('sync works but the reconcile defers on every poll: one transition and one log line, not one per poll', async () => {
    const w = world([DEFERRED]);
    for (let p = 0; p < 5; p++) await w.poll(NOW + p * POLL);
    expect(w.reconcile).toHaveBeenCalledTimes(5); // each poll's sync lifted the back-off: Google was tried
    expect(w.statusEvents()).toEqual([{ type: 'google.status', userId: 'u1', unreachable: true }]);
    expect(w.log.warn).toHaveBeenCalledTimes(1);
    expect(w.log.info).not.toHaveBeenCalled();
    expect(w.wiring.reachability.unreachableSince('u1')).toBe(NOW);
  });

  it('then a replan that uses Google: exactly one recovery', async () => {
    const w = world([DEFERRED, DEFERRED, COUNTS, COUNTS]);
    for (let p = 0; p < 4; p++) await w.poll(NOW + p * POLL);
    expect(w.statusEvents().map((e) => (e as { unreachable: boolean }).unreachable)).toEqual([true, false]);
    expect(w.log.info).toHaveBeenCalledTimes(1);
    expect(w.wiring.reachability.unreachableSince('u1')).toBeNull();
  });

  it('the sync itself failing (Google down): the replan plans without Google at once, one transition', async () => {
    const w = world(['sync-fails', 'sync-fails', 'sync-fails']);
    for (let p = 0; p < 3; p++) await w.poll(NOW + p * POLL);
    expect(w.reconcile).not.toHaveBeenCalled(); // backed off by the failed sync
    expect(w.statusEvents()).toHaveLength(1);
    expect(w.log.error).not.toHaveBeenCalled();
  });

  it('Google flapping (alternate polls): one transition per real change of state, at most one per poll', async () => {
    const w = world([DEFERRED, COUNTS, DEFERRED, COUNTS]);
    for (let p = 0; p < 4; p++) await w.poll(NOW + p * POLL);
    expect(w.statusEvents().map((e) => (e as { unreachable: boolean }).unreachable)).toEqual([true, false, true, false]);
  });

  it('a broken connection is never reported as unreachable', async () => {
    const w = world([BROKEN, BROKEN]);
    for (let p = 0; p < 2; p++) await w.poll(NOW + p * POLL);
    expect(w.statusEvents()).toEqual([]);
    expect(w.log.warn).not.toHaveBeenCalled();
    expect(w.wiring.reachability.unreachableSince('u1')).toBeNull();
  });

  it('a user unreachable before the grant broke is no longer reported unreachable (silently)', async () => {
    const w = world([DEFERRED, BROKEN]);
    await w.poll(NOW);
    await w.poll(NOW + POLL);
    expect(w.wiring.reachability.unreachableSince('u1')).toBeNull();
    expect(w.statusEvents()).toHaveLength(1); // no "answers again"
    expect(w.log.info).not.toHaveBeenCalled();
  });
});

describe('the sync hooks', () => {
  it('a sync failing because Google cannot be used starts the back-off; a revoked grant does not; anything else is logged', () => {
    const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn() };
    const w = createReachabilityWiring({ log, emit: vi.fn() });
    w.onSyncFailed('u1', new GoogleGrantRevokedError(), NOW);
    expect(w.reachability.unreachableSince('u1')).toBeNull();
    const other = new GoogleApiError(400, 'bad');
    w.onSyncFailed('u1', other, NOW);
    expect(log.error).toHaveBeenCalledWith(other);
    expect(w.reachability.unreachableSince('u1')).toBeNull();
    w.onSyncFailed('u1', new GoogleTimeoutError(15_000), NOW);
    expect(w.reachability.isBackedOff('u1', NOW + 1)).toBe(true);
    expect(log.warn).toHaveBeenCalledTimes(1);
    w.onSyncOk('u1');
    expect(w.reachability.isBackedOff('u1', NOW + 1)).toBe(false);
    expect(w.reachability.unreachableSince('u1')).toBe(NOW); // not "answers again" yet
  });

  it('onUnusable starts the back-off with the cause in the log line', () => {
    const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn() };
    const emit = vi.fn();
    const w = createReachabilityWiring({ log, emit });
    w.onUnusable('u1', NOW, new GoogleTimeoutError(15_000));
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u1', cause: expect.objectContaining({ name: 'GoogleTimeoutError' }) }),
      expect.stringMatching(/cannot be used/),
    );
    expect(emit).toHaveBeenCalledWith({ type: 'google.status', userId: 'u1', unreachable: true });
  });
});

describe('the "still cannot be used" line', () => {
  it('is a warn with the error class and status, at most hourly, and no status event', () => {
    const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn() };
    const emit = vi.fn();
    const w = createReachabilityWiring({ log, emit });
    const err = new GoogleApiError(401, 'Invalid Credentials');
    w.onUnusable('u1', NOW, err);
    w.onUnusable('u1', NOW + 60 * 60_000, err);
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenLastCalledWith(
      expect.objectContaining({ userId: 'u1', since: new Date(NOW).toISOString(), cause: expect.objectContaining({ name: 'GoogleApiError', status: 401 }) }),
      expect.stringMatching(/still cannot be used/),
    );
    expect(emit).toHaveBeenCalledTimes(1);
  });
});

describe('the connection breaking or being re-linked drops the "unreachable" state (re-review, 2026-11-29)', () => {
  it.each([
    ['the grant breaks (token service)', true],
    ['a re-link heals a broken grant (link callback)', false],
  ])('%s: unreachableSince is cleared silently, so no stale quiet note and no misleading "answers again" later', (_n, broken) => {
    const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn() };
    const bus = createEventBus();
    const events: ServerEvent[] = [];
    bus.subscribe((e) => events.push(e));
    const w = createReachabilityWiring({ log, emit: (e) => bus.emit(e), subscribe: (l) => bus.subscribe(l) });
    w.onUnusable('u1', NOW, new GoogleTimeoutError(15_000));
    expect(w.reachability.unreachableSince('u1')).toBe(NOW);
    bus.emit({ type: 'google.status', userId: 'u1', broken });
    expect(w.reachability.unreachableSince('u1')).toBeNull();
    w.reachability.markUsable('u1');
    expect(log.info).not.toHaveBeenCalled(); // nothing to declare: the state was dropped
    expect(events.filter((e) => e.type === 'google.status' && 'unreachable' in e)).toHaveLength(1);
  });

  it('its own unreachable events never drop the state', () => {
    const bus = createEventBus();
    const w = createReachabilityWiring({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }, emit: (e) => bus.emit(e), subscribe: (l) => bus.subscribe(l) });
    w.onUnusable('u1', NOW, new GoogleTimeoutError(15_000));
    expect(w.reachability.unreachableSince('u1')).toBe(NOW);
  });
});
