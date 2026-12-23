import { describe, it, expect, vi } from 'vitest';
import type { ScheduledBlock as DbScheduledBlock, CreateScheduledBlockInput, UpdateScheduledBlockInput } from '@notreclaim/db';
import type { ScheduleResult } from '@notreclaim/scheduler';
import { applyDesiredSchedule, type ScheduleMirror } from '../src/apply.js';
import { computeSpentMs } from '../src/spent.js';

/**
 * Owner decision 2026-11-28, "Interim rule now, proper fix next": a new block that would overlap
 * a block Google refuses to move is NOT kept (as before app first); new blocks that overlap
 * nothing are still saved app first. Apply runs (1) the moves of existing rows, (2) the sweep,
 * (3) the creates — and skips a create (no row, no Google call; counted createDeferred) whose
 * range overlaps a mirrored row whose move or delete this pass failed or skipped (circuit open),
 * at the range that row still holds. A never-mirrored row's DB-only move into such a range waits
 * too (updateDeferred).
 *
 * The scenario (reproduced 2026-11-28): Google lists but refuses writes. Mirrored row A (task a)
 * sits at 09:00–10:00; the plan moves A to 10:00 and puts the urgent new N at 09:00.
 */
const at = (hm: string) => Date.parse(`2026-01-05T${hm}:00.000Z`);
const HORIZON = at('23:59');

function row(over: Partial<DbScheduledBlock>): DbScheduledBlock {
  return {
    id: 'A', userId: 'u1', taskId: 'a', habitId: null, title: 'A',
    startsAt: new Date(at('09:00')), endsAt: new Date(at('10:00')), pinned: false,
    googleEventId: 'g-a', googleCalendarId: 'cal', engineKey: 'task:a:0', startedAt: null, stoppedAt: null,
    createdAt: new Date(0), updatedAt: new Date(0), ...over,
  };
}
/** Honours the unique (userId, engineKey), like the database. */
function repo(seed: DbScheduledBlock[]) {
  let rows = [...seed];
  let n = 0;
  const writes: string[] = [];
  return {
    rows: () => rows,
    writes,
    listByUserInRange: vi.fn(async (_u: string, s: Date, e: Date) => rows.filter((b) => b.startsAt < e && b.endsAt > s).map((b) => ({ ...b }))),
    create: vi.fn(async (userId: string, data: CreateScheduledBlockInput) => {
      writes.push(`create ${data.engineKey}`);
      if (data.engineKey && rows.some((r) => r.engineKey === data.engineKey)) throw Object.assign(new Error(`unique ${data.engineKey}`), { name: 'ConflictError' });
      const r = row({ id: `new-${++n}`, userId, taskId: data.taskId ?? null, habitId: data.habitId ?? null, title: data.title,
        startsAt: data.startsAt, endsAt: data.endsAt, pinned: data.pinned ?? false, engineKey: data.engineKey ?? null,
        googleEventId: data.googleEventId ?? null, googleCalendarId: data.googleCalendarId ?? null });
      rows.push(r); return { ...r };
    }),
    update: vi.fn(async (_u: string, id: string, data: UpdateScheduledBlockInput) => {
      writes.push(`update ${id}`);
      const r = rows.find((x) => x.id === id);
      if (!r) throw Object.assign(new Error('gone'), { name: 'NotFoundError' });
      if (data.engineKey && rows.some((x) => x.engineKey === data.engineKey && x.id !== id)) throw Object.assign(new Error('unique'), { name: 'ConflictError' });
      Object.assign(r, data); return { ...r };
    }),
    delete: vi.fn(async (_u: string, id: string) => { writes.push(`delete ${id}`); rows = rows.filter((r) => r.id !== id); }),
  };
}
class Answer extends Error { constructor(readonly status: number) { super(`google ${status}`); } }
const isRowScoped = (e: unknown) => e instanceof Answer;
const isTransient = (e: unknown) => e instanceof Answer && (e.status === 429 || e.status >= 500);

