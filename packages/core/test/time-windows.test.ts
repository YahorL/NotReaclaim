import { describe, it, expect } from 'vitest';
import { DateTime } from 'luxon';
import { expandWorkDays, expandWorkingWindows, isValidTimezone, round15, usualStartMinute } from '../src/time-windows.js';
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

  it('is 09:00 when the usual start is before 06:00 (night shift; the fallback never starts earlier)', () => {
    expect(usualStartMinute([wh(1, 0, 360), wh(2, 0, 360), wh(1, 1320, 1440)])).toBe(540);
    expect(usualStartMinute([wh(1, 360, 840), wh(2, 360, 840)])).toBe(360);
  });
});

describe('expandWorkDays', () => {
  const weekdays = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 540, endMinute: 1020 }));
  const show = (zone: string) => (d: { start: number; end: number; floor: number; work: { start: number; end: number }[]; usualStart: number }) => {
    const f = (ms: number) => DateTime.fromMillis(ms, { zone }).toFormat('ccc HH:mm');
    return `${f(d.start)}|${f(d.floor)}|${d.work.map((w) => `${f(w.start)}–${f(w.end)}`).join(',')}|${f(d.usualStart)}|${f(d.end)}`;
  };

  it('one per calendar day from today to the horizon\'s last day, not clipped at now', () => {
    const now = utc('2026-01-09T13:00:00'); // Friday
    expect(expandWorkDays(weekdays, 540, 'utc', now, 3).map(show('utc'))).toEqual([
      'Fri 00:00|Fri 06:00|Fri 09:00–Fri 17:00|Fri 09:00|Sat 00:00',
      'Sat 00:00|Sat 06:00||Sat 09:00|Sun 00:00', // no working hours: the usual start
      'Sun 00:00|Sun 06:00||Sun 09:00|Mon 00:00',
      'Mon 00:00|Mon 06:00|Mon 09:00–Mon 17:00|Mon 09:00|Tue 00:00', // the partial last day, whole
    ]);
  });

  it('several entries on a day stay separate blocks (a lunch gap counts); touching ones merge; 24:00 is the next midnight', () => {
    const split = [
      { weekday: 1, startMinute: 480, endMinute: 720 }, { weekday: 1, startMinute: 780, endMinute: 1080 },
      { weekday: 1, startMinute: 1080, endMinute: 1140 }, { weekday: 1, startMinute: 1320, endMinute: 1440 },
    ];
    expect(expandWorkDays(split, 540, 'utc', utc('2026-01-05T00:00:00'), 1).map(show('utc'))).toEqual([
      'Mon 00:00|Mon 06:00|Mon 08:00–Mon 12:00,Mon 13:00–Mon 19:00,Mon 22:00–Tue 00:00|Mon 09:00|Tue 00:00',
    ]);
  });

  it('wall-clock in the zone across a DST change (New York, 8 March 2026)', () => {
    const now = DateTime.fromISO('2026-03-06T08:00', { zone: 'America/New_York' }).toMillis();
    const days = expandWorkDays(weekdays, 540, 'America/New_York', now, 4);
    expect(days.map(show('America/New_York'))).toEqual([
      'Fri 00:00|Fri 06:00|Fri 09:00–Fri 17:00|Fri 09:00|Sat 00:00',
      'Sat 00:00|Sat 06:00||Sat 09:00|Sun 00:00',
      'Sun 00:00|Sun 06:00||Sun 09:00|Mon 00:00',
      'Mon 00:00|Mon 06:00|Mon 09:00–Mon 17:00|Mon 09:00|Tue 00:00',
      'Tue 00:00|Tue 06:00|Tue 09:00–Tue 17:00|Tue 09:00|Wed 00:00',
    ]);
    // Saturday is UTC−5, Sunday UTC−4: the same local hour is an hour apart in UTC; Sunday is 23 hours.
    expect(days[1]!.usualStart - utc('2026-03-07T00:00:00')).toBe(14 * 3_600_000);
    expect(days[2]!.usualStart - utc('2026-03-08T00:00:00')).toBe(13 * 3_600_000);
    expect(days[2]!.end - days[2]!.start).toBe(23 * 3_600_000);
  });
});
