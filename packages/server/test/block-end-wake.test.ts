import { describe, it, expect, vi } from 'vitest';
import type { ScheduledBlock } from '@notreclaim/db';
import { armAtBoot, createBlockEndWake, nextStartedEndAfter, withBlockEndWake, MAX_TIMER_MS, WAKE_SLACK_MS, type TimerApi } from '../src/block-end-wake.js';
import { createEventBus, type ServerEvent } from '../src/events.js';

const at = (hm: string, day = '2026-01-05') => Date.parse(`${day}T${hm}:00.000Z`);
type Row = Pick<ScheduledBlock, 'taskId' | 'startedAt' | 'startsAt' | 'endsAt'>;
const row = (from: string, to: string, over: Partial<Row> = {}): Row => ({
  taskId: 't1', startedAt: new Date(at(from)), startsAt: new Date(at(from)), endsAt: new Date(at(to)), ...over,
});

/** A manual clock and timer queue: nothing sleeps; `advance` fires what has come due, in order. */
function fakeTime(start: number) {
  let now = start;
  let n = 0;
  const queue = new Map<number, { at: number; fn: () => void }>();
  const timers: TimerApi = {
    set: (fn, ms) => { const id = ++n; queue.set(id, { at: now + ms, fn }); return id; },
    clear: (handle) => { queue.delete(handle as number); },
  };
  const flush = () => new Promise((r) => setImmediate(r));
  return {
    timers,
    now: () => now,
    pending: () => [...queue.values()].map((t) => t.at).sort((a, b) => a - b),
    async advance(to: number) {
      for (;;) {
        const due = [...queue.entries()].filter(([, t]) => t.at <= to).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        queue.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        await flush(); await flush(); await flush();
      }
      now = to;
      await flush();
    },
    flush,
  };
}

describe('nextStartedEndAfter', () => {
  it('the earliest end after now among Started TASK blocks; never-Started, habit and ended ones do not count', () => {
    const rows = [
      row('09:00', '10:00'),
      row('09:00', '09:30', { startedAt: null }), // never Started
      row('08:00', '09:20', { taskId: null }), // a habit (or event-less) row
      row('08:00', '09:00'), // ended exactly now
      row('11:00', '11:45', { startedAt: new Date(at('08:50')) }), // ahead (dragged)
    ];
    expect(nextStartedEndAfter(rows, at('09:00'))).toBe(at('10:00'));
    expect(nextStartedEndAfter(rows, at('10:00'))).toBe(at('11:45'));
    expect(nextStartedEndAfter(rows, at('11:45'))).toBeNull();
  });
});