/** Google: `update`/`insert`/`delete` answer that status (null = accepted). */
function google(state: { update: number | null; insert: number | null; delete?: number | null; noAnswer?: boolean }) {
  let ev = 0;
  const calls: string[] = [];
  const mirror: ScheduleMirror = {
    create: async (b) => { calls.push(`insert ${b.id}`); if (state.insert) throw new Answer(state.insert); return { googleEventId: `g-new-${++ev}`, googleCalendarId: 'cal' }; },
    update: async (b, existing) => {
      calls.push(`update ${existing.id}`);
      if (state.noAnswer) throw new TypeError('fetch failed');
      if (state.update) throw new Answer(state.update);
      return existing.googleEventId == null ? { googleEventId: `g-new-${++ev}`, googleCalendarId: 'cal' } : undefined;
    },
    delete: async (existing) => { if (!existing.googleEventId) return; calls.push(`delete ${existing.id}`); if (state.delete) throw new Answer(state.delete); },
  };
  return { mirror, calls };
}
const plan = (blocks: Array<[string, string, string]>): ScheduleResult => ({
  blocks: blocks.map(([task, from, to]) => ({ id: `task:${task}:0`, sourceType: 'task' as const, sourceId: task, title: task.toUpperCase(), start: at(from), end: at(to) })),
  unscheduled: [],
});
const show = (r: ReturnType<typeof repo>) => r.rows()
  .map((b) => `${b.taskId}@${b.startsAt.toISOString().slice(11, 16)}-${b.endsAt.toISOString().slice(11, 16)}${b.googleEventId ? '' : ' (unmirrored)'}`)
  .sort();
const tracked = (r: ReturnType<typeof repo>, task: string, now: number) => computeSpentMs(task, r.rows(), false, now) / 60_000;
const opts = (mirror: ScheduleMirror, now: number) => ({ now, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, isRowScoped, isTransient });
const urgent = plan([['n', '09:00', '10:00'], ['a', '10:00', '11:00']]);

