import { describe, it, expect } from 'vitest';
import type {
  ScheduledBlock as DbScheduledBlock, CreateScheduledBlockInput, UpdateScheduledBlockInput, Task, Habit, Settings, Category,
} from '@notreclaim/db';
import type { ScheduleResult } from '@notreclaim/scheduler';
import { applyDesiredSchedule, emptyOutcome, type ScheduleMirror } from '../src/apply.js';
import { planAndApply, planDeferred, MAX_ONLINE_PASSES } from '../src/plan-and-apply.js';
import { isHeldMirrored } from '../src/hold.js';
import type { SchedulingRepositories } from '../src/assemble.js';
import { makeSettings, makeTask, makeHabit, makeCategory } from './fakes.js';

/**
 * Planning while Google cannot be told about a move (design 2026-11-29, owner decision 2026-11-28:
 * "blocks already in Google stay put and new work is planned around them; everything reshuffles
 * when Google is back"), and re-planning around blocks Google refused to move.
 */
const M = 60_000;
const at = (hm: string, day = '05') => Date.parse(`2026-01-${day}T${hm}:00.000Z`); // 05 = Monday

/** A Postgres-like block store: unique (userId, engineKey), stamps, NotFound, range filter. */
function store(seed: DbScheduledBlock[] = []) {
  let rows = seed.map((r) => ({ ...r }));
  let n = 0;
  const clock = { now: at('08:00') };
  const named = (name: string, m: string) => Object.assign(new Error(m), { name });
  return {
    clock,
    rows: () => rows,
    listByUserInRange: async (_u: string, s: Date, e: Date) => rows.filter((b) => b.startsAt < e && b.endsAt > s).map((b) => ({ ...b })),
    create: async (userId: string, d: CreateScheduledBlockInput) => {
      if (d.engineKey && rows.some((r) => r.engineKey === d.engineKey)) throw named('ConflictError', `unique ${d.engineKey}`);
      const r: DbScheduledBlock = {
        id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, userId, taskId: d.taskId ?? null, habitId: d.habitId ?? null,
        title: d.title, startsAt: d.startsAt, endsAt: d.endsAt, pinned: d.pinned ?? false, engineKey: d.engineKey ?? null,
        googleEventId: d.googleEventId ?? null, googleCalendarId: d.googleCalendarId ?? null, startedAt: null, stoppedAt: null,
        createdAt: new Date(clock.now), updatedAt: new Date(clock.now),
      };
      rows.push(r);
      return { ...r };
    },
    update: async (_u: string, id: string, d: UpdateScheduledBlockInput) => {
      const r = rows.find((x) => x.id === id);
      if (!r) throw named('NotFoundError', id);
      if (d.engineKey && rows.some((x) => x.engineKey === d.engineKey && x.id !== id)) throw named('ConflictError', 'unique');
      Object.assign(r, d, { updatedAt: new Date(clock.now) });
      return { ...r };
    },
    delete: async (_u: string, id: string) => {
      if (!rows.some((r) => r.id === id)) throw named('NotFoundError', id);
      rows = rows.filter((r) => r.id !== id);
    },
  };
}
type Store = ReturnType<typeof store>;

function mirrored(id: string, taskId: string, from: number, to: number, over: Partial<DbScheduledBlock> = {}): DbScheduledBlock {
  return {
    id, userId: 'u1', taskId, habitId: null, title: taskId.toUpperCase(), startsAt: new Date(from), endsAt: new Date(to),
    pinned: false, googleEventId: `g-${id}`, googleCalendarId: 'cal', engineKey: `task:${taskId}:0`, startedAt: null, stoppedAt: null,
    createdAt: new Date(0), updatedAt: new Date(0), ...over,
  };
}

/** Google, as the apply sees it: which rows' writes are refused (403, definite) or get no answer. */
class Answer extends Error { constructor(readonly status: number) { super(`google ${status}`); } }
class NoAnswer extends Error {}
function google(behaviour: { refuse?: Set<string>; refuseAll?: boolean; noAnswer?: boolean; noAnswerFor?: Set<string>; transient?: boolean } = {}) {
  const calls: string[] = [];
  let ev = 0;
  const fail = (rowId: string) => {
    if (behaviour.noAnswer || behaviour.noAnswerFor?.has(rowId)) throw new NoAnswer('timeout');
    if (behaviour.refuseAll || behaviour.refuse?.has(rowId)) throw new Answer(behaviour.transient ? 503 : 403);
  };
  const mirror: ScheduleMirror = {
    create: async (_b, row) => { calls.push(`insert ${row.taskId ?? row.habitId}`); fail(row.id); return { googleEventId: `g-new-${++ev}`, googleCalendarId: 'cal' }; },
    update: async (b, existing) => {
      calls.push(`update ${existing.taskId ?? existing.habitId}`);
      fail(existing.id);
      return existing.googleEventId == null ? { googleEventId: `g-new-${++ev}`, googleCalendarId: 'cal' } : undefined;
    },
    delete: async (existing) => {
      if (!existing.googleEventId) return;
      calls.push(`delete ${existing.taskId ?? existing.habitId}`);
      fail(existing.id);
    },
  };
  return { mirror, calls };
}
const apply = {
  isRowScoped: (e: unknown) => e instanceof Answer,
  isTransient: (e: unknown) => e instanceof Answer && e.status >= 500,
  isUnreachable: (e: unknown) => e instanceof NoAnswer,
};

