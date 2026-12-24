/**
 * "Fill short gaps" (`ScheduleInput.fillShortGaps`): a task piece that does not fit the earliest
 * gap may be shortened to fit it (never below the task's min, 5-minute grid, leaving a remainder
 * that can still be cut into [min, max] pieces); the rest of the task is then split evenly again,
 * exactly as a fresh task of that size would be (owner decision 2026-11-28, "equal parts").
 * Spec: docs/superpowers/specs/2026-11-28-smaller-gaps-design.md.
 */
import { describe, it, expect } from 'vitest';
import { schedule } from '../src/schedule.js';
import { splitDuration, isCuttable } from '../src/placement.js';
import type { FixedEvent, FlexibleTask, Habit, Interval, ScheduleInput, ScheduledBlock } from '../src/types.js';

const M = 60_000;
const MON = '2026-12-07';
const TUE = '2026-12-08';
const WED = '2026-12-09';
const t = (hm: string, day = MON) => Date.parse(`${day}T${hm}:00.000Z`);
const hm = (ms: number) => new Date(ms).toISOString().slice(11, 16) + (ms % M ? '½' : '');
const dayOf = (ms: number) => ({ [MON]: 'Mon', [TUE]: 'Tue', [WED]: 'Wed' })[new Date(ms).toISOString().slice(0, 10)] ?? '?';

const hours = (day: string): Interval => ({ start: t('09:00', day), end: t('17:00', day) });
const meetings = (...spans: [string, string][]): FixedEvent[] =>
  spans.map(([a, b], i) => ({ id: `m${i}`, start: t(a), end: t(b) }));
const task = (id: string, minutes: number, over: Partial<FlexibleTask> = {}): FlexibleTask => ({
  id, title: id, priority: 1, durationMs: minutes * M, dueBy: t('17:00', TUE), minChunkMs: 30 * M, maxChunkMs: 60 * M, ...over,
});

function input(over: Partial<ScheduleInput>): ScheduleInput {
  return {
    workingWindows: [hours(MON), hours(TUE)],
    horizon: { start: t('08:00'), end: t('23:59', TUE) },
    fixedEvents: [],
    pinnedBlocks: [],
    tasks: [],
    habits: [],
    ...over,
  };
}

/** One task's blocks as "Mon 09:00–09:30", in time order. */
function layout(blocks: ScheduledBlock[], id: string): string[] {
  return blocks
    .filter((b) => b.sourceId === id)
    .sort((a, b) => a.start - b.start)
    .map((b) => `${dayOf(b.start)} ${hm(b.start)}–${hm(b.end)}`);
}

const on = (i: ScheduleInput): ScheduleInput => ({ ...i, fillShortGaps: true });

describe('fill short gaps: the spec examples', () => {
  it('EX1 — four 45-min gaps and one 60-min gap: Review is split to start at 09:00, Report finishes Tuesday 09:37½ instead of 12:00', () => {
    const i = input({
      fixedEvents: meetings(['09:45', '10:30'], ['11:15', '12:00'], ['13:00', '14:00'], ['14:45', '15:30'], ['16:15', '17:00']),
      tasks: [task('Review', 60, { dueBy: t('17:00') }), task('Report', 180, { priority: 2 })],
    });
    const off = schedule(i);
    expect(layout(off.blocks, 'Review')).toEqual(['Mon 12:00–13:00']);
    expect(layout(off.blocks, 'Report')).toEqual(['Tue 09:00–10:00', 'Tue 10:00–11:00', 'Tue 11:00–12:00']);

    const r = schedule(on(i));
    // 45 would leave 15 (< min 30), so each 45-min gap takes 30.
    expect(layout(r.blocks, 'Review')).toEqual(['Mon 09:00–09:30', 'Mon 10:30–11:00']);
    // After the 45-min piece the remaining 75 min are split evenly: 37½ + 37½.
    expect(layout(r.blocks, 'Report')).toEqual(['Mon 12:00–13:00', 'Mon 14:00–14:45', 'Mon 15:30–16:07½', 'Tue 09:00–09:37½']);
    expect(r.unscheduled).toEqual([]);
  });

  it('EX2 — meetings padded to leave only 40-min slots: Slides fits Monday instead of being 2 h unscheduled', () => {
    // meetingBuffer 10 is applied upstream (core), so the engine sees the padded meetings.
    const i = input({
      fixedEvents: meetings(['08:50', '09:40'], ['10:20', '11:10'], ['11:50', '13:10'], ['13:50', '14:40'], ['15:20', '16:10']),
      tasks: [task('Slides', 120, { dueBy: t('17:00') })],
    });
    expect(schedule(i).unscheduled).toMatchObject([{ sourceId: 'Slides', remainingMs: 120 * M }]);
    const r = schedule(on(i));
    expect(layout(r.blocks, 'Slides')).toEqual(['Mon 09:40–10:20', 'Mon 11:10–11:50', 'Mon 13:10–13:50']);
    expect(r.unscheduled).toEqual([]);
  });

  it('EX4 — two 45-min gaps before a 12:00 deadline: 30 + 30 instead of unscheduled', () => {
    const i = input({ fixedEvents: meetings(['09:45', '10:30'], ['11:15', '12:00']), tasks: [task('Invoice', 60, { dueBy: t('12:00') })] });
    expect(schedule(i).unscheduled).toMatchObject([{ remainingMs: 60 * M }]);
    const r = schedule(on(i));
    expect(layout(r.blocks, 'Invoice')).toEqual(['Mon 09:00–09:30', 'Mon 10:30–11:00']);
    expect(r.unscheduled).toEqual([]);
  });

  it('B1 — the task buffer is paid by the extra piece, and a lower-priority task may be split across days', () => {
    const i = input({ fixedEvents: meetings(['10:40', '17:00']), tasks: [task('A', 60), task('B', 60, { priority: 2 })], blockBufferMs: 10 * M });
    expect(layout(schedule(i).blocks, 'B')).toEqual(['Tue 09:00–10:00']);
    const r = schedule(on(i));
    expect(layout(r.blocks, 'A')).toEqual(['Mon 09:00–10:00']);
    expect(layout(r.blocks, 'B')).toEqual(['Mon 10:10–10:40', 'Tue 09:00–09:30']);
  });
});