describe('a new block is not kept over a block Google refused to move', () => {
  it.each([
    ['every write refused (503)', { update: 503, insert: 503 }],
    ['the move refused row-scoped (403), the insert accepted — the variant that overlapped before this batch too', { update: 403, insert: null }],
  ])('%s: no overlap, no churn while refused, A 60 / N 0 minutes, N created and sent the cycle A can move', async (_name, refusal) => {
    const r = repo([row({})]);
    const state = { ...refusal } as { update: number | null; insert: number | null };

    const c1 = await applyDesiredSchedule(r, 'u1', urgent, opts(google(state).mirror, at('08:00')));
    expect(c1).toMatchObject({ created: 0, updated: 0, updateFailed: 1, createDeferred: 1 });
    expect(c1).not.toHaveProperty('createFailed');
    expect(show(r)).toEqual(['a@09:00-10:00']);

    // Cycles 2–3 while still refused: the same rows (ids stable), no create, no delete.
    const ids = r.rows().map((b) => b.id);
    for (const now of [at('08:20'), at('08:40')]) {
      const c = await applyDesiredSchedule(r, 'u1', urgent, opts(google(state).mirror, now));
      expect(c).toMatchObject({ created: 0, deleted: 0, createDeferred: 1 });
    }
    expect(r.rows().map((b) => b.id)).toEqual(ids);

    // 09:30: A has begun (frozen); N has no row, so the engine plans it after A.
    await applyDesiredSchedule(r, 'u1', plan([['n', '10:00', '11:00']]), opts(google(state).mirror, at('09:30')));
    expect({ a: tracked(r, 'a', at('10:00')), n: tracked(r, 'n', at('10:00')) }).toEqual({ a: 60, n: 0 });

    state.update = null; state.insert = null;
    await applyDesiredSchedule(r, 'u1', plan([['n', '10:00', '11:00']]), opts(google(state).mirror, at('09:50')));
    expect(show(r)).toEqual(['a@09:00-10:00', 'n@10:00-11:00']); // N created and mirrored
  });

  it('the circuit open: the move skipped (not even tried) counts as refused too', async () => {
    // Three earlier rows' moves fail with 503 and open the circuit; A's move is then skipped.
    const r = repo([
      row({ id: 'x1', taskId: 'x1', engineKey: 'task:x1:0', googleEventId: 'g-x1', startsAt: new Date(at('13:00')), endsAt: new Date(at('13:30')) }),
      row({ id: 'x2', taskId: 'x2', engineKey: 'task:x2:0', googleEventId: 'g-x2', startsAt: new Date(at('14:00')), endsAt: new Date(at('14:30')) }),
      row({ id: 'x3', taskId: 'x3', engineKey: 'task:x3:0', googleEventId: 'g-x3', startsAt: new Date(at('15:00')), endsAt: new Date(at('15:30')) }),
      row({}),
    ]);
    const g = google({ update: 503, insert: 503 });
    const c = await applyDesiredSchedule(r, 'u1', plan([
      ['x1', '16:00', '16:30'], ['x2', '16:30', '17:00'], ['x3', '17:00', '17:30'], ['n', '09:00', '10:00'], ['a', '10:00', '11:00'],
    ]), opts(g.mirror, at('08:00')));
    expect(g.calls).toEqual(['update x1', 'update x2', 'update x3']); // A's move skipped by the open circuit
    expect(c).toMatchObject({ updateFailed: 4, createDeferred: 1, created: 0 });
    expect(show(r)).not.toContain('n@09:00-10:00 (unmirrored)');
  });

  it('a create that overlaps nothing is still saved app first while Google refuses inserts', async () => {
    const r = repo([row({})]);
    const c = await applyDesiredSchedule(r, 'u1', plan([['n', '13:00', '14:00'], ['a', '10:00', '11:00']]), opts(google({ update: 503, insert: 503 }).mirror, at('08:00')));
    expect(c).toMatchObject({ created: 1, attachFailed: 1, updateFailed: 1 });
    expect(c).not.toHaveProperty('createDeferred');
    expect(show(r)).toEqual(['a@09:00-10:00', 'n@13:00-14:00 (unmirrored)']);
  });

  it('a refused DELETE of a mirrored stale row holds its range too', async () => {
    const r = repo([row({ id: 'S', taskId: 's', engineKey: 'task:s:0', googleEventId: 'g-s' })]);
    const c = await applyDesiredSchedule(r, 'u1', plan([['n', '09:00', '10:00']]), opts(google({ update: null, insert: null, delete: 503 }).mirror, at('08:00')));
    expect(c).toMatchObject({ deleteFailed: 1, createDeferred: 1, created: 0 });
    expect(show(r)).toEqual(['s@09:00-10:00']);
  });

  it('a never-mirrored row is not moved (DB only) into a refused row\'s range this pass: updateDeferred', async () => {
    const r = repo([row({}), row({ id: 'U', taskId: 'u', engineKey: 'task:u:0', googleEventId: null, googleCalendarId: null, startsAt: new Date(at('13:00')), endsAt: new Date(at('14:00')) })]);
    const c = await applyDesiredSchedule(r, 'u1', plan([['u', '09:00', '10:00'], ['a', '10:00', '11:00']]), opts(google({ update: 503, insert: 503 }).mirror, at('08:00')));
    expect(c).toMatchObject({ updateFailed: 1, updateDeferred: 1, updated: 0 });
    expect(show(r)).toEqual(['a@09:00-10:00', 'u@13:00-14:00 (unmirrored)']);
  });

  it('no answer at all (a timeout) still aborts — and since moves now run first, no new row exists when it does', async () => {
    const r = repo([row({})]);
    const down = new TypeError('fetch failed');
    const g = google({ update: null, insert: null, noAnswer: true });
    g.mirror.update = async () => { throw down; };
    await expect(applyDesiredSchedule(r, 'u1', urgent, { ...opts(g.mirror, at('08:00')), isRowScoped: () => false })).rejects.toBe(down);
    expect(show(r)).toEqual(['a@09:00-10:00']);
    expect(r.writes).toEqual([]);
  });

  it('order: the sweep, then moves, then creates; a pinned key holder releases its key just before the reissued create', async () => {
    const r = repo([
      row({ id: 'P', taskId: 'p', engineKey: 'task:p:0', pinned: true, googleEventId: 'g-p', startsAt: new Date(at('07:00')), endsAt: new Date(at('07:30')) }),
      row({ id: 'S', taskId: 's', engineKey: 'task:s:0', googleEventId: 'g-s', startsAt: new Date(at('15:00')), endsAt: new Date(at('15:30')) }),
      row({}),
    ]);
    const g = google({ update: null, insert: null });
    const c = await applyDesiredSchedule(r, 'u1', plan([['p', '12:00', '12:30'], ['a', '10:00', '11:00']]), opts(g.mirror, at('08:00')));
    expect(c).toMatchObject({ created: 1, updated: 1, deleted: 1 });
    // Changed on purpose 2026-11-29 (Review A): the sweep now runs FIRST (a stale row only vacates a range; moves go in dependency order). Was: ['update A', 'delete S', 'update P', 'create task:p:0', 'update new-1'].
    expect(r.writes).toEqual(['delete S', 'update A', 'update P', 'create task:p:0', 'update new-1']);
  });
});

