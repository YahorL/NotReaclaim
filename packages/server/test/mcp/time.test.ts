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