describe('fill short gaps: the legal shortened piece', () => {
  it('is on the 5-minute grid: a meeting at 10:47 gives a piece ending 10:45', () => {
    const i = input({ fixedEvents: meetings(['09:00', '10:00'], ['10:47', '17:00']), tasks: [task('T', 120)] });
    // 45 leaves 75, split evenly (37½ + 37½); the second starts on the grid after the first.
    expect(layout(schedule(on(i)).blocks, 'T')).toEqual(['Mon 10:00–10:45', 'Tue 09:00–09:37½', 'Tue 09:40–10:17½']);
  });

  it('an odd now: the piece starts on the grid (10:05 for now = 10:02) and its length is a 5-minute multiple', () => {
    const now = t('10:02');
    const i = input({
      workingWindows: [{ start: now, end: t('17:00') }, hours(TUE)],
      horizon: { start: now, end: t('23:59', TUE) },
      fixedEvents: meetings(['10:47', '17:00']),
      tasks: [task('T', 120)],
    });
    // 40 leaves 80, which splits evenly into 40 + 40.
    expect(layout(schedule(on(i)).blocks, 'T')).toEqual(['Mon 10:05–10:45', 'Tue 09:00–09:40', 'Tue 09:40–10:20']);
  });

  it('a "min wins" task (min = max = 60, 90 left) is never shortened', () => {
    const i = input({ fixedEvents: meetings(['09:45', '17:00']), tasks: [task('T', 90, { minChunkMs: 60 * M, maxChunkMs: 60 * M })] });
    expect(schedule(on(i))).toEqual(schedule(i));
  });

  it('an unsplit task (min = max = duration) is never shortened', () => {
    const i = input({ fixedEvents: meetings(['09:45', '17:00']), tasks: [task('T', 60, { minChunkMs: 60 * M, maxChunkMs: 60 * M })] });
    expect(schedule(on(i))).toEqual(schedule(i));
  });

  it('a remainder below min stays one piece', () => {
    const i = input({ fixedEvents: meetings(['09:25', '17:00']), tasks: [task('T', 20)] });
    expect(schedule(on(i))).toEqual(schedule(i));
    expect(layout(schedule(on(i)).blocks, 'T')).toEqual(['Mon 09:00–09:20']);
  });

  it('45/60 with 180 min: a 50-min gap takes 45 (50 would leave 130, which cannot be cut into 45–60 pieces), none over 60', () => {
    const i = input({
      fixedEvents: meetings(['09:50', '17:00']),
      tasks: [task('T', 180, { minChunkMs: 45 * M, maxChunkMs: 60 * M })],
    });
    const r = schedule(on(i));
    expect(layout(r.blocks, 'T')).toEqual(['Mon 09:00–09:45', 'Tue 09:00–09:45', 'Tue 09:45–10:30', 'Tue 10:30–11:15']);
  });

  it('the deadline cuts the last gap', () => {
    const i = input({ fixedEvents: meetings(['09:00', '10:00']), tasks: [task('T', 120, { dueBy: t('10:40') })] });
    expect(schedule(i).unscheduled).toMatchObject([{ remainingMs: 120 * M }]);
    const r = schedule(on(i));
    expect(layout(r.blocks, 'T')).toEqual(['Mon 10:00–10:40']);
    expect(r.unscheduled).toMatchObject([{ sourceId: 'T', remainingMs: 80 * M }]);
  });

  it('category / "schedule after" windows bound the gap', () => {
    const i = input({ tasks: [task('T', 120, { allowedWindows: [{ start: t('10:00'), end: t('10:45') }, { start: t('10:00', TUE), end: t('12:00', TUE) }] })] });
    expect(layout(schedule(on(i)).blocks, 'T')).toEqual(['Mon 10:00–10:45', 'Tue 10:00–10:37½', 'Tue 10:40–11:17½']);
  });

  it('habits are never shortened', () => {
    const habit: Habit = {
      id: 'H', title: 'H', priority: 1, chunkMs: 60 * M, perPeriod: 1,
      periods: [{ start: t('08:00'), end: t('23:59') }], allowedWindows: [{ start: t('00:00'), end: t('23:59') }],
    };
    const i = input({ workingWindows: [hours(MON)], horizon: { start: t('08:00'), end: t('23:59') }, fixedEvents: meetings(['00:00', '09:00'], ['09:45', '23:59']), habits: [habit] });
    expect(schedule(on(i))).toEqual(schedule(i));
    expect(schedule(on(i)).unscheduled).toMatchObject([{ sourceId: 'H', remainingMs: 60 * M }]);
  });
});

