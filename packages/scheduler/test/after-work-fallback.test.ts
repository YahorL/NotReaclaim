/**
 * "After work" (owner decisions 2026-12-06/07): below its preferred window and working hours, a habit
 * no longer takes the whole day's earliest free minute (midnight on every day but today). With
 * `ScheduleInput.workDays` it goes to the first free time after one of that day's working blocks (one
 * buffer after it; from the usual start on a day without hours), and when all of those are full,
 * right before the first block, as late as possible — never before 06:00. A row after work is
 * settled; a row before it moves into it once. See
 * docs/superpowers/specs/2026-12-06-after-work-fallback-design.md.
 */
import { describe, it, expect } from 'vitest';
import { schedule } from '../src/schedule.js';
import { scheduleHabit } from '../src/items.js';
import { placeItemLatest } from '../src/placement.js';
import type { FixedEvent, Habit, Interval, ScheduleInput, WorkDay } from '../src/types.js';

const M = 60_000;
const t = (hm: string, day: string) => Date.parse(`2026-12-${day}T${hm}:00.000Z`); // 07 = Monday
const next = (d: string) => String(Number(d) + 1).padStart(2, '0');
const week = ['07', '08', '09', '10', '11', '12', '13']; // Mon … Sun
const weekdays = week.slice(0, 5);
const dayWindow = (d: string): Interval => ({ start: t('00:00', d), end: t('00:00', next(d)) });
/** One day's `WorkDay`: its working blocks, the 06:00 floor, the usual start (09:00) for a day without. */
const workDay = (d: string, blocks: [string, string][] = [], usual = '09:00'): WorkDay => ({
  start: t('00:00', d), end: t('00:00', next(d)), floor: t('06:00', d),
  work: blocks.map(([a, b]) => ({ start: t(a, d), end: b === '24:00' ? t('00:00', next(d)) : t(b, d) })), usualStart: t(usual, d),
});
/** Mon–Fri 09:00–17:00; Saturday and Sunday without working hours, the usual start 09:00. */
const WORK: WorkDay[] = week.map((d) => workDay(d, weekdays.includes(d) ? [['09:00', '17:00']] : []));

const habit = (over: Partial<Habit> = {}): Habit => ({
  id: 'H', title: 'H', priority: 1, chunkMs: 30 * M, perPeriod: 1,
  periods: [{ start: t('08:00', '07'), end: t('00:00', '14') }],
  allowedWindows: week.map(dayWindow),
  ...over,
});
const input = (habits: Habit[], fixedEvents: FixedEvent[] = [], over: Partial<ScheduleInput> = {}): ScheduleInput => {
  const now = over.horizon?.start ?? t('08:00', '07');
  return {
    workingWindows: weekdays.map((d) => ({ start: Math.max(t('09:00', d), now), end: t('17:00', d) })).filter((w) => w.end > w.start),
    horizon: { start: now, end: t('00:00', '14') },
    fixedEvents, pinnedBlocks: [], tasks: [], habits, blockBufferMs: 10 * M, workDays: WORK,
    ...over,
  };
};
const ev = (id: string, a: string, b: string, d: string): FixedEvent => ({ id, start: t(a, d), end: t(b, d) });
const booked = (days: string[], a = '09:00', b = '17:00') => days.map((d) => ev(`w${d}`, a, b, d));
const placed = (i: ScheduleInput) => schedule(i).blocks.map((b) => new Date(b.start).toISOString().slice(8, 16));
const slot = (hm: string, d: string, len = 30): Interval => ({ start: t(hm, d), end: t(hm, d) + len * M });