function world(opts: { rows?: DbScheduledBlock[]; tasks?: Task[]; habits?: Habit[]; settings?: Partial<Settings>; categories?: Category[] } = {}) {
  const s = store(opts.rows ?? []);
  const tasks = opts.tasks ?? [];
  const habits = opts.habits ?? [];
  const settings = makeSettings({
    horizonDays: 2, defaultMinChunkMs: 30 * M, defaultMaxChunkMs: 120 * M,
    workingHours: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 540, endMinute: 1020 })) as unknown as Settings['workingHours'],
    ...opts.settings,
  });
  const repos: SchedulingRepositories = {
    settings: { getByUserId: async () => settings },
    calendarEvents: { listByUserInRange: async () => [] },
    tasks: { listByUser: async () => tasks },
    habits: { listByUser: async () => habits },
    scheduledBlocks: s,
    categories: { listByUser: async () => opts.categories ?? [] },
  };
  return { s, tasks, habits, settings, repos };
}
type World = ReturnType<typeof world>;

const task = (id: string, priority: number, minutes: number, over: Partial<Task> = {}) =>
  makeTask({ id, title: id.toUpperCase(), priority, durationMs: minutes * M, minChunkMs: Math.min(minutes, 60) * M, maxChunkMs: Math.min(minutes, 60) * M, dueBy: new Date(at('17:00', '06')), ...over });

const fmt = (t: Date) => t.toISOString().slice(8, 16).replace('T', ' ');
const show = (s: Store) => s.rows()
  .map((b) => `${b.taskId ?? b.habitId}@${fmt(b.startsAt)}-${fmt(b.endsAt).slice(3)}${b.googleEventId ? '' : '*'}`)
  .sort();
/** Every pair of rows that have not ended and overlap. */
function overlaps(s: Store, now: number): string[] {
  const live = s.rows().filter((b) => b.endsAt.getTime() > now);
  const out: string[] = [];
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const a = live[i]!; const b = live[j]!;
      if (a.startsAt < b.endsAt && b.startsAt < a.endsAt) out.push(`${a.taskId ?? a.habitId}×${b.taskId ?? b.habitId}`);
    }
  }
  return out;
}
const snapshot = (s: Store) => new Map(s.rows().filter((r) => r.googleEventId).map((r) => [r.id, JSON.stringify(r)]));

async function deferredCycle(w: World, now: number) {
  w.s.clock.now = now;
  return planDeferred(w.repos, w.s, 'u1', now);
}
async function onlineCycle(w: World, now: number, g: ReturnType<typeof google>, holdFirst?: Set<string>) {
  w.s.clock.now = now;
  return planAndApply({ repos: w.repos, scheduledBlocks: w.s, userId: 'u1', now, settings: w.settings, apply: { ...apply, mirror: g.mirror }, holdFirst });
}