describe('fill short gaps: the gap that starts now (protectNowGap = Require Start to track)', () => {
  const now = t('10:02');
  const i = input({
    workingWindows: [{ start: now, end: t('17:00') }, hours(TUE)],
    horizon: { start: now, end: t('23:59', TUE) },
    fixedEvents: meetings(['10:47', '11:30'], ['12:15', '17:00']),
    tasks: [task('T', 120)],
  });

  it('protected (manual tracking): the slot starting at now takes only full pieces; later gaps may still be shortened', () => {
    // 11:30–12:15 is shortened (45, leaving 75 = 37½ + 37½). A 37½ piece would fit the now-gap in
    // full, but after a shortening the pieces only go later in time, so the gap that starts now
    // never takes the smaller pieces of a re-split rest (the "leak" the first spec accepted).
    expect(layout(schedule({ ...on(i), protectNowGap: true }).blocks, 'T')).toEqual(['Mon 11:30–12:15', 'Tue 09:00–09:37½', 'Tue 09:40–10:17½']);
  });

  it('a full piece still goes into the protected now-gap', () => {
    const fits = { ...i, fixedEvents: meetings(['11:10', '17:00']) };
    expect(layout(schedule({ ...on(fits), protectNowGap: true }).blocks, 'T')).toEqual(['Mon 10:05–11:05', 'Tue 09:00–10:00']);
  });

  it('unprotected (automatic tracking): the now-gap takes a shortened piece like any other gap', () => {
    expect(layout(schedule({ ...on(i), protectNowGap: false }).blocks, 'T')).toEqual(['Mon 10:05–10:45', 'Mon 11:30–12:10', 'Tue 09:00–09:40']);
  });

  it('protected: a gap whose start depends on an un-started piece in the now-gap is protected too (it slides with it)', () => {
    // Manual tracking, now 09:00. A (P1) takes 09:00–10:00 and slides with every poll, so the gap
    // behind it (10:00–10:40, before a meeting) starts wherever A ends: a shortened piece of B
    // there would shrink every poll (10:00–10:40, 10:05–10:40, …) and finally be deleted.
    const n9 = t('09:00');
    const slide = input({
      workingWindows: [hours(MON), hours(TUE)],
      horizon: { start: n9, end: t('23:59', TUE) },
      fixedEvents: meetings(['10:40', '17:00']),
      tasks: [task('A', 60, { priority: 1 }), task('B', 120, { priority: 2, minChunkMs: 15 * M })],
    });
    const manual = schedule({ ...on(slide), protectNowGap: true });
    expect(layout(manual.blocks, 'A')).toEqual(['Mon 09:00–10:00']);
    expect(layout(manual.blocks, 'B')).toEqual(['Tue 09:00–10:00', 'Tue 10:00–11:00']);
    // Automatic tracking is unchanged: A begins within 5 minutes and is then frozen, so the gap is stable.
    expect(layout(schedule({ ...on(slide), protectNowGap: false }).blocks, 'B')).toEqual(['Mon 10:00–10:40', 'Tue 09:00–09:40', 'Tue 09:40–10:20']);
    // A gap after a FIXED item (here a meeting ending at 10:00) is not behind anything sliding.
    const fixed = { ...slide, fixedEvents: meetings(['09:00', '10:00'], ['10:40', '17:00']), tasks: [task('B', 120, { minChunkMs: 15 * M })] };
    expect(layout(schedule({ ...on(fixed), protectNowGap: true }).blocks, 'B')).toEqual(['Mon 10:00–10:40', 'Tue 09:00–09:40', 'Tue 09:40–10:20']);
  });

  it('protected: the same holds behind the task\'s OWN sliding piece', () => {
    const n9 = t('09:00');
    const i = input({
      workingWindows: [hours(MON), hours(TUE)],
      horizon: { start: n9, end: t('23:59', TUE) },
      fixedEvents: meetings(['10:40', '17:00']),
      tasks: [task('B', 120, { minChunkMs: 15 * M })],
    });
    expect(layout(schedule({ ...on(i), protectNowGap: true }).blocks, 'B')).toEqual(['Mon 09:00–10:00', 'Tue 09:00–10:00']);
    expect(layout(schedule({ ...on(i), protectNowGap: false }).blocks, 'B')).toEqual(['Mon 09:00–10:00', 'Mon 10:00–10:40', 'Tue 09:00–09:20']);
  });

  it('protected: a habit right behind a sliding piece slides too, so the gap behind the habit is protected', () => {
    const n9 = t('09:00');
    const habit: Habit = {
      id: 'H', title: 'H', priority: 2, chunkMs: 30 * M, perPeriod: 1,
      periods: [{ start: n9, end: t('23:59') }], allowedWindows: [{ start: t('00:00'), end: t('23:59') }],
      preferredWindows: [{ start: t('10:00'), end: t('10:30') }],
    };
    const i = input({
      workingWindows: [hours(MON), hours(TUE)],
      horizon: { start: n9, end: t('23:59', TUE) },
      fixedEvents: meetings(['11:10', '17:00']),
      habits: [habit],
      tasks: [task('A', 60, { priority: 1 }), task('B', 120, { priority: 3, minChunkMs: 15 * M })],
    });
    // A (P1) takes 09:00–10:00 and slides; the habit (P2) goes right behind it, 10:00–10:30, and is
    // pushed along when A slides — so 10:30–11:10 (before the meeting) is behind a sliding chain.
    const r = schedule({ ...on(i), protectNowGap: true });
    expect(layout(r.blocks, 'A')).toEqual(['Mon 09:00–10:00']);
    expect(layout(r.blocks, 'H')).toEqual(['Mon 10:00–10:30']);
    expect(layout(r.blocks, 'B').some((x) => x.startsWith('Mon'))).toBe(false);
    // Unprotected (automatic), B's shortened piece takes it.
    expect(layout(schedule({ ...on(i), protectNowGap: false }).blocks, 'B')[0]).toBe('Mon 10:30–11:10');
  });

  it('protected: a higher-priority item placed BEFORE the sliding piece is not pushed by it, so the gap behind it stays usable', () => {
    // The habit (P1, preferred) claims 10:00–10:30 first; A (P1 task, placed after it) takes
    // 09:00–10:00. Next poll A no longer fits before the habit and jumps — the habit stays, and
    // so does the gap behind it (10:30–11:10).
    const n9 = t('09:00');
    const habit: Habit = {
      id: 'H', title: 'H', priority: 1, chunkMs: 30 * M, perPeriod: 1,
      periods: [{ start: n9, end: t('23:59') }], allowedWindows: [{ start: t('00:00'), end: t('23:59') }],
      preferredWindows: [{ start: t('10:00'), end: t('10:30') }],
    };
    const i = input({
      workingWindows: [hours(MON), hours(TUE)],
      horizon: { start: n9, end: t('23:59', TUE) },
      fixedEvents: meetings(['11:10', '17:00']),
      habits: [habit],
      tasks: [task('A', 60, { priority: 1 }), task('B', 120, { priority: 2, minChunkMs: 15 * M })],
    });
    expect(layout(schedule({ ...on(i), protectNowGap: true }).blocks, 'B')[0]).toBe('Mon 10:30–11:10');
  });

  it('protected, off-grid clock: a piece that starts at the next 5-minute mark after now still joins the sliding chain', () => {
    // The reviewer's layout at now = 09:02:17, polled every 5 minutes for 30 minutes. A sits at
    // ceil5(now) = 09:05 (after now itself), so the chain must compare starts with the frontier
    // rounded up to the grid — otherwise A is not "at now", the gap behind it is not protected,
    // and B's shortened piece there shrinks at every poll.
    const layoutAt = (now: number) => schedule({
      ...on(input({
        workingWindows: [{ start: now, end: t('17:00') }, hours(TUE)],
        horizon: { start: now, end: t('23:59', TUE) },
        fixedEvents: meetings(['10:40', '17:00']),
        tasks: [task('A', 60, { priority: 1 }), task('B', 120, { priority: 2, minChunkMs: 15 * M })],
      })),
      protectNowGap: true,
    }).blocks;
    const first = t('09:02') + 17_000;
    const bAt = (now: number) => JSON.stringify(layoutAt(now).filter((b) => b.sourceId === 'B'));
    let changes = 0;
    for (let now = first + 5 * M; now <= first + 30 * M; now += 5 * M) if (bAt(now) !== bAt(now - 5 * M)) changes++;
    expect(changes).toBe(0);
    expect(layout(layoutAt(first), 'A')).toEqual(['Mon 09:05–10:05']);
    expect(layout(layoutAt(first), 'B')).toEqual(['Tue 09:00–10:00', 'Tue 10:00–11:00']);
  });

  it('protected: a habit placed at now does NOT extend the chain (it begins within 5 minutes and is then frozen), so the gap behind it still takes a shortened piece', () => {
    const n9 = t('09:00');
    const habit: Habit = {
      id: 'H', title: 'H', priority: 1, chunkMs: 30 * M, perPeriod: 1,
      periods: [{ start: n9, end: t('23:59') }], allowedWindows: [{ start: t('00:00'), end: t('23:59') }],
      preferredWindows: [{ start: t('09:00'), end: t('09:30') }],
    };
    const i = input({
      workingWindows: [hours(MON), hours(TUE)],
      horizon: { start: n9, end: t('23:59', TUE) },
      fixedEvents: meetings(['10:10', '17:00']),
      habits: [habit],
      tasks: [task('B', 120, { priority: 2, minChunkMs: 15 * M })],
    });
    const r = schedule({ ...on(i), protectNowGap: true });
    expect(layout(r.blocks, 'H')).toEqual(['Mon 09:00–09:30']);
    expect(layout(r.blocks, 'B')[0]).toBe('Mon 09:30–10:10');
  });

  it('protectNowGap without fillShortGaps changes nothing', () => {
    expect(schedule({ ...i, protectNowGap: true })).toEqual(schedule(i));
  });
});

