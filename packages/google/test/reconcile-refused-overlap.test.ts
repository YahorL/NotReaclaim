import { describe, it, expect } from 'vitest';
import { computeSpentMs } from '@notreclaim/core';
import { reconcile } from '../src/reconcile.js';
import { eventIdFor } from '../src/event-ids.js';
import { GoogleApiError } from '../src/errors.js';
import {
  FakeGoogleClient, fakeUserRepo, fakeScheduledBlockStore, fakeSchedulingRepos, fakeTokenProvider,
  makeUser, makeSettings, makeTask, makeScheduledBlock,
} from './fakes.js';

/**
 * Owner decision 2026-11-28, "Interim rule now, proper fix next", through a real reconcile:
 * Google answers drift's listing but refuses every write with 503. Mirrored row A (task a) sits
 * at 09:00–10:00; a new urgent task N arrives; the plan moves A to 10:00 and puts N at 09:00.
 * A's move is refused, so A still holds 09:00 — and N is NOT kept over it (no row, no Google
 * call; counted createDeferred), as before app first.
 *
 * Changed on purpose 2026-11-29 (Google unreachable batch, "plan around stuck blocks"): the same
 * replan then plans again around A (planAndApply), so N is placed at once where it fits — after
 * A — instead of waiting for A to move. Was: no row for N while A was refused, N placed only once
 * A had begun. Still: never over A, no churn while refused, N sent once Google accepts writes.
 */
const at = (hm: string) => Date.parse(`2026-01-05T${hm}:00.000Z`); // Monday

describe('reconcile: a new block is not kept over a block Google refuses to move', () => {
  it('no overlap while refused (no churn), N planned around A at once, A 60 / N 0 minutes, N sent once Google accepts writes', async () => {
    const blocks = fakeScheduledBlockStore([makeScheduledBlock({
      id: 'A', taskId: 'a', title: 'A', engineKey: 'task:a:0', googleEventId: 'g-a', googleCalendarId: 'cal-auto',
      startsAt: new Date(at('09:00')), endsAt: new Date(at('10:00')),
    })]);
    const client = new FakeGoogleClient();
    client.eventStore = { reserveDeletedIds: false, writeToDeleted: 'notFound' };
    await client.insertEvent('t', 'cal-auto', { summary: 'A', startDateTime: new Date(at('09:00')).toISOString(), endDateTime: new Date(at('10:00')).toISOString() }, { id: 'g-a' });
    const tasks = [
      makeTask({ id: 'n', title: 'N', priority: 0, durationMs: 3_600_000, minChunkMs: 3_600_000, maxChunkMs: 3_600_000, dueBy: new Date(at('12:00')) }),
      makeTask({ id: 'a', title: 'A', priority: 2, durationMs: 3_600_000, minChunkMs: 3_600_000, maxChunkMs: 3_600_000, dueBy: new Date(at('17:00')) }),
    ];
    const deps = {
      client, tokens: fakeTokenProvider(), users: fakeUserRepo([makeUser({ id: 'u1', autoScheduledCalendarId: 'cal-auto' })]),
      scheduledBlocks: blocks, schedulingRepos: fakeSchedulingRepos({ settings: makeSettings(), tasks, blockStore: blocks }),
    };
    const refuse = (on: boolean) => {
      client.insertFailure = on ? () => new GoogleApiError(503, 'backend error') : null;
      client.onUpdateEvent = on ? () => { throw new GoogleApiError(503, 'backend error'); } : null;
    };
    const rows = () => blocks.all().map((b) => `${b.taskId}@${b.startsAt.toISOString().slice(11, 16)}-${b.endsAt.toISOString().slice(11, 16)}${b.googleEventId ? '' : ' (unmirrored)'}`).sort();

    refuse(true);
    // Was: { created: 0, updateFailed: 1, createDeferred: 1 } and rows ['a@09:00-10:00'].
    expect(await reconcile(deps, 'u1', at('08:00'))).toMatchObject({ created: 1, updateFailed: 1, createDeferred: 1, attachFailed: 1 });
    expect(rows()).toEqual(['a@09:00-10:00', 'n@10:00-11:00 (unmirrored)']);
    const ids = blocks.all().map((b) => b.id).sort();
    for (const now of [at('08:20'), at('08:40')]) {
      expect(await reconcile(deps, 'u1', now)).toMatchObject({ created: 0, deleted: 0 });
      expect(rows()).toEqual(['a@09:00-10:00', 'n@10:00-11:00 (unmirrored)']);
    }
    expect(blocks.all().map((b) => b.id).sort()).toEqual(ids); // no churn: the same rows

    // 09:30: A has begun (frozen); N is planned after it — saved app first while inserts are refused.
    await reconcile(deps, 'u1', at('09:30'));
    expect(rows()).toEqual(['a@09:00-10:00', 'n@10:00-11:00 (unmirrored)']);
    const tracked = (task: string) => computeSpentMs(task, blocks.all(), false, at('10:00')) / 60_000;
    expect({ a: tracked('a'), n: tracked('n') }).toEqual({ a: 60, n: 0 });

    refuse(false);
    await reconcile(deps, 'u1', at('09:45'));
    const n = blocks.all().find((b) => b.taskId === 'n')!;
    expect(rows()).toEqual(['a@09:00-10:00', 'n@10:00-11:00']);
    expect(client.liveEvents('cal-auto').map((e) => e.id).sort()).toEqual([eventIdFor('block', n.id), 'g-a'].sort());
  });
});