describe('placeItemLatest', () => {
  const W = { start: t('00:00', '07'), end: t('09:00', '07') };

  it('takes the latest free slot of the first window that has one, ending at its end', () => {
    const res = placeItemLatest([W], 30 * M, Infinity, [W]);
    expect(res.placements).toEqual([{ start: t('08:30', '07'), end: t('09:00', '07') }]);
  });

  it('moves the start DOWN to the 5-minute grid when the chunk still fits', () => {
    const free = [{ start: t('06:00', '07'), end: t('08:47', '07') }];
    expect(placeItemLatest(free, 30 * M, Infinity, [W]).placements[0]).toEqual({ start: t('08:15', '07'), end: t('08:45', '07') });
  });

  it('keeps an exact fit at its raw start rather than skipping it', () => {
    const free = [{ start: t('08:13', '07'), end: t('08:43', '07') }];
    expect(placeItemLatest(free, 30 * M, Infinity, [W]).placements[0]).toEqual({ start: t('08:13', '07'), end: t('08:43', '07') });
  });

  it('never ends after the deadline', () => {
    expect(placeItemLatest([W], 30 * M, t('06:00', '07'), [W]).placements[0]).toEqual({ start: t('05:30', '07'), end: t('06:00', '07') });
  });

  it('tries the windows in the order given (earliest day first), latest slot within it', () => {
    const tue = { start: t('00:00', '08'), end: t('09:00', '08') };
    const free = [{ start: t('00:00', '07'), end: t('02:00', '07') }, tue];
    expect(placeItemLatest(free, 30 * M, Infinity, [W, tue]).placements[0]).toEqual({ start: t('01:30', '07'), end: t('02:00', '07') });
  });

  it('reserves the buffer on both sides; nothing fits → unplaced', () => {
    const res = placeItemLatest([W], 30 * M, Infinity, [W], 10 * M);
    expect(res.free).toEqual([{ start: t('00:00', '07'), end: t('08:20', '07') }]);
    expect(placeItemLatest([{ start: t('08:00', '07'), end: t('08:20', '07') }], 30 * M, Infinity, [W])).toMatchObject({ placements: [], unplaced: [30 * M] });
  });
});

describe('fresh placement below working hours', () => {
  it('without work days: the old whole-day fallback, earliest free minute (back-compat)', () => {
    expect(placed(input([habit({ perPeriod: 7 })], booked(weekdays), { workDays: undefined })))
      .toEqual(['07T08:00', '08T00:00', '09T00:00', '10T00:00', '11T00:00', '12T00:00', '13T00:00']);
  });

  it('working hours booked: one buffer after the working day on weekdays, the usual start (09:00) on the weekend', () => {
    expect(placed(input([habit({ perPeriod: 7 })], booked(weekdays))))
      .toEqual(['07T17:10', '08T17:10', '09T17:10', '10T17:10', '11T17:10', '12T09:00', '13T09:00']);
  });

  it('buffer 0: right at the end of the working day', () => {
    expect(placed(input([habit()], booked(weekdays), { blockBufferMs: 0 }))).toEqual(['07T17:00']);
  });

  it('the band starts a buffer after the working day, so the occurrence\'s buffer never reaches into working hours', () => {
    // 16:45–17:00 is free but too short for the 30-minute habit: it goes after work, leaving it free.
    const res = scheduleHabit(
      [{ start: t('08:00', '07'), end: t('09:00', '07') }, { start: t('16:45', '07'), end: t('00:00', '08') }],
      habit({ periods: [{ start: t('08:00', '07'), end: t('00:00', '08') }], allowedWindows: [dayWindow('07')] }),
      10 * M, [{ start: t('09:00', '07'), end: t('17:00', '07') }], WORK,
    );
    expect(res.blocks.map((b) => b.start)).toEqual([t('17:10', '07')]);
    expect(res.free).toContainEqual({ start: t('16:45', '07'), end: t('17:00', '07') });
  });

  it('every evening full: right before the working day, as late as possible (one buffer before it)', () => {
    const evenings = week.map((d) => ev(`e${d}`, weekdays.includes(d) ? '17:00' : '09:00', '23:59', d))
      .map((e) => ({ ...e, end: e.end + M }));
    expect(placed(input([habit()], [...booked(weekdays), ...evenings]))).toEqual(['07T08:20']);
  });

  it('today after work: the next 5-minute mark, as before', () => {
    const now = t('20:02', '07');
    expect(placed(input([habit({ periods: [{ start: now, end: t('00:00', '14') }] })], booked(weekdays), { horizon: { start: now, end: t('00:00', '14') } })))
      .toEqual(['07T20:05']);
  });

  it('today before work with the day booked: after work, not now', () => {
    const now = t('06:00', '07');
    expect(placed(input([habit({ periods: [{ start: now, end: t('00:00', '14') }] })], booked(weekdays), { horizon: { start: now, end: t('00:00', '14') } })))
      .toEqual(['07T17:10']);
  });

  it('a habit with a preferred time uses the same rule when its window and the hours are booked', () => {
    const h = habit({ preferredWindows: week.map((d) => ({ start: t('07:00', d), end: t('08:00', d) })) });
    const windows = week.map((d) => ev(`p${d}`, '07:00', '08:00', d));
    expect(placed(input([h], [...booked(weekdays), ...windows]))).toEqual(['07T17:10']);
  });

  it('several habits queue after work, each a buffer after the last', () => {
    const hs = ['A', 'B', 'C'].map((id) => habit({ id, title: id, allowedWindows: [dayWindow('08')] }));
    expect(placed(input(hs, booked(weekdays)))).toEqual(['08T17:10', '08T17:50', '08T18:30']);
  });

  it('a day with no work day given keeps the whole day as its band', () => {
    expect(placed(input([habit({ allowedWindows: [dayWindow('08')] })], booked(weekdays), { workDays: WORK.filter((w) => w.start < t('00:00', '08')) })))
      .toEqual(['08T00:00']);
  });

  it('an uncapped habit (no day windows) keeps the old earliest-fit', () => {
    expect(placed(input([habit({ allowedWindows: undefined })], booked(weekdays)))).toEqual(['07T08:00']);
  });
});