describe('createBlockEndWake', () => {
  function setup(rows: Row[], start = at('09:00')) {
    const t = fakeTime(start);
    const fire = vi.fn(async (_u: string) => {});
    const log = vi.fn();
    const listBlocks = vi.fn(async (_u: string, from: Date) => rows.filter((r) => r.endsAt > from));
    const wake = createBlockEndWake({ listBlocks, fire, now: t.now, timers: t.timers, log });
    return { t, fire, log, listBlocks, wake, rows };
  }

  it('arms one timer, a little after the end of the earliest running Started block, and fires the user then', async () => {
    const s = setup([row('09:00', '09:15'), row('10:00', '11:00')]);
    await s.wake.arm('u1', at('09:05'));
    expect(s.t.pending()).toEqual([at('09:15') + WAKE_SLACK_MS]);
    await s.t.advance(at('09:15'));
    expect(s.fire).not.toHaveBeenCalled(); // a little after the end (WAKE_SLACK_MS), never before it
    await s.t.advance(at('09:15') + WAKE_SLACK_MS);
    expect(s.fire).toHaveBeenCalledTimes(1);
    expect(s.fire).toHaveBeenCalledWith('u1');
    expect(s.t.now()).toBeGreaterThanOrEqual(at('09:15')); // fired at or after the end: the core hold test (endsAt > now) releases it
  });

  it('nothing to wait for: no timer, and a pending one is cancelled', async () => {
    const s = setup([row('09:00', '09:15')]);
    await s.wake.arm('u1', at('09:05'));
    s.rows.length = 0; // the block was deleted
    await s.wake.arm('u1', at('09:06'));
    expect(s.t.pending()).toEqual([]);
    await s.t.advance(at('10:00'));
    expect(s.fire).not.toHaveBeenCalled();
  });

  it('at most one pending timer per user: re-arming replaces it (a Stop moved the end earlier); users are independent', async () => {
    const s = setup([row('09:00', '10:00')]);
    await s.wake.arm('u1', at('09:05'));
    s.rows[0] = row('09:00', '09:15'); // Stop at 09:05 → ends 09:15
    await s.wake.arm('u1', at('09:05'));
    await s.wake.arm('u2', at('09:05'));
    expect(s.t.pending()).toEqual([at('09:15') + WAKE_SLACK_MS, at('09:15') + WAKE_SLACK_MS]);
    await s.t.advance(at('11:00'));
    expect(s.fire.mock.calls.map((c) => c[0]).sort()).toEqual(['u1', 'u2']);
  });

  it('a delay beyond the setTimeout limit is capped and re-armed, and fires only once the end has come', async () => {
    const end = at('09:00', '2026-03-05'); // ~59 days ahead
    const s = setup([row('09:00', '09:00', { endsAt: new Date(end) })]);
    await s.wake.arm('u1', at('09:00'));
    expect(s.t.pending()).toEqual([at('09:00') + MAX_TIMER_MS]);
    await s.t.advance(at('09:00') + MAX_TIMER_MS);
    expect(s.fire).not.toHaveBeenCalled();
    expect(s.t.pending()).toEqual([Math.min(end + WAKE_SLACK_MS, at('09:00') + 2 * MAX_TIMER_MS)]);
    await s.t.advance(end + WAKE_SLACK_MS);
    expect(s.fire).toHaveBeenCalledTimes(1);
  });

  it('an end already passed (the replan was clocked before it) fires at once, and only once', async () => {
    const s = setup([row('09:00', '09:15')], at('09:20'));
    await s.wake.arm('u1', at('09:14'));
    expect(s.t.pending()).toEqual([at('09:20')]);
    await s.t.advance(at('09:21'));
    expect(s.fire).toHaveBeenCalledTimes(1);
  });

  it('a failing fire or a failing read is logged, never thrown', async () => {
    const s = setup([row('09:00', '09:15')]);
    s.fire.mockRejectedValueOnce(new Error('replan down'));
    await s.wake.arm('u1', at('09:05'));
    await s.t.advance(at('09:30'));
    expect(s.log).toHaveBeenCalledWith(expect.objectContaining({ message: 'replan down' }));
    s.listBlocks.mockRejectedValueOnce(new Error('db down'));
    await expect(s.wake.arm('u1', at('09:31'))).resolves.toBeUndefined();
    expect(s.log).toHaveBeenCalledWith(expect.objectContaining({ message: 'db down' }));
  });

  it('two arms resolving out of order: only the LATEST may set or cancel the timer', async () => {
    const t = fakeTime(at('09:00'));
    const reads: Array<(rows: Row[]) => void> = [];
    const wake = createBlockEndWake({
      listBlocks: () => new Promise((resolve) => { reads.push(resolve); }), fire: async () => {}, now: t.now, timers: t.timers,
    });
    const older = wake.arm('u1', at('09:00')); // read before the Start landed: nothing running
    const newer = wake.arm('u1', at('09:01')); // read after it: a Started block to 10:00
    reads[1]!([row('09:00', '10:00')]);
    await newer;
    expect(t.pending()).toEqual([at('10:00') + WAKE_SLACK_MS]);
    reads[0]!([]); // the stale read resolves last
    await older;
    expect(t.pending()).toEqual([at('10:00') + WAKE_SLACK_MS]); // not cancelled by it
  });

  it('stop() clears every pending timer and later arms do nothing', async () => {
    const s = setup([row('09:00', '09:15')]);
    await s.wake.arm('u1', at('09:05'));
    s.wake.stop();
    expect(s.t.pending()).toEqual([]);
    await s.wake.arm('u1', at('09:06'));
    expect(s.t.pending()).toEqual([]);
  });

  it('real timers are unref\'d (a pending wake-up never keeps the process alive)', async () => {
    const unref = vi.fn();
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((() => ({ unref })) as never);
    try {
      const wake = createBlockEndWake({
        listBlocks: async () => [row('09:00', '09:15')], fire: async () => {}, now: () => at('09:05'),
      });
      await wake.arm('u1', at('09:05'));
      expect(unref).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('withBlockEndWake: every replan re-arms; the wake-up replans through the same entry point', () => {
  const COUNTS = { created: 0, updated: 0, deleted: 0, pinned: 0, removed: 0, pinnedSynced: 0, pinnedFailed: 0 };

  function setup(rows: Row[], replanImpl?: (u: string, now: number) => Promise<typeof COUNTS>) {
    const t = fakeTime(at('09:00'));
    const bus = createEventBus();
    const events: ServerEvent[] = [];
    bus.subscribe((e) => events.push(e));
    const calls: Array<[string, number]> = [];
    const inner = vi.fn(async (u: string, now: number) => { calls.push([u, now]); return replanImpl ? replanImpl(u, now) : COUNTS; });
    const { replan, wake } = withBlockEndWake(inner, {
      listBlocks: async (_u, from) => rows.filter((r) => r.endsAt > from), bus, now: t.now, timers: t.timers,
    });
    return { t, bus, events, calls, replan, wake, rows };
  }

  it('Start at 09:00 (block to 10:00): the replan arms; at 10:00 the server replans by itself and announces it', async () => {
    const s = setup([row('09:00', '10:00')]);
    await s.replan('u1', at('09:00'));
    await s.t.flush();
    expect(s.t.pending()).toEqual([at('10:00') + WAKE_SLACK_MS]);
    await s.t.advance(at('10:05'));
    expect(s.calls).toEqual([['u1', at('09:00')], ['u1', at('10:00') + WAKE_SLACK_MS]]);
    expect(s.events).toEqual([
      { type: 'schedule.updated', userId: 'u1', counts: COUNTS },
      { type: 'data.changed', userId: 'u1', resources: ['tasks'] },
    ]);
    // That replan re-armed from its own clock: the block that just ended no longer arms anything (no spin).
    expect(s.t.pending()).toEqual([]);
  });

  it('arms from the replan\'s own clock: a block that ended while that replan was in flight still wakes the user (at once)', async () => {
    const s = setup([row('09:00', '09:15')]);
    await s.t.advance(at('09:15') + 30_000); // the wall clock is past the end when the replan clocked 09:14 finishes
    await s.replan('u1', at('09:14'));
    await s.t.flush();
    expect(s.t.pending()).toEqual([at('09:15') + 30_000]);
    await s.t.advance(at('09:16'));
    expect(s.calls).toEqual([['u1', at('09:14')], ['u1', at('09:15') + 30_000]]);
  });

  it('the wake-up also announces a tasks change (spent/left just moved), after its replan — even when that replan fails', async () => {
    let fail = false;
    const s = setup([row('09:00', '10:00'), row('09:00', '11:00')], async () => {
      if (fail) throw new Error('google down');
      return COUNTS;
    });
    await s.replan('u1', at('09:00'));
    await s.t.advance(at('10:05'));
    expect(s.events).toEqual([
      { type: 'schedule.updated', userId: 'u1', counts: COUNTS },
      { type: 'data.changed', userId: 'u1', resources: ['tasks'] },
    ]);
    fail = true;
    await s.t.advance(at('11:05'));
    expect(s.events.slice(2)).toEqual([{ type: 'data.changed', userId: 'u1', resources: ['tasks'] }]);
  });

  it('a failing replan still re-arms, from its own clock, and never re-fires at the same instant', async () => {
    let fail = true;
    const s = setup([row('09:00', '10:00'), row('10:00', '11:00', { startedAt: new Date(at('09:00')) })], async () => {
      if (fail) throw new Error('google down');
      return COUNTS;
    });
    await expect(s.replan('u1', at('09:00'))).rejects.toThrow('google down');
    await s.t.flush();
    expect(s.t.pending()).toEqual([at('10:00') + WAKE_SLACK_MS]);
    await s.t.advance(at('10:00') + WAKE_SLACK_MS); // the wake-up's replan fails too
    await s.t.flush();
    expect(s.calls).toHaveLength(2);
    expect(s.t.pending()).toEqual([at('11:00') + WAKE_SLACK_MS]); // only blocks ending after it
    fail = false;
    await s.t.advance(at('12:00'));
    expect(s.calls).toHaveLength(3);
    expect(s.t.pending()).toEqual([]);
  });
});

describe('armAtBoot', () => {
  it('arms every user with a Started task block still running or ahead, and nobody else', async () => {
    const armed: Array<[string, number]> = [];
    const wake = { arm: async (u: string, now: number) => { armed.push([u, now]); } };
    const now = at('09:00');
    await armAtBoot({
      listStarted: async () => [
        { userId: 'running', ...row('08:30', '09:30') },
        { userId: 'running', ...row('11:00', '12:00') }, // the same user twice: armed once
        { userId: 'ahead', ...row('10:00', '11:00', { startedAt: new Date(at('08:00')) }) },
        { userId: 'ended', ...row('08:00', '09:00') },
        { userId: 'never-started', ...row('08:30', '09:30', { startedAt: null }) },
        { userId: 'habit', ...row('08:30', '09:30', { taskId: null }) },
      ],
      wake, now,
    });
    expect(armed).toEqual([['running', now], ['ahead', now]]);
  });

  it('a failing boot query is logged and never rejects (arming is best effort)', async () => {
    const log = vi.fn();
    await expect(armAtBoot({
      listStarted: async () => { throw new Error('db not ready'); }, wake: { arm: async () => {} }, now: at('09:00'), log,
    })).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ message: 'db not ready' }));
  });
});