describe('deferred: a plan made without Google holds every block Google shows', () => {
  it('a new urgent task goes around the mirrored blocks; nothing Google shows is written; flagged googleDeferred', async () => {
    const w = world({
      rows: [mirrored('A', 'a', at('09:00'), at('10:00')), mirrored('B', 'b', at('10:00'), at('11:00'))],
      tasks: [task('a', 3, 60), task('b', 4, 60), task('c', 1, 60)],
    });
    const before = snapshot(w.s);
    const counts = await deferredCycle(w, at('08:10'));
    expect(counts).toMatchObject({ created: 1, updated: 0, deleted: 0, googleDeferred: true, pinned: 0, removed: 0 });
    expect(snapshot(w.s)).toEqual(before);
    expect(show(w.s)).toEqual(['a@05 09:00-10:00', 'b@05 10:00-11:00', 'c@05 11:00-12:00*']);
    expect(overlaps(w.s, at('08:10'))).toEqual([]);
  });

  it('without the hold the same plan would have moved A and B (the counter-example the hold prevents)', async () => {
    const w = world({
      rows: [mirrored('A', 'a', at('09:00'), at('10:00')), mirrored('B', 'b', at('10:00'), at('11:00'))],
      tasks: [task('a', 3, 60), task('b', 4, 60), task('c', 1, 60)],
    });
    w.s.clock.now = at('08:10');
    await planAndApply({ repos: w.repos, scheduledBlocks: w.s, userId: 'u1', now: at('08:10'), settings: w.settings, apply: {} });
    expect(show(w.s)).toEqual(['a@05 10:00-11:00', 'b@05 11:00-12:00', 'c@05 09:00-10:00*']);
  });

  it('invariant over many deferred cycles (lengthen, shorten, urgent work, a habit, manual tracking): mirrored rows byte-identical, no overlap', async () => {
    for (const requireStartToTrack of [false, true]) {
      const habit = makeHabit({ id: 'h', title: 'H', chunkMs: 30 * M, perPeriod: 5, eligibleDays: [1, 2, 3, 4, 5], priority: 2 });
      const a = task('a', 3, 180);
      const w = world({ tasks: [a, task('b', 4, 60)], habits: [habit], settings: { requireStartToTrack } });
      // Online first: everything mirrored.
      await onlineCycle(w, at('08:00'), google());
      expect(w.s.rows().every((r) => r.googleEventId)).toBe(true);
      const before = snapshot(w.s);
      const steps: Array<[string, () => void]> = [
        ['08:10', () => { a.durationMs = 240 * M; }],
        ['08:20', () => { a.durationMs = 120 * M; }],
        ['08:30', () => { w.tasks.push(task('c', 1, 120)); }],
        ['08:40', () => { habit.chunkMs = 45 * M; }],
        ['09:20', () => { /* a held row's start passes */ }],
        ['09:40', () => { w.tasks.push(task('d', 1, 60)); }],
      ];
      for (const [hm, change] of steps) {
        change();
        const now = at(hm);
        await deferredCycle(w, now);
        for (const [id, json] of before) {
          const row = w.s.rows().find((r) => r.id === id);
          if (!row) throw new Error(`mirrored row ${id} was removed at ${hm}`);
          expect(JSON.stringify(row), `${hm}: mirrored row ${id} written`).toBe(json);
        }
        expect(overlaps(w.s, now), `${hm} (manual=${requireStartToTrack})`).toEqual([]);
      }
    }
  });

  it('the key of a held row is reserved: a lengthened task gets a new key, the held row keeps its own', async () => {
    const w = world({ rows: [mirrored('A', 'a', at('09:00'), at('10:00'))], tasks: [task('a', 3, 120)] });
    await deferredCycle(w, at('08:10'));
    expect(w.s.rows().map((r) => r.engineKey).sort()).toEqual(['task:a:0', 'task:a:1']);
    expect(show(w.s)).toEqual(['a@05 09:00-10:00', 'a@05 10:00-11:00*']);
  });

  it('a planned block that reissues a held row\'s key is not created (never a key release, never a write to the held row)', async () => {
    const s = store([mirrored('A', 'a', at('09:00'), at('10:00'))]);
    const before = JSON.stringify(s.rows()[0]);
    const desired: ScheduleResult = { blocks: [{ id: 'task:a:0', sourceType: 'task', sourceId: 'a', title: 'A', start: at('13:00'), end: at('14:00') }], unscheduled: [] };
    const counts = await applyDesiredSchedule(s, 'u1', desired, {
      now: at('08:00'), horizonEnd: at('23:00'), requireStartToTrack: false, requireStartSince: null,
      hold: (r) => r.id === 'A', deferExternal: true,
    });
    expect(counts).toMatchObject({ created: 0, createDeferred: 1 });
    expect(JSON.stringify(s.rows()[0])).toBe(before);
    expect(s.rows()).toHaveLength(1);
  });

  it('rows not yet sent move and go freely; no external call is ever made', async () => {
    const g = google();
    const w = world({ rows: [mirrored('N', 'n', at('09:00'), at('10:00'), { googleEventId: null, googleCalendarId: null })], tasks: [task('n', 3, 60), task('u', 1, 60)] });
    w.s.clock.now = at('08:10');
    const r = await planAndApply({ repos: w.repos, scheduledBlocks: w.s, userId: 'u1', now: at('08:10'), settings: w.settings, apply: { ...apply, mirror: g.mirror }, deferred: true });
    expect(r.googleDeferred).toBe(true);
    expect(g.calls).toEqual([]);
    expect(show(w.s)).toEqual(['n@05 10:00-11:00*', 'u@05 09:00-10:00*']);
  });

  it('isHeldMirrored: what a deferred plan keeps in place', () => {
    const now = at('09:30');
    const mode = { requireStartToTrack: false, requireStartSince: null };
    const r = (over: Partial<DbScheduledBlock>) => mirrored('X', 'x', at('10:00'), at('11:00'), over);
    expect(isHeldMirrored(r({}), now, mode)).toBe(true);
    expect(isHeldMirrored(r({ engineKey: null }), now, mode)).toBe(true); // an unpin zombie Google shows
    expect(isHeldMirrored(r({ googleEventId: null }), now, mode)).toBe(false); // not sent: moves freely
    expect(isHeldMirrored(r({ pinned: true }), now, mode)).toBe(false); // held as pinned anyway
    expect(isHeldMirrored(r({ startedAt: new Date(at('09:00')) }), now, mode)).toBe(false);
    expect(isHeldMirrored(r({ startsAt: new Date(at('08:00')), endsAt: new Date(at('09:00')) }), now, mode)).toBe(false); // ended
    expect(isHeldMirrored(r({ startsAt: new Date(at('09:00')) }), now, mode)).toBe(false); // automatic: frozen
    expect(isHeldMirrored(r({ startsAt: new Date(at('09:00')) }), now, { requireStartToTrack: true, requireStartSince: null })).toBe(true); // manual: would slide
    expect(isHeldMirrored(r({ taskId: null, habitId: 'h', startsAt: new Date(at('09:00')) }), now, mode)).toBe(false); // begun habit
    expect(isHeldMirrored(r({ taskId: null, habitId: 'h' }), now, mode)).toBe(true);
  });
});