describe('fill short gaps: keys', () => {
  it('pieces are numbered in placement order from firstChunkIndex', () => {
    const i = input({ fixedEvents: meetings(['09:45', '10:30'], ['11:15', '12:00']), tasks: [task('T', 60, { firstChunkIndex: 3 })] });
    expect(schedule(on(i)).blocks.map((b) => b.id)).toEqual(['task:T:3', 'task:T:4']);
  });

  it('skipChunkIndexes: piece ids never take a reserved index, whatever the piece count', () => {
    // Three 30-min gaps: 30 + 30 + 30 on Monday, the last 30 on Tuesday — four pieces where the
    // plain split makes two.
    const i = input({ fixedEvents: meetings(['09:30', '10:00'], ['10:30', '11:00'], ['11:30', '17:00']), tasks: [task('T', 120, { firstChunkIndex: 1, skipChunkIndexes: [2, 4, 0] })] });
    const ids = schedule(on(i)).blocks.map((b) => b.id);
    expect(layout(schedule(on(i)).blocks, 'T')).toEqual(['Mon 09:00–09:30', 'Mon 10:00–10:30', 'Mon 11:00–11:30', 'Tue 09:00–09:30']);
    expect(ids).toHaveLength(4);
    expect(ids).toEqual(['task:T:1', 'task:T:3', 'task:T:5', 'task:T:6']);
  });

  it('without skipChunkIndexes, numbering is unchanged (flag off too)', () => {
    const i = input({ tasks: [task('T', 120, { firstChunkIndex: 2 })] });
    expect(schedule(i).blocks.map((b) => b.id)).toEqual(['task:T:2', 'task:T:3']);
    expect(schedule({ ...i, tasks: [{ ...i.tasks[0]!, skipChunkIndexes: [] }] })).toEqual(schedule(i));
  });
});

