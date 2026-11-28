import { describe, it, expect } from 'vitest';
import { createTimezoneFallbackWarner } from '../src/timezone-warning.js';

describe('createTimezoneFallbackWarner', () => {
  function setup() {
    const lines: Array<[Record<string, unknown>, string]> = [];
    const warnTz = createTimezoneFallbackWarner((fields, message) => lines.push([fields, message]));
    return { lines, warnTz };
  }

  it('warns the first time only for the same user and zone', () => {
    const { lines, warnTz } = setup();
    warnTz('u1', 'Not/AZone');
    warnTz('u1', 'Not/AZone');
    warnTz('u1', 'Not/AZone');
    expect(lines).toEqual([[{ userId: 'u1', storedTimezone: 'Not/AZone' }, 'stored time zone is invalid; planning in UTC']]);
  });

  it('warns again when the stored zone changes, and separately per user', () => {
    const { lines, warnTz } = setup();
    warnTz('u1', 'Not/AZone');
    warnTz('u1', 'Also/Bad');
    warnTz('u2', 'Not/AZone');
    warnTz('u2', 'Not/AZone');
    expect(lines.map(([fields]) => fields)).toEqual([
      { userId: 'u1', storedTimezone: 'Not/AZone' },
      { userId: 'u1', storedTimezone: 'Also/Bad' },
      { userId: 'u2', storedTimezone: 'Not/AZone' },
    ]);
  });
});
