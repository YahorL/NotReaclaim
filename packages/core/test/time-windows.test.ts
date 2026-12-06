import { describe, it, expect } from 'vitest';
import { DateTime } from 'luxon';
import { expandDaySpans, expandWorkingWindows, isValidTimezone, round15, usualStartMinute } from '../src/time-windows.js';
import { InvalidTimezoneError, InvalidHorizonError } from '../src/errors.js';

const utc = (iso: string) => DateTime.fromISO(iso, { zone: 'utc' }).toMillis();

describe('expandWorkingWindows', () => {
  it('emits a window per matching weekday within the horizon', () => {
    const now = utc('2026-01-05T00:00:00'); // Monday
    const windows = expandWorkingWindows(
      [{ weekday: 1, startMinute: 540, endMinute: 1020 }], // Monday 09:00-17:00
      'utc', now, 7,
    );
    expect(windows).toEqual([
      { start: utc('2026-01-05T09:00:00'), end: utc('2026-01-05T17:00:00') },
    ]);
  });

  it('clips the first window to now', () => {
    const now = utc('2026-01-05T12:00:00'); // Monday noon
    const windows = expandWorkingWindows(
      [{ weekday: 1, startMinute: 540, endMinute: 1020 }], 'utc', now, 1,
    );
    expect(windows).toEqual([
      { start: utc('2026-01-05T12:00:00'), end: utc('2026-01-05T17:00:00') },
    ]);
  });

  it('skips days whose weekday has no working-hours entry', () => {
    const now = utc('2026-01-05T00:00:00'); // Monday
    const windows = expandWorkingWindows(
      [{ weekday: 2, startMinute: 540, endMinute: 1020 }], // Tuesday only
      'utc', now, 3,
    );
    expect(windows).toEqual([
      { start: utc('2026-01-06T09:00:00'), end: utc('2026-01-06T17:00:00') },
    ]);
  });

  it('tracks wall-clock across a DST spring-forward (window stays 09:00 local)', () => {
    const zone = 'America/New_York'; // 2026-03-08 springs forward 02:00 -> 03:00
    const now = DateTime.fromObject({ year: 2026, month: 3, day: 6 }, { zone }).toMillis();
    const wh = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startMinute: 540, endMinute: 1020 }));
    const windows = expandWorkingWindows(wh, zone, now, 5);
    for (const w of windows) {
      expect(DateTime.fromMillis(w.start, { zone }).hour).toBe(9);
      expect(DateTime.fromMillis(w.end, { zone }).hour).toBe(17);
    }
    const mar7 = windows.find((w) => DateTime.fromMillis(w.start, { zone }).day === 7)!;
    const mar8 = windows.find((w) => DateTime.fromMillis(w.start, { zone }).day === 8)!;
    expect(mar8.start - mar7.start).toBe(23 * 60 * 60 * 1000);
  });

  it('throws for an invalid timezone and a non-positive horizon', () => {
    const now = utc('2026-01-05T00:00:00');
    expect(() => expandWorkingWindows([], 'Not/AZone', now, 7)).toThrow(InvalidTimezoneError);
    expect(() => expandWorkingWindows([], 'utc', now, 0)).toThrow(InvalidHorizonError);
  });
});

describe('round15', () => {
  it('rounds to the nearest 15 minutes', () => {
    expect(round15(Date.parse('2026-01-05T15:10:00.000Z'))).toBe(Date.parse('2026-01-05T15:15:00.000Z'));
    expect(round15(Date.parse('2026-01-05T15:07:00.000Z'))).toBe(Date.parse('2026-01-05T15:00:00.000Z'));
    expect(round15(Date.parse('2026-01-05T15:00:00.000Z'))).toBe(Date.parse('2026-01-05T15:00:00.000Z'));
  });
});