describe('no answer in the middle of an online apply opens the circuit instead of aborting', () => {
  it('the apply finishes; the first no-answer is reported once as circuit-open; outcome says so', async () => {
    const s = store([mirrored('A', 'a', at('09:00'), at('10:00'))]);
    const g = google({ noAnswer: true });
    const outcome = emptyOutcome();
    const reports: string[] = [];
    const desired: ScheduleResult = { blocks: [
      { id: 'task:a:0', sourceType: 'task', sourceId: 'a', title: 'A', start: at('10:00'), end: at('11:00') },
      { id: 'task:n:0', sourceType: 'task', sourceId: 'n', title: 'N', start: at('12:00'), end: at('13:00') },
    ], unscheduled: [] };
    const counts = await applyDesiredSchedule(s, 'u1', desired, {
      now: at('08:00'), horizonEnd: at('23:00'), requireStartToTrack: false, requireStartSince: null,
      mirror: g.mirror, ...apply, outcome, onRowFailure: (f) => reports.push(f.kind),
    });
    expect(counts).toMatchObject({ created: 1, updateFailed: 1, attachFailed: 1 });
    expect(outcome).toMatchObject({ noAnswer: true, circuitOpened: true });
    expect([...outcome.skipped]).toEqual(['A']);
    expect(reports).toEqual(['circuit-open', 'update']);
    expect(g.calls).toEqual(['update a']); // nothing called after the first no-answer
  });

  it('without isUnreachable such an error still aborts (unknown errors stay fatal)', async () => {
    const s = store([mirrored('A', 'a', at('09:00'), at('10:00'))]);
    const desired: ScheduleResult = { blocks: [{ id: 'task:a:0', sourceType: 'task', sourceId: 'a', title: 'A', start: at('10:00'), end: at('11:00') }], unscheduled: [] };
    await expect(applyDesiredSchedule(s, 'u1', desired, {
      now: at('08:00'), horizonEnd: at('23:00'), requireStartToTrack: false, requireStartSince: null,
      mirror: google({ noAnswer: true }).mirror, isRowScoped: apply.isRowScoped, isTransient: apply.isTransient,
    })).rejects.toBeInstanceOf(NoAnswer);
  });

  it('planAndApply: a no-answer pass is followed by a deferred pass holding everything Google shows — no overlap', async () => {
    const w = world({
      rows: [mirrored('A', 'a', at('09:00'), at('10:00')), mirrored('B', 'b', at('10:00'), at('11:00'))],
      tasks: [task('a', 3, 60), task('b', 4, 60), task('c', 1, 60)],
    });
    const r = await onlineCycle(w, at('08:10'), google({ noAnswer: true }));
    expect(r.googleDeferred).toBe(true);
    expect(show(w.s)).toEqual(['a@05 09:00-10:00', 'b@05 10:00-11:00', 'c@05 11:00-12:00*']);
    expect(overlaps(w.s, at('08:10'))).toEqual([]);
  });
});

