import { describe, it, expect, vi } from 'vitest';
import { replanAfterMutation, pollAndReplan } from '../src/replan.js';
import { createEventBus } from '../src/events.js';
import type { ServerEvent } from '../src/events.js';

const COUNTS = { created: 1, updated: 0, deleted: 0, pinned: 0, removed: 0, pinnedSynced: 0, pinnedFailed: 0 };
const SYNC = { upserted: 2, deleted: 0, fullResync: false };
const NOW = 1_700_000_000_000;

function capture(bus = createEventBus()) {
  const events: ServerEvent[] = [];
  bus.subscribe((e) => events.push(e));
  return { bus, events };
}

describe('replanAfterMutation', () => {
  it('reconciles and emits schedule.updated with the counts', async () => {
    const { bus, events } = capture();
    const reconcile = vi.fn(async () => COUNTS);

    await replanAfterMutation({ replan: reconcile, bus, now: () => NOW }, 'u1');

    expect(reconcile).toHaveBeenCalledWith('u1', NOW);
    expect(events).toEqual([{ type: 'schedule.updated', userId: 'u1', counts: COUNTS }]);
  });

  it('swallows a reconcile failure, emits nothing, and logs', async () => {
    const { bus, events } = capture();
    const reconcile = vi.fn(async () => {
      throw new Error('google down');
    });
    const log = vi.fn();

    await expect(replanAfterMutation({ replan: reconcile, bus, now: () => NOW, log }, 'u1')).resolves.toBeUndefined();

    expect(events).toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.any(Error));
  });
});

describe('pollAndReplan', () => {
  it('syncs then reconciles and emits sync.completed and schedule.updated', async () => {
    const { bus, events } = capture();
    const sync = vi.fn(async () => SYNC);
    const reconcile = vi.fn(async () => COUNTS);

    await pollAndReplan({ sync, replan: reconcile, bus, now: () => NOW }, 'u1');

    expect(sync).toHaveBeenCalledWith('u1', NOW);
    expect(reconcile).toHaveBeenCalledWith('u1', NOW);
    expect(events).toEqual([
      { type: 'sync.completed', userId: 'u1', sync: SYNC, counts: COUNTS },
      { type: 'schedule.updated', userId: 'u1', counts: COUNTS },
    ]);
  });

  // Was "propagates a sync failure and emits nothing" (the replan never ran). Changed on purpose
  // 2026-11-29 (owner decision 2026-11-28: plan while Google is unreachable).
  it('a sync failure no longer stops the replan: it is handed to onSyncFailed (or logged) and schedule.updated is emitted, no sync.completed', async () => {
    const { bus, events } = capture();
    const failure = new Error('sync failed');
    const sync = vi.fn(async () => { throw failure; });
    const reconcile = vi.fn(async () => COUNTS);
    const onSyncFailed = vi.fn();
    const onSyncOk = vi.fn();

    await pollAndReplan({ sync, replan: reconcile, bus, now: () => NOW, onSyncFailed, onSyncOk }, 'u1');

    expect(onSyncFailed).toHaveBeenCalledWith('u1', failure);
    expect(onSyncOk).not.toHaveBeenCalled();
    expect(reconcile).toHaveBeenCalledWith('u1', NOW);
    expect(events).toEqual([{ type: 'schedule.updated', userId: 'u1', counts: COUNTS }]);

    const log = vi.fn();
    await pollAndReplan({ sync, replan: reconcile, bus, now: () => NOW, log }, 'u1');
    expect(log).toHaveBeenCalledWith(failure);
  });

  it('a sync that works tells onSyncOk (the probe) before the replan', async () => {
    const { bus } = capture();
    const order: string[] = [];
    await pollAndReplan({
      sync: async () => { order.push('sync'); return SYNC; },
      replan: async () => { order.push('replan'); return COUNTS; },
      onSyncOk: () => order.push('ok'), bus, now: () => NOW,
    }, 'u1');
    expect(order).toEqual(['sync', 'ok', 'replan']);
  });

  it('a replan failure still propagates (per-user isolation in the poll cycle)', async () => {
    const { bus } = capture();
    await expect(pollAndReplan({ sync: async () => SYNC, replan: async () => { throw new Error('db down'); }, bus, now: () => NOW }, 'u1'))
      .rejects.toThrow('db down');
  });
});