describe('re-judge: a row before its day\'s after-work band moves into it once, on its own day', () => {
  it('a 00:30 row with the working day booked moves to 17:10 the same day, keeping its key', () => {
    const before = schedule(input([habit({ existingSlots: [slot('00:30', '09')] })], booked(weekdays)));
    expect(before.blocks.map((b) => [b.id, new Date(b.start).toISOString().slice(8, 16)])).toEqual([[`habit:H:${t('00:00', '09')}`, '09T17:10']]);
  });

  it('…and when that band has no room, to the latest slot before work that day — never kept before 06:00 (no hop to another day)', () => {
    const wedEvening = ev('e', '17:00', '23:59', '09');
    const res = schedule(input([habit({ existingSlots: [slot('00:30', '09')] })], [...booked(weekdays), { ...wedEvening, end: wedEvening.end + M }]));
    expect(res.blocks.map((b) => [b.id, new Date(b.start).toISOString().slice(8, 16)])).toEqual([[`habit:H:${t('00:00', '09')}`, '09T08:20']]);
  });

  it('a 06:30 row before work (placed while every evening was full) is kept: the floor only forbids earlier', () => {
    const wedEvening = ev('e', '17:00', '23:59', '09');
    expect(placed(input([habit({ existingSlots: [slot('06:30', '09')] })], [...booked(weekdays), { ...wedEvening, end: wedEvening.end + M }])))
      .toEqual(['09T06:30']);
  });

  it('an 08:20 row before work (placed while that evening was full) moves after work once the evening has room, keeping its key', () => {
    const res = schedule(input([habit({ existingSlots: [slot('08:20', '09')] })], booked(weekdays)));
    expect(res.blocks.map((b) => [b.id, new Date(b.start).toISOString().slice(8, 16)])).toEqual([[`habit:H:${t('00:00', '09')}`, '09T17:10']]);
  });

  it('a weekend-only habit\'s 00:00 row moves to the usual start of the working day', () => {
    const h = habit({ allowedWindows: ['12', '13'].map(dayWindow), existingSlots: [slot('00:00', '13')] });
    expect(placed(input([h]))).toEqual(['13T09:00']);
  });

  it('adjacent open days are judged day by day: Thursday\'s band never runs past midnight into Friday (the seed-15 fixed-point failure)', () => {
    // Thursday and Friday are both open, so the habit's bound holds them as ONE merged interval.
    // Thursday's evening is full; Friday's band has room after a 17:15–19:15 meeting. The occurrence
    // belongs in Friday's band — not at Friday 00:15 as "Thursday's band", which the next run
    // re-judged as Friday's morning and moved to 19:55.
    const h = habit({ allowedWindows: ['10', '11'].map(dayWindow) });
    const events = [...booked(weekdays), { ...ev('thu', '17:00', '23:59', '10'), end: t('00:05', '11') }, ev('fri', '17:15', '19:15', '11')];
    const first = schedule(input([h], events)).blocks;
    expect(first.map((b) => new Date(b.start).toISOString().slice(8, 16))).toEqual(['11T19:15']);
    const again = schedule(input([habit({ ...h, existingSlots: first.map((b) => ({ start: b.start, end: b.end })) })], events)).blocks;
    expect(again).toEqual(first);
  });

  it('a row placed before work while every evening was full is kept as is at the next run (a fixed point)', () => {
    const evenings = week.map((d) => ev(`e${d}`, weekdays.includes(d) ? '17:00' : '09:00', '23:59', d)).map((e) => ({ ...e, end: e.end + M }));
    const events = [...booked(weekdays), ...evenings];
    const first = schedule(input([habit()], events)).blocks;
    const again = schedule(input([habit({ existingSlots: first.map((b) => ({ start: b.start, end: b.end })) })], events)).blocks;
    expect(again).toEqual(first);
  });
});