describe('re-plan around blocks Google refused to move (closes "an accepted move onto a held range")', () => {
  it('A moves (accepted) onto B whose move is refused: the next pass moves A off B, with Google', async () => {
    const w = world({
      rows: [mirrored('A', 'a', at('09:00'), at('10:00')), mirrored('B', 'b', at('10:00'), at('11:00'))],
      tasks: [task('c', 1, 60), task('a', 3, 60), task('b', 4, 60)],
    });
    const g = google({ refuse: new Set(['B']) });
    const r = await onlineCycle(w, at('08:10'), g);
    expect(overlaps(w.s, at('08:10'))).toEqual([]);
    expect(show(w.s).filter((x) => x.startsWith('b@'))).toEqual(['b@05 10:00-11:00']);
    expect([...r.refusedDefinitely]).toEqual(['B']);
    expect(r.googleDeferred).toBe(false);
    expect(w.s.rows().filter((x) => x.taskId === 'a')[0]!.startsAt.getTime()).not.toBe(at('10:00'));
  });

  it('the variant with a deferred never-mirrored row (M accepted onto N, which waits for refused A): no overlap after the replan', async () => {
    const w = world({
      rows: [
        mirrored('A', 'a', at('09:00'), at('10:00')),
        mirrored('N', 'n', at('10:00'), at('11:00'), { googleEventId: null, googleCalendarId: null }),
        mirrored('M', 'm', at('11:00'), at('12:00')),
      ],
      tasks: [task('n', 1, 60), task('m', 2, 60), task('a', 3, 60)],
    });
    const g = google({ refuse: new Set(['A']) });
    await onlineCycle(w, at('08:10'), g);
    expect(overlaps(w.s, at('08:10'))).toEqual([]);
    expect(show(w.s).find((x) => x.startsWith('a@'))).toBe('a@05 09:00-10:00');
  });

  it('a stale block whose removal is refused is planned around (the variant with a failed delete)', async () => {
    const done = task('s', 5, 60, { status: 'completed' });
    const w = world({
      rows: [mirrored('A', 'a', at('10:00'), at('11:00')), mirrored('S', 's', at('09:00'), at('10:00'))],
      tasks: [task('a', 3, 60), done],
    });
    const g = google({ refuse: new Set(['S']) });
    await onlineCycle(w, at('08:10'), g);
    expect(overlaps(w.s, at('08:10'))).toEqual([]);
  });

  it('Google refusing every move: at most MAX_ONLINE_PASSES online passes, then the rest in the database; no overlap', async () => {
    const w = world({
      rows: [mirrored('A', 'a', at('09:00'), at('10:00')), mirrored('B', 'b', at('10:00'), at('11:00')), mirrored('C', 'c', at('11:00'), at('12:00'))],
      tasks: [task('u', 1, 60), task('a', 3, 60), task('b', 4, 60), task('c', 5, 60)],
    });
    const g = google({ refuseAll: true });
    await onlineCycle(w, at('08:10'), g);
    expect(overlaps(w.s, at('08:10'))).toEqual([]);
    expect(show(w.s)).toEqual(['a@05 09:00-10:00', 'b@05 10:00-11:00', 'c@05 11:00-12:00', 'u@05 12:00-13:00*']);
    expect(g.calls.filter((c) => c.startsWith('update')).length).toBeLessThanOrEqual(3 * MAX_ONLINE_PASSES);
  });

  it('a row refused before (holdFirst) is not tried again this cycle and is planned around: no churn while it stays refused', async () => {
    const rows = [mirrored('A', 'a', at('09:00'), at('10:00')), mirrored('B', 'b', at('10:00'), at('11:00'))];
    const w = world({ rows, tasks: [task('c', 1, 60), task('a', 3, 60), task('b', 4, 60)] });
    const g = google({ refuse: new Set(['B']) });
    await onlineCycle(w, at('08:10'), g);
    const layout = show(w.s);
    const g2 = google({ refuse: new Set(['B']) });
    await onlineCycle(w, at('08:15'), g2, new Set(['B']));
    expect(show(w.s)).toEqual(layout);
    expect(g2.calls).toEqual([]);
  });
});

describe('a running piece that was never sent is sent once (owner decision 2026-11-28)', () => {
  const frozenUnsent = (from: string, to: string) => mirrored('N', 'n', at(from), at(to), { googleEventId: null, googleCalendarId: null });

  it('automatic tracking: a frozen piece still running gets its event once; the next cycle writes nothing', async () => {
    const w = world({ rows: [frozenUnsent('09:00', '10:00')], tasks: [task('n', 1, 60)] });
    const g = google();
    await onlineCycle(w, at('09:20'), g);
    expect(g.calls).toEqual(['insert n']);
    expect(w.s.rows()[0]).toMatchObject({ googleEventId: 'g-new-1', startsAt: new Date(at('09:00')), pinned: false });
    const g2 = google();
    await onlineCycle(w, at('09:25'), g2);
    expect(g2.calls).toEqual([]);
  });

  it('a finished piece stays app-only', async () => {
    const w = world({ rows: [frozenUnsent('09:00', '10:00')], tasks: [task('n', 1, 60)] });
    const g = google();
    await onlineCycle(w, at('10:20'), g);
    expect(g.calls).toEqual([]);
    expect(w.s.rows()[0]!.googleEventId).toBeNull();
  });

  it('not while Google cannot be used (deferred)', async () => {
    const w = world({ rows: [frozenUnsent('09:00', '10:00')], tasks: [task('n', 1, 60)] });
    const g = google();
    w.s.clock.now = at('09:20');
    await planAndApply({ repos: w.repos, scheduledBlocks: w.s, userId: 'u1', now: at('09:20'), settings: w.settings, apply: { ...apply, mirror: g.mirror }, deferred: true });
    expect(g.calls).toEqual([]);
  });
});

