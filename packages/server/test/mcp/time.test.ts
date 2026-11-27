import { describe, it, expect } from 'vitest';
import { BadRequestError } from '../../src/errors.js';
import { formatTime, parseUserTime } from '../../src/mcp/time.js';

const NY = 'America/New_York';

describe('parseUserTime', () => {
  it('offsetless ISO is wall time in the zone', () => {
    expect(parseUserTime('2026-11-27T14:00', NY, 'reject')).toBe(Date.parse('2026-11-27T19:00:00Z'));
  });

  it('an explicit offset wins', () => {
    expect(parseUserTime('2026-11-27T14:00:00+01:00', NY, 'reject')).toBe(Date.parse('2026-11-27T13:00:00Z'));
    expect(parseUserTime('2026-11-27T14:00:00Z', NY, 'reject')).toBe(Date.parse('2026-11-27T14:00:00Z'));
  });

  it('date-only dueBy → 23:59 local', () => {
    expect(parseUserTime('2026-11-27', NY, 'endOfDay')).toBe(Date.parse('2026-11-28T04:59:00Z'));
  });

  it('date-only notBefore → 00:00 local', () => {
    expect(parseUserTime('2026-11-27', NY, 'startOfDay')).toBe(Date.parse('2026-11-27T05:00:00Z'));
  });

  it('date-only start is rejected', () => {
    expect(() => parseUserTime('2026-11-27', NY, 'reject')).toThrow(BadRequestError);
    expect(() => parseUserTime('2026-11-27', NY, 'reject')).toThrow(/2026-11-27/);
  });

  it('nonexistent DST wall time resolves forward', () => {
    const ms = parseUserTime('2026-03-08T02:30', NY, 'reject');
    expect(formatTime(ms, NY).iso.startsWith('2026-03-08T03:30:00-04:00')).toBe(true);
  });

  it('garbage → BadRequestError', () => {
    expect(() => parseUserTime('next friday', NY, 'reject')).toThrow(BadRequestError);
    expect(() => parseUserTime('next friday', NY, 'reject')).toThrow(/next friday/);
    // Matches the date-only shape but is not a real day.
    expect(() => parseUserTime('2026-02-30', NY, 'endOfDay')).toThrow(BadRequestError);
  });

  it.each([
    ['year only', '2026'],
    ['year-month', '2026-11'],
    ['bare time', '14:00'],
    ['week date', '2026-W48'],
    ['week date with day', '2026-W48-5'],
    ['ordinal date', '2026-332'],
    ['basic-format date', '20261127'],
    ['date-time without minutes', '2026-11-27T14'],
    ['space separator', '2026-11-27 14:00'],
  ])('rejects a partial or odd ISO form (%s) and names the expected formats', (_name, input) => {
    for (const mode of ['endOfDay', 'startOfDay', 'reject'] as const) {
      expect(() => parseUserTime(input, NY, mode)).toThrow(BadRequestError);
      expect(() => parseUserTime(input, NY, mode)).toThrow(`Invalid time "${input}": expected YYYY-MM-DD or YYYY-MM-DDTHH:MM`);
    }
  });

  it.each([
    ['without seconds', '2026-11-27T14:00', '2026-11-27T19:00:00Z'],
    ['with seconds', '2026-11-27T14:00:30', '2026-11-27T19:00:30Z'],
    ['with a fraction', '2026-11-27T14:00:30.250', '2026-11-27T19:00:30.250Z'],
    ['with Z', '2026-11-27T14:00Z', '2026-11-27T14:00:00Z'],
    ['with a +05:30 offset', '2026-11-27T14:00+05:30', '2026-11-27T08:30:00Z'],
    ['with seconds, a fraction and an offset', '2026-11-27T14:00:30.5-03:00', '2026-11-27T17:00:30.500Z'],
  ])('accepts a date-time %s', (_name, input, utc) => {
    expect(parseUserTime(input, NY, 'reject')).toBe(Date.parse(utc));
  });
});

describe('formatTime', () => {
  it('formatTime label "Fri 27 Nov 14:00"', () => {
    expect(formatTime(Date.parse('2026-11-27T19:00:00Z'), NY)).toEqual({
      iso: '2026-11-27T14:00:00-05:00',
      label: 'Fri 27 Nov 14:00',
    });
  });

  it('iso carries no milliseconds', () => {
    expect(formatTime(Date.parse('2026-11-27T19:00:00.123Z'), NY).iso).toBe('2026-11-27T14:00:00-05:00');
  });
});