describe('settle: a row in the after-work band stays there', () => {
  it('working hours free up: it stays after work (no move into them)', () => {
    expect(placed(input([habit({ existingSlots: [slot('17:10', '08')] })]))).toEqual(['08T17:10']);
  });

  it('its own day\'s preferred window frees up: it moves there', () => {
    const h = habit({ preferredWindows: week.map((d) => ({ start: t('07:00', d), end: t('08:00', d) })), existingSlots: [slot('17:10', '08')] });
    expect(placed(input([h]))).toEqual(['08T07:00']);
  });

  it('another day\'s preferred window is free: it stays on its own day', () => {
    const h = habit({ preferredWindows: week.map((d) => ({ start: t('07:00', d), end: t('08:00', d) })), existingSlots: [slot('17:10', '08')] });
    expect(placed(input([h], [ev('p', '07:00', '08:00', '08'), ...booked(['08'])]))).toEqual(['08T17:10']);
  });

  it('a no-preference Saturday 10:00 row stays on Saturday although Monday\'s working hours are free', () => {
    expect(placed(input([habit({ existingSlots: [slot('10:00', '12')] })]))).toEqual(['12T10:00']);
  });

  it('its slot taken: re-placed like a fresh occurrence (its own day\'s working hours first)', () => {
    expect(placed(input([habit({ existingSlots: [slot('17:10', '08')] })], [ev('m', '17:00', '18:00', '08')]))).toEqual(['08T09:00']);
  });
});