describe('isValidTimezone', () => {
  it('accepts every zone Intl lists (the web picker source) and legacy aliases browsers report', () => {
    const listed = Intl.supportedValuesOf('timeZone');
    expect(listed.filter((z) => !isValidTimezone(z))).toEqual([]);
    for (const z of ['UTC', 'GMT', 'Etc/GMT+5', 'Asia/Calcutta', 'Europe/Kiev', 'US/Pacific']) {
      expect(isValidTimezone(z), z).toBe(true);
    }
  });

  it('rejects unknown names, luxon-only specifiers and bare offsets', () => {
    for (const z of ['New York', 'Fantasia/Castle', '', ' America/New_York', 'local', 'system', 'UTC+3', '+03:00', '-05:00']) {
      expect(isValidTimezone(z), z).toBe(false);
    }
  });

  it('never accepts a zone that expandWorkingWindows would reject', () => {
    for (const z of ['America/New_York', 'UTC', 'Etc/GMT+5']) {
      expect(isValidTimezone(z)).toBe(true);
      expect(() => expandWorkingWindows([], z, 0, 1)).not.toThrow();
    }
  });
});

describe('usualStartMinute', () => {
  const wh = (weekday: number, startMinute: number, endMinute: number) => ({ weekday, startMinute, endMinute });

  it('is the most common working-hours start', () => {
    expect(usualStartMinute([wh(1, 540, 1020), wh(2, 540, 1020), wh(3, 600, 1020)])).toBe(540);
  });

  it('ties go to the earliest; empty entries do not count', () => {
    expect(usualStartMinute([wh(1, 600, 1020), wh(2, 480, 1020), wh(3, 420, 420), wh(4, 420, 420)])).toBe(480);
  });

  it('is 09:00 without any working hours', () => {
    expect(usualStartMinute([])).toBe(540);
  });
});

describe('expandDaySpans', () => {
  const weekdays = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 540, endMinute: 1020 }));

  it('one span per calendar day from today to the horizon\'s last day, not clipped at now', () => {
    const now = utc('2026-01-09T13:00:00'); // Friday
    expect(expandDaySpans(weekdays, 540, 'utc', now, 3)).toEqual([
      { start: utc('2026-01-09T09:00:00'), end: utc('2026-01-09T17:00:00') },
      { start: utc('2026-01-10T09:00:00'), end: utc('2026-01-10T09:00:00') }, // Saturday: the usual start
      { start: utc('2026-01-11T09:00:00'), end: utc('2026-01-11T09:00:00') },
      { start: utc('2026-01-12T09:00:00'), end: utc('2026-01-12T17:00:00') }, // the partial last day, whole
    ]);
  });

  it('several entries on a day: from the first start to the last end (a lunch gap stays inside)', () => {
    const split = [{ weekday: 1, startMinute: 480, endMinute: 720 }, { weekday: 1, startMinute: 780, endMinute: 1080 }];
    expect(expandDaySpans(split, 540, 'utc', utc('2026-01-05T00:00:00'), 1)).toEqual([
      { start: utc('2026-01-05T08:00:00'), end: utc('2026-01-05T18:00:00') },
    ]);
  });

  it('wall-clock in the zone across a DST change (New York, 8 March 2026)', () => {
    const now = DateTime.fromISO('2026-03-06T08:00', { zone: 'America/New_York' }).toMillis();
    const spans = expandDaySpans(weekdays, 540, 'America/New_York', now, 4);
    const local = spans.map((s) => [s.start, s.end].map((ms) => DateTime.fromMillis(ms, { zone: 'America/New_York' }).toFormat('ccc HH:mm')).join('–'));
    expect(local).toEqual(['Fri 09:00–Fri 17:00', 'Sat 09:00–Sat 09:00', 'Sun 09:00–Sun 09:00', 'Mon 09:00–Mon 17:00', 'Tue 09:00–Tue 17:00']);
    // Saturday is UTC−5, Sunday UTC−4: the same local hour is an hour apart in UTC.
    expect(spans[1]!.start - utc('2026-03-07T00:00:00')).toBe(14 * 3_600_000);
    expect(spans[2]!.start - utc('2026-03-08T00:00:00')).toBe(13 * 3_600_000);
  });
});