/**
 * Re-review A: a never-mirrored row whose move is deferred stays at its OLD range, so that range
 * is held too — for new blocks (phase 3) and for other never-mirrored moves. Deferral is decided
 * to a fixpoint before any of those moves is written (a deferred row's range can defer another
 * row, whose range can defer a third…; the held set only grows, so it ends), so the result does
 * not depend on plan order. A range freed by a move that DID land is not held.
 */
describe('a deferred never-mirrored row holds its range too', () => {
  const unmirrored = (id: string, from: string, to: string) => row({
    id: id.toUpperCase(), taskId: id, engineKey: `task:${id}:0`, googleEventId: null, googleCalendarId: null,
    startsAt: new Date(at(from)), endsAt: new Date(at(to)),
  });

  it('the reviewer\'s scenario: A (mirrored) refused at 09:00, B (un-mirrored, 10:00) deferred, new C not created over B', async () => {
    const r = repo([row({}), unmirrored('b', '10:00', '11:00')]);
    const c = await applyDesiredSchedule(r, 'u1', plan([['b', '09:00', '10:00'], ['c', '10:00', '11:00'], ['a', '11:00', '12:00']]), opts(google({ update: 403, insert: null }).mirror, at('08:00')));
    expect(c).toMatchObject({ updateFailed: 1, updateDeferred: 1, createDeferred: 1, created: 0, updated: 0 });
    expect(show(r)).toEqual(['a@09:00-10:00', 'b@10:00-11:00 (unmirrored)']);
  });

  it.each([
    ['in plan order', [['b', '09:00', '10:00'], ['d', '10:00', '11:00'], ['e', '11:00', '12:00'], ['a', '13:00', '14:00']]],
    ['against plan order (needs the fixpoint)', [['d', '10:00', '11:00'], ['b', '09:00', '10:00'], ['e', '11:00', '12:00'], ['a', '13:00', '14:00']]],
  ] as const)('a chain: A refused holds 09:00 → B deferred holds 10:00 → D deferred holds 11:00 → new E not created (%s)', async (_name, steps) => {
    const r = repo([row({}), unmirrored('b', '10:00', '11:00'), unmirrored('d', '11:00', '12:00')]);
    const c = await applyDesiredSchedule(r, 'u1', plan(steps as unknown as Array<[string, string, string]>), opts(google({ update: 403, insert: null }).mirror, at('08:00')));
    expect(c).toMatchObject({ updateFailed: 1, updateDeferred: 2, createDeferred: 1, created: 0 });
    expect(show(r)).toEqual(['a@09:00-10:00', 'b@10:00-11:00 (unmirrored)', 'd@11:00-12:00 (unmirrored)']);
  });

  it('a range freed by a move that landed is not held: an un-mirrored row may move into it the same pass', async () => {
    const r = repo([row({}), unmirrored('b', '13:00', '14:00')]);
    const c = await applyDesiredSchedule(r, 'u1', plan([['b', '09:00', '10:00'], ['a', '11:00', '12:00']]), opts(google({ update: null, insert: null }).mirror, at('08:00')));
    expect(c).toMatchObject({ updated: 2 });
    expect(c).not.toHaveProperty('updateDeferred');
    expect(show(r)).toEqual(['a@11:00-12:00', 'b@09:00-10:00']);
  });
});