describe('2026-12-07: after ANY working block, never before 06:00, the clipped last day, a taken row stays on its day', () => {
  // Tuesday only, its working blocks booked: the habit is pushed out of working hours.
  const tue = (blocks: [string, string][], over: Partial<Habit> = {}, events: FixedEvent[] = [], gap = 10) => {
    const work = WORK.map((w) => (w.start === t('00:00', '08') ? workDay('08', blocks) : w));
    const hours = blocks.map(([a, b]) => ({ start: t(a, '08'), end: b === '24:00' ? t('00:00', '09') : t(b, '08') }));
    const res = schedule(input([habit({ allowedWindows: [dayWindow('08')], ...over })], [...hours.map((h, i) => ({ id: `b${i}`, ...h })), ...events], {
      workingWindows: hours, workDays: work, blockBufferMs: gap * M,
    }));
    return { at: res.blocks.map((b) => new Date(b.start).toISOString().slice(8, 16)), missed: res.unscheduled.length };
  };

  it('split hours: the lunch gap comes first, one buffer inside each side', () => {
    expect(tue([['08:00', '12:00'], ['13:00', '18:00']]).at).toEqual(['08T12:10']);
  });

  it('split hours, the lunch gap too short once the buffers are kept: after the second block', () => {
    expect(tue([['08:00', '12:00'], ['13:00', '18:00']], { chunkMs: 45 * M }).at).toEqual(['08T18:10']);
  });

  it('a morning and an evening block: between them, before the late evening', () => {
    expect(tue([['09:00', '12:00'], ['18:00', '22:00']]).at).toEqual(['08T12:10']);
  });

  it('night shift (00–06 and 22–24): right after the morning block — what the whole-day rule gave, one buffer later', () => {
    expect(tue([['00:00', '06:00'], ['22:00', '24:00']]).at).toEqual(['08T06:10']);
    expect(tue([['00:00', '06:00'], ['22:00', '24:00']], {}, [], 0).at).toEqual(['08T06:00']);
  });

  it('hours ending before 06:00: the band starts at 06:00', () => {
    expect(tue([['00:00', '04:00']]).at).toEqual(['08T06:00']);
  });

  it('14:00–24:00: nothing after work, so the latest slot before it', () => {
    expect(tue([['14:00', '24:00']]).at).toEqual(['08T13:20']);
  });

  it('only 05:00–05:30 free: not placed there — missed (never before 06:00 in the fallback)', () => {
    const rest = [ev('x', '05:30', '23:59', '08'), { ...ev('y', '23:59', '23:59', '08'), end: t('00:00', '09') }, ev('z', '00:00', '05:00', '08')];
    expect(tue([['09:00', '17:00']], {}, rest)).toEqual({ at: [], missed: 1 });
  });

  it('…but a preferred window before 06:00 is the habit\'s own choice and is used', () => {
    const rest = [ev('x', '05:30', '23:59', '08'), { ...ev('y', '23:59', '23:59', '08'), end: t('00:00', '09') }, ev('z', '00:00', '05:00', '08')];
    expect(tue([['09:00', '17:00']], { preferredWindows: [{ start: t('05:00', '08'), end: t('05:30', '08') }] }, rest).at).toEqual(['08T05:00']);
  });

  it('the horizon\'s clipped last day: its evening still outside, so no before-work placement (missed now, placed once the evening is inside)', () => {
    const clipped = { start: t('00:00', '08'), end: t('17:20', '08') };
    const now = t('08:00', '07');
    const i = (end: number) => input([habit({ allowedWindows: [{ ...clipped, end }], periods: [{ start: now, end }] })], booked(weekdays), { horizon: { start: now, end } });
    expect(placed(i(t('17:20', '08')))).toEqual([]);
    expect(placed(i(t('17:40', '08')))).toEqual(['08T17:10']);
  });

  it('a weekend last day clipped before its usual start: nothing at 00:00 (the work day is matched by its start)', () => {
    const now = t('07:30', '12');
    const end = t('07:30', '13');
    const h = habit({ allowedWindows: [{ start: t('00:00', '13'), end }], periods: [{ start: now, end }] });
    expect(placed(input([h], [], { horizon: { start: now, end }, workingWindows: [] }))).toEqual([]);
  });

  it('an evening row whose slot a meeting takes stays on its day, keeping its key (one update), before trying other days', () => {
    const res = schedule(input([habit({ existingSlots: [slot('17:10', '08')] })], [...booked(weekdays), ev('m', '17:00', '18:00', '08')]));
    expect(res.blocks.map((b) => [b.id, new Date(b.start).toISOString().slice(8, 16)])).toEqual([[`habit:H:${t('00:00', '08')}`, '08T18:00']]);
  });

  it('…sent before work on its own day (its evening full), it stays there at the next run — not moved to another day\'s hours (a fixed point)', () => {
    const tueBooked = { ...ev('tue', '09:00', '23:59', '08'), end: t('00:00', '09') };
    const first = schedule(input([habit({ existingSlots: [slot('17:10', '08')] })], [tueBooked])).blocks;
    expect(first.map((b) => [b.id, new Date(b.start).toISOString().slice(8, 16)])).toEqual([[`habit:H:${t('00:00', '08')}`, '08T08:20']]);
    const again = schedule(input([habit({ existingSlots: first.map((b) => ({ start: b.start, end: b.end })) })], [tueBooked])).blocks;
    expect(again).toEqual(first);
  });

  it('…and goes to another day only when its own day has no room at or after 06:00', () => {
    const full = [ev('a', '06:00', '23:59', '08'), { ...ev('b', '23:59', '23:59', '08'), end: t('00:00', '09') }];
    expect(placed(input([habit({ existingSlots: [slot('17:10', '08')] })], [...booked(weekdays), ...full]))).toEqual(['07T17:10']);
  });
});