describe('shapes the hold must respect', () => {
  it('habit preferred windows and sticky slots: a held occurrence keeps its day and slot; no second occurrence that day', async () => {
    const habit = makeHabit({ id: 'h', title: 'H', chunkMs: 30 * M, perPeriod: 5, eligibleDays: [1, 2, 3, 4, 5], preferredStartMinute: 600, preferredEndMinute: 660 });
    const w = world({ habits: [habit], tasks: [task('a', 3, 60)] });
    await onlineCycle(w, at('08:00'), google());
    const before = snapshot(w.s);
    w.tasks.push(task('u', 1, 120, { /* urgent work over the preferred window */ }));
    await deferredCycle(w, at('08:30'));
    for (const [id, json] of before) expect(JSON.stringify(w.s.rows().find((r) => r.id === id))).toBe(json);
    const mondayH = w.s.rows().filter((r) => r.habitId === 'h' && r.startsAt.getTime() < at('00:00', '06'));
    expect(mondayH).toHaveLength(1);
    expect(overlaps(w.s, at('08:30'))).toEqual([]);
  });

  it('category windows and task buffers: held rows keep their place, others respect window and buffer around them', async () => {
    const cat = makeCategory({ id: 'early', name: 'Early', isDefault: false, windows: [{ weekday: 1, startMinute: 540, endMinute: 780 }] as unknown as Category['windows'] });
    const w = world({ categories: [makeCategory(), cat], tasks: [task('a', 3, 60, { categoryId: 'early' }), task('b', 4, 60, { categoryId: 'early' })], settings: { taskBufferMs: 10 * M } });
    await onlineCycle(w, at('08:00'), google());
    const before = snapshot(w.s);
    w.tasks.push(task('u', 1, 60, { categoryId: 'early' }));
    await deferredCycle(w, at('08:30'));
    for (const [id, json] of before) expect(JSON.stringify(w.s.rows().find((r) => r.id === id))).toBe(json);
    const u = w.s.rows().find((r) => r.taskId === 'u');
    expect(u).toBeDefined();
    expect(u!.endsAt.getTime()).toBeLessThanOrEqual(at('13:00')); // inside its category's window
    for (const r of w.s.rows().filter((x) => x.taskId !== 'u')) {
      const gap = Math.max(r.startsAt.getTime() - u!.endsAt.getTime(), u!.startsAt.getTime() - r.endsAt.getTime());
      expect(gap).toBeGreaterThanOrEqual(10 * M);
    }
  });

  it('a held row beyond a shortened horizon is not written (its key, if reissued, is not taken)', async () => {
    const far = mirrored('F', 'a', at('09:00', '09'), at('10:00', '09'));
    const w = world({ rows: [far], tasks: [task('a', 3, 60)] });
    const before = JSON.stringify(w.s.rows()[0]);
    await deferredCycle(w, at('08:10'));
    expect(JSON.stringify(w.s.rows().find((r) => r.id === 'F'))).toBe(before);
  });
});