describe('a range a never-mirrored row LEAVES (its DB-only move landed) is free the same pass', () => {
  it('while Google refuses inserts, U moves 09:00 → 13:00 in the DB and the new N planned at 09:00 is created app first (not deferred)', async () => {
    const r = repo([row({ id: 'U', taskId: 'u', engineKey: 'task:u:0', googleEventId: null, googleCalendarId: null })]);
    const c = await applyDesiredSchedule(r, 'u1', plan([['n', '09:00', '10:00'], ['u', '13:00', '14:00']]), opts(google({ update: 503, insert: 503 }).mirror, at('08:00')));
    expect(c).toMatchObject({ created: 1, updated: 1, attachFailed: 2 });
    expect(c).not.toHaveProperty('createDeferred');
    expect(c).not.toHaveProperty('updateDeferred');
    expect(show(r)).toEqual(['n@09:00-10:00 (unmirrored)', 'u@13:00-14:00 (unmirrored)']);
  });
});

describe('test gaps (re-review A)', () => {
  // Changed on purpose 2026-11-29 (Review A, moves in dependency order): G's move enters the range A
  // vacates, so it waits for A; A is refused, so G's PUT is never sent (deferred, holding its own
  // range) and the "event gone" answer comes next cycle. Was: G tried first, answered gone, deleted,
  // its replacement's create deferred (deleted 1, createDeferred 1).
  it('a C8 replacement waits like any block behind a refused row: G not even tried (updateDeferred); replaced next cycle', async () => {
    // G (mirrored, beyond the horizon) answers "event gone"; its replacement wants 09:00, which A (refused) still holds.
    const { MirrorEventGone } = await import('../src/apply.js');
    const r = repo([row({}), row({ id: 'G', taskId: 'g', engineKey: 'task:g:0', googleEventId: 'g-g', startsAt: new Date(at('20:00')), endsAt: new Date(at('20:30')) })]);
    const state = { refuse: true };
    const mirror: ScheduleMirror = {
      create: async () => ({ googleEventId: 'g-new', googleCalendarId: 'cal' }),
      update: async (_b, existing) => {
        if (existing.id === 'G') throw new MirrorEventGone('g-g', new Error('google 404'));
        if (state.refuse) throw new Answer(403);
        return undefined;
      },
      delete: async () => undefined,
    };
    const c1 = await applyDesiredSchedule(r, 'u1', plan([['g', '09:00', '09:30'], ['a', '10:00', '11:00']]), opts(mirror, at('08:00')));
    expect(c1).toMatchObject({ deleted: 0, updateDeferred: 1, created: 0, updateFailed: 1 });
    expect(show(r)).toEqual(['a@09:00-10:00', 'g@20:00-20:30']);
    state.refuse = false;
    const c2 = await applyDesiredSchedule(r, 'u1', plan([['g', '09:00', '09:30'], ['a', '10:00', '11:00']]), opts(mirror, at('08:10')));
    expect(c2).toMatchObject({ created: 1, updated: 1, deleted: 1 });
    expect(show(r)).toEqual(['a@10:00-11:00', 'g@09:00-09:30']);
  });

  it('a refused range that only TOUCHES the new block\'s range does not hold it: created', async () => {
    const r = repo([row({})]); // A refused at 09:00–10:00
    const c = await applyDesiredSchedule(r, 'u1', plan([['n', '10:00', '11:00'], ['a', '11:00', '12:00']]), opts(google({ update: 403, insert: null }).mirror, at('08:00')));
    expect(c).toMatchObject({ created: 1, updateFailed: 1 });
    expect(c).not.toHaveProperty('createDeferred');
    expect(show(r)).toEqual(['a@09:00-10:00', 'n@10:00-11:00']);
  });
});