describe('reconcile: a deferred never-mirrored row holds its range (re-review A)', () => {
  it('A (mirrored) refused at 09:00, B (un-mirrored) at 10:00 wants 09:00, new C wants 10:00: no overlap in any cycle, no double count, recovery converges, idle cycles write nothing', async () => {
    const blocks = fakeScheduledBlockStore([
      makeScheduledBlock({ id: 'A', taskId: 'a', title: 'A', engineKey: 'task:a:0', googleEventId: 'g-a', googleCalendarId: 'cal-auto', startsAt: new Date(at('09:00')), endsAt: new Date(at('10:00')) }),
      makeScheduledBlock({ id: 'B', taskId: 'b', title: 'B', engineKey: 'task:b:0', startsAt: new Date(at('10:00')), endsAt: new Date(at('11:00')) }),
    ]);
    const client = new FakeGoogleClient();
    client.eventStore = { reserveDeletedIds: false, writeToDeleted: 'notFound' };
    await client.insertEvent('t', 'cal-auto', { summary: 'A', startDateTime: new Date(at('09:00')).toISOString(), endDateTime: new Date(at('10:00')).toISOString() }, { id: 'g-a' });
    const hour = { durationMs: 3_600_000, minChunkMs: 3_600_000, maxChunkMs: 3_600_000, dueBy: new Date(at('17:00')) };
    const tasks = [makeTask({ id: 'b', title: 'B', priority: 0, ...hour }), makeTask({ id: 'c', title: 'C', priority: 1, ...hour }), makeTask({ id: 'a', title: 'A', priority: 2, ...hour })];
    const deps = {
      client, tokens: fakeTokenProvider(), users: fakeUserRepo([makeUser({ id: 'u1', autoScheduledCalendarId: 'cal-auto' })]),
      scheduledBlocks: blocks, schedulingRepos: fakeSchedulingRepos({ settings: makeSettings(), tasks, blockStore: blocks }),
      stuckRows: new Map<string, Map<string, number>>(), // as server.ts passes it
    };
    let refuseA = true; // Google refuses A's move (403, about that event); everything else is accepted
    client.onUpdateEvent = (id) => { if (refuseA && id === 'g-a') throw new GoogleApiError(403, 'forbidden'); };
    const rows = () => blocks.all().map((b) => `${b.taskId}@${b.startsAt.toISOString().slice(11, 16)}-${b.endsAt.toISOString().slice(11, 16)}${b.googleEventId ? '' : ' (unmirrored)'}`).sort();
    const noOverlap = () => {
      const all = blocks.all();
      for (const x of all) for (const y of all) {
        if (x.id < y.id && x.startsAt < y.endsAt && y.startsAt < x.endsAt) throw new Error(`overlap ${x.id}/${y.id}`);
      }
    };

    // Changed on purpose 2026-11-29 (re-plan around stuck blocks): the same replan plans again
    // around A, so B stays and is sent, and C is placed after it at once. Was:
    // { updateFailed: 1, updateDeferred: 1, createDeferred: 1, created: 0, updated: 0 } and rows
    // ['a@09:00-10:00', 'b@10:00-11:00 (unmirrored)'] (C waited for A).
    expect(await reconcile(deps, 'u1', at('08:00'))).toMatchObject({ updateFailed: 1, created: 1, attached: 1 });
    expect(rows()).toEqual(['a@09:00-10:00', 'b@10:00-11:00', 'c@11:00-12:00']);
    noOverlap();
    const ids = blocks.all().map((b) => b.id).sort();
    // 08:20: A's refusal (a definite 403) is remembered: A is planned around from the first pass,
    // not tried again — nothing moves, no Google write. 08:40: past STUCK_HOLD_MS A is tried
    // again (refused again): the neighbours may move and move back once — bounded, not per cycle.
    const updatesBefore = client.updatedEvents.length;
    expect(await reconcile(deps, 'u1', at('08:20'))).toMatchObject({ created: 0, deleted: 0, updated: 0 });
    expect(client.updatedEvents).toHaveLength(updatesBefore);
    noOverlap();
    expect(rows()).toEqual(['a@09:00-10:00', 'b@10:00-11:00', 'c@11:00-12:00']);
    expect(await reconcile(deps, 'u1', at('08:40'))).toMatchObject({ created: 0, deleted: 0 });
    noOverlap();
    expect(rows()).toEqual(['a@09:00-10:00', 'b@10:00-11:00', 'c@11:00-12:00']);
    expect(blocks.all().map((b) => b.id).sort()).toEqual(ids); // no churn: the same rows

    // 09:30: A has begun (frozen where it is); the plan works around it.
    await reconcile(deps, 'u1', at('09:30'));
    noOverlap();
    const tracked = (task: string) => computeSpentMs(task, blocks.all(), false, at('10:00')) / 60_000;
    expect({ a: tracked('a'), b: tracked('b'), c: tracked('c') }).toEqual({ a: 60, b: 0, c: 0 });

    refuseA = false;
    await reconcile(deps, 'u1', at('09:35'));
    noOverlap();
    const settled = rows();
    const inserts = client.insertedEvents.length;
    for (const now of [at('09:40'), at('09:45')]) {
      expect(await reconcile(deps, 'u1', now)).toMatchObject({ created: 0, updated: 0, deleted: 0, attached: 0, pinnedSynced: 0 });
    }
    expect(rows()).toEqual(settled);
    expect(client.insertedEvents).toHaveLength(inserts);
    expect(settled.every((r) => !r.endsWith('(unmirrored)'))).toBe(true);
  });
});