describe('mirrored moves go in dependency order (Review A, 2026-11-29)', () => {
  const union = (s: Store, upTo: number) => {
    const iv = s.rows().filter((r) => r.taskId).map((r) => [r.startsAt.getTime(), Math.min(r.endsAt.getTime(), upTo)] as const)
      .filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
    let total = 0; let curEnd = -Infinity;
    for (const [a, b] of iv) { if (b <= curEnd) continue; total += b - Math.max(a, curEnd); curEnd = b; }
    return total;
  };
  const spentSum = (s: Store, tasks: string[], now: number) =>
    tasks.reduce((sum, t) => sum + s.rows().filter((r) => r.taskId === t && r.endsAt.getTime() <= now).reduce((x, r) => x + r.endsAt.getTime() - r.startsAt.getTime(), 0), 0);
  const abc = () => world({
    rows: [mirrored('A', 'a', at('09:00'), at('10:00')), mirrored('B', 'b', at('10:00'), at('11:00')), mirrored('C', 'c', at('11:00'), at('12:00'))],
    tasks: [task('u', 1, 60), task('a', 3, 60), task('b', 4, 60), task('c', 5, 60)],
  });

  it('the reviewer\'s case: B\'s move gets no answer and Google stays away — A is never sent onto B; no overlap during or after the outage; tracked time = union', async () => {
    const w = abc();
    const g = google({ noAnswerFor: new Set(['B']) });
    await onlineCycle(w, at('08:10'), g);
    expect(g.calls.filter((c) => c.startsWith('update'))).toEqual(['update c', 'update b']); // C vacates first; A never sent
    expect(overlaps(w.s, at('08:10'))).toEqual([]);
    for (const t of ['08:30', '09:30', '10:30', '11:30']) {
      await deferredCycle(w, at(t));
      expect(overlaps(w.s, at(t)), t).toEqual([]);
    }
    await onlineCycle(w, at('12:30'), google());
    const now = at('13:30');
    await onlineCycle(w, now, google());
    expect(spentSum(w.s, ['u', 'a', 'b', 'c'], now)).toBe(union(w.s, now));
  });

  it('a single refusal: the entering move is not sent; the re-plan places it around the refused row', async () => {
    const w = abc();
    const g = google({ refuse: new Set(['B']) });
    await onlineCycle(w, at('08:10'), g);
    expect(overlaps(w.s, at('08:10'))).toEqual([]);
    expect(show(w.s).find((x) => x.startsWith('b@'))).toBe('b@05 10:00-11:00');
  });

  it('a chain of three: the refusal at the far end defers the whole chain (no call for the others)', async () => {
    const s = store([
      mirrored('A', 'a', at('09:00'), at('10:00')), mirrored('B', 'b', at('10:00'), at('11:00')),
      mirrored('C', 'c', at('11:00'), at('12:00')), mirrored('D', 'd', at('12:00'), at('13:00')),
    ]);
    const g = google({ refuse: new Set(['D']) });
    const desired: ScheduleResult = { blocks: ['a', 'b', 'c', 'd'].map((t, i) => ({
      id: `task:${t}:0`, sourceType: 'task' as const, sourceId: t, title: t.toUpperCase(), start: at(`${10 + i}:00`), end: at(`${11 + i}:00`),
    })), unscheduled: [] };
    const counts = await applyDesiredSchedule(s, 'u1', desired, { now: at('08:00'), horizonEnd: at('23:00'), requireStartToTrack: false, requireStartSince: null, mirror: g.mirror, ...apply });
    expect(g.calls).toEqual(['update d']);
    expect(counts).toMatchObject({ updated: 0, updateFailed: 1, updateDeferred: 3 });
    expect(overlaps(s, at('08:00'))).toEqual([]);
  });

  const swap = (): ScheduleResult => ({ blocks: [
    { id: 'task:a:0', sourceType: 'task', sourceId: 'a', title: 'A', start: at('10:00'), end: at('11:00') },
    { id: 'task:b:0', sourceType: 'task', sourceId: 'b', title: 'B', start: at('09:00'), end: at('10:00') },
  ], unscheduled: [] });
  const swapStore = (extra: DbScheduledBlock[] = []) => store([mirrored('A', 'a', at('09:00'), at('10:00')), mirrored('B', 'b', at('10:00'), at('11:00')), ...extra]);
  const swapOpts = (mirror: ScheduleMirror) => ({ now: at('08:00'), horizonEnd: at('23:00'), requireStartToTrack: false, requireStartSince: null, mirror, ...apply });

  it('a swap with Google healthy still happens (a cycle is sent in plan order)', async () => {
    const s = swapStore();
    const g = google();
    expect(await applyDesiredSchedule(s, 'u1', swap(), swapOpts(g.mirror))).toMatchObject({ updated: 2 });
    expect(show(s)).toEqual(['a@05 10:00-11:00', 'b@05 09:00-10:00']);
  });

  it('documented residual: a swap whose second move fails in the middle overlaps until the next cycle', async () => {
    const s = swapStore();
    const g = google({ refuse: new Set(['B']) });
    await applyDesiredSchedule(s, 'u1', swap(), swapOpts(g.mirror));
    expect(overlaps(s, at('08:00'))).toEqual(['a×b']);
  });

  it('a swap after an earlier failure in the same pass is deferred whole (no call)', async () => {
    const s = swapStore([mirrored('X', 'x', at('14:00'), at('15:00'))]);
    const g = google({ refuse: new Set(['X']) });
    const desired = swap();
    desired.blocks.push({ id: 'task:x:0', sourceType: 'task', sourceId: 'x', title: 'X', start: at('15:00'), end: at('16:00') });
    const counts = await applyDesiredSchedule(s, 'u1', desired, swapOpts(g.mirror));
    expect(g.calls).toEqual(['update x']);
    expect(counts).toMatchObject({ updateDeferred: 2 });
    expect(overlaps(s, at('08:00'))).toEqual([]);
  });

  it('healthy case: the same writes as before, only their order; steady state still zero', async () => {
    const w = abc();
    const g = google();
    const r = await onlineCycle(w, at('08:10'), g);
    expect(r.counts).toMatchObject({ updated: 3, created: 1 });
    expect(g.calls.filter((c) => c.startsWith('update'))).toEqual(['update c', 'update b', 'update a']);
    const g2 = google();
    const r2 = await onlineCycle(w, at('08:15'), g2);
    expect(r2.counts).toMatchObject({ created: 0, updated: 0, deleted: 0 });
    expect(g2.calls).toEqual([]);
  });
});