// ---------------------------------------------------------------------------------------------
// Properties over seeded random days (deterministic: a fixed LCG, no clock).

function rng(seed: number) {
  let s = seed;
  const next = () => (s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const pick = <T,>(a: readonly T[]): T => a[Math.floor(next() * a.length)]!;
  return { next, pick };
}

const CHUNKS = [[30, 60], [45, 60], [30, 120], [15, 45], [25, 50], [60, 60]] as const;

/** A random two-day input: meetings, 1–4 tasks (some with windows, deadlines, firstChunkIndex), pins, a habit. */
function randomInput(seed: number): ScheduleInput {
  const { next, pick } = rng(seed);
  const fixedEvents: FixedEvent[] = [];
  for (const day of [MON, TUE]) {
    let cur = t('09:00', day) + pick([0, 5, 10, 15, 25, 30, 45]) * M + pick([0, 0, 0, 7]) * M;
    while (cur < t('17:00', day)) {
      const len = pick([15, 20, 30, 45, 60]) * M;
      if (next() < 0.6) fixedEvents.push({ id: `m${fixedEvents.length}`, start: cur, end: cur + len });
      cur += len + pick([20, 35, 40, 45, 50, 55, 70, 90]) * M;
    }
  }
  const now = t('08:00') + pick([0, 0, 137_000, 75 * M + 61_000, 130 * M + 222_000]);
  const tasks: FlexibleTask[] = Array.from({ length: 1 + Math.floor(next() * 4) }, (_, j) => {
    const [min, max] = pick(CHUNKS);
    const d = pick([20, 45, 60, 90, 120, 130, 150, 180, 240]) * M;
    const unsplit = next() < 0.1;
    return {
      id: `T${j}`, title: `T${j}`, priority: 1 + Math.floor(next() * 3), sortOrder: Math.floor(next() * 3), durationMs: d,
      dueBy: pick([t('12:00'), t('17:00'), t('17:00', TUE), t('23:59', TUE)]),
      minChunkMs: unsplit ? d : min * M, maxChunkMs: unsplit ? d : max * M,
      ...(next() < 0.2 ? { allowedWindows: [{ start: t('10:00'), end: t('15:00') }, { start: t('13:00', TUE), end: t('17:00', TUE) }] } : {}),
      ...(next() < 0.2 ? { firstChunkIndex: 1 + Math.floor(next() * 3) } : {}),
    };
  });
  const pinnedBlocks: ScheduledBlock[] = next() < 0.3
    ? [{ id: 'pin', sourceType: 'task', sourceId: 'T0', title: 'T0', start: t('14:00', TUE), end: t('14:30', TUE) }] : [];
  const habits: Habit[] = next() < 0.4
    ? [{
      id: 'H', title: 'H', priority: 2, chunkMs: pick([15, 30]) * M, perPeriod: 2,
      periods: [{ start: now, end: t('23:59', TUE) }],
      allowedWindows: [{ start: t('00:00'), end: t('23:59') }, { start: t('00:00', TUE), end: t('23:59', TUE) }],
      ...(next() < 0.5 ? { preferredWindows: [{ start: t('12:00'), end: t('13:00') }, { start: t('12:00', TUE), end: t('13:00', TUE) }] } : {}),
    }] : [];
  return {
    workingWindows: [{ start: Math.max(now, t('09:00')), end: t('17:00') }, hours(TUE)],
    horizon: { start: now, end: t('23:59', TUE) },
    fixedEvents, pinnedBlocks, tasks, habits,
    blockBufferMs: pick([0, 0, 5, 10, 15]) * M,
  };
}

describe('fill short gaps: properties over 1,500 random days', () => {
  const seeds = Array.from({ length: 1500 }, (_, k) => 1000 + k);

  it('off is untouched: absent, false, and protectNowGap alone all give the same output', () => {
    for (const seed of seeds) {
      const i = randomInput(seed);
      const base = JSON.stringify(schedule(i));
      expect(JSON.stringify(schedule({ ...i, fillShortGaps: false }))).toBe(base);
      expect(JSON.stringify(schedule({ ...i, fillShortGaps: false, protectNowGap: true }))).toBe(base);
    }
  }, 60_000);

  it('on: pieces stay within [min, max] (the whole remainder below min, or "min wins", is one piece as today), nothing is lost, nothing overlaps, the buffer holds, deadlines and windows are kept', () => {
    let changed = 0;
    for (const seed of seeds) {
      for (const protectNowGap of [false, true]) {
        const i = randomInput(seed);
        const r = schedule({ ...i, fillShortGaps: true, protectNowGap });
        const gap = i.blockBufferMs ?? 0;
        if (JSON.stringify(r) !== JSON.stringify(schedule(i))) changed++;
        for (const tk of i.tasks) {
          const mine = r.blocks.filter((b) => b.sourceType === 'task' && b.sourceId === tk.id && b.id !== 'pin');
          const lengths = mine.map((b) => b.end - b.start);
          const unplaced = r.unscheduled.find((u) => u.sourceId === tk.id)?.remainingMs ?? 0;
          expect(lengths.reduce((a, b) => a + b, 0) + unplaced, `seed ${seed}`).toBe(tk.durationMs);
          const shrinkable = tk.durationMs >= tk.minChunkMs && isCuttable(tk.durationMs, tk.minChunkMs, tk.maxChunkMs);
          if (shrinkable) {
            for (const len of lengths) {
              expect(len, `seed ${seed}`).toBeGreaterThanOrEqual(tk.minChunkMs);
              expect(len, `seed ${seed}`).toBeLessThanOrEqual(tk.maxChunkMs);
            }
          } else {
            // Never shortened: the same pieces as the plain split.
            expect([...lengths].sort(), `seed ${seed}`).toEqual(
              splitDuration(tk.durationMs, tk.maxChunkMs, tk.minChunkMs).slice(0, lengths.length).sort(),
            );
          }
          // Pieces run in key order: the rest after the earliest piece is what a fresh plan of that
          // rest would give, so a piece beginning (or Started) changes nothing.
          const byKey = [...mine].sort((a, b) => Number(a.id.split(':')[2]) - Number(b.id.split(':')[2]));
          for (let k = 1; k < byKey.length; k++) expect(byKey[k]!.start, `seed ${seed} key order`).toBeGreaterThan(byKey[k - 1]!.start);
          for (const b of mine) {
            expect(b.end, `seed ${seed}`).toBeLessThanOrEqual(tk.dueBy);
            const inside = (ws: Interval[]) => ws.some((w) => b.start >= w.start && b.end <= w.end);
            expect(inside(i.workingWindows), `seed ${seed}`).toBe(true);
            if (tk.allowedWindows) expect(inside(tk.allowedWindows), `seed ${seed}`).toBe(true);
            expect(b.start, `seed ${seed}`).toBeGreaterThanOrEqual(i.horizon!.start);
          }
        }
        for (const b of r.blocks.filter((x) => x.id !== 'pin')) { // the pin is input, drawn anywhere
          for (const e of i.fixedEvents) expect(b.start < e.end && e.start < b.end, `seed ${seed} ${b.id} vs ${e.id}`).toBe(false);
        }
        const work = [...r.blocks].sort((a, b) => a.start - b.start);
        for (let k = 1; k < work.length; k++) {
          expect(work[k]!.start - work[k - 1]!.end, `seed ${seed}`).toBeGreaterThanOrEqual(gap);
        }
      }
    }
    // Not vacuous: plenty of these days actually have short gaps filled.
    expect(changed).toBeGreaterThan(600);
  }, 60_000);

  it('on but nothing shortened → identical to off: every difference shows a piece the plain split would not make', () => {
    for (const seed of seeds) {
      const i = randomInput(seed);
      const off = schedule(i);
      const r = schedule({ ...i, fillShortGaps: true });
      if (JSON.stringify(r) === JSON.stringify(off)) continue;
      const differs = i.tasks.some((tk) => {
        const plain = new Set(splitDuration(tk.durationMs, tk.maxChunkMs, tk.minChunkMs));
        return r.blocks.some((b) => b.sourceId === tk.id && b.sourceType === 'task' && !plain.has(b.end - b.start));
      });
      expect(differs, `seed ${seed}`).toBe(true);
    }
  }, 60_000);
});

/**
 * Automatic tracking emulated at engine level (core's rules: a piece whose start has passed is
 * frozen — busy with ±buffer and counted while it runs, spent once it ends, its trailing buffer
 * kept busy — and the rest is numbered after the highest frozen key), replanned every 5 minutes
 * on an off-grid clock. The hard acceptance criterion: with the setting on, neither an idle poll
 * nor a piece beginning changes any planned piece (0 calendar writes).
 */
describe('fill short gaps: a polled day makes no calendar writes (automatic tracking emulated)', () => {
  type Row = { task: string; idx: number; start: number; end: number };

  function polledDay(seed: number, fill: boolean, rolling = false) {
    const { next, pick } = rng(seed);
    const fixed: FixedEvent[] = [];
    for (const day of [MON, TUE]) {
      let cur = t('09:00', day) + pick([0, 10, 15, 25, 30, 45]) * M;
      while (cur < t('17:00', day)) {
        const len = pick([15, 20, 30, 45, 60]) * M;
        if (next() < 0.6) fixed.push({ id: `m${fixed.length}`, start: cur, end: cur + len });
        cur += len + pick([20, 35, 40, 45, 50, 55, 70, 90]) * M;
      }
    }
    const [min, max] = pick(CHUNKS.slice(0, 5));
    const specs = Array.from({ length: 1 + Math.floor(next() * 2) }, (_, j) => ({
      id: `T${j}`, d: (rolling ? pick([600, 720, 900]) : pick([45, 60, 90, 120, 150, 180, 240])) * M, prio: 1 + Math.floor(next() * 3),
    }));
    const gap = pick([0, 5, 10, 15]) * M;
    const offset = pick([137_000, 61_000, 0, 222_000]);

    let rows: Row[] = [];
    let writes = 0;
    let resizes = 0;
    let shortened = false;
    for (let now = t('08:00') + offset, first = true; now <= t('17:30'); now += 5 * M, first = false) {
      const frozen = rows.filter((r) => r.start <= now);
      const running = frozen.filter((r) => r.end > now);
      const tails = gap > 0
        ? frozen.filter((r) => r.end <= now && now < r.end + gap).map((r, k) => ({ id: `tail${k}`, start: r.end, end: r.end + gap }))
        : [];
      const firstIdx = new Map<string, number>();
      const tasks: FlexibleTask[] = [];
      for (const s of specs) {
        const mine = frozen.filter((r) => r.task === s.id);
        const left = s.d - mine.reduce((a, r) => a + r.end - r.start, 0);
        firstIdx.set(s.id, mine.length ? Math.max(...mine.map((r) => r.idx)) + 1 : 0);
        // Rolling: the horizon is [now, now + 1 day], and an undated task's deadline is its end (core's fallback).
        const dueBy = rolling ? now + 24 * 60 * M : t('23:59', TUE);
        if (left > 0) tasks.push({ id: s.id, title: s.id, priority: s.prio, durationMs: left, dueBy, minChunkMs: min * M, maxChunkMs: max * M });
      }
      const pinned: ScheduledBlock[] = running.map((r) => ({ id: `task:${r.task}:${r.idx}`, sourceType: 'task', sourceId: r.task, title: r.task, start: r.start, end: r.end }));
      const end = rolling ? now + 24 * 60 * M : t('23:59', TUE);
      const res = schedule({
        workingWindows: [{ start: Math.max(t('09:00'), now), end: t('17:00') }, { start: t('09:00', TUE), end: Math.min(t('17:00', TUE), end) }]
          .filter((w) => w.end > w.start),
        horizon: { start: now, end },
        fixedEvents: [...fixed, ...tails], pinnedBlocks: pinned, tasks, habits: [], blockBufferMs: gap,
        ...(fill ? { fillShortGaps: true } : {}),
      });
      const pins = new Set(pinned);
      const desired: Row[] = res.blocks.filter((b) => !pins.has(b)).map((b) => ({
        task: b.sourceId, idx: Number(b.id.split(':')[2]) + firstIdx.get(b.sourceId)!, start: b.start, end: b.end,
      }));
      if (first) {
        const plain = specs.map((s) => splitDuration(s.d, max * M, min * M));
        shortened = desired.some((d) => !plain.some((p) => p.includes(d.end - d.start)));
      } else {
        const live = rows.filter((r) => r.start > now);
        for (const d of desired) {
          const o = live.find((x) => x.task === d.task && x.idx === d.idx);
          if (!o || o.start !== d.start || o.end !== d.end) writes++;
          if (o && o.start === d.start && o.end !== d.end) resizes++;
        }
        for (const o of live) if (!desired.some((d) => d.task === o.task && d.idx === o.idx)) writes++;
      }
      rows = [...frozen, ...desired];
    }
    return { writes, resizes, shortened };
  }

  it('120 random days, off and on: 0 writes, hand-overs of shortened pieces included', () => {
    let withShortened = 0;
    for (let k = 0; k < 120; k++) {
      expect(polledDay(500 + k, false).writes, `off seed ${500 + k}`).toBe(0);
      const r = polledDay(500 + k, true);
      expect(r.writes, `on seed ${500 + k}`).toBe(0);
      if (r.shortened) withShortened++;
    }
    expect(withShortened).toBeGreaterThan(20);
  }, 60_000);

  it('a backlog that reaches the end of a rolling horizon: no piece is resized at every poll (no shortened piece into a slot the horizon end bounds)', () => {
    // A 1-day horizon ending inside Tuesday's working hours, tasks too big to fit: the last piece
    // would be shortened into [09:00, horizon end), a slot that grows with every poll.
    // As the horizon end advances, work that did not fit before gets planned: those inserts are
    // inherent (both modes). What must not happen is a piece resized in place at every poll.
    for (let k = 0; k < 40; k++) {
      expect(polledDay(800 + k, false, true).resizes, `off seed ${800 + k}`).toBe(0);
      expect(polledDay(800 + k, true, true).resizes, `on seed ${800 + k}`).toBe(0);
    }
  }, 60_000);
});