describe('the online pass cap (Review A, 2026-11-29)', () => {
  it('four successive NEW refusals: three online passes, then one DB-only pass (no Google call); no overlap', async () => {
    const w = world({
      rows: ['a', 'b', 'c', 'd', 'e'].map((t, i) => mirrored(t.toUpperCase(), t, at(`${String(9 + i).padStart(2, '0')}:00`), at(`${String(10 + i).padStart(2, '0')}:00`))),
      tasks: [task('u', 1, 60), task('a', 3, 60), task('b', 4, 60), task('c', 5, 60), task('d', 6, 60), task('e', 7, 60)],
    });
    let pass = 0;
    const listByUser = w.repos.tasks.listByUser;
    w.repos.tasks.listByUser = async (userId) => { pass += 1; return listByUser(userId); };
    const refusedInPass = new Map<number, string>();
    const callsInPass: number[] = [];
    const mirror: ScheduleMirror = {
      create: async (_b, row) => { callsInPass.push(pass); void row; return { googleEventId: `g-n-${row.id}`, googleCalendarId: 'cal' }; },
      update: async (_b, existing) => {
        callsInPass.push(pass);
        // Refuse the first move of every pass, for good (a definite answer).
        if (!refusedInPass.has(pass)) { refusedInPass.set(pass, existing.id); throw new Answer(403); }
        if ([...refusedInPass.values()].includes(existing.id)) throw new Answer(403);
        return undefined;
      },
      delete: async () => undefined,
    };
    w.s.clock.now = at('08:10');
    const r = await planAndApply({ repos: w.repos, scheduledBlocks: w.s, userId: 'u1', now: at('08:10'), settings: w.settings, apply: { ...apply, mirror } });
    expect(pass).toBe(MAX_ONLINE_PASSES + 1);
    expect(refusedInPass.size).toBe(MAX_ONLINE_PASSES);
    expect(callsInPass.every((p) => p <= MAX_ONLINE_PASSES)).toBe(true); // the last pass calls nothing
    expect(r.refusedDefinitely.size).toBe(MAX_ONLINE_PASSES);
    expect(overlaps(w.s, at('08:10'))).toEqual([]);
  });
});

describe('rows with no event id removed while Google could not be called are reported (Review A, 2026-11-29)', () => {
  const unsent = (id: string, task: string) => mirrored(id, task, at('13:00'), at('14:00'), { googleEventId: null, googleCalendarId: null });

  it('a deferred plan removing an unsent row (its task completed) reports it; a row with a stored id never is', async () => {
    const w = world({
      rows: [unsent('N', 'n'), mirrored('M', 'm', at('15:00'), at('16:00'))],
      tasks: [task('n', 3, 60, { status: 'completed' }), task('m', 4, 60)],
    });
    w.s.clock.now = at('08:10');
    const r = await planAndApply({ repos: w.repos, scheduledBlocks: w.s, userId: 'u1', now: at('08:10'), settings: w.settings, apply: {}, deferred: true });
    expect(w.s.rows().map((x) => x.id)).not.toContain('N');
    expect(r.unadoptedLeft).toEqual(['N']);
  });

  it('planDeferred tells onUnadoptedLeft AFTER the lock is released (the delete committed) and awaits it; a failed delete tells nothing', async () => {
    const w = world({ rows: [unsent('N', 'n')], tasks: [task('n', 3, 60, { status: 'completed' })] });
    w.s.clock.now = at('08:10');
    let locked = false;
    const exclusive = async <T>(fn: () => Promise<T>) => { locked = true; try { return await fn(); } finally { locked = false; } };
    const told: Array<{ ids: string[]; locked: boolean; rowGone: boolean }> = [];
    let settled = false;
    await planDeferred(w.repos, w.s, 'u1', at('08:10'), exclusive, undefined, undefined, async (ids) => {
      told.push({ ids, locked, rowGone: !w.s.rows().some((r) => r.id === 'N') });
      await new Promise<void>((r) => setTimeout(r, 0)); // a real tick: only an awaited callback has settled
      settled = true;
    });
    expect(told).toEqual([{ ids: ['N'], locked: false, rowGone: true }]);
    expect(settled).toBe(true);

    // The row delete fails (a crash between the two steps): nothing is told.
    const w2 = world({ rows: [unsent('N', 'n')], tasks: [task('n', 3, 60, { status: 'completed' })] });
    w2.s.clock.now = at('08:10');
    w2.s.delete = async () => { throw new Error('crash'); };
    const told2: string[][] = [];
    await expect(planDeferred(w2.repos, w2.s, 'u1', at('08:10'), undefined, undefined, undefined, (ids) => { told2.push(ids); })).rejects.toThrow('crash');
    expect(told2).toEqual([]);
  });

  it('online with Google answering: the derived event is looked for at once (deleteUnmirrored), nothing reported', async () => {
    const w = world({ rows: [unsent('N', 'n')], tasks: [task('n', 3, 60, { status: 'completed' })] });
    const g = google();
    const calls: string[] = [];
    g.mirror.deleteUnmirrored = async (row) => { calls.push(row.id); };
    const r = await onlineCycle(w, at('08:10'), g);
    expect(calls).toEqual(['N']);
    expect(r.unadoptedLeft).toEqual([]);
  });

  it('online with the circuit open (no answer before the sweep reaches it): reported', async () => {
    const w = world({
      rows: [mirrored('A', 'a', at('09:00'), at('10:00')), unsent('N', 'n')],
      tasks: [task('a', 3, 60, { status: 'completed' }), task('n', 3, 60, { status: 'completed' })],
    });
    const g = google({ noAnswerFor: new Set(['A']) });
    g.mirror.deleteUnmirrored = async () => { throw new Error('must not be called: the circuit is open'); };
    const r = await onlineCycle(w, at('08:10'), g);
    expect(r.unadoptedLeft).toEqual(['N']);
  });
});
